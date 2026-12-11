// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Behavioral tests for Phase 2 host-side upstream pin prefetch (#15270).

use nemoclaw_build::release_remediation::{
    contract::{
        ActionDecision, FabricRevisionCandidate, FixKind, FixUnit, Ownership, PrefetchBundle,
        REQUIRED_PLATFORMS, SCHEMA_VERSION, SourceChecksumCandidate, TriagePlan, TriagedFinding,
        dedup_marker,
    },
    prefetch::{
        AptPackageResolution, FabricLookupOutcome, FixtureUpstreamLookup, ImageManifestResolution,
        PrefetchError, inspect_repo, prefetch_from_file,
    },
};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, path::Path, process::Command};

fn hex(ch: char, len: usize) -> String {
    std::iter::repeat_n(ch, len).collect()
}

fn sha256_hex(bytes: &[u8]) -> String {
    nemoclaw_build::hex(&Sha256::digest(bytes))
}

fn write_fixture_repo(root: &Path) {
    fs::create_dir_all(root.join("image/vllm")).unwrap();
    fs::create_dir_all(root.join("image/fabric")).unwrap();
    fs::create_dir_all(root.join("image/llama-cpp")).unwrap();

    fs::write(
        root.join("image/vllm/Dockerfile"),
        format!(
            concat!(
                "# syntax=docker/dockerfile:1@sha256:{syntax}\n",
                "ARG RUST_IMAGE=rust:1.100.0-bookworm@sha256:{rust}\n",
                "FROM ${{RUST_IMAGE}} AS uv-source\n",
                "FROM vllm/vllm-openai@sha256:{vllm}\n",
                "RUN apt-get update \\\n",
                "    && apt-get install -y --no-install-recommends --only-upgrade \\\n",
                "        apt=2.8.4ubuntu0.1 libapt-pkg6.0t64=2.8.4ubuntu0.1 \\\n",
                "        gnupg=2.4.4-2ubuntu17.7 \\\n",
                "    && rm -rf /var/lib/apt/lists/*\n",
            ),
            syntax = hex('0', 64),
            rust = hex('1', 64),
            vllm = hex('2', 64),
        ),
    )
    .unwrap();

    fs::write(
        root.join("image/fabric/Dockerfile"),
        format!(
            concat!(
                "ARG PYTHON_IMAGE=python:3.14.11-slim-trixie@sha256:{python}\n",
                "ARG OPENCLAW_IMAGE=ghcr.io/openclaw/openclaw@sha256:{openclaw}\n",
                "ARG HERMES_IMAGE=docker.io/nousresearch/hermes-agent:v0.22.7@sha256:{hermes}\n",
                "FROM ${{PYTHON_IMAGE}} AS base\n",
            ),
            python = hex('3', 64),
            openclaw = hex('4', 64),
            hermes = hex('5', 64),
        ),
    )
    .unwrap();

    fs::write(
        root.join("image/llama-cpp/Dockerfile"),
        format!(
            concat!(
                "FROM ghcr.io/ggml-org/llama.cpp@sha256:{llama}\n",
                "RUN apt-get update && apt-get install -y --only-upgrade apt=2.8.4ubuntu0.1 libapt-pkg6.0t64=2.8.4ubuntu0.1\n",
            ),
            llama = hex('6', 64),
        ),
    )
    .unwrap();

    let current_fabric_sha = hex('a', 40);
    let current_fabric_tarball_sha = hex('b', 64);
    let versions = serde_json::json!({
        "images": {
            "gateway": format!("quay.io/ai-openshell/gateway@sha256:{}", hex('7', 64))
        },
        "imageSources": {
            "fabric": {
                "fabric.tar.gz": {
                    "url": format!("https://codeload.github.com/NVIDIA/NeMo-Fabric/tar.gz/{current_fabric_sha}"),
                    "sha256": current_fabric_tarball_sha
                }
            }
        }
    });
    fs::write(
        root.join("versions.json"),
        serde_json::to_vec_pretty(&versions).unwrap(),
    )
    .unwrap();
}

fn base_plan(fix_units: Vec<FixUnit>) -> TriagePlan {
    TriagePlan {
        schema_version: SCHEMA_VERSION,
        stable_tag: "v0.1.0".into(),
        rc_tag: Some("v0.1.1-rc.5".into()),
        grype_db_built: "2026-12-11T06:24:32Z".into(),
        supported_images: vec!["vllm".into(), "openclaw".into(), "hermes".into()],
        fixed_in_rc: Vec::new(),
        fix_units,
        obsolete_ignore_rules: Vec::new(),
    }
}

fn finding(
    image: &str,
    package: &str,
    version: &str,
    package_type: &str,
    fixed: &[&str],
) -> TriagedFinding {
    TriagedFinding {
        image: image.into(),
        platforms: vec!["linux/amd64".into(), "linux/arm64".into()],
        advisory: "CVE-2026-99999".into(),
        severity: "High".into(),
        package: package.into(),
        version: version.into(),
        package_type: package_type.into(),
        fixed_versions: fixed.iter().map(|s| (*s).to_owned()).collect(),
        waived: false,
    }
}

#[test]
fn apt_pin_resolves_ubuntu_24_04_versions_and_companions_with_exact_triage_sha256() {
    let dir = tempfile::tempdir().unwrap();
    write_fixture_repo(dir.path());

    let unit = FixUnit {
        unit_id: "runtime-apt/vllm".into(),
        dedup_marker: dedup_marker("runtime-apt/vllm").unwrap(),
        images: vec!["vllm".into()],
        kind: FixKind::AptPin,
        action: ActionDecision::ProposePr,
        findings: vec![
            finding(
                "vllm",
                "dbus",
                "1.14.10-4ubuntu4.1",
                "deb",
                &["1.14.10-4ubuntu4.2"],
            ),
            finding(
                "vllm",
                "libc6",
                "2.39-0ubuntu8.4",
                "deb",
                &["2.39-0ubuntu8.5"],
            ),
            finding("vllm", "apt", "2.8.4ubuntu0.1", "deb", &["2.8.4ubuntu0.2"]),
        ],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    };
    let plan = base_plan(vec![unit]);
    let plan_bytes = serde_json::to_vec_pretty(&plan).unwrap();
    let plan_path = dir.path().join("triage.json");
    fs::write(&plan_path, &plan_bytes).unwrap();

    let lookup = FixtureUpstreamLookup::new()
        .with_apt(
            "ubuntu:24.04",
            "dbus",
            AptPackageResolution {
                version: "1.14.10-4ubuntu4.2".into(),
                companions: BTreeMap::from([
                    ("dbus-bin".into(), "1.14.10-4ubuntu4.2".into()),
                    ("dbus-daemon".into(), "1.14.10-4ubuntu4.2".into()),
                    ("libdbus-1-3".into(), "1.14.10-4ubuntu4.2".into()),
                ]),
            },
        )
        .with_apt(
            "ubuntu:24.04",
            "libc6",
            AptPackageResolution {
                version: "2.39-0ubuntu8.5".into(),
                companions: BTreeMap::from([("libc-bin".into(), "2.39-0ubuntu8.5".into())]),
            },
        )
        .with_apt(
            "ubuntu:24.04",
            "apt",
            AptPackageResolution {
                version: "2.8.4ubuntu0.2".into(),
                companions: BTreeMap::from([("libapt-pkg6.0t64".into(), "2.8.4ubuntu0.2".into())]),
            },
        );

    let bundle = prefetch_from_file(&plan_path, dir.path(), &lookup).unwrap();
    assert!(bundle.validate().is_ok());
    assert_eq!(bundle.triage_sha256, sha256_hex(&plan_bytes));
    assert_eq!(bundle.candidates.len(), 1);

    let candidate = &bundle.candidates[0];
    assert_eq!(candidate.unit_id, "runtime-apt/vllm");
    assert_eq!(candidate.ownership, Ownership::NemoClawPinUpdate);
    assert!(candidate.block_reason.is_none());
    assert_eq!(candidate.apt_pins.len(), 3);

    let dbus = candidate
        .apt_pins
        .iter()
        .find(|p| p.package == "dbus")
        .expect("dbus pin");
    assert_eq!(dbus.distro, "ubuntu:24.04");
    assert_eq!(dbus.version, "1.14.10-4ubuntu4.2");
    assert_eq!(
        dbus.companions.get("dbus-bin").map(String::as_str),
        Some("1.14.10-4ubuntu4.2")
    );

    let libc = candidate
        .apt_pins
        .iter()
        .find(|p| p.package == "libc6")
        .expect("libc6 pin");
    assert_eq!(
        libc.companions.get("libc-bin").map(String::as_str),
        Some("2.39-0ubuntu8.5")
    );

    let apt = candidate
        .apt_pins
        .iter()
        .find(|p| p.package == "apt")
        .expect("apt pin");
    assert_eq!(
        apt.companions.get("libapt-pkg6.0t64").map(String::as_str),
        Some("2.8.4ubuntu0.2")
    );
}

#[test]
fn apt_pin_blocks_when_repo_version_does_not_satisfy_fixed_version() {
    let dir = tempfile::tempdir().unwrap();
    write_fixture_repo(dir.path());

    let unit = FixUnit {
        unit_id: "runtime-apt/vllm".into(),
        dedup_marker: dedup_marker("runtime-apt/vllm").unwrap(),
        images: vec!["vllm".into()],
        kind: FixKind::AptPin,
        action: ActionDecision::ProposePr,
        findings: vec![finding(
            "vllm",
            "dbus",
            "1.14.10-4ubuntu4.1",
            "deb",
            &["1.14.10-4ubuntu4.2"],
        )],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    };
    let plan = base_plan(vec![unit]);
    let plan_path = dir.path().join("triage.json");
    fs::write(&plan_path, serde_json::to_vec_pretty(&plan).unwrap()).unwrap();

    // Upstream Ubuntu pocket still only carries 1.14.10-4ubuntu4.1 (not fixed).
    let lookup = FixtureUpstreamLookup::new().with_apt(
        "ubuntu:24.04",
        "dbus",
        AptPackageResolution {
            version: "1.14.10-4ubuntu4.1".into(),
            companions: BTreeMap::new(),
        },
    );

    let bundle = prefetch_from_file(&plan_path, dir.path(), &lookup).unwrap();
    assert!(bundle.validate().is_ok());
    assert_eq!(bundle.candidates.len(), 1);
    assert_eq!(bundle.candidates[0].ownership, Ownership::UpstreamBlocked);
    assert!(bundle.candidates[0].apt_pins.is_empty());
    assert!(
        bundle.candidates[0]
            .block_reason
            .as_deref()
            .is_some_and(|r| r.contains("dbus")),
        "expected block reason naming dbus, got {:?}",
        bundle.candidates[0].block_reason
    );
}

#[test]
fn base_image_accepts_newer_multi_arch_digest_and_rejects_single_arch_or_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    write_fixture_repo(dir.path());

    let multi_arch_unit = FixUnit {
        unit_id: "base-image/python".into(),
        dedup_marker: dedup_marker("base-image/python").unwrap(),
        images: vec!["openclaw".into(), "hermes".into()],
        kind: FixKind::BaseImage,
        action: ActionDecision::ProposePr,
        findings: vec![finding(
            "openclaw",
            "openssl",
            "3.0.13-1",
            "deb",
            &["3.0.13-2"],
        )],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    };
    let single_arch_unit = FixUnit {
        unit_id: "base-image/vllm".into(),
        dedup_marker: dedup_marker("base-image/vllm").unwrap(),
        images: vec!["vllm".into()],
        kind: FixKind::BaseImage,
        action: ActionDecision::ProposePr,
        findings: vec![finding("vllm", "torch", "2.5.0", "python", &["2.5.1"])],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    };
    let unchanged_unit = FixUnit {
        unit_id: "base-image/llama-cpp".into(),
        dedup_marker: dedup_marker("base-image/llama-cpp").unwrap(),
        images: vec!["llama-cpp".into()],
        kind: FixKind::BaseImage,
        action: ActionDecision::ProposePr,
        findings: vec![finding("llama-cpp", "libcurl", "8.5.0", "deb", &["8.5.1"])],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    };

    let plan = base_plan(vec![multi_arch_unit, single_arch_unit, unchanged_unit]);
    let plan_path = dir.path().join("triage.json");
    fs::write(&plan_path, serde_json::to_vec_pretty(&plan).unwrap()).unwrap();

    let new_python_digest = format!("sha256:{}", hex('c', 64));
    let single_arch_vllm_digest = format!("sha256:{}", hex('d', 64));
    let unchanged_llama_digest = format!("sha256:{}", hex('6', 64));

    let lookup = FixtureUpstreamLookup::new()
        .with_image(
            "python:3.14.11-slim-trixie",
            ImageManifestResolution {
                image_ref: "python:3.14.11-slim-trixie".into(),
                index_digest: new_python_digest.clone(),
                platforms: REQUIRED_PLATFORMS.iter().map(|s| (*s).to_owned()).collect(),
            },
        )
        .with_image(
            "vllm/vllm-openai",
            ImageManifestResolution {
                image_ref: "vllm/vllm-openai".into(),
                index_digest: single_arch_vllm_digest,
                platforms: vec!["linux/amd64".into()],
            },
        )
        .with_image(
            "ghcr.io/ggml-org/llama.cpp",
            ImageManifestResolution {
                image_ref: "ghcr.io/ggml-org/llama.cpp".into(),
                index_digest: unchanged_llama_digest,
                platforms: REQUIRED_PLATFORMS.iter().map(|s| (*s).to_owned()).collect(),
            },
        );

    let bundle = prefetch_from_file(&plan_path, dir.path(), &lookup).unwrap();
    assert!(bundle.validate().is_ok());

    let python = bundle
        .candidates
        .iter()
        .find(|c| c.unit_id == "base-image/python")
        .unwrap();
    assert_eq!(python.ownership, Ownership::NemoClawPinUpdate);
    assert_eq!(python.image_digests.len(), 1);
    assert_eq!(python.image_digests[0].index_digest, new_python_digest);

    let vllm = bundle
        .candidates
        .iter()
        .find(|c| c.unit_id == "base-image/vllm")
        .unwrap();
    assert_eq!(vllm.ownership, Ownership::UpstreamBlocked);
    assert!(vllm.image_digests.is_empty());
    assert!(
        vllm.block_reason
            .as_deref()
            .is_some_and(|r| r.contains("linux/arm64")),
        "expected missing linux/arm64 explanation, got {:?}",
        vllm.block_reason
    );

    let llama = bundle
        .candidates
        .iter()
        .find(|c| c.unit_id == "base-image/llama-cpp")
        .unwrap();
    assert_eq!(llama.ownership, Ownership::UpstreamBlocked);
    assert!(llama.image_digests.is_empty());
    assert!(llama.block_reason.is_some());
}

#[test]
fn fabric_revision_classifies_available_update_vs_upstream_fabric_issue() {
    let dir = tempfile::tempdir().unwrap();
    write_fixture_repo(dir.path());

    let available_unit = FixUnit {
        unit_id: "fabric-revision/runtime-sdk".into(),
        dedup_marker: dedup_marker("fabric-revision/runtime-sdk").unwrap(),
        images: vec!["openclaw".into()],
        kind: FixKind::FabricRevision,
        action: ActionDecision::ProposePr,
        findings: vec![finding(
            "openclaw",
            "urllib3",
            "2.2.0",
            "python",
            &["2.2.2"],
        )],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    };
    let coupled_unit = FixUnit {
        unit_id: "fabric-revision/openclaw-adapter".into(),
        dedup_marker: dedup_marker("fabric-revision/openclaw-adapter").unwrap(),
        images: vec!["openclaw".into()],
        kind: FixKind::FabricRevision,
        action: ActionDecision::OpenUpstreamIssue,
        findings: vec![finding(
            "openclaw",
            "openclaw-core",
            "2026.11.13",
            "npm",
            &["2026.11.14"],
        )],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    };
    let unchanged_commit_unit = FixUnit {
        unit_id: "fabric-revision/hermes-adapter".into(),
        dedup_marker: dedup_marker("fabric-revision/hermes-adapter").unwrap(),
        images: vec!["hermes".into()],
        kind: FixKind::FabricRevision,
        action: ActionDecision::ProposePr,
        findings: vec![finding(
            "hermes",
            "hermes-agent",
            "0.22.7",
            "python",
            &["0.22.8"],
        )],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    };

    let plan = base_plan(vec![available_unit, coupled_unit, unchanged_commit_unit]);
    let plan_path = dir.path().join("triage.json");
    fs::write(&plan_path, serde_json::to_vec_pretty(&plan).unwrap()).unwrap();

    let newer_commit = hex('f', 40);
    let newer_tarball_sha = hex('e', 64);
    let notice_sha = hex('9', 64);

    let lookup = FixtureUpstreamLookup::new()
        .with_fabric_for_unit(
            "fabric-revision/runtime-sdk",
            FabricLookupOutcome::CompatibleRevision {
                candidate: FabricRevisionCandidate {
                    commit: newer_commit.clone(),
                    tarball_url: format!(
                        "https://codeload.github.com/NVIDIA/NeMo-Fabric/tar.gz/{newer_commit}"
                    ),
                    tarball_sha256: newer_tarball_sha.clone(),
                },
                retained_sources: vec![SourceChecksumCandidate {
                    key: "openclaw-LICENSE".into(),
                    url: format!(
                        "https://raw.githubusercontent.com/openclaw/openclaw/{newer_commit}/LICENSE"
                    ),
                    sha256: notice_sha.clone(),
                }],
            },
        )
        .with_fabric_for_unit(
            "fabric-revision/openclaw-adapter",
            FabricLookupOutcome::RequiresUpstreamIssue {
                reason: "OpenClaw 2026.11.14 requires upstream NVIDIA/NeMo-Fabric adapter updates"
                    .into(),
            },
        )
        .with_fabric_for_unit(
            "fabric-revision/hermes-adapter",
            // Returning the already-pinned commit must still classify as UpstreamFabricIssue.
            FabricLookupOutcome::CompatibleRevision {
                candidate: FabricRevisionCandidate {
                    commit: hex('a', 40),
                    tarball_url: format!(
                        "https://codeload.github.com/NVIDIA/NeMo-Fabric/tar.gz/{}",
                        hex('a', 40)
                    ),
                    tarball_sha256: hex('b', 64),
                },
                retained_sources: Vec::new(),
            },
        );

    let bundle = prefetch_from_file(&plan_path, dir.path(), &lookup).unwrap();
    assert!(bundle.validate().is_ok());

    let available = bundle
        .candidates
        .iter()
        .find(|c| c.unit_id == "fabric-revision/runtime-sdk")
        .unwrap();
    assert_eq!(available.ownership, Ownership::NemoClawPinUpdate);
    assert_eq!(
        available
            .fabric_revision
            .as_ref()
            .map(|f| f.commit.as_str()),
        Some(newer_commit.as_str())
    );
    assert_eq!(
        available
            .fabric_revision
            .as_ref()
            .map(|f| f.tarball_sha256.as_str()),
        Some(newer_tarball_sha.as_str())
    );
    assert_eq!(available.retained_sources.len(), 1);
    assert_eq!(available.retained_sources[0].sha256, notice_sha);

    let coupled = bundle
        .candidates
        .iter()
        .find(|c| c.unit_id == "fabric-revision/openclaw-adapter")
        .unwrap();
    assert_eq!(coupled.ownership, Ownership::UpstreamFabricIssue);
    assert!(coupled.fabric_revision.is_none());
    assert!(
        coupled
            .block_reason
            .as_deref()
            .is_some_and(|r| r.contains("NeMo-Fabric"))
    );

    let unchanged = bundle
        .candidates
        .iter()
        .find(|c| c.unit_id == "fabric-revision/hermes-adapter")
        .unwrap();
    assert_eq!(unchanged.ownership, Ownership::UpstreamFabricIssue);
    assert!(unchanged.fabric_revision.is_none());
    assert!(unchanged.block_reason.is_some());
}

#[test]
fn upstream_blocked_upgrades_only_when_newer_multi_arch_base_image_exists() {
    let dir = tempfile::tempdir().unwrap();
    write_fixture_repo(dir.path());

    let now_unblocked = FixUnit {
        unit_id: "upstream-blocked/vllm".into(),
        dedup_marker: dedup_marker("upstream-blocked/vllm").unwrap(),
        images: vec!["vllm".into()],
        kind: FixKind::UpstreamBlocked,
        action: ActionDecision::SkipUpstreamBlocked,
        findings: vec![finding("vllm", "vllm", "0.7.0", "python", &["0.7.1"])],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    };
    let still_blocked = FixUnit {
        unit_id: "upstream-blocked/llama-cpp".into(),
        dedup_marker: dedup_marker("upstream-blocked/llama-cpp").unwrap(),
        images: vec!["llama-cpp".into()],
        kind: FixKind::UpstreamBlocked,
        action: ActionDecision::SkipUpstreamBlocked,
        findings: vec![finding(
            "llama-cpp",
            "llama-server",
            "1.1.1",
            "binary",
            &["1.1.2"],
        )],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    };

    let plan = base_plan(vec![now_unblocked, still_blocked]);
    let plan_path = dir.path().join("triage.json");
    fs::write(&plan_path, serde_json::to_vec_pretty(&plan).unwrap()).unwrap();

    let new_vllm_digest = format!("sha256:{}", hex('8', 64));
    let lookup = FixtureUpstreamLookup::new().with_image(
        "vllm/vllm-openai",
        ImageManifestResolution {
            image_ref: "vllm/vllm-openai".into(),
            index_digest: new_vllm_digest.clone(),
            platforms: vec!["linux/amd64".into(), "linux/arm64".into()],
        },
    );

    let bundle = prefetch_from_file(&plan_path, dir.path(), &lookup).unwrap();
    assert!(bundle.validate().is_ok());

    let vllm = bundle
        .candidates
        .iter()
        .find(|c| c.unit_id == "upstream-blocked/vllm")
        .unwrap();
    assert_eq!(vllm.ownership, Ownership::NemoClawPinUpdate);
    assert_eq!(vllm.image_digests.len(), 1);
    assert_eq!(vllm.image_digests[0].index_digest, new_vllm_digest);

    let llama = bundle
        .candidates
        .iter()
        .find(|c| c.unit_id == "upstream-blocked/llama-cpp")
        .unwrap();
    assert_eq!(llama.ownership, Ownership::UpstreamBlocked);
    assert!(llama.image_digests.is_empty());
    assert!(llama.block_reason.is_some());
}

#[test]
fn invalid_triage_plan_is_rejected_by_library_and_cli() {
    let dir = tempfile::tempdir().unwrap();
    write_fixture_repo(dir.path());

    // 1. Mismatched dedup marker fails contract validation.
    let mut bad_unit = FixUnit {
        unit_id: "runtime-apt/vllm".into(),
        dedup_marker: dedup_marker("runtime-apt/vllm").unwrap(),
        images: vec!["vllm".into()],
        kind: FixKind::AptPin,
        action: ActionDecision::ProposePr,
        findings: vec![finding(
            "vllm",
            "dbus",
            "1.14.10-4ubuntu4.1",
            "deb",
            &["1.14.10-4ubuntu4.2"],
        )],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    };
    bad_unit.dedup_marker = "<!-- nemoclaw-vuln-fix:wrong-id -->".into();
    let bad_plan = base_plan(vec![bad_unit]);
    let bad_path = dir.path().join("bad-triage.json");
    fs::write(&bad_path, serde_json::to_vec_pretty(&bad_plan).unwrap()).unwrap();

    let err = prefetch_from_file(&bad_path, dir.path(), &FixtureUpstreamLookup::new())
        .expect_err("invalid triage plan must be rejected");
    assert!(
        matches!(err, PrefetchError::Contract(_)),
        "expected contract error, got {err:?}"
    );

    // 2. CLI exits non-zero and does not create --output.
    let out_path = dir.path().join("prefetch.json");
    let output = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .args([
            "release-prefetch",
            "--triage-plan",
            bad_path.to_str().unwrap(),
            "--repo-root",
            dir.path().to_str().unwrap(),
            "--output",
            out_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        !output.status.success(),
        "CLI must fail on invalid triage plan"
    );
    assert!(!out_path.exists(), "CLI must not write output on failure");

    // 3. Malformed JSON and unsupported schema_version are also rejected.
    let malformed_path = dir.path().join("malformed.json");
    fs::write(&malformed_path, b"{not valid json").unwrap();
    let malformed_err =
        prefetch_from_file(&malformed_path, dir.path(), &FixtureUpstreamLookup::new())
            .expect_err("malformed JSON must be rejected");
    assert!(
        matches!(malformed_err, PrefetchError::InvalidTriageJson { .. }),
        "expected JSON error, got {malformed_err:?}"
    );

    let mut wrong_schema = base_plan(Vec::new());
    wrong_schema.schema_version = SCHEMA_VERSION + 1;
    let wrong_schema_path = dir.path().join("wrong-schema.json");
    fs::write(
        &wrong_schema_path,
        serde_json::to_vec_pretty(&wrong_schema).unwrap(),
    )
    .unwrap();
    let schema_err = prefetch_from_file(
        &wrong_schema_path,
        dir.path(),
        &FixtureUpstreamLookup::new(),
    )
    .expect_err("unsupported schema version must be rejected");
    assert!(
        matches!(schema_err, PrefetchError::Contract(_)),
        "expected contract error, got {schema_err:?}"
    );
}

#[test]
fn cli_emits_validated_prefetch_bundle_to_output_file_and_stdout() {
    let dir = tempfile::tempdir().unwrap();
    write_fixture_repo(dir.path());

    let tracked_unit = FixUnit {
        unit_id: "runtime-apt/vllm".into(),
        dedup_marker: dedup_marker("runtime-apt/vllm").unwrap(),
        images: vec!["vllm".into()],
        kind: FixKind::AptPin,
        action: ActionDecision::SkipAlreadyTracked,
        findings: vec![finding(
            "vllm",
            "dbus",
            "1.14.10-4ubuntu4.1",
            "deb",
            &["1.14.10-4ubuntu4.2"],
        )],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    };
    let plan = base_plan(vec![tracked_unit]);
    let plan_bytes = serde_json::to_vec_pretty(&plan).unwrap();
    let plan_path = dir.path().join("triage.json");
    fs::write(&plan_path, &plan_bytes).unwrap();
    let out_path = dir.path().join("out/prefetch.json");

    // Write to --output file.
    let file_run = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .args([
            "release-prefetch",
            "--triage-plan",
            plan_path.to_str().unwrap(),
            "--repo-root",
            dir.path().to_str().unwrap(),
            "--output",
            out_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        file_run.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&file_run.stderr)
    );
    let written: PrefetchBundle = serde_json::from_slice(&fs::read(&out_path).unwrap()).unwrap();
    assert!(written.validate().is_ok());
    assert_eq!(written.triage_sha256, sha256_hex(&plan_bytes));
    assert!(
        written.candidates.is_empty(),
        "SkipAlreadyTracked units should not emit duplicate candidates"
    );

    // Emit to stdout when --output is omitted.
    let stdout_run = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .args([
            "release-prefetch",
            "--triage-plan",
            plan_path.to_str().unwrap(),
            "--repo-root",
            dir.path().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        stdout_run.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&stdout_run.stderr)
    );
    let printed: PrefetchBundle = serde_json::from_slice(&stdout_run.stdout).unwrap();
    assert_eq!(printed, written);
}

#[test]
fn inspect_repo_discovers_real_repository_dockerfiles_and_fabric_pin() {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let pins = inspect_repo(repo_root).unwrap();
    assert!(pins.dockerfiles.contains_key("vllm"));
    assert!(pins.dockerfiles.contains_key("fabric"));
    assert!(pins.dockerfiles.contains_key("llama-cpp"));
    let vllm = &pins.dockerfiles["vllm"];
    assert!(
        vllm.base_images
            .iter()
            .any(|img| img.image_ref.contains("vllm/vllm-openai"))
    );
    assert!(vllm.apt_pins.contains_key("apt"));
    let fabric = pins
        .fabric_pin
        .as_ref()
        .expect("fabric pin in versions.json");
    assert_eq!(fabric.commit.len(), 40);
    assert_eq!(fabric.tarball_sha256.len(), 64);
}
