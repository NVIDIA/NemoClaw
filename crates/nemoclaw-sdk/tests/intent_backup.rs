// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The intent record's backup (#14996).
//!
//! An operation that changes the record keeps the record it loaded as
//! `intent.json.backup`, once, as OpenTofu keeps `terraform.tfstate.backup`.
//! An apply saves the record before OpenTofu runs and again after, so a backup
//! on each save would hold the same apply's earlier record. What an operation
//! records only while it runs, its unfinished creations and whether it has
//! succeeded yet, doesn't count as a change.

#![cfg(unix)]

use crate::scripted_tofu::{Scripted, placeholder_generations, plan_json};
use nemoclaw_sdk::{CancellationToken, compile, config::Document};
use std::{fs, os::unix::fs::PermissionsExt, path::PathBuf};

/// The local configuration named `name`; the name changes only the record.
fn document(name: &str) -> Document {
    let mut value = crate::support::fixture("local.yaml");
    value["metadata"]["name"] = name.into();
    Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap()
}

/// Sets a plan that creates every resource of `document`, as OpenTofu plans
/// when the state binds none of them.
fn plan_creations(scripted: &Scripted, document: &Document) {
    let targets = compile::targets(document, &placeholder_generations()).unwrap();
    scripted.set("root.apply.plan", plan_json(&targets, "create"));
}

async fn apply(scripted: &Scripted, document: &Document) {
    plan_creations(scripted, document);
    scripted
        .deployment(&scripted.path("unused-kubeconfig"))
        .apply(document, &CancellationToken::new())
        .await
        .expect("a scripted apply");
}

fn backup(scripted: &Scripted) -> PathBuf {
    scripted.state().join("intent.json.backup")
}

#[tokio::test]
async fn an_apply_that_changes_the_record_keeps_the_record_it_loaded() {
    let scripted = Scripted::new();
    apply(&scripted, &document("first")).await;
    let first = scripted.intent().unwrap();

    apply(&scripted, &document("second")).await;
    let kept = fs::read_to_string(backup(&scripted))
        .expect("an apply that changed the record kept the record it loaded");
    assert_eq!(kept, first, "the backup holds the record before the apply");
    let mode = fs::metadata(backup(&scripted))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(
        mode & 0o077,
        0,
        "the backup is readable by others: {mode:o}"
    );

    // Unfinished creations change the record only while the apply runs.
    apply(&scripted, &document("second")).await;
    assert_eq!(
        fs::read_to_string(backup(&scripted)).unwrap(),
        first,
        "an apply that left the record as it found it replaced the backup"
    );
}

#[tokio::test]
async fn a_new_deployment_keeps_no_backup() {
    let scripted = Scripted::new();
    let document = document("first");
    plan_creations(&scripted, &document);
    // Plan saves the new deployment's record, and the first apply loads it.
    scripted
        .deployment(&scripted.path("unused-kubeconfig"))
        .plan(&document, &CancellationToken::new())
        .await
        .unwrap();
    assert!(scripted.intent().is_some(), "plan saved the new record");
    apply(&scripted, &document).await;
    assert!(
        !backup(&scripted).exists(),
        "a first apply kept a backup of the record it was about to create"
    );
}
