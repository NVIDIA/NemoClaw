// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use nemoclaw_build::release_remediation::contract::{
    ActionDecision, FixKind, IgnoreRuleRef, OpenWorkEntry, OpenWorkSnapshot, SCHEMA_VERSION,
    TrackedWorkKind, TriagePlan, dedup_marker,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, path::Path, process::Command};

fn make_sbom(image_id: &str, marker: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "spdxVersion": "SPDX-2.3",
        "SPDXID": "SPDXRef-DOCUMENT",
        "dataLicense": "CC0-1.0",
        "documentNamespace": format!("https://example.test/sbom/{marker}"),
        "creationInfo": {"creators": ["Tool: fixture"], "created": "2026-01-01T00:00:00Z"},
        "relationships": [{
            "spdxElementId": "SPDXRef-DOCUMENT",
            "relationshipType": "DESCRIBES",
            "relatedSpdxElement": "SPDXRef-image"
        }],
        "packages": [
            {
                "SPDXID": "SPDXRef-image",
                "primaryPackagePurpose": "CONTAINER",
                "name": "sha256",
                "versionInfo": image_id,
                "checksums": [{"algorithm": "SHA256", "checksumValue": image_id}]
            },
            {
                "SPDXID": "SPDXRef-marker",
                "name": marker,
                "versionInfo": "1.0.0",
                "externalRefs": [{
                    "referenceType": "purl",
                    "referenceLocator": format!("pkg:generic/{marker}@1.0.0")
                }]
            }
        ]
    }))
    .unwrap()
}

fn write_bundle(dir: &Path, images: &[(&str, &str)]) {
    fs::create_dir_all(dir).unwrap();
    let mut inventory = Vec::new();
    let mut sboms = Vec::new();
    for (idx, (name, marker)) in images.iter().enumerate() {
        let mut manifests = Vec::new();
        for (arch_idx, arch) in ["amd64", "arm64"].iter().enumerate() {
            let id = format!("{:064x}", idx * 16 + arch_idx + 1);
            let digest = format!("sha256:{id}");
            let bytes = make_sbom(&id, marker);
            let sha = nemoclaw_build::hex(&Sha256::digest(&bytes));
            let asset = format!("{name}-{arch}.spdx.json");
            fs::write(dir.join(&asset), &bytes).unwrap();
            manifests.push(json!({
                "digest": digest,
                "platform": {"os": "linux", "architecture": arch}
            }));
            sboms.push(json!({
                "reference": format!("ghcr.io/nvidia/nemoclaw/v1/{name}@{digest}"),
                "platform": format!("linux/{arch}"),
                "asset": asset,
                "sha256": sha
            }));
        }
        inventory.push(json!({
            "name": name,
            "repository": format!("ghcr.io/nvidia/nemoclaw/v1/{name}"),
            "manifests": {"manifests": manifests}
        }));
    }
    fs::write(
        dir.join("inventory.json"),
        serde_json::to_vec(&inventory).unwrap(),
    )
    .unwrap();
    fs::write(dir.join("sboms.json"), serde_json::to_vec(&sboms).unwrap()).unwrap();
}

#[cfg(unix)]
fn write_fake_grype(
    root: &Path,
    db: &Path,
    responses: &BTreeMap<&str, Value>,
) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    fs::create_dir_all(db.join("6")).unwrap();
    for file in ["vulnerability.db", "import.json"] {
        fs::write(db.join("6").join(file), b"fixture").unwrap();
    }
    let response_dir = root.join("grype-responses");
    fs::create_dir_all(&response_dir).unwrap();
    for (marker, doc) in responses {
        fs::write(
            response_dir.join(format!("{marker}.json")),
            serde_json::to_vec(doc).unwrap(),
        )
        .unwrap();
    }
    let scanner = root.join("grype");
    let script = format!(
        r#"#!/bin/sh
set -eu
config="$2"
# release-triage must always run Grype without ignore rules.
if ! grep -q '"ignore":\[\]' "$config"; then
  echo "expected empty ignore list in grype config" >&2
  exit 9
fi
case "$3" in
version)
  echo '{{"application":"grype","version":"0.121.3"}}'
  ;;
db)
  printf '{{"valid":true,"schemaVersion":"v6.1","path":"{db}/6/vulnerability.db","built":"%s"}}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  ;;
sbom:*)
  path="${{3#sbom:}}"
  for resp in "{responses}"/*.json; do
    marker="$(basename "$resp" .json)"
    if grep -q "\"$marker\"" "$path"; then
      cat "$resp"
      exit 0
    fi
  done
  echo "unexpected SBOM scanned: $path" >&2
  exit 1
  ;;
*)
  exit 1
  ;;
esac
"#,
        db = db.display(),
        responses = response_dir.display(),
    );
    fs::write(&scanner, script).unwrap();
    fs::set_permissions(&scanner, fs::Permissions::from_mode(0o755)).unwrap();
    scanner
}

fn grype_doc(matches: Vec<Value>) -> Value {
    json!({
        "descriptor": {"name": "grype", "version": "0.121.3"},
        "matches": matches
    })
}

fn finding_match(
    id: &str,
    severity: &str,
    pkg: &str,
    version: &str,
    purl: &str,
    fixed: &[&str],
    aliases: &[&str],
) -> Value {
    let related: Vec<Value> = aliases.iter().map(|a| json!({"id": a})).collect();
    json!({
        "vulnerability": {
            "id": id,
            "severity": severity,
            "fix": {"versions": fixed}
        },
        "relatedVulnerabilities": related,
        "artifact": {
            "name": pkg,
            "version": version,
            "purl": purl
        }
    })
}

#[cfg(unix)]
#[test]
fn replay_v0_1_0_vs_rc5_recognizes_fixed_agent_cves_resurfaces_waived_and_deduplicates_second_run()
{
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let db = root.join("db");

    let mut responses = BTreeMap::new();
    responses.insert("clean", grype_doc(vec![]));
    responses.insert(
        "stable-hermes",
        grype_doc(vec![
            finding_match(
                "CVE-2026-0001",
                "High",
                "openssl",
                "3.5.9",
                "pkg:deb/debian/openssl@3.5.9",
                &["3.5.10"],
                &[],
            ),
            finding_match(
                "GHSA-25mm-r35j-6hgm",
                "High",
                "tar",
                "7.5.22",
                "pkg:npm/tar@7.5.22",
                &["7.5.25"],
                &[],
            ),
        ]),
    );
    responses.insert(
        "stable-openclaw",
        grype_doc(vec![
            finding_match(
                "GHSA-25mm-r35j-6hgm",
                "High",
                "tar",
                "7.5.22",
                "pkg:npm/tar@7.5.22",
                &["7.5.25"],
                &[],
            ),
            finding_match(
                "GHSA-ghv9-86vm-4v8m",
                "High",
                "cross-spawn",
                "7.0.6",
                "pkg:npm/cross-spawn@7.0.6",
                &["7.0.7"],
                &[],
            ),
        ]),
    );
    responses.insert(
        "rc-openclaw",
        grype_doc(vec![finding_match(
            "GHSA-ghv9-86vm-4v8m",
            "High",
            "cross-spawn",
            "7.0.6",
            "pkg:npm/cross-spawn@7.0.6",
            &["7.0.7"],
            &[],
        )]),
    );
    responses.insert(
        "stable-deepagents",
        grype_doc(vec![
            finding_match(
                "CVE-2026-0001",
                "High",
                "openssl",
                "3.5.9",
                "pkg:deb/debian/openssl@3.5.9",
                &["3.5.10"],
                &[],
            ),
            finding_match(
                "CVE-2026-7777",
                "High",
                "libc6",
                "2.41-1",
                "pkg:deb/debian/libc6@2.41-1",
                &["2.41-2"],
                &[],
            ),
        ]),
    );
    responses.insert(
        "rc-deepagents",
        grype_doc(vec![finding_match(
            "CVE-2026-7777",
            "High",
            "libc6",
            "2.41-1",
            "pkg:deb/debian/libc6@2.41-1",
            &["2.41-2"],
            &[],
        )]),
    );
    responses.insert(
        "vllm-mixed",
        grype_doc(vec![
            finding_match(
                "CVE-2026-143951",
                "High",
                "dbus",
                "1.14.10-4ubuntu4.1",
                "pkg:deb/ubuntu/dbus@1.14.10-4ubuntu4.1",
                &["1.14.10-4ubuntu4.2"],
                &[],
            ),
            finding_match(
                "CVE-2026-45447",
                "Critical",
                "openssl",
                "3.0.13-0ubuntu3.6",
                "pkg:deb/ubuntu/openssl@3.0.13-0ubuntu3.6",
                &["3.0.13-0ubuntu3.18"],
                &[],
            ),
            finding_match(
                "CVE-2026-107695",
                "High",
                "ffmpeg",
                "8.1.1",
                "pkg:generic/ffmpeg@8.1.1",
                &["8.1.2"],
                &[],
            ),
            // Medium fixable and unfixed High must not enter triage output.
            finding_match(
                "CVE-2026-90001",
                "Medium",
                "zlib1g",
                "1.3.0",
                "pkg:deb/ubuntu/zlib1g@1.3.0",
                &["1.3.1"],
                &[],
            ),
            finding_match(
                "CVE-2026-90002",
                "High",
                "curl",
                "8.5.0",
                "pkg:deb/ubuntu/curl@8.5.0",
                &[],
                &[],
            ),
        ]),
    );
    responses.insert(
        "llama-cpp-apt",
        grype_doc(vec![finding_match(
            "CVE-2026-109518",
            "High",
            "apt",
            "2.8.3",
            "pkg:deb/ubuntu/apt@2.8.3",
            &["2.8.4ubuntu0.1"],
            &[],
        )]),
    );
    responses.insert(
        "ollama-go",
        grype_doc(vec![finding_match(
            "GO-2026-6860",
            "High",
            "golang.org/x/net",
            "v0.61.0",
            "pkg:golang/golang.org/x/net@v0.61.0",
            &["v0.62.0"],
            &[],
        )]),
    );

    let scanner = write_fake_grype(&root, &db, &responses);

    let stable_dir = root.join("stable");
    write_bundle(
        &stable_dir,
        &[
            ("deepagents", "stable-deepagents"),
            ("hermes", "stable-hermes"),
            ("openclaw", "stable-openclaw"),
            ("ollama-proxy", "clean"),
            ("vllm", "vllm-mixed"),
            ("ollama", "ollama-go"),
            ("llama-cpp", "llama-cpp-apt"),
            // Unsupported image must be filtered out before Grype runs.
            ("opencode", "must-not-scan-opencode"),
        ],
    );

    let rc_dir = root.join("rc");
    write_bundle(
        &rc_dir,
        &[
            ("deepagents", "rc-deepagents"),
            ("hermes", "clean"),
            ("openclaw", "rc-openclaw"),
            ("ollama-proxy", "clean"),
            ("vllm", "vllm-mixed"),
            ("ollama", "ollama-go"),
            ("llama-cpp", "llama-cpp-apt"),
            ("opencode", "must-not-scan-opencode"),
        ],
    );

    let ignore_config = root.join("grype-ignore.yaml");
    fs::write(
        &ignore_config,
        r#"ignore:
  - { vulnerability: GHSA-25mm-r35j-6hgm, package: { name: "tar", version: "7.5.22" } }
  - { vulnerability: GHSA-25mm-r35j-6hgm, package: { name: "tar", version: "7.5.24" } }
  - { vulnerability: GHSA-ghv9-86vm-4v8m, package: { name: "cross-spawn", version: "7.0.6" } }
  - { vulnerability: CVE-2026-45447, package: { name: "openssl", version: "3.0.13-0ubuntu3.6" } }
  - { vulnerability: CVE-2026-109518, package: { name: "apt", version: "2.8.3" } }
  - { vulnerability: CVE-2026-107695, package: { name: "ffmpeg", version: "8.1.1" } }
  - { vulnerability: GO-2026-6860, package: { name: "golang.org/x/net", version: "v0.61.0" } }
"#,
    )
    .unwrap();

    let supported = "deepagents,hermes,openclaw,ollama-proxy,vllm,ollama,llama-cpp";

    // First run: no open work items.
    let first = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .args(["release-triage", "--stable-tag", "v0.1.0"])
        .arg("--stable-inventory")
        .arg(stable_dir.join("inventory.json"))
        .arg("--stable-sboms")
        .arg(stable_dir.join("sboms.json"))
        .arg("--stable-sbom-directory")
        .arg(&stable_dir)
        .args(["--rc-tag", "v0.1.1-rc.5"])
        .arg("--rc-inventory")
        .arg(rc_dir.join("inventory.json"))
        .arg("--rc-sboms")
        .arg(rc_dir.join("sboms.json"))
        .arg("--rc-sbom-directory")
        .arg(&rc_dir)
        .arg("--grype")
        .arg(&scanner)
        .arg("--database")
        .arg(&db)
        .args(["--max-db-age-hours", "24"])
        .arg("--ignore-config")
        .arg(&ignore_config)
        .args(["--supported-images", supported])
        .output()
        .unwrap();

    assert!(
        first.status.success(),
        "release-triage failed: {}{}",
        String::from_utf8_lossy(&first.stdout),
        String::from_utf8_lossy(&first.stderr)
    );

    let plan: TriagePlan = serde_json::from_slice(&first.stdout).unwrap();
    plan.validate().unwrap();
    assert_eq!(plan.schema_version, SCHEMA_VERSION);
    assert_eq!(plan.stable_tag, "v0.1.0");
    assert_eq!(plan.rc_tag.as_deref(), Some("v0.1.1-rc.5"));

    // Agent CVEs fixed in RC.5 are recognized with their waived status and both platforms.
    let fixed_keys: Vec<(&str, &str, &str, bool)> = plan
        .fixed_in_rc
        .iter()
        .map(|f| {
            assert_eq!(f.platforms, vec!["linux/amd64", "linux/arm64"]);
            (
                f.image.as_str(),
                f.advisory.as_str(),
                f.package.as_str(),
                f.waived,
            )
        })
        .collect();
    assert_eq!(
        fixed_keys,
        vec![
            ("deepagents", "CVE-2026-0001", "openssl", false),
            ("hermes", "CVE-2026-0001", "openssl", false),
            ("hermes", "GHSA-25mm-r35j-6hgm", "tar", true),
            ("openclaw", "GHSA-25mm-r35j-6hgm", "tar", true),
        ]
    );

    // Obsolete ignore rules include both RC-fixed tar@7.5.22 and unsupported-image tar@7.5.24.
    assert_eq!(
        plan.obsolete_ignore_rules,
        vec![
            IgnoreRuleRef {
                vulnerability: "GHSA-25mm-r35j-6hgm".into(),
                package: "tar".into(),
                version: "7.5.22".into(),
            },
            IgnoreRuleRef {
                vulnerability: "GHSA-25mm-r35j-6hgm".into(),
                package: "tar".into(),
                version: "7.5.24".into(),
            },
        ]
    );

    let by_id: BTreeMap<&str, _> = plan
        .fix_units
        .iter()
        .map(|u| (u.unit_id.as_str(), u))
        .collect();
    let unit_ids: Vec<&str> = by_id.keys().copied().collect();
    assert_eq!(
        unit_ids,
        vec![
            "base-image/python",
            "runtime-apt/llama-cpp",
            "runtime-apt/vllm",
            "upstream-fabric/openclaw",
            "upstream-runtime/ollama",
            "upstream-runtime/vllm",
        ]
    );

    let vllm_apt = by_id["runtime-apt/vllm"];
    assert_eq!(vllm_apt.kind, FixKind::AptPin);
    assert_eq!(vllm_apt.action, ActionDecision::ProposePr);
    assert_eq!(vllm_apt.images, vec!["vllm"]);
    assert_eq!(vllm_apt.findings.len(), 2);
    assert_eq!(vllm_apt.findings[0].advisory, "CVE-2026-143951");
    assert!(!vllm_apt.findings[0].waived);
    assert_eq!(vllm_apt.findings[1].advisory, "CVE-2026-45447");
    assert!(vllm_apt.findings[1].waived);
    assert_eq!(
        vllm_apt.obsolete_ignore_rules,
        vec![IgnoreRuleRef {
            vulnerability: "CVE-2026-45447".into(),
            package: "openssl".into(),
            version: "3.0.13-0ubuntu3.6".into(),
        }]
    );

    let llama_apt = by_id["runtime-apt/llama-cpp"];
    assert_eq!(llama_apt.kind, FixKind::AptPin);
    assert_eq!(llama_apt.action, ActionDecision::ProposePr);
    assert!(llama_apt.findings[0].waived);
    assert_eq!(
        llama_apt.obsolete_ignore_rules,
        vec![IgnoreRuleRef {
            vulnerability: "CVE-2026-109518".into(),
            package: "apt".into(),
            version: "2.8.3".into(),
        }]
    );

    let py_base = by_id["base-image/python"];
    assert_eq!(py_base.kind, FixKind::BaseImage);
    assert_eq!(py_base.action, ActionDecision::ProposePr);
    assert_eq!(py_base.images, vec!["deepagents"]);

    let fabric_openclaw = by_id["upstream-fabric/openclaw"];
    assert_eq!(fabric_openclaw.kind, FixKind::FabricRevision);
    assert_eq!(fabric_openclaw.action, ActionDecision::OpenUpstreamIssue);
    assert!(fabric_openclaw.findings[0].waived);

    let upstream_vllm = by_id["upstream-runtime/vllm"];
    assert_eq!(upstream_vllm.kind, FixKind::UpstreamBlocked);
    assert_eq!(upstream_vllm.action, ActionDecision::SkipUpstreamBlocked);
    assert!(upstream_vllm.findings[0].waived);
    assert!(upstream_vllm.obsolete_ignore_rules.is_empty());

    let upstream_ollama = by_id["upstream-runtime/ollama"];
    assert_eq!(upstream_ollama.kind, FixKind::UpstreamBlocked);
    assert_eq!(upstream_ollama.action, ActionDecision::SkipUpstreamBlocked);
    assert!(upstream_ollama.findings[0].waived);

    // Second run with open PRs/issues creates zero duplicate work.
    let open_work = OpenWorkSnapshot {
        nemoclaw_prs: vec![
            OpenWorkEntry {
                number: 401,
                title: "chore(images): update vLLM Ubuntu security pins".into(),
                body: format!(
                    "Automated remediation\n{}",
                    dedup_marker("runtime-apt/vllm").unwrap()
                ),
                url: "https://github.com/NVIDIA/NemoClaw/pull/401".into(),
                draft: Some(true),
                head_branch: Some("bot/v1/vuln-runtime-apt-vllm".into()),
            },
            OpenWorkEntry {
                number: 402,
                title: "chore(images): update llama-cpp Ubuntu apt pin".into(),
                body: format!(
                    "Ready for review\n{}",
                    dedup_marker("runtime-apt/llama-cpp").unwrap()
                ),
                url: "https://github.com/NVIDIA/NemoClaw/pull/402".into(),
                draft: Some(false),
                head_branch: Some("bot/v1/vuln-runtime-apt-llama-cpp".into()),
            },
        ],
        nemoclaw_issues: vec![
            OpenWorkEntry {
                number: 403,
                title: "Track base-image/python update".into(),
                body: dedup_marker("base-image/python").unwrap(),
                url: "https://github.com/NVIDIA/NemoClaw/issues/403".into(),
                draft: None,
                head_branch: None,
            },
            OpenWorkEntry {
                number: 404,
                title: "Track upstream vLLM ffmpeg".into(),
                body: dedup_marker("upstream-runtime/vllm").unwrap(),
                url: "https://github.com/NVIDIA/NemoClaw/issues/404".into(),
                draft: None,
                head_branch: None,
            },
        ],
        fabric_issues: vec![OpenWorkEntry {
            number: 99,
            title: "Update OpenClaw adapter npm dependencies".into(),
            body: dedup_marker("upstream-fabric/openclaw").unwrap(),
            url: "https://github.com/NVIDIA/NeMo-Fabric/issues/99".into(),
            draft: None,
            head_branch: None,
        }],
    };
    let open_work_path = root.join("open-work.json");
    fs::write(&open_work_path, serde_json::to_vec(&open_work).unwrap()).unwrap();
    let out_path = root.join("out/triage.json");

    let second = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .args(["release-triage", "--stable-tag", "v0.1.0"])
        .arg("--stable-inventory")
        .arg(stable_dir.join("inventory.json"))
        .arg("--stable-sboms")
        .arg(stable_dir.join("sboms.json"))
        .arg("--stable-sbom-directory")
        .arg(&stable_dir)
        .args(["--rc-tag", "v0.1.1-rc.5"])
        .arg("--rc-inventory")
        .arg(rc_dir.join("inventory.json"))
        .arg("--rc-sboms")
        .arg(rc_dir.join("sboms.json"))
        .arg("--rc-sbom-directory")
        .arg(&rc_dir)
        .arg("--grype")
        .arg(&scanner)
        .arg("--database")
        .arg(&db)
        .args(["--max-db-age-hours", "24"])
        .arg("--ignore-config")
        .arg(&ignore_config)
        .args(["--supported-images", supported])
        .arg("--open-work")
        .arg(&open_work_path)
        .arg("--output")
        .arg(&out_path)
        .output()
        .unwrap();

    assert!(
        second.status.success(),
        "second release-triage run failed: {}",
        String::from_utf8_lossy(&second.stderr)
    );
    let plan2: TriagePlan = serde_json::from_slice(&fs::read(&out_path).unwrap()).unwrap();
    plan2.validate().unwrap();

    // Zero new PRs or new upstream issues on the second run.
    assert!(plan2.fix_units.iter().all(|u| !matches!(
        u.action,
        ActionDecision::ProposePr | ActionDecision::OpenUpstreamIssue
    )));

    let by_id2: BTreeMap<&str, _> = plan2
        .fix_units
        .iter()
        .map(|u| (u.unit_id.as_str(), u))
        .collect();

    assert_eq!(by_id2["runtime-apt/vllm"].action, ActionDecision::UpdatePr);
    let tracked_vllm = by_id2["runtime-apt/vllm"].tracked.as_ref().unwrap();
    assert_eq!(tracked_vllm.repository, "NVIDIA/NemoClaw");
    assert_eq!(tracked_vllm.kind, TrackedWorkKind::PullRequest);
    assert_eq!(tracked_vllm.number, 401);
    assert_eq!(tracked_vllm.draft, Some(true));

    assert_eq!(
        by_id2["runtime-apt/llama-cpp"].action,
        ActionDecision::SkipAlreadyTracked
    );
    assert_eq!(
        by_id2["runtime-apt/llama-cpp"]
            .tracked
            .as_ref()
            .unwrap()
            .number,
        402
    );

    assert_eq!(
        by_id2["base-image/python"].action,
        ActionDecision::SkipAlreadyTracked
    );
    assert_eq!(
        by_id2["base-image/python"].tracked.as_ref().unwrap().kind,
        TrackedWorkKind::Issue
    );

    assert_eq!(
        by_id2["upstream-fabric/openclaw"].action,
        ActionDecision::UpdateUpstreamIssue
    );
    let tracked_fabric = by_id2["upstream-fabric/openclaw"].tracked.as_ref().unwrap();
    assert_eq!(tracked_fabric.repository, "NVIDIA/NeMo-Fabric");
    assert_eq!(tracked_fabric.number, 99);

    assert_eq!(
        by_id2["upstream-runtime/vllm"].action,
        ActionDecision::SkipAlreadyTracked
    );
    assert_eq!(
        by_id2["upstream-runtime/ollama"].action,
        ActionDecision::SkipUpstreamBlocked
    );
}

#[cfg(unix)]
#[test]
fn stable_only_triage_groups_shared_node_matches_aliases_and_fails_closed_on_missing_input() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let db = root.join("db");

    let mut responses = BTreeMap::new();
    responses.insert(
        "shared-tar",
        grype_doc(vec![finding_match(
            "GHSA-25mm-r35j-6hgm",
            "High",
            "tar",
            "7.5.22",
            "pkg:npm/tar@7.5.22",
            &["7.5.25"],
            &["CVE-2026-5555"],
        )]),
    );
    responses.insert(
        "deepagents-py",
        grype_doc(vec![finding_match(
            "GHSA-py-1234",
            "High",
            "urllib3",
            "2.0.0",
            "pkg:pypi/urllib3@2.0.0",
            &["2.0.7"],
            &[],
        )]),
    );
    let scanner = write_fake_grype(&root, &db, &responses);

    let stable_dir = root.join("stable");
    write_bundle(
        &stable_dir,
        &[
            ("hermes", "shared-tar"),
            ("openclaw", "shared-tar"),
            ("deepagents", "deepagents-py"),
        ],
    );

    let ignore_config = root.join("grype-ignore.yaml");
    // Match via CVE alias instead of primary GHSA ID.
    fs::write(
        &ignore_config,
        r#"ignore:
  - { vulnerability: CVE-2026-5555, package: { name: "tar", version: "7.5.22" } }
"#,
    )
    .unwrap();

    let output = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .args(["release-triage", "--stable-tag", "v0.1.0"])
        .arg("--stable-inventory")
        .arg(stable_dir.join("inventory.json"))
        .arg("--stable-sboms")
        .arg(stable_dir.join("sboms.json"))
        .arg("--stable-sbom-directory")
        .arg(&stable_dir)
        .arg("--grype")
        .arg(&scanner)
        .arg("--database")
        .arg(&db)
        .args(["--max-db-age-hours", "24"])
        .arg("--ignore-config")
        .arg(&ignore_config)
        .args(["--supported-images", "hermes,openclaw,deepagents"])
        .output()
        .unwrap();

    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let plan: TriagePlan = serde_json::from_slice(&output.stdout).unwrap();
    plan.validate().unwrap();
    assert!(plan.rc_tag.is_none());
    assert!(plan.fixed_in_rc.is_empty());
    assert!(plan.obsolete_ignore_rules.is_empty());

    let by_id: BTreeMap<&str, _> = plan
        .fix_units
        .iter()
        .map(|u| (u.unit_id.as_str(), u))
        .collect();
    let node_unit = by_id["base-image/node"];
    assert_eq!(node_unit.kind, FixKind::BaseImage);
    assert_eq!(node_unit.images, vec!["hermes", "openclaw"]);
    assert!(node_unit.findings.iter().all(|f| f.waived));

    let deepagents_unit = by_id["upstream-fabric/deepagents"];
    assert_eq!(deepagents_unit.kind, FixKind::FabricRevision);
    assert_eq!(deepagents_unit.action, ActionDecision::OpenUpstreamIssue);

    // Missing inventory fails closed and does not create output file.
    let bad_out = root.join("should-not-exist.json");
    let failed = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .args(["release-triage", "--stable-tag", "v0.1.0"])
        .arg("--stable-inventory")
        .arg(root.join("missing.json"))
        .arg("--stable-sboms")
        .arg(stable_dir.join("sboms.json"))
        .arg("--stable-sbom-directory")
        .arg(&stable_dir)
        .arg("--grype")
        .arg(&scanner)
        .arg("--database")
        .arg(&db)
        .args(["--max-db-age-hours", "24"])
        .arg("--ignore-config")
        .arg(&ignore_config)
        .args(["--supported-images", "hermes"])
        .arg("--output")
        .arg(&bad_out)
        .output()
        .unwrap();
    assert!(!failed.status.success());
    assert!(!bad_out.exists());
}
