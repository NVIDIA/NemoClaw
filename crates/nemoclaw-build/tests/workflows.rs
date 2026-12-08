// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Security invariants on GitHub workflow and composite action definitions.

use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

use serde_json::Value;

fn repository() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// Each workflow and composite action, by its path in the repository.
fn definitions(root: &Path) -> Vec<(String, Value)> {
    let mut found = Vec::new();
    for directory in [".github/workflows", ".github/actions"] {
        let mut pending = vec![root.join(directory)];
        while let Some(path) = pending.pop() {
            for entry in fs::read_dir(&path).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    pending.push(path);
                } else if path
                    .extension()
                    .is_some_and(|extension| extension == "yml" || extension == "yaml")
                {
                    let name = path
                        .strip_prefix(root)
                        .unwrap()
                        .display()
                        .to_string()
                        .replace(std::path::MAIN_SEPARATOR, "/");
                    let definition = serde_saphyr::from_str(&fs::read_to_string(&path).unwrap())
                        .unwrap_or_else(|error| panic!("{name}: {error}"));
                    found.push((name, definition));
                }
            }
        }
    }
    found.sort_by(|(left, _), (right, _)| left.cmp(right));
    found
}

/// The organization allows GitHub's and NVIDIA's actions and verified
/// creators' at any version, and other actions only at the commits it lists;
/// any other action stops its whole workflow from starting (#13612).
/// `.github/allowed-actions.yml` records what applies to the actions in use.
#[test]
fn third_party_actions_use_commits_the_organization_allows() {
    let allowed: Value = serde_saphyr::from_str(
        &fs::read_to_string(repository().join(".github/allowed-actions.yml")).unwrap(),
    )
    .unwrap();
    let list = |key: &str| -> BTreeSet<String> {
        allowed[key]
            .as_array()
            .unwrap_or_else(|| panic!("allowed-actions.yml lists no {key}"))
            .iter()
            .map(|entry| entry.as_str().unwrap().to_owned())
            .collect()
    };
    let creators = list("verified-creators");
    let commits = list("commits");
    let problems = action_policy_problems(&definitions(&repository()), &creators, &commits);
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

fn action_policy_problems(
    definitions: &[(String, Value)],
    creators: &BTreeSet<String>,
    commits: &BTreeSet<String>,
) -> Vec<String> {
    let mut used = BTreeSet::new();
    let mut problems = Vec::new();
    for (path, definition) in definitions {
        for action in action_references(definition) {
            let owner = action.split('/').next().unwrap_or_default();
            if action.starts_with("./") || ["actions", "github", "NVIDIA"].contains(&owner) {
                continue;
            }
            used.insert(action.to_owned());
            if !creators.contains(owner) && !commits.contains(action) {
                problems.push(format!(
                    "{path}: {action} is not an action the organization allows; ask an organization admin to allow this commit, then list it in .github/allowed-actions.yml"
                ));
            }
        }
    }
    for commit in commits.difference(&used) {
        problems.push(format!(
            ".github/allowed-actions.yml lists {commit}, which no workflow uses"
        ));
    }
    problems
}

/// Only execution references count; `uses:` in scripts or inputs is data.
fn action_references(definition: &Value) -> Vec<&str> {
    let mut references = Vec::new();
    let mut steps = Vec::new();
    if let Some(jobs) = definition["jobs"].as_object() {
        for job in jobs.values() {
            if let Some(action) = job["uses"].as_str() {
                references.push(action);
            }
            if let Some(job_steps) = job["steps"].as_array() {
                steps.extend(job_steps);
            }
        }
    }
    if definition["runs"]["using"].as_str() == Some("composite")
        && let Some(action_steps) = definition["runs"]["steps"].as_array()
    {
        steps.extend(action_steps);
    }
    references.extend(steps.iter().filter_map(|step| step["uses"].as_str()));
    references
}
