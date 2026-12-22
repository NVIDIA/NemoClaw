// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! On Docker and Podman, the plan pulls each sandbox image through the Docker
//! provider, with the logins `spec.registries` selects, before the reads that
//! need its catalog label: an image the engine doesn't hold yet defers them.

use nemoclaw_sdk::{
    compile::{Generations, compile},
    config::Document,
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

fn generations() -> Generations {
    [
        "workspace",
        "provider",
        "sandbox",
        "ollama",
        "managed_gateway",
        "inference_service",
        "kubernetes_gateway",
        "kubernetes_storage",
    ]
    .map(|kind| (kind.into(), "a".repeat(32)))
    .into()
}

fn graph(value: &Value) -> (Document, Value) {
    let document = Document::parse(value.to_string().as_bytes()).unwrap();
    let graph = compile(&document, &generations(), "0.1.0").unwrap();
    (document, graph)
}

fn example(text: &str) -> Value {
    serde_saphyr::from_str(text).unwrap()
}

/// Docker and Podman gateways whose engine holds the sandbox images.
fn local_gateways() -> Vec<Value> {
    let mut external = example(include_str!(
        "../../../examples/agents/fabric-openclaw.yaml"
    ));
    external["spec"]["gateway"]["target"]["docker"]["engine"] =
        "unix:///var/run/docker.sock".into();
    let mut managed = example(include_str!(
        "../../../examples/agents/fabric-openclaw.yaml"
    ));
    managed["spec"]["gateway"] = serde_json::json!({
        "management": "managed",
        "target": {"docker": {
            "port": 17681,
            "engine": "unix:///var/run/docker.sock",
            "networkCIDR": "172.30.250.0/24",
        }},
    });
    let podman = example(include_str!(
        "../../../examples/platforms/podman/managed-podman.yaml"
    ));
    vec![external, managed, podman]
}

#[test]
fn a_docker_sandbox_image_is_pulled_before_the_reads_that_need_it() {
    for value in local_gateways() {
        let (document, graph) = graph(&value);
        let example = document.metadata.name.clone();
        let sandbox = document.sandbox("assistant").unwrap();
        let reference = &sandbox.image.ref_;
        let pulls: Vec<(&String, &Value)> = graph["resource"]["docker_image"]
            .as_object()
            .unwrap()
            .iter()
            .filter(|(_, image)| image["name"] == reference.as_str())
            .collect();
        let [(pull, image)] = pulls.as_slice() else {
            panic!("expected one pull of {reference}: {pulls:?}");
        };
        assert_eq!(image["keep_locally"], true);
        assert!(image["provider"].as_str().unwrap().starts_with("docker."));
        let image_id = format!("${{docker_image.{pull}.image_id}}");

        // Discovery still reads at plan time, and accepts an image the
        // engine doesn't hold yet.
        let reads = &graph["data"]["fabric_harnesses"];
        let accepts = |read: &Value| read["lifecycle"]["postcondition"][1]["condition"].clone();
        assert_eq!(
            accepts(&reads["sandbox_assistant"]),
            "${self.runtime_json != \"\" || self.status == \"unavailable\" || startswith(coalesce(jsondecode(self.observation_json).reason, \"\"), \"Cannot connect to engine\")}"
        );
        assert!(reads["sandbox_assistant"].get("image_id").is_none());
        // The reads the sandbox and its agent use wait for the pull, and
        // require the runtime the pulled image declares.
        let acquired = &reads["sandbox_assistant_acquired"];
        assert_eq!(acquired["image_id"], image_id.as_str());
        assert_eq!(acquired["image"], reads["sandbox_assistant"]["image"]);
        assert_eq!(accepts(acquired), "${self.runtime_json != \"\"}");
        let harnesses = &graph["data"]["fabric_harness"];
        let harness = &harnesses[format!("{}_acquired", sandbox.name)];
        assert_eq!(harness["image_id"], image_id.as_str());
        assert_eq!(harness["image"], reads["sandbox_assistant"]["image"]);
        assert!(harnesses.get(sandbox.name).is_none());
        let resources = graph["resource"].to_string();
        assert!(
            resources.contains("data.fabric_harnesses.sandbox_assistant_acquired."),
            "{example}"
        );
        assert!(
            !resources.contains("data.fabric_harnesses.sandbox_assistant."),
            "{example}"
        );
    }
}

/// Every resource and read address in `graph`, with the addresses each one
/// names in `depends_on` or an expression.
fn dependencies(graph: &Value) -> BTreeMap<String, BTreeSet<String>> {
    let mut nodes = BTreeMap::new();
    for (prefix, block) in [("", &graph["resource"]), ("data.", &graph["data"])] {
        for (kind, instances) in block.as_object().into_iter().flatten() {
            for (name, body) in instances.as_object().into_iter().flatten() {
                nodes.insert(format!("{prefix}{kind}.{name}"), body.to_string());
            }
        }
    }
    let named = |text: &str, address: &str| {
        text.match_indices(address).any(|(at, _)| {
            !text[at + address.len()..].starts_with(|next: char| {
                next.is_ascii_alphanumeric() || next == '_' || next == '-'
            })
        })
    };
    nodes
        .iter()
        .map(|(address, text)| {
            let names = nodes
                .keys()
                .filter(|other| *other != address && named(text, other))
                .cloned()
                .collect();
            (address.clone(), names)
        })
        .collect()
}

/// Whether `from` waits on `on`, directly or through other nodes.
fn waits_on(graph: &BTreeMap<String, BTreeSet<String>>, from: &str, on: &str) -> bool {
    let mut seen = BTreeSet::new();
    let mut pending = vec![from.to_owned()];
    while let Some(address) = pending.pop() {
        for next in graph.get(&address).into_iter().flatten() {
            if next == on {
                return true;
            }
            if seen.insert(next.clone()) {
                pending.push(next.clone());
            }
        }
    }
    false
}

/// A pull that fails, or an image whose Fabric metadata doesn't fit the
/// sandbox, leaves nothing to destroy: only other pulls run before the image's
/// read succeeds, so no gateway, storage, or agent configuration is created.
#[test]
fn nothing_but_image_pulls_is_created_before_every_sandbox_image_is_read() {
    for value in local_gateways() {
        let (document, graph) = graph(&value);
        let example = document.metadata.name.clone();
        let dependencies = dependencies(&graph);
        let acquired = "data.fabric_harnesses.sandbox_assistant_acquired";
        assert!(dependencies.contains_key(acquired), "{example}");
        let early: Vec<&String> = dependencies
            .keys()
            .filter(|address| {
                !address.starts_with("data.") && !address.starts_with("docker_image.")
            })
            .filter(|address| !waits_on(&dependencies, address, acquired))
            .collect();
        assert!(early.is_empty(), "{example}: {early:?}");
    }
}

#[test]
fn a_kubernetes_sandbox_reads_its_metadata_bundle_without_a_pull() {
    let (_, graph) = graph(&example(include_str!(
        "../../../examples/platforms/kubernetes/managed-development.yaml"
    )));
    assert!(graph["resource"].get("docker_image").is_none());
    let reads = &graph["data"]["fabric_harnesses"];
    assert_eq!(
        reads["sandbox_assistant"]["lifecycle"]["postcondition"][1]["condition"],
        "${self.runtime_json != \"\"}"
    );
    assert!(reads.get("sandbox_assistant_acquired").is_none());
}
