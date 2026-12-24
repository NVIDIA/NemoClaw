// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Local NVIDIA NIM, the onboarding provider choice that runs a qualified
//! native NIM service on this machine's GPU.

use serde_json::{Value, json};

/// The provider question's answer that selects a local NIM service.
pub const LOCAL_NIM: &str = "nim-local";

/// One qualified native NIM configuration: an image's model and profile, the
/// GPU it needs, and the agent settings it was qualified with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NimModel {
    /// The name NIM serves and the inference route requests.
    pub name: &'static str,
    /// Display name.
    pub label: &'static str,
    /// Native profile identifier from the pinned image's embedded manifest.
    pub profile: &'static str,
    /// Native vLLM tool parser, or empty to keep the image's default.
    pub tool_parser: &'static str,
    /// Whether the native chat template puts tools in the system message.
    pub tools_in_system_message: bool,
    /// The profile's upstream GPU memory floor, in bytes.
    pub min_gpu_memory_bytes: u64,
    /// Model cache disk allowance, in bytes.
    pub cache_bytes: u64,
}

const GIB: u64 = 1 << 30;

/// The models a local NIM can serve, the default first. Each matches a `nim`
/// Bake target in docker-bake.hcl, whose image labels name the model.
pub const NIM_MODELS: [NimModel; 2] = [
    NimModel {
        name: "nvidia/nemotron-3-nano",
        label: "Nemotron 3 Nano 30B (FP8)",
        // vllm-fp8-tp1-pp1-34.0 in the NIM 2.1.8 image.
        profile: "8c91cce84b9b032ff4af489cb1a20395e223af35623010df9155390ab2284b7a",
        // The image's own qwen3_coder tool and nano_v3 reasoning parsers.
        tool_parser: "",
        tools_in_system_message: false,
        min_gpu_memory_bytes: 34_000_000_000,
        cache_bytes: 40 * GIB,
    },
    NimModel {
        name: "meta/llama-3.1-8b-instruct",
        label: "Llama 3.1 8B Instruct (BF16)",
        // The BF16 vLLM profile qualified in #14556.
        profile: "092ed4213624e774d24cdaf84e3b6222839bab2008a21d3c214ab46626366f90",
        tool_parser: "llama3_json",
        tools_in_system_message: true,
        min_gpu_memory_bytes: 33_000_000_000,
        cache_bytes: 32 * GIB,
    },
];

/// The GPU budget every qualified model runs with, in GiB.
pub const NIM_GPU_MEMORY_GIB: u64 = 40;

impl NimModel {
    /// The qualified model named `name`.
    pub fn named(name: &str) -> Option<&'static Self> {
        NIM_MODELS.iter().find(|model| model.name == name)
    }

    /// The service's model, hardware, serving and memory settings. The image,
    /// NGC credential file and backend network are the deployment's own.
    pub fn service_settings(&self) -> Value {
        let mut model = json!({
            "name": self.name,
            "profile": self.profile,
            "minGpuMemoryBytes": self.min_gpu_memory_bytes,
            "cacheBytes": self.cache_bytes,
        });
        if !self.tool_parser.is_empty() {
            model["toolParser"] = json!(self.tool_parser);
        }
        if self.tools_in_system_message {
            model["chatTemplateKwargs"] = json!({"tools_in_user_message": false});
        }
        json!({
            "kind": "nim",
            "backend": "vllm",
            "authentication": "bearer",
            "hardware": {
                "architecture": "amd64",
                "minComputeCapability": 89,
                "minDriverMajor": 580,
                "minGpuMemoryBytes": NIM_GPU_MEMORY_GIB * GIB,
            },
            "model": model,
            "serving": {"contextTokens": 32768},
            "memory": {"gpuMemoryGiB": NIM_GPU_MEMORY_GIB},
        })
    }
}

/// What onboarding read about this machine for a local NIM.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub enum LocalNimHost {
    /// Not read, so local NIM isn't offered.
    #[default]
    Unread,
    /// The machine couldn't be read, and why.
    Unreadable(String),
    /// The machine was read.
    Read {
        /// The GPU a NIM service selects on a machine with several, by UUID.
        gpu: Option<String>,
        /// Each qualified model's name, and why this machine can't run it, if it can't.
        models: Vec<(String, Option<String>)>,
    },
}

impl LocalNimHost {
    /// The qualified models this machine runs, the default first.
    pub(crate) fn models(&self) -> Vec<&'static NimModel> {
        let Self::Read { models: fits, .. } = self else {
            return Vec::new();
        };
        NIM_MODELS
            .iter()
            .filter(|model| {
                fits.iter()
                    .any(|(name, reason)| name == model.name && reason.is_none())
            })
            .collect()
    }

    /// The GPU a NIM service selects on this machine, when it has several.
    pub(crate) fn gpu(&self) -> Option<&str> {
        match self {
            Self::Read { gpu, .. } => gpu.as_deref(),
            _ => None,
        }
    }

    /// Why local NIM, or one of its models, isn't offered on this machine.
    pub(crate) fn note(&self) -> Option<String> {
        match self {
            Self::Unread => None,
            Self::Unreadable(reason) => {
                Some(format!("Local NVIDIA NIM isn't offered here: {reason}."))
            }
            Self::Read { models: fits, .. } => {
                let unfit: Vec<String> = NIM_MODELS
                    .iter()
                    .filter_map(|model| {
                        let reason = fits
                            .iter()
                            .find(|(name, _)| name == model.name)
                            .map_or(Some("not checked"), |(_, reason)| reason.as_deref())?;
                        Some(format!("{}: {reason}", model.label))
                    })
                    .collect();
                if unfit.is_empty() {
                    None
                } else if unfit.len() == NIM_MODELS.len() {
                    Some(format!(
                        "Local NVIDIA NIM isn't offered on this machine. {}.",
                        unfit.join("; ")
                    ))
                } else {
                    Some(format!(
                        "Local NVIDIA NIM can't run every model here. {}.",
                        unfit.join("; ")
                    ))
                }
            }
        }
    }
}
