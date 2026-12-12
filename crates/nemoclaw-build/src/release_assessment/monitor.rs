// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Select the latest published stable release for monitoring and PR baselines.
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[derive(Debug, Serialize)]
pub struct SelectedRelease {
    pub tag: String,
    pub id: u64,
}

#[derive(Deserialize)]
struct ReleaseSummary {
    tag_name: String,
    id: u64,
    draft: bool,
    prerelease: bool,
    published_at: Option<String>,
}

#[derive(Debug, thiserror::Error)]
#[error("supported release monitoring: {reason}")]
pub struct MonitorError {
    reason: String,
}

fn stable_patch(tag: &str) -> Option<u64> {
    let patch = tag.strip_prefix("v0.1.")?;
    let number: u64 = patch.parse().ok()?;
    (patch == number.to_string()).then_some(number)
}

/// Select the highest numeric stable v0.1.N release across all listing pages.
pub fn plan(bytes: &[u8]) -> Result<Vec<SelectedRelease>, MonitorError> {
    let releases: Vec<ReleaseSummary> =
        serde_json::from_slice(bytes).map_err(|_| MonitorError {
            reason: "expected the complete GitHub release listing".into(),
        })?;
    let mut latest = None;
    let mut seen = BTreeSet::new();
    for release in releases {
        let Some(patch) = stable_patch(&release.tag_name) else {
            continue;
        };
        if release.draft || release.prerelease {
            continue;
        }
        if release.id == 0
            || !seen.insert(patch)
            || release
                .published_at
                .as_deref()
                .is_none_or(|date| OffsetDateTime::parse(date, &Rfc3339).is_err())
        {
            return Err(MonitorError {
                reason: "invalid or duplicate stable release in listing".into(),
            });
        }
        if latest.as_ref().is_none_or(|(current, _)| patch > *current) {
            latest = Some((
                patch,
                SelectedRelease {
                    tag: release.tag_name,
                    id: release.id,
                },
            ));
        }
    }
    Ok(latest.into_iter().map(|(_, release)| release).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn highest_numeric_stable_patch_wins_across_the_release_listing() {
        let cases = [
            ("v0.1.10", false, false),
            ("v0.1.2", false, false),
            ("v0.1.11", true, false),
            ("v0.1.12", false, true),
            ("v0.1.20-rc.1", false, false),
            ("v0.1.013", false, false),
            ("v0.0.999", false, false),
            ("v2026.12.1", false, false),
        ];
        let listing: Vec<_> = cases
            .into_iter()
            .enumerate()
            .map(|(index, (tag, draft, prerelease))| {
                json!({
                    "tag_name": tag, "id": index + 1, "draft": draft, "prerelease": prerelease,
                    "published_at": "2026-10-20T00:00:00Z"
                })
            })
            .collect();
        let result = plan(&serde_json::to_vec(&listing).unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            json!([{"tag": "v0.1.10", "id": 1}])
        );
    }

    #[cfg(unix)]
    #[test]
    fn workflow_denies_private_unknown_and_substituted_package_visibility() {
        use std::{fs, os::unix::fs::PermissionsExt, process::Command};
        let workflow: serde_json::Value = serde_saphyr::from_str(include_str!(
            "../../../../.github/workflows/v1-vulnerability-monitor.yml"
        ))
        .unwrap();
        let script = workflow["jobs"]["scan"]["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|step| step["name"] == "Verify each image package is public")
            .unwrap()["run"]
            .as_str()
            .unwrap();
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("sboms")).unwrap();
        fs::write(
            root.path().join("sboms/inventory.json"),
            br#"[{"name":"hermes","repository":"ghcr.io/nvidia/nemoclaw/v1/hermes"}]"#,
        )
        .unwrap();
        let gh = root.path().join("gh");
        fs::write(&gh, "#!/bin/sh\nset -eu\ncat \"$PACKAGE_METADATA\"\n").unwrap();
        fs::set_permissions(&gh, fs::Permissions::from_mode(0o700)).unwrap();
        for (value, expected) in [
            (
                json!({"visibility":"public","package_type":"container","name":"nemoclaw/v1/hermes"}),
                true,
            ),
            (
                json!({"visibility":"internal","package_type":"container","name":"nemoclaw/v1/hermes"}),
                false,
            ),
            (
                json!({"visibility":"private","package_type":"container","name":"nemoclaw/v1/hermes"}),
                false,
            ),
            (
                json!({"visibility":"public","package_type":"container","name":"other/hermes"}),
                false,
            ),
            (json!({}), false),
        ] {
            let path = root.path().join("package-metadata.json");
            fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
            let output = Command::new("bash")
                .args([
                    "--noprofile",
                    "--norc",
                    "-e",
                    "-o",
                    "pipefail",
                    "-c",
                    script,
                ])
                .env_clear()
                .env(
                    "PATH",
                    format!(
                        "{}:{}",
                        root.path().display(),
                        std::env::var("PATH").unwrap()
                    ),
                )
                .env("RUNNER_TEMP", root.path())
                .env("PACKAGE_METADATA", path)
                .output()
                .unwrap();
            assert_eq!(output.status.success(), expected);
        }
    }
}
