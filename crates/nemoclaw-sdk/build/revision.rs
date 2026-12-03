// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The commit that an SDK build records for its guidance links. The SDK's build
//! script includes this file, and so does a test that builds a small crate with
//! it, because building the SDK itself takes minutes.

use std::path::Path;

/// Link installed clients' guidance at the commit they were built from; a
/// checkout at `root` without Git metadata records none.
pub fn documentation_revision(root: &Path) {
    let git = |args: &[&str]| {
        if !root.join(".git").exists() {
            return None;
        }
        let output = std::process::Command::new("git")
            .current_dir(root)
            .args(args)
            .output()
            .ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
    };
    // Cargo reruns a build script on every build while a path it watches is
    // missing, and then recompiles the SDK and every crate that depends on it,
    // so watch only paths that exist. A checkout without packed-refs, such as
    // actions/checkout makes, needs no watch on it: packing references doesn't
    // move HEAD. A branch that exists only in packed-refs gets its own file
    // again at its next commit, so watch the directory where Git creates it.
    // A reftable repository records each reference update in a new table that
    // it lists in reftable/tables.list, and its HEAD and refs/heads files are
    // placeholders that a commit doesn't change.
    let branch = git(&["symbolic-ref", "--quiet", "HEAD"]);
    let optional = ["packed-refs", "reftable/tables.list"];
    for name in ["HEAD"]
        .into_iter()
        .chain(optional)
        .chain(branch.as_deref())
    {
        let Some(path) = git(&["rev-parse", "--git-path", name]) else {
            continue;
        };
        let path = root.join(path);
        let watched = if path.exists() {
            Some(path.as_path())
        } else if optional.contains(&name) {
            None
        } else {
            path.ancestors()
                .skip(1)
                .find(|directory| directory.is_dir())
        };
        if let Some(watched) = watched {
            println!("cargo:rerun-if-changed={}", watched.display());
        }
    }
    let revision = git(&["rev-parse", "HEAD"]).unwrap_or_default();
    println!("cargo:rustc-env=NEMOCLAW_DOCS_REVISION={revision}");
}
