// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Build agent images with their installed Fabric metadata, and qualify them.
//!
//! Every container these commands start is disposable, offline, and read-only;
//! none starts an adapter, contacts a model, or touches deployment resources.

use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

type Result<T> = std::result::Result<T, String>;

pub const PLATFORMS: [&str; 2] = ["linux/arm64", "linux/amd64"];
const CATALOG_LABEL: &str = "io.nemoclaw.fabric.catalog";
const REFERENCE_LABEL: &str = "io.nemoclaw.fabric.reference";
/// The adapter the reference dummy image implements.
const REFERENCE_ADAPTER: &str = "org.nemoclaw.dummy";
// The reference runtime starts and answers without a model.
const QUALIFY_TIMEOUT: Duration = Duration::from_secs(120);

/// The model runtime images, by their directory `image/<name>/`. A managed
/// service whose `kind` names one runs the image the Bake target of that name
/// builds, with the supervisor in [`RUNTIME_SUPERVISOR`]; a NIM service runs
/// its model's target in [`NIM_TARGETS`], built from `image/nim/`. CI builds a
/// live HCL case's runtime images from this list, and `changes cases` uses
/// [`runtime_directory`] to select the cases whose runtime images a change
/// affects.
pub const RUNTIMES: [&str; 4] = ["ollama", "vllm", "llama-cpp", "nim"];
/// The directory of the supervisor that every runtime image includes.
pub const RUNTIME_SUPERVISOR: &str = "image/supervisor";

/// The Bake target that builds the NIM image for each qualified model,
/// from `docker-bake.hcl`'s `NIM_MODELS`. A NIM image serves one model.
pub const NIM_TARGETS: [(&str, &str); 2] = [
    ("nvidia/nemotron-3-nano", "nim-nemotron-3-nano"),
    ("meta/llama-3.1-8b-instruct", "nim-llama-3-1-8b"),
];

/// The directory under `image/` whose Dockerfile builds the runtime image
/// `target`: each NIM model's target builds from `image/nim/`.
pub fn runtime_directory(target: &str) -> &str {
    if NIM_TARGETS.iter().any(|(_, nim)| *nim == target) {
        "nim"
    } else {
        target
    }
}

/// The runtime images, as Bake targets, that a NemoClaw document's managed
/// services run. A NIM service runs its model's target.
pub fn runtime_targets(document: &str) -> Result<BTreeSet<&'static str>> {
    let document: Value =
        serde_saphyr::from_str(document).map_err(|error| format!("invalid document: {error}"))?;
    let services = document["spec"]["services"].as_object();
    let mut targets = BTreeSet::new();
    for service in services.into_iter().flat_map(|services| services.values()) {
        let Some(kind) = service["kind"].as_str() else {
            continue;
        };
        if kind == "nim" {
            let model = service["model"]["name"].as_str().unwrap_or_default();
            let (_, target) = NIM_TARGETS
                .into_iter()
                .find(|(name, _)| *name == model)
                .ok_or_else(|| format!("no NIM image target builds the model {model:?}"))?;
            targets.insert(target);
            continue;
        }
        let target = if kind == "llamaCpp" {
            "llama-cpp"
        } else {
            kind
        };
        targets.extend(RUNTIMES.into_iter().find(|runtime| *runtime == target));
    }
    Ok(targets)
}

fn docker() -> Command {
    let mut command = Command::new("docker");
    command.stdin(Stdio::null());
    command
}

/// Reject Docker's classic store before an agent build can lose its manifest
/// digest. Other engines must retain digests, but need not use containerd.
pub fn check_image_store() -> Result<()> {
    let bytes = output(
        docker().args(["info", "--format", "{{json .}}"]),
        "check the image store; start Docker Desktop or the selected daemon first",
    )?;
    let info: Value =
        serde_json::from_slice(&bytes).map_err(|_| "unreadable Docker engine information")?;
    if matches!(
        info["Driver"].as_str(),
        Some("overlay2" | "aufs" | "devicemapper")
    ) {
        return Err("The selected Docker engine uses the classic image store, which does not retain repository digests for local agent builds. Enable the containerd image store and rebuild; see docs/build-deploy/build.md#checking-the-docker-image-store. Existing stores remain separate.".into());
    }
    Ok(())
}

fn output_of(command: &mut Command, what: &str) -> Result<Vec<u8>> {
    output(command, what)
}

fn output(command: &mut Command, what: &str) -> Result<Vec<u8>> {
    let output = command
        .stderr(Stdio::inherit())
        .output()
        .map_err(|_| format!("cannot run docker to {what}"))?;
    if !output.status.success() {
        return Err(format!("docker failed to {what}"));
    }
    Ok(output.stdout)
}

fn status(command: &mut Command, what: &str) -> Result<()> {
    let succeeded = command
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .map_err(|_| format!("cannot run docker to {what}"))?
        .success();
    succeeded
        .then_some(())
        .ok_or_else(|| format!("docker failed to {what}"))
}

/// The metadata bundle a Kubernetes sandbox names in `image.metadata`, from
/// a `docker image save` archive of one image: its root, and for each Linux
/// platform the root lists, that platform's manifest and config, each kept as
/// its exact bytes. Layers and attestations are left out, so the bundle stays small.
pub fn metadata_bundle(archive: &[u8]) -> Result<Vec<u8>> {
    let mut tar = tar::Archive::new(archive);
    let files = metadata_files(tar.entries().map_err(|_| "invalid image archive")?)?;
    Ok(bundle_from_files(files, None)?.1)
}

/// Read a named image's metadata from a saved OCI archive, seeking past layers.
/// Returns its root digest and the verified metadata bundle.
pub fn archived_image_metadata(archive: &Path, image: &str) -> Result<(String, Vec<u8>)> {
    let file = fs::File::open(archive).map_err(|_| "cannot open image archive")?;
    let mut tar = tar::Archive::new(file);
    let files = metadata_files(
        tar.entries_with_seek()
            .map_err(|_| "invalid image archive")?,
    )?;
    bundle_from_files(files, Some(image))
}

fn metadata_files<R: Read>(entries: tar::Entries<'_, R>) -> Result<BTreeMap<String, Vec<u8>>> {
    let mut files = BTreeMap::new();
    for entry in entries {
        let mut entry = entry.map_err(|_| "invalid image archive entry")?;
        let path = entry
            .path()
            .map_err(|_| "invalid image archive path")?
            .to_string_lossy()
            .into_owned();
        // Only small JSON documents are needed; skip layer contents.
        if path == "index.json" || (path.starts_with("blobs/sha256/") && entry.size() <= 1 << 20) {
            let mut bytes = Vec::new();
            entry
                .read_to_end(&mut bytes)
                .map_err(|_| "incomplete image archive entry")?;
            files.insert(path, bytes);
        }
    }
    Ok(files)
}

fn bundle_from_files(
    files: BTreeMap<String, Vec<u8>>,
    image: Option<&str>,
) -> Result<(String, Vec<u8>)> {
    use sha2::{Digest, Sha256};
    let blob = |digest: &str, what: &str| -> Result<String> {
        let hex = digest
            .strip_prefix("sha256:")
            .ok_or("image digest is not SHA-256")?;
        let bytes = files
            .get(&format!("blobs/sha256/{hex}"))
            .ok_or_else(|| format!("image archive lacks {what}"))?;
        if crate::hex(&Sha256::digest(bytes)) != hex {
            return Err("image metadata blob does not match its digest".into());
        }
        String::from_utf8(bytes.clone()).map_err(|_| "image metadata is not UTF-8".into())
    };
    let json = |raw: &str| -> Result<Value> {
        serde_json::from_str(raw).map_err(|_| "invalid image metadata".into())
    };
    let outer = json(&String::from_utf8_lossy(
        files
            .get("index.json")
            .ok_or("image archive lacks index.json")?,
    ))?;
    let entries = outer["manifests"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let matching: Vec<_> = entries
        .iter()
        .filter(|entry| {
            image.is_none_or(|name| entry["annotations"]["io.containerd.image.name"] == name)
        })
        .collect();
    let [entry] = matching.as_slice() else {
        return Err(match image {
            Some(name) => format!("image archive must hold exactly one entry for {name}"),
            None => "image archive must hold exactly one image".into(),
        });
    };
    let root = entry["digest"]
        .as_str()
        .ok_or("image archive entry has no digest")?
        .to_owned();
    let root_raw = blob(&root, "the image's root")?;
    let index = json(&root_raw)?;
    let mut blobs = BTreeMap::from([(root.clone(), root_raw)]);
    // An index names each Linux platform it lists; a manifest is its own platform.
    let platforms: Vec<(String, Option<String>)> = match index["manifests"].as_array() {
        Some(children) => children
            .iter()
            .filter(|child| child["platform"]["os"] == "linux")
            .map(|child| {
                let digest = child["digest"]
                    .as_str()
                    .ok_or("image manifest has no digest")?;
                let architecture = child["platform"]["architecture"]
                    .as_str()
                    .unwrap_or_default();
                Ok((digest.to_owned(), Some(architecture.to_owned())))
            })
            .collect::<Result<_>>()?,
        None => vec![(root.clone(), None)],
    };
    if platforms.is_empty() {
        return Err("image lists no Linux platform".into());
    }
    for (manifest, architecture) in platforms {
        if manifest != root {
            let what = format!(
                "the linux/{} manifest; export a multi-platform image from its registry",
                architecture.as_deref().unwrap_or_default()
            );
            blobs.insert(manifest.clone(), blob(&manifest, &what)?);
        }
        let config = json(&blobs[&manifest])?["config"]["digest"]
            .as_str()
            .ok_or("image manifest has no config")?
            .to_owned();
        let config_raw = blob(&config, "a manifest's config")?;
        let configuration = json(&config_raw)?;
        if configuration["os"] != "linux"
            || architecture
                .is_some_and(|architecture| configuration["architecture"] != architecture.as_str())
        {
            return Err("image manifest config does not match its platform".into());
        }
        blobs.insert(config, config_raw);
    }
    let bundle = serde_json::to_vec(&serde_json::json!({"schema_version": 2, "blobs": blobs}))
        .map_err(|_| "cannot encode the image metadata bundle")?;
    Ok((root, bundle))
}

const MANIFEST_TYPES: &str = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";

/// The bundle `export_metadata` writes, read from a registry instead of a local
/// archive: the root at `reference` (`HOST/REPOSITORY@sha256:...`) and, for each
/// Linux platform it lists, that platform's manifest and config. Every document
/// is checked against its digest. `credentials` answer the registry's token
/// challenge; without them the registry must allow anonymous pulls.
pub async fn registry_metadata(
    reference: &str,
    credentials: Option<(String, String)>,
) -> Result<Vec<u8>> {
    metadata_from_registry(reference, None, credentials).await
}

/// [`registry_metadata`] of an index the registry doesn't hold yet, such as
/// the one `docker buildx imagetools create --dry-run` prints: `root` is its
/// exact bytes, which must match `reference`'s digest, and the registry holds
/// each platform it lists. The bundle is the one `registry_metadata` returns
/// once the index is pushed.
pub async fn unpushed_registry_metadata(
    reference: &str,
    root: &[u8],
    credentials: Option<(String, String)>,
) -> Result<Vec<u8>> {
    metadata_from_registry(reference, Some(root), credentials).await
}

fn registry(reference: &str, credentials: Option<(String, String)>) -> Result<(Registry, &str)> {
    let (name, root) = reference
        .rsplit_once('@')
        .ok_or("a registry reference must pin a digest")?;
    let (host, repository) = name
        .split_once('/')
        .ok_or("a registry reference names its registry host")?;
    // A tag beside the digest doesn't select anything.
    let repository = match repository.rsplit_once(':') {
        Some((repository, tag)) if !tag.contains('/') => repository,
        _ => repository,
    };
    let loopback = host.starts_with("127.0.0.1") || host.starts_with("localhost");
    let registry = Registry {
        http: reqwest::Client::builder()
            .https_only(!loopback)
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .map_err(|_| "cannot create the registry client")?,
        base: format!(
            "{}://{host}/v2/{repository}",
            if loopback { "http" } else { "https" }
        ),
        credentials,
        token: tokio::sync::Mutex::new(None),
    };
    Ok((registry, root))
}

/// Fetch the Helm archive for the gateway contract tests. The pin identifies
/// the manifest, which in turn pins the chart bytes that Helm renders.
pub async fn gateway_chart(reference: &str) -> Result<Vec<u8>> {
    let reference = reference
        .strip_prefix("oci://")
        .ok_or("expected an OCI chart reference")?;
    let (registry, root) = registry(reference, None)?;
    let manifest = registry.fetch_with_retries("manifests", root, 2).await?;
    let manifest: Value =
        serde_json::from_slice(&manifest).map_err(|_| "invalid gateway chart manifest")?;
    let mut charts = manifest["layers"]
        .as_array()
        .ok_or("missing chart layers")?
        .iter()
        .filter(|layer| {
            layer["mediaType"] == "application/vnd.cncf.helm.chart.content.v1.tar+gzip"
        });
    let layer = charts.next().ok_or("missing Helm chart layer")?;
    if charts.next().is_some() {
        return Err("multiple Helm chart layers".into());
    }
    let digest = layer["digest"]
        .as_str()
        .ok_or("missing Helm chart digest")?;
    registry.fetch_with_retries("blobs", digest, 2).await
}

async fn metadata_from_registry(
    reference: &str,
    unpushed: Option<&[u8]>,
    credentials: Option<(String, String)>,
) -> Result<Vec<u8>> {
    let (registry, root) = registry(reference, credentials)?;
    let mut files = BTreeMap::new();
    let mut add = |digest: &str, bytes: Vec<u8>| {
        files.insert(
            format!("blobs/sha256/{}", digest.trim_start_matches("sha256:")),
            bytes,
        );
    };
    let config_of = |raw: &[u8]| -> Result<String> {
        let value: Value =
            serde_json::from_slice(raw).map_err(|_| "invalid image manifest".to_owned())?;
        Ok(value["config"]["digest"]
            .as_str()
            .ok_or("image manifest has no config")?
            .to_owned())
    };
    let root_raw = match unpushed {
        Some(raw) => {
            use sha2::{Digest, Sha256};
            if format!("sha256:{}", crate::hex(&Sha256::digest(raw))) != root {
                return Err("the image index does not match its digest".into());
            }
            raw.to_vec()
        }
        None => registry.fetch("manifests", root).await?,
    };
    let index: Value =
        serde_json::from_slice(&root_raw).map_err(|_| "invalid image index".to_owned())?;
    let manifests: Vec<(String, Vec<u8>)> = match index["manifests"].as_array() {
        Some(children) => {
            let mut manifests = Vec::new();
            for child in children
                .iter()
                .filter(|child| child["platform"]["os"] == "linux")
            {
                let digest = child["digest"]
                    .as_str()
                    .ok_or("image manifest has no digest")?;
                manifests.push((
                    digest.to_owned(),
                    registry.fetch("manifests", digest).await?,
                ));
            }
            manifests
        }
        None => vec![(root.to_owned(), root_raw.clone())],
    };
    add(root, root_raw);
    for (digest, raw) in manifests {
        let config = config_of(&raw)?;
        add(&digest, raw);
        add(&config, registry.fetch("blobs", &config).await?);
    }
    files.insert(
        "index.json".into(),
        serde_json::to_vec(&serde_json::json!({"manifests": [{"digest": root}]}))
            .map_err(|_| "cannot encode the image index")?,
    );
    Ok(bundle_from_files(files, None)?.1)
}

struct Registry {
    http: reqwest::Client,
    base: String,
    credentials: Option<(String, String)>,
    token: tokio::sync::Mutex<Option<String>>,
}

impl Registry {
    /// One manifest or blob by digest, at most 1 MiB, checked against the digest.
    async fn fetch(&self, kind: &str, digest: &str) -> Result<Vec<u8>> {
        self.fetch_with_retries(kind, digest, 0).await
    }

    async fn fetch_with_retries(
        &self,
        kind: &str,
        digest: &str,
        mut retries: u8,
    ) -> Result<Vec<u8>> {
        use sha2::{Digest, Sha256};
        let hex = digest
            .strip_prefix("sha256:")
            .filter(|hex| hex.len() == 64 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .ok_or("image digest is not SHA-256")?;
        let url = format!("{}/{kind}/{digest}", self.base);
        let mut challenged = false;
        let bytes = loop {
            // Retry interrupted transfers only. A registry refusal or a
            // digest mismatch is final, even for the gateway chart.
            let transfer = match self.request(&url).await {
                Ok(response)
                    if !challenged && response.status() == reqwest::StatusCode::UNAUTHORIZED =>
                {
                    let challenge = response
                        .headers()
                        .get(reqwest::header::WWW_AUTHENTICATE)
                        .and_then(|value| value.to_str().ok())
                        .ok_or("the registry refused the request without a token challenge")?;
                    *self.token.lock().await = Some(self.authenticate(challenge).await?);
                    challenged = true;
                    continue;
                }
                Ok(response) => {
                    let status = response.status();
                    response
                        .error_for_status()
                        .map_err(|_| format!("cannot fetch {kind} {digest}: {status}"))?
                        .bytes()
                        .await
                        .map_err(|_| format!("cannot read {kind} {digest}"))
                }
                Err(error) => Err(error),
            };
            match transfer {
                Ok(bytes) => break bytes,
                Err(error) if retries == 0 => return Err(error),
                Err(error) => {
                    eprintln!("{error}, retrying");
                    retries -= 1;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            }
        };
        if bytes.len() > 1 << 20 {
            return Err(format!("{kind} {digest} exceeds 1 MiB"));
        }
        if crate::hex(&Sha256::digest(&bytes)) != hex {
            return Err("image metadata blob does not match its digest".into());
        }
        Ok(bytes.to_vec())
    }

    async fn request(&self, url: &str) -> Result<reqwest::Response> {
        let mut request = self
            .http
            .get(url)
            .header(reqwest::header::ACCEPT, MANIFEST_TYPES);
        if let Some(token) = self.token.lock().await.as_deref() {
            request = request.bearer_auth(token);
        }
        request
            .send()
            .await
            .map_err(|_| "cannot reach the registry".to_owned())
    }

    /// Answer a `Bearer realm=...,service=...,scope=...` challenge with a token.
    async fn authenticate(&self, challenge: &str) -> Result<String> {
        let parameters: BTreeMap<&str, &str> = challenge
            .strip_prefix("Bearer ")
            .ok_or("the registry asks for an unsupported authentication scheme")?
            .split(',')
            .filter_map(|part| part.trim().split_once('='))
            .map(|(key, value)| (key, value.trim_matches('"')))
            .collect();
        let realm = parameters
            .get("realm")
            .ok_or("the registry's token challenge names no realm")?;
        let query: Vec<(&str, &str)> = ["service", "scope"]
            .into_iter()
            .filter_map(|key| parameters.get(key).map(|value| (key, *value)))
            .collect();
        let url = reqwest::Url::parse_with_params(realm, &query)
            .map_err(|_| "the registry's token realm is not a URL")?;
        let mut request = self.http.get(url);
        if let Some((username, password)) = &self.credentials {
            request = request.basic_auth(username, Some(password));
        }
        let bytes = request
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|_| "the registry refused a token".to_owned())?
            .bytes()
            .await
            .map_err(|_| "the registry returned no token".to_owned())?;
        let body: Value = serde_json::from_slice(&bytes)
            .map_err(|_| "the registry returned an invalid token".to_owned())?;
        body["token"]
            .as_str()
            .or(body["access_token"].as_str())
            .map(str::to_owned)
            .ok_or_else(|| "the registry returned no token".into())
    }
}

/// Save `image` from the local Docker engine and write its metadata bundle
/// to `output`, a new file. Returns the image's digest reference.
pub fn export_metadata(image: &str, output: &Path) -> Result<()> {
    let archive = output_of(docker().args(["image", "save", image]), "save the image")?;
    write_bundle(&metadata_bundle(&archive)?, output)
}

/// Write a metadata bundle to `output`, which must be a new file.
pub fn write_bundle(bundle: &[u8], output: &Path) -> Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(output)
        .map_err(|_| {
            "cannot create the metadata bundle; the output must be a new file".to_owned()
        })?;
    std::io::Write::write_all(&mut file, bundle)
        .map_err(|_| "cannot write the metadata bundle".to_owned())?;
    Ok(())
}

/// Where each image's pinned remote sources go: one directory for each image
/// directory under `image/`, which Bake passes to that image's build as its
/// `sources` context.
pub const SOURCES: &str = ".build/image-sources";

/// The remote files that image builds copy, by image directory and file name,
/// as `versions.json` pins them under `imageSources`.
pub type SourcePins = BTreeMap<String, BTreeMap<String, crate::download::Artifact>>;

/// Read the image sources that ROOT's `versions.json` pins.
pub fn source_pins(root: &Path) -> Result<SourcePins> {
    #[derive(serde::Deserialize)]
    struct Pins {
        #[serde(rename = "imageSources")]
        image_sources: SourcePins,
    }
    let pins = fs::read(root.join("versions.json")).map_err(|_| "cannot read versions.json")?;
    let pins: Pins = serde_json::from_slice(&pins)
        .map_err(|error| format!("versions.json pins no valid imageSources: {error}"))?;
    Ok(pins.image_sources)
}

/// Download each pinned image source, or take it from earlier verified
/// downloads, and place it in [`SOURCES`] for Bake. Files that no pin names
/// are removed, so a build can't copy a stale source.
pub async fn fetch_sources(root: &Path) -> Result<()> {
    let plain = |name: &str| {
        let simple = !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\']);
        simple
            .then_some(())
            .ok_or_else(|| format!("imageSources names {name:?}, which is not a plain file name"))
    };
    for (image, files) in source_pins(root)? {
        plain(&image)?;
        let directory = root.join(SOURCES).join(&image);
        let failed = |error: std::io::Error| format!("cannot place {image}'s sources: {error}");
        fs::create_dir_all(&directory).map_err(failed)?;
        for entry in fs::read_dir(&directory).map_err(failed)? {
            let entry = entry.map_err(failed)?;
            if !files.contains_key(&*entry.file_name().to_string_lossy()) {
                fs::remove_file(entry.path()).map_err(failed)?;
            }
        }
        for (name, artifact) in &files {
            plain(name)?;
            let bytes = crate::download::download(artifact)
                .await
                .map_err(|error| format!("{image}/{name}: {error}"))?;
            place(&directory, name, &bytes).map_err(failed)?;
        }
    }
    Ok(())
}

/// Write `bytes` to DIRECTORY/NAME whole, or not at all. The file gets the
/// mode, 0600, and time, the Unix epoch, that BuildKit gave a file it
/// downloaded from a URL whose response had no Last-Modified, such as GitHub's
/// source archives, so the layers that retain them don't change.
fn place(directory: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    let mut temporary = tempfile::NamedTempFile::new_in(directory)?;
    std::io::Write::write_all(&mut temporary, bytes)?;
    temporary
        .as_file()
        .set_modified(std::time::SystemTime::UNIX_EPOCH)?;
    temporary.persist(directory.join(name))?;
    Ok(())
}

/// Bake targets for `selection`, each with the tags it should publish locally.
pub fn plan(
    root: &Path,
    platform: &str,
    selection: &[String],
) -> Result<Vec<(String, Vec<String>)>> {
    if !PLATFORMS.contains(&platform) {
        return Err(format!("choose --platform {}", PLATFORMS.join(" or ")));
    }
    let printed = output(
        docker()
            .current_dir(root)
            .env("AGENT_PLATFORM", platform)
            .args(["buildx", "bake", "--print"])
            .args(selection),
        "plan the image build",
    )?;
    let plan: Value = serde_json::from_slice(&printed).map_err(|_| "unreadable bake plan")?;
    let targets = plan["target"]
        .as_object()
        .ok_or("bake plan has no targets")?;
    targets
        .iter()
        .map(|(name, target)| {
            let tags: Vec<String> = target["tags"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|tag| tag.as_str().map(str::to_owned))
                .collect();
            if tags.is_empty() {
                return Err(format!("{name} is not a tagged agent image"));
            }
            Ok((name.clone(), tags))
        })
        .collect()
}

/// The label that publishes the image's catalog: its installed adapters with
/// their descriptors, and its runtime.
pub fn labels(name: &str, catalog: Value) -> Result<Vec<(String, String)>> {
    let compact = |value: &Value| {
        serde_json::to_string(value).map_err(|_| "unserializable metadata".to_owned())
    };
    // Only the reference image publishes the reference adapter, and it
    // publishes nothing else, so neither can pass for the other.
    let adapters: Vec<&str> = catalog["adapters"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|adapter| adapter["descriptor"]["adapter_id"].as_str().unwrap_or(""))
        .collect();
    if name == "dummy" {
        if adapters != [REFERENCE_ADAPTER] {
            return Err(format!(
                "the reference image must list only {REFERENCE_ADAPTER}"
            ));
        }
    } else if adapters.contains(&REFERENCE_ADAPTER) {
        return Err(format!(
            "{name} lists {REFERENCE_ADAPTER}, which only the reference image may publish"
        ));
    }
    Ok(vec![(CATALOG_LABEL.to_owned(), compact(&catalog)?)])
}

/// A GitHub Actions cache that keeps BuildKit's layers between workflow runs.
/// Buildx reads the cache service's address and token from the Actions
/// runtime variables, and builds without the cache when they are unset.
pub struct GhaCache {
    /// Each target keeps its layers under `SCOPE-TARGET-ARCH`, so builds of
    /// other targets and platforms don't replace them.
    pub scope: String,
    /// Also save the layers the build used, not only import them.
    pub save: bool,
}

/// Build each target labeled with the catalog it installs. Bake exports the
/// target's `catalog` stage, then builds its `labeled` stage with that catalog,
/// which the build checks against the installed one; both reuse the harness
/// stage's cache, so the image Bake builds is the image we use. With `cache`,
/// both import the target's layers from it, and the labeled build, which runs
/// every stage the image needs, saves them when asked.
pub fn build(
    root: &Path,
    platform: &str,
    selection: &[String],
    cache: Option<&GhaCache>,
) -> Result<()> {
    let arch = platform.trim_start_matches("linux/");
    for (name, _) in plan(root, platform, selection)? {
        let entry = cache.map(|cache| format!("type=gha,scope={}-{name}-{arch}", cache.scope));
        let import: Vec<String> = entry
            .iter()
            .flat_map(|entry| ["--set".into(), format!("{name}.cache-from={entry}")])
            .collect();
        let bake = || {
            let mut command = docker();
            command
                .current_dir(root)
                .env("AGENT_PLATFORM", platform)
                .args(["buildx", "bake", &name]);
            command
        };
        // Bake writes local output only below the directory it runs in.
        let output = format!(".build/catalog/{name}");
        let exported = root.join(&output);
        let _ = fs::remove_dir_all(&exported);
        fs::create_dir_all(&exported).map_err(|_| "cannot create the catalog directory")?;
        status(
            bake()
                .arg("--set")
                .arg(format!("{name}.target=catalog"))
                .arg("--set")
                .arg(format!("{name}.output=type=local,dest={output}"))
                .args(&import),
            &format!("catalog {name}"),
        )?;
        let catalog = fs::read(exported.join("catalog.json"))
            .map_err(|_| format!("{name} exported no catalog"))?;
        let catalog: Value =
            serde_json::from_slice(&catalog).map_err(|_| "the exported catalog is not JSON")?;
        let [(_, label)] = <[_; 1]>::try_from(labels(&name, catalog)?)
            .map_err(|_| "an image carries exactly one catalog label")?;
        let mut labeled = bake();
        labeled
            .args(["--load", "--set"])
            .arg(format!("{name}.target=labeled"))
            .arg("--set")
            .arg(format!("{name}.args.CATALOG={label}"))
            .args(&import);
        if let (Some(entry), Some(GhaCache { save: true, .. })) = (&entry, cache) {
            // mode=max keeps the builder stages, such as the Fabric runtime's
            // Rust build, which take most of the time. A cache service failure
            // leaves the image built.
            labeled.arg("--set").arg(format!(
                "{name}.cache-to={entry},mode=max,ignore-error=true"
            ));
        }
        status(&mut labeled, &format!("build {name}"))?;
    }
    Ok(())
}

/// Facts about an image's assembly, gathered by its own shell: the files its
/// provenance and runtime declare, the hashes of its retained sources, its user,
/// the owners and modes under `/sandbox` and of the `TMPDIR` its runtime
/// declares, any installer or toolchain left, and what Hermes's own interfaces
/// need in a Hermes image.
const ASSEMBLY_FACTS: &str = r#"
echo '=== provenance'; cat /opt/nemoclaw/provenance.json; echo
echo '=== runtime'; cat /opt/nemoclaw/runtime.json; echo
echo '=== hashes'; cd /opt/nemoclaw/source && sha256sum fabric.tar.gz requirements.txt
find local -type f -exec sha256sum {} +
echo '=== copies'
for file in /opt/nemoclaw/*.py; do
  if cmp -s "$file" "local/${file##*/}"; then echo "same ${file##*/}"; else echo "differs ${file##*/}"; fi
done
echo '=== identity'; echo "$(id -u) $(id -g)"
echo '=== sandbox'; find /sandbox -exec stat -c '%u %a %F %n' {} +
echo '=== temporary'
temporary=$(/opt/fabric/bin/python -c 'import json; print(json.load(open("/opt/nemoclaw/runtime.json")).get("environment", {}).get("TMPDIR", ""))' 2>/dev/null)
[ -n "$temporary" ] && stat -c '%u %a %F %n' "$temporary" 2>/dev/null
echo '=== installers'; ls -d /opt/fabric/bin/pip* /opt/fabric/lib/python*/site-packages/pip 2>/dev/null || true
echo '=== toolchains'; for tool in rustc cargo uv gcc; do command -v "$tool" || true; done
echo '=== interactive tools'
for tool in git curl gh rg fdfind; do command -v "$tool" || true; done
echo '=== control'
if [ -x /opt/fabric/bin/fabric-agent-ctl ]; then echo executable; else echo missing; fi
echo '=== hermes interfaces'
if [ -d /opt/hermes ]; then
  /opt/fabric/bin/python -c 'import aiohttp' 2>/dev/null && echo aiohttp
  [ -f "${HERMES_WEB_DIST:-}/index.html" ] && echo dashboard
  [ -f /opt/hermes/hermes_cli/tui_dist/entry.js ] && [ -x "${HERMES_NODE:-}" ] && echo tui
fi
true
"#;

/// Check an image's assembly facts against what NemoClaw promises about the
/// images it builds, returning each problem found.
pub fn check_assembly(facts: &str) -> Vec<String> {
    let mut sections: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let mut current = None;
    for line in facts.lines() {
        if let Some(name) = line.strip_prefix("=== ") {
            current = Some(name);
            sections.entry(name).or_default();
        } else if let Some(name) = current
            && !line.trim().is_empty()
        {
            sections.entry(name).or_default().push(line);
        }
    }
    let section = |name: &str| sections.get(name).cloned().unwrap_or_default();
    let document = |name: &str| -> Value {
        serde_json::from_str(&section(name).join("\n")).unwrap_or(Value::Null)
    };
    let mut problems = Vec::new();
    let (provenance, runtime) = (document("provenance"), document("runtime"));
    if provenance.is_null() || runtime.is_null() {
        problems.push("the image's provenance or runtime declaration is unreadable".into());
        return problems;
    }
    if section("control") != ["executable"] {
        problems.push("/opt/fabric/bin/fabric-agent-ctl is not executable".into());
    }
    if !section("installers").is_empty() {
        problems.push(format!(
            "the image carries a package installer: {}",
            section("installers").join(", ")
        ));
    }
    if let Some(harness @ ("openclaw" | "hermes" | "pi" | "opencode")) =
        provenance["harness"].as_str()
    {
        // Network presets grant access by executable path, not by command name.
        let tools = section("interactive tools");
        for path in [
            "/usr/bin/git",
            "/usr/bin/curl",
            "/usr/bin/gh",
            "/usr/bin/rg",
        ] {
            if !tools.contains(&path) {
                problems.push(format!("the {harness} image does not resolve {path}"));
            }
        }
        if harness == "pi" && !tools.contains(&"/usr/bin/fdfind") {
            problems.push("the Pi image lacks /usr/bin/fdfind for offline file search".into());
        }
    }
    // Hermes serves its API server with aiohttp, its dashboard from the built web
    // assets HERMES_WEB_DIST names, and its browser chat by running the built TUI
    // bundle with the Node.js HERMES_NODE names; otherwise it builds or installs
    // them at startup, which a read-only, offline sandbox refuses.
    if provenance["harness"] == "hermes" {
        let interfaces = section("hermes interfaces");
        for (fact, problem) in [
            (
                "aiohttp",
                "the Hermes image lacks aiohttp for Hermes's API server",
            ),
            (
                "dashboard",
                "the Hermes image lacks Hermes's built dashboard at HERMES_WEB_DIST",
            ),
            (
                "tui",
                "the Hermes image lacks Hermes's built TUI bundle or Node.js at HERMES_NODE",
            ),
        ] {
            if !interfaces.contains(&fact) {
                problems.push(problem.into());
            }
        }
    }
    if !section("toolchains").is_empty() {
        problems.push(format!(
            "the image carries a build toolchain: {}",
            section("toolchains").join(", ")
        ));
    }
    // OpenShell's Kubernetes driver runs sandboxes as 10001:10001, and Docker
    // and Podman use the image's own user, so one ID fits all three.
    if section("identity") != ["10001 10001"] {
        problems.push(format!(
            "the image runs as {}, not 10001:10001",
            section("identity").join(" ")
        ));
    }
    // The retained sources are the ones the image's provenance names.
    let hashes: BTreeMap<&str, &str> = section("hashes")
        .iter()
        .filter_map(|line| line.split_once("  ").map(|(hash, name)| (name, hash)))
        .collect();
    let mut expected = vec![
        (
            "fabric.tar.gz".to_owned(),
            provenance["source_sha256"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        ),
        (
            "requirements.txt".to_owned(),
            provenance["requirements_sha256"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        ),
    ];
    for (name, hash) in provenance["local_sources"]
        .as_object()
        .into_iter()
        .flatten()
    {
        expected.push((
            format!("local/{name}"),
            hash.as_str().unwrap_or_default().to_owned(),
        ));
    }
    for (name, hash) in expected {
        if hashes.get(name.as_str()) != Some(&hash.as_str()) || hash.is_empty() {
            problems.push(format!(
                "the retained source {name} doesn't match the image's provenance"
            ));
        }
    }
    for line in section("copies") {
        if let Some(name) = line.strip_prefix("differs ") {
            problems.push(format!(
                "/opt/nemoclaw/{name} differs from its retained source"
            ));
        }
    }
    // Each line is `stat -c '%u %a %F %n'`: owner, octal mode, type, and path.
    let entries_of = |name: &str| {
        section(name)
            .into_iter()
            .filter_map(|line| {
                let mut parts = line.splitn(3, ' ');
                let owner = parts.next()?;
                let mode = u32::from_str_radix(parts.next()?, 8).ok()?;
                let rest = parts.next()?;
                let directory = rest.starts_with("directory ");
                let path = rest.split_once(" /").map(|(_, path)| path)?;
                Some((owner, mode, directory, path))
            })
            .collect::<Vec<_>>()
    };
    // OpenShell seeds a Kubernetes workspace by copying the image's /sandbox, as
    // the namespace's own UID on OpenShift. Everything in /sandbox must be
    // readable by others.
    let entries = entries_of("sandbox");
    let owned_directory = |wanted: &str| {
        entries.iter().any(|(owner, _, directory, path)| {
            format!("/{path}") == wanted && *directory && *owner == "10001"
        })
    };
    if !owned_directory("/sandbox") {
        problems.push("/sandbox is not a directory owned by 10001".into());
    }
    // Kubernetes can mount a world-writable /sandbox without sticky protection;
    // OpenClaw refuses temporary files beneath that ancestor. Keep TMPDIR outside
    // the workspace, writable by arbitrary OpenShift UIDs, with the sticky bit
    // protecting each user's files.
    let temporary = runtime["environment"]["TMPDIR"]
        .as_str()
        .unwrap_or_default();
    let outside = temporary != "/sandbox" && !temporary.starts_with("/sandbox/");
    let protected = entries_of("temporary")
        .iter()
        .any(|(owner, mode, directory, path)| {
            format!("/{path}") == temporary && *directory && *owner == "0" && *mode == 0o1777
        });
    if !outside || !protected {
        problems.push(format!(
            "TMPDIR {temporary} is not a root-owned directory with mode 1777 outside /sandbox"
        ));
    }
    for (_, mode, directory, path) in &entries {
        let needed = if *directory { 0o005 } else { 0o004 };
        if mode & needed != needed {
            problems.push(format!("/{path} is not readable by another user"));
        }
    }
    problems
}

/// Run the assembly facts script in `image`, offline, as its own user.
fn assembly(image: &str) -> Result<()> {
    let facts = output_of(
        docker().args([
            "run",
            "--rm",
            "--runtime=runc",
            "--network=none",
            "--entrypoint",
            "/bin/sh",
            image,
            "-c",
            ASSEMBLY_FACTS,
        ]),
        "gather the image's assembly facts",
    )?;
    let problems = check_assembly(&String::from_utf8_lossy(&facts));
    if problems.is_empty() {
        Ok(())
    } else {
        Err(problems.join("; "))
    }
}

const AGENT_CTL: &str = "/opt/fabric/bin/fabric-agent-ctl";

/// The container the reference runtime serves from, as an OpenShell sandbox
/// runs it: offline, read-only, with only its sandbox storage writable.
pub fn lifecycle_arguments(name: &str, id: &str) -> Vec<String> {
    [
        "run",
        "--detach",
        "--name",
        name,
        "--runtime=runc",
        "--network=none",
        "--read-only",
        "--tmpfs",
        "/sandbox:rw,uid=10001,gid=10001,mode=0700",
        "--tmpfs",
        "/tmp:rw,mode=1777",
        "-e",
        "HOME=/sandbox",
        "--workdir",
        "/sandbox",
        "--entrypoint",
        AGENT_CTL,
        id,
        "serve",
    ]
    .map(String::from)
    .to_vec()
}

/// Start, invoke, and stop one runtime with NemoClaw's test adapter, through
/// `fabric-agent-ctl serve` in the reference image. Fabric's runtime and its
/// adapters are Fabric's to test.
fn lifecycle(name: &str, id: &str) -> Result<()> {
    let deadline = std::time::Instant::now() + QUALIFY_TIMEOUT;
    output(
        docker().args(lifecycle_arguments(name, id)),
        "start the reference runtime",
    )?;
    while !docker()
        .args(["exec", name, "test", "-S", "/sandbox/fabric.sock"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
    {
        if std::time::Instant::now() >= deadline {
            return Err("fabric-agent-ctl serve did not create its socket".into());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    let call = |operation: &str, flags: &[&str], input: Option<Value>| -> Result<Value> {
        if std::time::Instant::now() >= deadline {
            return Err("the reference runtime contract timed out".into());
        }
        let mut child = docker()
            .args([
                "exec", "-i", name, AGENT_CTL, operation, "--agent", "contract",
            ])
            .args(flags)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "cannot run docker exec")?;
        if let Some(mut stdin) = child.stdin.take()
            && let Some(input) = input
        {
            std::io::Write::write_all(&mut stdin, input.to_string().as_bytes())
                .map_err(|_| "cannot write to fabric-agent-ctl")?;
        }
        let done = child
            .wait_with_output()
            .map_err(|_| "cannot read fabric-agent-ctl")?;
        let result: Value = serde_json::from_slice(&done.stdout)
            .map_err(|_| format!("fabric-agent-ctl {operation} wrote no result"))?;
        let succeeded = result["status"] == "succeeded";
        if result["operation"] != operation || done.status.success() != succeeded {
            return Err(format!(
                "fabric-agent-ctl {operation} reported an inconsistent result"
            ));
        }
        if !succeeded {
            return Err(format!(
                "fabric-agent-ctl {operation} failed: {}",
                result["error"]
            ));
        }
        Ok(result)
    };
    let config = serde_json::json!({
        "schema_version": "fabric.agent/v1alpha1",
        "metadata": {"name": "contract"},
        "harness": {"adapter_id": "org.nemoclaw.dummy"},
    });
    let started = call("start", &["--config", "-"], Some(config))?;
    let runtime = started["result"]["runtime_id"]
        .as_str()
        .ok_or("fabric-agent-ctl start returned no runtime")?
        .to_owned();
    let invoked = call(
        "invoke",
        &["--runtime-id", &runtime, "--input", "-"],
        Some(serde_json::json!({"message": "hello"})),
    )?;
    if invoked["result"]["status"] != "succeeded"
        || invoked["result"]["output"] != serde_json::json!({"message": "hello"})
    {
        return Err("the reference runtime didn't echo its input".into());
    }
    call("stop", &["--runtime-id", &runtime], None)?;
    Ok(())
}

/// Check an agent image NemoClaw built: its runtime command and assembly, and
/// for the reference image, one runtime's lifecycle.
pub fn qualify(image: &str) -> Result<()> {
    let inspected = output(
        docker().args(["image", "inspect", image]),
        "inspect the image",
    )?;
    let inspected: Value =
        serde_json::from_slice(&inspected).map_err(|_| "unreadable image inspection")?;
    let labels = &inspected[0]["Config"]["Labels"];
    let catalog: Value = labels[CATALOG_LABEL]
        .as_str()
        .and_then(|label| serde_json::from_str(label).ok())
        .ok_or_else(|| {
            format!("{image} has no {CATALOG_LABEL} label; build it with cargo images build")
        })?;
    // OpenShell launches the runtime command, Fabric's own sandbox bridge.
    if catalog["runtime"]["command"] != serde_json::json!([AGENT_CTL]) {
        return Err(format!("{image}: its runtime command is not {AGENT_CTL}"));
    }
    let id = inspected[0]["Id"].as_str().ok_or("image has no ID")?;
    assembly(id).map_err(|error| format!("{image}: {error}"))?;
    if labels[REFERENCE_LABEL].as_str().is_none() {
        return Ok(());
    }
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| "cannot name the qualification container")?;
    let name = format!("nemoclaw-contract-{}", crate::hex(&nonce));
    let outcome = lifecycle(&name, id);
    // Only this invocation's container is removed, including after a failure.
    let _ = docker()
        .args(["rm", "--force", &name])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    outcome.map_err(|error| format!("{image}: {error}"))
}
