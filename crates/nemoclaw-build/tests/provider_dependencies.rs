// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Provider crates, `nemoclaw-discovery`, and the crates below them must not add
//! new normal dependencies on `nemoclaw-sdk`. Dev-dependencies may depend on it.

use guppy::{
    MetadataCommand,
    graph::{
        PackageGraph,
        cargo::{CargoOptions, CargoResolverVersion},
        feature::StandardFeatures,
    },
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

const SDK_PACKAGE: &str = "nemoclaw-sdk";

/// Provider crates, discovery, and the lower crates below them.
/// Test-only crates such as `nemoclaw-fixture-provider` are excluded.
const CHECKED_CRATES: [&str; 10] = [
    // Provider binaries and discovery.
    "nemoclaw-provider",
    "openshell-provider",
    "fabric-provider",
    "nemoclaw-discovery",
    // Lower crates below the providers; none may depend on the SDK.
    "nemoclaw-backend",
    "nemoclaw-tofu",
    "nemoclaw-docker",
    "nemoclaw-openshell",
    "nemoclaw-fabric",
    "nemoclaw-runtime",
];

#[derive(Clone, Copy)]
struct AllowedPath {
    path: &'static [&'static str],
    issue: &'static str,
}

/// Existing normal dependency paths to `nemoclaw-sdk` that predate the boundary.
/// Each entry names the sub-issue that removes it; stale entries fail the test
/// so this list shrinks to empty as those issues land.
const ALLOWED_SDK_PATHS: &[AllowedPath] = &[
    AllowedPath {
        path: &["fabric-provider", "openshell-provider", "nemoclaw-sdk"],
        issue: "#14991",
    },
    AllowedPath {
        path: &["nemoclaw-provider", "nemoclaw-sdk"],
        issue: "#14993",
    },
    AllowedPath {
        path: &["openshell-provider", "nemoclaw-provider", "nemoclaw-sdk"],
        issue: "#14993",
    },
    AllowedPath {
        path: &["openshell-provider", "nemoclaw-sdk"],
        issue: "#14991",
    },
];

fn host_triple() -> String {
    let out = std::process::Command::new("rustc")
        .arg("-vV")
        .output()
        .expect("run rustc -vV");
    assert!(out.status.success(), "rustc -vV failed");
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|line| line.strip_prefix("host: "))
        .expect("rustc -vV host line")
        .trim()
        .to_owned()
}

fn workspace_graph(dir: &Path, locked: bool) -> PackageGraph {
    let host = host_triple();
    let mut command = MetadataCommand::new();
    command.cargo_path(env!("CARGO")).current_dir(dir);
    let mut options = vec!["--offline", "--filter-platform", &host];
    if locked {
        options.push("--locked");
    }
    command.other_options(options);
    command
        .build_graph()
        .unwrap_or_else(|e| panic!("cargo metadata failed in {}: {e:?}", dir.display()))
}

fn sdk_paths(
    graph: &PackageGraph,
    root: &str,
    features: StandardFeatures,
) -> BTreeSet<Vec<String>> {
    let mut options = CargoOptions::new();
    options
        .set_resolver(CargoResolverVersion::V3)
        .set_include_dev(false);
    let cargo_set = graph
        .resolve_workspace_names([root])
        .unwrap_or_else(|e| panic!("workspace has no {root}: {e}"))
        .to_feature_set(features)
        .into_cargo_set(&options)
        .unwrap_or_else(|e| panic!("cannot resolve {root}: {e}"));

    let mut edges: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for link in cargo_set.target_links() {
        edges
            .entry(link.from().name())
            .or_default()
            .insert(link.to().name());
    }

    let mut paths = BTreeSet::new();
    let mut current = vec![root];
    collect_paths(&edges, &mut current, &mut paths);
    paths
}

fn collect_paths<'a>(
    edges: &BTreeMap<&'a str, BTreeSet<&'a str>>,
    current: &mut Vec<&'a str>,
    paths: &mut BTreeSet<Vec<String>>,
) {
    let node = *current.last().expect("path starts at root");
    if node == SDK_PACKAGE {
        paths.insert(current.iter().map(|name| (*name).to_owned()).collect());
        return;
    }
    if let Some(neighbors) = edges.get(node) {
        for &next in neighbors {
            if !current.contains(&next) {
                current.push(next);
                collect_paths(edges, current, paths);
                current.pop();
            }
        }
    }
}

fn format_path(path: &[String]) -> String {
    path.join(" -> ")
}

fn check_paths(actual: &BTreeSet<Vec<String>>, allowed: &[AllowedPath]) -> Result<(), String> {
    let mut allowed_map: BTreeMap<Vec<String>, &'static str> = BTreeMap::new();
    for entry in allowed {
        let key: Vec<String> = entry.path.iter().map(|s| (*s).to_owned()).collect();
        assert!(
            entry.issue.starts_with('#')
                && entry.issue.len() > 1
                && entry.issue[1..].bytes().all(|b| b.is_ascii_digit()),
            "allowed path {} must name a GitHub issue (#N), got {:?}",
            format_path(&key),
            entry.issue
        );
        assert!(
            allowed_map.insert(key.clone(), entry.issue).is_none(),
            "duplicate allowlist entry: {}",
            format_path(&key)
        );
    }

    let unexpected: Vec<String> = actual
        .iter()
        .filter(|path| !allowed_map.contains_key(*path))
        .map(|path| format_path(path))
        .collect();
    let stale: Vec<String> = allowed_map
        .iter()
        .filter(|(path, _)| !actual.contains(*path))
        .map(|(path, issue)| format!("{} ({issue})", format_path(path)))
        .collect();

    if unexpected.is_empty() && stale.is_empty() {
        return Ok(());
    }

    let mut message = String::new();
    if !unexpected.is_empty() {
        message.push_str(
            "provider crates and crates below them must not add normal dependencies on nemoclaw-sdk:\n",
        );
        for path in &unexpected {
            message.push_str(&format!("  unexpected: {path}\n"));
        }
    }
    if !stale.is_empty() {
        message
            .push_str("remove resolved entries from ALLOWED_SDK_PATHS so the allowlist shrinks:\n");
        for path in &stale {
            message.push_str(&format!("  stale: {path}\n"));
        }
    }
    Err(message)
}

#[test]
fn provider_and_lower_crates_have_no_unlisted_sdk_dependencies() {
    let graph = workspace_graph(Path::new(env!("CARGO_MANIFEST_DIR")), true);
    let mut actual = BTreeSet::new();
    for crate_name in CHECKED_CRATES {
        actual.extend(sdk_paths(&graph, crate_name, StandardFeatures::Default));
    }
    if let Err(report) = check_paths(&actual, ALLOWED_SDK_PATHS) {
        panic!("{report}");
    }
}

fn write_crate(root: &Path, name: &str, manifest_tail: &str) {
    let dir = root.join("crates").join(name);
    fs::create_dir_all(dir.join("src")).unwrap();
    fs::write(
        dir.join("Cargo.toml"),
        format!(
            "[package]\nname = \"{name}\"\nversion = \"0.1.0\"\nedition = \"2024\"\n{manifest_tail}"
        ),
    )
    .unwrap();
    fs::write(dir.join("src/lib.rs"), "").unwrap();
}

#[test]
fn sdk_boundary_check_catches_new_edges_and_stale_entries_while_allowing_dev_deps() {
    let root = tempfile::tempdir().unwrap();
    fs::write(
        root.path().join("Cargo.toml"),
        "[workspace]\nmembers = [\"crates/*\"]\nresolver = \"3\"\n",
    )
    .unwrap();
    write_crate(root.path(), SDK_PACKAGE, "");
    write_crate(
        root.path(),
        "helper-provider",
        "[features]\ndefault = [\"extra\"]\nextra = [\"dep:nemoclaw-sdk\"]\n[dependencies]\nnemoclaw-sdk = { path = \"../nemoclaw-sdk\", optional = true }\n",
    );
    write_crate(
        root.path(),
        "clean-provider",
        "[dependencies]\nhelper-provider = { path = \"../helper-provider\", default-features = false }\n[dev-dependencies]\nnemoclaw-sdk = { path = \"../nemoclaw-sdk\" }\n",
    );
    write_crate(
        root.path(),
        "leaking-provider",
        "[dependencies]\nnemoclaw-sdk = { path = \"../nemoclaw-sdk\" }\n",
    );

    let graph = workspace_graph(root.path(), false);

    // Dev-dependencies and disabled optional features do not create a normal SDK path.
    let clean_paths = sdk_paths(&graph, "clean-provider", StandardFeatures::Default);
    assert!(
        clean_paths.is_empty(),
        "dev-deps and disabled features must not count as normal SDK paths: {clean_paths:?}"
    );

    // Default features on helper-provider activate its optional SDK dependency.
    let helper_paths = sdk_paths(&graph, "helper-provider", StandardFeatures::Default);
    assert_eq!(
        helper_paths,
        BTreeSet::from([vec!["helper-provider".into(), SDK_PACKAGE.into()]])
    );

    // An unlisted normal dependency on nemoclaw-sdk is rejected.
    let leaking_paths = sdk_paths(&graph, "leaking-provider", StandardFeatures::Default);
    let err = check_paths(&leaking_paths, &[]).expect_err("new SDK edge must fail");
    assert!(
        err.contains("unexpected: leaking-provider -> nemoclaw-sdk"),
        "{err}"
    );

    // A stale allowlist entry that is no longer reachable is rejected with its issue.
    let stale = [AllowedPath {
        path: &["clean-provider", SDK_PACKAGE],
        issue: "#14991",
    }];
    let err = check_paths(&clean_paths, &stale).expect_err("stale allowlist entry must fail");
    assert!(
        err.contains("stale: clean-provider -> nemoclaw-sdk (#14991)"),
        "{err}"
    );
}
