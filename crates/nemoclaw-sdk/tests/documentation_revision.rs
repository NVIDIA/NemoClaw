// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! When Cargo reruns the SDK's build script for the Git commit it records.
//! Each test builds a small crate whose build script runs the SDK's own
//! revision code, `build/revision.rs`, because building the SDK takes minutes.

use std::{fs, path::Path, process::Command};

use serde_json::Value;

/// A Git checkout of a crate whose build script records the commit as the SDK's does.
struct Checkout(tempfile::TempDir);

/// What one `cargo build` of the checkout's crate did.
struct Build {
    /// Cargo reused the library compiled before instead of compiling it again.
    reused: bool,
    /// The commit the build script recorded.
    revision: String,
}

impl Checkout {
    /// `init` adds options to `git init`, such as a reference format.
    fn new(init: &[&str]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let sdk = Path::new(env!("CARGO_MANIFEST_DIR"));
        let revision = sdk.join("build/revision.rs").display().to_string();
        let files = [
            (
                "Cargo.toml",
                "[package]\nname = \"revision-probe\"\nversion = \"0.0.0\"\nedition = \"2024\"\n\n[workspace]\n"
                    .to_owned(),
            ),
            (
                "build.rs",
                format!(
                    "#[path = {revision:?}]\nmod revision;\n\nfn main() {{\n    revision::documentation_revision(std::path::Path::new(env!(\"CARGO_MANIFEST_DIR\")));\n}}\n"
                ),
            ),
            (
                "src/lib.rs",
                "pub const REVISION: &str = env!(\"NEMOCLAW_DOCS_REVISION\");\n".to_owned(),
            ),
            (".gitignore", "/target\n".to_owned()),
            // The test's own toolchain, which an override outside this repository wouldn't select.
            (
                "rust-toolchain.toml",
                fs::read_to_string(sdk.join("../../rust-toolchain.toml")).unwrap(),
            ),
        ];
        for (path, contents) in files {
            let path = root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, contents).unwrap();
        }
        let checkout = Self(dir);
        checkout.git(&[&["init", "--quiet", "--initial-branch", "main"][..], init].concat());
        checkout.git(&["add", "--all"]);
        checkout.git(&["commit", "--quiet", "--message", "probe"]);
        checkout
    }

    fn path(&self) -> &Path {
        self.0.path()
    }

    fn git(&self, args: &[&str]) -> String {
        let output = Command::new("git")
            .args(args)
            .current_dir(self.path())
            .env("GIT_AUTHOR_NAME", "test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            // No user configuration, such as commit signing.
            .env("HOME", self.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    }

    fn build(&self) -> Build {
        let output = Command::new(env!("CARGO"))
            .current_dir(self.path())
            .args(["build", "--offline", "--message-format", "json"])
            .arg("--target-dir")
            .arg(self.path().join("target"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "cargo build: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let messages: Vec<Value> = String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let reused = messages
            .iter()
            .find(|message| {
                message["reason"] == "compiler-artifact"
                    && message["target"]["name"] == "revision_probe"
            })
            .map(|message| message["fresh"] == true)
            .expect("Cargo reports the probe library");
        let revision = messages
            .iter()
            .filter(|message| message["reason"] == "build-script-executed")
            .flat_map(|message| message["env"].as_array().into_iter().flatten())
            .find(|pair| pair[0] == "NEMOCLAW_DOCS_REVISION")
            .and_then(|pair| pair[1].as_str())
            .expect("the build script records a revision")
            .to_owned();
        Build { reused, revision }
    }
}

// actions/checkout fetches into a new repository, which has no packed-refs
// file, and checks out a pull request's merge commit without a branch.
#[test]
fn a_second_build_of_a_detached_checkout_without_packed_refs_reuses_the_library() {
    let checkout = Checkout::new(&[]);
    checkout.git(&["checkout", "--quiet", "--detach"]);
    assert!(
        !checkout.path().join(".git/packed-refs").exists(),
        "the checkout has no packed-refs file"
    );
    let commit = checkout.git(&["rev-parse", "HEAD"]);
    assert_eq!(
        checkout.build().revision,
        commit,
        "the first build records HEAD"
    );
    let second = checkout.build();
    assert!(second.reused, "a second build reuses the library");
    assert_eq!(second.revision, commit, "the second build records HEAD");
}

// Git packs branch references, for example in `git gc`, and a commit then
// writes the branch's file again.
#[test]
fn a_commit_to_a_packed_branch_rebuilds_with_the_new_revision() {
    let checkout = Checkout::new(&[]);
    checkout.git(&["pack-refs", "--all"]);
    assert!(
        !checkout.path().join(".git/refs/heads/main").exists(),
        "the branch exists only in packed-refs"
    );
    checkout.build();
    checkout.git(&["commit", "--quiet", "--allow-empty", "--message", "next"]);
    let commit = checkout.git(&["rev-parse", "HEAD"]);
    let build = checkout.build();
    assert!(!build.reused, "the commit rebuilds the library");
    assert_eq!(build.revision, commit, "the build records the new commit");
}

/// Whether this Git creates reftable repositories, which Git 2.45 added.
fn git_creates_reftable_repositories() -> bool {
    let dir = tempfile::tempdir().unwrap();
    Command::new("git")
        .args(["init", "--quiet", "--ref-format=reftable"])
        .arg(dir.path())
        .output()
        .unwrap()
        .status
        .success()
}

// A reftable repository records each reference update in a new table that it
// lists in reftable/tables.list, and its HEAD and refs/heads files are
// placeholders that a commit doesn't change.
#[test]
fn a_commit_in_a_reftable_repository_rebuilds_with_the_new_revision() {
    if !git_creates_reftable_repositories() {
        eprintln!("skipping: this Git can't create reftable repositories, which Git 2.45 added");
        return;
    }
    let checkout = Checkout::new(&["--ref-format=reftable"]);
    checkout.build();
    assert!(checkout.build().reused, "a second build reuses the library");
    checkout.git(&["commit", "--quiet", "--allow-empty", "--message", "next"]);
    let commit = checkout.git(&["rev-parse", "HEAD"]);
    let build = checkout.build();
    assert!(!build.reused, "the commit rebuilds the library");
    assert_eq!(build.revision, commit, "the build records the new commit");
}
