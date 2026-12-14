// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use std::{fs, process::Command};

#[test]
fn json_selection_does_not_turn_usage_errors_into_operation_results() {
    for args in [
        vec!["apply", "-o", "json", "--progress", "off"],
        vec!["destroy", "-o", "json", "--unknown-option"],
    ] {
        let output = crate::nemoclaw().args(args).output().unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        let diagnostic = String::from_utf8(output.stderr).unwrap();
        assert!(diagnostic.contains("Usage:"), "{diagnostic}");
        assert!(serde_json::from_str::<serde_json::Value>(&diagnostic).is_err());
        assert!(!diagnostic.contains('\u{1b}'));
    }
}

#[test]
fn help_remains_text_when_json_output_is_requested() {
    for operation in ["plan", "apply", "destroy"] {
        let output = crate::nemoclaw()
            .args([operation, "-o", "json", "--help"])
            .output()
            .unwrap();
        assert!(output.status.success());
        assert!(output.stderr.is_empty());
        let help = String::from_utf8(output.stdout).unwrap();
        assert!(!help.is_empty(), "{operation} printed no help");
        assert!(serde_json::from_str::<serde_json::Value>(&help).is_err());
    }
}

#[test]
fn failure_json_and_progress_stay_separate_when_either_stream_is_redirected() {
    let directory = tempfile::tempdir().unwrap();
    let config = directory.path().join("input.yaml");
    fs::write(
        &config,
        include_str!("../../../examples/agents/openclaw.yaml"),
    )
    .unwrap();
    for operation in ["plan", "apply", "destroy"] {
        for mode in ["auto", "plain", "off"] {
            for redirect_stdout in [false, true] {
                let state = directory.path().join("state-must-not-exist");
                let captured = directory.path().join("redirected-stream");
                let mut command = crate::nemoclaw();
                command
                    .args([operation, "-o", "json", "--progress", mode, "--verbose"])
                    .env("TERM", "xterm-kitty")
                    .env("KITTY_WINDOW_ID", "1")
                    .env_remove("NO_COLOR");
                if operation != "destroy" {
                    command.arg(&config).arg("--non-interactive");
                }
                command
                    .arg("--bundle")
                    .arg(directory.path().join("missing-bundle"))
                    .arg("--state-dir")
                    .arg(&state);
                let destination = fs::File::create(&captured).unwrap();
                if redirect_stdout {
                    command.stdout(destination);
                } else {
                    command.stderr(destination);
                }
                let output = command.output().unwrap();
                assert_eq!(output.status.code(), Some(1));
                let (stdout, stderr) = if redirect_stdout {
                    assert!(output.stdout.is_empty());
                    (fs::read(&captured).unwrap(), output.stderr)
                } else {
                    assert!(output.stderr.is_empty());
                    (output.stdout, fs::read(&captured).unwrap())
                };
                let result: serde_json::Value = serde_json::from_slice(&stdout).unwrap();
                assert_eq!(result["outcome"], "failed");
                assert!(
                    result["error"]["message"]
                        .as_str()
                        .unwrap()
                        .contains("bundle")
                );
                let progress = String::from_utf8(stderr).unwrap();
                assert!(!progress.contains('\u{1b}'), "{progress}");
                assert!(!progress.contains('\r'), "{progress}");
                if mode == "off" {
                    assert!(progress.is_empty(), "{progress}");
                } else {
                    assert!(progress.contains("bundle.verify"), "{progress}");
                    assert!(progress.contains("failed"), "{progress}");
                }
                assert!(!state.exists());
            }
        }
    }
}

#[cfg(unix)]
#[test]
fn terminal_brand_and_color_respect_streams_and_no_color() {
    use std::{io::Read, process::Stdio};
    for (format, mode, no_color, term, multiplexer, width, image) in [
        ("text", "auto", false, "xterm-256color", None, 80, false),
        ("text", "auto", false, "xterm-kitty", None, 80, true),
        ("json", "auto", false, "xterm-kitty", None, 80, true),
        ("text", "auto", false, "xterm-ghostty", None, 80, true),
        ("text", "auto", true, "xterm-kitty", None, 80, false),
        ("text", "plain", false, "xterm-kitty", None, 80, false),
        ("text", "off", false, "xterm-kitty", None, 80, false),
        (
            "text",
            "auto",
            false,
            "xterm-kitty",
            Some("TMUX"),
            80,
            false,
        ),
        ("text", "auto", false, "xterm-kitty", Some("STY"), 80, false),
        (
            "text",
            "auto",
            false,
            "xterm-kitty",
            Some("ZELLIJ"),
            80,
            false,
        ),
        ("text", "auto", false, "xterm-kitty", None, 19, false),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let pty = nix::pty::openpty(
            Some(&nix::pty::Winsize {
                ws_row: 24,
                ws_col: width,
                ws_xpixel: 0,
                ws_ypixel: 0,
            }),
            None,
        )
        .unwrap();
        let mut command = crate::nemoclaw();
        command
            .args([
                "destroy",
                "-o",
                format,
                "--progress",
                mode,
                "--verbose",
                "--bundle",
            ])
            .arg(directory.path().join("missing-bundle"))
            .arg("--state-dir")
            .arg(directory.path().join("state"))
            .env("TERM", term)
            .env("TERM_PROGRAM", "ghostty")
            .env("KITTY_WINDOW_ID", "1")
            .env_remove("TMUX")
            .env_remove("STY")
            .env_remove("ZELLIJ")
            .env_remove("NO_COLOR")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(fs::File::from(pty.slave)));
        if let Some(variable) = multiplexer {
            command.env(variable, "test");
        }
        if no_color {
            command.env("NO_COLOR", "1");
        }
        let child = command.spawn().unwrap();
        drop(command);
        let reader = std::thread::spawn(move || {
            let mut file = fs::File::from(pty.master);
            let mut bytes = Vec::new();
            let mut chunk = [0; 4096];
            while let Ok(count) = file.read(&mut chunk) {
                if count == 0 {
                    break;
                }
                bytes.extend_from_slice(&chunk[..count]);
            }
            String::from_utf8(bytes).unwrap()
        });
        let output = child.wait_with_output().unwrap();
        let terminal = reader.join().unwrap();
        assert_eq!(output.status.code(), Some(1));
        let stdout = String::from_utf8(output.stdout).unwrap();
        assert!(!stdout.contains('\x1b'));
        assert!(!stdout.contains("NVIDIA"));
        if format == "json" {
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&stdout).unwrap()["outcome"],
                "failed"
            );
        }
        assert_eq!(
            terminal.matches("NVIDIA").count(),
            usize::from(mode == "auto"),
            "{terminal:?}"
        );
        assert_eq!(terminal.contains("\x1b_G"), image, "{terminal:?}");
        if image {
            assert!(terminal.contains("U=1"), "image must reflow with text");
            assert!(terminal.contains('\u{10eeee}'), "image needs text anchors");
            assert!(
                terminal.contains("q=2"),
                "graphics must not solicit terminal replies"
            );
            assert!(!terminal.contains("\x1b[6n"), "must not query the cursor");
            assert_eq!(terminal.matches("\x1b_G").count(), 1);
        }
        let green = "\x1b[38;2;118;185;0";
        assert_eq!(
            terminal.contains(green),
            mode == "auto" && !no_color,
            "{terminal:?}"
        );
        if no_color || mode == "plain" {
            assert!(!terminal.contains("38;2;"), "{terminal:?}");
            assert!(!terminal.contains("\x1b[31m"), "{terminal:?}");
        }
    }
}

#[test]
fn plan_reports_a_fabric_type_error_in_the_agent_file_in_json() {
    let directory = tempfile::tempdir().unwrap();
    let config = directory.path().join("deployment.yaml");
    let text = include_str!("../../../examples/agents/fabric-openclaw.yaml")
        .replace("v1alpha1", "v1alpha2")
        .replace(
            "        name: main\n",
            "        name: main\n        file: {path: agent.yaml}\n",
        );
    fs::write(&config, text).unwrap();
    fs::write(
        directory.path().join("agent.yaml"),
        "apiVersion: nemoclaw.nvidia.com/v1alpha2\nkind: NemoClawAgent\nspec:\n  tools:\n    enabled: PRIVATE_VALUE\n",
    )
    .unwrap();
    let state = directory.path().join("state");
    let output = crate::nemoclaw()
        .args([
            "plan",
            "-o",
            "json",
            "--progress",
            "off",
            "--non-interactive",
        ])
        .arg(config)
        .arg("--state-dir")
        .arg(&state)
        .arg("--bundle")
        .arg(directory.path().join("missing-bundle"))
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let diagnostic = &result["error"]["diagnostics"][0];
    assert_eq!(diagnostic["file"], "agent.yaml", "{result}");
    assert_eq!(diagnostic["path"], "spec.tools.enabled");
    assert_eq!(diagnostic["line"], 5);
    assert_eq!(diagnostic["column"], 14);
    assert!(!result.to_string().contains("PRIVATE_VALUE"));
    assert!(!state.exists());
}

#[test]
fn a_configuration_failure_lists_each_error_with_its_place() {
    let directory = tempfile::tempdir().unwrap();
    let config = directory.path().join("input.yaml");
    // API-key auth whose provider has no credential, and a second sandbox
    // whose route names a provider that doesn't exist.
    let text = include_str!("../../../examples/agents/fabric-openclaw.yaml").replace(
        "        name: main\n",
        "        name: main\n        auth:\n          method: api-key\n",
    );
    let helper = text[text.find("    assistant:\n").unwrap()..]
        .replacen("    assistant:", "    helper:", 1)
        .replace("providerRef: local", "providerRef: locl");
    let text = format!("{text}{helper}");
    fs::write(&config, &text).unwrap();
    let position = |needle: &str| {
        let before = &text[..text.find(needle).unwrap()];
        (
            before.matches('\n').count() + 1,
            before.rsplit('\n').next().unwrap().chars().count() + 1,
        )
    };
    let ((auth_line, auth_column), (ref_line, ref_column)) =
        (position("method: api-key"), position("locl"));
    // The SDK owns each message; the CLI adds where the value is.
    let reported = nemoclaw_sdk::config::Document::parse(text.as_bytes()).unwrap_err();
    let message = |path: &str| {
        reported
            .diagnostics()
            .iter()
            .find(|diagnostic| diagnostic.path.as_deref() == Some(path))
            .unwrap_or_else(|| panic!("no SDK diagnostic at {path}: {reported}"))
            .message
            .clone()
    };
    let (auth, reference) = (
        "spec.sandboxes.assistant.agent.auth",
        "spec.sandboxes.helper.agent.inference.routes[0].providerRef",
    );
    for operation in ["plan", "apply"] {
        let output = Command::new(env!("CARGO_BIN_EXE_nemoclaw"))
            .args([
                operation,
                "-o",
                "json",
                "--progress",
                "off",
                "--non-interactive",
            ])
            .arg(&config)
            .arg("--bundle")
            .arg(directory.path().join("missing-bundle"))
            .arg("--state-dir")
            .arg(directory.path().join("state"))
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1), "{operation}");
        let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(
            result["error"]["diagnostics"],
            serde_json::json!([
                {
                    "path": auth,
                    "line": auth_line,
                    "column": auth_column,
                    "message": message(auth),
                },
                {
                    "path": reference,
                    "line": ref_line,
                    "column": ref_column,
                    "message": message(reference),
                },
            ]),
            "{operation}: {result}"
        );
        let message = result["error"]["message"].as_str().unwrap();
        assert!(
            message.starts_with("2 configuration errors:\n"),
            "{message}"
        );
    }
}
