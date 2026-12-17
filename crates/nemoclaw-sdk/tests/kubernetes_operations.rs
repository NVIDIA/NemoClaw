// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Kubernetes preparation and observation around the native Helm release.
#![cfg(unix)]

use crate::{kube_api::Objects, kube_client::client};
use nemoclaw_sdk::{
    ObservationError,
    kubernetes::{
        AUTH_KIND, GATEWAY_KIND, STORAGE_KIND, Spec,
        operations::{Operations, Response},
        receipt::Receipt,
    },
};
use serde_json::json;
use std::path::Path;

const OWNER: &str = "00000000-0000-4000-8000-000000000001";
const NAME: &str = "nc-0123456789abcdef-gateway";

fn spec(kind: &str) -> Spec {
    spec_on(kind, "kubernetes")
}

fn spec_on(kind: &str, provider: &str) -> Spec {
    serde_json::from_value(json!({
        "layout": 1, "kind": kind, "name": NAME, "owner": OWNER,
        "generation": "0123456789abcdef0123456789abcdef",
        "settings": {
            "target": {provider: {
                "kubeconfig": {"env": "TEST_CLUSTER_CONFIG"}, "context": "selected", "namespace": "agents",
                "authentication": {"profile": "development"}
            }}
        }
    }))
    .unwrap()
}

/// A spec whose gateway trusts an existing OIDC issuer.
fn oidc_spec(kind: &str) -> Spec {
    let mut spec = spec(kind);
    spec.settings.target.cluster_mut().unwrap().authentication = serde_json::from_value(json!({
        "profile": "oidc", "token": {"env": "OIDC_TOKEN"}
    }))
    .unwrap();
    spec
}

/// A cluster with nothing in it yet: storage reads nothing outside the
/// target namespace.
fn cluster() -> Objects {
    Objects::default()
}

fn ready_gateway(objects: &Objects) {
    objects.insert(json!({"apiVersion": "apps/v1", "kind": "StatefulSet",
        "metadata": {"name": NAME, "namespace": "agents", "uid": "gateway-uid", "generation": 1,
            "labels": {"app.kubernetes.io/instance": NAME},
            "annotations": {"meta.helm.sh/release-name": NAME, "meta.helm.sh/release-namespace": "agents"}},
        "status": {"readyReplicas": 1, "observedGeneration": 1}}));
}

async fn operations(
    objects: &Objects,
    directory: &Path,
) -> (crate::transport::Fixture, Operations) {
    let fixture = objects.serve().await;
    let operations = Operations {
        client: client(&fixture),
        state: directory.join("state"),
    };
    (fixture, operations)
}

#[tokio::test]
async fn nothing_exists_before_the_first_apply() {
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&cluster(), directory.path()).await;
    for kind in [STORAGE_KIND, AUTH_KIND, GATEWAY_KIND] {
        let response = operations.read(&spec(kind), None).await.unwrap();
        assert_eq!(response, Response::default(), "{kind}");
    }
}

#[tokio::test]
async fn planning_accepts_an_existing_namespace_unless_another_deployment_created_it() {
    for (labels, refused) in [
        (json!({"team": "agents"}), false),
        (json!({"nemoclaw.nvidia.com/uid": OWNER}), false),
        (
            json!({"nemoclaw.nvidia.com/uid": "00000000-0000-4000-8000-000000000002"}),
            true,
        ),
    ] {
        let objects = cluster();
        objects.insert(json!({"apiVersion": "v1", "kind": "Namespace",
            "metadata": {"name": "agents", "labels": labels}}));
        let directory = tempfile::tempdir().unwrap();
        let (_fixture, operations) = operations(&objects, directory.path()).await;
        let count = objects.len();
        let result = operations.plan(&spec(STORAGE_KIND)).await;
        if refused {
            assert!(
                matches!(
                    &result,
                    Err(ObservationError::BindingChanged(detail))
                        if &**detail == "Namespace agents belongs to another NemoClaw deployment"
                ),
                "{result:?}"
            );
        } else {
            result.unwrap();
        }
        assert_eq!(objects.len(), count, "planning wrote to the cluster");
        assert!(!directory.path().join("state").exists());
    }
}

#[tokio::test]
async fn planning_accepts_a_new_namespace_and_the_one_this_deployment_created() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.plan(&spec(STORAGE_KIND)).await.unwrap();
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    operations.plan(&spec(STORAGE_KIND)).await.unwrap();
}

#[tokio::test]
async fn planning_refuses_a_bound_namespace_that_is_missing_or_replaced() {
    for replaced in [false, true] {
        let objects = cluster();
        let directory = tempfile::tempdir().unwrap();
        let (_fixture, operations) = operations(&objects, directory.path()).await;
        operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
        let receipt = std::fs::read(operations.state.join("receipt.json")).unwrap();
        let mut namespace = objects.get("v1", "Namespace", "", "agents").unwrap();
        objects
            .0
            .lock()
            .unwrap()
            .retain(|_, object| object["kind"] != "Namespace");
        if replaced {
            namespace["metadata"]["uid"] = json!("replacement");
            objects.insert(namespace);
        }
        let before = objects.0.lock().unwrap().clone();
        let result = operations.plan(&spec(STORAGE_KIND)).await;
        let expected = if replaced {
            "was replaced"
        } else {
            "is missing"
        };
        assert!(
            matches!(&result, Err(ObservationError::BindingChanged(detail))
                if detail.contains(expected)),
            "{result:?}"
        );
        assert_eq!(
            *objects.0.lock().unwrap(),
            before,
            "planning changed the cluster"
        );
        assert_eq!(
            std::fs::read(operations.state.join("receipt.json")).unwrap(),
            receipt,
            "planning changed the receipt"
        );
    }
}

#[tokio::test]
async fn observing_an_installed_gateway_does_not_invoke_helm() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    ready_gateway(&objects);
    let before = objects.0.lock().unwrap().clone();
    operations.ensure(&spec(GATEWAY_KIND), None).await.unwrap();
    assert_eq!(*objects.0.lock().unwrap(), before);
    assert!(
        !directory.path().join("helm.log").exists(),
        "the Helm provider owns release installation"
    );
}

fn ingress_gateway() -> Spec {
    let mut gateway = serde_json::to_value(spec(GATEWAY_KIND)).unwrap();
    gateway["settings"]["target"]["kubernetes"]["serviceIngress"] = json!({
        "baseUrl":"https://apps.example.org:30443",
        "tlsSecretName":"apps-tls",
        "sourceCIDRs":["192.0.2.0/24"]
    });
    let gateway: Spec = serde_json::from_value(gateway).unwrap();
    Spec::from_row(GATEWAY_KIND, &gateway.row().unwrap()).unwrap()
}

fn supervisor(objects: &Objects, replicas: u32) {
    objects.insert(json!({
        "apiVersion":"apps/v1", "kind":"Deployment",
        "metadata":{"name":format!("{NAME}-supervisor"), "namespace":"agents",
            "labels":{"app.kubernetes.io/instance": NAME},
            "annotations":{"meta.helm.sh/release-name":NAME,"meta.helm.sh/release-namespace":"agents"}},
        "spec":{"replicas":replicas,"selector":{"matchLabels":{
            "app.kubernetes.io/name":"openshell-supervisor",
            "app.kubernetes.io/instance":NAME,
            "app.kubernetes.io/component":"supervisor"
        }}},
        "status":{"readyReplicas":replicas,"replicas":replicas}
    }));
}

async fn ingress_prerequisites(objects: &Objects, ops: &Operations) {
    ops.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    ops.ensure(&spec(AUTH_KIND), None).await.unwrap();
    ready_gateway(objects);
    supervisor(objects, 1);
    objects.insert(json!({"apiVersion":"v1", "kind":"Secret",
        "metadata":{"name":"apps-tls", "namespace":"agents"}}));
}

#[tokio::test]
async fn service_ingress_binds_one_shared_supervisor_and_keeps_the_operators_tls_secret() {
    let gateway = ingress_gateway();
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    let before = objects.0.lock().unwrap().clone();
    assert!(
        operations.plan(&gateway).await.is_err(),
        "missing TLS Secret"
    );
    assert_eq!(*objects.0.lock().unwrap(), before);
    ingress_prerequisites(&objects, &operations).await;
    let before = objects.0.lock().unwrap().clone();
    operations.plan(&gateway).await.unwrap();
    assert_eq!(*objects.0.lock().unwrap(), before);
    let observed = operations.ensure(&gateway, None).await.unwrap();
    assert_eq!(observed.running, Some(true));
    let id = observed.id.as_deref();
    let name = format!("{NAME}-apps");
    let service = objects.get("v1", "Service", "agents", &name).unwrap();
    let policy = objects
        .get("networking.k8s.io/v1", "NetworkPolicy", "agents", &name)
        .unwrap();
    let selected = &service["spec"]["selector"];
    assert_eq!(selected["app.kubernetes.io/instance"], NAME);
    assert_eq!(selected["app.kubernetes.io/component"], "supervisor");
    assert_eq!(service["spec"]["type"], "NodePort");
    assert_eq!(service["spec"]["externalTrafficPolicy"], "Local");
    assert_eq!(service["spec"]["ports"][0]["nodePort"], 30443);
    assert_eq!(service["spec"]["ports"][0]["targetPort"], "app");
    assert_eq!(policy["spec"]["podSelector"]["matchLabels"], *selected);
    assert_eq!(
        policy["spec"]["ingress"],
        json!([{
            "from":[{"ipBlock":{"cidr":"192.0.2.0/24"}}], "ports":[{"protocol":"TCP","port":9443}]
        }])
    );
    let installed = objects.0.lock().unwrap().clone();
    assert_eq!(operations.ensure(&gateway, id).await.unwrap(), observed);
    assert_eq!(*objects.0.lock().unwrap(), installed);
    operations.remove(&gateway, id).await.unwrap();
    assert_eq!(*objects.0.lock().unwrap(), before);
}

#[tokio::test]
async fn service_ingress_checks_supervisor_attachment_without_a_port_forward_in_cluster() {
    let mut gateway = ingress_gateway();
    let target = gateway.settings.target.cluster_mut().unwrap();
    target.kubeconfig = None;
    target.context = None;
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    ingress_prerequisites(&objects, &operations).await;
    let mut workload = objects
        .get("apps/v1", "StatefulSet", "agents", NAME)
        .unwrap();
    workload["spec"] = json!({"template":{"spec":{"containers":[{
        "ports":[{"name":"grpc","containerPort":8080},{"name":"metrics","containerPort":9090}]
    }]}}});
    objects.insert(workload);
    operations.ensure(&gateway, None).await.unwrap();

    let metrics = operations
        .supervisor_metrics(&gateway)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(metrics.endpoint(), format!("http://{NAME}.agents.svc:9090"));
    assert!(metrics.environment().is_empty());
}

#[tokio::test]
async fn service_ingress_and_gateway_exposure_publish_distinct_ports_without_metrics() {
    let mut gateway = ingress_gateway();
    gateway.settings.target.cluster_mut().unwrap().expose = Some(
        serde_json::from_value(json!({
            "endpoint":"https://192.0.2.10:30080", "service":{"type":"NodePort"}
        }))
        .unwrap(),
    );
    let gateway = Spec::from_row(GATEWAY_KIND, &gateway.row().unwrap()).unwrap();
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    ingress_prerequisites(&objects, &operations).await;
    let before = objects.0.lock().unwrap().clone();
    let observed = operations.ensure(&gateway, None).await.unwrap();
    for (suffix, component, port, target) in [
        ("api", "openshell", 30080, "grpc"),
        ("apps", "openshell-supervisor", 30443, "app"),
    ] {
        let service = objects
            .get("v1", "Service", "agents", &format!("{NAME}-{suffix}"))
            .unwrap();
        assert_eq!(
            service["spec"]["selector"]["app.kubernetes.io/name"],
            component
        );
        let ports = service["spec"]["ports"].as_array().unwrap();
        assert_eq!(ports.len(), 1);
        assert_eq!(ports[0]["nodePort"], port);
        assert_eq!(ports[0]["targetPort"], target);
    }
    operations
        .remove(&gateway, observed.id.as_deref())
        .await
        .unwrap();
    assert_eq!(*objects.0.lock().unwrap(), before);
}

#[tokio::test]
async fn service_ingress_refuses_multiple_supervisors_and_does_not_delete_a_replacement() {
    let gateway = ingress_gateway();
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    ingress_prerequisites(&objects, &operations).await;
    supervisor(&objects, 2);
    let before = objects.0.lock().unwrap().clone();
    assert!(operations.ensure(&gateway, None).await.is_err());
    assert_eq!(*objects.0.lock().unwrap(), before);
    supervisor(&objects, 1);
    let observed = operations.ensure(&gateway, None).await.unwrap();
    let id = observed.id.as_deref();
    let mut policy = objects
        .get(
            "networking.k8s.io/v1",
            "NetworkPolicy",
            "agents",
            &format!("{NAME}-apps"),
        )
        .unwrap();
    policy["metadata"]["uid"] = json!("replacement");
    objects.insert(policy);
    let before = objects.0.lock().unwrap().clone();
    assert!(operations.read(&gateway, id).await.is_err());
    assert!(operations.remove(&gateway, id).await.is_err());
    assert_eq!(*objects.0.lock().unwrap(), before);
}

#[tokio::test]
async fn service_ingress_never_adopts_a_service_or_removes_it_after_a_partial_install() {
    let gateway = ingress_gateway();
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    ingress_prerequisites(&objects, &operations).await;
    let name = format!("{NAME}-apps");
    let other = json!({"apiVersion":"v1","kind":"Service",
        "metadata":{"name":name, "namespace":"agents", "uid":"operator-owned"}});
    objects.insert(other);
    let before = objects.0.lock().unwrap().clone();
    assert!(operations.plan(&gateway).await.is_err());
    assert_eq!(*objects.0.lock().unwrap(), before);

    // If the operator creates that Service after plan, only the policy can
    // be installed. Destroy has to keep the foreign Service.
    assert!(operations.ensure(&gateway, None).await.is_err());
    let observed = operations.read_for_removal(&gateway, None).await.unwrap();
    assert_eq!(observed.running, Some(false));
    assert!(
        objects
            .get("networking.k8s.io/v1", "NetworkPolicy", "agents", &name)
            .is_some()
    );
    operations
        .remove(&gateway, observed.id.as_deref())
        .await
        .unwrap();
    assert_eq!(*objects.0.lock().unwrap(), before);
}

#[tokio::test]
async fn service_ingress_rejects_drift_and_recovers_an_interrupted_delete() {
    let gateway = ingress_gateway();
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    ingress_prerequisites(&objects, &operations).await;
    objects.insert(json!({
        "apiVersion":"v1", "kind":"Secret",
        "metadata":{"name":format!("{NAME}-client-tls"), "namespace":"agents"},
        "data":{"ca.crt":"Y2E=", "tls.crt":"Y3J0", "tls.key":"a2V5"}
    }));
    let before = objects.0.lock().unwrap().clone();
    let observed = operations.ensure(&gateway, None).await.unwrap();
    let id = observed.id.as_deref();
    let name = format!("{NAME}-apps");
    let mut service = objects.get("v1", "Service", "agents", &name).unwrap();
    service["spec"]["ports"][0]["targetPort"] = json!("runtime");
    objects.insert(service);
    assert!(operations.read(&gateway, id).await.is_err());
    let path = format!("/api/v1/namespaces/agents/services/{name}");
    objects.0.lock().unwrap().remove(&path);
    assert!(operations.read(&gateway, id).await.is_err());
    // Removing sandboxes still needs the gateway API when the operator
    // has lost the application Service.
    let connection = operations.connect(&gateway).await.unwrap();
    assert!(connection.endpoint().starts_with("https://127.0.0.1:"));
    operations.remove(&gateway, id).await.unwrap();
    assert_eq!(*objects.0.lock().unwrap(), before);
}

#[tokio::test]
async fn missing_bound_auth_files_fail_without_regeneration() {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    ready_gateway(&objects);
    operations.ensure(&spec(GATEWAY_KIND), None).await.unwrap();
    objects.insert(json!({
        "apiVersion": "v1", "kind": "Secret", "type": "kubernetes.io/tls",
        "metadata": {"name": format!("{NAME}-client-tls"), "namespace": "agents"},
        "data": {
            "ca.crt": STANDARD.encode("synthetic gateway CA"),
            "tls.crt": STANDARD.encode("synthetic client certificate"),
            "tls.key": STANDARD.encode("synthetic client key"),
        },
    }));
    let before = objects.0.lock().unwrap().clone();
    let receipt = std::fs::read(operations.state.join("receipt.json")).unwrap();
    let authentication = operations.state.join("auth");
    std::fs::remove_dir_all(&authentication).unwrap();

    let read = operations.read(&spec(AUTH_KIND), auth.id.as_deref()).await;
    let gateway = spec(GATEWAY_KIND);
    let connection = operations.connect(&gateway).await;
    let refresh_failed = read.is_err();
    let connection_failed = connection.is_err();
    let material_regenerated = authentication.exists();
    drop(connection);

    assert!(
        *objects.0.lock().unwrap() == before,
        "lost local authentication must not change existing cluster objects"
    );
    assert!(
        std::fs::read(operations.state.join("receipt.json")).unwrap() == receipt,
        "lost local authentication must preserve the bound receipt"
    );
    assert!(
        refresh_failed && connection_failed && !material_regenerated,
        "bound issuer material is missing: refresh_failed={refresh_failed}, connection_failed={connection_failed}, material_regenerated={material_regenerated}"
    );
}

#[tokio::test]
async fn substituted_local_authentication_material_is_refused() {
    use nemoclaw_sdk::kubernetes::auth::Development;

    for files in [
        &["ca.key"][..],
        &["ca.crt"][..],
        &["server.key"][..],
        &["server.crt"][..],
        &["signing.pk8"][..],
        &["ca.key", "ca.crt"][..],
        &["server.key", "server.crt"][..],
        &[
            "ca.key",
            "ca.crt",
            "server.key",
            "server.crt",
            "signing.pk8",
        ][..],
    ] {
        let objects = cluster();
        let directory = tempfile::tempdir().unwrap();
        let (_fixture, operations) = operations(&objects, directory.path()).await;
        operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
        let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
        let replacement = directory.path().join("replacement");
        Development::new(replacement.clone(), NAME, "agents", OWNER)
            .ensure()
            .unwrap();
        for file in files {
            std::fs::copy(
                replacement.join(file),
                operations.state.join("auth").join(file),
            )
            .unwrap();
        }
        let before = objects.0.lock().unwrap().clone();
        let receipt = std::fs::read(operations.state.join("receipt.json")).unwrap();
        assert!(
            operations
                .read(&spec(AUTH_KIND), auth.id.as_deref())
                .await
                .is_err(),
            "refresh must refuse substituted {files:?}"
        );
        assert!(
            operations
                .ensure(&spec(AUTH_KIND), auth.id.as_deref())
                .await
                .is_err(),
            "apply must refuse substituted {files:?}"
        );
        assert!(
            *objects.0.lock().unwrap() == before,
            "cluster objects stay unchanged"
        );
        assert!(
            std::fs::read(operations.state.join("receipt.json")).unwrap() == receipt,
            "the original receipt stays unchanged"
        );
    }
}

#[tokio::test]
async fn substituted_issuer_trust_is_refused_before_reconciliation() {
    for (suffix, field, replacement) in [
        ("-ca", "ca.crt", "another CA"),
        ("", "jwks", r#"{"keys":[]}"#),
        (
            "",
            "openid-configuration",
            r#"{"issuer":"https://another.example"}"#,
        ),
    ] {
        let objects = cluster();
        let directory = tempfile::tempdir().unwrap();
        let (_fixture, operations) = operations(&objects, directory.path()).await;
        operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
        let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
        let mut changed = objects
            .get("v1", "ConfigMap", "agents", &format!("{NAME}-oidc{suffix}"))
            .unwrap();
        changed["data"][field] = json!(replacement);
        objects.insert(changed);
        let before = objects.0.lock().unwrap().clone();
        assert_eq!(
            operations.read(&spec(AUTH_KIND), auth.id.as_deref()).await,
            Err(ObservationError::BindingMismatch),
            "refresh must refuse a substituted issuer {field}"
        );
        assert_eq!(
            operations
                .ensure(&spec(AUTH_KIND), auth.id.as_deref())
                .await,
            Err(ObservationError::BindingMismatch),
            "apply must not overwrite a substituted issuer {field}"
        );
        assert!(
            *objects.0.lock().unwrap() == before,
            "cluster objects stay unchanged"
        );
    }
}

#[tokio::test]
async fn missing_local_authentication_does_not_block_confirmed_issuer_cleanup() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    let storage = operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    ready_gateway(&objects);
    operations.ensure(&spec(GATEWAY_KIND), None).await.unwrap();
    let authentication = operations.state.join("auth");
    std::fs::remove_dir_all(&authentication).unwrap();
    let before = objects.0.lock().unwrap().clone();
    assert_eq!(
        operations
            .remove(&spec(AUTH_KIND), auth.id.as_deref())
            .await,
        Err(ObservationError::Incomplete),
        "the gateway must be absent before issuer removal"
    );
    assert!(*objects.0.lock().unwrap() == before);
    objects
        .0
        .lock()
        .unwrap()
        .retain(|path, _| !path.contains("/statefulsets/"));
    operations
        .remove(&spec(AUTH_KIND), auth.id.as_deref())
        .await
        .unwrap();
    assert!(
        Receipt::load(&operations.state, OWNER, NAME)
            .unwrap()
            .unwrap()
            .issuer
            .is_empty()
    );
    assert_eq!(
        operations
            .read(&spec(STORAGE_KIND), storage.id.as_deref())
            .await
            .unwrap(),
        storage
    );
    assert!(
        !authentication.exists(),
        "cleanup must not recreate local credentials"
    );
}

#[tokio::test]
async fn storage_and_authentication_are_prepared_before_the_gateway_is_observed() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    let storage = operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    assert_eq!(storage.running, Some(true));
    let storage_id = storage.id.clone().unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    assert_eq!(auth.running, Some(true));
    assert!(
        objects
            .get("apps/v1", "StatefulSet", "agents", NAME)
            .is_none()
    );
    ready_gateway(&objects);
    let gateway = operations.ensure(&spec(GATEWAY_KIND), None).await.unwrap();
    assert_eq!(gateway.running, Some(true));
    assert_eq!(gateway.id.as_deref(), Some("gateway-uid"));
    // The development issuer runs beside the gateway, serving public documents only.
    let issuer = format!("{NAME}-oidc");
    let documents = objects.get("v1", "ConfigMap", "agents", &issuer).unwrap();
    let jwks: serde_json::Value =
        serde_json::from_str(documents["data"]["jwks"].as_str().unwrap()).unwrap();
    assert_eq!(jwks["keys"][0]["crv"], "Ed25519");
    assert!(
        jwks["keys"][0].get("d").is_none(),
        "the private key must stay local"
    );
    for (api_version, kind) in [
        ("apps/v1", "Deployment"),
        ("v1", "Service"),
        ("networking.k8s.io/v1", "NetworkPolicy"),
    ] {
        assert!(
            objects.get(api_version, kind, "agents", &issuer).is_some(),
            "{kind}"
        );
    }
    let policy = objects
        .get("networking.k8s.io/v1", "NetworkPolicy", "agents", &issuer)
        .unwrap();
    assert_eq!(policy["spec"]["egress"], json!([]));
    // A later read sees the same identities.
    let read = operations
        .read(&spec(STORAGE_KIND), Some(&storage_id))
        .await
        .unwrap();
    assert_eq!(read.id.as_deref(), Some(storage_id.as_str()));
    let read = operations
        .read(&spec(GATEWAY_KIND), Some("gateway-uid"))
        .await
        .unwrap();
    assert_eq!(read.running, Some(true));
}

#[tokio::test]
async fn an_oidc_profile_writes_no_issuer_and_identifies_authentication_by_its_namespace() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations
        .ensure(&oidc_spec(STORAGE_KIND), None)
        .await
        .unwrap();
    let unready = operations.read(&oidc_spec(AUTH_KIND), None).await.unwrap();
    assert_eq!((unready.id, unready.running), (None, None));
    let before = objects.0.lock().unwrap().clone();
    let auth = operations
        .ensure(&oidc_spec(AUTH_KIND), None)
        .await
        .unwrap();
    assert!(
        *objects.0.lock().unwrap() == before,
        "an existing issuer needs no issuer Deployment, Secret or ConfigMap"
    );
    assert!(
        !operations.state.join("auth").exists(),
        "an existing issuer needs no local signing material"
    );
    let namespace = objects.get("v1", "Namespace", "", "agents").unwrap();
    assert_eq!(auth.id.as_deref(), namespace["metadata"]["uid"].as_str());
    assert_eq!(auth.running, Some(true));
    assert_eq!(
        operations
            .read(&oidc_spec(AUTH_KIND), auth.id.as_deref())
            .await
            .unwrap(),
        auth
    );
}

/// The namespace annotations OpenShift writes when it creates a project.
fn assign_openshift_range(objects: &Objects) {
    let mut namespace = objects.get("v1", "Namespace", "", "agents").unwrap();
    namespace["metadata"]["annotations"] = json!({
        "openshift.io/sa.scc.uid-range": "1000680000/10000",
        "openshift.io/sa.scc.supplemental-groups": "1000690000/10000",
    });
    objects.insert(namespace);
}

/// OpenShift assigns the gateway its UID at admission, so authentication
/// neither waits for the namespace's range nor stops when it changes.
#[tokio::test]
async fn openshift_authentication_reads_no_namespace_range() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations
        .ensure(&spec_on(STORAGE_KIND, "openshift"), None)
        .await
        .unwrap();
    let spec = spec_on(AUTH_KIND, "openshift");
    let response = operations.ensure(&spec, None).await.unwrap();
    assert_eq!(response.running, Some(true));
    assign_openshift_range(&objects);
    assert_eq!(
        operations
            .read(&spec, response.id.as_deref())
            .await
            .unwrap(),
        response
    );
}

#[tokio::test]
async fn authentication_and_gateway_observation_require_their_prerequisites() {
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&cluster(), directory.path()).await;
    for kind in [AUTH_KIND, GATEWAY_KIND] {
        assert!(matches!(
            operations.ensure(&spec(kind), None).await,
            Err(ObservationError::Incomplete)
        ));
    }
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    assert!(matches!(
        operations.ensure(&spec(GATEWAY_KIND), None).await,
        Err(ObservationError::Incomplete)
    ));
    assert!(!directory.path().join("helm.log").exists());
}

#[tokio::test]
async fn a_replaced_gateway_is_a_binding_mismatch() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    ready_gateway(&objects);
    operations.ensure(&spec(GATEWAY_KIND), None).await.unwrap();
    objects.insert(json!({"apiVersion": "apps/v1", "kind": "StatefulSet",
        "metadata": {"name": NAME, "namespace": "agents", "uid": "someone-else"},
        "status": {"readyReplicas": 1}}));
    assert!(matches!(
        operations
            .read(&spec(GATEWAY_KIND), Some("gateway-uid"))
            .await,
        Err(ObservationError::BindingMismatch)
    ));
    assert_eq!(
        operations.read(&spec(AUTH_KIND), auth.id.as_deref()).await,
        Err(ObservationError::BindingMismatch),
        "authentication refresh must gate native Helm changes"
    );
    assert_eq!(
        operations
            .read_for_removal(&spec(AUTH_KIND), auth.id.as_deref())
            .await,
        Err(ObservationError::BindingMismatch),
        "teardown also refuses a substituted gateway"
    );
    assert_eq!(
        operations
            .remove(&spec(GATEWAY_KIND), Some("gateway-uid"))
            .await,
        Err(ObservationError::BindingMismatch)
    );
}

#[tokio::test]
async fn a_missing_bound_gateway_blocks_authentication_refresh_before_helm() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    ready_gateway(&objects);
    operations.ensure(&spec(GATEWAY_KIND), None).await.unwrap();
    objects
        .0
        .lock()
        .unwrap()
        .retain(|path, _| !path.contains("/statefulsets/"));
    assert_eq!(
        operations.read(&spec(AUTH_KIND), auth.id.as_deref()).await,
        Err(ObservationError::BindingMismatch)
    );
    assert_eq!(
        operations
            .ensure(&spec(AUTH_KIND), auth.id.as_deref())
            .await,
        Err(ObservationError::BindingMismatch)
    );
    assert_eq!(
        operations
            .read_for_removal(&spec(AUTH_KIND), auth.id.as_deref())
            .await
            .unwrap(),
        auth,
        "interrupted destroy can finish after the release disappeared"
    );
}

#[tokio::test]
async fn an_unready_existing_gateway_keeps_its_identity_and_can_be_observed_again() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    ready_gateway(&objects);
    let mut unready = objects
        .get("apps/v1", "StatefulSet", "agents", NAME)
        .unwrap();
    unready["status"]["readyReplicas"] = json!(0);
    objects.insert(unready);
    let gateway = operations.ensure(&spec(GATEWAY_KIND), None).await.unwrap();
    assert_eq!(gateway.id.as_deref(), Some("gateway-uid"));
    assert_eq!(gateway.running, Some(false));
    assert_eq!(
        operations
            .read(&spec(AUTH_KIND), auth.id.as_deref())
            .await
            .unwrap(),
        auth
    );
    ready_gateway(&objects);
    let recovered = operations
        .ensure(&spec(GATEWAY_KIND), gateway.id.as_deref())
        .await
        .unwrap();
    assert_eq!(recovered.id, gateway.id);
    assert_eq!(recovered.running, Some(true));
}

#[tokio::test]
async fn cleanup_waits_for_helm_and_keeps_storage() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    let storage = operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    ready_gateway(&objects);
    operations.ensure(&spec(GATEWAY_KIND), None).await.unwrap();
    let before = objects.0.lock().unwrap().clone();
    let receipt = Receipt::load(&operations.state, OWNER, NAME)
        .unwrap()
        .unwrap();
    operations
        .remove(&spec(GATEWAY_KIND), Some("gateway-uid"))
        .await
        .unwrap();
    assert_eq!(*objects.0.lock().unwrap(), before);
    assert_eq!(
        Receipt::load(&operations.state, OWNER, NAME).unwrap(),
        Some(receipt)
    );
    assert_eq!(
        operations
            .remove(&spec(AUTH_KIND), auth.id.as_deref())
            .await,
        Err(ObservationError::Incomplete)
    );
    assert_eq!(*objects.0.lock().unwrap(), before);
    // The native Helm provider deletes the release before issuer cleanup.
    objects
        .0
        .lock()
        .unwrap()
        .retain(|path, _| !path.contains("/statefulsets/"));
    operations
        .remove(&spec(AUTH_KIND), auth.id.as_deref())
        .await
        .unwrap();
    let gateway = operations.read(&spec(GATEWAY_KIND), None).await.unwrap();
    assert_eq!(gateway.id, None);
    let kept = operations
        .read(&spec(STORAGE_KIND), storage.id.as_deref())
        .await
        .unwrap();
    assert_eq!(kept.id, storage.id);
    assert!(objects.get("v1", "Namespace", "", "agents").is_some());
    // The issuer is removed with the release.
    let issuer = format!("{NAME}-oidc");
    assert!(
        objects
            .get("apps/v1", "Deployment", "agents", &issuer)
            .is_none()
    );
    assert!(
        objects
            .get("v1", "ConfigMap", "agents", &format!("{issuer}-ca"))
            .is_none()
    );
}

#[tokio::test]
async fn an_operators_namespace_and_pull_secret_survive_apply_and_destroy() {
    let objects = cluster();
    crate::kubernetes_storage::operator_namespace(&objects, json!({"team": "agents"}));
    let operator = |objects: &Objects| {
        (
            objects.get("v1", "Namespace", "", "agents").unwrap(),
            objects
                .get("v1", "Secret", "agents", "registry-credentials")
                .unwrap(),
        )
    };
    let before = operator(&objects);
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    let storage = operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    assert_eq!(storage.id.as_deref(), Some("operator-ns"));
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    ready_gateway(&objects);
    operations.ensure(&spec(GATEWAY_KIND), None).await.unwrap();
    assert_eq!(
        operator(&objects),
        before,
        "apply changed the operator's objects"
    );

    operations
        .remove(&spec(GATEWAY_KIND), Some("gateway-uid"))
        .await
        .unwrap();
    objects
        .0
        .lock()
        .unwrap()
        .retain(|path, _| !path.contains("/statefulsets/"));
    operations
        .remove(&spec(AUTH_KIND), auth.id.as_deref())
        .await
        .unwrap();
    assert_eq!(
        operator(&objects),
        before,
        "destroy changed the operator's objects"
    );
    let kept = operations
        .read(&spec(STORAGE_KIND), storage.id.as_deref())
        .await
        .unwrap();
    assert_eq!(kept.id.as_deref(), Some("operator-ns"));
}

#[tokio::test]
async fn authentication_refuses_replaced_storage_and_issuer_before_changes() {
    for (api, kind, namespace, name) in [
        ("v1", "Namespace", "", "agents".to_owned()),
        ("v1", "Secret", "agents", format!("{NAME}-kek")),
        ("apps/v1", "Deployment", "agents", format!("{NAME}-oidc")),
        ("v1", "ConfigMap", "agents", format!("{NAME}-oidc")),
    ] {
        let objects = cluster();
        let directory = tempfile::tempdir().unwrap();
        let (_fixture, operations) = operations(&objects, directory.path()).await;
        operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
        let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
        let mut substituted = objects.get(api, kind, namespace, &name).unwrap();
        substituted["metadata"]["uid"] = json!("replacement-uid");
        objects.insert(substituted);
        let before = objects.0.lock().unwrap().clone();
        let receipt = std::fs::read(operations.state.join("receipt.json")).unwrap();
        let address = if namespace.is_empty() {
            format!("{kind} {name}")
        } else {
            format!("{kind} {namespace}/{name}")
        };
        let result = operations.read(&spec(AUTH_KIND), auth.id.as_deref()).await;
        assert!(
            matches!(
                &result,
                Err(ObservationError::BindingChanged(detail))
                    if detail.starts_with(&format!("{address} was replaced"))
            ),
            "{kind}: {result:?}"
        );
        assert_eq!(
            operations
                .ensure(&spec(AUTH_KIND), auth.id.as_deref())
                .await,
            result,
            "{kind}"
        );
        assert_eq!(*objects.0.lock().unwrap(), before);
        assert_eq!(
            std::fs::read(operations.state.join("receipt.json")).unwrap(),
            receipt
        );
    }
}

#[tokio::test]
async fn a_missing_recorded_issuer_object_is_not_recreated_or_forgotten() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    let receipt = Receipt::load(&operations.state, OWNER, NAME)
        .unwrap()
        .unwrap();
    let missing = receipt.issuer.last().unwrap();
    let path = format!(
        "{}/{}",
        crate::kube_api::collection(&missing.api_version, &missing.kind, &missing.namespace),
        missing.name
    );
    objects.0.lock().unwrap().remove(&path);
    let before = objects.0.lock().unwrap().clone();
    let result = operations.read(&spec(AUTH_KIND), auth.id.as_deref()).await;
    assert!(
        matches!(
            &result,
            Err(ObservationError::BindingChanged(detail))
                if detail.ends_with(&format!("{}/{} is missing", missing.namespace, missing.name))
        ),
        "{result:?}"
    );
    assert_eq!(
        operations
            .ensure(&spec(AUTH_KIND), auth.id.as_deref())
            .await,
        result
    );
    assert_eq!(*objects.0.lock().unwrap(), before);
    assert_eq!(
        Receipt::load(&operations.state, OWNER, NAME).unwrap(),
        Some(receipt)
    );
}

#[tokio::test]
async fn gateway_observation_refuses_an_object_outside_the_helm_release() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    ready_gateway(&objects);
    let original = objects
        .get("apps/v1", "StatefulSet", "agents", NAME)
        .unwrap();
    for pointer in [
        "/metadata/annotations/meta.helm.sh~1release-name",
        "/metadata/annotations/meta.helm.sh~1release-namespace",
        "/metadata/labels/app.kubernetes.io~1instance",
    ] {
        let mut unrelated = original.clone();
        *unrelated.pointer_mut(pointer).unwrap() = json!("another-release");
        objects.insert(unrelated);
        assert_eq!(
            operations.ensure(&spec(GATEWAY_KIND), None).await,
            Err(ObservationError::BindingMismatch),
            "{pointer}"
        );
        assert!(
            Receipt::load(&operations.state, OWNER, NAME)
                .unwrap()
                .unwrap()
                .gateway
                .is_none()
        );
    }
}

#[tokio::test]
async fn interrupted_authentication_preparation_retains_its_identity_and_signing_key() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    let signing_key = std::fs::read(operations.state.join("auth/signing.pk8")).unwrap();
    let mut receipt = Receipt::load(&operations.state, OWNER, NAME)
        .unwrap()
        .unwrap();
    let last = receipt.issuer.pop().unwrap();
    let path = format!(
        "{}/{}",
        crate::kube_api::collection(&last.api_version, &last.kind, &last.namespace),
        last.name
    );
    objects.0.lock().unwrap().remove(&path);
    receipt.issuer_ready = false;
    receipt.save(&operations.state).unwrap();
    let incomplete = operations
        .read(&spec(AUTH_KIND), auth.id.as_deref())
        .await
        .unwrap();
    assert_eq!(incomplete.id, auth.id);
    assert_eq!(incomplete.running, Some(false));
    let recovered = operations
        .ensure(&spec(AUTH_KIND), auth.id.as_deref())
        .await
        .unwrap();
    assert_eq!(recovered, auth);
    assert_eq!(
        std::fs::read(operations.state.join("auth/signing.pk8")).unwrap(),
        signing_key
    );
}

#[tokio::test]
async fn failed_release_creation_preserves_prepared_authentication_for_retry_or_cleanup() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    let storage = operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    let before = objects.0.lock().unwrap().clone();
    let receipt = std::fs::read(operations.state.join("receipt.json")).unwrap();
    assert_eq!(
        operations.ensure(&spec(GATEWAY_KIND), None).await,
        Err(ObservationError::Incomplete)
    );
    assert_eq!(*objects.0.lock().unwrap(), before);
    assert_eq!(
        std::fs::read(operations.state.join("receipt.json")).unwrap(),
        receipt
    );
    operations
        .remove(&spec(AUTH_KIND), auth.id.as_deref())
        .await
        .unwrap();
    assert_eq!(
        operations
            .read(&spec(STORAGE_KIND), storage.id.as_deref())
            .await
            .unwrap(),
        storage
    );
    assert!(operations.state.join("auth/signing.pk8").is_file());
}

#[tokio::test]
async fn issuer_cleanup_recovers_after_delete_succeeded_before_the_receipt_was_saved() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    let mut receipt = Receipt::load(&operations.state, OWNER, NAME)
        .unwrap()
        .unwrap();
    receipt.issuer_ready = false;
    receipt.save(&operations.state).unwrap();
    let removed = receipt.issuer.last().unwrap();
    let path = format!(
        "{}/{}",
        crate::kube_api::collection(&removed.api_version, &removed.kind, &removed.namespace),
        removed.name
    );
    objects.0.lock().unwrap().remove(&path);
    operations
        .remove(&spec(AUTH_KIND), auth.id.as_deref())
        .await
        .unwrap();
    assert!(
        Receipt::load(&operations.state, OWNER, NAME)
            .unwrap()
            .unwrap()
            .issuer
            .is_empty()
    );
    assert_eq!(
        objects.len(),
        2,
        "only the retained namespace and key remain"
    );
}

#[tokio::test]
async fn issuer_cleanup_never_deletes_a_replacement_after_interruption() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    let mut receipt = Receipt::load(&operations.state, OWNER, NAME)
        .unwrap()
        .unwrap();
    receipt.issuer_ready = false;
    receipt.save(&operations.state).unwrap();
    let mut replaced = objects
        .get("apps/v1", "Deployment", "agents", &format!("{NAME}-oidc"))
        .unwrap();
    replaced["metadata"]["uid"] = json!("replacement-issuer");
    objects.insert(replaced);
    let before = objects.0.lock().unwrap().clone();
    let result = operations
        .remove(&spec(AUTH_KIND), auth.id.as_deref())
        .await;
    assert!(
        matches!(
            &result,
            Err(ObservationError::BindingChanged(detail))
                if detail.starts_with(&format!("Deployment agents/{NAME}-oidc was replaced"))
        ),
        "{result:?}"
    );
    assert_eq!(*objects.0.lock().unwrap(), before);
    assert_eq!(
        Receipt::load(&operations.state, OWNER, NAME).unwrap(),
        Some(receipt)
    );
}

#[tokio::test]
async fn release_storage_query_errors_stop_observation_and_issuer_cleanup() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    for (code, error) in [
        (401, ObservationError::Authentication),
        (403, ObservationError::Permission),
        (500, ObservationError::Query),
    ] {
        let served = objects.clone();
        let fixture = crate::transport::Fixture::start_tcp(move |request| {
            if request.method == "GET"
                && request
                    .path
                    .starts_with("/api/v1/namespaces/agents/secrets?")
            {
                return Some((
                    code,
                    json!({"apiVersion":"v1", "kind":"Status", "code":code,
                    "status":"Failure", "reason":"Denied"})
                    .to_string()
                    .into_bytes(),
                ));
            }
            served.answer(&request.method, &request.path, &request.body)
        })
        .await;
        let failing = Operations {
            client: client(&fixture),
            state: operations.state.clone(),
        };
        let before = objects.0.lock().unwrap().clone();
        assert_eq!(
            failing.read(&spec(AUTH_KIND), auth.id.as_deref()).await,
            Err(error.clone())
        );
        assert_eq!(
            failing.remove(&spec(AUTH_KIND), auth.id.as_deref()).await,
            Err(error)
        );
        assert_eq!(*objects.0.lock().unwrap(), before);
    }
}

#[tokio::test]
async fn release_presence_uses_only_matching_namespaced_helm_metadata() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    assert_eq!(auth.release_present, Some(false));
    for (object_name, namespace, owner, release) in [
        ("other-release", "agents", "helm", "other-gateway"),
        ("other-owner", "agents", "another-owner", NAME),
        ("other-namespace", "elsewhere", "helm", NAME),
    ] {
        objects.insert(json!({"apiVersion":"v1", "kind":"Secret", "metadata": {
            "name":object_name, "namespace":namespace, "labels":{"owner":owner, "name":release}}}));
    }
    assert_eq!(
        operations
            .read(&spec(AUTH_KIND), auth.id.as_deref())
            .await
            .unwrap()
            .release_present,
        Some(false)
    );
    let release_secret = format!("sh.helm.release.v1.{NAME}.v1");
    objects.insert(json!({"apiVersion":"v1", "kind":"Secret", "metadata": {
        "name":release_secret, "namespace":"agents", "labels":{"owner":"helm", "name":NAME}},
        "data":{"release":"private-release-payload"}}));
    let observed = operations
        .read(&spec(AUTH_KIND), auth.id.as_deref())
        .await
        .unwrap();
    assert_eq!(observed.release_present, Some(true));
    assert!(
        !serde_json::to_string(&observed)
            .unwrap()
            .contains("private-release-payload")
    );
    let before = objects.0.lock().unwrap().clone();
    assert_eq!(
        operations
            .remove(&spec(AUTH_KIND), auth.id.as_deref())
            .await,
        Err(ObservationError::Incomplete)
    );
    assert_eq!(
        *objects.0.lock().unwrap(),
        before,
        "a release without its StatefulSet must still block issuer cleanup"
    );
}

#[tokio::test]
async fn an_incomplete_release_list_cannot_establish_absence() {
    let objects = cluster();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    let auth = operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    for list in [
        json!({"apiVersion":"meta.k8s.io/v1", "kind":"PartialObjectMetadataList", "metadata":{"continue":"next-page"}, "items":[]}),
        json!({"apiVersion":"meta.k8s.io/v1", "kind":"PartialObjectMetadataList", "metadata":{}, "items":[{"metadata":{"labels":{"owner":"another-owner", "name":NAME}}}]}),
    ] {
        let served = objects.clone();
        let fixture = crate::transport::Fixture::start_tcp(move |request| {
            if request.method == "GET"
                && request
                    .path
                    .starts_with("/api/v1/namespaces/agents/secrets?")
            {
                assert!(
                    request
                        .header("accept")
                        .unwrap()
                        .contains("PartialObjectMetadataList")
                );
                return Some((200, list.to_string().into_bytes()));
            }
            served.answer(&request.method, &request.path, &request.body)
        })
        .await;
        let incomplete = Operations {
            client: client(&fixture),
            state: operations.state.clone(),
        };
        assert_eq!(
            incomplete
                .read_for_removal(&spec(AUTH_KIND), auth.id.as_deref())
                .await,
            Err(ObservationError::Incomplete)
        );
    }
}

#[tokio::test]
async fn planning_refuses_a_namespace_that_is_being_deleted() {
    let objects = cluster();
    objects.insert(json!({"apiVersion": "v1", "kind": "Namespace",
        "metadata": {"name": "agents", "deletionTimestamp": "2026-10-28T00:00:00Z"}}));
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = operations(&objects, directory.path()).await;
    let result = operations.plan(&spec(STORAGE_KIND)).await;
    assert!(
        matches!(
            &result,
            Err(ObservationError::BindingChanged(detail)) if &**detail == "Namespace agents is being deleted"
        ),
        "{result:?}"
    );
    assert!(!directory.path().join("state").exists());
}
