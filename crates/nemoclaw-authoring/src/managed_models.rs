// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Hardware-to-model catalog for guided managed vLLM and Ollama onboarding.
//!
//! Service definitions are extracted directly from the canonical platform
//! examples (with `image` and fixed `serving.port` removed) so the catalog
//! cannot drift from the maintained YAML files.

use nemoclaw_sdk::{
    discovery::ObservationStatus,
    hardware_discovery::{GpuObservation, HardwareObservation},
    services::installers::vllm::HardwareProfile,
};
use serde_json::{Value, json};

const GIB: u64 = 1 << 30;
const MIN_DRIVER_MAJOR: u32 = 580;
const MIN_DEDICATED_GPU_MEMORY_BYTES: u64 = 4 * GIB;

const SPARK_NEMOTRON_SUPER: &[u8] =
    include_bytes!("../../../examples/platforms/docker/vllm/dgx-spark/openclaw-dgx-spark.yaml");
const SPARK_QWEN3_4B: &[u8] =
    include_bytes!("../../../examples/platforms/docker/vllm/dgx-spark/vllm.yaml");
const SPARK_OLLAMA_NEMOTRON: &[u8] =
    include_bytes!("../../../examples/platforms/docker/ollama/dgx-spark/managed-hermes.yaml");
const SPARK_OLLAMA_QWEN3: &[u8] =
    include_bytes!("../../../examples/platforms/docker/ollama/dgx-spark/managed-ollama-gpu.yaml");
const STATION_NEMOTRON_SUPER_VL: &[u8] =
    include_bytes!("../../../examples/platforms/docker/vllm/dgx-station/openclaw-dgx-station.yaml");
const RTX_SPARK_QWEN36: &[u8] = include_bytes!(
    "../../../examples/platforms/docker/vllm/rtx-spark-wsl2/openclaw-windows-wsl2-rtx-spark.yaml"
);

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
    example_yaml: &'static [u8],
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
    /// Sparse `spec.services.<name>` object extracted from the canonical
    /// example without `image` or a fixed `serving.port`.
    pub fn service_value(&self) -> Value {
        let doc: Value = serde_saphyr::from_slice(self.entry.example_yaml)
            .expect("canonical example YAML parses");
        let mut service = doc
            .pointer("/spec/services")
            .and_then(Value::as_object)
            .and_then(|services| services.values().next())
            .cloned()
            .expect("canonical example declares one service");
        let object = service
            .as_object_mut()
            .expect("service definition is an object");
        object.remove("image");
        if self.entry.service_kind == ManagedServiceKind::Vllm {
            object.insert("authentication".into(), json!("bearer"));
        }
        if let Some(serving) = object.get_mut("serving").and_then(Value::as_object_mut) {
            serving.remove("port");
        }
        let profile = serde_json::to_value(self.entry.profile).expect("profile serializes");
        object.insert(
            "hardware".into(),
            match self.architecture {
                Some(arch) => json!({ "profile": profile, "architecture": arch }),
                None => json!({ "profile": profile }),
            },
        );
        if let Some(uuid) = &self.gpu_uuid {
            let container = object
                .entry("container")
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .expect("container is an object");
            container.insert("gpuDevices".into(), json!([uuid]));
        }
        service
    }
}

static CATALOG: &[ManagedModelEntry] = &[
    ManagedModelEntry {
        id: "nemotron-3-super",
        label: "NVIDIA Nemotron 3 Super 120B (NVFP4)",
        service_kind: ManagedServiceKind::Vllm,
        profile: HardwareProfile::DgxSpark,
        min_host_memory_gib: 118,
        min_gpu_memory_gib: None,
        max_tokens: Some(8192),
        example_yaml: SPARK_NEMOTRON_SUPER,
    },
    ManagedModelEntry {
        id: "Qwen/Qwen3-4B",
        label: "Qwen3 4B",
        service_kind: ManagedServiceKind::Vllm,
        profile: HardwareProfile::DgxSpark,
        min_host_memory_gib: 118,
        min_gpu_memory_gib: None,
        max_tokens: None,
        example_yaml: SPARK_QWEN3_4B,
    },
    ManagedModelEntry {
        id: "nemotron-3-nano:4b",
        label: "NVIDIA Nemotron 3 Nano 4B",
        service_kind: ManagedServiceKind::Ollama,
        profile: HardwareProfile::DgxSpark,
        min_host_memory_gib: 118,
        min_gpu_memory_gib: None,
        max_tokens: None,
        example_yaml: SPARK_OLLAMA_NEMOTRON,
    },
    ManagedModelEntry {
        id: "qwen3:0.6b",
        label: "Qwen3 0.6B",
        service_kind: ManagedServiceKind::Ollama,
        profile: HardwareProfile::DgxSpark,
        min_host_memory_gib: 118,
        min_gpu_memory_gib: None,
        max_tokens: Some(2048),
        example_yaml: SPARK_OLLAMA_QWEN3,
    },
    ManagedModelEntry {
        id: "nemotron-3.5-super-vl",
        label: "NVIDIA Nemotron 3.5 Super VL 120B (NVFP4)",
        service_kind: ManagedServiceKind::Vllm,
        profile: HardwareProfile::DgxStation,
        min_host_memory_gib: 32,
        min_gpu_memory_gib: Some(88),
        max_tokens: Some(8192),
        example_yaml: STATION_NEMOTRON_SUPER_VL,
    },
    ManagedModelEntry {
        id: "nvidia/Qwen3.6-35B-A3B-NVFP4",
        label: "Qwen3.6 35B-A3B (NVFP4)",
        service_kind: ManagedServiceKind::Vllm,
        profile: HardwareProfile::RtxSpark,
        min_host_memory_gib: 60,
        min_gpu_memory_gib: None,
        max_tokens: Some(8192),
        example_yaml: RTX_SPARK_QWEN36,
    },
    ManagedModelEntry {
        id: "Qwen/Qwen3-4B",
        label: "Qwen3 4B",
        service_kind: ManagedServiceKind::Vllm,
        profile: HardwareProfile::RtxPro6000Blackwell,
        min_host_memory_gib: 32,
        min_gpu_memory_gib: Some(20),
        max_tokens: Some(16384),
        example_yaml: SPARK_QWEN3_4B,
    },
    ManagedModelEntry {
        id: "qwen3:0.6b",
        label: "Qwen3 0.6B",
        service_kind: ManagedServiceKind::Ollama,
        profile: HardwareProfile::RtxPro6000Blackwell,
        min_host_memory_gib: 16,
        min_gpu_memory_gib: Some(16),
        max_tokens: Some(2048),
        example_yaml: SPARK_OLLAMA_QWEN3,
    },
];

/// Look up a catalog model's human-readable label by its model ID.
pub fn managed_model_label(id: &str) -> Option<&'static str> {
    CATALOG.iter().find(|entry| entry.id == id).map(|e| e.label)
}

/// Qualified catalog entries for `kind` on `observation`.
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
    CATALOG
        .iter()
        .filter(|entry| entry.service_kind == kind)
        .filter_map(|entry| {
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
                return None;
            };
            if !entry_compatible(entry, host_arch, observation, gpu) {
                return None;
            }
            let gpu_uuid = if observation.gpus.len() > 1 {
                Some(gpu.id.as_deref().filter(|id| !id.is_empty())?.to_owned())
            } else {
                None
            };
            Some(QualifiedManagedModel {
                entry,
                architecture: entry.profile.architecture().is_none().then_some(host_arch),
                gpu_uuid,
            })
        })
        .collect()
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
    if profile.architecture().is_some_and(|req| req != host_arch) {
        return false;
    }
    let min_host = profile
        .min_host_memory_bytes()
        .max(entry.min_host_memory_gib * GIB);
    if min_host > 0 && !observation.memory_bytes.is_some_and(|t| t >= min_host) {
        return false;
    }
    if !gpu.driver_major.is_some_and(|m| m >= MIN_DRIVER_MAJOR)
        || !gpu
            .compute_capability
            .is_some_and(|cc| cc >= profile.compute_capability())
    {
        return false;
    }
    if !HardwareProfile::UNIFIED_MEMORY.contains(&profile) {
        let (Some(total), Some(free)) = (gpu.memory_total_bytes, gpu.memory_free_bytes) else {
            return false;
        };
        let min_gpu = entry
            .min_gpu_memory_gib
            .map_or(MIN_DEDICATED_GPU_MEMORY_BYTES, |gib| {
                (gib * GIB).max(MIN_DEDICATED_GPU_MEMORY_BYTES)
            });
        if total < min_gpu || free > total {
            return false;
        }
    }
    true
}
