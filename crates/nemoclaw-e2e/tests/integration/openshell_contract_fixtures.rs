// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The openshell provider's contract fixtures are the OpenShell resources the
//! SDK compiles for each example with an external gateway. This test fails
//! when they differ; set NEMOCLAW_REGENERATE_FIXTURES=1 to rewrite them.
//! Fixture basenames must be ASCII and unique ignoring case so they stay
//! distinct on case-insensitive and Unicode-normalizing filesystems.

use nemoclaw_sdk::{compile, config::Document};
use serde_json::{Map, Value, json};
use std::{collections::BTreeMap, fs, path::Path};

const FIXTURES: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../openshell-provider/tests/contract/fixtures"
);

/// The fixture for `document`, or `None` when its OpenShell resources need
/// more than the fake gateway: a managed gateway, Kubernetes, or a credential
/// read from a managed service's container.
fn fixture(mut document: Document) -> Option<String> {
    if document.spec.gateway.as_managed().is_some()
        || document.spec.gateway.as_kubernetes().is_some()
    {
        return None;
    }
    document.defaults();
    let generations: compile::Generations = ["workspace", "provider", "sandbox"]
        .map(|kind| (kind.into(), "a".repeat(32)))
        .into();
    let graph = compile::compile(&document, &generations, "0.1.0").ok()?;
    // Fabric capabilities supply each sandbox's runtime binding; the fixture
    // states the binding the fake images declare.
    let mut encoded = serde_json::to_string(&graph["resource"]).unwrap();
    if encoded.contains("managedService") {
        return None;
    }
    for (name, sandbox) in &document.spec.sandboxes {
        let kind = sandbox.harness.as_ref().map_or_else(
            || "nvidia.fabric.openclaw".to_owned(),
            |harness| harness.kind.to_string(),
        );
        let binding = nemoclaw_e2e::image_runtime::binding(&kind);
        let launch = serde_json::to_string(
            &serde_json::to_string(&binding.launch(&sandbox.agent.name)).unwrap(),
        )
        .unwrap();
        // On Docker the sandbox takes them from the read after its image pull.
        for read in [
            format!("sandbox_{name}"),
            format!("sandbox_{name}_acquired"),
        ] {
            encoded = encoded
                .replace(
                    &format!("\"${{jsondecode(data.fabric_harnesses.{read}.binaries_json)}}\""),
                    &serde_json::to_string(&binding.binaries()).unwrap(),
                )
                .replace(
                    &format!("\"${{data.fabric_harnesses.{read}.launch_json}}\""),
                    &launch.replace("${", "$${"),
                );
        }
    }
    let mut resources = Map::new();
    let compiled: Value = serde_json::from_str(&encoded).unwrap();
    for (kind, bodies) in compiled.as_object().unwrap() {
        // OpenShell objects, and the agent configurations that replace their
        // sandboxes; the gateway installation types have their own contract
        // tests.
        if !(kind.starts_with("openshell_") || kind == "terraform_data")
            || nemoclaw_openshell::installation_type(nemoclaw_openshell::object_kind(kind))
                .is_some()
        {
            continue;
        }
        let mut bodies = bodies.clone();
        for body in bodies.as_object_mut().unwrap().values_mut() {
            // The contract test tears down as the SDK does, without the
            // deployment's protection against accidental destroy.
            if let Some(lifecycle) = body.get_mut("lifecycle").and_then(Value::as_object_mut) {
                lifecycle.remove("prevent_destroy");
            }
            if let Some(depends) = body.get_mut("depends_on").and_then(Value::as_array_mut) {
                depends.retain(|address| {
                    address.as_str().is_some_and(|address| {
                        let kind = address
                            .trim_start_matches("data.")
                            .split('.')
                            .next()
                            .unwrap_or_default();
                        kind.starts_with("openshell_")
                            && nemoclaw_openshell::installation_type(
                                nemoclaw_openshell::object_kind(kind),
                            )
                            .is_none()
                    })
                });
                if depends.is_empty() {
                    body.as_object_mut().unwrap().remove("depends_on");
                }
            }
        }
        resources.insert(kind.clone(), bodies);
    }
    // Objects carry the gateway's ref literally; they reach the same fake
    // gateway, which takes no credentials.
    let mut resources = Value::Object(resources);
    for bodies in resources.as_object_mut().unwrap().values_mut() {
        for body in bodies.as_object_mut().unwrap().values_mut() {
            if let Some(gateway) = body
                .get_mut("gateway")
                .filter(|gateway| gateway["type"] == "openshell_gateway")
            {
                for attribute in [
                    "credential_env",
                    "tls_ca_env",
                    "tls_certificate_env",
                    "tls_key_env",
                    "kubernetes",
                ] {
                    gateway[attribute] = json!("");
                }
                gateway["endpoint"] = json!("${var.endpoint}");
            }
        }
    }
    let text = resources.to_string();
    assert!(
        !text.contains("data.fabric_") && !text.contains("nemoclaw_"),
        "the fixture references types the openshell provider does not serve: {text}"
    );
    // The fake gateway takes no credentials; fixtures reach it at var.endpoint.
    let mut gateway_reads = graph["data"]["openshell_gateway"].clone();
    for read in gateway_reads.as_object_mut().unwrap().values_mut() {
        let read = read.as_object_mut().unwrap();
        for attribute in [
            "endpoint",
            "credential_env",
            "tls_ca_env",
            "tls_certificate_env",
            "tls_key_env",
            "kubernetes",
        ] {
            read.remove(attribute);
        }
        read.insert("endpoint".into(), json!("${var.endpoint}"));
    }
    let mut openshell = graph["terraform"]["required_providers"]["openshell"].clone();
    openshell.as_object_mut().unwrap().remove("version");
    let fixture = json!({
        "terraform": {
            "required_providers": {"openshell": openshell},
        },
        "variable": {"endpoint": {"type": "string"}, "destroying": {"default": false}},
        "provider": {"openshell": {"destroy": "${var.destroying}"}},
        "data": {"openshell_gateway": gateway_reads},
        "resource": resources,
    });
    Some(serde_json::to_string_pretty(&fixture).unwrap() + "\n")
}

fn collect_yaml(directory: &Path, paths: &mut Vec<std::path::PathBuf>) {
    for entry in fs::read_dir(directory).unwrap() {
        let entry = entry.unwrap();
        let kind = entry.file_type().unwrap();
        let path = entry.path();
        if kind.is_dir() {
            collect_yaml(&path, paths);
        } else if kind.is_file()
            && path
                .extension()
                .is_some_and(|extension| extension == "yaml")
        {
            paths.push(path);
        }
    }
}

#[test]
fn finds_nested_yaml_without_following_directory_links() {
    let root = tempfile::tempdir().unwrap();
    let nested = root.path().join("nested");
    fs::create_dir(&nested).unwrap();
    let yaml = nested.join("example.yaml");
    fs::write(&yaml, "").unwrap();
    fs::write(nested.join("README.md"), "").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(root.path(), nested.join("loop")).unwrap();
    let mut paths = Vec::new();
    collect_yaml(root.path(), &mut paths);
    assert_eq!(paths, [yaml]);
}

fn insert_fixture(expected: &mut BTreeMap<String, String>, path: &Path, fixture: String) {
    let name = path.file_stem().unwrap().to_str().unwrap();
    assert!(
        name.is_ascii(),
        "contract fixture name must be ASCII: {}",
        path.display()
    );
    let name = format!("{name}.tf.json");
    // These names share an output directory on case-insensitive filesystems.
    assert!(
        !expected
            .keys()
            .any(|existing| existing.eq_ignore_ascii_case(&name)),
        "duplicate contract fixture {name} from {}",
        path.display()
    );
    expected.insert(name, fixture);
}

#[test]
#[should_panic(expected = "duplicate contract fixture example.tf.json")]
fn rejects_same_fixture_name_across_directories() {
    let mut expected = BTreeMap::new();
    for path in ["agents/example.yaml", "features/nested/example.yaml"] {
        insert_fixture(&mut expected, Path::new(path), String::new());
    }
}

#[test]
#[should_panic(expected = "duplicate contract fixture EXAMPLE.tf.json")]
fn rejects_fixture_names_that_differ_only_in_ascii_case() {
    let mut expected = BTreeMap::new();
    for path in ["agents/example.yaml", "features/nested/EXAMPLE.yaml"] {
        insert_fixture(&mut expected, Path::new(path), String::new());
    }
}

#[test]
fn rejects_non_ascii_fixture_names_without_changing_existing_fixtures() {
    let original = BTreeMap::from([("existing.tf.json".into(), "original".into())]);
    for path in [
        "agents/Äpfel.yaml",
        "features/nested/äpfel.yaml",
        "agents/caf\u{e9}.yaml",
        "features/nested/cafe\u{301}.yaml",
    ] {
        let mut expected = original.clone();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            insert_fixture(&mut expected, Path::new(path), String::new());
        }));
        assert!(
            result.is_err(),
            "non-ASCII fixture name was accepted: {path}"
        );
        assert_eq!(expected, original);
    }
}

#[test]
fn preserves_case_in_distinct_fixture_names() {
    let mut expected = BTreeMap::new();
    insert_fixture(
        &mut expected,
        Path::new("agents/Example.yaml"),
        "first".into(),
    );
    insert_fixture(
        &mut expected,
        Path::new("features/nested/Other.yaml"),
        "second".into(),
    );
    assert_eq!(
        expected,
        BTreeMap::from([
            ("Example.tf.json".into(), "first".into()),
            ("Other.tf.json".into(), "second".into()),
        ])
    );
}

#[test]
fn openshell_contract_fixtures_match_what_the_sdk_compiles() {
    let examples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples");
    let mut expected = BTreeMap::new();
    let mut paths = Vec::new();
    for directory in ["agents", "features"] {
        collect_yaml(&examples.join(directory), &mut paths);
    }
    paths.sort();
    for path in paths {
        let document = Document::parse(fs::read(&path).unwrap().as_slice()).unwrap();
        if let Some(fixture) = fixture(document) {
            insert_fixture(&mut expected, &path, fixture);
        }
    }
    if std::env::var_os("NEMOCLAW_REGENERATE_FIXTURES").is_some() {
        fs::remove_dir_all(FIXTURES).ok();
        fs::create_dir_all(FIXTURES).unwrap();
        for (name, fixture) in &expected {
            fs::write(Path::new(FIXTURES).join(name), fixture).unwrap();
        }
    }
    let actual: BTreeMap<String, String> = fs::read_dir(FIXTURES)
        .unwrap()
        .map(|entry| {
            let path = entry.unwrap().path();
            (
                path.file_name().unwrap().to_string_lossy().into_owned(),
                fs::read_to_string(&path).unwrap(),
            )
        })
        .collect();
    assert_eq!(
        actual.keys().collect::<Vec<_>>(),
        expected.keys().collect::<Vec<_>>(),
        "regenerate with NEMOCLAW_REGENERATE_FIXTURES=1"
    );
    for (name, fixture) in &expected {
        assert!(
            actual[name] == *fixture,
            "{name} is stale; regenerate with NEMOCLAW_REGENERATE_FIXTURES=1"
        );
    }
}
