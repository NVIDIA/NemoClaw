// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! OpenTofu configuration, execution, saved plans, and credential environments.

use super::{Deployment, plan::Plan};
use crate::{
    CancellationToken, Error, Progress, Secrets,
    bundle::Bundle,
    config::{ComputeDriver, Document},
    state::{
        Backend, Store, atomic_write,
        kubernetes_files::{self, KubernetesFiles},
        save_json,
    },
};

/// `environment` with the state encryption settings of `store`'s backend.
pub(super) fn with_encryption(
    mut environment: BTreeMap<String, String>,
    store: &Store,
) -> BTreeMap<String, String> {
    if let Some(encryption) = store.backend().and_then(|backend| backend.encryption) {
        environment.insert(crate::config::STATE_ENCRYPTION_ENV.into(), encryption);
    }
    environment
}
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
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
        // Init installs exactly this bundle's providers. OpenTofu keeps a
        // provider version that it installed or locked before, even when this
        // bundle's copy has other bytes, such as after signing. Bundle::open
        // checked every provider against the manifest, and the bundle is the
        // only installation source, so the lock file adds no check.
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
        let mut arguments = vec!["init", "-upgrade", "-input=false", "-no-color"];
        let backend = store.backend();
        if let Some(backend) = &backend {
            // A deployment keeps its backend, so a changed setting from the
            // environment, such as a kubeconfig path on another machine,
            // reaches the same state without migrating it.
            arguments.push("-reconfigure");
            arguments.extend(backend.init_arguments.iter().map(String::as_str));
        }
        self.timed(
            "tofu.init",
            crate::process::run(
                &store.directory,
                &bundle.tofu(),
                &arguments,
                &store.environment(),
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
        let mut graph = graph.clone();
        if let Some(backend) = store.backend() {
            graph["terraform"]["backend"] = serde_json::json!({ backend.kind: backend.settings });
        }
        save_json(&store.directory.join("main.tf.json"), &graph)?;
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
                store.environment()
            } else {
                with_encryption(
                    self.provider_environment(document, &store.directory, false)?,
                    store,
                )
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
    /// The backend `spec.state` names, with the settings its environment
    /// references hold, and the state encryption settings that a backend
    /// other than local requires.
    pub(super) fn state_backend(&self, document: &Document) -> Result<Option<Backend>, Error> {
        let Some(state) = &document.spec.state else {
            return Ok(None);
        };
        let mut init_arguments = Vec::new();
        for (name, reference) in &state.settings_from_env {
            let value = self.secrets.resolve(&reference.env)?;
            init_arguments.push(format!("-backend-config={name}={value}"));
        }
        let encryption = if state.remote() {
            Some(
                self.secrets
                    .resolve(crate::config::STATE_ENCRYPTION_ENV)
                    .map_err(|_| {
                        Error::Conflict(
                            "a state backend other than local needs state encryption: set TF_ENCRYPTION to OpenTofu's encryption settings",
                        )
                    })?,
            )
        } else {
            None
        };
        Ok(Some(Backend {
            kind: state.backend.clone(),
            settings: state.settings.clone(),
            init_arguments,
            encryption,
        }))
    }

    /// For a managed Kubernetes gateway, restore the receipt and issuer keys
    /// from the OpenTofu state's copy when the state directory has none, and
    /// declare the copy as the files now stand. Destroy passes `create: false`
    /// so that its plan never creates a copy the state lacks; a successful
    /// destroy copies the files in afterwards. With `replace`, the state's
    /// copy replaces local files: on a backend, another machine's operation
    /// can have changed the receipt since this machine's own finished.
    /// Returns the declared copy, so the operation can copy what its
    /// providers change into the state.
    pub(super) fn kubernetes_files(
        &self,
        bundle: &Bundle,
        store: &Store,
        document: &Document,
        graph: &mut Value,
        create: bool,
        replace: bool,
    ) -> Result<Option<KubernetesFiles>, Error> {
        if document.spec.gateway.as_kubernetes().is_none() {
            return Ok(None);
        }
        let copy = store.state_kubernetes_files();
        if let Some(copy) = &copy {
            copy.restore(&store.directory, replace)?;
        }
        if !create && copy.is_none() {
            return Ok(Some(KubernetesFiles::default()));
        }
        let files = KubernetesFiles::read(&store.directory)?;
        files.declare(graph);
        self.prepare(bundle, store, graph)?;
        Ok(Some(files))
    }

    /// Copy the receipt and issuer keys that an operation's providers changed
    /// into the OpenTofu state. The operation has finished, and a failure
    /// leaves the earlier copy, which the next apply replaces, so it is a
    /// warning rather than the operation's failure.
    pub(super) async fn sync_kubernetes_files(
        &self,
        bundle: &Bundle,
        store: &Store,
        document: &Document,
        graph: &mut Value,
        declared: &KubernetesFiles,
        cancel: &CancellationToken,
    ) {
        if let Err(error) = self
            .copy_kubernetes_files(bundle, store, document, graph, declared, cancel)
            .await
        {
            (self.progress)(Progress::Warning {
                message: format!(
                    "the Kubernetes receipt and keys weren't copied into the OpenTofu state ({error}); the next apply copies them"
                ),
            });
        }
    }

    /// Plan only the copy, check that the plan changes nothing else, and
    /// apply it.
    async fn copy_kubernetes_files(
        &self,
        bundle: &Bundle,
        store: &Store,
        document: &Document,
        graph: &mut Value,
        declared: &KubernetesFiles,
        cancel: &CancellationToken,
    ) -> Result<(), Error> {
        let files = KubernetesFiles::read(&store.directory)?;
        if files == *declared {
            return Ok(());
        }
        files.declare(graph);
        self.prepare(bundle, store, graph)?;
        let target = format!("-target={}", kubernetes_files::ADDRESS);
        let plan = "kubernetes.plan";
        let out = format!("-out={plan}");
        self.tofu(
            bundle,
            store,
            document,
            &["plan", "-input=false", "-no-color", &target, &out],
            cancel,
        )
        .await?;
        let bytes = self
            .tofu(bundle, store, document, &["show", "-json", plan], cancel)
            .await?;
        let planned: Plan = serde_json::from_slice(&bytes)
            .map_err(|_| Error::State("invalid OpenTofu plan for the Kubernetes copy"))?;
        let mut changed = false;
        for change in &planned.resource_changes {
            let actions: Vec<&str> = change.change.actions.iter().map(String::as_str).collect();
            if change.address != kubernetes_files::ADDRESS
                || change.deposed.is_some()
                || !matches!(actions.as_slice(), ["no-op"] | ["create"] | ["update"])
            {
                return Err(Error::Conflict(
                    "the plan that copies the Kubernetes receipt and keys changes another resource",
                ));
            }
            changed |= actions != ["no-op"];
        }
        if changed {
            self.tofu(
                bundle,
                store,
                document,
                &["apply", "-input=false", "-no-color", plan],
                cancel,
            )
            .await?;
        }
        let _ = fs::remove_file(store.directory.join(plan));
        Ok(())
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
        let environment = with_encryption(
            self.provider_environment(document, &store.directory, false)
                .ok()?,
            store,
        );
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
                &store.environment(),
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
