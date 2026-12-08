// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! An operation that changes the saved record keeps the record it loaded as
//! `intent.json.backup`, as OpenTofu keeps `terraform.tfstate.backup`. An apply
//! saves the record before OpenTofu runs and again after, so the backup holds
//! the record from before the apply, not the apply's first save.

#![cfg(unix)]

use crate::scripted_tofu::{Scripted, placeholder_generations, plan_json};
use nemoclaw_sdk::{CancellationToken, Deployment, compile, config::Document};
use serde_json::json;
use std::fs;
use std::os::unix::fs::PermissionsExt;

/// The local configuration under `name`, so each name saves a different record.
fn named(name: &str) -> Document {
    let mut value = crate::support::fixture("local.yaml");
    value["metadata"]["name"] = json!(name);
    Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap()
}

async fn apply(scripted: &Scripted, document: &Document) {
    let targets = compile::targets(document, &placeholder_generations()).unwrap();
    scripted.set("root.apply.plan", plan_json(&targets, "create"));
    scripted
        .deployment(&scripted.path("unused-kubeconfig"))
        .apply(document, &CancellationToken::new())
        .await
        .expect("an apply that OpenTofu completed");
}

#[tokio::test]
async fn an_apply_that_changes_the_record_keeps_the_record_it_loaded_as_the_backup() {
    let scripted = Scripted::new();
    let backup = scripted.state().join("intent.json.backup");
    apply(&scripted, &named("local-agent")).await;
    assert!(
        !backup.exists(),
        "a first apply has no earlier record to keep"
    );
    let first = scripted.intent();

    apply(&scripted, &named("renamed-agent")).await;
    assert_eq!(
        fs::read_to_string(&backup).ok(),
        first,
        "the backup isn't the record from before the second apply"
    );
}

#[tokio::test]
async fn restoring_only_intent_and_terraform_state_plans_without_changes_and_regenerates_files() {
    let scripted = Scripted::new();
    let document = named("local-agent");
    apply(&scripted, &document).await;

    // Seed optional support/backup files that the backup procedure leaves behind.
    fs::write(scripted.state().join("intent.json.backup"), "stale").unwrap();
    fs::write(scripted.state().join("terraform.tfstate.backup"), "stale").unwrap();
    fs::create_dir_all(scripted.state().join("diagnostics")).unwrap();
    fs::write(
        scripted.state().join("diagnostics").join("stderr.log"),
        "diagnostic",
    )
    .unwrap();

    // Restore only the two files required for a non-Kubernetes local state directory.
    let restored = scripted.path("restored-state");
    fs::create_dir(&restored).unwrap();
    fs::set_permissions(&restored, fs::Permissions::from_mode(0o700)).unwrap();
    for file in ["intent.json", "terraform.tfstate"] {
        fs::copy(scripted.state().join(file), restored.join(file)).unwrap();
    }

    let targets = compile::targets(&document, &scripted.generations()).unwrap();
    scripted.set("root.apply.plan", plan_json(&targets, "no-op"));
    let plan = Deployment::new(&restored, &scripted.bundle())
        .plan(&document, &CancellationToken::new())
        .await
        .expect("plan succeeds from restored intent.json and terraform.tfstate alone");
    assert!(
        plan.changes.is_empty(),
        "restoring the documented state files should plan no changes: {:?}",
        plan.changes
    );
    for regenerated in ["main.tf.json", "providers.tfrc", "deployment.lock"] {
        assert!(
            restored.join(regenerated).exists(),
            "NemoClaw should regenerate {regenerated} in the restored directory"
        );
    }
    assert!(
        !restored.join("diagnostics").exists(),
        "diagnostics from the old directory were not copied"
    );
}
