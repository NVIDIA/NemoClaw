// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Safe Fabric failure reports retained outside a live case's temporary run.

use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Read},
    path::Path,
};

const LIMIT: u64 = 1 << 20;
const MAX_SANDBOXES: usize = 64;

/// Allocate reports owned by this invocation, without clearing other runs.
pub fn prepare(suite: &str) -> Option<std::path::PathBuf> {
    assert!(matches!(suite, "live-kind" | "live-docker"));
    let mut directory = Path::new("target/diagnostics").join(suite);
    // The workflow uploads only this Actions run and attempt, so a restored
    // cache or a failed preparation cannot publish older reports.
    if let Some(namespace) = std::env::var_os("NEMOCLAW_CI_DIAGNOSTICS_RUN") {
        let Some(namespace) = namespace.to_str().filter(|namespace| identifier(namespace)) else {
            eprintln!("Safe Fabric report directory unavailable; collection disabled");
            return None;
        };
        directory.push(format!("ci-{namespace}"));
    }
    prepare_at(&directory)
}

fn prepare_at(directory: &Path) -> Option<std::path::PathBuf> {
    let prepared = fs::create_dir_all(directory).and_then(|()| {
        tempfile::Builder::new()
            .prefix("run-")
            .tempdir_in(directory)
    });
    match prepared {
        Ok(directory) => Some(directory.keep()),
        Err(_) => {
            eprintln!("Safe Fabric report directory unavailable; collection disabled");
            None
        }
    }
}

/// A revision shared by all case reports, including local runs.
pub fn revision() -> String {
    std::env::var("GITHUB_SHA")
        .ok()
        .or_else(|| {
            std::process::Command::new("git")
                .args(["rev-parse", "HEAD"])
                .output()
                .ok()
                .filter(|output| output.status.success())
                .and_then(|output| String::from_utf8(output.stdout).ok())
                .map(|revision| revision.trim().to_owned())
        })
        .filter(|revision| revision.len() == 40 && revision.bytes().all(|b| b.is_ascii_hexdigit()))
        .unwrap_or_else(|| "unavailable".into())
}

/// Inputs owned by the live runner, never taken from native error messages.
pub struct Case<'a> {
    pub revision: &'a str,
    pub name: &'a str,
    pub document: &'a Path,
    pub run: &'a Path,
    pub destination: &'a Path,
}

impl Case<'_> {
    /// Retain diagnostics on failure without replacing the command's result.
    pub fn finish<T, E>(&self, outcome: Result<T, E>) -> Result<T, E> {
        if outcome.is_err() {
            // Never format an IO/parse error here: paths and source text can
            // contain private data. Reporting must not affect the test result.
            match self.save() {
                Ok(()) => eprintln!(
                    "Safe Fabric report: {}",
                    self.destination
                        .join(format!("{}.json", self.name))
                        .display()
                ),
                Err(_) => {
                    eprintln!("Safe Fabric report unavailable; original test failure retained")
                }
            }
        }
        outcome
    }

    fn save(&self) -> io::Result<()> {
        if !identifier(self.name) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let document = read(self.document)
            .ok()
            .and_then(|bytes| serde_saphyr::from_slice::<Value>(&bytes).ok());
        let sandboxes = document
            .as_ref()
            .and_then(|doc| doc["spec"]["sandboxes"].as_object());
        let mut failures = Vec::new();
        if let Some(sandboxes) = sandboxes {
            for sandbox in sandboxes.keys().take(MAX_SANDBOXES) {
                if identifier(sandbox) {
                    failures.push(self.sandbox(sandbox));
                }
            }
        }
        if failures.is_empty() {
            failures.push(unavailable("unavailable", "document_unavailable"));
        }
        let revision =
            if self.revision.len() == 40 && self.revision.bytes().all(|b| b.is_ascii_hexdigit()) {
                self.revision
            } else {
                "unavailable"
            };
        let report = json!({
            "schema_version": 1, "revision": revision, "case": self.name,
            "sandboxes": failures,
            "truncated": sandboxes.is_some_and(|sandboxes| sandboxes.len() > MAX_SANDBOXES),
        });
        fs::create_dir_all(self.destination)?;
        // Publish a whole report or none; a killed collector leaves no partial
        // JSON at the only filename the upload step accepts.
        let mut file = tempfile::NamedTempFile::new_in(self.destination)?;
        serde_json::to_writer_pretty(&mut file, &report)?;
        file.persist(self.destination.join(format!("{}.json", self.name)))?;
        Ok(())
    }

    fn sandbox(&self, sandbox: &str) -> Value {
        let directory = self.run.join("deployment/diagnostics");
        // Only runner-owned state is read. Do not follow substituted directory
        // links, traverse native paths, enumerate arbitrary files, or read state.
        if [&self.run.join("deployment"), &directory]
            .iter()
            .any(|path| !fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir()))
        {
            return unavailable(sandbox, "diagnostic_unavailable");
        }
        let path = directory.join(format!("fabric-{sandbox}-start.json"));
        let Some(error) = read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        else {
            return unavailable(sandbox, "diagnostic_unavailable");
        };
        // A legacy file for SANDBOX-start has this same path. Only the new
        // writer records the operation; reject old or mismatched records.
        if error["operation"] != "start" {
            return unavailable(sandbox, "diagnostic_unavailable");
        }
        json!({
            "sandbox": sandbox, "diagnostic": "available",
            "operation": allow(&error["operation"], &["start", "stop", "invoke", "check"]),
            "stage": allow(&error["stage"], &["request", "transport", "validation", "start", "invoke", "stop", "check"]),
            "code": allow(&error["code"], &[
                "validation_failed", "validation_unavailable", "start_failed", "stop_failed", "invoke_failed",
                "invalid_input", "invalid_request", "interface_unsupported", "wrong_agent", "platform_unsupported",
                "cleanup_unconfirmed", "host_stopping", "host_unavailable", "runtime_unavailable",
                "streaming_unsupported", "request_too_large", "response_too_large", "invalid_response",
                "state_in_use", "runtime_busy", "start_uncertain", "runtime_exists",
            ]),
            "effects": allow(&error["effects"], &["none", "applied", "unknown"]),
            "cause": cause(&error["message"]), "message": "withheld",
        })
    }
}

fn unavailable(sandbox: &str, diagnostic: &str) -> Value {
    json!({"sandbox": sandbox, "diagnostic": diagnostic,
        "operation": "unavailable", "stage": "unavailable", "code": "unavailable",
        "effects": "unavailable", "cause": "unavailable", "message": "withheld"})
}

fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn read(path: &Path) -> io::Result<Vec<u8>> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_file() || metadata.len() > LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

fn allow<'a>(value: &Value, allowed: &[&'a str]) -> &'a str {
    allowed
        .iter()
        .copied()
        .find(|candidate| value.as_str() == Some(candidate))
        .unwrap_or("unavailable")
}

fn cause(message: &Value) -> &'static str {
    // Fabric's pinned runtime_server/README.md documents this anchored suffix.
    // Keep only these known startup identifiers, never arbitrary identifiers
    // or native text. This is upstream metadata, not a diagnosis of its cause.
    let candidate = message
        .as_str()
        .and_then(|message| message.strip_suffix('.'))
        .and_then(|message| message.rsplit_once(" Cause: ").map(|(_, cause)| cause));
    match candidate {
        Some("openclaw_gateway_start_timeout") => "openclaw_gateway_start_timeout",
        Some("openclaw_gateway_start_failed") => "openclaw_gateway_start_failed",
        Some("openclaw_invalid_configuration") => "openclaw_invalid_configuration",
        Some("openclaw_unsupported_version") => "openclaw_unsupported_version",
        Some("openclaw_command_not_found") => "openclaw_command_not_found",
        Some("openclaw_port_unavailable") => "openclaw_port_unavailable",
        Some("openclaw_process_supervision_failed") => "openclaw_process_supervision_failed",
        _ => "unavailable",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preparing_another_invocation_cannot_clear_or_reuse_an_existing_report() {
        let root = tempfile::tempdir().unwrap();
        let first = prepare_at(root.path()).unwrap();
        fs::create_dir_all(&first).unwrap();
        fs::write(first.join("case.json"), "first report").unwrap();
        let second = prepare_at(root.path()).unwrap();
        assert_ne!(
            first, second,
            "each invocation must own its output directory"
        );
        assert_eq!(
            fs::read_to_string(first.join("case.json")).unwrap(),
            "first report"
        );
    }

    #[test]
    fn failed_preparation_disables_collection_instead_of_reusing_old_output() {
        let root = tempfile::tempdir().unwrap();
        let blocked = root.path().join("not-a-directory");
        fs::write(&blocked, "existing data").unwrap();
        assert!(prepare_at(&blocked).is_none());
        assert_eq!(fs::read_to_string(blocked).unwrap(), "existing data");
    }
}
