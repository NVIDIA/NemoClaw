// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The starter file's all-zero image digest is a configuration prerequisite.
//!
//! The reference alone shows that it names no image, so plan and apply report
//! it from the configuration, whether or not the engine can be read: plan
//! defers it, adds it to a failed OpenTofu plan's diagnostic, and apply stops
//! before anything changes. (#15321)
//!
//! A script stands in for OpenTofu (see `scripted_tofu`); a failed scripted plan
//! stands in for an engine the providers can't read.

#![cfg(unix)]

use crate::scripted_tofu::{Scripted, kubernetes_document, placeholder_generations, plan_json};
use nemoclaw_sdk::{
    CancellationToken, Error,
    compile::{self, Target},
    config::Document,
};
use serde_json::json;

const PATH: &str = "spec.sandboxes.assistant.image.ref";

/// A managed Kubernetes deployment whose sandbox image has `digest`.
fn document(digest: &str) -> Document {
    let mut value = serde_json::to_value(kubernetes_document("local-agent", "agents")).unwrap();
    value["spec"]["sandboxes"]["assistant"]["image"]["ref"] =
        json!(format!("nc-fabric@sha256:{digest}"));
    Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap()
}

fn placeholder() -> Document {
    document(&"0".repeat(64))
}

/// A scripted OpenTofu whose plan creates every resource of `document`.
fn fresh(document: &Document) -> Scripted {
    let scripted = Scripted::new();
    let generations = placeholder_generations();
    let targets: Vec<Target> = compile::runtime_targets(document, &generations)
        .unwrap()
        .into_iter()
        .chain(compile::targets(document, &generations).unwrap())
        .filter(|target| !target.address.starts_with("data."))
        .collect();
    scripted.set("root.apply.plan", plan_json(&targets, "create"));
    scripted
}

/// Whether `text` names the placeholder's path and says how to replace it.
fn guides_replacement(text: &str) -> bool {
    text.contains(PATH) && text.contains("placeholder") && text.contains("Images table")
}

#[tokio::test]
async fn plan_defers_the_placeholder_digest_for_replacement() {
    let document = placeholder();
    let scripted = fresh(&document);
    let result = scripted
        .deployment(&scripted.path("kubeconfig"))
        .plan(&document, &CancellationToken::new())
        .await
        .expect("a placeholder doesn't stop plan");
    let deferral = result.deferred.iter().find(|item| guides_replacement(item));
    assert!(deferral.is_some(), "{:?}", result.deferred);
    assert!(
        !result
            .deferred
            .iter()
            .any(|item| item.contains("Apply pulls it")),
        "{:?}",
        result.deferred
    );
}

/// An engine the providers can't read fails OpenTofu's plan; the failure still
/// says that the reference must be replaced.
#[tokio::test]
async fn a_failed_plan_still_names_the_placeholder_digest() {
    let document = placeholder();
    let scripted = fresh(&document);
    scripted.set("root.planning", "fail");
    let error = scripted
        .deployment(&scripted.path("kubeconfig"))
        .plan(&document, &CancellationToken::new())
        .await
        .expect_err("the scripted plan fails");
    let Error::Execution { diagnostic, .. } = &error else {
        panic!("the OpenTofu failure keeps its kind: {error:?}");
    };
    assert!(diagnostic.contains("provider failed"), "{diagnostic}");
    assert!(guides_replacement(diagnostic), "{diagnostic}");
}

#[tokio::test]
async fn plan_and_apply_name_both_placeholder_images_in_the_managed_vllm_example() {
    let example =
        include_bytes!("../../../examples/platforms/docker/vllm/dgx-spark/openclaw-dgx-spark.yaml");
    let document = Document::parse(example.as_slice()).unwrap();
    let scripted = Scripted::new();
    scripted.set("root.planning", "fail");
    let deployment = scripted.deployment(&scripted.path("kubeconfig"));
    let cancel = CancellationToken::new();
    for result in [
        deployment.plan(&document, &cancel).await,
        deployment.apply(&document, &cancel).await,
    ] {
        let error = result.expect_err("the managed vLLM image cannot be pulled");
        let Error::Configuration(error) = error else {
            panic!("expected a configuration error, got {error}");
        };
        assert!(
            error.diagnostics().iter().any(|diagnostic| {
                diagnostic.path.as_deref() == Some("spec.services.super.image")
                    && diagnostic.message.contains("all-zero placeholder digest")
                    && diagnostic.message.contains("#building-a-runtime-image")
            }),
            "{error}"
        );
        assert!(guides_replacement(&error.to_string()), "{error}");
    }
    assert!(scripted.commands().is_empty());
    assert_eq!(scripted.intent(), None);
}

/// Apply can't pull a placeholder, so it stops before OpenTofu plans and
/// before it records an intent.
#[tokio::test]
async fn apply_stops_for_the_placeholder_digest_before_changing_anything() {
    let document = placeholder();
    let scripted = fresh(&document);
    let error = scripted
        .deployment(&scripted.path("kubeconfig"))
        .apply(&document, &CancellationToken::new())
        .await
        .expect_err("apply can't pull a placeholder");
    assert!(guides_replacement(&error.to_string()), "{error}");
    let commands = scripted.commands();
    assert!(
        !commands
            .iter()
            .any(|command| command == "root plan" || command == "root apply"),
        "{commands:?}"
    );
    assert_eq!(scripted.intent(), None);
}

#[tokio::test]
async fn an_ordinary_digest_is_not_reported_as_a_placeholder() {
    let document = document(&"a".repeat(64));
    let scripted = fresh(&document);
    let result = scripted
        .deployment(&scripted.path("kubeconfig"))
        .plan(&document, &CancellationToken::new())
        .await
        .unwrap();
    assert!(
        !result
            .deferred
            .iter()
            .any(|item| item.contains("placeholder")),
        "{:?}",
        result.deferred
    );
}
