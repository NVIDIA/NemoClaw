// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Plan and verify release-candidate qualification reuse during final release
//! promotion (#15090).
//!
//! A final release tag (`v0.1.<patch>`) always builds and freshly verifies
//! final-version binaries and installers, and always runs fresh release-policy
//! assessment, version-pin checks, checksums, signing, notarization, and
//! attestations. Unchanged qualification suites from a release candidate at the
//! exact same source commit and immutable image inventory may be reused only
//! when all binding, freshness, completeness, and controller-change rules hold.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use time::{Duration, OffsetDateTime, format_description::well_known::Rfc3339};

pub const SCHEMA_VERSION: u8 = 1;
pub const DEFAULT_MAX_AGE_HOURS: u64 = 168;

/// Tracked build, test, bundle, and CI qualification inputs hashed at the
/// candidate commit to bind qualification evidence to the exact build and test
/// configuration.
pub const BUILD_TEST_INPUT_FILES: [&str; 17] = [
    ".cargo/config.toml",
    ".config/determinator-bundle.toml",
    ".config/determinator-images.toml",
    ".config/determinator-lifecycle.toml",
    ".config/determinator-live.toml",
    ".config/nextest.toml",
    ".config/test-budgets.yaml",
    ".github/workflows/bundle-platform.yml",
    ".github/workflows/e2e-platform.yml",
    ".github/workflows/hcl-e2e.yml",
    ".github/workflows/rust.yml",
    ".github/workflows/validation-plan.yml",
    "Cargo.lock",
    "Cargo.toml",
    "docker-bake.hcl",
    "rust-toolchain.toml",
    "versions.json",
];

const PLATFORM_GATES: [&str; 4] = [
    "Test / linux_arm64",
    "Test / linux_amd64",
    "Test / darwin_arm64",
    "Test / windows_amd64",
];

const FULL_EXACT_JOBS: [&str; 19] = [
    "linux_arm64 / Unit build and test",
    "linux_arm64 / Build bundle",
    "linux_arm64 / Contract tests 1 of 1",
    "linux_arm64 / E2E / E2E Docker tests",
    "linux_arm64 / E2E / E2E Kubernetes (kind) tests",
    "linux_amd64 / Unit build and test",
    "linux_amd64 / Build bundle",
    "linux_amd64 / Contract tests 1 of 1",
    "linux_amd64 / E2E / E2E Docker tests",
    "linux_amd64 / E2E / E2E Kubernetes (kind) tests",
    "linux_amd64 / E2E / E2E GPU (rtx-pro-6000) / Cases",
    "darwin_arm64 / Unit build and test",
    "darwin_arm64 / Build bundle",
    "darwin_arm64 / Contract tests 1 of 1",
    "darwin_arm64 / Installer",
    "windows_amd64 / Unit build and test",
    "windows_amd64 / Build bundle",
    "windows_amd64 / Contract tests 1 of 1",
    "windows_amd64 / E2E installer",
];

const FULL_PREFIX_GROUPS: [&str; 5] = [
    "linux_arm64 / Integration tests ",
    "linux_amd64 / Integration tests ",
    "darwin_arm64 / Integration tests ",
    "windows_amd64 / Integration tests ",
    "linux_amd64 / E2E / E2E HCL ",
];

const GPU_CASE_PREFIX: &str = "linux_amd64 / E2E / E2E GPU (rtx-pro-6000) / ";
const GPU_CASES_PLANNER: &str = "linux_amd64 / E2E / E2E GPU (rtx-pro-6000) / Cases";

const FINAL_ARTIFACT_JOBS: [&str; 14] = [
    "Test / linux_arm64",
    "Test / linux_amd64",
    "Test / darwin_arm64",
    "Test / windows_amd64",
    "linux_arm64 / Build bundle",
    "linux_arm64 / Verify final bundle",
    "linux_amd64 / Build bundle",
    "linux_amd64 / Verify final bundle",
    "darwin_arm64 / Build bundle",
    "darwin_arm64 / Verify final bundle",
    "darwin_arm64 / Installer",
    "windows_amd64 / Build bundle",
    "windows_amd64 / Verify final bundle",
    "windows_amd64 / E2E installer",
];

const RUNTIME_IMAGES: [&str; 3] = ["vllm", "ollama", "llama-cpp"];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CanonicalPlatform {
    pub os: String,
    pub architecture: String,
    pub digest: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CanonicalImage {
    pub name: String,
    pub index_digest: String,
    pub platforms: Vec<CanonicalPlatform>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CandidateCiRun {
    pub id: u64,
    pub attempt: u64,
    pub url: String,
    pub event: String,
    pub head_branch: String,
    pub head_sha: String,
    pub conclusion: String,
    pub completed_at: String,
    pub verified_checks: Vec<String>,
    pub required_qualification_jobs: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CandidateRelease {
    pub tag: String,
    pub is_prerelease: bool,
    pub inventory_asset_sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QualificationEvidence {
    pub schema_version: u8,
    pub final_tag: String,
    pub candidate_tag: String,
    pub candidate_commit: String,
    pub controller_revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub controller_policy_sha256: Option<String>,
    pub controller_change_status: String,
    pub image_source_commit: String,
    pub image_inventory_sha256: String,
    pub image_inventory: Vec<CanonicalImage>,
    pub build_test_inputs_sha256: String,
    pub candidate_ci_run: CandidateCiRun,
    pub candidate_release: CandidateRelease,
    pub max_age_hours: u64,
    pub evaluated_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RejectedCandidate {
    pub tag: String,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QualificationPlan {
    pub reuse: bool,
    pub mode: String,
    pub reason: String,
    pub evidence: Option<QualificationEvidence>,
    pub rejected_candidates: Vec<RejectedCandidate>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FullQualificationSummary {
    pub mode: String,
    pub final_tag: String,
    pub candidate_commit: String,
    pub final_ci_run_id: u64,
    pub verified_checks: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ControllerDiffClassification {
    Identical,
    Compatible,
    Invalidated { paths: Vec<String>, reason: String },
}

#[derive(Clone, Debug, Deserialize)]
pub struct RunRecord {
    pub id: u64,
    #[serde(default = "default_attempt")]
    pub run_attempt: u64,
    #[serde(default)]
    pub html_url: String,
    #[serde(default)]
    pub url: String,
    pub event: String,
    pub head_branch: String,
    pub head_sha: String,
    pub status: String,
    pub conclusion: Option<String>,
    pub updated_at: String,
}

fn default_attempt() -> u64 {
    1
}

impl RunRecord {
    fn resolved_url(&self) -> String {
        if !self.html_url.is_empty() {
            self.html_url.clone()
        } else {
            self.url.clone()
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct JobRecord {
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct CandidateInput {
    pub tag: String,
    pub commit: String,
    pub is_prerelease: bool,
    pub inventory_path: PathBuf,
    pub ci_run: Option<RunRecord>,
    #[serde(default)]
    pub ci_jobs: Vec<JobRecord>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct PlanInput {
    pub final_tag: String,
    pub candidate_commit: String,
    pub controller_revision: String,
    pub candidate_is_ancestor: bool,
    #[serde(default)]
    pub controller_changed_paths: Vec<String>,
    pub image_source_commit: String,
    pub images_rebuild_required: bool,
    #[serde(default)]
    pub observed_ci_digests: BTreeMap<String, BTreeMap<String, String>>,
    pub evaluated_at: String,
    #[serde(default = "default_max_age")]
    pub max_age_hours: u64,
    #[serde(default)]
    pub candidates: Vec<CandidateInput>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct VerifyInput {
    pub evidence_path: PathBuf,
    pub final_tag: String,
    pub candidate_commit: String,
    pub controller_revision: String,
    #[serde(default)]
    pub controller_policy_sha256: Option<String>,
    pub candidate_is_ancestor: bool,
    #[serde(default)]
    pub controller_changed_paths: Vec<String>,
    pub candidate_tag_commit: String,
    pub final_inventory_path: PathBuf,
    pub candidate_inventory_path: PathBuf,
    pub candidate_ci_run: RunRecord,
    pub candidate_ci_jobs: Vec<JobRecord>,
    pub final_ci_run: RunRecord,
    pub final_ci_jobs: Vec<JobRecord>,
    pub evaluated_at: String,
    #[serde(default = "default_max_age")]
    pub max_age_hours: u64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct VerifyFullInput {
    pub final_tag: String,
    pub candidate_commit: String,
    pub final_ci_run: RunRecord,
    pub final_ci_jobs: Vec<JobRecord>,
}

fn default_max_age() -> u64 {
    DEFAULT_MAX_AGE_HOURS
}

fn is_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_sha256_digest(value: &str) -> bool {
    value
        .strip_prefix("sha256:")
        .is_some_and(|hex| is_hex(hex, 64))
}

fn parse_numeric_id(value: &str) -> Option<u64> {
    if value.is_empty()
        || !value.bytes().all(|b| b.is_ascii_digit())
        || (value.len() > 1 && value.starts_with('0'))
    {
        return None;
    }
    value.parse().ok()
}

/// Whether `tag` is a final v0.1 release tag (`v0.1.<patch>`, no prerelease).
pub fn is_final_release_tag(tag: &str) -> bool {
    let Some(rest) = tag.strip_prefix("v0.1.") else {
        return false;
    };
    parse_numeric_id(rest).is_some()
}

/// Returns the RC number `N >= 1` when `candidate` is `<final_tag>-rc.<N>`.
pub fn parse_rc_number(candidate: &str, final_tag: &str) -> Option<u64> {
    if !is_final_release_tag(final_tag) {
        return None;
    }
    let suffix = candidate.strip_prefix(final_tag)?.strip_prefix("-rc.")?;
    let n = parse_numeric_id(suffix)?;
    (n >= 1).then_some(n)
}

fn sha256_hex(bytes: &[u8]) -> String {
    crate::hex(&Sha256::digest(bytes))
}

/// Evaluate changes between `candidate_commit` and `controller_revision` for
/// their effect on reusable qualification evidence.
///
/// Controller/policy identity is intentionally distinct from candidate source
/// identity: policy updates, release-controller updates, and unrelated `v1`
/// commits after `candidate_commit` do not invalidate candidate qualification
/// because policy assessment, version-pin checks, signing, notarization, and
/// attestations always run fresh at `controller_revision`. Changes to
/// controller-executed packaging builders (`tools/release/windows-installer*`)
/// modify shipped final artifacts outside what `candidate_commit` tested and
/// therefore invalidate reuse.
pub fn evaluate_controller_changes(
    candidate_commit: &str,
    controller_revision: &str,
    candidate_is_ancestor: bool,
    changed_paths: &[String],
) -> ControllerDiffClassification {
    if !is_hex(candidate_commit, 40) || !is_hex(controller_revision, 40) {
        return ControllerDiffClassification::Invalidated {
            paths: Vec::new(),
            reason: "candidate or controller revision is not a 40-character hex SHA".into(),
        };
    }
    if !candidate_is_ancestor {
        return ControllerDiffClassification::Invalidated {
            paths: Vec::new(),
            reason: format!(
                "candidate commit {candidate_commit} is not an ancestor of controller revision {controller_revision}"
            ),
        };
    }
    if candidate_commit == controller_revision && changed_paths.is_empty() {
        return ControllerDiffClassification::Identical;
    }
    let invalidating: Vec<String> = changed_paths
        .iter()
        .filter(|path| {
            let p = path.as_str();
            p == "tools/release/windows-installer.rs"
                || p.starts_with("tools/release/windows-installer/")
        })
        .cloned()
        .collect();
    if !invalidating.is_empty() {
        return ControllerDiffClassification::Invalidated {
            reason: format!(
                "controller revision {controller_revision} changed controller-executed packaging inputs: {}",
                invalidating.join(", ")
            ),
            paths: invalidating,
        };
    }
    ControllerDiffClassification::Compatible
}

/// Hash the applicable build and test configuration files at `candidate_commit`
/// (reading all files in a single `git cat-file --batch` call when
/// `candidate_commit` exists in the repository, or from `root` when evaluating
/// a fixture checkout).
pub fn hash_build_test_inputs(root: &Path, candidate_commit: &str) -> Result<String, String> {
    let commit_in_git = is_hex(candidate_commit, 40)
        && Command::new("git")
            .arg("-C")
            .arg(root)
            .args(["cat-file", "-e", &format!("{candidate_commit}^{{commit}}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());

    let mut hasher = Sha256::new();
    if commit_in_git {
        use std::io::Write;
        let mut child = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(["cat-file", "--batch"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("failed to spawn git cat-file --batch: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            for rel in BUILD_TEST_INPUT_FILES {
                writeln!(stdin, "{candidate_commit}:{rel}")
                    .map_err(|e| format!("failed writing git cat-file query: {e}"))?;
            }
        }
        let output = child
            .wait_with_output()
            .map_err(|e| format!("failed waiting on git cat-file --batch: {e}"))?;
        if !output.status.success() {
            return Err(format!(
                "git cat-file --batch failed: {}",
                String::from_utf8_lossy(&output.stderr)
            ));
        }
        let data = &output.stdout;
        let mut offset = 0usize;
        for rel in BUILD_TEST_INPUT_FILES {
            let nl = data[offset..]
                .iter()
                .position(|&b| b == b'\n')
                .ok_or_else(|| format!("unexpected EOF reading git cat-file header for {rel}"))?;
            let header = std::str::from_utf8(&data[offset..offset + nl])
                .map_err(|e| format!("invalid utf-8 in git cat-file header: {e}"))?;
            offset += nl + 1;
            let parts: Vec<&str> = header.split_whitespace().collect();
            if parts.len() != 3 || parts[1] != "blob" {
                return Err(format!(
                    "build/test input {rel} is missing or not a blob at commit {candidate_commit} ({header})"
                ));
            }
            let size: usize = parts[2]
                .parse()
                .map_err(|e| format!("invalid blob size in git cat-file header for {rel}: {e}"))?;
            let end = offset
                .checked_add(size)
                .filter(|&end| end <= data.len())
                .ok_or_else(|| format!("truncated git cat-file blob for {rel}"))?;
            let bytes = &data[offset..end];
            offset = end + 1; // trailing newline after blob payload
            hasher.update(rel.as_bytes());
            hasher.update(b"\0");
            hasher.update(sha256_hex(bytes).as_bytes());
            hasher.update(b"\n");
        }
    } else {
        for rel in BUILD_TEST_INPUT_FILES {
            let bytes = fs::read(root.join(rel))
                .map_err(|e| format!("cannot read build/test input {rel}: {e}"))?;
            hasher.update(rel.as_bytes());
            hasher.update(b"\0");
            hasher.update(sha256_hex(&bytes).as_bytes());
            hasher.update(b"\n");
        }
    }
    Ok(crate::hex(&hasher.finalize()))
}

/// Canonicalize a staged `inventory.json`, returning the sorted image entries
/// and the SHA-256 digest of the canonical platform-manifest inventory.
pub fn canonicalize_inventory(bytes: &[u8]) -> Result<(Vec<CanonicalImage>, String), String> {
    if bytes.is_empty() || bytes.len() > 16_000_000 {
        return Err("inventory document is empty or oversized".into());
    }
    let document: Value =
        serde_json::from_slice(bytes).map_err(|e| format!("invalid inventory JSON: {e}"))?;
    let entries = document
        .as_array()
        .filter(|arr| !arr.is_empty())
        .ok_or_else(|| "inventory must be a non-empty array".to_owned())?;

    let mut seen = BTreeSet::new();
    let mut images = Vec::with_capacity(entries.len());
    for entry in entries {
        let name = entry["name"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "inventory entry is missing image name".to_owned())?;
        if !seen.insert(name.to_owned()) {
            return Err(format!("inventory lists duplicate image {name}"));
        }
        let index_digest = entry["index_digest"]
            .as_str()
            .filter(|d| is_sha256_digest(d))
            .ok_or_else(|| format!("inventory entry {name} has invalid index_digest"))?;
        let manifests = entry["manifests"]["manifests"]
            .as_array()
            .filter(|m| !m.is_empty())
            .ok_or_else(|| format!("inventory entry {name} has no platform manifests"))?;

        let mut platforms = Vec::new();
        for manifest in manifests {
            let os = manifest["platform"]["os"].as_str().unwrap_or_default();
            if os != "linux" {
                continue;
            }
            let architecture = manifest["platform"]["architecture"]
                .as_str()
                .filter(|a| !a.is_empty())
                .ok_or_else(|| {
                    format!("inventory entry {name} has a platform without architecture")
                })?;
            let digest = manifest["digest"]
                .as_str()
                .filter(|d| is_sha256_digest(d))
                .ok_or_else(|| {
                    format!("inventory entry {name} ({os}/{architecture}) has invalid digest")
                })?;
            platforms.push(CanonicalPlatform {
                os: os.to_owned(),
                architecture: architecture.to_owned(),
                digest: digest.to_owned(),
            });
        }
        if platforms.is_empty() {
            return Err(format!(
                "inventory entry {name} has no Linux platform manifests"
            ));
        }
        platforms.sort_by(|a, b| {
            (&a.os, &a.architecture, &a.digest).cmp(&(&b.os, &b.architecture, &b.digest))
        });
        images.push(CanonicalImage {
            name: name.to_owned(),
            index_digest: index_digest.to_owned(),
            platforms,
        });
    }
    images.sort_by(|a, b| a.name.cmp(&b.name));

    let platform_projection: Vec<Value> = images
        .iter()
        .map(|img| {
            serde_json::json!({
                "name": img.name,
                "platforms": img.platforms,
            })
        })
        .collect();
    let canonical_bytes = serde_json::to_vec(&platform_projection)
        .map_err(|e| format!("failed to serialize canonical inventory: {e}"))?;
    Ok((images, sha256_hex(&canonical_bytes)))
}

fn verify_observed_ci_digests(
    candidate_images: &[CanonicalImage],
    observed: &BTreeMap<String, BTreeMap<String, String>>,
) -> Result<(), String> {
    let mut expected_non_runtime = BTreeSet::new();
    for image in candidate_images {
        if RUNTIME_IMAGES.contains(&image.name.as_str()) {
            continue;
        }
        expected_non_runtime.insert(image.name.as_str());
        let Some(arches) = observed.get(&image.name) else {
            return Err(format!(
                "current v1-ci selection is missing image {}",
                image.name
            ));
        };
        for arch in ["amd64", "arm64"] {
            let expected_digest = image
                .platforms
                .iter()
                .find(|p| p.os == "linux" && p.architecture == arch)
                .map(|p| p.digest.as_str())
                .ok_or_else(|| {
                    format!(
                        "candidate inventory for {} is missing linux/{arch}",
                        image.name
                    )
                })?;
            let actual_digest = arches.get(arch).map(String::as_str).ok_or_else(|| {
                format!(
                    "current v1-ci selection for {} is missing linux/{arch}",
                    image.name
                )
            })?;
            if actual_digest != expected_digest {
                return Err(format!(
                    "image {} (linux/{arch}) digest changed since candidate: candidate={expected_digest}, current={actual_digest}",
                    image.name
                ));
            }
        }
    }
    if expected_non_runtime.is_empty() {
        return Err("candidate inventory contains no agent or proxy images".into());
    }
    for observed_name in observed.keys() {
        if !expected_non_runtime.contains(observed_name.as_str()) {
            return Err(format!(
                "current v1-ci selection includes {observed_name}, which is absent from the candidate inventory"
            ));
        }
    }
    Ok(())
}

fn parse_timestamp(value: &str, label: &str) -> Result<OffsetDateTime, String> {
    OffsetDateTime::parse(value, &Rfc3339)
        .map_err(|e| format!("invalid {label} timestamp {value:?}: {e}"))
}

fn job_succeeded(job: &JobRecord) -> bool {
    job.status == "completed" && job.conclusion.as_deref() == Some("success")
}

fn verify_exact_jobs(
    jobs: &[JobRecord],
    required: &[&str],
    context: &str,
) -> Result<Vec<String>, String> {
    let mut by_name: BTreeMap<&str, Vec<&JobRecord>> = BTreeMap::new();
    for job in jobs {
        by_name.entry(job.name.as_str()).or_default().push(job);
    }
    let mut verified = Vec::with_capacity(required.len());
    for name in required {
        let Some(entries) = by_name.get(name) else {
            return Err(format!("{context}: missing required job {name:?}"));
        };
        if !entries.iter().all(|j| job_succeeded(j)) {
            let states: Vec<String> = entries
                .iter()
                .map(|j| format!("{}/{}", j.status, j.conclusion.as_deref().unwrap_or("none")))
                .collect();
            return Err(format!(
                "{context}: required job {name:?} did not succeed ({})",
                states.join(", ")
            ));
        }
        verified.push((*name).to_owned());
    }
    Ok(verified)
}

fn verify_full_qualification_jobs(
    jobs: &[JobRecord],
    context: &str,
) -> Result<(Vec<String>, Vec<String>), String> {
    let verified_checks = verify_exact_jobs(jobs, &PLATFORM_GATES, context)?;
    let mut verified_jobs = verify_exact_jobs(jobs, &FULL_EXACT_JOBS, context)?;

    for prefix in FULL_PREFIX_GROUPS {
        let matching: Vec<&JobRecord> = jobs
            .iter()
            .filter(|j| j.name.starts_with(prefix) && !j.name.contains("${{"))
            .collect();
        if matching.is_empty() {
            return Err(format!(
                "{context}: no executed jobs found matching required group {prefix:?}"
            ));
        }
        for job in matching {
            if !job_succeeded(job) {
                return Err(format!(
                    "{context}: required job {:?} did not succeed ({}/{})",
                    job.name,
                    job.status,
                    job.conclusion.as_deref().unwrap_or("none")
                ));
            }
            verified_jobs.push(job.name.clone());
        }
    }

    let gpu_cases: Vec<&JobRecord> = jobs
        .iter()
        .filter(|j| {
            j.name.starts_with(GPU_CASE_PREFIX)
                && j.name != GPU_CASES_PLANNER
                && !j.name.contains("${{")
        })
        .collect();
    if gpu_cases.is_empty() {
        return Err(format!(
            "{context}: no executed GPU HCL E2E case jobs found"
        ));
    }
    for job in gpu_cases {
        if !job_succeeded(job) {
            return Err(format!(
                "{context}: GPU E2E job {:?} did not succeed ({}/{})",
                job.name,
                job.status,
                job.conclusion.as_deref().unwrap_or("none")
            ));
        }
        verified_jobs.push(job.name.clone());
    }
    verified_jobs.sort();
    verified_jobs.dedup();
    Ok((verified_checks, verified_jobs))
}

fn verify_candidate_ci_run(
    run: &RunRecord,
    jobs: &[JobRecord],
    candidate_tag: &str,
    candidate_commit: &str,
    evaluated_at: OffsetDateTime,
    max_age_hours: u64,
) -> Result<CandidateCiRun, String> {
    if max_age_hours == 0 {
        return Err("max_age_hours must be greater than zero".into());
    }
    if run.event != "push" {
        return Err(format!(
            "candidate CI run {} used event {:?}, expected \"push\"",
            run.id, run.event
        ));
    }
    if run.head_branch != candidate_tag {
        return Err(format!(
            "candidate CI run {} ran on {:?}, expected {candidate_tag:?}",
            run.id, run.head_branch
        ));
    }
    if run.head_sha != candidate_commit {
        return Err(format!(
            "candidate CI run {} ran at {}, expected {candidate_commit}",
            run.id, run.head_sha
        ));
    }
    if run.status != "completed" || run.conclusion.as_deref() != Some("success") {
        return Err(format!(
            "candidate CI run {} did not succeed (status={}, conclusion={})",
            run.id,
            run.status,
            run.conclusion.as_deref().unwrap_or("none")
        ));
    }
    let completed_at = parse_timestamp(&run.updated_at, "candidate CI completion")?;
    if completed_at > evaluated_at {
        return Err(format!(
            "candidate CI run {} completed_at {} is after evaluated_at",
            run.id, run.updated_at
        ));
    }
    let age = evaluated_at - completed_at;
    let limit = Duration::hours(
        i64::try_from(max_age_hours).map_err(|_| "max_age_hours exceeds supported range")?,
    );
    if age > limit {
        return Err(format!(
            "candidate CI run {} expired: completed {} ({}h old, max {}h)",
            run.id,
            run.updated_at,
            age.whole_hours(),
            max_age_hours
        ));
    }
    let (verified_checks, required_qualification_jobs) =
        verify_full_qualification_jobs(jobs, &format!("candidate CI run {}", run.id))?;
    Ok(CandidateCiRun {
        id: run.id,
        attempt: run.run_attempt,
        url: run.resolved_url(),
        event: run.event.clone(),
        head_branch: run.head_branch.clone(),
        head_sha: run.head_sha.clone(),
        conclusion: "success".into(),
        completed_at: run.updated_at.clone(),
        verified_checks,
        required_qualification_jobs,
    })
}

fn verify_final_ci_run(
    run: &RunRecord,
    jobs: &[JobRecord],
    final_tag: &str,
    candidate_commit: &str,
    require_full: bool,
) -> Result<Vec<String>, String> {
    if run.event != "push" {
        return Err(format!(
            "final CI run {} used event {:?}, expected \"push\"",
            run.id, run.event
        ));
    }
    if run.head_branch != final_tag {
        return Err(format!(
            "final CI run {} ran on {:?}, expected {final_tag:?}",
            run.id, run.head_branch
        ));
    }
    if run.head_sha != candidate_commit {
        return Err(format!(
            "final CI run {} ran at {}, expected {candidate_commit}",
            run.id, run.head_sha
        ));
    }
    if run.status != "completed" || run.conclusion.as_deref() != Some("success") {
        return Err(format!(
            "final CI run {} did not succeed (status={}, conclusion={})",
            run.id,
            run.status,
            run.conclusion.as_deref().unwrap_or("none")
        ));
    }
    let mut verified = verify_exact_jobs(
        jobs,
        &FINAL_ARTIFACT_JOBS,
        &format!("final CI run {}", run.id),
    )?;
    if require_full {
        let (_, full_jobs) = verify_full_qualification_jobs(
            jobs,
            &format!("final CI run {} (full qualification)", run.id),
        )?;
        verified.extend(full_jobs);
        verified.sort();
        verified.dedup();
    }
    Ok(verified)
}

/// Evaluate whether a final tag push can reuse RC qualification evidence.
pub fn plan(root: &Path, input: &PlanInput) -> Result<QualificationPlan, String> {
    let fallback =
        |reason: String, rejected_candidates: Vec<RejectedCandidate>| QualificationPlan {
            reuse: false,
            mode: "full".into(),
            reason,
            evidence: None,
            rejected_candidates,
        };

    if !is_final_release_tag(&input.final_tag) {
        return Ok(fallback(
            format!(
                "{} is not a final v0.1 release tag; running full qualification",
                input.final_tag
            ),
            Vec::new(),
        ));
    }
    if !is_hex(&input.candidate_commit, 40) {
        return Ok(fallback(
            "candidate commit is not a valid 40-character hex SHA".into(),
            Vec::new(),
        ));
    }
    if input.images_rebuild_required {
        return Ok(fallback(
            "agent or proxy image inputs require rebuilding; running full qualification".into(),
            Vec::new(),
        ));
    }
    if !is_hex(&input.image_source_commit, 40) {
        return Ok(fallback(
            "selected image source commit is unavailable; running full qualification".into(),
            Vec::new(),
        ));
    }

    let controller_status = match evaluate_controller_changes(
        &input.candidate_commit,
        &input.controller_revision,
        input.candidate_is_ancestor,
        &input.controller_changed_paths,
    ) {
        ControllerDiffClassification::Identical => "identical",
        ControllerDiffClassification::Compatible => "compatible",
        ControllerDiffClassification::Invalidated { reason, .. } => {
            return Ok(fallback(reason, Vec::new()));
        }
    };

    let evaluated_at = match parse_timestamp(&input.evaluated_at, "evaluated_at") {
        Ok(ts) => ts,
        Err(err) => return Ok(fallback(err, Vec::new())),
    };

    let build_test_inputs_sha256 = match hash_build_test_inputs(root, &input.candidate_commit) {
        Ok(hash) => hash,
        Err(err) => return Ok(fallback(err, Vec::new())),
    };

    if input.candidates.is_empty() {
        return Ok(fallback(
            format!(
                "no release candidate tag for {} points at {}",
                input.final_tag, input.candidate_commit
            ),
            Vec::new(),
        ));
    }

    let mut ordered: Vec<(Option<u64>, &CandidateInput)> = input
        .candidates
        .iter()
        .map(|c| (parse_rc_number(&c.tag, &input.final_tag), c))
        .collect();
    ordered.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.tag.cmp(&a.1.tag)));

    let mut rejected = Vec::new();
    for (rc_num, candidate) in ordered {
        let Some(_) = rc_num else {
            rejected.push(RejectedCandidate {
                tag: candidate.tag.clone(),
                reason: format!(
                    "{} is not a valid release candidate tag for {}",
                    candidate.tag, input.final_tag
                ),
            });
            continue;
        };
        if candidate.commit != input.candidate_commit {
            rejected.push(RejectedCandidate {
                tag: candidate.tag.clone(),
                reason: format!(
                    "candidate commit {} does not match final commit {}",
                    candidate.commit, input.candidate_commit
                ),
            });
            continue;
        }
        if !candidate.is_prerelease {
            rejected.push(RejectedCandidate {
                tag: candidate.tag.clone(),
                reason: "candidate release is not marked as a prerelease".into(),
            });
            continue;
        }
        let inv_bytes = match fs::read(&candidate.inventory_path) {
            Ok(b) => b,
            Err(e) => {
                rejected.push(RejectedCandidate {
                    tag: candidate.tag.clone(),
                    reason: format!("candidate inventory.json is unavailable: {e}"),
                });
                continue;
            }
        };
        let (image_inventory, image_inventory_sha256) = match canonicalize_inventory(&inv_bytes) {
            Ok(v) => v,
            Err(e) => {
                rejected.push(RejectedCandidate {
                    tag: candidate.tag.clone(),
                    reason: e,
                });
                continue;
            }
        };
        if let Err(e) = verify_observed_ci_digests(&image_inventory, &input.observed_ci_digests) {
            rejected.push(RejectedCandidate {
                tag: candidate.tag.clone(),
                reason: e,
            });
            continue;
        }
        let Some(ci_run) = &candidate.ci_run else {
            rejected.push(RejectedCandidate {
                tag: candidate.tag.clone(),
                reason: "no CI / Bundle push run found for candidate".into(),
            });
            continue;
        };
        let verified_run = match verify_candidate_ci_run(
            ci_run,
            &candidate.ci_jobs,
            &candidate.tag,
            &input.candidate_commit,
            evaluated_at,
            input.max_age_hours,
        ) {
            Ok(v) => v,
            Err(e) => {
                rejected.push(RejectedCandidate {
                    tag: candidate.tag.clone(),
                    reason: e,
                });
                continue;
            }
        };

        let evidence = QualificationEvidence {
            schema_version: SCHEMA_VERSION,
            final_tag: input.final_tag.clone(),
            candidate_tag: candidate.tag.clone(),
            candidate_commit: input.candidate_commit.clone(),
            controller_revision: input.controller_revision.clone(),
            controller_policy_sha256: None,
            controller_change_status: controller_status.into(),
            image_source_commit: input.image_source_commit.clone(),
            image_inventory_sha256,
            image_inventory,
            build_test_inputs_sha256,
            candidate_ci_run: verified_run,
            candidate_release: CandidateRelease {
                tag: candidate.tag.clone(),
                is_prerelease: candidate.is_prerelease,
                inventory_asset_sha256: sha256_hex(&inv_bytes),
            },
            max_age_hours: input.max_age_hours,
            evaluated_at: input.evaluated_at.clone(),
        };
        return Ok(QualificationPlan {
            reuse: true,
            mode: "promotion".into(),
            reason: format!(
                "reusing qualified release candidate {} (CI run {}) at exact commit {} with fresh final-artifact verification",
                candidate.tag, ci_run.id, input.candidate_commit
            ),
            evidence: Some(evidence),
            rejected_candidates: rejected,
        });
    }

    Ok(fallback(
        format!(
            "no release candidate for {} at {} satisfied all qualification reuse requirements",
            input.final_tag, input.candidate_commit
        ),
        rejected,
    ))
}

pub fn plan_from_json(root: &Path, bytes: &[u8]) -> Result<QualificationPlan, String> {
    let input: PlanInput = serde_json::from_slice(bytes)
        .map_err(|e| format!("invalid qualification plan input: {e}"))?;
    plan(root, &input)
}

/// Independently verify reused qualification evidence under the trusted
/// controller before publishing a final release.
pub fn verify(root: &Path, input: &VerifyInput) -> Result<QualificationEvidence, String> {
    if !is_final_release_tag(&input.final_tag) {
        return Err(format!(
            "{} is not a final v0.1 release tag",
            input.final_tag
        ));
    }
    let evidence_bytes = fs::read(&input.evidence_path)
        .map_err(|e| format!("cannot read qualification evidence: {e}"))?;
    let evidence: QualificationEvidence = serde_json::from_slice(&evidence_bytes)
        .map_err(|e| format!("invalid qualification evidence JSON: {e}"))?;

    if evidence.schema_version != SCHEMA_VERSION {
        return Err(format!(
            "unsupported qualification evidence schema_version {}",
            evidence.schema_version
        ));
    }
    if evidence.final_tag != input.final_tag {
        return Err(format!(
            "qualification evidence targets {}, expected {}",
            evidence.final_tag, input.final_tag
        ));
    }
    if parse_rc_number(&evidence.candidate_tag, &input.final_tag).is_none() {
        return Err(format!(
            "qualification evidence candidate tag {} is not a valid RC of {}",
            evidence.candidate_tag, input.final_tag
        ));
    }
    if evidence.candidate_commit != input.candidate_commit {
        return Err(format!(
            "qualification evidence commit {} does not match final commit {}",
            evidence.candidate_commit, input.candidate_commit
        ));
    }
    if input.candidate_tag_commit != input.candidate_commit {
        return Err(format!(
            "candidate tag {} resolves to {}, expected {}",
            evidence.candidate_tag, input.candidate_tag_commit, input.candidate_commit
        ));
    }

    let controller_status = match evaluate_controller_changes(
        &input.candidate_commit,
        &input.controller_revision,
        input.candidate_is_ancestor,
        &input.controller_changed_paths,
    ) {
        ControllerDiffClassification::Identical => "identical",
        ControllerDiffClassification::Compatible => "compatible",
        ControllerDiffClassification::Invalidated { reason, .. } => return Err(reason),
    };

    let expected_inputs_sha256 = hash_build_test_inputs(root, &input.candidate_commit)?;
    if evidence.build_test_inputs_sha256 != expected_inputs_sha256 {
        return Err(format!(
            "build/test inputs digest mismatch: evidence={}, expected={expected_inputs_sha256}",
            evidence.build_test_inputs_sha256
        ));
    }

    let final_inv_bytes = fs::read(&input.final_inventory_path)
        .map_err(|e| format!("cannot read final inventory.json: {e}"))?;
    let candidate_inv_bytes = fs::read(&input.candidate_inventory_path)
        .map_err(|e| format!("cannot read candidate inventory.json: {e}"))?;
    let (final_images, final_inv_sha256) = canonicalize_inventory(&final_inv_bytes)?;
    let (_, candidate_inv_sha256) = canonicalize_inventory(&candidate_inv_bytes)?;
    if final_inv_sha256 != candidate_inv_sha256 {
        return Err(
            "final staged image inventory does not match candidate release's immutable platform digests"
                .into(),
        );
    }
    if evidence.image_inventory_sha256 != final_inv_sha256 {
        return Err(
            "qualification evidence image_inventory_sha256 does not match the staged final inventory"
                .into(),
        );
    }

    if input.candidate_ci_run.id != evidence.candidate_ci_run.id {
        return Err(format!(
            "candidate CI run ID {} does not match evidence run ID {}",
            input.candidate_ci_run.id, evidence.candidate_ci_run.id
        ));
    }
    let evaluated_at = parse_timestamp(&input.evaluated_at, "evaluated_at")?;
    let effective_max_age = input.max_age_hours.min(evidence.max_age_hours);
    let verified_candidate_run = verify_candidate_ci_run(
        &input.candidate_ci_run,
        &input.candidate_ci_jobs,
        &evidence.candidate_tag,
        &input.candidate_commit,
        evaluated_at,
        effective_max_age,
    )?;

    verify_final_ci_run(
        &input.final_ci_run,
        &input.final_ci_jobs,
        &input.final_tag,
        &input.candidate_commit,
        false,
    )?;

    Ok(QualificationEvidence {
        schema_version: SCHEMA_VERSION,
        final_tag: input.final_tag.clone(),
        candidate_tag: evidence.candidate_tag,
        candidate_commit: input.candidate_commit.clone(),
        controller_revision: input.controller_revision.clone(),
        controller_policy_sha256: input.controller_policy_sha256.clone(),
        controller_change_status: controller_status.into(),
        image_source_commit: evidence.image_source_commit,
        image_inventory_sha256: final_inv_sha256,
        image_inventory: final_images,
        build_test_inputs_sha256: expected_inputs_sha256,
        candidate_ci_run: verified_candidate_run,
        candidate_release: CandidateRelease {
            tag: evidence.candidate_release.tag,
            is_prerelease: evidence.candidate_release.is_prerelease,
            inventory_asset_sha256: sha256_hex(&candidate_inv_bytes),
        },
        max_age_hours: effective_max_age,
        evaluated_at: input.evaluated_at.clone(),
    })
}

pub fn verify_from_json(root: &Path, bytes: &[u8]) -> Result<QualificationEvidence, String> {
    let input: VerifyInput = serde_json::from_slice(bytes)
        .map_err(|e| format!("invalid qualification verify input: {e}"))?;
    verify(root, &input)
}

/// Verify that a final release that did NOT reuse RC qualification executed
/// full qualification and fresh final-artifact verification in its own
/// `CI / Bundle` push run.
pub fn verify_full(input: &VerifyFullInput) -> Result<FullQualificationSummary, String> {
    if !is_final_release_tag(&input.final_tag) {
        return Err(format!(
            "{} is not a final v0.1 release tag",
            input.final_tag
        ));
    }
    if !is_hex(&input.candidate_commit, 40) {
        return Err("candidate commit is not a valid 40-character hex SHA".into());
    }
    let verified_checks = verify_final_ci_run(
        &input.final_ci_run,
        &input.final_ci_jobs,
        &input.final_tag,
        &input.candidate_commit,
        true,
    )?;
    Ok(FullQualificationSummary {
        mode: "full".into(),
        final_tag: input.final_tag.clone(),
        candidate_commit: input.candidate_commit.clone(),
        final_ci_run_id: input.final_ci_run.id,
        verified_checks,
    })
}

pub fn verify_full_from_json(bytes: &[u8]) -> Result<FullQualificationSummary, String> {
    let input: VerifyFullInput = serde_json::from_slice(bytes)
        .map_err(|e| format!("invalid full-qualification verify input: {e}"))?;
    verify_full(&input)
}
