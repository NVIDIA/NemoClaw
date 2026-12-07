// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Staging copies the support section into each release's notes with its
//! repository links at the release tag, and publication requires the draft
//! to carry it.
#![cfg(feature = "sdk")]
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
};

const TAG: &str = "v0.1.0";

const SECTION: &str = "<!-- SPDX-License-Identifier: Apache-2.0 -->

## Support matrix

| Configuration | Tested |
|---|---|
| [WSL2](../docs/get-started/prerequisites.md#preparing-windows-with-wsl2) | A [v0.1.0 record](https://github.com/NVIDIA/NemoClaw/issues/1#issuecomment-2) |
| The `openclaw` image | None |

[Current Limits](../docs/resources/limits.md) lists known issues.
";

const TABLE: &str = "| Configuration | Tested |
|---|---|
| [WSL2](../docs/get-started/prerequisites.md#preparing-windows-with-wsl2) | A [v0.1.0 record](https://github.com/NVIDIA/NemoClaw/issues/1#issuecomment-2) |
| The `openclaw` image | None |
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
    ] {
        let path = root.path().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    root
}

fn release_notes(root: &Path, tag: &str, images: &[&str], body: Option<&Path>) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"));
    command
        .args(["release-notes", "--tag", tag, "--root"])
        .arg(root);
    if !images.is_empty() {
        command.arg("--images").arg(images.join(" "));
    }
    if let Some(body) = body {
        command.arg("--check").arg(body);
    }
    command.output().unwrap()
}

fn rendered(root: &Path, tag: &str, images: &[&str]) -> String {
    let output = release_notes(root, tag, images, None);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn refusal(root: &Path, tag: &str, images: &[&str]) -> String {
    let output = release_notes(root, tag, images, None);
    assert!(!output.status.success(), "{tag} {images:?}");
    assert!(output.stdout.is_empty());
    String::from_utf8(output.stderr).unwrap()
}

#[test]
fn the_support_section_links_each_guide_at_the_release_tag() {
    let root = checkout(SECTION);
    assert_eq!(
        rendered(root.path(), TAG, &["openclaw"]),
        "## Support matrix

| Configuration | Tested |
|---|---|
| [WSL2](https://github.com/NVIDIA/NemoClaw/blob/v0.1.0/docs/get-started/prerequisites.md#preparing-windows-with-wsl2) | A [v0.1.0 record](https://github.com/NVIDIA/NemoClaw/issues/1#issuecomment-2) |
| The `openclaw` image | None |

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
        refusal(root.path(), TAG, &[]);
    }
    let root = checkout(SECTION);
    refusal(root.path(), "v0.1.0/../main", &[]);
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
        let stderr = refusal(root.path(), TAG, &[]);
        assert!(stderr.contains(reason), "{stderr}");
    }
}

#[test]
fn the_support_section_must_name_the_version_it_describes() {
    // A section left over from v0.1.0 doesn't describe v0.1.1 or its candidates.
    let root = checkout(SECTION);
    for tag in ["v0.1.1-rc.1", "v0.1.1"] {
        let stderr = refusal(root.path(), tag, &[]);
        assert!(stderr.contains("v0.1.1"), "{stderr}");
    }
    // Neither a longer version nor a candidate names the final release.
    for named in ["v0.1.10", "v0.1.1-rc.1"] {
        let root = checkout(&SECTION.replace("v0.1.0 record", &format!("{named} record")));
        refusal(root.path(), "v0.1.1", &[]);
    }
    let root = checkout(&SECTION.replace("v0.1.0 record", "v0.1.1 record"));
    for tag in ["v0.1.1-rc.1", "v0.1.1"] {
        rendered(root.path(), tag, &[]);
    }
}

#[test]
fn the_support_section_must_name_every_image_the_release_ships() {
    let root = checkout(SECTION);
    let stderr = refusal(root.path(), TAG, &["openclaw", "hermes"]);
    assert!(stderr.contains("hermes"), "{stderr}");
    // Prose that mentions a harness doesn't name its image.
    let root = checkout(&SECTION.replace("| None |", "| Hermes: none |"));
    refusal(root.path(), TAG, &["openclaw", "hermes"]);
    let root = checkout(&SECTION.replace("| None |", "| None; nor the `hermes` image |"));
    rendered(root.path(), TAG, &["openclaw", "hermes"]);
}

#[test]
fn publication_requires_the_draft_to_carry_the_tags_section() {
    let root = checkout(SECTION);
    let section = rendered(root.path(), TAG, &["openclaw"]);
    let body = root.path().join("body.md");
    // GitHub's release editor saves CRLF line endings.
    let edited = format!("Staged from `abc`.\n\n{section}\n## CLI\n").replace('\n', "\r\n");
    fs::write(&body, edited).unwrap();
    let output = release_notes(root.path(), TAG, &["openclaw"], Some(&body));
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stdout.is_empty());
    for stale in [
        "Staged from `abc`.\n\n## CLI\n".to_owned(),
        rendered(root.path(), "v0.1.0-rc.1", &["openclaw"]),
    ] {
        fs::write(&body, &stale).unwrap();
        let output = release_notes(root.path(), TAG, &["openclaw"], Some(&body));
        assert!(!output.status.success(), "{stale}");
    }
}

/// Every agent image the Bake file defines, including any a release leaves out.
fn bake_harnesses(root: &Path) -> Vec<String> {
    let bake = fs::read_to_string(root.join("docker-bake.hcl")).unwrap();
    let (_, harnesses) = bake.split_once("variable \"HARNESSES\" {").unwrap();
    let (harnesses, _) = harnesses.split_once("\n}\n").unwrap();
    harnesses
        .lines()
        .filter_map(|line| {
            let (name, value) = line.split_once('=')?;
            let name = name.trim();
            (value.trim_start().starts_with('{') && name != "default").then(|| name.to_owned())
        })
        .collect()
}

/// The first `vX.Y.Z` the section names, which is the release it describes.
fn described_version(section: &str) -> String {
    section
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '.'))
        .map(|word| word.trim_end_matches('.'))
        .find(|word| {
            word.strip_prefix('v').is_some_and(|version| {
                let parts: Vec<_> = version.split('.').collect();
                parts.len() == 3
                    && parts
                        .iter()
                        .all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit()))
            })
        })
        .unwrap()
        .to_owned()
}

#[test]
fn this_revision_renders_its_support_section_with_every_agent_image() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let harnesses = bake_harnesses(&root);
    assert!(harnesses.iter().any(|harness| harness == "openclaw"));
    let section = fs::read_to_string(root.join(".github/RELEASE_SUPPORT.md")).unwrap();
    let version = described_version(&section);
    let images: Vec<_> = harnesses.iter().map(String::as_str).collect();
    assert!(
        rendered(&root, &version, &images)
            .contains(&format!("/blob/{version}/docs/resources/limits.md"))
    );
}
