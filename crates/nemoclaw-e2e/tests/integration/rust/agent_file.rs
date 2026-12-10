// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! An agent that takes its Fabric sections from an agent file, through the
//! SDK and the bundle's CLI. The deployment records the sections it read, so
//! only changed sections replace the sandbox, and export and destroy read no
//! file.
use crate::deployment::Lifecycle;
use nemoclaw_sdk::config::Document;
use std::{fs, path::Path};

const AGENT_FILE: &str = "# The assistant's agent file.
apiVersion: nemoclaw.nvidia.com/v1alpha2
kind: NemoClawAgent
spec:
  tools:
    enabled: [read]
";

/// The local fixture at v1alpha2, whose assistant names `agents/assistant.yaml`.
fn deployment() -> String {
    include_str!("../../../../nemoclaw-sdk/tests/fixtures/config/local.yaml")
        .replace("v1alpha1", "v1alpha2")
        .replace(
            "        name: main\n",
            "        name: main\n        file:\n          path: agents/assistant.yaml\n",
        )
}

fn write_agent_file(directory: &Path, contents: &str) {
    fs::create_dir_all(directory.join("agents")).unwrap();
    fs::write(directory.join("agents/assistant.yaml"), contents).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
async fn an_agent_file_replaces_only_on_changed_sections_and_destroys_without_the_file() {
    let files = tempfile::tempdir().unwrap();
    write_agent_file(files.path(), AGENT_FILE);
    let lifecycle = Lifecycle::start_in(&deployment(), files.path()).await;
    let effects = lifecycle.apply().await;
    let cancel = &lifecycle.cancel;
    let effects_now = || lifecycle.fixture.state.lock().unwrap().effects;
    // The deployment read from its file again, with the file holding
    // `contents`, and the fixture gateway the lifecycle points at.
    let reread = |contents: &str| {
        write_agent_file(files.path(), contents);
        let mut document = Document::parse_in(deployment().as_bytes(), files.path()).unwrap();
        document.spec.gateway = lifecycle.document.spec.gateway.clone();
        document
    };

    // A comment-only edit holds the same sections: apply changes nothing.
    let commented = reread(&format!("{AGENT_FILE}# Reviewed by the team.\n"));
    let applied = lifecycle
        .deployment
        .apply(&commented, cancel)
        .await
        .unwrap();
    assert!(applied.changes.is_empty(), "{:?}", applied.changes);
    assert_eq!(effects_now(), effects);

    // A changed section replaces the sandbox.
    let changed = reread(&AGENT_FILE.replace("[read]", "[read, write]"));
    let planned = lifecycle.deployment.plan(&changed, cancel).await.unwrap();
    assert!(
        planned.changes.iter().any(|change| {
            change.resource == "openshell_sandbox.assistant"
                && ["delete", "create"]
                    .iter()
                    .all(|action| change.actions.iter().any(|taken| taken == action))
        }),
        "{:?}",
        planned.changes
    );
    assert_eq!(effects_now(), effects);

    // Export reads only state: without the file, it writes the applied
    // sections inline, and reapplying the export changes nothing.
    fs::remove_dir_all(files.path().join("agents")).unwrap();
    lifecycle.export_and_reapply_unchanged(effects).await;

    // Moving the sections back into a file changes nothing either.
    let moved = reread(AGENT_FILE);
    let applied = lifecycle.deployment.apply(&moved, cancel).await.unwrap();
    assert!(applied.changes.is_empty(), "{:?}", applied.changes);
    assert_eq!(effects_now(), effects);

    // Destroy reads the recorded sections, not the file.
    files.close().unwrap();
    lifecycle.destroy();
}
