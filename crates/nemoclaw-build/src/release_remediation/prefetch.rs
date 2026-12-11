// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Phase 2 host-side upstream pin prefetch for automated v1 image vulnerability remediation (#15270).
//!
//! Reads a validated [`TriagePlan`], binds it by exact SHA-256 digest, inspects current
//! repository pins in `image/*/Dockerfile` and `versions.json`, resolves verified upstream
//! candidates through [`UpstreamLookup`], and validates the emitted [`PrefetchBundle`].

use crate::release_remediation::contract::{
    ActionDecision, AptPinCandidate, CandidateFix, ContractError, FabricRevisionCandidate, FixKind,
    FixUnit, ImageDigestCandidate, Ownership, PrefetchBundle, REQUIRED_PLATFORMS, SCHEMA_VERSION,
    SourceChecksumCandidate, TriagePlan, TriagedFinding, validate_git_sha, validate_oci_digest,
    validate_sha256,
};
use flate2::read::GzDecoder;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const FABRIC_REPO_URL: &str = "https://github.com/NVIDIA/NeMo-Fabric.git";
const FABRIC_CODELOAD_PREFIX: &str = "https://codeload.github.com/NVIDIA/NeMo-Fabric/tar.gz/";
const FABRIC_TARBALL_LIMIT: usize = 256 << 20;

/// Known Ubuntu 24.04 source-package companion groups that APT requires to move together
/// so pinned upgrades do not fail dependency resolution (see #15257).
const KNOWN_APT_COMPANIONS: &[(&str, &[&str])] = &[
    ("apt", &["libapt-pkg6.0t64"]),
    ("libapt-pkg6.0t64", &["apt"]),
    (
        "dbus",
        &[
            "dbus-bin",
            "dbus-daemon",
            "dbus-session-bus-common",
            "dbus-system-bus-common",
            "libdbus-1-3",
        ],
    ),
    ("libc6", &["libc-bin"]),
    ("libc-bin", &["libc6"]),
    ("openssl", &["libssl3t64"]),
    ("libssl3t64", &["openssl"]),
    (
        "gnupg",
        &[
            "dirmngr",
            "gnupg-utils",
            "gpg",
            "gpg-agent",
            "gpgsm",
            "gpgv",
            "keyboxd",
        ],
    ),
];

#[derive(Debug, thiserror::Error)]
pub enum PrefetchError {
    #[error("cannot read {path}: {source}")]
    ReadFile {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("cannot write {path}: {source}")]
    WriteFile {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("invalid triage plan JSON in {path}: {source}")]
    InvalidTriageJson {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    #[error("invalid remediation contract: {0}")]
    Contract(#[from] ContractError),
    #[error("cannot inspect repository pins under {path}: {reason}")]
    RepoInspection { path: PathBuf, reason: String },
    #[error("upstream lookup failed for {target}: {reason}")]
    Lookup { target: String, reason: String },
}

/// A digest-pinned OCI image reference discovered in a Dockerfile or `versions.json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinnedImage {
    pub arg_name: Option<String>,
    pub image_ref: String,
    pub digest: String,
}

/// Current pins extracted from one `image/<name>/Dockerfile`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DockerfilePins {
    pub base_images: Vec<PinnedImage>,
    /// Primary runtime base image (last non-`scratch`, non-stage `FROM` pin).
    pub runtime_base_image: Option<PinnedImage>,
    pub apt_pins: BTreeMap<String, String>,
    pub distro: Option<String>,
}

/// Current pins extracted from `--repo-root` (`image/*/Dockerfile` and `versions.json`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RepoPins {
    pub dockerfiles: BTreeMap<String, DockerfilePins>,
    pub fabric_pin: Option<FabricRevisionCandidate>,
    pub version_images: BTreeMap<String, PinnedImage>,
    pub image_sources: BTreeMap<String, BTreeMap<String, SourceChecksumCandidate>>,
}

/// Resolved Debian/Ubuntu apt version and co-upgraded companion packages.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AptPackageResolution {
    pub version: String,
    pub companions: BTreeMap<String, String>,
}

/// Resolved OCI manifest index digest and executable platforms.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageManifestResolution {
    pub image_ref: String,
    pub index_digest: String,
    pub platforms: Vec<String>,
}

/// Result of checking `NVIDIA/NeMo-Fabric` for a compatible newer revision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FabricLookupOutcome {
    CompatibleRevision {
        candidate: FabricRevisionCandidate,
        retained_sources: Vec<SourceChecksumCandidate>,
    },
    RequiresUpstreamIssue {
        reason: String,
    },
}

/// Host-side upstream metadata lookup boundary, mocked in tests and backed by
/// local CLI tools in production.
pub trait UpstreamLookup {
    fn resolve_apt_package(
        &self,
        distro: &str,
        package: &str,
        fixed_versions: &[String],
        base_image: Option<&str>,
    ) -> Result<Option<AptPackageResolution>, String>;

    fn resolve_image_manifest(
        &self,
        image_ref: &str,
    ) -> Result<Option<ImageManifestResolution>, String>;

    fn resolve_fabric_revision(
        &self,
        current_commit: &str,
        unit: &FixUnit,
    ) -> Result<FabricLookupOutcome, String>;
}

/// Deterministic fixture implementation of [`UpstreamLookup`] for unit and integration tests.
#[derive(Debug, Clone, Default)]
pub struct FixtureUpstreamLookup {
    apt: BTreeMap<(String, String), AptPackageResolution>,
    images: BTreeMap<String, ImageManifestResolution>,
    fabric: BTreeMap<String, FabricLookupOutcome>,
    default_fabric: Option<FabricLookupOutcome>,
}

impl FixtureUpstreamLookup {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_apt(
        mut self,
        distro: impl Into<String>,
        package: impl Into<String>,
        resolution: AptPackageResolution,
    ) -> Self {
        self.apt.insert((distro.into(), package.into()), resolution);
        self
    }

    pub fn with_image(
        mut self,
        image_ref: impl Into<String>,
        resolution: ImageManifestResolution,
    ) -> Self {
        self.images.insert(image_ref.into(), resolution);
        self
    }

    pub fn with_fabric_for_unit(
        mut self,
        unit_id: impl Into<String>,
        outcome: FabricLookupOutcome,
    ) -> Self {
        self.fabric.insert(unit_id.into(), outcome);
        self
    }

    pub fn with_default_fabric(mut self, outcome: FabricLookupOutcome) -> Self {
        self.default_fabric = Some(outcome);
        self
    }
}

impl UpstreamLookup for FixtureUpstreamLookup {
    fn resolve_apt_package(
        &self,
        distro: &str,
        package: &str,
        _fixed_versions: &[String],
        _base_image: Option<&str>,
    ) -> Result<Option<AptPackageResolution>, String> {
        Ok(self
            .apt
            .get(&(distro.to_owned(), package.to_owned()))
            .cloned())
    }

    fn resolve_image_manifest(
        &self,
        image_ref: &str,
    ) -> Result<Option<ImageManifestResolution>, String> {
        Ok(self.images.get(image_ref).cloned())
    }

    fn resolve_fabric_revision(
        &self,
        _current_commit: &str,
        unit: &FixUnit,
    ) -> Result<FabricLookupOutcome, String> {
        if let Some(outcome) = self.fabric.get(&unit.unit_id) {
            return Ok(outcome.clone());
        }
        if let Some(outcome) = &self.default_fabric {
            return Ok(outcome.clone());
        }
        Ok(FabricLookupOutcome::RequiresUpstreamIssue {
            reason: format!(
                "no fixture Fabric revision configured for unit {}",
                unit.unit_id
            ),
        })
    }
}

/// Production CLI-backed [`UpstreamLookup`] using `docker buildx imagetools inspect`,
/// `docker run` apt probes, and `git`/`gh` + `curl` for `NVIDIA/NeMo-Fabric`.
#[derive(Debug, Clone, Default)]
pub struct HostUpstreamLookup;

impl HostUpstreamLookup {
    pub fn new() -> Self {
        Self
    }

    fn latest_fabric_commit(&self) -> Result<String, String> {
        if let Ok(output) = Command::new("git")
            .args(["ls-remote", FABRIC_REPO_URL, "refs/heads/main"])
            .stdin(Stdio::null())
            .output()
            && output.status.success()
        {
            let text = String::from_utf8_lossy(&output.stdout);
            if let Some(sha) = text.split_whitespace().next()
                && validate_git_sha("fabric_commit", sha).is_ok()
            {
                return Ok(sha.to_owned());
            }
        }

        let output = Command::new("gh")
            .args([
                "api",
                "repos/NVIDIA/NeMo-Fabric/commits/main",
                "--jq",
                ".sha",
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|error| format!("cannot query NVIDIA/NeMo-Fabric HEAD: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "failed to query NVIDIA/NeMo-Fabric HEAD: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        let sha = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        validate_git_sha("fabric_commit", &sha)
            .map_err(|error| format!("unexpected NVIDIA/NeMo-Fabric commit SHA: {error}"))?;
        Ok(sha)
    }

    fn fetch_fabric_tarball(&self, commit: &str) -> Result<(String, Vec<u8>), String> {
        let url = format!("{FABRIC_CODELOAD_PREFIX}{commit}");
        let output = Command::new("curl")
            .args(["-fsSL", "--proto", "=https", "--max-time", "120", &url])
            .stdin(Stdio::null())
            .output()
            .map_err(|error| format!("cannot download {url}: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "curl failed downloading {url}: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        if output.stdout.len() > FABRIC_TARBALL_LIMIT {
            return Err(format!(
                "Fabric archive {url} exceeds size limit ({FABRIC_TARBALL_LIMIT} bytes)"
            ));
        }
        Ok((url, output.stdout))
    }
}

impl UpstreamLookup for HostUpstreamLookup {
    fn resolve_apt_package(
        &self,
        distro: &str,
        package: &str,
        _fixed_versions: &[String],
        base_image: Option<&str>,
    ) -> Result<Option<AptPackageResolution>, String> {
        if !is_valid_deb_package_name(package) {
            return Err(format!("invalid Debian package name {package:?}"));
        }
        let probe_image = base_image.unwrap_or(distro);
        let known_companions = known_apt_companions(package);

        // Pass the package and companion hints as positional arguments (`-- <pkg> <hints...>`)
        // so package names are never interpolated into shell syntax.
        const PROBE_SCRIPT: &str = r#"set -eu
pkg="$1"
shift
apt-get update -qq >/dev/null
printf '===POLICY===\n'
apt-cache policy "$pkg" || true
ver="$(apt-cache policy "$pkg" | awk '/Candidate:/ { print $2; exit }')"
if [ -z "$ver" ] || [ "$ver" = "(none)" ]; then
  exit 0
fi
printf '===DEPENDS===\n'
apt-cache show "${pkg}=${ver}" || true
printf '===SIM===\n'
apt-get install -s -y --no-install-recommends --only-upgrade "${pkg}=${ver}" || true
printf '===COMPANIONS===\n'
for comp in "$@"; do
  cver="$(apt-cache policy "$comp" 2>/dev/null | awk '/Candidate:/ { print $2; exit }')"
  inst="$(apt-cache policy "$comp" 2>/dev/null | awk '/Installed:/ { print $2; exit }')"
  if [ -n "$inst" ] && [ "$inst" != "(none)" ] && [ -n "$cver" ] && [ "$cver" != "(none)" ]; then
    printf '%s=%s\n' "$comp" "$cver"
  fi
done
"#;

        let mut command = Command::new("docker");
        command
            .stdin(Stdio::null())
            .args([
                "run",
                "--rm",
                "--entrypoint",
                "/bin/sh",
                probe_image,
                "-c",
                PROBE_SCRIPT,
                "--",
                package,
            ])
            .args(known_companions);

        let output = command
            .output()
            .map_err(|error| format!("cannot run docker apt probe in {probe_image}: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "docker apt probe failed for {package} in {probe_image}: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        Ok(parse_apt_probe_output(package, &stdout))
    }

    fn resolve_image_manifest(
        &self,
        image_ref: &str,
    ) -> Result<Option<ImageManifestResolution>, String> {
        let output = Command::new("docker")
            .args(["buildx", "imagetools", "inspect", "--raw", image_ref])
            .stdin(Stdio::null())
            .output()
            .map_err(|error| format!("cannot run docker buildx imagetools inspect: {error}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let lower = stderr.to_ascii_lowercase();
            if lower.contains("not found") || lower.contains("manifest unknown") {
                return Ok(None);
            }
            return Err(format!(
                "docker buildx imagetools inspect failed for {image_ref}: {}",
                stderr.trim()
            ));
        }
        parse_imagetools_raw(image_ref, &output.stdout).map(Some)
    }

    fn resolve_fabric_revision(
        &self,
        current_commit: &str,
        unit: &FixUnit,
    ) -> Result<FabricLookupOutcome, String> {
        let latest_commit = self.latest_fabric_commit()?;
        if latest_commit == current_commit {
            return Ok(FabricLookupOutcome::RequiresUpstreamIssue {
                reason: format!(
                    "NVIDIA/NeMo-Fabric HEAD is already at pinned commit {current_commit}; upstream Fabric update required"
                ),
            });
        }
        let (tarball_url, bytes) = self.fetch_fabric_tarball(&latest_commit)?;
        if let Some(reason) = fabric_tarball_blocks_unit(&bytes, &latest_commit, unit) {
            return Ok(FabricLookupOutcome::RequiresUpstreamIssue { reason });
        }
        let tarball_sha256 = crate::hex(&Sha256::digest(&bytes));
        Ok(FabricLookupOutcome::CompatibleRevision {
            candidate: FabricRevisionCandidate {
                commit: latest_commit,
                tarball_url,
                tarball_sha256,
            },
            retained_sources: Vec::new(),
        })
    }
}

/// Inspect `image/*/Dockerfile` and `versions.json` under `repo_root` to gather current pins.
pub fn inspect_repo(repo_root: &Path) -> Result<RepoPins, PrefetchError> {
    let mut pins = RepoPins::default();

    let versions_path = repo_root.join("versions.json");
    let versions_bytes = fs::read(&versions_path).map_err(|source| PrefetchError::ReadFile {
        path: versions_path.clone(),
        source,
    })?;
    let versions: Value =
        serde_json::from_slice(&versions_bytes).map_err(|error| PrefetchError::RepoInspection {
            path: versions_path.clone(),
            reason: format!("invalid versions.json: {error}"),
        })?;

    if let Some(images) = versions.get("images").and_then(Value::as_object) {
        for (key, value) in images {
            if let Some(raw) = value.as_str()
                && let Some((image_ref, digest)) = split_pinned_image_ref(raw)
            {
                pins.version_images.insert(
                    key.clone(),
                    PinnedImage {
                        arg_name: None,
                        image_ref,
                        digest,
                    },
                );
            }
        }
    }

    if let Some(groups) = versions.get("imageSources").and_then(Value::as_object) {
        for (group, entries) in groups {
            let Some(entries) = entries.as_object() else {
                continue;
            };
            let mut group_map = BTreeMap::new();
            for (key, entry) in entries {
                let Some(url) = entry.get("url").and_then(Value::as_str) else {
                    continue;
                };
                let Some(sha256) = entry.get("sha256").and_then(Value::as_str) else {
                    continue;
                };
                group_map.insert(
                    key.clone(),
                    SourceChecksumCandidate {
                        key: key.clone(),
                        url: url.to_owned(),
                        sha256: sha256.to_owned(),
                    },
                );
            }
            pins.image_sources.insert(group.clone(), group_map);
        }
    }

    if let Some(fabric_tarball) = pins
        .image_sources
        .get("fabric")
        .and_then(|group| group.get("fabric.tar.gz"))
        && let Some(commit) = extract_commit_from_archive_url(&fabric_tarball.url)
        && validate_sha256("fabric_tarball.sha256", &fabric_tarball.sha256).is_ok()
    {
        pins.fabric_pin = Some(FabricRevisionCandidate {
            commit,
            tarball_url: fabric_tarball.url.clone(),
            tarball_sha256: fabric_tarball.sha256.clone(),
        });
    }

    let image_dir = repo_root.join("image");
    if image_dir.is_dir() {
        let mut subdirs: Vec<PathBuf> = fs::read_dir(&image_dir)
            .map_err(|source| PrefetchError::ReadFile {
                path: image_dir.clone(),
                source,
            })?
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .filter(|path| path.is_dir())
            .collect();
        subdirs.sort();

        for dir in subdirs {
            let dockerfile = dir.join("Dockerfile");
            if !dockerfile.is_file() {
                continue;
            }
            let Some(name) = dir.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let content =
                fs::read_to_string(&dockerfile).map_err(|source| PrefetchError::ReadFile {
                    path: dockerfile.clone(),
                    source,
                })?;
            pins.dockerfiles
                .insert(name.to_owned(), parse_dockerfile_pins(&content));
        }
    }

    Ok(pins)
}

/// Validate `bundle` and write it as pretty-printed JSON to `path`, creating parent
/// directories if needed.
pub fn write_bundle(bundle: &PrefetchBundle, path: &Path) -> Result<(), PrefetchError> {
    bundle.validate()?;
    let json = serde_json::to_string_pretty(bundle).map_err(|error| PrefetchError::Lookup {
        target: path.display().to_string(),
        reason: format!("cannot serialize prefetch bundle: {error}"),
    })?;
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|source| PrefetchError::WriteFile {
            path: parent.to_path_buf(),
            source,
        })?;
    }
    fs::write(path, format!("{json}\n")).map_err(|source| PrefetchError::WriteFile {
        path: path.to_path_buf(),
        source,
    })
}

/// Load and validate a `TriagePlan` JSON file, bind its exact SHA-256 digest, inspect
/// `repo_root`, and execute [`prefetch`].
pub fn prefetch_from_file(
    triage_plan_path: &Path,
    repo_root: &Path,
    lookup: &dyn UpstreamLookup,
) -> Result<PrefetchBundle, PrefetchError> {
    let raw_bytes = fs::read(triage_plan_path).map_err(|source| PrefetchError::ReadFile {
        path: triage_plan_path.to_path_buf(),
        source,
    })?;
    let triage_sha256 = crate::hex(&Sha256::digest(&raw_bytes));
    let plan: TriagePlan =
        serde_json::from_slice(&raw_bytes).map_err(|source| PrefetchError::InvalidTriageJson {
            path: triage_plan_path.to_path_buf(),
            source,
        })?;
    plan.validate()?;
    let pins = inspect_repo(repo_root)?;
    prefetch(&plan, triage_sha256, &pins, lookup)
}

/// Prefetch verified upstream pin candidates for every actionable fix unit in `plan`
/// and validate the resulting [`PrefetchBundle`].
pub fn prefetch(
    plan: &TriagePlan,
    triage_sha256: String,
    pins: &RepoPins,
    lookup: &dyn UpstreamLookup,
) -> Result<PrefetchBundle, PrefetchError> {
    plan.validate()?;
    validate_sha256("triage_sha256", &triage_sha256)?;

    let mut candidates = Vec::new();
    for unit in &plan.fix_units {
        if unit.action == ActionDecision::SkipAlreadyTracked {
            continue;
        }
        let candidate = match unit.kind {
            FixKind::AptPin => prefetch_apt_unit(unit, pins, lookup)?,
            FixKind::BaseImage => prefetch_base_image_unit(unit, pins, lookup, false)?,
            FixKind::FabricRevision => prefetch_fabric_unit(unit, pins, lookup)?,
            FixKind::UpstreamBlocked => prefetch_base_image_unit(unit, pins, lookup, true)?,
        };
        candidates.push(candidate);
    }

    let bundle = PrefetchBundle {
        schema_version: SCHEMA_VERSION,
        triage_sha256,
        candidates,
    };
    bundle.validate()?;
    Ok(bundle)
}

fn prefetch_apt_unit(
    unit: &FixUnit,
    pins: &RepoPins,
    lookup: &dyn UpstreamLookup,
) -> Result<CandidateFix, PrefetchError> {
    let distro = infer_unit_distro(unit, pins);
    let base_image = primary_base_image_for_unit(unit, pins)
        .map(|img| format!("{}@{}", img.image_ref, img.digest));

    let deb_findings: Vec<&TriagedFinding> = unit
        .findings
        .iter()
        .filter(|f| f.package_type.is_empty() || f.package_type.eq_ignore_ascii_case("deb"))
        .collect();
    let active_findings = if deb_findings.is_empty() {
        unit.findings.iter().collect::<Vec<_>>()
    } else {
        deb_findings
    };

    let mut by_package: BTreeMap<&str, Vec<&TriagedFinding>> = BTreeMap::new();
    for finding in active_findings {
        by_package
            .entry(finding.package.as_str())
            .or_default()
            .push(finding);
    }

    let mut resolved_pins = Vec::new();
    let mut block_reasons = Vec::new();

    for (package, findings) in by_package {
        let fixed_versions: Vec<String> = findings
            .iter()
            .flat_map(|f| f.fixed_versions.iter())
            .filter(|v| !v.trim().is_empty())
            .cloned()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let current_versions: Vec<&str> = findings
            .iter()
            .map(|f| f.version.as_str())
            .filter(|v| !v.trim().is_empty())
            .collect();

        let resolution = lookup
            .resolve_apt_package(&distro, package, &fixed_versions, base_image.as_deref())
            .map_err(|reason| PrefetchError::Lookup {
                target: format!("{distro}:{package}"),
                reason,
            })?;

        let Some(res) = resolution else {
            block_reasons.push(format!(
                "package {package} has no published version in {distro}"
            ));
            continue;
        };

        if !apt_version_resolves_findings(&res.version, &fixed_versions, &current_versions) {
            let expected = if fixed_versions.is_empty() {
                format!("newer than {}", current_versions.join(", "))
            } else {
                fixed_versions.join(" or ")
            };
            block_reasons.push(format!(
                "package {package} in {distro} resolved to {}, which does not satisfy required fix ({expected})",
                res.version
            ));
            continue;
        }

        let mut companions = res.companions;
        companions.remove(package);
        companions.retain(|k, v| !k.trim().is_empty() && !v.trim().is_empty());

        resolved_pins.push(AptPinCandidate {
            distro: distro.clone(),
            package: package.to_owned(),
            version: res.version,
            companions,
        });
    }

    if !block_reasons.is_empty() || resolved_pins.is_empty() {
        let reason = if block_reasons.is_empty() {
            format!(
                "no apt package findings to resolve for unit {}",
                unit.unit_id
            )
        } else {
            block_reasons.join("; ")
        };
        return Ok(CandidateFix {
            unit_id: unit.unit_id.clone(),
            ownership: Ownership::UpstreamBlocked,
            apt_pins: Vec::new(),
            image_digests: Vec::new(),
            fabric_revision: None,
            retained_sources: Vec::new(),
            block_reason: Some(reason),
        });
    }

    Ok(CandidateFix {
        unit_id: unit.unit_id.clone(),
        ownership: Ownership::NemoClawPinUpdate,
        apt_pins: resolved_pins,
        image_digests: Vec::new(),
        fabric_revision: None,
        retained_sources: Vec::new(),
        block_reason: None,
    })
}

fn prefetch_base_image_unit(
    unit: &FixUnit,
    pins: &RepoPins,
    lookup: &dyn UpstreamLookup,
    was_upstream_blocked: bool,
) -> Result<CandidateFix, PrefetchError> {
    let targets = select_target_base_images(unit, pins);
    if targets.is_empty() {
        return Ok(CandidateFix {
            unit_id: unit.unit_id.clone(),
            ownership: Ownership::UpstreamBlocked,
            apt_pins: Vec::new(),
            image_digests: Vec::new(),
            fabric_revision: None,
            retained_sources: Vec::new(),
            block_reason: Some(format!(
                "no pinned base image found in repository for images: {}",
                unit.images.join(", ")
            )),
        });
    }

    let mut resolved_digests = Vec::new();
    let mut block_reasons = Vec::new();

    for target in targets {
        let candidate_refs = derive_candidate_image_refs(&target.image_ref, &unit.findings);
        let mut found: Option<ImageManifestResolution> = None;

        for candidate_ref in &candidate_refs {
            if let Some(res) = lookup
                .resolve_image_manifest(candidate_ref)
                .map_err(|reason| PrefetchError::Lookup {
                    target: candidate_ref.clone(),
                    reason,
                })?
            {
                found = Some(res);
                break;
            }
        }

        let Some(res) = found else {
            let prefix = if was_upstream_blocked {
                "upstream base image still unavailable"
            } else {
                "upstream base image not found"
            };
            block_reasons.push(format!("{prefix} for {}", target.image_ref));
            continue;
        };

        let missing = missing_required_platforms(&res.platforms);
        if !missing.is_empty() {
            block_reasons.push(format!(
                "base image {} ({}) is missing required platform(s): {}",
                res.image_ref,
                res.index_digest,
                missing.join(", ")
            ));
            continue;
        }

        if res.index_digest == target.digest {
            block_reasons.push(format!(
                "base image {} is unchanged at pinned digest {}; no newer multi-arch image available",
                target.image_ref, target.digest
            ));
            continue;
        }

        let platforms: Vec<String> = res
            .platforms
            .into_iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();

        resolved_digests.push(ImageDigestCandidate {
            image_ref: res.image_ref,
            index_digest: res.index_digest,
            platforms,
        });
    }

    if !block_reasons.is_empty() || resolved_digests.is_empty() {
        let reason = if block_reasons.is_empty() {
            format!(
                "no newer multi-arch base image digest available for {}",
                unit.unit_id
            )
        } else {
            block_reasons.join("; ")
        };
        return Ok(CandidateFix {
            unit_id: unit.unit_id.clone(),
            ownership: Ownership::UpstreamBlocked,
            apt_pins: Vec::new(),
            image_digests: Vec::new(),
            fabric_revision: None,
            retained_sources: Vec::new(),
            block_reason: Some(reason),
        });
    }

    Ok(CandidateFix {
        unit_id: unit.unit_id.clone(),
        ownership: Ownership::NemoClawPinUpdate,
        apt_pins: Vec::new(),
        image_digests: resolved_digests,
        fabric_revision: None,
        retained_sources: Vec::new(),
        block_reason: None,
    })
}

fn prefetch_fabric_unit(
    unit: &FixUnit,
    pins: &RepoPins,
    lookup: &dyn UpstreamLookup,
) -> Result<CandidateFix, PrefetchError> {
    let Some(current) = &pins.fabric_pin else {
        return Ok(CandidateFix {
            unit_id: unit.unit_id.clone(),
            ownership: Ownership::UpstreamFabricIssue,
            apt_pins: Vec::new(),
            image_digests: Vec::new(),
            fabric_revision: None,
            retained_sources: Vec::new(),
            block_reason: Some(
                "versions.json does not pin imageSources.fabric[\"fabric.tar.gz\"]".into(),
            ),
        });
    };

    let outcome = lookup
        .resolve_fabric_revision(&current.commit, unit)
        .map_err(|reason| PrefetchError::Lookup {
            target: format!("NVIDIA/NeMo-Fabric ({})", unit.unit_id),
            reason,
        })?;

    match outcome {
        FabricLookupOutcome::CompatibleRevision {
            candidate,
            retained_sources,
        } => {
            if candidate.commit == current.commit {
                return Ok(CandidateFix {
                    unit_id: unit.unit_id.clone(),
                    ownership: Ownership::UpstreamFabricIssue,
                    apt_pins: Vec::new(),
                    image_digests: Vec::new(),
                    fabric_revision: None,
                    retained_sources: Vec::new(),
                    block_reason: Some(format!(
                        "NVIDIA/NeMo-Fabric is already pinned at commit {}; upstream Fabric fix required",
                        current.commit
                    )),
                });
            }
            Ok(CandidateFix {
                unit_id: unit.unit_id.clone(),
                ownership: Ownership::NemoClawPinUpdate,
                apt_pins: Vec::new(),
                image_digests: Vec::new(),
                fabric_revision: Some(candidate),
                retained_sources,
                block_reason: None,
            })
        }
        FabricLookupOutcome::RequiresUpstreamIssue { reason } => {
            let reason = if reason.trim().is_empty() {
                format!(
                    "no compatible NVIDIA/NeMo-Fabric revision resolves {}",
                    unit.unit_id
                )
            } else {
                reason
            };
            Ok(CandidateFix {
                unit_id: unit.unit_id.clone(),
                ownership: Ownership::UpstreamFabricIssue,
                apt_pins: Vec::new(),
                image_digests: Vec::new(),
                fabric_revision: None,
                retained_sources: Vec::new(),
                block_reason: Some(reason),
            })
        }
    }
}

fn missing_required_platforms(platforms: &[String]) -> Vec<&'static str> {
    let set: BTreeSet<&str> = platforms.iter().map(String::as_str).collect();
    REQUIRED_PLATFORMS
        .iter()
        .copied()
        .filter(|req| !set.contains(req))
        .collect()
}

fn infer_unit_distro(unit: &FixUnit, pins: &RepoPins) -> String {
    for image in &unit.images {
        if let Some(df) = dockerfile_for_image(image, pins)
            && let Some(distro) = &df.distro
        {
            return distro.clone();
        }
    }
    for finding in &unit.findings {
        for v in std::iter::once(&finding.version).chain(finding.fixed_versions.iter()) {
            if v.contains("ubuntu") {
                return "ubuntu:24.04".into();
            }
            if v.contains("deb13") {
                return "debian:trixie".into();
            }
            if v.contains("deb12") {
                return "debian:bookworm".into();
            }
        }
    }
    "ubuntu:24.04".into()
}

fn dockerfile_for_image<'a>(image: &str, pins: &'a RepoPins) -> Option<&'a DockerfilePins> {
    pins.dockerfiles
        .get(image)
        .or_else(|| pins.dockerfiles.get("fabric"))
}

fn primary_base_image_for_unit<'a>(unit: &FixUnit, pins: &'a RepoPins) -> Option<&'a PinnedImage> {
    for image in &unit.images {
        if let Some(df) = dockerfile_for_image(image, pins)
            && let Some(img) = df
                .runtime_base_image
                .as_ref()
                .or_else(|| df.base_images.last())
        {
            return Some(img);
        }
    }
    None
}

fn select_target_base_images(unit: &FixUnit, pins: &RepoPins) -> Vec<PinnedImage> {
    let unit_hint = unit.unit_id.rsplit('/').next().unwrap_or(&unit.unit_id);
    let mut selected = Vec::new();
    let mut seen = BTreeSet::new();

    let mut push_unique = |img: &PinnedImage| {
        let key = (img.image_ref.clone(), img.digest.clone());
        if seen.insert(key) {
            selected.push(img.clone());
        }
    };

    for image in &unit.images {
        if let Some(df) = pins.dockerfiles.get(image) {
            select_from_dockerfile(df, unit_hint, image, &mut push_unique);
            continue;
        }
        if let Some(version_img) = pins.version_images.get(image) {
            push_unique(version_img);
            continue;
        }
        if let Some(fabric_df) = pins.dockerfiles.get("fabric") {
            select_from_dockerfile(fabric_df, unit_hint, image, &mut push_unique);
        }
    }

    selected
}

fn select_from_dockerfile(
    df: &DockerfilePins,
    unit_hint: &str,
    image_name: &str,
    push: &mut impl FnMut(&PinnedImage),
) {
    // 1. Prefer an exact ARG/repo match against the unit_id suffix (e.g., `base-image/python`).
    let hint_matches: Vec<&PinnedImage> = df
        .base_images
        .iter()
        .filter(|img| pinned_image_matches_hint(img, unit_hint))
        .collect();
    if !hint_matches.is_empty() {
        for img in hint_matches {
            push(img);
        }
        return;
    }

    // 2. Otherwise match against the affected image name (e.g., `openclaw`, `vllm`, `llama-cpp`).
    let image_matches: Vec<&PinnedImage> = df
        .base_images
        .iter()
        .filter(|img| pinned_image_matches_hint(img, image_name))
        .collect();
    if !image_matches.is_empty() {
        for img in image_matches {
            push(img);
        }
        return;
    }

    // 3. Fall back to the Dockerfile's primary runtime base image.
    if let Some(runtime) = &df.runtime_base_image {
        push(runtime);
    } else if let Some(first) = df.base_images.first() {
        push(first);
    }
}

fn pinned_image_matches_hint(img: &PinnedImage, hint: &str) -> bool {
    let norm_hint = normalize_token(hint);
    if norm_hint.is_empty() {
        return false;
    }
    if let Some(arg) = &img.arg_name {
        let stripped = arg.strip_suffix("_IMAGE").unwrap_or(arg);
        if normalize_token(stripped) == norm_hint {
            return true;
        }
    }
    let repo_only = img
        .image_ref
        .split(':')
        .next()
        .unwrap_or(&img.image_ref)
        .to_ascii_lowercase();
    let last_segment = repo_only.rsplit('/').next().unwrap_or(&repo_only);
    let norm_last = normalize_token(last_segment);
    norm_last == norm_hint
        || norm_last.starts_with(&norm_hint)
        || repo_only
            .split('/')
            .any(|seg| normalize_token(seg) == norm_hint)
}

fn normalize_token(value: &str) -> String {
    value
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .map(|ch| ch.to_ascii_lowercase())
        .collect()
}

fn derive_candidate_image_refs(current_ref: &str, findings: &[TriagedFinding]) -> Vec<String> {
    let mut refs = Vec::new();
    if let Some((repo, tag)) = split_image_tag(current_ref) {
        let repo_name = repo.rsplit('/').next().unwrap_or(repo);
        let norm_repo = normalize_token(repo_name);
        for finding in findings {
            if normalize_token(&finding.package) == norm_repo
                && let Some(current_ver) = leading_semver_prefix(tag)
            {
                let suffix = &tag[current_ver.len()..];
                for fixed in &finding.fixed_versions {
                    let fixed_clean = fixed.trim();
                    if !fixed_clean.is_empty() && fixed_clean != current_ver {
                        let candidate = format!("{repo}:{fixed_clean}{suffix}");
                        if candidate != current_ref && !refs.contains(&candidate) {
                            refs.push(candidate);
                        }
                    }
                }
            }
        }
    }
    refs.push(current_ref.to_owned());
    refs
}

fn split_image_tag(image_ref: &str) -> Option<(&str, &str)> {
    let last_slash = image_ref.rfind('/');
    let last_colon = image_ref.rfind(':')?;
    if last_slash.is_some_and(|slash| last_colon < slash) {
        return None;
    }
    Some((&image_ref[..last_colon], &image_ref[last_colon + 1..]))
}

fn leading_semver_prefix(tag: &str) -> Option<&str> {
    let stripped = tag.strip_prefix('v').unwrap_or(tag);
    let prefix_len = stripped
        .bytes()
        .take_while(|b| b.is_ascii_digit() || *b == b'.')
        .count();
    let version = &stripped[..prefix_len];
    if version.contains('.') && version.bytes().next().is_some_and(|b| b.is_ascii_digit()) {
        let total = if tag.starts_with('v') {
            prefix_len + 1
        } else {
            prefix_len
        };
        Some(&tag[..total])
    } else {
        None
    }
}

fn parse_dockerfile_pins(content: &str) -> DockerfilePins {
    let mut pins = DockerfilePins::default();
    let mut arg_values: BTreeMap<String, String> = BTreeMap::new();
    let mut stages: BTreeSet<String> = BTreeSet::new();
    let mut seen_images: BTreeSet<(String, String)> = BTreeSet::new();

    for instruction in join_dockerfile_lines(content) {
        let trimmed = instruction.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((keyword, rest)) = split_first_word(trimmed) else {
            continue;
        };
        if keyword.eq_ignore_ascii_case("ARG") {
            let rest = rest.trim();
            if let Some((name, raw_value)) = rest.split_once('=') {
                let name = name.trim();
                let value = raw_value.trim().trim_matches('"').trim_matches('\'');
                arg_values.insert(name.to_owned(), value.to_owned());
                if let Some((image_ref, digest)) = split_pinned_image_ref(value)
                    && seen_images.insert((image_ref.clone(), digest.clone()))
                {
                    pins.base_images.push(PinnedImage {
                        arg_name: Some(name.to_owned()),
                        image_ref,
                        digest,
                    });
                }
            }
        } else if keyword.eq_ignore_ascii_case("FROM") {
            let mut tokens = rest.split_whitespace().peekable();
            while tokens.peek().is_some_and(|tok| tok.starts_with("--")) {
                tokens.next();
            }
            let Some(raw_image) = tokens.next() else {
                continue;
            };
            let stage_name = match (tokens.next(), tokens.next()) {
                (Some(as_kw), Some(stage)) if as_kw.eq_ignore_ascii_case("AS") => {
                    Some(stage.to_owned())
                }
                _ => None,
            };

            let resolved = resolve_arg_ref(raw_image, &arg_values);
            if let Some((image_ref, digest)) = split_pinned_image_ref(&resolved) {
                let matched_arg = pins
                    .base_images
                    .iter()
                    .find(|img| img.image_ref == image_ref && img.digest == digest)
                    .and_then(|img| img.arg_name.clone());
                let pinned = PinnedImage {
                    arg_name: matched_arg,
                    image_ref: image_ref.clone(),
                    digest: digest.clone(),
                };
                if seen_images.insert((image_ref, digest)) {
                    pins.base_images.push(pinned.clone());
                }
                if stage_name.is_none() || !stages.contains(&resolved) {
                    pins.runtime_base_image = Some(pinned);
                }
            }
            if let Some(stage) = stage_name {
                stages.insert(stage);
            }
        } else if keyword.eq_ignore_ascii_case("RUN") {
            extract_apt_pins_from_run(rest, &mut pins.apt_pins);
        }
    }

    pins.distro = infer_dockerfile_distro(&pins);
    pins
}

fn join_dockerfile_lines(content: &str) -> Vec<String> {
    let mut instructions = Vec::new();
    let mut current = String::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if current.is_empty() && (trimmed.is_empty() || trimmed.starts_with('#')) {
            continue;
        }
        if trimmed.starts_with('#') {
            continue;
        }
        if let Some(continued) = trimmed.strip_suffix('\\') {
            current.push_str(continued);
            current.push(' ');
        } else {
            current.push_str(trimmed);
            instructions.push(std::mem::take(&mut current));
        }
    }
    if !current.trim().is_empty() {
        instructions.push(current);
    }
    instructions
}

fn split_first_word(input: &str) -> Option<(&str, &str)> {
    let idx = input.find(char::is_whitespace)?;
    Some((&input[..idx], input[idx..].trim_start()))
}

fn resolve_arg_ref(raw: &str, args: &BTreeMap<String, String>) -> String {
    if let Some(name) = raw
        .strip_prefix("${")
        .and_then(|s| s.strip_suffix('}'))
        .or_else(|| raw.strip_prefix('$'))
        && let Some(val) = args.get(name)
    {
        return val.clone();
    }
    raw.to_owned()
}

fn split_pinned_image_ref(raw: &str) -> Option<(String, String)> {
    let (image_ref, digest) = raw.split_once('@')?;
    if image_ref.trim().is_empty() {
        return None;
    }
    validate_oci_digest("image_digest", digest).ok()?;
    Some((image_ref.to_owned(), digest.to_owned()))
}

fn extract_apt_pins_from_run(run_body: &str, out: &mut BTreeMap<String, String>) {
    let mut in_apt_install = false;
    let mut tokens = run_body.split_whitespace().peekable();
    while let Some(tok) = tokens.next() {
        if tok == "&&" || tok == ";" || tok == "||" || tok == "|" {
            in_apt_install = false;
            continue;
        }
        if tok == "apt-get" && tokens.peek().is_some_and(|next| *next == "install") {
            tokens.next();
            in_apt_install = true;
            continue;
        }
        if !in_apt_install {
            continue;
        }
        if tok.starts_with('-') || tok.contains('$') {
            continue;
        }
        if let Some((pkg, ver)) = tok.split_once('=')
            && is_valid_deb_package_name(pkg)
            && !ver.is_empty()
        {
            out.insert(pkg.to_owned(), ver.to_owned());
        }
    }
}

fn infer_dockerfile_distro(pins: &DockerfilePins) -> Option<String> {
    if pins.apt_pins.values().any(|v| v.contains("ubuntu")) {
        return Some("ubuntu:24.04".into());
    }
    let check_ref = |r: &str| -> Option<String> {
        let lower = r.to_ascii_lowercase();
        if lower.contains("trixie") {
            Some("debian:trixie".into())
        } else if lower.contains("bookworm") {
            Some("debian:bookworm".into())
        } else if lower.contains("alpine") {
            Some("alpine".into())
        } else if lower.contains("vllm/vllm-openai")
            || lower.contains("ggml-org/llama.cpp")
            || lower.contains("ollama/ollama")
            || lower.contains("nvcr.io/nim/")
            || lower.contains("ubuntu")
        {
            Some("ubuntu:24.04".into())
        } else {
            None
        }
    };
    if let Some(runtime) = &pins.runtime_base_image
        && let Some(d) = check_ref(&runtime.image_ref)
    {
        return Some(d);
    }
    for img in &pins.base_images {
        if let Some(d) = check_ref(&img.image_ref) {
            return Some(d);
        }
    }
    None
}

fn extract_commit_from_archive_url(url: &str) -> Option<String> {
    let tail = url.rsplit('/').next()?;
    let candidate = tail
        .strip_suffix(".tar.gz")
        .or_else(|| tail.strip_suffix(".tgz"))
        .unwrap_or(tail);
    if validate_git_sha("fabric_commit", candidate).is_ok() {
        Some(candidate.to_owned())
    } else {
        None
    }
}

fn known_apt_companions(package: &str) -> &'static [&'static str] {
    KNOWN_APT_COMPANIONS
        .iter()
        .find_map(|(name, companions)| (*name == package).then_some(*companions))
        .unwrap_or(&[])
}

fn is_valid_deb_package_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && name.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'+' | b'-' | b'.')
        })
}

fn apt_version_resolves_findings(
    resolved: &str,
    fixed_versions: &[String],
    current_versions: &[&str],
) -> bool {
    if resolved.trim().is_empty() {
        return false;
    }
    if !fixed_versions.is_empty() {
        return fixed_versions
            .iter()
            .any(|fixed| compare_deb_versions(resolved, fixed) != Ordering::Less);
    }
    if !current_versions.is_empty() {
        return current_versions
            .iter()
            .all(|cur| compare_deb_versions(resolved, cur) == Ordering::Greater);
    }
    true
}

/// Compare two Debian package versions per Debian Policy section 5.6.12
/// (`[epoch:]upstream_version[-debian_revision]`).
pub(crate) fn compare_deb_versions(a: &str, b: &str) -> Ordering {
    let (a_epoch, a_up, a_rev) = split_deb_version(a);
    let (b_epoch, b_up, b_rev) = split_deb_version(b);
    a_epoch
        .cmp(&b_epoch)
        .then_with(|| compare_deb_segment(a_up, b_up))
        .then_with(|| compare_deb_segment(a_rev, b_rev))
}

fn split_deb_version(version: &str) -> (u64, &str, &str) {
    let (epoch, rest) = match version.split_once(':') {
        Some((ep, after)) => (ep.parse::<u64>().unwrap_or(0), after),
        None => (0, version),
    };
    let (upstream, revision) = match rest.rsplit_once('-') {
        Some((up, rev)) => (up, rev),
        None => (rest, ""),
    };
    (epoch, upstream, revision)
}

fn compare_deb_segment(mut a: &str, mut b: &str) -> Ordering {
    while !a.is_empty() || !b.is_empty() {
        // 1. Compare leading non-digit segments.
        let a_nd_len = a.bytes().take_while(|c| !c.is_ascii_digit()).count();
        let b_nd_len = b.bytes().take_while(|c| !c.is_ascii_digit()).count();
        let a_nd = &a.as_bytes()[..a_nd_len];
        let b_nd = &b.as_bytes()[..b_nd_len];
        let max_len = a_nd.len().max(b_nd.len());
        for i in 0..max_len {
            let ca = a_nd.get(i).copied();
            let cb = b_nd.get(i).copied();
            let ord = deb_char_rank(ca).cmp(&deb_char_rank(cb));
            if ord != Ordering::Equal {
                return ord;
            }
        }
        a = &a[a_nd_len..];
        b = &b[b_nd_len..];

        // 2. Compare leading numeric segments numerically.
        let a_d_len = a.bytes().take_while(u8::is_ascii_digit).count();
        let b_d_len = b.bytes().take_while(u8::is_ascii_digit).count();
        let a_num = a[..a_d_len].trim_start_matches('0');
        let b_num = b[..b_d_len].trim_start_matches('0');
        let ord = a_num.len().cmp(&b_num.len()).then_with(|| a_num.cmp(b_num));
        if ord != Ordering::Equal {
            return ord;
        }
        a = &a[a_d_len..];
        b = &b[b_d_len..];
    }
    Ordering::Equal
}

fn deb_char_rank(ch: Option<u8>) -> u16 {
    match ch {
        // `~` sorts before everything, even the end of a segment.
        Some(b'~') => 0,
        None => 1,
        // ASCII letters sort before non-letters.
        Some(c) if c.is_ascii_alphabetic() => 2 + u16::from(c),
        Some(c) => 258 + u16::from(c),
    }
}

/// Parse raw JSON output from `docker buildx imagetools inspect --raw <image_ref>`.
pub(crate) fn parse_imagetools_raw(
    image_ref: &str,
    raw_bytes: &[u8],
) -> Result<ImageManifestResolution, String> {
    let index_digest = format!("sha256:{}", crate::hex(&Sha256::digest(raw_bytes)));
    let doc: Value = serde_json::from_slice(raw_bytes)
        .map_err(|error| format!("invalid OCI manifest JSON for {image_ref}: {error}"))?;

    let mut platforms = BTreeSet::new();
    if let Some(manifests) = doc.get("manifests").and_then(Value::as_array) {
        for entry in manifests {
            let is_attestation = entry
                .get("annotations")
                .and_then(|a| a.get("vnd.docker.reference.type"))
                .and_then(Value::as_str)
                == Some("attestation-manifest");
            if is_attestation {
                continue;
            }
            let Some(platform) = entry.get("platform") else {
                continue;
            };
            let Some(os) = platform.get("os").and_then(Value::as_str) else {
                continue;
            };
            let Some(arch) = platform.get("architecture").and_then(Value::as_str) else {
                continue;
            };
            if os == "unknown" || arch == "unknown" || os.is_empty() || arch.is_empty() {
                continue;
            }
            platforms.insert(format!("{os}/{arch}"));
        }
    }

    Ok(ImageManifestResolution {
        image_ref: image_ref.to_owned(),
        index_digest,
        platforms: platforms.into_iter().collect(),
    })
}

/// Parse structured output from the `HostUpstreamLookup` apt container probe.
pub(crate) fn parse_apt_probe_output(package: &str, stdout: &str) -> Option<AptPackageResolution> {
    let mut section = "";
    let mut policy_lines = Vec::new();
    let mut depends_lines = Vec::new();
    let mut sim_lines = Vec::new();
    let mut companion_lines = Vec::new();

    for line in stdout.lines() {
        match line.trim() {
            "===POLICY===" => section = "policy",
            "===DEPENDS===" => section = "depends",
            "===SIM===" => section = "sim",
            "===COMPANIONS===" => section = "companions",
            _ => match section {
                "policy" => policy_lines.push(line),
                "depends" => depends_lines.push(line),
                "sim" => sim_lines.push(line),
                "companions" => companion_lines.push(line),
                _ => {}
            },
        }
    }

    let version = parse_apt_policy_candidate(&policy_lines)?;
    let mut companions = BTreeMap::new();

    // 1. Companion packages directly selected by APT's upgrade solver (`Inst <pkg> ...`).
    for (pkg, ver) in parse_apt_sim_upgrades(&sim_lines) {
        if pkg != package {
            companions.insert(pkg, ver);
        }
    }

    // 2. Strict versioned dependencies from `apt-cache depends` (handles #15257 `gnupg` style).
    let strict_deps = parse_apt_strict_companions(&depends_lines, &version);

    // 3. Installed companion candidates probed from `===COMPANIONS===`.
    for line in companion_lines {
        if let Some((pkg, ver)) = line.trim().split_once('=')
            && pkg != package
            && is_valid_deb_package_name(pkg)
            && !ver.is_empty()
            && (strict_deps.contains(pkg)
                || ver == version
                || known_apt_companions(package).contains(&pkg))
        {
            companions.entry(pkg.to_owned()).or_insert(ver.to_owned());
        }
    }

    for dep in strict_deps {
        if dep != package {
            companions.entry(dep).or_insert_with(|| version.clone());
        }
    }

    Some(AptPackageResolution {
        version,
        companions,
    })
}

fn parse_apt_policy_candidate(lines: &[&str]) -> Option<String> {
    for line in lines {
        if let Some(rest) = line.trim().strip_prefix("Candidate:") {
            let candidate = rest.trim();
            if !candidate.is_empty() && candidate != "(none)" {
                return Some(candidate.to_owned());
            }
        }
    }
    None
}

fn parse_apt_sim_upgrades(lines: &[&str]) -> Vec<(String, String)> {
    let mut upgrades = Vec::new();
    for line in lines {
        let trimmed = line.trim();
        let Some(rest) = trimmed.strip_prefix("Inst ") else {
            continue;
        };
        let mut parts = rest.split_whitespace();
        let Some(pkg) = parts.next() else {
            continue;
        };
        if !is_valid_deb_package_name(pkg) {
            continue;
        }
        // Format: `Inst <pkg> [<old>] (<new> <archive>)` or `Inst <pkg> (<new> <archive>)`.
        let Some(open) = rest.find('(') else {
            continue;
        };
        let after_open = &rest[open + 1..];
        let Some(ver) = after_open.split_whitespace().next() else {
            continue;
        };
        let ver = ver.trim_end_matches(')');
        if !ver.is_empty() {
            upgrades.push((pkg.to_owned(), ver.to_owned()));
        }
    }
    upgrades
}

fn parse_apt_strict_companions(lines: &[&str], target_version: &str) -> BTreeSet<String> {
    let mut strict = BTreeSet::new();
    let exact_constraint = format!("(= {target_version})");
    for line in lines {
        let trimmed = line.trim();
        let rest = trimmed
            .strip_prefix("Depends:")
            .or_else(|| trimmed.strip_prefix("Pre-Depends:"))
            .or_else(|| trimmed.strip_prefix("PreDepends:"));
        let Some(rest) = rest else {
            continue;
        };
        for clause in rest.split(',') {
            let clause = clause.trim();
            let pkg = clause.split_whitespace().next().unwrap_or("");
            if !is_valid_deb_package_name(pkg) {
                continue;
            }
            // Match exact pin `(= <ver>)` or tight upper-bound window `(<< <ver>...)`
            // used by Ubuntu source-package companion groups (e.g., gnupg #15257).
            if clause.contains(&exact_constraint)
                || (clause.contains("(<< ") && clause.contains(target_version))
            {
                strict.insert(pkg.to_owned());
            }
        }
    }
    strict
}

/// Inspect lockfiles inside a downloaded `NVIDIA/NeMo-Fabric` `.tar.gz` archive to detect
/// whether the newer revision still pins an exact vulnerable package version from `unit`.
pub(crate) fn fabric_tarball_blocks_unit(
    tarball_bytes: &[u8],
    commit: &str,
    unit: &FixUnit,
) -> Option<String> {
    let decoder = GzDecoder::new(tarball_bytes);
    let mut archive = tar::Archive::new(decoder);
    let Ok(entries) = archive.entries() else {
        return None;
    };

    for entry in entries.flatten() {
        let Ok(path) = entry.path() else {
            continue;
        };
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_owned();
        if !matches!(
            file_name.as_str(),
            "uv.lock" | "Cargo.lock" | "package-lock.json" | "bun.lock"
        ) {
            continue;
        }
        let mut content = String::new();
        if entry.take(16 << 20).read_to_string(&mut content).is_err() {
            continue;
        }
        for finding in &unit.findings {
            if lockfile_pins_vulnerable_version(&file_name, &content, finding) {
                return Some(format!(
                    "NVIDIA/NeMo-Fabric commit {commit} still pins vulnerable {} {} in {file_name}; upstream Fabric update required",
                    finding.package, finding.version
                ));
            }
        }
    }

    None
}

fn lockfile_pins_vulnerable_version(
    file_name: &str,
    content: &str,
    finding: &TriagedFinding,
) -> bool {
    let pkg = finding.package.as_str();
    let ver = finding.version.as_str();
    if pkg.is_empty() || ver.is_empty() {
        return false;
    }
    match file_name {
        "uv.lock" | "Cargo.lock" => {
            // TOML `[[package]]` blocks place `name = "<pkg>"` and `version = "<ver>"` adjacent.
            let name_needle = format!("name = \"{pkg}\"");
            let ver_needle = format!("version = \"{ver}\"");
            content
                .split("[[package]]")
                .skip(1)
                .any(|block| block.contains(&name_needle) && block.contains(&ver_needle))
        }
        "package-lock.json" | "bun.lock" => {
            let combined = format!("\"{pkg}@{ver}\"");
            let pair = format!("\"{pkg}\": \"{ver}\"");
            content.contains(&combined) || content.contains(&pair)
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::release_remediation::contract::dedup_marker;
    use flate2::{Compression, write::GzEncoder};

    #[test]
    fn debian_version_comparison_handles_epochs_tildes_and_numeric_runs() {
        assert_eq!(
            compare_deb_versions("1.14.10-4ubuntu4.10", "1.14.10-4ubuntu4.2"),
            Ordering::Greater
        );
        assert_eq!(
            compare_deb_versions("1.14.10-4ubuntu4.1", "1.14.10-4ubuntu4.2"),
            Ordering::Less
        );
        assert_eq!(
            compare_deb_versions("2.4.4-2ubuntu17.6", "2.4.4-2ubuntu17.6.1~"),
            Ordering::Less
        );
        assert_eq!(
            compare_deb_versions("2.4.4-2ubuntu17.6~rc1", "2.4.4-2ubuntu17.6"),
            Ordering::Less
        );
        assert_eq!(compare_deb_versions("1:1.0-1", "9.9-9"), Ordering::Greater);
        assert_eq!(
            compare_deb_versions("2.8.4ubuntu0.1", "2.8.4ubuntu0.1"),
            Ordering::Equal
        );
    }

    #[test]
    fn imagetools_raw_parser_extracts_executable_platforms_and_ignores_attestations() {
        let multi_arch = serde_json::json!({
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "manifests": [
                {
                    "digest": format!("sha256:{}", "1".repeat(64)),
                    "platform": { "os": "linux", "architecture": "amd64" }
                },
                {
                    "digest": format!("sha256:{}", "2".repeat(64)),
                    "platform": { "os": "linux", "architecture": "arm64" }
                },
                {
                    "digest": format!("sha256:{}", "3".repeat(64)),
                    "platform": { "os": "unknown", "architecture": "unknown" },
                    "annotations": { "vnd.docker.reference.type": "attestation-manifest" }
                }
            ]
        });
        let raw = serde_json::to_vec(&multi_arch).unwrap();
        let parsed = parse_imagetools_raw("python:3.14.11-slim-trixie", &raw).unwrap();
        assert_eq!(
            parsed.index_digest,
            format!("sha256:{}", crate::hex(&Sha256::digest(&raw)))
        );
        assert_eq!(parsed.platforms, vec!["linux/amd64", "linux/arm64"]);

        let single_manifest = serde_json::json!({
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "config": { "digest": format!("sha256:{}", "4".repeat(64)) },
            "layers": []
        });
        let single_raw = serde_json::to_vec(&single_manifest).unwrap();
        let single_parsed = parse_imagetools_raw("vllm/vllm-openai", &single_raw).unwrap();
        assert!(single_parsed.platforms.is_empty());
    }

    #[test]
    fn apt_probe_parser_collects_solver_and_strict_companion_versions() {
        // Mirrors Ubuntu 24.04 `gnupg` (#15257) and `apt` simulation output.
        let probe = "\
===POLICY===
gnupg:
  Installed: 2.4.4-2ubuntu17.6
  Candidate: 2.4.4-2ubuntu17.7
===DEPENDS===
Package: gnupg
Version: 2.4.4-2ubuntu17.7
Depends: dirmngr (<< 2.4.4-2ubuntu17.7.1~), dirmngr (>= 2.4.4-2ubuntu17.7), gpg (<< 2.4.4-2ubuntu17.7.1~), gpg-agent (<< 2.4.4-2ubuntu17.7.1~)
===SIM===
Inst gpg [2.4.4-2ubuntu17.6] (2.4.4-2ubuntu17.7 Ubuntu:24.04/noble-security [amd64])
Inst gnupg [2.4.4-2ubuntu17.6] (2.4.4-2ubuntu17.7 Ubuntu:24.04/noble-security [all])
===COMPANIONS===
dirmngr=2.4.4-2ubuntu17.7
gpg-agent=2.4.4-2ubuntu17.7
gpgv=2.4.4-2ubuntu17.7
";
        let resolved = parse_apt_probe_output("gnupg", probe).expect("resolved gnupg");
        assert_eq!(resolved.version, "2.4.4-2ubuntu17.7");
        assert!(!resolved.companions.contains_key("gnupg"));
        for comp in ["gpg", "dirmngr", "gpg-agent", "gpgv"] {
            assert_eq!(
                resolved.companions.get(comp).map(String::as_str),
                Some("2.4.4-2ubuntu17.7"),
                "expected companion {comp}"
            );
        }
    }

    #[test]
    fn fabric_tarball_lockfile_check_flags_still_vulnerable_pin_and_allows_fixed() {
        let make_tarball = |uv_lock: &str| -> Vec<u8> {
            let encoder = GzEncoder::new(Vec::new(), Compression::default());
            let mut builder = tar::Builder::new(encoder);
            let bytes = uv_lock.as_bytes();
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder
                .append_data(&mut header, "NeMo-Fabric-head/uv.lock", bytes)
                .unwrap();
            builder.into_inner().unwrap().finish().unwrap()
        };

        let unit = FixUnit {
            unit_id: "fabric-revision/openclaw".into(),
            dedup_marker: dedup_marker("fabric-revision/openclaw").unwrap(),
            images: vec!["openclaw".into()],
            kind: FixKind::FabricRevision,
            action: ActionDecision::ProposePr,
            findings: vec![TriagedFinding {
                image: "openclaw".into(),
                platforms: vec!["linux/amd64".into(), "linux/arm64".into()],
                advisory: "CVE-2026-11111".into(),
                severity: "High".into(),
                package: "urllib3".into(),
                version: "2.2.0".into(),
                package_type: "python".into(),
                fixed_versions: vec!["2.2.2".into()],
                waived: false,
            }],
            obsolete_ignore_rules: Vec::new(),
            tracked: None,
        };

        let still_vuln = make_tarball("[[package]]\nname = \"urllib3\"\nversion = \"2.2.0\"\n");
        let commit = "f".repeat(40);
        let blocked = fabric_tarball_blocks_unit(&still_vuln, &commit, &unit);
        assert!(
            blocked.as_deref().is_some_and(|r| r.contains("urllib3")),
            "expected still-vulnerable lockfile to block, got {blocked:?}"
        );

        let fixed = make_tarball("[[package]]\nname = \"urllib3\"\nversion = \"2.2.2\"\n");
        assert!(fabric_tarball_blocks_unit(&fixed, &commit, &unit).is_none());
    }
}
