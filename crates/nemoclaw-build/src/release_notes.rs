// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The support section that opens each release's notes: what the release
//! ships, what has run it, and where its known issues are.
use crate::docs;
use pulldown_cmark::{Event, LinkType, Tag};
use std::{collections::BTreeSet, fs, path::Path};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

/// The section's source in the checkout of a tagged revision.
pub const SOURCE: &str = ".github/RELEASE_SUPPORT.md";
/// The known issues, which the section must link.
const LIMITS: &str = "docs/resources/limits.md";

/// Render the support section for the release of `tag` from `root`, a
/// checkout of its tagged revision. Comments are dropped, and each repository
/// link points at the tag once its file and anchor exist there, so readers
/// open the guides of the release they install.
///
/// The section must hold a table, link Current Limits, name the version it
/// describes, and name each of `images`, the images the release ships, as
/// code. A section left over from an earlier release then fails before its
/// claims reach a later release's notes.
pub fn support(root: &Path, tag: &str, images: &[String]) -> Result<String> {
    // The tag becomes a path segment of every repository link.
    if tag.len() < 2
        || !tag.starts_with('v')
        || !tag
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-'))
    {
        return Err(format!("not a release tag: {tag}").into());
    }
    // A release candidate describes the release it precedes.
    let version = tag.split_once('-').map_or(tag, |(version, _)| version);
    let root = root.canonicalize()?;
    let source = docs::local_path(&root, &root.join(SOURCE))?;
    let text = fs::read_to_string(&source)?;
    let limits = format!("https://github.com/NVIDIA/NemoClaw/blob/{tag}/{LIMITS}");
    let mut rendered = String::new();
    let mut cursor = 0;
    let (mut table, mut known_issues) = (false, false);
    // What readers see, and the code spans in it.
    let (mut visible, mut code) = (String::new(), BTreeSet::new());
    for (event, range) in docs::parser(&text).into_offset_iter() {
        match event {
            Event::Text(text) => {
                visible.push_str(&text);
                visible.push('\n');
            }
            Event::Code(text) => {
                visible.push_str(&text);
                visible.push('\n');
                code.insert(text.to_string());
            }
            Event::Start(Tag::Table(_)) => table = true,
            Event::Start(Tag::HtmlBlock)
                if text[range.clone()].trim_start().starts_with("<!--") =>
            {
                rendered.push_str(&text[cursor..range.start]);
                cursor = range.end;
            }
            Event::Start(Tag::Image { .. }) => {
                return Err(format!("{SOURCE}: release notes can't show repository images").into());
            }
            Event::Start(Tag::Link {
                link_type,
                dest_url,
                ..
            }) => {
                if url::Url::parse(&dest_url).is_ok() {
                    continue;
                }
                // Only an inline link's destination can be replaced where it stands.
                let inline = &text[range.clone()];
                let destination = inline
                    .rsplit_once("](")
                    .filter(|_| link_type == LinkType::Inline)
                    .map(|(_, destination)| destination.trim_start().trim_start_matches('<'))
                    .filter(|destination| destination.starts_with(dest_url.as_ref()))
                    .ok_or_else(|| {
                        format!("{SOURCE}: write repository links as [text](path): {inline}")
                    })?;
                let link = docs::github_link(&root, &source, &dest_url, tag)?;
                known_issues |= link == limits || link.starts_with(&format!("{limits}#"));
                let start = range.end - destination.len();
                rendered.push_str(&text[cursor..start]);
                rendered.push_str(&link);
                cursor = start + dest_url.len();
            }
            _ => {}
        }
    }
    rendered.push_str(&text[cursor..]);
    if !table {
        return Err(format!("{SOURCE}: the support section needs a table").into());
    }
    if !known_issues {
        return Err(format!("{SOURCE}: link {LIMITS} for the release's known issues").into());
    }
    if !names(&visible, version) {
        return Err(format!(
            "{SOURCE} doesn't name {version}; describe that release, naming the version each claim covers"
        )
        .into());
    }
    let missing: Vec<_> = images
        .iter()
        .filter(|image| !image.is_empty() && !code.contains(image.as_str()))
        .map(String::as_str)
        .collect();
    if let Some(first) = missing.first() {
        return Err(format!(
            "{SOURCE} doesn't name these images that {tag} ships: {}; name each as code, such as `{first}`",
            missing.join(", ")
        )
        .into());
    }
    Ok(format!("{}\n", rendered.trim()))
}

/// Whether `text` names `version` on its own, rather than within a longer
/// version such as v0.1.10 or a release candidate such as v0.1.1-rc.1.
fn names(text: &str, version: &str) -> bool {
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric());
    text.match_indices(version).any(|(start, _)| {
        let mut after = text[start + version.len()..].chars();
        !word(text[..start].chars().next_back())
            && match after.next() {
                Some('.' | '-') => !word(after.next()),
                next => !word(next),
            }
    })
}

/// Require a release's notes to carry the section that [`support`] rendered.
pub fn check(body: &str, section: &str, tag: &str) -> Result<()> {
    // GitHub's release editor saves CRLF line endings.
    if body.replace("\r\n", "\n").contains(section.trim_end()) {
        return Ok(());
    }
    Err(format!(
        "the notes of {tag} lack the support section that its {SOURCE} renders; rerun the staging workflow"
    )
    .into())
}
