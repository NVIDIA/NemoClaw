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

/// An installed model reported by a local Ollama daemon's `/api/tags` API.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalOllamaModel {
    pub name: String,
    pub digest: String,
}

/// Discovered local loopback Ollama daemon and its installed models.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalOllamaObservation {
    pub upstream_endpoint: String,
    /// First free port for the managed authenticating proxy on the gateway bridge.
    pub proxy_port: u16,
    pub models: Vec<LocalOllamaModel>,
}

impl LocalOllamaObservation {
    /// Sparse `spec.services.<name>` object for `kind: ollamaProxy` without `image`.
    pub(crate) fn service_value(&self, proxy_endpoint: &str, model: &LocalOllamaModel) -> Value {
        json!({
            "kind": "ollamaProxy",
            "endpoint": proxy_endpoint,
            "upstream": {
                "endpoint": self.upstream_endpoint,
                "model": {
                    "name": model.name,
                    "digest": model.digest.to_ascii_lowercase(),
                }
            }
        })
    }
}

/// Whether `name` satisfies the SDK's `ExternalOllamaModel.name` pattern
/// (`^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$`).
pub(crate) fn valid_ollama_model_name(name: &str) -> bool {
    let Some((repo, tag)) = name.split_once(':') else {
        return false;
    };
    let valid_part = |part: &str| {
        let mut bytes = part.bytes();
        bytes
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            && bytes.all(|b| {
                b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
            })
    };
    !tag.contains(':') && valid_part(repo) && valid_part(tag)
}

/// One resolved local-inference model choice (from the hardware catalog or
/// local Ollama `/api/tags`).
#[derive(Clone, Debug)]
pub(crate) struct ManagedModelChoice {
    pub(crate) id: String,
    pub(crate) max_tokens: Option<u32>,
    pub(crate) service_value: Value,
}

/// Local managed inference backend offered by guided onboarding.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum ManagedServiceKind {
    Vllm,
    Ollama,
    OllamaProxy,
}

impl ManagedServiceKind {
    pub const ALL: [Self; 3] = [Self::Vllm, Self::Ollama, Self::OllamaProxy];

    pub const fn preset_id(self) -> &'static str {
        match self {
            Self::Vllm => "managed-vllm",
            Self::Ollama => "managed-ollama",
            Self::OllamaProxy => "reuse-local-ollama",
        }
    }

    pub fn from_preset_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.preset_id() == id)
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Vllm => "Managed vLLM (local GPU)",
            Self::Ollama => "Managed Ollama (local GPU)",
            Self::OllamaProxy => "Reuse local Ollama (existing daemon)",
        }
    }

    pub const fn service_name(self) -> &'static str {
        match self {
            Self::Vllm => "vllm",
            Self::Ollama => "ollama",
            Self::OllamaProxy => "ollama-proxy",
        }
    }

    pub const fn backend(self) -> &'static str {
        match self {
            Self::Vllm => "vllm",
            Self::Ollama => "ollama",
            Self::OllamaProxy => "ollama-proxy",
        }
    }
}

/// One qualified managed model setup for a specific hardware profile.
#[derive(Clone, Copy, Debug)]
pub struct ManagedModelEntry {
    pub id: &'static str,
    pub label: &'static str,
    pub service_kind: ManagedServiceKind,
    pub profile: HardwareProfile,
    pub min_host_memory_gib: u64,
    pub min_gpu_memory_gib: Option<u64>,
    pub max_tokens: Option<u32>,
    example_yaml: &'static [u8],
}

const fn vllm(
    profile: HardwareProfile,
    id: &'static str,
    label: &'static str,
    min_host_memory_gib: u64,
    min_gpu_memory_gib: Option<u64>,
    max_tokens: Option<u32>,
    example_yaml: &'static [u8],
) -> ManagedModelEntry {
    ManagedModelEntry {
        id,
        label,
        service_kind: ManagedServiceKind::Vllm,
        profile,
        min_host_memory_gib,
        min_gpu_memory_gib,
        max_tokens,
        example_yaml,
    }
}

const fn ollama(
    profile: HardwareProfile,
    id: &'static str,
    label: &'static str,
    min_host_memory_gib: u64,
    min_gpu_memory_gib: Option<u64>,
    max_tokens: Option<u32>,
    example_yaml: &'static [u8],
) -> ManagedModelEntry {
    ManagedModelEntry {
        id,
        label,
        service_kind: ManagedServiceKind::Ollama,
        profile,
        min_host_memory_gib,
        min_gpu_memory_gib,
        max_tokens,
        example_yaml,
    }
}

/// A catalog entry bound to an observed host's architecture and GPU selection.
#[derive(Clone, Debug)]
pub struct QualifiedManagedModel {
    pub entry: &'static ManagedModelEntry,
    pub architecture: Option<&'static str>,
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
        let object = service.as_object_mut().expect("service is an object");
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
            object
                .entry("container")
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .expect("container is an object")
                .insert("gpuDevices".into(), json!([uuid]));
        }
        service
    }
}

const SPARK_QWEN3_4B: &[u8] =
    include_bytes!("../../../examples/platforms/docker/vllm/dgx-spark/vllm.yaml");
const SPARK_OLLAMA_QWEN3: &[u8] =
    include_bytes!("../../../examples/platforms/docker/ollama/dgx-spark/managed-ollama-gpu.yaml");

static CATALOG: &[ManagedModelEntry] = &[
    vllm(
        HardwareProfile::DgxSpark,
        "nemotron-3-super",
        "NVIDIA Nemotron 3 Super 120B (NVFP4)",
        118,
        None,
        Some(8192),
        include_bytes!("../../../examples/platforms/docker/vllm/dgx-spark/openclaw-dgx-spark.yaml"),
    ),
    vllm(
        HardwareProfile::DgxSpark,
        "Qwen/Qwen3-4B",
        "Qwen3 4B",
        118,
        None,
        None,
        SPARK_QWEN3_4B,
    ),
    ollama(
        HardwareProfile::DgxSpark,
        "nemotron-3-nano:4b",
        "NVIDIA Nemotron 3 Nano 4B",
        118,
        None,
        None,
        include_bytes!("../../../examples/platforms/docker/ollama/dgx-spark/managed-hermes.yaml"),
    ),
    ollama(
        HardwareProfile::DgxSpark,
        "qwen3:0.6b",
        "Qwen3 0.6B",
        118,
        None,
        Some(2048),
        SPARK_OLLAMA_QWEN3,
    ),
    vllm(
        HardwareProfile::DgxStation,
        "nemotron-3.5-super-vl",
        "NVIDIA Nemotron 3.5 Super VL 120B (NVFP4)",
        32,
        Some(88),
        Some(8192),
        include_bytes!(
            "../../../examples/platforms/docker/vllm/dgx-station/openclaw-dgx-station.yaml"
        ),
    ),
    vllm(
        HardwareProfile::RtxSpark,
        "nvidia/Qwen3.6-35B-A3B-NVFP4",
        "Qwen3.6 35B-A3B (NVFP4)",
        60,
        None,
        Some(8192),
        include_bytes!(
            "../../../examples/platforms/docker/vllm/rtx-spark-wsl2/openclaw-windows-wsl2-rtx-spark.yaml"
        ),
    ),
    vllm(
        HardwareProfile::RtxPro6000Blackwell,
        "Qwen/Qwen3-4B",
        "Qwen3 4B",
        32,
        Some(20),
        Some(16384),
        SPARK_QWEN3_4B,
    ),
    ollama(
        HardwareProfile::RtxPro6000Blackwell,
        "qwen3:0.6b",
        "Qwen3 0.6B",
        16,
        Some(16),
        Some(2048),
        SPARK_OLLAMA_QWEN3,
    ),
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
    {
        return Vec::new();
    }
    let Some(host_arch) = observation.architecture.as_deref().and_then(|arch| {
        match arch.to_ascii_lowercase().as_str() {
            "arm64" | "aarch64" => Some("arm64"),
            "amd64" | "x86_64" => Some("amd64"),
            _ => None,
        }
    }) else {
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
                    gpu.name.as_deref().and_then(HardwareProfile::for_gpu) == Some(entry.profile)
                })
                .collect();
            let [gpu] = matching.as_slice() else {
                return None;
            };
            entry_compatible(entry, host_arch, observation, gpu).then_some(())?;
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

fn entry_compatible(
    entry: &ManagedModelEntry,
    host_arch: &str,
    observation: &HardwareObservation,
    gpu: &GpuObservation,
) -> bool {
    let profile = entry.profile;
    let min_host = profile
        .min_host_memory_bytes()
        .max(entry.min_host_memory_gib * GIB);
    if profile.architecture().is_some_and(|req| req != host_arch)
        || (min_host > 0 && !observation.memory_bytes.is_some_and(|t| t >= min_host))
        || !gpu.driver_major.is_some_and(|m| m >= MIN_DRIVER_MAJOR)
        || !gpu
            .compute_capability
            .is_some_and(|cc| cc >= profile.compute_capability())
    {
        return false;
    }
    if HardwareProfile::UNIFIED_MEMORY.contains(&profile) {
        return true;
    }
    let (Some(total), Some(free)) = (gpu.memory_total_bytes, gpu.memory_free_bytes) else {
        return false;
    };
    let min_gpu = entry
        .min_gpu_memory_gib
        .map_or(MIN_DEDICATED_GPU_MEMORY_BYTES, |gib| {
            (gib * GIB).max(MIN_DEDICATED_GPU_MEMORY_BYTES)
        });
    total >= min_gpu && free <= total
}
