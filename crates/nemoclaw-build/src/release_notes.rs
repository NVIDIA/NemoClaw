// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The support section that opens each release's notes: what the release
//! ships, what has run it, and where its known issues are. A final release
//! also needs its entry in the documentation's release notes.
use crate::docs;
use pulldown_cmark::{Event, HeadingLevel, LinkType, Tag, TagEnd};
use std::{fs, path::Path};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

/// The section's source in the checkout of a tagged revision.
pub const SOURCE: &str = ".github/RELEASE_SUPPORT.md";
/// The known issues, which the section must link.
const LIMITS: &str = "docs/resources/limits.md";
/// The documentation's release notes: an overview and one dated
/// `YYYY-MM-DD.md` file for each release date.
const CHANGELOG: &str = "docs/changelog";

/// Render the support section for the release of `tag` from `root`, a
/// checkout of its tagged revision. Comments are dropped, and each repository
/// link points at the tag once its file and anchor exist there, so readers
/// open the guides of the release they install. The section must hold a table
/// and link Current Limits, and a final release needs its changelog entry.
pub fn support(root: &Path, tag: &str) -> Result<String> {
    // The tag becomes a path segment of every repository link.
    if tag.len() < 2
        || !tag.starts_with('v')
        || !tag
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-'))
    {
        return Err(format!("not a release tag: {tag}").into());
    }
    let root = root.canonicalize()?;
    // Release candidates precede their entry, which merges before the final tag.
    if !tag.contains('-') {
        changelog_entry(&root, tag)?;
    }
    let source = docs::local_path(&root, &root.join(SOURCE))?;
    let text = fs::read_to_string(&source)?;
    let limits = format!("https://github.com/NVIDIA/NemoClaw/blob/{tag}/{LIMITS}");
    let mut rendered = String::new();
    let mut cursor = 0;
    let (mut table, mut known_issues) = (false, false);
    for (event, range) in docs::parser(&text).into_offset_iter() {
        match event {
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
    Ok(format!("{}\n", rendered.trim()))
}

/// Require exactly one `## <tag>` heading across the dated changelog entries.
fn changelog_entry(root: &Path, tag: &str) -> Result<()> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(root.join(CHANGELOG))? {
        let path = entry?.path();
        if path.extension().is_none_or(|ext| ext != "md")
            || path.file_name().is_some_and(|name| name == "overview.md")
        {
            continue;
        }
        let text = fs::read_to_string(&path)?;
        let mut heading = None;
        for event in docs::parser(&text) {
            match event {
                Event::Start(Tag::Heading {
                    level: HeadingLevel::H2,
                    ..
                }) => heading = Some(String::new()),
                Event::Text(t) | Event::Code(t) => {
                    if let Some(heading) = &mut heading {
                        heading.push_str(&t);
                    }
                }
                Event::End(TagEnd::Heading(HeadingLevel::H2))
                    if heading.take().is_some_and(|h| h.trim() == tag) =>
                {
                    entries.push(path.clone());
                }
                _ => {}
            }
        }
    }
    match entries.len() {
        1 => Ok(()),
        0 => Err(format!(
            "{tag} has no release notes entry: add `## {tag}` to {CHANGELOG}/YYYY-MM-DD.md before the final tag"
        )
        .into()),
        _ => Err(format!(
            "{tag} has {} release notes entries in {CHANGELOG}; keep one `## {tag}` heading",
            entries.len()
        )
        .into()),
    }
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
