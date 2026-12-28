// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Read-only release checks against canonical Git refs and an explicit Actions run.

use super::Result;
use std::{collections::BTreeMap, process::Command};

#[derive(clap::Args)]
pub struct Check {
    /// Candidate to cut or the approved candidate for the final release.
    rc: String,
    /// Full commit SHA on v1.
    commit: String,
    /// Check the final release against the pre-tag rescan run.
    #[arg(long = "final", value_name = "RUN_ID")]
    scan: Option<u64>,
    /// Check an early QA candidate without requiring the final changelog.
    #[arg(long, conflicts_with = "scan")]
    early: bool,
}

fn read(program: &str, args: &[&str]) -> Result<String> {
    let out = Command::new(program).args(args).output()?;
    if !out.status.success() {
        return Err(format!(
            "{program} {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr)
        )
        .into());
    }
    Ok(String::from_utf8(out.stdout)?.trim().to_owned())
}

impl Check {
    pub fn run(&self) -> Result<()> {
        let (version, number) =
            nemoclaw_build::candidate_version(&self.rc).ok_or("expected v0.1.N-rc.M with M > 0")?;
        if self.commit.len() != 40 || !self.commit.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("provide the full commit SHA".into());
        }
        let target = format!("refs/tags/{version}");
        let repo = "https://github.com/NVIDIA/NemoClaw.git";
        let refs = read(
            "git",
            &["ls-remote", repo, "refs/heads/v1", &format!("{target}*")],
        )?;
        let tags: BTreeMap<_, _> = refs
            .lines()
            .filter_map(|line| line.split_once('\t').map(|(id, name)| (name, id)))
            .collect();
        if tags.contains_key(target.as_str()) {
            return Err(format!("{version} already exists. Follow its original push run.").into());
        }
        let tip = tags.get("refs/heads/v1").ok_or("missing remote v1")?;
        // #15401 introduced the pre-signing rescan and candidate image reuse.
        let first = "0acefbcb91c749a738a08893b927c81c8018cd2f";
        for (base, head) in [(self.commit.as_str(), *tip), (first, self.commit.as_str())] {
            read("git", &["merge-base", "--is-ancestor", base, head]).map_err(
                |_| "fetch v1 and choose a v1 commit containing the release rescan workflow",
            )?;
        }
        let prefix = format!("{target}-rc.");
        let highest = tags
            .iter()
            .filter_map(|(name, id)| {
                let suffix = name.strip_prefix(&prefix)?;
                let n = suffix.parse::<u64>().ok()?;
                let sha = tags.get(format!("{name}^{{}}").as_str()).unwrap_or(id);
                (suffix == n.to_string() && (self.scan.is_none() || *sha == self.commit))
                    .then_some(n)
            })
            .max()
            .unwrap_or(0);
        if self.scan.is_some() {
            if highest != number {
                return Err("approved RC must be the highest numbered remote candidate for this version at this SHA".into());
            }
        } else if highest.checked_add(1) != Some(number) {
            return Err(
                format!("expected the next RC number after {highest} for {version}").into(),
            );
        }

        // Render the exact commit even if the maintainer's checkout has moved.
        let dir = tempfile::tempdir()?;
        let archive = Command::new("git")
            .args(["archive", "--format=tar", &self.commit])
            .output()?;
        if !archive.status.success() {
            return Err("could not read the release commit".into());
        }
        tar::Archive::new(archive.stdout.as_slice()).unpack(dir.path())?;
        // An early candidate precedes the release-prep commit that points
        // the install page at this release.
        if !self.early {
            nemoclaw_build::release_docs::check_install_tags(dir.path(), version)?;
        }
        let notes = if self.early { &self.rc } else { version };
        let preview = nemoclaw_build::release_notes::support(dir.path(), notes)?;
        let tag = if let Some(id) = self.scan {
            self.verify_scan(id)?;
            version
        } else {
            &self.rc
        };
        println!(
            "{preview}\nChecked {tag} at {}. No tag created.",
            self.commit
        );
        Ok(())
    }

    fn verify_scan(&self, id: u64) -> Result<()> {
        let path = "repos/NVIDIA/NemoClaw/actions/workflows/release.yml";
        let workflow = read(
            "gh",
            &["api", "--hostname", "github.com", path, "--jq", ".id"],
        )?
        .parse::<u64>()?;
        let fields = "workflowDatabaseId,event,headBranch,conclusion,jobs";
        let repo = "github.com/NVIDIA/NemoClaw";
        let json = read(
            "gh",
            &["run", "view", &id.to_string(), "-R", repo, "--json", fields],
        )?;
        let run: serde_json::Value = serde_json::from_str(&json)?;
        let job = format!("Check candidate security / {}", self.rc);
        if run["workflowDatabaseId"] != workflow
            || run["event"] != "workflow_dispatch"
            || run["headBranch"] != "v1"
            || run["conclusion"] != "success"
            || !run["jobs"].as_array().is_some_and(|jobs| {
                jobs.iter()
                    .any(|j| j["name"] == job && j["conclusion"] == "success")
            })
        {
            return Err(format!("no successful {job} in release.yml dispatch {id} on v1").into());
        }
        Ok(())
    }
}
