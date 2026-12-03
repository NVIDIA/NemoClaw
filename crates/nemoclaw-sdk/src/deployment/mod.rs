// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

#[cfg(test)]
mod tests;

mod export;
mod openshell_cli;
mod opentofu;
mod plan;
mod recovery;
mod reporting;
pub use reporting::{
    DiscoveryObservation, DiscoveryReport, DiscoveryScope, DiscoveryTarget, PlanObservation,
    ReportedObservation, ResourceInventoryEntry, ResourceSource,
};
mod runtime;
mod timing;
use crate::{
    CancellationToken, EnvironmentSecrets, Error, Secrets,
    backend::Row,
    bundle::Bundle,
    compile::{self, Target},
    config::{Document, SecretRef},
    state::{Record, StateBinding, Store, atomic_write, save_json},
};
use plan::{Plan, check_destroy_plan, check_plan};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

pub use nemoclaw_fabric::interfaces::{InterfaceAccess, SignIn};
pub use timing::StepOutcome;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Progress {
    /// An authored deployment condition that requires operator attention.
    Warning {
        message: String,
    },
    /// A mutating OpenTofu subprocess has launched. Emitted synchronously once
    /// per launch, before child output; this does not prove any change completed.
    MutationStarted,
    /// The operation was cancelled while OpenTofu was applying. OpenTofu
    /// starts no further resource operations and saves the state after those
    /// in progress finish; the operation then returns `Error::Cancelled`. The
    /// deployment's force-stop token ends OpenTofu sooner.
    Stopping,
    Download(crate::DownloadProgress),
    /// A resource operation observed in OpenTofu's machine-readable UI.
    Resource {
        resource: &'static str,
        /// Native graph identity when it is a bounded, safe resource address.
        /// Unlike the kind label, this distinguishes concurrent resources.
        address: Option<String>,
        action: &'static str,
        status: &'static str,
        elapsed: std::time::Duration,
    },
    /// A step that has started or is still waiting.
    Waiting {
        operation: &'static str,
        elapsed: std::time::Duration,
    },
    Validating,
    Planning,
    Applying,
    Readiness,
    Exporting,
    Destroying,
    /// A completed step with a fixed operation label and no diagnostic payload.
    Completed {
        operation: &'static str,
        elapsed: std::time::Duration,
        outcome: StepOutcome,
    },
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Planned,
    Succeeded,
    Destroyed,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Change {
    pub resource: String,
    pub actions: Vec<String>,
    /// Why the resource is replaced, when the plan observed a reason, such as
    /// a sandbox that exited.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}
/// Gateway and workspace selectors from validated intent, not proof of access.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentConnection {
    /// The address clients dial; absent for a managed cluster gateway
    /// without `expose`, which clients reach through a port forward.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_endpoint: Option<String>,
    pub workspace: String,
    /// Why the bundled CLI cannot access this gateway on this client platform.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub openshell_cli_unavailable: Option<String>,
    /// For an external OIDC gateway, the `openshell` arguments that register
    /// it with the bundled CLI and sign in, once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub openshell_registration: Option<Vec<String>>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationResult {
    pub outcome: Outcome,
    pub changes: Vec<Change>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection: Option<DeploymentConnection>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deferred: Vec<String>,
    /// Authored definition paths for opaque, scoped provider registrations.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub resource_sources: BTreeMap<String, ResourceSource>,
    /// Supplemental checks that do not make a resource plan incomplete.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unverified: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retained: Vec<String>,
    #[serde(default, skip_serializing_if = "DiscoveryReport::is_empty")]
    pub discovery: DiscoveryReport,
    /// URLs the gateway reported for each sandbox's service exposures, by
    /// sandbox and service name; the unnamed endpoint's service name is empty.
    /// Only a successful apply reads them from state. If that read fails, the
    /// map is empty and apply emits a `Progress::Warning`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub service_urls: BTreeMap<String, BTreeMap<String, String>>,
    /// Each sandbox's agent with the runtime ID that state records for it, by
    /// sandbox: the applied state for a plan, and the state after the changes
    /// for apply. If apply can't read its state, the map is empty and apply
    /// emits a `Progress::Warning`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub agents: BTreeMap<String, AgentRuntime>,
    /// After apply, how to reach each enabled agent interface; never a token.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub interfaces: Vec<InterfaceAccess>,
}
/// What `fabric-agent-ctl invoke` needs to reach a sandbox's agent; never a
/// credential.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRuntime {
    /// The agent's name, its `--agent`.
    pub agent: String,
    /// The ID Fabric gave the agent's current runtime, its `--runtime-id`;
    /// absent while state records no runtime for the agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
}
impl OperationResult {
    fn planned(changes: Vec<Change>) -> Self {
        Self {
            outcome: Outcome::Planned,
            changes,
            connection: None,
            deferred: Vec::new(),
            resource_sources: BTreeMap::new(),
            unverified: Vec::new(),
            retained: Vec::new(),
            discovery: DiscoveryReport::default(),
            service_urls: BTreeMap::new(),
            agents: BTreeMap::new(),
            interfaces: Vec::new(),
        }
    }
}

/// The same desired-state operations used by the CLI. The selected state
/// directory is locked for each operation; callers retain it across failures.
#[derive(Clone)]
pub struct Deployment {
    state_directory: PathBuf,
    bundle_directory: PathBuf,
    secrets: Arc<dyn Secrets>,
    progress: Arc<dyn Fn(Progress) + Send + Sync>,
    /// Ends OpenTofu at once after an operation was cancelled during an apply.
    force_stop: CancellationToken,
    /// Shared by clones, so a deployment hashes an unchanged bundle once.
    bundle: Arc<crate::bundle::VerifiedBundle>,
    /// Reads the caller's variables that locate the API server from a pod;
    /// the process environment outside unit tests.
    pod_environment: fn(&str) -> Option<String>,
    /// Asks a managed gateway's Docker engine whether it is Docker Desktop.
    engine_probe: Arc<dyn EngineProbe>,
}
/// What a deployment reads and keeps on a managed gateway's engine: facts
/// that change what it compiles, and the recovery snapshot that a managed
/// Docker gateway keeps in its data volume. The SDK has no engine client; the
/// caller supplies one.
pub trait EngineProbe: Send + Sync {
    /// Whether the Docker engine at `engine` is Docker Desktop; `None` when it
    /// can't be read.
    fn docker_desktop<'a>(
        &'a self,
        engine: &'a str,
    ) -> futures_util::future::BoxFuture<'a, Option<bool>>;
    /// The file `name`, of at most `limit` bytes, in the data volume of the
    /// managed gateway named `gateway` on `engine`; `None` when the gateway
    /// has no storage or its volume no such file.
    fn read_gateway_file<'a>(
        &'a self,
        _engine: &'a str,
        _gateway: &'a str,
        _name: &'a str,
        _limit: usize,
    ) -> futures_util::future::BoxFuture<'a, Result<Option<Vec<u8>>, Error>> {
        Box::pin(async { Err(Error::Conflict(NO_ENGINE_CLIENT)) })
    }
    /// Write `bytes` as the file `name`, readable only by its owner, in the
    /// data volume of the managed gateway named `gateway` on `engine`;
    /// `false` when the gateway has no storage to hold it.
    fn write_gateway_file<'a>(
        &'a self,
        _engine: &'a str,
        _gateway: &'a str,
        _name: &'a str,
        _bytes: &'a [u8],
    ) -> futures_util::future::BoxFuture<'a, Result<bool, Error>> {
        Box::pin(async { Err(Error::Conflict(NO_ENGINE_CLIENT)) })
    }
}
const NO_ENGINE_CLIENT: &str = "this caller supplies no Docker engine client, which a managed Docker gateway's recovery snapshot needs";
/// The probe of a caller that supplies none: every engine is unknown.
struct UnknownEngines;
impl EngineProbe for UnknownEngines {
    fn docker_desktop<'a>(
        &'a self,
        _engine: &'a str,
    ) -> futures_util::future::BoxFuture<'a, Option<bool>> {
        Box::pin(async { None })
    }
}
impl Deployment {
    pub fn new(state_directory: &Path, bundle_directory: &Path) -> Self {
        Self {
            state_directory: state_directory.into(),
            bundle_directory: bundle_directory.into(),
            secrets: Arc::new(EnvironmentSecrets),
            progress: Arc::new(|_| {}),
            force_stop: CancellationToken::new(),
            bundle: Arc::default(),
            pod_environment: |name| std::env::var(name).ok(),
            engine_probe: Arc::new(UnknownEngines),
        }
    }
    pub fn with_secrets(mut self, secrets: Arc<dyn Secrets>) -> Self {
        self.secrets = secrets;
        self
    }
    pub fn with_progress(mut self, progress: Arc<dyn Fn(Progress) + Send + Sync>) -> Self {
        self.progress = progress;
        self
    }
    /// Cancelling an operation's token during an apply lets OpenTofu finish
    /// the resource operations in progress and save the state, which can take
    /// as long as the slowest of them. Cancelling `token` as well ends
    /// OpenTofu at once; a resource it was creating can then exist without a
    /// binding in the state.
    pub fn with_force_stop(mut self, token: CancellationToken) -> Self {
        self.force_stop = token;
        self
    }
    /// Answers whether a managed Docker gateway's engine is Docker Desktop.
    /// Plan asks until the engine answers and records the answer for the
    /// deployment; without a probe, every engine is treated as another
    /// Docker engine.
    pub fn with_engine_probe(mut self, probe: Arc<dyn EngineProbe>) -> Self {
        self.engine_probe = probe;
        self
    }
    /// Ask a managed Docker gateway's engine whether it is Docker Desktop,
    /// until it answers, and compile `document` and the record from the answer.
    /// A recorded answer stands for the deployment's lifetime, so a later
    /// failed read can't move its services.
    async fn observe_engine(&self, record: &mut Record, document: &mut Document) {
        if record.docker_desktop.is_none()
            && let crate::config::Gateway::Managed(gateway) = &document.spec.gateway
            && let crate::config::ManagedTarget::Docker(local) = &gateway.target
        {
            record.docker_desktop = self.engine_probe.docker_desktop(&local.engine).await;
        }
        record.engine_facts(document);
        record.own_engine_facts();
    }
    fn open(&self) -> Result<(Bundle, Store), Error> {
        let started = std::time::Instant::now();
        let bundle = self.report_timing(
            "bundle.verify",
            started,
            self.bundle.open(&self.bundle_directory),
        )?;
        let state = std::path::absolute(&self.state_directory)
            .map_err(|_| Error::State("cannot resolve state directory"))?;
        Ok((bundle, Store::open(&state)?))
    }
    pub async fn plan(
        &self,
        document: &Document,
        cancel: &CancellationToken,
    ) -> Result<OperationResult, Error> {
        Box::pin(self.run(document, cancel, false)).await
    }
    pub async fn apply(
        &self,
        document: &Document,
        cancel: &CancellationToken,
    ) -> Result<OperationResult, Error> {
        Box::pin(self.run(document, cancel, true)).await
    }
    async fn run(
        &self,
        document: &Document,
        cancel: &CancellationToken,
        apply: bool,
    ) -> Result<OperationResult, Error> {
        let mut document = document.clone();
        document.defaults();
        document.validate()?;
        if cancel.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let (bundle, store) = self.open()?;
        store.use_backend(self.state_backend(&document)?);
        self.recover_state(&store, &document).await?;
        let prior = store.load()?;
        let fresh = prior.is_none();
        let mut record = match prior {
            Some(record) => record,
            None => Record::new(document.clone())?,
        };
        if fresh {
            // An OpenTofu state that outlived intent.json still names the
            // deployment's objects; new generations would name others.
            self.state_bindings(
                &bundle,
                &store,
                &record.document,
                &record.generations,
                cancel,
            )
            .await?;
            if let Some(identity) = store.state_identity() {
                record.adopt(identity)?;
            }
        }
        if record.destroying() {
            return Err(Error::Conflict(
                "unfinished destroy; rerun destroy before another operation",
            ));
        }
        if record.document.spec.state != document.spec.state {
            return Err(Error::Conflict(
                "state is bound to a different state backend: spec.state stays as first planned; create a separate deployment to change it",
            ));
        }
        if record.document.metadata.uid != document.metadata.uid
            || std::mem::discriminant(&record.document.spec.gateway)
                != std::mem::discriminant(&document.spec.gateway)
        {
            return Err(Error::Conflict(
                "state is bound to a different deployment UID or gateway",
            ));
        }
        // The target selects the engine or cluster, and the compute driver,
        // that hold every resource this state binds.
        if record.document.spec.gateway.compute_driver() != document.spec.gateway.compute_driver() {
            return Err(Error::Conflict(
                "state is bound to a different gateway target: the target stays as first planned; create a separate deployment to change it",
            ));
        }
        // Like the endpoint, what publishes the gateway selects the address
        // clients dial and the names the gateway certificate covers. Adding
        // or removing expose also adds or removes the endpoint, so this
        // check comes first.
        let exposure = |document: &Document| {
            let expose = document.spec.gateway.as_kubernetes()?.expose.as_ref()?;
            Some(expose.publisher())
        };
        if exposure(&record.document) != exposure(&document) {
            return Err(Error::Conflict(
                "state is bound to a different gateway exposure: expose, its Service type, and whether a Route publishes the gateway stay as first planned; create a separate deployment to change them",
            ));
        }
        if record.document.spec.gateway.endpoint() != document.spec.gateway.endpoint() {
            return Err(Error::Conflict(
                "state is bound to a different gateway endpoint: the target's port, expose.endpoint, or an external gateway's endpoint stays as first planned; create a separate deployment to change it",
            ));
        }
        // The gateway volume's claim keeps the class it was created with, and
        // a StatefulSet's claim template can't change.
        let storage_class = |document: &Document| {
            document
                .spec
                .gateway
                .as_kubernetes()
                .and_then(|target| target.data_storage_class.clone())
        };
        if storage_class(&record.document) != storage_class(&document) {
            return Err(Error::Conflict(
                "state is bound to a different gateway StorageClass: dataStorageClass stays as first planned, because the gateway volume keeps the class it was created with; create a separate deployment to change it",
            ));
        }
        self.observe_engine(&mut record, &mut document).await;
        record.allocate_missing_generations(&document)?;
        let bindings = if record.pending() || record.digest != document.digest() {
            self.state_bindings(
                &bundle,
                &store,
                &record.document,
                &record.generations,
                cancel,
            )
            .await?
        } else {
            BTreeMap::new()
        };
        record.reconcile_pending_creations(&bindings);
        record.validate_pending_intent(&document)?;
        let connection = Some(DeploymentConnection {
            gateway_endpoint: document.spec.gateway.endpoint(),
            workspace: document.workspace(),
            openshell_cli_unavailable: openshell_cli::unavailable(&document.spec.gateway)
                .map(str::to_owned),
            openshell_registration: openshell_cli::registration(&document),
        });
        let mut compiled =
            compile::deployment_graph(&document, &record.generations, &bundle.manifest.version)?;
        record.identity().declare(&mut compiled.graph)?;
        (self.progress)(Progress::Validating);
        self.initialize(&bundle, &store, &compiled.graph, cancel)
            .await?;
        let bindings = store.bindings(&bundle.tofu(), cancel).await?;
        if let Some(identity) = store.state_identity() {
            record.check_identity(&identity).map_err(|error| {
                // A new state directory took its identity from the state a
                // moment ago, so the state changed in between.
                if fresh {
                    Error::Conflict(
                        "the deployment's OpenTofu state changed while this operation read it, as when another machine is applying it; run this command again when that finishes",
                    )
                } else {
                    error
                }
            })?;
        }
        let kubernetes_files = self.kubernetes_files(
            &bundle,
            &store,
            &document,
            &mut compiled.graph,
            true,
            // Unfinished work here keeps its progress in the local files.
            store.backend().is_some()
                && (fresh || (record.succeeded() && !record.pending() && !record.destroying())),
        )?;
        let expected = expected_bindings(&compiled, &bindings)?;
        (self.progress)(Progress::Planning);
        // Apply resolves every credential before it changes anything. Plan
        // resolves those it reads, and defers a missing other one below.
        let environment = if apply {
            document.clone()
        } else {
            opentofu::plan_environment(&document)
        };
        let plan = self
            .saved_plan(&bundle, &store, &environment, "apply.plan", cancel)
            .await?;
        runtime::preserve_docker_models(&document, &plan)?;
        let changes = check_plan(
            &plan,
            &with_observations(&expected, &compile::observations(&compiled.graph)),
            &bindings,
        )?;
        runtime::check_install(&plan, &bindings, &document, &record.generations)?;
        // Only OpenShell and Fabric creations can lose their identity with a
        // lost reply; OpenTofu saves every other resource's ID.
        let objects = allowed(&compiled.objects);
        let creations = changes
            .iter()
            .filter(|change| {
                objects.contains_key(&change.resource)
                    && !plan::disposable(&change.resource)
                    && change.actions.iter().any(|action| action == "create")
            })
            .map(|change| (change.resource.clone(), objects[&change.resource].clone()))
            .collect();
        let mut result = OperationResult::planned(changes);
        result.describe_sources(&document)?;
        result.connection = connection;
        if !apply {
            let retained = compile::compile_teardown(
                &document,
                &record.generations,
                &bundle.manifest.version,
                &bindings.keys().cloned().collect(),
            )?
            .retained;
            let runtime: BTreeSet<String> = compiled
                .runtime
                .iter()
                .map(|target| target.address.clone())
                .collect();
            let mut discovery = plan.discovery_report(&runtime, &bindings, &retained)?;
            discovery.credentials =
                crate::inference_discovery::observe_credentials(&document, self.secrets.as_ref())?;
            result.deferred = if discovery.observations.is_empty() {
                plan.discovery_deferred(&discovery)
            } else {
                discovery.deferred()
            };
            append_credential_deferrals(&mut result.deferred, &discovery.credentials);
            discovery.gateway_target(&document);
            result.unverified = discovery.unverified();
            result.unverified.sort();
            result.unverified.dedup();
            result.discovery = discovery;
            result.deferred.sort();
            result.deferred.dedup();
            result.agents = reporting::agents(&document, &bindings);
            if fresh {
                store.save(&record)?;
            }
            return Ok(result);
        }
        let earlier = record.pending_creation_addresses();
        record.begin_apply(&document, creations);
        store.save(&record)?;
        (self.progress)(Progress::Applying);
        // OpenTofu reports each resource apply as it starts; a failure stops it
        // before the resources that depend on what failed.
        let started: Arc<std::sync::Mutex<(BTreeSet<String>, bool)>> = Arc::default();
        let observed = {
            let (progress, started) = (self.progress.clone(), started.clone());
            self.clone().with_progress(Arc::new(move |event: Progress| {
                if let Progress::Resource {
                    address,
                    action: "create" | "replace",
                    status: "started",
                    ..
                } = &event
                {
                    let mut started = started.lock().expect("started creations");
                    match address {
                        Some(address) => {
                            started.0.insert(address.clone());
                        }
                        // An unreported address could be any pending creation.
                        None => started.1 = true,
                    }
                }
                progress(event)
            }))
        };
        let applied = observed
            .tofu(
                &bundle,
                &store,
                &document,
                &["apply", "-input=false", "-no-color", "apply.plan"],
                cancel,
            )
            .await;
        let mutations_settled = applied.is_ok();
        if !mutations_settled {
            let (started, unreported) = &mut *started.lock().expect("started creations");
            // A create the provider reports as having made nothing lost no ID,
            // so it is forgotten like one that never started.
            if let Err(Error::Execution {
                uncreated: Some(uncreated),
                ..
            }) = &applied
            {
                started.retain(|address| !uncreated.contains(address));
            }
            if !*unreported {
                record.forget_unstarted_creations(&earlier, started);
                store.save(&record)?;
            }
        }
        if let Err(error) = applied {
            self.keep_snapshot(&store, &document, cancel).await;
            return Err(error);
        }
        record.finish_apply();
        record.mark_succeeded();
        store.save(&record)?;
        if let Some(declared) = &kubernetes_files {
            self.sync_kubernetes_files(
                &bundle,
                &store,
                &document,
                &mut compiled.graph,
                declared,
                cancel,
            )
            .await;
        }
        self.keep_snapshot(&store, &document, cancel).await;
        // The apply is saved; a failed or cancelled read of its state leaves
        // the URLs and runtime IDs out of its result rather than reporting the
        // apply as failed.
        let state = store.bindings(&bundle.tofu(), cancel).await;
        match &state {
            Ok(bindings) => {
                result.service_urls = reporting::service_urls(bindings);
                result.agents = reporting::agents(&document, bindings);
            }
            Err(_) => (self.progress)(Progress::Warning {
                message: reporting::STATE_UNREAD.into(),
            }),
        }
        result.outcome = Outcome::Succeeded;
        result.interfaces = interface_access(&document, state)?;
        Ok(result)
    }
    async fn state_bindings(
        &self,
        bundle: &Bundle,
        store: &Store,
        document: &Document,
        generations: &compile::Generations,
        cancel: &CancellationToken,
    ) -> Result<BTreeMap<String, StateBinding>, Error> {
        // A backend keeps the state elsewhere, as on another machine.
        if store.backend().is_none()
            && !store
                .directory
                .join("terraform.tfstate")
                .try_exists()
                .map_err(|_| Error::State("cannot inspect OpenTofu state"))?
        {
            return Ok(BTreeMap::new());
        }
        // show needs the exact provider schemas. Reinitialize from the current
        // verified bundle, including after an SDK upgrade or state-directory move.
        let graph = compile::compile(document, generations, &bundle.manifest.version)?;
        self.initialize(bundle, store, &graph, cancel).await?;
        store.bindings(&bundle.tofu(), cancel).await
    }
    pub async fn plan_destroy(&self, cancel: &CancellationToken) -> Result<OperationResult, Error> {
        self.teardown(cancel, true).await
    }
    pub async fn destroy(&self, cancel: &CancellationToken) -> Result<OperationResult, Error> {
        self.teardown(cancel, false).await
    }
    async fn teardown(
        &self,
        cancel: &CancellationToken,
        preview: bool,
    ) -> Result<OperationResult, Error> {
        self.teardown_deployment(cancel, preview).await
    }
}
/// How to reach each sandbox's enabled interfaces, with the runtime IDs the
/// applied state records. A deployment without interfaces needs no state.
fn interface_access(
    document: &Document,
    state: Result<BTreeMap<String, StateBinding>, Error>,
) -> Result<Vec<InterfaceAccess>, Error> {
    let mut configurations = Vec::new();
    for sandbox in document.sandboxes() {
        let configuration = crate::fabric_config::for_sandbox(document, sandbox)?;
        if configuration
            .pointer("/harness/settings/interfaces")
            .and_then(Value::as_object)
            .is_some_and(|interfaces| !interfaces.is_empty())
        {
            configurations.push((sandbox.name, configuration));
        }
    }
    if configurations.is_empty() {
        return Ok(Vec::new());
    }
    let bindings = state?;
    Ok(configurations
        .into_iter()
        .flat_map(|(sandbox, configuration)| {
            let runtime_id = bindings
                .get(&format!(
                    "{}.{sandbox}",
                    nemoclaw_fabric::agent::RESOURCE_TYPE
                ))
                .map(|binding| binding.runtime_id.as_str())
                .filter(|id| !id.is_empty());
            nemoclaw_fabric::interfaces::access(sandbox, &configuration, runtime_id)
        })
        .collect())
}

/// The rows a plan may establish. Managed processes keep their bound
/// specifications; every saved binding must belong to the deployment.
fn expected_bindings(
    compiled: &compile::Compiled,
    bindings: &BTreeMap<String, StateBinding>,
) -> Result<BTreeMap<String, Row>, Error> {
    let objects = allowed(&compiled.objects);
    if bindings
        .iter()
        .any(|(address, binding)| objects.contains_key(address) && !binding.spec.is_empty())
    {
        return Err(Error::Conflict(
            "undeclared resource binding in deployment state",
        ));
    }
    let runtime: BTreeMap<String, StateBinding> = bindings
        .iter()
        .filter(|(address, _)| !objects.contains_key(*address) && !plan::reconstructible(address))
        .map(|(address, binding)| (address.clone(), binding.clone()))
        .collect();
    let mut expected = runtime::runtime_bindings(&compiled.runtime, &runtime)?;
    expected.extend(objects);
    Ok(expected)
}

fn allowed(targets: &[Target]) -> BTreeMap<String, Row> {
    targets
        .iter()
        .map(|target| (target.address.clone(), target.values.clone()))
        .collect()
}

/// The addresses a plan may contain: the compiled targets and the observations the graph reads.
fn with_observations(
    expected: &BTreeMap<String, Row>,
    observations: &BTreeSet<String>,
) -> BTreeMap<String, Row> {
    let mut expected = expected.clone();
    for address in observations {
        expected.entry(address.clone()).or_default();
    }
    expected
}

fn append_credential_deferrals(
    deferred: &mut Vec<String>,
    credentials: &[crate::inference_discovery::CredentialObservation],
) {
    for credential in credentials {
        if credential.status != crate::discovery::ObservationStatus::Available {
            deferred.push(format!(
                "Credential reference {} is unavailable or unverified; resolve it before apply.",
                credential.reference
            ));
        }
    }
}
