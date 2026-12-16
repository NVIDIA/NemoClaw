// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The cluster access OpenTofu receives for a managed Kubernetes target with
//! a named kubeconfig. A target without one uses the service account of the
//! pod that runs NemoClaw; `src/deployment/tests.rs` covers it with an injected
//! pod environment, so its tests run the same inside a pod and outside one.
//!
//! A script stands in for OpenTofu and records the environment it receives,
//! so this test establishes what the SDK passes, not what the providers do
//! with it.

#![cfg(unix)]

use crate::scripted_tofu::{Scripted, kubernetes_document};
use nemoclaw_sdk::CancellationToken;

/// With a kubeconfig named, OpenTofu receives its path and none of a pod's
/// variables, even when the caller runs in a pod.
#[tokio::test]
async fn with_a_kubeconfig_opentofu_receives_no_pod_variables() {
    let scripted = Scripted::new();
    let kubeconfig = scripted.path("missing-kubeconfig");
    // The script plans nothing, so the SDK refuses the plan after OpenTofu ran.
    let _ = scripted
        .deployment(&kubeconfig)
        .plan(
            &kubernetes_document("local-agent", "agents"),
            &CancellationToken::new(),
        )
        .await;
    let environment = scripted
        .environment("plan")
        .expect("OpenTofu planned with a kubeconfig");
    assert_eq!(
        environment
            .get("TF_VAR_nemoclaw_kubeconfig")
            .map(String::as_str),
        kubeconfig.to_str()
    );
    for name in environment.keys() {
        assert!(!name.starts_with("KUBERNETES_"), "{name}");
    }
}
