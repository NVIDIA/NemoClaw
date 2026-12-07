// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! On a GitHub-hosted runner, the Rust setup keeps only the toolchain that
//! rust-toolchain.toml pins, so rust-cache, which keys its caches on every
//! installed Rust version, keys them on the pinned compiler alone.

use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    process::{Command, Output},
};

use serde_json::Value;

const STEP: &str = "Remove the Rust toolchains that rust-toolchain.toml doesn't pin";
const PINNED: &str = "1.100.0-x86_64-unknown-linux-gnu";
const STABLE: &str = "stable-x86_64-unknown-linux-gnu";
const NIGHTLY: &str = "nightly-x86_64-unknown-linux-gnu";

/// A rustup that keeps its toolchains and default in `$STATE` and reports
/// `$PINNED`, which the checkout's rust-toolchain.toml names, as active.
const RUSTUP: &str = r#"#!/bin/sh
set -e
installed() { grep -qxF "$1" "$STATE/toolchains"; }
case "$*" in
"toolchain install --no-self-update")
  installed "$PINNED" || echo "$PINNED" >> "$STATE/toolchains" ;;
"show active-toolchain")
  installed "$PINNED" || { echo "error: toolchain '$PINNED' is not installed" >&2; exit 1; }
  echo "$PINNED (overridden by '$PWD/rust-toolchain.toml')" ;;
"toolchain list --quiet")
  cat "$STATE/toolchains" ;;
"default "*)
  installed "$2" || { echo "error: toolchain '$2' is not installed" >&2; exit 1; }
  echo "$2" > "$STATE/default" ;;
"toolchain uninstall "*)
  grep -vxF "$3" "$STATE/toolchains" > "$STATE/rest" || true
  mv "$STATE/rest" "$STATE/toolchains" ;;
*)
  echo "unexpected: rustup $*" >&2; exit 1 ;;
esac
"#;

fn repository() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// A tool from this process's PATH.
fn tool(name: &str) -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .map(|directory| directory.join(name))
        .find(|path| path.is_file())
        .unwrap_or_else(|| panic!("{name} is not on PATH"))
}

/// A runner whose PATH holds rustup and the tools that rustup uses, with
/// these toolchains installed and the first one as its default.
struct Runner {
    root: tempfile::TempDir,
}

impl Runner {
    fn new(installed: &[&str]) -> Self {
        let root = tempfile::tempdir().unwrap();
        let path = |name: &str| root.path().join(name);
        for directory in ["bin", "state", "checkout"] {
            fs::create_dir(path(directory)).unwrap();
        }
        for name in ["grep", "cat", "mv"] {
            symlink(tool(name), path("bin").join(name)).unwrap();
        }
        fs::write(path("bin/rustup"), RUSTUP).unwrap();
        fs::set_permissions(path("bin/rustup"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(
            path("state/toolchains"),
            installed
                .iter()
                .map(|name| format!("{name}\n"))
                .collect::<String>(),
        )
        .unwrap();
        fs::write(path("state/default"), format!("{}\n", installed[0])).unwrap();
        Self { root }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.root.path().join(name)
    }

    /// Runs the step as GitHub runs a `bash` step on a runner in `environment`,
    /// the value GitHub gives `RUNNER_ENVIRONMENT`.
    fn run(&self, environment: &str) -> Output {
        let action: Value = serde_saphyr::from_str(
            &fs::read_to_string(
                repository().join(".github/actions/pinned-rust-toolchain/action.yml"),
            )
            .unwrap(),
        )
        .unwrap();
        let step = action["runs"]["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|step| step["name"] == STEP)
            .expect("a step that removes the other toolchains")
            .clone();
        assert_eq!(step["shell"], "bash");
        fs::write(self.path("step.sh"), step["run"].as_str().unwrap()).unwrap();
        Command::new(tool("bash"))
            .args(["--noprofile", "--norc", "-eo", "pipefail"])
            .arg(self.path("step.sh"))
            .current_dir(self.path("checkout"))
            .env_clear()
            .env("PATH", self.path("bin"))
            .env("RUNNER_ENVIRONMENT", environment)
            .env("STATE", self.path("state"))
            .env("PINNED", PINNED)
            .output()
            .unwrap()
    }

    fn toolchains(&self) -> Vec<String> {
        lines(&self.path("state/toolchains"))
    }

    fn default(&self) -> String {
        lines(&self.path("state/default")).concat()
    }
}

fn lines(path: &Path) -> Vec<String> {
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect()
}

#[test]
fn a_github_hosted_runner_keeps_only_the_pinned_toolchain_as_its_default() {
    let runner = Runner::new(&[STABLE, NIGHTLY]);
    let output = runner.run("github-hosted");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        runner.toolchains(),
        [PINNED],
        "rust-cache sees only the pinned compiler"
    );
    assert_eq!(
        runner.default(),
        PINNED,
        "Cargo calls outside the checkout use the pinned compiler"
    );
}

#[test]
fn a_self_hosted_runner_keeps_its_toolchains() {
    let runner = Runner::new(&[STABLE, PINNED]);
    let output = runner.run("self-hosted");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        runner.toolchains(),
        [STABLE, PINNED],
        "later jobs on the machine keep their toolchains"
    );
    assert_eq!(runner.default(), STABLE, "the machine keeps its default");
}
