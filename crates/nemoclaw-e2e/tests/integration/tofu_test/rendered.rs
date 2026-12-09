// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Each project `nemoclaw compile` writes configures what the SDK's compiled
//! graph configures. OpenTofu reads both: the HCL project, and the graph with
//! the project's variables and locals in the JSON syntax. A plan that targets
//! nothing records each configuration without reading data sources or
//! configuring providers, so no engine or gateway is needed, and the two
//! configurations must match. Their defaults give the variables and locals the
//! graph's own values, and the scenarios run their assertions against the HCL.

use super::{GENERATIONS, input, references, test_files, tofu};
use nemoclaw_sdk::{compile, config::Document, project};
use nemoclaw_test_fixtures::Bundle;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
async fn written_projects_configure_what_their_graphs_configure() {
    let bundle = Arc::new(Bundle::from_env());
    let sdk_bundle = nemoclaw_sdk::bundle::Bundle::open(bundle.root()).unwrap();
    let version = sdk_bundle.manifest.version.clone();
    let generations: compile::Generations =
        GENERATIONS.map(|kind| (kind.into(), "a".repeat(32))).into();
    let mut documents: BTreeMap<String, (Document, Value)> = BTreeMap::new();
    for (_, text) in test_files() {
        for module in references(&text) {
            let Some(super::Input::Document(path)) = input(&module) else {
                continue;
            };
            let document = Document::parse(fs::read(&path).unwrap().as_slice()).unwrap();
            if project::check(&document).is_err() {
                continue;
            }
            let graph = compile::compile(&document, &generations, &version).unwrap();
            documents.insert(module, (document, graph));
        }
    }
    assert!(
        !documents.is_empty(),
        "no scenario applies a document compile writes"
    );
    let cancel = nemoclaw_sdk::CancellationToken::new();
    let mut requirements = serde_json::Map::new();
    for (_, graph) in documents.values() {
        requirements.extend(
            graph["terraform"]["required_providers"]
                .as_object()
                .unwrap()
                .clone(),
        );
    }
    let schemas = project::schemas(
        &sdk_bundle,
        &json!({"terraform": {"required_providers": requirements}}),
        &cancel,
    )
    .await
    .unwrap();

    let directory = tempfile::tempdir().unwrap();
    let configuration = directory.path().join("providers.tfrc");
    fs::write(
        &configuration,
        format!(
            "provider_installation {{\n  filesystem_mirror {{\n    path = {:?}\n  }}\n}}\n",
            bundle.root().join("providers"),
        ),
    )
    .unwrap();
    let mut environment: BTreeMap<String, String> = [
        ("PATH", std::env::var("PATH").unwrap_or_default()),
        ("HOME", directory.path().display().to_string()),
        ("TF_CLI_CONFIG_FILE", configuration.display().to_string()),
        ("TF_IN_AUTOMATION", "1".into()),
        ("CHECKPOINT_DISABLE", "1".into()),
    ]
    .map(|(name, value)| (name.to_owned(), value))
    .into();
    super::add_platform_environment(&mut environment);
    let environment = Arc::new(environment);
    let limit = Arc::new(tokio::sync::Semaphore::new(8));
    let mut checks = tokio::task::JoinSet::new();
    for (module, (document, graph)) in documents {
        let mut written = project::render(&document, &graph, &schemas)
            .unwrap_or_else(|error| panic!("{module}: {error}"));
        project::format(&sdk_bundle, &mut written, &cancel)
            .await
            .unwrap_or_else(|error| panic!("{module}: {error}"));
        let lifted = project::lifted(&document, &graph).unwrap();
        let root = directory.path().join(module.replace('/', "-"));
        fs::create_dir_all(root.join("hcl")).unwrap();
        fs::create_dir_all(root.join("json")).unwrap();
        for (name, text) in &written.files {
            fs::write(root.join("hcl").join(name), text).unwrap();
        }
        fs::write(root.join("json").join("main.tf.json"), lifted.to_string()).unwrap();
        let (bundle, environment, limit) = (bundle.clone(), environment.clone(), limit.clone());
        checks.spawn(async move {
            let _permit = limit.acquire().await.unwrap();
            let hcl = configured(&bundle, &root.join("hcl"), &environment, false).await;
            let json = configured(&bundle, &root.join("json"), &environment, true).await;
            let differences = differences(&json, &hcl, String::new());
            (module, differences)
        });
    }
    let mut failures = Vec::new();
    while let Some(checked) = checks.join_next().await {
        let (module, differences) = checked.unwrap();
        if !differences.is_empty() {
            failures.push(format!("{module}:\n  {}", differences.join("\n  ")));
        }
    }
    failures.sort();
    assert!(
        failures.is_empty(),
        "written projects configure other than their graphs:\n{}",
        failures.join("\n")
    );
}

/// The configuration OpenTofu reads from `directory`, normalized, and with its
/// resources in address order.
async fn configured(
    bundle: &Bundle,
    directory: &Path,
    environment: &BTreeMap<String, String>,
    json_syntax: bool,
) -> Value {
    let (initialized, output) = tofu(
        bundle,
        directory,
        environment,
        ["init", "-input=false", "-no-color"],
    )
    .await;
    assert!(
        initialized,
        "{}: tofu init failed:\n{output}",
        directory.display()
    );
    // A target that names nothing plans nothing, so nothing is read.
    let (planned, output) = tofu(
        bundle,
        directory,
        environment,
        [
            "plan",
            "-input=false",
            "-no-color",
            "-refresh=false",
            "-target=terraform_data.nemoclaw_compile_nothing",
            "-out=configuration.plan",
        ],
    )
    .await;
    assert!(
        planned,
        "{}: tofu plan failed:\n{output}",
        directory.display()
    );
    let (shown, output) = tofu(
        bundle,
        directory,
        environment,
        ["show", "-json", "configuration.plan"],
    )
    .await;
    assert!(
        shown,
        "{}: tofu show failed:\n{output}",
        directory.display()
    );
    let plan: Value = serde_json::from_str(&output).unwrap();
    let mut configuration = plan["configuration"].clone();
    normalize(&mut configuration, json_syntax);
    if let Some(resources) = configuration["root_module"]["resources"].as_array_mut() {
        resources.sort_by(|a, b| a["address"].as_str().cmp(&b["address"].as_str()));
    }
    configuration
}

/// An expression with references keeps no constant value. The JSON syntax
/// reports each string as its template source, as a constant value: a
/// template with interpolations isn't constant, and a constant one is
/// reported with the escapes its value lacks.
fn normalize(value: &mut Value, json_syntax: bool) {
    match value {
        Value::Object(fields) => {
            if fields.contains_key("references") {
                fields.remove("constant_value");
            }
            if json_syntax && let Some(Value::String(source)) = fields.get("constant_value") {
                let escapes = [("$${", "${"), ("%%{", "%{")];
                let mut unescaped = source.clone();
                for (escape, _) in escapes {
                    unescaped = unescaped.replace(escape, "");
                }
                if unescaped.contains("${") || unescaped.contains("%{") {
                    fields.remove("constant_value");
                } else {
                    let mut value = source.clone();
                    for (escape, literal) in escapes {
                        value = value.replace(escape, literal);
                    }
                    fields.insert("constant_value".into(), Value::String(value));
                }
            }
            for field in fields.values_mut() {
                normalize(field, json_syntax);
            }
        }
        Value::Array(items) => {
            for item in items {
                normalize(item, json_syntax);
            }
        }
        _ => {}
    }
}

/// Where `actual` differs from `expected`, as JSON paths, the first ten.
fn differences(expected: &Value, actual: &Value, path: String) -> Vec<String> {
    let mut found = Vec::new();
    collect(expected, actual, path, &mut found);
    found.truncate(10);
    found
}

fn collect(expected: &Value, actual: &Value, path: String, found: &mut Vec<String>) {
    if found.len() >= 10 {
        return;
    }
    match (expected, actual) {
        (Value::Object(expected), Value::Object(actual)) => {
            let keys: std::collections::BTreeSet<&String> =
                expected.keys().chain(actual.keys()).collect();
            for key in keys {
                collect(
                    expected.get(key).unwrap_or(&Value::Null),
                    actual.get(key).unwrap_or(&Value::Null),
                    format!("{path}.{key}"),
                    found,
                );
            }
        }
        (Value::Array(expected), Value::Array(actual)) if expected.len() == actual.len() => {
            for (index, (expected, actual)) in expected.iter().zip(actual).enumerate() {
                collect(expected, actual, format!("{path}[{index}]"), found);
            }
        }
        (expected, actual) if expected != actual => {
            found.push(format!("{path}: graph {expected}, HCL {actual}"));
        }
        _ => {}
    }
}

/// The bundled CLI writes a project once, into a new directory: the files by
/// concern and a README, with credential names but no values. It refuses a
/// directory that already has files, and a managed Kubernetes gateway, and
/// leaves both as they were.
#[test]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
fn the_cli_writes_a_project_once_and_refuses_managed_clusters() {
    let bundle = Bundle::from_env();
    let cli = bundle
        .root()
        .join("bin")
        .join(nemoclaw_sdk::bundle::executable("nemoclaw"));
    let directory = tempfile::tempdir().unwrap();
    let compile = |document: &Path, output: &Path| {
        std::process::Command::new(&cli)
            .args(["--progress", "off", "compile"])
            .arg(document)
            .arg("--output")
            .arg(output)
            .env(
                "NVIDIA_INFERENCE_API_KEY",
                "fixture-credential-never-written",
            )
            .output()
            .unwrap()
    };
    let project = directory.path().join("project");
    let written = compile(
        &Path::new(super::CASES).join("docker-openclaw-nvidia.yaml"),
        &project,
    );
    assert!(
        written.status.success(),
        "{}",
        String::from_utf8_lossy(&written.stderr)
    );
    let mut files: Vec<String> = fs::read_dir(&project)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    files.sort();
    for expected in [
        "README.md",
        "gateway.tf",
        "sandboxes.tf",
        "variables.tf",
        "versions.tf",
    ] {
        assert!(files.iter().any(|file| file == expected), "{files:?}");
    }
    let text: String = files
        .iter()
        .map(|file| fs::read_to_string(project.join(file)).unwrap())
        .collect();
    assert!(text.contains("NVIDIA_INFERENCE_API_KEY"));
    assert!(!text.contains("fixture-credential-never-written"));
    let stdout = String::from_utf8_lossy(&written.stdout);
    assert!(stdout.contains("README.md"), "{stdout}");

    // Again into the same directory: refused, and nothing changes.
    let before: Vec<(String, String)> = files
        .iter()
        .map(|file| {
            (
                file.clone(),
                fs::read_to_string(project.join(file)).unwrap(),
            )
        })
        .collect();
    let again = compile(
        &Path::new(super::CASES).join("docker-openclaw-nvidia.yaml"),
        &project,
    );
    assert_eq!(again.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&again.stderr).contains("already has files"));
    for (file, text) in before {
        assert_eq!(
            fs::read_to_string(project.join(&file)).unwrap(),
            text,
            "{file}"
        );
    }

    // A managed Kubernetes gateway: refused before anything is written.
    let cluster = directory.path().join("cluster");
    let refused = compile(
        &Path::new(super::EXAMPLES).join("gtc-dc/kubernetes-amd64.yaml"),
        &cluster,
    );
    assert_eq!(refused.status.code(), Some(1));
    assert!(
        String::from_utf8_lossy(&refused.stderr)
            .contains("a managed Kubernetes or OpenShift gateway's configuration depends on")
    );
    assert!(!cluster.exists());
}

const SDK_FIXTURES: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../nemoclaw-sdk/tests/fixtures/config"
);

/// The synthetic overlays that reach optional compiler-emitted attributes
/// compile cleanly across apply, teardown, and runtime stages, emit every
/// targeted attribute, and assemble into the root validation module without
/// provider or variable conflicts.
#[test]
fn optional_attribute_overlays_compile_for_validation() {
    let graphs = compile_documents(synthetic_documents(), "0.1.0");
    assert!(
        !graphs.is_empty(),
        "no synthetic documents compiled for OpenTofu validation"
    );
    assert_optional_attributes_covered(&graphs);

    let workspace = tempfile::tempdir().unwrap();
    let labels = write_validation_workspace(workspace.path(), &graphs);
    assert_eq!(labels.len(), graphs.len());
}

fn assert_optional_attributes_covered(graphs: &[(String, Value)]) {
    let has_resource_attr = |kind: &str, attr: &str| {
        graphs.iter().any(|(_, graph)| {
            graph["resource"][kind]
                .as_object()
                .is_some_and(|instances| instances.values().any(|body| body.get(attr).is_some()))
        })
    };
    let has_data_attr = |kind: &str, attr: &str| {
        graphs.iter().any(|(_, graph)| {
            graph["data"][kind]
                .as_object()
                .is_some_and(|instances| instances.values().any(|body| body.get(attr).is_some()))
        })
    };

    for (kind, attr) in [
        ("openshell_sandbox", "gpu_count"),
        ("openshell_sandbox", "cpu"),
        ("openshell_sandbox", "memory"),
        ("openshell_sandbox", "policy_authority"),
        ("openshell_api", "path_template"),
        ("openshell_api", "policy_authority"),
        ("openshell_inference", "policy_authority"),
        ("openshell_podman_gateway", "image_pull_policy"),
        ("openshell_podman_gateway", "gateway_config"),
        ("openshell_gateway_storage", "image_pull_policy"),
        ("openshell_kubernetes_storage", "environment"),
        ("openshell_kubernetes_auth", "environment"),
        ("openshell_kubernetes_gateway", "environment"),
    ] {
        assert!(
            has_resource_attr(kind, attr),
            "compiled validation corpus must exercise resource {kind}.{attr}"
        );
    }

    for (kind, attr) in [
        ("host_container_health", "runtime_status"),
        ("vllm_runtime", "gpu_count"),
        ("ollama_runtime", "gpu_count"),
        ("vllm_nim_runtime", "gpu_count"),
        ("vllm_llama_cpp_runtime", "gpu_count"),
    ] {
        assert!(
            has_data_attr(kind, attr),
            "compiled validation corpus must exercise data.{kind}.{attr}"
        );
    }
}

/// Every checked-in example, E2E case, SDK config fixture, and
/// optional-attribute overlay validates cleanly through the bundle's pinned
/// OpenTofu and providers across apply, teardown, and runtime graphs, with no
/// live fixtures or network access.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
async fn compiled_graphs_validate_against_the_bundled_providers() {
    let bundle = Bundle::from_env();
    let sdk_bundle = nemoclaw_sdk::bundle::Bundle::open(bundle.root()).unwrap();
    let graphs = compile_documents(validation_documents(), &sdk_bundle.manifest.version);
    assert!(
        !graphs.is_empty(),
        "no documents compiled for OpenTofu validation"
    );
    assert_optional_attributes_covered(&graphs);

    let (failures, mutated_rejected) =
        validate_graphs_with_tofu(&bundle.tofu(), &bundle.root().join("providers"), &graphs).await;
    assert!(
        failures.is_empty(),
        "compiled graphs failed OpenTofu validation ({} failures):\n{}",
        failures.len(),
        failures.join("\n")
    );
    assert!(
        mutated_rejected,
        "tofu validate must reject a renamed sandbox attribute"
    );
}

/// Validate every compiled graph in one `tofu init` + `tofu validate -json`
/// run by mounting each graph as a child module and hoisting deduplicated
/// provider configurations into the root module via `providers` /
/// `configuration_aliases`, so OpenTofu starts each provider binary once
/// across the entire corpus instead of once per graph.
async fn validate_graphs_with_tofu(
    tofu_bin: &Path,
    providers_mirror: &Path,
    graphs: &[(String, Value)],
) -> (Vec<String>, bool) {
    let directory = tempfile::tempdir().unwrap();
    let configuration = directory.path().join("providers.tfrc");
    fs::write(
        &configuration,
        format!(
            "provider_installation {{\n  filesystem_mirror {{\n    path = {:?}\n  }}\n}}\n",
            providers_mirror,
        ),
    )
    .unwrap();
    let data_dir = directory.path().join("data");
    let root_dir = directory.path().join("root");
    let labels = write_validation_workspace(&root_dir, graphs);

    let mut environment: BTreeMap<String, String> = [
        ("PATH", std::env::var("PATH").unwrap_or_default()),
        ("HOME", directory.path().display().to_string()),
        ("TF_CLI_CONFIG_FILE", configuration.display().to_string()),
        ("TF_DATA_DIR", data_dir.display().to_string()),
        ("TF_IN_AUTOMATION", "1".into()),
        ("CHECKPOINT_DISABLE", "1".into()),
    ]
    .map(|(name, value)| (name.to_owned(), value))
    .into();
    super::add_platform_environment(&mut environment);

    let (initialized, output) = run_bundled_tofu(
        tofu_bin,
        &root_dir,
        &environment,
        ["init", "-input=false", "-no-color"],
    )
    .await;
    assert!(initialized, "tofu init failed:\n{output}");

    let (valid, stdout, stderr) =
        run_bundled_tofu_split(tofu_bin, &root_dir, &environment, ["validate", "-json"]).await;
    let report: Value = serde_json::from_str(&stdout).unwrap_or_else(|error| {
        panic!(
            "tofu validate -json produced invalid JSON ({error}):\nstdout:\n{stdout}\nstderr:\n{stderr}"
        )
    });
    let mut failures = Vec::new();
    if let Some(diagnostics) = report["diagnostics"].as_array() {
        for diagnostic in diagnostics {
            if diagnostic["severity"].as_str() != Some("error") {
                continue;
            }
            let filename = diagnostic["range"]["filename"]
                .as_str()
                .unwrap_or("<unknown>");
            let label = filename
                .replace('\\', "/")
                .strip_prefix("modules/")
                .and_then(|rest| rest.split('/').next())
                .and_then(|key| labels.get(key))
                .cloned()
                .unwrap_or_else(|| filename.to_owned());
            let summary = diagnostic["summary"].as_str().unwrap_or("error");
            let detail = diagnostic["detail"].as_str().unwrap_or("");
            let address = diagnostic["address"]
                .as_str()
                .or_else(|| diagnostic["snippet"]["context"].as_str())
                .unwrap_or("");
            if address.is_empty() {
                failures.push(format!("{label}: {summary}: {detail}"));
            } else {
                failures.push(format!("{label} ({address}): {summary}: {detail}"));
            }
        }
    }
    if (!valid || report["valid"].as_bool() != Some(true)) && failures.is_empty() {
        failures.push(format!("tofu validate failed:\n{stdout}\n{stderr}"));
    }
    failures.sort();

    let mut graph = graphs
        .iter()
        .find_map(|(_, graph)| {
            graph["resource"]["openshell_sandbox"]
                .as_object()
                .is_some()
                .then(|| graph.clone())
        })
        .expect("corpus must contain an openshell_sandbox graph");
    let (_, sandbox) = graph["resource"]["openshell_sandbox"]
        .as_object_mut()
        .unwrap()
        .iter_mut()
        .next()
        .unwrap();
    let sandbox = sandbox.as_object_mut().unwrap();
    let image = sandbox
        .remove("image")
        .expect("openshell_sandbox must set image");
    sandbox.insert("container_image".into(), image);

    let mutated_dir = directory.path().join("mutated");
    fs::create_dir_all(&mutated_dir).unwrap();
    fs::copy(
        root_dir.join(".terraform.lock.hcl"),
        mutated_dir.join(".terraform.lock.hcl"),
    )
    .unwrap();
    fs::write(mutated_dir.join("main.tf.json"), graph.to_string()).unwrap();
    let (mutated_valid, mutated_stdout, mutated_stderr) =
        run_bundled_tofu_split(tofu_bin, &mutated_dir, &environment, ["validate", "-json"]).await;
    let mutated_report: Value = serde_json::from_str(&mutated_stdout).unwrap_or_else(|error| {
        panic!(
            "mutated tofu validate -json produced invalid JSON ({error}):\nstdout:\n{mutated_stdout}\nstderr:\n{mutated_stderr}"
        )
    });
    let mutated_rejected = !mutated_valid
        && mutated_report["diagnostics"]
            .as_array()
            .is_some_and(|diagnostics| {
                diagnostics.iter().any(|diagnostic| {
                    diagnostic["severity"].as_str() == Some("error")
                        && diagnostic["detail"]
                            .as_str()
                            .is_some_and(|detail| detail.contains("container_image"))
                })
            });

    (failures, mutated_rejected)
}

fn write_validation_workspace(
    root_dir: &Path,
    graphs: &[(String, Value)],
) -> BTreeMap<String, String> {
    fs::create_dir_all(root_dir).unwrap();

    let mut root_requirements = serde_json::Map::new();
    let mut root_variables = serde_json::Map::new();
    // Deduplicate identical (provider_name, canonical_config_json) pairs into
    // root-level aliased provider blocks (`p0`, `p1`, ...).
    let mut provider_aliases: BTreeMap<(String, String), String> = BTreeMap::new();
    let mut root_providers: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut register_provider =
        |name: &str, mut config: serde_json::Map<String, Value>| -> String {
            let canonical = Value::Object(config.clone()).to_string();
            provider_aliases
                .entry((name.to_owned(), canonical))
                .or_insert_with(|| {
                    let list = root_providers.entry(name.to_owned()).or_default();
                    let alias = format!("p{}", list.len());
                    config.insert("alias".into(), json!(alias));
                    list.push(Value::Object(config));
                    alias
                })
                .clone()
        };
    let mut modules = serde_json::Map::new();
    let mut labels = BTreeMap::new();

    for (index, (label, original)) in graphs.iter().enumerate() {
        let mut graph = original.clone();
        let key = format!("g{index}");

        let mut required_names = Vec::new();
        if let Some(required) = graph
            .pointer("/terraform/required_providers")
            .and_then(Value::as_object)
        {
            for (name, spec) in required {
                required_names.push(name.clone());
                if let Some(existing) = root_requirements.insert(name.clone(), spec.clone()) {
                    assert_eq!(
                        existing, *spec,
                        "{label}: conflicting requirement for provider {name}"
                    );
                }
            }
        }

        let mut call = serde_json::Map::new();
        call.insert("source".into(), json!(format!("./modules/{key}")));

        if let Some(variables) = graph.get("variable").and_then(Value::as_object) {
            for (name, spec) in variables {
                if let Some(existing) = root_variables.insert(name.clone(), spec.clone()) {
                    assert_eq!(
                        existing, *spec,
                        "{label}: conflicting variable declaration for {name}"
                    );
                }
                if spec.get("default").is_none() {
                    call.insert(name.clone(), json!(format!("${{var.{name}}}")));
                }
            }
        }

        let mut passed_providers = serde_json::Map::new();
        let mut hoisted_names = BTreeSet::new();
        if let Some(provider_map) = graph
            .as_object_mut()
            .and_then(|object| object.remove("provider"))
            .and_then(|value| match value {
                Value::Object(map) => Some(map),
                _ => None,
            })
        {
            let mut unhoisted = serde_json::Map::new();
            for (name, value) in provider_map {
                let declared = graph
                    .pointer(&format!("/terraform/required_providers/{name}"))
                    .is_some();
                if !declared {
                    unhoisted.insert(name, value);
                    continue;
                }
                hoisted_names.insert(name.clone());
                let entries: Vec<Value> = match value {
                    Value::Array(items) => items,
                    other => vec![other],
                };
                let mut child_aliases: Vec<String> = Vec::new();
                for entry in entries {
                    let Value::Object(mut config) = entry else {
                        panic!("{label}: provider {name} entry must be an object");
                    };
                    let child_alias = config
                        .remove("alias")
                        .and_then(|alias| alias.as_str().map(str::to_owned));
                    let root_alias = register_provider(&name, config);
                    let child_ref = match child_alias {
                        Some(alias) => {
                            let qualified = format!("{name}.{alias}");
                            child_aliases.push(qualified.clone());
                            qualified
                        }
                        None => name.clone(),
                    };
                    passed_providers.insert(child_ref, json!(format!("{name}.{root_alias}")));
                }
                if !child_aliases.is_empty() {
                    graph["terraform"]["required_providers"][&name]["configuration_aliases"] =
                        json!(child_aliases);
                }
            }
            if !unhoisted.is_empty() {
                graph["provider"] = Value::Object(unhoisted);
            }
        }
        // Bind required providers that rely on an implicit empty provider block.
        for name in required_names {
            if hoisted_names.insert(name.clone()) {
                let root_alias = register_provider(&name, serde_json::Map::new());
                passed_providers.insert(name.clone(), json!(format!("{name}.{root_alias}")));
            }
        }
        if !passed_providers.is_empty() {
            call.insert("providers".into(), Value::Object(passed_providers));
        }

        let module_dir = root_dir.join("modules").join(&key);
        fs::create_dir_all(&module_dir).unwrap();
        fs::write(module_dir.join("main.tf.json"), graph.to_string()).unwrap();

        modules.insert(key.clone(), Value::Object(call));
        labels.insert(key, label.clone());
    }

    let mut root_config = serde_json::Map::new();
    root_config.insert(
        "terraform".into(),
        json!({"required_providers": root_requirements}),
    );
    if !root_variables.is_empty() {
        root_config.insert("variable".into(), Value::Object(root_variables));
    }
    root_config.insert(
        "provider".into(),
        Value::Object(
            root_providers
                .into_iter()
                .map(|(name, configs)| (name, Value::Array(configs)))
                .collect(),
        ),
    );
    root_config.insert("module".into(), Value::Object(modules));
    fs::write(
        root_dir.join("main.tf.json"),
        Value::Object(root_config).to_string(),
    )
    .unwrap();

    labels
}

/// Run the bundle's pinned OpenTofu directly (never Terraform, because compiled
/// graphs belong to the SDK's bundled engine).
async fn run_bundled_tofu<const N: usize>(
    executable: &Path,
    directory: &Path,
    environment: &BTreeMap<String, String>,
    args: [&str; N],
) -> (bool, String) {
    let (ok, stdout, stderr) =
        run_bundled_tofu_split(executable, directory, environment, args).await;
    (ok, format!("{stdout}{stderr}"))
}

async fn run_bundled_tofu_split<const N: usize>(
    executable: &Path,
    directory: &Path,
    environment: &BTreeMap<String, String>,
    args: [&str; N],
) -> (bool, String, String) {
    let mut command = tokio::process::Command::new(executable);
    command
        .args(args)
        .current_dir(directory)
        .env_clear()
        .envs(environment)
        .kill_on_drop(true);
    let result = tokio::time::timeout(Duration::from_secs(120), command.output())
        .await
        .expect("tofu exceeded 120 s")
        .unwrap();
    (
        result.status.success(),
        String::from_utf8_lossy(&result.stdout).into_owned(),
        String::from_utf8_lossy(&result.stderr).into_owned(),
    )
}

fn compile_documents(documents: Vec<(String, Document)>, version: &str) -> Vec<(String, Value)> {
    let generations: compile::Generations = GENERATIONS
        .into_iter()
        .chain(["container_service"])
        .map(|kind| (kind.into(), "a".repeat(32)))
        .collect();
    let mut seen = BTreeSet::new();
    let mut graphs = Vec::new();
    let mut push = |label: String, graph: Value| {
        if seen.insert(graph.to_string()) {
            graphs.push((label, graph));
        }
    };

    for (label, document) in documents {
        let apply = compile::compile(&document, &generations, version)
            .unwrap_or_else(|error| panic!("compile {label}: {error}"));
        let established = compiled_resource_addresses(&apply);
        push(format!("{label} (apply)"), apply);

        let teardown = compile::compile_teardown(&document, &generations, version, &established)
            .unwrap_or_else(|error| panic!("compile_teardown {label}: {error}"));
        let had_retained = !teardown.retained.is_empty();
        push(format!("{label} (teardown)"), teardown.graph);

        if had_retained {
            let empty =
                compile::compile_teardown(&document, &generations, version, &BTreeSet::new())
                    .unwrap_or_else(|error| panic!("compile_teardown empty {label}: {error}"));
            push(format!("{label} (teardown-empty)"), empty.graph);
        }

        if document.has_runtime() {
            let runtime = compile::compile_runtime(&document, &generations, version)
                .unwrap_or_else(|error| panic!("compile_runtime {label}: {error}"));
            push(format!("{label} (runtime)"), runtime);
        }
    }
    graphs
}

fn compiled_resource_addresses(graph: &Value) -> BTreeSet<String> {
    let mut addresses = BTreeSet::new();
    if let Some(resources) = graph.get("resource").and_then(Value::as_object) {
        for (kind, instances) in resources {
            if let Some(instances) = instances.as_object() {
                for name in instances.keys() {
                    addresses.insert(format!("{kind}.{name}"));
                }
            }
        }
    }
    addresses
}

fn validation_documents() -> Vec<(String, Document)> {
    let workspace_root = Path::new(super::EXAMPLES).parent().unwrap();
    let mut documents = Vec::new();
    for directory in [
        Path::new(super::EXAMPLES),
        Path::new(super::CASES),
        Path::new(SDK_FIXTURES),
    ] {
        for path in yaml_files(directory) {
            let label = path
                .strip_prefix(workspace_root)
                .unwrap_or(&path)
                .display()
                .to_string();
            let document = Document::parse(fs::read(&path).unwrap().as_slice())
                .unwrap_or_else(|error| panic!("parse {label}: {error}"));
            documents.push((label, document));
        }
    }
    documents.extend(synthetic_documents());
    documents
}

fn yaml_files(directory: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for entry in fs::read_dir(directory).unwrap() {
        let entry = entry.unwrap();
        // Event aliases are covered through their canonical platform files.
        if entry.file_name() == "gtc-dc" {
            continue;
        }
        let path = entry.path();
        if entry.file_type().unwrap().is_dir() {
            files.extend(yaml_files(&path));
        } else if path
            .extension()
            .is_some_and(|ext| ext == "yaml" || ext == "yml")
        {
            files.push(path);
        }
    }
    files.sort();
    files
}

fn synthetic_documents() -> Vec<(String, Document)> {
    let parse = |label: &str, value: &Value| {
        (
            label.to_owned(),
            Document::parse(value.to_string().as_bytes())
                .unwrap_or_else(|error| panic!("parse {label}: {error}")),
        )
    };
    let load = |base: &Path, relative: &str| -> Value {
        let text = fs::read_to_string(base.join(relative)).unwrap();
        serde_saphyr::from_str(&text).unwrap()
    };
    let examples = Path::new(super::EXAMPLES);
    let cases = Path::new(super::CASES);
    let fixtures = Path::new(SDK_FIXTURES);

    // Optional OpenShell attributes not covered by checked-in examples:
    // managed APF policy_authority across sandbox/API/inference, sandbox
    // compute limits, and path-templated API authentication.
    let mut managed_apf = load(
        examples,
        "platforms/docker/ollama/dgx-spark/managed-hermes.yaml",
    );
    managed_apf["spec"]["gateway"]["policyAuthority"] = json!({
        "apf": {
            "registration": "managed",
            "endpoint": "https://host.docker.internal:18202",
            "tls": {"ca": {"env": "APF_CA_FILE"}}
        }
    });
    managed_apf["spec"]["sandboxes"]["assistant"]["gpus"] = json!(1);
    managed_apf["spec"]["sandboxes"]["assistant"]["cpu"] = json!("2");
    managed_apf["spec"]["sandboxes"]["assistant"]["memory"] = json!("4Gi");
    managed_apf["spec"]["sandboxes"]["assistant"]["integrations"] = json!({
        "telegram": {
            "kind": "api",
            "endpoints": ["https://api.telegram.org"],
            "credential": {"env": "TELEGRAM_BOT_TOKEN"},
            "sandboxEnv": "TELEGRAM_BOT_TOKEN",
            "authStyle": "path",
            "pathTemplate": "/bot{credential}"
        }
    });
    managed_apf["spec"]["sandboxes"]["assistant"]["agent"]["integrationRefs"] = json!(["telegram"]);

    // External gateway with bearer + mTLS credentials and webSearch.
    let mut external_mtls = load(examples, "agents/fabric-openclaw.yaml");
    external_mtls["spec"]["gateway"]["endpoint"] = json!("https://gateway.example.com:8443");
    external_mtls["spec"]["gateway"]["credential"] = json!({"env": "GATEWAY_TOKEN"});
    external_mtls["spec"]["gateway"]["tls"] = json!({
        "ca": {"env": "GATEWAY_CA"},
        "certificate": {"env": "GATEWAY_CLIENT_CERT"},
        "key": {"env": "GATEWAY_CLIENT_KEY"}
    });
    external_mtls["spec"]["sandboxes"]["assistant"]["integrations"] = json!({
        "search": {
            "kind": "webSearch",
            "provider": "brave",
            "credential": {"env": "SEARCH_KEY"}
        }
    });
    external_mtls["spec"]["sandboxes"]["assistant"]["agent"]["integrationRefs"] = json!(["search"]);

    // Optional Podman gateway attributes: image_pull_policy and gateway_config.
    let mut managed_podman = load(examples, "platforms/podman/managed-podman.yaml");
    managed_podman["spec"]["gateway"]["target"]["podman"]["imagePullPolicy"] =
        json!("IfNotPresent");
    managed_podman["spec"]["gateway"]["config"] = json!({
        "openshell.gateway": {"log_level": "debug"}
    });

    // Optional Kubernetes environment list across storage, auth, and gateway.
    let mut managed_k8s = load(examples, "platforms/kubernetes/managed-development.yaml");
    managed_k8s["spec"]["gateway"]["target"]["kubernetes"]["environment"] = json!(["AWS_PROFILE"]);

    // Optional host_container_health.runtime_status.
    let mut container_status = load(examples, "features/application-container.yaml");
    container_status["spec"]["services"]["application"]["readiness"] = json!({
        "runtimeStatus": "/ready",
        "timeoutSeconds": 120
    });

    let mut docs = vec![
        parse("synthetic-managed-apf", &managed_apf),
        parse("synthetic-external-mtls-search", &external_mtls),
        parse("synthetic-managed-podman", &managed_podman),
        parse("synthetic-managed-k8s-env", &managed_k8s),
        parse("synthetic-container-runtime-status", &container_status),
    ];

    // Optional gpu_count across every container-based inference runtime data source.
    for (label, base, relative, service_name) in [
        ("synthetic-vllm-gpu-devices", fixtures, "spark.yaml", "qwen"),
        (
            "synthetic-ollama-gpu-devices",
            fixtures,
            "managed-ollama.yaml",
            "ollama-server",
        ),
        (
            "synthetic-nim-gpu-devices",
            cases,
            "docker-openclaw-nim.yaml",
            "local-nim",
        ),
        (
            "synthetic-llama-cpp-gpu-devices",
            cases,
            "docker-openclaw-llama-cpp.yaml",
            "qwen",
        ),
    ] {
        let mut config = load(base, relative);
        config["spec"]["services"][service_name]["container"] = json!({"gpuDevices": ["0"]});
        docs.push(parse(label, &config));
    }

    docs
}
