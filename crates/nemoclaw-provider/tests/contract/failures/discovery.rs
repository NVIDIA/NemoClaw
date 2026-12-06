// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::http_fixture as transport;
use nemoclaw_sdk::fabric_catalog::{FabricCatalog, IMAGE_CATALOG_LABEL};
use serde_json::json;
use std::fs;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires NEMOCLAW_TEST_BUNDLE; isolated Docker fixture"]
async fn authored_fabric_requirements_take_the_configuration_and_policy_reads_separately() {
    let catalog_json = serde_json::to_string(&FabricCatalog::bundled()).unwrap();
    let fixture = transport::Fixture::engine(move |request| {
        let body = match request.path.as_str() {
            "/images/labeled:image/json" => json!({"Id":"sha256:fixture", "Config":{"Labels":{IMAGE_CATALOG_LABEL:catalog_json}}}),
            other => panic!("unexpected engine query {other}"),
        };
        Some((200, serde_json::to_vec(&body).unwrap()))
    })
    .await;
    let directory = crate::workspace();
    let write = |configuration: &str, reads: &str| {
        fs::write(
            directory.path().join("main.tf"),
            format!(
                r#"terraform {{
  required_providers {{
    fabric = {{ source = "nvidia.github.io/nemoclaw/fabric" }}
  }}
}}

provider "fabric" {{}}

data "fabric_harnesses" "agent" {{
  engine          = "{engine}"
  image           = "labeled:image"
  config_json     = jsonencode({configuration})
  filesystem_read = {reads}
}}

output "status" {{
  value = data.fabric_harnesses.agent.compatibility_status
}}
"#,
                engine = fixture.endpoint
            ),
        )
        .unwrap();
    };
    let plan = || {
        let result = directory
            .command()
            .args(["plan", "-input=false", "-no-color"])
            .output()
            .unwrap();
        (
            result.status.success(),
            format!(
                "{}\n{}",
                String::from_utf8_lossy(&result.stdout),
                String::from_utf8_lossy(&result.stderr)
            ),
        )
    };

    write(
        r#"{ harness = { adapter_id = "fixture.adapter" } }"#,
        r#"["/srv", "/opt/app"]"#,
    );
    let (planned, output) = plan();
    assert!(planned, "{output}");

    write(
        r#"{ harness = { adapter_id = "fixture.adapter" } }"#,
        r#""/srv""#,
    );
    let (planned, output) = plan();
    assert!(!planned, "filesystem_read must be a list");
    assert!(output.contains("filesystem_read"), "{output}");
}
