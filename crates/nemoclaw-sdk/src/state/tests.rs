// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn container_generations_survive_reopen_and_service_removal() {
    let mut document = crate::config::Document::parse(
        include_str!("../../tests/fixtures/config/managed-ollama.yaml").as_bytes(),
    )
    .unwrap();
    document.spec.services.insert(
        "application".into(),
        serde_json::from_value(serde_json::json!({
            "kind": "container",
            "image": format!("example.invalid/application@sha256:{}", "a".repeat(64)),
        }))
        .unwrap(),
    );
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path()).unwrap();
    let record = Record::new(document.clone()).unwrap();
    store.save(&record).unwrap();
    assert_eq!(store.load().unwrap().unwrap(), record);
    drop(store);

    let store = Store::open(directory.path()).unwrap();
    let mut reopened = store.load().unwrap().unwrap();
    assert_eq!(reopened, record);
    document.spec.services.remove("application");
    reopened.allocate_missing_generations(&document).unwrap();
    reopened.begin_apply(&document, BTreeMap::new());
    reopened.finish_apply();
    store.save(&reopened).unwrap();
    assert_eq!(store.load().unwrap().unwrap(), reopened);
}

#[cfg(unix)]
#[test]
fn dropping_store_releases_lock_while_a_duplicate_descriptor_remains_open() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path()).unwrap();
    // Model the shared open file description inherited by a concurrent spawn
    // before exec closes the child's copy, without depending on spawn timing.
    let inherited = store.lock.try_clone().unwrap();
    assert!(Store::open(directory.path()).is_err());
    drop(store);

    let reopened = Store::open(directory.path())
        .expect("dropping the store must release ownership even while a duplicate remains open");
    assert!(Store::open(directory.path()).is_err());
    drop(inherited);
    assert!(
        Store::open(directory.path()).is_err(),
        "closing the old descriptor must not unlock the new owner"
    );
    drop(reopened);
    Store::open(directory.path()).unwrap();
}

#[test]
fn lock_excludes_other_operations_and_atomic_intent_survives_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    assert!(Store::open(dir.path()).is_err());
    assert!(store.load().unwrap().is_none());
    let document = crate::config::Document::parse(
        include_str!("../../tests/fixtures/config/local.yaml").as_bytes(),
    )
    .unwrap();
    let record = Record::new(document).unwrap();
    store.save(&record).unwrap();
    assert_eq!(store.load().unwrap().unwrap(), record);
    drop(store);
    assert_eq!(
        Store::open(dir.path()).unwrap().load().unwrap().unwrap(),
        record
    );
}
/// The first save that changes the record an operation loaded keeps that record
/// as `intent.json.backup`. Saving the loaded record unchanged leaves an earlier
/// backup, and later saves in the operation leave the backup alone.
#[test]
fn the_first_save_that_changes_the_loaded_record_keeps_it_as_the_backup() {
    let dir = tempfile::tempdir().unwrap();
    let (intent, backup) = (
        dir.path().join("intent.json"),
        dir.path().join("intent.json.backup"),
    );
    let document = crate::config::Document::parse(
        include_str!("../../tests/fixtures/config/local.yaml").as_bytes(),
    )
    .unwrap();
    Store::open(dir.path())
        .unwrap()
        .save(&Record::new(document).unwrap())
        .unwrap();
    std::fs::write(&backup, "earlier backup").unwrap();
    let loaded = std::fs::read(&intent).unwrap();

    let store = Store::open(dir.path()).unwrap();
    let mut record = store.load().unwrap().unwrap();
    store.save(&record).unwrap();
    assert_eq!(
        std::fs::read(&backup).unwrap(),
        b"earlier backup",
        "saving the loaded record unchanged replaced the earlier backup"
    );
    record.mark_succeeded();
    store.save(&record).unwrap();
    assert_eq!(
        std::fs::read(&backup).unwrap(),
        loaded,
        "the first change didn't keep the loaded record"
    );
    std::fs::write(&backup, "first backup").unwrap();
    record.begin_destroy();
    store.save(&record).unwrap();
    assert_eq!(
        std::fs::read(&backup).unwrap(),
        b"first backup",
        "a later save in the operation rewrote the backup"
    );
}
#[test]
fn corrupt_intent_is_not_an_empty_deployment() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    std::fs::write(dir.path().join("intent.json"), "{broken").unwrap();
    assert!(store.load().is_err());
    assert_eq!(
        std::fs::read_to_string(dir.path().join("intent.json")).unwrap(),
        "{broken"
    );
}
#[test]
fn intent_from_another_release_is_refused_unchanged_whatever_it_holds() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let document = crate::config::Document::parse(
        include_str!("../../tests/fixtures/config/local.yaml").as_bytes(),
    )
    .unwrap();
    let mut record = serde_json::to_value(Record::new(document).unwrap()).unwrap();
    // Another release's record may hold anything this release can't read.
    record["document"] = serde_json::json!(42);
    for version in [RECORD_VERSION - 1, RECORD_VERSION + 1] {
        record["version"] = version.into();
        let bytes = serde_json::to_vec(&record).unwrap();
        let path = dir.path().join("intent.json");
        std::fs::write(&path, &bytes).unwrap();
        assert_eq!(
            store.load().unwrap_err().to_string(),
            format!(
                "deployment state was written by a different NemoClaw release (intent record \
                 version {version}; this release reads {RECORD_VERSION}); keep using the CLI \
                 bundle that created the deployment, or destroy it with that bundle and create \
                 a new deployment; state retained"
            ),
            "version {version}"
        );
        assert_eq!(std::fs::read(path).unwrap(), bytes, "version {version}");
    }
}

/// SHA-256 of the intent record's JSON Schema, without the annotations that
/// don't change what a record holds: descriptions, titles, examples, comments,
/// and extensions.
fn record_format_fingerprint() -> String {
    use sha2::{Digest, Sha256};
    fn structure(schema: &mut serde_json::Value) {
        let Some(object) = schema.as_object_mut() else {
            return;
        };
        object.retain(|keyword, _| {
            !matches!(
                keyword.as_str(),
                "description" | "title" | "examples" | "$comment"
            ) && !keyword.starts_with("x-")
        });
        for (keyword, child) in object.iter_mut() {
            match keyword.as_str() {
                "properties" | "patternProperties" | "$defs" | "dependentSchemas" => {
                    for schema in child
                        .as_object_mut()
                        .into_iter()
                        .flat_map(|map| map.values_mut())
                    {
                        structure(schema);
                    }
                }
                "allOf" | "anyOf" | "oneOf" | "prefixItems" => {
                    for schema in child.as_array_mut().into_iter().flatten() {
                        structure(schema);
                    }
                }
                "items"
                | "additionalProperties"
                | "propertyNames"
                | "contains"
                | "not"
                | "if"
                | "then"
                | "else" => structure(child),
                _ => {}
            }
        }
    }
    let mut schema = schemars::generate::SchemaSettings::draft2020_12()
        .into_generator()
        .into_root_schema_for::<Record>()
        .to_value();
    structure(&mut schema);
    schema.sort_all_objects();
    Sha256::digest(schema.to_string().as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[test]
fn the_intent_record_format_changes_only_with_its_version() {
    let fingerprint = record_format_fingerprint();
    assert_eq!(
        fingerprint,
        RECORD_FORMAT.1,
        "the intent record's format changed; set RECORD_FORMAT to ({}, \"{fingerprint}\")",
        RECORD_VERSION + 1
    );
}

#[test]
fn removed_ownership_annotations_preserve_intent_and_resource_bindings_for_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let document = crate::config::Document::parse(
        include_str!("../../tests/fixtures/config/local.yaml").as_bytes(),
    )
    .unwrap();
    let record = Record::new(document).unwrap();
    let mut old = serde_json::to_value(&record).unwrap();
    old["document"]["spec"]["inferenceProviders"]["local"]["management"] =
        serde_json::json!("external");
    let bytes = serde_json::to_vec(&old).unwrap();
    let intent = dir.path().join("intent.json");
    let state = dir.path().join("terraform.tfstate");
    let binding = br#"{"resources":[{"type":"openshell_workspace","name":"deployment","instances":[{"attributes":{"id":"owned"}}]}]}"#;
    std::fs::write(&intent, &bytes).unwrap();
    std::fs::write(&state, binding).unwrap();
    assert!(store.load().is_err());
    assert_eq!(std::fs::read(intent).unwrap(), bytes);
    assert_eq!(std::fs::read(state).unwrap(), binding);
}

fn object(address: &str, id: &str) -> serde_json::Value {
    serde_json::json!({"address":address, "mode":"managed", "values":{"id":id}})
}
fn state(resources: serde_json::Value) -> serde_json::Value {
    serde_json::json!({"format_version":"1.0", "values":{"root_module":{"resources":resources}}})
}
fn read(value: &serde_json::Value) -> Result<BTreeMap<String, StateBinding>, Error> {
    parse_bindings(&serde_json::to_vec(value).unwrap())
}
#[test]
fn documented_state_json_preserves_full_instance_addresses() {
    let mut value = state(serde_json::json!([
        object("docker_container.agent[\"one\"]", "first"),
        object("docker_container.agent[\"two\"]", "second")
    ]));
    value["values"]["root_module"]["child_modules"] = serde_json::json!([
        {"address":"module.workload", "resources":[object("module.workload.docker_container.agent", "nested")]}
    ]);
    let observed = read(&value).unwrap();
    assert_eq!(observed.len(), 3);
    assert_eq!(observed["docker_container.agent[\"one\"]"].id, "first");
    assert_eq!(
        observed["module.workload.docker_container.agent"].id,
        "nested"
    );
    assert!(!observed.contains_key("docker_container.agent"));
}

#[test]
fn sandbox_service_urls_bind_and_a_null_or_absent_map_is_empty() {
    let urls =
        serde_json::json!({"": "http://ws--a.example/", "api": "http://ws--a--api.example/"});
    let observed = read(&state(serde_json::json!([
        {"address": "openshell_sandbox.a", "mode": "managed", "values": {"id": "a", "service_urls": urls}},
        {"address": "openshell_sandbox.b", "mode": "managed", "values": {"id": "b", "service_urls": null}},
        object("openshell_sandbox.c", "c")
    ])))
    .unwrap();
    assert_eq!(
        serde_json::to_value(&observed["openshell_sandbox.a"].service_urls).unwrap(),
        urls
    );
    assert!(observed["openshell_sandbox.b"].service_urls.is_empty());
    assert!(observed["openshell_sandbox.c"].service_urls.is_empty());
}

#[test]
fn native_helm_state_preserves_its_namespace_and_immutable_chart_binding() {
    let address = "helm_release.gateway";
    let chart = crate::kubernetes::gateway::CHART;
    let resource = serde_json::json!({
        "address": address, "mode": "managed",
        "values": {"id":"nc-owned", "name":"nc-owned", "namespace":"owned-agents", "chart":chart}
    });
    let observed = read(&state(serde_json::json!([resource]))).unwrap();
    let binding = &observed[address];
    assert_eq!(binding.id, "nc-owned");
    assert_eq!(binding.name, "nc-owned");
    assert_eq!(binding.namespace, "owned-agents");
    assert_eq!(binding.chart, chart);
    assert!(
        binding.spec.is_empty(),
        "native Helm state has no NemoClaw spec"
    );
    for field in ["namespace", "chart"] {
        let mut invalid = resource.clone();
        invalid["values"][field] = serde_json::json!(7);
        assert!(read(&state(serde_json::json!([invalid]))).is_err());
    }
    let other = read(&state(serde_json::json!([object(
        "docker_container.runtime",
        "container"
    )])))
    .unwrap();
    assert!(other["docker_container.runtime"].namespace.is_empty());
    assert!(other["docker_container.runtime"].chart.is_empty());
}
#[test]
fn data_observations_do_not_become_managed_bindings() {
    let data = serde_json::json!({"address":"data.example.observed", "mode":"data", "values":{"id":"observation"}});
    let value = state(serde_json::json!([
        object("openshell_workspace.deployment", "owned"),
        data,
        {"address":crate::compile::GATEWAY_CAPABILITIES_ADDRESS, "mode":"data", "values":{"compatible":true}},
        {"address":crate::compile::GATEWAY_APPLY_CAPABILITIES_ADDRESS, "mode":"data", "values":{"compatible":true}}
    ]));
    let observed = read(&value).unwrap();
    assert_eq!(observed.len(), 1);
    assert_eq!(observed["openshell_workspace.deployment"].id, "owned");
}
#[test]
fn malformed_duplicate_and_unsupported_state_is_not_empty() {
    let owned = object("openshell_workspace.deployment", "owned");
    for value in [
        serde_json::json!({}),
        serde_json::json!({"format_version":"2.0"}),
        state(serde_json::json!([owned, owned])),
        state(serde_json::json!([object(
            "openshell_workspace.deployment",
            ""
        )])),
        state(serde_json::json!([{"address":"x.y", "mode":"unknown", "values":{"id":"x"}}])),
        state(serde_json::json!([{"address":"x.y", "mode":"managed", "values":null}])),
        state(
            serde_json::json!([{"address":"x.y", "mode":"managed", "values":{"id":"x"}, "deposed_key":""}]),
        ),
    ] {
        assert!(read(&value).is_err(), "{value}");
    }
    assert!(
        read(&serde_json::json!({"format_version":"1.0"}))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn replacement_cleanup_keeps_current_and_deposed_objects_distinct() {
    let address = "docker_container.runtime";
    let current = object(address, "current");
    let mut old = object(address, "old");
    old["deposed_key"] = serde_json::json!("deadbeef");
    let observed = read(&state(serde_json::json!([old, current]))).unwrap();
    assert_eq!(observed[address].id, "current");
    assert_eq!(observed[address].deposed["deadbeef"], "old");
    // The second instance is a recorded cleanup task, not a duplicate address.
    assert!(read(&state(serde_json::json!([old]))).is_ok());
    assert!(read(&state(serde_json::json!([old, old]))).is_err());
    let mut duplicate = old.clone();
    duplicate["values"]["id"] = serde_json::json!("current");
    assert!(read(&state(serde_json::json!([current, duplicate]))).is_err());
}

#[test]
fn pending_creation_guards_only_unresolved_targets() {
    let document =
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap();
    let mut record = Record::new(document.clone()).unwrap();
    let targets = crate::compile::targets(&document, &record.generations).unwrap();
    let pending = targets
        .iter()
        .find(|target| target.kind == "sandbox")
        .unwrap();
    record.pending = true;
    record.pending_creations = [(pending.address.clone(), pending.values.clone())].into();
    let mut revised = document.clone();
    let unrelated = revised.spec.inference_providers["local"].clone();
    revised
        .spec
        .inference_providers
        .insert("unrelated".into(), unrelated);
    assert!(record.validate_pending_intent(&revised).is_ok());
    revised
        .spec
        .sandboxes
        .get_mut("assistant")
        .unwrap()
        .image
        .ref_ = format!("example.invalid/changed@sha256:{}", "b".repeat(64));
    revised.validate().unwrap();
    assert!(matches!(
        record.validate_pending_intent(&revised),
        Err(Error::Conflict(_))
    ));
    let sandbox = revised.spec.sandboxes.remove("assistant").unwrap();
    revised.spec.sandboxes.insert("replacement".into(), sandbox);
    revised.validate().unwrap();
    assert!(matches!(
        record.validate_pending_intent(&revised),
        Err(Error::Conflict(_))
    ));
    assert!(record.pending);
    assert_eq!(record.pending_creations[&pending.address], pending.values);
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path()).unwrap();
    store.save(&record).unwrap();
    assert_eq!(store.load().unwrap().unwrap(), record);
}

#[test]
fn subsequent_apply_preserves_all_unresolved_creations_until_success() {
    let document =
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap();
    let mut record = Record::new(document.clone()).unwrap();
    let targets = crate::compile::targets(&document, &record.generations).unwrap();
    let first = &targets[0];
    let second = &targets[1];
    record.begin_apply(
        &document,
        [(first.address.clone(), first.values.clone())].into(),
    );
    record.begin_apply(
        &document,
        [(second.address.clone(), second.values.clone())].into(),
    );
    assert_eq!(record.pending_creations.len(), 2);
    record.begin_apply(&document, BTreeMap::new());
    assert!(record.pending);
    assert_eq!(record.pending_creations.len(), 2);
    record.finish_apply();
    assert!(!record.pending && record.pending_creations.is_empty());
    record.begin_apply(&document, BTreeMap::new());
    assert!(!record.pending);
    assert!(record.validate_pending_intent(&document).is_ok());
}

#[test]
fn applying_only_bound_resources_does_not_require_creation_recovery() {
    let document =
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap();
    let mut record = Record::new(document.clone()).unwrap();
    record.begin_apply(&document, BTreeMap::new());
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path()).unwrap();
    store.save(&record).unwrap();
    let recovered = store.load().unwrap().unwrap();
    assert!(
        !recovered.pending,
        "OpenTofu already owns every planned resource binding"
    );
    assert!(recovered.pending_creations.is_empty());
}

fn assert_rejected_record_preserves_state(value: serde_json::Value) {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path()).unwrap();
    let intent = directory.path().join("intent.json");
    let resources = directory.path().join("terraform.tfstate");
    let bytes = serde_json::to_vec(&value).unwrap();
    let binding = br#"{"resources":[{"type":"openshell_workspace","name":"deployment","instances":[{"attributes":{"id":"owned"}}]}]}"#;
    fs::write(&intent, &bytes).unwrap();
    fs::write(&resources, binding).unwrap();
    assert!(
        store.load().is_err(),
        "unsupported record was accepted: {value}"
    );
    assert_eq!(fs::read(intent).unwrap(), bytes);
    assert_eq!(fs::read(resources).unwrap(), binding);
}

#[test]
fn pending_creation_requires_current_per_resource_evidence() {
    let document =
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap();
    let mut record = Record::new(document.clone()).unwrap();
    let target = crate::compile::targets(&document, &record.generations)
        .unwrap()
        .remove(0);
    record.begin_apply(&document, [(target.address, target.values)].into());
    let mut missing = serde_json::to_value(&record).unwrap();
    missing.as_object_mut().unwrap().remove("pendingCreations");
    assert_rejected_record_preserves_state(missing.clone());
    for evidence in [
        serde_json::Value::Null,
        serde_json::json!({}),
        serde_json::json!("invalid"),
        serde_json::json!({"openshell_sandbox.unknown": {}}),
    ] {
        let mut malformed = missing.clone();
        malformed["pendingCreations"] = evidence;
        assert_rejected_record_preserves_state(malformed);
    }
}

#[test]
fn malformed_or_unknown_generations_are_rejected_without_rewriting_state() {
    let document =
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap();
    let record = serde_json::to_value(Record::new(document).unwrap()).unwrap();
    for (kind, value) in [
        ("workspace", serde_json::json!("not-a-generation")),
        ("managed_gateway", serde_json::json!("")),
        ("unsupported_service", serde_json::json!("a".repeat(32))),
    ] {
        let mut malformed = record.clone();
        malformed["generations"][kind] = value;
        assert_rejected_record_preserves_state(malformed);
    }
}

/// A managed Kubernetes deployment's two resource kinds get generations and
/// survive a save and reload, like every other kind.
#[test]
fn a_kubernetes_records_generations_reload_and_stay_stable() {
    let mut value = serde_json::to_value(
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap(),
    )
    .unwrap();
    value["spec"]["gateway"] = serde_json::json!({
        "management": "managed", "target": {"kubernetes": {
            "kubeconfig": {"env": "TEST_KUBECONFIG"}, "context": "test-cluster",
            "namespace": "test-agents", "authentication": {"profile": "development"}
        }}
    });
    value["spec"]["sandboxes"]["assistant"]["image"]["metadata"] =
        serde_json::json!({"env": "TEST_IMAGE_METADATA"});
    let document = Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap();
    let mut record = Record::new(document.clone()).unwrap();
    for kind in [
        crate::kubernetes::GATEWAY_KIND,
        crate::kubernetes::STORAGE_KIND,
    ] {
        assert_eq!(record.generations[kind].len(), 32, "{kind}");
    }
    let generations = record.generations.clone();
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path()).unwrap();
    store.save(&record).unwrap();
    let mut reloaded = store.load().unwrap().unwrap();
    reloaded.allocate_missing_generations(&document).unwrap();
    assert_eq!(reloaded.generations, generations);
    record.allocate_missing_generations(&document).unwrap();
    assert_eq!(record.generations, generations);
}

#[test]
fn adding_a_service_allocates_one_generation_and_preserves_checkpoint_identity() {
    let mut document =
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap();
    let managed = Document::parse(
        include_bytes!("../../tests/fixtures/config/managed-ollama.yaml").as_slice(),
    )
    .unwrap();
    document.spec.gateway = managed.spec.gateway.clone();
    let mut record = Record::new(document.clone()).unwrap();
    let original = record.generations.clone();
    document.spec.services = managed.spec.services;

    record.allocate_missing_generations(&document).unwrap();
    assert_eq!(record.generations.len(), original.len() + 1);
    for (kind, generation) in original {
        assert_eq!(record.generations[&kind], generation);
    }
    let added = record.generations["ollama_service"].clone();
    assert_eq!(added.len(), 32);
    assert!(
        added
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    );

    record.allocate_missing_generations(&document).unwrap();
    let generations = record.generations.clone();
    record.begin_apply(&document, BTreeMap::new());
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path()).unwrap();
    store.save(&record).unwrap();
    let mut recovered = store.load().unwrap().unwrap();
    assert_eq!(recovered.generations, generations);
    recovered.begin_apply(&document, BTreeMap::new());
    store.save(&recovered).unwrap();
    let mut recovered = store.load().unwrap().unwrap();
    assert_eq!(recovered.generations, generations);
    recovered.allocate_missing_generations(&document).unwrap();
    recovered.begin_apply(&document, BTreeMap::new());
    store.save(&recovered).unwrap();
    let mut recovered = store.load().unwrap().unwrap();
    assert_eq!(recovered.generations, generations);

    document.spec.services.clear();
    recovered.begin_apply(&document, BTreeMap::new());
    store.save(&recovered).unwrap();
    assert_eq!(store.load().unwrap().unwrap().generations, generations);
}

/// An unfinished creation compiled on Docker Desktop names the model by
/// OpenShell's host alias, so reloading the record must compile with the
/// recorded engine before checking the creation against it (#14903).
#[test]
fn an_unfinished_creation_on_docker_desktop_survives_reload() {
    let mut document =
        Document::parse(include_bytes!("../../tests/fixtures/config/spark.yaml").as_slice())
            .unwrap();
    let mut record = Record::new(document.clone()).unwrap();
    record.docker_desktop = Some(true);
    record.engine_facts(&mut document);
    record.own_engine_facts();
    let provider = crate::compile::targets(&document, &record.generations)
        .unwrap()
        .into_iter()
        .find(|target| target.values.contains_key("endpoint"))
        .unwrap();
    assert_eq!(
        provider.values["endpoint"],
        "http://host.openshell.internal:18888/v1"
    );
    record.begin_apply(
        &document,
        [(provider.address.clone(), provider.values.clone())].into(),
    );
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path()).unwrap();
    store.save(&record).unwrap();
    assert_eq!(store.load().unwrap().unwrap(), record);
}

#[test]
fn recovery_checkpoints_survive_reload_and_reapply() {
    let document =
        Document::parse(include_bytes!("../../tests/fixtures/config/spark.yaml").as_slice())
            .unwrap();
    let mut record = Record::new(document.clone()).unwrap();
    let generations = record.generations.clone();
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path()).unwrap();
    record.begin_apply(&document, BTreeMap::new());
    store.save(&record).unwrap();
    record = store.load().unwrap().unwrap();
    assert!(!record.succeeded);
    record.finish_apply();
    assert!(!record.pending && !record.succeeded);
    store.save(&record).unwrap();
    record = store.load().unwrap().unwrap();
    assert!(
        !record.pending && !record.succeeded,
        "settled mutations do not imply healthy completion"
    );
    record.mark_succeeded();
    store.save(&record).unwrap();
    record = store.load().unwrap().unwrap();
    assert!(record.succeeded);
    record.begin_destroy();
    store.save(&record).unwrap();
    record = store.load().unwrap().unwrap();
    assert!(record.destroying && !record.succeeded);
    record.finish_destroy();
    store.save(&record).unwrap();
    record = store.load().unwrap().unwrap();
    assert!(record.destroyed && !record.destroying && !record.pending);
    record.begin_apply(&document, BTreeMap::new());
    assert!(!record.destroyed && !record.succeeded);
    assert_eq!(record.generations, generations);
    assert_eq!(record.document, document);
    assert_eq!(record.digest, document.digest());
    store.save(&record).unwrap();
    assert_eq!(store.load().unwrap().unwrap(), record);
}

#[test]
fn pending_recovery_requires_matching_current_bindings_and_retains_unknown_creations() {
    let document =
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap();
    let mut record = Record::new(document.clone()).unwrap();
    let targets = crate::compile::targets(&document, &record.generations).unwrap();
    let pending: BTreeMap<_, _> = targets
        .iter()
        .map(|target| (target.address.clone(), target.values.clone()))
        .collect();
    record.begin_apply(&document, pending);
    let mut bindings: BTreeMap<_, _> = targets
        .iter()
        .filter(|target| target.kind != "agent")
        .map(|target| {
            let get = |key: &str| target.values.get(key).cloned().unwrap_or_default();
            (
                target.address.clone(),
                StateBinding {
                    id: format!("id-{}", target.address),
                    name: get("name"),
                    workspace: get("workspace"),
                    owner: get("owner"),
                    generation: get("generation"),
                    ..Default::default()
                },
            )
        })
        .collect();
    let sandbox = "openshell_sandbox.assistant";
    for field in ["id", "name", "workspace", "owner", "generation"] {
        let mut mismatched = bindings.clone();
        let binding = mismatched.get_mut(sandbox).unwrap();
        match field {
            "id" => {
                binding.deposed.insert("old".into(), binding.id.clone());
                binding.id.clear();
            }
            "name" => binding.name = "other".into(),
            "workspace" => binding.workspace = "other".into(),
            "owner" => binding.owner = "other".into(),
            "generation" => binding.generation = "other".into(),
            _ => unreachable!(),
        }
        let mut retained = record.clone();
        retained.reconcile_pending_creations(&mismatched);
        assert!(retained.pending(), "{field}");
        let unresolved = retained.pending_creations;
        assert!(unresolved.contains_key(sandbox));
        assert!(unresolved.contains_key("fabric_agent.assistant"));
    }
    let missing = bindings
        .keys()
        .find(|address| address.starts_with("openshell_inference."))
        .unwrap()
        .clone();
    bindings.remove(&missing);
    record.reconcile_pending_creations(&bindings);
    assert_eq!(
        record.pending_creations.keys().collect::<Vec<_>>(),
        [&missing]
    );
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path()).unwrap();
    store.save(&record).unwrap();
    assert_eq!(store.load().unwrap().unwrap(), record);
    let desired = &record.pending_creations[&missing];
    bindings.insert(
        missing.clone(),
        StateBinding {
            id: "saved-profile".into(),
            name: desired["name"].clone(),
            workspace: desired["workspace"].clone(),
            owner: desired["owner"].clone(),
            generation: desired["generation"].clone(),
            ..Default::default()
        },
    );
    record.reconcile_pending_creations(&bindings);
    assert!(!record.pending());
    assert!(record.pending_creations.is_empty());
}

#[test]
fn typed_storage_bindings_compare_their_complete_identity() {
    let values = serde_json::json!({
        "id":"engine/nc-0123456789abcdef-inference-qwen-auth/created",
        "name":"nc-0123456789abcdef-inference-qwen-auth",
        "owner":"302ff5e1-088d-42ce-959f-4ff4c3570c13",
        "generation":"b".repeat(32),
        "engine":"unix:///var/run/docker.sock",
    });
    let address = "vllm_credential_storage.inference_qwen_auth";
    let bindings = read(&state(serde_json::json!([
        {"address":address, "mode":"managed", "values":values}
    ])))
    .unwrap();
    let compiled: crate::backend::Row = serde_json::from_value(values.clone()).unwrap();
    assert!(!bindings[address].differs(&compiled));
    for attribute in ["name", "owner", "generation", "engine"] {
        let mut changed = compiled.clone();
        changed.insert(attribute.into(), "changed".into());
        assert!(bindings[address].differs(&changed), "{attribute}");
    }
}

/// An applied deployment keeps the cluster access it was applied with. A
/// binding made with the pod's service account matches its compiled row, and
/// differs from one that names a kubeconfig, in both directions.
#[test]
fn kubernetes_bindings_compare_how_they_reach_the_cluster() {
    const ADDRESS: &str = "openshell_kubernetes_storage.runtime";
    let generations = [
        crate::kubernetes::GATEWAY_KIND,
        crate::kubernetes::STORAGE_KIND,
    ]
    .map(|kind| (kind.into(), "a".repeat(32)))
    .into();
    let compiled = |kubeconfig: bool| -> crate::backend::Row {
        let mut value = serde_json::to_value(
            Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
                .unwrap(),
        )
        .unwrap();
        value["spec"]["gateway"] = serde_json::json!({
            "management": "managed", "target": {"kubernetes": {"namespace": "test-agents", "authentication": {"profile": "development"}}}
        });
        if kubeconfig {
            value["spec"]["gateway"]["target"]["kubernetes"]["kubeconfig"] =
                serde_json::json!({"env": "TEST_KUBECONFIG"});
            value["spec"]["gateway"]["target"]["kubernetes"]["context"] =
                serde_json::json!("test-cluster");
        }
        value["spec"]["sandboxes"]["assistant"]["image"]["metadata"] =
            serde_json::json!({"env": "TEST_IMAGE_METADATA"});
        let document = Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap();
        crate::compile::runtime_targets(&document, &generations)
            .unwrap()
            .into_iter()
            .find(|target| target.address == ADDRESS)
            .unwrap()
            .values
    };
    let bound = |values: &crate::backend::Row| {
        let mut values = serde_json::to_value(values).unwrap();
        values["id"] = serde_json::json!("namespace-uid");
        read(&state(serde_json::json!([
            {"address": ADDRESS, "mode": "managed", "values": values}
        ])))
        .unwrap()
        .remove(ADDRESS)
        .unwrap()
    };
    let (kubeconfig, pod) = (compiled(true), compiled(false));
    let differing: Vec<&String> = kubeconfig
        .keys()
        .filter(|key| kubeconfig.get(*key) != pod.get(*key))
        .collect();
    assert_eq!(differing, ["context", "kubeconfig_env"]);
    assert!(!bound(&kubeconfig).differs(&kubeconfig));
    assert!(!bound(&pod).differs(&pod));
    assert!(bound(&kubeconfig).differs(&pod));
    assert!(bound(&pod).differs(&kubeconfig));
}

#[test]
fn gateway_storage_bindings_record_their_typed_settings() {
    // Docker gateway storage omits its endpoint, which state records as null.
    let values = serde_json::json!({
        "id":"engine/nc-0123456789abcdef-gateway-data/created",
        "name":"nc-0123456789abcdef-gateway",
        "owner":"302ff5e1-088d-42ce-959f-4ff4c3570c13",
        "generation":"b".repeat(32),
        "compute_driver":"docker",
        "engine":"unix:///var/run/docker.sock",
        "endpoint":null,
        "image":format!("gateway@sha256:{}", "a".repeat(64)),
        "network_cidr":"172.30.160.0/24",
        "image_pull_policy":null,
        "data_path":"/var/lib/docker/volumes/data/_data",
    });
    let address = "openshell_gateway_storage.runtime";
    let bindings = read(&state(serde_json::json!([
        {"address":address, "mode":"managed", "values":values}
    ])))
    .unwrap();
    let compiled: crate::backend::Row = values
        .as_object()
        .unwrap()
        .iter()
        .filter(|(name, _)| crate::managed::GATEWAY_ATTRIBUTES.contains(&name.as_str()))
        .filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned())))
        .collect();
    assert_eq!(bindings[address].typed_values(), compiled);
    assert!(!bindings[address].differs(&compiled));
    let mut changed = compiled.clone();
    changed.insert("image".into(), "changed".into());
    assert!(bindings[address].differs(&changed));
}

#[test]
fn a_failed_apply_forgets_only_new_creations_it_never_started() {
    let document =
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap();
    let mut record = Record::new(document.clone()).unwrap();
    let targets = crate::compile::targets(&document, &record.generations).unwrap();
    let (first, second, third) = (&targets[0], &targets[1], &targets[2]);
    record.begin_apply(
        &document,
        [(first.address.clone(), first.values.clone())].into(),
    );
    let earlier = record.pending_creation_addresses();
    record.begin_apply(
        &document,
        [
            (second.address.clone(), second.values.clone()),
            (third.address.clone(), third.values.clone()),
        ]
        .into(),
    );
    record.forget_unstarted_creations(&earlier, &[second.address.clone()].into());
    assert_eq!(
        record.pending_creation_addresses(),
        [first.address.clone(), second.address.clone()].into(),
        "an earlier lost reply and a started creation stay unresolved"
    );
    assert!(record.pending());
    record.forget_unstarted_creations(&BTreeSet::new(), &BTreeSet::new());
    assert!(!record.pending(), "nothing started, so nothing is at risk");
}

const AGENT_FILE: &str = "apiVersion: nemoclaw.nvidia.com/v1alpha2
kind: NemoClawAgent
spec:
  tools:
    enabled: [read]
";

/// The local fixture at v1alpha2, whose assistant takes its Fabric sections
/// from `agent.yaml` in `directory`, which this writes with `contents`.
fn with_agent_file(directory: &std::path::Path, contents: &str) -> Document {
    std::fs::write(directory.join("agent.yaml"), contents).unwrap();
    let text = include_str!("../../tests/fixtures/config/local.yaml")
        .replace("v1alpha1", "v1alpha2")
        .replace(
            "        name: main\n",
            "        name: main\n        file:\n          path: agent.yaml\n",
        );
    Document::parse_in(text.as_bytes(), directory).unwrap()
}

#[test]
fn the_record_keeps_agent_file_sections_for_operations_without_the_file() {
    let files = tempfile::tempdir().unwrap();
    let document = with_agent_file(files.path(), AGENT_FILE);
    let mut record = Record::new(document.clone()).unwrap();
    record.begin_apply(&document, BTreeMap::new());
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path()).unwrap();
    store.save(&record).unwrap();
    // Destroy, export, and recovery compile from the record alone.
    files.close().unwrap();
    let loaded = store.load().unwrap().unwrap();
    assert_eq!(loaded, record);
    assert_eq!(
        crate::compile::targets(&loaded.document, &loaded.generations).unwrap(),
        crate::compile::targets(&document, &record.generations).unwrap()
    );
}

#[test]
fn recovery_refuses_only_a_pending_sandbox_whose_agent_file_sections_changed() {
    let files = tempfile::tempdir().unwrap();
    let document = with_agent_file(files.path(), AGENT_FILE);
    let mut record = Record::new(document.clone()).unwrap();
    let creations = crate::compile::targets(&document, &record.generations)
        .unwrap()
        .into_iter()
        .filter(|target| {
            ["sandbox", "agent", crate::compile::AGENT_CONFIGURATION]
                .contains(&target.kind.as_str())
        })
        .map(|target| (target.address, target.values))
        .collect();
    record.begin_apply(&document, creations);
    // A comment-only edit holds the same sections.
    let commented = with_agent_file(files.path(), &format!("# Reviewed.\n{AGENT_FILE}"));
    record.validate_pending_intent(&commented).unwrap();
    let changed = with_agent_file(files.path(), &AGENT_FILE.replace("[read]", "[read, write]"));
    let recorded = document.spec.sandboxes["assistant"]
        .agent
        .resolved_file
        .clone()
        .unwrap();
    let error = record.validate_pending_intent(&changed).unwrap_err();
    let Error::AgentFileChanged {
        sandbox,
        path,
        digest,
    } = &error
    else {
        panic!("{error}");
    };
    assert_eq!(
        (sandbox.as_str(), path.as_str(), digest),
        ("assistant", "agent.yaml", &recorded.digest)
    );
    assert!(error.to_string().contains(&recorded.digest), "{error}");

    // OpenTofu saved the configuration, started the sandbox, and never
    // started the agent. Only the sandbox's create reply is missing.
    let sandbox = "openshell_sandbox.assistant".to_owned();
    let configuration = crate::compile::agent_configuration_address("assistant");
    record.forget_unstarted_creations(
        &BTreeSet::new(),
        &[configuration.clone(), sandbox.clone()].into(),
    );
    let binding = StateBinding {
        id: "configuration-id".into(),
        ..Default::default()
    };
    record.reconcile_pending_creations(&[(configuration, binding)].into());
    assert_eq!(record.pending_creation_addresses(), [sandbox].into());
    record.validate_pending_intent(&commented).unwrap();
    assert!(matches!(
        record.validate_pending_intent(&changed),
        Err(Error::AgentFileChanged { digest, .. }) if digest == recorded.digest
    ));

    // A retry may move the same sections inline. If it too is interrupted,
    // the sandbox still needs those sections, whichever form supplies them.
    let inline = commented.with_inline_agent_files();
    record.validate_pending_intent(&inline).unwrap();
    let earlier = record.pending_creation_addresses();
    record.begin_apply(&inline, BTreeMap::new());
    record.forget_unstarted_creations(&earlier, &BTreeSet::new());
    record.validate_pending_intent(&document).unwrap();
    assert!(matches!(
        record.validate_pending_intent(&changed),
        Err(Error::Conflict(_))
    ));

    // Once the creation finishes, a changed file is an ordinary revision.
    record.finish_apply();
    record.validate_pending_intent(&changed).unwrap();
}
