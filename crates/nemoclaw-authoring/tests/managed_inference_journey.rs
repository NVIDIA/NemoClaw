// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use nemoclaw_authoring::{Capabilities, JourneyDefinition, JourneyScope, PartialDocument};
use nemoclaw_sdk::{
    config::ComputeDriver,
    discovery::{
        DiscoveryObservation, DiscoveryObservations, DiscoveryQuery, DiscoveryRequest,
        EngineObservation, ObservationStatus, RuntimeImagesObservation,
    },
    hardware_discovery::{EngineFeatures, GpuObservation, HardwareObservation},
};
use serde_json::json;

const GIB: u64 = 1 << 30;
const ENGINE: &str = "unix:///var/run/docker.sock";

fn spark_hardware() -> HardwareObservation {
    HardwareObservation {
        status: ObservationStatus::Available,
        reason: None,
        source: "host_nvidia_smi".into(),
        engine_id: None,
        architecture: Some("arm64".into()),
        operating_system: Some("linux".into()),
        memory_bytes: Some(128 * GIB),
        available_memory_bytes: Some(120 * GIB),
        cpus: Some(20),
        disk_free_bytes: None,
        gpu_status: ObservationStatus::Available,
        gpu_inventory_complete: true,
        gpus: vec![GpuObservation {
            id: Some("GPU-00000000-0000-0000-0000-000000000000".into()),
            name: Some("NVIDIA GB10".into()),
            memory_total_bytes: None,
            memory_free_bytes: None,
            memory_supported: Some(false),
            driver_major: Some(580),
            compute_capability: Some(121),
        }],
        engine_features: EngineFeatures::default(),
    }
}

fn guided_with_hardware(hardware: Option<HardwareObservation>) -> nemoclaw_authoring::JourneyState {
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
    let engine_request = DiscoveryRequest {
        engine: ENGINE.into(),
        compute_driver: ComputeDriver::Docker,
    };
    let engine_observations = DiscoveryObservations::new().with(
        DiscoveryQuery::Engine(engine_request.clone()),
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
    state.use_local_engines(&[engine_request], &engine_observations);
    if let Some(observation) = hardware {
        state.use_local_hardware(observation);
    }
    state
}

#[test]
fn an_author_can_install_managed_vllm_after_hardware_discovery() {
    let capabilities = Capabilities::available();
    let mut state = guided_with_hardware(Some(spark_hardware()));
    state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let preset = resolution
        .question("inference:preset")
        .expect("inference:preset is asked");
    assert!(
        preset.choices().contains(&json!("managed-vllm")),
        "expected managed-vllm in {:?}",
        preset.choices()
    );
    assert!(
        preset.choices().contains(&json!("managed-ollama")),
        "expected managed-ollama in {:?}",
        preset.choices()
    );

    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-vllm")),
        )
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let model = resolution
        .question("inference:managed_model")
        .expect("managed vLLM asks which qualified model to serve");
    assert!(
        model.choices().contains(&json!("nemotron-3-super")),
        "expected nemotron-3-super in {:?}",
        model.choices()
    );
    state
        .answer(
            &capabilities,
            "inference:managed_model",
            Some(json!("nemotron-3-super")),
        )
        .unwrap();

    let resolution = state.resolve(&capabilities).unwrap();
    let image_question = resolution
        .questions()
        .iter()
        .find(|q| q.id().starts_with("/spec/services/") && q.id().ends_with("/image"))
        .expect("managed vLLM requires a runtime image");
    let image_id = image_question.id().to_owned();
    let request = state
        .runtime_images_request(&image_id)
        .expect("runtime image discovery request exists for managed vLLM");
    assert_eq!(request.backend, "vllm");

    let digest = format!("ghcr.io/nvidia/nemoclaw/v1/vllm@sha256:{}", "a".repeat(64));
    let observations = DiscoveryObservations::new().with(
        DiscoveryQuery::RuntimeImages(request),
        DiscoveryObservation::RuntimeImages(RuntimeImagesObservation {
            status: ObservationStatus::Available,
            reason: None,
            references: vec![digest.clone()],
        }),
    );
    let resolution = state
        .resolve_with_observations(&capabilities, &observations)
        .unwrap();
    let offered = resolution.question(&image_id).unwrap();
    assert_eq!(offered.choices(), &[json!(digest)]);

    state
        .answer(&capabilities, &image_id, Some(json!(digest)))
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let document = resolution.materialized_document().unwrap_or_else(|| {
        let qs: Vec<_> = resolution.questions().iter().map(|q| q.id()).collect();
        panic!("expected materialized Document, open questions: {qs:?}")
    });
    let (service_name, service) = document
        .spec
        .services
        .iter()
        .next()
        .expect("one managed service");
    assert_eq!(
        state
            .values()
            .pointer(&format!("/spec/services/{service_name}/kind")),
        Some(&json!("vllm"))
    );
    assert!(matches!(
        service,
        nemoclaw_sdk::config::ServiceDefinition::Vllm(_)
    ));
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model"),
        Some(&json!("nemotron-3-super"))
    );
}

fn hardware(arch: &str, memory_gib: u64, gpus: Vec<GpuObservation>) -> HardwareObservation {
    HardwareObservation {
        status: ObservationStatus::Available,
        reason: None,
        source: "host_nvidia_smi".into(),
        engine_id: None,
        architecture: Some(arch.into()),
        operating_system: Some("linux".into()),
        memory_bytes: Some(memory_gib * GIB),
        available_memory_bytes: Some(memory_gib.saturating_sub(8) * GIB),
        cpus: Some(16),
        disk_free_bytes: None,
        gpu_status: ObservationStatus::Available,
        gpu_inventory_complete: true,
        gpus,
        engine_features: EngineFeatures::default(),
    }
}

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

#[test]
fn an_author_can_install_managed_ollama_after_hardware_discovery() {
    let capabilities = Capabilities::available();
    let mut state = guided_with_hardware(Some(spark_hardware()));
    state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-ollama")),
        )
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let model = resolution
        .question("inference:managed_model")
        .expect("managed Ollama asks which qualified model to serve");
    assert!(model.choices().contains(&json!("nemotron-3-nano:4b")));
    assert!(model.choices().contains(&json!("qwen3:0.6b")));
    state
        .answer(
            &capabilities,
            "inference:managed_model",
            Some(json!("nemotron-3-nano:4b")),
        )
        .unwrap();

    let resolution = state.resolve(&capabilities).unwrap();
    let image_id = resolution
        .questions()
        .iter()
        .find(|q| q.id().starts_with("/spec/services/") && q.id().ends_with("/image"))
        .expect("managed Ollama asks for its runtime image")
        .id()
        .to_owned();
    let request = state.runtime_images_request(&image_id).unwrap();
    assert_eq!(request.backend, "ollama");
    let digest = format!(
        "ghcr.io/nvidia/nemoclaw/v1/ollama@sha256:{}",
        "b".repeat(64)
    );
    state
        .answer(&capabilities, &image_id, Some(json!(digest)))
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let document = resolution
        .materialized_document()
        .expect("completed managed Ollama journey materializes a valid SDK Document");
    let service = document
        .spec
        .services
        .values()
        .next()
        .expect("one managed Ollama service");
    assert!(matches!(
        service,
        nemoclaw_sdk::config::ServiceDefinition::Ollama(_)
    ));
}

#[test]
fn multi_gpu_station_and_other_profiles_materialize_with_expected_bindings() {
    let capabilities = Capabilities::available();

    // DGX Station with a display GPU + one GB300 binds the GB300 UUID.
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
    let mut station = guided_with_hardware(Some(hardware("arm64", 768, vec![display, gb300])));
    station
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    station
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-vllm")),
        )
        .unwrap();
    station
        .answer(
            &capabilities,
            "inference:managed_model",
            Some(json!("nemotron-3.5-super-vl")),
        )
        .unwrap();
    let vllm_image = format!("ghcr.io/nvidia/nemoclaw/v1/vllm@sha256:{}", "c".repeat(64));
    station
        .answer(
            &capabilities,
            "/spec/services/vllm/image",
            Some(json!(vllm_image)),
        )
        .unwrap();
    assert_eq!(
        station
            .values()
            .pointer("/spec/services/vllm/container/gpuDevices"),
        Some(&json!(["GPU-11111111-1111-1111-1111-111111111111"]))
    );
    assert!(
        station
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_some()
    );

    // RTX Spark (WSL2 ARM64)
    let n1x = gpu(
        "GPU-22222222-2222-2222-2222-222222222222",
        "NVIDIA RTX Spark N1X",
        580,
        121,
        None,
    );
    let mut rtx_spark = guided_with_hardware(Some(hardware("arm64", 128, vec![n1x])));
    rtx_spark
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    rtx_spark
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-vllm")),
        )
        .unwrap();
    rtx_spark
        .answer(
            &capabilities,
            "inference:managed_model",
            Some(json!("nvidia/Qwen3.6-35B-A3B-NVFP4")),
        )
        .unwrap();
    rtx_spark
        .answer(
            &capabilities,
            "/spec/services/vllm/image",
            Some(json!(vllm_image)),
        )
        .unwrap();
    assert!(
        rtx_spark
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_some()
    );

    // RTX PRO 6000 Blackwell (AMD64 dedicated memory) sets explicit architecture
    let rtx_pro = gpu(
        "GPU-33333333-3333-3333-3333-333333333333",
        "NVIDIA RTX PRO 6000 Blackwell",
        580,
        120,
        Some(96),
    );
    let mut amd64_host = guided_with_hardware(Some(hardware("x86_64", 128, vec![rtx_pro])));
    amd64_host
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    amd64_host
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-vllm")),
        )
        .unwrap();
    amd64_host
        .answer(
            &capabilities,
            "inference:managed_model",
            Some(json!("Qwen/Qwen3-4B")),
        )
        .unwrap();
    amd64_host
        .answer(
            &capabilities,
            "/spec/services/vllm/image",
            Some(json!(vllm_image)),
        )
        .unwrap();
    assert_eq!(
        amd64_host
            .values()
            .pointer("/spec/services/vllm/hardware/architecture"),
        Some(&json!("amd64"))
    );
    assert!(
        amd64_host
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_some()
    );
}

#[test]
fn unqualified_hardware_and_non_docker_targets_do_not_offer_managed_services() {
    let capabilities = Capabilities::available();

    // No hardware observation
    let mut none = guided_with_hardware(None);
    none.answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    let choices = none
        .resolve(&capabilities)
        .unwrap()
        .question("inference:preset")
        .unwrap()
        .choices()
        .to_vec();
    assert!(!choices.contains(&json!("managed-vllm")));
    assert!(!choices.contains(&json!("managed-ollama")));

    // Insufficient RAM on DGX Spark (< 118 GiB)
    let mut small = guided_with_hardware(Some(hardware(
        "arm64",
        64,
        vec![gpu("GPU-0", "NVIDIA GB10", 580, 121, None)],
    )));
    small
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    let choices = small
        .resolve(&capabilities)
        .unwrap()
        .question("inference:preset")
        .unwrap()
        .choices()
        .to_vec();
    assert!(!choices.contains(&json!("managed-vllm")));

    // Old driver (< 580)
    let mut old_driver = guided_with_hardware(Some(hardware(
        "arm64",
        128,
        vec![gpu("GPU-0", "NVIDIA GB10", 570, 121, None)],
    )));
    old_driver
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    let choices = old_driver
        .resolve(&capabilities)
        .unwrap()
        .question("inference:preset")
        .unwrap()
        .choices()
        .to_vec();
    assert!(!choices.contains(&json!("managed-vllm")));

    // Two GPUs of the same family (single-GPU contract)
    let mut two_gb300 = guided_with_hardware(Some(hardware(
        "arm64",
        768,
        vec![
            gpu("GPU-0", "NVIDIA GB300", 580, 103, Some(252)),
            gpu("GPU-1", "NVIDIA GB300", 580, 103, Some(252)),
        ],
    )));
    two_gb300
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    let choices = two_gb300
        .resolve(&capabilities)
        .unwrap()
        .question("inference:preset")
        .unwrap()
        .choices()
        .to_vec();
    assert!(!choices.contains(&json!("managed-vllm")));

    // Podman target on qualified hardware
    let mut podman = guided_with_hardware(Some(spark_hardware()));
    podman
        .answer(&capabilities, "/spec/gateway/target", Some(json!("podman")))
        .unwrap();
    let choices = podman
        .resolve(&capabilities)
        .unwrap()
        .question("inference:preset")
        .unwrap()
        .choices()
        .to_vec();
    assert!(!choices.contains(&json!("managed-vllm")));
    assert!(!choices.contains(&json!("managed-ollama")));
}

#[test]
fn switching_between_managed_and_hosted_or_away_from_docker_cleans_up_services() {
    let capabilities = Capabilities::available();
    let mut state = guided_with_hardware(Some(spark_hardware()));
    state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();

    // Pick managed vLLM, then switch to managed Ollama -> old vllm service removed
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-vllm")),
        )
        .unwrap();
    assert!(state.values().pointer("/spec/services/vllm").is_some());
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-ollama")),
        )
        .unwrap();
    assert!(state.values().pointer("/spec/services/vllm").is_none());
    assert!(state.values().pointer("/spec/services/ollama").is_some());

    // Switch back to hosted NVIDIA Endpoints -> spec.services removed cleanly
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("nvidia-endpoints")),
        )
        .unwrap();
    assert!(state.values().pointer("/spec/services").is_none());
    assert!(
        state
            .values()
            .pointer("/spec/inferenceProviders/nvidia-prod/serviceRef")
            .is_none()
    );
    assert!(
        state
            .values()
            .pointer("/spec/inferenceProviders/nvidia-prod/endpoint")
            .is_some()
    );
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/maxTokens"),
        None,
        "switching back to hosted must not leak managed maxTokens"
    );

    // Pick managed vLLM again, then switch gateway target to Podman -> service cleaned up and preset reopened
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-vllm")),
        )
        .unwrap();
    assert!(state.values().pointer("/spec/services/vllm").is_some());
    state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("podman")))
        .unwrap();
    assert!(state.values().pointer("/spec/services").is_none());
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("inference:preset")
            .is_some()
    );
}

#[test]
fn reconfirming_managed_kind_and_switching_models_preserve_image_and_skip_tuning_prompts() {
    let capabilities = Capabilities::available();
    let mut state = guided_with_hardware(Some(spark_hardware()));
    state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-vllm")),
        )
        .unwrap();
    state
        .answer(
            &capabilities,
            "inference:managed_model",
            Some(json!("Qwen/Qwen3-4B")),
        )
        .unwrap();
    let vllm_image = format!("ghcr.io/nvidia/nemoclaw/v1/vllm@sha256:{}", "e".repeat(64));
    state
        .answer(
            &capabilities,
            "/spec/services/vllm/image",
            Some(json!(vllm_image)),
        )
        .unwrap();

    // DeploymentFields must not prompt for catalog-owned tuning fields or maxTokens.
    let remaining: Vec<String> = state
        .resolve(&capabilities)
        .unwrap()
        .questions()
        .iter()
        .map(|q| q.id().to_owned())
        .collect();
    assert!(
        !remaining
            .iter()
            .any(|id| id.starts_with("/spec/services/vllm/")),
        "unexpected service field questions: {remaining:?}"
    );
    assert!(
        !remaining
            .iter()
            .any(|id| id.ends_with("/overrides/maxTokens")),
        "unexpected maxTokens question: {remaining:?}"
    );

    // Re-confirming managed-vllm preserves both model and image.
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-vllm")),
        )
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

    // Switching models within managed-vllm also preserves the accepted image.
    state
        .answer(
            &capabilities,
            "inference:managed_model",
            Some(json!("nemotron-3-super")),
        )
        .unwrap();
    assert_eq!(
        state.values().pointer("/spec/services/vllm/image"),
        Some(&json!(vllm_image))
    );
}

#[test]
fn multi_gpu_without_uuid_and_insufficient_dedicated_host_ram_do_not_qualify() {
    let capabilities = Capabilities::available();

    // Multi-GPU host where the matching GPU has no UUID cannot pin container.gpuDevices.
    let display = gpu("GPU-0", "NVIDIA RTX PRO 2000 Blackwell", 580, 120, Some(16));
    let mut gb300_no_id = gpu("GPU-1", "NVIDIA GB300", 580, 103, Some(252));
    gb300_no_id.id = None;
    let mut no_uuid =
        guided_with_hardware(Some(hardware("arm64", 768, vec![display, gb300_no_id])));
    no_uuid
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    let choices = no_uuid
        .resolve(&capabilities)
        .unwrap()
        .question("inference:preset")
        .unwrap()
        .choices()
        .to_vec();
    assert!(!choices.contains(&json!("managed-vllm")));

    // RTX PRO 6000 vLLM requires hostReserveGiB 32; a 16 GiB host only qualifies for Ollama (16 GiB).
    let rtx_pro = gpu("GPU-3", "NVIDIA RTX PRO 6000 Blackwell", 580, 120, Some(96));
    let mut low_ram = guided_with_hardware(Some(hardware("amd64", 16, vec![rtx_pro])));
    low_ram
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    let choices = low_ram
        .resolve(&capabilities)
        .unwrap()
        .question("inference:preset")
        .unwrap()
        .choices()
        .to_vec();
    assert!(!choices.contains(&json!("managed-vllm")));
    assert!(choices.contains(&json!("managed-ollama")));
}
