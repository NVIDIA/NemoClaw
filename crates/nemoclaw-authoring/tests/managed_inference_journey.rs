// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use nemoclaw_authoring::{
    Capabilities, JourneyDefinition, JourneyScope, JourneyState, LocalOllamaModel,
    LocalOllamaObservation, PartialDocument,
};
use nemoclaw_sdk::{
    config::{ComputeDriver, ServiceDefinition},
    discovery::{
        DiscoveryObservation, DiscoveryObservations, DiscoveryQuery, DiscoveryRequest,
        EngineObservation, ObservationStatus, RuntimeImagesObservation,
    },
    hardware_discovery::{GpuObservation, HardwareObservation},
};
use serde_json::{Value, json};

const GIB: u64 = 1 << 30;
const ENGINE: &str = "unix:///var/run/docker.sock";

fn gpu(uuid: &str, name: &str, driver: u32, cc: u32, vram_gib: Option<u64>) -> GpuObservation {
    GpuObservation {
        id: Some(uuid.into()),
        name: Some(name.into()),
        memory_total_bytes: vram_gib.map(|g| g * GIB),
        memory_free_bytes: vram_gib.map(|g| g * GIB),
        memory_supported: Some(vram_gib.is_some()),
        driver_major: Some(driver),
        compute_capability: Some(cc),
    }
}

fn hardware(arch: &str, memory_gib: u64, gpus: Vec<GpuObservation>) -> HardwareObservation {
    HardwareObservation {
        status: ObservationStatus::Available,
        source: "host_nvidia_smi".into(),
        architecture: Some(arch.into()),
        operating_system: Some("linux".into()),
        memory_bytes: Some(memory_gib * GIB),
        available_memory_bytes: Some(memory_gib.saturating_sub(8) * GIB),
        gpu_status: ObservationStatus::Available,
        gpu_inventory_complete: true,
        gpus,
        ..HardwareObservation::unknown()
    }
}

fn spark_hardware() -> HardwareObservation {
    hardware(
        "arm64",
        128,
        vec![gpu(
            "GPU-00000000-0000-0000-0000-000000000000",
            "NVIDIA GB10",
            580,
            121,
            None,
        )],
    )
}

fn guided(hw: Option<HardwareObservation>) -> JourneyState {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let mut state = JourneyDefinition::new("guided-managed", base)
        .ask(["/spec/gateway/target", "inference:preset"])
        .ask([JourneyScope::InferenceApi])
        .ask([JourneyScope::RouteModels])
        .ask([JourneyScope::DeploymentFields])
        .omit([JourneyScope::ActiveAdapterSettings])
        .omit([
            "/spec/gateway/target/docker/port",
            "/spec/gateway/target/docker/networkCIDR",
            "/spec/gateway/target/podman/port",
            "/spec/gateway/target/podman/networkCIDR",
            "/spec/sandboxes/assistant/network/tier",
            "/spec/sandboxes/assistant/image/ref",
        ])
        .start(&capabilities)
        .unwrap();
    let req = DiscoveryRequest {
        engine: ENGINE.into(),
        compute_driver: ComputeDriver::Docker,
    };
    let obs = DiscoveryObservations::new().with(
        DiscoveryQuery::Engine(req.clone()),
        DiscoveryObservation::Engine(EngineObservation {
            status: ObservationStatus::Available,
            reason: None,
            source: "fixture".into(),
            server_version: Some("28.0.0".into()),
            architecture: Some("arm64".into()),
            operating_system: Some("linux".into()),
            memory_bytes: Some(128 * GIB),
            cpus: Some(20),
        }),
    );
    state.use_local_engines(&[req], &obs);
    if let Some(observation) = hw {
        state.use_local_hardware(observation);
    }
    state
}

fn preset_choices(hw: Option<HardwareObservation>, target: &str) -> Vec<Value> {
    let caps = Capabilities::available();
    let mut state = guided(hw);
    state
        .answer(&caps, "/spec/gateway/target", Some(json!(target)))
        .unwrap();
    state
        .resolve(&caps)
        .unwrap()
        .question("inference:preset")
        .unwrap()
        .choices()
        .to_vec()
}

fn complete_managed(
    hw: HardwareObservation,
    preset: &str,
    model: &str,
    service_path: &str,
    image: &str,
) -> JourneyState {
    let caps = Capabilities::available();
    let mut state = guided(Some(hw));
    state
        .answer(&caps, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    state
        .answer(&caps, "inference:preset", Some(json!(preset)))
        .unwrap();
    state
        .answer(&caps, "inference:managed_model", Some(json!(model)))
        .unwrap();
    state
        .answer(&caps, service_path, Some(json!(image)))
        .unwrap();
    assert!(
        state
            .resolve(&caps)
            .unwrap()
            .materialized_document()
            .is_some(),
        "expected materialized document, open: {:?}",
        state
            .resolve(&caps)
            .unwrap()
            .questions()
            .iter()
            .map(|q| q.id().to_owned())
            .collect::<Vec<_>>()
    );
    state
}

#[test]
fn an_author_can_install_managed_vllm_after_hardware_discovery() {
    let caps = Capabilities::available();
    let mut state = guided(Some(spark_hardware()));
    state
        .answer(&caps, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    let choices = state
        .resolve(&caps)
        .unwrap()
        .question("inference:preset")
        .unwrap()
        .choices()
        .to_vec();
    assert!(choices.contains(&json!("managed-vllm")));
    assert!(choices.contains(&json!("managed-ollama")));

    state
        .answer(&caps, "inference:preset", Some(json!("managed-vllm")))
        .unwrap();
    state
        .answer(
            &caps,
            "inference:managed_model",
            Some(json!("nemotron-3-super")),
        )
        .unwrap();
    let image_id = "/spec/services/vllm/image";
    let request = state.runtime_images_request(image_id).unwrap();
    assert_eq!(request.backend, "vllm");

    let digest = format!("ghcr.io/nvidia/nemoclaw/v1/vllm@sha256:{}", "a".repeat(64));
    let obs = DiscoveryObservations::new().with(
        DiscoveryQuery::RuntimeImages(request),
        DiscoveryObservation::RuntimeImages(RuntimeImagesObservation {
            status: ObservationStatus::Available,
            reason: None,
            references: vec![digest.clone()],
        }),
    );
    assert_eq!(
        state
            .resolve_with_observations(&caps, &obs)
            .unwrap()
            .question(image_id)
            .unwrap()
            .choices(),
        &[json!(digest)]
    );

    state.answer(&caps, image_id, Some(json!(digest))).unwrap();
    let res = state.resolve(&caps).unwrap();
    let doc = res.materialized_document().unwrap();
    assert!(matches!(
        doc.spec.services.get("vllm"),
        Some(ServiceDefinition::Vllm(_))
    ));
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model"),
        Some(&json!("nemotron-3-super"))
    );
}

#[test]
fn an_author_can_install_managed_ollama_after_hardware_discovery() {
    let caps = Capabilities::available();
    let digest = format!(
        "ghcr.io/nvidia/nemoclaw/v1/ollama@sha256:{}",
        "b".repeat(64)
    );
    let state = complete_managed(
        spark_hardware(),
        "managed-ollama",
        "nemotron-3-nano:4b",
        "/spec/services/ollama/image",
        &digest,
    );
    let res = state.resolve(&caps).unwrap();
    assert!(matches!(
        res.materialized_document()
            .unwrap()
            .spec
            .services
            .get("ollama"),
        Some(ServiceDefinition::Ollama(_))
    ));
}

#[test]
fn multi_gpu_station_and_other_profiles_materialize_with_expected_bindings() {
    let vllm_image = format!("ghcr.io/nvidia/nemoclaw/v1/vllm@sha256:{}", "c".repeat(64));

    let display = gpu(
        "GPU-00000000-0000-0000-0000-000000000000",
        "NVIDIA RTX PRO 2000 Blackwell",
        580,
        120,
        Some(16),
    );
    let gb300 = gpu(
        "GPU-11111111-1111-1111-1111-111111111111",
        "NVIDIA GB300",
        580,
        103,
        Some(252),
    );
    let station = complete_managed(
        hardware("arm64", 768, vec![display, gb300]),
        "managed-vllm",
        "nemotron-3.5-super-vl",
        "/spec/services/vllm/image",
        &vllm_image,
    );
    assert_eq!(
        station
            .values()
            .pointer("/spec/services/vllm/container/gpuDevices"),
        Some(&json!(["GPU-11111111-1111-1111-1111-111111111111"]))
    );

    complete_managed(
        hardware(
            "arm64",
            128,
            vec![gpu("GPU-2", "NVIDIA RTX Spark N1X", 580, 121, None)],
        ),
        "managed-vllm",
        "nvidia/Qwen3.6-35B-A3B-NVFP4",
        "/spec/services/vllm/image",
        &vllm_image,
    );

    let amd64_host = complete_managed(
        hardware(
            "x86_64",
            128,
            vec![gpu(
                "GPU-3",
                "NVIDIA RTX PRO 6000 Blackwell",
                580,
                120,
                Some(96),
            )],
        ),
        "managed-vllm",
        "Qwen/Qwen3-4B",
        "/spec/services/vllm/image",
        &vllm_image,
    );
    assert_eq!(
        amd64_host
            .values()
            .pointer("/spec/services/vllm/hardware/architecture"),
        Some(&json!("amd64"))
    );
}

#[test]
fn unqualified_hardware_and_non_docker_targets_do_not_offer_managed_services() {
    let mut gb300_no_id = gpu("GPU-1", "NVIDIA GB300", 580, 103, Some(252));
    gb300_no_id.id = None;

    for (label, hw, target) in [
        ("no hardware", None, "docker"),
        (
            "low Spark RAM",
            Some(hardware(
                "arm64",
                64,
                vec![gpu("GPU-0", "NVIDIA GB10", 580, 121, None)],
            )),
            "docker",
        ),
        (
            "old driver",
            Some(hardware(
                "arm64",
                128,
                vec![gpu("GPU-0", "NVIDIA GB10", 570, 121, None)],
            )),
            "docker",
        ),
        (
            "two matching GPUs",
            Some(hardware(
                "arm64",
                768,
                vec![
                    gpu("GPU-0", "NVIDIA GB300", 580, 103, Some(252)),
                    gpu("GPU-1", "NVIDIA GB300", 580, 103, Some(252)),
                ],
            )),
            "docker",
        ),
        (
            "multi-GPU missing UUID",
            Some(hardware(
                "arm64",
                768,
                vec![
                    gpu("GPU-0", "NVIDIA RTX PRO 2000 Blackwell", 580, 120, Some(16)),
                    gb300_no_id,
                ],
            )),
            "docker",
        ),
        ("podman target", Some(spark_hardware()), "podman"),
    ] {
        let choices = preset_choices(hw, target);
        assert!(
            !choices.contains(&json!("managed-vllm")),
            "{label}: unexpected managed-vllm in {choices:?}"
        );
    }

    // RTX PRO 6000 vLLM needs 32 GiB host RAM; a 16 GiB host only qualifies for Ollama.
    let low_ram = preset_choices(
        Some(hardware(
            "amd64",
            16,
            vec![gpu(
                "GPU-3",
                "NVIDIA RTX PRO 6000 Blackwell",
                580,
                120,
                Some(96),
            )],
        )),
        "docker",
    );
    assert!(!low_ram.contains(&json!("managed-vllm")));
    assert!(low_ram.contains(&json!("managed-ollama")));
}

#[test]
fn switching_reconfirming_and_target_changes_preserve_or_clean_up_cleanly() {
    let caps = Capabilities::available();
    let vllm_image = format!("ghcr.io/nvidia/nemoclaw/v1/vllm@sha256:{}", "e".repeat(64));
    let mut state = complete_managed(
        spark_hardware(),
        "managed-vllm",
        "Qwen/Qwen3-4B",
        "/spec/services/vllm/image",
        &vllm_image,
    );

    // Re-confirming managed-vllm preserves both model and image.
    state
        .answer(&caps, "inference:preset", Some(json!("managed-vllm")))
        .unwrap();
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model"),
        Some(&json!("Qwen/Qwen3-4B"))
    );
    assert_eq!(
        state.values().pointer("/spec/services/vllm/image"),
        Some(&json!(vllm_image))
    );

    // Switching models within managed-vllm keeps the accepted image.
    state
        .answer(
            &caps,
            "inference:managed_model",
            Some(json!("nemotron-3-super")),
        )
        .unwrap();
    assert_eq!(
        state.values().pointer("/spec/services/vllm/image"),
        Some(&json!(vllm_image))
    );

    // Switching to managed-ollama removes the old vllm service.
    state
        .answer(&caps, "inference:preset", Some(json!("managed-ollama")))
        .unwrap();
    assert!(state.values().pointer("/spec/services/vllm").is_none());
    assert!(state.values().pointer("/spec/services/ollama").is_some());

    // Switching back to hosted removes spec.services and clears managed maxTokens.
    state
        .answer(&caps, "inference:preset", Some(json!("nvidia-endpoints")))
        .unwrap();
    assert!(state.values().pointer("/spec/services").is_none());
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/maxTokens"),
        None
    );

    // Switching gateway target away from Docker cleans up managed services and reopens preset.
    state
        .answer(&caps, "inference:preset", Some(json!("managed-vllm")))
        .unwrap();
    state
        .answer(&caps, "/spec/gateway/target", Some(json!("podman")))
        .unwrap();
    assert!(state.values().pointer("/spec/services").is_none());
    assert!(
        state
            .resolve(&caps)
            .unwrap()
            .question("inference:preset")
            .is_some()
    );
}

#[test]
fn an_author_can_reuse_local_ollama_via_proxy_after_tags_discovery() {
    let caps = Capabilities::available();
    let mut state = guided(None);
    state.use_local_ollama(LocalOllamaObservation {
        upstream_endpoint: "http://127.0.0.1:11434/v1".into(),
        proxy_port: 11435,
        models: vec![
            // Names failing MODEL_PATTERN (slash / uppercase / missing tag) are filtered out.
            LocalOllamaModel {
                name: "hf.co/org/Repo-GGUF:Q4_K_M".into(),
                digest: "9".repeat(64),
            },
            LocalOllamaModel {
                name: "qwen3:0.6b".into(),
                digest: "a".repeat(64),
            },
            LocalOllamaModel {
                name: "llama3.2:3b".into(),
                digest: "b".repeat(64),
            },
        ],
    });
    state
        .answer(&caps, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    let choices = state
        .resolve(&caps)
        .unwrap()
        .question("inference:preset")
        .unwrap()
        .choices()
        .to_vec();
    assert!(
        choices.contains(&json!("reuse-local-ollama")),
        "expected reuse-local-ollama in {choices:?}"
    );
    assert!(!choices.contains(&json!("managed-vllm")));

    state
        .answer(&caps, "inference:preset", Some(json!("reuse-local-ollama")))
        .unwrap();
    let model_q = state
        .resolve(&caps)
        .unwrap()
        .question("inference:managed_model")
        .expect("reuse-local-ollama asks which installed model to proxy")
        .clone();
    assert_eq!(
        model_q.choices(),
        &[json!("qwen3:0.6b"), json!("llama3.2:3b")]
    );
    state
        .answer(&caps, "inference:managed_model", Some(json!("llama3.2:3b")))
        .unwrap();

    let image_id = "/spec/services/ollama-proxy/image";
    let request = state
        .runtime_images_request(image_id)
        .expect("runtime image request for ollamaProxy");
    assert_eq!(request.backend, "ollama-proxy");

    let proxy_image = format!(
        "ghcr.io/nvidia/nemoclaw/v1/ollama-proxy@sha256:{}",
        "f".repeat(64)
    );
    let obs = DiscoveryObservations::new().with(
        DiscoveryQuery::RuntimeImages(request),
        DiscoveryObservation::RuntimeImages(RuntimeImagesObservation {
            status: ObservationStatus::Available,
            reason: None,
            references: vec![proxy_image.clone()],
        }),
    );
    assert_eq!(
        state
            .resolve_with_observations(&caps, &obs)
            .unwrap()
            .question(image_id)
            .unwrap()
            .choices(),
        &[json!(proxy_image)]
    );
    state
        .answer(&caps, image_id, Some(json!(proxy_image)))
        .unwrap();

    let res = state.resolve(&caps).unwrap();
    let doc = res
        .materialized_document()
        .expect("completed ollamaProxy journey materializes a valid SDK Document");
    assert!(matches!(
        doc.spec.services.get("ollama-proxy"),
        Some(ServiceDefinition::OllamaProxy(_))
    ));
    assert_eq!(
        state
            .values()
            .pointer("/spec/services/ollama-proxy/upstream/model/digest"),
        Some(&json!("b".repeat(64)))
    );
    let endpoint = state
        .values()
        .pointer("/spec/services/ollama-proxy/endpoint")
        .and_then(Value::as_str)
        .unwrap();
    assert!(
        endpoint.starts_with("http://172.30.") && endpoint.ends_with(".1:11435/v1"),
        "expected gateway bridge endpoint, got {endpoint}"
    );

    // Switching models preserves the accepted proxy image.
    state
        .answer(&caps, "inference:managed_model", Some(json!("qwen3:0.6b")))
        .unwrap();
    assert_eq!(state.values().pointer(image_id), Some(&json!(proxy_image)));

    // Switching target away from Docker removes ollama-proxy and reopens preset.
    state
        .answer(&caps, "/spec/gateway/target", Some(json!("podman")))
        .unwrap();
    assert!(state.values().pointer("/spec/services").is_none());
    assert!(
        state
            .resolve(&caps)
            .unwrap()
            .question("inference:preset")
            .is_some()
    );

    // Podman target with valid models or Docker with empty inventory do not offer reuse.
    for (target, models) in [
        (
            "podman",
            vec![LocalOllamaModel {
                name: "qwen3:0.6b".into(),
                digest: "a".repeat(64),
            }],
        ),
        ("docker", Vec::new()),
    ] {
        let mut s = guided(None);
        s.use_local_ollama(LocalOllamaObservation {
            upstream_endpoint: "http://127.0.0.1:11434/v1".into(),
            proxy_port: 11435,
            models,
        });
        s.answer(&caps, "/spec/gateway/target", Some(json!(target)))
            .unwrap();
        assert!(
            !s.resolve(&caps)
                .unwrap()
                .question("inference:preset")
                .unwrap()
                .choices()
                .contains(&json!("reuse-local-ollama"))
        );
    }
}
