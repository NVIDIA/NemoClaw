// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Once an apply succeeds, `plan` and `apply` require OpenTofu state to hold
//! every managed resource binding of the recorded document before planning or
//! overwriting `intent.json`. Scripted OpenTofu stands in for the binary.

#![cfg(unix)]

use crate::scripted_tofu::{
    Events, Scripted, kubernetes_document, placeholder_generations, plan_json, planning, state_json,
};
use nemoclaw_sdk::{
    CancellationToken, Deployment, Error, Outcome,
    compile::{self, Target},
    config::Document,
};
use serde_json::{Value, json};
use std::{fmt::Debug, fs};

fn two_sandboxes() -> Document {
    let mut value = crate::support::fixture("local.yaml");
    let reviewer = value["spec"]["sandboxes"]["assistant"].clone();
    value["spec"]["sandboxes"]["reviewer"] = reviewer;
    Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap()
}

fn without_reviewer(document: &Document) -> Document {
    let mut value = serde_json::to_value(document).unwrap();
    value["spec"]["sandboxes"]
        .as_object_mut()
        .unwrap()
        .remove("reviewer");
    Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap()
}

fn targets(document: &Document, generations: &compile::Generations) -> Vec<Target> {
    compile::targets(document, generations).unwrap()
}

async fn applied(scripted: &Scripted, document: &Document) -> (Deployment, Vec<Target>) {
    let initial = targets(document, &placeholder_generations());
    scripted.set("root.apply.plan", plan_json(&initial, "create"));
    let deployment = scripted.deployment(&scripted.path("unused-kubeconfig"));
    let result = deployment
        .apply(document, &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(result.outcome, Outcome::Succeeded);
    let bound = targets(document, &scripted.generations());
    scripted.set("root.state", state_json(&bound));
    scripted.set("root.apply.plan", plan_json(&bound, "no-op"));
    (deployment, bound)
}

fn assert_conflict<T: Debug>(result: Result<T, Error>, reason: &str, context: &str) {
    match result {
        Err(Error::Conflict(found)) if found.contains(reason) => {}
        other => panic!("{context}: expected conflict containing {reason:?}, got {other:?}"),
    }
}

fn assert_no_plan_or_apply_since(scripted: &Scripted, before: usize, context: &str) {
    let commands = scripted.commands();
    let launched: Vec<_> = commands[before..]
        .iter()
        .filter(|command| command.ends_with(" plan") || command.ends_with(" apply"))
        .collect();
    assert!(
        launched.is_empty(),
        "{context}: launched OpenTofu plan or apply: {launched:?}"
    );
}

#[tokio::test]
async fn plan_and_apply_refuse_missing_or_empty_state_after_a_successful_apply() {
    let scripted = Scripted::new();
    let original = two_sandboxes();
    let (deployment, _) = applied(&scripted, &original).await;
    let saved = scripted.intent();
    let backup = scripted.state().join("intent.json.backup");

    // Empty managed-resource list in terraform.tfstate.
    scripted.set(
        "root.state",
        json!({"format_version": "1.0", "values": {"root_module": {"resources": []}}}).to_string(),
    );
    let before = scripted.commands().len();
    assert_conflict(
        deployment.plan(&original, &CancellationToken::new()).await,
        "terraform.tfstate is missing or has no managed resources",
        "plan with empty state",
    );
    assert_conflict(
        deployment.apply(&original, &CancellationToken::new()).await,
        "terraform.tfstate is missing or has no managed resources",
        "apply with empty state",
    );
    assert_no_plan_or_apply_since(&scripted, before, "empty state");
    assert_eq!(scripted.intent(), saved, "empty state changed intent.json");
    assert!(!backup.exists(), "refused retry wrote intent.json.backup");

    // Missing terraform.tfstate, including when revising metadata.name.
    fs::remove_file(scripted.state().join("terraform.tfstate")).unwrap();
    let mut renamed = original.clone();
    renamed.metadata.name = "renamed-agent".into();
    let before = scripted.commands().len();
    assert_conflict(
        deployment.plan(&renamed, &CancellationToken::new()).await,
        "terraform.tfstate is missing or has no managed resources",
        "plan with missing state",
    );
    assert_conflict(
        deployment.apply(&renamed, &CancellationToken::new()).await,
        "terraform.tfstate is missing or has no managed resources",
        "apply with missing state",
    );
    assert_no_plan_or_apply_since(&scripted, before, "missing state");
    assert_eq!(
        scripted.intent(),
        saved,
        "missing state changed intent.json"
    );
    assert!(!backup.exists(), "refused retry wrote intent.json.backup");
}

#[tokio::test]
async fn plan_and_apply_verify_every_managed_binding_of_the_recorded_document() {
    let scripted = Scripted::new();
    let original = two_sandboxes();
    let reduced = without_reviewer(&original);
    let (deployment, bound) = applied(&scripted, &original).await;
    let saved = scripted.intent();
    let full: Value = serde_json::from_str(&state_json(&bound)).unwrap();

    // 1. Stale subset state (for example, workspace-only terraform.tfstate.backup).
    let workspace_only: Vec<Target> = bound
        .iter()
        .filter(|target| target.address == "openshell_workspace.deployment")
        .cloned()
        .collect();
    // 2. Single missing agent binding.
    let missing_agent: Vec<Target> = bound
        .iter()
        .filter(|target| target.address != "fabric_agent.reviewer")
        .cloned()
        .collect();
    // 3. Extra undeclared binding alongside all declared bindings.
    let mut extra_binding = full.clone();
    extra_binding["values"]["root_module"]["resources"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "address": "openshell_sandbox.orphan",
            "mode": "managed",
            "values": {"id": "orphan-id", "name": "orphan"}
        }));
    // 4. Deposed-only entry with no current bound object for reviewer.
    let mut deposed_only = full.clone();
    for resource in deposed_only["values"]["root_module"]["resources"]
        .as_array_mut()
        .unwrap()
    {
        if resource["address"] == "openshell_sandbox.reviewer" {
            resource["deposed_key"] = json!("deadbeef");
        }
    }
    // 5. Mismatched generation on a sandbox that the revised YAML removes.
    let mut wrong_generation = full.clone();
    for resource in wrong_generation["values"]["root_module"]["resources"]
        .as_array_mut()
        .unwrap()
    {
        if resource["address"] == "openshell_sandbox.reviewer" {
            resource["values"]["generation"] = json!("b".repeat(32));
        }
    }
    // 6. Mismatched agent name on a Fabric agent binding.
    let mut wrong_agent = full.clone();
    for resource in wrong_agent["values"]["root_module"]["resources"]
        .as_array_mut()
        .unwrap()
    {
        if resource["address"] == "fabric_agent.reviewer" {
            resource["values"]["name"] = json!("other-agent");
        }
    }

    for (label, state, reason) in [
        (
            "workspace-only stale backup",
            state_json(&workspace_only),
            "managed resource bindings of the last successful apply",
        ),
        (
            "missing agent binding",
            state_json(&missing_agent),
            "managed resource bindings of the last successful apply",
        ),
        (
            "extra undeclared binding",
            extra_binding.to_string(),
            "managed resource bindings of the last successful apply",
        ),
        (
            "deposed-only sandbox binding",
            deposed_only.to_string(),
            "managed resource bindings of the last successful apply",
        ),
        (
            "mismatched sandbox generation",
            wrong_generation.to_string(),
            "resource identity disagrees with the last successful apply",
        ),
        (
            "mismatched agent name",
            wrong_agent.to_string(),
            "resource identity disagrees with the last successful apply",
        ),
    ] {
        scripted.set("root.state", state);
        let before = scripted.commands().len();
        for candidate in [&original, &reduced] {
            assert_conflict(
                deployment.plan(candidate, &CancellationToken::new()).await,
                reason,
                &format!("{label} plan"),
            );
            assert_conflict(
                deployment.apply(candidate, &CancellationToken::new()).await,
                reason,
                &format!("{label} apply"),
            );
        }
        assert_no_plan_or_apply_since(&scripted, before, label);
        assert_eq!(scripted.intent(), saved, "{label}: intent.json changed");
    }

    // Restoring the complete bindings of record.document admits an authored edit
    // that removes reviewer and reaches OpenTofu planning.
    scripted.set("root.state", full.to_string());
    let (events, token) = (Events::default(), CancellationToken::new());
    let result = deployment
        .with_progress(events.cancelling(&token, planning))
        .plan(&reduced, &token)
        .await;
    assert!(matches!(result, Err(Error::Cancelled)), "{result:?}");
    assert!(
        events.contains(planning),
        "valid state did not reach planning"
    );
    assert_eq!(scripted.intent(), saved);
}

#[tokio::test]
async fn plan_and_apply_verify_managed_runtime_bindings_of_the_recorded_document() {
    let scripted = Scripted::new();
    let original = kubernetes_document("local-agent", "agents");
    let kubeconfig = scripted.path("missing-kubeconfig");
    let all_targets = |generations: &compile::Generations| -> Vec<Target> {
        compile::runtime_targets(&original, generations)
            .unwrap()
            .into_iter()
            .chain(compile::targets(&original, generations).unwrap())
            .filter(|target| !target.address.starts_with("data."))
            .collect()
    };
    scripted.set(
        "root.apply.plan",
        plan_json(&all_targets(&placeholder_generations()), "create"),
    );
    let deployment = scripted.deployment(&kubeconfig);
    let created = deployment
        .apply(&original, &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(created.outcome, Outcome::Succeeded);
    let saved = scripted.intent();
    let bound = all_targets(&scripted.generations());

    // Omit all runtime bindings (leaving only deployment objects) and omit
    // openshell_kubernetes_gateway.runtime individually.
    let objects_only = compile::targets(&original, &scripted.generations()).unwrap();
    let without_gateway: Vec<Target> = bound
        .iter()
        .filter(|target| target.address != "openshell_kubernetes_gateway.runtime")
        .cloned()
        .collect();
    let mut renamed = original.clone();
    renamed.metadata.name = "renamed-agent".into();
    for (label, state) in [
        ("objects-only state", state_json(&objects_only)),
        (
            "missing gateway runtime binding",
            state_json(&without_gateway),
        ),
    ] {
        scripted.set("root.state", state);
        let before = scripted.commands().len();
        for candidate in [&original, &renamed] {
            assert_conflict(
                deployment.plan(candidate, &CancellationToken::new()).await,
                "managed resource bindings of the last successful apply",
                &format!("{label} plan"),
            );
            assert_conflict(
                deployment.apply(candidate, &CancellationToken::new()).await,
                "managed resource bindings of the last successful apply",
                &format!("{label} apply"),
            );
        }
        assert_no_plan_or_apply_since(&scripted, before, label);
        assert_eq!(scripted.intent(), saved, "{label}");
    }
}
