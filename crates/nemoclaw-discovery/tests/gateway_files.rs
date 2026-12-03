// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Files in a managed Docker gateway's data volume, such as the recovery
//! snapshot, read and written through the gateway's stopped storage
//! initializer, which mounts only that volume.
#![cfg(unix)]
use crate::{docker_engine, transport};
use nemoclaw_discovery::{Direct, read_gateway_file, write_gateway_file};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

const GATEWAY: &str = "nc-0123456789abcdef-gateway";
const DATA: &str = "/var/lib/docker/volumes/nc-0123456789abcdef-gateway-data/_data";

/// An engine whose gateway storage initializer mounts `mounts`.
async fn engine(mounts: Option<Value>) -> (Arc<Mutex<docker_engine::Engine>>, transport::Fixture) {
    let engine = Arc::new(Mutex::new(docker_engine::Engine::default()));
    if let Some(mounts) = mounts {
        engine.lock().unwrap().containers.push(json!({
            "Id": "initializer", "Name": format!("/{GATEWAY}-initialize"), "Mounts": mounts,
            "State": {"Status": "exited", "Running": false, "ExitCode": 0}
        }));
    }
    let served = engine.clone();
    let fixture = transport::Fixture::engine(move |request| {
        Some(docker_engine::handle(
            &mut served.lock().unwrap(),
            &request.method,
            &request.path,
            &request.body,
        ))
    })
    .await;
    (engine, fixture)
}

fn data_volume() -> Value {
    json!([{"Type": "volume", "Name": format!("{GATEWAY}-data"), "Destination": DATA, "RW": true}])
}

#[tokio::test]
async fn a_file_is_written_into_and_read_from_the_gateway_data_volume() {
    let (engine, fixture) = engine(Some(data_volume())).await;
    let name = "nemoclaw-recovery.snapshot";
    assert_eq!(
        read_gateway_file(&Direct, &fixture.endpoint, GATEWAY, name, 1024)
            .await
            .unwrap(),
        None
    );
    assert!(
        write_gateway_file(&Direct, &fixture.endpoint, GATEWAY, name, b"sealed")
            .await
            .unwrap()
    );
    assert_eq!(
        engine.lock().unwrap().files.get(&format!("{DATA}/{name}")),
        Some(&b"sealed".to_vec())
    );
    assert_eq!(
        read_gateway_file(&Direct, &fixture.endpoint, GATEWAY, name, 1024)
            .await
            .unwrap(),
        Some(b"sealed".to_vec())
    );
}

#[tokio::test]
async fn a_gateway_without_storage_holds_no_file_and_takes_none() {
    let (engine, fixture) = engine(None).await;
    assert_eq!(
        read_gateway_file(&Direct, &fixture.endpoint, GATEWAY, "file", 1024)
            .await
            .unwrap(),
        None
    );
    assert!(
        !write_gateway_file(&Direct, &fixture.endpoint, GATEWAY, "file", b"sealed")
            .await
            .unwrap()
    );
    assert!(engine.lock().unwrap().mutations.is_empty());
}

#[tokio::test]
async fn an_initializer_that_mounts_anything_else_is_refused() {
    for mounts in [
        json!([]),
        json!([{"Type": "bind", "Source": "/srv", "Destination": DATA, "RW": true}]),
        json!([{"Type": "volume", "Name": "another-volume", "Destination": DATA, "RW": true}]),
    ] {
        let (engine, fixture) = engine(Some(mounts.clone())).await;
        let error = write_gateway_file(&Direct, &fixture.endpoint, GATEWAY, "file", b"sealed")
            .await
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("no longer mounts only its data volume"),
            "{mounts}: {error}"
        );
        assert!(engine.lock().unwrap().files.is_empty());
    }
}
