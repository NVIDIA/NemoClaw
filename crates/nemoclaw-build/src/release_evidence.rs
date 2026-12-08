// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Public artifact-readiness expansion for `release-evidence.json`.
//!
//! This module constructs the `artifact_readiness` section exclusively from an
//! explicit allowlist of non-scanning inputs and renders the matching
//! public-safe Markdown summary. Protected security-scanning evaluation and
//! its evidence remain in their separate path and must never enter this module.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

/// Schema version for `release-evidence.json`'s `artifact_readiness` object.
pub const SCHEMA_VERSION: u8 = 1;

/// Fixed scope identifier clarifying this receipt covers artifact readiness only.
pub const SCOPE: &str = "artifact_readiness";

/// Explicit public disclaimer included in both the JSON receipt and Markdown summary.
pub const SCOPE_NOTICE: &str = "Public artifact qualification and preparation summary only. Passing artifact readiness does not establish comprehensive release readiness or authorize publication; separate protected gates still apply and are excluded from this receipt.";

/// Required CLI bundle platforms for every v1 release.
pub const PLATFORMS: [&str; 4] = [
    "linux_arm64",
    "linux_amd64",
    "darwin_arm64",
    "windows_amd64",
];

/// Platforms whose CLI executables require OS code signing on a final release.
const SIGNED_PLATFORMS: [&str; 2] = ["darwin_arm64", "windows_amd64"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadinessStatus {
    Passed,
    Pending,
    Missing,
    Failed,
    Unknown,
    Invalidated,
    NotApplicable,
    NotImplemented,
}

impl ReadinessStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Passed => "passed",
            Self::Pending => "pending",
            Self::Missing => "missing",
            Self::Failed => "failed",
            Self::Unknown => "unknown",
            Self::Invalidated => "invalidated",
            Self::NotApplicable => "not_applicable",
            Self::NotImplemented => "not_implemented",
        }
    }

    /// True when the status may proceed past the staging job (either fully
    /// passed for a release candidate, or pending final attestations for a
    /// final release).
    pub fn is_staged_acceptable(self) -> bool {
        matches!(self, Self::Passed | Self::Pending)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReleaseKind {
    Final,
    ReleaseCandidate,
}

impl ReleaseKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Final => "final",
            Self::ReleaseCandidate => "release_candidate",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QualificationMode {
    CurrentTagRun,
    ReusedRc,
}

impl QualificationMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::CurrentTagRun => "current_tag_run",
            Self::ReusedRc => "reused_rc",
        }
    }
}

/// Explicit allowlist of non-scanning inputs for building `artifact_readiness`.
/// Unknown fields are rejected so arbitrary job outputs or security-scanning
/// fields cannot enter the public receipt.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArtifactReadinessInput {
    pub repository: String,
    pub version: String,
    pub commit: String,
    pub controller_revision: String,
    pub staging_run: RunReferenceInput,
    #[serde(default)]
    pub qualification: Option<QualificationInput>,
    #[serde(default)]
    pub preflight: Option<PreflightInput>,
    #[serde(default)]
    pub artifact_preparation: Option<ArtifactPreparationInput>,
    #[serde(default)]
    pub signing_jobs: Option<SigningJobsInput>,
    #[serde(default)]
    pub attestation_job_result: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunReferenceInput {
    pub url: String,
    pub run_id: u64,
    pub run_attempt: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QualificationInput {
    pub mode: QualificationMode,
    #[serde(default)]
    pub source: Option<QualificationSourceInput>,
    #[serde(default)]
    pub final_artifact_build: Option<FinalArtifactBuildInput>,
    #[serde(default)]
    pub reused_checks: Vec<String>,
    #[serde(default)]
    pub current_run_checks: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QualificationSourceInput {
    pub workflow: String,
    #[serde(default)]
    pub run_id: Option<u64>,
    #[serde(default)]
    pub run_attempt: Option<u64>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub event: Option<String>,
    #[serde(default)]
    pub git_ref: Option<String>,
    #[serde(default)]
    pub commit: Option<String>,
    #[serde(default)]
    pub conclusion: Option<String>,
    #[serde(default)]
    pub source_tag: Option<String>,
    #[serde(default)]
    pub image_source_commit: Option<String>,
    #[serde(default)]
    pub inputs_sha256: Option<String>,
    #[serde(default)]
    pub expected_inputs_sha256: Option<String>,
    #[serde(default)]
    pub expired: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FinalArtifactBuildInput {
    pub workflow: String,
    #[serde(default)]
    pub run_id: Option<u64>,
    #[serde(default)]
    pub run_attempt: Option<u64>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub event: Option<String>,
    #[serde(default)]
    pub git_ref: Option<String>,
    #[serde(default)]
    pub commit: Option<String>,
    #[serde(default)]
    pub conclusion: Option<String>,
    #[serde(default)]
    pub bundles: BTreeMap<String, BundleArtifactRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BundleArtifactRef {
    pub artifact_id: u64,
    pub attempt: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PreflightInput {
    #[serde(default)]
    pub capability: Option<String>,
    #[serde(default)]
    pub job_result: Option<String>,
    #[serde(default)]
    pub controller_revision: Option<String>,
    #[serde(default)]
    pub candidate_commit: Option<String>,
    #[serde(default)]
    pub image_source_commit: Option<String>,
    #[serde(default)]
    pub final_version: Option<String>,
    #[serde(default)]
    pub run_attempt: Option<u64>,
    #[serde(default)]
    pub versions_json_sha256: Option<String>,
    #[serde(default)]
    pub checked_images: Vec<String>,
    #[serde(default)]
    pub preflight_identity_sha256: Option<String>,
    #[serde(default)]
    pub staging_identity_sha256: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArtifactPreparationInput {
    #[serde(default)]
    pub image_selection_job_result: Option<String>,
    #[serde(default)]
    pub image_build_job_result: Option<String>,
    #[serde(default)]
    pub runtime_images_job_result: Option<String>,
    #[serde(default)]
    pub image_source_commit: Option<String>,
    #[serde(default)]
    pub images_rebuilt: Option<bool>,
    #[serde(default)]
    pub image_count: Option<usize>,
    #[serde(default)]
    pub agent_metadata_count: Option<usize>,
    #[serde(default)]
    pub inventory_sha256: Option<String>,
    #[serde(default)]
    pub version_pins_sha256: Option<String>,
    #[serde(default)]
    pub versions_json_sha256: Option<String>,
    #[serde(default)]
    pub sha256sums_sha256: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SigningJobsInput {
    #[serde(default)]
    pub sign_windows: Option<String>,
    #[serde(default)]
    pub sign_macos: Option<String>,
    #[serde(default)]
    pub windows_installer: Option<String>,
    #[serde(default)]
    pub macos_installer: Option<String>,
    #[serde(default)]
    pub sign_macos_installer: Option<String>,
}

/// Output `artifact_readiness` object embedded inside `release-evidence.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactReadiness {
    pub schema_version: u8,
    pub scope: String,
    pub scope_notice: String,
    pub status: ReadinessStatus,
    pub reasons: Vec<String>,
    pub identity: BoundIdentity,
    pub sections: ReadinessSections,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoundIdentity {
    pub repository: String,
    pub version: String,
    pub final_version: String,
    pub release_kind: ReleaseKind,
    pub commit: String,
    pub controller_revision: String,
    pub staging_run: RunReferenceInput,
    pub artifacts: BoundArtifacts,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoundArtifacts {
    pub sha256sums_sha256: Option<String>,
    pub version_pins_sha256: Option<String>,
    pub inventory_sha256: Option<String>,
    pub versions_json_sha256: Option<String>,
    pub image_source_commit: Option<String>,
    pub archives: Vec<ArtifactDigestEntry>,
    pub installers: Vec<ArtifactDigestEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactDigestEntry {
    pub platform: String,
    pub file: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadinessSections {
    pub qualification: QualificationSection,
    pub preflight: PreflightSection,
    pub artifact_preparation: ArtifactPreparationSection,
    pub signing: SigningSection,
    pub checksum_verification: ChecksumVerificationSection,
    pub attestation_verification: AttestationVerificationSection,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QualificationSection {
    pub status: ReadinessStatus,
    pub mode: Option<QualificationMode>,
    pub source: Option<QualificationSourceSummary>,
    pub final_artifact_build: Option<FinalArtifactBuildSummary>,
    pub reused_checks: Vec<String>,
    pub current_run_checks: Vec<String>,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QualificationSourceSummary {
    pub workflow: String,
    pub run_id: Option<u64>,
    pub run_attempt: Option<u64>,
    pub url: Option<String>,
    pub event: Option<String>,
    pub git_ref: Option<String>,
    pub commit: Option<String>,
    pub conclusion: Option<String>,
    pub source_tag: Option<String>,
    pub image_source_commit: Option<String>,
    pub inputs_sha256: Option<String>,
    pub expired: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FinalArtifactBuildSummary {
    pub workflow: String,
    pub run_id: Option<u64>,
    pub run_attempt: Option<u64>,
    pub url: Option<String>,
    pub event: Option<String>,
    pub git_ref: Option<String>,
    pub commit: Option<String>,
    pub conclusion: Option<String>,
    pub bundles: BTreeMap<String, BundleArtifactRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreflightSection {
    pub status: ReadinessStatus,
    pub controller_revision: Option<String>,
    pub candidate_commit: Option<String>,
    pub image_source_commit: Option<String>,
    pub final_version: Option<String>,
    pub run_attempt: Option<u64>,
    pub versions_json_sha256: Option<String>,
    pub checked_images: Vec<String>,
    pub preflight_identity_sha256: Option<String>,
    pub staging_identity_sha256: Option<String>,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactPreparationSection {
    pub status: ReadinessStatus,
    pub image_source_commit: Option<String>,
    pub images_rebuilt: Option<bool>,
    pub runtime_images_built: bool,
    pub image_count: Option<usize>,
    pub agent_metadata_count: Option<usize>,
    pub inventory_sha256: Option<String>,
    pub version_pins_sha256: Option<String>,
    pub versions_json_sha256: Option<String>,
    pub sha256sums_sha256: Option<String>,
    pub archive_count: usize,
    pub installer_count: usize,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SigningSection {
    pub status: ReadinessStatus,
    pub required: bool,
    pub signed_platforms: Vec<String>,
    pub unsigned_platforms: Vec<String>,
    pub exception_applied: bool,
    pub installers: Vec<InstallerSigningSummary>,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallerSigningSummary {
    pub platform: String,
    pub file: String,
    pub signed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChecksumVerificationSection {
    pub status: ReadinessStatus,
    pub command: String,
    pub verified_files: Vec<String>,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttestationVerificationSection {
    pub status: ReadinessStatus,
    pub required: bool,
    pub expected_files: Vec<String>,
    pub verified_files: Vec<String>,
    pub reasons: Vec<String>,
}

/// Parameters for updating `artifact_readiness` after final-release
/// `gh attestation verify` entries are added to `release-evidence.json`.
#[derive(Debug, Clone)]
pub struct AttestationUpdate<'a> {
    pub repository: &'a str,
    pub version: &'a str,
    pub commit: &'a str,
    pub controller_revision: &'a str,
    pub sha256sums_bytes: &'a [u8],
    pub attest_result: &'a str,
}

#[derive(Debug, Deserialize)]
struct ExistingEvidenceView {
    version: String,
    commit: String,
    run: String,
    signing: ExistingSigning,
    archives: Vec<ExistingArchive>,
    #[serde(default)]
    installers: Vec<ExistingInstaller>,
    #[serde(default)]
    verification: Vec<ExistingVerification>,
}

#[derive(Debug, Deserialize)]
struct ExistingSigning {
    required: bool,
    unsigned: Vec<String>,
    exception: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ExistingArchive {
    platform: String,
    archive: String,
    sha256: String,
    signed: Vec<ExistingSignedFile>,
    signature_verification: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ExistingSignedFile {
    path: String,
    sha256: String,
}

#[derive(Debug, Deserialize)]
struct ExistingInstaller {
    platform: String,
    file: String,
    sha256: String,
    signed: bool,
    signature_verification: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ExistingVerification {
    command: String,
    output: Value,
}

/// Expand an existing `release-evidence.json` document with `artifact_readiness`.
/// Preserves every pre-existing top-level field verbatim.
pub fn expand_evidence(
    evidence_bytes: &[u8],
    input: &ArtifactReadinessInput,
    sha256sums_bytes: Option<&[u8]>,
) -> Result<(Value, ArtifactReadiness), String> {
    let mut doc = parse_evidence_object(evidence_bytes)?;
    let existing: ExistingEvidenceView = serde_json::from_value(Value::Object(doc.clone()))
        .map_err(|error| format!("invalid release-evidence.json: {error}"))?;

    let readiness = evaluate_readiness(&existing, input, sha256sums_bytes);
    doc.insert(
        "artifact_readiness".into(),
        serde_json::to_value(&readiness).map_err(|error| error.to_string())?,
    );
    Ok((Value::Object(doc), readiness))
}

/// Re-evaluate an expanded `release-evidence.json` after final-release
/// provenance attestations are verified, rechecking identity and artifact
/// bindings so stale or drifted receipts cannot pass.
pub fn update_attestations(
    evidence_bytes: &[u8],
    update: &AttestationUpdate<'_>,
) -> Result<(Value, ArtifactReadiness), String> {
    let mut doc = parse_evidence_object(evidence_bytes)?;
    let existing: ExistingEvidenceView = serde_json::from_value(Value::Object(doc.clone()))
        .map_err(|error| format!("invalid release-evidence.json: {error}"))?;

    let mut readiness: ArtifactReadiness = doc
        .get("artifact_readiness")
        .cloned()
        .ok_or_else(|| "release-evidence.json has no artifact_readiness section".to_owned())
        .and_then(|value| {
            serde_json::from_value(value)
                .map_err(|error| format!("invalid artifact_readiness section: {error}"))
        })?;

    let mut top_reasons = Vec::new();
    let mut identity_status = ReadinessStatus::Passed;

    let (release_kind, final_version) = match parse_release_tag(update.version) {
        Some(parsed) => parsed,
        None => {
            identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
            top_reasons.push(format!("invalid release tag {:?}", update.version));
            (ReleaseKind::Final, update.version.to_owned())
        }
    };

    if !is_hex(update.commit, 40) {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push("expected commit is not a 40-character lowercase SHA-1 hash".into());
    }
    if !is_hex(update.controller_revision, 40) {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons
            .push("expected controller revision is not a 40-character lowercase SHA-1 hash".into());
    }

    if existing.version != update.version || readiness.identity.version != update.version {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push(format!(
            "release-evidence.json version {:?} does not match expected {:?}",
            existing.version, update.version
        ));
    }
    if existing.commit != update.commit || readiness.identity.commit != update.commit {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push(format!(
            "release-evidence.json commit {:?} does not match expected {:?}",
            existing.commit, update.commit
        ));
    }
    if readiness.identity.controller_revision != update.controller_revision {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push(format!(
            "controller revision {:?} does not match expected {:?}",
            readiness.identity.controller_revision, update.controller_revision
        ));
    }
    if readiness.identity.repository != update.repository {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push(format!(
            "repository {:?} does not match expected {:?}",
            readiness.identity.repository, update.repository
        ));
    }
    if readiness.identity.final_version != final_version {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push(format!(
            "final version {:?} does not match expected {:?}",
            readiness.identity.final_version, final_version
        ));
    }

    let current_sums_sha = sha256_hex(update.sha256sums_bytes);
    if readiness.identity.artifacts.sha256sums_sha256.as_deref() != Some(current_sums_sha.as_str())
    {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push("SHA256SUMS digest does not match the staged release evidence".into());
    }

    if let Err(reason) = verify_sha256sums_match(&existing, update.sha256sums_bytes) {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push(reason);
    }

    let expected_archives = collect_archive_digests(&existing);
    if readiness.identity.artifacts.archives != expected_archives {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push("archive identities changed after staging".into());
    }
    let expected_installers = collect_installer_digests(&existing);
    if readiness.identity.artifacts.installers != expected_installers {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push("installer identities changed after staging".into());
    }

    // Re-evaluate signing, checksum, and attestation sections from current evidence.
    readiness.sections.signing = evaluate_signing(&existing, release_kind, None);
    readiness.sections.checksum_verification = evaluate_checksum_verification(&existing);
    readiness.sections.attestation_verification = evaluate_attestation_verification(
        &existing,
        release_kind,
        update.repository,
        Some(update.attest_result),
        true,
    );

    let (overall_status, overall_reasons) =
        aggregate_overall(identity_status, top_reasons, &readiness.sections);
    readiness.status = overall_status;
    readiness.reasons = overall_reasons;

    doc.insert(
        "artifact_readiness".into(),
        serde_json::to_value(&readiness).map_err(|error| error.to_string())?,
    );
    Ok((Value::Object(doc), readiness))
}

/// Render a public-safe Markdown summary directly from `ArtifactReadiness`.
/// Contains no security-scanning information and no raw OCI image digests.
pub fn render_summary(readiness: &ArtifactReadiness) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "## Artifact Readiness Summary");
    let _ = writeln!(out);
    let _ = writeln!(
        out,
        "**Status:** `{}` (`{}` only)",
        readiness.status.as_str(),
        readiness.scope
    );
    let _ = writeln!(out);
    let _ = writeln!(out, "> {}", readiness.scope_notice);
    let _ = writeln!(out);

    let id = &readiness.identity;
    let _ = writeln!(out, "| Identity | Value |");
    let _ = writeln!(out, "| --- | --- |");
    let _ = writeln!(
        out,
        "| Version | `{}` ({}) |",
        id.version,
        id.release_kind.as_str()
    );
    let _ = writeln!(out, "| Candidate commit | `{}` |", id.commit);
    let _ = writeln!(
        out,
        "| Controller revision | `{}` |",
        id.controller_revision
    );
    let _ = writeln!(
        out,
        "| Staging run | [run {} attempt {}]({}) |",
        id.staging_run.run_id, id.staging_run.run_attempt, id.staging_run.url
    );
    let _ = writeln!(
        out,
        "| Image source commit | {} |",
        format_code_opt(id.artifacts.image_source_commit.as_deref())
    );
    let _ = writeln!(
        out,
        "| `versions.json` SHA-256 | {} |",
        format_code_opt(id.artifacts.versions_json_sha256.as_deref())
    );
    let _ = writeln!(
        out,
        "| `version-pins.json` SHA-256 | {} |",
        format_code_opt(id.artifacts.version_pins_sha256.as_deref())
    );
    let _ = writeln!(
        out,
        "| `inventory.json` SHA-256 | {} |",
        format_code_opt(id.artifacts.inventory_sha256.as_deref())
    );
    let _ = writeln!(
        out,
        "| `SHA256SUMS` SHA-256 | {} |",
        format_code_opt(id.artifacts.sha256sums_sha256.as_deref())
    );
    let _ = writeln!(out);

    let s = &readiness.sections;
    let _ = writeln!(out, "| Section | Status | Source and details |");
    let _ = writeln!(out, "| --- | --- | --- |");
    let _ = writeln!(
        out,
        "| Qualification | `{}` | {} |",
        s.qualification.status.as_str(),
        describe_qualification(&s.qualification)
    );
    let _ = writeln!(
        out,
        "| Preflight | `{}` | {} |",
        s.preflight.status.as_str(),
        describe_preflight(&s.preflight)
    );
    let _ = writeln!(
        out,
        "| Artifact preparation | `{}` | {} |",
        s.artifact_preparation.status.as_str(),
        describe_preparation(&s.artifact_preparation)
    );
    let _ = writeln!(
        out,
        "| Signing | `{}` | {} |",
        s.signing.status.as_str(),
        describe_signing(&s.signing)
    );
    let _ = writeln!(
        out,
        "| Checksum verification | `{}` | {} |",
        s.checksum_verification.status.as_str(),
        describe_checksums(&s.checksum_verification)
    );
    let _ = writeln!(
        out,
        "| Attestation verification | `{}` | {} |",
        s.attestation_verification.status.as_str(),
        describe_attestations(&s.attestation_verification)
    );

    if !readiness.reasons.is_empty() {
        let _ = writeln!(out);
        let _ = writeln!(out, "### Status Notes");
        let _ = writeln!(out);
        for reason in &readiness.reasons {
            let _ = writeln!(out, "- {reason}");
        }
    }

    out
}

fn parse_evidence_object(bytes: &[u8]) -> Result<Map<String, Value>, String> {
    let value: Value = serde_json::from_slice(bytes)
        .map_err(|error| format!("cannot parse release-evidence.json: {error}"))?;
    match value {
        Value::Object(map) => Ok(map),
        _ => Err("release-evidence.json must be a JSON object".into()),
    }
}

fn evaluate_readiness(
    existing: &ExistingEvidenceView,
    input: &ArtifactReadinessInput,
    sha256sums_bytes: Option<&[u8]>,
) -> ArtifactReadiness {
    let mut identity_status = ReadinessStatus::Passed;
    let mut top_reasons = Vec::new();

    let (release_kind, final_version) = match parse_release_tag(&input.version) {
        Some(parsed) => parsed,
        None => {
            identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
            top_reasons.push(format!("invalid release tag {:?}", input.version));
            (ReleaseKind::Final, input.version.clone())
        }
    };

    if input.repository.trim().is_empty() || !input.repository.contains('/') {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push(format!("invalid repository {:?}", input.repository));
    }
    if !is_hex(&input.commit, 40) {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push("candidate commit is not a 40-character lowercase SHA-1 hash".into());
    }
    if !is_hex(&input.controller_revision, 40) {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push("controller revision is not a 40-character lowercase SHA-1 hash".into());
    }
    if input.staging_run.run_id == 0
        || input.staging_run.run_attempt == 0
        || input.staging_run.url.trim().is_empty()
    {
        identity_status = combine_status(identity_status, ReadinessStatus::Missing);
        top_reasons.push("staging run identity is incomplete".into());
    }

    if existing.version != input.version {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push(format!(
            "release-evidence.json version {:?} does not match input version {:?}",
            existing.version, input.version
        ));
    }
    if existing.commit != input.commit {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push(format!(
            "release-evidence.json commit {:?} does not match input commit {:?}",
            existing.commit, input.commit
        ));
    }
    if existing.run != input.staging_run.url {
        identity_status = combine_status(identity_status, ReadinessStatus::Invalidated);
        top_reasons.push(format!(
            "release-evidence.json run {:?} does not match staging run URL {:?}",
            existing.run, input.staging_run.url
        ));
    }

    let expected_image_source = input
        .artifact_preparation
        .as_ref()
        .and_then(|prep| prep.image_source_commit.as_deref());
    let expected_versions_sha = input
        .artifact_preparation
        .as_ref()
        .and_then(|prep| prep.versions_json_sha256.as_deref());

    let qualification = evaluate_qualification(
        input.qualification.as_ref(),
        &input.version,
        &final_version,
        release_kind,
        &input.commit,
        expected_image_source,
    );
    let preflight = evaluate_preflight(
        input.preflight.as_ref(),
        &input.controller_revision,
        &input.commit,
        &final_version,
        expected_image_source,
        expected_versions_sha,
    );
    let artifact_preparation = evaluate_artifact_preparation(
        input.artifact_preparation.as_ref(),
        existing,
        &input.version,
        &input.commit,
        sha256sums_bytes,
    );
    let signing = evaluate_signing(existing, release_kind, input.signing_jobs.as_ref());
    let checksum_verification = evaluate_checksum_verification(existing);
    let attestation_verification = evaluate_attestation_verification(
        existing,
        release_kind,
        &input.repository,
        input.attestation_job_result.as_deref(),
        false,
    );

    let sections = ReadinessSections {
        qualification,
        preflight,
        artifact_preparation,
        signing,
        checksum_verification,
        attestation_verification,
    };

    let (status, reasons) = aggregate_overall(identity_status, top_reasons, &sections);

    let identity = BoundIdentity {
        repository: input.repository.clone(),
        version: input.version.clone(),
        final_version,
        release_kind,
        commit: input.commit.clone(),
        controller_revision: input.controller_revision.clone(),
        staging_run: input.staging_run.clone(),
        artifacts: BoundArtifacts {
            sha256sums_sha256: sections.artifact_preparation.sha256sums_sha256.clone(),
            version_pins_sha256: sections.artifact_preparation.version_pins_sha256.clone(),
            inventory_sha256: sections.artifact_preparation.inventory_sha256.clone(),
            versions_json_sha256: sections.artifact_preparation.versions_json_sha256.clone(),
            image_source_commit: sections.artifact_preparation.image_source_commit.clone(),
            archives: collect_archive_digests(existing),
            installers: collect_installer_digests(existing),
        },
    };

    ArtifactReadiness {
        schema_version: SCHEMA_VERSION,
        scope: SCOPE.into(),
        scope_notice: SCOPE_NOTICE.into(),
        status,
        reasons,
        identity,
        sections,
    }
}

fn evaluate_qualification(
    input: Option<&QualificationInput>,
    version: &str,
    final_version: &str,
    release_kind: ReleaseKind,
    commit: &str,
    expected_image_source: Option<&str>,
) -> QualificationSection {
    let Some(input) = input else {
        return QualificationSection {
            status: ReadinessStatus::Missing,
            mode: None,
            source: None,
            final_artifact_build: None,
            reused_checks: Vec::new(),
            current_run_checks: Vec::new(),
            reasons: vec!["qualification evidence is missing".into()],
        };
    };

    let mut status = ReadinessStatus::Passed;
    let mut reasons = Vec::new();

    if input.mode == QualificationMode::ReusedRc && release_kind != ReleaseKind::Final {
        status = combine_status(status, ReadinessStatus::Invalidated);
        reasons.push("reused_rc qualification mode is only valid for final releases".into());
    }

    let source_summary = match &input.source {
        None => {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push("qualification source run evidence is missing".into());
            None
        }
        Some(src) => {
            if src.workflow.trim().is_empty()
                || src.run_id.unwrap_or(0) == 0
                || src.run_attempt.unwrap_or(0) == 0
                || src.url.as_deref().unwrap_or("").trim().is_empty()
            {
                status = combine_status(status, ReadinessStatus::Missing);
                reasons.push("qualification source run identity is incomplete".into());
            }

            let conclusion_status = classify_conclusion(src.conclusion.as_deref());
            if conclusion_status != ReadinessStatus::Passed {
                status = combine_status(status, conclusion_status);
                reasons.push(format!(
                    "qualification source run conclusion is {:?} ({})",
                    src.conclusion.as_deref().unwrap_or("none"),
                    conclusion_status.as_str()
                ));
            }

            if src.expired {
                status = combine_status(status, ReadinessStatus::Invalidated);
                reasons.push("qualification source evidence is expired".into());
            }

            match src.commit.as_deref() {
                None => {
                    status = combine_status(status, ReadinessStatus::Missing);
                    reasons.push("qualification source commit is missing".into());
                }
                Some(src_commit) if src_commit != commit => {
                    status = combine_status(status, ReadinessStatus::Invalidated);
                    reasons.push(format!(
                        "qualification source commit {src_commit} does not match candidate commit {commit}"
                    ));
                }
                _ => {}
            }

            match src.event.as_deref() {
                None => {
                    status = combine_status(status, ReadinessStatus::Missing);
                    reasons.push("qualification source event is missing".into());
                }
                Some("push") => {}
                Some(other) => {
                    status = combine_status(status, ReadinessStatus::Invalidated);
                    reasons.push(format!(
                        "qualification source event must be \"push\", found {other:?}"
                    ));
                }
            }

            match (
                src.inputs_sha256.as_deref(),
                src.expected_inputs_sha256.as_deref(),
            ) {
                (Some(actual), Some(expected)) => {
                    if !is_hex(actual, 64) || !is_hex(expected, 64) || actual != expected {
                        status = combine_status(status, ReadinessStatus::Invalidated);
                        reasons.push(
                            "qualification inputs digest does not match current inputs".into(),
                        );
                    }
                }
                (Some(_), None) | (None, Some(_)) => {
                    status = combine_status(status, ReadinessStatus::Missing);
                    reasons.push("qualification inputs comparison digest is incomplete".into());
                }
                (None, None) => {}
            }

            match input.mode {
                QualificationMode::CurrentTagRun => {
                    match src.git_ref.as_deref() {
                        None => {
                            status = combine_status(status, ReadinessStatus::Missing);
                            reasons.push("qualification source git ref is missing".into());
                        }
                        Some(git_ref) if git_ref != version => {
                            status = combine_status(status, ReadinessStatus::Invalidated);
                            reasons.push(format!(
                                "qualification source ref {git_ref:?} does not match tag {version:?}"
                            ));
                        }
                        _ => {}
                    }
                    if let Some(tag) = src.source_tag.as_deref()
                        && tag != version
                    {
                        status = combine_status(status, ReadinessStatus::Invalidated);
                        reasons.push(format!(
                            "qualification source tag {tag:?} does not match tag {version:?}"
                        ));
                    }
                    if let (Some(src_img), Some(exp_img)) =
                        (src.image_source_commit.as_deref(), expected_image_source)
                        && src_img != exp_img
                    {
                        status = combine_status(status, ReadinessStatus::Invalidated);
                        reasons.push(format!(
                            "qualification image source commit {src_img} does not match {exp_img}"
                        ));
                    }
                }
                QualificationMode::ReusedRc => {
                    let expected_prefix = format!("{final_version}-");
                    match src.source_tag.as_deref() {
                        None => {
                            status = combine_status(status, ReadinessStatus::Missing);
                            reasons.push("reused_rc source_tag is missing".into());
                        }
                        Some(rc_tag) => {
                            if !rc_tag.starts_with(&expected_prefix)
                                || rc_tag.len() <= expected_prefix.len()
                            {
                                status = combine_status(status, ReadinessStatus::Invalidated);
                                reasons.push(format!(
                                    "reused_rc source tag {rc_tag:?} is not a release candidate of {final_version:?}"
                                ));
                            }
                            if src.git_ref.as_deref() != Some(rc_tag) {
                                status = combine_status(status, ReadinessStatus::Invalidated);
                                reasons.push(format!(
                                    "reused_rc git ref {:?} does not match source tag {rc_tag:?}",
                                    src.git_ref
                                ));
                            }
                        }
                    }
                    match (src.image_source_commit.as_deref(), expected_image_source) {
                        (None, _) => {
                            status = combine_status(status, ReadinessStatus::Missing);
                            reasons.push("reused_rc image_source_commit is missing".into());
                        }
                        (Some(src_img), Some(exp_img)) if src_img != exp_img => {
                            status = combine_status(status, ReadinessStatus::Invalidated);
                            reasons.push(format!(
                                "reused_rc image source commit {src_img} does not match {exp_img}"
                            ));
                        }
                        (Some(src_img), _) if !is_hex(src_img, 40) => {
                            status = combine_status(status, ReadinessStatus::Invalidated);
                            reasons.push("reused_rc image_source_commit is malformed".into());
                        }
                        _ => {}
                    }
                    if input.reused_checks.is_empty() {
                        status = combine_status(status, ReadinessStatus::Missing);
                        reasons.push("reused_rc must list reused_checks".into());
                    }
                }
            }

            Some(QualificationSourceSummary {
                workflow: src.workflow.clone(),
                run_id: src.run_id,
                run_attempt: src.run_attempt,
                url: src.url.clone(),
                event: src.event.clone(),
                git_ref: src.git_ref.clone(),
                commit: src.commit.clone(),
                conclusion: src.conclusion.clone(),
                source_tag: src.source_tag.clone(),
                image_source_commit: src.image_source_commit.clone(),
                inputs_sha256: src.inputs_sha256.clone(),
                expired: src.expired,
            })
        }
    };

    let build_summary = match &input.final_artifact_build {
        None => {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push("final artifact build run evidence is missing".into());
            None
        }
        Some(build) => {
            if build.workflow.trim().is_empty()
                || build.run_id.unwrap_or(0) == 0
                || build.run_attempt.unwrap_or(0) == 0
                || build.url.as_deref().unwrap_or("").trim().is_empty()
            {
                status = combine_status(status, ReadinessStatus::Missing);
                reasons.push("final artifact build run identity is incomplete".into());
            }

            let conclusion_status = classify_conclusion(build.conclusion.as_deref());
            if conclusion_status != ReadinessStatus::Passed {
                status = combine_status(status, conclusion_status);
                reasons.push(format!(
                    "final artifact build conclusion is {:?} ({})",
                    build.conclusion.as_deref().unwrap_or("none"),
                    conclusion_status.as_str()
                ));
            }

            match build.commit.as_deref() {
                None => {
                    status = combine_status(status, ReadinessStatus::Missing);
                    reasons.push("final artifact build commit is missing".into());
                }
                Some(build_commit) if build_commit != commit => {
                    status = combine_status(status, ReadinessStatus::Invalidated);
                    reasons.push(format!(
                        "final artifact build commit {build_commit} does not match candidate commit {commit}"
                    ));
                }
                _ => {}
            }

            match build.git_ref.as_deref() {
                None => {
                    status = combine_status(status, ReadinessStatus::Missing);
                    reasons.push("final artifact build git ref is missing".into());
                }
                Some(git_ref) if git_ref != version => {
                    status = combine_status(status, ReadinessStatus::Invalidated);
                    reasons.push(format!(
                        "final artifact build ref {git_ref:?} does not match tag {version:?}"
                    ));
                }
                _ => {}
            }

            match build.event.as_deref() {
                None => {
                    status = combine_status(status, ReadinessStatus::Missing);
                    reasons.push("final artifact build event is missing".into());
                }
                Some("push") => {}
                Some(other) => {
                    status = combine_status(status, ReadinessStatus::Invalidated);
                    reasons.push(format!(
                        "final artifact build event must be \"push\", found {other:?}"
                    ));
                }
            }

            if input.mode == QualificationMode::CurrentTagRun
                && let Some(src) = &input.source
                && src.run_id.is_some()
                && build.run_id.is_some()
                && src.run_id != build.run_id
            {
                status = combine_status(status, ReadinessStatus::Invalidated);
                reasons.push(
                    "current_tag_run qualification source and artifact build refer to different runs"
                        .into(),
                );
            }

            for platform in PLATFORMS {
                match build.bundles.get(platform) {
                    None => {
                        status = combine_status(status, ReadinessStatus::Missing);
                        reasons.push(format!("missing bundle artifact reference for {platform}"));
                    }
                    Some(bundle) if bundle.artifact_id == 0 || bundle.attempt == 0 => {
                        status = combine_status(status, ReadinessStatus::Invalidated);
                        reasons.push(format!("invalid bundle artifact reference for {platform}"));
                    }
                    Some(_) => {}
                }
            }

            Some(FinalArtifactBuildSummary {
                workflow: build.workflow.clone(),
                run_id: build.run_id,
                run_attempt: build.run_attempt,
                url: build.url.clone(),
                event: build.event.clone(),
                git_ref: build.git_ref.clone(),
                commit: build.commit.clone(),
                conclusion: build.conclusion.clone(),
                bundles: build.bundles.clone(),
            })
        }
    };

    if input.current_run_checks.is_empty() {
        status = combine_status(status, ReadinessStatus::Missing);
        reasons.push("qualification must list current_run_checks".into());
    }

    QualificationSection {
        status,
        mode: Some(input.mode),
        source: source_summary,
        final_artifact_build: build_summary,
        reused_checks: input.reused_checks.clone(),
        current_run_checks: input.current_run_checks.clone(),
        reasons,
    }
}

fn evaluate_preflight(
    input: Option<&PreflightInput>,
    controller_revision: &str,
    candidate_commit: &str,
    final_version: &str,
    expected_image_source: Option<&str>,
    expected_versions_sha: Option<&str>,
) -> PreflightSection {
    let Some(input) = input else {
        return PreflightSection {
            status: ReadinessStatus::Missing,
            controller_revision: None,
            candidate_commit: None,
            image_source_commit: None,
            final_version: None,
            run_attempt: None,
            versions_json_sha256: None,
            checked_images: Vec::new(),
            preflight_identity_sha256: None,
            staging_identity_sha256: None,
            reasons: vec!["preflight evidence is missing".into()],
        };
    };

    if let Some(capability) = input.capability.as_deref() {
        let (status, reason) = match capability {
            "not_implemented" => (
                ReadinessStatus::NotImplemented,
                "early publication preflight capability is not implemented".into(),
            ),
            "not_applicable" => (
                ReadinessStatus::NotApplicable,
                "early publication preflight is not applicable".into(),
            ),
            other => (
                ReadinessStatus::Unknown,
                format!("unrecognized preflight capability state {other:?}"),
            ),
        };
        return PreflightSection {
            status,
            controller_revision: input.controller_revision.clone(),
            candidate_commit: input.candidate_commit.clone(),
            image_source_commit: input.image_source_commit.clone(),
            final_version: input.final_version.clone(),
            run_attempt: input.run_attempt,
            versions_json_sha256: input.versions_json_sha256.clone(),
            checked_images: input.checked_images.clone(),
            preflight_identity_sha256: input.preflight_identity_sha256.clone(),
            staging_identity_sha256: input.staging_identity_sha256.clone(),
            reasons: vec![reason],
        };
    }

    let mut status = ReadinessStatus::Passed;
    let mut reasons = Vec::new();

    let job_status = classify_job_result(input.job_result.as_deref(), false);
    if job_status != ReadinessStatus::Passed {
        status = combine_status(status, job_status);
        reasons.push(format!(
            "preflight job result is {:?} ({})",
            input.job_result.as_deref().unwrap_or("none"),
            job_status.as_str()
        ));
    }

    match input.controller_revision.as_deref() {
        None => {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push("preflight controller_revision is missing".into());
        }
        Some(rev) if !is_hex(rev, 40) || rev != controller_revision => {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push(format!(
                "preflight controller revision {rev:?} does not match {controller_revision:?}"
            ));
        }
        _ => {}
    }

    match input.candidate_commit.as_deref() {
        None => {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push("preflight candidate_commit is missing".into());
        }
        Some(commit) if commit != candidate_commit => {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push(format!(
                "preflight candidate commit {commit:?} does not match {candidate_commit:?}"
            ));
        }
        _ => {}
    }

    match input.final_version.as_deref() {
        None => {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push("preflight final_version is missing".into());
        }
        Some(tag) if tag != final_version => {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push(format!(
                "preflight final version {tag:?} does not match {final_version:?}"
            ));
        }
        _ => {}
    }

    match (input.image_source_commit.as_deref(), expected_image_source) {
        (None, _) => {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push("preflight image_source_commit is missing".into());
        }
        (Some(src), _) if !is_hex(src, 40) => {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push("preflight image_source_commit is malformed".into());
        }
        (Some(src), Some(expected)) if src != expected => {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push(format!(
                "preflight image source commit {src} does not match {expected}"
            ));
        }
        _ => {}
    }

    match (input.versions_json_sha256.as_deref(), expected_versions_sha) {
        (None, _) => {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push("preflight versions_json_sha256 is missing".into());
        }
        (Some(sha), _) if !is_hex(sha, 64) => {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push("preflight versions_json_sha256 is malformed".into());
        }
        (Some(sha), Some(expected)) if sha != expected => {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push("preflight versions.json digest does not match staging".into());
        }
        _ => {}
    }

    if input.run_attempt.unwrap_or(0) == 0 {
        status = combine_status(status, ReadinessStatus::Missing);
        reasons.push("preflight run_attempt is missing".into());
    }
    if input.checked_images.is_empty() {
        status = combine_status(status, ReadinessStatus::Missing);
        reasons.push("preflight checked_images list is empty".into());
    }

    match (
        input.preflight_identity_sha256.as_deref(),
        input.staging_identity_sha256.as_deref(),
    ) {
        (None, _) | (_, None) => {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push("preflight or staging identity SHA-256 is missing".into());
        }
        (Some(pre), Some(staged)) => {
            if !is_hex(pre, 64) || !is_hex(staged, 64) || pre != staged {
                status = combine_status(status, ReadinessStatus::Invalidated);
                reasons
                    .push("preflight checked-inputs identity does not match staged inputs".into());
            }
        }
    }

    PreflightSection {
        status,
        controller_revision: input.controller_revision.clone(),
        candidate_commit: input.candidate_commit.clone(),
        image_source_commit: input.image_source_commit.clone(),
        final_version: input.final_version.clone(),
        run_attempt: input.run_attempt,
        versions_json_sha256: input.versions_json_sha256.clone(),
        checked_images: input.checked_images.clone(),
        preflight_identity_sha256: input.preflight_identity_sha256.clone(),
        staging_identity_sha256: input.staging_identity_sha256.clone(),
        reasons,
    }
}

fn evaluate_artifact_preparation(
    input: Option<&ArtifactPreparationInput>,
    existing: &ExistingEvidenceView,
    version: &str,
    commit: &str,
    sha256sums_bytes: Option<&[u8]>,
) -> ArtifactPreparationSection {
    let Some(input) = input else {
        return ArtifactPreparationSection {
            status: ReadinessStatus::Missing,
            image_source_commit: None,
            images_rebuilt: None,
            runtime_images_built: false,
            image_count: None,
            agent_metadata_count: None,
            inventory_sha256: None,
            version_pins_sha256: None,
            versions_json_sha256: None,
            sha256sums_sha256: sha256sums_bytes.map(sha256_hex),
            archive_count: existing.archives.len(),
            installer_count: existing.installers.len(),
            reasons: vec!["artifact preparation evidence is missing".into()],
        };
    };

    let mut status = ReadinessStatus::Passed;
    let mut reasons = Vec::new();

    let select_status = classify_job_result(input.image_selection_job_result.as_deref(), false);
    if select_status != ReadinessStatus::Passed {
        status = combine_status(status, select_status);
        reasons.push(format!(
            "image selection job result is {:?} ({})",
            input
                .image_selection_job_result
                .as_deref()
                .unwrap_or("none"),
            select_status.as_str()
        ));
    }

    let allow_build_skip = input.images_rebuilt == Some(false);
    let build_status =
        classify_job_result(input.image_build_job_result.as_deref(), allow_build_skip);
    if build_status != ReadinessStatus::Passed {
        status = combine_status(status, build_status);
        reasons.push(format!(
            "image build job result is {:?} ({})",
            input.image_build_job_result.as_deref().unwrap_or("none"),
            build_status.as_str()
        ));
    }

    let runtimes_status = classify_job_result(input.runtime_images_job_result.as_deref(), false);
    let runtime_images_built = runtimes_status == ReadinessStatus::Passed;
    if !runtime_images_built {
        status = combine_status(status, runtimes_status);
        reasons.push(format!(
            "runtime images job result is {:?} ({})",
            input.runtime_images_job_result.as_deref().unwrap_or("none"),
            runtimes_status.as_str()
        ));
    }

    match input.image_source_commit.as_deref() {
        None => {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push("image_source_commit is missing".into());
        }
        Some(src) if !is_hex(src, 40) => {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push("image_source_commit is malformed".into());
        }
        Some(src) if input.images_rebuilt == Some(true) && src != commit => {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push(format!(
                "rebuilt images must originate from candidate commit {commit}, found {src}"
            ));
        }
        _ => {}
    }

    for (label, value) in [
        ("inventory_sha256", input.inventory_sha256.as_deref()),
        ("version_pins_sha256", input.version_pins_sha256.as_deref()),
        (
            "versions_json_sha256",
            input.versions_json_sha256.as_deref(),
        ),
    ] {
        match value {
            None => {
                status = combine_status(status, ReadinessStatus::Missing);
                reasons.push(format!("{label} is missing"));
            }
            Some(sha) if !is_hex(sha, 64) => {
                status = combine_status(status, ReadinessStatus::Invalidated);
                reasons.push(format!("{label} is malformed"));
            }
            Some(_) => {}
        }
    }

    if input.image_count.unwrap_or(0) == 0 {
        status = combine_status(status, ReadinessStatus::Missing);
        reasons.push("staged image count is missing or zero".into());
    }
    if input.agent_metadata_count.unwrap_or(0) == 0 {
        status = combine_status(status, ReadinessStatus::Missing);
        reasons.push("agent metadata count is missing or zero".into());
    }

    let computed_sums_sha = sha256sums_bytes.map(sha256_hex);
    let effective_sums_sha = match (
        computed_sums_sha.as_deref(),
        input.sha256sums_sha256.as_deref(),
    ) {
        (Some(actual), Some(provided)) if actual != provided => {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push("SHA256SUMS digest does not match provided sha256sums_sha256".into());
            Some(actual.to_owned())
        }
        (Some(actual), _) => Some(actual.to_owned()),
        (None, Some(provided)) if is_hex(provided, 64) => Some(provided.to_owned()),
        (None, Some(_)) => {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push("sha256sums_sha256 is malformed".into());
            None
        }
        (None, None) => {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push("SHA256SUMS digest is missing".into());
            None
        }
    };

    // Verify all four CLI platform archives exist with expected names and valid digests.
    let mut seen_platforms = BTreeSet::new();
    for archive in &existing.archives {
        if !seen_platforms.insert(archive.platform.as_str()) {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push(format!("duplicate archive entry for {}", archive.platform));
        }
        let expected_name = format!("nemoclaw-{version}-{}.tar.gz", archive.platform);
        if archive.archive != expected_name {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push(format!(
                "archive name {:?} does not match expected {expected_name:?}",
                archive.archive
            ));
        }
        if !is_hex(&archive.sha256, 64) {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push(format!("archive {} has malformed sha256", archive.archive));
        }
    }
    for platform in PLATFORMS {
        if !seen_platforms.contains(platform) {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push(format!("missing staged CLI archive for {platform}"));
        }
    }

    if let Some(bytes) = sha256sums_bytes
        && let Err(reason) = verify_sha256sums_match(existing, bytes)
    {
        status = combine_status(status, ReadinessStatus::Invalidated);
        reasons.push(reason);
    }

    ArtifactPreparationSection {
        status,
        image_source_commit: input.image_source_commit.clone(),
        images_rebuilt: input.images_rebuilt,
        runtime_images_built,
        image_count: input.image_count,
        agent_metadata_count: input.agent_metadata_count,
        inventory_sha256: input.inventory_sha256.clone(),
        version_pins_sha256: input.version_pins_sha256.clone(),
        versions_json_sha256: input.versions_json_sha256.clone(),
        sha256sums_sha256: effective_sums_sha,
        archive_count: existing.archives.len(),
        installer_count: existing.installers.len(),
        reasons,
    }
}

fn evaluate_signing(
    existing: &ExistingEvidenceView,
    release_kind: ReleaseKind,
    signing_jobs: Option<&SigningJobsInput>,
) -> SigningSection {
    let mut status = ReadinessStatus::Passed;
    let mut reasons = Vec::new();

    let expected_required = release_kind == ReleaseKind::Final;
    if existing.signing.required != expected_required {
        status = combine_status(status, ReadinessStatus::Invalidated);
        reasons.push(format!(
            "signing.required is {}, expected {expected_required} for {}",
            existing.signing.required,
            release_kind.as_str()
        ));
    }

    let unsigned_set: BTreeSet<&str> = existing
        .signing
        .unsigned
        .iter()
        .map(String::as_str)
        .collect();
    let mut signed_platforms = Vec::new();
    let mut unsigned_platforms = Vec::new();

    for platform in SIGNED_PLATFORMS {
        let Some(archive) = existing.archives.iter().find(|a| a.platform == platform) else {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push(format!("signing check missing archive for {platform}"));
            continue;
        };
        if unsigned_set.contains(platform) {
            unsigned_platforms.push(platform.to_owned());
            if !archive.signed.is_empty() || archive.signature_verification.is_some() {
                status = combine_status(status, ReadinessStatus::Invalidated);
                reasons.push(format!(
                    "{platform} is marked unsigned but carries signature evidence"
                ));
            }
        } else {
            signed_platforms.push(platform.to_owned());
            if archive.signed.is_empty() {
                status = combine_status(status, ReadinessStatus::Missing);
                reasons.push(format!(
                    "{platform} is marked signed but lists no signed executables"
                ));
            }
            for entry in &archive.signed {
                if entry.path.trim().is_empty() || !is_hex(&entry.sha256, 64) {
                    status = combine_status(status, ReadinessStatus::Invalidated);
                    reasons.push(format!(
                        "{platform} has malformed signed executable entry {:?}",
                        entry.path
                    ));
                }
            }
            if archive
                .signature_verification
                .as_deref()
                .unwrap_or("")
                .trim()
                .is_empty()
            {
                status = combine_status(status, ReadinessStatus::Missing);
                reasons.push(format!(
                    "{platform} is marked signed but has no signature verification output"
                ));
            }
        }
    }

    let exception_applied = existing
        .signing
        .exception
        .as_deref()
        .is_some_and(|text| !text.trim().is_empty());

    if existing.signing.required && !unsigned_platforms.is_empty() && !exception_applied {
        status = combine_status(status, ReadinessStatus::Failed);
        reasons.push(format!(
            "final release has unsigned platforms ({}) without a release-scoped unsigned exception",
            unsigned_platforms.join(", ")
        ));
    }

    let mut installers = Vec::new();
    for installer in &existing.installers {
        if !is_hex(&installer.sha256, 64) {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push(format!("installer {} has malformed sha256", installer.file));
        }
        if installer.signed {
            if installer
                .signature_verification
                .as_deref()
                .unwrap_or("")
                .trim()
                .is_empty()
            {
                status = combine_status(status, ReadinessStatus::Missing);
                reasons.push(format!(
                    "signed installer {} has no signature verification output",
                    installer.file
                ));
            }
        } else if existing.signing.required {
            status = combine_status(status, ReadinessStatus::Failed);
            reasons.push(format!(
                "final release attaches unsigned installer {}",
                installer.file
            ));
        }
        installers.push(InstallerSigningSummary {
            platform: installer.platform.clone(),
            file: installer.file.clone(),
            signed: installer.signed,
        });
    }

    if let Some(jobs) = signing_jobs {
        for (name, result) in [
            ("sign-windows", jobs.sign_windows.as_deref()),
            ("sign-macos", jobs.sign_macos.as_deref()),
            ("windows-installer", jobs.windows_installer.as_deref()),
            ("macos-installer", jobs.macos_installer.as_deref()),
            ("sign-macos-installer", jobs.sign_macos_installer.as_deref()),
        ] {
            if let Some(result) = result {
                let job_status = classify_job_result(Some(result), true);
                if job_status != ReadinessStatus::Passed {
                    status = combine_status(status, job_status);
                    reasons.push(format!(
                        "signing job {name} result is {result:?} ({})",
                        job_status.as_str()
                    ));
                }
            }
        }
    }

    SigningSection {
        status,
        required: existing.signing.required,
        signed_platforms,
        unsigned_platforms,
        exception_applied,
        installers,
        reasons,
    }
}

fn evaluate_checksum_verification(existing: &ExistingEvidenceView) -> ChecksumVerificationSection {
    const CMD: &str = "sha256sum --check --strict SHA256SUMS";
    let expected: BTreeSet<&str> = existing
        .archives
        .iter()
        .map(|a| a.archive.as_str())
        .chain(existing.installers.iter().map(|i| i.file.as_str()))
        .collect();

    let Some(entry) = existing.verification.iter().find(|v| v.command == CMD) else {
        return ChecksumVerificationSection {
            status: ReadinessStatus::Missing,
            command: CMD.into(),
            verified_files: Vec::new(),
            reasons: vec!["SHA256SUMS verification output is missing".into()],
        };
    };

    let Some(output) = entry.output.as_str() else {
        return ChecksumVerificationSection {
            status: ReadinessStatus::Invalidated,
            command: CMD.into(),
            verified_files: Vec::new(),
            reasons: vec!["SHA256SUMS verification output is not a string".into()],
        };
    };

    let mut status = ReadinessStatus::Passed;
    let mut reasons = Vec::new();
    let mut verified = BTreeSet::new();

    for line in output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let Some((file, outcome)) = line.rsplit_once(": ") else {
            status = combine_status(status, ReadinessStatus::Unknown);
            reasons.push(format!("unrecognized checksum verification line {line:?}"));
            continue;
        };
        match outcome {
            "OK" => {
                verified.insert(file.to_owned());
            }
            "FAILED" => {
                status = combine_status(status, ReadinessStatus::Failed);
                reasons.push(format!("checksum verification failed for {file}"));
            }
            other => {
                status = combine_status(status, ReadinessStatus::Unknown);
                reasons.push(format!(
                    "unrecognized checksum verification status {other:?} for {file}"
                ));
            }
        }
    }

    for file in expected {
        if !verified.contains(file) {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push(format!("checksum verification missing OK entry for {file}"));
        }
    }

    ChecksumVerificationSection {
        status,
        command: CMD.into(),
        verified_files: verified.into_iter().collect(),
        reasons,
    }
}

fn evaluate_attestation_verification(
    existing: &ExistingEvidenceView,
    release_kind: ReleaseKind,
    repository: &str,
    attest_job_result: Option<&str>,
    require_attestations: bool,
) -> AttestationVerificationSection {
    let mut expected: BTreeSet<String> = existing
        .archives
        .iter()
        .map(|a| a.archive.clone())
        .chain(existing.installers.iter().map(|i| i.file.clone()))
        .collect();
    expected.insert("SHA256SUMS".into());
    let expected_files: Vec<String> = expected.iter().cloned().collect();

    let mut verified = BTreeSet::new();
    let mut status = ReadinessStatus::Passed;
    let mut reasons = Vec::new();
    let mut found_any = false;

    for entry in &existing.verification {
        let Some(rest) = entry.command.strip_prefix("gh attestation verify ") else {
            continue;
        };
        found_any = true;
        let parts: Vec<&str> = rest.split_whitespace().collect();
        let parsed = match parts.as_slice() {
            [file, "--repo", repo, "--format", "json"] => Some((*file, *repo)),
            _ => None,
        };
        let Some((file, repo)) = parsed else {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push(format!(
                "unexpected attestation verification command format: {:?}",
                entry.command
            ));
            continue;
        };
        if repo != repository {
            status = combine_status(status, ReadinessStatus::Invalidated);
            reasons.push(format!(
                "attestation verification for {file} checked repo {repo:?}, expected {repository:?}"
            ));
            continue;
        }
        let non_empty_output = match &entry.output {
            Value::Array(items) => !items.is_empty(),
            Value::Object(map) => !map.is_empty(),
            _ => false,
        };
        if !non_empty_output {
            status = combine_status(status, ReadinessStatus::Failed);
            reasons.push(format!(
                "attestation verification for {file} recorded empty output"
            ));
            continue;
        }
        verified.insert(file.to_owned());
    }

    if release_kind == ReleaseKind::ReleaseCandidate {
        if found_any {
            return AttestationVerificationSection {
                status: ReadinessStatus::Invalidated,
                required: false,
                expected_files: Vec::new(),
                verified_files: verified.into_iter().collect(),
                reasons: vec![
                    "release candidates must not carry public Sigstore provenance attestations"
                        .into(),
                ],
            };
        }
        return AttestationVerificationSection {
            status: ReadinessStatus::NotApplicable,
            required: false,
            expected_files: Vec::new(),
            verified_files: Vec::new(),
            reasons: Vec::new(),
        };
    }

    if let Some(result) = attest_job_result {
        let job_status = classify_job_result(Some(result), false);
        if job_status != ReadinessStatus::Passed {
            status = combine_status(status, job_status);
            reasons.push(format!(
                "attestation job result is {result:?} ({})",
                job_status.as_str()
            ));
        }
    }

    let missing: Vec<&String> = expected
        .iter()
        .filter(|file| !verified.contains(file.as_str()))
        .collect();

    if !missing.is_empty() {
        if !require_attestations && attest_job_result.is_none() && status == ReadinessStatus::Passed
        {
            status = ReadinessStatus::Pending;
            reasons.push(
                "final artifact provenance attestations are pending verification before publication"
                    .into(),
            );
        } else if require_attestations || attest_job_result == Some("success") {
            status = combine_status(status, ReadinessStatus::Missing);
            reasons.push(format!(
                "missing attestation verification for: {}",
                missing
                    .iter()
                    .map(|s| s.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
    }

    AttestationVerificationSection {
        status,
        required: true,
        expected_files,
        verified_files: verified.into_iter().collect(),
        reasons,
    }
}

fn verify_sha256sums_match(
    existing: &ExistingEvidenceView,
    sha256sums_bytes: &[u8],
) -> Result<(), String> {
    let text = std::str::from_utf8(sha256sums_bytes)
        .map_err(|_| "SHA256SUMS is not valid UTF-8".to_owned())?;
    let mut listed = BTreeMap::new();
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let Some((digest, file)) = line.split_once("  ") else {
            return Err(format!("malformed SHA256SUMS line {line:?}"));
        };
        if !is_hex(digest, 64) || file.is_empty() || file.contains('/') || file.contains('\\') {
            return Err(format!("invalid SHA256SUMS entry {line:?}"));
        }
        if listed.insert(file.to_owned(), digest.to_owned()).is_some() {
            return Err(format!("duplicate SHA256SUMS entry for {file}"));
        }
    }

    let mut expected_files = BTreeSet::new();
    for archive in &existing.archives {
        expected_files.insert(archive.archive.as_str());
        match listed.get(&archive.archive) {
            None => {
                return Err(format!("SHA256SUMS is missing archive {}", archive.archive));
            }
            Some(digest) if digest != &archive.sha256 => {
                return Err(format!(
                    "SHA256SUMS digest for {} does not match release-evidence.json",
                    archive.archive
                ));
            }
            Some(_) => {}
        }
    }
    for installer in &existing.installers {
        expected_files.insert(installer.file.as_str());
        match listed.get(&installer.file) {
            None => {
                return Err(format!(
                    "SHA256SUMS is missing installer {}",
                    installer.file
                ));
            }
            Some(digest) if digest != &installer.sha256 => {
                return Err(format!(
                    "SHA256SUMS digest for {} does not match release-evidence.json",
                    installer.file
                ));
            }
            Some(_) => {}
        }
    }
    for file in listed.keys() {
        if !expected_files.contains(file.as_str()) {
            return Err(format!(
                "SHA256SUMS lists unexpected file {file} absent from release-evidence.json"
            ));
        }
    }
    Ok(())
}

fn collect_archive_digests(existing: &ExistingEvidenceView) -> Vec<ArtifactDigestEntry> {
    existing
        .archives
        .iter()
        .map(|a| ArtifactDigestEntry {
            platform: a.platform.clone(),
            file: a.archive.clone(),
            sha256: a.sha256.clone(),
        })
        .collect()
}

fn collect_installer_digests(existing: &ExistingEvidenceView) -> Vec<ArtifactDigestEntry> {
    existing
        .installers
        .iter()
        .map(|i| ArtifactDigestEntry {
            platform: i.platform.clone(),
            file: i.file.clone(),
            sha256: i.sha256.clone(),
        })
        .collect()
}

fn aggregate_overall(
    identity_status: ReadinessStatus,
    mut reasons: Vec<String>,
    sections: &ReadinessSections,
) -> (ReadinessStatus, Vec<String>) {
    let section_entries: [(&str, ReadinessStatus, &[String]); 6] = [
        (
            "qualification",
            sections.qualification.status,
            &sections.qualification.reasons,
        ),
        (
            "preflight",
            sections.preflight.status,
            &sections.preflight.reasons,
        ),
        (
            "artifact_preparation",
            sections.artifact_preparation.status,
            &sections.artifact_preparation.reasons,
        ),
        (
            "signing",
            sections.signing.status,
            &sections.signing.reasons,
        ),
        (
            "checksum_verification",
            sections.checksum_verification.status,
            &sections.checksum_verification.reasons,
        ),
        (
            "attestation_verification",
            sections.attestation_verification.status,
            &sections.attestation_verification.reasons,
        ),
    ];

    let mut overall = identity_status;
    for (name, status, section_reasons) in section_entries {
        if status == ReadinessStatus::NotApplicable {
            continue;
        }
        let effective = if status == ReadinessStatus::NotImplemented {
            ReadinessStatus::Pending
        } else {
            status
        };
        overall = combine_status(overall, effective);
        for reason in section_reasons {
            reasons.push(format!("{name}: {reason}"));
        }
    }

    (overall, reasons)
}

fn status_rank(status: ReadinessStatus) -> u8 {
    match status {
        ReadinessStatus::NotApplicable => 0,
        ReadinessStatus::Passed => 1,
        ReadinessStatus::NotImplemented => 2,
        ReadinessStatus::Pending => 3,
        ReadinessStatus::Unknown => 4,
        ReadinessStatus::Missing => 5,
        ReadinessStatus::Failed => 6,
        ReadinessStatus::Invalidated => 7,
    }
}

fn combine_status(left: ReadinessStatus, right: ReadinessStatus) -> ReadinessStatus {
    if status_rank(right) > status_rank(left) {
        right
    } else {
        left
    }
}

fn classify_conclusion(conclusion: Option<&str>) -> ReadinessStatus {
    match conclusion.map(str::trim) {
        Some("success") => ReadinessStatus::Passed,
        Some("failure" | "cancelled" | "timed_out" | "action_required" | "startup_failure") => {
            ReadinessStatus::Failed
        }
        None | Some("" | "pending" | "queued" | "in_progress" | "waiting" | "requested") => {
            ReadinessStatus::Pending
        }
        Some(_) => ReadinessStatus::Unknown,
    }
}

fn classify_job_result(result: Option<&str>, allow_skipped: bool) -> ReadinessStatus {
    match result.map(str::trim) {
        Some("success") => ReadinessStatus::Passed,
        Some("skipped") if allow_skipped => ReadinessStatus::Passed,
        Some("skipped") => ReadinessStatus::Missing,
        Some("failure" | "cancelled" | "timed_out") => ReadinessStatus::Failed,
        Some("pending" | "queued" | "in_progress" | "waiting") => ReadinessStatus::Pending,
        None | Some("") => ReadinessStatus::Missing,
        Some(_) => ReadinessStatus::Unknown,
    }
}

fn parse_release_tag(tag: &str) -> Option<(ReleaseKind, String)> {
    if !tag.starts_with('v')
        || tag.len() < 2
        || !tag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return None;
    }
    match tag.split_once('-') {
        Some((base, suffix)) if !base.is_empty() && !suffix.is_empty() => {
            Some((ReleaseKind::ReleaseCandidate, base.to_owned()))
        }
        Some(_) => None,
        None => Some((ReleaseKind::Final, tag.to_owned())),
    }
}

fn is_hex(text: &str, expected_len: usize) -> bool {
    text.len() == expected_len && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn sha256_hex(bytes: &[u8]) -> String {
    crate::hex(&Sha256::digest(bytes))
}

fn short_hex(value: Option<&str>) -> String {
    match value {
        Some(v) if v.len() >= 12 => format!("`{}`", &v[..12]),
        Some(v) if !v.is_empty() => format!("`{v}`"),
        _ => "none".into(),
    }
}

fn format_code_opt(value: Option<&str>) -> String {
    match value {
        Some(v) if !v.is_empty() => format!("`{v}`"),
        _ => "none".into(),
    }
}

fn describe_qualification(q: &QualificationSection) -> String {
    let Some(mode) = q.mode else {
        return "missing qualification evidence".into();
    };
    let source_desc = match &q.source {
        Some(src) => {
            let run_ref = match (src.run_id, src.run_attempt, src.url.as_deref()) {
                (Some(id), Some(attempt), Some(url)) => {
                    format!("[{} run {id} attempt {attempt}]({url})", src.workflow)
                }
                (Some(id), _, Some(url)) => format!("[{} run {id}]({url})", src.workflow),
                _ => src.workflow.clone(),
            };
            let tag = src
                .source_tag
                .as_deref()
                .or(src.git_ref.as_deref())
                .unwrap_or("unknown");
            format!("{run_ref} (`{tag}`)")
        }
        None => "source run missing".into(),
    };
    let build_desc = match &q.final_artifact_build {
        Some(build) => {
            let count = build.bundles.len();
            match (build.run_id, build.run_attempt, build.url.as_deref()) {
                (Some(id), Some(attempt), Some(url)) => {
                    format!(
                        "[run {id} attempt {attempt}]({url}), {count}/{} bundles",
                        PLATFORMS.len()
                    )
                }
                _ => format!("{count}/{} bundles", PLATFORMS.len()),
            }
        }
        None => "artifact build missing".into(),
    };
    match mode {
        QualificationMode::CurrentTagRun => {
            format!("`{}` — {source_desc}; {build_desc}", mode.as_str())
        }
        QualificationMode::ReusedRc => {
            let reused = if q.reused_checks.is_empty() {
                "none".into()
            } else {
                q.reused_checks.join(", ")
            };
            let current = if q.current_run_checks.is_empty() {
                "none".into()
            } else {
                q.current_run_checks.join(", ")
            };
            format!(
                "`{}` — reused from {source_desc} ({reused}); current-tag build {build_desc} ({current})",
                mode.as_str()
            )
        }
    }
}

fn describe_preflight(p: &PreflightSection) -> String {
    if p.status == ReadinessStatus::NotImplemented {
        return "early publication preflight not implemented".into();
    }
    if p.status == ReadinessStatus::NotApplicable {
        return "not applicable".into();
    }
    let matches = match (
        p.preflight_identity_sha256.as_deref(),
        p.staging_identity_sha256.as_deref(),
    ) {
        (Some(a), Some(b)) if a == b => "matches staging",
        (Some(_), Some(_)) => "mismatch with staging",
        _ => "identity missing",
    };
    format!(
        "controller {}, final tag {}, attempt {}, identity {} ({matches})",
        short_hex(p.controller_revision.as_deref()),
        format_code_opt(p.final_version.as_deref()),
        p.run_attempt
            .map(|a| a.to_string())
            .unwrap_or_else(|| "none".into()),
        short_hex(p.preflight_identity_sha256.as_deref()),
    )
}

fn describe_preparation(p: &ArtifactPreparationSection) -> String {
    format!(
        "{} images (rebuilt: {}), {} agent metadata bundles, {} CLI archives, {} installers",
        p.image_count
            .map(|n| n.to_string())
            .unwrap_or_else(|| "none".into()),
        p.images_rebuilt
            .map(|b| b.to_string())
            .unwrap_or_else(|| "unknown".into()),
        p.agent_metadata_count
            .map(|n| n.to_string())
            .unwrap_or_else(|| "none".into()),
        p.archive_count,
        p.installer_count,
    )
}

fn describe_signing(s: &SigningSection) -> String {
    let signed = if s.signed_platforms.is_empty() {
        "none".into()
    } else {
        s.signed_platforms
            .iter()
            .map(|p| format!("`{p}`"))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let unsigned = if s.unsigned_platforms.is_empty() {
        "none".into()
    } else {
        s.unsigned_platforms
            .iter()
            .map(|p| format!("`{p}`"))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let signed_installers = s.installers.iter().filter(|i| i.signed).count();
    let exception = if s.exception_applied {
        "; release unsigned exception applied"
    } else {
        ""
    };
    format!(
        "required: {}; signed: {signed}; unsigned: {unsigned}; installers: {signed_installers}/{} signed{exception}",
        s.required,
        s.installers.len()
    )
}

fn describe_checksums(c: &ChecksumVerificationSection) -> String {
    format!(
        "`{}` ({} files verified)",
        c.command,
        c.verified_files.len()
    )
}

fn describe_attestations(a: &AttestationVerificationSection) -> String {
    if a.status == ReadinessStatus::NotApplicable {
        return "not applicable for release candidates (Sigstore log is public)".into();
    }
    format!(
        "{}/{} files verified",
        a.verified_files.len(),
        a.expected_files.len()
    )
}
