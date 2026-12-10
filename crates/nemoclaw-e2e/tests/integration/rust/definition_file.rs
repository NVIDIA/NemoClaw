// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! An agent that takes its Fabric sections from a definition file, through the
//! SDK and the bundle's CLI. The deployment records the sections it read, so
//! only changed sections replace the sandbox, and export and destroy read no
//! file.
use crate::deployment::Lifecycle;
use nemoclaw_sdk::config::Document;
use std::{fs, path::Path};

const DEFINITION: &str = "# The assistant's definition.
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
            "        name: main\n        definitionFile:\n          path: agents/assistant.yaml\n",
        )
}

fn write_definition(directory: &Path, definition: &str) {
    fs::create_dir_all(directory.join("agents")).unwrap();
    fs::write(directory.join("agents/assistant.yaml"), definition).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
async fn an_agent_definition_file_replaces_only_on_changed_sections_and_destroys_without_the_file()
{
    let files = tempfile::tempdir().unwrap();
    write_definition(files.path(), DEFINITION);
    let lifecycle = Lifecycle::start_in(&deployment(), files.path()).await;
    let effects = lifecycle.apply().await;
    let cancel = &lifecycle.cancel;
    let effects_now = || lifecycle.fixture.state.lock().unwrap().effects;
    // The deployment read from its file again, with the file holding
    // `definition`, and the fixture gateway the lifecycle points at.
    let reread = |definition: &str| {
        write_definition(files.path(), definition);
        let mut document = Document::parse_in(deployment().as_bytes(), files.path()).unwrap();
        document.spec.gateway = lifecycle.document.spec.gateway.clone();
        document
    };

    // A comment-only edit holds the same sections: apply changes nothing.
    let commented = reread(&format!("{DEFINITION}# Reviewed by the team.\n"));
    let applied = lifecycle
        .deployment
        .apply(&commented, cancel)
        .await
        .unwrap();
    assert!(applied.changes.is_empty(), "{:?}", applied.changes);
    assert_eq!(effects_now(), effects);

    // A changed section replaces the sandbox.
    let changed = reread(&DEFINITION.replace("[read]", "[read, write]"));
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
    let moved = reread(DEFINITION);
    let applied = lifecycle.deployment.apply(&moved, cancel).await.unwrap();
    assert!(applied.changes.is_empty(), "{:?}", applied.changes);
    assert_eq!(effects_now(), effects);

    // Destroy reads the recorded sections, not the file.
    files.close().unwrap();
    lifecycle.destroy();
}
