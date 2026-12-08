// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Focused fresh verification of newly built release bundles: checks manifest
//! integrity, version stamp, release build kind, `nemoclaw --version`,
//! `nemoclaw compile`, and bundled OpenTofu initialization, validation, and
//! provider schema handshakes across all five NemoClaw providers.

use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Component, Path},
    process::{Command, Stdio},
};

const NEMOCLAW_PROVIDERS: [&str; 5] = ["openshell", "fabric", "vllm", "ollama", "host"];

const SAMPLE_CONFIG: &str = r#"apiVersion: nemoclaw.nvidia.com/v1alpha1
kind: NemoClawConfig
metadata:
  name: final-artifact-verification
  uid: 87d485ad-fba7-4197-9eaa-aa97cc97446b
spec:
  gateway:
    management: external
    target:
      docker: {}
    endpoint: http://127.0.0.1:17671
  inferenceProviders:
    local:
      provider: openai
      endpoint: http://127.0.0.1:11436/v1
  sandboxes:
    assistant:
      image:
        ref: nc-verify@sha256:3ab70ded67440e838a37d6c9f0e3b08b95e2acf416c6076f8817bac190525cf0
      network:
        tier: isolated
      harness:
        kind: nvidia.fabric.openclaw
      agent:
        name: main
        inference:
          routes:
          - name: primary
            providerRef: local
            overrides:
              model: qwen3.5:0.8b
"#;

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase", deny_unknown_fields)]
struct BundleManifest {
    version: String,
    rust: String,
    #[serde(rename = "OpenTofu")]
    opentofu: String,
    files: BTreeMap<String, String>,
}

#[derive(Deserialize)]
struct VersionPins {
    opentofu: String,
    #[serde(rename = "helmProvider")]
    helm_provider: String,
}

fn host_platform() -> Result<&'static str, String> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "aarch64") => Ok("linux_arm64"),
        ("linux", "x86_64") => Ok("linux_amd64"),
        ("macos", "aarch64") => Ok("darwin_arm64"),
        ("macos", "x86_64") => Ok("darwin_amd64"),
        ("windows", "x86_64") => Ok("windows_amd64"),
        (os, arch) => Err(format!("unsupported verification platform {os}/{arch}")),
    }
}

fn exe(name: &str) -> String {
    format!("{name}{}", std::env::consts::EXE_SUFFIX)
}

fn openshell_available() -> bool {
    cfg!(any(
        target_os = "linux",
        all(target_os = "macos", target_arch = "aarch64")
    ))
}

fn hash_file(path: &Path) -> Result<String, String> {
    let bytes =
        fs::read(path).map_err(|e| format!("cannot read bundle file {}: {e}", path.display()))?;
    Ok(crate::hex(&Sha256::digest(&bytes)))
}

fn required_files(version: &str, platform: &str, helm_version: &str) -> Vec<String> {
    let mut files = vec![
        format!("bin/{}", exe("nemoclaw")),
        format!("libexec/{}", exe("tofu")),
    ];
    for provider in NEMOCLAW_PROVIDERS {
        files.push(format!(
            "providers/nvidia.github.io/nemoclaw/{provider}/{version}/{platform}/{}",
            exe(&format!("terraform-provider-{provider}_v{version}"))
        ));
    }
    files.push(format!(
        "providers/registry.opentofu.org/hashicorp/helm/{helm_version}/{platform}/{}",
        exe(&format!("terraform-provider-helm_v{helm_version}_x5"))
    ));
    files.push("licenses/helm-provider-LICENSE".into());
    files.push("schemas/nemoclaw.schema.json".into());
    if openshell_available() {
        files.extend([
            "libexec/openshell".into(),
            "licenses/openshell-LICENSE".into(),
            "licenses/openshell-THIRD-PARTY-NOTICES".into(),
        ]);
    }
    files
}

fn verify_manifest(
    root: &Path,
    bundle: &Path,
    expected_version: &str,
    require_release_build: bool,
) -> Result<(), String> {
    let pins: VersionPins = serde_json::from_slice(
        &fs::read(root.join("versions.json"))
            .map_err(|e| format!("cannot read versions.json: {e}"))?,
    )
    .map_err(|e| format!("invalid versions.json: {e}"))?;

    let manifest_bytes = fs::read(bundle.join("manifest.json"))
        .map_err(|e| format!("bundle manifest is unavailable: {e}"))?;
    let manifest: BundleManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| format!("invalid manifest.json: {e}"))?;

    if manifest.version != expected_version {
        return Err(format!(
            "bundle manifest version {:?} does not match expected {expected_version:?}",
            manifest.version
        ));
    }
    if require_release_build && crate::build_kind(&manifest.version) != "release" {
        return Err(format!(
            "bundle version {:?} is a {} build, expected a final release build without a prerelease suffix",
            manifest.version,
            crate::build_kind(&manifest.version)
        ));
    }
    if manifest.rust.is_empty() || manifest.opentofu != pins.opentofu {
        return Err(format!(
            "bundle manifest OpenTofu {:?} does not match versions.json {:?}",
            manifest.opentofu, pins.opentofu
        ));
    }

    let platform = host_platform()?;
    for required in required_files(expected_version, platform, &pins.helm_provider) {
        if !manifest.files.contains_key(&required) {
            return Err(format!(
                "bundle manifest is missing required file {required}"
            ));
        }
    }
    for (name, expected_digest) in &manifest.files {
        if name.is_empty()
            || name.contains('\\')
            || Path::new(name)
                .components()
                .any(|c| !matches!(c, Component::Normal(_)))
        {
            return Err(format!("bundle manifest contains unsafe path {name:?}"));
        }
        let path = bundle.join(name);
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| format!("bundle file {name} is unavailable: {e}"))?;
        if !meta.is_file() {
            return Err(format!("bundle file {name} is not a regular file"));
        }
        let actual = hash_file(&path)?;
        if &actual != expected_digest {
            return Err(format!(
                "bundle file integrity check failed for {name}: expected {expected_digest}, got {actual}"
            ));
        }
    }
    Ok(())
}

fn run_checked(command: &mut Command, label: &str) -> Result<String, String> {
    let output = command
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("{label}: failed to execute: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "{label} failed ({}): {}{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Verify a built bundle's integrity, final version stamp, CLI compile flow,
/// and all five final-version NemoClaw provider binaries via bundled OpenTofu.
pub fn verify(
    root: &Path,
    bundle: &Path,
    expected_version: &str,
    require_release_build: bool,
) -> Result<(), String> {
    let bundle = bundle
        .canonicalize()
        .map_err(|e| format!("bundle directory {} is unavailable: {e}", bundle.display()))?;
    verify_manifest(root, &bundle, expected_version, require_release_build)?;

    let cli = bundle.join("bin").join(exe("nemoclaw"));
    let version_out = run_checked(Command::new(&cli).arg("--version"), "nemoclaw --version")?;
    let expected_line = format!("nemoclaw {expected_version}");
    if version_out.trim() != expected_line {
        return Err(format!(
            "nemoclaw --version reported {:?}, expected {expected_line:?}",
            version_out.trim()
        ));
    }

    let work = tempfile::tempdir().map_err(|e| format!("cannot create temp dir: {e}"))?;
    let config_path = work.path().join("deployment.yaml");
    fs::write(&config_path, SAMPLE_CONFIG)
        .map_err(|e| format!("cannot write verification config: {e}"))?;
    let compiled = work.path().join("compiled");
    run_checked(
        Command::new(&cli)
            .arg("--bundle")
            .arg(&bundle)
            .arg("compile")
            .arg(&config_path)
            .arg("--output")
            .arg(&compiled),
        "nemoclaw compile",
    )?;

    let versions_tf = fs::read_to_string(compiled.join("versions.tf"))
        .map_err(|e| format!("nemoclaw compile did not write versions.tf: {e}"))?;
    let pin = format!("= {expected_version}");
    if !versions_tf.contains(&pin) {
        return Err(format!(
            "compiled versions.tf does not pin provider version {pin:?}"
        ));
    }

    let tofu = bundle.join("libexec").join(exe("tofu"));
    let providers_dir = bundle.join("providers");
    let run_tofu = |dir: &Path, args: &[&str], label: &str| {
        let mut cmd = Command::new(&tofu);
        cmd.args(args)
            .current_dir(dir)
            .env("TF_IN_AUTOMATION", "1")
            .env("TF_INPUT", "0")
            .env("CHECKPOINT_DISABLE", "1");
        run_checked(&mut cmd, label)
    };
    let plugin_flag = format!("-plugin-dir={}", providers_dir.display());
    run_tofu(
        &compiled,
        &[
            "init",
            &plugin_flag,
            "-backend=false",
            "-input=false",
            "-no-color",
        ],
        "tofu init (compiled project)",
    )?;
    run_tofu(&compiled, &["validate", "-no-color"], "tofu validate")?;

    // Exercise every newly built NemoClaw provider binary directly via OpenTofu's
    // provider protocol schema handshake.
    let all_providers = work.path().join("all-providers");
    fs::create_dir_all(&all_providers)
        .map_err(|e| format!("cannot create provider probe dir: {e}"))?;
    let provider_hcl = format!(
        r#"terraform {{
  required_providers {{
    openshell = {{ source = "nvidia.github.io/nemoclaw/openshell", version = "= {expected_version}" }}
    fabric    = {{ source = "nvidia.github.io/nemoclaw/fabric",    version = "= {expected_version}" }}
    vllm      = {{ source = "nvidia.github.io/nemoclaw/vllm",      version = "= {expected_version}" }}
    ollama    = {{ source = "nvidia.github.io/nemoclaw/ollama",    version = "= {expected_version}" }}
    host      = {{ source = "nvidia.github.io/nemoclaw/host",      version = "= {expected_version}" }}
  }}
}}
"#
    );
    fs::write(all_providers.join("providers.tf"), provider_hcl)
        .map_err(|e| format!("cannot write providers.tf: {e}"))?;
    run_tofu(
        &all_providers,
        &[
            "init",
            &plugin_flag,
            "-backend=false",
            "-input=false",
            "-no-color",
        ],
        "tofu init (all NemoClaw providers)",
    )?;
    let schema_out = run_tofu(
        &all_providers,
        &["providers", "schema", "-json"],
        "tofu providers schema -json",
    )?;
    let schema_doc: Value = serde_json::from_str(&schema_out)
        .map_err(|e| format!("invalid tofu providers schema JSON: {e}"))?;
    let schemas = schema_doc["provider_schemas"]
        .as_object()
        .ok_or_else(|| "tofu providers schema output has no provider_schemas".to_owned())?;
    for provider in NEMOCLAW_PROVIDERS {
        let key = format!("nvidia.github.io/nemoclaw/{provider}");
        if !schemas.contains_key(&key) {
            return Err(format!(
                "bundled OpenTofu did not load final provider schema for {key}"
            ));
        }
    }
    Ok(())
}
