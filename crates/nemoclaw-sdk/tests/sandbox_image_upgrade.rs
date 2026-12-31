// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! A new image replaces a sandbox, which deletes its files and conversations
//! unless /sandbox/workspace and /sandbox/artifacts are on mounted volumes.
//! Plan and apply refuse that replacement before OpenTofu changes anything,
//! unless the caller accepts the loss; a sandbox that mounts both is replaced.

#![cfg(unix)]

use crate::scripted_tofu::{Scripted, placeholder_generations, plan_json, state_json};
use nemoclaw_sdk::{
    CancellationToken, Error, Outcome,
    compile::{self, Generations, Target},
    config::Document,
};
use serde_json::{Value, json};

/// The version of the scripted bundle (`support/bundle.rs`).
const VERSION: &str = "0.1.0";
const NEW: &str =
    "nc-multi-models@sha256:4444444444444444444444444444444444444444444444444444444444444444";

fn document() -> Document {
    Document::parse(
        serde_json::to_vec(&crate::support::fixture("spark.yaml"))
            .unwrap()
            .as_slice(),
    )
    .unwrap()
}

/// The resources the deployment's graph declares. Compiled targets omit the
/// sandbox images the graph pulls; those are named by the graph alone.
fn targets(generations: &Generations) -> Vec<Target> {
    let document = document();
    let mut targets: Vec<Target> = compile::runtime_targets(&document, generations)
        .unwrap()
        .into_iter()
        .chain(compile::targets(&document, generations).unwrap())
        .filter(|target| !target.address.starts_with("data."))
        .collect();
    let graph = compile::compile(&document, generations, VERSION).unwrap();
    for (kind, resources) in graph["resource"].as_object().unwrap() {
        for name in resources.as_object().unwrap().keys() {
            let address = format!("{kind}.{name}");
            if !targets.iter().any(|target| target.address == address) {
                targets.push(Target {
                    kind: kind.clone(),
                    address,
                    values: Default::default(),
                });
            }
        }
    }
    targets
}

/// An unchanged plan, except that a new image replaces the sandbox whose prior
/// driver configuration is `driver_config`.
fn new_image(targets: &[Target], driver_config: &str) -> String {
    let mut plan: Value = serde_json::from_str(&plan_json(targets, "no-op")).unwrap();
    let sandbox = plan["resource_changes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|change| change["address"] == "openshell_sandbox.assistant")
        .expect("the deployment declares the assistant sandbox");
    sandbox["change"]["actions"] = json!(["delete", "create"]);
    sandbox["change"]["before"]["driver_config_json"] = json!(driver_config);
    let mut after = sandbox["change"]["before"].clone();
    after["image"] = json!(NEW);
    sandbox["change"]["after"] = after;
    plan.to_string()
}

/// How many times OpenTofu applied, in any stage.
fn applies(scripted: &Scripted) -> usize {
    scripted
        .commands()
        .iter()
        .filter(|command| command.ends_with(" apply"))
        .count()
}

#[tokio::test]
async fn a_new_image_replaces_only_a_sandbox_that_keeps_its_files_unless_the_loss_is_accepted() {
    let scripted = Scripted::new();
    let deployment = scripted.deployment(&scripted.path("unused-kubeconfig"));
    let mut generations = placeholder_generations();
    generations.insert("inference_service".into(), "a".repeat(32));
    scripted.set(
        "root.apply.plan",
        plan_json(&targets(&generations), "create"),
    );
    let created = deployment
        .apply(&document(), &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(created.outcome, Outcome::Succeeded);
    let bound = targets(&scripted.generations());
    scripted.set("root.state", state_json(&bound));

    // Without mounts, plan and apply refuse before OpenTofu applies anything.
    scripted.set("root.apply.plan", new_image(&bound, ""));
    let (intent, before) = (scripted.intent(), applies(&scripted));
    let planned = deployment
        .plan(&document(), &CancellationToken::new())
        .await;
    let applied = deployment
        .apply(&document(), &CancellationToken::new())
        .await;
    for result in [planned, applied] {
        assert!(
            matches!(&result, Err(Error::SandboxFilesNotKept { sandboxes }) if sandboxes == &["assistant"]),
            "{result:?}"
        );
    }
    assert_eq!(
        applies(&scripted),
        before,
        "OpenTofu applied after the refusal"
    );
    assert_eq!(
        scripted.intent(),
        intent,
        "the refusal changed the saved record"
    );

    // Accepting the loss lets plan show the replacement and apply make it.
    let planned = deployment
        .clone()
        .with_discarded_sandbox_files(true)
        .plan(&document(), &CancellationToken::new())
        .await
        .unwrap();
    assert!(
        planned
            .changes
            .iter()
            .any(|change| change.resource == "openshell_sandbox.assistant"),
        "{:?}",
        planned.changes
    );
    assert_eq!(applies(&scripted), before, "plan applied");
    let discarded = deployment
        .clone()
        .with_discarded_sandbox_files(true)
        .apply(&document(), &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(discarded.outcome, Outcome::Succeeded);
    assert_eq!(applies(&scripted), before + 1);

    // A sandbox that keeps both paths on volumes is replaced without it.
    let mounted = json!({"docker": {"mounts": [
        {"type": "volume", "source": "workspace", "target": "/sandbox/workspace"},
        {"type": "volume", "source": "artifacts", "target": "/sandbox/artifacts"}
    ]}});
    scripted.set("root.apply.plan", new_image(&bound, &mounted.to_string()));
    let kept = deployment
        .apply(&document(), &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(kept.outcome, Outcome::Succeeded);
}
