// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Versioned JSON artifact contracts exchanged between the triage, host-prefetch,
//! offline Pi authoring/verification, and isolated publishing stages of #15270.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// Schema version for all remediation artifacts.
pub const SCHEMA_VERSION: u32 = 1;

/// HTML comment prefix used to deduplicate automated PRs and tracking issues.
pub const DEDUP_MARKER_PREFIX: &str = "<!-- nemoclaw-vuln-fix:";

/// HTML comment suffix closing a deduplication marker.
pub const DEDUP_MARKER_SUFFIX: &str = " -->";

/// Required executable container platforms for every verified multi-arch image pin.
pub const REQUIRED_PLATFORMS: [&str; 2] = ["linux/amd64", "linux/arm64"];

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ContractError {
    #[error("unsupported remediation schema version {found}; expected {expected}")]
    UnsupportedSchema { found: u32, expected: u32 },
    #[error("invalid remediation unit id {value:?}: {reason}")]
    InvalidUnitId { value: String, reason: &'static str },
    #[error("invalid {field}: {reason}")]
    InvalidField {
        field: &'static str,
        reason: &'static str,
    },
    #[error("duplicate fix unit id: {0}")]
    DuplicateUnitId(String),
    #[error("dedup marker for {unit_id} does not match expected marker {expected}")]
    MarkerMismatch { unit_id: String, expected: String },
}

/// Validate a deterministic fix-unit identifier such as `runtime-apt/vllm`.
pub fn validate_unit_id(unit_id: &str) -> Result<(), ContractError> {
    let invalid = |reason: &'static str| ContractError::InvalidUnitId {
        value: unit_id.to_owned(),
        reason,
    };
    if unit_id.is_empty() || unit_id.len() > 128 {
        return Err(invalid("must be 1 to 128 bytes"));
    }
    let bytes = unit_id.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err(invalid("must start with a lowercase ASCII letter or digit"));
    }
    if unit_id.ends_with('/') || unit_id.contains("//") || unit_id.contains("..") {
        return Err(invalid("must not contain empty or parent path segments"));
    }
    if !bytes.iter().all(|b| {
        b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.' | b'/')
    }) {
        return Err(invalid(
            "may contain only lowercase ASCII letters, digits, '-', '_', '.', and '/'",
        ));
    }
    Ok(())
}

/// Format the canonical HTML comment deduplication marker for a fix unit.
pub fn dedup_marker(unit_id: &str) -> Result<String, ContractError> {
    validate_unit_id(unit_id)?;
    Ok(format!(
        "{DEDUP_MARKER_PREFIX}{unit_id}{DEDUP_MARKER_SUFFIX}"
    ))
}

/// Extract all valid, deduplicated fix-unit IDs embedded in a PR or issue body.
pub fn extract_dedup_markers(text: &str) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut found = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find(DEDUP_MARKER_PREFIX) {
        let after_prefix = &rest[start + DEDUP_MARKER_PREFIX.len()..];
        let Some(end) = after_prefix.find(DEDUP_MARKER_SUFFIX) else {
            break;
        };
        let candidate = &after_prefix[..end];
        if validate_unit_id(candidate).is_ok() && seen.insert(candidate.to_owned()) {
            found.push(candidate.to_owned());
        }
        rest = &after_prefix[end + DEDUP_MARKER_SUFFIX.len()..];
    }
    found
}

/// Validate a lowercase 64-character hexadecimal SHA-256 checksum.
pub fn validate_sha256(field: &'static str, value: &str) -> Result<(), ContractError> {
    if value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        Ok(())
    } else {
        Err(ContractError::InvalidField {
            field,
            reason: "must be a 64-character lowercase hexadecimal SHA-256",
        })
    }
}

/// Validate a lowercase 40-character hexadecimal Git commit SHA.
pub fn validate_git_sha(field: &'static str, value: &str) -> Result<(), ContractError> {
    if value.len() == 40
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        Ok(())
    } else {
        Err(ContractError::InvalidField {
            field,
            reason: "must be a 40-character lowercase hexadecimal Git SHA",
        })
    }
}

/// Validate an OCI digest (`sha256:<64 lowercase hex>`).
pub fn validate_oci_digest(field: &'static str, value: &str) -> Result<(), ContractError> {
    match value.strip_prefix("sha256:") {
        Some(hex) => validate_sha256(field, hex),
        None => Err(ContractError::InvalidField {
            field,
            reason: "must use the sha256:<hex> digest format",
        }),
    }
}

fn validate_required_platforms(
    field: &'static str,
    platforms: &[String],
) -> Result<(), ContractError> {
    let set: BTreeSet<&str> = platforms.iter().map(String::as_str).collect();
    if REQUIRED_PLATFORMS.iter().all(|req| set.contains(req)) {
        Ok(())
    } else {
        Err(ContractError::InvalidField {
            field,
            reason: "must cover both linux/amd64 and linux/arm64",
        })
    }
}

fn validate_schema_version(found: u32) -> Result<(), ContractError> {
    if found == SCHEMA_VERSION {
        Ok(())
    } else {
        Err(ContractError::UnsupportedSchema {
            found,
            expected: SCHEMA_VERSION,
        })
    }
}

/// Exact package-scoped ignore rule matching an entry in `.github/security/grype-ignore.yaml`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct IgnoreRuleRef {
    pub vulnerability: String,
    pub package: String,
    pub version: String,
}

/// A High or Critical finding with published fix versions observed in an unignored SBOM scan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriagedFinding {
    pub image: String,
    pub platforms: Vec<String>,
    pub advisory: String,
    pub severity: String,
    pub package: String,
    pub version: String,
    pub package_type: String,
    pub fixed_versions: Vec<String>,
    /// True when `.github/security/grype-ignore.yaml` currently suppresses this finding.
    pub waived: bool,
}

/// Pin surface or remediation mechanism that owns a fix unit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FixKind {
    AptPin,
    BaseImage,
    FabricRevision,
    UpstreamBlocked,
}

/// Action selected by triage after checking current `v1`, RC SBOMs, and open work items.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionDecision {
    ProposePr,
    UpdatePr,
    OpenUpstreamIssue,
    UpdateUpstreamIssue,
    SkipAlreadyTracked,
    SkipUpstreamBlocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrackedWorkKind {
    PullRequest,
    Issue,
}

/// Existing open PR or issue matched by a fix unit's deduplication marker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrackedWorkItem {
    pub repository: String,
    pub kind: TrackedWorkKind,
    pub number: u64,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft: Option<bool>,
}

/// One PR- or issue-sized remediation unit grouping related findings on the same pin surface.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FixUnit {
    pub unit_id: String,
    pub dedup_marker: String,
    pub images: Vec<String>,
    pub kind: FixKind,
    pub action: ActionDecision,
    pub findings: Vec<TriagedFinding>,
    /// Obsolete ignore rules resolved by fixing this unit (or pruned alongside it).
    #[serde(default)]
    pub obsolete_ignore_rules: Vec<IgnoreRuleRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracked: Option<TrackedWorkItem>,
}

impl FixUnit {
    pub fn validate(&self) -> Result<(), ContractError> {
        let expected_marker = dedup_marker(&self.unit_id)?;
        if self.dedup_marker != expected_marker {
            return Err(ContractError::MarkerMismatch {
                unit_id: self.unit_id.clone(),
                expected: expected_marker,
            });
        }
        if self.images.is_empty() {
            return Err(ContractError::InvalidField {
                field: "fix_unit.images",
                reason: "must list at least one affected image",
            });
        }
        if self.findings.is_empty() && self.obsolete_ignore_rules.is_empty() {
            return Err(ContractError::InvalidField {
                field: "fix_unit.findings",
                reason: "must contain at least one finding or obsolete ignore rule",
            });
        }
        Ok(())
    }
}

/// Snapshot of open PRs and issues supplied to triage and publishing for stateless deduplication.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenWorkSnapshot {
    #[serde(default)]
    pub nemoclaw_prs: Vec<OpenWorkEntry>,
    #[serde(default)]
    pub nemoclaw_issues: Vec<OpenWorkEntry>,
    #[serde(default)]
    pub fabric_issues: Vec<OpenWorkEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenWorkEntry {
    pub number: u64,
    pub title: String,
    #[serde(default)]
    pub body: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_branch: Option<String>,
}

/// Output of Phase 1 (`release-triage`): stateless comparison of stable vs RC SBOMs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriagePlan {
    pub schema_version: u32,
    pub stable_tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rc_tag: Option<String>,
    pub grype_db_built: String,
    pub supported_images: Vec<String>,
    #[serde(default)]
    pub fixed_in_rc: Vec<TriagedFinding>,
    #[serde(default)]
    pub fix_units: Vec<FixUnit>,
    #[serde(default)]
    pub obsolete_ignore_rules: Vec<IgnoreRuleRef>,
}

impl TriagePlan {
    pub fn validate(&self) -> Result<(), ContractError> {
        validate_schema_version(self.schema_version)?;
        if self.stable_tag.trim().is_empty() {
            return Err(ContractError::InvalidField {
                field: "stable_tag",
                reason: "must be non-empty",
            });
        }
        if self.grype_db_built.trim().is_empty() {
            return Err(ContractError::InvalidField {
                field: "grype_db_built",
                reason: "must record the Grype database build timestamp",
            });
        }
        if self.supported_images.is_empty() {
            return Err(ContractError::InvalidField {
                field: "supported_images",
                reason: "must list at least one supported image",
            });
        }
        let mut seen = BTreeSet::new();
        for unit in &self.fix_units {
            unit.validate()?;
            if !seen.insert(unit.unit_id.as_str()) {
                return Err(ContractError::DuplicateUnitId(unit.unit_id.clone()));
            }
        }
        Ok(())
    }
}

/// Ownership classification produced by Phase 2 host-side upstream lookup.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Ownership {
    NemoClawPinUpdate,
    UpstreamFabricIssue,
    UpstreamBlocked,
}

/// Verified Debian/Ubuntu apt package version and required companion package versions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AptPinCandidate {
    pub distro: String,
    pub package: String,
    pub version: String,
    #[serde(default)]
    pub companions: BTreeMap<String, String>,
}

/// Verified multi-architecture OCI base image manifest list digest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageDigestCandidate {
    pub image_ref: String,
    pub index_digest: String,
    pub platforms: Vec<String>,
}

/// Verified `NVIDIA/NeMo-Fabric` commit and source archive checksum.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FabricRevisionCandidate {
    pub commit: String,
    pub tarball_url: String,
    pub tarball_sha256: String,
}

/// Verified retained source or notice file entry for `versions.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceChecksumCandidate {
    pub key: String,
    pub url: String,
    pub sha256: String,
}

/// Host-prefetched candidate pin data handed into the offline Pi authoring sandbox.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CandidateFix {
    pub unit_id: String,
    pub ownership: Ownership,
    #[serde(default)]
    pub apt_pins: Vec<AptPinCandidate>,
    #[serde(default)]
    pub image_digests: Vec<ImageDigestCandidate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fabric_revision: Option<FabricRevisionCandidate>,
    #[serde(default)]
    pub retained_sources: Vec<SourceChecksumCandidate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_reason: Option<String>,
}

impl CandidateFix {
    pub fn validate(&self) -> Result<(), ContractError> {
        validate_unit_id(&self.unit_id)?;
        for image in &self.image_digests {
            if image.image_ref.trim().is_empty() {
                return Err(ContractError::InvalidField {
                    field: "image_digests.image_ref",
                    reason: "must be non-empty",
                });
            }
            validate_oci_digest("image_digests.index_digest", &image.index_digest)?;
            validate_required_platforms("image_digests.platforms", &image.platforms)?;
        }
        if let Some(fabric) = &self.fabric_revision {
            validate_git_sha("fabric_revision.commit", &fabric.commit)?;
            validate_sha256("fabric_revision.tarball_sha256", &fabric.tarball_sha256)?;
        }
        for source in &self.retained_sources {
            if source.key.trim().is_empty() || source.url.trim().is_empty() {
                return Err(ContractError::InvalidField {
                    field: "retained_sources",
                    reason: "key and url must be non-empty",
                });
            }
            validate_sha256("retained_sources.sha256", &source.sha256)?;
        }
        if self.ownership == Ownership::NemoClawPinUpdate
            && self.apt_pins.is_empty()
            && self.image_digests.is_empty()
            && self.fabric_revision.is_none()
        {
            return Err(ContractError::InvalidField {
                field: "candidate",
                reason: "NemoClawPinUpdate requires at least one verified pin candidate",
            });
        }
        Ok(())
    }
}

/// Output of Phase 2 (`release-prefetch`): verified upstream candidates bound to a triage plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrefetchBundle {
    pub schema_version: u32,
    pub triage_sha256: String,
    #[serde(default)]
    pub candidates: Vec<CandidateFix>,
}

impl PrefetchBundle {
    pub fn validate(&self) -> Result<(), ContractError> {
        validate_schema_version(self.schema_version)?;
        validate_sha256("triage_sha256", &self.triage_sha256)?;
        let mut seen = BTreeSet::new();
        for candidate in &self.candidates {
            candidate.validate()?;
            if !seen.insert(candidate.unit_id.as_str()) {
                return Err(ContractError::DuplicateUnitId(candidate.unit_id.clone()));
            }
        }
        Ok(())
    }
}

/// Output of Phase 3 (offline Pi author + multi-arch rebuild/rescan) consumed by Phase 4 publish.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerifiedFix {
    pub schema_version: u32,
    pub unit_id: String,
    pub dedup_marker: String,
    pub base_commit: String,
    pub title: String,
    pub summary: String,
    pub patch_sha256: String,
    pub affected_images: Vec<String>,
    pub verified_platforms: Vec<String>,
    #[serde(default)]
    pub resolved_advisories: Vec<String>,
    #[serde(default)]
    pub pruned_ignore_rules: Vec<IgnoreRuleRef>,
    pub session_report_markdown: String,
}

impl VerifiedFix {
    pub fn validate(&self) -> Result<(), ContractError> {
        validate_schema_version(self.schema_version)?;
        let expected_marker = dedup_marker(&self.unit_id)?;
        if self.dedup_marker != expected_marker {
            return Err(ContractError::MarkerMismatch {
                unit_id: self.unit_id.clone(),
                expected: expected_marker,
            });
        }
        validate_git_sha("base_commit", &self.base_commit)?;
        validate_sha256("patch_sha256", &self.patch_sha256)?;
        if self.title.trim().is_empty() {
            return Err(ContractError::InvalidField {
                field: "title",
                reason: "must be non-empty",
            });
        }
        if self.summary.trim().is_empty() {
            return Err(ContractError::InvalidField {
                field: "summary",
                reason: "must be non-empty",
            });
        }
        if self.affected_images.is_empty() {
            return Err(ContractError::InvalidField {
                field: "affected_images",
                reason: "must list at least one affected image",
            });
        }
        validate_required_platforms("verified_platforms", &self.verified_platforms)?;
        if !self
            .session_report_markdown
            .contains("<summary>Authoring session — opening</summary>")
        {
            return Err(ContractError::InvalidField {
                field: "session_report_markdown",
                reason: "must contain the collapsed Authoring session — opening summary",
            });
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PublishOutcome {
    CreatedPr,
    UpdatedPr,
    CreatedIssue,
    UpdatedIssue,
    SkippedDuplicate,
    DryRun,
}

/// Output of Phase 4 (`release-publish`): one result per processed fix unit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishResult {
    pub schema_version: u32,
    pub unit_id: String,
    pub outcome: PublishOutcome,
    pub target_repo: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(ch: char, len: usize) -> String {
        std::iter::repeat_n(ch, len).collect()
    }

    #[test]
    fn dedup_marker_round_trips_and_ignores_invalid_ids() {
        let marker = dedup_marker("runtime-apt/vllm").unwrap();
        assert_eq!(marker, "<!-- nemoclaw-vuln-fix:runtime-apt/vllm -->");

        let body = format!(
            "Intro\n{marker}\nDuplicate: {marker}\nBad: <!-- nemoclaw-vuln-fix:../escape -->\nSecond: <!-- nemoclaw-vuln-fix:upstream-fabric/openclaw -->"
        );
        assert_eq!(
            extract_dedup_markers(&body),
            vec!["runtime-apt/vllm", "upstream-fabric/openclaw"]
        );
    }

    #[test]
    fn unit_id_validation_rejects_malformed_values() {
        for bad in [
            "",
            "-leading",
            "UpperCase",
            "bad space",
            "trailing/",
            "a//b",
            "a/../b",
            "has-->comment",
        ] {
            assert!(
                validate_unit_id(bad).is_err(),
                "expected {bad:?} to be rejected"
            );
        }
        for good in ["runtime-apt/vllm", "base-image/python_3.14", "a"] {
            assert!(validate_unit_id(good).is_ok(), "expected {good:?} to pass");
        }
    }

    #[test]
    fn triage_plan_validates_and_rejects_duplicate_or_mismatched_units() {
        let unit = FixUnit {
            unit_id: "runtime-apt/vllm".into(),
            dedup_marker: dedup_marker("runtime-apt/vllm").unwrap(),
            images: vec!["vllm".into()],
            kind: FixKind::AptPin,
            action: ActionDecision::ProposePr,
            findings: vec![TriagedFinding {
                image: "vllm".into(),
                platforms: vec!["linux/amd64".into(), "linux/arm64".into()],
                advisory: "CVE-2026-143951".into(),
                severity: "High".into(),
                package: "dbus".into(),
                version: "1.14.10-4ubuntu4.1".into(),
                package_type: "deb".into(),
                fixed_versions: vec!["1.14.10-4ubuntu4.2".into()],
                waived: false,
            }],
            obsolete_ignore_rules: Vec::new(),
            tracked: None,
        };
        let plan = TriagePlan {
            schema_version: SCHEMA_VERSION,
            stable_tag: "v0.1.0".into(),
            rc_tag: Some("v0.1.1-rc.5".into()),
            grype_db_built: "2026-12-11T06:24:32Z".into(),
            supported_images: vec!["vllm".into()],
            fixed_in_rc: Vec::new(),
            fix_units: vec![unit.clone()],
            obsolete_ignore_rules: Vec::new(),
        };
        let round_trip: TriagePlan =
            serde_json::from_str(&serde_json::to_string(&plan).unwrap()).unwrap();
        assert_eq!(round_trip, plan);
        assert!(round_trip.validate().is_ok());

        let mut dup = plan.clone();
        dup.fix_units.push(unit.clone());
        assert!(matches!(
            dup.validate(),
            Err(ContractError::DuplicateUnitId(_))
        ));

        let mut bad_marker = plan;
        bad_marker.fix_units[0].dedup_marker = "<!-- nemoclaw-vuln-fix:other -->".into();
        assert!(matches!(
            bad_marker.validate(),
            Err(ContractError::MarkerMismatch { .. })
        ));
    }

    #[test]
    fn prefetch_bundle_requires_multi_arch_digests_and_pin_data() {
        let mut bundle = PrefetchBundle {
            schema_version: SCHEMA_VERSION,
            triage_sha256: hex('a', 64),
            candidates: vec![CandidateFix {
                unit_id: "base-image/python".into(),
                ownership: Ownership::NemoClawPinUpdate,
                apt_pins: Vec::new(),
                image_digests: vec![ImageDigestCandidate {
                    image_ref: "python:3.14.11-slim-trixie".into(),
                    index_digest: format!("sha256:{}", hex('b', 64)),
                    platforms: vec!["linux/amd64".into(), "linux/arm64".into()],
                }],
                fabric_revision: None,
                retained_sources: Vec::new(),
                block_reason: None,
            }],
        };
        assert!(bundle.validate().is_ok());

        // Single-arch image digest must be rejected.
        bundle.candidates[0].image_digests[0].platforms = vec!["linux/amd64".into()];
        assert!(bundle.validate().is_err());

        // NemoClawPinUpdate without any verified pin data must be rejected.
        bundle.candidates[0].image_digests.clear();
        assert!(bundle.validate().is_err());

        // UpstreamBlocked without pin data is valid.
        bundle.candidates[0].ownership = Ownership::UpstreamBlocked;
        bundle.candidates[0].block_reason = Some("awaiting upstream vLLM image".into());
        assert!(bundle.validate().is_ok());
    }

    #[test]
    fn verified_fix_enforces_both_platforms_and_session_report_summary() {
        let mut fix = VerifiedFix {
            schema_version: SCHEMA_VERSION,
            unit_id: "runtime-apt/vllm".into(),
            dedup_marker: dedup_marker("runtime-apt/vllm").unwrap(),
            base_commit: hex('c', 40),
            title: "chore(images): update vLLM Ubuntu dbus and glibc security pins".into(),
            summary: "## Problem\nCVE-2026-143951".into(),
            patch_sha256: hex('d', 64),
            affected_images: vec!["vllm".into()],
            verified_platforms: vec!["linux/amd64".into(), "linux/arm64".into()],
            resolved_advisories: vec!["CVE-2026-143951".into()],
            pruned_ignore_rules: Vec::new(),
            session_report_markdown:
                "<details>\n<summary>Authoring session — opening</summary>\n</details>".into(),
        };
        assert!(fix.validate().is_ok());

        fix.verified_platforms = vec!["linux/amd64".into()];
        assert!(fix.validate().is_err());

        fix.verified_platforms = vec!["linux/amd64".into(), "linux/arm64".into()];
        fix.session_report_markdown = "missing summary".into();
        assert!(fix.validate().is_err());
    }
}
