// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use nemoclaw_sdk::{
    compile::{Generations, compile_runtime, runtime_targets},
    config::{DEFAULT_GATEWAY_IMAGE, Document},
    managed,
};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const MEMORY_LABEL: &str = "nemoclaw.nvidia.com/memory-limit-gib";

fn label<'a>(container: &'a Value, name: &str) -> Option<&'a str> {
    container["labels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|label| label["label"] == name)
        .map(|label| label["value"].as_str().unwrap())
}

fn dependencies(resource: &Value) -> BTreeSet<&str> {
    resource["depends_on"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap())
        .collect()
}

#[test]
fn runtime_compilation_does_not_require_openshell_resource_generations() {
    let document =
        Document::parse(include_bytes!("fixtures/config/spark.yaml").as_slice()).unwrap();
    let generations = ["managed_gateway", "inference_service"]
        .map(|kind| (kind.into(), "b".repeat(32)))
        .into();
    let graph = compile_runtime(&document, &generations, "0.1.0").unwrap();
    assert!(graph["resource"]["docker_container"].is_object());
    assert!(graph["resource"].get("openshell_sandbox").is_none());
    assert!(graph["data"].get("fabric_agent_readiness").is_none());
}

#[test]
fn docker_model_limits_reach_opentofu_and_native_container_configuration() {
    let gib = 1_i64 << 30;
    for input in [
        include_str!("fixtures/config/spark.yaml"),
        include_str!("fixtures/config/managed-ollama.yaml"),
    ] {
        let baseline = Document::parse(input.as_bytes()).unwrap();
        let generations = ["managed_gateway", "inference_service", "ollama_service"]
            .map(|kind| (kind.into(), "b".repeat(32)))
            .into();
        // Millicores become the decimal CPU count that `docker --cpus` takes.
        for (cpu, cpus, memory_gib) in [
            (1250, "1.25", 64),
            (2000, "2", 128),
            (10, "0.01", 48),
            (1, "0.001", 32),
        ] {
            let mut value = serde_json::to_value(&baseline).unwrap();
            for service in value["spec"]["services"]
                .as_object_mut()
                .unwrap()
                .values_mut()
            {
                service["container"] = json!({"cpuLimitMillis":cpu, "memoryLimitGiB":memory_gib});
            }
            let document = Document::parse(value.to_string().as_bytes()).unwrap();
            let graph = compile_runtime(&document, &generations, "0.1.0").unwrap();
            for target in runtime_targets(&document, &generations)
                .unwrap()
                .iter()
                .filter(|target| {
                    matches!(target.kind.as_str(), "inference_service" | "ollama_service")
                })
            {
                let (_, name) = target.address.split_once('.').unwrap();
                let container = &graph["resource"]["docker_container"][name];
                assert_eq!(container["cpus"], cpus, "{}", target.kind);
                // The pinned provider updates memory in place, so a memory limit
                // forces replacement through a label.
                assert_eq!(
                    label(container, MEMORY_LABEL),
                    Some(memory_gib.to_string().as_str())
                );
                assert_eq!(container["memory"], memory_gib * 1024);
                assert_eq!(container["memory_swap"], memory_gib * 1024);
                let spec: nemoclaw_sdk::managed::Spec =
                    serde_json::from_str(&target.values["spec"]).unwrap();
                let host = spec.container("/data").unwrap().host_config.unwrap();
                assert_eq!(host.nano_cpus, Some(i64::from(cpu) * 1_000_000));
                assert_eq!(host.memory, Some(memory_gib * gib));
                assert_eq!(host.memory_swap, host.memory);
            }
        }
    }
}

#[test]
fn a_named_gpu_reaches_opentofu_and_the_native_device_request() {
    for input in [
        include_str!("fixtures/config/spark.yaml"),
        include_str!("fixtures/config/managed-ollama.yaml"),
    ] {
        let baseline = Document::parse(input.as_bytes()).unwrap();
        let generations = ["managed_gateway", "inference_service", "ollama_service"]
            .map(|kind| (kind.into(), "b".repeat(32)))
            .into();
        for gpu in ["GPU-79b44e99-d10d-a381-8cd6-5ccb073eaea3", "1"] {
            let mut value = serde_json::to_value(&baseline).unwrap();
            for service in value["spec"]["services"]
                .as_object_mut()
                .unwrap()
                .values_mut()
            {
                service["container"] = json!({"gpuDevices": [gpu]});
            }
            let document = Document::parse(value.to_string().as_bytes()).unwrap();
            let exported = serde_json::to_value(&document).unwrap();
            assert!(
                exported["spec"]["services"]
                    .as_object()
                    .unwrap()
                    .values()
                    .all(|service| service["container"]["gpuDevices"] == json!([gpu]))
            );
            let graph = compile_runtime(&document, &generations, "0.1.0").unwrap();
            for target in runtime_targets(&document, &generations)
                .unwrap()
                .iter()
                .filter(|target| {
                    matches!(target.kind.as_str(), "inference_service" | "ollama_service")
                })
            {
                let (_, name) = target.address.split_once('.').unwrap();
                let container = &graph["resource"]["docker_container"][name];
                assert_eq!(
                    container["gpus"],
                    format!("device={gpu}"),
                    "{}",
                    target.kind
                );
                let spec: nemoclaw_sdk::managed::Spec =
                    serde_json::from_str(&target.values["spec"]).unwrap();
                let host = spec.container("/data").unwrap().host_config.unwrap();
                let requests = host.device_requests.unwrap();
                assert_eq!(requests.len(), 1);
                assert_eq!(requests[0].device_ids, Some(vec![gpu.to_owned()]));
                assert_eq!(requests[0].count, None);
                assert_eq!(requests[0].capabilities, Some(vec![vec!["gpu".to_owned()]]));
            }
        }
    }
}

#[test]
fn omitted_docker_model_limits_use_independent_defaults() {
    for input in [
        include_str!("fixtures/config/spark.yaml"),
        include_str!("fixtures/config/managed-ollama.yaml"),
    ] {
        let baseline = Document::parse(input.as_bytes()).unwrap();
        let generations = ["managed_gateway", "inference_service", "ollama_service"]
            .map(|kind| (kind.into(), "b".repeat(32)))
            .into();
        let mut omitted = None;
        for (limits, cpu, memory_gib) in [
            (None, None, 104),
            (Some(json!({"sharedMemoryGiB":4})), None, 104),
            (Some(json!({"cpuLimitMillis":250})), Some(250), 104),
            (Some(json!({"memoryLimitGiB":48})), None, 48),
            (Some(json!({"memoryLimitGiB":104})), None, 104),
        ] {
            let mut value = serde_json::to_value(&baseline).unwrap();
            for service in value["spec"]["services"]
                .as_object_mut()
                .unwrap()
                .values_mut()
            {
                let object = service.as_object_mut().unwrap();
                object.remove("container");
                if let Some(limits) = &limits {
                    object.insert("container".into(), limits.clone());
                }
            }
            let document = Document::parse(value.to_string().as_bytes()).unwrap();
            let graph = compile_runtime(&document, &generations, "0.1.0").unwrap();
            let targets = runtime_targets(&document, &generations).unwrap();
            let services: Vec<_> = targets
                .iter()
                .filter(|target| {
                    matches!(target.kind.as_str(), "inference_service" | "ollama_service")
                })
                .collect();
            assert_eq!(services.len(), 1);
            let target = services[0];
            let (_, name) = target.address.split_once('.').unwrap();
            let container = &graph["resource"]["docker_container"][name];
            assert_eq!(container["memory"], memory_gib * 1024);
            assert_eq!(container["memory_swap"], container["memory"]);
            assert_eq!(
                label(container, MEMORY_LABEL),
                Some(memory_gib.to_string().as_str())
            );
            match &limits {
                None => omitted = Some(graph.clone()),
                Some(limits) if limits.get("memoryLimitGiB") == Some(&json!(104)) => {
                    assert_eq!(Some(&graph), omitted.as_ref());
                }
                Some(_) => {}
            }
            let spec: nemoclaw_sdk::managed::Spec =
                serde_json::from_str(&target.values["spec"]).unwrap();
            let process = spec.process.as_ref().unwrap();
            assert_eq!(process.cpu_limit_millis, cpu);
            let host = spec.container("/data").unwrap().host_config.unwrap();
            assert_eq!(host.memory, Some(memory_gib * (1_i64 << 30)));
            assert_eq!(host.memory_swap, host.memory);
            if cpu.is_none() {
                assert!(container.get("cpus").is_none());
                assert!(host.nano_cpus.is_none());
                assert!(
                    serde_json::to_value(process)
                        .unwrap()
                        .get("cpu_limit_millis")
                        .is_none()
                );
            }
        }
    }
}

#[test]
fn docker_model_update_policy_does_not_change_runtime_resources() {
    for input in [
        include_str!("../../nemoclaw-e2e/cases/docker-openclaw-nim.yaml"),
        include_str!("../../nemoclaw-e2e/cases/docker-openclaw-llama-cpp.yaml"),
        include_str!("fixtures/config/spark.yaml"),
        include_str!("fixtures/config/managed-ollama.yaml"),
    ] {
        let document = Document::parse(input.as_bytes()).unwrap();
        let generations = ["managed_gateway", "inference_service", "ollama_service"]
            .map(|kind| (kind.into(), "b".repeat(32)))
            .into();
        let graph = compile_runtime(&document, &generations, "0.1.0").unwrap();
        let targets = runtime_targets(&document, &generations).unwrap();
        let mut updated = serde_json::to_value(document).unwrap();
        for service in updated["spec"]["services"]
            .as_object_mut()
            .unwrap()
            .values_mut()
        {
            service["updatePolicy"] = json!("Recreate");
        }
        let updated = Document::parse(updated.to_string().as_bytes()).unwrap();
        assert_eq!(
            compile_runtime(&updated, &generations, "0.1.0").unwrap(),
            graph
        );
        assert_eq!(runtime_targets(&updated, &generations).unwrap(), targets);
    }
}

#[test]
fn multiple_services_share_image_acquisition_without_custom_capacity_gates() {
    let document = Document::parse(
        include_bytes!("../../../examples/platforms/docker/vllm/dgx-spark/two-models.yaml")
            .as_slice(),
    )
    .unwrap();
    let generations: Generations = [
        "workspace",
        "provider",
        "sandbox",
        "managed_gateway",
        "inference_service",
    ]
    .map(|kind| (kind.into(), "b".repeat(32)))
    .into();
    let graph = compile_runtime(&document, &generations, "0.1.0").unwrap();
    assert!(
        graph["data"].get("vllm_capacity").is_none()
            && graph["data"].get("ollama_capacity").is_none()
    );
    assert!(
        graph["data"].get("fabric_agent_readiness").is_none(),
        "the runtime graph cannot observe sandboxes owned by the deployment graph"
    );
    let readiness = &graph["data"]["openshell_gateway"]["current"];
    assert_eq!(readiness["wait_timeout_seconds"], 90);
    assert_eq!(readiness["required_compute_drivers"], json!(["docker"]));
    assert_eq!(
        readiness["depends_on"],
        json!([
            "docker_container.managed_gateway_runtime",
            "data.openshell_docker_gateway_readiness.current"
        ])
    );
    assert_eq!(
        readiness["lifecycle"]["postcondition"][0]["condition"],
        "${self.compatible}"
    );
    let containers = graph["resource"]["docker_container"].as_object().unwrap();
    let fast = &containers["inference_service_inference_fast"];
    let smart = &containers["inference_service_inference_smart"];
    let image = fast["image"].as_str().unwrap();
    assert_eq!(
        smart["image"], image,
        "services using the same image share acquisition"
    );
    let image_name = image
        .strip_prefix("${docker_image.")
        .unwrap()
        .strip_suffix(".image_id}")
        .unwrap();
    assert!(graph["resource"]["docker_image"].get(image_name).is_some());
    for attrs in [fast, smart] {
        assert!(attrs.get("lifecycle").is_none());
        assert_eq!(attrs["gpus"], "all");
        assert!(attrs["memory"].as_i64().unwrap() > 0);
        assert_eq!(attrs["memory"], attrs["memory_swap"]);
    }
}
#[test]
fn managed_graph_separates_retained_storage_from_replaceable_processes() {
    let document =
        Document::parse(include_bytes!("fixtures/config/spark.yaml").as_slice()).unwrap();
    let generations: Generations = [
        "workspace",
        "provider",
        "sandbox",
        "managed_gateway",
        "inference_service",
    ]
    .into_iter()
    .map(|k| (k.into(), "b".repeat(32)))
    .collect();
    let graph = compile_runtime(&document, &generations, "0.1.0").unwrap();
    let targets = runtime_targets(&document, &generations).unwrap();
    for (kind, name) in [
        ("openshell_gateway_storage", "runtime"),
        ("docker_volume", "inference_storage_inference_qwen"),
    ] {
        assert_eq!(
            graph["resource"][kind][name]["lifecycle"]["prevent_destroy"],
            true
        );
    }
    assert_eq!(
        graph["resource"]["docker_container"]["managed_gateway_runtime"]["depends_on"],
        json!([
            "openshell_gateway_storage.runtime",
            "data.host_image.runtime_image_acquired_inference_service_inference_qwen"
        ])
    );
    let gateway = &graph["resource"]["docker_container"]["managed_gateway_runtime"];
    let gateway_spec = nemoclaw_sdk::managed::Spec::from_gateway_row(
        nemoclaw_sdk::managed::GATEWAY_STORAGE_KIND,
        &graph["resource"]["openshell_gateway_storage"]["runtime"]
            .as_object()
            .unwrap()
            .iter()
            .filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned())))
            .collect(),
    )
    .unwrap();
    let launch = &graph["data"]["openshell_docker_gateway_runtime"]["managed_gateway_runtime"];
    assert_eq!(
        launch["data_path"],
        "${openshell_gateway_storage.runtime.data_path}"
    );
    let gateway_port = launch["endpoint"]
        .as_str()
        .unwrap()
        .rsplit_once(':')
        .unwrap()
        .1
        .parse::<u16>()
        .unwrap();
    assert!(gateway.get("network_mode").is_none());
    assert_eq!(
        gateway["networks_advanced"],
        json!([{
            "name": gateway_spec.network(),
            "ipv4_address": gateway_spec.gateway_address().unwrap()
        }])
    );
    assert_eq!(
        gateway["ports"],
        json!([{
            "internal": gateway_port,
            "external": gateway_port,
            "ip": "127.0.0.1",
            "protocol": "tcp"
        }])
    );
    assert_eq!(
        dependencies(&graph["resource"]["docker_container"]["inference_service_inference_qwen"]),
        BTreeSet::from([
            "docker_container.managed_gateway_runtime",
            "docker_volume.inference_storage_inference_qwen",
            "data.host_image.runtime_image_acquired_inference_service_inference_qwen"
        ])
    );
    for target in targets
        .into_iter()
        .filter(|target| target.address.starts_with("nemoclaw_"))
    {
        let attrs = &graph["resource"][format!("nemoclaw_{}", target.kind)]
            [target.address.split_once('.').unwrap().1];
        for (name, value) in &target.values {
            assert_eq!(attrs[name], json!(value), "{}.{name}", target.address);
        }
        assert!(
            attrs.get("running").is_none(),
            "running is observed, not declared readiness"
        );
    }
    assert_eq!(gateway_spec.layout, 1);
    assert!(
        graph["resource"]["openshell_gateway_storage"]["runtime"]
            .get("endpoint")
            .is_none(),
        "Docker gateway storage does not depend on the listen port"
    );
}

#[test]
fn caller_volumes_remain_external_through_changes_restore_and_recreation() {
    let baseline =
        Document::parse(include_bytes!("fixtures/config/spark.yaml").as_slice()).unwrap();
    let mounts = json!({"docker": {"mounts": [
        {"type": "volume", "source": "caller-workspace", "target": "/sandbox/workspace", "read_only": false},
        {"type": "volume", "source": "caller-artifacts", "target": "/sandbox/artifacts", "read_only": false}
    ]}});
    let mut value = serde_json::to_value(baseline).unwrap();
    value["spec"]["sandboxes"]["assistant"]["driverConfig"] = mounts.clone();
    value["spec"]["gateway"]["config"]["openshell.drivers.docker"] =
        json!({"allow_driver_config": true});
    let baseline = Document::parse(value.to_string().as_bytes()).unwrap();
    value["spec"]["sandboxes"]["assistant"]["agent"]["tools"] =
        json!({"enabled": ["fixture-shell"]});
    let changed = Document::parse(value.to_string().as_bytes()).unwrap();

    for (phase, document, generation) in [
        ("baseline", &baseline, "a"),
        ("configuration change", &changed, "a"),
        ("restore", &baseline, "a"),
        ("recreation", &baseline, "b"),
    ] {
        let generations: Generations = [
            "workspace",
            "provider",
            "sandbox",
            "managed_gateway",
            "inference_service",
        ]
        .map(|kind| (kind.into(), generation.repeat(32)))
        .into();
        let mut graph = nemoclaw_sdk::compile::compile(document, &generations, "0.1.0").unwrap();
        let established = graph["resource"]
            .as_object()
            .unwrap()
            .iter()
            .flat_map(|(kind, instances)| {
                instances
                    .as_object()
                    .unwrap()
                    .keys()
                    .map(move |name| format!("{kind}.{name}"))
            })
            .collect();
        let teardown =
            nemoclaw_sdk::compile::compile_teardown(document, &generations, "0.1.0", &established)
                .unwrap();
        let driver_config = graph["resource"]["openshell_sandbox"]["assistant"]
            .as_object_mut()
            .unwrap()
            .remove("driver_config")
            .unwrap();
        let decoded: Value = match driver_config.as_str() {
            Some(text) => serde_json::from_str(text).unwrap(),
            None => driver_config,
        };
        assert_eq!(
            decoded, mounts,
            "{phase}: caller mounts reach only the sandbox driver"
        );
        for volume in ["caller-workspace", "caller-artifacts"] {
            assert!(
                !graph["resource"].to_string().contains(volume),
                "{phase}: {volume} entered another graph binding"
            );
            assert!(
                !serde_json::to_string(&runtime_targets(document, &generations).unwrap())
                    .unwrap()
                    .contains(volume),
                "{phase}: {volume} became managed runtime storage"
            );
            assert!(
                !teardown.graph.to_string().contains(volume),
                "{phase}: {volume} entered teardown"
            );
            assert!(
                teardown
                    .retained
                    .iter()
                    .all(|address| !address.contains(volume)),
                "{phase}: {volume} became retained managed storage"
            );
        }
    }
}

#[test]
fn remote_service_is_independent_of_the_external_sandbox_gateway() {
    let document =
        Document::parse(include_bytes!("fixtures/config/spark.yaml").as_slice()).unwrap();
    let mut value = serde_json::to_value(document).unwrap();
    value["spec"]["gateway"] = json!({"management":"external","endpoint":"http://127.0.0.1:17670",
        "target":{"podman":{}}});
    value["spec"]["services"]["qwen"]["placement"] =
        json!({"engine":"ssh://operator@gpu-box","networkCIDR":"172.30.119.0/24"});
    value["spec"]["services"]["qwen"]["publication"] =
        json!({"endpoint":"http://10.0.0.8:18888/v1","bindAddress":"10.0.0.8"});
    let bytes = serde_json::to_vec(&value).unwrap();
    let document = Document::parse(bytes.as_slice()).unwrap();
    let generations: Generations = ["workspace", "provider", "sandbox", "inference_service"]
        .into_iter()
        .map(|k| (k.into(), "b".repeat(32)))
        .collect();
    let graph = compile_runtime(&document, &generations, "0.1.0").unwrap();
    assert!(graph["resource"].get("openshell_podman_gateway").is_none());
    let container = &graph["resource"]["docker_container"]["inference_service_inference_qwen"];
    let (network_name, _) = graph["resource"]["docker_network"]
        .as_object()
        .unwrap()
        .iter()
        .find(|(_, attrs)| attrs["name"] == container["network_mode"])
        .expect("the service must join its declared network");
    let network_address = format!("docker_network.{network_name}");
    assert_eq!(
        dependencies(container),
        BTreeSet::from([
            "docker_volume.inference_storage_inference_qwen",
            network_address.as_str(),
            "data.host_image.runtime_image_acquired_inference_service_inference_qwen",
        ])
    );
    assert_eq!(
        document.inference_endpoint().unwrap(),
        "http://10.0.0.8:18888/v1"
    );
    let mut changed_gateway = document.clone();
    let nemoclaw_sdk::config::Gateway::External(gateway) = &mut changed_gateway.spec.gateway else {
        panic!("expected an external gateway");
    };
    gateway.endpoint = "http://127.0.0.1:17999".into();
    let original_targets = runtime_targets(&document, &generations).unwrap();
    let changed_targets = runtime_targets(&changed_gateway, &generations).unwrap();
    let by_address = |targets: Vec<nemoclaw_sdk::compile::Target>| {
        targets
            .into_iter()
            .map(|target| (target.address, target.values))
            .collect::<std::collections::BTreeMap<_, _>>()
    };
    assert_eq!(
        by_address(original_targets),
        by_address(changed_targets),
        "gateway connection leaked into remote model identity"
    );

    let targets = runtime_targets(&document, &generations).unwrap();
    let service = targets
        .iter()
        .find(|target| target.address == "docker_container.inference_service_inference_qwen")
        .unwrap();
    let spec: nemoclaw_sdk::managed::Spec = serde_json::from_str(&service.values["spec"]).unwrap();
    assert_eq!(spec.engine(), "ssh://operator@gpu-box");
    let launch = serde_json::to_value(spec.container("/data").unwrap()).unwrap();
    assert!(
        launch["Env"]
            .as_array()
            .unwrap()
            .iter()
            .all(|entry| !entry.as_str().unwrap().contains("ssh://"))
    );
    assert_eq!(
        launch["HostConfig"]["PortBindings"]["18888/tcp"][0]["HostIp"],
        "10.0.0.8"
    );
    for field in ["placement", "publication"] {
        let mut invalid = value.clone();
        invalid["spec"]["services"]["qwen"]
            .as_object_mut()
            .unwrap()
            .remove(field);
        assert!(Document::parse(serde_json::to_vec(&invalid).unwrap().as_slice()).is_err());
    }
    for cidr in ["172.30.119.8/24", "10.0.0.0/24", "172.030.119.0/24"] {
        let mut invalid = value.clone();
        invalid["spec"]["services"]["qwen"]["placement"]["networkCIDR"] = json!(cidr);
        assert!(Document::parse(serde_json::to_vec(&invalid).unwrap().as_slice()).is_err());
    }
    let mut invalid = value.clone();
    invalid["spec"]["services"]["qwen"]["publication"]["bindAddress"] = json!("0.0.0.0");
    assert!(Document::parse(serde_json::to_vec(&invalid).unwrap().as_slice()).is_err());
}

#[test]
fn docker_provider_owns_disposable_compute_and_image_acquisition() {
    let document =
        Document::parse(include_bytes!("fixtures/config/spark.yaml").as_slice()).unwrap();
    let generations = [
        "workspace",
        "provider",
        "sandbox",
        "managed_gateway",
        "inference_service",
    ]
    .map(|kind| (kind.into(), "b".repeat(32)))
    .into();
    let graph = compile_runtime(&document, &generations, "0.1.0").unwrap();
    assert!(
        graph["resource"]
            .get("nemoclaw_inference_service")
            .is_none()
    );
    let container = &graph["resource"]["docker_container"]["inference_service_inference_qwen"];
    assert_eq!(container["gpus"], "all");
    assert!(
        container["image"]
            .as_str()
            .unwrap()
            .starts_with("${docker_image.")
    );
    assert!(
        graph["data"].get("vllm_capacity").is_none()
            && graph["data"].get("ollama_capacity").is_none()
    );
    assert!(container.get("lifecycle").is_none());
    let targets = runtime_targets(&document, &generations).unwrap();
    assert!(targets.iter().any(|target| target.address
        == "docker_container.inference_service_inference_qwen"
        && target.kind == "inference_service"));
    assert!(targets.iter().any(|target| target.kind == "docker_image"));
}

#[test]
fn service_readiness_follows_provider_identity_and_is_fresh_on_unchanged_apply() {
    let document =
        Document::parse(include_bytes!("fixtures/config/spark.yaml").as_slice()).unwrap();
    let generations = [
        "workspace",
        "provider",
        "sandbox",
        "managed_gateway",
        "inference_service",
    ]
    .map(|kind| (kind.into(), "a".repeat(32)))
    .into();
    let graph = compile_runtime(&document, &generations, "0.1.0").unwrap();
    let readiness = &graph["data"]["vllm_readiness"]["inference_service_inference_qwen"];
    assert_eq!(
        readiness["container_id"],
        "${docker_container.inference_service_inference_qwen.id}"
    );
    assert_eq!(readiness["read_trigger"], "${timestamp() != \"\"}");
    assert_eq!(
        readiness["contract"],
        "${data.vllm_runtime.inference_service_inference_qwen.spec}"
    );
    let container = &graph["resource"]["docker_container"]["inference_service_inference_qwen"];
    assert_eq!(readiness["name"], container["name"]);
    assert!(readiness["engine"].as_str().unwrap().starts_with("unix://"));
}

#[test]
fn gateway_readiness_observes_the_exact_docker_provider_container() {
    let document =
        Document::parse(include_bytes!("fixtures/config/spark.yaml").as_slice()).unwrap();
    let generations = ["managed_gateway", "inference_service"]
        .map(|kind| (kind.into(), "b".repeat(32)))
        .into();
    let graph = compile_runtime(&document, &generations, "0.1.0").unwrap();
    let readiness = &graph["data"]["openshell_docker_gateway_readiness"]["current"];
    assert_eq!(
        readiness["container_id"],
        "${docker_container.managed_gateway_runtime.id}"
    );
    let capabilities = &graph["data"]["openshell_gateway"]["current"];
    assert!(
        capabilities.get("managed_spec").is_none() && capabilities.get("container_id").is_none()
    );
    let container = &graph["resource"]["docker_container"]["managed_gateway_runtime"];
    assert_eq!(readiness["name"], container["name"]);
    assert_eq!(readiness["wait_timeout_seconds"], 90);
    assert!(
        readiness["endpoint"]
            .as_str()
            .unwrap()
            .starts_with("http://127.0.0.1:")
    );
    assert_eq!(readiness["owner"], document.metadata.uid);
    let podman = Document::parse(
        include_bytes!("../../../examples/platforms/podman/managed-podman.yaml").as_slice(),
    )
    .unwrap();
    let graph = compile_runtime(&podman, &generations, "0.1.0").unwrap();
    assert!(
        graph["data"]
            .get("openshell_docker_gateway_readiness")
            .is_none()
    );
}

/// A local gateway's resource attributes and specification carry the SDK's
/// gateway image pin, and its services embed its settings without an image.
#[test]
fn local_gateway_specifications_carry_the_sdk_image_pin() {
    let document =
        Document::parse(include_bytes!("fixtures/config/spark.yaml").as_slice()).unwrap();
    let generations = ["managed_gateway", "inference_service"]
        .map(|kind| (kind.into(), "b".repeat(32)))
        .into();
    let targets = runtime_targets(&document, &generations).unwrap();
    let values = |kind: &str| {
        &targets
            .iter()
            .find(|target| target.kind == kind)
            .unwrap()
            .values
    };
    let name = format!("{}-gateway", document.workspace());
    let mut gateway: nemoclaw_sdk::backend::Row = [
        ("name", name.as_str()),
        ("owner", document.metadata.uid.as_str()),
        ("generation", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
        ("compute_driver", "docker"),
        ("engine", "unix:///var/run/docker.sock"),
        ("endpoint", "http://127.0.0.1:17681"),
        ("image", DEFAULT_GATEWAY_IMAGE),
        ("network_cidr", "172.30.110.0/24"),
    ]
    .into_iter()
    .map(|(name, value)| (name.into(), value.into()))
    .collect();
    // The gateway records the OpenShell telemetry setting this compilation decided.
    let telemetry = managed::gateway_telemetry_enabled();
    gateway.insert(managed::TELEMETRY_ATTRIBUTE.into(), telemetry.to_string());
    assert_eq!(values(managed::GATEWAY_KIND), &gateway);
    let settings = r#""gateway":{"target":{"docker":{"engine":"unix:///var/run/docker.sock","port":17681,"networkCIDR":"172.30.110.0/24"}}}"#;
    let spec = managed::Spec::from_gateway_row(managed::GATEWAY_KIND, &gateway).unwrap();
    let spec: Value = serde_json::from_str(&spec.json().unwrap()).unwrap();
    let target: Value = serde_json::from_str(&format!("{{{settings}}}")).unwrap();
    assert_eq!(
        spec,
        json!({
            "layout": 2,
            "kind": managed::GATEWAY_KIND,
            "name": name,
            "owner": document.metadata.uid,
            "generation": "b".repeat(32),
            "gateway": target["gateway"],
            "image": DEFAULT_GATEWAY_IMAGE,
            "telemetry": telemetry,
        })
    );
    // Docker gateway data depends on neither the listen endpoint nor telemetry.
    gateway.remove("endpoint");
    gateway.remove(managed::TELEMETRY_ATTRIBUTE);
    assert_eq!(values(managed::GATEWAY_STORAGE_KIND), &gateway);
    // A service placed on the gateway's engine embeds the same settings.
    assert!(values("inference_service")["spec"].contains(settings));
}

#[test]
fn local_gateways_compile_the_sdk_image_pin_their_documents_do_not_name() {
    let generations = ["managed_gateway", "inference_service"]
        .map(|kind| (kind.into(), "b".repeat(32)))
        .into();
    for source in [
        include_str!("fixtures/config/spark.yaml"),
        include_str!("../../../examples/platforms/podman/managed-podman.yaml"),
    ] {
        let document = Document::parse(source.as_bytes()).unwrap();
        let intent = serde_json::to_value(&document).unwrap();
        assert!(intent["spec"]["gateway"].get("image").is_none());
        let targets = runtime_targets(&document, &generations).unwrap();
        for kind in [managed::GATEWAY_KIND, managed::GATEWAY_STORAGE_KIND] {
            let target = targets.iter().find(|target| target.kind == kind).unwrap();
            assert_eq!(target.values["image"], DEFAULT_GATEWAY_IMAGE, "{kind}");
        }
    }
}

#[test]
fn portable_container_memory_limits_cover_shared_memory_and_recipe_preparation_on_docker() {
    for source in [
        include_str!("../../../examples/platforms/docker/vllm/dgx-spark/vllm.yaml"),
        include_str!("../../../examples/platforms/docker/ollama/dgx-spark/managed-ollama-gpu.yaml"),
        include_str!("fixtures/config/inline-recipe.yaml"),
    ] {
        let mut input: Value = serde_saphyr::from_str(source).unwrap();
        input["spec"]["services"]["qwen"]["container"] =
            json!({"memoryLimitGiB": 7, "sharedMemoryGiB":8});
        assert!(
            Document::parse(input.to_string().as_bytes()).is_err(),
            "the explicit memory limit must cover private shared memory"
        );
        input["spec"]["services"]["qwen"]["container"]["memoryLimitGiB"] = json!(64);
        Document::parse(input.to_string().as_bytes()).unwrap();
        if input["spec"]["services"]["qwen"].get("recipe").is_some() {
            input["spec"]["services"]["qwen"]["container"]["memoryLimitGiB"] = json!(19);
            assert!(
                Document::parse(input.to_string().as_bytes()).is_err(),
                "the recipe's 20 GiB preparation requirement must fit the explicit container limit"
            );
            input["spec"]["services"]["qwen"]["container"]["memoryLimitGiB"] = json!(20);
            Document::parse(input.to_string().as_bytes()).unwrap();
        }
    }
}

#[test]
fn recipe_preparation_must_fit_the_effective_docker_container_memory_limit() {
    let baseline: Value =
        serde_saphyr::from_str(include_str!("fixtures/config/inline-recipe.yaml")).unwrap();
    // Container settings, preparation GiB, and the limit a refusal names.
    for (container, preparation, refused_limit) in [
        (None, 104, None),
        (None, 128, Some(104)),
        (Some(json!({"cpuLimitMillis": 2000})), 104, None),
        (Some(json!({"cpuLimitMillis": 2000})), 128, Some(104)),
        (Some(json!({"memoryLimitGiB": 128})), 128, None),
        (Some(json!({"memoryLimitGiB": 127})), 128, Some(127)),
        // Host IPC exempts the host's shared memory, not preparation.
        (
            Some(json!({"memoryLimitGiB": 4, "sharedMemoryGiB": 8, "ipc": "host"})),
            4,
            None,
        ),
        (
            Some(json!({"memoryLimitGiB": 4, "sharedMemoryGiB": 8, "ipc": "host"})),
            5,
            Some(4),
        ),
    ] {
        let mut input = baseline.clone();
        let service = &mut input["spec"]["services"]["qwen"];
        service.as_object_mut().unwrap().remove("container");
        if let Some(container) = &container {
            service["container"] = container.clone();
        }
        service["recipe"]["resources"]["preparationMemoryGiB"] = json!(preparation);
        let result = Document::parse(input.to_string().as_bytes());
        match refused_limit {
            None => {
                result.unwrap_or_else(|error| {
                    panic!("{container:?} must cover {preparation} GiB: {error}")
                });
            }
            Some(limit) => {
                let Err(error) = result else {
                    panic!("{container:?} must refuse {preparation} GiB");
                };
                assert!(
                    error.to_string().contains(&format!(
                        "container.memoryLimitGiB must cover recipe preparationMemoryGiB; the container limit is {limit} GiB"
                    )),
                    "{container:?}: {error}"
                );
            }
        }
    }
}

/// Managed resources, by address, whose configuration differs between two graphs,
/// including resources only one of them declares.
fn changed_resources(before: &Value, after: &Value) -> BTreeSet<String> {
    let mut changed = BTreeSet::new();
    for graph in [before, after] {
        for (kind, instances) in graph["resource"].as_object().unwrap() {
            for name in instances.as_object().unwrap().keys() {
                if before["resource"][kind][name] != after["resource"][kind][name] {
                    changed.insert(format!("{kind}.{name}"));
                }
            }
        }
    }
    changed
}

/// Changing only a model service's image pin, or only the managed gateway's
/// listen port in the runtime graph, changes only the process that uses it
/// and the image it acquires. Retained storage compiles identically, so
/// OpenTofu keeps it. Whether a change replaces the container is the Docker
/// provider's; the SDK still rejects retargeting an established deployment's
/// public endpoint.
#[test]
fn an_image_pin_or_gateway_port_change_reaches_only_replaceable_processes() {
    let document =
        Document::parse(include_bytes!("fixtures/config/spark.yaml").as_slice()).unwrap();
    let generations: Generations = [
        "workspace",
        "provider",
        "sandbox",
        "managed_gateway",
        "inference_service",
    ]
    .into_iter()
    .map(|k| (k.into(), "b".repeat(32)))
    .collect();
    let before = compile_runtime(&document, &generations, "0.1.0").unwrap();
    let changed = |path: &[&str], value: Value| {
        let mut input = serde_json::to_value(&document).unwrap();
        let mut field = &mut input;
        for key in path {
            field = &mut field[*key];
        }
        *field = value;
        compile_runtime(
            &Document::parse(input.to_string().as_bytes()).unwrap(),
            &generations,
            "0.1.0",
        )
        .unwrap()
    };
    let image = changed(
        &["spec", "services", "qwen", "image"],
        json!(format!("fixture-runtime@sha256:{}", "c".repeat(64))),
    );
    let port = changed(
        &["spec", "gateway", "target", "docker", "port"],
        json!(17682),
    );
    let images = |graph: &Value| -> BTreeSet<String> {
        graph["resource"]["docker_image"]
            .as_object()
            .unwrap()
            .keys()
            .map(|name| format!("docker_image.{name}"))
            .collect()
    };
    let mut expected: BTreeSet<String> = images(&before)
        .symmetric_difference(&images(&image))
        .cloned()
        .collect();
    assert_eq!(
        expected.len(),
        2,
        "the old image is released and the new one acquired"
    );
    expected.insert("docker_container.inference_service_inference_qwen".into());
    assert_eq!(changed_resources(&before, &image), expected);
    assert_eq!(
        changed_resources(&before, &port),
        BTreeSet::from(["docker_container.managed_gateway_runtime".to_owned()])
    );
}
