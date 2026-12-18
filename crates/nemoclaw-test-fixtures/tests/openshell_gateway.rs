// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The fake OpenShell gateway after `stop`, as a gateway process that exited.

use nemoclaw_test_fixtures::openshell::Fixture;
use openshell_core::proto as p;
use std::time::Duration;

/// A stopped gateway answers nothing, and no other gateway can listen at its
/// endpoint. Tests run in parallel processes, and a fake gateway that another
/// test starts there would report each of this gateway's objects absent.
#[tokio::test]
async fn a_stopped_gateway_answers_nothing_and_keeps_its_endpoint() {
    let gateway = Fixture::start().await;
    gateway.stop();
    let answer = tokio::time::timeout(Duration::from_secs(10), async {
        let mut client =
            p::open_shell_client::OpenShellClient::connect(gateway.endpoint.clone()).await?;
        client.health(p::HealthRequest::default()).await?;
        Ok::<_, Box<dyn std::error::Error>>(())
    })
    .await
    .expect("the stopped gateway left the request waiting");
    assert!(answer.is_err(), "the stopped gateway answered");
    assert_eq!(gateway.state.lock().unwrap().health_reads, 0);
    let address = gateway.endpoint.trim_start_matches("http://");
    assert!(
        tokio::net::TcpListener::bind(address).await.is_err(),
        "another gateway can listen at {address}"
    );
}
