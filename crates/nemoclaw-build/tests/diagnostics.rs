// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use nemoclaw_build::ci::diagnostics::Case;
use serde_json::{Value, json};
use std::{fs, path::Path};

const REVISION: &str = "663233c57177cce11447a9cb8db2fabb76efa5e3";

fn injected_failure(run: &Path) -> std::path::PathBuf {
    let document = run.join("case.yaml");
    fs::write(&document, "spec:\n  sandboxes:\n    assistant: {}\n").unwrap();
    fs::create_dir_all(run.join("deployment/diagnostics")).unwrap();
    fs::write(
        run.join("deployment/diagnostics/fabric-assistant.start.json"),
        json!({
            "operation":"start", "stage":"start", "code":"start_failed", "effects":"unknown",
            "message":"PRIVATE_SENTINEL Cause: openclaw_gateway_start_timeout.",
            "credentials":"PRIVATE_SENTINEL"
        })
        .to_string(),
    )
    .unwrap();
    document
}

#[test]
fn a_start_failure_report_survives_teardown_without_the_private_message() {
    let run = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    let document = injected_failure(run.path());
    let revision = std::env::var("GITHUB_SHA").unwrap_or_else(|_| REVISION.into());
    let result: Result<(), &str> = Case {
        revision: &revision,
        name: "kind-kubernetes-development",
        document: &document,
        run: run.path(),
        destination: output.path(),
    }
    .finish(Err("original startup failure"));
    assert_eq!(result, Err("original startup failure"));
    let removed = run.path().to_owned();
    run.close().unwrap();
    assert!(
        !removed.exists(),
        "the private run must be removed before reading the report"
    );
    let path = output.path().join("kind-kubernetes-development.json");
    let encoded = fs::read_to_string(&path).expect("a safe report must survive cleanup");
    assert!(
        !encoded.contains("PRIVATE_SENTINEL"),
        "native text must remain private"
    );
    let report: Value = serde_json::from_str(&encoded).unwrap();
    assert_eq!(report["revision"], revision);
    assert_eq!(report["case"], "kind-kubernetes-development");
    let failure = &report["sandboxes"][0];
    assert_eq!(failure["sandbox"], "assistant");
    assert_eq!(failure["operation"], "start");
    assert_eq!(failure["stage"], "start");
    assert_eq!(failure["code"], "start_failed");
    assert_eq!(failure["cause"], "openclaw_gateway_start_timeout");
    assert_eq!(failure["message"], "withheld");
}

fn collect(run: &Path, document: &Path, output: &Path) -> Value {
    let result: Result<(), &str> = Case {
        revision: REVISION,
        name: "kind-test",
        document,
        run,
        destination: output,
    }
    .finish(Err("original startup failure"));
    assert_eq!(result, Err("original startup failure"));
    serde_json::from_slice(&fs::read(output.join("kind-test.json")).unwrap()).unwrap()
}

#[test]
fn missing_malformed_oversized_and_non_file_diagnostics_are_explicitly_unavailable() {
    for fault in ["missing", "malformed", "oversized", "directory"] {
        let run = tempfile::tempdir().unwrap();
        let output = tempfile::tempdir().unwrap();
        let document = injected_failure(run.path());
        let path = run
            .path()
            .join("deployment/diagnostics/fabric-assistant.start.json");
        match fault {
            "missing" => fs::remove_file(&path).unwrap(),
            "malformed" => fs::write(&path, "PRIVATE_SENTINEL").unwrap(),
            "oversized" => fs::write(&path, vec![b'x'; (1 << 20) + 1]).unwrap(),
            "directory" => {
                fs::remove_file(&path).unwrap();
                fs::create_dir(&path).unwrap();
            }
            _ => unreachable!(),
        }
        let report = collect(run.path(), &document, output.path());
        assert_eq!(
            report["sandboxes"][0]["diagnostic"], "diagnostic_unavailable",
            "{fault}"
        );
        assert_eq!(report["sandboxes"][0]["cause"], "unavailable", "{fault}");
        assert!(!report.to_string().contains("PRIVATE_SENTINEL"));
    }
}

#[cfg(unix)]
#[test]
fn unreadable_files_and_symlinks_are_not_published() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let run = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    let document = injected_failure(run.path());
    let path = run
        .path()
        .join("deployment/diagnostics/fabric-assistant.start.json");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o0)).unwrap();
    // Privileged runners can read mode-000 files; the no-access case applies
    // where the OS enforces it, while the symlink refusal applies everywhere.
    if fs::read(&path).is_err() {
        assert_eq!(
            collect(run.path(), &document, output.path())["sandboxes"][0]["diagnostic"],
            "diagnostic_unavailable"
        );
    }
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    let private = run.path().join("private.json");
    fs::rename(&path, &private).unwrap();
    symlink(&private, &path).unwrap();
    assert_eq!(
        collect(run.path(), &document, output.path())["sandboxes"][0]["diagnostic"],
        "diagnostic_unavailable"
    );
    fs::remove_file(&path).unwrap();
    fs::rename(
        run.path().join("deployment/diagnostics"),
        run.path().join("moved"),
    )
    .unwrap();
    symlink(
        run.path().join("moved"),
        run.path().join("deployment/diagnostics"),
    )
    .unwrap();
    assert_eq!(
        collect(run.path(), &document, output.path())["sandboxes"][0]["diagnostic"],
        "diagnostic_unavailable"
    );
}

#[test]
fn unknown_fields_and_cause_like_private_text_are_withheld() {
    for message in [
        "PRIVATE_SENTINEL",
        "Cause: private_secret.",
        "PRIVATE_SENTINEL Cause: openclaw_gateway_start_timeout.\nPRIVATE_SENTINEL",
        "PRIVATE_SENTINEL Cause: openclaw_gateway_start_timeout.\n",
    ] {
        let run = tempfile::tempdir().unwrap();
        let output = tempfile::tempdir().unwrap();
        let document = injected_failure(run.path());
        let path = run
            .path()
            .join("deployment/diagnostics/fabric-assistant.start.json");
        fs::write(path, json!({"operation":"start", "stage":"PRIVATE_SENTINEL", "code":"PRIVATE_SENTINEL", "effects":"PRIVATE_SENTINEL", "message":message}).to_string()).unwrap();
        let report = collect(run.path(), &document, output.path());
        assert_eq!(report["sandboxes"][0]["diagnostic"], "available");
        assert_eq!(report["sandboxes"][0]["operation"], "start");
        for field in ["stage", "code", "effects", "cause"] {
            assert_eq!(
                report["sandboxes"][0][field], "unavailable",
                "{field}: {message}"
            );
        }
        assert!(!report.to_string().contains("PRIVATE_SENTINEL"));
        assert!(!report.to_string().contains("private_secret"));
    }
}

#[test]
fn collection_failure_keeps_the_original_result_and_allows_teardown() {
    let run = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    let document = injected_failure(run.path());
    let blocked = output.path().join("not-a-directory");
    fs::write(&blocked, "blocked").unwrap();
    let outcome: Result<(), &str> = Case {
        revision: REVISION,
        name: "kind-test",
        document: &document,
        run: run.path(),
        destination: &blocked,
    }
    .finish(Err("original startup failure"));
    assert_eq!(outcome, Err("original startup failure"));
    let removed = run.path().to_owned();
    run.close().unwrap();
    assert!(!removed.exists());
}

#[test]
fn a_success_writes_no_failure_report() {
    let run = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    let document = injected_failure(run.path());
    let result: Result<(), &str> = Case {
        revision: REVISION,
        name: "kind-test",
        document: &document,
        run: run.path(),
        destination: output.path(),
    }
    .finish(Ok(()));
    assert!(result.is_ok());
    assert_eq!(fs::read_dir(output.path()).unwrap().count(), 0);
}

#[test]
fn startup_diagnostics_survive_a_later_stop_failure() {
    let run = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    let document = injected_failure(run.path());
    fs::write(
        run.path()
            .join("deployment/diagnostics/fabric-assistant.stop.json"),
        json!({"operation":"stop", "code":"stop_failed", "message":"PRIVATE_SENTINEL"}).to_string(),
    )
    .unwrap();
    let report = collect(run.path(), &document, output.path());
    assert_eq!(report["sandboxes"][0]["operation"], "start");
    assert_eq!(
        report["sandboxes"][0]["cause"],
        "openclaw_gateway_start_timeout"
    );
}

#[test]
fn a_sandbox_name_ending_in_start_cannot_borrow_another_sandbox_diagnostic() {
    let run = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    let document = injected_failure(run.path());
    fs::write(
        &document,
        "spec:\n  sandboxes:\n    assistant: {}\n    assistant-start: {}\n",
    )
    .unwrap();
    let report = collect(run.path(), &document, output.path());
    let sandboxes = report["sandboxes"].as_array().unwrap();
    let owner = sandboxes
        .iter()
        .find(|entry| entry["sandbox"] == "assistant")
        .unwrap();
    assert_eq!(owner["code"], "start_failed");
    let sibling = sandboxes
        .iter()
        .find(|entry| entry["sandbox"] == "assistant-start")
        .unwrap();
    assert_eq!(sibling["diagnostic"], "diagnostic_unavailable");
    assert_eq!(sibling["cause"], "unavailable");
}

#[test]
fn startup_records_with_missing_or_invalid_operations_are_unavailable() {
    for operation in [Value::Null, json!("stop"), json!("PRIVATE_SENTINEL")] {
        let run = tempfile::tempdir().unwrap();
        let output = tempfile::tempdir().unwrap();
        let document = injected_failure(run.path());
        let mut record = json!({
            "stage":"start", "code":"start_failed", "effects":"unknown",
            "message":"PRIVATE_SENTINEL Cause: openclaw_gateway_start_timeout."
        });
        if !operation.is_null() {
            record["operation"] = operation;
        }
        fs::write(
            run.path()
                .join("deployment/diagnostics/fabric-assistant.start.json"),
            record.to_string(),
        )
        .unwrap();
        let report = collect(run.path(), &document, output.path());
        assert_eq!(
            report["sandboxes"][0]["diagnostic"],
            "diagnostic_unavailable"
        );
        assert_eq!(report["sandboxes"][0]["cause"], "unavailable");
        assert!(!report.to_string().contains("PRIVATE_SENTINEL"));
    }
}

#[test]
fn missing_documents_and_untrusted_paths_cannot_leak_into_reports() {
    let run = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    let document = run.path().join("missing");
    let report = collect(run.path(), &document, output.path());
    assert_eq!(report["sandboxes"][0]["diagnostic"], "document_unavailable");
    fs::write(
        &document,
        "spec:\n  sandboxes:\n    '../PRIVATE_SENTINEL': {}\n",
    )
    .unwrap();
    let report = collect(run.path(), &document, output.path());
    assert!(!report.to_string().contains("PRIVATE_SENTINEL"));
    let result: Result<(), &str> = Case {
        revision: "PRIVATE_SENTINEL",
        name: "../PRIVATE_SENTINEL",
        document: &document,
        run: run.path(),
        destination: output.path(),
    }
    .finish(Err("original"));
    assert_eq!(result, Err("original"));
    assert!(!output.path().join("../PRIVATE_SENTINEL.json").exists());
}
