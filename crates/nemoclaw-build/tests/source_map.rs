// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Behavioral tests for release source-delivery map generation, validation, and
//! runtime supervisor linker-map verification (#15022).

use flate2::{Compression, write::GzEncoder};
use nemoclaw_build::source_map::{
    CheckInputs, GenerateInputs, SupervisorInputs, check, generate, verify_supervisor,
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

fn fixture_workspace(
    dir: &Path,
    python_base: &str,
    deb_purls: &[&str],
    include_supervisor: bool,
) -> (std::path::PathBuf, std::path::PathBuf) {
    let root = dir.join("repo");
    fs::create_dir_all(root.join("image/fabric")).unwrap();
    fs::create_dir_all(root.join("image/vllm")).unwrap();
    fs::write(
        root.join("image/fabric/Dockerfile"),
        format!("ARG PYTHON_IMAGE={python_base}\nFROM ${{PYTHON_IMAGE}} AS base\n"),
    )
    .unwrap();
    fs::write(
        root.join("image/vllm/Dockerfile"),
        "FROM vllm/vllm-openai@sha256:20fdb089454afbb324efa4110a2c025ff7b27cc1a086e07aa580b18df8ad1ce1\n",
    )
    .unwrap();

    let codex_digest = format!("sha256:{}", "a".repeat(64));
    let vllm_digest = format!("sha256:{}", "b".repeat(64));
    let inventory = json!([
        {
            "name": "codex",
            "repository": "ghcr.io/nvidia/nemoclaw/v1/codex",
            "index_digest": format!("sha256:{}", "1".repeat(64)),
            "manifests": {
                "manifests": [{
                    "digest": codex_digest,
                    "platform": {"os": "linux", "architecture": "amd64"}
                }]
            }
        },
        {
            "name": "vllm",
            "repository": "ghcr.io/nvidia/nemoclaw/v1/vllm",
            "index_digest": format!("sha256:{}", "2".repeat(64)),
            "manifests": {
                "manifests": [{
                    "digest": vllm_digest,
                    "platform": {"os": "linux", "architecture": "amd64"}
                }]
            }
        }
    ]);
    write_json(&dir.join("inventory.json"), &inventory);

    let sbom_dir = dir.join("sboms");
    fs::create_dir_all(&sbom_dir).unwrap();
    let mut codex_pkgs = vec![json!({
        "SPDXID": "SPDXRef-image",
        "primaryPackagePurpose": "CONTAINER",
        "name": "codex",
        "checksums": [{"algorithm": "SHA256", "checksumValue": "a".repeat(64)}]
    })];
    for (idx, purl) in deb_purls.iter().enumerate() {
        codex_pkgs.push(json!({
            "SPDXID": format!("SPDXRef-deb-{idx}"),
            "name": format!("pkg-{idx}"),
            "versionInfo": "1.0",
            "licenseDeclared": "MIT",
            "downloadLocation": "NOASSERTION",
            "externalRefs": [{"referenceType": "purl", "referenceLocator": purl}]
        }));
    }
    codex_pkgs.push(json!({
        "SPDXID": "SPDXRef-py-1",
        "name": "orjson",
        "versionInfo": "3.13.0",
        "licenseDeclared": "Apache-2.0 OR MIT",
        "downloadLocation": "https://pypi.org/project/orjson/",
        "externalRefs": [{"referenceType": "purl", "referenceLocator": "pkg:pypi/orjson@3.13.0"}]
    }));
    let codex_sbom = json!({
        "spdxVersion": "SPDX-2.3",
        "SPDXID": "SPDXRef-DOCUMENT",
        "packages": codex_pkgs,
        "relationships": [{"spdxElementId": "SPDXRef-DOCUMENT", "relationshipType": "DESCRIBES", "relatedSpdxElement": "SPDXRef-image"}]
    });
    let codex_asset = format!("codex-linux-amd64-{}.spdx.json", "a".repeat(64));
    let codex_bytes = serde_json::to_vec(&codex_sbom).unwrap();
    fs::write(sbom_dir.join(&codex_asset), &codex_bytes).unwrap();

    let vllm_sbom = json!({
        "spdxVersion": "SPDX-2.3",
        "SPDXID": "SPDXRef-DOCUMENT",
        "packages": [
            {
                "SPDXID": "SPDXRef-image",
                "primaryPackagePurpose": "CONTAINER",
                "name": "vllm",
                "checksums": [{"algorithm": "SHA256", "checksumValue": "b".repeat(64)}]
            },
            {
                "SPDXID": "SPDXRef-cuda",
                "name": "cuda-cudart-13-0",
                "versionInfo": "13.0.96-1",
                "licenseDeclared": "NOASSERTION",
                "downloadLocation": "NOASSERTION",
                "externalRefs": [{"referenceType": "purl", "referenceLocator": "pkg:deb/ubuntu/cuda-cudart-13-0@13.0.96-1?arch=amd64&upstream=cuda-cudart"}]
            }
        ],
        "relationships": [{"spdxElementId": "SPDXRef-DOCUMENT", "relationshipType": "DESCRIBES", "relatedSpdxElement": "SPDXRef-image"}]
    });
    let vllm_asset = format!("vllm-linux-amd64-{}.spdx.json", "b".repeat(64));
    let vllm_bytes = serde_json::to_vec(&vllm_sbom).unwrap();
    fs::write(sbom_dir.join(&vllm_asset), &vllm_bytes).unwrap();

    write_json(
        &dir.join("sboms.json"),
        &json!([
            {
                "platform": "linux/amd64",
                "reference": format!("ghcr.io/nvidia/nemoclaw/v1/codex@{codex_digest}"),
                "asset": codex_asset,
                "sha256": sha256_hex(&codex_bytes)
            },
            {
                "platform": "linux/amd64",
                "reference": format!("ghcr.io/nvidia/nemoclaw/v1/vllm@{vllm_digest}"),
                "asset": vllm_asset,
                "sha256": sha256_hex(&vllm_bytes)
            }
        ]),
    );

    write_json(
        &dir.join("version-pins.json"),
        &json!({
            "release": "v0.1.1",
            "components": {
                "fabric": {
                    "version": "1b200fa125a43168538a234be079c8510d75ccfb",
                    "source": {
                        "url": "https://codeload.github.com/NVIDIA/NeMo-Fabric/tar.gz/1b200fa125a43168538a234be079c8510d75ccfb",
                        "sha256": "c".repeat(64)
                    }
                }
            }
        }),
    );

    write_json(
        &dir.join("versions.json"),
        &json!({
            "imageSources": {
                "fabric": {
                    "fabric.tar.gz": {
                        "url": "https://codeload.github.com/NVIDIA/NeMo-Fabric/tar.gz/1b200fa125a43168538a234be079c8510d75ccfb",
                        "sha256": "c".repeat(64)
                    }
                },
                "vllm": {
                    "orjson-source.tar.gz": {
                        "url": "https://files.pythonhosted.org/packages/orjson-3.13.0.tar.gz",
                        "sha256": "d".repeat(64)
                    }
                }
            }
        }),
    );

    write_json(
        &dir.join("source-references.json"),
        &json!({
            "schema_version": 1,
            "seeded_from_release": "v0.1.0",
            "tracking_issue": "https://github.com/NVIDIA/NemoClaw/issues/15077",
            "delivery": {
                "status": "pending_decision",
                "release_assets_url_template": "https://github.com/NVIDIA/NemoClaw/releases/tag/{tag}",
                "in_image_source_root_default": "/opt/nemoclaw/source",
                "in_image_source_roots": {},
                "retention": "GitHub Release assets have no scheduled expiry.",
                "documentation": ["internal-docs/contributing/releases.md#source-delivery-evidence"],
                "candidate_archives": []
            },
            "bases": {
                "python:3.14.10-slim-trixie@sha256:22eafb370920ad8b429e0aec3fff433e0669968519f5d60469d83729c138b28b": {
                    "status": "verified",
                    "source_url": "https://snapshot.debian.org/",
                    "verification_limit": "Debian Trixie OS sources verified."
                },
                "vllm/vllm-openai@sha256:20fdb089454afbb324efa4110a2c025ff7b27cc1a086e07aa580b18df8ad1ce1": {
                    "status": "verified",
                    "source_url": "https://developer.download.nvidia.com/compute/cuda/opensource/image/13.0.2/",
                    "cuda_ancestor": "nvidia/cuda:13.0.2-base-ubuntu24.04@sha256:2ab6381d970b211fb93853796dc6707eb8a72575a375c422b17cf4d8b2641701",
                    "verification_limit": "Ubuntu OS sources verified."
                }
            },
            "relinking_materials": {
                "fabric_agents": ["/opt/nemoclaw/source/fabric.tar.gz"],
                "vllm": ["/opt/nemoclaw/source/supervisor-source.tar.gz"]
            },
            "os_sources": {
                "debian/acl@2.3.2-2": {
                    "status": "verified",
                    "descriptor_url": "https://snapshot.debian.org/file/a78c0a5e511ee122ba5976bbd7cabeff0fd7cbe6",
                    "descriptor_sha256": "1f42130ccb5442fe2db2aee1dcc03c51a31512dd2519a38e8fc9270c5abbc807",
                    "payload_files": 3,
                    "archive": "nemoclaw-v0.1.0-debian-os-sources.tar.gz",
                    "verification_limit": "Descriptor signature not independently verified"
                },
                "ubuntu/cuda-cudart@13.0.96-1": {
                    "status": "supplier_gap",
                    "evidence_group": "Disposition / tracking",
                    "reported_boundary": "vLLM CUDA ancestor",
                    "prior_investigation": "Supplier classification open",
                    "disposition": "Tracked in #15077",
                    "tracking_issue": "https://github.com/NVIDIA/NemoClaw/issues/15077"
                }
            }
        }),
    );

    let sup_dir = dir.join("supervisor");
    if include_supervisor {
        write_json(
            &sup_dir.join("supervisor-evidence-linux-amd64.json"),
            &json!({
                "schema_version": 1,
                "platform": "linux/amd64",
                "executable": "/usr/local/bin/nemoclaw-runtime",
                "executable_sha256": "e".repeat(64),
                "source_archive": "/opt/nemoclaw/source/supervisor-source.tar.gz",
                "source_archive_sha256": "f".repeat(64),
                "lockfile": "/opt/nemoclaw/source/supervisor/Cargo.lock",
                "lockfile_sha256": "9".repeat(64),
                "linker_map": "nemoclaw-runtime.map.gz",
                "linker_map_sha256": "8".repeat(64),
                "linker_map_gz_sha256": "7".repeat(64)
            }),
        );
    }

    (root, sup_dir)
}

#[test]
fn source_map_reuses_unchanged_references_and_distinguishes_supplier_gaps() {
    let dir = tempfile::tempdir().unwrap();
    let (root, sup_dir) = fixture_workspace(
        dir.path(),
        "python:3.14.10-slim-trixie@sha256:22eafb370920ad8b429e0aec3fff433e0669968519f5d60469d83729c138b28b",
        &["pkg:deb/debian/libacl1@2.3.2-2%2Bb1?arch=amd64&upstream=acl%402.3.2-2"],
        true,
    );

    let (map_json, summary_md) = generate(&GenerateInputs {
        inventory: &dir.path().join("inventory.json"),
        sboms: &dir.path().join("sboms.json"),
        sbom_directory: &dir.path().join("sboms"),
        version_pins: &dir.path().join("version-pins.json"),
        versions: &dir.path().join("versions.json"),
        references: &dir.path().join("source-references.json"),
        root: &root,
        supervisor_evidence: Some(&sup_dir),
        previous: None,
        tag: "v0.1.1",
    })
    .unwrap();

    let map: Value = serde_json::from_str(&map_json).unwrap();
    assert_eq!(map["platforms"].as_array().unwrap().len(), 2);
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
    assert_eq!(map["summary"]["missing_os_sources"], 0);
    assert_eq!(map["summary"]["missing_base_images"], 0);
    assert_eq!(map["summary"]["supplier_gaps"], 1);
    assert!(
        map["delivery"]["retention"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert!(summary_md.contains("v0.1.1"));

    let map_path = dir.path().join("source-map.json");
    fs::write(&map_path, &map_json).unwrap();
    check(&CheckInputs {
        source_map: &map_path,
        inventory: &dir.path().join("inventory.json"),
        sboms: &dir.path().join("sboms.json"),
        require_supervisor_evidence: true,
        strict: true,
    })
    .unwrap();
}

#[test]
fn source_map_detects_missing_and_stale_references_and_fails_strict_check() {
    let dir = tempfile::tempdir().unwrap();
    let (root, sup_dir) = fixture_workspace(
        dir.path(),
        "python:3.14.11-slim-trixie@sha256:4f5e968fa5626f4e8cd05b669f930d985d25643c98017d71e4a013f42c5debe0",
        &["pkg:deb/debian/libacl1@2.3.2-3?arch=amd64&upstream=acl%402.3.2-3"],
        true,
    );

    let (map_json, _) = generate(&GenerateInputs {
        inventory: &dir.path().join("inventory.json"),
        sboms: &dir.path().join("sboms.json"),
        sbom_directory: &dir.path().join("sboms"),
        version_pins: &dir.path().join("version-pins.json"),
        versions: &dir.path().join("versions.json"),
        references: &dir.path().join("source-references.json"),
        root: &root,
        supervisor_evidence: Some(&sup_dir),
        previous: None,
        tag: "v0.1.1",
    })
    .unwrap();

    let map: Value = serde_json::from_str(&map_json).unwrap();
    assert_eq!(map["os_sources"]["debian/acl@2.3.2-3"]["status"], "missing");
    assert_eq!(map["summary"]["missing_os_sources"], 1);
    assert_eq!(map["summary"]["missing_base_images"], 1);
    assert!(
        map["stale_references"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["key"] == "debian/acl@2.3.2-2")
    );

    let map_path = dir.path().join("source-map.json");
    fs::write(&map_path, &map_json).unwrap();
    let err = check(&CheckInputs {
        source_map: &map_path,
        inventory: &dir.path().join("inventory.json"),
        sboms: &dir.path().join("sboms.json"),
        require_supervisor_evidence: true,
        strict: true,
    })
    .unwrap_err();
    assert!(
        err.contains("missing") || err.contains("unresolved"),
        "expected missing/unresolved error, got: {err}"
    );
}

#[test]
fn supervisor_verification_traces_linked_crate_and_rejects_mismatch_or_missing_record() {
    let dir = tempfile::tempdir().unwrap();
    let exe = dir.path().join("nemoclaw-runtime");
    let exe_bytes = b"fake-elf-supervisor-binary";
    fs::write(&exe, exe_bytes).unwrap();

    let lockfile = dir.path().join("Cargo.lock");
    let lock_text = r#"version = 4

[[package]]
name = "nemoclaw-runtime"
version = "0.1.0"

[[package]]
name = "aho-corasick"
version = "1.1.3"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8e60d3430d3a69478ad0993f19238d2df97c50aa0092a2af183b6e0867f78907"
"#;
    fs::write(&lockfile, lock_text).unwrap();

    let map_text = concat!(
        "Archive member included to satisfy reference by file (symbol)\n",
        "LOAD /target/release/build/unused/1111111111111111/out/libunused-1111111111111111.rlib\n",
        "/usr/local/rustup/toolchains/1.100.0/lib/rustlib/x86_64/lib/libcore-95408210eb592d8d.rlib(core.o)\n",
        "/target/release/build/nemoclaw-runtime/f3e6f01325f55bf3/out/libnemoclaw_runtime-f3e6f01325f55bf3.rlib(rt.o)\n",
        "/target/release/build/aho-corasick/160f42a8c4d20d17/out/libaho_corasick-160f42a8c4d20d17.rlib(aho_corasick-160f42a8c4d20d17.cgu.00.rcgu.o)\n",
    );
    let map_path = dir.path().join("nemoclaw-runtime.map.gz");
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(map_text.as_bytes()).unwrap();
    let gz_bytes = gz.finish().unwrap();
    fs::write(&map_path, &gz_bytes).unwrap();

    let evidence = dir.path().join("supervisor-evidence.json");
    write_json(
        &evidence,
        &json!({
            "schema_version": 1,
            "platform": "linux/amd64",
            "executable": "/usr/local/bin/nemoclaw-runtime",
            "executable_sha256": sha256_hex(exe_bytes),
            "source_archive": "/opt/nemoclaw/source/supervisor-source.tar.gz",
            "source_archive_sha256": "1".repeat(64),
            "lockfile": "/opt/nemoclaw/source/supervisor/Cargo.lock",
            "lockfile_sha256": sha256_hex(lock_text.as_bytes()),
            "linker_map": "nemoclaw-runtime.map.gz",
            "linker_map_sha256": sha256_hex(map_text.as_bytes()),
            "linker_map_gz_sha256": sha256_hex(&gz_bytes)
        }),
    );

    let out = verify_supervisor(&SupervisorInputs {
        executable: exe.clone(),
        evidence: evidence.clone(),
        lockfile: lockfile.clone(),
        linker_map: map_path.clone(),
        crate_name: Some("aho-corasick".into()),
    })
    .unwrap();
    let traced: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(traced["traced_component"]["name"], "aho-corasick");
    assert_eq!(traced["traced_component"]["version"], "1.1.3");
    assert_eq!(
        traced["traced_component"]["source"],
        "registry+https://github.com/rust-lang/crates.io-index"
    );

    // Mismatched executable fails verification.
    let bad_exe = dir.path().join("tampered-runtime");
    fs::write(&bad_exe, b"tampered-binary").unwrap();
    assert!(
        verify_supervisor(&SupervisorInputs {
            executable: bad_exe,
            evidence: evidence.clone(),
            lockfile: lockfile.clone(),
            linker_map: map_path.clone(),
            crate_name: None,
        })
        .is_err()
    );

    // Missing evidence record fails verification.
    assert!(
        verify_supervisor(&SupervisorInputs {
            executable: exe,
            evidence: dir.path().join("missing.json"),
            lockfile,
            linker_map: map_path,
            crate_name: None,
        })
        .is_err()
    );
}
