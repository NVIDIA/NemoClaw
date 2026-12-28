// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! RTX Spark N1X admission: GPU identity, ARM64 host, and unified-memory capacity.

use nemoclaw_runtime::{
    RuntimeSpec,
    hardware::{Capacity, GIB, Gpu},
    vllm::{Service, hardware_capacity::serving_memory},
};
use serde_json::{Value, json};

#[test]
fn rtx_spark_serves_on_arm64_using_shared_memory_without_framebuffer_counters() {
    let service = rtx_spark_service();
    let capacity = rtx_spark_capacity("NVIDIA RTX Spark N1X");
    service.check_capacity(&capacity, true, 0, 0).unwrap();
    assert_eq!(serving_memory(&service, &capacity).unwrap(), 128 * GIB);
}

fn development_capacity() -> Capacity {
    let mut capacity = rtx_spark_capacity("NVIDIA JMJWOA-Generic-GPU");
    capacity.wsl2 = true;
    nemoclaw_runtime::hardware::nvidia::apply_observations(
        &mut capacity,
        "0, GPU-development, NVIDIA JMJWOA-Generic-GPU, 12.1, 111758, 100000, 616.99, 0x2E2A10DE",
        "",
    )
    .unwrap();
    capacity
}

#[test]
fn rtx_spark_admits_the_n1x_development_gpu_with_pci_and_wsl_identity() {
    rtx_spark_service()
        .check_capacity(&development_capacity(), true, 0, 0)
        .expect("the observed N1X development identity must pass without a product-name alias");
}

#[test]
fn rtx_spark_development_identity_keeps_platform_gpu_and_memory_guards() {
    let service = rtx_spark_service();
    for mismatch in [
        "architecture",
        "native-linux",
        "missing-pci",
        "vendor",
        "device",
        "name",
        "compute",
        "higher-compute",
        "driver",
        "two-gpus",
        "no-gpu",
        "total",
        "available",
    ] {
        let mut capacity = development_capacity();
        match mismatch {
            "architecture" => capacity.architecture = "amd64".into(),
            "native-linux" => capacity.wsl2 = false,
            "missing-pci" => capacity.gpus[0].pci_device_id = None,
            "vendor" => capacity.gpus[0].pci_device_id = Some(0x2e2a_1002),
            "device" => capacity.gpus[0].pci_device_id = Some(0x2e03_10de),
            "name" => capacity.gpus[0].name = "NVIDIA JMJWOA-Generic-GB10".into(),
            "compute" => capacity.gpus[0].compute_capability = 120,
            "higher-compute" => capacity.gpus[0].compute_capability = 122,
            "driver" => capacity.gpus[0].driver_major = 579,
            "two-gpus" => capacity.gpus.push(capacity.gpus[0].clone()),
            "no-gpu" => capacity.gpus.clear(),
            "total" => capacity.total = 28 * GIB - 1,
            "available" => capacity.available = 20 * GIB - 1,
            _ => unreachable!(),
        }
        assert!(
            service.check_capacity(&capacity, true, 0, 0).is_err(),
            "{mismatch}"
        );
    }
}

#[test]
fn rtx_spark_accepts_documented_n1x_names_and_rejects_unrecognized_gpu_identities() {
    let service = rtx_spark_service();
    for gpu in [
        "NVIDIA RTX Spark N1X",
        "NVIDIA RTX Spark N1X (6144-core Blackwell RTX GPU)",
        "NVIDIA RTX Spark N1X (5120-core Blackwell RTX GPU)",
    ] {
        service
            .check_capacity(&rtx_spark_capacity(gpu), true, 0, 0)
            .unwrap();
    }
    for gpu in [
        "NVIDIA GB10",
        "RTX Spark N1X",
        "NVIDIA RTX Spark N1X2",
        "NVIDIA RTX Spark N1X prototype",
        "NVIDIA RTX Spark N1X (4096-core Blackwell RTX GPU)",
        "NVIDIA RTX Spark N1X (6144-core Blackwell RTX GPU) extra",
        "NVIDIA RTX PRO 6000 Blackwell",
    ] {
        assert!(
            service
                .check_capacity(&rtx_spark_capacity(gpu), true, 0, 0)
                .is_err(),
            "{gpu}"
        );
    }
}

#[test]
fn rtx_spark_requires_arm64_compute_12_1_and_a_current_driver() {
    let service = rtx_spark_service();
    for mismatch in ["architecture", "compute", "driver"] {
        let mut capacity = rtx_spark_capacity("NVIDIA RTX Spark N1X");
        match mismatch {
            "architecture" => capacity.architecture = "amd64".into(),
            "compute" => capacity.gpus[0].compute_capability = 120,
            "driver" => capacity.gpus[0].driver_major = 579,
            _ => unreachable!(),
        }
        assert!(
            service.check_capacity(&capacity, true, 0, 0).is_err(),
            "{mismatch}"
        );
    }
}

#[test]
fn rtx_spark_rejects_incompatible_architecture_and_dedicated_memory_declarations() {
    for hardware in [
        json!({"profile": "rtx-spark", "architecture": "amd64"}),
        json!({"profile": "rtx-spark", "minGpuMemoryBytes": 32 * GIB}),
    ] {
        let mut input = rtx_spark_input();
        input["hardware"] = hardware;
        assert!(RuntimeSpec::decode(&input.to_string()).is_err());
    }
    let mut fractional = rtx_spark_input();
    fractional["hardware"]["minGpuMemoryBytes"] = json!(32 * GIB);
    fractional["memory"]["gpuMemoryGiB"] = json!(0);
    fractional["memory"]["kvCacheGiB"] = json!(0);
    fractional["memory"]["gpuMemoryUtilization"] = json!(0.75);
    assert!(RuntimeSpec::decode(&fractional.to_string()).is_err());
}

#[test]
fn rtx_spark_shared_memory_capacity_follows_the_service_budget() {
    let service = rtx_spark_service();
    let mut capacity = rtx_spark_capacity("NVIDIA RTX Spark N1X");
    capacity.total = 116 * GIB;
    capacity.available = 108 * GIB;
    service.check_capacity(&capacity, true, 0, 0).unwrap();
    for mismatch in ["total", "available"] {
        let mut insufficient = capacity.clone();
        match mismatch {
            "total" => insufficient.total -= 1,
            "available" => insufficient.available -= 1,
            _ => unreachable!(),
        }
        assert!(
            service.check_capacity(&insufficient, true, 0, 0).is_err(),
            "{mismatch}"
        );
    }
    capacity.total = 32 * GIB;
    capacity.available = 24 * GIB;
    service
        .hardware
        .as_ref()
        .unwrap()
        .check_compatibility(&capacity)
        .unwrap();
    assert!(service.check_capacity(&capacity, true, 0, 0).is_err());
}

fn wsl_memory_case() -> (Box<Service>, Capacity) {
    let mut service = rtx_spark_service();
    service.memory.gpu_memory_gib = 32;
    service.memory.kv_cache_gib = 4;
    let mut capacity = development_capacity();
    capacity.total = 33_266_212_864;
    capacity.available = 24 * GIB;
    capacity.gpus[0].memory = Some(nemoclaw_runtime::hardware::GpuMemory {
        total: 67_108_864_000,
        free: 66_936_897_536,
    });
    (service, capacity)
}

#[test]
fn rtx_wsl_budgets_the_gpu_carveout_separately_from_guest_ram() {
    let (service, mut capacity) = wsl_memory_case();
    service
        .check_capacity(&capacity, true, 0, 0)
        .expect("GPU-exclusive allocations must not consume the WSL CPU-memory budget");
    capacity.cuda_total = Some(117_186_465_792);
    let args = service
        .arguments("/model", serving_memory(&service, &capacity).unwrap())
        .unwrap();
    let utilization = args
        .windows(2)
        .find(|pair| pair[0] == "--gpu-memory-utilization")
        .unwrap();
    assert_eq!(
        utilization[1], "0.293",
        "vLLM's denominator is CUDA total, not NVML or WSL RAM"
    );
    assert!(
        args.windows(2)
            .any(|pair| pair == ["--kv-cache-memory-bytes", &(4 * GIB).to_string()])
    );
}

#[test]
fn rtx_wsl_refuses_missing_or_insufficient_memory_and_preserves_refresh() {
    let (service, capacity) = wsl_memory_case();
    for mismatch in [
        "gpu-total",
        "gpu-free",
        "gpu-missing",
        "host-total",
        "host-available",
    ] {
        let mut insufficient = capacity.clone();
        match mismatch {
            "gpu-total" => insufficient.gpus[0].memory.as_mut().unwrap().total = 32 * GIB - 1,
            "gpu-free" => insufficient.gpus[0].memory.as_mut().unwrap().free = 32 * GIB - 1,
            "gpu-missing" => insufficient.gpus[0].memory = None,
            "host-total" => insufficient.total = 28 * GIB - 1,
            "host-available" => insufficient.available = 20 * GIB - 1,
            _ => unreachable!(),
        }
        assert!(
            service.check_capacity(&insufficient, true, 0, 0).is_err(),
            "{mismatch}"
        );
    }
    let mut running = capacity.clone();
    running.gpus[0].memory.as_mut().unwrap().free = 0;
    running.available = 0;
    service
        .check_capacity(&running, false, 0, 0)
        .expect("refresh must not count running allocations as new demand");
    let mut boundary = capacity;
    boundary.total = 28 * GIB;
    boundary.available = 20 * GIB;
    boundary.gpus[0].memory = Some(nemoclaw_runtime::hardware::GpuMemory {
        total: 32 * GIB,
        free: 32 * GIB,
    });
    service.check_capacity(&boundary, true, 0, 0).unwrap();
}

#[test]
fn rtx_wsl_never_substitutes_host_or_nvml_memory_for_an_unobservable_cuda_total() {
    let (service, mut capacity) = wsl_memory_case();
    for total in [None, Some(0), Some(32 * GIB), Some(4096 * GIB + 1)] {
        capacity.cuda_total = total;
        assert!(serving_memory(&service, &capacity).is_err(), "{total:?}");
    }
}

fn rtx_spark_input() -> Value {
    json!({
        "kind": "vllm",
        "hardware": {"profile": "rtx-spark"},
        "model": {"repository": "owner/model", "revision": "a".repeat(40)},
        "serving": {"port": 19103, "contextTokens": 65536, "maxSequences": 1,
            "batchTokens": 1024, "startupTimeoutSeconds": 3600},
        "memory": {"gpuMemoryGiB": 88, "hostReserveGiB": 28, "kvCacheGiB": 8,
            "minAvailableGiB": 8, "minFreeGiB": 3, "freeGateGiB": 12,
            "consecutiveSamples": 5}
    })
}

fn rtx_spark_service() -> Box<Service> {
    let RuntimeSpec::Vllm(service) = RuntimeSpec::decode(&rtx_spark_input().to_string())
        .expect("RTX Spark accepts its ARM64 unified-memory contract")
    else {
        panic!("expected vLLM")
    };
    service
}

fn rtx_spark_capacity(gpu: &str) -> Capacity {
    let mut capacity = Capacity {
        architecture: "arm64".into(),
        total: 128 * GIB,
        available: 120 * GIB,
        disk_free: 500 * GIB,
        ..Default::default()
    };
    capacity.set_gpus(vec![Gpu {
        pci_device_id: None,
        index: 0,
        uuid: "GPU-00000000-0000-0000-0000-000000000000".into(),
        name: gpu.into(),
        driver_major: 580,
        compute_capability: 121,
        memory: None,
    }]);
    capacity
}
