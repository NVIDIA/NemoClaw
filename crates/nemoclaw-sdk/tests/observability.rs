// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use nemoclaw_sdk::{
    compile::{Generations, compile, targets},
    config::Document,
};
use serde_json::{Value, json};

#[test]
fn native_telemetry_settings_are_opaque_and_do_not_implicitly_grant_network_access() {
    let mut input: Value =
        serde_saphyr::from_str(include_str!("fixtures/config/local.yaml")).unwrap();
    let settings = json!({"telemetry":{"future":null,"service":"agent ${fixture} %{literal}"}});
    input["spec"]["sandboxes"]["assistant"]["harness"]["settings"] = settings.clone();
    let document = Document::parse(input.to_string().as_bytes()).unwrap();
    let generations: Generations = ["workspace", "provider", "sandbox"]
        .map(|key| (key.into(), "a".repeat(32)))
        .into();
    let rows = targets(&document, &generations).unwrap();
    let config: Value = nemoclaw_fabric::agent::compose(
        &rows.iter().find(|row| row.kind == "agent").unwrap().values,
    )
    .unwrap();
    assert_eq!(
        config["harness"]["settings"]["telemetry"],
        settings["telemetry"]
    );
    let policy: Value = serde_json::from_str(
        &rows
            .iter()
            .find(|row| row.kind == "sandbox")
            .unwrap()
            .values["policy_json"],
    )
    .unwrap();
    assert!(
        !policy["managed"]
            .as_array()
            .unwrap()
            .iter()
            .any(|rule| rule["name"] == "nemoclaw-otlp")
    );
    let graph = compile(&document, &generations, "0.1.0").unwrap();
    let encoded = graph["resource"]["fabric_agent"]["assistant"].to_string();
    assert!(encoded.contains("agent $${fixture} %%{literal}"));
    assert_eq!(
        Document::parse(document.yaml().unwrap().as_bytes()).unwrap(),
        document
    );
}

#[test]
fn relay_example_projects_observability_and_explicit_otlp_grant_for_every_harness() {
    let document =
        Document::parse(include_bytes!("../../../examples/features/relay.yaml").as_slice())
            .unwrap();
    let generations: Generations = [
        "workspace",
        "provider",
        "sandbox",
        "managed_gateway",
        "gateway_storage",
    ]
    .map(|key| (key.into(), "a".repeat(32)))
    .into();
    let rows = targets(&document, &generations).unwrap();

    for (sandbox_name, expected_plugin) in [
        (
            "openclaw",
            Some(("relay_plugin_path", "/opt/nemo-relay/plugins/openclaw")),
        ),
        (
            "pi",
            Some((
                "relay_extension_path",
                "/opt/nemo-relay/plugins/pi-extension",
            )),
        ),
        ("deepagents", None),
    ] {
        let agent_row = rows
            .iter()
            .find(|row| row.kind == "agent" && row.address.ends_with(&format!(".{sandbox_name}")))
            .unwrap_or_else(|| panic!("missing agent target for {sandbox_name}"));
        let config: Value = nemoclaw_fabric::agent::compose(&agent_row.values).unwrap();
        assert_eq!(
            config["telemetry"],
            json!({"providers": {"relay": {}}}),
            "{sandbox_name} must enable Fabric's relay telemetry provider"
        );
        let obs = &config["relay"]["observability"];
        assert_eq!(obs["version"], 4, "{sandbox_name}: {obs}");
        assert_eq!(
            obs["atif"]["output_directory"], "/sandbox/artifacts/relay",
            "{sandbox_name}: {obs}"
        );
        assert_eq!(
            obs["atof"]["sinks"][0]["output_directory"], "/sandbox/artifacts/relay",
            "{sandbox_name}: {obs}"
        );
        assert_eq!(
            obs["opentelemetry"]["endpoints"][0]["endpoint"],
            "https://collector.example.com:4318/v1/traces",
            "{sandbox_name}: {obs}"
        );
        assert_eq!(
            obs["opentelemetry"]["endpoints"][0]["transport"], "http_binary",
            "{sandbox_name}: {obs}"
        );
        match expected_plugin {
            Some((key, path)) => assert_eq!(
                config["harness"]["settings"][key], path,
                "{sandbox_name} must point at the packaged Relay plugin"
            ),
            None => {
                assert!(
                    config["harness"]["settings"]
                        .get("relay_plugin_path")
                        .is_none()
                );
                assert!(
                    config["harness"]["settings"]
                        .get("relay_extension_path")
                        .is_none()
                );
            }
        }
        if sandbox_name == "pi" {
            assert_eq!(
                config["harness"]["settings"]["insecure_http_model_hosts"],
                json!(["172.20.0.1"]),
                "Pi must trust the plain-HTTP model host for Relay forwarding"
            );
        }

        let sandbox_row = rows
            .iter()
            .find(|row| row.kind == "sandbox" && row.address.ends_with(&format!(".{sandbox_name}")))
            .unwrap_or_else(|| panic!("missing sandbox target for {sandbox_name}"));
        let policy: Value = serde_json::from_str(&sandbox_row.values["policy_json"]).unwrap();
        let otlp = policy["managed"]
            .as_array()
            .unwrap()
            .iter()
            .find(|rule| rule["name"] == "otlp")
            .unwrap_or_else(|| panic!("{sandbox_name} must include explicit otlp grant: {policy}"));
        assert_eq!(otlp["endpoints"][0]["host"], "collector.example.com");
        assert_eq!(otlp["endpoints"][0]["port"], 4318);
        assert_eq!(otlp["endpoints"][0]["protocol"], "rest");
        assert_eq!(otlp["endpoints"][0]["enforcement"], "enforce");
        assert_eq!(
            otlp["endpoints"][0]["rules"][0]["allow"],
            json!({"method": "POST", "path": "/v1/traces"})
        );
        assert_eq!(
            otlp["binaries"],
            json!([]),
            "{sandbox_name} grant must defer to the image's declared harness binaries"
        );
    }

    let graph = compile(&document, &generations, "0.1.0").unwrap();
    assert!(graph["resource"]["fabric_agent"]["openclaw"].is_object());
    assert!(graph["resource"]["fabric_agent"]["pi"].is_object());
    assert!(graph["resource"]["fabric_agent"]["deepagents"].is_object());
}

#[test]
fn relay_otlp_exporter_does_not_implicitly_grant_network_access() {
    let mut input: Value =
        serde_saphyr::from_str(include_str!("../../../examples/features/relay.yaml")).unwrap();
    input["spec"].as_object_mut().unwrap().remove("grants");
    for sandbox in input["spec"]["sandboxes"]
        .as_object_mut()
        .unwrap()
        .values_mut()
    {
        sandbox["network"]
            .as_object_mut()
            .unwrap()
            .remove("grantRefs");
    }
    let document = Document::parse(input.to_string().as_bytes()).unwrap();
    let generations: Generations = [
        "workspace",
        "provider",
        "sandbox",
        "managed_gateway",
        "gateway_storage",
    ]
    .map(|key| (key.into(), "a".repeat(32)))
    .into();
    let rows = targets(&document, &generations).unwrap();

    for sandbox_name in ["openclaw", "pi", "deepagents"] {
        let sandbox_row = rows
            .iter()
            .find(|row| row.kind == "sandbox" && row.address.ends_with(&format!(".{sandbox_name}")))
            .unwrap();
        let policy_text = &sandbox_row.values["policy_json"];
        assert!(
            !policy_text.contains("collector.example.com") && !policy_text.contains("4318"),
            "{sandbox_name} must not receive an implicit OTLP network grant: {policy_text}"
        );
    }
}

#[test]
fn relay_authenticated_collector_round_trips_export_without_credential_leakage() {
    let mut input: Value =
        serde_saphyr::from_str(include_str!("../../../examples/features/relay.yaml")).unwrap();
    input["spec"].as_object_mut().unwrap().remove("grants");
    input["spec"]["integrations"] = json!({
        "otlp-collector": {
            "kind": "api",
            "endpoints": ["https://collector.example.com:4318"],
            "rules": [{"allow": {"method": "POST", "path": "/v1/traces"}}],
            "credential": {"env": "OTLP_COLLECTOR_TOKEN"},
            "sandboxEnv": "OTLP_TOKEN_PLACEHOLDER"
        }
    });
    for sandbox in input["spec"]["sandboxes"]
        .as_object_mut()
        .unwrap()
        .values_mut()
    {
        sandbox["network"]
            .as_object_mut()
            .unwrap()
            .remove("grantRefs");
        sandbox["agent"]["integrationRefs"] = json!(["otlp-collector"]);
        sandbox["harness"]["relay"]["observability"]["opentelemetry"]["endpoints"][0]["header_env"] =
            json!({"Authorization": "OTLP_TOKEN_PLACEHOLDER"});
    }

    let document = Document::parse(input.to_string().as_bytes()).unwrap();
    assert_eq!(document.credential_names(), ["OTLP_COLLECTOR_TOKEN"]);

    let exported_yaml = document.yaml().unwrap();
    let reparsed = Document::parse(exported_yaml.as_bytes()).unwrap();
    assert_eq!(reparsed, document);

    let generations: Generations = [
        "workspace",
        "provider",
        "sandbox",
        "managed_gateway",
        "gateway_storage",
    ]
    .map(|key| (key.into(), "a".repeat(32)))
    .into();
    let graph_first = compile(&document, &generations, "0.1.0").unwrap();
    let graph_reapply = compile(&reparsed, &generations, "0.1.0").unwrap();
    assert_eq!(
        graph_reapply, graph_first,
        "reapplying exported Relay config must produce an identical graph"
    );

    let rows = targets(&reparsed, &generations).unwrap();
    for sandbox_name in ["openclaw", "pi", "deepagents"] {
        let agent = rows
            .iter()
            .find(|row| row.kind == "agent" && row.address.ends_with(&format!(".{sandbox_name}")))
            .unwrap();
        let config: Value = nemoclaw_fabric::agent::compose(&agent.values).unwrap();
        assert_eq!(
            config["relay"]["observability"]["opentelemetry"]["endpoints"][0]["header_env"],
            json!({"Authorization": "OTLP_TOKEN_PLACEHOLDER"}),
            "{sandbox_name} must preserve header_env reference across export/reapply"
        );
    }
    let api_rows: Vec<_> = rows.iter().filter(|row| row.kind == "api").collect();
    assert_eq!(
        api_rows.len(),
        3,
        "each sandbox image must register the otlp-collector API integration"
    );
    let serialized = serde_json::to_string(&graph_reapply).unwrap();
    assert!(serialized.contains("OTLP_COLLECTOR_TOKEN"));
    assert!(serialized.contains("OTLP_TOKEN_PLACEHOLDER"));
    let api_resources = graph_reapply["resource"]["openshell_api"]
        .as_object()
        .expect("compiled graph must synthesize openshell_api resources for otlp-collector");
    assert_eq!(api_resources.len(), 3);
}
