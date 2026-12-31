// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! CI's image push against a fake Docker that scripts the registry's answers.
use std::{fs, os::unix::fs::PermissionsExt, path::Path, process::Command};

/// Answers each call with the next line of `$FAKE/answers` on stderr and fails;
/// an empty or missing line pushes.
const FAKE_DOCKER: &str = r#"#!/bin/sh
printf '%s\n' "$*" >> "$FAKE/calls"
answer=$(sed -n "$(($(wc -l < "$FAKE/calls")))p" "$FAKE/answers")
[ -n "$answer" ] || exit 0
printf '%s\n' "$answer" >&2
exit 1
"#;

/// Records how long it was asked to wait, and returns at once.
const FAKE_SLEEP: &str = r#"#!/bin/sh
printf '%s\n' "$1" >> "$FAKE/waits"
"#;

/// How GHCR refused manifests on v1 that it accepted when the job ran again.
const REFUSED: &str = "failed commit on ref \"manifest-sha256:cb34a1f5\": unexpected status from PUT request to https://ghcr.io/v2/nvidia/nemoclaw/v1-ci/manifests/claude-0123-amd64: 400 Bad Request";

struct Push {
    succeeded: bool,
    attempts: usize,
    /// The seconds waited before each repeated attempt.
    waits: Vec<String>,
    output: String,
}

/// A fake Docker and `sleep` on a private `PATH`, written once for every push a
/// test makes.
struct Registry(tempfile::TempDir);

impl Registry {
    fn new() -> Self {
        let fake = tempfile::tempdir().unwrap();
        let bin = fake.path().join("bin");
        fs::create_dir(&bin).unwrap();
        for (name, script) in [("docker", FAKE_DOCKER), ("sleep", FAKE_SLEEP)] {
            let path = bin.join(name);
            fs::write(&path, script).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        Self(fake)
    }

    /// Pushes an image while Docker answers each attempt with the next of
    /// `answers`.
    fn push(&self, answers: &[&str]) -> Push {
        let fake = self.0.path();
        fs::write(fake.join("answers"), answers.join("\n") + "\n").unwrap();
        fs::write(fake.join("calls"), "").unwrap();
        fs::write(fake.join("waits"), "").unwrap();
        let output = Command::new("/bin/sh")
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
            .arg(".github/scripts/push-image.sh")
            .arg("ghcr.io/nvidia/nemoclaw/v1-ci:claude-0123-amd64")
            .env("FAKE", fake)
            .env(
                "PATH",
                format!("{}:/usr/bin:/bin", fake.join("bin").display()),
            )
            .output()
            .unwrap();
        Push {
            succeeded: output.status.success(),
            attempts: fs::read_to_string(fake.join("calls"))
                .unwrap()
                .lines()
                .count(),
            waits: fs::read_to_string(fake.join("waits"))
                .unwrap()
                .lines()
                .map(str::to_owned)
                .collect(),
            output: format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            ),
        }
    }
}

#[test]
fn a_push_refused_once_with_a_temporary_error_succeeds_when_repeated() {
    let registry = Registry::new();
    for refusal in [
        REFUSED,
        "failed commit on ref \"layer-sha256:9f2c\": unexpected status from PUT request to https://ghcr.io/v2/nvidia/nemoclaw/v1-ci/blobs/uploads/7d1e: 503 Service Unavailable",
        "failed commit on ref \"manifest-sha256:cb34a1f5\": unexpected status from PUT request to https://ghcr.io/v2/nvidia/nemoclaw/v1-ci/manifests/claude-0123-amd64: 520 ",
        "failed to do request: Put \"https://ghcr.io/v2/nvidia/nemoclaw/v1-ci/blobs/uploads/7d1e\": read tcp 10.1.0.4:41234->140.82.112.34:443: read: connection reset by peer",
    ] {
        let push = registry.push(&[refusal, ""]);
        assert!(
            push.succeeded,
            "a push refused once with {refusal:?} succeeds: {}",
            push.output
        );
        assert_eq!(push.attempts, 2, "{refusal}");
    }
}

#[test]
fn a_push_the_registry_keeps_refusing_fails_after_three_attempts() {
    let push = Registry::new().push(&[REFUSED, REFUSED, REFUSED]);
    assert!(!push.succeeded, "{}", push.output);
    assert_eq!(push.attempts, 3);
    assert_eq!(
        push.waits,
        ["10", "30"],
        "waits 10 and then 30 seconds before trying again"
    );
    assert!(
        push.output.contains("400 Bad Request"),
        "the failure names the registry's answer: {}",
        push.output
    );
}

#[test]
fn a_push_failing_for_another_reason_fails_at_once() {
    let registry = Registry::new();
    for failure in [
        "failed to authorize: failed to fetch oauth token: unexpected status from GET request to https://ghcr.io/token?scope=repository%3Anvidia%2Fnemoclaw%2Fv1-ci%3Apull%2Cpush: 403 Forbidden",
        "denied: permission_denied: write_package",
        "An image does not exist locally with the tag: ghcr.io/nvidia/nemoclaw/v1-ci",
        "error during connect: Post \"http://%2Fvar%2Frun%2Fdocker.sock/v1.47/images/ghcr.io/nvidia/nemoclaw/v1-ci/push?tag=claude-0123-amd64\": dial unix /var/run/docker.sock: connect: no such file or directory",
    ] {
        let push = registry.push(&[failure, ""]);
        assert_eq!(push.attempts, 1, "{failure}");
        assert!(!push.succeeded, "{failure}");
    }
}
