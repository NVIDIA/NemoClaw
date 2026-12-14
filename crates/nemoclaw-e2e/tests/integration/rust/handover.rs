// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Handing a CLI deployment over to an OpenTofu project: plain OpenTofu plans
//! no changes in the project, every operation refuses the old state
//! directory, which keeps its copy of the state, and the README's teardown
//! removes the workloads. A handover while a creation is pending is refused.

use nemoclaw_e2e::openshell::Fixture;
use nemoclaw_sdk::{CancellationToken, Deployment, config::Document};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
};

fn document() -> Document {
    Document::parse(
        include_str!("../../../../nemoclaw-sdk/tests/fixtures/config/local.yaml").as_bytes(),
    )
    .unwrap()
}

/// The bundle's OpenTofu in `project`, installing every provider from the
/// bundle's mirror, as the project's README describes.
fn tofu(bundle: &Path, project: &Path, args: &[&str]) -> Output {
    let configuration = project.join("../providers.tfrc");
    fs::write(
        &configuration,
        format!(
            "provider_installation {{\n  filesystem_mirror {{\n    path = {:?}\n  }}\n}}\n",
            bundle.join("providers")
        ),
    )
    .unwrap();
    let tofu = nemoclaw_sdk::bundle::Bundle::open(bundle).unwrap().tofu();
    Command::new(tofu)
        .args(args)
        .current_dir(project)
        .env("TF_CLI_CONFIG_FILE", &configuration)
        .env("TF_IN_AUTOMATION", "1")
        .env("CHECKPOINT_DISABLE", "1")
        .output()
        .unwrap()
}

fn shown(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE; isolated gateway fixture"]
async fn a_handed_over_deployment_plans_no_changes_under_plain_opentofu_and_tears_down() {
    let bundle = PathBuf::from(std::env::var_os("NEMOCLAW_TEST_BUNDLE").unwrap());
    let directory = tempfile::tempdir().unwrap();
    let fixture = Fixture::start().await;
    let mut document = document();
    nemoclaw_e2e::point_gateway_at(&mut document, &fixture.endpoint);
    let _image_engine = nemoclaw_e2e::image_runtime::engine(&mut document).await;
    let state = directory.path().join("state");
    let deployment = Deployment::new(&state, &bundle);
    let cancel = CancellationToken::new();
    deployment.apply(&document, &cancel).await.unwrap();
    let sandboxes = fixture.state.lock().unwrap().sandboxes.len();
    assert!(sandboxes > 0, "the apply created no sandbox");

    // The handover runs through the bundle's CLI, as a user runs it.
    let project = directory.path().join("project");
    let exported = Command::new(bundle.join("bin/nemoclaw"))
        .arg("--state-dir")
        .arg(&state)
        .args(["export", "--format", "hcl", "--progress", "off", "--output"])
        .arg(&project)
        .output()
        .unwrap();
    assert!(exported.status.success(), "{}", shown(&exported));
    assert!(
        String::from_utf8_lossy(&exported.stdout).contains("Handed the deployment over"),
        "{}",
        shown(&exported)
    );
    assert!(
        project.join("README.md").is_file(),
        "the project has no README"
    );
    let kept = fs::read(state.join("terraform.tfstate")).expect("the old directory lost its state");
    assert_eq!(
        fs::read(project.join("terraform.tfstate")).unwrap(),
        kept,
        "the project's state isn't a copy of the deployment's"
    );

    let refusal = deployment
        .plan(&document, &cancel)
        .await
        .unwrap_err()
        .to_string();
    assert!(
        refusal.contains("handed over") && refusal.contains(&project.display().to_string()),
        "{refusal}"
    );

    let init = tofu(&bundle, &project, &["init", "-input=false", "-no-color"]);
    assert!(init.status.success(), "{}", shown(&init));
    // The graph reads the gateway again at every apply, so the plan defers
    // that data read; no managed resource may change.
    let plan = tofu(
        &bundle,
        &project,
        &["plan", "-out=handover.plan", "-input=false", "-no-color"],
    );
    assert!(plan.status.success(), "{}", shown(&plan));
    let shown_plan = tofu(&bundle, &project, &["show", "-json", "handover.plan"]);
    assert!(shown_plan.status.success(), "{}", shown(&shown_plan));
    let plan: serde_json::Value = serde_json::from_slice(&shown_plan.stdout).unwrap();
    let changes: Vec<String> = plan["resource_changes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|change| change["mode"] == "managed")
        .filter(|change| change["change"]["actions"] != serde_json::json!(["no-op"]))
        .map(|change| format!("{} {}", change["address"], change["change"]["actions"]))
        .collect();
    assert!(changes.is_empty(), "the project plans changes: {changes:?}");
    assert_eq!(
        fixture.state.lock().unwrap().sandboxes.len(),
        sandboxes,
        "planning changed the sandboxes"
    );

    // The README's teardown: release the `prevent_destroy` it names, then run
    // its destroy command, which excludes the retained storage.
    let readme = fs::read_to_string(project.join("README.md")).unwrap();
    let command = readme
        .split("```sh\ntofu destroy ")
        .nth(1)
        .and_then(|rest| rest.split("```").next())
        .unwrap_or_else(|| panic!("no teardown command in:\n{readme}"));
    let excludes: Vec<&str> = command
        .split_whitespace()
        .filter(|word| word.starts_with("-exclude="))
        .collect();
    assert!(
        excludes.is_empty(),
        "this document retains nothing, so its teardown excludes nothing: {excludes:?}"
    );
    for entry in fs::read_dir(&project).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|extension| extension == "tf") {
            let text = fs::read_to_string(&path).unwrap();
            fs::write(&path, text.replace("prevent_destroy = true", "")).unwrap();
        }
    }
    let destroy = tofu(
        &bundle,
        &project,
        &[
            "destroy",
            "-auto-approve",
            "-input=false",
            "-no-color",
            "-var",
            "destroy=true",
        ],
    );
    assert!(destroy.status.success(), "{}", shown(&destroy));
    let gateway = fixture.state.lock().unwrap();
    assert!(gateway.sandboxes.is_empty(), "the teardown left sandboxes");
    assert!(
        gateway.workspaces.is_empty(),
        "the teardown left the workspace"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE; isolated gateway fixture"]
async fn a_handover_is_refused_while_a_creation_is_pending() {
    let bundle = PathBuf::from(std::env::var_os("NEMOCLAW_TEST_BUNDLE").unwrap());
    let directory = tempfile::tempdir().unwrap();
    let fixture = Fixture::start().await;
    let mut document = document();
    nemoclaw_e2e::point_gateway_at(&mut document, &fixture.endpoint);
    let _image_engine = nemoclaw_e2e::image_runtime::engine(&mut document).await;
    let state = directory.path().join("state");
    let deployment = Deployment::new(&state, &bundle);
    let cancel = CancellationToken::new();
    // A gateway that can't admit request IDs gets creates without them, so a
    // lost reply can't be replayed: the apply fails with its creation pending.
    {
        let mut gateway = fixture.state.lock().unwrap();
        gateway.refuse_request_ids = true;
        gateway.lose_create = true;
    }
    assert!(deployment.apply(&document, &cancel).await.is_err());
    let saved = fs::read(state.join("terraform.tfstate")).unwrap();
    let project = directory.path().join("project");
    let refusal = deployment
        .hand_over(&project, &cancel)
        .await
        .unwrap_err()
        .to_string();
    assert!(refusal.contains("apply is unfinished"), "{refusal}");
    assert!(!project.exists(), "wrote a project");
    assert_eq!(
        fs::read(state.join("terraform.tfstate")).unwrap(),
        saved,
        "changed the state"
    );
}
