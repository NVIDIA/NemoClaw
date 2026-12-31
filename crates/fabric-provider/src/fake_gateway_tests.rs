// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The agent's Fabric bridge client and backend against the fake OpenShell
//! gateway, without OpenTofu. Sandboxes come from the openshell provider's
//! contract fixtures.

use crate::{AgentBackend, AgentBridge as _};
use nemoclaw_backend::{Backend, EnvironmentSecrets, ObservationError, Row};
use nemoclaw_test_fixtures::openshell::{Fixture, contract_rows};
use openshell_core::proto;
use openshell_provider::{GENERATION, OWNER, OpenShell};
use std::sync::Arc;

fn client(fixture: &Fixture) -> OpenShell {
    let connection = nemoclaw_openshell::Connection {
        endpoint: fixture.endpoint.clone(),
        credential_env: None,
        tls: None,
    };
    OpenShell::connect(&connection, Arc::new(EnvironmentSecrets)).unwrap()
}

/// The bound sandbox row after creating the fixture's OpenShell resources.
async fn create_sandbox(client: &OpenShell, name: &str) -> Row {
    let mut sandbox = None;
    for (kind, row) in contract_rows(name) {
        let result = client.ensure(kind, &row).await;
        assert!(result.error().is_none(), "{kind}: {:?}", result.error());
        if kind == "sandbox" {
            sandbox = result.into_parts().0;
        }
    }
    sandbox.unwrap()
}

fn key(row: &Row) -> String {
    format!("{}/{}", row["workspace"], row["name"])
}

fn config() -> serde_json::Value {
    serde_json::json!({
        "schema_version": "fabric.agent/v1alpha1",
        "runtime": {},
        "metadata": {"name": "main"},
        "harness": {"adapter_id": "nvidia.fabric.openclaw"},
        "models": {"default": {"provider": "openai", "model": "fixture-model"}},
    })
}

/// The agent row configuring `sandbox`'s runtime.
fn desired(sandbox: &Row) -> Row {
    desired_with(sandbox, &config())
}

/// The agent row configuring `sandbox`'s runtime with `config`.
fn desired_with(sandbox: &Row, config: &serde_json::Value) -> Row {
    let mut desired = nemoclaw_fabric::agent::decompose(config);
    desired.extend(
        [
            ("workspace", sandbox["workspace"].as_str()),
            ("sandbox", sandbox["name"].as_str()),
            ("owner", sandbox["owner"].as_str()),
            ("generation", sandbox["generation"].as_str()),
            ("sandbox_id", sandbox["id"].as_str()),
        ]
        .map(|(key, value)| (key.to_owned(), value.to_owned())),
    );
    desired
}

/// `agent` as refresh records it, with whether its runtime runs.
fn observed(agent: &Row, running: bool) -> Row {
    let mut row = agent.clone();
    row.insert("running".into(), running.to_string());
    row
}

/// `prior` as planning updates it once refresh found its runtime not running:
/// the next runtime's ID and whether it runs are unknown.
fn replanned(prior: &Row) -> Row {
    let mut planned = prior.clone();
    for field in ["runtime_id", "running"] {
        planned.insert(field.into(), String::new());
    }
    planned
}

fn operations(fixture: &Fixture, operation: &str) -> usize {
    fixture
        .state
        .lock()
        .unwrap()
        .exec_calls
        .iter()
        .filter(|command| command.get(1).is_some_and(|arg| arg == operation))
        .count()
}

#[tokio::test]
async fn an_agent_starts_once_its_bridge_serves_and_stops_when_removed() {
    let fixture = Fixture::start().await;
    let client = client(&fixture);
    let sandbox = create_sandbox(&client, "fabric-openclaw").await;
    let desired = desired(&sandbox);
    // Until `fabric-agent-ctl serve` listens, start is asked again.
    fixture.state.lock().unwrap().host_unavailable_starts = 2;
    let fabric = AgentBackend(client.clone());
    let started = fabric.ensure("agent", &desired).await;
    assert!(started.error().is_none(), "{:?}", started.error());
    let agent = started.into_parts().0.unwrap();
    let runtime_id = format!("fixture-runtime-{}", sandbox["id"]);
    assert_eq!(agent["runtime_id"], runtime_id);
    assert_eq!(operations(&fixture, "start"), 3);
    {
        let state = fixture.state.lock().unwrap();
        let command = state.exec_calls.last().unwrap();
        assert_eq!(
            command,
            &[
                "/opt/fabric/bin/fabric-agent-ctl",
                "start",
                "--agent",
                "main",
                "--config",
                "-"
            ]
        );
        let sent: serde_json::Value =
            serde_json::from_slice(state.exec_stdin.last().unwrap()).unwrap();
        assert_eq!(sent["metadata"]["name"], "main");
    }

    let parent = crate::configuration::fabric_binding(sandbox.clone()).unwrap();
    let reply = client
        .invoke_agent(&parent, &runtime_id, &serde_json::json!("hello"))
        .await
        .unwrap();
    assert_eq!(reply["output"]["message"], "hello");

    // Fabric starts another runtime in the same sandbox when asked.
    let again = fabric.ensure("agent", &desired).await;
    assert!(again.error().is_none(), "{:?}", again.error());
    let second = again.into_parts().0.unwrap();
    assert_eq!(second["runtime_id"], format!("{runtime_id}-1"));

    // After a start whose effects are unknown, Fabric refuses another one,
    // and the error says to replace the sandbox.
    fixture.state.lock().unwrap().configuration_error = Some(serde_json::json!({
        "error": {"stage": "start", "code": "start_failed", "message": "harness exited"}
    }));
    assert!(fabric.ensure("agent", &desired).await.error().is_some());
    fixture.state.lock().unwrap().configuration_error = None;
    let refused = fabric.ensure("agent", &desired).await;
    let message = refused.error().unwrap().to_string();
    assert!(message.contains("replace the sandbox"), "{message}");
    // Older runtime servers refuse the same start as `runtime_exists`.
    self::reply(
        &fixture,
        Some(r#"{"operation":"start","status":"failed","changed":false,"result":null,"error":{"code":"runtime_exists","stage":"start","message":"m","effects":"none"}}"#.into()),
    );
    let message = fabric
        .ensure("agent", &desired)
        .await
        .error()
        .unwrap()
        .to_string();
    assert!(message.contains("replace the sandbox"), "{message}");
    self::reply(&fixture, None);

    fabric.remove("agent", &agent, false).await.unwrap();
    assert_eq!(operations(&fixture, "stop"), 1);
    assert!(
        fixture
            .state
            .lock()
            .unwrap()
            .fabric_stopped
            .contains(&sandbox["id"])
    );
    // A runtime that is already stopped counts as stopped.
    fabric.remove("agent", &agent, false).await.unwrap();
}

/// Answer the next bridge command with `envelope`, as a failed command does;
/// none restores the fake bridge.
fn reply(fixture: &Fixture, envelope: Option<String>) {
    let mut state = fixture.state.lock().unwrap();
    state.exec_exit = i32::from(envelope.is_some());
    state.exec_response = envelope.map(|envelope| format!("{envelope}\n").into_bytes());
}

#[tokio::test]
async fn reading_an_agent_finds_a_runtime_that_no_longer_runs() {
    let fixture = Fixture::start().await;
    let client = client(&fixture);
    let sandbox = create_sandbox(&client, "fabric-openclaw").await;
    let fabric = AgentBackend(client.clone());
    let started = fabric.ensure("agent", &desired(&sandbox)).await;
    assert!(started.error().is_none(), "{:?}", started.error());
    let agent = started.into_parts().0.unwrap();
    assert_eq!(agent["running"], "true");

    for (reason, running) in [
        (None, true),
        // An adapter without health checks, or a probe that could not
        // finish, is no evidence that the runtime stopped.
        (Some("unsupported_adapter"), true),
        (Some("probe_timeout"), true),
        // Fabric no longer has the runtime, or its adapter finds it unhealthy.
        (Some("runtime_unavailable"), false),
        (Some("harness_exited"), false),
    ] {
        fixture.state.lock().unwrap().fabric_check_reason = reason.map(str::to_owned);
        assert_eq!(
            fabric.read("agent", &agent, false).await.unwrap(),
            Some(observed(&agent, running)),
            "{reason:?}"
        );
    }
    fixture.state.lock().unwrap().fabric_check_reason = None;
    // Reading only checks: nothing starts, stops, or answers a request.
    assert_eq!(operations(&fixture, "check"), 5);
    assert_eq!(operations(&fixture, "start"), 1);
    assert_eq!(
        operations(&fixture, "stop") + operations(&fixture, "invoke"),
        0
    );

    // A bridge that no longer answers has no runtime; a check Fabric refuses
    // is an error.
    let failed = |code: &str, stage: &str| {
        Some(format!(
            r#"{{"operation":"check","status":"failed","changed":false,"result":null,"error":{{"code":"{code}","stage":"{stage}","message":"m","effects":"none"}}}}"#
        ))
    };
    reply(&fixture, failed("host_unavailable", "transport"));
    assert_eq!(
        fabric.read("agent", &agent, false).await.unwrap(),
        Some(observed(&agent, false))
    );
    reply(&fixture, failed("wrong_agent", "check"));
    assert!(fabric.read("agent", &agent, false).await.is_err());
    reply(&fixture, None);

    // Removing the agent reads only its sandbox.
    let checks = operations(&fixture, "check");
    assert_eq!(
        fabric.read("agent", &agent, true).await.unwrap(),
        Some(agent.clone())
    );
    // A sandbox that exited took its runtime with it.
    fixture
        .state
        .lock()
        .unwrap()
        .sandboxes
        .get_mut(&key(&sandbox))
        .unwrap()
        .status
        .as_mut()
        .unwrap()
        .phase = proto::SandboxPhase::Error as i32;
    assert_eq!(
        fabric.read("agent", &agent, false).await.unwrap(),
        Some(observed(&agent, false))
    );
    assert_eq!(operations(&fixture, "check"), checks);
}

#[tokio::test]
async fn an_agent_is_absent_only_when_its_sandbox_is_confirmed_absent() {
    let fixture = Fixture::start().await;
    let client = client(&fixture);
    let sandbox = create_sandbox(&client, "fabric-openclaw").await;
    let fabric = AgentBackend(client.clone());
    let started = fabric.ensure("agent", &desired(&sandbox)).await;
    let agent = started.into_parts().0.unwrap();
    let key = key(&sandbox);

    // A read that fails is no evidence that the sandbox is gone.
    for (code, expected) in [
        (
            tonic::Code::Unauthenticated,
            ObservationError::Authentication,
        ),
        (tonic::Code::PermissionDenied, ObservationError::Permission),
        (tonic::Code::Unavailable, ObservationError::Transport),
    ] {
        fixture.state.lock().unwrap().fail_read = Some(("sandbox", code));
        assert_eq!(
            fabric.read("agent", &agent, false).await.unwrap_err(),
            expected
        );
    }
    fixture.state.lock().unwrap().fail_read = None;

    let removed = fixture
        .state
        .lock()
        .unwrap()
        .sandboxes
        .remove(&key)
        .unwrap();
    assert_eq!(fabric.read("agent", &agent, false).await.unwrap(), None);
    // An agent still needs its sandbox to be planned or started.
    assert!(
        fabric
            .plan("agent", &desired(&sandbox), None)
            .await
            .is_err()
    );
    let refused = fabric.ensure("agent", &desired(&sandbox)).await;
    assert_eq!(refused.error(), Some(ObservationError::BindingMismatch));
    assert_eq!(operations(&fixture, "start"), 1);

    // Another sandbox under the same name is not the agent's.
    let mut other = removed;
    other.metadata.as_mut().unwrap().id = "other".into();
    fixture.state.lock().unwrap().sandboxes.insert(key, other);
    assert_eq!(
        fabric.read("agent", &agent, false).await.unwrap_err(),
        ObservationError::BindingMismatch
    );
}

#[tokio::test]
async fn an_agent_whose_runtime_stopped_starts_again_in_its_sandbox() {
    let fixture = Fixture::start().await;
    let client = client(&fixture);
    let sandbox = create_sandbox(&client, "fabric-openclaw").await;
    let fabric = AgentBackend(client.clone());
    let agent = fabric
        .ensure("agent", &desired(&sandbox))
        .await
        .into_parts()
        .0
        .unwrap();
    let first = agent["runtime_id"].clone();

    // Updating a running agent, such as for a newer image catalog, keeps its
    // runtime.
    let kept = fabric.ensure("agent", &agent).await.into_parts().0.unwrap();
    assert_eq!(kept, agent);
    assert_eq!(operations(&fixture, "start"), 1);

    // The runtime stops; refresh records it, and the next apply plans the
    // agent's running state anew.
    fixture.state.lock().unwrap().fabric_runtimes.clear();
    let prior = fabric.read("agent", &agent, false).await.unwrap().unwrap();
    assert_eq!(prior["running"], "false");
    let started = fabric.update("agent", &replanned(&prior), &prior).await;
    assert!(started.error().is_none(), "{:?}", started.error());
    let restarted = started.into_parts().0.unwrap();
    // Fabric stops the recorded runtime, then starts one in the same sandbox.
    assert_eq!(operations(&fixture, "stop"), 1);
    assert_eq!(operations(&fixture, "start"), 2);
    assert_eq!(restarted["id"], sandbox["id"]);
    assert_eq!(restarted["running"], "true");
    assert_ne!(restarted["runtime_id"], first);
    assert!(
        fixture
            .state
            .lock()
            .unwrap()
            .fabric_runtimes
            .contains_key(&restarted["runtime_id"])
    );
}

#[tokio::test]
async fn removing_an_agent_whose_sandbox_exited_stops_nothing() {
    for phase in [proto::SandboxPhase::Error, proto::SandboxPhase::Completed] {
        let fixture = Fixture::start().await;
        let client = client(&fixture);
        let sandbox = create_sandbox(&client, "fabric-openclaw").await;
        let desired = desired(&sandbox);
        let fabric = AgentBackend(client.clone());
        let started = fabric.ensure("agent", &desired).await;
        assert!(started.error().is_none(), "{:?}", started.error());
        let agent = started.into_parts().0.unwrap();
        // The sandbox exits on its own, taking its runtime with it.
        fixture
            .state
            .lock()
            .unwrap()
            .sandboxes
            .get_mut(&key(&sandbox))
            .unwrap()
            .status
            .as_mut()
            .unwrap()
            .phase = phase as i32;
        fabric.remove("agent", &agent, true).await.unwrap();
        assert_eq!(operations(&fixture, "stop"), 0, "{}", phase.as_str_name());
    }
}

#[tokio::test]
async fn terminal_startup_reports_phase_and_exit_without_echoing_backend_text() {
    let fixture = Fixture::start().await;
    let client = client(&fixture);
    let binding = create_sandbox(&client, "fabric-openclaw").await;
    let key = key(&binding);
    for phase in [proto::SandboxPhase::Error, proto::SandboxPhase::Completed] {
        {
            let mut state = fixture.state.lock().unwrap();
            let status = state
                .sandboxes
                .get_mut(&key)
                .unwrap()
                .status
                .as_mut()
                .unwrap();
            status.phase = phase as i32;
            status.exit_code = Some(1);
            status.conditions = vec![proto::SandboxCondition {
                reason: "secret-do-not-print".into(),
                message: "secret-do-not-print".into(),
                ..Default::default()
            }];
        }
        let error = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            client.start_agent(&binding, &config()),
        )
        .await
        .expect("terminal phases must fail immediately")
        .unwrap_err()
        .to_string();
        assert!(error.contains(phase.as_str_name()), "{error}");
        assert!(error.contains("exit code 1"), "{error}");
        assert!(!error.contains("secret-do-not-print"));
    }
}

#[tokio::test]
async fn rejected_configuration_stops_startup_without_exec_and_preserves_bindings() {
    use proto::{ConfigurationAdmissionState, SandboxConfigurationAdmission, SandboxPhase};
    let fixture = Fixture::start().await;
    let client = client(&fixture);
    let binding = create_sandbox(&client, "fabric-openclaw").await;
    let key = key(&binding);
    let effects = fixture.state.lock().unwrap().effects;
    for (message, expected) in [
        (
            "Effective configuration could not be activated; replace the policy or repair attached providers",
            "replace the policy or repair attached providers",
        ),
        (
            "Effective provider configuration is invalid; repair credential bindings, attached providers, or their policy layers",
            "repair credential bindings",
        ),
        ("PRIVATE_SENTINEL", "inspect the sandbox configuration"),
    ] {
        for phase in [SandboxPhase::Starting, SandboxPhase::Ready] {
            {
                let mut state = fixture.state.lock().unwrap();
                let status = state
                    .sandboxes
                    .get_mut(&key)
                    .unwrap()
                    .status
                    .as_mut()
                    .unwrap();
                status.phase = phase as i32;
                status.configuration_admission = Some(SandboxConfigurationAdmission {
                    instance_id: "PRIVATE_SENTINEL".into(),
                    state: ConfigurationAdmissionState::Rejected as i32,
                    error: message.into(),
                    ..Default::default()
                });
            }
            let error = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                client.start_agent(&binding, &config()),
            )
            .await
            .expect("a reported configuration rejection must not wait for startup timeout")
            .unwrap_err()
            .into_observation()
            .to_string();
            assert!(error.contains("configuration rejected"), "{error}");
            assert!(error.contains(expected), "{error}");
            assert!(error.contains("resources retained"), "{error}");
            assert!(!error.contains("PRIVATE_SENTINEL"), "{error}");
            assert_eq!(fixture.state.lock().unwrap().effects, effects);
            assert!(fixture.state.lock().unwrap().exec_calls.is_empty());
        }
    }
    // Identity and access failures take precedence over a rejection reported
    // for a substituted or unreadable sandbox.
    let original = fixture.state.lock().unwrap().sandboxes[&key].clone();
    for field in ["id", "owner", "generation"] {
        let mut changed = original.clone();
        let metadata = changed.metadata.as_mut().unwrap();
        match field {
            "id" => metadata.id = "other".into(),
            "owner" => {
                metadata.labels.insert(OWNER.into(), "other".into());
            }
            _ => {
                metadata.labels.insert(GENERATION.into(), "other".into());
            }
        }
        fixture
            .state
            .lock()
            .unwrap()
            .sandboxes
            .insert(key.clone(), changed);
        let error = client
            .start_agent(&binding, &config())
            .await
            .unwrap_err()
            .into_observation();
        assert_eq!(error, ObservationError::BindingMismatch);
    }
    fixture
        .state
        .lock()
        .unwrap()
        .sandboxes
        .insert(key.clone(), original);
    for (code, expected) in [
        (
            tonic::Code::Unauthenticated,
            ObservationError::Authentication,
        ),
        (tonic::Code::PermissionDenied, ObservationError::Permission),
        (tonic::Code::Unavailable, ObservationError::Transport),
    ] {
        fixture.state.lock().unwrap().fail_read = Some(("sandbox", code));
        let error = client
            .start_agent(&binding, &config())
            .await
            .unwrap_err()
            .into_observation();
        assert_eq!(error, expected);
    }
    fixture.state.lock().unwrap().fail_read = None;
    // Planning must retain a nonterminal rejected sandbox so attached providers
    // can be repaired, and teardown must remain independent of admission.
    fixture
        .state
        .lock()
        .unwrap()
        .sandboxes
        .get_mut(&key)
        .unwrap()
        .status
        .as_mut()
        .unwrap()
        .phase = SandboxPhase::Starting as i32;
    assert_eq!(
        client.read("sandbox", &binding, false).await.unwrap(),
        Some(binding.clone())
    );
    client.remove("sandbox", &binding, true).await.unwrap();
    assert_eq!(fixture.state.lock().unwrap().delete_calls, 1);
}

/// A Hermes agent whose runtimes share kept state on the artifacts volume and
/// load skills from a mounted folder.
fn kept_state_config() -> serde_json::Value {
    serde_json::json!({
        "schema_version": "fabric.agent/v1alpha1",
        "runtime": {"keep_state": true, "artifacts": "/sandbox/artifacts"},
        "metadata": {"name": "main"},
        "harness": {"adapter_id": "nvidia.fabric.hermes"},
        "models": {"default": {"provider": "openai", "model": "fixture-model"}},
        "skills": {"directories": [{"folder": "/sandbox/skills"}], "duplicates": "reject"},
    })
}

/// The document each `fabric-agent-ctl start` sent, in order.
fn started_documents(fixture: &Fixture) -> Vec<serde_json::Value> {
    let state = fixture.state.lock().unwrap();
    state
        .exec_calls
        .iter()
        .zip(&state.exec_stdin)
        .filter(|(command, _)| command.get(1).is_some_and(|arg| arg == "start"))
        .map(|(_, stdin)| serde_json::from_slice(stdin).unwrap())
        .collect()
}

#[tokio::test]
async fn a_restarted_runtime_starts_with_the_same_agent_document_as_the_first() {
    // Fabric finds an agent's kept state by its name and runtime settings, so a
    // runtime restarted in the same sandbox must send the first one's document.
    let fixture = Fixture::start().await;
    let client = client(&fixture);
    let sandbox = create_sandbox(&client, "fabric-hermes").await;
    let fabric = AgentBackend(client.clone());
    let started = fabric
        .ensure("agent", &desired_with(&sandbox, &kept_state_config()))
        .await;
    assert!(started.error().is_none(), "{:?}", started.error());
    let agent = started.into_parts().0.unwrap();

    fixture.state.lock().unwrap().fabric_runtimes.clear();
    let mut planned = fabric.read("agent", &agent, false).await.unwrap().unwrap();
    planned.remove("running");
    let restarted = fabric.ensure("agent", &planned).await;
    assert!(restarted.error().is_none(), "{:?}", restarted.error());

    let [first, restart]: [serde_json::Value; 2] = started_documents(&fixture)
        .try_into()
        .expect("one start and one restart");
    assert_eq!(restart, first);
    let expected = kept_state_config();
    assert_eq!(first["metadata"]["name"], "main");
    assert_eq!(first["runtime"], expected["runtime"]);
    assert_eq!(first["skills"], expected["skills"]);
}

#[tokio::test]
async fn an_image_whose_adapter_keeps_no_state_starts_its_agent_without_kept_state() {
    // An image built from another Fabric revision can carry an adapter that
    // doesn't accept `runtime.keep_state`, although the CLI's catalog does
    // (#14798). The agent starts without it instead of being refused.
    let catalog = |accepts: serde_json::Value| {
        serde_json::json!({"adapters": [{"descriptor": {
            "adapter_id": "nvidia.fabric.hermes", "config": {"accepts": accepts}
        }}]})
        .to_string()
    };
    for (accepts, kept) in [
        (serde_json::json!(["models", "runtime.keep_state"]), true),
        (serde_json::json!(["models"]), false),
    ] {
        let fixture = Fixture::start().await;
        let client = client(&fixture);
        let sandbox = create_sandbox(&client, "fabric-hermes").await;
        let mut desired = desired_with(&sandbox, &kept_state_config());
        desired.insert(
            nemoclaw_fabric::agent::HARNESS_CATALOG.into(),
            catalog(accepts),
        );
        let started = AgentBackend(client.clone()).ensure("agent", &desired).await;
        assert!(started.error().is_none(), "{:?}", started.error());
        let [sent]: [serde_json::Value; 1] = started_documents(&fixture).try_into().unwrap();
        assert_eq!(sent["runtime"].get("keep_state").is_some(), kept, "{sent}");
        assert_eq!(sent["runtime"]["artifacts"], "/sandbox/artifacts");
    }
}

#[tokio::test]
async fn a_failed_runtime_that_holds_kept_state_stops_before_another_starts() {
    let fixture = Fixture::start().await;
    let client = client(&fixture);
    let sandbox = create_sandbox(&client, "fabric-hermes").await;
    let fabric = AgentBackend(client.clone());
    let started = fabric
        .ensure("agent", &desired_with(&sandbox, &kept_state_config()))
        .await;
    assert!(started.error().is_none(), "{:?}", started.error());
    let agent = started.into_parts().0.unwrap();
    let failed = agent["runtime_id"].clone();

    // Fabric marks the runtime failed but leaves its processes running, and
    // they keep the lock on the agent's kept state.
    fixture
        .state
        .lock()
        .unwrap()
        .fabric_failed
        .insert(failed.clone());
    let prior = fabric.read("agent", &agent, false).await.unwrap().unwrap();
    assert_eq!(prior["running"], "false");
    let replaced = fabric.update("agent", &replanned(&prior), &prior).await;
    assert!(replaced.error().is_none(), "{:?}", replaced.error());
    let replaced = replaced.into_parts().0.unwrap();
    assert_eq!(replaced["running"], "true");
    assert_ne!(replaced["runtime_id"], failed);
    let state = fixture.state.lock().unwrap();
    assert!(
        !state.fabric_runtimes.contains_key(&failed),
        "the failed runtime must be stopped"
    );
}

#[tokio::test]
async fn refusals_over_kept_state_or_a_busy_runtime_report_fabrics_code() {
    let fixture = Fixture::start().await;
    let client = client(&fixture);
    let sandbox = create_sandbox(&client, "fabric-hermes").await;
    let fabric = AgentBackend(client.clone());
    let desired = desired_with(&sandbox, &kept_state_config());

    // Another runtime still owns the agent's kept state, so Fabric starts none.
    fixture.state.lock().unwrap().state_in_use_starts = 1;
    let message = fabric
        .ensure("agent", &desired)
        .await
        .error()
        .unwrap()
        .to_string();
    assert!(message.contains("start (state_in_use)"), "{message}");
    assert!(
        message.contains("agent runtime is unavailable"),
        "{message}"
    );
    let agent = fabric
        .ensure("agent", &desired)
        .await
        .into_parts()
        .0
        .unwrap();

    // Fabric refuses to stop a runtime during a request and leaves it as it
    // was, so removing the agent fails instead of counting it stopped.
    let runtime_id = agent["runtime_id"].clone();
    fixture
        .state
        .lock()
        .unwrap()
        .busy_runtimes
        .insert(runtime_id.clone());
    let message = fabric
        .remove("agent", &agent, false)
        .await
        .unwrap_err()
        .to_string();
    assert!(message.contains("stop (runtime_busy)"), "{message}");
    assert!(message.contains("agent runtime is unchanged"), "{message}");
    // After the request, removing the agent stops the runtime.
    fixture.state.lock().unwrap().busy_runtimes.clear();
    fabric.remove("agent", &agent, false).await.unwrap();
    assert!(
        !fixture
            .state
            .lock()
            .unwrap()
            .fabric_runtimes
            .contains_key(&runtime_id)
    );
}

/// A Fabric runtime binding for `adapter_id`: the image's runtime manifest
/// with the fixture's interpreter.
fn runtime_binding(adapter_id: &str) -> nemoclaw_openshell::runtime::RuntimeBinding {
    let mut runtime: serde_json::Value =
        serde_json::from_str(include_str!("../../../image/fabric/runtime.json")).unwrap();
    runtime["binaries"] = serde_json::json!({adapter_id: ["/usr/local/bin/python3.99"]});
    nemoclaw_openshell::runtime::RuntimeBinding::from_json(
        &serde_json::json!({"runtime": runtime, "adapter_id": adapter_id}).to_string(),
    )
    .unwrap()
}

/// The fabric-openclaw example's sandbox in a new fake gateway, launching `runtime`
/// when one is given, and the agent binding the provider reads from the
/// sandbox's launch.
async fn bridge_sandbox(
    runtime: Option<&nemoclaw_openshell::runtime::RuntimeBinding>,
) -> (Fixture, OpenShell, Row) {
    let fixture = Fixture::start().await;
    let client = client(&fixture);
    let mut sandbox = None;
    for (kind, mut row) in contract_rows("fabric-openclaw") {
        if kind == "sandbox"
            && let Some(runtime) = runtime
        {
            let launch =
                nemoclaw_openshell::runtime::Launch::from_json(&row["launch_json"]).unwrap();
            let agent = &launch.metadata[nemoclaw_openshell::runtime::LAUNCH_AGENT];
            row.insert(
                "launch_json".into(),
                serde_json::to_string(&runtime.launch(agent)).unwrap(),
            );
        }
        let result = client.ensure(kind, &row).await;
        assert!(result.error().is_none(), "{kind}: {:?}", result.error());
        if kind == "sandbox" {
            sandbox = result.into_parts().0;
        }
    }
    let binding = crate::fabric_binding(sandbox.unwrap()).unwrap();
    (fixture, client, binding)
}

/// The smallest agent document: the binding's agent name.
fn named(binding: &Row) -> serde_json::Value {
    serde_json::json!({"metadata": {"name": binding["agent_name"]}})
}

#[tokio::test]
async fn explicit_invocation_sends_input_on_stdin_and_never_replays_uncertain_work() {
    let (fixture, client, binding) = bridge_sandbox(None).await;
    let runtime_id = client
        .start_agent(&binding, &named(&binding))
        .await
        .unwrap();
    let input = serde_json::json!({"prompt":"PRIVATE_REQUEST_SENTINEL"});
    for response in [
        b"truncated".to_vec(),
        // A reply for another operation is not this invocation's outcome.
        serde_json::to_vec(&serde_json::json!({"operation":"stop","status":"succeeded","changed":true,"result":null,"error":null})).unwrap().into_iter().chain(*b"\n").collect(),
    ] {
        fixture.state.lock().unwrap().exec_response = Some(response);
        let before = fixture.state.lock().unwrap().exec_calls.len();
        let error = client
            .invoke_agent(&binding, &runtime_id, &input)
            .await
            .unwrap_err();
        assert!(!error.to_string().contains("PRIVATE_REQUEST_SENTINEL"));
        let state = fixture.state.lock().unwrap();
        // One exec carries the request on stdin; nothing stages or removes a file.
        assert_eq!(state.exec_calls.len(), before + 1);
        assert_eq!(
            state.exec_calls[before][1..],
            [
                "invoke",
                "--agent",
                binding["agent_name"].as_str(),
                "--runtime-id",
                runtime_id.as_str(),
                "--input",
                "-"
            ]
        );
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&state.exec_stdin[before]).unwrap(),
            input
        );
        assert!(!state.exec_calls[before].iter().any(|arg| arg.contains("PRIVATE_REQUEST_SENTINEL")));
    }
    fixture.state.lock().unwrap().exec_response = None;
    fixture.state.lock().unwrap().exec_exit = 1;
    let before = fixture.state.lock().unwrap().exec_calls.len();
    assert!(
        client
            .invoke_agent(&binding, &runtime_id, &input)
            .await
            .is_err()
    );
    // A failed invocation is reported once and never retried.
    assert_eq!(fixture.state.lock().unwrap().exec_calls.len(), before + 1);
}

#[tokio::test]
async fn a_relocated_image_owns_its_bridge_command_and_environment() {
    let mut runtime = runtime_binding("fixture");
    runtime.runtime.command = vec!["/srv/fabric-agent-ctl".into()];
    for (key, value) in [
        ("ADAPTER_PYTHON", "/srv/python3.99"),
        ("HOME", "/work"),
        ("TMPDIR", "/work/tmp"),
        ("PATH", "/srv"),
    ] {
        runtime.runtime.environment.insert(key.into(), value.into());
    }
    runtime
        .runtime
        .policy
        .filesystem_policy
        .as_mut()
        .unwrap()
        .read_write = Some(vec!["/work".into()]);
    let (fixture, client, binding) = bridge_sandbox(Some(&runtime)).await;
    let name = binding["agent_name"].clone();
    let runtime_id = client
        .start_agent(&binding, &named(&binding))
        .await
        .unwrap();
    let calls = fixture.state.lock().unwrap().exec_calls.clone();
    assert_eq!(
        calls,
        [runtime.command("start", &["--agent", &name, "--config", "-"])]
    );
    {
        let state = fixture.state.lock().unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&state.exec_stdin[0]).unwrap(),
            named(&binding)
        );
        assert_eq!(
            state.exec_environments[0],
            runtime.environment().into_iter().collect()
        );
    }
    // A substituted or missing runtime binding never runs anything.
    let mut substituted = runtime.clone();
    substituted.runtime.command = vec!["/srv/substituted".into()];
    for encoded in [
        None,
        Some("{}".into()),
        Some(serde_json::to_string(&substituted).unwrap()),
    ] {
        let mut invalid = binding.clone();
        invalid.remove("runtime_json");
        if let Some(encoded) = encoded {
            invalid.insert("runtime_json".into(), encoded);
        }
        assert!(
            client
                .invoke_agent(&invalid, &runtime_id, &serde_json::json!("hello"))
                .await
                .is_err()
        );
    }
    assert_eq!(fixture.state.lock().unwrap().exec_calls.len(), calls.len());
}

#[tokio::test]
async fn input_needs_no_writable_directory_and_oversized_input_never_executes() {
    // Stdin delivery replaces staged files, so a read-only home and temporary
    // directory do not prevent starting or invoking an agent.
    let mut runtime = runtime_binding("fixture");
    for key in ["HOME", "TMPDIR"] {
        runtime
            .runtime
            .environment
            .insert(key.into(), "/read-only".into());
    }
    let filesystem = runtime.runtime.policy.filesystem_policy.as_mut().unwrap();
    filesystem
        .read_only
        .get_or_insert_default()
        .push("/read-only".into());
    filesystem.read_write = Some(Vec::new());
    let (fixture, client, binding) = bridge_sandbox(Some(&runtime)).await;
    let runtime_id = client
        .start_agent(&binding, &named(&binding))
        .await
        .unwrap();
    let calls = fixture.state.lock().unwrap().exec_calls.len();
    let oversized = serde_json::json!({"prompt": "x".repeat(512 * 1024)});
    assert!(matches!(
        client.invoke_agent(&binding, &runtime_id, &oversized).await,
        Err(nemoclaw_backend::Error::Conflict(_))
    ));
    assert_eq!(fixture.state.lock().unwrap().exec_calls.len(), calls);
}
