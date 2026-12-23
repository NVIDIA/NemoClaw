// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Checks that the published getting-started pages name the release they ship with.

use std::path::Path;

/// The page whose manual install procedures pin the release.
const INSTALL_PAGE: &str = "docs/get-started/install.md";

/// Fail unless every release the install page under `root` pins, in its
/// `TAG=` and `$Tag =` lines and its introduction, is `version`, such as
/// `v0.1.2`. Public docs are built from the release tag,
/// so a page that still names an earlier release installs that one. A value
/// in single or double quotes counts as the same tag.
pub fn check_install_tags(root: &Path, version: &str) -> Result<(), String> {
    let page = std::fs::read_to_string(root.join(INSTALL_PAGE))
        .map_err(|error| format!("cannot read {INSTALL_PAGE}: {error}"))?;
    let tags: Vec<&str> = page.lines().filter_map(release_named).collect();
    if tags.is_empty() {
        return Err(format!("{INSTALL_PAGE} names no release with TAG="));
    }
    let wrong: Vec<&str> = tags.iter().copied().filter(|tag| *tag != version).collect();
    if wrong.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "{INSTALL_PAGE} installs {} instead of {version}; set its TAG= and $Tag lines and its introduction to {version} before releasing",
            wrong.join(", ")
        ))
    }
}

/// The release a line of the install page pins: a shell `TAG=` line, the
/// PowerShell `$Tag =` line, or the introduction's "the procedures below
/// install" sentence.
fn release_named(line: &str) -> Option<&str> {
    let line = line.trim();
    if let Some(value) = line.strip_prefix("TAG=") {
        return Some(unquote(value));
    }
    if let Some(value) = line.strip_prefix("$Tag =") {
        return Some(unquote(value.trim()));
    }
    let (_, rest) = line.split_once("the procedures below install ")?;
    rest.split_whitespace()
        .next()
        .map(|word| word.trim_end_matches(['.', ',', ';']))
}

/// A shell value without one pair of surrounding quotes.
fn unquote(value: &str) -> &str {
    ['"', '\'']
        .iter()
        .find_map(|quote| value.strip_prefix(*quote)?.strip_suffix(*quote))
        .unwrap_or(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root_with(page: &str) -> tempfile::TempDir {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("docs/get-started")).unwrap();
        std::fs::write(root.path().join(INSTALL_PAGE), page).unwrap();
        root
    }

    #[test]
    fn install_tags_naming_the_release_pass() {
        let root = root_with("1. Set it.\n\n   ```sh\n   TAG=v0.1.2\n   ```\n");
        assert_eq!(check_install_tags(root.path(), "v0.1.2"), Ok(()));
    }

    #[test]
    fn an_install_tag_naming_another_release_fails_with_both_versions() {
        let root = root_with("   TAG=v0.1.2\n   TAG=v0.1.0\n");
        let error = check_install_tags(root.path(), "v0.1.2").unwrap_err();
        assert!(
            error.contains("installs v0.1.0 instead of v0.1.2"),
            "{error}"
        );
    }

    #[test]
    fn quoted_install_tags_naming_the_release_pass() {
        let root = root_with("   TAG=\"v0.1.2\"\n   TAG='v0.1.2'\n");
        assert_eq!(check_install_tags(root.path(), "v0.1.2"), Ok(()));
    }

    #[test]
    fn the_powershell_tag_and_the_intro_must_name_the_release_too() {
        let root =
            root_with("the procedures below install v0.1.2.\n   TAG=v0.1.3\n   $Tag = 'v0.1.2'\n");
        let error = check_install_tags(root.path(), "v0.1.3").unwrap_err();
        assert!(
            error.contains("installs v0.1.2, v0.1.2 instead of v0.1.3"),
            "{error}"
        );
        let root =
            root_with("the procedures below install v0.1.3.\n   TAG=v0.1.3\n   $Tag = 'v0.1.3'\n");
        assert_eq!(check_install_tags(root.path(), "v0.1.3"), Ok(()));
    }

    #[test]
    fn an_install_page_without_tags_fails() {
        let root = root_with("No procedures.\n");
        assert!(check_install_tags(root.path(), "v0.1.2").is_err());
    }

    #[test]
    fn this_checkouts_install_page_names_one_release() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let page = std::fs::read_to_string(root.join(INSTALL_PAGE)).unwrap();
        let tag = page
            .lines()
            .find_map(|line| line.trim().strip_prefix("TAG="))
            .map(unquote)
            .unwrap();
        assert_eq!(check_install_tags(&root, tag), Ok(()));
    }
}
