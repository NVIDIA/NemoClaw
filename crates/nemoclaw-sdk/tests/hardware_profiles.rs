// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use nemoclaw_runtime::{
    hardware::Capacity, hardware::GIB, hardware::Gpu, hardware::GpuMemory,
    vllm::hardware_capacity::check_capacity, vllm::hardware_capacity::serving_memory,
};

const UUID: &str = "GPU-79b44e99-d10d-a381-8cd6-5ccb073eaea3";

/// `capacity` with one observed GPU, as the observation records it.
fn with_gpu(
    mut capacity: Capacity,
    name: &str,
    compute_capability: u32,
    driver_major: u32,
    memory: Option<GpuMemory>,
) -> Capacity {
    capacity.set_gpus(vec![Gpu {
        pci_device_id: None,
        index: 0,
        uuid: UUID.into(),
        name: name.into(),
        driver_major,
        compute_capability,
        memory,
    }]);
    capacity
}
use nemoclaw_sdk::{config::Document, config::schema::input_schema, services::ServiceDefinition};
use serde_json::{Value, json};

fn input(hardware: Value) -> Value {
    let mut value: Value = serde_saphyr::from_str(include_str!(
        "../../../examples/platforms/docker/vllm/dgx-spark/vllm.yaml"
    ))
    .unwrap();
    value["spec"]["services"]["qwen"]["hardware"] = hardware;
    value
}

#[test]
fn hardware_failures_report_the_requirement_and_observation() {
    let value = input(json!({"profile":"h100", "architecture":"amd64"}));
    let doc = Document::parse(value.to_string().as_bytes()).unwrap();
    let ServiceDefinition::Vllm(service) = &doc.spec.services["qwen"] else {
        panic!("expected vllm")
    };
    let capacity = with_gpu(
        Capacity {
            architecture: "amd64".into(),
            total: 512 * GIB,
            available: 400 * GIB,
            disk_free: 500 * GIB,
            ..Default::default()
        },
        "NVIDIA H100 80GB HBM3",
        90,
        610,
        Some(GpuMemory {
            total: 80 * GIB,
            free: 70 * GIB,
        }),
    );
    let mut old_driver = capacity.clone();
    old_driver.gpus[0].driver_major = 570;
    let error = check_capacity(service, &old_driver, true, 0, 0).unwrap_err();
    assert_eq!(
        error.to_string(),
        format!("{UUID}: hardware.minDriverMajor requires at least 580; observed 570")
    );
    let mut ollama_document: Value = serde_saphyr::from_str(include_str!(
        "../../../examples/platforms/docker/ollama/dgx-spark/managed-ollama-gpu.yaml"
    ))
    .unwrap();
    ollama_document["spec"]["services"]["qwen"]["hardware"] =
        json!({"profile":"h100", "architecture":"amd64"});
    let ollama_document = Document::parse(ollama_document.to_string().as_bytes()).unwrap();
    let ServiceDefinition::Ollama(ollama) = &ollama_document.spec.services["qwen"] else {
        panic!("expected Ollama")
    };
    let ollama_error =
        nemoclaw_runtime::ollama::hardware_capacity::check_memory(ollama, &old_driver, true)
            .unwrap_err();
    assert_eq!(ollama_error.to_string(), error.to_string());
    let mut old_compute = capacity.clone();
    old_compute.gpus[0].compute_capability = 89;
    assert_eq!(
        check_capacity(service, &old_compute, true, 0, 0)
            .unwrap_err()
            .to_string(),
        format!("{UUID}: hardware.minComputeCapability requires at least 90; observed 89")
    );
    let mut wrong_architecture = capacity.clone();
    wrong_architecture.architecture = "arm64".into();
    assert_eq!(
        check_capacity(service, &wrong_architecture, true, 0, 0)
            .unwrap_err()
            .to_string(),
        "hardware.architecture requires amd64; observed arm64"
    );
    let mut low_memory = capacity;
    low_memory.gpus[0].memory.as_mut().unwrap().free = GIB;
    let detail = check_capacity(service, &low_memory, true, 0, 0)
        .unwrap_err()
        .to_string();
    assert!(
        detail.contains(&format!(
            "{UUID}: GPU free memory (bytes) requires at least"
        )),
        "{detail}"
    );
    assert!(detail.contains(&format!("observed {GIB}")), "{detail}");
}

#[test]
fn a_dedicated_memory_service_at_the_reserve_floor_starts_when_26_gib_are_available() {
    // A 32 GiB host: MemTotal is a little below 32 GiB.
    let capacity = |gpu: &str, compute_capability, gpu_total, available| {
        with_gpu(
            Capacity {
                architecture: "amd64".into(),
                total: 31 * GIB,
                available,
                disk_free: 500 * GIB,
                ..Default::default()
            },
            gpu,
            compute_capability,
            580,
            Some(GpuMemory {
                total: gpu_total,
                free: gpu_total - GIB,
            }),
        )
    };
    let required = 26 * GIB;

    let mut vllm = input(json!({"profile": "h100", "architecture": "amd64"}));
    vllm["spec"]["services"]["qwen"]["memory"]["hostReserveGiB"] = json!(6);
    vllm["spec"]["services"]["qwen"]["memory"]["gpuMemoryGiB"] = json!(20);
    let document = Document::parse(vllm.to_string().as_bytes()).unwrap();
    let ServiceDefinition::Vllm(service) = &document.spec.services["qwen"] else {
        panic!("expected vLLM")
    };
    let check = |available| {
        nemoclaw_runtime::vllm::hardware_capacity::check_memory(
            service,
            &capacity("NVIDIA H100 80GB HBM3", 90, 80 * GIB, available),
            true,
        )
    };
    check(required).unwrap();
    let error = check(required - 1).unwrap_err().to_string();
    assert_eq!(
        error,
        format!(
            "host available memory (bytes) requires at least {required}; observed {}",
            required - 1
        )
    );

    let mut ollama: Value = serde_saphyr::from_str(include_str!(
        "../../../examples/platforms/docker/ollama/dgx-spark/managed-ollama-gpu.yaml"
    ))
    .unwrap();
    ollama["spec"]["services"]["qwen"]["hardware"] =
        json!({"profile": "l4", "architecture": "amd64"});
    ollama["spec"]["services"]["qwen"]["memory"]["hostReserveGiB"] = json!(6);
    let document = Document::parse(ollama.to_string().as_bytes()).unwrap();
    let ServiceDefinition::Ollama(service) = &document.spec.services["qwen"] else {
        panic!("expected Ollama")
    };
    let check = |available| {
        nemoclaw_runtime::ollama::hardware_capacity::check_memory(
            service,
            &capacity("NVIDIA L4", 89, 24 * GIB, available),
            true,
        )
    };
    check(required).unwrap();
    let error = check(required - 1).unwrap_err().to_string();
    assert!(
        error.starts_with("host available memory (bytes) requires at least"),
        "{error}"
    );
}

#[test]
fn profiles_validate_gpu_identity_and_keep_hbm_separate_from_host_ram() {
    let schema = jsonschema::validator_for(&input_schema()).unwrap();
    for (profile, gpu, cc, fixed_architecture) in [
        ("dgx-station", "NVIDIA GB300", 103, true),
        ("gb200", "NVIDIA GB200", 100, true),
        ("gb300", "NVIDIA GB300", 103, true),
        ("gh200", "NVIDIA GH200 480GB", 90, true),
        ("h100", "NVIDIA H100 80GB HBM3", 90, false),
        ("h200", "NVIDIA H200", 90, false),
        ("a100", "NVIDIA A100-SXM4-80GB", 80, false),
        ("a10", "NVIDIA A10", 86, false),
        ("a10g", "NVIDIA A10G", 86, false),
        ("a40", "NVIDIA A40", 86, false),
        ("l4", "NVIDIA L4", 89, false),
        ("l40", "NVIDIA L40", 89, false),
        ("l40s", "NVIDIA L40S", 89, false),
        ("t4", "Tesla T4", 75, false),
        ("rtx-6000-ada", "NVIDIA RTX 6000 Ada Generation", 89, false),
        (
            "rtx-pro-6000-blackwell",
            "NVIDIA RTX PRO 6000 Blackwell Server Edition",
            120,
            false,
        ),
        ("rtx-3090", "NVIDIA GeForce RTX 3090", 86, false),
        ("rtx-4090", "NVIDIA GeForce RTX 4090", 89, false),
        ("rtx-5090", "NVIDIA GeForce RTX 5090", 120, false),
    ] {
        for architecture in if fixed_architecture {
            &["arm64"][..]
        } else {
            &["amd64", "arm64"][..]
        } {
            let mut hardware = json!({"profile": profile});
            if !fixed_architecture {
                hardware["architecture"] = json!(architecture);
            }
            let value = input(hardware);
            assert!(schema.is_valid(&value), "{profile}");
            let doc = Document::parse(value.to_string().as_bytes()).unwrap();
            assert_eq!(
                Document::parse(doc.yaml().unwrap().as_bytes()).unwrap(),
                doc
            );
            let ServiceDefinition::Vllm(service) = &doc.spec.services["qwen"] else {
                panic!("expected vllm")
            };
            // Fixture capacity, not a datasheet assertion about this GPU model.
            let capacity = with_gpu(
                Capacity {
                    architecture: (*architecture).into(),
                    total: 512 * GIB,
                    available: 400 * GIB,
                    free: 300 * GIB,
                    disk_free: 500 * GIB,
                    ..Default::default()
                },
                gpu,
                cc,
                610,
                Some(GpuMemory {
                    total: 80 * GIB,
                    free: 70 * GIB,
                }),
            );
            check_capacity(service, &capacity, true, 0, 0).unwrap();
            assert_eq!(serving_memory(service, &capacity).unwrap(), 80 * GIB);
            for mismatch in [
                "name",
                "architecture",
                "compute",
                "memory",
                "free",
                "driver",
                "host",
            ] {
                let mut bad = capacity.clone();
                match mismatch {
                    "name" => bad.gpus[0].name = "NVIDIA unrelated GPU".into(),
                    "architecture" => {
                        bad.architecture = if *architecture == "arm64" {
                            "amd64"
                        } else {
                            "arm64"
                        }
                        .into()
                    }
                    "compute" => bad.gpus[0].compute_capability = cc - 1,
                    "memory" => bad.gpus[0].memory = None,
                    "free" => bad.gpus[0].memory.as_mut().unwrap().free = GIB,
                    "driver" => bad.gpus[0].driver_major = 579,
                    "host" => bad.available = GIB,
                    _ => unreachable!(),
                }
                assert!(
                    check_capacity(service, &bad, true, 0, 0).is_err(),
                    "{profile}: {mismatch}"
                );
            }
        }
    }
}

#[test]
fn profile_schema_requires_gpu_host_architecture_and_rejects_ambiguous_names() {
    let schema = jsonschema::validator_for(&input_schema()).unwrap();
    for hardware in [
        json!({"profile":"spark"}),
        json!({"profile":"gb100"}),
        json!({"profile":"b200"}),
        json!({"profile":"h100"}),
        json!({"profile":"l4", "architecture":"riscv64"}),
        json!({"profile":"dgx-station", "architecture":"amd64"}),
        json!({"profile":"dgx-spark", "minGpuMemoryBytes": 16 * GIB}),
        json!({"profile":"h100", "architecture":"amd64", "minComputeCapability":90}),
        json!({"profile":"h100", "architecture":"amd64", "minGpuMemoryBytes": null}),
        json!({"profile":"h100", "architecture":"amd64", "minGpuMemoryBytes": 0}),
        json!({"profile":"h100", "architecture":"amd64", "minGpuMemoryBytes": 5_u64 * (1 << 40)}),
        json!({"profile":"dgx-spark", "architecture": null}),
    ] {
        let value = input(hardware);
        assert!(
            Document::parse(value.to_string().as_bytes()).is_err(),
            "{value}"
        );
        assert!(!schema.is_valid(&value));
    }
    let value = input(json!({"profile":"dgx-spark"}));
    assert!(Document::parse(value.to_string().as_bytes()).is_ok());
    assert!(schema.is_valid(&value));
}

#[test]
fn fractional_profile_budgets_require_an_explicit_minimum_memory() {
    let schema = jsonschema::validator_for(&input_schema()).unwrap();
    let mut value = input(json!({"profile":"h100", "architecture":"amd64"}));
    value["spec"]["services"]["qwen"]["memory"] = json!({"gpuMemoryUtilization": 0.75});
    assert!(Document::parse(value.to_string().as_bytes()).is_err());
    assert!(!schema.is_valid(&value));
    value["spec"]["services"]["qwen"]["hardware"]["minGpuMemoryBytes"] = json!(64 * GIB);
    let doc = Document::parse(value.to_string().as_bytes()).unwrap();
    assert!(schema.is_valid(&value));
    let ServiceDefinition::Vllm(service) = &doc.spec.services["qwen"] else {
        panic!("expected vllm")
    };
    assert_eq!(service.gpu_bytes().unwrap(), 48 * GIB);
    let args = service.arguments("/data/model", 80 * GIB).unwrap();
    assert!(
        args.windows(2)
            .any(|p| p == ["--gpu-memory-utilization", "0.75"])
    );
    assert!(service.arguments("/data/model", 60 * GIB).is_err());
}

#[test]
fn similar_gpu_names_cannot_satisfy_a_different_profile() {
    for (profile, other) in [
        ("l4", "L40"),
        ("l40", "L40S"),
        ("a10", "A10G"),
        ("h100", "H1000"),
    ] {
        let value = input(json!({"profile":profile,"architecture":"amd64"}));
        let doc = Document::parse(value.to_string().as_bytes()).unwrap();
        let ServiceDefinition::Vllm(service) = &doc.spec.services["qwen"] else {
            panic!("expected vllm")
        };
        let capacity = with_gpu(
            Capacity {
                architecture: "amd64".into(),
                total: 128 * GIB,
                available: 100 * GIB,
                disk_free: 500 * GIB,
                ..Default::default()
            },
            &format!("NVIDIA {other}"),
            120,
            610,
            Some(GpuMemory {
                total: 80 * GIB,
                free: 70 * GIB,
            }),
        );
        assert!(
            check_capacity(service, &capacity, true, 0, 0).is_err(),
            "{profile}: {other}"
        );
    }
}

#[test]
fn brev_deepagents_l4_case_matches_schema_and_observed_aws_g6_2xlarge_capacity() {
    let raw = include_str!("../../nemoclaw-e2e/cases/docker-deepagents-ollama-l4.yaml");
    let value: Value = serde_saphyr::from_str(raw).unwrap();
    let schema = jsonschema::validator_for(&input_schema()).unwrap();
    assert!(
        schema.is_valid(&value),
        "case document failed schema validation"
    );

    let document = Document::parse(raw.as_bytes()).unwrap();
    let ServiceDefinition::Ollama(service) = &document.spec.services["ollama-server"] else {
        panic!("expected managed Ollama service");
    };
    assert_eq!(service.model.name, "qwen3:1.7b");
    assert_eq!(
        service.model.digest,
        "8f68893c685c3ddff2aa3fffce2aa60a30bb2da65ca488b61fff134a4d1730e7"
    );
    assert!(
        document
            .spec
            .inference_providers
            .values()
            .all(|provider| provider.credential.is_none()),
        "local L4 case must not require a hosted inference credential"
    );

    // Observed stock Brev AWS g6.2xlarge capacity: 23034 MiB L4 VRAM, 30 GiB RAM, 28 GiB available.
    const MIB: u64 = 1024 * 1024;
    let g6_2xlarge = with_gpu(
        Capacity {
            architecture: "amd64".into(),
            total: 30 * GIB,
            available: 28 * GIB,
            disk_free: 63 * GIB,
            ..Default::default()
        },
        "NVIDIA L4",
        89,
        595,
        Some(GpuMemory {
            total: 23_034 * MIB,
            free: 22_800 * MIB,
        }),
    );
    nemoclaw_runtime::ollama::hardware_capacity::check_memory(service, &g6_2xlarge, true).unwrap();
}
