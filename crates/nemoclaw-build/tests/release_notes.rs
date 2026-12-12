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
