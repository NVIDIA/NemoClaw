// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! A managed Docker or Podman gateway renders `spec.gateway.config`, in the
//! OpenShell chart's `gatewayConfig` format, into the gateway's TOML file
//! beside the keys NemoClaw owns.

use nemoclaw_sdk::{
    compile::{Generations, runtime_targets},
    config::Document,
    managed::Spec,
};
use serde_json::{Value, json};

fn managed(driver: &str, config: Option<Value>) -> Result<Document, String> {
    let mut value: Value =
        serde_saphyr::from_str(include_str!("../../../examples/agents/fabric.yaml")).unwrap();
    value["spec"]["gateway"] = json!({"management": "managed"});
    if driver == "podman" {
        value["spec"]["gateway"]["target"] =
            json!({"podman": {"engine": "unix:///run/user/1000/podman/podman.sock"}});
    }
    if let Some(config) = config {
        value["spec"]["gateway"]["config"] = config;
    }
    Document::parse(value.to_string().as_bytes()).map_err(|error| error.to_string())
}

fn gateway_toml(document: &Document) -> toml::Value {
    let generations: Generations = [("managed_gateway".into(), "a".repeat(32))].into();
    let targets = runtime_targets(document, &generations).unwrap();
    let target = targets
        .iter()
        .find(|t| t.kind == "managed_gateway")
        .unwrap();
    let spec = Spec::from_gateway_row(&target.kind, &target.values).unwrap();
    toml::from_str(&spec.gateway_config("/owned").unwrap()).unwrap()
}

#[test]
fn claude_code_guard_selects_the_inference_destination_added_by_nemoclaw() {
    use nemoclaw_sdk::image_runtime::policy_input;
    use openshell_core::host_pattern::HostSelector;

    let document = Document::parse(
        include_bytes!("../../../examples/agents/claude-code-telemetry-guard.yaml").as_slice(),
    )
    .unwrap();
    let gateway = gateway_toml(&document);
    let service = &gateway["openshell"]["supervisor"]["middleware"][0];
    let input = policy_input(&document, document.sandbox("assistant").unwrap()).unwrap();
    let policy = input.explicit.unwrap().to_proto().unwrap();
    assert!(
        policy.network_policies.is_empty(),
        "unexpected extra egress"
    );
    let guard = policy
        .network_middlewares
        .values()
        .find(|entry| Some(entry.middleware.as_str()) == service["name"].as_str())
        .expect("the sandbox must bind the registered service");
    assert_eq!(guard.on_error, "fail_closed");
    let hosts = guard.endpoints.as_ref().unwrap();
    let selector = HostSelector::new(&hosts.include, &hosts.exclude).unwrap();
    let destinations: Vec<_> = input
        .managed
        .iter()
        .flat_map(|rule| &rule.endpoints)
        .collect();
    assert_eq!(destinations.len(), 1);
    let host = destinations[0].host.as_deref().unwrap();
    assert!(selector.matches(host), "{host} would bypass the guard");
}

#[test]
fn authored_tables_reach_the_gateway_file_beside_owned_keys() {
    for driver in ["docker", "podman"] {
        let document = managed(
            driver,
            Some(json!({
                format!("openshell.drivers.{driver}"): {"allow_driver_config": true},
                format!("openshell.drivers.{driver}.resource_admission.required_labels"): {
                    "team.example/attachable": "true"
                },
                "openshell.gateway": {
                    "log_level": "debug",
                    "otlp": {"endpoint": "http://collector.example:4317"}
                },
                "openshell.supervisor.middleware": [{"name": "audit"}, {"name": "trace"}]
            })),
        )
        .unwrap();
        let config = gateway_toml(&document);
        let openshell = &config["openshell"];
        let section = &openshell["drivers"][driver];
        assert_eq!(
            section["allow_driver_config"].as_bool(),
            Some(true),
            "{driver}"
        );
        assert_eq!(
            section["resource_admission"]["required_labels"]["team.example/attachable"].as_str(),
            Some("true"),
            "{driver}"
        );
        assert!(section["supervisor_image"].as_str().is_some(), "{driver}");
        assert_eq!(openshell["gateway"]["log_level"].as_str(), Some("debug"));
        assert_eq!(
            openshell["gateway"]["otlp"]["endpoint"].as_str(),
            Some("http://collector.example:4317")
        );
        assert_eq!(
            openshell["gateway"]["compute_driver"].as_str(),
            Some(driver)
        );
        assert_eq!(openshell["gateway"]["disable_tls"].as_bool(), Some(true));
        let middleware = openshell["supervisor"]["middleware"].as_array().unwrap();
        assert_eq!(middleware.len(), 2);
        assert_eq!(middleware[1]["name"].as_str(), Some("trace"));
    }
}

#[test]
fn without_authored_tables_only_owned_keys_are_written() {
    for driver in ["docker", "podman"] {
        let config = gateway_toml(&managed(driver, None).unwrap());
        let openshell = config["openshell"].as_table().unwrap();
        assert_eq!(
            openshell.keys().collect::<Vec<_>>(),
            ["drivers", "gateway", "version"],
            "{driver}"
        );
        assert!(
            config["openshell"]["drivers"][driver]
                .get("allow_driver_config")
                .is_none()
        );
    }
}

#[test]
fn keys_nemoclaw_owns_are_rejected_in_either_form() {
    for (driver, config, key) in [
        (
            "docker",
            json!({"openshell.gateway": {"disable_tls": false}}),
            "openshell.gateway.disable_tls",
        ),
        (
            "docker",
            json!({"openshell": {"gateway": {"compute_driver": "vm"}}}),
            "openshell.gateway.compute_driver",
        ),
        (
            "docker",
            json!({"openshell.gateway.gateway_jwt": {"kid_path": "/kid"}}),
            "openshell.gateway.gateway_jwt.kid_path",
        ),
        (
            "docker",
            json!({"openshell.gateway.auth": {"allow_unauthenticated_users": false}}),
            "openshell.gateway.auth.allow_unauthenticated_users",
        ),
        (
            "docker",
            json!({"openshell.drivers.docker": {"sandbox_label": "other"}}),
            "openshell.drivers.docker.sandbox_label",
        ),
        (
            "podman",
            json!({"openshell.drivers.podman": {"socket_path": "/run/podman.sock"}}),
            "openshell.drivers.podman.socket_path",
        ),
        (
            "podman",
            json!({"openshell": {"version": 3}}),
            "openshell.version",
        ),
    ] {
        let error = managed(driver, Some(config)).unwrap_err();
        assert!(error.contains("spec.gateway.config"), "{error}");
        assert!(error.contains(key), "{key}: {error}");
    }
}

#[test]
fn a_table_defined_twice_is_rejected() {
    let error = managed(
        "docker",
        Some(json!({
            "openshell.gateway": {"otlp": {"endpoint": "http://a:4317"}},
            "openshell.gateway.otlp": {"service_name": "gateway"}
        })),
    )
    .unwrap_err();
    assert!(error.contains("openshell.gateway.otlp"), "{error}");
}

#[test]
fn tables_must_be_maps_or_lists_of_maps() {
    for config in [
        json!({"openshell.gateway": "debug"}),
        json!({"openshell.supervisor.middleware": ["audit"]}),
        json!({"openshell..gateway": {"log_level": "debug"}}),
    ] {
        let error = managed("docker", Some(config.clone())).unwrap_err();
        assert!(error.contains("spec.gateway.config"), "{config}: {error}");
    }
}

#[test]
fn an_external_gateway_takes_no_config() {
    let mut value: Value =
        serde_saphyr::from_str(include_str!("../../../examples/agents/fabric.yaml")).unwrap();
    value["spec"]["gateway"]["config"] = json!({"openshell.gateway": {"log_level": "debug"}});
    let error = Document::parse(value.to_string().as_bytes())
        .unwrap_err()
        .to_string();
    // The position is the key's, which the message never shows.
    assert!(
        error.starts_with("spec.gateway (line ")
            && error.contains("unknown fields are not allowed"),
        "{error}"
    );
}

#[test]
fn docker_delivers_the_destination_ca_to_the_gateway_without_changing_storage() {
    let mut input: Value = serde_saphyr::from_str(include_str!(
        "../../../examples/platforms/docker/gateway-only.yaml"
    ))
    .unwrap();
    let generations: Generations = [("managed_gateway".into(), "a".repeat(32))].into();
    let compile = |document: &Document| {
        nemoclaw_sdk::compile::compile_runtime(document, &generations, "0.1.0").unwrap()
    };
    let without = compile(&Document::parse(input.to_string().as_bytes()).unwrap());
    input["spec"]["gateway"]["target"]["docker"]["additionalCaBundle"] =
        json!({"env": "DESKTOP_CA_FILE"});
    let document = Document::parse(input.to_string().as_bytes()).expect("a Docker destination CA");
    assert!(
        document
            .plan_credential_names()
            .contains(&"DESKTOP_CA_FILE")
    );
    assert_eq!(
        Document::parse(document.yaml().unwrap().as_bytes()).unwrap(),
        document
    );
    let graph = compile(&document);
    let gateway = &graph["resource"]["docker_container"]["managed_gateway_runtime"];
    let mountpoint = "${openshell_gateway_storage.runtime.mountpoint}";
    assert_eq!(
        gateway["mounts"][1]["target"], mountpoint,
        "keep the existing gateway state at the short socket path"
    );
    assert_eq!(
        gateway["mounts"][1]["volume_options"][0]["subpath"],
        "state"
    );
    let staged = format!("{mountpoint}/openshell/network-supervisor");
    assert!(
        gateway["volumes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|bind| bind["host_path"] == staged && bind["container_path"] == staged)
    );
    assert_eq!(
        graph["data"]["openshell_docker_gateway_runtime"]["managed_gateway_runtime"]["mountpoint"],
        mountpoint
    );
    assert_eq!(
        graph["data"]["openshell_docker_gateway_runtime"]["managed_gateway_runtime"]["additional_ca_bundle_env"],
        "DESKTOP_CA_FILE"
    );
    assert!(gateway["upload"].as_array().unwrap().iter().any(|file|
        file["content"] == "${data.openshell_docker_gateway_runtime.managed_gateway_runtime.additional_ca_bundle}"
        && file["permissions"] == "0444"
    ), "Docker must install a read-only copy before starting the gateway");
    assert_eq!(
        graph["resource"]["openshell_gateway_storage"],
        without["resource"]["openshell_gateway_storage"]
    );
    let target = &mut input["spec"]["gateway"]["target"];
    *target = json!({"podman": target["docker"].take()});
    target["podman"]["engine"] = json!("unix:///run/user/1000/podman/podman.sock");
    let error = Document::parse(input.to_string().as_bytes()).unwrap_err();
    assert!(error.to_string().contains("podman"), "{error}");
}

#[test]
fn docker_reserves_the_destination_ca_setting_even_when_the_bundle_is_omitted() {
    for config in [
        json!({"openshell.supervisor.network": {"additional_ca_bundle": "/other"}}),
        json!({"openshell": {"supervisor": {"network": {"additional_ca_bundle": "/other"}}}}),
        json!({"openshell.drivers.podman": {"additional_ca_bundle": "/other"}}),
    ] {
        let error = managed("docker", Some(config)).unwrap_err();
        assert!(error.contains("additional_ca_bundle"), "{error}");
    }
}
