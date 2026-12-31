// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::{
    CancellationToken, RuntimeSpec,
    hardware::{Capacity, GIB, nvidia},
    snapshot::{MANIFEST_FILE, ModelManifest},
    vllm::{HardwareProfile, ServiceHardware, recipes::huggingface},
};
use std::{fs, process::Command};

const CHILD: &str = "NEMOCLAW_TEST_VLLM_CHILD";

pub(super) fn simulated_host() -> Option<Capacity> {
    let mut capacity = Capacity {
        architecture: "arm64".into(),
        wsl2: true,
        total: std::env::var(CHILD).ok()?.parse().unwrap(),
        available: 24 * GIB,
        ..Default::default()
    };
    nvidia::apply_observations(
        &mut capacity,
        "0, GPU-rtx, NVIDIA RTX Spark N1X (6144-core Blackwell RTX GPU), 12.1, 64000, 63836, 616.99, 0x2E2A10DE",
        "",
    )
    .unwrap();
    Some(capacity)
}

#[tokio::test]
async fn dgx_spark_on_rtx_spark_rejects_the_profile_before_download_on_wsl() {
    check_rejection(33_266_212_864).await;
}

#[tokio::test]
async fn dgx_spark_on_rtx_spark_rejects_the_gpu_even_with_enough_host_memory() {
    check_rejection(128 * GIB).await;
}

async fn check_rejection(total: u64) {
    // Isolate the runtime's working directory, environment, and fake hf client.
    if std::env::var_os(CHILD).is_some() {
        crate::run(&CancellationToken::new(), &CancellationToken::new())
            .await
            .expect_err("the runtime must refuse the DGX Spark profile");
        return;
    }

    let mut service = crate::fixture();
    let manifest = service.recipe.take().unwrap().snapshot.unwrap();
    service.hardware = Some(ServiceHardware::Profile {
        profile: HardwareProfile::DgxSpark,
        architecture: None,
        min_gpu_memory_bytes: None,
    });
    service.memory.gpu_memory_gib = 88;
    service.memory.host_reserve_gib = 28;
    let directory = huggingface::directory(&service);
    let spec = serde_json::to_string(&RuntimeSpec::Vllm(Box::new(service))).unwrap();

    let root = tempfile::tempdir().unwrap();
    let model = root.path().join(&directory);
    fs::create_dir_all(&model).unwrap();
    // An unfinished inventory avoids Hub access while requiring a download.
    fs::write(
        model.join(MANIFEST_FILE),
        serde_json::to_vec(&ModelManifest::new(&manifest)).unwrap(),
    )
    .unwrap();
    crate::executable::write_executable(
        &root.path().join("hf"),
        r#"#!/bin/sh
echo "$@" > download
echo "$@" >&2
for dir do :; done
printf x > "$dir/config.json"
printf x > "$dir/model.safetensors"
"#,
    );
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            std::thread::current().name().unwrap(),
            "--nocapture",
        ])
        .current_dir(root.path())
        .env_clear()
        .env("PATH", root.path())
        .env(CHILD, total.to_string())
        .env("NEMOCLAW_RUNTIME_SPEC", &spec)
        .output()
        .unwrap();
    let log = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{log}");
    let status: serde_json::Value =
        serde_json::from_slice(&fs::read(root.path().join("status.json")).unwrap()).unwrap();
    assert_eq!(status["phase"], "stopped", "{log}");
    assert!(
        !root.path().join("download").exists(),
        "hf started on RTX Spark with {total} bytes of RAM\n{log}"
    );
    let detail = status["detail"].as_str().unwrap();
    assert!(
        detail.contains("NVIDIA GB10") || detail.contains("dgx-spark"),
        "{detail}"
    );
}
