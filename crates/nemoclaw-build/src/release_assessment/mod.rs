// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Read-only vulnerability assessment of saved release inventories.
use serde::Serialize;
use serde_json::Value;
use std::{path::PathBuf, time::Duration};

pub mod input;
pub mod monitor;
pub mod policy;
pub mod release;
pub mod report;
pub mod sarif;
pub mod scanner;

#[derive(Debug, Clone)]
pub struct Subject {
    name: String,
    reference: String,
    platform: String,
    sha256: String,
    asset: String,
    /// Verified bytes, so later path replacement cannot change scanner input.
    sbom: Vec<u8>,
    /// Packages without a versioned PURL or CPE, which Grype can't match.
    unidentified_packages: usize,
}

#[derive(Debug, Clone, Serialize, thiserror::Error)]
#[serde(tag = "category", rename_all = "snake_case")]
pub enum AssessmentError {
    #[error("assessment input: {reason}")]
    Input { reason: String },
    #[error("vulnerability database: {reason}")]
    Database { reason: String },
    #[error("Grype {operation}: {reason}{status}", status = exit_status(*exit_code))]
    Scanner {
        operation: ScanOperation,
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
    },
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ScanOperation {
    Version,
    DatabaseStatus,
    Scan,
}

impl std::fmt::Display for ScanOperation {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::Version => "version check",
            Self::DatabaseStatus => "database check",
            Self::Scan => "SBOM scan",
        })
    }
}

fn exit_status(code: Option<i32>) -> String {
    code.map(|code| format!(" (exit status {code})"))
        .unwrap_or_default()
}

#[derive(Debug, Clone, Serialize)]
pub struct ScannerEvidence {
    pub name: String,
    pub version: String,
    pub sha256: String,
    pub configuration_sha256: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DatabaseEvidence {
    pub schema_version: String,
    pub built: String,
    pub sha256: String,
    pub age_seconds: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Passed,
    Blocked,
    Incomplete,
}

#[derive(Debug, Clone, Serialize)]
pub struct Finding {
    pub advisory: String,
    pub package: String,
    pub version: String,
    pub purl: Option<String>,
    pub severity: String,
    pub severity_source: Option<String>,
    pub ratings: Vec<Value>,
    pub fixed_versions: Vec<String>,
    pub aliases: Vec<String>,
}

impl Finding {
    /// A High or Critical finding blocks publication once a fix is published.
    /// Without one there is nothing to update, so the report keeps it and a
    /// later assessment blocks when the fix appears.
    pub fn blocks(&self) -> bool {
        matches!(self.severity.as_str(), "High" | "Critical") && !self.fixed_versions.is_empty()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SubjectReport {
    pub name: String,
    pub reference: String,
    pub platform: String,
    pub sbom_sha256: String,
    pub sbom_asset: String,
    pub findings: Vec<Finding>,
    pub problems: Vec<AssessmentError>,
    /// Packages without a versioned PURL or CPE, which Grype can't match.
    pub unidentified_packages: usize,
    /// Matches Grype's built-in rules ignore; the assessment configures none.
    pub suppressed_matches: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct Assessment {
    pub status: Status,
    pub publication_authorized: bool,
    pub scanner: Option<ScannerEvidence>,
    pub database: Option<DatabaseEvidence>,
    pub subjects: Vec<SubjectReport>,
    pub problems: Vec<AssessmentError>,
}

pub struct ScanOptions {
    pub grype: PathBuf,
    pub database: PathBuf,
    pub max_database_age: Duration,
    pub timeout: Duration,
}

impl Assessment {
    pub fn incomplete(problem: AssessmentError) -> Self {
        Self {
            status: Status::Incomplete,
            publication_authorized: false,
            scanner: None,
            database: None,
            subjects: Vec::new(),
            problems: vec![problem],
        }
    }
}

/// Compare a candidate assessment against a baseline release assessment scanned
/// with the same advisory database. Pre-existing blocking findings at the same
/// or lower count for the same image and platform do not block a pull request;
/// any newly introduced blocking finding, extra copy, or blocking finding on a
/// new image absent from the baseline still blocks. Incomplete assessments
/// always stay incomplete.
pub fn evaluate_against_baseline(candidate: &Assessment, baseline: &Assessment) -> Status {
    use std::collections::BTreeMap;

    if candidate.status == Status::Incomplete || baseline.status == Status::Incomplete {
        return Status::Incomplete;
    }

    if candidate.status == Status::Passed {
        return Status::Passed;
    }

    type FindingKey<'a> = (&'a str, &'a str, &'a str, Option<&'a str>);
    fn count_blocking(subject: &SubjectReport) -> BTreeMap<FindingKey<'_>, usize> {
        let mut counts = BTreeMap::new();
        for finding in subject.findings.iter().filter(|finding| finding.blocks()) {
            let key = (
                finding.advisory.as_str(),
                finding.package.as_str(),
                finding.version.as_str(),
                finding.purl.as_deref(),
            );
            *counts.entry(key).or_insert(0) += 1;
        }
        counts
    }

    let mut baseline_by_subject: BTreeMap<(&str, &str), BTreeMap<FindingKey<'_>, usize>> =
        BTreeMap::new();
    for subject in &baseline.subjects {
        baseline_by_subject.insert(
            (subject.name.as_str(), subject.platform.as_str()),
            count_blocking(subject),
        );
    }

    for subject in &candidate.subjects {
        let candidate_counts = count_blocking(subject);
        if candidate_counts.is_empty() {
            continue;
        }
        let Some(base_counts) =
            baseline_by_subject.get(&(subject.name.as_str(), subject.platform.as_str()))
        else {
            return Status::Blocked;
        };
        for (key, count) in candidate_counts {
            if count > base_counts.get(&key).copied().unwrap_or(0) {
                return Status::Blocked;
            }
        }
    }

    Status::Passed
}

#[cfg(test)]
mod baseline_tests {
    use super::*;

    fn blocking_finding(advisory: &str, package: &str, version: &str) -> Finding {
        Finding {
            advisory: advisory.into(),
            package: package.into(),
            version: version.into(),
            purl: Some(format!("pkg:deb/debian/{package}@{version}")),
            severity: "High".into(),
            severity_source: None,
            ratings: Vec::new(),
            fixed_versions: vec!["9.9.9".into()],
            aliases: Vec::new(),
        }
    }

    fn assessment_with(status: Status, subjects: Vec<SubjectReport>) -> Assessment {
        Assessment {
            status,
            publication_authorized: false,
            scanner: None,
            database: None,
            subjects,
            problems: Vec::new(),
        }
    }

    fn subject(name: &str, findings: Vec<Finding>) -> SubjectReport {
        SubjectReport {
            name: name.into(),
            reference: format!(
                "ghcr.io/nvidia/nemoclaw/v1/{name}@sha256:{}",
                "a".repeat(64)
            ),
            platform: "linux/amd64".into(),
            sbom_sha256: "b".repeat(64),
            sbom_asset: format!("{name}-amd64.spdx.json"),
            findings,
            problems: Vec::new(),
            unidentified_packages: 0,
            suppressed_matches: 0,
        }
    }

    #[test]
    fn incomplete_candidate_or_baseline_fails_closed() {
        let ok = assessment_with(Status::Passed, vec![subject("codex", vec![])]);
        let inc = assessment_with(Status::Incomplete, vec![subject("codex", vec![])]);
        assert_eq!(evaluate_against_baseline(&inc, &ok), Status::Incomplete);
        assert_eq!(evaluate_against_baseline(&ok, &inc), Status::Incomplete);
    }

    #[test]
    fn fixing_a_baseline_finding_passes() {
        let base = assessment_with(
            Status::Blocked,
            vec![subject(
                "hermes",
                vec![
                    blocking_finding("CVE-2026-1", "openssl", "3.5.9"),
                    blocking_finding("CVE-2026-2", "tar", "7.5.22"),
                ],
            )],
        );
        let cand = assessment_with(
            Status::Blocked,
            vec![subject(
                "hermes",
                vec![blocking_finding("CVE-2026-1", "openssl", "3.5.9")],
            )],
        );
        assert_eq!(evaluate_against_baseline(&cand, &base), Status::Passed);
    }
}
