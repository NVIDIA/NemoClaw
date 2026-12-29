// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, Serialize)]
pub struct SpreadCommit {
    pub hash: String,
    pub subject: String,
    pub crate_count: usize,
    pub file_count: usize,
    pub crates: Vec<String>,
}

#[derive(Debug, Default)]
pub struct GitEvolution {
    pub total_commits: usize,
    pub head_ts: i64,
    pub oldest_ts: i64,
    pub bulk_commits_skipped: usize,
    pub file_commits: HashMap<String, usize>,
    pub file_recent_commits: HashMap<String, usize>,
    pub file_added: HashMap<String, usize>,
    pub file_deleted: HashMap<String, usize>,
    pub crate_commits: HashMap<String, usize>,
    pub crate_churn: HashMap<String, usize>,
    pub crate_spread_hist: BTreeMap<String, usize>,
    pub top_spread_commits: Vec<SpreadCommit>,
    pub file_pair_shared: HashMap<(String, String), usize>,
    pub crate_pair_shared: HashMap<(String, String), usize>,
}

struct ParsedCommit {
    hash: String,
    ts: i64,
    subject: String,
    files: Vec<(String, usize, usize)>,
}

fn normalize_rename_path(raw: &str) -> String {
    if !raw.contains("=>") {
        return raw.to_string();
    }
    if let (Some(lb), Some(rb)) = (raw.find('{'), raw.find('}'))
        && lb < rb
    {
        let pre = &raw[..lb];
        let mid = &raw[lb + 1..rb];
        let post = &raw[rb + 1..];
        if let Some((_, new_part)) = mid.split_once("=>") {
            return format!("{pre}{}{post}", new_part.trim()).replace("//", "/");
        }
    }
    if let Some((_, new_part)) = raw.split_once("=>") {
        return new_part.trim().to_string();
    }
    raw.to_string()
}

pub fn collect_git_evolution(
    repo_root: &Path,
    file_to_crate: &HashMap<String, String>,
    max_cochange_files: usize,
) -> GitEvolution {
    let output = match Command::new("git")
        .args(["log", "--numstat", "--format=COMMIT\t%H\t%ct\t%s"])
        .current_dir(repo_root)
        .output()
    {
        Ok(o) if o.status.success() => o,
        _ => return GitEvolution::default(),
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut commits: Vec<ParsedCommit> = Vec::new();
    let mut cur: Option<ParsedCommit> = None;

    for line in stdout.lines() {
        if let Some(rest) = line.strip_prefix("COMMIT\t") {
            if let Some(c) = cur.take() {
                commits.push(c);
            }
            let mut parts = rest.splitn(3, '\t');
            let hash = parts.next().unwrap_or("").chars().take(10).collect();
            let ts = parts
                .next()
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0);
            let subject = parts.next().unwrap_or("").to_string();
            cur = Some(ParsedCommit {
                hash,
                ts,
                subject,
                files: Vec::new(),
            });
        } else if let Some(c) = cur.as_mut() {
            let mut parts = line.splitn(3, '\t');
            if let (Some(add_s), Some(del_s), Some(raw_path)) =
                (parts.next(), parts.next(), parts.next())
            {
                let path = normalize_rename_path(raw_path);
                if !path.ends_with(".rs") {
                    continue;
                }
                let added = add_s.parse::<usize>().unwrap_or(0);
                let deleted = del_s.parse::<usize>().unwrap_or(0);
                c.files.push((path, added, deleted));
            }
        }
    }
    if let Some(c) = cur {
        commits.push(c);
    }

    let mut evo = GitEvolution {
        total_commits: commits.len(),
        head_ts: commits.first().map(|c| c.ts).unwrap_or(0),
        oldest_ts: commits.last().map(|c| c.ts).unwrap_or(0),
        ..Default::default()
    };
    let recent_cutoff = evo.head_ts - 30 * 86_400;

    for c in commits {
        let mut touched_files = BTreeSet::new();
        let mut touched_crates = BTreeSet::new();

        for (path, added, deleted) in &c.files {
            if let Some(crate_name) = file_to_crate.get(path) {
                touched_files.insert(path.clone());
                touched_crates.insert(crate_name.clone());
                *evo.file_commits.entry(path.clone()).or_insert(0) += 1;
                *evo.file_added.entry(path.clone()).or_insert(0) += *added;
                *evo.file_deleted.entry(path.clone()).or_insert(0) += *deleted;
                if c.ts >= recent_cutoff {
                    *evo.file_recent_commits.entry(path.clone()).or_insert(0) += 1;
                }
                *evo.crate_churn.entry(crate_name.clone()).or_insert(0) += added + deleted;
            }
        }

        if touched_files.is_empty() {
            continue;
        }

        for cr in &touched_crates {
            *evo.crate_commits.entry(cr.clone()).or_insert(0) += 1;
        }

        let spread = touched_crates.len();
        let bucket = if spread < 6 {
            spread.to_string()
        } else {
            "6+".to_string()
        };
        *evo.crate_spread_hist.entry(bucket).or_insert(0) += 1;

        if touched_files.len() > max_cochange_files {
            evo.bulk_commits_skipped += 1;
            continue;
        }

        if spread >= 4 {
            let subject: String = c.subject.chars().take(110).collect();
            evo.top_spread_commits.push(SpreadCommit {
                hash: c.hash,
                subject,
                crate_count: spread,
                file_count: touched_files.len(),
                crates: touched_crates.iter().cloned().collect(),
            });
        }

        if touched_files.len() >= 2 {
            let flist: Vec<&String> = touched_files.iter().collect();
            for i in 0..flist.len() {
                for j in (i + 1)..flist.len() {
                    *evo.file_pair_shared
                        .entry((flist[i].clone(), flist[j].clone()))
                        .or_insert(0) += 1;
                }
            }
        }

        if (2..=10).contains(&touched_crates.len()) {
            let clist: Vec<&String> = touched_crates.iter().collect();
            for i in 0..clist.len() {
                for j in (i + 1)..clist.len() {
                    *evo.crate_pair_shared
                        .entry((clist[i].clone(), clist[j].clone()))
                        .or_insert(0) += 1;
                }
            }
        }
    }

    evo.top_spread_commits.sort_by(|a, b| {
        b.crate_count
            .cmp(&a.crate_count)
            .then(b.file_count.cmp(&a.file_count))
    });
    evo.top_spread_commits.truncate(30);
    evo
}
