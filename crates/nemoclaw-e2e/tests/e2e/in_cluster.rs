// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Run the example Jobs in the disposable kind cluster. Only the fixture
//! client has the host kubeconfig; the pods get the example's RBAC.

use k8s_openapi::api::{
    batch::v1::Job,
    core::v1::{ConfigMap, Namespace, Pod, Secret},
};
use kube::{
    Api, ResourceExt,
    api::{DynamicObject, ListParams, PostParams},
    core::ApiResource,
};
use serde_json::{Value, json};
use std::{env::var, fs, path::PathBuf, time::Duration};

#[tokio::test]
#[ignore = "run by tests/e2e/hcl/job on the live-kind cluster"]
async fn job() {
    let input = |name: &str| var(format!("NEMOCLAW_JOB_{name}")).unwrap();
    let client = nemoclaw_sdk::kubernetes::connect(&nemoclaw_sdk::kubernetes::ClusterTarget {
        kubeconfig: var("NEMOCLAW_TEST_KUBECONFIG").unwrap().into(),
        context: var("NEMOCLAW_TEST_KUBE_CONTEXT").unwrap(),
    })
    .await
    .unwrap();
    let config = fs::read_to_string(input("CONFIG")).unwrap();
    let document = nemoclaw_sdk::config::Document::parse(config.as_bytes()).unwrap();
    let agents = &document.spec.gateway.as_kubernetes().unwrap().namespace;
    let runner = format!("{agents}-runner");
    let manifest = |name: &str| {
        fs::read_to_string(PathBuf::from(input("MANIFESTS")).join(format!("{name}.yaml")))
            .unwrap()
            .replace("nemoclaw-agents", agents)
            .replace("nemoclaw-runner", &runner)
    };
    let create = PostParams::default();
    let operation = input("OPERATION");
    if operation == "plan" {
        Api::<Namespace>::all(client.clone())
            .create(
                &create,
                &serde_json::from_value(json!({"metadata":{"name":runner}})).unwrap(),
            )
            .await
            .unwrap();
        for name in ["rbac", "state"] {
            for object in serde_saphyr::from_multiple::<DynamicObject>(&manifest(name)).unwrap() {
                let resource =
                    ApiResource::from_gvk(&object.types.as_ref().unwrap().try_into().unwrap());
                let api = match object.namespace() {
                    Some(ns) => Api::namespaced_with(client.clone(), &ns, &resource),
                    None => Api::all_with(client.clone(), &resource),
                };
                api.create(&create, &object).await.unwrap();
            }
        }
        let metadata = fs::read_to_string(var("NEMOCLAW_TEST_AGENT_METADATA").unwrap()).unwrap();
        let files = serde_json::from_value(json!({
            "metadata": {"name":"nemoclaw-input"},
            "data": {"deployment.yaml":config, "agent.metadata.json":metadata}
        }))
        .unwrap();
        Api::<ConfigMap>::namespaced(client.clone(), &runner)
            .create(&create, &files)
            .await
            .unwrap();
        // The issuer's token stays out of OpenTofu values and the Job spec.
        let secret = serde_json::from_value(json!({
            "metadata": {"name":"nemoclaw-credentials"},
            "stringData": {"gateway-token":fs::read_to_string(input("TOKEN")).unwrap(), "inference-key":"fixture-key\n"}
        })).unwrap();
        Api::<Secret>::namespaced(client.clone(), &runner)
            .create(&create, &secret)
            .await
            .unwrap();
    }

    let mut job: Job = serde_saphyr::from_str(&manifest(&operation)).unwrap();
    let template = &mut job.spec.as_mut().unwrap().template;
    template.spec.as_mut().unwrap().containers[0].image =
        Some(var("NEMOCLAW_TEST_CLI_IMAGE").unwrap());
    let jobs = Api::<Job>::namespaced(client.clone(), &runner);
    let name = jobs.create(&create, &job).await.unwrap().name_any();
    let succeeded = tokio::time::timeout(Duration::from_secs(120), async {
        loop {
            let status = jobs
                .get_status(&name)
                .await
                .unwrap()
                .status
                .unwrap_or_default();
            if status.succeeded.unwrap_or_default() > 0 {
                break true;
            }
            if status.failed.unwrap_or_default() > 0 {
                break false;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{runner}/{name} did not finish"));
    let pods = Api::<Pod>::namespaced(client, &runner);
    let selector = ListParams::default().labels(&format!("batch.kubernetes.io/job-name={name}"));
    let pod = pods.list(&selector).await.unwrap().items.pop().unwrap();
    let log = pods
        .logs(&pod.name_any(), &Default::default())
        .await
        .unwrap();
    let result: Value = serde_json::from_str(&log).expect("the CLI Job returns JSON");
    assert!(succeeded, "{name} failed: {}", result["error"]["message"]);
    fs::write(input("RESULT"), log).unwrap();
}
