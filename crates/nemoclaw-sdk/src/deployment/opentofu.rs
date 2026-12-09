// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! OpenTofu configuration, execution, saved plans, and credential environments.

use super::{Deployment, plan::Plan};
use crate::{
    CancellationToken, Error, Secrets,
    bundle::Bundle,
    config::{ComputeDriver, Document},
    state::{Store, atomic_write, save_json},
};
use base64::Engine as _;
use serde_json::Value;
use sha2::Digest as _;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Component, Path},
};

impl Deployment {
    pub(super) async fn initialize(
        &self,
        bundle: &Bundle,
        store: &Store,
        graph: &Value,
        cancel: &CancellationToken,
    ) -> Result<(), Error> {
        self.prepare(bundle, store, graph)?;
        if providers_initialized(bundle, store, graph) {
            return Ok(());
        }
        // Init installs exactly this bundle's providers. OpenTofu keeps a
        // provider version that it installed or locked before, even when this
        // bundle's copy has other bytes, such as after signing. When the
        // existing lock file and installed providers do not match this
        // verified bundle's exact digests, wipe both and reinstall cleanly.
        for removed in [
            fs::remove_dir_all(store.directory.join(".terraform/providers")),
            fs::remove_file(store.directory.join(".terraform.lock.hcl")),
        ] {
            match removed {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                    return Err(Error::State("cannot remove the installed providers"));
                }
                _ => {}
            }
        }
        self.timed(
            "tofu.init",
            crate::process::run(
                &store.directory,
                &bundle.tofu(),
                &["init", "-upgrade", "-input=false", "-no-color"],
                &crate::state::schema_environment(&store.directory),
                cancel,
            ),
        )
        .await?;
        Ok(())
    }
    pub(super) fn prepare(
        &self,
        bundle: &Bundle,
        store: &Store,
        graph: &Value,
    ) -> Result<(), Error> {
        for entry in fs::read_dir(&store.directory)
            .map_err(|_| Error::State("cannot inspect state directory"))?
        {
            let entry = entry.map_err(|_| Error::State("cannot inspect state directory"))?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name != "main.tf.json"
                && [".tf", ".tf.json", ".tofu", ".tofu.json"]
                    .iter()
                    .any(|suffix| name.ends_with(suffix))
            {
                return Err(Error::Conflict(
                    "unexpected OpenTofu configuration in state directory",
                ));
            }
        }
        save_json(&store.directory.join("main.tf.json"), graph)?;
        let mirror = bundle
            .directory
            .join("providers")
            .to_string_lossy()
            .replace('\\', "/");
        let quoted = serde_json::to_string(&mirror).expect("string path");
        atomic_write(
            &store.directory.join("providers.tfrc"),
            format!("provider_installation {{\n filesystem_mirror {{ path = {quoted} }}\n}}\n")
                .as_bytes(),
        )
        .map_err(Into::into)
    }
    pub(super) async fn tofu(
        &self,
        bundle: &Bundle,
        store: &Store,
        document: &Document,
        args: &[&str],
        cancel: &CancellationToken,
    ) -> Result<Vec<u8>, Error> {
        let operation = match args.first().copied() {
            Some("init") => "tofu.init",
            Some("plan") => "tofu.plan",
            Some("show") => "tofu.show",
            Some("apply") => "tofu.apply",
            _ => "tofu.command",
        };
        self.timed(operation, async {
            let env = if matches!(args.first(), Some(&"init" | &"show")) {
                crate::state::schema_environment(&store.directory)
            } else {
                self.provider_environment(document, &store.directory, false)?
            };
            if matches!(args.first(), Some(&"plan" | &"apply")) {
                let mut args = args.to_vec();
                args.insert(1, "-json");
                crate::process::run_with_progress(
                    &store.directory,
                    &bundle.tofu(),
                    &args,
                    &env,
                    cancel,
                    Some(&self.force_stop),
                    Some(self.progress.clone()),
                )
                .await
            } else {
                crate::process::run(&store.directory, &bundle.tofu(), args, &env, cancel).await
            }
        })
        .await
    }
    pub(super) async fn saved_plan(
        &self,
        bundle: &Bundle,
        store: &Store,
        document: &Document,
        name: &str,
        cancel: &CancellationToken,
    ) -> Result<Plan, Error> {
        let out = format!("-out={name}");
        let mut arguments = vec![
            "plan".to_owned(),
            "-input=false".into(),
            "-no-color".into(),
            out,
        ];
        let mut replaced = false;
        loop {
            let args: Vec<&str> = arguments.iter().map(String::as_str).collect();
            if let Err(error) = self.tofu(bundle, store, document, &args, cancel).await {
                return Err(match error {
                    Error::Execution { .. } => self
                        .stopped_gateway(bundle, store, document, cancel)
                        .await
                        .unwrap_or(error),
                    error => error,
                });
            }
            let bytes = self
                .tofu(bundle, store, document, &["show", "-json", name], cancel)
                .await?;
            let plan: Plan = serde_json::from_slice(&bytes)
                .map_err(|_| Error::State("invalid OpenTofu plan"))?;
            let sandboxes = super::plan::sandboxes_for_new_agents(&plan);
            // Plan once more at most: the replaced sandboxes are created anew.
            if replaced || sandboxes.is_empty() {
                return Ok(plan);
            }
            arguments.extend(
                sandboxes
                    .iter()
                    .map(|sandbox| format!("-replace={sandbox}")),
            );
            replaced = true;
        }
    }
    /// Why a plan failed, when the managed Docker or Podman gateway's
    /// container is stopped.
    ///
    /// OpenTofu refreshes the gateway's objects through the gateway, and it
    /// can't defer that refresh until apply starts the container
    /// (https://github.com/opentofu/opentofu/issues/4697), so such a plan fails
    /// with a transport error. Called only after a plan fails, a refresh of
    /// the gateway container alone tells a stopped container apart from other
    /// failures; any other observation keeps the original error.
    async fn stopped_gateway(
        &self,
        bundle: &Bundle,
        store: &Store,
        document: &Document,
        cancel: &CancellationToken,
    ) -> Option<Error> {
        let gateway = document.spec.gateway.as_managed()?;
        // The Docker provider refreshes a stopped container as must_run=false,
        // and NemoClaw's Podman gateway as running="false".
        let (address, attribute, stopped, client) = match gateway.compute_driver() {
            ComputeDriver::Docker => (
                "docker_container.managed_gateway_runtime",
                "must_run",
                Value::Bool(false),
                "docker --host",
            ),
            ComputeDriver::Podman => (
                "openshell_podman_gateway.runtime",
                "running",
                Value::from("false"),
                "podman --url",
            ),
            ComputeDriver::Kubernetes | ComputeDriver::OpenShift => return None,
        };
        let environment = self
            .provider_environment(document, &store.directory, false)
            .ok()?;
        let target = format!("-target={address}");
        let refreshed = crate::process::run(
            &store.directory,
            &bundle.tofu(),
            &[
                "plan",
                "-refresh-only",
                "-input=false",
                "-no-color",
                "-out=gateway.plan",
                &target,
            ],
            &environment,
            cancel,
        )
        .await;
        let shown = match refreshed {
            Ok(_) => crate::process::run(
                &store.directory,
                &bundle.tofu(),
                &["show", "-json", "gateway.plan"],
                &crate::state::schema_environment(&store.directory),
                cancel,
            )
            .await
            .ok(),
            Err(_) => None,
        };
        let _ = fs::remove_file(store.directory.join("gateway.plan"));
        let plan: Value = serde_json::from_slice(&shown?).ok()?;
        let values = &plan["prior_state"]["values"]["root_module"]["resources"]
            .as_array()?
            .iter()
            .find(|resource| resource["address"] == address)?["values"];
        if values[attribute] != stopped {
            return None;
        }
        let name = values["name"].as_str()?;
        Some(Error::GatewayStopped {
            name: name.into(),
            start: format!("{client} {} start {name}", gateway.engine()),
        })
    }
    pub(super) fn provider_environment(
        &self,
        document: &Document,
        directory: &Path,
        gateway_only: bool,
    ) -> Result<BTreeMap<String, String>, Error> {
        let mut environment = if gateway_only {
            gateway_environment(document, self.secrets.as_ref(), directory)?
        } else {
            command_environment(document, self.secrets.as_ref(), directory)?
        };
        // Providers keep backends' own messages about failed operations here,
        // in the deployment's private state, and diagnostics name the file.
        let diagnostics = std::path::absolute(&self.state_directory)
            .map_err(|_| Error::State("cannot resolve the deployment's state directory"))?
            .join("diagnostics");
        environment.insert(
            nemoclaw_backend::DIAGNOSTICS_ENV.into(),
            diagnostics.to_string_lossy().into_owned(),
        );
        if let Some(target) = document.spec.gateway.as_kubernetes() {
            let state = std::path::absolute(&self.state_directory)
                .map_err(|_| Error::State("cannot resolve Kubernetes state directory"))?
                .join("kubernetes");
            environment.insert(
                crate::kubernetes::STATE_ENV.into(),
                state.to_string_lossy().into_owned(),
            );
            match &target.kubeconfig {
                Some(reference) => {
                    let kubeconfig = crate::kubernetes::kubeconfig_path(
                        environment
                            .get(&reference.env)
                            .ok_or(Error::State("explicit Kubernetes credential is missing"))?,
                    )?
                    .to_string_lossy()
                    .into_owned();
                    environment.insert(reference.env.clone(), kubeconfig.clone());
                    environment.insert(
                        crate::kubernetes::gateway::KUBECONFIG_ENV.into(),
                        kubeconfig,
                    );
                }
                // Providers use the pod's service account, as kube-rs and
                // client-go do when no kubeconfig is configured. They read only
                // these variables from the caller.
                None => {
                    for name in crate::kubernetes::POD_VARIABLES {
                        let value = (self.pod_environment)(name)
                            .filter(|value| !value.is_empty())
                            .ok_or(Error::State(
                                "the pod's in-cluster Kubernetes configuration is missing: \
                                 KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT must be set; \
                                 outside a pod, name the gateway target's kubeconfig and context",
                            ))?;
                        environment.insert(name.into(), value);
                    }
                }
            }
        }
        Ok(environment)
    }
}

pub(super) fn command_environment(
    document: &Document,
    secrets: &dyn Secrets,
    directory: &Path,
) -> Result<BTreeMap<String, String>, Error> {
    credential_environment(document.credential_names(), secrets, directory)
}

/// Plan reads the gateway's and the cluster's credentials and image metadata
/// files, never an inference or integration credential: only apply registers
/// their providers. Keep the document and resource graph intact; narrow only
/// the subprocess secrets to its `plan_credential_names`.
pub(super) fn plan_environment(document: &Document) -> Document {
    let mut environment = document.clone();
    for provider in environment.provider_definitions_mut() {
        provider.credential = None;
    }
    for sandbox in environment.spec.sandboxes.values_mut() {
        sandbox.integrations.clear();
        sandbox.agent.integrations.clear();
        sandbox.agent.integration_refs.clear();
    }
    environment.spec.integrations.clear();
    environment
}

pub(super) fn gateway_environment(
    document: &Document,
    secrets: &dyn Secrets,
    directory: &Path,
) -> Result<BTreeMap<String, String>, Error> {
    let gateway = &document.spec.gateway;
    let mut names = BTreeSet::new();
    if let Some(kubernetes) = gateway.as_kubernetes() {
        names.extend(kubernetes.kubeconfig.iter().map(|file| file.env.as_str()));
        names.extend(kubernetes.environment.iter().map(String::as_str));
        // An existing issuer's token authenticates every gateway request.
        names.extend(
            kubernetes
                .authentication
                .token
                .as_ref()
                .map(|token| token.env.as_str()),
        );
    }
    if let Some(credential) = gateway.credential() {
        names.insert(credential.env.as_str());
    }
    if let Some(tls) = gateway.tls() {
        names.insert(tls.ca.env.as_str());
        names.extend(tls.certificate.iter().map(|file| file.env.as_str()));
        names.extend(tls.key.iter().map(|file| file.env.as_str()));
    }
    // The gateway's runtime reads APF's CA into its configuration.
    if let Some(tls) = gateway.managed_apf().and_then(|apf| apf.tls.as_ref()) {
        names.insert(tls.ca.env.as_str());
    }
    credential_environment(names, secrets, directory)
}

pub(super) fn credential_environment<'a>(
    names: impl IntoIterator<Item = &'a str>,
    secrets: &dyn Secrets,
    directory: &Path,
) -> Result<BTreeMap<String, String>, Error> {
    let mut env = crate::state::schema_environment(directory);
    for name in names {
        if [
            "TF_",
            "TOFU_",
            "PLUGIN_",
            "HELM_",
            "KUBE_",
            "KUBERNETES_SERVICE_",
            "NEMOCLAW_INTERNAL_",
            "NEMOCLAW_MANAGED_K8S_",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix))
            || name == "CHECKPOINT_DISABLE"
            || name == crate::kubernetes::STATE_ENV
        {
            return Err(Error::Conflict(
                "credential reference conflicts with a reserved runtime control variable",
            ));
        }
        env.insert(name.into(), secrets.resolve(name)?);
    }
    Ok(env)
}

#[derive(Debug, PartialEq, Eq)]
struct LockedProvider {
    version: String,
    hashes: Vec<String>,
}

/// True when `.terraform.lock.hcl` and `.terraform/providers` already hold
/// every provider `graph` requires from this verified `bundle` with matching
/// versions and `h1:` directory digests. Any discrepancy returns `false` so
/// `initialize` wipes and runs `tofu init -upgrade`.
fn providers_initialized(bundle: &Bundle, store: &Store, graph: &Value) -> bool {
    let Some(required) = required_providers(graph) else {
        return false;
    };
    let Ok(platform) = crate::bundle::platform() else {
        return false;
    };
    let dot_terraform = store.directory.join(".terraform");
    let installed_root = dot_terraform.join("providers");
    let lock_path = store.directory.join(".terraform.lock.hcl");
    if !is_real_dir(&dot_terraform)
        || !is_real_dir(&installed_root)
        || fs::symlink_metadata(dot_terraform.join("terraform.tfstate")).is_ok()
        || fs::symlink_metadata(dot_terraform.join("modules")).is_ok()
        || !fs::symlink_metadata(&lock_path).is_ok_and(|meta| meta.file_type().is_file())
    {
        return false;
    }
    let Ok(lock_text) = fs::read_to_string(&lock_path) else {
        return false;
    };
    let Some(lockfile) = parse_lockfile(&lock_text) else {
        return false;
    };
    for (source, version) in required {
        let Some(locked) = lockfile.get(source) else {
            return false;
        };
        if locked.version != version {
            return false;
        }
        let prefix = format!("providers/{source}/{version}/{platform}/");
        // `bundle.manifest.files` is a BTreeMap, so keys are already in
        // lexicographical UTF-8 order, matching Go's `dirhash.Hash1`.
        let entries: Vec<(&str, &str)> = bundle
            .manifest
            .files
            .iter()
            .filter_map(|(name, digest)| {
                name.strip_prefix(&prefix).map(|rel| (rel, digest.as_str()))
            })
            .collect();
        if entries.is_empty() {
            return false;
        }
        let expected_h1 = dirhash_h1(&entries);
        let mut h1_hashes = locked.hashes.iter().filter(|hash| hash.starts_with("h1:"));
        if !h1_hashes
            .next()
            .is_some_and(|first| first == &expected_h1 && h1_hashes.all(|h| h == &expected_h1))
        {
            return false;
        }
        let installed = installed_root.join(source).join(version).join(&platform);
        let bundle_dir = bundle
            .directory
            .join("providers")
            .join(source)
            .join(version)
            .join(&platform);
        if !provider_dir_matches(&installed, &bundle_dir, &entries) {
            return false;
        }
    }
    true
}

fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_dir())
}

fn is_safe_relative_path(raw: &str) -> bool {
    !raw.is_empty()
        && !raw.contains('\\')
        && Path::new(raw)
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

fn required_providers(graph: &Value) -> Option<BTreeMap<&str, &str>> {
    let entries = graph
        .pointer("/terraform/required_providers")?
        .as_object()?;
    if entries.is_empty() {
        return None;
    }
    let mut required = BTreeMap::new();
    for spec in entries.values() {
        let source = spec.get("source")?.as_str()?;
        let version = spec.get("version")?.as_str()?.strip_prefix("= ")?;
        if !is_safe_relative_path(source)
            || version.is_empty()
            || version.contains('/')
            || version.contains('\\')
            || !is_safe_relative_path(version)
        {
            return None;
        }
        if let Some(existing) = required.insert(source, version)
            && existing != version
        {
            return None;
        }
    }
    Some(required)
}

/// Compute Go `sumdb/dirhash.Hash1` (`h1:<base64>`) from `(relative_path, hex_sha256)`
/// pairs sorted in lexicographical order of `relative_path`.
fn dirhash_h1(entries: &[(&str, &str)]) -> String {
    let mut summary = String::new();
    for (rel_path, digest) in entries {
        summary.push_str(digest);
        summary.push_str("  ");
        summary.push_str(rel_path);
        summary.push('\n');
    }
    let sum = sha2::Sha256::digest(summary.as_bytes());
    format!(
        "h1:{}",
        base64::engine::general_purpose::STANDARD.encode(sum)
    )
}

fn provider_dir_matches(installed: &Path, bundle_dir: &Path, entries: &[(&str, &str)]) -> bool {
    let Ok(meta) = fs::symlink_metadata(installed) else {
        return false;
    };
    let expected: BTreeSet<String> = entries.iter().map(|(rel, _)| (*rel).to_owned()).collect();
    if meta.file_type().is_symlink() {
        let (Ok(actual_target), Ok(expected_target)) =
            (fs::canonicalize(installed), fs::canonicalize(bundle_dir))
        else {
            return false;
        };
        actual_target == expected_target && directory_files(bundle_dir).as_ref() == Some(&expected)
    } else if meta.file_type().is_dir() {
        if directory_files(installed).as_ref() != Some(&expected) {
            return false;
        }
        entries.iter().all(|(rel, digest)| {
            let installed_file = installed.join(rel);
            let bundle_file = bundle_dir.join(rel);
            provider_file_runnable(&installed_file, &bundle_file)
                && crate::bundle::hash_file(&installed_file).ok().as_deref() == Some(*digest)
        })
    } else {
        false
    }
}

#[cfg(unix)]
fn provider_file_runnable(installed_file: &Path, bundle_file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt as _;

    let (Ok(installed_meta), Ok(bundle_meta)) = (
        fs::symlink_metadata(installed_file),
        fs::symlink_metadata(bundle_file),
    ) else {
        return false;
    };
    let bundle_exec = bundle_meta.permissions().mode() & 0o111 != 0;
    !bundle_exec || installed_meta.permissions().mode() & 0o100 != 0
}

#[cfg(not(unix))]
fn provider_file_runnable(_installed_file: &Path, _bundle_file: &Path) -> bool {
    true
}

/// Collect relative paths of all regular files beneath `root`, using `/`
/// separators. Returns `None` on I/O error or if any symlink or special entry
/// is encountered.
fn directory_files(root: &Path) -> Option<BTreeSet<String>> {
    fn walk(dir: &Path, prefix: &str, out: &mut BTreeSet<String>) -> Option<()> {
        for entry in fs::read_dir(dir).ok()? {
            let entry = entry.ok()?;
            let name = entry.file_name().into_string().ok()?;
            let path = entry.path();
            let file_type = fs::symlink_metadata(&path).ok()?.file_type();
            let rel = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            if file_type.is_dir() {
                walk(&path, &rel, out)?;
            } else if file_type.is_file() {
                out.insert(rel);
            } else {
                return None;
            }
        }
        Some(())
    }
    let mut files = BTreeSet::new();
    walk(root, "", &mut files)?;
    Some(files)
}

fn parse_quoted(raw: &str) -> Option<&str> {
    let inner = raw.strip_prefix('"')?.strip_suffix('"')?;
    (!inner.contains('"') && !inner.contains('\\')).then_some(inner)
}

/// Strict parser for OpenTofu's `.terraform.lock.hcl` provider blocks.
/// Unrecognized syntax returns `None` so callers fall back to `tofu init`.
fn parse_lockfile(text: &str) -> Option<BTreeMap<String, LockedProvider>> {
    enum State {
        TopLevel,
        InProvider {
            source: String,
            version: Option<String>,
            constraints: Option<String>,
            hashes: Option<Vec<String>>,
        },
        InHashes {
            source: String,
            version: Option<String>,
            constraints: Option<String>,
            hashes: Vec<String>,
        },
    }

    let mut providers = BTreeMap::new();
    let mut state = State::TopLevel;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        state = match state {
            State::TopLevel => {
                let rest = line.strip_prefix("provider")?;
                if !rest.starts_with(char::is_whitespace) {
                    return None;
                }
                let quoted = rest.trim_start().strip_suffix('{')?.trim_end();
                let source = parse_quoted(quoted)?;
                if providers.contains_key(source) {
                    return None;
                }
                State::InProvider {
                    source: source.to_owned(),
                    version: None,
                    constraints: None,
                    hashes: None,
                }
            }
            State::InProvider {
                source,
                mut version,
                mut constraints,
                mut hashes,
            } => {
                if line == "}" {
                    let version = version?;
                    let hashes = hashes?;
                    if hashes.is_empty()
                        || constraints
                            .as_deref()
                            .is_some_and(|c| c.strip_prefix("= ") != Some(version.as_str()))
                    {
                        return None;
                    }
                    providers.insert(source, LockedProvider { version, hashes });
                    State::TopLevel
                } else {
                    let (key, value) = line.split_once('=')?;
                    let (key, value) = (key.trim(), value.trim());
                    match key {
                        "version" => {
                            if version.is_some() {
                                return None;
                            }
                            version = Some(parse_quoted(value)?.to_owned());
                            State::InProvider {
                                source,
                                version,
                                constraints,
                                hashes,
                            }
                        }
                        "constraints" => {
                            if constraints.is_some() {
                                return None;
                            }
                            constraints = Some(parse_quoted(value)?.to_owned());
                            State::InProvider {
                                source,
                                version,
                                constraints,
                                hashes,
                            }
                        }
                        "hashes" => {
                            if hashes.is_some() {
                                return None;
                            }
                            let rest = value.strip_prefix('[')?.trim();
                            if let Some(inline) = rest.strip_suffix(']') {
                                let mut parsed = Vec::new();
                                for item in inline.split(',') {
                                    let item = item.trim();
                                    if !item.is_empty() {
                                        parsed.push(parse_quoted(item)?.to_owned());
                                    }
                                }
                                hashes = Some(parsed);
                                State::InProvider {
                                    source,
                                    version,
                                    constraints,
                                    hashes,
                                }
                            } else if rest.is_empty() {
                                State::InHashes {
                                    source,
                                    version,
                                    constraints,
                                    hashes: Vec::new(),
                                }
                            } else {
                                return None;
                            }
                        }
                        _ => return None,
                    }
                }
            }
            State::InHashes {
                source,
                version,
                constraints,
                mut hashes,
            } => {
                if line == "]" {
                    State::InProvider {
                        source,
                        version,
                        constraints,
                        hashes: Some(hashes),
                    }
                } else {
                    let item = line.strip_suffix(',').unwrap_or(line).trim();
                    hashes.push(parse_quoted(item)?.to_owned());
                    State::InHashes {
                        source,
                        version,
                        constraints,
                        hashes,
                    }
                }
            }
        };
    }

    match state {
        State::TopLevel => Some(providers),
        State::InProvider { .. } | State::InHashes { .. } => None,
    }
}

#[cfg(test)]
mod lockfile_tests {
    use super::*;

    #[test]
    fn dirhash_h1_matches_opentofu_directory_hash_format() {
        // Known vector: one file `provider` containing `hello`
        // sha256("hello") = 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
        let summary =
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824  provider\n";
        let expected = format!(
            "h1:{}",
            base64::engine::general_purpose::STANDARD
                .encode(sha2::Sha256::digest(summary.as_bytes()))
        );
        assert_eq!(
            dirhash_h1(&[(
                "provider",
                "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
            )]),
            expected
        );
    }

    #[test]
    fn parse_lockfile_accepts_opentofu_blocks_and_rejects_malformed_input() {
        let valid = r#"
# This file is maintained automatically by "tofu init".

provider "nvidia.github.io/nemoclaw/openshell" {
  version     = "0.1.0"
  constraints = "= 0.1.0"
  hashes = [
    "h1:abc123=",
  ]
}

provider "registry.opentofu.org/hashicorp/helm" {
  version = "3.3.0"
  hashes  = ["h1:def456="]
}
"#;
        let parsed = parse_lockfile(valid).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(
            parsed["nvidia.github.io/nemoclaw/openshell"],
            LockedProvider {
                version: "0.1.0".into(),
                hashes: vec!["h1:abc123=".into()],
            }
        );
        assert_eq!(
            parsed["registry.opentofu.org/hashicorp/helm"],
            LockedProvider {
                version: "3.3.0".into(),
                hashes: vec!["h1:def456=".into()],
            }
        );

        // Reject duplicate provider blocks, unknown attributes, invalid or duplicate constraints, empty hashes, and unclosed blocks.
        for bad in [
            "provider \"a/b/c\" {\n  version = \"1.0.0\"\n  hashes = [\"h1:x\"]\n}\nprovider \"a/b/c\" {\n  version = \"1.0.0\"\n  hashes = [\"h1:x\"]\n}\n",
            "provider \"a/b/c\" {\n  version = \"1.0.0\"\n  unknown = \"x\"\n  hashes = [\"h1:x\"]\n}\n",
            "provider \"a/b/c\" {\n  version = \"1.0.0\"\n  constraints = \"invalid\"\n  hashes = [\"h1:x\"]\n}\n",
            "provider \"a/b/c\" {\n  version = \"1.0.0\"\n  constraints = \"= 2.0.0\"\n  hashes = [\"h1:x\"]\n}\n",
            "provider \"a/b/c\" {\n  version = \"1.0.0\"\n  constraints = \"= 1.0.0\"\n  constraints = \"= 1.0.0\"\n  hashes = [\"h1:x\"]\n}\n",
            "provider \"a/b/c\" {\n  version = \"1.0.0\"\n  hashes = []\n}\n",
            "provider \"a/b/c\" {\n  version = \"1.0.0\"\n",
        ] {
            assert_eq!(parse_lockfile(bad), None, "{bad}");
        }
    }
}
