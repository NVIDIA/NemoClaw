// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use std::fs;

#[test]
fn exporting_a_file_refuses_a_docker_desktop_option_for_other_gateway_targets_without_writing() {
    use nemoclaw_sdk::config::{Document, Gateway, ManagedTarget};

    let managed = Document::parse(
        include_bytes!("../../nemoclaw-e2e/cases/docker-openclaw-nvidia.yaml").as_slice(),
    )
    .unwrap();
    let mut podman = managed.clone();
    let Gateway::Managed(gateway) = &mut podman.spec.gateway else {
        panic!("managed fixture")
    };
    gateway.target = ManagedTarget::Podman(gateway.target.local().unwrap().clone());
    let external = Document::parse(
        include_bytes!("../../nemoclaw-sdk/tests/fixtures/config/local.yaml").as_slice(),
    )
    .unwrap();
    let directory = tempfile::tempdir().unwrap();
    for (name, document) in [("podman", podman), ("external", external)] {
        let input = directory.path().join(format!("{name}.yaml"));
        let output = directory.path().join(name);
        fs::write(&input, serde_json::to_vec(&document).unwrap()).unwrap();
        let result = crate::nemoclaw()
            .arg("export")
            .arg(&input)
            .args(["--format", "hcl", "--docker-desktop", "--output"])
            .arg(&output)
            .output()
            .unwrap();
        assert_eq!(
            result.status.code(),
            Some(1),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(
            String::from_utf8_lossy(&result.stderr)
                .contains("--docker-desktop requires a managed Docker gateway")
        );
        assert!(!output.exists());
    }
}

#[test]
fn json_operation_failures_have_one_result_and_no_secret_or_state_mutation() {
    let directory = tempfile::tempdir().unwrap();
    let config = directory.path().join("input.yaml");
    fs::write(&config, "apiKey: secret-sentinel").unwrap();
    for operation in ["plan", "apply", "destroy"] {
        let state = directory.path().join(operation);
        let mut command = crate::nemoclaw();
        command.args([operation, "-o", "json", "--progress", "off"]);
        if operation != "destroy" {
            command.arg(&config);
        }
        let output = command
            .arg("--bundle")
            .arg(directory.path().join("missing-bundle"))
            .arg("--state-dir")
            .arg(&state)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1), "{operation}");
        let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(result["outcome"], "failed", "{result}");
        assert!(!String::from_utf8_lossy(&output.stdout).contains("secret-sentinel"));
        assert!(output.stderr.is_empty(), "{operation}: {:?}", output.stderr);
        assert!(!state.exists());
    }
}

#[test]
fn preflight_failures_report_no_runtime_mutations_in_text_and_json() {
    let directory = tempfile::tempdir().unwrap();
    let config = write_credential_document(directory.path());
    for format in ["text", "json"] {
        for failure in ["missing-input", "missing-credential", "missing-bundle"] {
            let state = directory.path().join(format!("{format}-{failure}"));
            let input = if failure == "missing-input" {
                directory.path().join("missing.yaml")
            } else {
                config.clone()
            };
            let mut command = crate::nemoclaw();
            command.args([
                "apply",
                "--non-interactive",
                "--progress",
                "off",
                "-o",
                format,
            ]);
            command
                .arg(input)
                .arg("--state-dir")
                .arg(&state)
                .arg("--bundle")
                .arg(directory.path().join("missing-bundle"));
            if failure == "missing-credential" {
                command.env_remove("STORY_CREDENTIAL_KEY");
            } else {
                command.env("STORY_CREDENTIAL_KEY", "private-sentinel");
            }
            let output = command.output().unwrap();
            assert_eq!(output.status.code(), Some(1));
            let text = if format == "json" {
                assert!(output.stderr.is_empty());
                let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
                assert_eq!(result["outcome"], "failed");
                result["remainingState"].as_str().unwrap().to_owned()
            } else {
                assert!(output.stdout.is_empty());
                String::from_utf8(output.stderr).unwrap()
            };
            assert!(
                text.contains("No runtime resources changed."),
                "{failure}: {text}"
            );
            assert!(!text.contains("Changes may already have been made"));
            assert!(!state.exists());
        }
    }
}

/// Runs `command`, an apply that prompts for a credential, sends it `signals`
/// while it waits for input, and returns its output. Every signal but the last
/// must leave it waiting.
#[cfg(unix)]
fn signalled_at_credential_prompt(
    mut command: std::process::Command,
    signals: &[nix::sys::signal::Signal],
) -> std::process::Output {
    use std::{
        io::{BufReader, Read},
        process::Stdio,
        sync::mpsc,
        time::Duration,
    };
    let mut child = command
        .env_remove("STORY_CREDENTIAL_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stderr = BufReader::new(child.stderr.take().unwrap());
    let (send, receive) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        let mut prompt = Vec::new();
        for byte in (&mut stderr).bytes() {
            prompt.push(byte.unwrap());
            if prompt.ends_with(b": ") {
                let _ = send.send(prompt);
                return;
            }
        }
    });
    let prompt = receive.recv_timeout(Duration::from_secs(10));
    if prompt.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    assert!(
        prompt
            .unwrap()
            .ends_with(b"Credential for STORY_CREDENTIAL_KEY: ")
    );
    // Keep input open until cancellation is observed; wait_with_output otherwise
    // closes child.stdin and races the signal with an unrelated end-of-input failure.
    let _input = child.stdin.take().unwrap();
    for (index, signal) in signals.iter().enumerate() {
        nix::sys::signal::kill(nix::unistd::Pid::from_raw(child.id() as i32), *signal).unwrap();
        if index + 1 < signals.len() {
            std::thread::sleep(Duration::from_millis(500));
            assert!(
                child.try_wait().unwrap().is_none(),
                "{signal} ended the command"
            );
        }
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while child.try_wait().unwrap().is_none() {
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let output = child.wait_with_output().unwrap();
            panic!(
                "interrupted command did not exit while stdin remained open: {:?}",
                output
            );
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let output = child.wait_with_output().unwrap();
    reader.join().unwrap();
    output
}

#[cfg(unix)]
#[test]
fn interrupted_json_credential_prompt_returns_130_and_a_parseable_result() {
    use nix::sys::signal::Signal;
    for signal in [Signal::SIGINT, Signal::SIGHUP] {
        let directory = tempfile::tempdir().unwrap();
        let state = directory.path().join("state");
        let mut command = crate::nemoclaw();
        command
            .args(["apply", "-o", "json", "--progress", "off"])
            .arg(write_credential_document(directory.path()))
            .arg("--state-dir")
            .arg(&state);
        let output = signalled_at_credential_prompt(command, &[signal]);
        assert_eq!(output.status.code(), Some(130), "{signal}");
        let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(result["outcome"], "interrupted");
        assert_eq!(result["remainingState"], "No runtime resources changed.");
        assert!(!state.exists());
    }
}

/// `nohup` starts a command that ignores SIGHUP so that it outlives its
/// terminal. A hangup must not interrupt it; a termination signal still does.
#[cfg(unix)]
#[test]
fn a_command_started_ignoring_hangups_keeps_running_after_one() {
    use nix::sys::signal::Signal;
    let directory = tempfile::tempdir().unwrap();
    let cli = crate::nemoclaw();
    let mut command = std::process::Command::new("sh");
    command
        .args(["-c", "trap '' HUP; exec \"$0\" \"$@\""])
        .arg(cli.get_program())
        .args(["apply", "-o", "json", "--progress", "off"])
        .arg(write_credential_document(directory.path()))
        .arg("--state-dir")
        .arg(directory.path().join("state"))
        .env("NEMOCLAW_DISABLE_TELEMETRY", "1");
    let output = signalled_at_credential_prompt(command, &[Signal::SIGHUP, Signal::SIGTERM]);
    assert_eq!(output.status.code(), Some(130));
}

#[test]
fn invalid_configuration_fails_before_creating_state_or_echoing_secrets() {
    let directory = tempfile::tempdir().unwrap();
    let state = directory.path().join("state");
    let config = directory.path().join("input.yaml");
    fs::write(&config, "apiKey: secret-sentinel").unwrap();
    let output = crate::nemoclaw()
        .arg("apply")
        .arg(config)
        .arg("--state-dir")
        .arg(&state)
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(!state.exists());
    assert!(output.stdout.is_empty());
    assert!(!String::from_utf8_lossy(&output.stderr).contains("secret-sentinel"));
}
/// An unsupported ownership annotation is rejected by the schema, naming its
/// field, before the existing deployment's saved intent or state is read.
#[test]
fn unsupported_ownership_annotations_leave_an_applied_deployment_unchanged() {
    let directory = tempfile::tempdir().unwrap();
    let state = directory.path().join("state");
    fs::create_dir(&state).unwrap();
    let saved = [
        ("intent.json", "saved intent"),
        ("terraform.tfstate", "saved state"),
    ];
    for (name, contents) in saved {
        fs::write(state.join(name), contents).unwrap();
    }
    let document = nemoclaw_sdk::config::Document::parse(
        include_bytes!("../../../examples/features/explicit-policy.yaml").as_slice(),
    )
    .unwrap();
    let mut invalid = serde_json::to_value(&document).unwrap();
    invalid["spec"]["inferenceProviders"]["local"]["management"] = serde_json::json!("external");
    let config = directory.path().join("unsupported.yaml");
    fs::write(&config, invalid.to_string()).unwrap();
    let output = crate::nemoclaw()
        .arg("apply")
        .arg("--state-dir")
        .arg(&state)
        .arg("--bundle")
        .arg(directory.path().join("missing-bundle"))
        .arg(&config)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let diagnostic = String::from_utf8_lossy(&output.stderr);
    assert!(
        diagnostic.contains("spec.inferenceProviders.local (line 1, column ")
            && diagnostic.contains("unknown fields are not allowed"),
        "{diagnostic}"
    );
    for (name, contents) in saved {
        assert_eq!(fs::read_to_string(state.join(name)).unwrap(), contents);
    }
}

/// A bundle whose hashes verify and whose files can't execute, so a command
/// reaches the deployment's state and can't start OpenTofu.
fn guard_bundle(directory: &std::path::Path) {
    use nemoclaw_sdk::bundle::{Manifest, hash_file, required_files};
    let mut manifest = Manifest {
        version: "0.1.0".into(),
        rust: "fixture".into(),
        opentofu: nemoclaw_sdk::compile::OPENTOFU_VERSION.into(),
        files: Default::default(),
    };
    for name in required_files(&manifest.version).unwrap() {
        let path = directory.join(&name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"non-executable fixture").unwrap();
        manifest.files.insert(name, hash_file(&path).unwrap());
    }
    fs::write(
        directory.join("manifest.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
}

/// Without a deployment in the state directory, exporting it as HCL fails
/// with exit status 1, says what to do first, and writes no project.
#[test]
fn exporting_hcl_without_a_deployment_refuses_and_writes_no_project() {
    let directory = tempfile::tempdir().unwrap();
    let bundle = directory.path().join("bundle");
    guard_bundle(&bundle);
    let project = directory.path().join("project");
    let output = crate::nemoclaw()
        .args(["export", "--format", "hcl", "--progress", "off", "--output"])
        .arg(&project)
        .arg("--bundle")
        .arg(&bundle)
        .arg("--state-dir")
        .arg(directory.path().join("state"))
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(
        stderr.contains("apply a configuration before exporting it"),
        "{stderr}"
    );
    assert!(!project.exists(), "wrote a project");
}

#[test]
fn bundle_flag_selects_an_explicit_bundle() {
    let directory = tempfile::tempdir().unwrap();
    let output = crate::nemoclaw()
        .args(["export", "--bundle"])
        .arg(directory.path())
        .arg("--state-dir")
        .arg(directory.path().join("state"))
        .output()
        .unwrap();
    // Missing bundle contents is an operation failure (1), not a rejected flag (2).
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
}

#[test]
fn failed_export_preserves_existing_output_file() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("export.yaml");
    fs::write(&path, "existing configuration").unwrap();
    let output = crate::nemoclaw()
        .args(["export", "--output"])
        .arg(&path)
        .arg("--bundle")
        .arg(directory.path())
        .arg("--state-dir")
        .arg(directory.path().join("state"))
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert_eq!(fs::read_to_string(path).unwrap(), "existing configuration");
}

#[test]
fn piped_input_requires_dash_and_usage_errors_exit_two() {
    use std::{io::Write, process::Stdio};
    for (args, expected) in [
        (vec!["apply", "-"], 1),
        (vec!["apply"], 2),
        (vec!["plan"], 2),
        (vec!["export", "FILE"], 2),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let state = directory.path().join("state");
        let mut child = crate::nemoclaw()
            .args(&args)
            .arg("--state-dir")
            .arg(&state)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let _ = child
            .stdin
            .take()
            .unwrap()
            .write_all(b"apiKey: secret-sentinel");
        let output = child.wait_with_output().unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(expected), "{args:?}: {stderr}");
        assert!(output.stdout.is_empty(), "{args:?}");
        if expected == 2 {
            assert!(stderr.contains("Usage:"), "{args:?} omits usage: {stderr}");
        }
        assert!(!stderr.contains("secret-sentinel"), "{args:?}");
        assert!(!state.exists());
    }
}

#[test]
fn failed_progress_is_visible_without_verbose_and_stays_on_stderr() {
    let directory = tempfile::tempdir().unwrap();
    for verbose in [false, true] {
        let mut command = crate::nemoclaw();
        command.args(["export", "--bundle"]).arg(directory.path());
        command
            .arg("--state-dir")
            .arg(directory.path().join("state"));
        if verbose {
            command.arg("--verbose");
        }
        let output = command.output().unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(stderr.contains("bundle.verify: failed"), "{stderr}");
        assert!(stderr.contains("Export failed"), "{stderr}");
        assert!(stderr.contains("State:"), "{stderr}");
    }
}

fn write_credential_document(directory: &std::path::Path) -> std::path::PathBuf {
    let path = directory.join("credential-input.yaml");
    let yaml = crate::openclaw_example().replace(
        "      endpoint: https://inference.example.com/v1",
        "      endpoint: https://inference.example.com/v1\n      credential: {env: STORY_CREDENTIAL_KEY}",
    );
    fs::write(&path, yaml).unwrap();
    path
}

#[test]
fn non_interactive_credentials_fall_back_to_name_file() {
    let directory = tempfile::tempdir().unwrap();
    let document = write_credential_document(directory.path());
    let state = directory.path().join("state-must-not-exist");
    let sentinel = "file-credential-value-sentinel";
    let file = directory.path().join("credential");
    fs::write(&file, format!("{sentinel}\n")).unwrap();
    let output = crate::nemoclaw()
        .args(["apply", "--non-interactive"])
        .arg(&document)
        .arg("--bundle")
        .arg(directory.path().join("missing-bundle"))
        .arg("--state-dir")
        .arg(&state)
        .env_remove("STORY_CREDENTIAL_KEY")
        .env("STORY_CREDENTIAL_KEY_FILE", &file)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let error = String::from_utf8(output.stderr).unwrap();
    assert!(
        !error.contains("missing credential environment variables"),
        "{error}"
    );
    assert!(!error.contains(sentinel));
    assert!(!state.exists());
}

#[test]
fn lifecycle_credential_fulfillment_is_transient_redacted_and_precedes_execution() {
    use std::{io::Write, process::Stdio};

    let directory = tempfile::tempdir().unwrap();
    let document = write_credential_document(directory.path());
    let state = directory.path().join("state-must-not-exist");
    let bundle = directory.path().join("missing-bundle");
    let missing = crate::nemoclaw()
        .args(["apply", "--non-interactive"])
        .arg(&document)
        .arg("--bundle")
        .arg(&bundle)
        .arg("--state-dir")
        .arg(&state)
        .env_remove("STORY_CREDENTIAL_KEY")
        .output()
        .unwrap();
    assert!(!missing.status.success());
    assert!(missing.stdout.is_empty());
    let error = String::from_utf8(missing.stderr).unwrap();
    assert!(error.contains("Apply failed"), "{error}");
    assert!(
        error.contains("missing credential environment variables: STORY_CREDENTIAL_KEY"),
        "{error}"
    );
    assert!(!state.exists());

    let sentinel = "lifecycle-credential-value-sentinel";
    let from_environment = crate::nemoclaw()
        .arg("plan")
        .arg(&document)
        .arg("--non-interactive")
        .arg("--bundle")
        .arg(&bundle)
        .arg("--state-dir")
        .arg(&state)
        .env("STORY_CREDENTIAL_KEY", sentinel)
        .output()
        .unwrap();
    assert!(!from_environment.status.success());
    assert!(!String::from_utf8_lossy(&from_environment.stderr).contains(sentinel));
    assert!(!state.exists());

    let mut prompted = crate::nemoclaw()
        .arg("apply")
        .arg(&document)
        .arg("--bundle")
        .arg(&bundle)
        .arg("--state-dir")
        .arg(&state)
        .env_remove("STORY_CREDENTIAL_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    prompted
        .stdin
        .take()
        .unwrap()
        .write_all(format!("{sentinel}\n").as_bytes())
        .unwrap();
    let prompted = prompted.wait_with_output().unwrap();
    assert!(!prompted.status.success());
    let stderr = String::from_utf8(prompted.stderr).unwrap();
    assert!(stderr.starts_with("Credential for STORY_CREDENTIAL_KEY: "));
    assert!(!stderr.contains(sentinel));
    assert!(!state.exists());
}

#[test]
fn stdin_configuration_requires_environment_credentials_without_prompting() {
    use std::{io::Write, process::Stdio};

    let directory = tempfile::tempdir().unwrap();
    let document = write_credential_document(directory.path());
    let mut child = crate::nemoclaw()
        .args(["apply", "-"])
        .arg("--bundle")
        .arg(directory.path().join("missing-bundle"))
        .arg("--state-dir")
        .arg(directory.path().join("state-must-not-exist"))
        .env_remove("STORY_CREDENTIAL_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&fs::read(document).unwrap())
        .unwrap();
    let output = child.wait_with_output().unwrap();

    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(
        stderr.contains("reading configuration from standard input"),
        "{stderr}"
    );
    assert!(
        stderr.contains("set STORY_CREDENTIAL_KEY in the environment before running"),
        "{stderr}"
    );
    assert!(!stderr.contains("Credential for"), "{stderr}");
}

/// Apply refuses the starter file's placeholder image before it asks for a
/// credential, so nobody types a secret into a run that can't succeed.
#[test]
fn apply_refuses_the_placeholder_image_before_asking_for_credentials() {
    use std::{io::Write, process::Stdio};

    let directory = tempfile::tempdir().unwrap();
    let document = directory.path().join("starter.yaml");
    fs::write(
        &document,
        fs::read_to_string(write_credential_document(directory.path()))
            .unwrap()
            .replace(
                &format!("@sha256:{}", "1".repeat(64)),
                &format!("@sha256:{}", "0".repeat(64)),
            ),
    )
    .unwrap();
    let state = directory.path().join("state-must-not-exist");
    let mut child = crate::nemoclaw()
        .arg("apply")
        .arg(&document)
        .arg("--bundle")
        .arg(directory.path().join("missing-bundle"))
        .arg("--state-dir")
        .arg(&state)
        .env_remove("STORY_CREDENTIAL_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(b"unused\n").unwrap();
    let output = child.wait_with_output().unwrap();

    assert!(!output.status.success());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(!stderr.contains("Credential for"), "{stderr}");
    assert!(stderr.contains("placeholder digest"), "{stderr}");
    assert!(stderr.contains("No runtime resources changed."), "{stderr}");
    assert!(!state.exists());
}

/// Plan reads no inference credential, so it neither requires nor asks for
/// one: without the variable, each form of plan gets as far as the bundle.
#[test]
fn plan_neither_requires_nor_asks_for_an_inference_credential() {
    use std::{ffi::OsStr, io::Write, process::Stdio};

    let directory = tempfile::tempdir().unwrap();
    let document = write_credential_document(directory.path());
    let state = directory.path().join("state-must-not-exist");
    let plan = |arguments: &[&OsStr], input: &[u8]| {
        let mut child = crate::nemoclaw()
            .arg("plan")
            .args(arguments)
            .arg("--bundle")
            .arg(directory.path().join("missing-bundle"))
            .arg("--state-dir")
            .arg(&state)
            .env_remove("STORY_CREDENTIAL_KEY")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(input).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(!output.status.success());
        String::from_utf8(output.stderr).unwrap()
    };
    let yaml = fs::read(&document).unwrap();
    for stderr in [
        plan(
            &[document.as_os_str(), OsStr::new("--non-interactive")],
            b"",
        ),
        // Input that ends at once answers any prompt with nothing.
        plan(&[document.as_os_str()], b""),
        plan(&[OsStr::new("-")], &yaml),
    ] {
        assert!(
            stderr.contains("bundle directory is unavailable"),
            "{stderr}"
        );
        assert!(!stderr.contains("STORY_CREDENTIAL_KEY"), "{stderr}");
    }
    assert!(!state.exists());
}

#[test]
fn desired_state_reaches_plan_and_apply_unchanged() {
    qualify_lifecycle_boundary();
}

fn qualify_lifecycle_boundary() {
    let directory = tempfile::tempdir().unwrap();
    let document = write_credential_document(directory.path());
    let generated = fs::read(&document).unwrap();
    let bundle = directory.path().join("missing-bundle");
    let sentinel = "generated-lifecycle-qualification-sentinel";

    for operation in ["plan", "apply"] {
        let state = directory.path().join(format!("{operation}-state"));
        let output = crate::nemoclaw()
            .arg(operation)
            .arg(&document)
            .arg("--non-interactive")
            .arg("--bundle")
            .arg(&bundle)
            .arg("--state-dir")
            .arg(&state)
            .env("STORY_CREDENTIAL_KEY", sentinel)
            .output()
            .unwrap();

        assert_eq!(output.status.code(), Some(1), "{operation}");
        assert!(output.stdout.is_empty(), "{operation}");
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(
            stderr.contains("bundle directory is unavailable"),
            "{operation}: {stderr}"
        );
        assert!(!stderr.contains(sentinel), "{operation}");
        assert!(!state.exists(), "{operation}");
        assert_eq!(fs::read(&document).unwrap(), generated, "{operation}");
    }
}

#[test]
fn removed_bundle_dir_flag_is_a_usage_error() {
    let root = tempfile::tempdir().unwrap();
    let state = root.path().join("state");
    let output = crate::nemoclaw()
        .args(["export", "--bundle-dir"])
        .arg(root.path())
        .arg("--state-dir")
        .arg(&state)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(!state.exists());
}

#[test]
fn onboarding_requires_a_terminal_without_loading_a_bundle_or_creating_state() {
    let directory = tempfile::tempdir().unwrap();
    let state = directory.path().join("state");
    let destination = directory.path().join("authored.yaml");
    let template = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../examples/onboarding/openclaw.yaml");
    let original = fs::read(&template).unwrap();
    let output = crate::nemoclaw()
        .arg("onboard")
        .arg(&template)
        .arg("--output")
        .arg(&destination)
        .arg("--state-dir")
        .arg(&state)
        .arg("--bundle")
        .arg(directory.path().join("missing-bundle"))
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("requires a terminal"));
    assert!(!state.exists());
    assert!(!destination.exists());
    assert_eq!(fs::read(template).unwrap(), original);
}

/// Onboarding shows the notice about another deployment's state on its
/// welcome screen, so without a terminal it stops before saying it, and
/// leaves that state untouched.
#[test]
fn onboarding_without_a_terminal_leaves_another_deployments_state_alone() {
    let directory = tempfile::tempdir().unwrap();
    let state = directory.path().join(".nemoclaw");
    fs::create_dir_all(&state).unwrap();
    let document =
        nemoclaw_sdk::config::Document::parse(crate::openclaw_example().as_bytes()).unwrap();
    let intent =
        serde_json::to_vec(&serde_json::json!({"version": 39, "document": document})).unwrap();
    fs::write(state.join("intent.json"), &intent).unwrap();
    let output = crate::nemoclaw()
        .current_dir(directory.path())
        .arg("onboard")
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("requires a terminal"), "{stderr}");
    assert!(!stderr.contains("belongs to deployment"), "{stderr}");
    assert_eq!(fs::read(state.join("intent.json")).unwrap(), intent);
    assert_eq!(fs::read_dir(&state).unwrap().count(), 1);
    assert!(!directory.path().join(".nemoclaw-2").exists());
}

/// On plan and apply `-o` is the output format, so `onboard -o json` most
/// likely meant one; onboard refuses it instead of writing a file named json.
#[test]
fn onboard_refuses_an_output_file_named_like_a_format() {
    for format in ["json", "text", "yaml", "-ojson"] {
        let directory = tempfile::tempdir().unwrap();
        let mut command = crate::nemoclaw();
        command.current_dir(directory.path()).arg("onboard");
        if format.starts_with('-') {
            command.arg(format);
        } else {
            command.args(["-o", format]);
        }
        let output = command.output().unwrap();
        let name = format.trim_start_matches("-o");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(2), "{stderr}");
        assert!(
            stderr.contains(&format!(
                "onboard's -o names the YAML file to write; for a file called {name} use ./{name}"
            )),
            "{stderr}"
        );
        assert!(!directory.path().join(name).exists());
        assert!(!directory.path().join(".nemoclaw").exists());
    }
    // A path or an extension names a file, so onboard goes on to need a terminal.
    for output in ["./json", "json.yaml", "out/json"] {
        let directory = tempfile::tempdir().unwrap();
        let result = crate::nemoclaw()
            .current_dir(directory.path())
            .args(["onboard", "-o", output])
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&result.stderr);
        assert!(!stderr.contains("onboard's -o"), "{output}: {stderr}");
        assert!(stderr.contains("requires a terminal"), "{output}: {stderr}");
    }
}

#[test]
fn collect_setup_failure_after_exit_without_creating_deployment_state() {
    let dir = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| {
        crate::nemoclaw()
            .current_dir(dir.path())
            .env("XDG_STATE_HOME", dir.path())
            .args(args)
            .output()
            .unwrap()
    };
    fs::write(
        dir.path().join("bad.yaml"),
        "apiKey: secret-sentinel\n[invalid",
    )
    .unwrap();
    let failed = run(&["apply", "bad.yaml", "--non-interactive"]);
    assert_eq!(failed.status.code(), Some(1));
    let collected = run(&["diagnostics", "--output", "setup.tar"]);
    assert!(collected.status.success(), "{:?}", collected);
    let archive = fs::read(dir.path().join("setup.tar")).unwrap();
    let text = String::from_utf8_lossy(&archive);
    for expected in ["setup.json", "apply", "failed", "configuration", "line"] {
        assert!(text.contains(expected), "{expected}");
    }
    assert!(!text.contains("secret-sentinel"));
    assert!(!dir.path().join(".nemoclaw").exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(dir.path().join("setup.tar"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    assert!(
        !run(&["diagnostics", "--output", "setup.tar"])
            .status
            .success()
    );
    assert_eq!(fs::read(dir.path().join("setup.tar")).unwrap(), archive);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
    let missing = run(&["diagnostics", "--state-dir", "other", "-o", "other.tar"]);
    assert!(!missing.status.success());
    assert!(!dir.path().join("other.tar").exists());
}

#[cfg(unix)]
#[test]
fn plan_archive_keeps_provider_evidence_and_excludes_private_messages() {
    use std::io::Read;
    let dir = tempfile::tempdir().unwrap();
    let bundle = dir.path().join("bundle");
    crate::bundle::write_bundle(
        &bundle,
        Some(
            r#"#!/bin/sh
if [ "$1" = plan ]; then
  echo '{"type":"version","ui":"1.0"}'
  i=0
  while [ "$i" -lt 48 ]; do
    echo '{"type":"refresh_complete","hook":{"resource":{"resource_type":"openshell_sandbox","addr":"openshell_sandbox.assistant"}}}'
    i=$((i+1))
  done
  printf '{"type":"diagnostic","diagnostic":{"summary":"Provider rejected configuration","detail":"token=secret-sentinel; Fabric%s message is in %s/fabric-assistant.start.json; resources retained"}}\n' "'s" "$NEMOCLAW_INTERNAL_DIAGNOSTICS"
  echo '{"type":"diagnostic","diagnostic":{"summary":"Gateway rejected policy","detail":"policy mismatch"}}'
  exit 1
fi
exit 0
"#,
        ),
    );
    let state = dir.path().join("state");
    let reports = state.join("diagnostics");
    fs::create_dir_all(&reports).unwrap();
    let report = reports.join("fabric-assistant.start.json");
    fs::write(&report,r#"{"operation":"start","stage":"transport","code":"start_failed","effects":"unknown","message":"private-sentinel"}"#).unwrap();
    fs::write(
        dir.path().join("input.yaml"),
        include_bytes!("../../nemoclaw-sdk/tests/fixtures/config/local.yaml"),
    )
    .unwrap();
    let run = |args: &[&str]| {
        crate::nemoclaw()
            .current_dir(dir.path())
            .env("XDG_STATE_HOME", dir.path())
            .args(["--bundle", "bundle", "--state-dir", "state"])
            .args(args)
            .output()
            .unwrap()
    };
    for available in [true, false] {
        if !available {
            fs::remove_file(&report).unwrap();
        }
        let failed = run(&["plan", "input.yaml", "--non-interactive"]);
        assert!(
            String::from_utf8_lossy(&failed.stderr).contains("Provider rejected configuration"),
            "{failed:?}"
        );
        let output = if available {
            "present.tar"
        } else {
            "missing.tar"
        };
        let saved = run(&["diagnostics", "-o", output]);
        assert!(saved.status.success(), "{saved:?}");
        let mut archive = tar::Archive::new(fs::File::open(dir.path().join(output)).unwrap());
        let mut entries = archive.entries().unwrap();
        let mut body = String::new();
        entries
            .next()
            .unwrap()
            .unwrap()
            .read_to_string(&mut body)
            .unwrap();
        assert!(entries.next().is_none());
        assert!(body.contains("Provider rejected configuration"), "{body}");
        assert!(body.contains("Gateway rejected policy"), "{body}");
        assert!(body.contains("resources retained"), "{body}");
        assert!(!body.contains("fabric-assistant.start.json"), "{body}");
        assert!(!body.contains("sentinel"), "{body}");
        let json: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(json["recentSteps"].as_array().unwrap().len(), 32);
        assert!(body.len() <= 64 * 1024);
        if available {
            assert_eq!(json["fabric"]["code"], "start_failed", "{body}");
        } else {
            assert_eq!(json["fabric"], "unavailable", "{body}");
        }
    }
}

/// A state directory NemoClaw can't use names itself and why, so the user
/// can tell a mistyped path from a permission problem.
#[cfg(unix)]
mod unusable_state_directory {
    use std::{fs, path::Path, process::Output};

    fn destroy(root: &Path, state: &Path) -> Output {
        let bundle = root.join("bundle");
        crate::bundle::write_bundle(&bundle, None);
        crate::nemoclaw()
            .arg("destroy")
            .arg("--state-dir")
            .arg(state)
            .arg("--bundle")
            .arg(bundle)
            .arg("--progress")
            .arg("off")
            .output()
            .unwrap()
    }

    #[test]
    fn a_file_in_the_state_directorys_place_is_named() {
        let root = tempfile::tempdir().unwrap();
        let state = root.path().join("state.yaml");
        fs::write(&state, "not a directory\n").unwrap();

        let output = destroy(root.path(), &state);

        assert!(!output.status.success());
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(
            error.contains("cannot create deployment state directory"),
            "{error}"
        );
        assert!(error.contains("not a directory"), "{error}");
        assert_eq!(fs::read_to_string(&state).unwrap(), "not a directory\n");
    }

    #[test]
    fn a_lock_that_cannot_be_opened_is_named_with_the_reason() {
        let root = tempfile::tempdir().unwrap();
        let state = root.path().join("state");
        let lock = state.join("deployment.lock");
        fs::create_dir_all(&lock).unwrap();

        let output = destroy(root.path(), &state);

        assert!(!output.status.success());
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(error.contains("cannot open deployment lock"), "{error}");
        assert!(error.contains(&lock.display().to_string()), "{error}");
        let reason = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock)
            .unwrap_err()
            .to_string();
        assert!(error.contains(&reason), "{reason} missing from: {error}");
    }
}
