// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Select the latest published stable release and verify saved public scan inputs.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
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

fn invalid(reason: &str) -> MonitorError {
    MonitorError {
        reason: reason.into(),
    }
}

fn sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
}

fn stable_patch(tag: &str) -> Option<u64> {
    let patch = tag.strip_prefix("v0.1.")?;
    let number: u64 = patch.parse().ok()?;
    (patch == number.to_string()).then_some(number)
}

fn document(bytes: &[u8], limit: usize) -> Result<Value, MonitorError> {
    if bytes.is_empty() || bytes.len() > limit {
        return Err(invalid("saved document is empty or exceeds its size limit"));
    }
    serde_json::from_slice(bytes).map_err(|_| invalid("saved document is not valid JSON"))
}

/// Select by version across all pages. Validate publication evidence after selection
/// so a broken newer release cannot silently displace monitoring onto an older one.
pub fn plan(bytes: &[u8]) -> Result<Vec<SelectedRelease>, MonitorError> {
    let releases: Vec<ReleaseSummary> = serde_json::from_slice(bytes)
        .map_err(|_| invalid("expected the complete GitHub release listing"))?;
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
            return Err(invalid("invalid or duplicate stable release in listing"));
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

pub fn verify_public_release(
    release: &SelectedRelease,
    metadata_bytes: &[u8],
    verified_receipt: &[u8],
    inventory_bytes: &[u8],
    mapping_bytes: &[u8],
) -> Result<(), MonitorError> {
    let metadata = document(metadata_bytes, 16_000_000)?;
    let id = release.id;
    if stable_patch(&release.tag).is_none()
        || id == 0
        || metadata["id"] != id
        || metadata["draft"] != false
        || metadata["prerelease"] != false
        || metadata["tag_name"] != release.tag
        || metadata["published_at"]
            .as_str()
            .is_none_or(|value| OffsetDateTime::parse(value, &Rfc3339).is_err())
        || metadata["url"] != format!("https://api.github.com/repos/NVIDIA/NemoClaw/releases/{id}")
        || metadata["html_url"]
            != format!(
                "https://github.com/NVIDIA/NemoClaw/releases/tag/{}",
                release.tag
            )
    {
        return Err(invalid(
            "expected the selected published stable NVIDIA/NemoClaw release",
        ));
    }
    // The caller verifies the receipt's workflow, tag ref, and commit before use.
    let receipt = document(verified_receipt, 16_000_000)?;
    if receipt["schema_version"] != 1
        || receipt["status"] != "passed"
        || receipt["release_tag"] != release.tag
        || !receipt["policy"]["policy_sha256"]
            .as_str()
            .is_some_and(sha256)
        || !receipt["controller_revision"]
            .as_str()
            .is_some_and(|revision| {
                revision.len() == 40
                    && revision
                        .bytes()
                        .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
            })
    {
        return Err(invalid(
            "expected a passing assessment receipt for the selected tag",
        ));
    }
    let assets = metadata["assets"]
        .as_array()
        .ok_or_else(|| invalid("missing release assets"))?;
    for (name, field, bytes) in [
        ("inventory.json", "inventory_sha256", inventory_bytes),
        ("sboms.json", "sboms_sha256", mapping_bytes),
    ] {
        let mut named = assets.iter().filter(|asset| asset["name"] == name);
        let hash = crate::hex(&Sha256::digest(bytes));
        if receipt[field] != hash {
            return Err(invalid(
                "published asset differs from the signed assessment receipt",
            ));
        }
        let digest = format!("sha256:{hash}");
        if !named
            .next()
            .is_some_and(|asset| asset["state"] == "uploaded" && asset["digest"] == digest)
            || named.next().is_some()
        {
            return Err(invalid("missing, duplicate or mismatched published asset"));
        }
    }
    let inventory = document(inventory_bytes, 16_000_000)?;
    let mut repositories = BTreeSet::new();
    for image in inventory
        .as_array()
        .filter(|images| !images.is_empty())
        .ok_or_else(|| invalid("release inventory must contain images"))?
    {
        let name = image["name"]
            .as_str()
            .ok_or_else(|| invalid("release image has no name"))?;
        let repository = image["repository"]
            .as_str()
            .ok_or_else(|| invalid("release image has no repository"))?;
        if name.is_empty()
            || name.len() > 128
            || !name
                .bytes()
                .all(|v| v.is_ascii_lowercase() || v.is_ascii_digit() || v == b'-')
            || repository != format!("ghcr.io/nvidia/nemoclaw/v1/{name}")
            || !image["index_digest"]
                .as_str()
                .and_then(|v| v.strip_prefix("sha256:"))
                .is_some_and(sha256)
            || !repositories.insert(repository)
        {
            return Err(invalid("release image repository is invalid or duplicated"));
        }
    }
    let mapping = document(mapping_bytes, 16_000_000)?;
    let mut assets = BTreeSet::new();
    for entry in mapping
        .as_array()
        .filter(|entries| !entries.is_empty())
        .ok_or_else(|| invalid("release must contain saved SPDX mappings"))?
    {
        let Some((repository, digest)) = entry["reference"]
            .as_str()
            .and_then(|reference| reference.split_once('@'))
        else {
            return Err(invalid("SPDX mapping has no immutable image reference"));
        };
        let Some(asset) = entry["asset"].as_str() else {
            return Err(invalid("SPDX mapping has no asset name"));
        };
        if !repositories.contains(repository)
            || !digest.strip_prefix("sha256:").is_some_and(sha256)
            || !matches!(
                entry["platform"].as_str(),
                Some("linux/amd64" | "linux/arm64")
            )
            || !entry["sha256"].as_str().is_some_and(sha256)
            || !asset.ends_with(".spdx.json")
            || asset.len() > 255
            || !asset
                .bytes()
                .all(|v| v.is_ascii_alphanumeric() || matches!(v, b'.' | b'_' | b'-'))
            || !assets.insert(asset)
        {
            return Err(invalid(
                "SPDX mapping has an invalid subject or unsafe asset name",
            ));
        }
    }
    Ok(())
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
            json!([{"tag":"v0.1.10","id":1}])
        );
    }

    fn saved_release() -> (SelectedRelease, Value, Vec<u8>, Vec<u8>) {
        let repository = "ghcr.io/nvidia/nemoclaw/v1/hermes";
        let digest = format!("sha256:{}", "d".repeat(64));
        let inventory = serde_json::to_vec(&json!([{"name":"hermes","repository":repository,"index_digest":format!("sha256:{}","e".repeat(64)),"manifests":{"manifests":[]}}])).unwrap();
        let mapping = serde_json::to_vec(&json!([{"reference":format!("{repository}@{digest}"),"platform":"linux/amd64","asset":"hermes-amd64.spdx.json","sha256":"f".repeat(64)}])).unwrap();
        let release = SelectedRelease {
            tag: "v0.1.0".into(),
            id: 123,
        };
        let assets =
            [("inventory.json", &inventory), ("sboms.json", &mapping)].map(|(name, bytes)| {
                json!({
                    "name": name, "state": "uploaded",
                    "digest": format!("sha256:{}", crate::hex(&Sha256::digest(bytes)))
                })
            });
        let metadata = json!({
            "id": 123, "tag_name": "v0.1.0", "draft": false, "prerelease": false,
            "immutable": false, "assets": assets, "published_at": "2026-10-20T00:00:00Z",
            "html_url": "https://github.com/NVIDIA/NemoClaw/releases/tag/v0.1.0",
            "url": "https://api.github.com/repos/NVIDIA/NemoClaw/releases/123"
        });
        (release, metadata, inventory, mapping)
    }

    fn receipt(inventory: &[u8], mapping: &[u8]) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "schema_version": 1, "release_tag": "v0.1.0", "status": "passed",
            "inventory_sha256": crate::hex(&Sha256::digest(inventory)),
            "sboms_sha256": crate::hex(&Sha256::digest(mapping)),
            "controller_revision": "a".repeat(40), "policy": {"policy_sha256": "b".repeat(64)}
        }))
        .unwrap()
    }

    #[test]
    fn a_draft_cannot_be_scanned_as_an_authorized_public_release() {
        let (release, mut metadata, inventory, mapping) = saved_release();
        metadata["draft"] = json!(true);
        assert!(
            verify_public_release(
                &release,
                &serde_json::to_vec(&metadata).unwrap(),
                &receipt(&inventory, &mapping),
                &inventory,
                &mapping
            )
            .is_err()
        );
    }

    #[test]
    fn only_exact_published_release_bytes_reach_public_scanning() {
        let (release, metadata, inventory, mapping) = saved_release();
        let bytes = serde_json::to_vec(&metadata).unwrap();
        assert!(
            verify_public_release(
                &release,
                &bytes,
                &receipt(&inventory, &mapping),
                &inventory,
                &mapping
            )
            .is_ok()
        );
        assert!(
            verify_public_release(
                &release,
                &bytes,
                &receipt(&inventory, &mapping),
                b"[]",
                &mapping
            )
            .is_err()
        );
        assert!(
            verify_public_release(
                &release,
                &bytes,
                &receipt(&inventory, &mapping),
                &inventory,
                b"[]"
            )
            .is_err()
        );
        // Even a replacement with a matching GitHub asset digest must match the receipt.
        assert!(
            verify_public_release(
                &release,
                &bytes,
                &receipt(b"other", &mapping),
                &inventory,
                &mapping
            )
            .is_err()
        );
        for (field, replacement) in [
            ("id", json!(124)),
            ("prerelease", json!(true)),
            ("assets", json!([])),
            ("tag_name", json!("v0.1.1")),
            ("published_at", Value::Null),
            (
                "html_url",
                json!("https://github.com/other/NemoClaw/releases/tag/v0.1.0"),
            ),
            (
                "url",
                json!("https://api.github.com/repos/other/NemoClaw/releases/123"),
            ),
        ] {
            let mut metadata = metadata.clone();
            metadata[field] = replacement;
            assert!(
                verify_public_release(
                    &release,
                    &serde_json::to_vec(&metadata).unwrap(),
                    &receipt(&inventory, &mapping),
                    &inventory,
                    &mapping
                )
                .is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn unsafe_asset_names_cannot_be_used_as_download_patterns() {
        let (release, mut metadata, inventory, mapping) = saved_release();
        let mut mapping: Value = serde_json::from_slice(&mapping).unwrap();
        mapping[0]["asset"] = json!("../private.spdx.json");
        let mapping = serde_json::to_vec(&mapping).unwrap();
        metadata["assets"][1]["digest"] =
            json!(format!("sha256:{}", crate::hex(&Sha256::digest(&mapping))));
        assert!(
            verify_public_release(
                &release,
                &serde_json::to_vec(&metadata).unwrap(),
                &receipt(&inventory, &mapping),
                &inventory,
                &mapping
            )
            .is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn workflow_denies_private_unknown_and_substituted_package_visibility() {
        use std::{fs, os::unix::fs::PermissionsExt, process::Command};
        let workflow: Value = serde_saphyr::from_str(include_str!(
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
        let (_, _, inventory, _) = saved_release();
        fs::write(root.path().join("sboms/inventory.json"), inventory).unwrap();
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
            assert_eq!(
                output.status.success(),
                expected,
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }
}
