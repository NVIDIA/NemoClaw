// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Configuration(#[from] nemoclaw_runtime::config::ConfigError),
    #[error("{0}")]
    Observation(#[from] crate::ObservationError),
    #[error("{0}")]
    State(&'static str),
    #[error("{0}")]
    Bundle(&'static str),
    /// The deployment state directory or its lock can't be used; `cause` says
    /// why, such as the operating system's error.
    #[error("{action}: {cause}")]
    StateUnusable { action: &'static str, cause: String },
    /// Saved deployment state whose intent record has another format.
    #[error(
        "deployment state was written by a different NemoClaw release (intent record version {recorded}; this release reads {supported}); keep using the CLI bundle that created the deployment, or destroy it with that bundle and create a new deployment; state retained"
    )]
    StateFromOtherRelease { recorded: u64, supported: u32 },
    #[error("{0}")]
    Conflict(&'static str),
    #[error(
        "Docker model service '{service}' is preserved by updatePolicy: Preserve; replacing a running or incompletely observed container requires explicit updatePolicy: Recreate, which permits downtime if the replacement cannot start; resources retained"
    )]
    DockerModelUpdateRefused { service: String },
    /// A new image would replace sandboxes whose files and conversations
    /// aren't on mounted volumes, so the replacement would delete them, or
    /// whose replacement doesn't mount the same volumes, so it would start
    /// without them.
    #[error(
        "a new image replaces sandbox {}, deleting its files and conversations or starting it without them, because /sandbox/workspace or /sandbox/artifacts isn't on a mounted volume that the new sandbox mounts again; accept the loss explicitly to replace it; resources retained",
        sandboxes.join(", ")
    )]
    SandboxFilesNotKept { sandboxes: Vec<String> },
    #[error("gateway is incompatible with this configuration: {0}")]
    GatewayIncompatible(String),
    /// The gateway's Helm release exists without a binding. The atomic
    /// install removes a release that fails, so this is a release that an
    /// apply stopped at once while Helm installed it, or another owner's.
    /// NemoClaw can't tell them apart, so it leaves the release.
    #[error(
        "the gateway's Helm release {release} in namespace {namespace} exists, but the state does not record it, so NemoClaw leaves it; an apply stopped at once while Helm installed it can leave it; if it is this deployment's, remove it with `helm uninstall {release} --namespace {namespace}` and rerun; resources retained"
    )]
    UnboundRelease { release: String, namespace: String },
    /// A managed gateway's container is stopped, so the gateway can't serve
    /// the refresh of the objects it holds.
    #[error(
        "managed gateway container {name} is not running, so OpenTofu can't read the gateway's sandboxes and other objects; start it with `{start}`, then run the command again; resources retained"
    )]
    GatewayStopped { name: String, start: String },
    #[error(
        "sandbox unavailable: {phase}, reason {reason}, exit code {exit_code}{guidance}; resources retained",
        guidance = sandbox_startup_guidance(.reason)
    )]
    SandboxStartup {
        phase: &'static str,
        /// OpenShell's reason code, shaped like an identifier, or `unknown`.
        reason: String,
        exit_code: String,
    },
    #[error("OpenTofu {operation} failed: {diagnostic}")]
    Execution {
        operation: String,
        diagnostic: String,
        /// Data-source postconditions were the only reported apply failures.
        /// Absent for incomplete output or an ambiguous resource operation.
        postcondition_failures: Option<Vec<String>>,
        /// The addresses of the creates that OpenShell rejected before it
        /// created anything, when those rejections were the only reported
        /// apply failures. Absent for incomplete output or any other failure.
        uncreated: Option<Vec<String>>,
    },
    #[error("operation interrupted; retain state and reapply the same configuration")]
    Cancelled,
    #[error("managed service connection refused; inventory is unknown")]
    ServiceStarting,
    #[error("managed container is absent but owned persistent resources remain")]
    PartialRuntime,
    /// A managed service runtime stopped and recorded why.
    #[error("service runtime stopped: {0}")]
    ServiceStopped(String),
}

impl Error {
    pub fn into_observation(self) -> crate::ObservationError {
        match self {
            Self::Observation(error) => error,
            Self::SandboxStartup {
                phase,
                reason,
                exit_code,
            } => crate::ObservationError::SandboxStartup {
                phase,
                reason,
                exit_code: exit_code.parse().ok(),
            },
            _ => crate::ObservationError::Query,
        }
    }
}

impl From<nemoclaw_runtime::Error> for Error {
    fn from(error: nemoclaw_runtime::Error) -> Self {
        match error {
            nemoclaw_runtime::Error::Configuration(e) => Self::Configuration(e),
            nemoclaw_runtime::Error::Hardware(e) => {
                Self::Observation(crate::ObservationError::Hardware(e))
            }
            nemoclaw_runtime::Error::Metadata(e) => {
                Self::Observation(crate::ObservationError::Metadata(e))
            }
            nemoclaw_runtime::Error::State(e) => Self::State(e),
            nemoclaw_runtime::Error::Conflict(e) => Self::Conflict(e),
            nemoclaw_runtime::Error::Protection(diagnostic) => Self::Execution {
                operation: "memory protection".into(),
                diagnostic,
                postcondition_failures: None,
                uncreated: None,
            },
            nemoclaw_runtime::Error::Cancelled => Self::Cancelled,
            nemoclaw_runtime::Error::ServiceStarting => Self::ServiceStarting,
            error @ nemoclaw_runtime::Error::Exited(_) => Self::ServiceStopped(error.to_string()),
            nemoclaw_runtime::Error::Observation(e) => Self::Observation(match e {
                nemoclaw_runtime::ObservationError::Authentication => {
                    crate::ObservationError::Authentication
                }
                nemoclaw_runtime::ObservationError::Permission => {
                    crate::ObservationError::Permission
                }
                nemoclaw_runtime::ObservationError::Query => crate::ObservationError::Query,
                nemoclaw_runtime::ObservationError::Incomplete => {
                    crate::ObservationError::Incomplete
                }
                nemoclaw_runtime::ObservationError::Transport => crate::ObservationError::Transport,
            }),
        }
    }
}

/// Explain only recognized reason codes; gateway message text may contain secrets.
pub(crate) fn sandbox_startup_guidance(reason: &str) -> &'static str {
    match reason {
        "IdentityResolutionFailed" => {
            "; workload user or group could not be resolved in the pinned image; check policy.process.run_as_user and run_as_group"
        }
        "ControlSupervisorStartFailed" => {
            "; control supervisor could not start; check the sandbox policy and attached providers"
        }
        // OpenShell's own log shows why the process exited, for example an
        // image without the launch command its harness declares.
        _ => "; `openshell logs SANDBOX --source sandbox` shows why its process exited",
    }
}

#[cfg(test)]
mod sandbox_startup_tests {
    use super::*;

    #[test]
    fn an_unexplained_sandbox_exit_points_to_openshell_logs() {
        let message = Error::SandboxStartup {
            phase: "SANDBOX_PHASE_ERROR",
            reason: "unknown".into(),
            exit_code: "1".into(),
        }
        .to_string();
        assert!(
            message.contains("openshell logs SANDBOX --source sandbox"),
            "{message}"
        );
        // A recognized reason keeps its specific guidance.
        let identity = Error::SandboxStartup {
            phase: "SANDBOX_PHASE_ERROR",
            reason: "IdentityResolutionFailed".into(),
            exit_code: "1".into(),
        }
        .to_string();
        assert!(identity.contains("run_as_user"), "{identity}");
    }
}
