// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The deployment's identity in its OpenTofu state (#14998).
//!
//! An apply declares a `terraform_data.identity` resource that holds the
//! resource generations, so a state that outlives `intent.json` still names
//! the deployment's objects. The SDK reads the identity back before it
//! compiles, refuses a state whose identity differs from the record, and
//! doesn't report the resource as a change.

#![cfg(unix)]

use crate::scripted_tofu::{Scripted, placeholder_generations, plan_json, state_json};
use nemoclaw_sdk::{
    CancellationToken, Deployment,
    compile::{self, Generations, Target},
    config::Document,
};
use serde_json::{Value, json};
use std::fs;

const IDENTITY: &str = "terraform_data.identity";

fn document() -> Document {
    Document::parse(
        serde_json::to_vec(&crate::support::fixture("local.yaml"))
            .unwrap()
            .as_slice(),
    )
    .unwrap()
}

fn targets(document: &Document, generations: &Generations) -> Vec<Target> {
    compile::targets(document, generations).unwrap()
}

/// `show -json` state that binds `targets` and holds an identity with
/// `generations`, as the identity resource stores it.
fn state_with_identity(targets: &[Target], generations: &Generations) -> String {
    let mut state: Value = serde_json::from_str(&state_json(targets)).unwrap();
    let input = json!({"generations": generations}).to_string();
    state["values"]["root_module"]["resources"]
        .as_array_mut()
        .unwrap()
        .push(json!({"address": IDENTITY, "mode": "managed",
            "values": {"id": "identity-id", "input": input, "output": input}}));
    state.to_string()
}

/// Applies a new deployment of `document` and returns the generations it
/// allocated.
async fn apply_new(
    scripted: &Scripted,
    deployment: &Deployment,
    document: &Document,
) -> Generations {
    scripted.set(
        "root.apply.plan",
        plan_json(&targets(document, &placeholder_generations()), "create"),
    );
    deployment
        .apply(document, &CancellationToken::new())
        .await
        .expect("a scripted first apply");
    scripted.generations()
}

#[tokio::test]
async fn a_plan_without_intent_json_takes_the_identity_from_the_state() {
    let scripted = Scripted::new();
    let deployment = scripted.deployment(&scripted.path("unused-kubeconfig"));
    let document = document();
    let generations = apply_new(&scripted, &deployment, &document).await;
    let bound = targets(&document, &generations);
    scripted.set("root.state", state_with_identity(&bound, &generations));
    scripted.set("root.apply.plan", plan_json(&bound, "no-op"));
    fs::remove_file(scripted.state().join("intent.json")).unwrap();

    let planned = deployment
        .plan(&document, &CancellationToken::new())
        .await
        .expect("a plan that takes the identity from the state");
    assert!(planned.changes.is_empty(), "{:?}", planned.changes);
    assert_eq!(
        scripted.generations(),
        generations,
        "plan recorded new generations instead of the state's"
    );
}

#[tokio::test]
async fn a_state_whose_identity_differs_from_intent_json_is_refused() {
    let scripted = Scripted::new();
    let deployment = scripted.deployment(&scripted.path("unused-kubeconfig"));
    let document = document();
    let mut other = apply_new(&scripted, &deployment, &document).await;
    other.insert("workspace".into(), "f".repeat(32));
    scripted.set("root.state", state_with_identity(&[], &other));
    let intent = scripted.intent();

    let error = deployment
        .plan(&document, &CancellationToken::new())
        .await
        .expect_err("a plan against a state with another identity")
        .to_string();
    assert!(error.contains("identity"), "{error}");
    assert_eq!(
        scripted.intent(),
        intent,
        "the refused plan changed intent.json"
    );
}

#[tokio::test]
async fn an_apply_declares_the_identity_and_reports_no_change_for_it() {
    let scripted = Scripted::new();
    let document = document();
    let mut plan: Value = serde_json::from_str(&plan_json(
        &targets(&document, &placeholder_generations()),
        "create",
    ))
    .unwrap();
    plan["resource_changes"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "address": IDENTITY, "mode": "managed",
            "change": {"actions": ["create"], "before": null, "after": {"input": "{}"}}
        }));
    scripted.set("root.apply.plan", plan.to_string());

    let applied = scripted
        .deployment(&scripted.path("unused-kubeconfig"))
        .apply(&document, &CancellationToken::new())
        .await
        .expect("an apply whose plan creates the identity");
    assert!(
        applied
            .changes
            .iter()
            .all(|change| change.resource != IDENTITY),
        "the identity was reported as a change: {:?}",
        applied.changes
    );
    let graph: Value =
        serde_json::from_slice(&fs::read(scripted.state().join("main.tf.json")).unwrap()).unwrap();
    let input: Value = serde_json::from_str(
        graph["resource"]["terraform_data"]["identity"]["input"]
            .as_str()
            .expect("the graph declares the identity"),
    )
    .unwrap();
    assert_eq!(
        serde_json::from_value::<Generations>(input["generations"].clone()).unwrap(),
        scripted.generations(),
        "the declared identity holds the recorded generations"
    );
}
