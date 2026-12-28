// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Express onboarding on DGX Spark and DGX Station: the OpenClaw deployment
//! that each platform's live case runs (`SPARK-OPENCLAW` and
//! `STATION-OPENCLAW` in `examples/scenarios.md`), bound to this machine.
#[cfg(any(target_os = "linux", test))]
use nemoclaw_authoring::LocalOllamaModel;
use nemoclaw_authoring::LocalOllamaObservation;
use nemoclaw_runtime::hardware::{Capacity, firmware::FirmwareIdentity};
use nemoclaw_runtime::vllm::{HardwareProfile, ServiceHardware};
use serde_json::{Value, json};

#[cfg(target_os = "linux")]
const LOCAL_OLLAMA_ENDPOINT: &str = "http://127.0.0.1:11434/v1";
#[cfg(any(target_os = "linux", test))]
const DEFAULT_OLLAMA_PROXY_PORT: u16 = 11435;

/// Whether onboarding offers Express, requires it, or skips it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ExpressMode {
    /// Offer Express on a qualifying machine, and explain why a DGX Spark or
    /// DGX Station doesn't qualify.
    #[default]
    Offer,
    /// Start Express without the offer, or fail with the reason it's unavailable.
    Require,
    /// Neither read this machine nor offer Express.
    Off,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Platform {
    DgxSpark,
    DgxStation,
}

impl Platform {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::DgxSpark => "DGX Spark",
            Self::DgxStation => "DGX Station",
        }
    }

    /// The example that the live case deploys, which Express binds to this machine.
    fn example(self) -> &'static [u8] {
        match self {
            Self::DgxSpark => include_bytes!(
                "../../../examples/platforms/docker/vllm/dgx-spark/openclaw-dgx-spark.yaml"
            ),
            Self::DgxStation => include_bytes!(
                "../../../examples/platforms/docker/vllm/dgx-station/openclaw-dgx-station.yaml"
            ),
        }
    }
}

/// What onboarding read about this machine.
#[derive(Clone, Debug)]
pub(crate) struct Host {
    pub(crate) firmware: FirmwareIdentity,
    /// This machine's memory and GPUs, or why they couldn't be read.
    pub(crate) capacity: Result<Capacity, String>,
    /// Installed models reported by a local loopback Ollama daemon, if reachable.
    pub(crate) ollama: Option<LocalOllamaObservation>,
}

impl Host {
    /// Read this machine's firmware identity and, on Linux, its memory, GPUs
    /// through `nvidia-smi`, and any local loopback Ollama daemon's `/api/tags`.
    pub(crate) async fn read() -> Self {
        let firmware = FirmwareIdentity::read(std::path::Path::new("/"));
        let (capacity, ollama) = tokio::join!(read_capacity(), read_local_ollama());
        Self {
            firmware,
            capacity,
            ollama,
        }
    }

    /// Project this machine's observed memory and GPUs into a discovery
    /// `HardwareObservation` for guided managed-inference qualification.
    pub(crate) fn hardware_observation(
        &self,
    ) -> Option<nemoclaw_sdk::hardware_discovery::HardwareObservation> {
        use nemoclaw_sdk::{
            discovery::ObservationStatus,
            hardware_discovery::{EngineFeatures, GpuObservation, HardwareObservation},
        };
        let capacity = self.capacity.as_ref().ok()?;
        let gpus: Vec<GpuObservation> = capacity
            .gpus
            .iter()
            .map(|gpu| {
                // On DGX Spark or RTX Spark hosts whose firmware/WSL2 reports
                // a placeholder GPU name, normalize to the profile's GPU family
                // name so HardwareProfile::for_gpu matches consistently with
                // ServiceHardware::check_compatibility.
                let normalized = [HardwareProfile::DgxSpark, HardwareProfile::RtxSpark]
                    .into_iter()
                    .find(|profile| {
                        !profile.matches_gpu(&gpu.name)
                            && capacity.matches_gpu_name(gpu, profile.gpu_family())
                    })
                    .map(|profile| profile.gpu_family().to_owned());
                let name = normalized.unwrap_or_else(|| gpu.name.clone());
                GpuObservation {
                    id: Some(gpu.uuid.clone()),
                    name: Some(name),
                    memory_total_bytes: gpu.memory.as_ref().map(|m| m.total),
                    memory_free_bytes: gpu.memory.as_ref().map(|m| m.free),
                    memory_supported: Some(gpu.memory.is_some()),
                    driver_major: Some(gpu.driver_major),
                    compute_capability: Some(gpu.compute_capability),
                }
            })
            .collect();
        let gpu_status = if gpus.is_empty() {
            ObservationStatus::Unavailable
        } else {
            ObservationStatus::Available
        };
        Some(HardwareObservation {
            status: ObservationStatus::Available,
            reason: None,
            source: "host_nvidia_smi".into(),
            engine_id: None,
            architecture: Some(capacity.architecture.clone()),
            operating_system: Some("linux".into()),
            memory_bytes: Some(capacity.total),
            available_memory_bytes: Some(capacity.available),
            cpus: None,
            disk_free_bytes: None,
            gpu_status,
            gpu_inventory_complete: true,
            gpus,
            engine_features: EngineFeatures::default(),
        })
    }

    /// Project this machine's observed memory and GPUs into a discovery
    /// `HardwareObservation` for guided managed-inference qualification.
    pub(crate) fn hardware_observation(
        &self,
    ) -> Option<nemoclaw_sdk::hardware_discovery::HardwareObservation> {
        use nemoclaw_sdk::{
            discovery::ObservationStatus,
            hardware_discovery::{EngineFeatures, GpuObservation, HardwareObservation},
        };
        let capacity = self.capacity.as_ref().ok()?;
        let gpus: Vec<GpuObservation> = capacity
            .gpus
            .iter()
            .map(|gpu| {
                // On DGX Spark or RTX Spark hosts whose firmware/WSL2 reports
                // a placeholder GPU name, normalize to the profile's GPU family
                // name so HardwareProfile::for_gpu matches consistently with
                // ServiceHardware::check_compatibility.
                let normalized = [HardwareProfile::DgxSpark, HardwareProfile::RtxSpark]
                    .into_iter()
                    .find(|profile| {
                        !profile.matches_gpu(&gpu.name)
                            && capacity.matches_gpu_name(gpu, profile.gpu_family())
                    })
                    .map(|profile| profile.gpu_family().to_owned());
                let name = normalized.unwrap_or_else(|| gpu.name.clone());
                GpuObservation {
                    id: Some(gpu.uuid.clone()),
                    name: Some(name),
                    memory_total_bytes: gpu.memory.as_ref().map(|m| m.total),
                    memory_free_bytes: gpu.memory.as_ref().map(|m| m.free),
                    memory_supported: Some(gpu.memory.is_some()),
                    driver_major: Some(gpu.driver_major),
                    compute_capability: Some(gpu.compute_capability),
                }
            })
            .collect();
        let gpu_status = if gpus.is_empty() {
            ObservationStatus::Unavailable
        } else {
            ObservationStatus::Available
        };
        Some(HardwareObservation {
            status: ObservationStatus::Available,
            reason: None,
            source: "host_nvidia_smi".into(),
            engine_id: None,
            architecture: Some(capacity.architecture.clone()),
            operating_system: Some("linux".into()),
            memory_bytes: Some(capacity.total),
            available_memory_bytes: Some(capacity.available),
            cpus: None,
            disk_free_bytes: None,
            gpu_status,
            gpu_inventory_complete: true,
            gpus,
            engine_features: EngineFeatures::default(),
        })
    }
}

#[cfg(target_os = "linux")]
async fn read_capacity() -> Result<Capacity, String> {
    use nemoclaw_runtime::hardware::{linux, nvidia};
    let mut capacity = linux::memory().map_err(|error| error.to_string())?;
    let read = nvidia::populate_with(&mut capacity, nvidia::query);
    match tokio::time::timeout(std::time::Duration::from_secs(15), read).await {
        Ok(Ok(())) => Ok(capacity),
        Ok(Err(error)) => Err(error.to_string()),
        Err(_) => Err("nvidia-smi did not answer within 15 seconds".into()),
    }
}

#[cfg(not(target_os = "linux"))]
async fn read_capacity() -> Result<Capacity, String> {
    Err("Express needs Linux".into())
}

#[cfg(target_os = "linux")]
async fn read_local_ollama() -> Option<LocalOllamaObservation> {
    probe_local_ollama(LOCAL_OLLAMA_ENDPOINT, crate::host_port_taken).await
}

/// `ollamaProxy` runs with `network_mode: host` to reach the loopback Ollama
/// daemon, which requires a native Linux Docker host (not a macOS/Windows VM).
#[cfg(not(target_os = "linux"))]
async fn read_local_ollama() -> Option<LocalOllamaObservation> {
    None
}

/// Probe a local loopback Ollama daemon's `/api/tags` without mutating or
/// pulling models, returning `None` if unreachable, empty, or cloud-only.
#[cfg(any(target_os = "linux", test))]
async fn probe_local_ollama(
    upstream_endpoint: &str,
    port_taken: impl Fn(u16) -> bool,
) -> Option<LocalOllamaObservation> {
    #[derive(serde::Deserialize)]
    struct TagEntry {
        name: String,
        digest: String,
        size: u64,
        #[serde(default)]
        remote_model: Option<String>,
        #[serde(default)]
        remote_host: Option<String>,
    }
    #[derive(serde::Deserialize)]
    struct TagInventory {
        models: Vec<TagEntry>,
    }
    let base = upstream_endpoint.strip_suffix("/v1")?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(2))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let mut response = client
        .get(format!("{base}/api/tags"))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len().saturating_add(chunk.len()) > 1 << 20 {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    let inventory: TagInventory = serde_json::from_slice(&bytes).ok()?;
    let mut seen = std::collections::BTreeSet::new();
    let models: Vec<LocalOllamaModel> = inventory
        .models
        .into_iter()
        .filter(|model| {
            model.remote_host.is_none()
                && model.remote_model.is_none()
                && !model.name.is_empty()
                && model.size > 0
                && model.digest.len() == 64
                && model.digest.bytes().all(|b| b.is_ascii_hexdigit())
                && seen.insert(model.name.clone())
        })
        .map(|model| LocalOllamaModel {
            name: model.name,
            digest: model.digest.to_ascii_lowercase(),
        })
        .collect();
    if models.is_empty() {
        return None;
    }
    let proxy_port = (DEFAULT_OLLAMA_PROXY_PORT..DEFAULT_OLLAMA_PROXY_PORT + 100)
        .find(|port| !port_taken(*port))?;
    Some(LocalOllamaObservation {
        upstream_endpoint: upstream_endpoint.to_owned(),
        proxy_port,
        models,
    })
}

/// An Express deployment for this machine.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Express {
    pub(crate) platform: Platform,
    /// The GPU the model service uses, as `nvidia-smi` names it.
    pub(crate) gpu: String,
    /// The model repository the service serves.
    pub(crate) model: String,
    /// A sparse deployment whose remaining questions are its images.
    pub(crate) template: Value,
}

/// Whether a DGX Spark or DGX Station qualifies for Express.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Offer {
    Available(Express),
    Unavailable { platform: Platform, reason: String },
}

/// Express for `host` with `engine`, the local Docker engine that answered or
/// why none did, or why this DGX Spark or DGX Station doesn't qualify. `None`
/// on any other machine, including one whose firmware names conflicting products.
pub(crate) fn assess(host: &Host, engine: Result<&str, String>) -> Option<Offer> {
    let platform = match host.firmware {
        FirmwareIdentity::DgxSpark => Platform::DgxSpark,
        FirmwareIdentity::DgxStation => Platform::DgxStation,
        _ => return None,
    };
    let unavailable = |reason: String| Offer::Unavailable { platform, reason };
    let engine = match engine {
        Ok(engine) => engine,
        Err(reason) => return Some(unavailable(reason)),
    };
    let capacity = match &host.capacity {
        Ok(capacity) => capacity,
        Err(reason) => {
            return Some(unavailable(format!(
                "This machine's GPUs couldn't be read: {reason}."
            )));
        }
    };
    let mut template: Value =
        serde_saphyr::from_slice(platform.example()).expect("the platform example parses");
    let (service, hardware) = match the_service(&template) {
        Some(found) => found,
        None => unreachable!("each platform example declares one service with a hardware profile"),
    };
    let ServiceHardware::Profile { profile, .. } = &hardware else {
        unreachable!("each platform example selects a hardware profile");
    };
    // The service uses the one GPU of its profile's family; a Station may
    // also show a display GPU, which the service must not select.
    let matching: Vec<_> = capacity
        .gpus
        .iter()
        .filter(|gpu| {
            profile.matches_gpu(&gpu.name) || capacity.matches_gpu_name(gpu, profile.gpu_family())
        })
        .collect();
    let gpu = match matching.as_slice() {
        [gpu] => (*gpu).clone(),
        [] => {
            return Some(unavailable(format!(
                "No {} GPU is visible to nvidia-smi.",
                family(*profile)
            )));
        }
        _ => {
            return Some(unavailable(format!(
                "More than one {} GPU is visible, and Express serves one model on one GPU.",
                family(*profile)
            )));
        }
    };
    let mut selected = capacity.clone();
    selected.set_gpus(vec![gpu.clone()]);
    if let Err(error) = hardware.check_compatibility(&selected) {
        return Some(unavailable(format!(
            "This machine doesn't meet the {} hardware profile: {error}.",
            platform.name()
        )));
    }
    let model = template
        .pointer(&format!("/spec/services/{service}/model/repository"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    bind(
        &mut template,
        &service,
        engine,
        (capacity.gpus.len() > 1).then_some(gpu.uuid.as_str()),
    );
    Some(Offer::Available(Express {
        platform,
        gpu: gpu.name,
        model,
        template,
    }))
}

fn family(profile: HardwareProfile) -> &'static str {
    match profile {
        HardwareProfile::DgxSpark => "GB10",
        other => other.gpu_family(),
    }
}

/// The example's one service and its hardware contract.
fn the_service(document: &Value) -> Option<(String, ServiceHardware)> {
    let services = document.pointer("/spec/services")?.as_object()?;
    let [(name, service)] = services.iter().collect::<Vec<_>>()[..] else {
        return None;
    };
    let hardware = serde_json::from_value(service.get("hardware")?.clone()).ok()?;
    Some((name.clone(), hardware))
}

/// Bind the example to this machine: drop what identifies the live case's
/// deployment and its images, which discovery answers, leave ports and the
/// gateway network to the SDK's defaults, target `engine`, and, on a host
/// with more than one GPU, select `gpu` for the model service.
fn bind(template: &mut Value, service: &str, engine: &str, gpu: Option<&str>) {
    let remove = |value: &mut Value, pointer: &str, key: &str| {
        if let Some(object) = value.pointer_mut(pointer).and_then(Value::as_object_mut) {
            object.remove(key);
        }
    };
    remove(template, "/metadata", "uid");
    template["metadata"]["name"] = json!("openclaw");
    remove(template, "/spec/gateway/target/docker", "port");
    remove(template, "/spec/gateway/target/docker", "networkCIDR");
    template["spec"]["gateway"]["target"]["docker"]["engine"] = json!(engine);
    let sandboxes: Vec<String> = template["spec"]["sandboxes"]
        .as_object()
        .map(|sandboxes| sandboxes.keys().cloned().collect())
        .unwrap_or_default();
    for sandbox in sandboxes {
        remove(template, &format!("/spec/sandboxes/{sandbox}"), "image");
    }
    let path = format!("/spec/services/{service}");
    remove(template, &path, "image");
    remove(template, &format!("{path}/serving"), "port");
    if let Some(gpu) = gpu {
        template["spec"]["services"][service]["container"]["gpuDevices"] = json!([gpu]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nemoclaw_runtime::hardware::{GIB, Gpu, GpuMemory};

    const ENGINE: &str = "unix:///var/run/docker.sock";

    fn gpu(index: u32, name: &str, compute: u32, memory: Option<u64>) -> Gpu {
        Gpu {
            pci_device_id: None,
            index,
            uuid: format!(
                "GPU-{index}{index}{index}{index}{index}{index}{index}{index}-0000-0000-0000-000000000000"
            ),
            name: name.into(),
            driver_major: 580,
            compute_capability: compute,
            memory: memory.map(|total| GpuMemory { total, free: total }),
        }
    }

    fn host(firmware: FirmwareIdentity, total: u64, gpus: Vec<Gpu>) -> Host {
        let mut capacity = Capacity {
            firmware,
            architecture: "arm64".into(),
            total,
            available: total,
            free: total,
            ..Default::default()
        };
        capacity.set_gpus(gpus);
        Host {
            firmware,
            capacity: Ok(capacity),
            ollama: None,
        }
    }

    fn spark() -> Host {
        host(
            FirmwareIdentity::DgxSpark,
            128 * GIB,
            vec![gpu(0, "NVIDIA GB10", 121, None)],
        )
    }

    fn station(gpus: Vec<Gpu>) -> Host {
        host(FirmwareIdentity::DgxStation, 768 * GIB, gpus)
    }

    fn gb300(index: u32) -> Gpu {
        gpu(index, "NVIDIA GB300", 103, Some(252 * GIB))
    }

    fn available(offer: Option<Offer>) -> Express {
        match offer {
            Some(Offer::Available(express)) => express,
            other => panic!("Express is unavailable: {other:?}"),
        }
    }

    fn reason(offer: Option<Offer>) -> String {
        match offer {
            Some(Offer::Unavailable { reason, .. }) => reason,
            other => panic!("expected a reason: {other:?}"),
        }
    }

    #[test]
    fn express_with_the_balanced_tier_fits_the_sandbox_policy_annotation() {
        use nemoclaw_sdk::compile::{Generations, targets};
        // OpenShell rejects an annotation value over this many bytes, and the
        // sandbox's policy input is stored in one (#15363).
        const ANNOTATION_VALUE_LIMIT: usize = 8192;
        let capabilities = nemoclaw_authoring::Capabilities::available();
        for host in [spark(), station(vec![gb300(0)])] {
            let mut template = available(assess(&host, Ok(ENGINE))).template;
            let digest = format!("@sha256:{}", "1".repeat(64));
            template["spec"]["sandboxes"]["assistant"]["image"]["ref"] =
                json!(format!("nc-fabric{digest}"));
            template["spec"]["services"]["super"]["image"] =
                json!(format!("nc-prototype-vllm{digest}"));
            let state = crate::express_journey(&template, &capabilities).unwrap();
            assert_eq!(state.network_tier(), Some("balanced"));
            let resolution = state.resolve(&capabilities).unwrap();
            let document = resolution
                .assessment()
                .document()
                .expect("Express with its images is complete");
            let generations: Generations = [
                "workspace",
                "provider",
                "sandbox",
                "managed_gateway",
                "inference_service",
                "vllm_service",
            ]
            .map(|kind| (kind.into(), "a".repeat(32)))
            .into();
            let rows = targets(document, &generations).unwrap();
            let policy = &rows
                .iter()
                .find(|row| row.kind == "sandbox")
                .unwrap()
                .values["policy_json"];
            assert!(
                policy.len() <= ANNOTATION_VALUE_LIMIT,
                "{:?}'s policy input is {} bytes",
                host.firmware,
                policy.len()
            );
        }
    }

    #[test]
    fn a_dgx_spark_gets_its_live_case_bound_to_this_engine_with_images_left_to_discovery() {
        let express = available(assess(&spark(), Ok(ENGINE)));
        assert_eq!(express.platform, Platform::DgxSpark);
        assert_eq!(express.gpu, "NVIDIA GB10");
        let template = &express.template;
        assert_eq!(
            template.pointer("/spec/gateway/target/docker/engine"),
            Some(&json!(ENGINE))
        );
        for bound in [
            "/metadata/uid",
            "/spec/gateway/target/docker/port",
            "/spec/gateway/target/docker/networkCIDR",
            "/spec/sandboxes/assistant/image",
            "/spec/services/super/image",
            "/spec/services/super/serving/port",
            "/spec/services/super/container/gpuDevices",
        ] {
            assert_eq!(template.pointer(bound), None, "{bound}");
        }
        assert_eq!(
            template.pointer("/spec/services/super/hardware/profile"),
            Some(&json!("dgx-spark"))
        );
        assert_eq!(
            template.pointer("/spec/sandboxes/assistant/harness/kind"),
            Some(&json!("nvidia.fabric.openclaw"))
        );
        assert_eq!(
            express.model,
            "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4"
        );
    }

    #[test]
    fn a_station_with_a_display_gpu_selects_its_gb300_for_the_model_service() {
        let display = gpu(0, "NVIDIA RTX PRO 2000 Blackwell", 120, Some(16 * GIB));
        let express = available(assess(&station(vec![display, gb300(1)]), Ok(ENGINE)));
        assert_eq!(express.platform, Platform::DgxStation);
        assert_eq!(
            express
                .template
                .pointer("/spec/services/super/container/gpuDevices"),
            Some(&json!([gb300(1).uuid]))
        );
        let alone = available(assess(&station(vec![gb300(0)]), Ok(ENGINE)));
        assert_eq!(
            alone
                .template
                .pointer("/spec/services/super/container/gpuDevices"),
            None
        );
    }

    #[test]
    fn a_spark_reporting_the_placeholder_gpu_name_qualifies_through_its_firmware() {
        let placeholder = host(
            FirmwareIdentity::DgxSpark,
            128 * GIB,
            vec![gpu(0, "NVIDIA JMJWOA-Generic-GPU", 121, None)],
        );
        available(assess(&placeholder, Ok(ENGINE)));
        let observation = placeholder.hardware_observation().unwrap();
        assert_eq!(observation.gpus[0].name.as_deref(), Some("NVIDIA GB10"));
    }

    #[test]
    fn a_dgx_host_that_fails_a_check_says_which() {
        let small = host(
            FirmwareIdentity::DgxSpark,
            64 * GIB,
            vec![gpu(0, "NVIDIA GB10", 121, None)],
        );
        assert!(reason(assess(&small, Ok(ENGINE))).contains("host total memory"));
        assert!(
            reason(assess(
                &spark(),
                Err("No local Docker engine answered.".into())
            ))
            .contains("No local Docker engine")
        );
        assert!(reason(assess(&station(vec![]), Ok(ENGINE))).contains("No GB300 GPU"));
        assert!(
            reason(assess(&station(vec![gb300(0), gb300(1)]), Ok(ENGINE)))
                .contains("More than one GB300")
        );
        let unread = Host {
            firmware: FirmwareIdentity::DgxStation,
            capacity: Err("nvidia-smi was not found".into()),
            ollama: None,
        };
        assert!(reason(assess(&unread, Ok(ENGINE))).contains("nvidia-smi was not found"));
        let mut old_driver = gb300(0);
        old_driver.driver_major = 570;
        assert!(reason(assess(&station(vec![old_driver]), Ok(ENGINE))).contains("minDriverMajor"));
    }

    #[test]
    fn other_machines_are_not_offered_express() {
        for firmware in [
            FirmwareIdentity::Unknown,
            FirmwareIdentity::Other,
            FirmwareIdentity::Conflict,
            FirmwareIdentity::Jetson,
        ] {
            let mut machine = spark();
            machine.firmware = firmware;
            assert_eq!(assess(&machine, Ok(ENGINE)), None, "{firmware:?}");
        }
    }

    #[tokio::test]
    async fn local_ollama_probe_reads_api_tags_skips_cloud_models_and_handles_edge_cases() {
        let digest = "A".repeat(64);
        let body = serde_json::json!({
            "models": [
                {"name": "qwen3:0.6b", "digest": digest, "size": 522_000_000u64},
                {
                    "name": "gpt-oss:120b-cloud",
                    "digest": "b".repeat(64),
                    "size": 1000u64,
                    "remote_model": "gpt-oss:120b",
                    "remote_host": "https://ollama.com:443"
                }
            ]
        })
        .to_string()
        .into_bytes();
        let server = crate::http::Fixture::start_tcp(move |request| {
            (request.method == "GET" && request.path == "/api/tags").then(|| (200, body.clone()))
        })
        .await;
        let endpoint = format!("{}/v1", server.endpoint);
        let observed = probe_local_ollama(&endpoint, |port| port == DEFAULT_OLLAMA_PROXY_PORT)
            .await
            .expect("local Ollama fixture returned installed models");
        assert_eq!(observed.upstream_endpoint, endpoint);
        assert_eq!(observed.proxy_port, DEFAULT_OLLAMA_PROXY_PORT + 1);
        assert_eq!(
            observed.models,
            vec![LocalOllamaModel {
                name: "qwen3:0.6b".into(),
                digest: "a".repeat(64),
            }]
        );
        // All proxy ports taken -> None.
        assert_eq!(probe_local_ollama(&endpoint, |_| true).await, None);

        // Empty inventory -> None.
        let empty =
            crate::http::Fixture::start_tcp(|_| Some((200, br#"{"models":[]}"#.to_vec()))).await;
        assert_eq!(
            probe_local_ollama(&format!("{}/v1", empty.endpoint), |_| false).await,
            None
        );

        // Unreachable endpoint -> None.
        assert_eq!(
            probe_local_ollama("http://127.0.0.1:1/v1", |_| false).await,
            None
        );
    }
}
