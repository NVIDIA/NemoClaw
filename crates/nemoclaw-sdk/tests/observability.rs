// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use nemoclaw_sdk::{
    compile::{Generations, compile, runtime_targets, targets},
    config::Document,
    fabric_capabilities::{Support, assess_fabric, requirements_for_sandbox},
    fabric_catalog::FabricCatalog,
    managed::{GATEWAY_KIND, Spec},
};
use serde_json::{Value, json};

fn hermes_launch(input: &Value) -> (Value, Value, String) {
    let document = Document::parse(input.to_string().as_bytes()).unwrap();
    let generations: Generations = [
        "workspace",
        "provider",
        "sandbox",
        GATEWAY_KIND,
        "container_service",
    ]
    .map(|key| (key.into(), "a".repeat(32)))
    .into();
    let requirements =
        requirements_for_sandbox(&document, document.sandbox("assistant").unwrap()).unwrap();
    let report = assess_fabric(FabricCatalog::bundled_ref(), &requirements);
    assert_eq!(report.status, Support::Supported, "{:?}", report.checks);

    let rows = targets(&document, &generations).unwrap();
    let row = |kind: &str| &rows.iter().find(|r| r.kind == kind).unwrap().values;
    let agent = nemoclaw_fabric::agent::compose(row("agent")).unwrap();
    let runtime = runtime_targets(&document, &generations).unwrap();
    let gateway = runtime.iter().find(|r| r.kind == GATEWAY_KIND).unwrap();
    let spec = Spec::from_gateway_row(&gateway.kind, &gateway.values).unwrap();
    let config: Value = toml::from_str(&spec.gateway_config("/owned").unwrap()).unwrap();
    (agent, config, row("sandbox")["policy_json"].clone())
}

#[test]
fn docker_hermes_routes_relay_through_the_supervisor_without_adding_egress() {
    let mut input = crate::support::example("platforms/docker/relay-hermes/deployment.yaml");
    let (agent, gateway, policy) = hermes_launch(&input);
    assert_eq!(agent["telemetry"]["providers"], json!({"relay": {}}));
    let observability = &agent["relay"]["observability"];
    assert_eq!(observability["enable_full_payloads"], false);
    assert_eq!(observability["insecure_http_hosts"], json!(["192.0.0.8"]));
    let otel = &observability["opentelemetry"];
    assert_eq!(otel["enabled"], true);
    let [endpoint] = otel["endpoints"].as_array().unwrap().as_slice() else {
        panic!("expected one trace exporter");
    };
    assert_eq!(endpoint["type"], "openinference");
    assert_eq!(endpoint["transport"], "http_binary");
    assert_eq!(endpoint["endpoint"], "http://192.0.0.8:4318/v1/traces");
    assert_eq!(
        gateway["openshell"]["gateway"]["otlp"],
        json!({"agent": {
            "enabled": true,
            "endpoint": "http://127.0.0.1:14318",
            "protocol": "http/protobuf"
        }})
    );

    // Opt out without changing the image, tool selection, or inference route.
    let harness = input["spec"]["sandboxes"]["assistant"]["harness"]
        .as_object_mut()
        .unwrap();
    harness.remove("telemetry");
    harness.remove("relay");
    input["spec"]["gateway"]
        .as_object_mut()
        .unwrap()
        .remove("config");
    let (plain_agent, plain_gateway, plain_policy) = hermes_launch(&input);
    assert_eq!(policy, plain_policy);
    assert!(plain_agent.get("telemetry").is_none());
    assert!(plain_agent.get("relay").is_none());
    assert!(plain_gateway["openshell"]["gateway"].get("otlp").is_none());
}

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
