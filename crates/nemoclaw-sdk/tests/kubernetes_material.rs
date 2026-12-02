// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! A managed Kubernetes deployment's receipt and issuer keys in its OpenTofu
//! state (#14999).
//!
//! The providers keep the ownership receipt and the development issuer's keys
//! in `kubernetes/` while they work. The SDK keeps a copy of them in the
//! state's `terraform_data.kubernetes`, copies files an apply changed into it,
//! and restores the files from it when a state directory has none, so the
//! directory alone no longer holds them. The gateway's client credentials
//! stay out: the providers fetch them from the cluster at each connection.

#![cfg(unix)]

use crate::scripted_tofu::{Scripted, kubernetes_document, placeholder_generations, plan_json};
use base64::{Engine, engine::general_purpose::STANDARD};
use nemoclaw_sdk::{
    CancellationToken,
    compile::{self, Target},
    config::Document,
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, os::unix::fs::PermissionsExt, path::Path};

fn original() -> Document {
    kubernetes_document("local-agent", "agents")
}

/// A scripted OpenTofu whose plan creates every platform resource.
fn fresh() -> Scripted {
    let scripted = Scripted::new();
    let generations = placeholder_generations();
    let targets: Vec<Target> = compile::runtime_targets(&original(), &generations)
        .unwrap()
        .into_iter()
        .chain(compile::targets(&original(), &generations).unwrap())
        .filter(|target| !target.address.starts_with("data."))
        .collect();
    scripted.set("root.apply.plan", plan_json(&targets, "create"));
    scripted
}

fn write(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

type Files = BTreeMap<String, Vec<u8>>;

fn files(entries: &[(&str, &[u8])]) -> Files {
    entries
        .iter()
        .map(|(path, bytes)| ((*path).to_owned(), bytes.to_vec()))
        .collect()
}

/// The copy as `terraform_data.kubernetes` holds it: base64 of a JSON object
/// that maps each path under `kubernetes/` to its base64 content.
fn encode(files: &Files) -> String {
    let map: BTreeMap<&String, String> = files
        .iter()
        .map(|(path, bytes)| (path, STANDARD.encode(bytes)))
        .collect();
    STANDARD.encode(serde_json::to_vec(&map).unwrap())
}

fn decode(encoded: &str) -> Files {
    let map: BTreeMap<String, String> =
        serde_json::from_slice(&STANDARD.decode(encoded).unwrap()).unwrap();
    map.into_iter()
        .map(|(path, bytes)| (path, STANDARD.decode(bytes).unwrap()))
        .collect()
}

/// The copy the deployment's graph declares, marked sensitive.
fn declared(scripted: &Scripted) -> Option<Files> {
    let graph: Value =
        serde_json::from_slice(&fs::read(scripted.state().join("main.tf.json")).unwrap()).unwrap();
    let input = graph["resource"]["terraform_data"]["kubernetes"]["input"].as_str()?;
    let encoded = input.strip_prefix("${sensitive(\"")?.strip_suffix("\")}")?;
    Some(decode(encoded))
}

/// `show -json` state that holds only `copy`.
fn state_with_copy(copy: &Files) -> String {
    let encoded = encode(copy);
    json!({"format_version": "1.0", "values": {"root_module": {"resources": [{
        "address": "terraform_data.kubernetes", "mode": "managed",
        "values": {"id": "kubernetes-id", "input": encoded, "output": encoded}
    }]}}})
    .to_string()
}

fn private(path: &Path) -> bool {
    fs::metadata(path).unwrap().permissions().mode() & 0o077 == 0
}

#[tokio::test]
async fn an_apply_keeps_the_receipt_and_issuer_keys_in_the_state_but_not_client_credentials() {
    let scripted = fresh();
    let kubernetes = scripted.state().join("kubernetes");
    write(&kubernetes.join("receipt.json"), b"receipt");
    write(&kubernetes.join("auth/signing.pk8"), b"signing key");
    write(&kubernetes.join("client/tls.key"), b"client key");

    scripted
        .deployment(&scripted.path("missing-kubeconfig"))
        .apply(&original(), &CancellationToken::new())
        .await
        .expect("a scripted apply");
    assert_eq!(
        declared(&scripted),
        Some(files(&[
            ("auth/signing.pk8", b"signing key"),
            ("receipt.json", b"receipt")
        ]))
    );
}

#[tokio::test]
async fn a_plan_restores_a_missing_receipt_and_keys_from_the_state() {
    let scripted = fresh();
    let deployment = scripted.deployment(&scripted.path("missing-kubeconfig"));
    deployment
        .apply(&original(), &CancellationToken::new())
        .await
        .expect("a scripted first apply");
    let copy = files(&[
        ("receipt.json", b"receipt"),
        ("auth/signing.pk8", b"signing key"),
    ]);
    scripted.set("root.state", state_with_copy(&copy));

    deployment
        .plan(&original(), &CancellationToken::new())
        .await
        .expect("a plan that restores the files");
    let kubernetes = scripted.state().join("kubernetes");
    assert_eq!(
        fs::read(kubernetes.join("receipt.json")).unwrap(),
        b"receipt"
    );
    assert_eq!(
        fs::read(kubernetes.join("auth/signing.pk8")).unwrap(),
        b"signing key"
    );
    for path in [
        kubernetes.clone(),
        kubernetes.join("auth"),
        kubernetes.join("receipt.json"),
        kubernetes.join("auth/signing.pk8"),
    ] {
        assert!(private(&path), "{} is readable by others", path.display());
    }
}

#[tokio::test]
async fn restoring_leaves_a_receipt_that_exists_as_it_is() {
    let scripted = fresh();
    let deployment = scripted.deployment(&scripted.path("missing-kubeconfig"));
    deployment
        .apply(&original(), &CancellationToken::new())
        .await
        .expect("a scripted first apply");
    let kubernetes = scripted.state().join("kubernetes");
    write(&kubernetes.join("receipt.json"), b"local receipt");
    let copy = files(&[
        ("receipt.json", b"stale receipt"),
        ("auth/signing.pk8", b"stale key"),
    ]);
    scripted.set("root.state", state_with_copy(&copy));

    deployment
        .plan(&original(), &CancellationToken::new())
        .await
        .expect("a plan");
    assert_eq!(
        fs::read(kubernetes.join("receipt.json")).unwrap(),
        b"local receipt"
    );
    assert!(
        !kubernetes.join("auth/signing.pk8").exists(),
        "a restore mixed the state's copy with the local receipt"
    );
}

#[tokio::test]
async fn files_an_apply_changes_are_copied_into_the_state_after_it() {
    let scripted = fresh();
    scripted.set(
        "root.apply-run",
        "mkdir -p kubernetes/auth && printf receipt > kubernetes/receipt.json && printf key > kubernetes/auth/signing.pk8\n",
    );
    scripted.set(
        "root.kubernetes.plan",
        json!({"format_version": "1.0", "resource_changes": [{
            "address": "terraform_data.kubernetes", "mode": "managed",
            "change": {"actions": ["update"], "before": {}, "after": {}}
        }]})
        .to_string(),
    );

    scripted
        .deployment(&scripted.path("missing-kubeconfig"))
        .apply(&original(), &CancellationToken::new())
        .await
        .expect("an apply whose providers write the receipt and keys");
    assert_eq!(
        declared(&scripted),
        Some(files(&[
            ("auth/signing.pk8", b"key"),
            ("receipt.json", b"receipt")
        ])),
        "the graph doesn't hold the files as the apply left them"
    );
    let calls = scripted.calls();
    assert!(
        calls
            .iter()
            .any(|call| call.contains(" plan ")
                && call.contains("-target=terraform_data.kubernetes")),
        "no targeted plan of the copy: {calls:?}"
    );
    assert!(
        calls
            .iter()
            .any(|call| call.starts_with("root apply") && call.ends_with("kubernetes.plan")),
        "the copy's plan was not applied: {calls:?}"
    );
}

/// With a backend, other machines change the deployment, so the state's
/// copy replaces local files once this machine's own operations finished.
#[tokio::test]
async fn with_a_backend_the_state_copy_replaces_stale_local_files() {
    let scripted = fresh();
    let mut value = serde_json::to_value(original()).unwrap();
    value["spec"]["state"] =
        json!({"backend": "local", "settings": {"path": "/shared/terraform.tfstate"}});
    let document = Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap();
    let deployment = scripted.deployment(&scripted.path("missing-kubeconfig"));
    deployment
        .apply(&document, &CancellationToken::new())
        .await
        .expect("a scripted first apply");
    let kubernetes = scripted.state().join("kubernetes");
    write(&kubernetes.join("receipt.json"), b"stale receipt");
    write(&kubernetes.join("auth/old.key"), b"old key");
    let copy = files(&[
        ("receipt.json", b"current receipt"),
        ("auth/signing.pk8", b"signing key"),
    ]);
    scripted.set("root.state", state_with_copy(&copy));

    deployment
        .plan(&document, &CancellationToken::new())
        .await
        .expect("a plan");
    assert_eq!(
        fs::read(kubernetes.join("receipt.json")).unwrap(),
        b"current receipt"
    );
    assert_eq!(
        fs::read(kubernetes.join("auth/signing.pk8")).unwrap(),
        b"signing key"
    );
    assert!(
        !kubernetes.join("auth/old.key").exists(),
        "a key the state's copy doesn't have stayed"
    );
}
