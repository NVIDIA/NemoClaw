// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! An operation that changes the saved record keeps the record it loaded as
//! `intent.json.backup`, as OpenTofu keeps `terraform.tfstate.backup`. An apply
//! saves the record before OpenTofu runs and again after, so the backup holds
//! the record from before the apply, not the apply's first save.

#![cfg(unix)]

use crate::scripted_tofu::{Scripted, placeholder_generations, plan_json, state_json};
use nemoclaw_sdk::{CancellationToken, compile, config::Document};
use serde_json::json;
use std::fs;

/// The local configuration under `name`, so each name saves a different record.
fn named(name: &str) -> Document {
    let mut value = crate::support::fixture("local.yaml");
    value["metadata"]["name"] = json!(name);
    Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap()
}

async fn apply(scripted: &Scripted, document: &Document, action: &str) {
    let generations = if scripted.intent().is_some() {
        scripted.generations()
    } else {
        placeholder_generations()
    };
    let targets = compile::targets(document, &generations).unwrap();
    scripted.set("root.apply.plan", plan_json(&targets, action));
    scripted
        .deployment(&scripted.path("unused-kubeconfig"))
        .apply(document, &CancellationToken::new())
        .await
        .expect("an apply that OpenTofu completed");
    let targets = compile::targets(document, &scripted.generations()).unwrap();
    scripted.set("root.state", state_json(&targets));
}

#[tokio::test]
async fn an_apply_that_changes_the_record_keeps_the_record_it_loaded_as_the_backup() {
    let scripted = Scripted::new();
    let backup = scripted.state().join("intent.json.backup");
    apply(&scripted, &named("local-agent"), "create").await;
    assert!(
        !backup.exists(),
        "a first apply has no earlier record to keep"
    );
    let first = scripted.intent();

    apply(&scripted, &named("renamed-agent"), "no-op").await;
    assert_eq!(
        fs::read_to_string(&backup).ok(),
        first,
        "the backup isn't the record from before the second apply"
    );
}
