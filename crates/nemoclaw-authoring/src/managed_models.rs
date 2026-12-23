// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Hardware-to-model catalog for guided managed vLLM and Ollama onboarding.
//!
//! Each entry pairs a [`HardwareProfile`] with a qualified, pinned model and
//! its serving and memory settings from the canonical platform examples.

use nemoclaw_sdk::{
    discovery::ObservationStatus,
    hardware_discovery::{GpuObservation, HardwareObservation},
    services::installers::vllm::HardwareProfile,
};
use serde_json::{Value, json};

const GIB: u64 = 1 << 30;
const MIN_DRIVER_MAJOR: u32 = 580;
const MIN_DEDICATED_GPU_MEMORY_BYTES: u64 = 4 * GIB;

/// Local managed inference backend offered by guided onboarding.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum ManagedServiceKind {
    Vllm,
    Ollama,
}

impl ManagedServiceKind {
    pub const ALL: [Self; 2] = [Self::Vllm, Self::Ollama];

    pub const fn preset_id(self) -> &'static str {
        match self {
            Self::Vllm => "managed-vllm",
            Self::Ollama => "managed-ollama",
        }
    }

    pub fn from_preset_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.preset_id() == id)
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Vllm => "Managed vLLM (local GPU)",
            Self::Ollama => "Managed Ollama (local GPU)",
        }
    }

    pub const fn service_name(self) -> &'static str {
        match self {
            Self::Vllm => "vllm",
            Self::Ollama => "ollama",
        }
    }

    pub const fn backend(self) -> &'static str {
        match self {
            Self::Vllm => "vllm",
            Self::Ollama => "ollama",
        }
    }
}

/// One qualified managed model setup for a specific hardware profile.
#[derive(Clone, Copy, Debug)]
pub struct ManagedModelEntry {
    /// Model identifier written to `route.overrides.model` and shown as the choice ID.
    pub id: &'static str,
    /// Human-readable label for interactive menus.
    pub label: &'static str,
    pub service_kind: ManagedServiceKind,
    pub profile: HardwareProfile,
    /// Minimum total host memory in GiB required by the entry's memory budget.
    pub min_host_memory_gib: u64,
    /// Minimum dedicated GPU memory in GiB for dedicated-memory profiles.
    pub min_gpu_memory_gib: Option<u64>,
    /// Route `overrides.maxTokens` default when the example specifies one.
    pub max_tokens: Option<u32>,
    build_service: fn(Option<&str>, Option<&str>) -> Value,
}

/// A catalog entry bound to an observed host's architecture and GPU selection.
#[derive(Clone, Debug)]
pub struct QualifiedManagedModel {
    pub entry: &'static ManagedModelEntry,
    /// Explicit CPU architecture for profiles that do not fix `arm64`.
    pub architecture: Option<&'static str>,
    /// Selected GPU UUID when the host exposes more than one GPU.
    pub gpu_uuid: Option<String>,
}

impl QualifiedManagedModel {
    /// Sparse `spec.services.<name>` object without `image`, so discovery
    /// resolves or prompts for `/spec/services/<name>/image`.
    pub fn service_value(&self) -> Value {
        (self.entry.build_service)(self.architecture, self.gpu_uuid.as_deref())
    }
}

static CATALOG: &[ManagedModelEntry] = &[
    // DGX Spark (GB10, 128 GiB unified memory, ARM64)
    ManagedModelEntry {
        id: "nemotron-3-super",
        label: "NVIDIA Nemotron 3 Super 120B (NVFP4)",
        service_kind: ManagedServiceKind::Vllm,
        profile: HardwareProfile::DgxSpark,
        min_host_memory_gib: 118,
        min_gpu_memory_gib: None,
        max_tokens: Some(8192),
        build_service: vllm_dgx_spark_nemotron_super,
    },
    ManagedModelEntry {
        id: "Qwen/Qwen3-4B",
        label: "Qwen3 4B",
        service_kind: ManagedServiceKind::Vllm,
        profile: HardwareProfile::DgxSpark,
        min_host_memory_gib: 118,
        min_gpu_memory_gib: None,
        max_tokens: Some(8192),
        build_service: vllm_dgx_spark_qwen3_4b,
    },
    ManagedModelEntry {
        id: "nemotron-3-nano:4b",
        label: "NVIDIA Nemotron 3 Nano 4B",
        service_kind: ManagedServiceKind::Ollama,
        profile: HardwareProfile::DgxSpark,
        min_host_memory_gib: 118,
        min_gpu_memory_gib: None,
        max_tokens: None,
        build_service: ollama_dgx_spark_nemotron_nano,
    },
    ManagedModelEntry {
        id: "qwen3:0.6b",
        label: "Qwen3 0.6B",
        service_kind: ManagedServiceKind::Ollama,
        profile: HardwareProfile::DgxSpark,
        min_host_memory_gib: 118,
        min_gpu_memory_gib: None,
        max_tokens: Some(2048),
        build_service: ollama_dgx_spark_qwen3,
    },
    // DGX Station (GB300, ARM64)
    ManagedModelEntry {
        id: "nemotron-3.5-super-vl",
        label: "NVIDIA Nemotron 3.5 Super VL 120B (NVFP4)",
        service_kind: ManagedServiceKind::Vllm,
        profile: HardwareProfile::DgxStation,
        min_host_memory_gib: 32,
        min_gpu_memory_gib: Some(88),
        max_tokens: Some(8192),
        build_service: vllm_dgx_station_nemotron_super_vl,
    },
    // RTX Spark (N1X, unified memory, ARM64)
    ManagedModelEntry {
        id: "nvidia/Qwen3.6-35B-A3B-NVFP4",
        label: "Qwen3.6 35B-A3B (NVFP4)",
        service_kind: ManagedServiceKind::Vllm,
        profile: HardwareProfile::RtxSpark,
        min_host_memory_gib: 60,
        min_gpu_memory_gib: None,
        max_tokens: Some(8192),
        build_service: vllm_rtx_spark_qwen36,
    },
    // RTX PRO 6000 Blackwell (dedicated memory)
    ManagedModelEntry {
        id: "Qwen/Qwen3-4B",
        label: "Qwen3 4B",
        service_kind: ManagedServiceKind::Vllm,
        profile: HardwareProfile::RtxPro6000Blackwell,
        min_host_memory_gib: 32,
        min_gpu_memory_gib: Some(20),
        max_tokens: Some(16384),
        build_service: vllm_rtx_pro_6000_qwen3_4b,
    },
    ManagedModelEntry {
        id: "qwen3:0.6b",
        label: "Qwen3 0.6B",
        service_kind: ManagedServiceKind::Ollama,
        profile: HardwareProfile::RtxPro6000Blackwell,
        min_host_memory_gib: 16,
        min_gpu_memory_gib: Some(16),
        max_tokens: Some(2048),
        build_service: ollama_rtx_pro_6000_qwen3,
    },
];

/// Look up a catalog model's human-readable label by its model ID.
pub fn managed_model_label(id: &str) -> Option<&'static str> {
    CATALOG.iter().find(|entry| entry.id == id).map(|e| e.label)
}

/// Qualified catalog entries for `kind` on `observation`.
///
/// Maps each observed GPU name through [`HardwareProfile::for_gpu`], requires
/// exactly one GPU of a profile's family, and checks the profile's architecture,
/// host memory, driver, compute capability, and dedicated-memory requirements.
pub fn qualifying_models(
    observation: &HardwareObservation,
    kind: ManagedServiceKind,
) -> Vec<QualifiedManagedModel> {
    if observation.status != ObservationStatus::Available
        || observation.gpu_status != ObservationStatus::Available
        || observation.gpus.is_empty()
    {
        return Vec::new();
    }
    let Some(host_arch) = observation
        .architecture
        .as_deref()
        .and_then(normalize_architecture)
    else {
        return Vec::new();
    };
    let mut results = Vec::new();
    for entry in CATALOG.iter().filter(|entry| entry.service_kind == kind) {
        let matching: Vec<&GpuObservation> = observation
            .gpus
            .iter()
            .filter(|gpu| {
                gpu.name
                    .as_deref()
                    .and_then(HardwareProfile::for_gpu)
                    .is_some_and(|matched| matched == entry.profile)
            })
            .collect();
        let [gpu] = matching.as_slice() else {
            continue;
        };
        if !entry_compatible(entry, host_arch, observation, gpu) {
            continue;
        }
        // On a multi-GPU host, the runtime's single-GPU contract requires
        // pinning the selected GPU by UUID in container.gpuDevices.
        let gpu_uuid = if observation.gpus.len() > 1 {
            let Some(uuid) = gpu.id.as_deref().filter(|id| !id.is_empty()) else {
                continue;
            };
            Some(uuid.to_owned())
        } else {
            None
        };
        let architecture = entry.profile.architecture().is_none().then_some(host_arch);
        results.push(QualifiedManagedModel {
            entry,
            architecture,
            gpu_uuid,
        });
    }
    results
}

fn normalize_architecture(arch: &str) -> Option<&'static str> {
    match arch.to_ascii_lowercase().as_str() {
        "arm64" | "aarch64" => Some("arm64"),
        "amd64" | "x86_64" => Some("amd64"),
        _ => None,
    }
}

fn entry_compatible(
    entry: &ManagedModelEntry,
    host_arch: &str,
    observation: &HardwareObservation,
    gpu: &GpuObservation,
) -> bool {
    let profile = entry.profile;
    if let Some(required_arch) = profile.architecture()
        && required_arch != host_arch
    {
        return false;
    }
    let min_host_memory = profile
        .min_host_memory_bytes()
        .max(entry.min_host_memory_gib * GIB);
    if min_host_memory > 0
        && !observation
            .memory_bytes
            .is_some_and(|total| total >= min_host_memory)
    {
        return false;
    }
    if !gpu
        .driver_major
        .is_some_and(|major| major >= MIN_DRIVER_MAJOR)
    {
        return false;
    }
    if !gpu
        .compute_capability
        .is_some_and(|cc| cc >= profile.compute_capability())
    {
        return false;
    }
    if !HardwareProfile::UNIFIED_MEMORY.contains(&profile) {
        let (Some(total), Some(free)) = (gpu.memory_total_bytes, gpu.memory_free_bytes) else {
            return false;
        };
        let required_gpu_memory = entry
            .min_gpu_memory_gib
            .map_or(MIN_DEDICATED_GPU_MEMORY_BYTES, |gib| {
                (gib * GIB).max(MIN_DEDICATED_GPU_MEMORY_BYTES)
            });
        if total < required_gpu_memory || free > total {
            return false;
        }
    }
    true
}

fn hardware_object(profile: &str, architecture: Option<&str>) -> Value {
    match architecture {
        Some(arch) => json!({ "profile": profile, "architecture": arch }),
        None => json!({ "profile": profile }),
    }
}

fn attach_gpu_device(service: &mut Value, gpu_uuid: Option<&str>) {
    let Some(uuid) = gpu_uuid else {
        return;
    };
    let object = service
        .as_object_mut()
        .expect("managed service is a JSON object");
    let container = object
        .entry("container")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .expect("container is a JSON object");
    container.insert("gpuDevices".into(), json!([uuid]));
}

fn vllm_dgx_spark_nemotron_super(architecture: Option<&str>, gpu_uuid: Option<&str>) -> Value {
    let mut service = json!({
        "kind": "vllm",
        "hardware": hardware_object("dgx-spark", architecture),
        "authentication": "bearer",
        "model": {
            "repository": "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4",
            "revision": "ff433f5493e25d631c9f12b5d55c674229923d02"
        },
        "container": {
            "ipc": "host",
            "sharedMemoryGiB": 32
        },
        "serving": {
            "modelName": "nemotron-3-super",
            "toolParser": "qwen3_coder",
            "reasoningParser": "nemotron_v3",
            "mambaBackend": "flashinfer",
            "enforceEager": true,
            "contextTokens": 65536,
            "maxSequences": 1,
            "batchTokens": 1024,
            "speculativeTokens": 0,
            "startupTimeoutSeconds": 3600
        },
        "memory": {
            "gpuMemoryGiB": 88,
            "hostReserveGiB": 28,
            "kvCacheGiB": 8,
            "minAvailableGiB": 8,
            "minFreeGiB": 3,
            "freeGateGiB": 12,
            "consecutiveSamples": 5
        }
    });
    attach_gpu_device(&mut service, gpu_uuid);
    service
}

fn vllm_dgx_spark_qwen3_4b(architecture: Option<&str>, gpu_uuid: Option<&str>) -> Value {
    let mut service = json!({
        "kind": "vllm",
        "hardware": hardware_object("dgx-spark", architecture),
        "authentication": "bearer",
        "model": {
            "repository": "Qwen/Qwen3-4B",
            "revision": "1cfa9a7208912126459214e8b04321603b3df60c"
        },
        "serving": {
            "toolParser": "hermes",
            "reasoningParser": "qwen3",
            "contextTokens": 32768,
            "maxSequences": 1,
            "batchTokens": 1024,
            "speculativeTokens": 0,
            "startupTimeoutSeconds": 1800
        },
        "memory": {
            "gpuMemoryGiB": 20,
            "hostReserveGiB": 32,
            "kvCacheGiB": 6,
            "minAvailableGiB": 8,
            "minFreeGiB": 3,
            "freeGateGiB": 12,
            "consecutiveSamples": 5
        }
    });
    attach_gpu_device(&mut service, gpu_uuid);
    service
}

fn vllm_dgx_station_nemotron_super_vl(architecture: Option<&str>, gpu_uuid: Option<&str>) -> Value {
    let mut service = json!({
        "kind": "vllm",
        "hardware": hardware_object("dgx-station", architecture),
        "authentication": "bearer",
        "model": {
            "repository": "nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4",
            "revision": "da5b2650a835292c678994a1fa3fb653250fb508"
        },
        "container": {
            "ipc": "host",
            "sharedMemoryGiB": 32
        },
        "serving": {
            "modelName": "nemotron-3.5-super-vl",
            "toolParser": "qwen3_coder",
            "reasoningParser": "nemotron_v3",
            "mambaBackend": "flashinfer",
            "enforceEager": true,
            "contextTokens": 65536,
            "maxSequences": 1,
            "batchTokens": 1024,
            "speculativeTokens": 0,
            "startupTimeoutSeconds": 3600
        },
        "memory": {
            "gpuMemoryGiB": 88,
            "hostReserveGiB": 32,
            "kvCacheGiB": 8,
            "minAvailableGiB": 8,
            "minFreeGiB": 3,
            "freeGateGiB": 12,
            "consecutiveSamples": 5
        }
    });
    attach_gpu_device(&mut service, gpu_uuid);
    service
}

fn vllm_rtx_spark_qwen36(architecture: Option<&str>, gpu_uuid: Option<&str>) -> Value {
    let mut service = json!({
        "kind": "vllm",
        "hardware": hardware_object("rtx-spark", architecture),
        "authentication": "bearer",
        "model": {
            "repository": "nvidia/Qwen3.6-35B-A3B-NVFP4",
            "revision": "1355db6a052410cfd62085d94b58866fd0f2c3c5"
        },
        "container": {
            "ipc": "host",
            "sharedMemoryGiB": 32
        },
        "serving": {
            "toolParser": "qwen3_coder",
            "reasoningParser": "qwen3",
            "enforceEager": true,
            "contextTokens": 32768,
            "maxSequences": 1,
            "batchTokens": 1024,
            "speculativeTokens": 0,
            "startupTimeoutSeconds": 1800
        },
        "memory": {
            "gpuMemoryGiB": 32,
            "hostReserveGiB": 28,
            "kvCacheGiB": 4,
            "minAvailableGiB": 8,
            "minFreeGiB": 3,
            "freeGateGiB": 12,
            "consecutiveSamples": 5
        }
    });
    attach_gpu_device(&mut service, gpu_uuid);
    service
}

fn vllm_rtx_pro_6000_qwen3_4b(architecture: Option<&str>, gpu_uuid: Option<&str>) -> Value {
    let mut service = json!({
        "kind": "vllm",
        "hardware": hardware_object("rtx-pro-6000-blackwell", architecture),
        "authentication": "bearer",
        "model": {
            "repository": "Qwen/Qwen3-4B",
            "revision": "1cfa9a7208912126459214e8b04321603b3df60c"
        },
        "serving": {
            "toolParser": "hermes",
            "reasoningParser": "qwen3",
            "contextTokens": 32768,
            "maxSequences": 1,
            "batchTokens": 1024,
            "speculativeTokens": 0,
            "startupTimeoutSeconds": 1800
        },
        "memory": {
            "gpuMemoryGiB": 20,
            "hostReserveGiB": 32,
            "kvCacheGiB": 6,
            "minAvailableGiB": 8,
            "minFreeGiB": 3,
            "freeGateGiB": 12,
            "consecutiveSamples": 5
        }
    });
    attach_gpu_device(&mut service, gpu_uuid);
    service
}

fn ollama_dgx_spark_nemotron_nano(architecture: Option<&str>, gpu_uuid: Option<&str>) -> Value {
    let mut service = json!({
        "kind": "ollama",
        "hardware": hardware_object("dgx-spark", architecture),
        "model": {
            "name": "nemotron-3-nano:4b",
            "digest": "d94b6dfae26d340fd16599d8cd5301945bb42b6bd7a7c70f2078559562f60cbe"
        },
        "serving": {
            "contextTokens": 65536
        },
        "memory": {
            "gpuMemoryGiB": 16
        }
    });
    attach_gpu_device(&mut service, gpu_uuid);
    service
}

fn ollama_dgx_spark_qwen3(architecture: Option<&str>, gpu_uuid: Option<&str>) -> Value {
    let mut service = json!({
        "kind": "ollama",
        "hardware": hardware_object("dgx-spark", architecture),
        "model": {
            "name": "qwen3:0.6b",
            "digest": "7df6b6e09427a769808717c0a93cadc4ae99ed4eb8bf5ca557c90846becea435"
        },
        "serving": {
            "contextTokens": 32768,
            "maxSequences": 1
        },
        "memory": {
            "gpuMemoryGiB": 16
        }
    });
    attach_gpu_device(&mut service, gpu_uuid);
    service
}

fn ollama_rtx_pro_6000_qwen3(architecture: Option<&str>, gpu_uuid: Option<&str>) -> Value {
    let mut service = json!({
        "kind": "ollama",
        "hardware": hardware_object("rtx-pro-6000-blackwell", architecture),
        "model": {
            "name": "qwen3:0.6b",
            "digest": "7df6b6e09427a769808717c0a93cadc4ae99ed4eb8bf5ca557c90846becea435"
        },
        "serving": {
            "contextTokens": 32768
        },
        "memory": {
            "gpuMemoryGiB": 16
        }
    });
    attach_gpu_device(&mut service, gpu_uuid);
    service
}
