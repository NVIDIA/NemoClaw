// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use nemoclaw_runtime::{
    RuntimeSpec,
    hardware::{Capacity, GIB, nvidia},
};
use serde_json::json;

fn capacity() -> Capacity {
    let mut capacity = Capacity {
        architecture: "arm64".into(),
        total: 128 * GIB,
        available: 120 * GIB,
        disk_free: 500 * GIB,
        ..Default::default()
    };
    nvidia::apply_observations(
        &mut capacity,
        "0, GPU-spark, NVIDIA JMJWOA-Generic-GPU, 12.1, [N/A], [N/A], 580.142",
        "",
    )
    .unwrap();
    capacity.gpus[0].pci_device_id = Some(0x2E1210DE);
    capacity
}

#[test]
fn dgx_spark_admits_the_placeholder_only_with_the_gb10_pci_identity() {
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
            .expect("GB10 PCI identity must qualify the placeholder for profiles and recipes");
        for mismatch in [
            "missing-id",
            "device",
            "vendor",
            "name",
            "compute",
            "driver",
            "architecture",
            "total",
            "available",
        ] {
            let mut bad = capacity();
            match mismatch {
                "missing-id" => bad.gpus[0].pci_device_id = None,
                "device" => bad.gpus[0].pci_device_id = Some(0x2E1310DE),
                "vendor" => bad.gpus[0].pci_device_id = Some(0x2E120001),
                "name" => bad.gpus[0].name = "unrecognized GPU".into(),
                "compute" => bad.gpus[0].compute_capability = 120,
                "driver" => bad.gpus[0].driver_major = 579,
                "architecture" => bad.architecture = "amd64".into(),
                "total" => bad.total = 117 * GIB,
                "available" => bad.available = GIB,
                _ => unreachable!(),
            }
            assert!(
                service.check_capacity(&bad, true, 0, 0).is_err(),
                "recipe={recipe}, {mismatch}"
            );
        }
    }
}
