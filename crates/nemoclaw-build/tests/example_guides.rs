// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use pulldown_cmark::{Event, Parser, Tag};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

fn collect(directory: &Path, yaml: &mut BTreeSet<PathBuf>) {
    for entry in fs::read_dir(directory).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            collect(&path, yaml);
        } else if kind.is_file() && path.extension().is_some_and(|ext| ext == "yaml") {
            yaml.insert(path.canonicalize().unwrap());
        }
    }
}

#[test]
fn guides_link_to_existing_files_and_cover_canonical_examples() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples");
    let mut missing = BTreeSet::new();
    for family in ["agents", "features", "platforms"] {
        collect(&root.join(family), &mut missing);
    }
    for dimension in ["hardware", "harness", "runtime", "model", "capability"] {
        let guide = root.join(format!("guides/by-{dimension}.md"));
        let markdown = fs::read_to_string(&guide).unwrap();
        for event in Parser::new(&markdown) {
            if let Event::Start(Tag::Link { dest_url, .. }) = event {
                let path = dest_url.split('#').next().unwrap_or_default();
                if path.is_empty() || path.contains("://") || path.starts_with("mailto:") {
                    continue;
                }
                let target = guide
                    .parent()
                    .unwrap()
                    .join(path)
                    .canonicalize()
                    .unwrap_or_else(|err| panic!("{}: {dest_url}: {err}", guide.display()));
                missing.remove(&target);
            }
        }
    }
    assert!(
        missing.is_empty(),
        "canonical examples missing from all guides: {missing:?}"
    );
}
