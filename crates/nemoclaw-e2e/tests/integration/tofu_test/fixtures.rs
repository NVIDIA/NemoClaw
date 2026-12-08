// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The fixtures every scenario runs against, reset between scenarios: the
//! OpenShell gRPC fixture, a fake Docker engine, an inference upstream that
//! lists only the models a scenario declares, and the control endpoint of the
//! `fixture` provider. A scenario declares what the engine, gateway, and
//! upstream report, may change what the gateway holds between runs, and reads
//! what they recorded.

use crate::docker_engine::{self, DATA_ROOT};

/// The fixed engine socket on Unix, which managed Docker gateways name.
const MANAGED_ENGINE: &str = "unix:///tmp/nemoclaw-integration/engine.sock";
use nemoclaw_e2e::{http_fixture, openshell};
use nemoclaw_sdk::config::{Document, ExternalTarget, Gateway};
use rcgen::{
    BasicConstraints, CertificateParams, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
    KeyUsagePurpose,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
};
use tonic::transport::{Certificate, Identity, ServerTlsConfig};

#[derive(Default)]
pub struct Shared {
    pub gateway: Arc<Mutex<openshell::State>>,
    gateway_endpoint: String,
    pub engine: Mutex<docker_engine::Engine>,
    engine_endpoint: String,
    engine_requests: Mutex<Vec<String>>,
    /// The images and containers a case declares.
    images: Mutex<Vec<Value>>,
    containers: Mutex<Vec<Value>>,
    /// Whether the engine reports itself as Podman, for a managed Podman gateway.
    podman: Mutex<bool>,
    upstream_endpoint: OnceLock<String>,
    upstream_requests: Mutex<Vec<String>>,
    /// The model IDs the upstream lists.
    models: Mutex<Vec<Value>>,
    /// Fixture credential values by environment variable.
    credentials: Mutex<BTreeMap<String, String>>,
}

impl Shared {
    pub fn redact(&self, mut text: String) -> String {
        for value in self.credentials.lock().unwrap().values() {
            text = text.replace(value, "[REDACTED]");
        }
        text
    }

    /// A declared container, by ID as a mocked Docker resource reports it, or
    /// by name when it sets `by_name`. The managed gateway leaves `by_name`
    /// unset: storage setup must not find it before Docker would create it.
    fn container(&self, reference: &str) -> Option<Value> {
        self.containers
            .lock()
            .unwrap()
            .iter()
            .find(|container| {
                container["id"] == reference
                    || (container["by_name"] == true && container["name"] == reference)
            })
            .cloned()
    }

    /// Declared images and containers, then the engine's identity, then the
    /// stateful engine. Unrecognized requests are recorded as UNEXPECTED.
    fn engine_reply(&self, request: &http_fixture::Request) -> http_fixture::Reply {
        let target = format!("{} {}", request.method, request.path);
        self.engine_requests.lock().unwrap().push(target);
        let url = url::Url::parse(&format!("http://engine{}", request.path)).unwrap();
        let path = url.path().replace("%40", "@").replace("%3A", ":");
        let file = url
            .query_pairs()
            .find(|(key, _)| key == "path")
            .map(|(_, path)| path.into_owned());
        let json = |value: Value| (200, Vec::new(), value.to_string().into_bytes());
        let missing = || (404, Vec::new(), br#"{"message":"missing"}"#.to_vec());
        let read = matches!(request.method.as_str(), "GET" | "HEAD");
        if let Some(name) = path
            .strip_prefix("/images/")
            .and_then(|rest| rest.strip_suffix("/json"))
        {
            let images = self.images.lock().unwrap();
            let image = images
                .iter()
                .find(|image| image["reference"] == name || image["id"] == name);
            return image.map_or_else(missing, |image| json(image_inspect(image)));
        }
        let segments: Vec<&str> = path.trim_start_matches('/').split('/').collect();
        match (read, segments.as_slice()) {
            // Running declared containers, as a port-conflict check lists them.
            (true, ["containers", "json"]) => {
                let containers = self.containers.lock().unwrap();
                let listed: Vec<Value> = containers
                    .iter()
                    .filter(|container| container["running"] != false)
                    .map(|container| {
                        json!({"Id": container["id"], "Names": [format!("/{}", container["name"].as_str().unwrap_or_default())],
                            "Labels": container["labels"], "Ports": []})
                    })
                    .collect();
                return json(json!(listed));
            }
            (true, ["_ping"]) => return (200, Vec::new(), b"OK".to_vec()),
            (true, ["info"]) => {
                return json(json!({"ID":"engine", "DockerRootDir":DATA_ROOT,
                    "Architecture":"arm64", "OSType":"linux", "ServerVersion":"28.0"}));
            }
            (true, ["version"]) => {
                let mut version =
                    json!({"ApiVersion":"1.47", "Version":"28.0", "Os":"linux", "Arch":"arm64"});
                if *self.podman.lock().unwrap() {
                    version["Components"] = json!([{"Name":"Podman Engine", "Version":"5.4.0"}]);
                }
                return json(version);
            }
            // A managed Podman gateway's storage pulls the gateway image itself,
            // which then reports as present, as on a real engine. Docker
            // scenarios pull only through the mocked Docker provider.
            (false, ["images", "create"]) if *self.podman.lock().unwrap() => {
                let reference = url
                    .query_pairs()
                    .find(|(key, _)| key == "fromImage")
                    .map(|(_, value)| value.into_owned())
                    .unwrap_or_default();
                self.images
                    .lock()
                    .unwrap()
                    .push(json!({"reference": reference, "id": format!("sha256:{:064}", 1)}));
                return json(json!({"status": "Pull complete"}));
            }
            // Podman's native API, which a Podman gateway's prerequisites
            // read, and which reports a container's capabilities.
            (true, [_, "libpod", "info"]) if *self.podman.lock().unwrap() => {
                return json(json!({"host":{"security":{"rootless":false}}}));
            }
            (true, [_, "libpod", "containers", id, "json"]) if *self.podman.lock().unwrap() => {
                return match self.engine.lock().unwrap().container(id) {
                    Some(_) => json(json!({"Id": id, "EffectiveCaps": [], "BoundingCaps": []})),
                    None => missing(),
                };
            }
            (true, ["containers", reference, operation]) => {
                if let Some(container) = self.container(reference) {
                    let content = file
                        .as_ref()
                        .and_then(|file| container["files"][file].as_str());
                    let name = file
                        .as_deref()
                        .unwrap_or_default()
                        .rsplit('/')
                        .next()
                        .unwrap_or_default();
                    return match (request.method.as_str(), *operation, content) {
                        (_, "json", _) => {
                            let mut inspected = container_inspect(&container);
                            if let Some(port) = container["upstream_port"].as_u64() {
                                let endpoint =
                                    url::Url::parse(self.upstream_endpoint.get().unwrap()).unwrap();
                                inspected["HostConfig"]["PortBindings"][format!("{port}/tcp")] = json!([{
                                    "HostIp":endpoint.host_str(), "HostPort":endpoint.port().unwrap().to_string()
                                }]);
                            }
                            json(inspected)
                        }
                        // Docker reports a file's metadata in a header.
                        ("HEAD", "archive", Some(content)) => {
                            use base64::Engine as _;
                            let stat = json!({"name":name, "size":content.len(), "mode":0o600,
                                "mtime":"2026-01-01T00:00:00Z", "linkTarget":""});
                            let header =
                                base64::engine::general_purpose::STANDARD.encode(stat.to_string());
                            (
                                200,
                                vec![("X-Docker-Container-Path-Stat".into(), header)],
                                Vec::new(),
                            )
                        }
                        ("GET", "archive", Some(content)) => (
                            200,
                            Vec::new(),
                            docker_engine::tar_entry(name, content.as_bytes()),
                        ),
                        _ => missing(),
                    };
                }
            }
            _ => {}
        }
        let mut engine = self.engine.lock().unwrap();
        let handled = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            docker_engine::handle(&mut engine, &request.method, &request.path, &request.body)
        }));
        match handled {
            Ok((status, body)) => (status, Vec::new(), body),
            Err(_) => {
                engine
                    .mutations
                    .push(format!("UNEXPECTED {} {}", request.method, request.path));
                (500, Vec::new(), Vec::new())
            }
        }
    }

    /// Apply a case's declaration, if any, and return the observations. A
    /// declaration replaces the declared images, containers, models, driver,
    /// and sandbox creation delay. Its optional `change` alters what the
    /// gateway holds once, as an outage between runs would: it stops one
    /// sandbox's Fabric runtime, or forgets every provider registration.
    fn control_reply(&self, request: &http_fixture::Request) -> (u16, Vec<u8>) {
        let Ok(declared) = serde_json::from_slice::<Value>(&request.body) else {
            return (400, b"declare must be JSON".to_vec());
        };
        if !declared.is_null() {
            let list = |key: &str| declared[key].as_array().cloned().unwrap_or_default();
            *self.images.lock().unwrap() = list("images");
            *self.containers.lock().unwrap() = list("containers");
            *self.podman.lock().unwrap() = declared["podman"] == true;
            self.engine.lock().unwrap().podman = declared["podman"] == true;
            *self.models.lock().unwrap() = list("models");
            self.gateway.lock().unwrap().declare(&declared);
        }
        (
            200,
            self.redact(self.observations().to_string()).into_bytes(),
        )
    }

    /// Facts the fixtures recorded. A credential value is reported only by its
    /// source: `env:NAME`, or `file:CONTAINER:PATH` for a declared file.
    pub fn observations(&self) -> Value {
        let containers = self.containers.lock().unwrap().clone();
        let credentials = self.credentials.lock().unwrap().clone();
        let source = |value: &str| {
            let file = containers.iter().find_map(|container| {
                let (path, _) = container["files"]
                    .as_object()?
                    .iter()
                    .find(|(_, content)| *content == value)?;
                Some(format!("file:{}:{path}", container["name"].as_str()?))
            });
            credentials
                .iter()
                .find(|(_, supplied)| *supplied == value)
                .map(|(name, _)| format!("env:{name}"))
                .or(file)
                .unwrap_or_else(|| "unrecognized".into())
        };
        let mut openshell = self.gateway.lock().unwrap().observations(source);
        openshell["endpoint"] = json!(self.gateway_endpoint);
        json!({
            "openshell": openshell,
            "engine": {
                "endpoint": self.engine_endpoint,
                "requests": *self.engine_requests.lock().unwrap(),
                "volumes": self.engine.lock().unwrap().volumes.keys().collect::<Vec<_>>(),
            },
            "http": {
                "endpoint": self.upstream_endpoint.get(),
                "requests": *self.upstream_requests.lock().unwrap(),
            },
        })
    }
}

/// Docker's inspection of a declared image; `fabric_catalog` adds the
/// fixture's Fabric catalog label.
fn image_inspect(image: &Value) -> Value {
    let reference = image["reference"].as_str().unwrap_or_default();
    let mut labels = image["labels"].as_object().cloned().unwrap_or_default();
    if image["fabric_catalog"] == true {
        let catalog = serde_json::to_string(&nemoclaw_e2e::image_runtime::catalog()).unwrap();
        labels.insert(
            nemoclaw_sdk::fabric_catalog::IMAGE_CATALOG_LABEL.into(),
            json!(catalog),
        );
    }
    let digest = reference.contains('@');
    let architecture = image["architecture"].as_str().unwrap_or("arm64");
    json!({"Id": image["id"], "Architecture": architecture, "Os": "linux",
        "RepoDigests": if digest { vec![reference] } else { vec![] },
        "RepoTags": if digest { vec![] } else { vec![reference] },
        "Config": {"Labels": labels}})
}

/// Docker's inspection of a declared container, with its volume `mounts` by
/// destination.
fn container_inspect(container: &Value) -> Value {
    let running = container["running"] != false;
    let mounts: Vec<Value> = container["mounts"].as_object().into_iter().flatten()
        .map(|(destination, volume)| json!({"Type":"volume", "Name":volume, "Destination":destination}))
        .collect();
    json!({"Id": container["id"], "Name": format!("/{}", container["name"].as_str().unwrap_or_default()),
        "Image": container["image"], "Mounts": mounts,
        "Config": {"Image": container["image"], "Labels": container["labels"]},
        "State": {"Status": if running { "running" } else { "exited" }, "Running": running, "ExitCode": 0,
            "StartedAt": container.get("started_at").cloned().unwrap_or(json!("2026-01-01T00:00:00Z"))}})
}

/// Temporary PEM files for scenarios that dial the TLS or mTLS fixture
/// listeners. Kept alive for the duration of [`Fixtures`].
struct GatewayTlsFiles {
    _directory: tempfile::TempDir,
    ca: PathBuf,
    certificate: PathBuf,
    key: PathBuf,
}

fn generate_gateway_tls() -> (GatewayTlsFiles, ServerTlsConfig, ServerTlsConfig) {
    let ca_key = KeyPair::generate().unwrap();
    let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    let ca_pem = ca_params.self_signed(&ca_key).unwrap().pem();
    let issuer = Issuer::new(ca_params, ca_key);

    let leaf = |usage: ExtendedKeyUsagePurpose| {
        let key = KeyPair::generate().unwrap();
        let mut params = CertificateParams::new(vec!["127.0.0.1".into()]).unwrap();
        params.extended_key_usages = vec![usage];
        (
            params.signed_by(&key, &issuer).unwrap().pem(),
            key.serialize_pem(),
        )
    };
    let (server_pem, server_key) = leaf(ExtendedKeyUsagePurpose::ServerAuth);
    let (client_pem, client_key) = leaf(ExtendedKeyUsagePurpose::ClientAuth);

    let directory = tempfile::Builder::new()
        .prefix("nemoclaw-fixture-tls-")
        .tempdir()
        .unwrap();
    let ca = directory.path().join("ca.pem");
    let certificate = directory.path().join("client.pem");
    let key = directory.path().join("client.key");
    fs::write(&ca, &ca_pem).unwrap();
    fs::write(&certificate, &client_pem).unwrap();
    fs::write(&key, &client_key).unwrap();

    let server_tls = ServerTlsConfig::new().identity(Identity::from_pem(&server_pem, &server_key));
    let mtls = ServerTlsConfig::new()
        .identity(Identity::from_pem(server_pem, server_key))
        .client_ca_root(Certificate::from_pem(ca_pem));
    (
        GatewayTlsFiles {
            _directory: directory,
            ca,
            certificate,
            key,
        },
        server_tls,
        mtls,
    )
}

/// Plaintext, server-TLS, and mutual-TLS OpenShell fixture listeners sharing
/// one [`openshell::State`], plus the temporary PEM files clients need to
/// verify and authenticate against them.
pub struct GatewayListeners {
    pub state: Arc<Mutex<openshell::State>>,
    plaintext: openshell::Fixture,
    tls: openshell::Fixture,
    mtls: openshell::Fixture,
    files: GatewayTlsFiles,
}

impl GatewayListeners {
    pub async fn start() -> Self {
        let plaintext = openshell::Fixture::start().await;
        let state = plaintext.state.clone();
        let (files, server_tls, mtls_config) = generate_gateway_tls();
        let tls =
            openshell::Fixture::start_with_state_and_tls(state.clone(), Some(server_tls)).await;
        let mtls =
            openshell::Fixture::start_with_state_and_tls(state.clone(), Some(mtls_config)).await;
        Self {
            state,
            plaintext,
            tls,
            mtls,
            files,
        }
    }

    /// Environment bindings for an external gateway's declared TLS files, so
    /// scenarios exercise real CA verification and mutual TLS against the
    /// fixture listeners.
    pub fn tls_environment(&self, document: &Document) -> BTreeMap<String, String> {
        let mut environment = BTreeMap::new();
        if let Some(tls) = document.spec.gateway.tls() {
            environment.insert(tls.ca.env.clone(), self.files.ca.display().to_string());
            if let Some(certificate) = &tls.certificate {
                environment.insert(
                    certificate.env.clone(),
                    self.files.certificate.display().to_string(),
                );
            }
            if let Some(key) = &tls.key {
                environment.insert(key.env.clone(), self.files.key.display().to_string());
            }
        }
        environment
    }

    /// Point an external gateway at the listener matching its TLS mode
    /// (mutual TLS, server TLS, or plaintext), keeping its declared
    /// credential and TLS references intact.
    pub fn redirect_external(&self, document: &mut Document) {
        if let Gateway::External(gateway) = &mut document.spec.gateway {
            gateway.endpoint = match &gateway.tls {
                Some(tls) if tls.certificate.is_some() && tls.key.is_some() => {
                    self.mtls.endpoint.clone()
                }
                Some(_) => self.tls.endpoint.clone(),
                None => self.plaintext.endpoint.clone(),
            };
        }
    }

    /// Reset gateway state and enforce `expected_bearer`, if given.
    pub fn reset(&self, expected_bearer: Option<String>) {
        let mut gateway = openshell::State::default();
        gateway.expected_bearer = expected_bearer;
        *self.state.lock().unwrap() = gateway;
    }
}

/// The running fixtures of one case; they stop when this drops, also on panic.
pub struct Fixtures {
    pub shared: Arc<Shared>,
    pub control: String,
    gateways: GatewayListeners,
    _servers: (
        http_fixture::Fixture,
        http_fixture::Fixture,
        http_fixture::Fixture,
    ),
    /// The fixed engine socket this run owns, on Unix.
    socket: Option<PathBuf>,
}

impl Drop for Fixtures {
    fn drop(&mut self) {
        if let Some(socket) = &self.socket {
            let _ = std::fs::remove_file(socket);
        }
    }
}

impl Fixtures {
    /// On Unix, one fixed engine socket gives every scenario the same Docker
    /// provider alias and image addresses, which test files name. Elsewhere
    /// the engine is `ssh://127.0.0.1:PORT`, which the `nemoclaw-fixture-ssh`
    /// relay that the integration step puts on `PATH` as `ssh` forwards; only
    /// image reads use it there, because a managed gateway needs a local engine.
    pub async fn start() -> Self {
        let gateways = GatewayListeners::start().await;
        let mut shared = Shared {
            gateway: gateways.state.clone(),
            gateway_endpoint: gateways.plaintext.endpoint.clone(),
            ..Default::default()
        };
        // The engine serves through `shared`, which holds the engine's endpoint.
        let cell = Arc::new(OnceLock::<Arc<Shared>>::new());
        let serving = cell.clone();
        #[cfg(unix)]
        let (engine, socket) = {
            let socket = PathBuf::from(MANAGED_ENGINE.trim_start_matches("unix://"));
            std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
            assert!(
                std::os::unix::net::UnixStream::connect(&socket).is_err(),
                "another integration run is active"
            );
            let _ = std::fs::remove_file(&socket);
            let engine = http_fixture::Fixture::start_at_with_headers(&socket, move |request| {
                Some(serving.get()?.engine_reply(&request))
            })
            .await;
            (engine, Some(socket))
        };
        #[cfg(not(unix))]
        let (engine, socket) = {
            let mut engine = http_fixture::Fixture::start_tcp(move |request| {
                let (status, _, body) = serving.get()?.engine_reply(&request);
                Some((status, body))
            })
            .await;
            engine.endpoint = engine.endpoint.replacen("http://", "ssh://", 1);
            (engine, None)
        };
        shared.engine_endpoint = engine.endpoint.clone();
        let shared = Arc::new(shared);
        let _ = cell.set(shared.clone());
        let serving = shared.clone();
        let upstream = http_fixture::Fixture::start_tcp(move |request| {
            let target = format!("{} {}", request.method, request.path);
            serving.upstream_requests.lock().unwrap().push(target);
            // A model is its name, or an Ollama model with its name and digest.
            let models = serving.models.lock().unwrap();
            let name = |model: &Value| model.as_str().or(model["name"].as_str()).map(str::to_owned);
            if request.method == "GET" && request.path.ends_with("/models") && !models.is_empty() {
                if let Some(key) = models.iter().find_map(|model| model["credential"].as_str())
                    && request.header("authorization") != Some(format!("Bearer {key}").as_str())
                {
                    return Some((401, Vec::new()));
                }
                let data: Vec<Value> = models
                    .iter()
                    .filter_map(name)
                    .map(|id| json!({"id": id, "object": "model"}))
                    .collect();
                let list = json!({"object": "list", "data": data});
                return Some((200, list.to_string().into_bytes()));
            }
            if request.method == "GET" && request.path.ends_with("/api/tags") && !models.is_empty()
            {
                let tags: Vec<Value> = models
                    .iter()
                    .filter_map(|model| {
                        Some(json!({"name": name(model)?, "digest": model["digest"], "size": 42}))
                    })
                    .collect();
                return Some((200, json!({"models": tags}).to_string().into_bytes()));
            }
            Some((404, Vec::new()))
        })
        .await;
        shared
            .upstream_endpoint
            .set(upstream.endpoint.clone())
            .unwrap();
        let serving = shared.clone();
        let control =
            http_fixture::Fixture::start_tcp(move |request| Some(serving.control_reply(&request)))
                .await;
        Self {
            control: control.endpoint.clone(),
            shared,
            gateways,
            _servers: (engine, upstream, control),
            socket,
        }
    }

    /// Environment bindings for an external gateway's declared TLS files, so
    /// scenarios exercise real CA verification and mutual TLS against the
    /// fixture listeners.
    pub fn gateway_tls_environment(&self, document: &Document) -> BTreeMap<String, String> {
        self.gateways.tls_environment(document)
    }

    /// Point the gateway, any engine it names, and inference providers with an
    /// endpoint at the fixtures, keeping inference paths. An external gateway
    /// keeps its declared credential and TLS references and dials the fixture
    /// listener matching its TLS mode (mutual TLS, server TLS, or plaintext).
    pub fn redirect(&self, document: &mut Document) {
        let shared = &self.shared;
        // Managed Kubernetes plans keep their HTTPS tunnel target. Their
        // gateway read waits for installation; plan-only scenarios mock Helm
        // and do not connect to a cluster or the gateway.
        if !matches!(document.spec.gateway, Gateway::External(_))
            && document.spec.gateway.as_kubernetes().is_none()
        {
            nemoclaw_e2e::point_gateway_at(document, &shared.gateway_endpoint);
        }
        self.gateways.redirect_external(document);
        let (engine, endpoint) = match &mut document.spec.gateway {
            Gateway::External(gateway) => {
                let engine = match &mut gateway.target {
                    ExternalTarget::Docker(engine) | ExternalTarget::Podman(engine) => {
                        Some(&mut engine.engine)
                    }
                    ExternalTarget::Kubernetes(_) | ExternalTarget::OpenShift(_) => None,
                };
                (engine, shared.engine_endpoint.as_str())
            }
            // A managed gateway needs a local engine. Every platform compiles
            // the Unix socket, so the Docker alias a test file names stays the
            // same; these scenarios run only on Unix.
            gateway => (
                gateway
                    .as_managed_mut()
                    .and_then(|managed| managed.target.local_mut())
                    .map(|local| &mut local.engine),
                MANAGED_ENGINE,
            ),
        };
        if let Some(engine) = engine.filter(|engine| !engine.is_empty()) {
            *engine = endpoint.to_owned();
        }
        let upstream = shared.upstream_endpoint.get().unwrap();
        // An Ollama proxy's existing daemon is the upstream fixture too.
        let mut value = serde_json::to_value(&*document).unwrap();
        let mut proxied = false;
        if let Some(services) = value["spec"]["services"].as_object_mut() {
            for service in services.values_mut() {
                if let Some(endpoint) = service["upstream"]["endpoint"].as_str() {
                    let path = url::Url::parse(endpoint)
                        .unwrap()
                        .path()
                        .trim_end_matches('/')
                        .to_owned();
                    service["upstream"]["endpoint"] = json!(format!("{upstream}{path}"));
                    proxied = true;
                }
            }
        }
        if proxied {
            *document = Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap();
        }
        for provider in document.spec.inference_providers.values_mut() {
            if !provider.endpoint.is_empty() {
                let path = url::Url::parse(&provider.endpoint)
                    .unwrap()
                    .path()
                    .trim_end_matches('/')
                    .to_owned();
                provider.endpoint = format!("{upstream}{path}");
            }
        }
    }

    /// Substitute only the publication probe's HTTP transport. The compiled
    /// Docker bindings and the address registered with OpenShell stay intact;
    /// declared proxy inspections expose the fixture listener at this address.
    pub fn redirect_publication_probes(&self, graph: &mut Value) {
        if let Some(reads) = graph
            .get_mut("data")
            .and_then(|data| data.get_mut("vllm_readiness"))
            .and_then(Value::as_object_mut)
        {
            for read in reads.values_mut() {
                if read.get("publication_endpoint").is_some() {
                    read["publication_endpoint"] = json!(format!(
                        "{}/v1",
                        self.shared.upstream_endpoint.get().unwrap()
                    ));
                }
            }
        }
    }

    /// Clear every fixture for the next scenario, which supplies these
    /// credentials and optional gateway bearer token.
    pub fn reset(&self, credentials: BTreeMap<String, String>, expected_bearer: Option<String>) {
        let shared = &self.shared;
        self.gateways.reset(expected_bearer);
        *shared.engine.lock().unwrap() = docker_engine::Engine::default();
        shared.engine_requests.lock().unwrap().clear();
        shared.images.lock().unwrap().clear();
        shared.containers.lock().unwrap().clear();
        *shared.podman.lock().unwrap() = false;
        shared.upstream_requests.lock().unwrap().clear();
        shared.models.lock().unwrap().clear();
        *shared.credentials.lock().unwrap() = credentials;
    }

    /// What OpenTofu's teardown left that it must not: gateway objects or
    /// Fabric runtimes, deleted engine storage, or unrecognized engine requests.
    pub fn teardown_problem(&self) -> Option<String> {
        let state = self.shared.gateway.lock().unwrap();
        let left: Vec<String> = [
            ("sandbox", state.sandboxes.keys().collect::<Vec<_>>()),
            ("provider", state.providers.keys().collect()),
            ("profile", state.profiles.keys().collect()),
            ("workspace", state.workspaces.keys().collect()),
            ("Fabric runtime", state.fabric_runtimes.keys().collect()),
        ]
        .into_iter()
        .flat_map(|(kind, keys)| keys.into_iter().map(move |key| format!("{kind} {key}")))
        .collect();
        if !left.is_empty() {
            return Some(format!("teardown left gateway objects: {left:?}"));
        }
        let mutations = &self.shared.engine.lock().unwrap().mutations;
        mutations
            .iter()
            .any(|m| m.starts_with("UNEXPECTED") || m.starts_with("DELETE /volumes"))
            .then(|| format!("unexpected or storage-deleting engine requests: {mutations:?}"))
    }
}
