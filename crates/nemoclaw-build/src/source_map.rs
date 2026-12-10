// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Generate and verify release source-delivery maps and supervisor linker evidence.

use crate::release_assessment::release::{RELEASE_RUNTIMES, hex};
use flate2::read::GzDecoder;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
};

pub struct GenerateInputs<'a> {
    pub inventory: &'a Path,
    pub sboms: &'a Path,
    pub sbom_directory: &'a Path,
    pub version_pins: &'a Path,
    pub versions: &'a Path,
    pub references: &'a Path,
    pub root: &'a Path,
    pub supervisor_evidence: Option<&'a Path>,
    pub previous: Option<&'a Path>,
    pub tag: &'a str,
}

pub struct CheckInputs<'a> {
    pub source_map: &'a Path,
    pub inventory: &'a Path,
    pub sboms: &'a Path,
    pub require_supervisor_evidence: bool,
    pub strict: bool,
}

pub struct SupervisorInputs {
    pub executable: PathBuf,
    pub evidence: PathBuf,
    pub lockfile: PathBuf,
    pub linker_map: PathBuf,
    pub crate_name: Option<String>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    crate::hex(&Sha256::digest(bytes))
}

fn read_json(path: &Path) -> Result<Value, String> {
    let bytes = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            )
        {
            out.push(((hi << 4) | lo) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Extract `(distro, source_pkg, source_version)` from a Syft `pkg:deb/...` PURL.
fn parse_deb_source(purl: &str) -> Option<(String, String, String)> {
    let rest = purl.strip_prefix("pkg:deb/")?;
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (distro, name_ver) = path.split_once('/')?;
    let (name, ver) = name_ver.split_once('@')?;
    let name = percent_decode(name);
    let ver = percent_decode(ver);
    let upstream = query
        .split('&')
        .find_map(|pair| pair.strip_prefix("upstream="))
        .map(percent_decode);
    let (src_name, src_ver) = match upstream {
        Some(up) if !up.is_empty() => match up.split_once('@') {
            Some((n, v)) => (n.to_owned(), v.to_owned()),
            None => (up, ver),
        },
        _ => (name, ver),
    };
    Some((distro.to_owned(), src_name, src_ver))
}

fn dockerfile_base(root: &Path, image: &str) -> String {
    if image == "ollama-proxy" {
        return "scratch".into();
    }
    let path = if RELEASE_RUNTIMES.contains(&image) {
        root.join("image").join(image).join("Dockerfile")
    } else {
        root.join("image/fabric/Dockerfile")
    };
    let Ok(text) = fs::read_to_string(&path) else {
        return "unknown".into();
    };
    if !RELEASE_RUNTIMES.contains(&image) {
        for line in text.lines() {
            if let Some(val) = line.trim().strip_prefix("ARG PYTHON_IMAGE=") {
                return val.trim().to_owned();
            }
        }
    }
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("FROM ") {
            let target = rest.split_whitespace().next().unwrap_or("");
            if target.contains("@sha256:") && !target.starts_with("rust:") {
                return target.to_owned();
            }
        }
    }
    "unknown".into()
}

fn base_repo_prefix(reference: &str) -> &str {
    let without_digest = reference.split('@').next().unwrap_or(reference);
    without_digest.split(':').next().unwrap_or(without_digest)
}

fn load_supervisor_evidence(dir: &Path) -> Result<BTreeMap<String, Value>, String> {
    let mut records = BTreeMap::new();
    let entries = fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    for entry in entries {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let doc = read_json(&path)?;
        if let Some(platform) = doc["platform"].as_str() {
            records.insert(platform.to_owned(), doc);
        }
    }
    Ok(records)
}

pub fn generate(inputs: &GenerateInputs<'_>) -> Result<(String, String), String> {
    let inventory = read_json(inputs.inventory)?;
    let sboms = read_json(inputs.sboms)?;
    let version_pins = read_json(inputs.version_pins)?;
    let versions = read_json(inputs.versions)?;
    let refs = read_json(inputs.references)?;

    let seeded_from = refs["seeded_from_release"].as_str().unwrap_or("v0.1.0");
    let seed_bases = refs["bases"].as_object().cloned().unwrap_or_default();
    let seed_os = refs["os_sources"].as_object().cloned().unwrap_or_default();
    let relinking = refs["relinking_materials"]
        .as_object()
        .cloned()
        .unwrap_or_default();

    let sbom_index: BTreeMap<(String, String), &Value> = sboms
        .as_array()
        .ok_or("sboms.json must be an array")?
        .iter()
        .filter_map(|entry| {
            let reference = entry["reference"].as_str()?.to_owned();
            let platform = entry["platform"].as_str()?.to_owned();
            Some(((reference, platform), entry))
        })
        .collect();

    let supervisor_by_platform = match inputs.supervisor_evidence {
        Some(dir) if dir.exists() => load_supervisor_evidence(dir)?,
        _ => BTreeMap::new(),
    };

    let mut platforms_out = Vec::new();
    let mut os_entries: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    let mut os_images: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut os_platforms: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut non_os: BTreeMap<String, (Value, BTreeSet<String>, BTreeSet<String>)> = BTreeMap::new();
    let mut missing_bases: BTreeSet<String> = BTreeSet::new();
    let mut stale_refs: BTreeMap<String, Value> = BTreeMap::new();
    let mut missing_supervisor = Vec::new();

    for img in inventory
        .as_array()
        .ok_or("inventory.json must be an array")?
    {
        let name = img["name"].as_str().ok_or("inventory entry missing name")?;
        let repo = img["repository"]
            .as_str()
            .ok_or("inventory entry missing repository")?;
        let index_digest = img["index_digest"]
            .as_str()
            .ok_or("inventory entry missing index_digest")?;
        let base_ref = dockerfile_base(inputs.root, name);

        let base_info = if let Some(seed_entry) = seed_bases.get(&base_ref) {
            let mut obj = seed_entry.as_object().cloned().unwrap_or_default();
            obj.insert("reference".into(), json!(base_ref));
            if obj.get("status").and_then(Value::as_str) == Some("verified") {
                obj.insert("reused_from".into(), json!(seeded_from));
            }
            Value::Object(obj)
        } else {
            missing_bases.insert(base_ref.clone());
            let prefix = base_repo_prefix(&base_ref);
            for seed_key in seed_bases.keys() {
                if base_repo_prefix(seed_key) == prefix && seed_key != &base_ref {
                    stale_refs.insert(
                        format!("base:{seed_key}"),
                        json!({"kind": "base_image", "key": seed_key, "replaced_by": base_ref}),
                    );
                }
            }
            json!({
                "reference": base_ref,
                "status": "missing",
                "verification_limit": "Base image digest not yet verified in image/source-references.json"
            })
        };

        let source_root = refs["delivery"]["in_image_source_roots"][name]
            .as_str()
            .or_else(|| refs["delivery"]["in_image_source_root_default"].as_str())
            .unwrap_or("/opt/nemoclaw/source");
        let mut materials = Vec::new();
        if !RELEASE_RUNTIMES.contains(&name)
            && name != "ollama-proxy"
            && let Some(arr) = relinking.get("fabric_agents").and_then(Value::as_array)
        {
            materials.extend(arr.iter().cloned());
        }
        if let Some(arr) = relinking.get(name).and_then(Value::as_array) {
            materials.extend(arr.iter().cloned());
        }
        let image_sources_key = if RELEASE_RUNTIMES.contains(&name) {
            name
        } else if name == "ollama-proxy" {
            ""
        } else {
            "fabric"
        };
        let pinned_sources = if image_sources_key.is_empty() {
            json!({})
        } else {
            versions["imageSources"][image_sources_key].clone()
        };

        let manifests = img["manifests"]["manifests"]
            .as_array()
            .ok_or_else(|| format!("{name}: missing platform manifests"))?;
        for m in manifests {
            if m["platform"]["os"].as_str() != Some("linux")
                || m["annotations"]["vnd.docker.reference.type"] == "attestation-manifest"
            {
                continue;
            }
            let arch = m["platform"]["architecture"]
                .as_str()
                .ok_or_else(|| format!("{name}: missing platform architecture"))?;
            let manifest_digest = m["digest"]
                .as_str()
                .ok_or_else(|| format!("{name}: missing manifest digest"))?;
            let platform = format!("linux/{arch}");
            let reference = format!("{repo}@{manifest_digest}");
            let sbom_meta = sbom_index
                .get(&(reference.clone(), platform.clone()))
                .ok_or_else(|| format!("sboms.json missing entry for {reference} ({platform})"))?;
            let asset = sbom_meta["asset"]
                .as_str()
                .ok_or("sboms.json entry missing asset")?;
            let expected_sha = sbom_meta["sha256"]
                .as_str()
                .ok_or("sboms.json entry missing sha256")?;
            let sbom_path = inputs.sbom_directory.join(asset);
            let sbom_bytes =
                fs::read(&sbom_path).map_err(|e| format!("{}: {e}", sbom_path.display()))?;
            let actual_sha = sha256_hex(&sbom_bytes);
            if actual_sha != expected_sha {
                return Err(format!(
                    "SBOM SHA-256 mismatch for {asset}: expected {expected_sha}, got {actual_sha}"
                ));
            }
            let spdx: Value =
                serde_json::from_slice(&sbom_bytes).map_err(|e| format!("{asset}: {e}"))?;

            let mut plat_os_keys = BTreeSet::new();
            let mut plat_non_os = 0usize;
            for pkg in spdx["packages"].as_array().into_iter().flatten() {
                if pkg["primaryPackagePurpose"].as_str() == Some("CONTAINER") {
                    continue;
                }
                let purl = pkg["externalRefs"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|r| r["referenceType"].as_str() == Some("purl"))
                    .and_then(|r| r["referenceLocator"].as_str());
                if let Some(p) = purl
                    && p.starts_with("pkg:deb/")
                {
                    if let Some((distro, src, ver)) = parse_deb_source(p) {
                        let key = format!("{distro}/{src}@{ver}");
                        plat_os_keys.insert(key.clone());
                        os_images
                            .entry(key.clone())
                            .or_default()
                            .insert(name.into());
                        os_platforms
                            .entry(key.clone())
                            .or_default()
                            .insert(platform.clone());
                        os_entries.entry(key.clone()).or_insert_with(|| {
                            if let Some(seed_val) = seed_os.get(&key) {
                                let mut obj = seed_val.as_object().cloned().unwrap_or_default();
                                if obj.get("status").and_then(Value::as_str) == Some("verified") {
                                    obj.insert("reused_from".into(), json!(seeded_from));
                                }
                                obj
                            } else {
                                let pkg_prefix = format!("{distro}/{src}@");
                                for seed_key in seed_os.keys() {
                                    if seed_key.starts_with(&pkg_prefix) && seed_key != &key {
                                        stale_refs.insert(
                                            format!("os:{seed_key}"),
                                            json!({"kind": "os_source", "key": seed_key, "replaced_by": key}),
                                        );
                                    }
                                }
                                let mut obj = Map::new();
                                obj.insert("status".into(), json!("missing"));
                                obj.insert(
                                    "verification_limit".into(),
                                    json!("OS source version not in image/source-references.json"),
                                );
                                obj
                            }
                        });
                    }
                    continue;
                }
                plat_non_os += 1;
                let pkg_name = pkg["name"].as_str().unwrap_or("unknown");
                let pkg_ver = pkg["versionInfo"].as_str().unwrap_or("");
                let comp_key = purl
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("{pkg_name}@{pkg_ver}"));
                let ecosystem = purl
                    .and_then(|p| p.strip_prefix("pkg:"))
                    .and_then(|p| p.split('/').next())
                    .unwrap_or("other");
                let entry = non_os.entry(comp_key).or_insert_with(|| {
                    (
                        json!({
                            "name": pkg_name,
                            "version": pkg_ver,
                            "ecosystem": ecosystem,
                            "purl": purl,
                            "license_declared": pkg["licenseDeclared"].as_str().unwrap_or("NOASSERTION"),
                            "download_location": pkg["downloadLocation"].as_str().unwrap_or("NOASSERTION"),
                        }),
                        BTreeSet::new(),
                        BTreeSet::new(),
                    )
                });
                entry.1.insert(name.into());
                entry.2.insert(platform.clone());
            }

            let mut verified = 0usize;
            let mut supplier_gaps = Vec::new();
            let mut missing = Vec::new();
            for key in &plat_os_keys {
                match os_entries[key].get("status").and_then(Value::as_str) {
                    Some("verified" | "disposition") => verified += 1,
                    Some("supplier_gap") => supplier_gaps.push(key.clone()),
                    _ => missing.push(key.clone()),
                }
            }

            let supervisor_evidence = if RELEASE_RUNTIMES.contains(&name) {
                if let Some(ev) = supervisor_by_platform.get(&platform) {
                    json!({
                        "status": "verified",
                        "asset": format!("supervisor-evidence-linux-{arch}.tar.gz"),
                        "executable": ev["executable"],
                        "executable_sha256": ev["executable_sha256"],
                        "source_archive": ev["source_archive"],
                        "source_archive_sha256": ev["source_archive_sha256"],
                        "lockfile": ev["lockfile"],
                        "lockfile_sha256": ev["lockfile_sha256"],
                        "linker_map": ev["linker_map"],
                        "linker_map_sha256": ev["linker_map_sha256"],
                    })
                } else {
                    missing_supervisor.push(format!("{name} ({platform})"));
                    json!({
                        "status": "missing",
                        "asset": format!("supervisor-evidence-linux-{arch}.tar.gz"),
                    })
                }
            } else {
                Value::Null
            };

            let mut plat_obj = json!({
                "image": name,
                "platform": platform,
                "repository": repo,
                "index_digest": index_digest,
                "manifest_digest": manifest_digest,
                "reference": reference,
                "spdx_asset": asset,
                "spdx_sha256": expected_sha,
                "base_image": base_info,
                "retained_source_root": source_root,
                "relinking_materials": materials,
                "pinned_sources": pinned_sources,
                "os_sources": {
                    "total": plat_os_keys.len(),
                    "verified_or_disposition": verified,
                    "supplier_gap_count": supplier_gaps.len(),
                    "missing_count": missing.len(),
                    "supplier_gaps": supplier_gaps,
                    "missing": missing,
                },
                "non_os_components_count": plat_non_os,
            });
            if !supervisor_evidence.is_null() {
                plat_obj["supervisor_evidence"] = supervisor_evidence;
            }
            platforms_out.push(plat_obj);
        }
    }

    let mut verified_os = 0usize;
    let mut reused_os = 0usize;
    let mut supplier_gap_os = 0usize;
    let mut disposition_os = 0usize;
    let mut missing_os = Vec::new();
    let mut final_os = Map::new();
    for (key, mut obj) in os_entries {
        obj.insert("affected_images".into(), json!(os_images[&key]));
        obj.insert("platforms".into(), json!(os_platforms[&key]));
        match obj.get("status").and_then(Value::as_str) {
            Some("verified") => {
                verified_os += 1;
                if obj.contains_key("reused_from") {
                    reused_os += 1;
                }
            }
            Some("supplier_gap") => supplier_gap_os += 1,
            Some("disposition") => disposition_os += 1,
            _ => missing_os.push(key.clone()),
        }
        final_os.insert(key, Value::Object(obj));
    }

    let non_os_list: Vec<Value> = non_os
        .into_iter()
        .map(|(_, (mut v, imgs, plats))| {
            v["affected_images"] = json!(imgs);
            v["platforms"] = json!(plats);
            v
        })
        .collect();

    let diff = if let Some(prev_path) = inputs.previous {
        let prev = read_json(prev_path)?;
        let prev_keys: BTreeSet<String> = prev["os_sources"]
            .as_object()
            .into_iter()
            .flat_map(|m| m.keys().cloned())
            .collect();
        let curr_keys: BTreeSet<String> = final_os.keys().cloned().collect();
        json!({
            "previous_release": prev["release"],
            "reused_os_sources": curr_keys.intersection(&prev_keys).count(),
            "added_or_changed_os_sources": curr_keys.difference(&prev_keys).cloned().collect::<Vec<_>>(),
            "removed_os_sources": prev_keys.difference(&curr_keys).cloned().collect::<Vec<_>>(),
        })
    } else {
        Value::Null
    };

    let mut delivery = refs["delivery"].clone();
    if let Some(tpl) = delivery["release_assets_url_template"].as_str() {
        delivery["release_assets_url"] = json!(tpl.replace("{tag}", inputs.tag));
    }

    let stale_list: Vec<Value> = stale_refs.into_values().collect();
    let doc = json!({
        "schema_version": 1,
        "release": inputs.tag,
        "seeded_from_release": seeded_from,
        "tracking_issue": refs["tracking_issue"],
        "delivery": delivery,
        "version_pins_components": version_pins["components"],
        "summary": {
            "platforms": platforms_out.len(),
            "os_sources_total": final_os.len(),
            "verified_os_sources": verified_os,
            "reused_os_sources": reused_os,
            "supplier_gaps": supplier_gap_os,
            "dispositions": disposition_os,
            "missing_os_sources": missing_os.len(),
            "missing_base_images": missing_bases.len(),
            "stale_references": stale_list.len(),
            "missing_supervisor_evidence": missing_supervisor.len(),
            "non_os_components": non_os_list.len(),
        },
        "diff": diff,
        "unresolved": {
            "missing_base_images": missing_bases,
            "missing_os_sources": missing_os,
            "missing_supervisor_evidence": missing_supervisor,
        },
        "stale_references": stale_list,
        "platforms": platforms_out,
        "os_sources": Value::Object(final_os),
        "non_os_components": non_os_list,
    });

    let summary_md = format!(
        "### Source-delivery map for `{}`\n\n\
         | Metric | Count |\n\
         |---|---:|\n\
         | Shipped platforms mapped | {} |\n\
         | Verified OS source sets (reused from `{}`) | {} ({}) |\n\
         | Documented supplier gaps | {} |\n\
         | Documented dispositions | {} |\n\
         | Missing/unverified OS source sets | {} |\n\
         | Missing/unverified base image digests | {} |\n\
         | Stale seed references detected | {} |\n\
         | Missing supervisor evidence records | {} |\n\
         | Non-OS SPDX component identities | {} |\n",
        inputs.tag,
        doc["summary"]["platforms"],
        seeded_from,
        verified_os,
        reused_os,
        supplier_gap_os,
        disposition_os,
        doc["summary"]["missing_os_sources"],
        doc["summary"]["missing_base_images"],
        doc["summary"]["stale_references"],
        doc["summary"]["missing_supervisor_evidence"],
        doc["summary"]["non_os_components"],
    );

    let json_text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    Ok((format!("{json_text}\n"), summary_md))
}

pub fn check(inputs: &CheckInputs<'_>) -> Result<String, String> {
    let map = read_json(inputs.source_map)?;
    let inventory = read_json(inputs.inventory)?;
    let sboms = read_json(inputs.sboms)?;

    if map["delivery"]["retention"]
        .as_str()
        .is_none_or(|s| s.trim().is_empty())
    {
        return Err("source-map.json is missing delivery.retention".into());
    }
    if map["delivery"]["release_assets_url"]
        .as_str()
        .is_none_or(|s| !s.starts_with("https://"))
    {
        return Err("source-map.json is missing delivery.release_assets_url".into());
    }

    let mapped: BTreeMap<(String, String), &Value> = map["platforms"]
        .as_array()
        .ok_or("source-map.json missing platforms array")?
        .iter()
        .filter_map(|p| {
            Some((
                (
                    p["reference"].as_str()?.to_owned(),
                    p["platform"].as_str()?.to_owned(),
                ),
                p,
            ))
        })
        .collect();

    let sbom_sha: BTreeMap<(String, String), &str> = sboms
        .as_array()
        .ok_or("sboms.json must be an array")?
        .iter()
        .filter_map(|e| {
            Some((
                (
                    e["reference"].as_str()?.to_owned(),
                    e["platform"].as_str()?.to_owned(),
                ),
                e["sha256"].as_str()?,
            ))
        })
        .collect();

    let mut checked = 0usize;
    for img in inventory
        .as_array()
        .ok_or("inventory.json must be an array")?
    {
        let name = img["name"].as_str().ok_or("inventory entry missing name")?;
        let repo = img["repository"]
            .as_str()
            .ok_or("inventory entry missing repository")?;
        for m in img["manifests"]["manifests"]
            .as_array()
            .ok_or("inventory missing manifests")?
        {
            if m["platform"]["os"].as_str() != Some("linux")
                || m["annotations"]["vnd.docker.reference.type"] == "attestation-manifest"
            {
                continue;
            }
            let arch = m["platform"]["architecture"]
                .as_str()
                .ok_or("manifest missing architecture")?;
            let digest = m["digest"].as_str().ok_or("manifest missing digest")?;
            let platform = format!("linux/{arch}");
            let reference = format!("{repo}@{digest}");
            let key = (reference.clone(), platform.clone());
            let entry = mapped.get(&key).ok_or_else(|| {
                format!("source-map.json is missing platform {reference} ({platform})")
            })?;
            if sbom_sha.get(&key).copied() != entry["spdx_sha256"].as_str() {
                return Err(format!(
                    "source-map.json SPDX checksum mismatch for {reference}"
                ));
            }
            if inputs.require_supervisor_evidence && RELEASE_RUNTIMES.contains(&name) {
                let sup = &entry["supervisor_evidence"];
                if sup["status"].as_str() != Some("verified")
                    || !sup["executable_sha256"]
                        .as_str()
                        .is_some_and(|s| hex(s, 64))
                    || !sup["linker_map_sha256"]
                        .as_str()
                        .is_some_and(|s| hex(s, 64))
                {
                    return Err(format!(
                        "missing or incomplete supervisor evidence for {name} ({platform})"
                    ));
                }
            }
            checked += 1;
        }
    }

    if inputs.strict {
        let missing_os = map["summary"]["missing_os_sources"].as_u64().unwrap_or(0);
        let missing_bases = map["summary"]["missing_base_images"].as_u64().unwrap_or(0);
        if missing_os > 0 || missing_bases > 0 {
            return Err(format!(
                "source-map.json has unresolved missing entries: {missing_bases} base image(s), {missing_os} OS source set(s)"
            ));
        }
    }

    Ok(format!(
        "verified {checked} platform digest(s) in source-map.json (missing_bases={}, missing_os={}, supplier_gaps={})",
        map["summary"]["missing_base_images"],
        map["summary"]["missing_os_sources"],
        map["summary"]["supplier_gaps"],
    ))
}

struct LockPackage {
    name: String,
    version: String,
    source: String,
    checksum: Option<String>,
}

fn parse_cargo_lock(text: &str) -> Vec<LockPackage> {
    let mut out = Vec::new();
    let mut name = None;
    let mut version = None;
    let mut source = None;
    let mut checksum = None;
    let flush = |out: &mut Vec<LockPackage>,
                 name: &mut Option<String>,
                 version: &mut Option<String>,
                 source: &mut Option<String>,
                 checksum: &mut Option<String>| {
        if let (Some(n), Some(v), Some(s)) = (name.take(), version.take(), source.take()) {
            out.push(LockPackage {
                name: n,
                version: v,
                source: s,
                checksum: checksum.take(),
            });
        } else {
            *name = None;
            *version = None;
            *source = None;
            *checksum = None;
        }
    };
    for raw in text.lines() {
        let line = raw.trim();
        if line == "[[package]]" {
            flush(
                &mut out,
                &mut name,
                &mut version,
                &mut source,
                &mut checksum,
            );
            continue;
        }
        let strip_q = |s: &str| s.trim().trim_matches('"').to_owned();
        if let Some(v) = line.strip_prefix("name = ") {
            name = Some(strip_q(v));
        } else if let Some(v) = line.strip_prefix("version = ") {
            version = Some(strip_q(v));
        } else if let Some(v) = line.strip_prefix("source = ") {
            source = Some(strip_q(v));
        } else if let Some(v) = line.strip_prefix("checksum = ") {
            checksum = Some(strip_q(v));
        }
    }
    flush(
        &mut out,
        &mut name,
        &mut version,
        &mut source,
        &mut checksum,
    );
    out
}

/// Extract linked `lib<ident>-<hex>.rlib(<object>)` records outside `/rustlib/`.
fn linked_rlibs(map_text: &str) -> BTreeMap<String, (String, String)> {
    let mut found = BTreeMap::new();
    for line in map_text.lines() {
        if line.contains("/rustlib/") || line.trim_start().starts_with("LOAD ") {
            continue;
        }
        let Some(rlib_end) = line.find(".rlib(") else {
            continue;
        };
        let prefix = &line[..rlib_end];
        let Some(lib_start) = prefix
            .rfind("/lib")
            .map(|i| i + 1)
            .or_else(|| prefix.starts_with("lib").then_some(0))
        else {
            continue;
        };
        let stem = &prefix[lib_start + 3..];
        let Some((ident, hash)) = stem.rsplit_once('-') else {
            continue;
        };
        if ident.is_empty() || hash.len() < 8 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let after = &line[rlib_end + 6..];
        let Some(obj_end) = after.find(')') else {
            continue;
        };
        let obj = &after[..obj_end];
        if obj.is_empty() {
            continue;
        }
        let rlib = format!("lib{stem}.rlib");
        found
            .entry(ident.replace('_', "-"))
            .or_insert_with(|| (rlib, obj.to_owned()));
    }
    found
}

pub fn verify_supervisor(inputs: &SupervisorInputs) -> Result<String, String> {
    let evidence = read_json(&inputs.evidence)?;
    let exe_bytes = fs::read(&inputs.executable)
        .map_err(|e| format!("{}: {e}", inputs.executable.display()))?;
    let expected_exe = evidence["executable_sha256"]
        .as_str()
        .filter(|s| hex(s, 64))
        .ok_or("supervisor-evidence.json missing valid executable_sha256")?;
    let actual_exe = sha256_hex(&exe_bytes);
    if actual_exe != expected_exe {
        return Err(format!(
            "supervisor executable SHA-256 mismatch: expected {expected_exe}, got {actual_exe}"
        ));
    }

    let lock_bytes =
        fs::read(&inputs.lockfile).map_err(|e| format!("{}: {e}", inputs.lockfile.display()))?;
    let expected_lock = evidence["lockfile_sha256"]
        .as_str()
        .filter(|s| hex(s, 64))
        .ok_or("supervisor-evidence.json missing valid lockfile_sha256")?;
    let actual_lock = sha256_hex(&lock_bytes);
    if actual_lock != expected_lock {
        return Err(format!(
            "supervisor Cargo.lock SHA-256 mismatch: expected {expected_lock}, got {actual_lock}"
        ));
    }

    let raw_map = fs::read(&inputs.linker_map)
        .map_err(|e| format!("{}: {e}", inputs.linker_map.display()))?;
    let is_gz = raw_map.starts_with(&[0x1f, 0x8b]);
    let map_bytes = if is_gz {
        if let Some(expected_gz) = evidence["linker_map_gz_sha256"].as_str() {
            let actual_gz = sha256_hex(&raw_map);
            if actual_gz != expected_gz {
                return Err(format!(
                    "linker map gzip SHA-256 mismatch: expected {expected_gz}, got {actual_gz}"
                ));
            }
        }
        let mut decoder = GzDecoder::new(&raw_map[..]);
        let mut out = Vec::new();
        decoder
            .read_to_end(&mut out)
            .map_err(|e| format!("failed to decompress linker map: {e}"))?;
        out
    } else {
        raw_map
    };

    let expected_map = evidence["linker_map_sha256"]
        .as_str()
        .filter(|s| hex(s, 64))
        .ok_or("supervisor-evidence.json missing valid linker_map_sha256")?;
    let actual_map = sha256_hex(&map_bytes);
    if actual_map != expected_map {
        return Err(format!(
            "supervisor linker map SHA-256 mismatch: expected {expected_map}, got {actual_map}"
        ));
    }

    let lock_text = String::from_utf8(lock_bytes).map_err(|e| format!("Cargo.lock utf8: {e}"))?;
    let map_text = String::from_utf8_lossy(&map_bytes);
    let rlibs = linked_rlibs(&map_text);
    let pkgs = parse_cargo_lock(&lock_text);

    let mut matches: Vec<(&LockPackage, &(String, String))> = pkgs
        .iter()
        .filter_map(|pkg| {
            let norm = pkg.name.replace('_', "-");
            rlibs.get(&norm).map(|link| (pkg, link))
        })
        .collect();
    matches.sort_by(|a, b| a.0.name.cmp(&b.0.name));

    let chosen = match &inputs.crate_name {
        Some(wanted) => {
            let norm = wanted.replace('_', "-");
            matches
                .iter()
                .find(|(pkg, _)| pkg.name.replace('_', "-") == norm)
                .ok_or_else(|| {
                    format!(
                        "linked third-party crate {wanted:?} not found in linker map and Cargo.lock"
                    )
                })?
        }
        None => matches
            .first()
            .ok_or("no linked third-party crate from Cargo.lock found in linker map")?,
    };

    let report = json!({
        "platform": evidence["platform"],
        "executable_sha256": actual_exe,
        "source_archive_sha256": evidence["source_archive_sha256"],
        "lockfile_sha256": actual_lock,
        "linker_map_sha256": actual_map,
        "linked_third_party_crates_count": matches.len(),
        "traced_component": {
            "name": chosen.0.name,
            "version": chosen.0.version,
            "source": chosen.0.source,
            "checksum": chosen.0.checksum,
            "rlib": chosen.1.0,
            "object": chosen.1.1,
        }
    });
    serde_json::to_string_pretty(&report).map_err(|e| e.to_string())
}
