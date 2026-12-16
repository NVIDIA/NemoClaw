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
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
};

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

/// The files of the gateway's TLS listener: the CA that signed its
/// certificate for 127.0.0.1, and a client certificate and key it accepts.
pub struct GatewayTls {
    pub ca: PathBuf,
    pub certificate: PathBuf,
    pub key: PathBuf,
    _directory: tempfile::TempDir,
}

impl GatewayTls {
    /// A new CA, and the listener's TLS configuration, which accepts a client
    /// certificate from that CA but doesn't require one, as OpenShell's own
    /// listener does when it authenticates bearer tokens.
    fn create() -> (Self, tonic::transport::ServerTlsConfig) {
        use rcgen::{
            BasicConstraints, CertificateParams, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
            KeyUsagePurpose,
        };
        use tonic::transport::{Certificate, Identity, ServerTlsConfig};
        let authority_key = KeyPair::generate().unwrap();
        let mut authority = CertificateParams::new(Vec::<String>::new()).unwrap();
        authority.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        authority.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
        let ca = authority.self_signed(&authority_key).unwrap().pem();
        let issuer = Issuer::new(authority, authority_key);
        let leaf = |usage| {
            let key = KeyPair::generate().unwrap();
            let mut params = CertificateParams::new(vec!["127.0.0.1".into()]).unwrap();
            params.extended_key_usages = vec![usage];
            let certificate = params.signed_by(&key, &issuer).unwrap().pem();
            (certificate, key.serialize_pem())
        };
        let (server, server_key) = leaf(ExtendedKeyUsagePurpose::ServerAuth);
        let (client, client_key) = leaf(ExtendedKeyUsagePurpose::ClientAuth);
        let directory = tempfile::tempdir().unwrap();
        let write = |name: &str, pem: &str| {
            let path = directory.path().join(name);
            std::fs::write(&path, pem).unwrap();
            path
        };
        let files = Self {
            ca: write("ca.crt", &ca),
            certificate: write("tls.crt", &client),
            key: write("tls.key", &client_key),
            _directory: directory,
        };
        let config = ServerTlsConfig::new()
            .identity(Identity::from_pem(server, server_key))
            .client_ca_root(Certificate::from_pem(ca))
            .client_auth_optional(true);
        (files, config)
    }
}

/// The running fixtures of one case; they stop when this drops, also on panic.
pub struct Fixtures {
    pub shared: Arc<Shared>,
    pub control: String,
    /// The gateway's TLS listener, which serves the same state.
    tls_gateway: String,
    pub gateway_tls: GatewayTls,
    _servers: (
        openshell::Fixture,
        openshell::Fixture,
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
        let gateway = openshell::Fixture::start().await;
        let (gateway_tls, tls) = GatewayTls::create();
        let tls_gateway = openshell::Fixture::serve(gateway.state.clone(), Some(tls)).await;
        let mut shared = Shared {
            gateway: gateway.state.clone(),
            gateway_endpoint: gateway.endpoint.clone(),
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
            tls_gateway: tls_gateway.endpoint.clone(),
            gateway_tls,
            shared,
            _servers: (gateway, tls_gateway, engine, upstream, control),
            socket,
        }
    }

    /// Point the gateway, any engine it names, and inference providers with an
    /// endpoint at the fixtures, keeping inference paths. An external gateway
    /// that names `tls` is served by the TLS listener; one without it names a
    /// publicly trusted CA, which no fixture can present, so the plaintext
    /// listener serves it.
    pub fn redirect(&self, document: &mut Document) {
        let shared = &self.shared;
        // Managed Kubernetes plans keep their HTTPS tunnel target. Their
        // gateway read waits for installation; plan-only scenarios mock Helm
        // and do not connect to a cluster or the gateway.
        if document.spec.gateway.as_kubernetes().is_none() {
            let endpoint = match document.spec.gateway.tls() {
                Some(_) => &self.tls_gateway,
                None => &shared.gateway_endpoint,
            };
            nemoclaw_e2e::point_gateway_at(document, endpoint);
        }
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

    /// The files that the variables an external gateway's `tls` names hold:
    /// the TLS listener's CA, and its client certificate and key.
    pub fn gateway_files(&self, document: &Document) -> Vec<(String, PathBuf)> {
        let Some(tls) = document.spec.gateway.tls() else {
            return Vec::new();
        };
        let files = &self.gateway_tls;
        [
            Some((&tls.ca, &files.ca)),
            tls.certificate
                .as_ref()
                .map(|file| (file, &files.certificate)),
            tls.key.as_ref().map(|file| (file, &files.key)),
        ]
        .into_iter()
        .flatten()
        .map(|(file, path)| (file.env.clone(), path.clone()))
        .collect()
    }

    /// Clear every fixture for the next scenario, which supplies these
    /// credentials. With `bearer`, the gateway refuses every call without that
    /// `authorization` header.
    pub fn reset(&self, credentials: BTreeMap<String, String>, bearer: Option<String>) {
        let shared = &self.shared;
        let mut gateway = openshell::State::default();
        gateway.expected_bearer = bearer;
        *shared.gateway.lock().unwrap() = gateway;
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
