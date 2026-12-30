// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use nemoclaw_runtime::{
    RuntimeSpec,
    hardware::{Capacity, GIB, firmware::FirmwareIdentity, nvidia},
};
use serde_json::json;

fn capacity() -> Capacity {
    let mut capacity = Capacity {
        firmware: FirmwareIdentity::DgxSpark,
        architecture: "arm64".into(),
        total: 128 * GIB,
        available: 120 * GIB,
        disk_free: 500 * GIB,
        ..Default::default()
    };
    nvidia::apply_observations(
        &mut capacity,
        "0, GPU-spark, NVIDIA JMJWOA-Generic-GPU, 12.1, [N/A], [N/A], 580.142, N/A",
        "",
    )
    .unwrap();
    capacity
}

#[test]
fn dgx_spark_admits_a_single_placeholder_with_spark_firmware() {
    let fixture: serde_json::Value =
        serde_saphyr::from_str(include_str!("fixtures/vllm.yaml")).unwrap();
    for recipe in [false, true] {
        let mut input = fixture.clone();
        if !recipe {
            input.as_object_mut().unwrap().remove("recipe");
            input["hardware"] = json!({"profile": "dgx-spark"});
        }
        let RuntimeSpec::Vllm(service) = RuntimeSpec::decode(&input.to_string()).unwrap() else {
            panic!("vLLM fixture")
        };
        service
            .check_capacity(&capacity(), true, 0, 0)
            .expect("Spark firmware must qualify the placeholder for profiles and recipes");
        let mut variant = capacity();
        variant.gpus[0].name = "NVIDIA JMJWOA-Generic-GB10".into();
        service.check_capacity(&variant, true, 0, 0).unwrap();
        for mismatch in [
            "firmware",
            "name",
            "empty-suffix",
            "compute",
            "higher-compute",
            "two-gpus",
        ] {
            let mut bad = capacity();
            match mismatch {
                "firmware" => bad.firmware = FirmwareIdentity::Unknown,
                "name" => bad.gpus[0].name = "unrecognized GPU".into(),
                "empty-suffix" => bad.gpus[0].name = "NVIDIA JMJWOA-Generic-".into(),
                "compute" => bad.gpus[0].compute_capability = 120,
                "higher-compute" => bad.gpus[0].compute_capability = 122,
                "two-gpus" => bad.gpus.push(bad.gpus[0].clone()),
                _ => unreachable!(),
            }
            assert!(
                service.check_capacity(&bad, true, 0, 0).is_err(),
                "recipe={recipe}, {mismatch}"
            );
        }
    }
}

#[test]
fn an_rtx_spark_with_less_memory_is_refused_for_its_gpu_family() {
    let mut input: serde_json::Value =
        serde_saphyr::from_str(include_str!("fixtures/vllm.yaml")).unwrap();
    input.as_object_mut().unwrap().remove("recipe");
    input["hardware"] = json!({"profile": "dgx-spark"});
    let RuntimeSpec::Vllm(service) = RuntimeSpec::decode(&input.to_string()).unwrap() else {
        panic!("vLLM fixture")
    };
    let mut rtx_spark = capacity();
    rtx_spark.firmware = FirmwareIdentity::Unknown;
    rtx_spark.wsl2 = true;
    rtx_spark.total = 31 * GIB;
    rtx_spark.available = 30 * GIB;
    rtx_spark.gpus[0].name = "NVIDIA RTX Spark N1X (6144-core Blackwell RTX GPU)".into();
    assert_eq!(
        service
            .check_capacity(&rtx_spark, true, 0, 0)
            .unwrap_err()
            .to_string(),
        "GPU 0: hardware.profile requires NVIDIA GB10; observed different GPU family"
    );
}
