// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::{
    Assessment, AssessmentError, DatabaseEvidence, Finding, ScanOperation, ScanOptions, ScanOutput,
    ScannerEvidence, Status, Subject, SubjectReport,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs,
    io::Read,
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const VERSION: &str = "0.121.3";
const OUTPUT_LIMIT: u64 = 128 << 20;
const IGNORE_CONFIG_LIMIT: usize = 1 << 20;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IgnoreConfig {
    #[serde(default)]
    ignore: Vec<Value>,
}

/// Parse a native Grype ignore-rules YAML file (only top-level `ignore:` is permitted).
pub(crate) fn parse_ignore_rules(bytes: &[u8]) -> Result<Vec<Value>, String> {
    if bytes.is_empty() || bytes.len() > IGNORE_CONFIG_LIMIT {
        return Err("ignore config is empty or exceeds its size limit".into());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| "ignore config must be valid UTF-8")?;
    let parsed: IgnoreConfig = serde_saphyr::from_str(text)
        .map_err(|_| "ignore config must be valid Grype ignore YAML")?;
    Ok(parsed.ignore)
}

/// Evaluate saved inventories with pinned Grype without registry access or DB updates.
pub fn assess(subjects: &[Subject], options: &ScanOptions) -> Result<ScanOutput, AssessmentError> {
    if subjects.is_empty() || options.timeout.is_zero() || options.max_database_age.is_zero() {
        return Err(AssessmentError::Input {
            reason: "assessment requires subjects and positive timeout and database age limits"
                .into(),
        });
    }
    if !options.grype.is_absolute() || !options.database.is_absolute() {
        return Err(AssessmentError::Input {
            reason: "Grype executable and prepared database paths must be absolute".into(),
        });
    }
    let binary = fs::canonicalize(&options.grype).map_err(|_| {
        scanner_error(
            ScanOperation::Version,
            "Grype executable is unavailable",
            None,
        )
    })?;
    let database = fs::canonicalize(&options.database).map_err(|_| AssessmentError::Database {
        reason: "prepared database directory is unavailable".into(),
    })?;
    let ignore_rules = match &options.ignore_config {
        Some(path) => {
            let bytes = fs::read(path).map_err(|_| AssessmentError::Input {
                reason: "ignore config is unavailable".into(),
            })?;
            parse_ignore_rules(&bytes).map_err(|reason| AssessmentError::Input { reason })?
        }
        None => Vec::new(),
    };
    let temporary = tempfile::tempdir().map_err(|_| {
        scanner_error(
            ScanOperation::Scan,
            "could not create assessment workspace",
            None,
        )
    })?;
    let config = json!({
        "check-for-app-update": false,
        "only-fixed": false,
        "only-notfixed": false,
        "ignore-wontfix": "",
        "ignore": ignore_rules,
        "exclude": [],
        "vex-documents": [],
        "vex-add": [],
        "external-sources": { "enable": false },
        "log": { "quiet": true },
        "db": {
            "cache-dir": database,
            "auto-update": false,
            "validate-age": true,
            "validate-by-hash-on-start": true,
            "max-allowed-built-age": format!("{}s", options.max_database_age.as_secs())
        }
    });
    let config_path = temporary.path().join("grype.json");
    fs::write(
        &config_path,
        serde_json::to_vec(&config).map_err(|_| {
            scanner_error(
                ScanOperation::Scan,
                "could not encode scanner settings",
                None,
            )
        })?,
    )
    .map_err(|_| {
        scanner_error(
            ScanOperation::Scan,
            "could not write scanner settings",
            None,
        )
    })?;

    let runner = Runner {
        binary: &binary,
        config: &config_path,
        workspace: temporary.path(),
        timeout: options.timeout,
    };
    let version = runner.json(ScanOperation::Version, &["version", "-o", "json"])?;
    if version["application"] != "grype" || version["version"] != VERSION {
        return Err(scanner_error(
            ScanOperation::Version,
            &format!("assessment requires Grype {VERSION}"),
            None,
        ));
    }
    let status = runner.json(
        ScanOperation::DatabaseStatus,
        &["db", "status", "-o", "json"],
    )?;
    let db_path = database.join("6/vulnerability.db");
    let (built, age) = validate_database_status(&status, &db_path, options.max_database_age)
        .map_err(|reason| AssessmentError::Database { reason })?;

    let mut assessment = Assessment {
        status: Status::Passed,
        publication_authorized: false,
        scanner: Some(ScannerEvidence {
            name: "grype".into(),
            version: VERSION.into(),
        }),
        database: Some(DatabaseEvidence {
            schema_version: status["schemaVersion"].as_str().unwrap_or_default().into(),
            built,
            age_seconds: age,
        }),
        subjects: Vec::new(),
        problems: Vec::new(),
    };
    let mut sarif_runs = Vec::new();

    for (index, subject) in subjects.iter().enumerate() {
        let sbom_path = temporary.path().join(format!("subject-{index}.spdx.json"));
        let mut report = SubjectReport {
            name: subject.name.clone(),
            reference: subject.reference.clone(),
            platform: subject.platform.clone(),
            sbom_sha256: subject.sha256.clone(),
            sbom_asset: subject.asset.clone(),
            findings: Vec::new(),
            problems: Vec::new(),
            suppressed_matches: 0,
        };
        let scan_result = fs::write(&sbom_path, &subject.sbom)
            .map_err(|_| scanner_error(ScanOperation::Scan, "could not save scanner input", None))
            .and_then(|()| {
                let target = format!("sbom:{}", sbom_path.display());
                if options.include_sarif {
                    let json_out = temporary.path().join(format!("subject-{index}.json"));
                    let sarif_out = temporary.path().join(format!("subject-{index}.sarif"));
                    runner.run(
                        ScanOperation::Scan,
                        &[
                            &target,
                            "-o",
                            &format!("json={}", json_out.display()),
                            "-o",
                            &format!("sarif={}", sarif_out.display()),
                        ],
                    )?;
                    let doc = read_json(&json_out, ScanOperation::Scan)?;
                    let sarif = read_json(&sarif_out, ScanOperation::Scan)?;
                    Ok((doc, Some(sarif)))
                } else {
                    let doc = runner.json(ScanOperation::Scan, &[&target, "-o", "json"])?;
                    Ok((doc, None))
                }
            });
        let subject_status = match scan_result {
            Ok((document, maybe_sarif)) => {
                if document["descriptor"]["name"] != "grype"
                    || document["descriptor"]["version"] != VERSION
                {
                    report.problems.push(scanner_error(
                        ScanOperation::Scan,
                        "scan output has an unexpected scanner identity",
                        None,
                    ));
                }
                if let Some(sarif_doc) = maybe_sarif {
                    sarif_runs.push((subject.asset.clone(), sarif_doc));
                }
                evaluate_document(&mut report, &document)
            }
            Err(problem) => {
                report.problems.push(problem);
                Status::Incomplete
            }
        };
        assessment.status = combine(assessment.status, subject_status);
        assessment.subjects.push(report);
    }

    Ok(ScanOutput {
        assessment,
        sarif_runs,
    })
}

fn combine(left: Status, right: Status) -> Status {
    match (left, right) {
        (Status::Incomplete, _) | (_, Status::Incomplete) => Status::Incomplete,
        (Status::Blocked, _) | (_, Status::Blocked) => Status::Blocked,
        _ => Status::Passed,
    }
}

fn validate_database_status(
    status: &Value,
    expected_path: &Path,
    max_age: Duration,
) -> Result<(String, u64), String> {
    if status["valid"] != true
        || status
            .get("error")
            .is_some_and(|v| v.as_str().is_none_or(|s| !s.is_empty()))
    {
        return Err("prepared vulnerability database failed Grype validation".into());
    }
    if !status["schemaVersion"]
        .as_str()
        .is_some_and(|s| s.starts_with("v6.") || s.starts_with("6."))
        || status["path"].as_str().map(Path::new) != Some(expected_path)
    {
        return Err("Grype selected an unexpected database".into());
    }
    let built = text(status, "built").ok_or("database build time is missing")?;
    let built_time =
        OffsetDateTime::parse(built, &Rfc3339).map_err(|_| "database build time is invalid")?;
    let age = OffsetDateTime::now_utc() - built_time;
    if age.is_negative() || age.whole_seconds() as u64 > max_age.as_secs() {
        return Err("vulnerability database is stale or has a future build time".into());
    }
    Ok((built.into(), age.whole_seconds() as u64))
}

fn read_json(path: &Path, operation: ScanOperation) -> Result<Value, AssessmentError> {
    let error = |reason: &str| scanner_error(operation, reason, None);
    let file = fs::File::open(path).map_err(|_| error("could not read output"))?;
    let mut bytes = Vec::new();
    file.take(OUTPUT_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| error("could not read output"))?;
    if bytes.len() as u64 > OUTPUT_LIMIT {
        return Err(error("output exceeds its size limit"));
    }
    serde_json::from_slice(&bytes).map_err(|_| error("returned invalid JSON"))
}

struct Runner<'a> {
    binary: &'a Path,
    config: &'a Path,
    workspace: &'a Path,
    timeout: Duration,
}

struct OwnedChild(Child);
impl Drop for OwnedChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn scanner_error(
    operation: ScanOperation,
    reason: &str,
    exit_code: Option<i32>,
) -> AssessmentError {
    AssessmentError::Scanner {
        operation,
        reason: reason.into(),
        exit_code,
    }
}

impl Runner<'_> {
    fn run(
        &self,
        operation: ScanOperation,
        arguments: &[&str],
    ) -> Result<Vec<u8>, AssessmentError> {
        let error = |reason: &str| scanner_error(operation, reason, None);
        let output = tempfile::NamedTempFile::new_in(self.workspace)
            .map_err(|_| error("could not capture output"))?;
        let writer = output
            .reopen()
            .map_err(|_| error("could not capture output"))?;
        let child = Command::new(self.binary)
            .env_clear()
            .current_dir(self.workspace)
            .arg("--config")
            .arg(self.config)
            .args(arguments)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(writer)
            .spawn()
            .map_err(|_| error("could not start process"))?;
        let mut child = OwnedChild(child);
        let started = Instant::now();
        loop {
            if output
                .as_file()
                .metadata()
                .map_err(|_| error("could not inspect output"))?
                .len()
                > OUTPUT_LIMIT
            {
                return Err(error("output exceeds its size limit"));
            }
            if let Some(status) = child
                .0
                .try_wait()
                .map_err(|_| error("could not observe process"))?
            {
                if !status.success() {
                    return Err(scanner_error(
                        operation,
                        "process exited unsuccessfully",
                        status.code(),
                    ));
                }
                break;
            }
            if started.elapsed() >= self.timeout {
                return Err(error("process timed out"));
            }
            thread::sleep(Duration::from_millis(10));
        }
        let mut bytes = Vec::new();
        output
            .reopen()
            .map_err(|_| error("could not read output"))?
            .take(OUTPUT_LIMIT + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| error("could not read output"))?;
        if bytes.len() as u64 > OUTPUT_LIMIT {
            return Err(error("output exceeds its size limit"));
        }
        Ok(bytes)
    }

    fn json(&self, operation: ScanOperation, arguments: &[&str]) -> Result<Value, AssessmentError> {
        let bytes = self.run(operation, arguments)?;
        serde_json::from_slice(&bytes)
            .map_err(|_| scanner_error(operation, "returned invalid JSON", None))
    }
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 4096 && !s.chars().any(char::is_control))
}

fn evaluate_document(report: &mut SubjectReport, document: &Value) -> Status {
    let Some(matches) = document["matches"].as_array() else {
        report.problems.push(scanner_error(
            ScanOperation::Scan,
            "Grype output has no valid match list",
            None,
        ));
        return Status::Incomplete;
    };
    let mut blocked = false;
    let ignored = document.get("ignoredMatches");
    if ignored.is_some_and(|v| !v.is_array()) {
        report.problems.push(scanner_error(
            ScanOperation::Scan,
            "Grype output has an invalid suppressed-match list",
            None,
        ));
    }
    report.suppressed_matches = ignored.and_then(Value::as_array).map_or(0, Vec::len);
    for entry in matches {
        let vulnerability = &entry["vulnerability"];
        let artifact = &entry["artifact"];
        let (Some(advisory), Some(package), Some(version)) = (
            text(vulnerability, "id"),
            text(artifact, "name"),
            text(artifact, "version"),
        ) else {
            report.problems.push(scanner_error(
                ScanOperation::Scan,
                "Grype match is missing a valid advisory or package identity",
                None,
            ));
            continue;
        };
        let severity = text(vulnerability, "severity").unwrap_or("Unknown");
        match severity {
            "Critical" | "High" | "Medium" | "Low" | "Negligible" | "Unknown" => {}
            _ => report.problems.push(scanner_error(
                ScanOperation::Scan,
                "A finding has unknown or unsupported severity; review is required",
                None,
            )),
        }
        let aliases = entry["relatedVulnerabilities"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| text(v, "id"))
            .map(str::to_owned)
            .collect();
        let fixed_versions = vulnerability["fix"]["versions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let finding = Finding {
            advisory: advisory.into(),
            package: package.into(),
            version: version.into(),
            purl: text(artifact, "purl").map(str::to_owned),
            severity: severity.into(),
            fixed_versions,
            aliases,
        };
        blocked |= finding.blocks();
        report.findings.push(finding);
    }
    if !report.problems.is_empty() {
        Status::Incomplete
    } else if blocked {
        Status::Blocked
    } else {
        Status::Passed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report() -> SubjectReport {
        SubjectReport {
            name: "hermes".into(),
            reference: format!(
                "ghcr.io/nvidia/nemoclaw/v1/hermes@sha256:{}",
                "a".repeat(64)
            ),
            platform: "linux/amd64".into(),
            sbom_sha256: "b".repeat(64),
            sbom_asset: "hermes-amd64.spdx.json".into(),
            findings: Vec::new(),
            problems: Vec::new(),
            suppressed_matches: 0,
        }
    }

    #[test]
    fn fixable_high_blocks_while_unfixed_high_and_unknown_do_not() {
        let mut r = report();
        let doc = json!({"matches": [{
            "vulnerability": {"id": "CVE-2026-1", "severity": "High", "fix": {"versions": ["1.0.1"]}},
            "artifact": {"name": "pkg", "version": "1.0.0"}
        }]});
        assert_eq!(evaluate_document(&mut r, &doc), Status::Blocked);

        let mut r = report();
        let unfixed = json!({"matches": [
            {"vulnerability": {"id": "CVE-2026-2", "severity": "High", "fix": {"versions": []}},
             "artifact": {"name": "pkg", "version": "1.0.0"}},
            {"vulnerability": {"id": "CVE-2026-3", "severity": "Unknown"},
             "artifact": {"name": "pkg2", "version": "2.0.0"}}
        ], "ignoredMatches": [{"appliedIgnoreRules": []}]});
        assert_eq!(evaluate_document(&mut r, &unfixed), Status::Passed);
        assert_eq!(r.suppressed_matches, 1);

        let mut r = report();
        let bad = json!({"matches": [{
            "vulnerability": {"id": "CVE-2026-4", "severity": "Severe"},
            "artifact": {"name": "pkg", "version": "1.0.0"}
        }]});
        assert_eq!(evaluate_document(&mut r, &bad), Status::Incomplete);
    }

    #[test]
    fn ignore_config_allows_only_native_ignore_rules() {
        let valid = b"ignore:
  - { vulnerability: CVE-2026-1, package: { name: foo, version: '1.0' } }
";
        assert_eq!(parse_ignore_rules(valid).unwrap().len(), 1);
        assert!(
            parse_ignore_rules(
                b"ignore: []
"
            )
            .unwrap()
            .is_empty()
        );
        assert!(
            parse_ignore_rules(
                b"db:
  auto-update: true
"
            )
            .is_err()
        );
        assert!(parse_ignore_rules(b"").is_err());
    }

    #[test]
    fn rejects_stale_future_invalid_or_wrong_path_database() {
        let path = Path::new("/owned/db/6/vulnerability.db");
        let now = OffsetDateTime::now_utc();
        let make = |built: OffsetDateTime| json!({"valid": true, "schemaVersion": "v6.1", "path": path, "built": built.format(&Rfc3339).unwrap()});
        assert!(
            validate_database_status(
                &make(now - time::Duration::minutes(1)),
                path,
                Duration::from_secs(3600)
            )
            .is_ok()
        );
        assert!(
            validate_database_status(
                &make(now - time::Duration::hours(2)),
                path,
                Duration::from_secs(3600)
            )
            .is_err()
        );
        assert!(
            validate_database_status(
                &make(now + time::Duration::hours(1)),
                path,
                Duration::from_secs(3600)
            )
            .is_err()
        );
        assert!(
            validate_database_status(&json!({"valid": false}), path, Duration::from_secs(3600))
                .is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn subprocess_failures_hide_stderr_and_enforce_timeout() {
        use std::os::unix::fs::PermissionsExt;
        let temporary = tempfile::tempdir().unwrap();
        let binary = temporary.path().join("fake-grype");
        let config = temporary.path().join("config.json");
        fs::write(&config, "{}").unwrap();
        fs::write(
            &binary,
            "#!/bin/sh
printf 'secret-canary' >&2
exit 1
",
        )
        .unwrap();
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
        let runner = Runner {
            binary: &binary,
            config: &config,
            workspace: temporary.path(),
            timeout: Duration::from_secs(2),
        };
        let error = runner.json(ScanOperation::Scan, &[]).unwrap_err();
        assert!(!error.to_string().contains("secret-canary"));
        fs::write(
            &binary,
            "#!/bin/sh
exec /bin/sleep 10
",
        )
        .unwrap();
        let timed = Runner {
            timeout: Duration::from_millis(30),
            ..runner
        };
        assert!(matches!(
            timed.json(ScanOperation::DatabaseStatus, &[]).unwrap_err(),
            AssessmentError::Scanner { reason, .. } if reason.contains("timed out")
        ));
    }
}
