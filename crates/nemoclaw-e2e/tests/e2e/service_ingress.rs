// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Operator actions and HTTPS checks for kind-kubernetes-service-ingress.

use k8s_openapi::api::{
    core::v1::{Secret, Service},
    networking::v1::NetworkPolicy,
};
use kube::{Api, Client};
use nemoclaw_sdk::{config::Document, kubernetes};
use std::{env::var, fs, time::Duration};

async fn cluster() -> (Client, String, String) {
    let document =
        Document::parse(fs::File::open(var("NEMOCLAW_HCL_CONFIG").unwrap()).unwrap()).unwrap();
    let target = document.spec.gateway.as_kubernetes().unwrap();
    let client = kubernetes::connect(&kubernetes::ClusterTarget {
        kubeconfig: var("NEMOCLAW_TEST_KUBECONFIG").unwrap().into(),
        context: var("NEMOCLAW_TEST_KUBE_CONTEXT").unwrap(),
    })
    .await
    .unwrap();
    (
        client,
        target.namespace.clone(),
        format!("{}-gateway", document.workspace()),
    )
}

#[tokio::test]
#[ignore = "run by the service-ingress module in a disposable kind namespace"]
async fn prepare() {
    let (client, namespace, _) = cluster().await;
    let tls = rcgen::generate_simple_self_signed(vec!["*.apps.example.test".to_owned()]).unwrap();
    let mut secret = Secret::default();
    secret.metadata.name = Some("sandbox-apps-tls".into());
    secret.type_ = Some("kubernetes.io/tls".into());
    secret.string_data = Some(
        [
            ("tls.crt".into(), tls.cert.pem()),
            ("tls.key".into(), tls.signing_key.serialize_pem()),
        ]
        .into(),
    );
    Api::<Secret>::namespaced(client, &namespace)
        .create(&Default::default(), &secret)
        .await
        .unwrap();
    fs::write(var("NEMOCLAW_HCL_CA").unwrap(), tls.cert.der()).unwrap();
}

#[tokio::test]
#[ignore = "run by the service-ingress module before and after sandbox replacement"]
async fn request() {
    let (client, namespace, gateway) = cluster().await;
    let service = Api::<Service>::namespaced(client, &namespace)
        .get(&gateway)
        .await
        .unwrap();
    assert_eq!(service.spec.unwrap().type_.as_deref(), Some("ClusterIP"));

    // Substitute only DNS. The scheme, application hostname, port and path
    // must work as returned by apply, with normal server TLS verification.
    let url = url::Url::parse(&var("NEMOCLAW_HCL_URL").unwrap()).unwrap();
    let host = url.domain().unwrap();
    assert!(host.ends_with(".apps.example.test"));
    assert_eq!(url.scheme(), "https");
    assert_eq!(url.port(), Some(30084));
    let node = var("NEMOCLAW_TEST_KIND_NODE").unwrap().parse().unwrap();
    let certificate = fs::read(var("NEMOCLAW_HCL_CA").unwrap()).unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .tls_certs_only([reqwest::Certificate::from_der(&certificate).unwrap()])
        .resolve(host, std::net::SocketAddr::new(node, 0))
        .build()
        .unwrap();
    // Route installation can follow runtime readiness.
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    let response = loop {
        let response = client.get(url.clone()).send().await;
        if response.as_ref().is_ok_and(|r| r.status() == 200) {
            break response.unwrap();
        }
        assert!(
            std::time::Instant::now() < deadline,
            "dashboard unreachable: {response:?}"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    };
    assert!(response.text().await.unwrap().contains("OpenClaw Control"));
}

#[tokio::test]
#[ignore = "run by the service-ingress module after destroy"]
async fn removed() {
    let (client, namespace, gateway) = cluster().await;
    let name = format!("{gateway}-apps");
    assert!(
        Api::<Service>::namespaced(client.clone(), &namespace)
            .get_opt(&name)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        Api::<NetworkPolicy>::namespaced(client.clone(), &namespace)
            .get_opt(&name)
            .await
            .unwrap()
            .is_none()
    );
    Api::<Secret>::namespaced(client, &namespace)
        .get_metadata("sandbox-apps-tls")
        .await
        .unwrap();
}
