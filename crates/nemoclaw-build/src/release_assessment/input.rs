// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Verify saved release subjects and snapshot their SBOM bytes before scanning.
use super::{AssessmentError, Subject};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::Path,
};

// Each vLLM platform's SPDX document is about 65 MB.
const FILE_LIMIT: u64 = 256 << 20;
const TOTAL_SBOM_LIMIT: usize = 1 << 30;

fn field<'a>(value: &'a Value, name: &str) -> Result<&'a str, String> {
    value[name]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("missing or empty {name}"))
}

fn hex_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn image_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(hex_hash)
}

fn read(path: &Path) -> Result<Vec<u8>, String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "assessment input is unavailable")?;
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || metadata.len() == 0
        || metadata.len() > FILE_LIMIT
    {
        return Err(
            "assessment input must be a nonempty regular file within the size limit".into(),
        );
    }
    let file = fs::File::open(path).map_err(|_| "assessment input could not be opened")?;
    let mut bytes = Vec::new();
    file.take(FILE_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "assessment input could not be read")?;
    if bytes.is_empty() || bytes.len() as u64 > FILE_LIMIT {
        return Err("assessment input is empty or exceeds its size limit".into());
    }
    Ok(bytes)
}

fn json(path: &Path) -> Result<Value, String> {
    serde_json::from_slice(&read(path)?).map_err(|_| "assessment input is not valid JSON".into())
}

fn asset_name(value: &str) -> bool {
    value != "."
        && value != ".."
        && value.ends_with(".spdx.json")
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

fn validate_spdx(bytes: &[u8]) -> Result<(), String> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| "SBOM is not valid JSON")?;
    if value["spdxVersion"] != "SPDX-2.3" || value["SPDXID"] != "SPDXRef-DOCUMENT" {
        return Err("SBOM is not an SPDX 2.3 document".into());
    }
    let packages = value["packages"]
        .as_array()
        .filter(|p| !p.is_empty())
        .ok_or("SBOM contains no packages")?;
    let has_identifiable = packages.iter().any(|pkg| {
        pkg["externalRefs"].as_array().is_some_and(|refs| {
            refs.iter().any(|r| {
                let kind = r["referenceType"].as_str();
                let loc = r["referenceLocator"].as_str().unwrap_or_default();
                (kind == Some("purl") && loc.starts_with("pkg:") && !loc.starts_with("pkg:oci/"))
                    || (kind == Some("cpe23Type") && loc.starts_with("cpe:2.3:"))
                    || (kind == Some("cpe22Type") && loc.starts_with("cpe:/"))
            })
        })
    });
    if !has_identifiable {
        return Err("SBOM contains no identifiable software packages".into());
    }
    Ok(())
}

pub(crate) fn auxiliary_attestation(manifest: &Value) -> bool {
    manifest["annotations"]["vnd.docker.reference.type"] == "attestation-manifest"
        && manifest["platform"]["os"] == "unknown"
        && manifest["platform"]["architecture"] == "unknown"
}

pub(super) fn expected_subjects(
    inventory: &Value,
) -> Result<BTreeMap<(String, String), String>, String> {
    let images = inventory
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or("empty image inventory")?;
    let mut names = BTreeSet::new();
    let mut repositories = BTreeSet::new();
    let mut expected = BTreeMap::new();
    for image in images {
        let name = field(image, "name")?;
        let repository = field(image, "repository")?;
        if !name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
            || !names.insert(name)
            || !repositories.insert(repository)
            || repository.contains(['@', '?', '#'])
            || repository.contains("://")
            || repository.chars().any(char::is_whitespace)
            || repository
                .split('/')
                .any(|v| v.is_empty() || matches!(v, "." | ".."))
            || !repository.contains('/')
        {
            return Err("image inventory contains an invalid or duplicate image identity".into());
        }
        let manifests = image["manifests"]["manifests"]
            .as_array()
            .ok_or("missing image manifests")?;
        let mut platforms = BTreeSet::new();
        let mut digests = BTreeSet::new();
        for manifest in manifests {
            let digest = field(manifest, "digest")?;
            if !image_digest(digest) {
                return Err("invalid platform digest".into());
            }
            let os = field(&manifest["platform"], "os")?;
            let arch = field(&manifest["platform"], "architecture")?;
            if auxiliary_attestation(manifest) {
                continue;
            }
            if os != "linux"
                || !matches!(arch, "amd64" | "arm64")
                || !platforms.insert(arch)
                || !digests.insert(digest)
                || manifest["annotations"]["vnd.docker.reference.type"] == "attestation-manifest"
            {
                return Err("unsupported, ambiguous or duplicate executable platform".into());
            }
            expected.insert(
                (format!("{repository}@{digest}"), format!("linux/{arch}")),
                name.into(),
            );
        }
        if platforms != BTreeSet::from(["amd64", "arm64"]) {
            return Err("image inventory requires linux/amd64 and linux/arm64".into());
        }
    }
    Ok(expected)
}

pub fn load(
    inventory: &Path,
    mapping: &Path,
    sbom_directory: &Path,
) -> Result<Vec<Subject>, AssessmentError> {
    load_checked(inventory, mapping, sbom_directory)
        .map_err(|reason| AssessmentError::Input { reason })
}

fn load_checked(
    inventory: &Path,
    mapping: &Path,
    sbom_directory: &Path,
) -> Result<Vec<Subject>, String> {
    let expected = expected_subjects(&json(inventory)?)?;
    let mapping = json(mapping)?;
    let entries = mapping
        .as_array()
        .filter(|v| v.len() == expected.len())
        .ok_or("SBOM coverage does not match the expected inventory")?;
    let mut seen = BTreeSet::new();
    let mut assets = BTreeSet::new();
    let mut total = 0usize;
    let mut subjects = Vec::new();
    for entry in entries {
        let reference = field(entry, "reference")?;
        let platform = field(entry, "platform")?;
        let key = (reference.to_owned(), platform.to_owned());
        let name = expected
            .get(&key)
            .ok_or("SBOM names an unexpected subject")?;
        if !seen.insert(key) {
            return Err("SBOM mapping duplicates or substitutes an expected subject".into());
        }
        let asset = field(entry, "asset")?;
        let sha256 = field(entry, "sha256")?;
        if !asset_name(asset) || !assets.insert(asset) || !hex_hash(sha256) {
            return Err("invalid or duplicate SBOM asset or checksum".into());
        }
        let sbom = read(&sbom_directory.join(asset))?;
        total = total
            .checked_add(sbom.len())
            .ok_or("SBOM input exceeds its size limit")?;
        if total > TOTAL_SBOM_LIMIT {
            return Err("combined SBOM input exceeds its size limit".into());
        }
        if crate::hex(&Sha256::digest(&sbom)) != sha256 {
            return Err("SBOM checksum differs from its mapping".into());
        }
        validate_spdx(&sbom)?;
        subjects.push(Subject {
            name: name.clone(),
            reference: reference.into(),
            platform: platform.into(),
            sha256: sha256.into(),
            asset: asset.into(),
            sbom,
        });
    }
    Ok(subjects)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_spdx() -> Vec<u8> {
        serde_json::to_vec(&json!({
            "spdxVersion": "SPDX-2.3",
            "SPDXID": "SPDXRef-DOCUMENT",
            "packages": [{
                "SPDXID": "SPDXRef-1",
                "name": "openssl",
                "versionInfo": "3.0.13",
                "externalRefs": [{
                    "referenceType": "purl",
                    "referenceLocator": "pkg:deb/debian/openssl@3.0.13"
                }]
            }]
        }))
        .unwrap()
    }

    fn write_fixture(root: &Path, sbom: &[u8]) -> (std::path::PathBuf, std::path::PathBuf) {
        let amd64 = format!("sha256:{}", "a".repeat(64));
        let arm64 = format!("sha256:{}", "b".repeat(64));
        let repo = "ghcr.io/nvidia/nemoclaw/v1/hermes";
        let inv = root.join("inventory.json");
        let map = root.join("sboms.json");
        fs::write(
            &inv,
            serde_json::to_vec(&json!([{
                "name": "hermes",
                "repository": repo,
                "manifests": {"manifests": [
                    {"digest": amd64, "platform": {"os": "linux", "architecture": "amd64"}},
                    {"digest": arm64, "platform": {"os": "linux", "architecture": "arm64"}},
                    {"digest": format!("sha256:{}", "c".repeat(64)),
                     "platform": {"os": "unknown", "architecture": "unknown"},
                     "annotations": {"vnd.docker.reference.type": "attestation-manifest"}}
                ]}
            }]))
            .unwrap(),
        )
        .unwrap();
        let sha = crate::hex(&Sha256::digest(sbom));
        fs::write(root.join("hermes-amd64.spdx.json"), sbom).unwrap();
        fs::write(root.join("hermes-arm64.spdx.json"), sbom).unwrap();
        fs::write(
            &map,
            serde_json::to_vec(&json!([
                {"reference": format!("{repo}@{amd64}"), "platform": "linux/amd64", "asset": "hermes-amd64.spdx.json", "sha256": sha},
                {"reference": format!("{repo}@{arm64}"), "platform": "linux/arm64", "asset": "hermes-arm64.spdx.json", "sha256": sha}
            ]))
            .unwrap(),
        )
        .unwrap();
        (inv, map)
    }

    #[test]
    fn loads_both_platforms_and_skips_attestation_manifests() {
        let root = tempfile::tempdir().unwrap();
        let (inv, map) = write_fixture(root.path(), &sample_spdx());
        let subjects = load(&inv, &map, root.path()).unwrap();
        assert_eq!(subjects.len(), 2);
    }

    #[test]
    fn rejects_checksum_mismatch_path_traversal_and_empty_spdx() {
        let root = tempfile::tempdir().unwrap();
        let (inv, map) = write_fixture(root.path(), &sample_spdx());
        fs::write(root.path().join("hermes-amd64.spdx.json"), b"tampered").unwrap();
        assert!(load(&inv, &map, root.path()).is_err());

        let (inv, map) = write_fixture(
            root.path(),
            br#"{"spdxVersion":"SPDX-2.3","SPDXID":"SPDXRef-DOCUMENT","packages":[]}"#,
        );
        assert!(load(&inv, &map, root.path()).is_err());

        assert!(!asset_name("../escape.spdx.json"));
        assert!(!asset_name("/abs.spdx.json"));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_sbom_assets() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let sbom = sample_spdx();
        let (inv, map) = write_fixture(root.path(), &sbom);
        let real = root.path().join("real.spdx.json");
        fs::write(&real, &sbom).unwrap();
        fs::remove_file(root.path().join("hermes-amd64.spdx.json")).unwrap();
        symlink(&real, root.path().join("hermes-amd64.spdx.json")).unwrap();
        assert!(load(&inv, &map, root.path()).is_err());
    }
}
