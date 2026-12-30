// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::docker::fixture::Fixture;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
#[derive(Default)]
struct State {
    container: Option<Value>,
    volume: Option<Value>,
    network: Value,
    starts: usize,
    creates: usize,
    removes: usize,
    exit_on_start: bool,
    lose_create: bool,
    /// Archive uploads: the start count at the time, the request path, and the archive.
    writes: Vec<(usize, String, Vec<u8>)>,
}

async fn podman_gateway_fixture() -> (Fixture, Spec, Arc<Mutex<State>>, String) {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!("reference.json")).unwrap();
    let mut spec: Spec = serde_json::from_str(fixtures[0]["spec"].as_str().unwrap()).unwrap();
    spec.compute_driver = crate::config::ComputeDriver::Podman;
    let mut local = spec.gateway.local().unwrap().clone();
    let root = "/home/user/.local/share/containers/storage";
    let data_path = format!("{root}/volumes/{}/_data", spec.volume());
    let state = Arc::new(Mutex::new(State::default()));
    let shared = state.clone();
    let name = format!("/{}", spec.name);
    let labels = json!({
        (crate::managed::OWNER_LABEL): spec.owner,
        (crate::managed::GENERATION_LABEL): spec.generation,
    });
    let volume = json!({
        "Name": spec.volume(), "Driver": "local", "Scope": "local",
        "Mountpoint": data_path, "CreatedAt": "2026-12-11T00:00:00Z",
        "Labels": labels, "Options": {},
    });
    let network = json!({
        "Id": "a".repeat(64), "Name": spec.network(), "Driver": "bridge",
        "IPAM": {"Driver": "default", "Config": [{
            "Subnet": spec.network_cidr(), "Gateway": spec.bridge().unwrap(),
        }]},
        "Labels": labels,
    });
    let fixture = Fixture::engine(move |request| {
        let mut state = shared.lock().unwrap();
        let path = request.path.split('?').next().unwrap();
        if path.ends_with("/archive") {
            if request.method == "PUT" {
                return Some((200, Vec::new()));
            }
            let bytes = if request.path.contains("public.pem") {
                b"public".to_vec()
            } else {
                vec![7; 32]
            };
            let mut archive = tar::Builder::new(Vec::new());
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o600);
            header.set_cksum();
            archive.append_data(&mut header, "file", bytes.as_slice()).unwrap();
            return Some((200, archive.into_inner().unwrap()));
        }
        let (status, value) = match (request.method.as_str(), path) {
            ("GET", "/info") => (200, json!({"ID":"engine", "DockerRootDir":root, "Architecture":"amd64"})),
            ("GET", path) if path.contains("/libpod/containers/") => (200, json!({"Id":state.container.as_ref().unwrap()["Id"],"EffectiveCaps":[],"BoundingCaps":[]})),
            ("GET", path) if path.starts_with("/images/") => (200, json!({"Id":"sha256:runtime","Architecture":"amd64","Os":"linux","Config":{"Env":[]}})),
            ("GET", path) if path.starts_with("/volumes/") => (200, volume.clone()),
            ("GET", path) if path.starts_with("/networks/") => (200, network.clone()),
            ("GET", path) if path.starts_with("/containers/") => state.container.clone().map(|c| (200,c)).unwrap_or((404,json!({"message":"missing"}))),
            ("POST", "/containers/create") => {
                let container_id = format!("{:064x}", state.creates + 1);
                let launch: Value = serde_json::from_slice(&request.body).unwrap();
                let mounts: Vec<Value> = launch["HostConfig"]["Mounts"].as_array().unwrap().iter().map(|m| {
                    json!({"Type":m["Type"],"Name":if m["Type"]=="volume" {m["Source"].clone()} else {Value::Null},"Source":m["Source"],"Destination":m["Target"],"RW":true})
                }).collect();
                state.container = Some(json!({
                    "Id": container_id, "Name": name, "Image": "sha256:runtime",
                    "Config": launch, "HostConfig": launch["HostConfig"],
                    "Mounts": mounts, "State": {"Running": false},
                }));
                state.creates += 1;
                (201,json!({"Id":container_id,"Warnings":[]}))
            }
            ("POST", path) if path.ends_with("/start") => {
                state.container.as_mut().unwrap()["State"]["Running"] = json!(true);
                state.starts += 1;
                (204,Value::Null)
            }
            ("POST", path) if path.ends_with("/stop") => {
                state.container.as_mut().unwrap()["State"]["Running"] = json!(false);
                (204, Value::Null)
            }
            ("DELETE", path) if path.starts_with("/containers/") => {
                state.container = None;
                state.removes += 1;
                (204, Value::Null)
            }
            _ => panic!("unexpected engine request {} {}", request.method, path),
        };
        Some((status,if status==204 {Vec::new()} else {serde_json::to_vec(&value).unwrap()}))
    }).await;
    local.engine = fixture.endpoint.clone();
    spec.gateway.target = crate::config::ManagedTarget::Podman(local);
    (fixture, spec, state, data_path)
}

#[tokio::test]
async fn podman_gateway_exposes_sandbox_files_at_the_volume_host_path() {
    let (fixture, spec, state, data_path) = podman_gateway_fixture().await;
    let engine = fixture.engine_for(spec.gateway.engine());
    let created = engine.ensure_gateway(&spec, "").await.unwrap();
    assert!(created.running);
    let reapplied = engine.ensure_gateway(&spec, &created.id).await.unwrap();
    assert_eq!(created.id, reapplied.id);
    {
        let current = state.lock().unwrap();
        assert_eq!(current.creates, 1);
        assert_eq!(current.starts, 1);
        let container = current.container.as_ref().unwrap();
        assert!(
            container["Config"]["Env"]
                .as_array()
                .unwrap()
                .contains(&json!(format!("XDG_DATA_HOME={data_path}/data"))),
            "Podman must find sandbox files on the engine host"
        );
    }
    engine.remove_gateway(&spec, &created.id).await.unwrap();
    let state = state.lock().unwrap();
    assert_eq!(state.removes, 1);
    assert!(state.container.is_none());
}

#[tokio::test]
async fn legacy_podman_gateway_plans_replacement_and_reuses_retained_data() {
    use crate::backend::Backend;
    use tf_provider::value::Value as Attribute;
    let (fixture, spec, state, _) = podman_gateway_fixture().await;
    let engine = fixture.engine_for(spec.gateway.engine());
    let created = engine.ensure_gateway(&spec, "").await.unwrap();
    // Reproduce the pre-fix launch, keeping the owned volume, network and keys.
    {
        let mut state = state.lock().unwrap();
        let legacy = serde_json::to_value(spec.container(GATEWAY_DATA_PATH).unwrap()).unwrap();
        let container = state.container.as_mut().unwrap();
        container["Config"] = legacy.clone();
        container["HostConfig"] = legacy["HostConfig"].clone();
        container["Mounts"]
            .as_array_mut()
            .unwrap()
            .retain(|mount| mount["Type"] != "volume" || mount["Destination"] == GATEWAY_DATA_PATH);
    }
    let backend = crate::managed::ManagedBackend::new(engine);
    let mut prior = spec.gateway_row(GATEWAY_KIND).unwrap();
    prior.insert("id".into(), created.id.clone());
    let refreshed = backend
        .read(GATEWAY_KIND, &prior, false)
        .await
        .unwrap()
        .unwrap();
    let attributes = |row: &crate::backend::Row| {
        row.iter()
            .map(|(key, value)| (key.clone(), Attribute::Value(value.clone())))
            .collect()
    };
    let definition = crate::resource_definition(GATEWAY_KIND).unwrap();
    let (_, replacements) =
        nemoclaw_tofu::plan_update(&definition, &attributes(&refreshed), attributes(&refreshed));
    assert!(
        !replacements.is_empty(),
        "retrying an old Podman gateway must replace its unusable sandbox storage layout"
    );
    assert_eq!(state.lock().unwrap().removes, 0, "planning must not mutate");
    backend
        .remove(GATEWAY_KIND, &refreshed, false)
        .await
        .unwrap();
    let repaired = backend
        .ensure(GATEWAY_KIND, &spec.gateway_row(GATEWAY_KIND).unwrap())
        .await
        .into_parts()
        .0
        .unwrap();
    assert_ne!(
        repaired["id"], created.id,
        "replacement must bind the new container"
    );
    let (_, replacements) =
        nemoclaw_tofu::plan_update(&definition, &attributes(&repaired), attributes(&repaired));
    assert!(
        replacements.is_empty(),
        "an unchanged retry must keep the repaired gateway"
    );
    let current = state.lock().unwrap();
    assert_eq!(current.creates, 2);
    assert_eq!(current.removes, 1);
}
/// A gateway's container environment must carry the exact OpenShell telemetry
/// setting its specification records, or none when the specification omits it.
#[test]
fn a_gateways_telemetry_setting_must_match_its_spec() {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!("reference.json")).unwrap();
    let mut spec: Spec = serde_json::from_str(fixtures[0]["spec"].as_str().unwrap()).unwrap();
    let data = "/var/lib/docker/volumes/fixture/_data";
    let container = |spec: &Spec, setting: Option<&str>| {
        let launch = serde_json::to_value(spec.container(data).unwrap()).unwrap();
        let mut config = launch.clone();
        config.as_object_mut().unwrap().remove("HostConfig");
        config.as_object_mut().unwrap().remove("NetworkingConfig");
        let mut env: Vec<String> = serde_json::from_value(config["Env"].clone()).unwrap();
        env.retain(|variable| !variable.starts_with("OPENSHELL_TELEMETRY_ENABLED="));
        env.extend(setting.map(|value| format!("OPENSHELL_TELEMETRY_ENABLED={value}")));
        config["Env"] = json!(env);
        serde_json::from_value::<bollard::models::ContainerInspectResponse>(json!({"Id":"container","Name":format!("/{}",spec.name),"Image":"sha256:runtime","Config":config,"HostConfig":launch["HostConfig"],"NetworkSettings":{"Networks":{spec.network():{"IPAddress":spec.gateway_address().unwrap()}}},"State":{"Running":true,"StartedAt":"2026-09-14T00:00:00Z"},"Mounts":[{"Type":"volume","Name":spec.volume(),"Destination":data,"RW":true},{"Type":"bind","Source":"/var/run/docker.sock","Destination":"/var/run/docker.sock","RW":true}]})).unwrap()
    };
    let verify = |spec: &Spec, setting| {
        crate::managed::verify_container(
            spec,
            &container(spec, setting),
            data,
            Some(&[]),
            "sha256:runtime",
        )
    };
    for (recorded, expected) in [
        (None, None),
        (Some(true), Some("true")),
        (Some(false), Some("false")),
    ] {
        spec.telemetry = recorded;
        for setting in [None, Some("true"), Some("false")] {
            if setting == expected {
                assert!(
                    verify(&spec, setting).is_ok(),
                    "{recorded:?} vs {setting:?}"
                );
            } else {
                let drift = verify(&spec, setting).unwrap_err().to_string();
                assert!(
                    drift.contains("environment drifted"),
                    "{recorded:?} vs {setting:?}: {drift}"
                );
            }
        }
    }
}

#[tokio::test]
async fn image_pull_policy_controls_registry_requests_and_requires_a_local_image() {
    for policy in ["default", "Always", "IfNotPresent", "Never"] {
        for present in [false, true] {
            for pull_fails in [false, true] {
                let fixtures: Vec<Value> =
                    serde_json::from_str(include_str!("reference.json")).unwrap();
                let value: Value =
                    serde_json::from_str(fixtures[0]["spec"].as_str().unwrap()).unwrap();
                let mut spec: Spec = serde_json::from_value(value).unwrap();
                if policy != "default" {
                    spec.gateway.target.local_mut().unwrap().image_pull_policy =
                        Some(serde_json::from_value(json!(policy)).unwrap());
                }
                let policy = if policy == "default" {
                    "IfNotPresent"
                } else {
                    policy
                };
                let state = Arc::new(Mutex::new((present, 0)));
                let shared = state.clone();
                let fixture = Fixture::engine(move |request| {
                        let mut state = shared.lock().unwrap();
                        let path = request.path.split('?').next().unwrap();
                        let (code, body) = match (request.method.as_str(), path) {
                            ("POST", "/images/create") => {
                                state.1 += 1;
                                if pull_fails {
                                    (200, json!({"errorDetail": {"message": "registry unavailable"}}))
                                } else {
                                    state.0 = true;
                                    (200, json!({"status": "complete"}))
                                }
                            }
                            ("GET", "/info") => (200, json!({"ID": "engine", "Architecture": "aarch64"})),
                            ("GET", path) if path.starts_with("/images/") => {
                                if state.0 {
                                    (200, json!({
                                        "Id": "sha256:runtime", "Architecture": "arm64", "Os": "linux",
                                        "Config": {"Labels": {
                                            "org.nemoclaw.recipe.protocol": "v1",
                                            "org.nemoclaw.backend": "vllm"
                                        }}
                                    }))
                                } else {
                                    (404, json!({"message": "missing"}))
                                }
                            }
                            _ => panic!("unexpected request {} {}", request.method, request.path),
                        };
                        Some((code, serde_json::to_vec(&body).unwrap()))
                    }).await;
                let result = fixture.engine_for(spec.engine()).ensure_image(&spec).await;
                let pulls = policy == "Always" || (policy == "IfNotPresent" && !present);
                assert_eq!(
                    state.lock().unwrap().1,
                    usize::from(pulls),
                    "{policy}, present={present}"
                );
                assert_eq!(
                    result.is_ok(),
                    (present || pulls) && !(pulls && pull_fails),
                    "{policy}, present={present}, pull_fails={pull_fails}: {result:?}"
                );
            }
        }
    }
}

#[tokio::test]
async fn network_creation_rechecks_conflicts_that_appear_after_planning() {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!("reference.json")).unwrap();
    let spec: Spec = serde_json::from_str(fixtures[0]["spec"].as_str().unwrap()).unwrap();
    let networks = Arc::new(Mutex::new(json!([])));
    let shared = networks.clone();
    let fixture = Fixture::engine(move |request| {
        assert_eq!(
            request.method, "GET",
            "conflict must prevent network creation"
        );
        let (status, body) = if request.path.split('?').next() == Some("/networks") {
            (200, shared.lock().unwrap().clone())
        } else {
            (404, json!({"message":"missing"}))
        };
        Some((status, serde_json::to_vec(&body).unwrap()))
    })
    .await;
    let engine = fixture.engine_for(spec.engine());
    assert!(engine.checked_network(&spec).await.unwrap().is_none());
    *networks.lock().unwrap() = json!([{"IPAM":{"Config":[{"Subnet":spec.network_cidr()}]}}]);
    assert!(matches!(
        engine.ensure_network(&spec).await,
        Err(Error::Conflict(
            "managed gateway subnet overlaps an existing Docker network; set the gateway target's networkCIDR to a free private /24"
        ))
    ));
}

#[tokio::test]
async fn existing_network_is_reused_only_with_matching_ownership_and_configuration() {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!("reference.json")).unwrap();
    let spec: Spec = serde_json::from_str(fixtures[0]["spec"].as_str().unwrap()).unwrap();
    let network = json!({"Id":"network","Name":spec.network(),"Driver":"bridge","Internal":false,"EnableIPv6":false,"Labels":spec.labels().unwrap(),"IPAM":{"Driver":"default","Config":[{"Subnet":spec.network_cidr(),"Gateway":spec.bridge().unwrap()}]}});
    let shared = Arc::new(Mutex::new(network.clone()));
    let state = shared.clone();
    let fixture = Fixture::engine(move |request| {
        assert_eq!(request.method, "GET");
        assert!(
            request.path.starts_with("/networks/"),
            "owned network needs no inventory or mutation"
        );
        Some((200, serde_json::to_vec(&*state.lock().unwrap()).unwrap()))
    })
    .await;
    let engine = fixture.engine_for(spec.engine());
    assert!(engine.checked_network(&spec).await.unwrap().is_some());
    engine.ensure_network(&spec).await.unwrap();
    for drift in [
        json!({"Labels":{super::super::OWNER_LABEL:"foreign"}}),
        json!({"IPAM":{"Driver":"default","Config":[{"Subnet":"10.99.0.0/24","Gateway":"10.99.0.1"}]}}),
    ] {
        let mut changed = network.clone();
        for (key, value) in drift.as_object().unwrap() {
            changed[key] = value.clone();
        }
        *shared.lock().unwrap() = changed;
        assert!(engine.checked_network(&spec).await.is_err());
        assert!(engine.ensure_network(&spec).await.is_err());
    }
}

#[tokio::test]
async fn managed_gateway_accepts_a_native_linux_amd64_image() {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!("reference.json")).unwrap();
    let spec: Spec = serde_json::from_str(fixtures[0]["spec"].as_str().unwrap()).unwrap();
    let fixture = Fixture::engine(|request| match request.path.as_str() {
        "/info" => Some((
            200,
            serde_json::to_vec(&json!({
                "ID": "engine",
                "Architecture": "x86_64"
            }))
            .unwrap(),
        )),
        path if path.starts_with("/images/") => Some((
            200,
            serde_json::to_vec(&json!({
                "Id": "sha256:gateway",
                "Architecture": "amd64",
                "Os": "linux",
                "Config": {"Env": []}
            }))
            .unwrap(),
        )),
        _ => panic!("unexpected runtime observation {}", request.path),
    })
    .await;

    fixture
        .engine_for(spec.gateway.engine())
        .ensure_image(&spec)
        .await
        .unwrap();
}

#[tokio::test]
async fn managed_gateway_rejects_an_image_for_a_different_engine_architecture() {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!("reference.json")).unwrap();
    let spec: Spec = serde_json::from_str(fixtures[0]["spec"].as_str().unwrap()).unwrap();
    let fixture = Fixture::engine(|request| match request.path.as_str() {
        "/info" => Some((
            200,
            serde_json::to_vec(&json!({
                "ID": "engine",
                "Architecture": "x86_64"
            }))
            .unwrap(),
        )),
        path if path.starts_with("/images/") => Some((
            200,
            serde_json::to_vec(&json!({
                "Id": "sha256:gateway",
                "Architecture": "arm64",
                "Os": "linux",
                "Config": {"Env": []}
            }))
            .unwrap(),
        )),
        _ => panic!("unexpected runtime observation {}", request.path),
    })
    .await;

    assert!(matches!(
        fixture
            .engine_for(spec.gateway.engine())
            .ensure_image(&spec)
            .await,
        Err(Error::Conflict(
            "runtime image is unavailable or incompatible with the execution target"
        ))
    ));
}

#[tokio::test]
async fn gateway_failed_startup_and_explicit_recovery_keep_container_and_storage_identity() {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!("reference.json")).unwrap();
    let data = &fixtures[0];
    let spec: Spec = serde_json::from_str(data["spec"].as_str().unwrap()).unwrap();
    let launch = serde_json::to_value(spec.container(GATEWAY_DATA_PATH).unwrap()).unwrap();
    let mut config = launch.clone();
    config.as_object_mut().unwrap().remove("HostConfig");
    config.as_object_mut().unwrap().remove("NetworkingConfig");
    let container = json!({"Id":"container","Name":format!("/{}",spec.name),"Image":"sha256:runtime","Config":config,"HostConfig":launch["HostConfig"],"NetworkSettings":{"Networks":{spec.network():{"IPAddress":spec.gateway_address().unwrap()}}},"State":{"Running":false,"StartedAt":"2026-09-14T00:00:00Z"},"Mounts":[{"Type":"volume","Name":spec.volume(),"Destination":GATEWAY_DATA_PATH,"RW":true},{"Type":"bind","Source":"/var/run/docker.sock","Destination":"/var/run/docker.sock","RW":true}]});
    let volume = json!({"Name":spec.volume(),"Driver":"local","Scope":"local","Mountpoint":"/var/lib/docker/volumes/fixture/_data","CreatedAt":"2026-09-14T00:00:00Z","Labels":spec.labels().unwrap(),"Options":{}});
    let network = json!({"Id":"network","Name":spec.network(),"Driver":"bridge","Internal":false,"EnableIPv6":false,"Labels":spec.labels().unwrap(),"IPAM":{"Driver":"default","Config":[{"Subnet":spec.gateway.network_cidr(),"Gateway":spec.gateway.bridge().unwrap()}]}});
    let state = Arc::new(Mutex::new(State {
        container: Some(container.clone()),
        volume: Some(volume),
        network,
        exit_on_start: true,
        ..Default::default()
    }));
    let shared = state.clone();
    let required_labels = std::collections::HashMap::<String, String>::new();
    let template = container.clone();
    let gateway_config = spec.gateway_config(GATEWAY_DATA_PATH).unwrap();
    let gateway_config_text = gateway_config.clone();
    let fixture=Fixture::engine(move |request|{
        let mut state=shared.lock().unwrap();
        if request.method == "PUT" && request.path.contains("/archive?") {
            let starts = state.starts;
            state.writes.push((starts, request.path.clone(), request.body.to_vec()));
            return Some((200, Vec::new()));
        }
        if request.path.contains("/archive?") {
            let url = url::Url::parse(&format!("http://fixture{}", request.path)).unwrap();
            let path = url.query_pairs().find(|(key, _)| key == "path").unwrap().1.into_owned();
            let bytes = if path.ends_with("gateway.toml") { gateway_config.as_bytes().to_vec() }
                else if path.ends_with("public.pem") { b"public".to_vec() }
                else if path.ends_with("key-encryption-key.bin") { vec![7; 32] }
                else { panic!("unexpected archive {path}") };
            let mut archive = tar::Builder::new(Vec::new());
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64); header.set_mode(0o600); header.set_cksum();
            archive.append_data(&mut header, "file", bytes.as_slice()).unwrap();
            return Some((200, archive.into_inner().unwrap()));
        }
        let (status,value)=match (request.method.as_str(),request.path.split('?').next().unwrap()) {
            ("GET","/info")=>(200,json!({"ID":"engine","DockerRootDir":"/var/lib/docker","Architecture":"aarch64"})),
            ("GET",path) if path.starts_with("/images/")=>(200,json!({"Id":"sha256:runtime","Architecture":"arm64","Os":"linux","Config":{"Env":[],"Labels":required_labels.clone()}})),
            ("GET",path) if path.starts_with("/networks/")=>(200,state.network.clone()),
            ("GET",path) if path.starts_with("/volumes/")=>state.volume.clone().map(|v|(200,v)).unwrap_or((404,json!({"message":"missing"}))),
            ("GET",path) if path.starts_with("/containers/")=>state.container.clone().map(|v|(200,v)).unwrap_or((404,json!({"message":"missing"}))),
            ("POST","/containers/create")=>{
                state.creates+=1;let request:Value=serde_json::from_slice(&request.body).unwrap();let mut created=template.clone();
                created["Id"]=json!("replacement");created["Config"]=request.clone();created["HostConfig"]=request["HostConfig"].clone();
                state.container=Some(created);if std::mem::take(&mut state.lose_create){return None;}(201,json!({"Id":"replacement","Warnings":[]}))
            }
            ("POST",path) if path.ends_with("/start")=>{state.starts+=1;let running=!state.exit_on_start;state.container.as_mut().unwrap()["State"]["Running"]=json!(running);(204,Value::Null)},
            ("POST",path) if path.ends_with("/stop")=>{state.container.as_mut().unwrap()["State"]["Running"]=json!(false);(204,Value::Null)},
            ("DELETE",path) if path.starts_with("/containers/")=>{state.removes+=1;state.container=None;(204,Value::Null)},
            _=>panic!("unexpected runtime mutation {} {}",request.method,request.path),
        };Some((status,if status==204 {Vec::new()} else {serde_json::to_vec(&value).unwrap()}))
    }).await;
    let engine = fixture.engine_for(spec.gateway.engine());
    let first = engine.ensure_gateway(&spec, "").await.unwrap();
    assert!(!first.running);
    assert_eq!(state.lock().unwrap().starts, 1);
    // The gateway receives its configuration file before each start.
    let written = |index: usize| {
        let state = state.lock().unwrap();
        let (starts, path, body) = state.writes[index].clone();
        let mut archive = tar::Archive::new(body.as_slice());
        let mut entry = archive.entries().unwrap().next().unwrap().unwrap();
        let name = entry.path().unwrap().to_string_lossy().into_owned();
        let mut content = String::new();
        std::io::Read::read_to_string(&mut entry, &mut content).unwrap();
        (starts, path, name, content)
    };
    let (starts, path, name, content) = written(0);
    assert_eq!(starts, 0);
    assert!(path.contains("/containers/container/archive?"), "{path}");
    assert!(path.contains("path=%2Fdata"), "{path}");
    assert_eq!(name, "gateway.toml");
    assert_eq!(content, gateway_config_text);
    engine.observe_gateway(&spec, &first.id).await.unwrap();
    assert_eq!(state.lock().unwrap().starts, 1);
    state.lock().unwrap().exit_on_start = false;
    let recovered = engine.ensure_gateway(&spec, &first.id).await.unwrap();
    assert!(recovered.running);
    assert_eq!(written(1).0, 1);
    assert_eq!(recovered.id, first.id);
    engine.ensure_gateway(&spec, &first.id).await.unwrap();
    assert_eq!(state.lock().unwrap().starts, 2);
    // The provider repeats the storage and process identity checks at mutation
    // time. OpenTofu may select replacement without an SDK eligibility list.
    let backend = crate::managed::ManagedBackend::new(engine.clone());
    let mut prior = spec.gateway_row(GATEWAY_KIND).unwrap();
    prior.insert("id".into(), first.id.clone());
    let retained = state.lock().unwrap().volume.clone().unwrap();
    let mut substituted = retained.clone();
    substituted["CreatedAt"] = json!("2026-09-15T00:00:00Z");
    let mut foreign = retained.clone();
    foreign["Labels"][crate::managed::OWNER_LABEL] = json!("foreign");
    for unavailable in [None, Some(substituted), Some(foreign)] {
        state.lock().unwrap().volume = unavailable;
        assert!(
            crate::backend::Backend::remove(&backend, GATEWAY_KIND, &prior, false)
                .await
                .is_err()
        );
        let current = state.lock().unwrap();
        assert_eq!(current.removes, 0);
        assert!(
            current.container.as_ref().unwrap()["State"]["Running"]
                .as_bool()
                .unwrap()
        );
    }
    state.lock().unwrap().volume = Some(retained.clone());
    crate::backend::Backend::remove(&backend, GATEWAY_KIND, &prior, false)
        .await
        .unwrap();
    assert_eq!(state.lock().unwrap().volume, Some(retained));
    engine.remove_gateway(&spec, &first.id).await.unwrap();
    assert_eq!(state.lock().unwrap().removes, 1);
    assert!(state.lock().unwrap().volume.is_some());
    assert!(engine.ensure_gateway(&spec, &first.id).await.is_err());
    state.lock().unwrap().lose_create = true;
    assert!(engine.ensure_gateway(&spec, "").await.is_err());
    let recreated = engine.ensure_gateway(&spec, "").await.unwrap();
    assert!(recreated.running);
    assert!(recreated.id.contains("/replacement/"));
    assert_eq!(state.lock().unwrap().creates, 1);
}

#[tokio::test]
async fn image_pull_reports_layer_bytes_without_claiming_whole_image_percentage() {
    use crate::{ByteProgress, DownloadPhase, Progress, download::with_download_progress};
    let fixture = Fixture::engine(|request| {
        if request.method == "POST" && request.path.starts_with("/images/create") {
            Some((200, b"{\"status\":\"Downloading\",\"id\":\"abcdef\",\"progressDetail\":{\"current\":50,\"total\":100}}\n{\"status\":\"Extracting\",\"id\":\"abcdef\",\"progressDetail\":{\"current\":80,\"total\":100}}\n".to_vec()))
        } else if request.method == "GET" && request.path.starts_with("/images/") {
            Some((200, serde_json::to_vec(&json!({"Id":"sha256:image"})).unwrap()))
        } else { panic!("unexpected request {} {}", request.method, request.path); }
    }).await;
    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = events.clone();
    let engine = fixture.engine_for("unix:///fixture");
    with_download_progress(
        "managed_gateway.gateway".into(),
        Arc::new(move |event| {
            if let Progress::Download(event) = event {
                seen.lock().unwrap().push(event);
            }
        }),
        engine.pull_image("image:tag"),
    )
    .await
    .unwrap();
    let events = events.lock().unwrap();
    assert!(
        events
            .iter()
            .any(|event| event.layer.as_deref() == Some("abcdef")
                && event.phase == DownloadPhase::Downloading
                && event.bytes
                    == Some(ByteProgress {
                        completed: 50,
                        total: Some(100)
                    }))
    );
    assert!(
        events
            .iter()
            .any(|event| event.phase == DownloadPhase::Extracting)
    );
    assert!(
        events
            .iter()
            .filter(|event| event.layer.is_none())
            .all(|event| event.bytes.is_none())
    );
    assert_eq!(events.last().unwrap().phase, DownloadPhase::Complete);
}

/// Mutations name a local engine that nothing answers on, and how to start it,
/// as the engine's own reads do.
#[cfg(unix)]
#[tokio::test]
async fn a_pull_on_a_unix_socket_nothing_answers_on_says_to_start_the_engine() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("docker.sock");
    drop(std::os::unix::net::UnixListener::bind(&path).unwrap());
    let endpoint = format!("unix://{}", path.display());
    let engine = Engine::connect(&endpoint).unwrap();
    let error = engine
        .pull_image("example.invalid/image:tag")
        .await
        .unwrap_err()
        .to_string();
    assert!(
        error.starts_with(&format!("Cannot connect to engine {endpoint}: ")),
        "{error}"
    );
    assert!(
        error.contains("isn't running or isn't reachable"),
        "{error}"
    );
}

async fn pull_failure(message: &'static str) -> String {
    let fixture = Fixture::engine(move |request| {
        assert_eq!(request.method, "POST");
        assert!(request.path.starts_with("/images/create"));
        let event = json!({"errorDetail": {"message": message}});
        Some((200, format!("{event}\n").into_bytes()))
    })
    .await;
    fixture
        .engine_for("unix:///fixture")
        .pull_image("image:tag")
        .await
        .unwrap_err()
        .to_string()
}

#[tokio::test]
async fn image_pull_names_full_engine_storage_without_echoing_registry_text() {
    let error =
        pull_failure("failed to register layer: write /private/path: no space left on device")
            .await;
    assert!(error.contains("no space left on device"), "{error}");
    assert!(error.contains("engine storage"), "{error}");
    assert!(error.contains("retry"), "{error}");
    assert!(!error.contains("/private/path"), "{error}");
}

#[tokio::test]
async fn image_pull_names_full_engine_storage_when_the_containerd_store_cannot_extract() {
    let error = pull_failure(
        "failed to extract layer (application/vnd.oci.image.layer.v1.tar+gzip sha256:0000) to overlayfs as \"extract-1\": write /private/path: no space left on device",
    )
    .await;
    assert!(error.contains("engine storage"), "{error}");
    assert!(!error.contains("/private/path"), "{error}");
}

#[tokio::test]
async fn image_pull_limits_cleanup_advice_to_full_engine_storage() {
    for message in [
        "registry /private/path: no space left on device",
        "failed to register layer: write /private/path: permission denied",
        "failed to extract layer (sha256:0000) to overlayfs: write /private/path: permission denied",
    ] {
        let error = pull_failure(message).await;
        assert!(!error.contains("engine storage"), "{error}");
        assert!(!error.contains("free space"), "{error}");
        assert!(!error.contains("/private/path"), "{error}");
    }
}
