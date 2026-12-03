// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! A lost state directory restored from the deployment's recovery snapshot
//! (#15001).
//!
//! With `spec.recovery`, each apply and destroy keeps the state directory's
//! files, sealed with the operator's recovery key, with the deployment's
//! gateway: a Secret in a managed Kubernetes gateway's namespace, or a file in
//! a managed Docker gateway's data volume. A plan in a state directory
//! without deployment state restores the files, and a snapshot that doesn't
//! open with the key for this deployment is refused.

#![cfg(unix)]

use crate::{
    kube_api::Objects,
    scripted_tofu::{
        Events, Scripted, destroy_plan_json, kubernetes_document, placeholder_generations,
        plan_json, state_json,
    },
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use nemoclaw_sdk::{
    CancellationToken, Deployment, EngineProbe, Error, ObservationError, Outcome, Progress,
    Secrets,
    compile::{self, Target},
    config::Document,
    kubernetes::STORAGE_KIND,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

const KEY: &str = "the operator's recovery key, at least 32 characters";
const STORAGE: &str = "openshell_kubernetes_storage.runtime";

/// Resolves the documents' references and the recovery key.
struct Keys {
    kubeconfig: PathBuf,
    key: &'static str,
}

impl Secrets for Keys {
    fn resolve(&self, name: &str) -> Result<String, ObservationError> {
        match name {
            "TEST_KUBECONFIG" => Ok(self.kubeconfig.to_string_lossy().into_owned()),
            "TEST_IMAGE_METADATA" => Ok("/absent/image-metadata.json".into()),
            "TEST_RECOVERY_KEY" => Ok(self.key.into()),
            _ => Err(ObservationError::Authentication),
        }
    }
}

fn recovering(mut value: Value) -> Document {
    value["spec"]["recovery"] = json!({"key": {"env": "TEST_RECOVERY_KEY"}});
    Document::parse(value.to_string().as_bytes()).unwrap()
}

/// The Kubernetes deployment of the scripted harness, with recovery.
fn kubernetes() -> Document {
    recovering(serde_json::to_value(kubernetes_document("local-agent", "agents")).unwrap())
}

/// A managed Docker deployment, with recovery.
fn docker() -> Document {
    let mut value = crate::support::fixture("local.yaml");
    value["spec"]["gateway"] = json!({"management": "managed"});
    recovering(value)
}

/// A scripted OpenTofu whose plan creates every resource of `document`,
/// including the Docker objects only its graph declares.
fn fresh(document: &Document) -> Scripted {
    let scripted = Scripted::new();
    let generations = placeholder_generations();
    let mut targets: Vec<Target> = compile::runtime_targets(document, &generations)
        .unwrap()
        .into_iter()
        .chain(compile::targets(document, &generations).unwrap())
        .filter(|target| !target.address.starts_with("data."))
        .collect();
    let graph = compile::compile(document, &generations, "0.1.0").unwrap();
    for (kind, resources) in graph["resource"].as_object().unwrap() {
        for (name, attributes) in resources.as_object().unwrap() {
            let address = format!("{kind}.{name}");
            if !targets.iter().any(|target| target.address == address) {
                let values = attributes
                    .as_object()
                    .unwrap()
                    .iter()
                    .filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_owned())))
                    .collect();
                targets.push(Target {
                    kind: kind.clone(),
                    address,
                    values,
                });
            }
        }
    }
    scripted.set("root.apply.plan", plan_json(&targets, "create"));
    scripted
}

/// A kubeconfig whose `test-cluster` context reaches `server`.
fn kubeconfig(directory: &Path, server: &str) -> PathBuf {
    let path = directory.join("kubeconfig");
    fs::write(
        &path,
        format!(
            "apiVersion: v1\nkind: Config\ncurrent-context: test-cluster\n\
             clusters:\n- name: test-cluster\n  cluster:\n    server: {server}\n\
             users:\n- name: test\n  user:\n    token: test-token\n\
             contexts:\n- name: test-cluster\n  context:\n    cluster: test-cluster\n    user: test\n"
        ),
    )
    .unwrap();
    path
}

fn deployment(scripted: &Scripted, kubeconfig: &Path, key: &'static str) -> Deployment {
    Deployment::new(&scripted.state(), &scripted.bundle()).with_secrets(Arc::new(Keys {
        kubeconfig: kubeconfig.to_owned(),
        key,
    }))
}

fn restored(events: &Events) -> bool {
    events.contains(|event| {
        matches!(event, Progress::Warning { message } if message.contains("restored from the deployment's recovery snapshot"))
    })
}

/// The state directory's files a restore brings back.
fn saved(scripted: &Scripted) -> (Option<String>, Option<Vec<u8>>) {
    (
        scripted.intent(),
        fs::read(scripted.state().join("terraform.tfstate")).ok(),
    )
}

fn refused(result: Result<nemoclaw_sdk::OperationResult, Error>) {
    let error = result.expect_err("a snapshot that doesn't open is refused");
    assert!(
        error
            .to_string()
            .contains("doesn't authenticate with this deployment's recovery key"),
        "{error}"
    );
}

/// The Secret that keeps `document`'s snapshot.
fn secret(objects: &Objects, document: &Document) -> Option<Value> {
    objects.get(
        "v1",
        "Secret",
        "agents",
        &format!("{}-gateway-recovery", document.workspace()),
    )
}

#[tokio::test]
async fn a_kubernetes_deployment_restores_a_lost_state_directory_from_its_secret() {
    let (objects, cancel) = (Objects::default(), CancellationToken::new());
    let server = objects.serve().await;
    let document = kubernetes();
    let scripted = fresh(&document);
    let kubeconfig = kubeconfig(&scripted.path(""), &server.endpoint);
    let deployment = deployment(&scripted, &kubeconfig, KEY);

    deployment.apply(&document, &cancel).await.unwrap();
    let kept = secret(&objects, &document).expect("the apply keeps a snapshot");
    assert_eq!(
        kept["metadata"]["labels"]["nemoclaw.nvidia.com/uid"],
        document.metadata.uid
    );
    let sealed = STANDARD
        .decode(kept["data"]["snapshot"].as_str().unwrap())
        .unwrap();
    let applied = saved(&scripted);
    assert!(
        !String::from_utf8_lossy(&sealed).contains(&document.workspace()),
        "the snapshot is encrypted"
    );
    assert!(
        !scripted
            .environment("apply")
            .unwrap()
            .iter()
            .any(|(name, value)| name == "TEST_RECOVERY_KEY" || value == KEY),
        "OpenTofu and its providers never receive the recovery key"
    );

    // A second apply replaces the Secret.
    deployment.apply(&document, &cancel).await.unwrap();
    let replaced = secret(&objects, &document).unwrap();
    assert_eq!(replaced["metadata"]["uid"], kept["metadata"]["uid"]);
    assert_ne!(replaced["data"], kept["data"]);
    let applied_again = saved(&scripted);

    fs::remove_dir_all(scripted.state()).unwrap();
    let events = Events::default();
    deployment
        .clone()
        .with_progress(events.recording())
        .plan(&document, &cancel)
        .await
        .expect("a plan that restores the state directory");
    assert!(restored(&events));
    assert_eq!(saved(&scripted), applied_again);
    assert_ne!(applied.0, None);

    // A plan in the restored directory reads it as it is.
    let events = Events::default();
    deployment
        .clone()
        .with_progress(events.recording())
        .plan(&document, &cancel)
        .await
        .unwrap();
    assert!(!restored(&events));
}

#[tokio::test]
async fn a_kubernetes_snapshot_that_is_altered_or_sealed_with_another_key_is_refused() {
    let (objects, cancel) = (Objects::default(), CancellationToken::new());
    let server = objects.serve().await;
    let document = kubernetes();
    let scripted = fresh(&document);
    let kubeconfig = kubeconfig(&scripted.path(""), &server.endpoint);
    deployment(&scripted, &kubeconfig, KEY)
        .apply(&document, &cancel)
        .await
        .unwrap();
    let kept = secret(&objects, &document).unwrap();
    fs::remove_dir_all(scripted.state()).unwrap();

    // Another operator's key, as for a snapshot planted by someone who can
    // create Secrets in the namespace.
    refused(
        deployment(
            &scripted,
            &kubeconfig,
            "another operator's recovery key, long enough",
        )
        .plan(&document, &cancel)
        .await,
    );
    assert_eq!(scripted.intent(), None, "nothing is restored");

    let mut altered = kept.clone();
    let mut sealed = STANDARD
        .decode(kept["data"]["snapshot"].as_str().unwrap())
        .unwrap();
    *sealed.last_mut().unwrap() ^= 1;
    altered["data"]["snapshot"] = json!(STANDARD.encode(&sealed));
    objects.insert(altered);
    refused(
        deployment(&scripted, &kubeconfig, KEY)
            .plan(&document, &cancel)
            .await,
    );
    let mut emptied = kept;
    emptied["data"] = json!({});
    objects.insert(emptied);
    refused(
        deployment(&scripted, &kubeconfig, KEY)
            .plan(&document, &cancel)
            .await,
    );
    assert_eq!(scripted.intent(), None, "nothing is restored");
}

#[tokio::test]
async fn a_new_kubernetes_deployment_without_a_snapshot_plans_as_new() {
    let (objects, cancel) = (Objects::default(), CancellationToken::new());
    let server = objects.serve().await;
    let document = kubernetes();
    let scripted = fresh(&document);
    let kubeconfig = kubeconfig(&scripted.path(""), &server.endpoint);
    let events = Events::default();
    deployment(&scripted, &kubeconfig, KEY)
        .with_progress(events.recording())
        .plan(&document, &cancel)
        .await
        .unwrap();
    assert!(!restored(&events));
    assert!(scripted.intent().is_some());
    assert_eq!(objects.len(), 0, "a plan keeps no snapshot");
}

#[tokio::test]
async fn a_destroy_keeps_the_state_it_leaves_in_the_snapshot() {
    let (objects, cancel) = (Objects::default(), CancellationToken::new());
    let server = objects.serve().await;
    let document = kubernetes();
    let scripted = fresh(&document);
    let kubeconfig = kubeconfig(&scripted.path(""), &server.endpoint);
    let deployment = deployment(&scripted, &kubeconfig, KEY);
    deployment.apply(&document, &cancel).await.unwrap();
    let bound: Vec<Target> = compile::runtime_targets(&document, &scripted.generations())
        .unwrap()
        .into_iter()
        .filter(|target| target.kind == STORAGE_KIND)
        .collect();
    scripted.set("root.state", state_json(&bound));
    scripted.set("root.destroy.plan", destroy_plan_json(&bound, &[STORAGE]));
    let applied = secret(&objects, &document).unwrap();

    let destroyed = deployment.destroy(&cancel).await.unwrap();
    assert_eq!(destroyed.outcome, Outcome::Destroyed);
    assert_ne!(
        secret(&objects, &document).unwrap()["data"],
        applied["data"]
    );
    let after_destroy = saved(&scripted);

    fs::remove_dir_all(scripted.state()).unwrap();
    let events = Events::default();
    // The restored record is the destroyed deployment's, whatever the plan
    // then makes of it.
    let _ = deployment
        .clone()
        .with_progress(events.recording())
        .plan(&document, &cancel)
        .await;
    assert!(restored(&events));
    assert_eq!(saved(&scripted).0, after_destroy.0);
}

/// A Docker engine client whose gateway storage keeps files in memory.
#[derive(Default)]
struct Engine {
    /// Whether the gateway's storage exists.
    storage: Mutex<bool>,
    files: Mutex<BTreeMap<String, Vec<u8>>>,
}

impl EngineProbe for Engine {
    fn docker_desktop<'a>(
        &'a self,
        _engine: &'a str,
    ) -> futures_util::future::BoxFuture<'a, Option<bool>> {
        Box::pin(async { Some(false) })
    }
    fn read_gateway_file<'a>(
        &'a self,
        engine: &'a str,
        gateway: &'a str,
        name: &'a str,
        _limit: usize,
    ) -> futures_util::future::BoxFuture<'a, Result<Option<Vec<u8>>, Error>> {
        let file = self
            .files
            .lock()
            .unwrap()
            .get(&format!("{engine} {gateway} {name}"))
            .cloned();
        Box::pin(async move { Ok(file) })
    }
    fn write_gateway_file<'a>(
        &'a self,
        engine: &'a str,
        gateway: &'a str,
        name: &'a str,
        bytes: &'a [u8],
    ) -> futures_util::future::BoxFuture<'a, Result<bool, Error>> {
        let storage = *self.storage.lock().unwrap();
        if storage {
            self.files
                .lock()
                .unwrap()
                .insert(format!("{engine} {gateway} {name}"), bytes.to_vec());
        }
        Box::pin(async move { Ok(storage) })
    }
}

#[tokio::test]
async fn a_docker_deployment_restores_a_lost_state_directory_from_its_data_volume() {
    let cancel = CancellationToken::new();
    let document = docker();
    let scripted = fresh(&document);
    let engine = Arc::new(Engine::default());
    let deployment =
        deployment(&scripted, &scripted.path("kubeconfig"), KEY).with_engine_probe(engine.clone());

    // Before the gateway's storage exists there is nowhere to keep it, and
    // that is no failure.
    let events = Events::default();
    deployment
        .clone()
        .with_progress(events.recording())
        .apply(&document, &cancel)
        .await
        .unwrap();
    assert!(engine.files.lock().unwrap().is_empty());
    assert!(!events.contains(|event| matches!(event, Progress::Warning { .. })));

    *engine.storage.lock().unwrap() = true;
    deployment.apply(&document, &cancel).await.unwrap();
    let file = format!(
        "unix:///var/run/docker.sock {}-gateway nemoclaw-recovery.snapshot",
        document.workspace()
    );
    let kept = engine.files.lock().unwrap().get(&file).cloned();
    assert!(kept.is_some(), "the apply keeps a snapshot");
    let applied = saved(&scripted);

    fs::remove_dir_all(scripted.state()).unwrap();
    let events = Events::default();
    deployment
        .clone()
        .with_progress(events.recording())
        .plan(&document, &cancel)
        .await
        .unwrap();
    assert!(restored(&events));
    assert_eq!(saved(&scripted), applied);

    fs::remove_dir_all(scripted.state()).unwrap();
    let mut altered = kept.unwrap();
    altered[10] ^= 1;
    engine.files.lock().unwrap().insert(file, altered);
    refused(deployment.plan(&document, &cancel).await);
    assert_eq!(scripted.intent(), None, "nothing is restored");
}

/// A caller that supplies no engine client can't look for a Docker
/// deployment's snapshot, so a plan in an empty state directory is refused;
/// in a directory with state, its apply succeeds and warns that it kept none.
#[tokio::test]
async fn a_caller_without_an_engine_client_cant_keep_a_docker_snapshot() {
    let cancel = CancellationToken::new();
    let document = docker();
    let scripted = fresh(&document);
    let without = deployment(&scripted, &scripted.path("kubeconfig"), KEY);
    let error = without.plan(&document, &cancel).await.unwrap_err();
    assert!(
        error
            .to_string()
            .contains("supplies no Docker engine client"),
        "{error}"
    );
    assert_eq!(scripted.intent(), None);

    deployment(&scripted, &scripted.path("kubeconfig"), KEY)
        .with_engine_probe(Arc::new(Engine::default()))
        .plan(&document, &cancel)
        .await
        .unwrap();
    let events = Events::default();
    without
        .with_progress(events.recording())
        .apply(&document, &cancel)
        .await
        .expect("the apply succeeds without a snapshot");
    assert!(events.contains(|event| matches!(
        event,
        Progress::Warning { message } if message.contains("recovery snapshot wasn't updated")
    )));
}

#[tokio::test]
async fn a_short_recovery_key_is_refused_before_anything_changes() {
    let document = docker();
    let scripted = fresh(&document);
    let error = deployment(&scripted, &scripted.path("kubeconfig"), "short")
        .with_engine_probe(Arc::new(Engine::default()))
        .apply(&document, &CancellationToken::new())
        .await
        .unwrap_err();
    assert!(
        error.to_string().contains("at least 32 characters"),
        "{error}"
    );
    assert!(
        !scripted
            .commands()
            .iter()
            .any(|command| command.ends_with(" apply"))
    );
}

#[test]
fn recovery_needs_a_managed_docker_kubernetes_or_openshift_gateway_and_no_state_backend() {
    let parse = |gateway: Value, state: Option<Value>| {
        let mut value = crate::support::fixture("local.yaml");
        value["spec"]["gateway"] = gateway;
        if let Some(state) = state {
            value["spec"]["state"] = state;
        }
        value["spec"]["recovery"] = json!({"key": {"env": "TEST_RECOVERY_KEY"}});
        Document::parse(value.to_string().as_bytes()).map_err(|error| error.to_string())
    };
    let managed = json!({"management": "managed"});
    assert!(parse(managed.clone(), None).is_ok());
    for gateway in [
        json!({"management": "external", "target": {"docker": {}}, "endpoint": "http://127.0.0.1:17671"}),
        json!({"management": "managed", "target": {"podman": {"engine": "unix:///run/user/1000/podman/podman.sock"}}}),
    ] {
        let error = parse(gateway, None).unwrap_err();
        assert!(
            error.contains("recovery requires a managed Docker, Kubernetes, or OpenShift gateway"),
            "{error}"
        );
    }
    let error = parse(managed, Some(json!({"backend": "local"}))).unwrap_err();
    assert!(
        error.contains("recovery and state can't both be set"),
        "{error}"
    );
}

#[test]
fn compile_refuses_a_document_that_keeps_a_recovery_snapshot() {
    let error = nemoclaw_sdk::project::check(&docker())
        .expect_err("a project for a document with spec.recovery")
        .to_string();
    assert!(error.contains("remove spec.recovery to compile"), "{error}");
}
