// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Catalog metadata is a rule over every canonical YAML, like the example schema
//! check. Use the SDK's reference resolution instead of interpreting filenames.

use nemoclaw_sdk::config::Document;
use serde_json::{Value, json};
use std::{collections::BTreeSet, fs, path::Path};

fn set(values: &Value) -> BTreeSet<String> {
    values
        .as_array()
        .unwrap()
        .iter()
        .map(Value::to_string)
        .collect()
}

#[test]
fn catalog_covers_canonical_yaml_and_matches_declared_configuration() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let catalog: Value =
        serde_json::from_slice(&fs::read(root.join("examples/catalog.json")).unwrap()).unwrap();
    let schema: Value = serde_json::from_slice(
        &fs::read(root.join("schemas/example-catalog.schema.json")).unwrap(),
    )
    .unwrap();
    let validator = jsonschema::validator_for(&schema).unwrap();
    let errors: Vec<_> = validator
        .iter_errors(&catalog)
        .map(|error| format!("{}: {error}", error.instance_path()))
        .collect();
    assert!(errors.is_empty(), "catalog schema errors: {errors:#?}");

    let expected_paths: BTreeSet<_> = ["agents", "features", "platforms", "onboarding"]
        .into_iter()
        .flat_map(|family| crate::examples::yaml_files(&root.join("examples").join(family)))
        .map(|path| {
            assert!(path.symlink_metadata().unwrap().is_file());
            path.strip_prefix(&root)
                .unwrap()
                .to_str()
                .unwrap()
                .replace('\\', "/")
        })
        .collect();
    let mut paths = BTreeSet::new();
    for entry in catalog["examples"].as_array().unwrap() {
        let path = entry["path"].as_str().unwrap();
        assert!(
            paths.insert(path.to_owned()),
            "duplicate catalog path: {path}"
        );
        assert!(
            expected_paths.contains(path),
            "noncanonical catalog path: {path}"
        );
        let document = Document::parse(fs::File::open(root.join(path)).unwrap())
            .unwrap_or_else(|error| panic!("{path}: {error}"));
        let mut harnesses = BTreeSet::new();
        let mut models = BTreeSet::new();
        let mut external_inference = false;
        for sandbox in document.sandboxes() {
            harnesses.insert(json!(document.sandbox_harness(sandbox).unwrap().kind).to_string());
            for route in &document.sandbox_inference(sandbox).unwrap().routes {
                models.insert(json!(route.overrides.model).to_string());
                external_inference |= document
                    .sandbox_route_provider(sandbox, route)
                    .unwrap()
                    .service_ref
                    .is_none();
            }
        }
        assert_eq!(set(&entry["harnesses"]), harnesses, "{path}: harnesses");
        assert_eq!(set(&entry["models"]), models, "{path}: models");
        let gateway = serde_json::to_value(&document.spec.gateway).unwrap();
        assert_eq!(
            entry["gateway"]["management"], gateway["management"],
            "{path}: gateway management"
        );
        assert_eq!(
            entry["gateway"]["backend"].as_str().unwrap(),
            gateway["target"]
                .as_object()
                .unwrap()
                .keys()
                .next()
                .unwrap(),
            "{path}: gateway/sandbox backend"
        );

        let services: Vec<_> = document
            .spec
            .services
            .values()
            .map(|service| serde_json::to_value(service).unwrap())
            .collect();
        let hardware: BTreeSet<_> = services
            .iter()
            .filter_map(|service| service.get("hardware"))
            .map(Value::to_string)
            .collect();
        assert_eq!(
            set(&entry["hardware"]),
            hardware,
            "{path}: managed model hardware"
        );
        let managed: BTreeSet<_> = services
            .iter()
            .filter(|service| service["kind"] != "container")
            .map(|service| service["kind"].to_string())
            .collect();
        let runtimes = entry["inferenceRuntimes"].as_array().unwrap();
        let catalog_managed: BTreeSet<_> = runtimes
            .iter()
            .filter(|runtime| runtime["management"] == "managed")
            .map(|runtime| runtime["runtime"].to_string())
            .collect();
        assert_eq!(
            catalog_managed, managed,
            "{path}: managed inference runtimes"
        );
        assert_eq!(
            runtimes
                .iter()
                .any(|runtime| runtime["management"] == "external"),
            external_inference,
            "{path}: external inference runtimes (software is curated from the walkthrough)"
        );
    }
    assert_eq!(
        paths, expected_paths,
        "catalog must cover every canonical YAML exactly once"
    );
}
