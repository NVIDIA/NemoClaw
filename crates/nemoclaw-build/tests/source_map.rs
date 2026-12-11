// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Behavioral tests for release source-delivery map generation, validation, and
//! runtime supervisor linker-map verification (#15022).

use flate2::{Compression, write::GzEncoder};
use nemoclaw_build::source_map::{
    CheckArgs, GenerateArgs, SupervisorArgs, check, generate, verify_supervisor,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, io::Write, path::Path};

fn sha256_hex(bytes: &[u8]) -> String {
    nemoclaw_build::hex(&Sha256::digest(bytes))
}

fn write_json(path: &Path, value: &Value) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, serde_json::to_vec_pretty(value).unwrap()).unwrap();
}

fn build_fixture(dir: &Path, python_base: &str, deb_purl: &str) -> GenerateArgs {
    let root = dir.join("repo");
    fs::create_dir_all(root.join("image/fabric")).unwrap();
    fs::create_dir_all(root.join("image/vllm")).unwrap();
    fs::write(
        root.join("image/fabric/Dockerfile"),
        format!("ARG PYTHON_IMAGE={python_base}\n"),
    )
    .unwrap();
    fs::write(
        root.join("image/vllm/Dockerfile"),
        "FROM vllm/vllm-openai@sha256:20fdb089454afbb324efa4110a2c025ff7b27cc1a086e07aa580b18df8ad1ce1\n",
    )
    .unwrap();

    let (cd, vd) = (
        format!("sha256:{}", "a".repeat(64)),
        format!("sha256:{}", "b".repeat(64)),
    );
    write_json(
        &dir.join("inventory.json"),
        &json!([
            {"name": "codex", "repository": "ghcr.io/nvidia/nemoclaw/v1/codex", "index_digest": format!("sha256:{}", "1".repeat(64)),
             "manifests": {"manifests": [{"digest": cd, "platform": {"os": "linux", "architecture": "amd64"}}]}},
            {"name": "vllm", "repository": "ghcr.io/nvidia/nemoclaw/v1/vllm", "index_digest": format!("sha256:{}", "2".repeat(64)),
             "manifests": {"manifests": [{"digest": vd, "platform": {"os": "linux", "architecture": "amd64"}}]}}
        ]),
    );

    let sbom_dir = dir.join("sboms");
    fs::create_dir_all(&sbom_dir).unwrap();
    let codex_sbom = serde_json::to_vec(&json!({
        "spdxVersion": "SPDX-2.3", "SPDXID": "SPDXRef-DOCUMENT",
        "packages": [
            {"SPDXID": "SPDXRef-img", "primaryPackagePurpose": "CONTAINER", "name": "codex"},
            {"SPDXID": "SPDXRef-deb", "name": "libacl1", "versionInfo": "2.3.2-2",
             "externalRefs": [{"referenceType": "purl", "referenceLocator": deb_purl}]}
        ]
    }))
    .unwrap();
    let vllm_sbom = serde_json::to_vec(&json!({
        "spdxVersion": "SPDX-2.3", "SPDXID": "SPDXRef-DOCUMENT",
        "packages": [
            {"SPDXID": "SPDXRef-img", "primaryPackagePurpose": "CONTAINER", "name": "vllm"},
            {"SPDXID": "SPDXRef-cuda", "name": "cuda-cudart-13-0", "versionInfo": "13.0.96-1",
             "externalRefs": [{"referenceType": "purl", "referenceLocator": "pkg:deb/ubuntu/cuda-cudart-13-0@13.0.96-1?arch=amd64&upstream=cuda-cudart"}]}
        ]
    })).unwrap();
    fs::write(sbom_dir.join("codex.spdx.json"), &codex_sbom).unwrap();
    fs::write(sbom_dir.join("vllm.spdx.json"), &vllm_sbom).unwrap();
    write_json(
        &dir.join("sboms.json"),
        &json!([
            {"platform": "linux/amd64", "reference": format!("ghcr.io/nvidia/nemoclaw/v1/codex@{cd}"), "asset": "codex.spdx.json", "sha256": sha256_hex(&codex_sbom)},
            {"platform": "linux/amd64", "reference": format!("ghcr.io/nvidia/nemoclaw/v1/vllm@{vd}"), "asset": "vllm.spdx.json", "sha256": sha256_hex(&vllm_sbom)}
        ]),
    );
    write_json(
        &dir.join("version-pins.json"),
        &json!({"release": "v0.1.1", "components": {}}),
    );
    write_json(
        &dir.join("versions.json"),
        &json!({"imageSources": {"fabric": {}, "vllm": {}}}),
    );
    write_json(
        &dir.join("refs.json"),
        &json!({
            "schema_version": 1, "seeded_from_release": "v0.1.0",
            "tracking_issue": "https://github.com/NVIDIA/NemoClaw/issues/15077",
            "defaults": {"verified_limit": "sig unchecked", "supplier_disposition": "tracked", "earlier_evidence_url": "https://example.test"},
            "delivery": {"release_assets_url_template": "https://github.com/NVIDIA/NemoClaw/releases/tag/{tag}", "retention": "No scheduled expiry."},
            "bases": {
                "python:3.14.10-slim-trixie@sha256:22eafb370920ad8b429e0aec3fff433e0669968519f5d60469d83729c138b28b": {"status": "verified"},
                "vllm/vllm-openai@sha256:20fdb089454afbb324efa4110a2c025ff7b27cc1a086e07aa580b18df8ad1ce1": {"status": "verified"}
            },
            "relinking_materials": {},
            "os_sources": {
                "debian/acl@2.3.2-2": ["verified", "https://snapshot.debian.org/file/abc", "1f42130ccb5442fe2db2aee1dcc03c51a31512dd2519a38e8fc9270c5abbc807", 3],
                "ubuntu/cuda-cudart@13.0.96-1": ["supplier_gap", "Disposition / tracking", "vLLM CUDA ancestor", "Supplier classification open"]
            }
        }),
    );
    let sup_dir = dir.join("sup");
    write_json(
        &sup_dir.join("amd64.json"),
        &json!({
            "platform": "linux/amd64", "executable": "/usr/local/bin/nemoclaw-runtime",
            "executable_sha256": "e".repeat(64), "source_archive": "/opt/nemoclaw/source/supervisor-source.tar.gz",
            "source_archive_sha256": "f".repeat(64), "lockfile": "/opt/nemoclaw/source/supervisor/Cargo.lock",
            "lockfile_sha256": "9".repeat(64), "linker_map": "nemoclaw-runtime.map.gz", "linker_map_sha256": "8".repeat(64)
        }),
    );

    GenerateArgs {
        inventory: dir.join("inventory.json"),
        sboms: dir.join("sboms.json"),
        sbom_directory: sbom_dir,
        version_pins: dir.join("version-pins.json"),
        versions: dir.join("versions.json"),
        references: dir.join("refs.json"),
        root,
        supervisor_evidence: Some(sup_dir),
        previous: None,
        tag: "v0.1.1".into(),
        output: None,
        summary_output: None,
    }
}

#[test]
fn source_map_reuses_unchanged_references_and_distinguishes_supplier_gaps() {
    let dir = tempfile::tempdir().unwrap();
    let args = build_fixture(
        dir.path(),
        "python:3.14.10-slim-trixie@sha256:22eafb370920ad8b429e0aec3fff433e0669968519f5d60469d83729c138b28b",
        "pkg:deb/debian/libacl1@2.3.2-2%2Bb1?arch=amd64&upstream=acl%402.3.2-2",
    );
    let (map_json, _) = generate(&args).unwrap();
    let map: Value = serde_json::from_str(&map_json).unwrap();
    assert_eq!(
        map["os_sources"]["debian/acl@2.3.2-2"]["status"],
        "verified"
    );
    assert_eq!(
        map["os_sources"]["debian/acl@2.3.2-2"]["reused_from"],
        "v0.1.0"
    );
    assert_eq!(
        map["os_sources"]["ubuntu/cuda-cudart@13.0.96-1"]["status"],
        "supplier_gap"
    );

    let map_path = dir.path().join("source-map.json");
    fs::write(&map_path, &map_json).unwrap();
    check(&CheckArgs {
        source_map: map_path,
        inventory: args.inventory,
        sboms: args.sboms,
        require_supervisor_evidence: true,
        strict: true,
    })
    .unwrap();
}

#[test]
fn source_map_detects_missing_and_stale_references_and_fails_strict_check() {
    let dir = tempfile::tempdir().unwrap();
    let args = build_fixture(
        dir.path(),
        "python:3.14.11-slim-trixie@sha256:4f5e968fa5626f4e8cd05b669f930d985d25643c98017d71e4a013f42c5debe0",
        "pkg:deb/debian/libacl1@2.3.2-3?arch=amd64&upstream=acl%402.3.2-3",
    );
    let (map_json, _) = generate(&args).unwrap();
    let map: Value = serde_json::from_str(&map_json).unwrap();
    assert_eq!(map["os_sources"]["debian/acl@2.3.2-3"]["status"], "missing");
    assert!(
        map["stale_references"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["key"] == "debian/acl@2.3.2-2")
    );

    let map_path = dir.path().join("source-map.json");
    fs::write(&map_path, &map_json).unwrap();
    assert!(
        check(&CheckArgs {
            source_map: map_path,
            inventory: args.inventory,
            sboms: args.sboms,
            require_supervisor_evidence: true,
            strict: true,
        })
        .is_err()
    );
}

#[test]
fn supervisor_verification_traces_linked_crate_and_rejects_mismatch_or_missing_record() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, lockfile, map_path, evidence) = (
        dir.path().join("nemoclaw-runtime"),
        dir.path().join("Cargo.lock"),
        dir.path().join("nemoclaw-runtime.map.gz"),
        dir.path().join("supervisor-evidence.json"),
    );
    let exe_bytes = b"fake-elf-supervisor-binary";
    let lock_text = "version = 4\n\n[[package]]\nname = \"aho-corasick\"\nversion = \"1.1.3\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n";
    let map_text = "LOAD /target/release/build/unused/11111111/out/libunused-11111111.rlib\n\
                    /usr/local/rustup/lib/rustlib/libcore-95408210eb592d8d.rlib(core.o)\n\
                    /target/release/build/aho-corasick/160f42a8c4d20d17/out/libaho_corasick-160f42a8c4d20d17.rlib(aho_corasick.o)\n";
    fs::write(&exe, exe_bytes).unwrap();
    fs::write(&lockfile, lock_text).unwrap();
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(map_text.as_bytes()).unwrap();
    let gz_bytes = gz.finish().unwrap();
    fs::write(&map_path, &gz_bytes).unwrap();
    write_json(
        &evidence,
        &json!({
            "platform": "linux/amd64", "executable_sha256": sha256_hex(exe_bytes),
            "source_archive_sha256": "1".repeat(64), "lockfile_sha256": sha256_hex(lock_text.as_bytes()),
            "linker_map_sha256": sha256_hex(map_text.as_bytes()), "linker_map_gz_sha256": sha256_hex(&gz_bytes)
        }),
    );

    let traced: Value = serde_json::from_str(
        &verify_supervisor(&SupervisorArgs {
            executable: exe.clone(),
            evidence: evidence.clone(),
            lockfile: lockfile.clone(),
            linker_map: map_path.clone(),
            crate_name: Some("aho-corasick".into()),
        })
        .unwrap(),
    )
    .unwrap();
    assert_eq!(traced["traced_component"]["version"], "1.1.3");
    assert_eq!(
        traced["traced_component"]["source"],
        "registry+https://github.com/rust-lang/crates.io-index"
    );

    let bad_exe = dir.path().join("tampered");
    fs::write(&bad_exe, b"tampered").unwrap();
    assert!(
        verify_supervisor(&SupervisorArgs {
            executable: bad_exe,
            evidence: evidence.clone(),
            lockfile: lockfile.clone(),
            linker_map: map_path.clone(),
            crate_name: None,
        })
        .is_err()
    );
    assert!(
        verify_supervisor(&SupervisorArgs {
            executable: exe,
            evidence: dir.path().join("missing.json"),
            lockfile,
            linker_map: map_path,
            crate_name: None,
        })
        .is_err()
    );
}
