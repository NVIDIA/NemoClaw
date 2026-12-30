// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Package-specific service installers.

pub mod container;
mod inference;
pub mod llama_cpp;
pub mod nim;
pub mod ollama;
pub mod vllm;

use std::collections::BTreeMap;

/// The image label naming the one model a NIM runtime image serves.
pub const NIM_MODEL_LABEL: &str = "org.nemoclaw.nim.model";

/// The `docker-bake.hcl` target that builds the NIM image serving `model`.
pub fn nim_bake_target(model: &str) -> Option<&'static str> {
    match model {
        "nvidia/nemotron-3-nano" => Some("nim-nemotron-3-nano"),
        "meta/llama-3.1-8b-instruct" => Some("nim-llama-3-1-8b"),
        _ => None,
    }
}

/// The labels a managed service's runtime image must carry for `backend`, the
/// `org.nemoclaw.backend` value such as `vllm`, when the service is
/// `authenticated`. A vLLM recipe can require more; plans check them all on the
/// image. Onboarding reads the same labels to offer only images that fit.
pub fn runtime_image_labels(backend: &str, authenticated: bool) -> BTreeMap<String, String> {
    let mut labels = BTreeMap::from([("org.nemoclaw.backend".into(), backend.into())]);
    if authenticated && matches!(backend, "vllm" | "llama-cpp" | "nim") {
        labels.insert(
            "org.nemoclaw.inference.authentication".into(),
            "bearer-v1".into(),
        );
        if backend == "vllm" {
            labels.insert("org.nemoclaw.inference.routes".into(), "openai-v2".into());
        }
    }
    labels
}

#[cfg(test)]
mod tests;
