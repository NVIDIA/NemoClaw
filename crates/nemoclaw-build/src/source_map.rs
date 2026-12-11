// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Generate and verify release source-delivery maps and supervisor linker evidence.

use crate::release_assessment::release::{RELEASE_RUNTIMES, hex};
use clap::{Args, Subcommand};
use flate2::read::GzDecoder;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
};

#[derive(Subcommand)]
pub enum Command {
    /// Generate a versioned release source-delivery map from staged release inputs.
    Generate(Box<GenerateArgs>),
    /// Verify a staged source map against inventory.json and sboms.json.
    Check(CheckArgs),
    /// Verify an extracted runtime supervisor executable against its build record and linker map.
    VerifySupervisor(SupervisorArgs),
}

#[derive(Args)]
pub struct GenerateArgs {
    #[arg(long)]
    pub inventory: PathBuf,
    #[arg(long)]
    pub sboms: PathBuf,
    #[arg(long)]
    pub sbom_directory: PathBuf,
    #[arg(long)]
    pub version_pins: PathBuf,
    #[arg(long)]
    pub versions: PathBuf,
    #[arg(long)]
    pub references: PathBuf,
    #[arg(long, default_value = ".")]
    pub root: PathBuf,
    #[arg(long)]
    pub supervisor_evidence: Option<PathBuf>,
    #[arg(long)]
    pub previous: Option<PathBuf>,
    #[arg(long)]
    pub tag: String,
    #[arg(long)]
    pub output: Option<PathBuf>,
    #[arg(long)]
    pub summary_output: Option<PathBuf>,
}

#[derive(Args)]
pub struct CheckArgs {
    #[arg(long)]
    pub source_map: PathBuf,
    #[arg(long)]
    pub inventory: PathBuf,
    #[arg(long)]
    pub sboms: PathBuf,
    #[arg(long)]
    pub require_supervisor_evidence: bool,
    #[arg(long)]
    pub strict: bool,
}

#[derive(Args)]
pub struct SupervisorArgs {
    #[arg(long)]
    pub executable: PathBuf,
    #[arg(long)]
    pub evidence: PathBuf,
    #[arg(long)]
    pub lockfile: PathBuf,
    #[arg(long)]
    pub linker_map: PathBuf,
    #[arg(long)]
    pub crate_name: Option<String>,
}

#[derive(Deserialize)]
struct InvImage {
    name: String,
    repository: String,
    index_digest: String,
    manifests: InvManifests,
}
#[derive(Deserialize)]
struct InvManifests {
    manifests: Vec<InvPlatform>,
}
#[derive(Deserialize)]
struct InvPlatform {
    digest: String,
    platform: Option<PlatformDesc>,
    #[serde(default)]
    annotations: BTreeMap<String, String>,
}
#[derive(Deserialize)]
struct PlatformDesc {
    os: String,
    architecture: String,
}
#[derive(Deserialize)]
struct SbomEntry {
    platform: String,
    reference: String,
    asset: String,
    sha256: String,
}

pub fn run(cmd: &Command) -> Result<(), String> {
    match cmd {
        Command::Generate(args) => {
            let (json_text, summary_md) = generate(args)?;
            match &args.output {
                Some(p) => fs::write(p, &json_text).map_err(|e| format!("{}: {e}", p.display()))?,
                None => print!("{json_text}"),
            }
            if let Some(p) = &args.summary_output {
                fs::write(p, &summary_md).map_err(|e| format!("{}: {e}", p.display()))?;
            }
        }
        Command::Check(args) => println!("{}", check(args)?),
        Command::VerifySupervisor(args) => println!("{}", verify_supervisor(args)?),
    }
    Ok(())
}

fn sha256_hex(bytes: &[u8]) -> String {
    crate::hex(&Sha256::digest(bytes))
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<T, String> {
    let bytes = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))
}

fn decode_pct(s: &str) -> String {
    url::form_urlencoded::parse(format!("v={s}").as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or_else(|| s.to_owned())
}

fn parse_deb_source(purl: &str) -> Option<(String, String, String)> {
    let rest = purl.strip_prefix("pkg:deb/")?;
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (distro, nv) = path.split_once('/')?;
    let (name, ver) = nv.split_once('@')?;
    let (name, ver) = (decode_pct(name), decode_pct(ver));
    let upstream = url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == "upstream")
        .map(|(_, v)| v.into_owned());
    let (src, sver) = match upstream.as_deref() {
        Some(up) if !up.is_empty() => up
            .split_once('@')
            .map_or((up.to_owned(), ver), |(n, v)| (n.to_owned(), v.to_owned())),
        _ => (name, ver),
    };
    Some((distro.to_owned(), src, sver))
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
    if !RELEASE_RUNTIMES.contains(&image)
        && let Some(val) = text
            .lines()
            .find_map(|l| l.trim().strip_prefix("ARG PYTHON_IMAGE="))
    {
        return val.trim().to_owned();
    }
    text.lines()
        .filter_map(|l| l.trim().strip_prefix("FROM "))
        .filter_map(|r| r.split_whitespace().next())
        .find(|t| t.contains("@sha256:") && !t.starts_with("rust:"))
        .unwrap_or("unknown")
        .to_owned()
}

fn expand_seed_os(
    raw: &Value,
    seeded_from: &str,
    defaults: &Value,
    tracking: &Value,
) -> Map<String, Value> {
    if let Some(arr) = raw.as_array() {
        let mut obj = Map::new();
        let status = arr.first().and_then(Value::as_str).unwrap_or("missing");
        obj.insert("status".into(), json!(status));
        if status == "verified" {
            obj.insert("reused_from".into(), json!(seeded_from));
            obj.insert(
                "descriptor_url".into(),
                arr.get(1).cloned().unwrap_or(Value::Null),
            );
            obj.insert(
                "descriptor_sha256".into(),
                arr.get(2).cloned().unwrap_or(Value::Null),
            );
            obj.insert(
                "payload_files".into(),
                arr.get(3).cloned().unwrap_or(json!(0)),
            );
            obj.insert(
                "verification_limit".into(),
                defaults["verified_limit"].clone(),
            );
        } else {
            obj.insert(
                "evidence_group".into(),
                arr.get(1).cloned().unwrap_or(Value::Null),
            );
            obj.insert(
                "reported_boundary".into(),
                arr.get(2).cloned().unwrap_or(Value::Null),
            );
            obj.insert(
                "prior_investigation".into(),
                arr.get(3).cloned().unwrap_or(Value::Null),
            );
            obj.insert(
                "disposition".into(),
                defaults["supplier_disposition"].clone(),
            );
            obj.insert(
                "earlier_evidence_url".into(),
                defaults["earlier_evidence_url"].clone(),
            );
            obj.insert("tracking_issue".into(), tracking.clone());
        }
        return obj;
    }
    let mut obj = raw.as_object().cloned().unwrap_or_default();
    if obj.get("status").and_then(Value::as_str) == Some("verified") {
        obj.insert("reused_from".into(), json!(seeded_from));
    }
    obj
}

pub fn generate(args: &GenerateArgs) -> Result<(String, String), String> {
    let inventory: Vec<InvImage> = read_json(&args.inventory)?;
    let sboms: Vec<SbomEntry> = read_json(&args.sboms)?;
    let version_pins: Value = read_json(&args.version_pins)?;
    let versions: Value = read_json(&args.versions)?;
    let refs: Value = read_json(&args.references)?;

    let seeded_from = refs["seeded_from_release"].as_str().unwrap_or("v0.1.0");
    let seed_bases = refs["bases"].as_object().cloned().unwrap_or_default();
    let seed_os = refs["os_sources"].as_object().cloned().unwrap_or_default();
    let relinking = refs["relinking_materials"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    let sbom_index: BTreeMap<_, _> = sboms
        .iter()
        .map(|s| ((s.reference.as_str(), s.platform.as_str()), s))
        .collect();

    let mut sup_by_plat = BTreeMap::new();
    if let Some(dir) = &args.supervisor_evidence
        && dir.exists()
    {
        for entry in fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))? {
            let p = entry.map_err(|e| e.to_string())?.path();
            if p.extension().and_then(|e| e.to_str()) == Some("json") {
                let doc: Value = read_json(&p)?;
                if let Some(plat) = doc["platform"].as_str() {
                    sup_by_plat.insert(plat.to_owned(), doc);
                }
            }
        }
    }

    let mut platforms_out = Vec::new();
    let mut os_entries: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    let mut os_meta: BTreeMap<String, (BTreeSet<String>, BTreeSet<String>)> = BTreeMap::new();
    let mut non_os: BTreeMap<String, (Value, BTreeSet<String>, BTreeSet<String>)> = BTreeMap::new();
    let mut missing_bases = BTreeSet::new();
    let mut stale_refs = BTreeMap::new();
    let mut missing_sup = Vec::new();

    for img in &inventory {
        let name = img.name.as_str();
        let base_ref = dockerfile_base(&args.root, name);
        let base_info = if let Some(seed) = seed_bases.get(&base_ref) {
            let mut obj = seed.as_object().cloned().unwrap_or_default();
            obj.insert("reference".into(), json!(base_ref));
            if obj.get("status").and_then(Value::as_str) == Some("verified") {
                obj.insert("reused_from".into(), json!(seeded_from));
            }
            Value::Object(obj)
        } else {
            missing_bases.insert(base_ref.clone());
            let prefix = base_ref
                .split('@')
                .next()
                .unwrap_or(&base_ref)
                .split(':')
                .next()
                .unwrap_or(&base_ref);
            for k in seed_bases.keys() {
                let kp = k
                    .split('@')
                    .next()
                    .unwrap_or(k)
                    .split(':')
                    .next()
                    .unwrap_or(k);
                if kp == prefix && k != &base_ref {
                    stale_refs.insert(
                        format!("base:{k}"),
                        json!({"kind": "base_image", "key": k, "replaced_by": base_ref}),
                    );
                }
            }
            json!({"reference": base_ref, "status": "missing"})
        };

        let source_root = refs["delivery"]["in_image_source_roots"][name]
            .as_str()
            .or_else(|| refs["delivery"]["in_image_source_root_default"].as_str())
            .unwrap_or("/opt/nemoclaw/source");
        let mut materials = Vec::new();
        if !RELEASE_RUNTIMES.contains(&name) && name != "ollama-proxy" {
            materials.extend(
                relinking
                    .get("fabric_agents")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .cloned(),
            );
        }
        materials.extend(
            relinking
                .get(name)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .cloned(),
        );
        let src_key = if RELEASE_RUNTIMES.contains(&name) {
            name
        } else if name == "ollama-proxy" {
            ""
        } else {
            "fabric"
        };
        let pinned_sources = if src_key.is_empty() {
            json!({})
        } else {
            versions["imageSources"][src_key].clone()
        };

        for m in &img.manifests.manifests {
            let Some(p) = &m.platform else { continue };
            if p.os != "linux"
                || m.annotations
                    .get("vnd.docker.reference.type")
                    .map(String::as_str)
                    == Some("attestation-manifest")
            {
                continue;
            }
            let platform = format!("linux/{}", p.architecture);
            let reference = format!("{}@{}", img.repository, m.digest);
            let sbom = sbom_index
                .get(&(reference.as_str(), platform.as_str()))
                .ok_or_else(|| format!("sboms.json missing entry for {reference} ({platform})"))?;
            let sbom_bytes = fs::read(args.sbom_directory.join(&sbom.asset))
                .map_err(|e| format!("{}: {e}", sbom.asset))?;
            if sha256_hex(&sbom_bytes) != sbom.sha256 {
                return Err(format!("SBOM SHA-256 mismatch for {}", sbom.asset));
            }
            let spdx: Value =
                serde_json::from_slice(&sbom_bytes).map_err(|e| format!("{}: {e}", sbom.asset))?;

            let (mut plat_os, mut plat_non_os) = (BTreeSet::new(), 0usize);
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
                if let Some((d, s, v)) = purl.and_then(parse_deb_source) {
                    let key = format!("{d}/{s}@{v}");
                    plat_os.insert(key.clone());
                    let meta = os_meta.entry(key.clone()).or_default();
                    meta.0.insert(name.into());
                    meta.1.insert(platform.clone());
                    os_entries.entry(key.clone()).or_insert_with(|| {
                        if let Some(seed) = seed_os.get(&key) {
                            expand_seed_os(
                                seed,
                                seeded_from,
                                &refs["defaults"],
                                &refs["tracking_issue"],
                            )
                        } else {
                            let prefix = format!("{d}/{s}@");
                            for sk in seed_os
                                .keys()
                                .filter(|sk| sk.starts_with(&prefix) && *sk != &key)
                            {
                                stale_refs.insert(
                                    format!("os:{sk}"),
                                    json!({"kind": "os_source", "key": sk, "replaced_by": key}),
                                );
                            }
                            let mut obj = Map::new();
                            obj.insert("status".into(), json!("missing"));
                            obj
                        }
                    });
                    continue;
                }
                plat_non_os += 1;
                let (pn, pv) = (
                    pkg["name"].as_str().unwrap_or("unknown"),
                    pkg["versionInfo"].as_str().unwrap_or(""),
                );
                let ckey = purl
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("{pn}@{pv}"));
                let eco = purl
                    .and_then(|u| u.strip_prefix("pkg:"))
                    .and_then(|u| u.split('/').next())
                    .unwrap_or("other");
                let entry = non_os.entry(ckey).or_insert_with(|| (
                    json!({"name": pn, "version": pv, "ecosystem": eco, "purl": purl,
                           "license_declared": pkg["licenseDeclared"].as_str().unwrap_or("NOASSERTION"),
                           "download_location": pkg["downloadLocation"].as_str().unwrap_or("NOASSERTION")}),
                    BTreeSet::new(), BTreeSet::new(),
                ));
                entry.1.insert(name.into());
                entry.2.insert(platform.clone());
            }

            let (mut ok_cnt, mut gaps, mut miss) = (0usize, Vec::new(), Vec::new());
            for k in &plat_os {
                match os_entries[k].get("status").and_then(Value::as_str) {
                    Some("verified" | "disposition") => ok_cnt += 1,
                    Some("supplier_gap") => gaps.push(k.clone()),
                    _ => miss.push(k.clone()),
                }
            }
            let sup_ev = if RELEASE_RUNTIMES.contains(&name) {
                if let Some(ev) = sup_by_plat.get(&platform) {
                    json!({"status": "verified", "asset": format!("supervisor-evidence-linux-{}.tar.gz", p.architecture),
                           "executable": ev["executable"], "executable_sha256": ev["executable_sha256"],
                           "source_archive": ev["source_archive"], "source_archive_sha256": ev["source_archive_sha256"],
                           "lockfile": ev["lockfile"], "lockfile_sha256": ev["lockfile_sha256"],
                           "linker_map": ev["linker_map"], "linker_map_sha256": ev["linker_map_sha256"]})
                } else {
                    missing_sup.push(format!("{name} ({platform})"));
                    json!({"status": "missing", "asset": format!("supervisor-evidence-linux-{}.tar.gz", p.architecture)})
                }
            } else {
                Value::Null
            };

            let mut entry = json!({
                "image": name, "platform": platform, "repository": img.repository,
                "index_digest": img.index_digest, "manifest_digest": m.digest, "reference": reference,
                "spdx_asset": sbom.asset, "spdx_sha256": sbom.sha256, "base_image": base_info,
                "retained_source_root": source_root, "relinking_materials": materials, "pinned_sources": pinned_sources,
                "os_sources": {"total": plat_os.len(), "verified_or_disposition": ok_cnt, "supplier_gap_count": gaps.len(),
                               "missing_count": miss.len(), "supplier_gaps": gaps, "missing": miss},
                "non_os_components_count": plat_non_os,
            });
            if !sup_ev.is_null() {
                entry["supervisor_evidence"] = sup_ev;
            }
            platforms_out.push(entry);
        }
    }

    let (mut verified_os, mut reused_os, mut gap_os, mut disp_os, mut missing_os) =
        (0, 0, 0, 0, Vec::new());
    let mut final_os = Map::new();
    for (k, mut obj) in os_entries {
        obj.insert("affected_images".into(), json!(os_meta[&k].0));
        obj.insert("platforms".into(), json!(os_meta[&k].1));
        match obj.get("status").and_then(Value::as_str) {
            Some("verified") => {
                verified_os += 1;
                if obj.contains_key("reused_from") {
                    reused_os += 1;
                }
            }
            Some("supplier_gap") => gap_os += 1,
            Some("disposition") => disp_os += 1,
            _ => missing_os.push(k.clone()),
        }
        final_os.insert(k, Value::Object(obj));
    }

    let non_os_list: Vec<Value> = non_os
        .into_values()
        .map(|(mut v, imgs, plats)| {
            v["affected_images"] = json!(imgs);
            v["platforms"] = json!(plats);
            v
        })
        .collect();

    let diff = match &args.previous {
        Some(prev_path) => {
            let prev: Value = read_json(prev_path)?;
            let prev_k: BTreeSet<_> = prev["os_sources"]
                .as_object()
                .into_iter()
                .flat_map(|m| m.keys().cloned())
                .collect();
            let curr_k: BTreeSet<_> = final_os.keys().cloned().collect();
            json!({"previous_release": prev["release"],
                   "reused_os_sources": curr_k.intersection(&prev_k).count(),
                   "added_or_changed_os_sources": curr_k.difference(&prev_k).cloned().collect::<Vec<_>>(),
                   "removed_os_sources": prev_k.difference(&curr_k).cloned().collect::<Vec<_>>()})
        }
        None => Value::Null,
    };

    let mut delivery = refs["delivery"].clone();
    if let Some(tpl) = delivery["release_assets_url_template"].as_str() {
        delivery["release_assets_url"] = json!(tpl.replace("{tag}", &args.tag));
    }
    let stale_list: Vec<Value> = stale_refs.into_values().collect();
    let doc = json!({
        "schema_version": 1, "release": args.tag, "seeded_from_release": seeded_from,
        "tracking_issue": refs["tracking_issue"], "delivery": delivery,
        "version_pins_components": version_pins["components"],
        "summary": {
            "platforms": platforms_out.len(), "os_sources_total": final_os.len(),
            "verified_os_sources": verified_os, "reused_os_sources": reused_os,
            "supplier_gaps": gap_os, "dispositions": disp_os,
            "missing_os_sources": missing_os.len(), "missing_base_images": missing_bases.len(),
            "stale_references": stale_list.len(), "missing_supervisor_evidence": missing_sup.len(),
            "non_os_components": non_os_list.len(),
        },
        "diff": diff,
        "unresolved": {"missing_base_images": missing_bases, "missing_os_sources": missing_os, "missing_supervisor_evidence": missing_sup},
        "stale_references": stale_list, "platforms": platforms_out,
        "os_sources": Value::Object(final_os), "non_os_components": non_os_list,
    });
    let summary_md = format!(
        "### Source-delivery map for `{}`\n\n| Metric | Count |\n|---|---:|\n\
         | Shipped platforms mapped | {} |\n| Verified OS source sets (reused from `{}`) | {} ({}) |\n\
         | Documented supplier gaps | {} |\n| Documented dispositions | {} |\n\
         | Missing/unverified OS source sets | {} |\n| Missing/unverified base image digests | {} |\n\
         | Stale seed references detected | {} |\n| Missing supervisor evidence records | {} |\n\
         | Non-OS SPDX component identities | {} |\n",
        args.tag,
        platforms_out.len(),
        seeded_from,
        verified_os,
        reused_os,
        gap_os,
        disp_os,
        doc["summary"]["missing_os_sources"],
        doc["summary"]["missing_base_images"],
        doc["summary"]["stale_references"],
        doc["summary"]["missing_supervisor_evidence"],
        non_os_list.len(),
    );
    Ok((
        format!(
            "{}\n",
            serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?
        ),
        summary_md,
    ))
}

pub fn check(args: &CheckArgs) -> Result<String, String> {
    let map: Value = read_json(&args.source_map)?;
    let inventory: Vec<InvImage> = read_json(&args.inventory)?;
    let sboms: Vec<SbomEntry> = read_json(&args.sboms)?;
    if map["delivery"]["retention"]
        .as_str()
        .is_none_or(|s| s.trim().is_empty())
        || map["delivery"]["release_assets_url"]
            .as_str()
            .is_none_or(|s| !s.starts_with("https://"))
    {
        return Err("source-map.json is missing delivery access or retention metadata".into());
    }
    let mapped: BTreeMap<_, _> = map["platforms"]
        .as_array()
        .ok_or("missing platforms")?
        .iter()
        .filter_map(|p| Some(((p["reference"].as_str()?, p["platform"].as_str()?), p)))
        .collect();
    let sbom_sha: BTreeMap<_, _> = sboms
        .iter()
        .map(|s| {
            (
                (s.reference.as_str(), s.platform.as_str()),
                s.sha256.as_str(),
            )
        })
        .collect();

    let mut checked = 0usize;
    for img in &inventory {
        for m in &img.manifests.manifests {
            let Some(p) = &m.platform else { continue };
            if p.os != "linux"
                || m.annotations
                    .get("vnd.docker.reference.type")
                    .map(String::as_str)
                    == Some("attestation-manifest")
            {
                continue;
            }
            let platform = format!("linux/{}", p.architecture);
            let reference = format!("{}@{}", img.repository, m.digest);
            let entry = mapped
                .get(&(reference.as_str(), platform.as_str()))
                .ok_or_else(|| {
                    format!("source-map.json missing platform {reference} ({platform})")
                })?;
            if sbom_sha
                .get(&(reference.as_str(), platform.as_str()))
                .copied()
                != entry["spdx_sha256"].as_str()
            {
                return Err(format!(
                    "source-map.json SPDX checksum mismatch for {reference}"
                ));
            }
            if args.require_supervisor_evidence && RELEASE_RUNTIMES.contains(&img.name.as_str()) {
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
                        "missing or incomplete supervisor evidence for {} ({platform})",
                        img.name
                    ));
                }
            }
            checked += 1;
        }
    }
    let (mb, mo) = (
        map["summary"]["missing_base_images"].as_u64().unwrap_or(0),
        map["summary"]["missing_os_sources"].as_u64().unwrap_or(0),
    );
    if args.strict && (mb > 0 || mo > 0) {
        return Err(format!(
            "source-map.json has unresolved missing entries: {mb} base image(s), {mo} OS source set(s)"
        ));
    }
    Ok(format!(
        "verified {checked} platform digest(s) in source-map.json (missing_bases={mb}, missing_os={mo}, supplier_gaps={})",
        map["summary"]["supplier_gaps"]
    ))
}

pub fn verify_supervisor(args: &SupervisorArgs) -> Result<String, String> {
    let ev: Value = read_json(&args.evidence)?;
    let check_hash = |path: &Path, field: &str| -> Result<(Vec<u8>, String), String> {
        let bytes = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let exp = ev[field]
            .as_str()
            .filter(|s| hex(s, 64))
            .ok_or_else(|| format!("missing valid {field}"))?;
        let act = sha256_hex(&bytes);
        if act != exp {
            return Err(format!("{field} mismatch: expected {exp}, got {act}"));
        }
        Ok((bytes, act))
    };
    let (_, exe_sha) = check_hash(&args.executable, "executable_sha256")?;
    let (lock_bytes, lock_sha) = check_hash(&args.lockfile, "lockfile_sha256")?;
    let raw_map =
        fs::read(&args.linker_map).map_err(|e| format!("{}: {e}", args.linker_map.display()))?;
    let map_bytes = if raw_map.starts_with(&[0x1f, 0x8b]) {
        if let Some(exp_gz) = ev["linker_map_gz_sha256"].as_str()
            && sha256_hex(&raw_map) != exp_gz
        {
            return Err("linker_map_gz_sha256 mismatch".into());
        }
        let mut out = Vec::new();
        GzDecoder::new(&raw_map[..])
            .read_to_end(&mut out)
            .map_err(|e| e.to_string())?;
        out
    } else {
        raw_map
    };
    let map_sha = sha256_hex(&map_bytes);
    if ev["linker_map_sha256"].as_str() != Some(map_sha.as_str()) {
        return Err("linker_map_sha256 mismatch".into());
    }

    let mut rlibs = BTreeMap::new();
    for line in String::from_utf8_lossy(&map_bytes).lines() {
        if line.contains("/rustlib/") || line.trim_start().starts_with("LOAD ") {
            continue;
        }
        let Some(end) = line.find(".rlib(") else {
            continue;
        };
        let pre = &line[..end];
        let Some(start) = pre
            .rfind("/lib")
            .map(|i| i + 1)
            .or_else(|| pre.starts_with("lib").then_some(0))
        else {
            continue;
        };
        let stem = &pre[start + 3..];
        let Some((ident, hash)) = stem.rsplit_once('-') else {
            continue;
        };
        let Some(obj) = line[end + 6..].split(')').next().filter(|o| !o.is_empty()) else {
            continue;
        };
        if !ident.is_empty() && hash.len() >= 8 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            rlibs
                .entry(ident.replace('_', "-"))
                .or_insert_with(|| (format!("lib{stem}.rlib"), obj.to_owned()));
        }
    }

    let lock_text = String::from_utf8(lock_bytes).map_err(|e| format!("Cargo.lock utf8: {e}"))?;
    let mut matches = Vec::new();
    for block in lock_text.split("[[package]]").skip(1) {
        let field = |k: &str| {
            block
                .lines()
                .map(str::trim)
                .find_map(|l| l.strip_prefix(k))
                .map(|v| v.trim_matches('"').to_owned())
        };
        if let (Some(name), Some(version), Some(source)) =
            (field("name = "), field("version = "), field("source = "))
            && let Some((rlib, obj)) = rlibs.get(&name.replace('_', "-"))
        {
            matches.push((
                name,
                version,
                source,
                field("checksum = "),
                rlib.clone(),
                obj.clone(),
            ));
        }
    }
    matches.sort_by(|a, b| a.0.cmp(&b.0));
    let chosen = match &args.crate_name {
        Some(w) => matches
            .iter()
            .find(|m| m.0.replace('_', "-") == w.replace('_', "-"))
            .ok_or_else(|| {
                format!("linked third-party crate {w:?} not found in linker map and Cargo.lock")
            })?,
        None => matches
            .first()
            .ok_or("no linked third-party crate from Cargo.lock found in linker map")?,
    };
    serde_json::to_string_pretty(&json!({
        "platform": ev["platform"], "executable_sha256": exe_sha, "source_archive_sha256": ev["source_archive_sha256"],
        "lockfile_sha256": lock_sha, "linker_map_sha256": map_sha, "linked_third_party_crates_count": matches.len(),
        "traced_component": {"name": chosen.0, "version": chosen.1, "source": chosen.2, "checksum": chosen.3, "rlib": chosen.4, "object": chosen.5},
    }))
    .map_err(|e| e.to_string())
}
