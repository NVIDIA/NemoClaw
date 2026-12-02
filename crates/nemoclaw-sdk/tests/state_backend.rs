// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! A deployment whose OpenTofu state is in a backend (#15000).
//!
//! `spec.state` names an OpenTofu backend and its settings. NemoClaw writes
//! the backend block into the configuration and passes the settings that
//! environment references hold to `tofu init`, never into the configuration.
//! A backend other than `local` requires state encryption from
//! `TF_ENCRYPTION`. Every operation reads the state from the backend, also
//! when the state directory has no `terraform.tfstate`, as on another machine.

#![cfg(unix)]

use crate::scripted_tofu::{Scripted, placeholder_generations, plan_json, state_json};
use nemoclaw_sdk::{
    CancellationToken, Deployment, ObservationError, Secrets,
    compile::{self, Generations},
    config::Document,
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, sync::Arc};

fn document(state: Option<Value>) -> Document {
    let mut value = crate::support::fixture("local.yaml");
    if let Some(state) = state {
        value["spec"]["state"] = state;
    }
    Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap()
}

fn kubernetes_backend() -> Value {
    json!({
        "backend": "kubernetes",
        "settings": {"secret_suffix": "nc-test", "namespace": "nemoclaw-state"},
        "settingsFromEnv": {"config_path": {"env": "STATE_KUBECONFIG"}}
    })
}

/// The caller's environment variables, as the CLI resolves them.
struct Environment(BTreeMap<String, String>);

impl Secrets for Environment {
    fn resolve(&self, name: &str) -> Result<String, ObservationError> {
        self.0
            .get(name)
            .cloned()
            .ok_or(ObservationError::Authentication)
    }
}

fn deployment(scripted: &Scripted, variables: &[(&str, &str)]) -> Deployment {
    Deployment::new(&scripted.state(), &scripted.bundle()).with_secrets(Arc::new(Environment(
        variables
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect(),
    )))
}

fn creations(scripted: &Scripted, document: &Document) {
    let targets = compile::targets(document, &placeholder_generations()).unwrap();
    scripted.set("root.apply.plan", plan_json(&targets, "create"));
}

#[tokio::test]
async fn a_backend_other_than_local_requires_state_encryption() {
    let scripted = Scripted::new();
    let document = document(Some(kubernetes_backend()));
    creations(&scripted, &document);

    let error = deployment(&scripted, &[("STATE_KUBECONFIG", "/kubeconfig")])
        .plan(&document, &CancellationToken::new())
        .await
        .expect_err("a plan on the kubernetes backend without TF_ENCRYPTION")
        .to_string();
    assert!(error.contains("TF_ENCRYPTION"), "{error}");
    assert!(
        scripted.commands().is_empty(),
        "OpenTofu ran: {:?}",
        scripted.commands()
    );
}

#[tokio::test]
async fn the_backend_block_is_configured_and_its_environment_settings_go_only_to_init() {
    let scripted = Scripted::new();
    let document = document(Some(kubernetes_backend()));
    creations(&scripted, &document);

    deployment(
        &scripted,
        &[
            ("STATE_KUBECONFIG", "/private/kubeconfig"),
            ("TF_ENCRYPTION", "encryption settings"),
        ],
    )
    .plan(&document, &CancellationToken::new())
    .await
    .expect("a plan on the kubernetes backend");
    let text = fs::read_to_string(scripted.state().join("main.tf.json")).unwrap();
    let graph: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(
        graph["terraform"]["backend"]["kubernetes"],
        json!({"secret_suffix": "nc-test", "namespace": "nemoclaw-state"})
    );
    assert!(
        !text.contains("/private/kubeconfig"),
        "the configuration holds a setting from the environment"
    );
    let calls = scripted.calls();
    let init = calls
        .iter()
        .find(|call| call.starts_with("root init"))
        .expect("an init");
    assert!(
        init.contains("-backend-config=config_path=/private/kubeconfig"),
        "{init}"
    );
    for subcommand in ["init", "plan", "show"] {
        assert_eq!(
            scripted
                .environment(subcommand)
                .unwrap()
                .get("TF_ENCRYPTION")
                .map(String::as_str),
            Some("encryption settings"),
            "{subcommand} ran without the state encryption settings"
        );
    }
}

#[tokio::test]
async fn another_machine_reads_the_identity_from_the_backend_without_a_local_state_file() {
    let scripted = Scripted::new();
    let document = document(Some(json!({
        "backend": "local",
        "settings": {"path": "/shared/terraform.tfstate"}
    })));
    // The backend holds what another machine's apply wrote.
    let generations: Generations = ["managed_gateway", "provider", "sandbox", "workspace"]
        .map(|kind| (kind.to_owned(), "b".repeat(32)))
        .into();
    let bound = compile::targets(&document, &generations).unwrap();
    let mut state: Value = serde_json::from_str(&state_json(&bound)).unwrap();
    let input = json!({"generations": generations}).to_string();
    state["values"]["root_module"]["resources"]
        .as_array_mut()
        .unwrap()
        .push(
            json!({"address": "terraform_data.identity", "mode": "managed",
            "values": {"id": "identity-id", "input": input}}),
        );
    scripted.set("root.state", state.to_string());
    scripted.set("root.apply.plan", plan_json(&bound, "no-op"));

    let planned = deployment(&scripted, &[])
        .plan(&document, &CancellationToken::new())
        .await
        .expect("a plan from an empty state directory");
    assert!(planned.changes.is_empty(), "{:?}", planned.changes);
    assert_eq!(scripted.generations(), generations);
}

#[tokio::test]
async fn a_deployment_keeps_the_backend_it_was_first_planned_with() {
    let scripted = Scripted::new();
    let local = document(None);
    creations(&scripted, &local);
    let variables = [
        ("STATE_KUBECONFIG", "/kubeconfig"),
        ("TF_ENCRYPTION", "encryption settings"),
    ];
    deployment(&scripted, &variables)
        .apply(&local, &CancellationToken::new())
        .await
        .expect("an apply on the local state directory");

    let error = deployment(&scripted, &variables)
        .plan(
            &document(Some(kubernetes_backend())),
            &CancellationToken::new(),
        )
        .await
        .expect_err("a plan that moves the state to a backend")
        .to_string();
    assert!(error.contains("backend"), "{error}");
}

#[test]
fn compile_refuses_a_document_whose_state_is_in_a_backend() {
    let error = nemoclaw_sdk::project::check(&document(Some(kubernetes_backend())))
        .expect_err("a project for a document with spec.state")
        .to_string();
    assert!(error.contains("spec.state"), "{error}");
    nemoclaw_sdk::project::check(&document(None)).expect("a project without spec.state");
}

#[test]
fn a_backend_needs_valid_names_and_each_setting_once() {
    for state in [
        json!({"backend": "Kubernetes"}),
        json!({"backend": "kubernetes", "settings": {"secret-suffix": "x"}}),
        json!({"backend": "kubernetes", "settings": {"path": "x"}, "settingsFromEnv": {"path": {"env": "STATE_PATH"}}}),
    ] {
        let mut value = crate::support::fixture("local.yaml");
        value["spec"]["state"] = state.clone();
        assert!(
            Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).is_err(),
            "{state} was accepted"
        );
    }
}
