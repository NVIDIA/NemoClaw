// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Staging copies the support section into each release's notes with its
//! repository links at the release tag, and publication requires the draft
//! to carry it. A final release also needs its entry in the documentation's
//! release notes.
#![cfg(feature = "sdk")]
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
};

const TAG: &str = "v0.1.0";
/// The documentation's release notes entry for [`TAG`].
const ENTRY: &str = "docs/changelog/2026-11-30.md";

const SECTION: &str = "<!-- SPDX-License-Identifier: Apache-2.0 -->

## Support matrix

| Client | Tested |
|---|---|
| [WSL2](../docs/get-started/prerequisites.md#preparing-windows-with-wsl2) | [Record](https://github.com/NVIDIA/NemoClaw/issues/1#issuecomment-2) |

[Current Limits](../docs/resources/limits.md) lists known issues.
";

const TABLE: &str = "| Client | Tested |
|---|---|
| [WSL2](../docs/get-started/prerequisites.md#preparing-windows-with-wsl2) | [Record](https://github.com/NVIDIA/NemoClaw/issues/1#issuecomment-2) |
";

/// A checkout of a tagged revision whose support section is `section`.
fn checkout(section: &str) -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    for (path, text) in [
        (
            "docs/get-started/prerequisites.md",
            "# Prerequisites\n\n## Preparing Windows With WSL2\n",
        ),
        ("docs/resources/limits.md", "# Current Limits\n"),
        ("docs/get-started/install.md", "   TAG=v0.1.0\n"),
        (".github/RELEASE_SUPPORT.md", section),
        ("docs/changelog/overview.md", "# Release Notes\n"),
        (ENTRY, "## v0.1.0\n\n- Ships agent configs.\n"),
    ] {
        let path = root.path().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    root
}

fn release_notes(root: &Path, tag: &str, body: Option<&Path>) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"));
    command
        .args(["release-notes", "--tag", tag, "--root"])
        .arg(root);
    if let Some(body) = body {
        command.arg("--check").arg(body);
    }
    command.output().unwrap()
}

fn rendered(root: &Path, tag: &str) -> String {
    let output = release_notes(root, tag, None);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[cfg(unix)]
#[test]
fn release_check_binds_the_final_version_to_the_scanned_candidate() {
    use std::os::unix::fs::PermissionsExt;
    let root = checkout(SECTION);
    let sha = "a".repeat(40);
    let rc = "v0.1.0-rc.2";
    for (name, script) in [
        (
            "git",
            r#"#!/bin/sh
case "$1" in
  ls-remote) cat refs ;;
  merge-base) test ! -f off-branch ;;
  archive) tar cf - .github docs ;;
  *) exit 2 ;;
esac
"#,
        ),
        (
            "gh",
            r#"#!/bin/sh
case "$*" in
  *workflows/release.yml*) echo 123 ;;
  *"run view 731 "*) cat run ;;
  *) exit 2 ;;
esac
"#,
        ),
    ] {
        let file = root.path().join(name);
        fs::write(&file, script).unwrap();
        fs::set_permissions(file, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let check = |flags: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
            .current_dir(root.path())
            .env("PATH", format!("{}:/usr/bin:/bin", root.path().display()))
            .args(["release-check", rc, &sha])
            .args(flags)
            .output()
            .unwrap()
    };
    let refs = root.path().join("refs");
    let base = format!("{sha}\trefs/heads/v1\n{sha}\trefs/tags/v0.1.0-rc.1\n");
    fs::write(&refs, &base).unwrap();
    let plan = check(&[]);
    assert!(plan.status.success(), "{plan:?}");
    fs::write(root.path().join("off-branch"), "").unwrap();
    assert!(!check(&[]).status.success());
    fs::remove_file(root.path().join("off-branch")).unwrap();
    // Docs built from the tag must install the release they ship with.
    let install = root.path().join("docs/get-started/install.md");
    fs::write(&install, "   TAG=v0.0.9\n").unwrap();
    let stale = check(&[]);
    assert!(!stale.status.success());
    assert!(
        String::from_utf8_lossy(&stale.stderr).contains("installs v0.0.9 instead of v0.1.0"),
        "{stale:?}"
    );
    // An early candidate precedes the release-prep commit that sets TAG=.
    let early = check(&["--early"]);
    assert!(early.status.success(), "{early:?}");
    fs::write(&install, "   TAG=v0.1.0\n").unwrap();
    fs::remove_file(root.path().join(ENTRY)).unwrap();
    assert!(!check(&[]).status.success());
    assert!(check(&["--early"]).status.success());
    fs::write(root.path().join(ENTRY), "## v0.1.0\n").unwrap();
    let candidate = |commit: &str| {
        format!(
            "{base}{}\trefs/tags/{rc}\n{commit}\trefs/tags/{rc}^{{}}\n",
            "b".repeat(40)
        )
    };
    let staged = candidate(&sha);
    fs::write(&refs, &staged).unwrap();
    assert!(!check(&[]).status.success());
    let flags = ["--final", "731"];
    let passed = serde_json::json!({
        "event": "workflow_dispatch", "headBranch": "v1", "workflowDatabaseId": 123,
        "conclusion": "success",
        "jobs": [{"name": format!("Check candidate security / {rc}"), "conclusion": "success"}]
    });
    for (field, bad) in [
        ("/event", "schedule"),
        ("/headBranch", "topic"),
        ("/workflowDatabaseId", "other"),
        ("/conclusion", "failure"),
        ("/jobs/0/name", "Check candidate security / v0.1.0-rc.1"),
        ("/jobs/0/conclusion", "skipped"),
    ] {
        let mut run = passed.clone();
        *run.pointer_mut(field).unwrap() = bad.into();
        fs::write(root.path().join("run"), run.to_string()).unwrap();
        assert!(!check(&flags).status.success(), "{field}");
    }
    fs::write(root.path().join("run"), passed.to_string()).unwrap();
    let out = check(&flags);
    assert!(out.status.success(), "{out:?}");
    assert!(!check(&["--early", "--final", "731"]).status.success());
    fs::write(&refs, candidate(&"c".repeat(40))).unwrap();
    assert!(!check(&flags).status.success());
    for extra in ["v0.1.0-rc.10", "v0.1.0"] {
        fs::write(&refs, format!("{staged}{sha}\trefs/tags/{extra}\n")).unwrap();
        assert!(!check(&flags).status.success());
    }
}

#[test]
fn the_support_section_links_each_guide_at_the_release_tag() {
    let root = checkout(SECTION);
    assert_eq!(
        rendered(root.path(), TAG),
        "## Support matrix

| Client | Tested |
|---|---|
| [WSL2](https://github.com/NVIDIA/NemoClaw/blob/v0.1.0/docs/get-started/prerequisites.md#preparing-windows-with-wsl2) | [Record](https://github.com/NVIDIA/NemoClaw/issues/1#issuecomment-2) |

[Current Limits](https://github.com/NVIDIA/NemoClaw/blob/v0.1.0/docs/resources/limits.md) lists known issues.
"
    );
}

#[test]
fn staging_refuses_a_section_the_tagged_revision_cannot_resolve() {
    for section in [
        SECTION.replace("#preparing-windows-with-wsl2", "#preparing-wsl"),
        SECTION.replace("prerequisites.md", "install.md"),
    ] {
        let root = checkout(&section);
        let output = release_notes(root.path(), TAG, None);
        assert!(!output.status.success(), "{section}");
        assert!(output.stdout.is_empty());
    }
    let root = checkout(SECTION);
    assert!(
        !release_notes(root.path(), "v0.1.0/../main", None)
            .status
            .success()
    );
}

#[test]
fn the_support_section_needs_a_table_and_the_known_issues() {
    for (section, reason) in [
        (SECTION.replace(TABLE, ""), "table"),
        (
            SECTION.replace(
                "[Current Limits](../docs/resources/limits.md)",
                "Current Limits",
            ),
            "docs/resources/limits.md",
        ),
    ] {
        let root = checkout(&section);
        let output = release_notes(root.path(), TAG, None);
        assert!(!output.status.success(), "{section}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains(reason), "{stderr}");
    }
}

#[test]
fn publication_requires_the_draft_to_carry_the_tags_section() {
    let root = checkout(SECTION);
    let section = rendered(root.path(), TAG);
    let body = root.path().join("body.md");
    // GitHub's release editor saves CRLF line endings.
    let edited = format!("Staged from `abc`.\n\n{section}\n## CLI\n").replace('\n', "\r\n");
    fs::write(&body, edited).unwrap();
    let output = release_notes(root.path(), TAG, Some(&body));
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stdout.is_empty());
    for stale in [
        "Staged from `abc`.\n\n## CLI\n".to_owned(),
        rendered(root.path(), "v0.1.0-rc.1"),
    ] {
        fs::write(&body, &stale).unwrap();
        let output = release_notes(root.path(), TAG, Some(&body));
        assert!(!output.status.success(), "{stale}");
    }
}

#[test]
fn a_final_release_needs_exactly_one_release_notes_entry() {
    let missing = checkout(SECTION);
    fs::remove_file(missing.path().join(ENTRY)).unwrap();
    // A heading that isn't in a dated entry, or isn't a heading, doesn't count.
    fs::write(
        missing.path().join("docs/changelog/overview.md"),
        "# Release Notes\n\n## v0.1.0\n",
    )
    .unwrap();
    fs::write(
        missing.path().join("docs/changelog/notes.md"),
        "## v0.1.0\n",
    )
    .unwrap();
    fs::write(
        missing.path().join("docs/changelog/2026-12-01.md"),
        "## v0.1.1\n\n```\n## v0.1.0\n```\n",
    )
    .unwrap();
    let duplicated = checkout(SECTION);
    fs::write(
        duplicated.path().join("docs/changelog/2026-12-01.md"),
        "## v0.1.0\n\n- Again.\n",
    )
    .unwrap();
    for root in [&missing, &duplicated] {
        let output = release_notes(root.path(), TAG, None);
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("## v0.1.0"), "{stderr}");
        assert!(stderr.contains("docs/changelog"), "{stderr}");
    }
}

#[test]
fn a_release_candidate_needs_no_release_notes_entry_yet() {
    let root = checkout(SECTION);
    fs::remove_file(root.path().join(ENTRY)).unwrap();
    assert!(rendered(root.path(), "v0.1.0-rc.1").contains("/blob/v0.1.0-rc.1/"));
}

#[test]
fn this_revision_renders_its_support_section() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    assert!(rendered(&root, TAG).contains("/blob/v0.1.0/docs/resources/limits.md"));
}
