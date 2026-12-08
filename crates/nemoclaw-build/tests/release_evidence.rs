// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Public artifact-readiness expansion of `release-evidence.json`, workflow
//! summary rendering, qualification reuse compatibility, invalidation rules,
//! and strict exclusion of security-scanning data.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
};

const CANDIDATE_COMMIT: &str = "1111111111111111111111111111111111111111";
const IMAGE_SOURCE_COMMIT: &str = "2222222222222222222222222222222222222222";
const CONTROLLER_REVISION: &str = "3333333333333333333333333333333333333333";
const OTHER_COMMIT: &str = "4444444444444444444444444444444444444444";
const REPOSITORY: &str = "NVIDIA/NemoClaw";
const PLATFORMS: [&str; 4] = [
    "linux_arm64",
    "linux_amd64",
    "darwin_arm64",
    "windows_amd64",
];

fn sha256_hex(bytes: &[u8]) -> String {
    nemoclaw_build::hex(&Sha256::digest(bytes))
}

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_nemoclaw-build")
}

fn repository() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn output_text(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

/// Fixture representing a staged release directory with initial
/// `release-evidence.json`, `SHA256SUMS`, and allowlisted non-scanning input.
struct Fixture {
    dir: tempfile::TempDir,
    tag: String,
    evidence_path: PathBuf,
    sha256sums_path: PathBuf,
    input_path: PathBuf,
    summary_path: PathBuf,
}

impl Fixture {
    fn new(tag: &str, signed: bool, with_installers: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let final_tag = tag.split('-').next().unwrap();
        let is_final = !tag.contains('-');
        let mut checksum_lines = Vec::new();
        let mut verification_lines = Vec::new();
        let mut archives = Vec::new();

        for platform in PLATFORMS {
            let archive = format!("nemoclaw-{tag}-{platform}.tar.gz");
            let archive_bytes = format!("archive-{tag}-{platform}");
            let archive_sha = sha256_hex(archive_bytes.as_bytes());
            checksum_lines.push(format!("{archive_sha}  {archive}"));
            verification_lines.push(format!("{archive}: OK"));
            let platform_signed = signed && matches!(platform, "darwin_arm64" | "windows_amd64");
            let signed_entries = if platform_signed {
                json!([{
                    "path": if platform == "windows_amd64" { "bin/nemoclaw.exe" } else { "bin/nemoclaw" },
                    "sha256": sha256_hex(format!("signed-{platform}").as_bytes()),
                }])
            } else {
                json!([])
            };
            let signature_verification = if platform_signed {
                json!(format!("Successfully verified: {platform}\n"))
            } else {
                Value::Null
            };
            archives.push(json!({
                "platform": platform,
                "archive": archive,
                "sha256": archive_sha,
                "signed": signed_entries,
                "signature_verification": signature_verification,
            }));
        }

        let mut installers = Vec::new();
        if with_installers {
            for (platform, ext) in [("darwin_arm64", "pkg"), ("windows_amd64", "msi")] {
                let file = format!("nemoclaw-{tag}-{platform}.{ext}");
                let bytes = format!("installer-{tag}-{platform}");
                let sha = sha256_hex(bytes.as_bytes());
                checksum_lines.push(format!("{sha}  {file}"));
                verification_lines.push(format!("{file}: OK"));
                installers.push(json!({
                    "platform": platform,
                    "file": file,
                    "sha256": sha,
                    "signed": signed,
                    "signature_verification": if signed {
                        json!(format!("Successfully verified: {file}\n"))
                    } else {
                        Value::Null
                    },
                }));
            }
        }

        let unsigned: Vec<&str> = if signed {
            vec![]
        } else {
            vec!["darwin_arm64", "windows_amd64"]
        };

        let base_evidence = json!({
            "version": tag,
            "commit": CANDIDATE_COMMIT,
            "run": "https://github.com/NVIDIA/NemoClaw/actions/runs/4242/attempts/2",
            "signing": {
                "required": is_final,
                "unsigned": unsigned,
                "exception": Value::Null,
            },
            "archives": archives,
            "installers": installers,
            "verification": [{
                "command": "sha256sum --check --strict SHA256SUMS",
                "output": format!("{}\n", verification_lines.join("\n")),
            }],
        });

        let evidence_path = dir.path().join("release-evidence.json");
        let sha256sums_path = dir.path().join("SHA256SUMS");
        let input_path = dir.path().join("readiness-input.json");
        let summary_path = dir.path().join("summary.md");

        fs::write(
            &evidence_path,
            serde_json::to_string_pretty(&base_evidence).unwrap(),
        )
        .unwrap();
        fs::write(&sha256sums_path, format!("{}\n", checksum_lines.join("\n"))).unwrap();

        let versions_sha = sha256_hex(b"versions-json-content");
        let version_pins_sha = sha256_hex(b"version-pins-json-content");
        let inventory_sha = sha256_hex(b"inventory-json-content");
        let preflight_id = sha256_hex(b"preflight-identity");

        let input = json!({
            "repository": REPOSITORY,
            "version": tag,
            "commit": CANDIDATE_COMMIT,
            "controller_revision": CONTROLLER_REVISION,
            "staging_run": {
                "url": "https://github.com/NVIDIA/NemoClaw/actions/runs/4242/attempts/2",
                "run_id": 4242,
                "run_attempt": 2,
            },
            "qualification": {
                "mode": "current_tag_run",
                "source": {
                    "workflow": "CI / Bundle",
                    "run_id": 9001,
                    "run_attempt": 2,
                    "url": "https://github.com/NVIDIA/NemoClaw/actions/runs/9001",
                    "event": "push",
                    "git_ref": tag,
                    "commit": CANDIDATE_COMMIT,
                    "conclusion": "success",
                    "source_tag": tag,
                    "image_source_commit": IMAGE_SOURCE_COMMIT,
                },
                "final_artifact_build": {
                    "workflow": "CI / Bundle",
                    "run_id": 9001,
                    "run_attempt": 2,
                    "url": "https://github.com/NVIDIA/NemoClaw/actions/runs/9001",
                    "event": "push",
                    "git_ref": tag,
                    "commit": CANDIDATE_COMMIT,
                    "conclusion": "success",
                    "bundles": {
                        "linux_arm64": { "artifact_id": 1001, "attempt": 2 },
                        "linux_amd64": { "artifact_id": 1002, "attempt": 2 },
                        "darwin_arm64": { "artifact_id": 1003, "attempt": 2 },
                        "windows_amd64": { "artifact_id": 1004, "attempt": 2 },
                    },
                },
                "reused_checks": [],
                "current_run_checks": ["cli_bundles", "unit", "contract", "integration", "live"],
            },
            "preflight": {
                "job_result": "success",
                "controller_revision": CONTROLLER_REVISION,
                "candidate_commit": CANDIDATE_COMMIT,
                "image_source_commit": IMAGE_SOURCE_COMMIT,
                "final_version": final_tag,
                "run_attempt": 1,
                "versions_json_sha256": versions_sha,
                "checked_images": ["hermes", "ollama-proxy"],
                "preflight_identity_sha256": preflight_id,
                "staging_identity_sha256": preflight_id,
            },
            "artifact_preparation": {
                "image_selection_job_result": "success",
                "image_build_job_result": "skipped",
                "runtime_images_job_result": "success",
                "image_source_commit": IMAGE_SOURCE_COMMIT,
                "images_rebuilt": false,
                "image_count": 14,
                "agent_metadata_count": 10,
                "inventory_sha256": inventory_sha,
                "version_pins_sha256": version_pins_sha,
                "versions_json_sha256": versions_sha,
            },
        });
        fs::write(&input_path, serde_json::to_string_pretty(&input).unwrap()).unwrap();

        Self {
            dir,
            tag: tag.to_owned(),
            evidence_path,
            sha256sums_path,
            input_path,
            summary_path,
        }
    }

    fn mutate_input(&self, f: impl FnOnce(&mut Value)) {
        let mut value: Value =
            serde_json::from_slice(&fs::read(&self.input_path).unwrap()).unwrap();
        f(&mut value);
        fs::write(
            &self.input_path,
            serde_json::to_string_pretty(&value).unwrap(),
        )
        .unwrap();
    }

    fn mutate_evidence(&self, f: impl FnOnce(&mut Value)) {
        let mut value: Value =
            serde_json::from_slice(&fs::read(&self.evidence_path).unwrap()).unwrap();
        f(&mut value);
        fs::write(
            &self.evidence_path,
            serde_json::to_string_pretty(&value).unwrap(),
        )
        .unwrap();
    }

    fn record(&self, extra_args: &[&str]) -> Output {
        Command::new(bin())
            .args([
                "release-evidence",
                "record",
                "--evidence",
                self.evidence_path.to_str().unwrap(),
                "--input",
                self.input_path.to_str().unwrap(),
                "--sha256sums",
                self.sha256sums_path.to_str().unwrap(),
                "--summary",
                self.summary_path.to_str().unwrap(),
            ])
            .args(extra_args)
            .output()
            .unwrap()
    }

    fn update_attestations(&self, attest_result: &str, extra_args: &[&str]) -> Output {
        Command::new(bin())
            .args([
                "release-evidence",
                "update-attestations",
                "--evidence",
                self.evidence_path.to_str().unwrap(),
                "--repository",
                REPOSITORY,
                "--version",
                &self.tag,
                "--commit",
                CANDIDATE_COMMIT,
                "--controller-revision",
                CONTROLLER_REVISION,
                "--sha256sums",
                self.sha256sums_path.to_str().unwrap(),
                "--attest-result",
                attest_result,
                "--summary",
                self.summary_path.to_str().unwrap(),
            ])
            .args(extra_args)
            .output()
            .unwrap()
    }

    fn evidence(&self) -> Value {
        serde_json::from_slice(&fs::read(&self.evidence_path).unwrap()).unwrap()
    }

    fn summary(&self) -> String {
        fs::read_to_string(&self.summary_path).unwrap()
    }
}

#[test]
fn release_candidate_receipt_expands_with_public_artifact_readiness_and_preserves_existing_fields()
{
    let fixture = Fixture::new("v0.1.0-rc.12", false, false);
    let before = fixture.evidence();

    let output = fixture.record(&["--require-staged-ready"]);
    assert!(output.status.success(), "{}", output_text(&output));

    let after = fixture.evidence();
    for preserved in [
        "version",
        "commit",
        "run",
        "signing",
        "archives",
        "installers",
        "verification",
    ] {
        assert_eq!(after[preserved], before[preserved], "preserved {preserved}");
    }

    let readiness = &after["artifact_readiness"];
    assert_eq!(readiness["schema_version"], 1);
    assert_eq!(readiness["scope"], "artifact_readiness");
    assert_eq!(readiness["status"], "passed");
    let notice = readiness["scope_notice"].as_str().unwrap().to_lowercase();
    assert!(
        notice.contains("not") && notice.contains("authorize publication"),
        "scope notice must disclaim publication authorization: {notice}"
    );
    assert_eq!(readiness["identity"]["version"], "v0.1.0-rc.12");
    assert_eq!(readiness["identity"]["final_version"], "v0.1.0");
    assert_eq!(readiness["identity"]["release_kind"], "release_candidate");
    assert_eq!(readiness["identity"]["commit"], CANDIDATE_COMMIT);
    assert_eq!(
        readiness["identity"]["controller_revision"],
        CONTROLLER_REVISION
    );
    assert_eq!(readiness["sections"]["qualification"]["status"], "passed");
    assert_eq!(
        readiness["sections"]["qualification"]["mode"],
        "current_tag_run"
    );
    assert_eq!(readiness["sections"]["preflight"]["status"], "passed");
    assert_eq!(
        readiness["sections"]["artifact_preparation"]["status"],
        "passed"
    );
    assert_eq!(readiness["sections"]["signing"]["status"], "passed");
    assert_eq!(
        readiness["sections"]["checksum_verification"]["status"],
        "passed"
    );
    assert_eq!(
        readiness["sections"]["attestation_verification"]["status"],
        "not_applicable"
    );

    let summary = fixture.summary();
    assert!(summary.contains("Artifact Readiness Summary"), "{summary}");
    assert!(summary.contains("`passed`"), "{summary}");
    assert!(
        summary.to_lowercase().contains("authorize publication"),
        "rendered summary must disclaim publication authorization: {summary}"
    );
    assert!(summary.contains(CANDIDATE_COMMIT), "{summary}");
    assert!(summary.contains(CONTROLLER_REVISION), "{summary}");
}

#[test]
fn final_release_stays_pending_during_staging_until_attestations_are_verified() {
    let fixture = Fixture::new("v0.1.0", true, true);

    let staged = fixture.record(&["--require-staged-ready"]);
    assert!(staged.status.success(), "{}", output_text(&staged));

    let evidence = fixture.evidence();
    assert_eq!(
        evidence["artifact_readiness"]["status"], "pending",
        "final release must not report passed before provenance attestations verify"
    );
    assert_eq!(
        evidence["artifact_readiness"]["sections"]["attestation_verification"]["status"],
        "pending"
    );

    // Append attestation verification for all archives, installers, and SHA256SUMS.
    let expected_files: Vec<String> =
        evidence["artifact_readiness"]["sections"]["attestation_verification"]["expected_files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
    assert_eq!(expected_files.len(), 7, "{expected_files:?}");

    fixture.mutate_evidence(|doc| {
        let verifications = doc["verification"].as_array_mut().unwrap();
        for file in &expected_files {
            verifications.push(json!({
                "command": format!("gh attestation verify {file} --repo {REPOSITORY} --format json"),
                "output": [{ "verificationResult": { "verifiedTimestamps": [] } }],
            }));
        }
    });

    let finalized = fixture.update_attestations("success", &["--require-passed"]);
    assert!(finalized.status.success(), "{}", output_text(&finalized));

    let after = fixture.evidence();
    assert_eq!(after["artifact_readiness"]["status"], "passed");
    assert_eq!(
        after["artifact_readiness"]["sections"]["attestation_verification"]["status"],
        "passed"
    );
    assert_eq!(
        after["artifact_readiness"]["sections"]["attestation_verification"]["verified_files"]
            .as_array()
            .unwrap()
            .len(),
        7
    );
    let summary = fixture.summary();
    assert!(summary.contains("`passed`"), "{summary}");
    assert!(summary.contains("7/7"), "{summary}");
}

#[test]
fn final_release_attestation_update_rejects_missing_file_or_drifted_identity() {
    let fixture = Fixture::new("v0.1.0", true, true);
    assert!(fixture.record(&["--require-staged-ready"]).status.success());

    // Only verify archives, omit SHA256SUMS.
    fixture.mutate_evidence(|doc| {
        let verifications = doc["verification"].as_array_mut().unwrap();
        for platform in PLATFORMS {
            let file = format!("nemoclaw-v0.1.0-{platform}.tar.gz");
            verifications.push(json!({
                "command": format!("gh attestation verify {file} --repo {REPOSITORY} --format json"),
                "output": [{ "ok": true }],
            }));
        }
    });

    let missing = fixture.update_attestations("success", &["--require-passed"]);
    assert!(!missing.status.success());
    let evidence = fixture.evidence();
    assert_eq!(
        evidence["artifact_readiness"]["sections"]["attestation_verification"]["status"],
        "missing"
    );
    assert_eq!(evidence["artifact_readiness"]["status"], "missing");

    // Controller revision changed between staging and publish -> invalidated.
    let drifted = Command::new(bin())
        .args([
            "release-evidence",
            "update-attestations",
            "--evidence",
            fixture.evidence_path.to_str().unwrap(),
            "--repository",
            REPOSITORY,
            "--version",
            "v0.1.0",
            "--commit",
            CANDIDATE_COMMIT,
            "--controller-revision",
            OTHER_COMMIT,
            "--sha256sums",
            fixture.sha256sums_path.to_str().unwrap(),
            "--attest-result",
            "success",
            "--require-passed",
        ])
        .output()
        .unwrap();
    assert!(!drifted.status.success());
    let after_drift = fixture.evidence();
    assert_eq!(after_drift["artifact_readiness"]["status"], "invalidated");
}

#[test]
fn qualification_supports_valid_rc_reuse_and_invalidates_mismatched_or_expired_rc_evidence() {
    let fixture = Fixture::new("v0.1.0", true, true);
    let inputs_sha = sha256_hex(b"qualification-inputs-v1");
    fixture.mutate_input(|input| {
        input["qualification"] = json!({
            "mode": "reused_rc",
            "source": {
                "workflow": "CI / Bundle",
                "run_id": 7777,
                "run_attempt": 1,
                "url": "https://github.com/NVIDIA/NemoClaw/actions/runs/7777",
                "event": "push",
                "git_ref": "v0.1.0-rc.10",
                "commit": CANDIDATE_COMMIT,
                "conclusion": "success",
                "source_tag": "v0.1.0-rc.10",
                "image_source_commit": IMAGE_SOURCE_COMMIT,
                "inputs_sha256": inputs_sha,
                "expected_inputs_sha256": inputs_sha,
                "expired": false,
            },
            "final_artifact_build": {
                "workflow": "CI / Bundle",
                "run_id": 8888,
                "run_attempt": 1,
                "url": "https://github.com/NVIDIA/NemoClaw/actions/runs/8888",
                "event": "push",
                "git_ref": "v0.1.0",
                "commit": CANDIDATE_COMMIT,
                "conclusion": "success",
                "bundles": {
                    "linux_arm64": { "artifact_id": 2001, "attempt": 1 },
                    "linux_amd64": { "artifact_id": 2002, "attempt": 1 },
                    "darwin_arm64": { "artifact_id": 2003, "attempt": 1 },
                    "windows_amd64": { "artifact_id": 2004, "attempt": 1 },
                },
            },
            "reused_checks": ["unit", "contract", "integration", "live"],
            "current_run_checks": ["cli_bundles", "version_stamp", "bundle_smoke"],
        });
    });

    let ok = fixture.record(&["--require-staged-ready"]);
    assert!(ok.status.success(), "{}", output_text(&ok));
    let evidence = fixture.evidence();
    assert_eq!(
        evidence["artifact_readiness"]["sections"]["qualification"]["status"],
        "passed"
    );
    assert_eq!(
        evidence["artifact_readiness"]["sections"]["qualification"]["mode"],
        "reused_rc"
    );
    let summary = fixture.summary();
    assert!(summary.contains("reused_rc"), "{summary}");
    assert!(summary.contains("v0.1.0-rc.10"), "{summary}");
    assert!(summary.contains("7777"), "{summary}");
    assert!(summary.contains("8888"), "{summary}");

    // Mismatched RC commit -> invalidated.
    let bad_commit = Fixture::new("v0.1.0", true, true);
    bad_commit.mutate_input(|input| {
        input["qualification"] =
            evidence["artifact_readiness"]["sections"]["qualification"].clone();
        // Rebuild valid input shape with wrong commit on reused RC source.
        input["qualification"] = json!({
            "mode": "reused_rc",
            "source": {
                "workflow": "CI / Bundle",
                "run_id": 7777,
                "run_attempt": 1,
                "url": "https://github.com/NVIDIA/NemoClaw/actions/runs/7777",
                "event": "push",
                "git_ref": "v0.1.0-rc.10",
                "commit": OTHER_COMMIT,
                "conclusion": "success",
                "source_tag": "v0.1.0-rc.10",
                "image_source_commit": IMAGE_SOURCE_COMMIT,
            },
            "final_artifact_build": {
                "workflow": "CI / Bundle",
                "run_id": 8888,
                "run_attempt": 1,
                "url": "https://github.com/NVIDIA/NemoClaw/actions/runs/8888",
                "event": "push",
                "git_ref": "v0.1.0",
                "commit": CANDIDATE_COMMIT,
                "conclusion": "success",
                "bundles": {
                    "linux_arm64": { "artifact_id": 2001, "attempt": 1 },
                    "linux_amd64": { "artifact_id": 2002, "attempt": 1 },
                    "darwin_arm64": { "artifact_id": 2003, "attempt": 1 },
                    "windows_amd64": { "artifact_id": 2004, "attempt": 1 },
                },
            },
            "reused_checks": ["unit", "contract"],
            "current_run_checks": ["cli_bundles"],
        });
    });
    let out = bad_commit.record(&["--require-staged-ready"]);
    assert!(!out.status.success());
    assert_eq!(
        bad_commit.evidence()["artifact_readiness"]["sections"]["qualification"]["status"],
        "invalidated"
    );
    assert_eq!(
        bad_commit.evidence()["artifact_readiness"]["status"],
        "invalidated"
    );

    // Changed qualification inputs or expired RC evidence -> invalidated.
    for (label, mutate) in [
        (
            "changed_inputs",
            Box::new(|q: &mut Value| {
                q["source"]["inputs_sha256"] = json!(sha256_hex(b"old-inputs"));
                q["source"]["expected_inputs_sha256"] = json!(sha256_hex(b"new-inputs"));
            }) as Box<dyn FnOnce(&mut Value)>,
        ),
        (
            "expired",
            Box::new(|q: &mut Value| {
                q["source"]["expired"] = json!(true);
            }),
        ),
        (
            "wrong_rc_version",
            Box::new(|q: &mut Value| {
                q["source"]["source_tag"] = json!("v0.1.1-rc.1");
                q["source"]["git_ref"] = json!("v0.1.1-rc.1");
            }),
        ),
    ] {
        let case = Fixture::new("v0.1.0", true, true);
        case.mutate_input(|input| {
            let mut q = json!({
                "mode": "reused_rc",
                "source": {
                    "workflow": "CI / Bundle",
                    "run_id": 7777,
                    "run_attempt": 1,
                    "url": "https://github.com/NVIDIA/NemoClaw/actions/runs/7777",
                    "event": "push",
                    "git_ref": "v0.1.0-rc.10",
                    "commit": CANDIDATE_COMMIT,
                    "conclusion": "success",
                    "source_tag": "v0.1.0-rc.10",
                    "image_source_commit": IMAGE_SOURCE_COMMIT,
                },
                "final_artifact_build": {
                    "workflow": "CI / Bundle",
                    "run_id": 8888,
                    "run_attempt": 1,
                    "url": "https://github.com/NVIDIA/NemoClaw/actions/runs/8888",
                    "event": "push",
                    "git_ref": "v0.1.0",
                    "commit": CANDIDATE_COMMIT,
                    "conclusion": "success",
                    "bundles": {
                        "linux_arm64": { "artifact_id": 2001, "attempt": 1 },
                        "linux_amd64": { "artifact_id": 2002, "attempt": 1 },
                        "darwin_arm64": { "artifact_id": 2003, "attempt": 1 },
                        "windows_amd64": { "artifact_id": 2004, "attempt": 1 },
                    },
                },
                "reused_checks": ["unit", "contract"],
                "current_run_checks": ["cli_bundles"],
            });
            mutate(&mut q);
            input["qualification"] = q;
        });
        let out = case.record(&["--require-staged-ready"]);
        assert!(!out.status.success(), "{label} must fail staged readiness");
        assert_eq!(
            case.evidence()["artifact_readiness"]["sections"]["qualification"]["status"],
            "invalidated",
            "{label}"
        );
    }
}

#[test]
fn missing_failed_pending_unknown_and_invalidated_states_are_distinguished_and_cannot_pass() {
    // 1. Failed qualification conclusion.
    let failed = Fixture::new("v0.1.0-rc.12", false, false);
    failed.mutate_input(|input| {
        input["qualification"]["source"]["conclusion"] = json!("failure");
    });
    assert!(!failed.record(&["--require-staged-ready"]).status.success());
    assert_eq!(
        failed.evidence()["artifact_readiness"]["sections"]["qualification"]["status"],
        "failed"
    );
    assert_eq!(failed.evidence()["artifact_readiness"]["status"], "failed");

    // 2. Pending qualification run.
    let pending = Fixture::new("v0.1.0-rc.12", false, false);
    pending.mutate_input(|input| {
        input["qualification"]["source"]["conclusion"] = json!("in_progress");
    });
    let pending_out = pending.record(&[]);
    assert!(pending_out.status.success());
    assert_eq!(
        pending.evidence()["artifact_readiness"]["sections"]["qualification"]["status"],
        "pending"
    );
    assert_eq!(
        pending.evidence()["artifact_readiness"]["status"],
        "pending"
    );

    // 3. Unknown qualification conclusion.
    let unknown = Fixture::new("v0.1.0-rc.12", false, false);
    unknown.mutate_input(|input| {
        input["qualification"]["source"]["conclusion"] = json!("stale_custom_state");
    });
    assert!(!unknown.record(&["--require-staged-ready"]).status.success());
    assert_eq!(
        unknown.evidence()["artifact_readiness"]["sections"]["qualification"]["status"],
        "unknown"
    );
    assert_eq!(
        unknown.evidence()["artifact_readiness"]["status"],
        "unknown"
    );

    // 4. Missing preflight evidence.
    let missing_preflight = Fixture::new("v0.1.0-rc.12", false, false);
    missing_preflight.mutate_input(|input| {
        input.as_object_mut().unwrap().remove("preflight");
    });
    assert!(
        !missing_preflight
            .record(&["--require-staged-ready"])
            .status
            .success()
    );
    assert_eq!(
        missing_preflight.evidence()["artifact_readiness"]["sections"]["preflight"]["status"],
        "missing"
    );
    assert_eq!(
        missing_preflight.evidence()["artifact_readiness"]["status"],
        "missing"
    );

    // 5. Preflight capability explicitly marked not_implemented cannot claim passed.
    let not_impl = Fixture::new("v0.1.0-rc.12", false, false);
    not_impl.mutate_input(|input| {
        input["preflight"] = json!({ "capability": "not_implemented" });
    });
    assert!(not_impl.record(&[]).status.success());
    assert_eq!(
        not_impl.evidence()["artifact_readiness"]["sections"]["preflight"]["status"],
        "not_implemented"
    );
    assert_ne!(
        not_impl.evidence()["artifact_readiness"]["status"],
        "passed"
    );

    // 6. Controller revision mismatch invalidates preflight.
    let changed_controller = Fixture::new("v0.1.0-rc.12", false, false);
    changed_controller.mutate_input(|input| {
        input["preflight"]["controller_revision"] = json!(OTHER_COMMIT);
    });
    assert!(
        !changed_controller
            .record(&["--require-staged-ready"])
            .status
            .success()
    );
    assert_eq!(
        changed_controller.evidence()["artifact_readiness"]["sections"]["preflight"]["status"],
        "invalidated"
    );
    assert_eq!(
        changed_controller.evidence()["artifact_readiness"]["status"],
        "invalidated"
    );

    // 7. Preflight checked identity != staging recomputed identity -> invalidated.
    let changed_identity = Fixture::new("v0.1.0-rc.12", false, false);
    changed_identity.mutate_input(|input| {
        input["preflight"]["staging_identity_sha256"] = json!(sha256_hex(b"drifted-inputs"));
    });
    assert!(
        !changed_identity
            .record(&["--require-staged-ready"])
            .status
            .success()
    );
    assert_eq!(
        changed_identity.evidence()["artifact_readiness"]["sections"]["preflight"]["status"],
        "invalidated"
    );

    // 8. Tampered archive checksum in SHA256SUMS -> artifact_preparation invalidated.
    let tampered = Fixture::new("v0.1.0-rc.12", false, false);
    let sums = fs::read_to_string(&tampered.sha256sums_path).unwrap();
    let bad_sums = sums.replacen(&sums[..64], &sha256_hex(b"different-archive-bytes"), 1);
    fs::write(&tampered.sha256sums_path, bad_sums).unwrap();
    assert!(
        !tampered
            .record(&["--require-staged-ready"])
            .status
            .success()
    );
    assert_eq!(
        tampered.evidence()["artifact_readiness"]["sections"]["artifact_preparation"]["status"],
        "invalidated"
    );
    assert_eq!(
        tampered.evidence()["artifact_readiness"]["status"],
        "invalidated"
    );
}

#[test]
fn allowlist_rejects_security_scanning_fields_in_input() {
    for (field, value) in [
        (
            "gate",
            json!({ "status": "blocked", "publication_authorized": false }),
        ),
        ("policy_sha256", json!(sha256_hex(b"policy"))),
        ("security_status", json!("blocked")),
        ("assessment_sha256", json!(sha256_hex(b"assessment"))),
        (
            "findings",
            json!([{ "id": "CVE-2026-99999", "severity": "Critical" }]),
        ),
    ] {
        let fixture = Fixture::new("v0.1.0-rc.12", false, false);
        fixture.mutate_input(|input| {
            input[field] = value;
        });
        let output = fixture.record(&[]);
        let text = output_text(&output);
        assert!(
            !output.status.success() && text.contains("unknown field"),
            "unexpected security field {field} must be rejected as an unknown field: {text}"
        );
    }
}

#[cfg(unix)]
#[test]
fn workflow_orchestration_excludes_surrounding_security_scanning_data_and_rc_image_digests() {
    use std::os::unix::fs::PermissionsExt;

    let workflow: Value = serde_saphyr::from_str(
        &fs::read_to_string(repository().join(".github/workflows/release.yml")).unwrap(),
    )
    .unwrap();
    let script = workflow["jobs"]["stage"]["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|step| step["name"] == "Record artifact readiness")
        .expect("stage job must have a 'Record artifact readiness' step")["run"]
        .as_str()
        .unwrap()
        .to_owned();

    let run_with_security_state = |gate_result: &str, gate_status: &str| -> (String, String) {
        let fixture = Fixture::new("v0.1.0-rc.12", false, false);
        let root = fixture.dir.path();
        let cli_dir = root.join("cli-bundles");
        let bundles_dir = root.join("bundles");
        let security_report_dir = root.join("security-report");
        let security_inputs_dir = root.join("security-inputs");
        let bin_dir = root.join("bin");
        for d in [
            &cli_dir,
            &bundles_dir,
            &security_report_dir,
            &security_inputs_dir,
            &bin_dir,
        ] {
            fs::create_dir_all(d).unwrap();
        }
        fs::copy(
            &fixture.evidence_path,
            cli_dir.join("release-evidence.json"),
        )
        .unwrap();
        fs::copy(&fixture.sha256sums_path, cli_dir.join("SHA256SUMS")).unwrap();

        let private_image_digest = format!("sha256:{}", "d".repeat(64));
        let inventory = json!([
            {
                "name": "hermes",
                "repository": "ghcr.io/nvidia/nemoclaw/v1/hermes",
                "index_digest": private_image_digest,
                "manifests": { "manifests": [] },
            },
            {
                "name": "ollama-proxy",
                "repository": "ghcr.io/nvidia/nemoclaw/v1/ollama-proxy",
                "index_digest": format!("sha256:{}", "e".repeat(64)),
                "manifests": { "manifests": [] },
            }
        ]);
        fs::write(root.join("inventory.json"), inventory.to_string()).unwrap();
        fs::write(bundles_dir.join("hermes.metadata.json"), "{}").unwrap();
        fs::write(
            root.join("version-pins.json"),
            r#"{"release":"v0.1.0-rc.12"}"#,
        )
        .unwrap();

        // Populate representative private security-scanning artifacts in RUNNER_TEMP.
        let policy_sha = sha256_hex(b"private-exception-policy");
        let assessment_sha = sha256_hex(b"private-assessment-report");
        fs::write(
            security_report_dir.join("gate.json"),
            json!({
                "schema_version": 1,
                "status": gate_status,
                "publication_authorized": gate_result == "0",
                "assessment_sha256": assessment_sha,
                "policy": {
                    "policy_sha256": policy_sha,
                    "blocking_findings": 3,
                    "expired_exceptions": ["EXC-2026-SECRET-01"],
                },
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            security_report_dir.join("assessment.json"),
            json!({
                "scanner": "grype-0.99.0-secret-db",
                "database_built": "2026-12-07T00:00:00Z",
                "findings": [{
                    "advisory": "GHSA-xxxx-yyyy-zzzz",
                    "cve": "CVE-2026-99999",
                    "package": "libopenssl-vulnerable-pkg",
                    "severity": "Critical",
                    "exception_expiry": "2027-01-01",
                }],
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            security_report_dir.join("assessment.sarif"),
            r#"{"version":"2.1.0","runs":[{"results":[{"ruleId":"CVE-2026-99999"}]}]}"#,
        )
        .unwrap();
        fs::write(security_inputs_dir.join("sboms.json"), "[]").unwrap();

        // Fake cargo that invokes the built nemoclaw-build binary directly.
        let cargo_shim = bin_dir.join("cargo");
        fs::write(
            &cargo_shim,
            "#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done\nshift\nexec \"$CONTROLLER_BIN\" \"$@\"\n",
        )
        .unwrap();
        fs::set_permissions(&cargo_shim, fs::Permissions::from_mode(0o700)).unwrap();
        if !["/usr/bin/sha256sum", "/bin/sha256sum"]
            .iter()
            .any(|p| Path::new(p).exists())
        {
            let sha_shim = bin_dir.join("sha256sum");
            fs::write(&sha_shim, "#!/bin/sh\nexec /usr/bin/shasum -a 256 \"$@\"\n").unwrap();
            fs::set_permissions(&sha_shim, fs::Permissions::from_mode(0o700)).unwrap();
        }

        let versions_sha = sha256_hex(&fs::read(repository().join("versions.json")).unwrap());
        let preflight_id = sha256_hex(b"matching-preflight-id");
        let bundle_attempts = json!({
            "linux_arm64": { "artifact_id": 1001, "attempt": 2 },
            "linux_amd64": { "artifact_id": 1002, "attempt": 2 },
            "darwin_arm64": { "artifact_id": 1003, "attempt": 2 },
            "windows_amd64": { "artifact_id": 1004, "attempt": 2 },
        })
        .to_string();

        let summary_file = root.join("step-summary.md");
        let output = Command::new("/bin/bash")
            .args(["-euo", "pipefail", "-c", &script])
            .current_dir(repository())
            .env_clear()
            .env("PATH", format!("{}:/usr/bin:/bin", bin_dir.display()))
            .env("CONTROLLER_BIN", bin())
            .env("RUNNER_TEMP", root)
            .env("GITHUB_STEP_SUMMARY", &summary_file)
            .env("GITHUB_REPOSITORY", REPOSITORY)
            .env("GITHUB_SERVER_URL", "https://github.com")
            .env("GITHUB_SHA", CANDIDATE_COMMIT)
            .env("GITHUB_REF_NAME", "v0.1.0-rc.12")
            .env("GITHUB_RUN_ID", "4242")
            .env("GITHUB_RUN_ATTEMPT", "2")
            .env("CONTROLLER_REVISION", CONTROLLER_REVISION)
            .env("IMAGE_SOURCE", IMAGE_SOURCE_COMMIT)
            .env("IMAGES_REBUILT", "false")
            .env("SELECT_RESULT", "success")
            .env("BUILD_RESULT", "skipped")
            .env("RUNTIMES_RESULT", "success")
            .env("PREFLIGHT_RESULT", "success")
            .env("PREFLIGHT_NAMES", "hermes ollama-proxy")
            .env("PREFLIGHT_IDENTITY", &preflight_id)
            .env("STAGING_PREFLIGHT_IDENTITY", &preflight_id)
            .env("PREFLIGHT_VERSIONS_SHA256", &versions_sha)
            .env("PREFLIGHT_FINAL_TAG", "v0.1.0")
            .env("PREFLIGHT_RUN_ATTEMPT", "1")
            .env("BUNDLES_RUN_ID", "9001")
            .env("BUNDLES_RUN_ATTEMPT", "2")
            .env(
                "BUNDLES_SOURCE_URL",
                "https://github.com/NVIDIA/NemoClaw/actions/runs/9001",
            )
            .env("BUNDLES_CONCLUSION", "success")
            .env("BUNDLES_HEAD_SHA", CANDIDATE_COMMIT)
            .env("BUNDLES_HEAD_BRANCH", "v0.1.0-rc.12")
            .env("BUNDLES_EVENT", "push")
            .env("BUNDLES_ATTEMPTS", &bundle_attempts)
            // Surrounding security orchestration variables that must NEVER leak.
            .env("POLICY_SHA256", &policy_sha)
            .env("GATE_RESULT", gate_result)
            .env("SECURITY_STATUS", gate_status)
            .env("ASSESSMENT_SHA256", &assessment_sha)
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", output_text(&output));

        let receipt = fs::read_to_string(cli_dir.join("release-evidence.json")).unwrap();
        let summary = fs::read_to_string(&summary_file).unwrap();

        let forbidden = [
            "CVE-2026-99999",
            "GHSA-xxxx-yyyy-zzzz",
            "libopenssl-vulnerable-pkg",
            "EXC-2026-SECRET-01",
            "grype-0.99.0-secret-db",
            "gate.json",
            "assessment.json",
            "assessment.sarif",
            "release-security",
            "blocking_findings",
            "publication_authorized",
            policy_sha.as_str(),
            assessment_sha.as_str(),
        ];
        for secret in forbidden {
            assert!(
                !receipt.contains(secret),
                "public release-evidence.json leaked security data {secret:?}: {receipt}"
            );
            assert!(
                !summary.contains(secret),
                "public workflow summary leaked security data {secret:?}: {summary}"
            );
        }
        // Public workflow summary must not expose RC image digests.
        assert!(
            !summary.contains(&"d".repeat(64)) && !summary.contains(&"e".repeat(64)),
            "public workflow summary leaked private RC image digest: {summary}"
        );

        (receipt, summary)
    };

    let (receipt_when_blocked, summary_when_blocked) = run_with_security_state("2", "blocked");
    let (receipt_when_passed, summary_when_passed) = run_with_security_state("0", "passed");

    assert_eq!(
        receipt_when_blocked, receipt_when_passed,
        "public receipt must not vary with surrounding security-scanning outcome"
    );
    assert_eq!(
        summary_when_blocked, summary_when_passed,
        "public summary must not vary with surrounding security-scanning outcome"
    );
}

#[cfg(unix)]
#[test]
fn publish_workflow_finalizes_attestations_in_receipt_and_refuses_security_assets() {
    use std::os::unix::fs::PermissionsExt;

    let workflow: Value = serde_saphyr::from_str(
        &fs::read_to_string(repository().join(".github/workflows/release.yml")).unwrap(),
    )
    .unwrap();
    let step_script = |name: &str| -> String {
        workflow["jobs"]["release"]["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|step| step["name"] == name)
            .unwrap_or_else(|| panic!("release job missing step {name:?}"))["run"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let verify_script = step_script("Verify the CLI archives' attestations");
    let publish_script = step_script("Publish the draft");

    // Stage a final release first so release-evidence.json starts in pending attestation state.
    let fixture = Fixture::new("v0.1.0", true, true);
    assert!(fixture.record(&["--require-staged-ready"]).status.success());
    assert_eq!(
        fixture.evidence()["artifact_readiness"]["status"],
        "pending"
    );

    let root = fixture.dir.path();
    let draft_dir = root.join("draft-assets");
    let bin_dir = root.join("bin");
    fs::create_dir_all(&draft_dir).unwrap();
    fs::create_dir_all(&bin_dir).unwrap();

    // Populate draft assets matching the checksums in SHA256SUMS.
    for platform in PLATFORMS {
        let name = format!("nemoclaw-v0.1.0-{platform}.tar.gz");
        fs::write(draft_dir.join(&name), format!("archive-v0.1.0-{platform}")).unwrap();
    }
    for (platform, ext) in [("darwin_arm64", "pkg"), ("windows_amd64", "msi")] {
        let name = format!("nemoclaw-v0.1.0-{platform}.{ext}");
        fs::write(
            draft_dir.join(&name),
            format!("installer-v0.1.0-{platform}"),
        )
        .unwrap();
    }
    fs::copy(&fixture.sha256sums_path, draft_dir.join("SHA256SUMS")).unwrap();
    fs::copy(
        &fixture.evidence_path,
        draft_dir.join("release-evidence.json"),
    )
    .unwrap();

    // Fake gh supporting view, download, attestation verify, upload, and edit.
    let fake_gh = r#"#!/bin/sh
set -eu
case "$1 $2" in
  "release view")
    case "$*" in
      *"--json isDraft"*) echo true; exit 0 ;;
      *"--json assets"*)
        jq -n --arg extra "${EXTRA_SECURITY_ASSET:-}" '
          (["SHA256SUMS", "release-evidence.json"] + (if $extra != "" then [$extra] else [] end))
          | map({name: .}) | {assets: .}' | jq -r '[.assets[].name | select(. == "assessment.json" or . == "assessment.sarif" or . == "gate.json")] | join("\n")'
        exit 0 ;;
    esac
    ;;
  "release download")
    dir=
    while [ $# -gt 0 ]; do
      if [ "$1" = --dir ]; then dir=$2; shift; fi
      shift
    done
    mkdir -p "$dir"
    cp "$DRAFT_DIR"/* "$dir/"
    exit 0 ;;
  "attestation verify")
    file=$3
    printf '[{"subject":"%s","verified":true}]\n' "$file"
    exit 0 ;;
  "release upload")
    cp release-evidence.json "$DRAFT_DIR/uploaded-release-evidence.json"
    exit 0 ;;
  "release edit")
    touch "$DRAFT_DIR/published"
    exit 0 ;;
esac
echo "unexpected gh $*" >&2
exit 2
"#;
    let gh_path = bin_dir.join("gh");
    fs::write(&gh_path, fake_gh).unwrap();
    fs::set_permissions(&gh_path, fs::Permissions::from_mode(0o700)).unwrap();

    let cargo_shim = bin_dir.join("cargo");
    fs::write(
        &cargo_shim,
        "#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done\nshift\nexec \"$CONTROLLER_BIN\" \"$@\"\n",
    )
    .unwrap();
    fs::set_permissions(&cargo_shim, fs::Permissions::from_mode(0o700)).unwrap();

    if !["/usr/bin/sha256sum", "/bin/sha256sum"]
        .iter()
        .any(|p| Path::new(p).exists())
    {
        let sha_shim = bin_dir.join("sha256sum");
        fs::write(&sha_shim, "#!/bin/sh\nexec /usr/bin/shasum -a 256 \"$@\"\n").unwrap();
        fs::set_permissions(&sha_shim, fs::Permissions::from_mode(0o700)).unwrap();
    }

    let summary_file = root.join("publish-summary.md");
    let verify_out = Command::new("/bin/bash")
        .args(["-euo", "pipefail", "-c", &verify_script])
        .current_dir(repository())
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", bin_dir.display()))
        .env("CONTROLLER_BIN", bin())
        .env("DRAFT_DIR", &draft_dir)
        .env("RUNNER_TEMP", root)
        .env("GITHUB_WORKSPACE", repository())
        .env("GITHUB_STEP_SUMMARY", &summary_file)
        .env("GITHUB_REPOSITORY", REPOSITORY)
        .env("GH_TOKEN", "token")
        .env("TAG", "v0.1.0")
        .env("CANDIDATE_REVISION", CANDIDATE_COMMIT)
        .env("CONTROLLER_REVISION", CONTROLLER_REVISION)
        .env("ATTEST_RESULT", "success")
        .output()
        .unwrap();
    assert!(verify_out.status.success(), "{}", output_text(&verify_out));

    let uploaded: Value = serde_json::from_slice(
        &fs::read(draft_dir.join("uploaded-release-evidence.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(uploaded["artifact_readiness"]["status"], "passed");
    assert_eq!(
        uploaded["artifact_readiness"]["sections"]["attestation_verification"]["status"],
        "passed"
    );
    let summary = fs::read_to_string(&summary_file).unwrap();
    assert!(summary.contains("Artifact Readiness Summary"), "{summary}");
    assert!(summary.contains("`passed`"), "{summary}");
    assert!(summary.contains("7/7 files verified"), "{summary}");

    // Publish the draft still refuses if any security assessment asset is attached.
    for security_asset in ["gate.json", "assessment.json", "assessment.sarif"] {
        let refused = Command::new("/bin/bash")
            .args(["-euo", "pipefail", "-c", &publish_script])
            .current_dir(repository())
            .env_clear()
            .env("PATH", format!("{}:/usr/bin:/bin", bin_dir.display()))
            .env("DRAFT_DIR", &draft_dir)
            .env("EXTRA_SECURITY_ASSET", security_asset)
            .env("GITHUB_REPOSITORY", REPOSITORY)
            .env("GH_TOKEN", "token")
            .env("TAG", "v0.1.0")
            .output()
            .unwrap();
        assert!(
            !refused.status.success(),
            "publish must refuse {security_asset}: {}",
            output_text(&refused)
        );
        assert!(
            !draft_dir.join("published").exists(),
            "draft must not publish when {security_asset} is present"
        );
    }

    // Without security assets, publish succeeds.
    let published = Command::new("/bin/bash")
        .args(["-euo", "pipefail", "-c", &publish_script])
        .current_dir(repository())
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", bin_dir.display()))
        .env("DRAFT_DIR", &draft_dir)
        .env("GITHUB_REPOSITORY", REPOSITORY)
        .env("GH_TOKEN", "token")
        .env("TAG", "v0.1.0")
        .output()
        .unwrap();
    assert!(published.status.success(), "{}", output_text(&published));
    assert!(draft_dir.join("published").exists());
}

#[cfg(unix)]
#[test]
fn find_cli_bundles_emits_qualification_run_and_bundle_attempt_metadata() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let bin_dir = dir.path().join("bin");
    fs::create_dir_all(&bin_dir).unwrap();

    let fake_gh = r#"#!/bin/sh
set -eu
filter=
endpoint=
cmd=$1
shift
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) filter=$2; shift ;;
    --repo|--workflow|--commit|--branch|--json) shift ;;
    --*) ;;
    *) endpoint="$endpoint $1" ;;
  esac
  shift
done
case "$cmd$endpoint" in
  "run list")
    jq -n '[{databaseId: 9001, event: "push", url: "https://github.com/NVIDIA/NemoClaw/actions/runs/9001"}]' | jq -r "$filter"
    ;;
  "api repos/NVIDIA/NemoClaw/actions/runs/9001")
    jq -n --arg sha "$GITHUB_SHA" --arg tag "$GITHUB_REF_NAME" \
      '{status: "completed", conclusion: "success", run_attempt: 3, head_sha: $sha, head_branch: $tag, event: "push"}' \
      | jq -r "$filter"
    ;;
  "api repos/NVIDIA/NemoClaw/actions/runs/9001/artifacts?per_page=100")
    jq -n --arg sha "$GITHUB_SHA" '{artifacts: [
      {id: 10, name: ("bundle-linux_arm64-" + $sha + "-1"), expired: false},
      {id: 11, name: ("bundle-linux_arm64-" + $sha + "-3"), expired: false},
      {id: 12, name: ("bundle-linux_amd64-" + $sha + "-2"), expired: false},
      {id: 13, name: ("bundle-darwin_arm64-" + $sha + "-3"), expired: false},
      {id: 14, name: ("bundle-windows_amd64-" + $sha + "-1"), expired: false}
    ]}' | jq -r "$filter"
    ;;
  *)
    echo "unexpected gh $cmd$endpoint" >&2
    exit 2
    ;;
esac
"#;
    let gh_path = bin_dir.join("gh");
    fs::write(&gh_path, fake_gh).unwrap();
    fs::set_permissions(&gh_path, fs::Permissions::from_mode(0o700)).unwrap();

    let output_file = dir.path().join("github_output");
    fs::write(&output_file, "").unwrap();

    let output = Command::new("/bin/bash")
        .args(["--noprofile", "--norc", "-e"])
        .arg(repository().join(".github/scripts/find-cli-bundles.sh"))
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", bin_dir.display()))
        .env("GITHUB_OUTPUT", &output_file)
        .env("GITHUB_REPOSITORY", REPOSITORY)
        .env("GITHUB_SHA", CANDIDATE_COMMIT)
        .env("GITHUB_REF_NAME", "v0.1.0-rc.12")
        .env("GH_TOKEN", "token")
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", output_text(&output));

    let outputs: std::collections::BTreeMap<String, String> = fs::read_to_string(&output_file)
        .unwrap()
        .lines()
        .filter_map(|line| line.split_once('='))
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
    assert_eq!(outputs["run"], "9001");
    assert_eq!(outputs["run_attempt"], "3");
    assert_eq!(outputs["conclusion"], "success");
    assert_eq!(outputs["head_sha"], CANDIDATE_COMMIT);
    assert_eq!(outputs["head_branch"], "v0.1.0-rc.12");
    assert_eq!(outputs["event"], "push");
    let attempts: Value = serde_json::from_str(&outputs["bundle_attempts"]).unwrap();
    assert_eq!(
        attempts,
        json!({
            "linux_arm64": { "artifact_id": 11, "attempt": 3 },
            "linux_amd64": { "artifact_id": 12, "attempt": 2 },
            "darwin_arm64": { "artifact_id": 13, "attempt": 3 },
            "windows_amd64": { "artifact_id": 14, "attempt": 1 },
        })
    );
}
