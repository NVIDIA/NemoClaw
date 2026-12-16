// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Bindings, observations, and the safe diagnostic categories backends report.

use regex::Regex;
use std::{fmt, sync::LazyLock};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Binding {
    owner: String,
    generation: String,
    id: String,
}

impl Binding {
    /// Construct a complete binding from non-secret backend identifiers.
    pub fn new(owner: &str, generation: &str, id: &str) -> Result<Self, ObservationError> {
        if [owner, generation, id].iter().any(|part| part.is_empty()) {
            return Err(ObservationError::Incomplete);
        }
        Ok(Self {
            owner: owner.into(),
            generation: generation.into(),
            id: id.into(),
        })
    }

    pub fn owner(&self) -> &str {
        &self.owner
    }
    pub fn generation(&self) -> &str {
        &self.generation
    }
    pub fn id(&self) -> &str {
        &self.id
    }
}

/// Complete, non-secret observed configuration and its durable binding.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bound<T> {
    pub binding: Binding,
    pub configuration: T,
}

/// A successful observation. Backend adapters must verify response completeness
/// before constructing `Present`. Only authoritative object absence permits
/// `Absent`; an empty, partial, or failed query is not absence.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Observation<T> {
    Present(Bound<T>),
    Absent,
}

/// Diagnostic categories and explicitly bounded, redacted backend rejections.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ObservationError {
    Authentication,
    Permission,
    Transport,
    Query,
    Extension,
    Incomplete,
    BindingMismatch,
    /// A binding mismatch whose detail names the object and what changed.
    /// The detail holds only names and UIDs, never secret values.
    BindingChanged(Box<str>),
    /// The kubeconfig has no context with the configured name. Holds only
    /// that name, never the kubeconfig's contents.
    MissingContext(Box<str>),
    /// No client for the engine at this validated endpoint, which holds no
    /// password, query, or options.
    EngineUnavailable {
        endpoint: Box<str>,
        /// Why, or `None` when the client can't find a local socket, which
        /// doesn't tell a wrong path or missing access from a stopped engine.
        cause: Option<&'static str>,
    },
    /// An invalid setting, whose error never quotes the value.
    Configuration(nemoclaw_runtime::config::ConfigError),
    /// A fixed, non-secret diagnostic from an owning backend.
    Backend(&'static str),
    Rejected {
        operation: &'static str,
        code: &'static str,
        detail: Box<str>,
    },
    Hardware(nemoclaw_runtime::hardware::HardwareDiagnostic),
    Metadata(nemoclaw_runtime::snapshot::MetadataDiagnostic),
    FabricConfiguration {
        stage: &'static str,
        code: &'static str,
        runtime_state: &'static str,
        /// The private file that keeps Fabric's own message, when one was saved.
        message_file: Option<Box<str>>,
    },
    SandboxConfigurationRejected {
        reason: &'static str,
    },
    SandboxStartup {
        phase: &'static str,
        reason: String,
        exit_code: Option<i32>,
    },
}

impl fmt::Display for ObservationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Rejected {
                operation,
                code,
                detail,
            } => write!(f, "OpenShell {operation} rejected ({code}): {detail}"),
            Self::SandboxConfigurationRejected { reason } => write!(
                f,
                "OpenShell configuration rejected: {reason}; resources retained"
            ),
            Self::SandboxStartup {
                phase,
                reason,
                exit_code,
            } => write!(
                f,
                "sandbox unavailable: {phase}, reason {reason}, exit code {}{}; resources retained",
                exit_code.map_or_else(|| "unknown".into(), |code| code.to_string()),
                crate::error::sandbox_startup_guidance(reason)
            ),
            Self::FabricConfiguration {
                stage,
                code,
                runtime_state,
                message_file,
            } => {
                write!(
                    f,
                    "Fabric runtime operation failed at {stage} ({code}); agent runtime is {runtime_state}"
                )?;
                if let Some(path) = message_file {
                    write!(f, "; Fabric's message is in {path}")?;
                }
                f.write_str("; resources retained")
            }
            Self::Hardware(diagnostic) => diagnostic.fmt(f),
            Self::Metadata(diagnostic) => diagnostic.fmt(f),
            Self::Backend(message) => f.write_str(message),
            Self::Authentication => f.write_str("observation authentication failed"),
            Self::Permission => f.write_str("observation permission denied"),
            Self::Transport => f.write_str("observation transport failed"),
            Self::Query => f.write_str("observation query failed"),
            Self::Extension => f.write_str("observation extension failed"),
            Self::Incomplete => f.write_str("observation is incomplete"),
            Self::BindingMismatch => {
                f.write_str("observed ownership, generation, or durable identity changed")
            }
            Self::BindingChanged(detail) => write!(
                f,
                "observed ownership, generation, or durable identity changed: {detail}"
            ),
            Self::MissingContext(context) => {
                write!(f, "the kubeconfig has no context named {context}")
            }
            // A Unix socket path may hold line breaks; escape them so the
            // endpoint can't pass for guidance on a line of its own.
            Self::EngineUnavailable { endpoint, cause } => {
                write!(f, "Cannot connect to engine {}", endpoint.escape_debug())?;
                match cause {
                    Some(cause) => write!(f, ": {cause}"),
                    None => f.write_str(
                        ". Check the socket path and your access. If Docker or Podman is stopped, start it and retry.",
                    ),
                }
            }
            Self::Configuration(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for ObservationError {}

static BEARER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]+").expect("constant diagnostic bearer pattern")
});
static CREDENTIALS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)["']?(?:authorization|api[_-]?key|token|password|secret)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}]+)"#)
        .expect("constant diagnostic credential pattern")
});
static TOKENS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[A-Za-z0-9_+/=-]{32,}").expect("constant diagnostic token pattern")
});

/// The summary of the OpenTofu error a provider reports for a create that
/// left nothing behind; the SDK reads it to drop the pending creation.
pub const CREATED_NOTHING_SUMMARY: &str = "Create rejected; nothing created";

impl ObservationError {
    /// Bound backend diagnostics and remove credentials before they enter public errors.
    pub fn sanitized_detail(detail: &str) -> Box<str> {
        let printable: String = detail
            .chars()
            .map(|character| {
                if character.is_ascii_graphic() || character == ' ' {
                    character
                } else {
                    ' '
                }
            })
            .collect();
        // Redact Bearer first: a key/value match alone would consume only the scheme.
        let hidden = BEARER.replace_all(&printable, "[REDACTED]");
        let hidden = CREDENTIALS.replace_all(&hidden, "[REDACTED]");
        let hidden = TOKENS.replace_all(&hidden, "[REDACTED]");
        let mut result = hidden.split_whitespace().collect::<Vec<_>>().join(" ");
        if result.len() > 1024 {
            result.truncate(1021);
            result.push_str("...");
        }
        result.into_boxed_str()
    }
}

/// Validate an observation against retained state without consuming that state.
///
/// `Ok(None)` alone authorizes retiring the binding. Errors must stop planning;
/// callers retain prior state. Configuration changes remain visible as drift.
pub fn refresh<T>(
    prior: &Bound<T>,
    observation: Result<Observation<T>, ObservationError>,
) -> Result<Option<Bound<T>>, ObservationError> {
    match observation? {
        Observation::Absent => Ok(None),
        Observation::Present(observed) => {
            if observed.binding != prior.binding {
                return Err(ObservationError::BindingMismatch);
            }
            Ok(Some(observed))
        }
    }
}

/// Whether a discovery read found what it looked for. `Unknown` is a failed
/// read, never absence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObservationStatus {
    Available,
    Unavailable,
    Unknown,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unavailable_engine_keeps_line_breaks_in_its_endpoint_out_of_the_diagnostic() {
        let message = ObservationError::EngineUnavailable {
            endpoint: "unix:///run/a\nstart nothing\r.sock".into(),
            cause: None,
        }
        .to_string();
        assert!(!message.contains(['\n', '\r']), "{message}");
        assert!(message.contains("unix:///run/a"), "{message}");
    }
}
