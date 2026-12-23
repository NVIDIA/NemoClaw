// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Deserialize)]
struct RawMetadata {
    workspace_root: String,
    packages: Vec<RawPackage>,
}

#[derive(Debug, Deserialize)]
struct RawPackage {
    name: String,
    manifest_path: String,
    dependencies: Vec<RawDependency>,
}

#[derive(Debug, Deserialize)]
struct RawDependency {
    name: String,
    kind: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CrateEdge {
    pub source: String,
    pub target: String,
    pub kind: String,
}

#[derive(Debug, Clone)]
pub struct CrateMeta {
    pub name: String,
    pub root_dir: PathBuf,
    pub normal_deps: Vec<String>,
    pub dev_deps: Vec<String>,
    pub external_deps: Vec<String>,
    pub layer: usize,
}

#[derive(Debug)]
pub struct WorkspaceMeta {
    pub workspace_root: PathBuf,
    pub crates: BTreeMap<String, CrateMeta>,
    pub normal_edges: Vec<CrateEdge>,
    pub dev_edges: Vec<CrateEdge>,
    pub dev_cycle_edges: Vec<CrateEdge>,
    pub direct_pair_set: HashSet<(String, String)>,
}

pub fn canonical_pair(a: &str, b: &str) -> (String, String) {
    if a <= b {
        (a.to_string(), b.to_string())
    } else {
        (b.to_string(), a.to_string())
    }
}

pub fn collect_cargo_metadata(repo_root: &Path) -> Result<WorkspaceMeta, String> {
    let output = Command::new("cargo")
        .args(["metadata", "--no-deps", "--format-version", "1"])
        .current_dir(repo_root)
        .output()
        .map_err(|e| format!("failed to run `cargo metadata`: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("`cargo metadata` failed: {stderr}"));
    }

    let raw: RawMetadata = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("failed to parse `cargo metadata` JSON: {e}"))?;

    let ws_root = PathBuf::from(&raw.workspace_root)
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(&raw.workspace_root));

    let ws_names: HashSet<String> = raw.packages.iter().map(|p| p.name.clone()).collect();

    let mut crates: BTreeMap<String, CrateMeta> = BTreeMap::new();
    let mut normal_edges = Vec::new();
    let mut dev_edges = Vec::new();
    let mut adj_norm: HashMap<String, HashSet<String>> = HashMap::new();

    for pkg in raw.packages {
        let manifest = PathBuf::from(&pkg.manifest_path);
        let root_dir = manifest
            .parent()
            .map(|p| p.canonicalize().unwrap_or_else(|_| p.to_path_buf()))
            .unwrap_or_else(|| ws_root.clone());

        let mut norm_set = BTreeSet::new();
        let mut dev_set = BTreeSet::new();
        let mut ext_set = BTreeSet::new();

        for dep in pkg.dependencies {
            let is_ws = ws_names.contains(&dep.name);
            match dep.kind.as_deref() {
                None => {
                    if is_ws {
                        norm_set.insert(dep.name);
                    } else {
                        ext_set.insert(dep.name);
                    }
                }
                Some("dev") if is_ws => {
                    dev_set.insert(dep.name);
                }
                _ => {}
            }
        }

        for target in &norm_set {
            normal_edges.push(CrateEdge {
                source: pkg.name.clone(),
                target: target.clone(),
                kind: "normal".to_string(),
            });
            adj_norm
                .entry(pkg.name.clone())
                .or_default()
                .insert(target.clone());
        }
        for target in &dev_set {
            dev_edges.push(CrateEdge {
                source: pkg.name.clone(),
                target: target.clone(),
                kind: "dev".to_string(),
            });
        }

        crates.insert(
            pkg.name.clone(),
            CrateMeta {
                name: pkg.name,
                root_dir,
                normal_deps: norm_set.into_iter().collect(),
                dev_deps: dev_set.into_iter().collect(),
                external_deps: ext_set.into_iter().collect(),
                layer: 0,
            },
        );
    }

    // Detect dev-dependency edges that close a cycle with normal paths
    let mut dev_cycle_edges = Vec::new();
    for e in &dev_edges {
        if e.source == e.target || is_reachable(&e.target, &e.source, &adj_norm) {
            dev_cycle_edges.push(CrateEdge {
                source: e.source.clone(),
                target: e.target.clone(),
                kind: "dev_cycle".to_string(),
            });
        }
    }

    // Topological layer depth (leaves = 0)
    let mut memo: HashMap<String, usize> = HashMap::new();
    let names: Vec<String> = crates.keys().cloned().collect();
    for name in &names {
        let mut visiting = HashSet::new();
        let layer = compute_layer(name, &adj_norm, &mut memo, &mut visiting);
        if let Some(cm) = crates.get_mut(name) {
            cm.layer = layer;
        }
    }

    let direct_pair_set = normal_edges
        .iter()
        .map(|e| canonical_pair(&e.source, &e.target))
        .collect();

    Ok(WorkspaceMeta {
        workspace_root: ws_root,
        crates,
        normal_edges,
        dev_edges,
        dev_cycle_edges,
        direct_pair_set,
    })
}

fn is_reachable(start: &str, goal: &str, adj: &HashMap<String, HashSet<String>>) -> bool {
    let mut visited = HashSet::new();
    let mut stack = vec![start];
    while let Some(node) = stack.pop() {
        if let Some(neighbors) = adj.get(node) {
            for next in neighbors {
                if next == goal {
                    return true;
                }
                if visited.insert(next.as_str()) {
                    stack.push(next.as_str());
                }
            }
        }
    }
    false
}

fn compute_layer(
    node: &str,
    adj: &HashMap<String, HashSet<String>>,
    memo: &mut HashMap<String, usize>,
    visiting: &mut HashSet<String>,
) -> usize {
    if let Some(&l) = memo.get(node) {
        return l;
    }
    if !visiting.insert(node.to_string()) {
        return 0;
    }
    let layer = match adj.get(node) {
        None => 0,
        Some(deps) if deps.is_empty() => 0,
        Some(deps) => {
            1 + deps
                .iter()
                .map(|d| compute_layer(d, adj, memo, visiting))
                .max()
                .unwrap_or(0)
        }
    };
    visiting.remove(node);
    memo.insert(node.to_string(), layer);
    layer
}
