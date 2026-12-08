// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The command-scoped connection to a managed Kubernetes gateway: a loopback
//! port forward and the client credentials OpenShell requires.
#![cfg(unix)]

use crate::{kube_api::Objects, kube_client::client};
use base64::{Engine, engine::general_purpose::STANDARD};
use nemoclaw_sdk::kubernetes::{
    AUTH_KIND, CA_ENV, CERT_ENV, GATEWAY_KIND, KEY_ENV, STORAGE_KIND, Spec, TOKEN_ENV,
    connection::forward, operations::Operations,
};
use serde_json::json;
use std::path::Path;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const OWNER: &str = "00000000-0000-4000-8000-000000000001";
const NAME: &str = "nc-0123456789abcdef-gateway";

#[tokio::test]
async fn the_forwarder_carries_bytes_both_ways_for_each_connection() {
    let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target = upstream.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (mut stream, _) = upstream.accept().await.unwrap();
            tokio::spawn(async move {
                let mut buffer = [0; 64];
                let read = stream.read(&mut buffer).await.unwrap();
                stream.write_all(&buffer[..read]).await.unwrap();
            });
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local = listener.local_addr().unwrap();
    let _forward = forward(listener, move || async move {
        tokio::net::TcpStream::connect(target).await
    });
    for message in [b"first".as_slice(), b"second".as_slice()] {
        let mut stream = tokio::net::TcpStream::connect(local).await.unwrap();
        stream.write_all(message).await.unwrap();
        let mut echoed = vec![0; message.len()];
        stream.read_exact(&mut echoed).await.unwrap();
        assert_eq!(echoed, message);
    }
}

fn spec(kind: &str) -> Spec {
    authenticated(kind, json!({"profile": "development"}))
}

/// A spec whose gateway trusts an existing OIDC issuer, with its token in
/// the variable `token_env` names.
fn oidc_spec(token_env: &str) -> impl Fn(&str) -> Spec {
    move |kind| {
        authenticated(
            kind,
            json!({
                "profile": "oidc", "token": {"env": token_env}
            }),
        )
    }
}

fn authenticated(kind: &str, authentication: serde_json::Value) -> Spec {
    serde_json::from_value(json!({
        "layout": 1, "kind": kind, "name": NAME, "owner": OWNER,
        "generation": "0123456789abcdef0123456789abcdef",
        "settings": {
            "target": {"kubernetes": {
                "kubeconfig": {"env": "TEST_CLUSTER_CONFIG"}, "context": "selected", "namespace": "agents",
                "authentication": authentication
            }}
        }
    }))
    .unwrap()
}

/// A cluster with a running gateway and the chart's client TLS Secret, each
/// resource prepared from `spec`.
async fn running(
    objects: &Objects,
    directory: &Path,
    spec: impl Fn(&str) -> Spec,
) -> (crate::transport::Fixture, Operations) {
    let fixture = objects.serve().await;
    let operations = Operations {
        client: client(&fixture),
        state: directory.join("state"),
    };
    operations.ensure(&spec(STORAGE_KIND), None).await.unwrap();
    operations.ensure(&spec(AUTH_KIND), None).await.unwrap();
    objects.insert(json!({"apiVersion": "apps/v1", "kind": "StatefulSet",
        "metadata": {"name": NAME, "namespace": "agents", "uid": "gateway-uid", "generation": 1,
            "labels": {"app.kubernetes.io/instance": NAME},
            "annotations": {"meta.helm.sh/release-name": NAME, "meta.helm.sh/release-namespace": "agents"}},
        "status": {"readyReplicas": 1, "observedGeneration": 1}}));
    operations.ensure(&spec(GATEWAY_KIND), None).await.unwrap();
    objects.insert(
        json!({"apiVersion": "v1", "kind": "Secret", "type": "kubernetes.io/tls",
        "metadata": {"name": format!("{NAME}-client-tls"), "namespace": "agents"},
        "data": {
            "ca.crt": STANDARD.encode("gateway CA"),
            "tls.crt": STANDARD.encode("client certificate"),
            "tls.key": STANDARD.encode("client key"),
        }}),
    );
    (fixture, operations)
}

#[tokio::test]
async fn a_connection_supplies_private_client_credentials_and_a_token() {
    let objects = Objects::default();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = running(&objects, directory.path(), spec).await;
    let connection = operations.connect(&spec(GATEWAY_KIND)).await.unwrap();
    // Each connection listens on its own free loopback port.
    let port = connection
        .endpoint()
        .strip_prefix("https://127.0.0.1:")
        .and_then(|port| port.parse::<u16>().ok())
        .expect("a loopback endpoint");
    std::net::TcpStream::connect(("127.0.0.1", port)).expect("the connection listens");
    let environment = connection.environment();
    assert_eq!(environment.len(), 4);
    for (name, expected) in [
        (CA_ENV, "gateway CA"),
        (CERT_ENV, "client certificate"),
        (KEY_ENV, "client key"),
    ] {
        let path = Path::new(&environment[name]);
        assert_eq!(std::fs::read_to_string(path).unwrap(), expected, "{name}");
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            path.metadata().unwrap().permissions().mode() & 0o077,
            0,
            "{name} must be private"
        );
        assert!(
            path.starts_with(directory.path().join("state")),
            "{name} stays in the state directory"
        );
    }
    let claims = environment[TOKEN_ENV].split('.').nth(1).unwrap();
    let claims: serde_json::Value = serde_json::from_slice(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(claims)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(claims["aud"], OWNER);
}

/// Several providers connect at once, and the document names no port, so
/// each connection forwards its own free loopback port.
#[tokio::test]
async fn each_connection_forwards_its_own_free_loopback_port() {
    let objects = Objects::default();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = running(&objects, directory.path(), spec).await;
    let first = operations.connect(&spec(GATEWAY_KIND)).await.unwrap();
    let second = operations.connect(&spec(GATEWAY_KIND)).await.unwrap();
    for connection in [&first, &second] {
        assert!(
            connection.endpoint().starts_with("https://127.0.0.1:"),
            "{}",
            connection.endpoint()
        );
    }
    assert_ne!(first.endpoint(), second.endpoint());
}

/// A gateway published through `expose` serves other clients at
/// its endpoint; NemoClaw's own connections still forward a loopback port to
/// the gateway pod, whose certificate always names 127.0.0.1.
#[tokio::test]
async fn an_exposed_gateway_is_still_reached_through_a_loopback_forward() {
    let exposed = |kind: &str| {
        let mut spec = spec(kind);
        spec.settings.target.cluster_mut().unwrap().expose = Some(
            serde_json::from_value(json!({
                "endpoint": "https://gateway.agents.example.com:30851",
                "service": {"type": "NodePort"}
            }))
            .unwrap(),
        );
        spec
    };
    let objects = Objects::default();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = running(&objects, directory.path(), exposed).await;
    let connection = operations.connect(&exposed(GATEWAY_KIND)).await.unwrap();
    let port = connection
        .endpoint()
        .strip_prefix("https://127.0.0.1:")
        .and_then(|port| port.parse::<u16>().ok())
        .expect("a loopback endpoint");
    std::net::TcpStream::connect(("127.0.0.1", port)).expect("the connection listens");
}

#[tokio::test]
async fn a_gateway_that_is_not_running_cannot_be_connected() {
    let objects = Objects::default();
    let directory = tempfile::tempdir().unwrap();
    let (_fixture, operations) = running(&objects, directory.path(), spec).await;
    objects.insert(json!({"apiVersion": "apps/v1", "kind": "StatefulSet",
        "metadata": {"name": NAME, "namespace": "agents", "uid": "gateway-uid", "generation": 2},
        "status": {"readyReplicas": 0, "observedGeneration": 2}}));
    assert!(operations.connect(&spec(GATEWAY_KIND)).await.is_err());
}

/// Every regular file under `directory`.
fn files(directory: &Path) -> Vec<std::path::PathBuf> {
    std::fs::read_dir(directory)
        .unwrap()
        .flat_map(|entry| {
            let path = entry.unwrap().path();
            if path.is_dir() {
                files(&path)
            } else {
                vec![path]
            }
        })
        .collect()
}

/// A connection takes its token from the variable token.env names when it
/// opens, and no state file keeps a copy.
#[tokio::test]
async fn an_oidc_connection_passes_the_variable_tokenenv_names() {
    // A test cannot set a variable safely while other tests run, so token.env
    // names one Cargo and nextest set for every test process. PATH and HOME
    // are reserved names that token.env may not use.
    let name = "CARGO_MANIFEST_DIR";
    let token = std::env::var(name).unwrap();
    assert!(!token.is_empty());
    let objects = Objects::default();
    let directory = tempfile::tempdir().unwrap();
    let spec = oidc_spec(name);
    let (_fixture, operations) = running(&objects, directory.path(), &spec).await;
    let connection = operations.connect(&spec(GATEWAY_KIND)).await.unwrap();
    let environment = connection.environment();
    assert_eq!(environment[TOKEN_ENV], token);
    let state = files(&directory.path().join("state"));
    assert!(!state.is_empty());
    for file in state {
        let content = std::fs::read(&file).unwrap();
        assert!(
            !content
                .windows(token.len())
                .any(|window| window == token.as_bytes()),
            "{} holds the token",
            file.display()
        );
    }
}

/// An unset or empty variable holds no token.
#[tokio::test]
async fn an_oidc_connection_without_its_token_names_tokenenv() {
    let unset = "NEMOCLAW_TEST_UNSET_OIDC_TOKEN";
    assert!(std::env::var_os(unset).is_none());
    // Cargo and nextest set this empty: the package declares an SPDX license,
    // not a license file.
    let empty = "CARGO_PKG_LICENSE_FILE";
    assert_eq!(std::env::var(empty).as_deref(), Ok(""));
    for name in [unset, empty] {
        let objects = Objects::default();
        let directory = tempfile::tempdir().unwrap();
        let spec = oidc_spec(name);
        let (_fixture, operations) = running(&objects, directory.path(), &spec).await;
        let Err(error) = operations.connect(&spec(GATEWAY_KIND)).await else {
            panic!("a connection without its token in {name}");
        };
        assert!(
            matches!(
                error,
                nemoclaw_sdk::Error::Observation(nemoclaw_sdk::ObservationError::Backend(_))
            ),
            "{name}: {error}"
        );
        assert!(
            error
                .to_string()
                .starts_with("the variable token.env names holds no OIDC token"),
            "{name}: {error}"
        );
    }
}

/// Without a kubeconfig, NemoClaw runs inside the cluster and dials the
/// gateway's ClusterIP Service directly instead of opening a loopback port or
/// calling `pods/portforward`.
#[tokio::test]
async fn an_in_cluster_connection_dials_the_gateway_service_directly_without_port_forward() {
    for target_kind in ["kubernetes", "openshift"] {
        let in_cluster = |kind: &str| -> Spec {
            serde_json::from_value(json!({
                "layout": 1, "kind": kind, "name": NAME, "owner": OWNER,
                "generation": "0123456789abcdef0123456789abcdef",
                "settings": {
                    "target": {target_kind: {
                        "namespace": "agents",
                        "authentication": {"profile": "development"}
                    }}
                }
            }))
            .unwrap()
        };
        let objects = Objects::default();
        let directory = tempfile::tempdir().unwrap();
        let (_fixture, operations) = running(&objects, directory.path(), in_cluster).await;
        let connection = operations.connect(&in_cluster(GATEWAY_KIND)).await.unwrap();
        assert_eq!(
            connection.endpoint(),
            format!("https://{NAME}.agents.svc.cluster.local:8080"),
            "{target_kind} in-cluster runs must target the gateway ClusterIP Service"
        );
        let environment = connection.environment();
        assert_eq!(environment.len(), 4);
        assert!(environment.contains_key(TOKEN_ENV));
        for name in [CA_ENV, CERT_ENV, KEY_ENV] {
            assert!(
                Path::new(&environment[name]).exists(),
                "{target_kind} must write {name}"
            );
        }
    }
}
