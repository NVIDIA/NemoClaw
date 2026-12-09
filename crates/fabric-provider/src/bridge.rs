// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Fabric's sandbox bridge, `fabric-agent-ctl`: one JSON envelope per command
//! run in a Fabric sandbox through OpenShell, to start, invoke, and stop the
//! sandbox's one agent runtime, and to check whether it still runs.
use async_trait::async_trait;
use nemoclaw_backend::{Error, ObservationError, Row};
use openshell_provider::{self as openshell, OpenShell, SandboxPhase};
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;

/// Fabric's limit on one request to `fabric-agent-ctl`.
const REQUEST_LIMIT: usize = 512 * 1024;
/// Longer than `fabric-agent-ctl`'s own 320-second transport deadline.
const OPERATION_SECONDS: u32 = 330;
/// How long a new sandbox has to become ready and serve its bridge.
const START_DEADLINE: Duration = Duration::from_secs(120);

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Response {
    pub operation: String,
    pub status: String,
    // Required in every envelope; NemoClaw does not act on it.
    #[serde(rename = "changed")]
    pub _changed: Option<bool>,
    pub result: Option<Value>,
    pub error: Option<Failure>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Failure {
    pub code: String,
    pub stage: String,
    pub message: String,
    pub effects: String,
}

fn invalid() -> Error {
    Error::Conflict("invalid Fabric response; outcome unconfirmed; resources retained")
}

impl Response {
    pub(crate) fn decode(operation: &str, exit: i32, bytes: &[u8]) -> Result<Self, Error> {
        if bytes.len() > openshell::RESPONSE_LIMIT || !bytes.ends_with(b"\n") {
            return Err(invalid());
        }
        // Deserialize the envelope directly so repeated fields cannot replace
        // an earlier failed status or error during a Value round trip.
        let response: Self = serde_json::from_slice(bytes).map_err(|_| invalid())?;
        let value: Value = serde_json::from_slice(bytes).map_err(|_| invalid())?;
        if ["operation", "status", "changed", "result", "error"]
            .iter()
            .any(|key| value.get(key).is_none())
            || !(value["result"].is_null() || value["result"].is_object())
            || response.operation != operation
        {
            return Err(invalid());
        }
        match (exit, response.status.as_str(), &response.error) {
            (0, "succeeded", None) => Ok(response),
            (1, "failed" | "unsupported", Some(error))
                if !error.code.is_empty()
                    && !error.stage.is_empty()
                    && !error.message.is_empty()
                    && matches!(error.effects.as_str(), "none" | "applied" | "unknown") =>
            {
                Ok(response)
            }
            _ => Err(invalid()),
        }
    }

    fn error(&self) -> Option<&Failure> {
        self.error.as_ref()
    }
}

pub(crate) fn value<'a>(row: &'a Row, key: &str) -> &'a str {
    row.get(key).map(String::as_str).unwrap_or("")
}

/// Run one `fabric-agent-ctl` command in the sandbox `binding` names.
async fn run(
    client: &OpenShell,
    binding: &Row,
    arguments: &[&str],
    stdin: Vec<u8>,
) -> Result<Response, Error> {
    // The agent and runtime binding must be the ones the sandbox launch
    // records; the gateway checks that launch against the live sandbox.
    let recorded = crate::configuration::fabric_binding(binding.clone())?;
    if ["agent_name", "runtime_json"]
        .iter()
        .any(|field| recorded.get(*field) != binding.get(*field))
    {
        return Err(ObservationError::BindingMismatch.into());
    }
    let runtime =
        nemoclaw_openshell::runtime::RuntimeBinding::from_json(value(binding, "runtime_json"))?;
    let (exit, output) = client
        .exec_input(
            binding,
            runtime.command(arguments[0], &arguments[1..]),
            runtime.environment(),
            OPERATION_SECONDS,
            stdin,
        )
        .await?;
    Response::decode(arguments[0], exit, &output)
}

/// Send one JSON value on stdin in the same exec as the command, so no file is
/// staged in the sandbox and no cleanup can leave the outcome unknown.
async fn run_input(
    client: &OpenShell,
    binding: &Row,
    arguments: &[&str],
    data: &Value,
) -> Result<Response, Error> {
    let payload = serde_json::to_vec(data).map_err(|_| invalid())?;
    if payload.len() > REQUEST_LIMIT {
        return Err(Error::Conflict("Fabric input exceeds the request limit"));
    }
    run(client, binding, arguments, payload).await
}

/// A failed operation as a public diagnostic built from Fabric's fixed codes,
/// naming the private file that keeps Fabric's own message about it.
fn failure(binding: &Row, response: &Response) -> Error {
    let Some(error) = response.error() else {
        return invalid();
    };
    // Fabric refuses another start in a sandbox after one whose outcome it
    // doesn't know, since that start may have left a runtime nothing can
    // address. Older runtime servers start one runtime per sandbox and refuse
    // a second as `runtime_exists`.
    let refused_start = match error.code.as_str() {
        "start_uncertain" => Some(
            "an earlier agent start in this sandbox has an unknown outcome, perhaps \
             because its reply was lost; replace the sandbox and apply again",
        ),
        "runtime_exists" => Some(
            "this sandbox already started its agent runtime, perhaps when an earlier \
             reply was lost; replace the sandbox and apply again",
        ),
        _ => None,
    };
    if let Some(message) = refused_start {
        return ObservationError::Backend(message).into();
    }
    crate::configuration::configuration_failure(
        &response.operation,
        &error.stage,
        &error.code,
        &error.effects,
        save_message(binding, &response.operation, error),
    )
    .into()
}

/// Keep Fabric's own message about a failed operation in the directory the
/// SDK names in the deployment's private state, as `fabric-SANDBOX.OPERATION.json`, and
/// return its path. The message can repeat what the harness printed,
/// including secrets NemoClaw can't recognize to redact, so diagnostics name
/// the file instead. A later failure of the same operation replaces it; a
/// failed stop cannot overwrite a failed start. Without
/// the directory, or if writing fails, the diagnostic names no file.
fn save_message(binding: &Row, operation: &str, error: &Failure) -> Option<Box<str>> {
    let directory = std::path::PathBuf::from(std::env::var_os(nemoclaw_backend::DIAGNOSTICS_ENV)?);
    save_message_at(&directory, binding, operation, error)
}

fn save_message_at(
    directory: &std::path::Path,
    binding: &Row,
    operation: &str,
    error: &Failure,
) -> Option<Box<str>> {
    let sandbox = value(binding, "name");
    if !matches!(operation, "start" | "stop" | "invoke" | "check")
        || sandbox.is_empty()
        || !sandbox
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(directory).ok()?;
    // Dots are forbidden in sandbox names, so legacy writers cannot use
    // this namespace, even for a sandbox ending in an operation name.
    let path = directory.join(format!("fabric-{sandbox}.{operation}.json"));
    let mut options = std::fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let saved = serde_json::json!({
        "operation": operation,
        "stage": error.stage,
        "code": error.code,
        "effects": error.effects,
        "message": error.message,
    });
    let mut file = options.open(&path).ok()?;
    std::io::Write::write_all(&mut file, saved.to_string().as_bytes()).ok()?;
    Some(path.to_string_lossy().into())
}

#[cfg(test)]
mod diagnostic_tests {
    use super::*;

    #[test]
    fn legacy_and_current_writers_cannot_replace_each_others_records() {
        let directory = tempfile::tempdir().unwrap();
        let legacy = directory.path().join("fabric-worker-start.json");
        std::fs::write(&legacy, "legacy worker-start failure").unwrap();
        let binding = Row::from([("name".into(), "worker".into())]);
        let error = Failure {
            stage: "start".into(),
            code: "start_failed".into(),
            effects: "unknown".into(),
            message: "current worker failure".into(),
        };
        let current = save_message_at(directory.path(), &binding, "start", &error).unwrap();
        assert_eq!(
            std::fs::read_to_string(&legacy).unwrap(),
            "legacy worker-start failure"
        );
        std::fs::write(&legacy, "later legacy failure").unwrap();
        let saved: Value =
            serde_json::from_slice(&std::fs::read(current.as_ref()).unwrap()).unwrap();
        assert_eq!(saved["message"], "current worker failure");
    }

    #[test]
    fn a_stop_failure_does_not_replace_the_private_start_failure() {
        let directory = tempfile::tempdir().unwrap();
        let binding = Row::from([("name".into(), "assistant".into())]);
        let error = |operation: &str| Failure {
            stage: operation.into(),
            code: format!("{operation}_failed"),
            effects: "unknown".into(),
            message: format!("PRIVATE_{operation}"),
        };
        let start = save_message_at(directory.path(), &binding, "start", &error("start")).unwrap();
        let stop = save_message_at(directory.path(), &binding, "stop", &error("stop")).unwrap();
        let saved: Value = serde_json::from_slice(&std::fs::read(start.as_ref()).unwrap()).unwrap();
        assert_eq!(saved["operation"], "start");
        assert_eq!(saved["message"], "PRIVATE_start");
        assert_ne!(start, stop);
    }
}

/// The operations NemoClaw runs through a Fabric sandbox's bridge.
#[async_trait]
pub trait AgentBridge {
    /// Start the sandbox's one runtime once the sandbox serves its bridge, and
    /// return the runtime's ID.
    async fn start_agent(&self, binding: &Row, config: &Value) -> Result<String, Error>;
    /// Send one explicit request. An ambiguous outcome is never retried.
    async fn invoke_agent(
        &self,
        binding: &Row,
        runtime_id: &str,
        input: &Value,
    ) -> Result<Value, Error>;
    /// Stop the runtime. One that is already gone, a bridge that no longer
    /// answers, or a sandbox that has exited, which took its runtime with it,
    /// counts as stopped.
    async fn stop_agent(&self, binding: &Row, runtime_id: &str) -> Result<(), Error>;
    /// Whether the runtime still runs, by Fabric's check. A runtime Fabric no
    /// longer has, one that fails its check, and one whose sandbox no longer
    /// serves its bridge or is not ready do not. An adapter without health
    /// checks, or a probe that could not finish, is no evidence against it.
    async fn agent_running(&self, binding: &Row, runtime_id: &str) -> Result<bool, Error>;
}

#[async_trait]
impl AgentBridge for OpenShell {
    async fn start_agent(&self, binding: &Row, config: &Value) -> Result<String, Error> {
        let name = value(binding, "agent_name");
        let arguments = ["start", "--agent", name, "--config", "-"];
        tokio::time::timeout(START_DEADLINE, async {
            loop {
                if self.sandbox_phase(binding, true).await? == SandboxPhase::Ready {
                    let response = run_input(self, binding, &arguments, config).await?;
                    if response.status == "succeeded" {
                        return response
                            .result
                            .as_ref()
                            .and_then(|result| result["runtime_id"].as_str())
                            .filter(|id| !id.is_empty())
                            .map(str::to_owned)
                            .ok_or_else(invalid);
                    }
                    // Until `serve` listens, nothing has started; ask again.
                    if !response.error().is_some_and(|error| {
                        error.code == "host_unavailable" && error.effects == "none"
                    }) {
                        return Err(failure(binding, &response));
                    }
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        })
        .await
        .map_err(|_| Error::Conflict("Fabric sandbox startup timed out; resources retained"))?
    }

    async fn invoke_agent(
        &self,
        binding: &Row,
        runtime_id: &str,
        input: &Value,
    ) -> Result<Value, Error> {
        let name = value(binding, "agent_name");
        let arguments = [
            "invoke",
            "--agent",
            name,
            "--runtime-id",
            runtime_id,
            "--input",
            "-",
        ];
        let response = run_input(self, binding, &arguments, input).await?;
        if response.status != "succeeded" {
            return Err(failure(binding, &response));
        }
        response.result.ok_or_else(invalid)
    }

    async fn stop_agent(&self, binding: &Row, runtime_id: &str) -> Result<(), Error> {
        match self.sandbox_phase(binding, false).await {
            Err(Error::SandboxStartup { .. }) => return Ok(()),
            Err(error) => return Err(error),
            Ok(_) => {}
        }
        let name = value(binding, "agent_name");
        let arguments = ["stop", "--agent", name, "--runtime-id", runtime_id];
        let response = run(self, binding, &arguments, Vec::new()).await?;
        match response.error() {
            None => Ok(()),
            Some(error)
                if matches!(
                    error.code.as_str(),
                    "runtime_unavailable" | "host_unavailable"
                ) =>
            {
                Ok(())
            }
            Some(_) => Err(failure(binding, &response)),
        }
    }

    async fn agent_running(&self, binding: &Row, runtime_id: &str) -> Result<bool, Error> {
        match self.sandbox_phase(binding, false).await {
            Ok(SandboxPhase::Ready) => {}
            Ok(SandboxPhase::Pending) | Err(Error::SandboxStartup { .. }) => return Ok(false),
            Err(error) => return Err(error),
        }
        let name = value(binding, "agent_name");
        let arguments = ["check", "--agent", name, "--runtime-id", runtime_id];
        let response = run(self, binding, &arguments, Vec::new()).await?;
        let outcome = response
            .result
            .as_ref()
            .and_then(|report| report["outcome"].as_str());
        match (response.error(), outcome) {
            (None, _) => Ok(true),
            (Some(error), _)
                if matches!(
                    error.code.as_str(),
                    "runtime_unavailable" | "host_unavailable"
                ) =>
            {
                Ok(false)
            }
            (Some(_), Some("failed")) => Ok(false),
            (Some(_), Some("unsupported" | "unknown")) => Ok(true),
            (Some(_), _) => Err(failure(binding, &response)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Response;

    fn decode(operation: &str, exit: i32, text: &str) -> bool {
        Response::decode(operation, exit, format!("{text}\n").as_bytes()).is_ok()
    }

    #[test]
    fn envelopes_must_match_the_operation_and_exit_status() {
        let started = r#"{"operation":"start","status":"succeeded","changed":true,"result":{"runtime_id":"r"},"error":null}"#;
        assert!(decode("start", 0, started));
        assert!(!decode("stop", 0, started), "another operation's reply");
        assert!(!decode("start", 1, started), "success with a failing exit");
        let stopped = r#"{"operation":"stop","status":"succeeded","changed":true,"result":null,"error":null}"#;
        assert!(decode("stop", 0, stopped));
        let failed = r#"{"operation":"start","status":"failed","changed":null,"result":null,"error":{"code":"start_failed","stage":"start","message":"m","effects":"unknown"}}"#;
        assert!(decode("start", 1, failed));
        assert!(
            !decode("start", 0, failed),
            "failure with a succeeding exit"
        );
        let effects = failed.replace("unknown", "maybe");
        assert!(!decode("start", 1, &effects), "unknown effects value");
        assert!(
            !decode("start", 0, r#"{"operation":"start"}"#),
            "missing fields"
        );
        assert!(
            Response::decode("start", 0, started.as_bytes()).is_err(),
            "no trailing newline"
        );
    }
}
