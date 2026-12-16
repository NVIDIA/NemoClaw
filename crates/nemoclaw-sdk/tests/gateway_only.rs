// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! A deployment without sandboxes: NemoClaw installs the gateway, and any
//! services, and applications create sandboxes through OpenShell's API.
use nemoclaw_sdk::{
    compile::{Generations, compile},
    config::Document,
};
use serde_json::{Value, json};

const EXAMPLE: &str = include_str!("../../../examples/platforms/docker/gateway-only.yaml");

fn generations() -> Generations {
    [
        "workspace",
        "provider",
        "sandbox",
        "managed_gateway",
        "kubernetes_gateway",
        "kubernetes_storage",
    ]
    .map(|name| (name.into(), "a".repeat(32)))
    .into()
}

/// On Docker and on Kubernetes, the graph installs the managed gateway and
/// the workspace that holds the deployment's objects on it, and creates no
/// sandbox, agent, or provider.
#[test]
fn a_deployment_without_sandboxes_compiles_to_its_gateway_and_workspace() {
    let docker: Value = serde_saphyr::from_str(EXAMPLE).unwrap();
    let mut kubernetes = docker.clone();
    kubernetes["spec"]["gateway"] = json!({
        "management": "managed",
        "target": {"kubernetes": {
            "namespace": "agents",
            "authentication": {"profile": "development"}
        }}
    });
    for (value, gateway) in [
        (docker, "docker_container.managed_gateway_runtime"),
        (kubernetes, "helm_release.gateway"),
    ] {
        let document = Document::parse(value.to_string().as_bytes()).unwrap();
        let graph = compile(&document, &generations(), "0.1.0").unwrap();
        let resources = &graph["resource"];
        let (kind, name) = gateway.split_once('.').unwrap();
        assert!(resources[kind][name].is_object(), "{gateway}");
        assert!(resources["openshell_workspace"]["deployment"].is_object());
        for kind in [
            "openshell_sandbox",
            "openshell_inference",
            "openshell_api",
            "fabric_agent",
            "terraform_data",
        ] {
            assert!(resources.get(kind).is_none(), "{kind}: {}", resources[kind]);
        }
    }
}

/// Only an empty `sandboxes` map deploys none. A document that lost the map
/// is refused, rather than applied as one that deletes every sandbox.
#[test]
fn a_document_without_a_sandboxes_map_is_refused() {
    let mut value: Value = serde_saphyr::from_str(EXAMPLE).unwrap();
    value["spec"].as_object_mut().unwrap().remove("sandboxes");
    let error = Document::parse(value.to_string().as_bytes()).unwrap_err();
    assert!(error.to_string().contains("sandboxes"), "{error}");
}
