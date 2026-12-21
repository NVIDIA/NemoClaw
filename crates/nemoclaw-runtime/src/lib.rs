// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/// Increment when the serialized runtime contract changes incompatibly.
pub const SPEC_VERSION: &str = "v1";
pub mod config;
mod error;
pub use error::Error;
pub mod files;
pub mod hardware;
pub mod llama_cpp;
pub mod nim;
pub mod ollama;
pub mod schema;
pub mod snapshot;
pub mod vllm;
pub use tokio_util::sync::CancellationToken;
#[cfg(all(test, feature = "execution", target_os = "linux"))]
#[path = "../../test-support/executable.rs"]
mod executable;
#[cfg(all(feature = "execution", target_os = "linux"))]
mod execution;
#[cfg(test)]
#[path = "../../test-support/http.rs"]
mod http_fixture;
#[cfg(any(test, all(feature = "execution", target_os = "linux")))]
mod readiness;
#[cfg(all(feature = "execution", target_os = "linux"))]
pub use execution::run;

/// The launch environment variable holding a user-supplied API key for an
/// authenticated server. When set, the runtime uses it instead of generating one.
pub const INFERENCE_KEY_ENV: &str = "NEMOCLAW_INFERENCE_KEY";
/// The most of a service process's output that [`Error::Exited`] carries. An
/// SDK error holds at most 16 KiB of a command's OpenTofu diagnostics and only
/// counts those that don't fit, so several failed services' errors must fit.
pub const EXITED_OUTPUT_LIMIT: usize = 4 << 10;
#[derive(
    Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, schemars::JsonSchema,
)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RuntimeSpec {
    Vllm(Box<vllm::Service>),
    LlamaCpp(Box<llama_cpp::LlamaCppService>),
    Nim(Box<nim::NimService>),
    Ollama(Box<ollama::ManagedOllama>),
}
impl RuntimeSpec {
    pub fn decode(text: &str) -> Result<Self, Error> {
        let value: serde_json::Value = serde_json::from_str(text).map_err(|_| {
            Error::State("invalid pinned runtime specification: expected JSON for runtime spec v1")
        })?;
        schema::validate_value(&value)?;
        let spec: Self = serde_json::from_value(value).map_err(|_| {
            Error::State(
                "invalid pinned runtime specification: unsupported structure for runtime spec v1",
            )
        })?;
        match &spec {
            Self::Vllm(s) => s.validate()?,
            Self::LlamaCpp(s) => s.validate()?,
            Self::Nim(s) => s.validate()?,
            Self::Ollama(s) => s.validate()?,
        };
        Ok(spec)
    }
}
fn require(condition: bool, message: &'static str) -> Result<(), config::ConfigError> {
    if condition {
        Ok(())
    } else {
        Err(config::ConfigError::new(message))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ObservationError {
    #[error("observation authentication failed")]
    Authentication,
    #[error("observation permission denied")]
    Permission,
    #[error("observation query failed")]
    Query,
    #[error("observation is incomplete")]
    Incomplete,
    #[error("observation transport failed")]
    Transport,
}
#[cfg(all(test, feature = "execution", target_os = "linux"))]
fn fixture() -> vllm::Service {
    let mut value: serde_json::Value =
        serde_saphyr::from_str(include_str!("../tests/fixtures/vllm.yaml")).unwrap();
    value.as_object_mut().unwrap().remove("kind");
    let mut service: vllm::Service = serde_json::from_value(value).unwrap();
    service.defaults();
    service.validate().unwrap();
    service
}
