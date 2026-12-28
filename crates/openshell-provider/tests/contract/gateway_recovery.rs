// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! A legacy Podman gateway is replaced through OpenTofu, including lost replies.

use crate::{docker_engine, http_fixture::Fixture};
use nemoclaw_sdk::{
    config::ManagedTarget,
    managed::{GATEWAY_KIND, Spec},
};
use serde_json::{Value, json};
use std::{
    fs,
    sync::{Arc, Mutex},
};

#[derive(Default)]
struct Engine {
    state: docker_engine::Engine,
    creates: usize,
    lose_stop: bool,
    lose_remove: bool,
    lose_create: bool,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires NEMOCLAW_TEST_BUNDLE; isolated Podman fixture"]
async fn legacy_podman_gateway_recovers_after_lost_replacement_replies() {
    let references: Vec<Value> = serde_json::from_str(include_str!(
        "../../../nemoclaw-provider/src/managed/reference.json"
    ))
    .unwrap();
    let mut spec: Spec = serde_json::from_str(references[0]["spec"].as_str().unwrap()).unwrap();
    spec.compute_driver = nemoclaw_sdk::config::ComputeDriver::Podman;
    let mut local = spec.gateway.local().unwrap().clone();
    let engine = Arc::new(Mutex::new(Engine::default()));
    let shared = engine.clone();
    let fixture = Fixture::engine(move |request| {
        let mut engine = shared.lock().unwrap();
        let path = request.path.split('?').next().unwrap();
        let response = match (request.method.as_str(), path) {
            ("GET", "/info") => (200, json!({"ID":"engine", "DockerRootDir":docker_engine::DATA_ROOT,"Architecture":"arm64"}).to_string().into_bytes()),
            ("GET", path) if path.starts_with("/images/") => (200, json!({"Id":"sha256:runtime","Architecture":"arm64","Os":"linux","Config":{"Env":[]}}).to_string().into_bytes()),
            ("GET", path) if path.contains("/libpod/containers/") => {
                let id = path.split('/').rev().nth(1).unwrap();
                (200, json!({"Id":id,"EffectiveCaps":[],"BoundingCaps":[]}).to_string().into_bytes())
            }
            ("POST", "/containers/create") => {
                let result = docker_engine::handle(&mut engine.state, &request.method, &request.path, &request.body);
                engine.creates += 1;
                let id = format!("{:064x}", engine.creates);
                let container = engine.state.containers.last_mut().unwrap();
                container["Id"] = json!(id);
                container["Image"] = json!("sha256:runtime");
                if std::mem::take(&mut engine.lose_create) {
                    (500, json!({"message":"create reply lost"}).to_string().into_bytes())
                } else {
                    assert_eq!(result.0, 201);
                    (201, json!({"Id":id,"Warnings":[]}).to_string().into_bytes())
                }
            }
            ("POST", path) if path.ends_with("/start") || path.ends_with("/stop") => {
                engine.state.mutations.push(format!("POST {path}"));
                engine.state.containers[0]["State"]["Running"] = json!(path.ends_with("/start"));
                if path.ends_with("/stop") && std::mem::take(&mut engine.lose_stop) {
                    (500, json!({"message":"stop reply lost"}).to_string().into_bytes())
                } else {
                    (204, Vec::new())
                }
            }
            ("DELETE", path) if path.starts_with("/containers/") => {
                engine.state.mutations.push(format!("DELETE {path}"));
                engine.state.containers.clear();
                if std::mem::take(&mut engine.lose_remove) {
                    (500, json!({"message":"remove reply lost"}).to_string().into_bytes())
                } else {
                    (204, Vec::new())
                }
            }
            _ => docker_engine::handle(&mut engine.state, &request.method, &request.path, &request.body),
        };
        Some(response)
    }).await;
    local.engine = fixture.endpoint.clone();
    spec.gateway.target = ManagedTarget::Podman(local);
    {
        let mut engine = engine.lock().unwrap();
        engine.state.podman = true;
        engine.state.volumes.insert(
            spec.volume(),
            json!({
                "Name":spec.volume(),"Driver":"local","Scope":"local","Options":{},
                "Mountpoint":format!("{}/volumes/{}/_data",docker_engine::DATA_ROOT,spec.volume()),
                "CreatedAt":"2026-12-11T00:00:00Z","Labels":spec.labels().unwrap(),
            }),
        );
        engine.state.networks.insert(spec.network(), json!({
            "Id":"a".repeat(64),"Name":spec.network(),"Driver":"bridge","Labels":spec.labels().unwrap(),
            "IPAM":{"Driver":"default","Config":[{"Subnet":spec.network_cidr(),"Gateway":spec.bridge().unwrap()}]},
        }));
        engine.state.files.insert(
            "/data/tls/jwt/public.pem".into(),
            b"original signing key".to_vec(),
        );
        engine.state.files.insert(
            "/data/state/openshell/gateway/credentials/key-encryption-key.bin".into(),
            vec![7; 32],
        );
    }
    let workspace = crate::workspace();
    let attributes = spec.gateway_row(GATEWAY_KIND).unwrap();
    fs::write(workspace.path().join("main.tf.json"), json!({
        "terraform":{"required_providers":{"openshell":{"source":"nvidia.github.io/nemoclaw/openshell"}}},
        "provider":{"openshell":{}},
        "resource":{"openshell_podman_gateway":{"runtime":attributes}},
    }).to_string()).unwrap();
    let run = |args: &[&str], success: bool| {
        let output = workspace.command().args(args).output().unwrap();
        assert_eq!(
            output.status.success(),
            success,
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        output
    };
    let apply = ["apply", "-input=false", "-auto-approve", "-no-color"];
    run(&apply, true);
    let retained = {
        let mut engine = engine.lock().unwrap();
        let legacy = serde_json::to_value(spec.container("/data").unwrap()).unwrap();
        let container = &mut engine.state.containers[0];
        container["Config"] = legacy.clone();
        container["HostConfig"] = legacy["HostConfig"].clone();
        container["Mounts"]
            .as_array_mut()
            .unwrap()
            .retain(|mount| mount["Type"] != "volume" || mount["Destination"] == "/data");
        (
            engine.state.volumes.clone(),
            engine.state.networks.clone(),
            engine.state.files.clone(),
        )
    };
    let effects = engine.lock().unwrap().state.mutations.len();
    run(&["plan", "-input=false", "-out=recovery.plan"], true);
    let plan: Value =
        serde_json::from_slice(&run(&["show", "-json", "recovery.plan"], true).stdout).unwrap();
    assert_eq!(
        plan["resource_changes"][0]["change"]["actions"],
        json!(["delete", "create"])
    );
    assert_eq!(
        engine.lock().unwrap().state.mutations.len(),
        effects,
        "planning must not mutate"
    );

    // Refuse mutation when retained storage changes after the plan was saved.
    engine
        .lock()
        .unwrap()
        .state
        .volumes
        .get_mut(&spec.volume())
        .unwrap()["CreatedAt"] = json!("substituted");
    run(&["apply", "-input=false", "recovery.plan"], false);
    assert_eq!(engine.lock().unwrap().state.mutations.len(), effects);
    engine.lock().unwrap().state.volumes = retained.0.clone();

    // The server commits each operation, but the client cannot confirm it.
    engine.lock().unwrap().lose_stop = true;
    run(&apply, false);
    assert_eq!(engine.lock().unwrap().state.containers.len(), 1);
    engine.lock().unwrap().lose_remove = true;
    engine.lock().unwrap().lose_create = true;
    run(&apply, false);
    run(&apply, true);
    let current = engine.lock().unwrap();
    assert_eq!(
        current.state.volumes, retained.0,
        "recovery must retain storage identity"
    );
    assert_eq!(
        current.state.networks, retained.1,
        "recovery must retain the network"
    );
    assert_eq!(
        current.state.files, retained.2,
        "recovery must retain data and keys"
    );
    assert!(
        current.state.containers[0]["State"]["Running"]
            .as_bool()
            .unwrap()
    );
    let effects = current.state.mutations.len();
    drop(current);
    run(&["plan", "-input=false", "-detailed-exitcode"], true);
    assert_eq!(
        engine.lock().unwrap().state.mutations.len(),
        effects,
        "the repaired gateway must plan no changes"
    );
}
