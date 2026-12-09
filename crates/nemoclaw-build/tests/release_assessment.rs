// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use serde_json::Value;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{fs, path::Path, process::Command};

fn assess_pr_images(root: &Path, scanner: &Path, database: &Path) -> std::process::Output {
    Command::new("bash")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .arg(".github/scripts/assess-pr-images.sh")
        .arg(scanner)
        .arg(database)
        .arg(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .env("AGENTS", r#"["safe"]"#)
        .env("RUNTIMES", "[]")
        .env("RUNNER_TEMP", root)
        .output()
        .unwrap()
}

#[cfg(unix)]
#[test]
fn pr_assesses_both_native_catalogs_and_requires_the_recorded_subjects() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let db = root.join("db");
    fs::create_dir_all(db.join("6")).unwrap();
    for file in ["vulnerability.db", "import.json"] {
        fs::write(db.join("6").join(file), b"fixture").unwrap();
    }
    let scanner = root.join("grype");
    fs::write(
        &scanner,
        format!(
            r#"#!/bin/sh
case "$3" in
version) echo '{{"application":"grype","version":"0.121.3"}}' ;;
db) printf '{{"valid":true,"schemaVersion":"v6.1","path":"{}/6/vulnerability.db","built":"%s"}}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ;;
sbom:*) echo '{{"descriptor":{{"name":"grype","version":"0.121.3"}},"matches":[]}}' ;;
*) exit 1 ;;
esac
"#,
            db.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&scanner, fs::Permissions::from_mode(0o755)).unwrap();
    let artifact = |arch: &str| root.join(format!("pr-sboms/pr-sboms-agents-linux_{arch}"));
    for (arch, digit) in [("amd64", "1"), ("arm64", "2")] {
        let id = digit.repeat(64);
        let dir = artifact(arch);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(format!("safe-{arch}.image-id")),
            format!("sha256:{id}"),
        )
        .unwrap();
        let sbom = json!({
            "spdxVersion":"SPDX-2.3","SPDXID":"SPDXRef-DOCUMENT","dataLicense":"CC0-1.0",
            "documentNamespace":"https://example.test/sbom",
            "creationInfo":{"creators":["Tool: fixture"],"created":"2026-01-01T00:00:00Z"},
            "relationships":[{"spdxElementId":"SPDXRef-DOCUMENT","relationshipType":"DESCRIBES","relatedSpdxElement":"SPDXRef-image"}],
            "packages":[{"SPDXID":"SPDXRef-image","primaryPackagePurpose":"CONTAINER","name":"sha256","versionInfo":id,
                "checksums":[{"algorithm":"SHA256","checksumValue":id}]},
                {"SPDXID":"SPDXRef-package","name":"safe","versionInfo":"1",
                 "externalRefs":[{"referenceType":"purl","referenceLocator":"pkg:npm/safe@1"}]}]
        });
        fs::write(
            dir.join(format!("safe-{arch}.spdx.json")),
            serde_json::to_vec(&sbom).unwrap(),
        )
        .unwrap();
    }
    let clean = assess_pr_images(&root, &scanner, &db);
    assert!(
        clean.status.success(),
        "{}{}",
        String::from_utf8_lossy(&clean.stdout),
        String::from_utf8_lossy(&clean.stderr)
    );
    let image_id = artifact("arm64").join("safe-arm64.image-id");
    fs::write(image_id, format!("sha256:{}", "3".repeat(64))).unwrap();
    let substituted = assess_pr_images(&root, &scanner, &db);
    assert_eq!(substituted.status.code(), Some(3));
    assert!(
        String::from_utf8_lossy(&substituted.stderr)
            .contains("SBOM does not describe the built image")
    );
    fs::remove_file(artifact("arm64").join("safe-arm64.spdx.json")).unwrap();
    let missing = assess_pr_images(&root, &scanner, &db);
    assert_eq!(missing.status.code(), Some(3));
    assert!(
        String::from_utf8_lossy(&missing.stderr)
            .contains("Missing expected SBOM for safe on linux/arm64")
    );
}

#[cfg(unix)]
#[test]
fn pr_assessment_allows_baseline_findings_but_blocks_new_ones() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let db = root.join("db");
    let scanner = root.join("grype");
    // Fake Grype returns different matches depending on the SBOM's marker package name:
    // - "shared-vuln": one High/fixable finding (CVE-2026-0001 on openssl@3.5.9)
    // - "shared-vuln-plus-new": the baseline finding PLUS a new CVE-2026-9999 on foo@1.0
    // - "shared-vuln-extra-copy": two copies of the baseline finding
    fs::write(
        &scanner,
        format!(
            r#"#!/bin/sh
case "$3" in
version) echo '{{"application":"grype","version":"0.121.3"}}' ;;
db) printf '{{"valid":true,"schemaVersion":"v6.1","path":"{}/6/vulnerability.db","built":"%s"}}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ;;
sbom:*)
  path="${{3#sbom:}}"
  if grep -q '"clean-candidate"' "$path"; then
    echo '{{"descriptor":{{"name":"grype","version":"0.121.3"}},"matches":[]}}'
  elif grep -q '"shared-vuln-plus-new"' "$path"; then
    echo '{{"descriptor":{{"name":"grype","version":"0.121.3"}},"matches":[{{"vulnerability":{{"id":"CVE-2026-0001","severity":"High","fix":{{"versions":["3.5.10"]}}}},"artifact":{{"name":"openssl","version":"3.5.9","purl":"pkg:deb/debian/openssl@3.5.9"}}}},{{"vulnerability":{{"id":"CVE-2026-9999","severity":"High","fix":{{"versions":["1.0.1"]}}}},"artifact":{{"name":"foo","version":"1.0.0","purl":"pkg:npm/foo@1.0.0"}}}}]}}'
  elif grep -q '"shared-vuln-extra-copy"' "$path"; then
    echo '{{"descriptor":{{"name":"grype","version":"0.121.3"}},"matches":[{{"vulnerability":{{"id":"CVE-2026-0001","severity":"High","fix":{{"versions":["3.5.10"]}}}},"artifact":{{"name":"openssl","version":"3.5.9","purl":"pkg:deb/debian/openssl@3.5.9"}}}},{{"vulnerability":{{"id":"CVE-2026-0001","severity":"High","fix":{{"versions":["3.5.10"]}}}},"artifact":{{"name":"openssl","version":"3.5.9","purl":"pkg:deb/debian/openssl@3.5.9"}}}}]}}'
  else
    echo '{{"descriptor":{{"name":"grype","version":"0.121.3"}},"matches":[{{"vulnerability":{{"id":"CVE-2026-0001","severity":"High","fix":{{"versions":["3.5.10"]}}}},"artifact":{{"name":"openssl","version":"3.5.9","purl":"pkg:deb/debian/openssl@3.5.9"}}}}]}}'
  fi
  ;;
*) exit 1 ;;
esac
"#,
            db.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&scanner, fs::Permissions::from_mode(0o755)).unwrap();
    fs::create_dir_all(db.join("6")).unwrap();
    for file in ["vulnerability.db", "import.json"] {
        fs::write(db.join("6").join(file), b"fixture").unwrap();
    }

    let make_sbom = |id: &str, marker: &str| {
        serde_json::to_vec(&json!({
            "spdxVersion": "SPDX-2.3",
            "SPDXID": "SPDXRef-DOCUMENT",
            "dataLicense": "CC0-1.0",
            "documentNamespace": "https://example.test/sbom",
            "creationInfo": {"creators": ["Tool: fixture"], "created": "2026-01-01T00:00:00Z"},
            "relationships": [{"spdxElementId": "SPDXRef-DOCUMENT", "relationshipType": "DESCRIBES", "relatedSpdxElement": "SPDXRef-image"}],
            "packages": [
                {"SPDXID": "SPDXRef-image", "primaryPackagePurpose": "CONTAINER", "name": "sha256", "versionInfo": id,
                 "checksums": [{"algorithm": "SHA256", "checksumValue": id}]},
                {"SPDXID": "SPDXRef-package", "name": marker, "versionInfo": "1",
                 "externalRefs": [{"referenceType": "purl", "referenceLocator": format!("pkg:npm/{marker}@1")}]}
            ]
        }))
        .unwrap()
    };

    // Baseline directory for image "safe" with one pre-existing High/fixable finding.
    let baseline = root.join("baseline");
    fs::create_dir_all(&baseline).unwrap();
    let mut base_manifests = Vec::new();
    let mut base_sboms = Vec::new();
    for (arch, digit) in [("amd64", "a"), ("arm64", "b")] {
        let digest = format!("sha256:{}", digit.repeat(64));
        let asset = format!("safe-linux-{arch}-{}.spdx.json", digit.repeat(64));
        let bytes = make_sbom(&digit.repeat(64), "shared-vuln");
        let sha = nemoclaw_build::hex(&Sha256::digest(&bytes));
        fs::write(baseline.join(&asset), &bytes).unwrap();
        base_manifests
            .push(json!({"digest": digest, "platform": {"os": "linux", "architecture": arch}}));
        base_sboms.push(json!({
            "reference": format!("ghcr.io/nvidia/nemoclaw/v1/safe@{digest}"),
            "platform": format!("linux/{arch}"),
            "asset": asset,
            "sha256": sha,
        }));
    }
    fs::write(
        baseline.join("inventory.json"),
        serde_json::to_vec(&json!([{
            "name": "safe",
            "repository": "ghcr.io/nvidia/nemoclaw/v1/safe",
            "manifests": {"manifests": base_manifests},
        }]))
        .unwrap(),
    )
    .unwrap();
    fs::write(
        baseline.join("sboms.json"),
        serde_json::to_vec(&base_sboms).unwrap(),
    )
    .unwrap();

    let write_candidate = |name: &str, marker: &str| {
        for (arch, digit) in [("amd64", "1"), ("arm64", "2")] {
            let id = digit.repeat(64);
            let dir = root.join(format!("pr-sboms/pr-sboms-agents-linux_{arch}"));
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join(format!("{name}-{arch}.image-id")),
                format!("sha256:{id}"),
            )
            .unwrap();
            fs::write(
                dir.join(format!("{name}-{arch}.spdx.json")),
                make_sbom(&id, marker),
            )
            .unwrap();
        }
    };

    let run = |agents: &str, with_baseline: bool| {
        let mut cmd = Command::new("bash");
        cmd.current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
            .arg(".github/scripts/assess-pr-images.sh")
            .arg(&scanner)
            .arg(&db)
            .arg(env!("CARGO_BIN_EXE_nemoclaw-build"))
            .env("AGENTS", agents)
            .env("RUNTIMES", "[]")
            .env("RUNNER_TEMP", &root);
        if with_baseline {
            cmd.env("BASELINE_SBOMS_DIR", &baseline);
        }
        cmd.output().unwrap()
    };

    // 1. Same pre-existing finding as baseline: blocks without baseline, passes with baseline.
    write_candidate("safe", "shared-vuln");
    let strict = run(r#"["safe"]"#, false);
    assert_eq!(
        strict.status.code(),
        Some(2),
        "strict mode must still block"
    );
    let pre_existing = run(r#"["safe"]"#, true);
    assert!(
        pre_existing.status.success(),
        "pre-existing baseline finding must not block PR:
{}{}",
        String::from_utf8_lossy(&pre_existing.stdout),
        String::from_utf8_lossy(&pre_existing.stderr)
    );

    // 2. Adding a new High/fixable finding blocks even with baseline.
    write_candidate("safe", "shared-vuln-plus-new");
    let introduced = run(r#"["safe"]"#, true);
    assert_eq!(
        introduced.status.code(),
        Some(2),
        "new finding must block PR:
{}{}",
        String::from_utf8_lossy(&introduced.stdout),
        String::from_utf8_lossy(&introduced.stderr)
    );

    // 3. Adding an extra copy of a baseline finding also blocks.
    write_candidate("safe", "shared-vuln-extra-copy");
    let extra_copy = run(r#"["safe"]"#, true);
    assert_eq!(
        extra_copy.status.code(),
        Some(2),
        "extra copy of baseline finding must block PR"
    );

    // 4. A brand-new image absent from the baseline is assessed strictly (blocks on findings).
    write_candidate("brand-new", "shared-vuln");
    let new_image = run(r#"["brand-new"]"#, true);
    assert_eq!(
        new_image.status.code(),
        Some(2),
        "new image without baseline must still block on High/fixable findings"
    );

    write_candidate("safe", "clean-candidate");
    assert!(run(r#"["safe"]"#, true).status.success());
    let asset = base_sboms[0]["asset"].as_str().unwrap();
    fs::write(baseline.join(asset), b"corrupt baseline").unwrap();
    assert_eq!(run(r#"["safe"]"#, true).status.code(), Some(3));
    fs::remove_file(baseline.join("sboms.json")).unwrap();
    assert_eq!(run(r#"["safe"]"#, true).status.code(), Some(3));
}

#[test]
fn unavailable_inventory_returns_an_incomplete_json_assessment() {
    let root = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .args(["release-assess", "--inventory"])
        .arg(root.path().join("missing-inventory.json"))
        .arg("--sboms")
        .arg(root.path().join("sboms.json"))
        .arg("--sbom-directory")
        .arg(root.path())
        .arg("--grype")
        .arg(root.path().join("must-not-run"))
        .arg("--database")
        .arg(root.path().join("db"))
        .args(["--max-db-age-hours", "24", "--format", "json"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(3));
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["status"], "incomplete");
    assert_eq!(report["publication_authorized"], false);
    assert!(!report["problems"].as_array().unwrap().is_empty());
    assert_eq!(report["problems"][0]["category"], "input");
}

#[test]
fn release_gate_keeps_input_failures_private_and_never_writes_a_passing_receipt() {
    let root = tempfile::tempdir().unwrap();
    let evidence = root.path().join("evidence");
    let output = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .args(["release-gate", "--inventory"])
        .arg(root.path().join("missing-inventory.json"))
        .arg("--sboms")
        .arg(root.path().join("sboms.json"))
        .arg("--sbom-directory")
        .arg(root.path())
        .arg("--grype")
        .arg(root.path().join("must-not-run"))
        .arg("--database")
        .arg(root.path().join("db"))
        .args([
            "--max-db-age-hours",
            "24",
            "--release-tag",
            "v0.1.0-rc1",
            "--controller-revision",
        ])
        .arg("a".repeat(40))
        .arg("--ignore-config")
        .arg(root.path().join("grype-ignore.yaml"))
        .arg("--reviewed-policy-sha256")
        .arg("b".repeat(64))
        .arg("--output-directory")
        .arg(&evidence)
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(3),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let summary: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(summary["status"], "incomplete");
    assert_eq!(summary["publication_authorized"], false);
    assert!(!String::from_utf8_lossy(&output.stdout).contains("missing-inventory"));
    let assessment: Value =
        serde_json::from_slice(&fs::read(evidence.join("assessment.json")).unwrap()).unwrap();
    assert_eq!(assessment["status"], "incomplete");
    assert!(!evidence.join("gate.json").exists());
}

#[cfg(unix)]
#[test]
fn release_gate_passes_ignore_rules_merges_native_sarif_and_checks_policy_hash() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let db = root.join("db");
    fs::create_dir_all(db.join("6")).unwrap();
    fs::write(db.join("6/vulnerability.db"), b"fixture").unwrap();
    let scanner = root.join("grype");
    // Fake Grype checks that our ignore rule arrived in --config, emits both JSON and SARIF files.
    fs::write(
        &scanner,
        format!(
            r#"#!/bin/sh
set -eu
cfg="$2"
case "$3" in
version) echo '{{"application":"grype","version":"0.121.3"}}' ;;
db) printf '{{"valid":true,"schemaVersion":"v6.1","path":"{}/6/vulnerability.db","built":"%s"}}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ;;
sbom:*)
  grep -q 'CVE-2026-IGNORED' "$cfg"
  json_out="${{5#json=}}"
  sarif_out="${{7#sarif=}}"
  echo '{{"descriptor":{{"name":"grype","version":"0.121.3"}},"matches":[],"ignoredMatches":[{{"appliedIgnoreRules":[]}}]}}' > "$json_out"
  echo '{{"version":"2.1.0","runs":[{{"tool":{{"driver":{{"name":"grype","version":"0.121.3","rules":[{{"id":"CVE-HIGH-pkg"}},{{"id":"CVE-MED-pkg"}}]}}}},"results":[{{"ruleId":"CVE-HIGH-pkg","level":"error","message":{{"text":"high"}},"locations":[{{"physicalLocation":{{"artifactLocation":{{"uri":""}}}}}}]}},{{"ruleId":"CVE-MED-pkg","level":"warning","message":{{"text":"med"}},"locations":[{{"physicalLocation":{{"artifactLocation":{{"uri":""}}}}}}]}}]}}]}}' > "$sarif_out"
  ;;
*) exit 1 ;;
esac
"#,
            db.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&scanner, fs::Permissions::from_mode(0o755)).unwrap();

    let sbom = serde_json::to_vec(&json!({
        "spdxVersion": "SPDX-2.3",
        "SPDXID": "SPDXRef-DOCUMENT",
        "packages": [{
            "SPDXID": "SPDXRef-1",
            "name": "openssl",
            "versionInfo": "3.0.13",
            "externalRefs": [{"referenceType": "purl", "referenceLocator": "pkg:deb/debian/openssl@3.0.13"}]
        }]
    }))
    .unwrap();
    let sbom_sha = nemoclaw_build::hex(&Sha256::digest(&sbom));
    let amd64 = format!("sha256:{}", "1".repeat(64));
    let arm64 = format!("sha256:{}", "2".repeat(64));
    let repo = "ghcr.io/nvidia/nemoclaw/v1/hermes";
    fs::write(root.join("hermes-amd64.spdx.json"), &sbom).unwrap();
    fs::write(root.join("hermes-arm64.spdx.json"), &sbom).unwrap();
    let inventory = root.join("inventory.json");
    let sboms = root.join("sboms.json");
    fs::write(
        &inventory,
        serde_json::to_vec(&json!([{
            "name": "hermes",
            "repository": repo,
            "index_digest": format!("sha256:{}", "3".repeat(64)),
            "manifests": {"manifests": [
                {"digest": amd64, "platform": {"os": "linux", "architecture": "amd64"}},
                {"digest": arm64, "platform": {"os": "linux", "architecture": "arm64"}}
            ]}
        }]))
        .unwrap(),
    )
    .unwrap();
    fs::write(
        &sboms,
        serde_json::to_vec(&json!([
            {"reference": format!("{repo}@{amd64}"), "platform": "linux/amd64", "asset": "hermes-amd64.spdx.json", "sha256": sbom_sha},
            {"reference": format!("{repo}@{arm64}"), "platform": "linux/arm64", "asset": "hermes-arm64.spdx.json", "sha256": sbom_sha}
        ]))
        .unwrap(),
    )
    .unwrap();
    let ignore_yaml = b"ignore:\n  - { vulnerability: CVE-2026-IGNORED, package: { name: foo, version: '1.0' } }\n";
    let ignore_path = root.join("grype-ignore.yaml");
    fs::write(&ignore_path, ignore_yaml).unwrap();
    let ignore_sha = nemoclaw_build::hex(&Sha256::digest(ignore_yaml));

    let out_dir = root.join("gate-ok");
    let ok = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .args(["release-gate", "--inventory"])
        .arg(&inventory)
        .arg("--sboms")
        .arg(&sboms)
        .arg("--sbom-directory")
        .arg(&root)
        .arg("--grype")
        .arg(&scanner)
        .arg("--database")
        .arg(&db)
        .args([
            "--max-db-age-hours",
            "72",
            "--release-tag",
            "v0.1.0",
            "--controller-revision",
        ])
        .arg("a".repeat(40))
        .arg("--ignore-config")
        .arg(&ignore_path)
        .arg("--reviewed-policy-sha256")
        .arg(&ignore_sha)
        .arg("--output-directory")
        .arg(&out_dir)
        .output()
        .unwrap();
    assert!(
        ok.status.success(),
        "{}",
        String::from_utf8_lossy(&ok.stderr)
    );
    let receipt: Value =
        serde_json::from_slice(&fs::read(out_dir.join("gate.json")).unwrap()).unwrap();
    assert_eq!(receipt["ignore_config_sha256"], ignore_sha);
    let sarif: Value =
        serde_json::from_slice(&fs::read(out_dir.join("assessment.sarif")).unwrap()).unwrap();
    assert_eq!(
        sarif["runs"][0]["automationDetails"]["id"],
        "nemoclaw-v1-images/v0.1.0/"
    );
    assert_eq!(sarif["runs"][0]["results"].as_array().unwrap().len(), 2);
    assert_eq!(
        sarif["runs"][0]["tool"]["driver"]["rules"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // Mismatched reviewed checksum fails closed without writing gate.json.
    let bad_dir = root.join("gate-bad");
    let bad = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .args(["release-gate", "--inventory"])
        .arg(&inventory)
        .arg("--sboms")
        .arg(&sboms)
        .arg("--sbom-directory")
        .arg(&root)
        .arg("--grype")
        .arg(&scanner)
        .arg("--database")
        .arg(&db)
        .args([
            "--max-db-age-hours",
            "72",
            "--release-tag",
            "v0.1.0",
            "--controller-revision",
        ])
        .arg("a".repeat(40))
        .arg("--ignore-config")
        .arg(&ignore_path)
        .arg("--reviewed-policy-sha256")
        .arg("0".repeat(64))
        .arg("--output-directory")
        .arg(&bad_dir)
        .output()
        .unwrap();
    assert_eq!(bad.status.code(), Some(3));
    assert!(!bad_dir.join("gate.json").exists());
}

#[test]
fn monitoring_before_the_first_stable_release_emits_an_empty_matrix() {
    let root = tempfile::tempdir().unwrap();
    let manifest = root.path().join("supported.json");
    fs::write(&manifest, br#"[]"#).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .args(["release-monitor-plan", "--releases"])
        .arg(&manifest)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap(),
        json!({"include":[]})
    );
}

fn image_blob(root: &Path, bytes: &[u8], media_type: &str) -> Value {
    let hash = nemoclaw_build::hex(&Sha256::digest(bytes));
    fs::write(root.join("blobs/sha256").join(&hash), bytes).unwrap();
    json!({"mediaType":media_type,"digest":format!("sha256:{hash}"),"size":bytes.len()})
}

/// Metadata-only OCI images exercise image catalogers without starting a workload.
fn fixture_image(root: &Path, variant: &str) -> Value {
    let fixed = variant != "vulnerable";
    let files = if variant == "safe" {
        vec![("Cargo.lock", "version = 3\n[[package]]\nname = \"nemoclaw-scan-contract-fixture\"\nversion = \"1.0.0\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n".into())]
    } else {
        let (npm, python, rust, deb) = if fixed {
            ("4.17.21", "1.26.5", "1.5.5", "3.0.13-1~deb12u1")
        } else {
            ("4.17.20", "1.26.4", "1.5.4", "3.0.11-1~deb12u2")
        };
        vec![
            (
                "node_modules/lodash/package.json",
                json!({"name":"lodash","version":npm,"license":"MIT"}).to_string(),
            ),
            (
                "site-packages/urllib3.dist-info/METADATA",
                format!("Metadata-Version: 2.1\nName: urllib3\nVersion: {python}\n"),
            ),
            (
                "Cargo.lock",
                format!(
                    "version = 3\n[[package]]\nname = \"regex\"\nversion = \"{rust}\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n"
                ),
            ),
            (
                "etc/os-release",
                "ID=debian\nVERSION_ID=12\nVERSION_CODENAME=bookworm\n".into(),
            ),
            (
                "var/lib/dpkg/status",
                format!(
                    "Package: openssl\nStatus: install ok installed\nArchitecture: amd64\nSource: openssl\nVersion: {deb}\nDescription: Metadata-only fixture\n\n"
                ),
            ),
        ]
    };
    let mut layer = tar::Builder::new(Vec::new());
    for (name, contents) in files {
        let mut header = tar::Header::new_gnu();
        header.set_size(contents.len() as u64);
        header.set_mode(0o444);
        header.set_uid(10001);
        header.set_gid(10001);
        header.set_mtime(0);
        header.set_cksum();
        layer
            .append_data(&mut header, name, contents.as_bytes())
            .unwrap();
    }
    layer.finish().unwrap();
    fs::create_dir_all(root.join("blobs/sha256")).unwrap();
    let layer = image_blob(
        root,
        &layer.into_inner().unwrap(),
        "application/vnd.oci.image.layer.v1.tar",
    );
    let manifests: Vec<_> = ["amd64", "arm64"].into_iter().map(|architecture| {
        let config = image_blob(root, &serde_json::to_vec(&json!({"architecture":architecture,"os":"linux","config":{},"rootfs":{"type":"layers","diff_ids":[layer["digest"]]}})).unwrap(), "application/vnd.oci.image.config.v1+json");
        let mut manifest = image_blob(root, &serde_json::to_vec(&json!({"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json","config":config,"layers":[layer]})).unwrap(), "application/vnd.oci.image.manifest.v1+json");
        manifest["platform"] = json!({"os":"linux","architecture":architecture});
        manifest
    }).collect();
    let index = json!({"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":manifests});
    fs::write(root.join("index.json"), serde_json::to_vec(&index).unwrap()).unwrap();
    fs::write(
        root.join("oci-layout"),
        br#"{"imageLayoutVersion":"1.0.0"}"#,
    )
    .unwrap();
    index
}

#[test]
#[ignore = "requires verified Syft 1.57.1, Grype 0.121.3, and a prepared advisory database"]
fn real_image_catalogs_retain_four_ecosystems_and_targeted_fixes() {
    let syft = std::env::var("NEMOCLAW_TEST_SYFT").unwrap();
    let grype = std::env::var("NEMOCLAW_TEST_GRYPE").unwrap();
    let database = std::env::var("NEMOCLAW_TEST_GRYPE_DB").unwrap();
    let version = Command::new(&syft)
        .env_clear()
        .args(["version", "-o", "json"])
        .output()
        .unwrap();
    assert!(version.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&version.stdout).unwrap()["version"],
        "1.57.1"
    );
    let root = tempfile::tempdir().unwrap();
    let mut reports = Vec::new();
    let exceptions = root.path().join("grype-ignore.yaml");
    let policy = b"ignore: []\n";
    fs::write(&exceptions, policy).unwrap();
    let policy_sha256 = nemoclaw_build::hex(&Sha256::digest(policy));
    for variant in ["vulnerable", "fixed", "safe"] {
        let image = root.path().join(variant);
        let index = fixture_image(&image, variant);
        let index_digest = format!(
            "sha256:{}",
            nemoclaw_build::hex(&Sha256::digest(fs::read(image.join("index.json")).unwrap()))
        );
        let repository = format!("fixture.invalid/candidates/{variant}");
        let mut mapping = Vec::new();
        for manifest in index["manifests"].as_array().unwrap() {
            let architecture = manifest["platform"]["architecture"].as_str().unwrap();
            let platform = format!("linux/{architecture}");
            let asset = format!("{variant}-{architecture}.spdx.json");
            let spdx = root.path().join(&asset);
            // Match the Docker image-ID source name and version used by native PR builds.
            let digest = manifest["digest"].as_str().unwrap();
            let descriptor: Value = serde_json::from_slice(
                &fs::read(
                    image
                        .join("blobs/sha256")
                        .join(digest.trim_start_matches("sha256:")),
                )
                .unwrap(),
            )
            .unwrap();
            let image_id = descriptor["config"]["digest"]
                .as_str()
                .unwrap()
                .trim_start_matches("sha256:");
            if variant == "safe" {
                let artifact = root
                    .path()
                    .join(format!("pr-sboms/pr-sboms-agents-linux_{architecture}"));
                fs::create_dir_all(&artifact).unwrap();
                fs::write(
                    artifact.join(format!("safe-{architecture}.image-id")),
                    format!("sha256:{image_id}"),
                )
                .unwrap();
            }
            let output = Command::new(&syft)
                .env_clear()
                .env("SYFT_CHECK_FOR_APP_UPDATE", "false")
                .arg(format!("oci-dir:{}", image.display()))
                .args([
                    "--source-name",
                    "sha256",
                    "--source-version",
                    image_id,
                    "--platform",
                    &platform,
                    "--select-catalogers",
                    "+rust-cargo-lock-cataloger",
                    "-o",
                ])
                .arg(format!("spdx-json={}", spdx.display()))
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "Syft failed for {variant}/{architecture}"
            );
            mapping.push(json!({"reference":format!("{repository}@{digest}"),"platform":platform,"asset":asset,"sha256":nemoclaw_build::hex(&Sha256::digest(fs::read(&spdx).unwrap()))}));
        }
        let inventory = root.path().join("inventory.json");
        let sboms = root.path().join("sboms.json");
        fs::write(
            &inventory,
            serde_json::to_vec(
                &json!([{"name":variant,"repository":repository,"index_digest":index_digest,"manifests":index}]),
            )
            .unwrap(),
        )
        .unwrap();
        fs::write(&sboms, serde_json::to_vec(&mapping).unwrap()).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
            .arg("release-assess")
            .arg("--inventory")
            .arg(&inventory)
            .arg("--sboms")
            .arg(&sboms)
            .arg("--sbom-directory")
            .arg(root.path())
            .arg("--grype")
            .arg(&grype)
            .arg("--database")
            .arg(&database)
            .args([
                "--max-db-age-hours",
                "72",
                "--format",
                "json",
                "--ignore-config",
            ])
            .arg(&exceptions)
            .output()
            .unwrap();
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        match variant {
            "safe" => assert_eq!(output.status.code(), Some(0), "{report}"),
            "vulnerable" => assert_eq!(output.status.code(), Some(2), "{report}"),
            _ => assert!(matches!(output.status.code(), Some(0 | 2)), "{report}"),
        }
        assert_eq!(report["publication_authorized"], false);
        assert!(report["problems"].as_array().unwrap().is_empty());
        let gate_directory = root.path().join(format!("{variant}-gate"));
        let gate = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
            .arg("release-gate")
            .arg("--inventory")
            .arg(&inventory)
            .arg("--sboms")
            .arg(&sboms)
            .arg("--sbom-directory")
            .arg(root.path())
            .arg("--grype")
            .arg(&grype)
            .arg("--database")
            .arg(&database)
            .args([
                "--max-db-age-hours",
                "24",
                "--release-tag",
                "v0.1.0-rc1",
                "--controller-revision",
            ])
            .arg("a".repeat(40))
            .arg("--ignore-config")
            .arg(&exceptions)
            .arg("--reviewed-policy-sha256")
            .arg(&policy_sha256)
            .arg("--output-directory")
            .arg(&gate_directory)
            .output()
            .unwrap();
        assert_eq!(
            gate.status.code(),
            output.status.code(),
            "{}",
            String::from_utf8_lossy(&gate.stderr)
        );
        let receipt: Value =
            serde_json::from_slice(&fs::read(gate_directory.join("gate.json")).unwrap()).unwrap();
        assert_eq!(receipt["publication_authorized"], false);
        assert_eq!(
            receipt["assessment_sha256"],
            nemoclaw_build::hex(&Sha256::digest(
                fs::read(gate_directory.join("assessment.json")).unwrap()
            ))
        );
        assert_eq!(
            receipt["inventory_sha256"],
            nemoclaw_build::hex(&Sha256::digest(fs::read(&inventory).unwrap()))
        );
        assert_eq!(
            receipt["sboms_sha256"],
            nemoclaw_build::hex(&Sha256::digest(fs::read(&sboms).unwrap()))
        );
        assert_eq!(receipt["ignore_config_sha256"], policy_sha256);
        let sarif: Value =
            serde_json::from_slice(&fs::read(gate_directory.join("assessment.sarif")).unwrap())
                .unwrap();
        assert_eq!(
            sarif["runs"][0]["invocations"][0]["executionSuccessful"],
            true
        );
        assert_eq!(
            sarif["runs"][0]["results"].as_array().unwrap().len(),
            report["subjects"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|s| s["findings"].as_array().unwrap())
                .filter(|finding| matches!(finding["severity"].as_str(), Some("High" | "Critical")))
                .count()
        );
        reports.push(report);
    }
    let catalogs = root.path().join("pr-sboms");
    for arch in ["amd64", "arm64"] {
        let artifact = catalogs.join(format!("pr-sboms-agents-linux_{arch}"));
        let file = format!("safe-{arch}.spdx.json");
        fs::copy(root.path().join(&file), artifact.join(file)).unwrap();
    }
    let assess_pr = || assess_pr_images(root.path(), Path::new(&grype), Path::new(&database));
    let clean = assess_pr();
    assert!(
        clean.status.success(),
        "{}{}",
        String::from_utf8_lossy(&clean.stdout),
        String::from_utf8_lossy(&clean.stderr)
    );
    fs::write(
        catalogs.join("pr-sboms-agents-linux_amd64/safe-amd64.image-id"),
        format!("sha256:{}", "0".repeat(64)),
    )
    .unwrap();
    let mismatch = assess_pr();
    assert_eq!(mismatch.status.code(), Some(3));
    assert!(
        String::from_utf8_lossy(&mismatch.stderr)
            .contains("SBOM does not describe the built image for safe on linux/amd64"),
        "{}",
        String::from_utf8_lossy(&mismatch.stderr)
    );
    let targets = [
        ("lodash", "CVE-2021-23337"),
        ("urllib3", "CVE-2021-33503"),
        ("regex", "CVE-2022-24713"),
        ("openssl", "CVE-2023-5678"),
    ];
    for (index, report) in reports[..2].iter().enumerate() {
        for subject in report["subjects"].as_array().unwrap() {
            for (package, advisory) in targets {
                let found = subject["findings"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|finding| {
                        finding["package"] == package
                            && (finding["advisory"] == advisory
                                || finding["aliases"]
                                    .as_array()
                                    .unwrap()
                                    .iter()
                                    .any(|alias| alias == advisory))
                    });
                assert_eq!(found, index == 0, "{package}/{advisory} in {subject}");
            }
        }
    }
}
