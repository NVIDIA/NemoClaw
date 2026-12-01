// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use nemoclaw_runtime::{
    hardware::Capacity, hardware::GIB, hardware::Gpu, vllm::hardware_capacity::check_capacity,
};
use nemoclaw_sdk::{config::Document, config::schema::input_schema, services::ServiceDefinition};
use serde_json::{Value, json};

fn input() -> Value {
    crate::support::example("platforms/docker/vllm/dgx-spark/vllm.yaml")
}

#[test]
fn inference_requires_an_explicit_hardware_or_recipe_contract() {
    let mut value = input();
    value["spec"]["services"]["qwen"]
        .as_object_mut()
        .unwrap()
        .remove("hardware");
    assert!(Document::parse(value.to_string().as_bytes()).is_err());
    assert!(
        !jsonschema::validator_for(&input_schema())
            .unwrap()
            .is_valid(&value)
    );
}

#[test]
fn explicit_spark_profile_preserves_its_hardware_and_memory_requirements() {
    let mut value = input();
    value["spec"]["services"]["qwen"]["hardware"] = json!({"profile": "dgx-spark"});
    let doc = Document::parse(value.to_string().as_bytes()).unwrap();
    assert!(
        jsonschema::validator_for(&input_schema())
            .unwrap()
            .is_valid(&value)
    );
    assert_eq!(
        Document::parse(doc.yaml().unwrap().as_bytes()).unwrap(),
        doc
    );
    let ServiceDefinition::Vllm(service) = &doc.spec.services["qwen"] else {
        panic!("expected vllm")
    };
    let mut capacity = Capacity {
        architecture: "arm64".into(),
        total: 121 * GIB,
        available: 100 * GIB,
        free: 90 * GIB,
        disk_free: 200 * GIB,
        ..Default::default()
    };
    capacity.set_gpus(vec![Gpu {
        index: 0,
        uuid: "GPU-00000000-0000-0000-0000-000000000000".into(),
        pci_device_id: None,
        name: "NVIDIA GB10".into(),
        driver_major: 580,
        compute_capability: 121,
        memory: None,
    }]);
    check_capacity(service, &capacity, true, 0, 0).unwrap();
    for dimension in ["architecture", "gpu", "driver", "total", "available"] {
        let mut bad = capacity.clone();
        match dimension {
            "architecture" => bad.architecture = "amd64".into(),
            "gpu" => bad.gpus[0].name = "another GPU".into(),
            "driver" => bad.gpus[0].driver_major = 579,
            "total" => bad.total = 117 * GIB,
            "available" => bad.available = 39 * GIB,
            _ => unreachable!(),
        }
        assert!(
            check_capacity(service, &bad, true, 0, 0).is_err(),
            "{dimension}"
        );
    }
}

#[test]
fn spark_profile_rejects_unknown_ambiguous_and_dedicated_memory_settings() {
    let schema = jsonschema::validator_for(&input_schema()).unwrap();
    for hardware in [
        json!({"profile": "unknown"}),
        json!({"profile": "dgx-spark", "architecture": "amd64"}),
        json!({"profile": "dgx-spark", "unexpected": true}),
    ] {
        let mut value = input();
        value["spec"]["services"]["qwen"]["hardware"] = hardware;
        assert!(Document::parse(value.to_string().as_bytes()).is_err());
        assert!(!schema.is_valid(&value));
    }
    let mut value = input();
    let service = &mut value["spec"]["services"]["qwen"];
    service["hardware"] = json!({"profile": "dgx-spark"});
    service["memory"] = json!({"gpuMemoryUtilization": 0.75});
    assert!(Document::parse(value.to_string().as_bytes()).is_err());
    assert!(!schema.is_valid(&value));

    let mut value: Value =
        serde_saphyr::from_str(include_str!("fixtures/config/inline-recipe.yaml")).unwrap();
    value["spec"]["services"]["qwen"]["hardware"] = json!({"profile": "dgx-spark"});
    assert!(Document::parse(value.to_string().as_bytes()).is_err());
    assert!(!schema.is_valid(&value));
}
