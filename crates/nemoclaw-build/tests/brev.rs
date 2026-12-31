// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Exercise Brev image transfer, phase boundaries, and workspace cleanup through
//! fake executables; never access live resources.

use serde_json::{Value, json};
use std::{
    ffi::OsString,
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    process::{Command, Output},
};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn write_executable(path: &Path, content: &str) {
    fs::write(path, content).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

fn prepended_path(dir: &Path) -> OsString {
    std::env::join_paths(
        [dir.to_path_buf()]
            .into_iter()
            .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap()
}

fn read_calls(path: &Path) -> Vec<Vec<String>> {
    if !path.exists() {
        return Vec::new();
    }
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

struct ImageFixture {
    dir: tempfile::TempDir,
    revision: String,
    digest: String,
}

impl ImageFixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let revision = "a".repeat(40);
        let digest = format!("nc-fabric@sha256:{}", "b".repeat(64));
        fs::write(dir.path().join("image.tar"), b"candidate archive").unwrap();
        fs::write(
            dir.path().join("metadata.json"),
            json!({"openclaw": {"containerimage.digest": format!("sha256:{}", "b".repeat(64))}})
                .to_string(),
        )
        .unwrap();
        let inspection = json!([{
            "RepoDigests": [digest],
            "Os": "linux",
            "Architecture": "amd64",
        }]);
        fs::write(dir.path().join("inspect.json"), inspection.to_string()).unwrap();
        write_executable(
            &bin.join("docker"),
            r#"#!/bin/sh
jq -nc --args '$ARGS.positional' -- "$@" >> "$FAKE_DOCKER_CALLS"
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  cat "$FAKE_DOCKER_INSPECT"
fi
"#,
        );
        Self {
            dir,
            revision,
            digest,
        }
    }

    fn set_inspection(&self, inspection: Value) {
        fs::write(self.dir.path().join("inspect.json"), inspection.to_string()).unwrap();
    }

    fn run(&self, command: &str, revision: &str) -> Output {
        Command::new("bash")
            .arg(repo_root().join("tools/ci/brev-image.sh"))
            .arg(command)
            .arg(self.dir.path())
            .arg(revision)
            .env("PATH", prepended_path(&self.dir.path().join("bin")))
            .env("FAKE_DOCKER_CALLS", self.dir.path().join("docker-calls"))
            .env("FAKE_DOCKER_INSPECT", self.dir.path().join("inspect.json"))
            .output()
            .unwrap()
    }

    fn docker_calls(&self) -> Vec<Vec<String>> {
        read_calls(&self.dir.path().join("docker-calls"))
    }
}

#[test]
fn archive_roundtrip_preserves_revision_and_digest() {
    let fixture = ImageFixture::new();
    let recorded = fixture.run("record", &fixture.revision);
    assert!(
        recorded.status.success(),
        "{}",
        String::from_utf8_lossy(&recorded.stderr)
    );
    let loaded = fixture.run("load", &fixture.revision);
    assert!(
        loaded.status.success(),
        "{}",
        String::from_utf8_lossy(&loaded.stderr)
    );
    assert_eq!(
        fs::read_to_string(fixture.dir.path().join("image-ref"))
            .unwrap()
            .trim(),
        fixture.digest
    );
    let calls = fixture.docker_calls();
    assert_eq!(
        calls
            .iter()
            .filter(|call| call.get(0..2) == Some(&["image".to_owned(), "load".to_owned()]))
            .count(),
        1
    );
}

#[test]
fn corrupt_archive_is_rejected_before_docker_load() {
    let fixture = ImageFixture::new();
    assert!(fixture.run("record", &fixture.revision).status.success());
    fs::write(fixture.dir.path().join("image.tar"), b"substituted").unwrap();
    let loaded = fixture.run("load", &fixture.revision);
    assert!(!loaded.status.success());
    assert!(fixture.docker_calls().is_empty());
}

#[test]
fn different_source_revision_is_rejected_before_docker_load() {
    let fixture = ImageFixture::new();
    assert!(fixture.run("record", &fixture.revision).status.success());
    let loaded = fixture.run("load", &"c".repeat(40));
    assert!(!loaded.status.success());
    assert!(fixture.docker_calls().is_empty());
}

#[test]
fn loaded_tag_must_resolve_to_recorded_digest() {
    let fixture = ImageFixture::new();
    assert!(fixture.run("record", &fixture.revision).status.success());
    fixture.set_inspection(json!([{
        "RepoDigests": [format!("nc-fabric@sha256:{}", "d".repeat(64))],
        "Os": "linux",
        "Architecture": "amd64",
    }]));
    let loaded = fixture.run("load", &fixture.revision);
    assert!(!loaded.status.success());
}

#[test]
fn wrong_loaded_architecture_is_rejected() {
    let fixture = ImageFixture::new();
    assert!(fixture.run("record", &fixture.revision).status.success());
    fixture.set_inspection(json!([{
        "RepoDigests": [fixture.digest],
        "Os": "linux",
        "Architecture": "arm64",
    }]));
    let loaded = fixture.run("load", &fixture.revision);
    assert!(!loaded.status.success());
}

#[test]
fn invalid_build_digest_cannot_be_recorded() {
    let fixture = ImageFixture::new();
    fs::write(
        fixture.dir.path().join("metadata.json"),
        json!({"openclaw": {"containerimage.digest": "mutable-tag"}}).to_string(),
    )
    .unwrap();
    let recorded = fixture.run("record", &fixture.revision);
    assert!(!recorded.status.success());
}

fn read_tsv_calls(path: &Path) -> Vec<Vec<String>> {
    if !path.exists() {
        return Vec::new();
    }
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(|line| line.split('\t').map(str::to_owned).collect())
        .collect()
}

fn run_cleanup(inventories: &[Value]) -> (Output, Vec<Vec<String>>) {
    let root = tempfile::tempdir().unwrap();
    for (index, inventory) in inventories.iter().enumerate() {
        fs::write(
            root.path().join(format!("inv-{index}")),
            format!("{inventory}\n"),
        )
        .unwrap();
    }
    fs::write(root.path().join("idx"), "0\n").unwrap();
    write_executable(
        &root.path().join("brev"),
        r#"#!/bin/sh
printf '%s	%s
' "${1:-}" "${2:-}" >> "$FAKE_BREV_ROOT/calls"
if [ "$1" = "ls" ]; then
  read -r idx < "$FAKE_BREV_ROOT/idx"
  printf '%s
' "$((idx + 1))" > "$FAKE_BREV_ROOT/idx"
  if [ -f "$FAKE_BREV_ROOT/inv-$idx" ]; then
    read -r line < "$FAKE_BREV_ROOT/inv-$idx"
    printf '%s
' "$line"
  else
    printf '"invalid"
'
  fi
fi
"#,
    );
    write_executable(&root.path().join("sleep"), "#!/bin/sh\nexit 0\n");
    let output = Command::new("bash")
        .arg(repo_root().join("tools/e2e/brev-v1-host.sh"))
        .arg("cleanup")
        .env("PATH", prepended_path(root.path()))
        .env("INSTANCE_NAME", "nclaw-v1-123-1")
        .env("FAKE_BREV_ROOT", root.path())
        .output()
        .unwrap();
    let calls = read_tsv_calls(&root.path().join("calls"));
    (output, calls)
}

#[test]
fn cleanup_requires_two_consecutive_confirmed_absences() {
    let (result, calls) = run_cleanup(&[
        json!([]),
        json!([{"name": "nclaw-v1-123-1"}]),
        json!([]),
        json!([]),
    ]);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call.first().map(String::as_str) == Some("ls"))
            .count(),
        4
    );
    assert!(String::from_utf8_lossy(&result.stdout).contains("Verified Brev workspace deletion"));
    assert!(
        calls
            .iter()
            .filter(|call| call.first().map(String::as_str) == Some("delete"))
            .all(|call| call.get(1).map(String::as_str) == Some("nclaw-v1-123-1"))
    );
}

#[test]
fn cleanup_does_not_refresh_ssh_configuration() {
    let (result, calls) = run_cleanup(&[json!([{"name": "nclaw-v1-123-1"}]), json!([]), json!([])]);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(
        calls
            .iter()
            .all(|call| matches!(call.first().map(String::as_str), Some("delete" | "ls"))),
        "{calls:?}"
    );
}

#[test]
fn cleanup_invalid_inventory_never_confirms_deletion() {
    // Feed two consecutive copies of each invalid payload so that accepting any
    // single shape as an empty inventory would immediately confirm deletion.
    let mut inventories = Vec::new();
    for invalid in [
        json!({}),
        json!({"workspaces": {}}),
        json!([null]),
        json!([{}]),
        json!([{"name": ""}]),
        json!("invalid"),
    ] {
        inventories.push(invalid.clone());
        inventories.push(invalid);
    }
    let (result, _) = run_cleanup(&inventories);
    assert!(!result.status.success());
    assert!(!String::from_utf8_lossy(&result.stdout).contains("Verified Brev workspace deletion"));
}

#[test]
fn cleanup_unknown_observation_resets_absence_count() {
    let (result, calls) = run_cleanup(&[json!([]), json!({}), json!([]), json!([])]);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call.first().map(String::as_str) == Some("ls"))
            .count(),
        4
    );
}

#[test]
fn cleanup_preserves_other_workspaces() {
    let (result, calls) = run_cleanup(&[
        json!({"workspaces": [{"workspaceName": "other"}]}),
        json!([{"instanceName": "other"}]),
    ]);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(
        calls
            .iter()
            .filter(|call| call.first().map(String::as_str) == Some("delete"))
            .all(|call| call.get(1).map(String::as_str) != Some("other"))
    );
}

#[test]
fn cleanup_treats_null_workspace_list_as_empty_inventory() {
    let (result, _) = run_cleanup(&[json!({"workspaces": null}), json!([])]);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

fn run_phase(name: &str) -> (Output, Vec<Vec<String>>) {
    let root = tempfile::tempdir().unwrap();
    let executable = root.path().join("command");
    write_executable(
        &executable,
        r#"#!/bin/sh
cmd=$(basename "$0")
jq -nc --args '$ARGS.positional' -- "$cmd" "$@" >> "$CALLS"
if [ "$cmd" = "ssh" ]; then
  for arg in "$@"; do
    if [ "$arg" = 'printf %s "$HOME"' ]; then
      printf '%s
' '/home/fixture'
      break
    fi
  done
fi
"#,
    );
    for command in ["brev", "ssh", "rsync"] {
        symlink(&executable, root.path().join(command)).unwrap();
    }
    let mut cmd = Command::new("bash");
    cmd.arg(repo_root().join("tools/e2e/brev-v1-host.sh"))
        .arg(name)
        .env("PATH", prepended_path(root.path()))
        .env("RUNNER_TEMP", root.path())
        .env("CALLS", root.path().join("calls"))
        .env("INSTANCE_NAME", "nclaw-v1-123-1")
        .env_remove("NVIDIA_INFERENCE_API_KEY");
    if name == "qualify" {
        cmd.env("NVIDIA_INFERENCE_API_KEY", "fixture-only");
    }
    let output = cmd.output().unwrap();
    let calls = read_calls(&root.path().join("calls"));
    (output, calls)
}

#[test]
fn image_loading_needs_neither_bundle_nor_inference_credential() {
    let (result, calls) = run_phase("load-image");
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let transfers: Vec<&Vec<String>> = calls
        .iter()
        .filter(|call| call.first().map(String::as_str) == Some("rsync"))
        .collect();
    assert_eq!(transfers.len(), 1);
    assert!(transfers[0].iter().any(|arg| arg == "candidate-image/"));
    assert!(calls.iter().any(|call| {
        call.first().map(String::as_str) == Some("ssh")
            && call.last().is_some_and(|arg| arg.contains("load-image"))
    }));
}

#[test]
fn qualification_does_not_transfer_the_image_again() {
    let (result, calls) = run_phase("qualify");
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(
        !calls
            .iter()
            .any(|call| call.iter().any(|arg| arg == "candidate-image/"))
    );
    assert!(
        calls
            .iter()
            .any(|call| call.iter().any(|arg| arg == "candidate/bundle/"))
    );
}

#[test]
fn archive_roundtrip_supports_deepagents_and_ollama_targets() {
    for (target, repo, tag) in [
        ("deepagents", "nc-fabric", "nc-fabric:deepagents"),
        (
            "ollama",
            "nc-prototype-ollama",
            "nc-prototype-ollama:rust-v1",
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let revision = "a".repeat(40);
        let digest = format!("sha256:{}", "e".repeat(64));
        let image = format!("{repo}@{digest}");
        fs::write(dir.path().join("image.tar"), b"candidate archive").unwrap();
        fs::write(
            dir.path().join("metadata.json"),
            json!({ target: { "containerimage.digest": digest } }).to_string(),
        )
        .unwrap();
        let inspection = json!([{
            "RepoDigests": [image],
            "Os": "linux",
            "Architecture": "amd64",
        }]);
        fs::write(dir.path().join("inspect.json"), inspection.to_string()).unwrap();
        write_executable(
            &bin.join("docker"),
            r#"#!/bin/sh
jq -nc --args '$ARGS.positional' -- "$@" >> "$FAKE_DOCKER_CALLS"
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  cat "$FAKE_DOCKER_INSPECT"
fi
"#,
        );
        let run = |command: &str, selected_target: &str| {
            Command::new("bash")
                .arg(repo_root().join("tools/ci/brev-image.sh"))
                .arg(command)
                .arg(dir.path())
                .arg(&revision)
                .arg(selected_target)
                .env("PATH", prepended_path(&bin))
                .env("FAKE_DOCKER_CALLS", dir.path().join("docker-calls"))
                .env("FAKE_DOCKER_INSPECT", dir.path().join("inspect.json"))
                .output()
                .unwrap()
        };
        let recorded = run("record", target);
        assert!(
            recorded.status.success(),
            "{target}: {}",
            String::from_utf8_lossy(&recorded.stderr)
        );
        // Reject loading under a different target before touching Docker.
        let wrong_target = if target == "ollama" {
            "deepagents"
        } else {
            "ollama"
        };
        let mismatched = run("load", wrong_target);
        assert!(!mismatched.status.success());
        assert!(read_calls(&dir.path().join("docker-calls")).is_empty());

        let loaded = run("load", target);
        assert!(
            loaded.status.success(),
            "{target}: {}",
            String::from_utf8_lossy(&loaded.stderr)
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("image-ref"))
                .unwrap()
                .trim(),
            image
        );
        let calls = read_calls(&dir.path().join("docker-calls"));
        assert!(
            calls.iter().any(|call| call == &["image", "inspect", tag]),
            "{target}: {calls:?}"
        );
    }
}

#[test]
fn l4_qualification_needs_no_hosted_inference_credential() {
    let root = tempfile::tempdir().unwrap();
    let executable = root.path().join("command");
    write_executable(
        &executable,
        r#"#!/bin/sh
cmd=$(basename "$0")
jq -nc --args '$ARGS.positional' -- "$cmd" "$@" >> "$CALLS"
if [ "$cmd" = "ssh" ]; then
  for arg in "$@"; do
    if [ "$arg" = 'printf %s "$HOME"' ]; then
      printf '%s
' '/home/fixture'
      break
    fi
  done
fi
"#,
    );
    for command in ["brev", "ssh", "rsync"] {
        symlink(&executable, root.path().join(command)).unwrap();
    }
    let output = Command::new("bash")
        .arg(repo_root().join("tools/e2e/brev-v1-host.sh"))
        .arg("qualify")
        .env("PATH", prepended_path(root.path()))
        .env("RUNNER_TEMP", root.path())
        .env("CALLS", root.path().join("calls"))
        .env("INSTANCE_NAME", "nclaw-v1-123-1")
        .env("BREV_CASE", "deepagents-l4")
        .env_remove("NVIDIA_INFERENCE_API_KEY")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let calls = read_calls(&root.path().join("calls"));
    assert!(
        !calls
            .iter()
            .any(|call| call.iter().any(|arg| arg.contains("nvidia-api-key"))),
        "{calls:?}"
    );
    assert!(calls.iter().any(|call| {
        call.first().map(String::as_str) == Some("ssh")
            && call
                .last()
                .is_some_and(|arg| arg.contains("BREV_CASE='deepagents-l4'"))
    }));
}

fn run_l4_prepare(search_json: Value) -> (Output, Vec<Vec<String>>) {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("search.json"), format!("{search_json}\n")).unwrap();
    let executable = root.path().join("command");
    write_executable(
        &executable,
        r#"#!/bin/sh
cmd=$(basename "$0")
jq -nc --args '$ARGS.positional' -- "$cmd" "$@" >> "$CALLS"
if [ "$cmd" = "brev" ] && [ "$1" = "search" ]; then
  cat "$SEARCH_JSON"
elif [ "$cmd" = "ssh" ]; then
  for arg in "$@"; do
    if [ "$arg" = 'printf %s "$HOME"' ]; then
      printf '%s
' '/home/fixture'
      break
    fi
  done
elif [ "$cmd" = "git" ] && [ "$1" = "rev-parse" ]; then
  printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n'
elif [ "$cmd" = "git" ] && [ "$1" = "archive" ]; then
  printf 'fake-tar'
fi
"#,
    );
    for command in ["brev", "ssh", "rsync", "git"] {
        symlink(&executable, root.path().join(command)).unwrap();
    }
    let output = Command::new("bash")
        .arg(repo_root().join("tools/e2e/brev-v1-host.sh"))
        .arg("prepare")
        .env("PATH", prepended_path(root.path()))
        .env("RUNNER_TEMP", root.path())
        .env("CALLS", root.path().join("calls"))
        .env("SEARCH_JSON", root.path().join("search.json"))
        .env("INSTANCE_NAME", "nclaw-v1-123-1")
        .env("BREV_CASE", "deepagents-l4")
        .output()
        .unwrap();
    let calls = read_calls(&root.path().join("calls"));
    (output, calls)
}

#[test]
fn l4_prepare_provisions_aws_g6_2xlarge_without_startup_script_or_jupyter() {
    let (result, calls) = run_l4_prepare(json!([{
        "type": "g6.2xlarge",
        "provider": "aws",
        "cloud": "aws",
        "gpu_name": "L4",
        "gpu_count": 1,
        "arch": "x86_64",
    }]));
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let create = calls
        .iter()
        .find(|call| call.get(0..2) == Some(&["brev".to_owned(), "create".to_owned()]))
        .expect("brev create must be called");
    assert_eq!(
        create,
        &[
            "brev",
            "create",
            "nclaw-v1-123-1",
            "--type",
            "g6.2xlarge",
            "--provider",
            "aws",
            "--min-disk",
            "100",
            "--jupyter=false",
            "--detached",
        ]
    );
}

#[test]
fn l4_prepare_fails_fast_when_aws_g6_2xlarge_is_unavailable() {
    let (result, calls) = run_l4_prepare(json!([{
        "type": "g2-standard-8:nvidia-l4:1",
        "provider": "gcp",
        "gpu_name": "L4",
        "gpu_count": 1,
        "arch": "x86_64",
    }]));
    assert!(!result.status.success());
    assert!(
        String::from_utf8_lossy(&result.stderr).contains("AWS g6.2xlarge"),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(
        !calls
            .iter()
            .any(|call| call.get(0..2) == Some(&["brev".to_owned(), "create".to_owned()])),
        "{calls:?}"
    );
}
