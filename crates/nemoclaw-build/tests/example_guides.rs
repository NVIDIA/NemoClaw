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
        let name = entry.file_name();
        // Local recipe state, such as .local, is not a repository example.
        if name.to_string_lossy().starts_with('.') {
            continue;
        }
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            collect(&path, yaml);
        } else if kind.is_file()
            && path.extension().is_some_and(|ext| ext == "yaml")
            && !recipe_sidecar(&path)
        {
            yaml.insert(path.canonicalize().unwrap());
        }
    }
}

/// A recipe directory can also contain a Helm chart and monitoring YAML.
/// Those files are not canonical NemoClaw examples. Pairing files that
/// declare `apiVersion: nemoclaw.nvidia.com/` stay in the set.
fn recipe_sidecar(path: &Path) -> bool {
    let text = path.to_string_lossy().replace('\\', "/");
    if text.ends_with("/Chart.yaml")
        || text.contains("/templates/")
        || text.contains("/monitoring/")
    {
        return true;
    }
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    (name == "values.yaml" || name.starts_with("values-"))
        && path
            .parent()
            .is_some_and(|parent| parent.join("Chart.yaml").is_file())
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
