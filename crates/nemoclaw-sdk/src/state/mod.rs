// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

pub(crate) mod identity;
pub(crate) mod kubernetes_files;
mod observations;
pub(crate) mod recovery;
#[cfg(test)]
mod tests;
pub(crate) use observations::parse_resources;

use crate::{Error, compile::Generations, config::Document};
use identity::Identity;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::ErrorKind,
    path::{Path, PathBuf},
};

/// The format of the intent record this release reads and writes: its version
/// and the SHA-256 fingerprint of its JSON Schema, which a unit test checks.
/// When the format changes, raise the version with the fingerprint, so that a
/// release refuses state another release wrote instead of misreading it.
pub(crate) const RECORD_FORMAT: (u32, &str) = (
    37,
    "2089bb17e47b3286494f79d327bff66b75f3e5f5cd4053f744495d42268903ff",
);
pub(crate) const RECORD_VERSION: u32 = RECORD_FORMAT.0;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub(crate) struct Record {
    pub version: u32,
    pub document: Document,
    pub generations: Generations,
    pending: bool,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pending_creations: BTreeMap<String, crate::backend::Row>,
    succeeded: bool,
    pub digest: String,
    #[serde(skip_serializing_if = "is_false")]
    destroying: bool,
    #[serde(skip_serializing_if = "is_false")]
    destroyed: bool,
    /// Whether the managed gateway's Docker engine is Docker Desktop, as first
    /// observed; unset until the engine answers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub docker_desktop: Option<bool>,
}
fn is_false(value: &bool) -> bool {
    !*value
}
fn required_generation_kinds(document: &Document) -> Result<Vec<&'static str>, Error> {
    let mut kinds = vec!["workspace", "provider", "sandbox", "managed_gateway"];
    if document.spec.gateway.as_kubernetes().is_some() {
        kinds.push(crate::kubernetes::GATEWAY_KIND);
        kinds.push(crate::kubernetes::STORAGE_KIND);
    }
    kinds.extend(crate::services::generation_kinds(document)?);
    kinds.sort_unstable();
    kinds.dedup();
    Ok(kinds)
}
fn valid_generation(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}
fn supported_generation_kind(kind: &str) -> bool {
    matches!(
        kind,
        "workspace" | "provider" | "sandbox" | "managed_gateway"
    ) || kind == crate::kubernetes::GATEWAY_KIND
        || kind == crate::kubernetes::STORAGE_KIND
        || crate::services::supported_generation_kind(kind)
}
fn allocate_missing_generation_values(
    generations: &mut Generations,
    document: &Document,
) -> Result<(), Error> {
    document.validate()?;
    if generations
        .iter()
        .any(|(kind, value)| !supported_generation_kind(kind) || !valid_generation(value))
    {
        return Err(Error::State(
            "deployment intent record is invalid; retain it for recovery",
        ));
    }
    let additions = required_generation_kinds(document)?
        .into_iter()
        .filter(|kind| !generations.contains_key(*kind))
        .map(|kind| {
            let mut random = [0_u8; 16];
            getrandom::fill(&mut random)
                .map_err(|_| Error::State("cannot generate resource identities"))?;
            Ok((
                kind.into(),
                random.iter().map(|byte| format!("{byte:02x}")).collect(),
            ))
        })
        .collect::<Result<Vec<(String, String)>, Error>>()?;
    generations.extend(additions);
    Ok(())
}
fn engine_facts(docker_desktop: Option<bool>, document: &mut Document) {
    if let crate::config::Gateway::Managed(gateway) = &mut document.spec.gateway
        && let crate::config::ManagedTarget::Docker(local) = &mut gateway.target
    {
        local.docker_desktop = docker_desktop == Some(true);
    }
}
impl Record {
    /// Carry the recorded engine facts into `document`, which compiles from them.
    pub fn engine_facts(&self, document: &mut Document) {
        engine_facts(self.docker_desktop, document);
    }
    /// Carry the recorded engine facts into the recorded document.
    pub fn own_engine_facts(&mut self) {
        engine_facts(self.docker_desktop, &mut self.document);
    }
    pub fn allocate_missing_generations(&mut self, document: &Document) -> Result<(), Error> {
        allocate_missing_generation_values(&mut self.generations, document)
    }
    pub fn new(document: Document) -> Result<Self, Error> {
        let mut generations = Generations::new();
        allocate_missing_generation_values(&mut generations, &document)?;
        Ok(Self {
            version: RECORD_VERSION,
            digest: document.digest(),
            document,
            generations,
            ..Default::default()
        })
    }
    pub fn reconcile_pending_creations(&mut self, bindings: &BTreeMap<String, StateBinding>) {
        if !self.pending {
            return;
        }
        self.pending_creations.retain(|address, desired| {
            // A Fabric agent has no independent runtime: its sandbox owns any
            // partial effects, and the agent names that sandbox.
            let agent = address.strip_prefix("fabric_agent.");
            let address = agent
                .map(|name| format!("openshell_sandbox.{name}"))
                .unwrap_or_else(|| address.clone());
            let name = if agent.is_some() {
                nemoclaw_fabric::agent::SANDBOX
            } else {
                "name"
            };
            !bindings.get(&address).is_some_and(|binding| {
                !binding.id.is_empty()
                    && [
                        (name, &binding.name),
                        ("workspace", &binding.workspace),
                        ("owner", &binding.owner),
                        ("generation", &binding.generation),
                    ]
                    .iter()
                    .all(|(key, value)| desired.get(*key).is_none_or(|want| want == *value))
            })
        });
        if self.pending_creations.is_empty() {
            self.finish_apply();
        }
        // This only resolves lost-ID uncertainty. A fresh provider refresh and
        // validated plan must still verify live ownership before any mutation.
    }
    pub fn validate_pending_intent(&self, document: &Document) -> Result<(), Error> {
        if !self.pending {
            return Ok(());
        }
        let targets = crate::compile::targets(document, &self.generations)?;
        if self.pending_creations.iter().any(|(address, desired)| {
            !targets
                .iter()
                .any(|target| &target.address == address && &target.values == desired)
        }) {
            return Err(Error::Conflict(
                "unfinished creation requires its original resource configuration; retain the pending resource while revising unrelated intent",
            ));
        }
        Ok(())
    }
    pub fn begin_apply(
        &mut self,
        document: &Document,
        creations: BTreeMap<String, crate::backend::Row>,
    ) {
        self.prepare_apply(document);
        if creations.is_empty() {
            // OpenTofu owns recovery for established bindings. Preserve any
            // earlier ambiguous creation, but do not invent one for updates,
            // deletions, or apply-time observations.
            return;
        }
        // Preserve every earlier lost reply until its resource binding is known.
        for (address, desired) in creations {
            self.pending_creations.entry(address).or_insert(desired);
        }
        self.pending = true;
    }
    pub fn finish_apply(&mut self) {
        self.pending = false;
        self.pending_creations.clear();
    }

    /// The creations whose resource bindings are not yet known.
    pub fn pending_creation_addresses(&self) -> BTreeSet<String> {
        self.pending_creations.keys().cloned().collect()
    }

    /// After a failed apply, forget the creations it added that OpenTofu never
    /// started: a failure stops OpenTofu before resources that depend on what
    /// failed. Creations an earlier apply left unresolved stay until bindings
    /// resolve them.
    pub fn forget_unstarted_creations(
        &mut self,
        earlier: &BTreeSet<String>,
        started: &BTreeSet<String>,
    ) {
        self.pending_creations
            .retain(|address, _| earlier.contains(address) || started.contains(address));
        if self.pending_creations.is_empty() {
            self.finish_apply();
        }
    }
    // Keep the authored intent and recovery flags at the same checkpoint.
    fn prepare_apply(&mut self, document: &Document) {
        self.document = document.clone();
        self.digest = document.digest();
        self.succeeded = false;
        self.destroyed = false;
    }

    // Durable mutations settle before health observations establish success.
    pub fn mark_succeeded(&mut self) {
        self.succeeded = true;
    }

    // Call only after the teardown plan accounts for the saved identities.
    pub fn begin_destroy(&mut self) {
        self.destroying = true;
        self.pending = false;
        self.succeeded = false;
    }

    pub fn finish_destroy(&mut self) {
        self.finish_apply();
        self.destroying = false;
        self.destroyed = true;
    }

    pub fn pending(&self) -> bool {
        self.pending
    }
    pub fn succeeded(&self) -> bool {
        self.succeeded
    }
    pub fn destroying(&self) -> bool {
        self.destroying
    }
    pub fn destroyed(&self) -> bool {
        self.destroyed
    }
    /// The identity the deployment's OpenTofu state keeps.
    pub fn identity(&self) -> Identity {
        Identity {
            generations: self.generations.clone(),
            docker_desktop: self.docker_desktop,
        }
    }
    /// Take the identity of a deployment whose OpenTofu state outlived
    /// `intent.json`, so this new record names the deployment's objects.
    pub fn adopt(&mut self, identity: Identity) -> Result<(), Error> {
        let document = self.document.clone();
        self.generations = identity.generations;
        self.docker_desktop = identity.docker_desktop;
        self.allocate_missing_generations(&document)
    }
    /// Refuse an OpenTofu state whose identity differs from this record's.
    /// The record can add generations and an engine fact the state doesn't
    /// have yet; the apply writes them.
    pub fn check_identity(&self, identity: &Identity) -> Result<(), Error> {
        if identity
            .generations
            .iter()
            .any(|(kind, generation)| self.generations.get(kind) != Some(generation))
            || (identity.docker_desktop.is_some() && identity.docker_desktop != self.docker_desktop)
        {
            return Err(Error::Conflict(
                "the deployment identity in OpenTofu state differs from intent.json; retain both for recovery",
            ));
        }
        Ok(())
    }
    fn validate(&self) -> Result<(), Error> {
        if self.version != RECORD_VERSION {
            return Err(Error::StateFromOtherRelease {
                recorded: self.version.into(),
                supported: RECORD_VERSION,
            });
        }
        let generations_valid = required_generation_kinds(&self.document).is_ok_and(|kinds| {
            kinds
                .iter()
                .all(|kind| self.generations.contains_key(*kind))
                && self
                    .generations
                    .iter()
                    .all(|(kind, value)| supported_generation_kind(kind) && valid_generation(value))
        });
        let has_pending_creations = !self.pending_creations.is_empty();
        if has_pending_creations != self.pending
            || self.validate_pending_intent(&self.document).is_err()
        {
            return Err(Error::State("pending resource recovery intent is invalid"));
        }
        if self.document.validate().is_err()
            || self.digest != self.document.digest()
            || !generations_valid
        {
            return Err(Error::State(
                "deployment intent record is invalid; retain it for recovery",
            ));
        }
        Ok(())
    }
}
/// State records omitted optional attributes as null.
fn nullable<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}
fn nullable_list<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<String>, D::Error> {
    Ok(Option::<Vec<String>>::deserialize(deserializer)?.unwrap_or_default())
}
fn nullable_map<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, String>, D::Error> {
    Ok(Option::<BTreeMap<String, String>>::deserialize(deserializer)?.unwrap_or_default())
}
/// String attributes typed resources record in state.
const TYPED_ATTRIBUTES: [&str; 12] = [
    "name",
    "owner",
    "generation",
    "compute_driver",
    "engine",
    "endpoint",
    "image",
    "network_cidr",
    "kubeconfig_env",
    "context",
    "namespace",
    "authentication_profile",
];
#[derive(Clone, Debug, Default, Deserialize)]
pub(crate) struct StateBinding {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub namespace: String,
    #[serde(default)]
    pub chart: String,
    #[serde(default)]
    pub workspace: String,
    #[serde(default)]
    pub owner: String,
    #[serde(default)]
    pub generation: String,
    #[serde(default)]
    pub spec: String,
    #[serde(default)]
    pub engine: String,
    #[serde(default, deserialize_with = "nullable")]
    pub compute_driver: String,
    #[serde(default, deserialize_with = "nullable")]
    pub endpoint: String,
    #[serde(default, deserialize_with = "nullable")]
    pub image: String,
    #[serde(default, deserialize_with = "nullable")]
    pub network_cidr: String,
    #[serde(default, deserialize_with = "nullable")]
    pub kubeconfig_env: String,
    #[serde(default, deserialize_with = "nullable")]
    pub context: String,
    #[serde(default, deserialize_with = "nullable")]
    pub authentication_profile: String,
    #[serde(default, deserialize_with = "nullable_list")]
    pub environment: Vec<String>,
    /// A sandbox's URLs the gateway reported, by service name.
    #[serde(default, deserialize_with = "nullable_map")]
    pub service_urls: BTreeMap<String, String>,
    /// The ID Fabric gave an agent's running runtime.
    #[serde(default, deserialize_with = "nullable")]
    pub runtime_id: String,
    /// A `terraform_data` resource's input, such as the identity's JSON.
    #[serde(default, deserialize_with = "nullable")]
    pub input: String,
    #[serde(skip)]
    pub deposed: BTreeMap<String, String>,
}

impl StateBinding {
    /// Bound typed attributes of gateways, their storage, and managed
    /// Kubernetes resources, as their compiled rows carry them; empty values
    /// were not set.
    pub(crate) fn typed_values(&self) -> crate::backend::Row {
        let mut values: crate::backend::Row = TYPED_ATTRIBUTES
            .into_iter()
            .zip([
                &self.name,
                &self.owner,
                &self.generation,
                &self.compute_driver,
                &self.engine,
                &self.endpoint,
                &self.image,
                &self.network_cidr,
                &self.kubeconfig_env,
                &self.context,
                &self.namespace,
                &self.authentication_profile,
            ])
            .filter(|(_, value)| !value.is_empty())
            .map(|(attribute, value)| (attribute.to_owned(), value.clone()))
            .collect();
        if !self.environment.is_empty() {
            values.insert(
                crate::kubernetes::ENVIRONMENT_FIELD.into(),
                serde_json::to_string(&self.environment).unwrap_or_default(),
            );
        }
        values
    }
    /// Whether bound configuration differs from compiled values. An encoded
    /// specification compares whole; typed resources compare their attributes.
    pub(crate) fn differs(&self, values: &crate::backend::Row) -> bool {
        match values.get("spec") {
            Some(spec) => *spec != self.spec,
            None => {
                let bound = self.typed_values();
                // An omitted environment list is still part of a Kubernetes target.
                let environment = crate::kubernetes::ENVIRONMENT_FIELD;
                // A compiled empty value, such as the kubeconfig_env of a
                // target without a kubeconfig, matches an unset bound one.
                TYPED_ATTRIBUTES.into_iter().any(|attribute| {
                    values
                        .get(attribute)
                        .is_some_and(|want| bound.get(attribute).map_or("", String::as_str) != want)
                }) || (values.contains_key("kubeconfig_env")
                    && values.get(environment) != bound.get(environment))
            }
        }
    }
}

pub(crate) struct Store {
    pub directory: PathBuf,
    lock: File,
    /// The identity the OpenTofu state kept when `bindings` last read it.
    identity: std::sync::Mutex<Option<Identity>>,
    /// The Kubernetes receipt and keys the state kept when `bindings` last
    /// read it.
    kubernetes: std::sync::Mutex<Option<kubernetes_files::KubernetesFiles>>,
    /// The backend that keeps the state, when the document names one.
    backend: std::sync::Mutex<Option<Backend>>,
}

/// The OpenTofu backend that keeps an operation's state, as `spec.state`
/// names it, with the values its environment references hold.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Backend {
    pub kind: String,
    /// The settings the configuration's backend block declares.
    pub settings: BTreeMap<String, String>,
    /// `-backend-config` arguments for the settings from environment
    /// references, which never enter the configuration.
    pub init_arguments: Vec<String>,
    /// OpenTofu's state encryption settings, for a backend other than local.
    pub encryption: Option<String>,
}
impl Drop for Store {
    fn drop(&mut self) {
        // A concurrently spawned child can retain the shared open file
        // description until exec. Closing our descriptor alone would then
        // leave the deployment locked after this operation has finished.
        let _ = self.lock.unlock();
    }
}
impl Store {
    pub fn open(directory: &Path) -> Result<Self, Error> {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .create(directory)
            .map_err(|_| Error::State("cannot create deployment state directory"))?;
        let mut options = OpenOptions::new();
        options.create(true).truncate(false).read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let lock = options
            .open(directory.join("deployment.lock"))
            .map_err(|_| Error::State("cannot open deployment lock"))?;
        lock.try_lock().map_err(|_| {
            Error::Conflict("another operation holds the deployment lock or locking failed")
        })?;
        Ok(Self {
            directory: directory.into(),
            lock,
            identity: std::sync::Mutex::new(None),
            kubernetes: std::sync::Mutex::new(None),
            backend: std::sync::Mutex::new(None),
        })
    }
    /// Keep this operation's state in `backend`, or the state directory.
    pub fn use_backend(&self, backend: Option<Backend>) {
        *self.backend.lock().expect("state backend") = backend;
    }
    pub fn backend(&self) -> Option<Backend> {
        self.backend.lock().expect("state backend").clone()
    }
    /// OpenTofu's environment for commands that read this state, with the
    /// backend's encryption settings.
    pub fn environment(&self) -> BTreeMap<String, String> {
        let mut environment = schema_environment(&self.directory);
        if let Some(encryption) = self.backend().and_then(|backend| backend.encryption) {
            environment.insert(crate::config::STATE_ENCRYPTION_ENV.into(), encryption);
        }
        environment
    }
    pub fn load(&self) -> Result<Option<Record>, Error> {
        let bytes = match fs::read(self.directory.join("intent.json")) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(Error::State("cannot read deployment intent")),
        };
        let corrupt =
            || Error::State("deployment intent record is corrupt; retain it for recovery");
        let record: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| corrupt())?;
        // Check the version before the rest: another release's record can
        // hold what this release can't read.
        let version = record["version"].as_u64().ok_or_else(corrupt)?;
        if version != u64::from(RECORD_VERSION) {
            return Err(Error::StateFromOtherRelease {
                recorded: version,
                supported: RECORD_VERSION,
            });
        }
        let mut record: Record = serde_json::from_value(record).map_err(|_| corrupt())?;
        // Unfinished creations were compiled with the recorded engine facts.
        record.own_engine_facts();
        record.validate()?;
        Ok(Some(record))
    }
    pub fn save(&self, record: &Record) -> Result<(), Error> {
        record.validate()?;
        save_json(&self.directory.join("intent.json"), record).map_err(Into::into)
    }
    pub async fn bindings(
        &self,
        tofu: &Path,
        cancel: &crate::CancellationToken,
    ) -> Result<BTreeMap<String, StateBinding>, Error> {
        // The identity and the Kubernetes copy are bookkeeping, not
        // resources: keep them apart, so every caller sees only the
        // deployment's resource bindings.
        let mut bindings = bindings(
            &self.directory,
            tofu,
            &self.environment(),
            self.backend().is_some(),
            cancel,
        )
        .await?;
        let identity = bindings
            .remove(identity::ADDRESS)
            .map(|binding| Identity::parse(&binding.input))
            .transpose()?;
        let kubernetes = bindings
            .remove(kubernetes_files::ADDRESS)
            .map(|binding| kubernetes_files::KubernetesFiles::parse(&binding.input))
            .transpose()?;
        *self.identity.lock().expect("state identity") = identity;
        *self.kubernetes.lock().expect("state Kubernetes files") = kubernetes;
        Ok(bindings)
    }
    /// The identity the OpenTofu state kept when `bindings` last read it.
    pub fn state_identity(&self) -> Option<Identity> {
        self.identity.lock().expect("state identity").clone()
    }
    /// The Kubernetes receipt and keys the OpenTofu state kept when
    /// `bindings` last read it.
    pub fn state_kubernetes_files(&self) -> Option<kubernetes_files::KubernetesFiles> {
        self.kubernetes
            .lock()
            .expect("state Kubernetes files")
            .clone()
    }
}
pub(crate) fn schema_environment(directory: &Path) -> BTreeMap<String, String> {
    BTreeMap::from([
        ("TF_IN_AUTOMATION".into(), "1".into()),
        ("TF_INPUT".into(), "0".into()),
        ("CHECKPOINT_DISABLE".into(), "1".into()),
        (
            "TF_CLI_CONFIG_FILE".into(),
            directory
                .join("providers.tfrc")
                .to_string_lossy()
                .into_owned(),
        ),
    ])
}
/// The bindings in a state directory's state. A configured backend keeps
/// the state elsewhere, so only the state directory's own file can show that
/// there is none.
pub(crate) async fn bindings(
    directory: &Path,
    tofu: &Path,
    environment: &BTreeMap<String, String>,
    backend: bool,
    cancel: &crate::CancellationToken,
) -> Result<BTreeMap<String, StateBinding>, Error> {
    if !backend
        && !directory
            .join("terraform.tfstate")
            .try_exists()
            .map_err(|_| Error::State("cannot inspect OpenTofu state"))?
    {
        return Ok(BTreeMap::new());
    }
    let bytes =
        crate::process::run(directory, tofu, &["show", "-json"], environment, cancel).await?;
    parse_bindings(&bytes)
}
fn parse_bindings(bytes: &[u8]) -> Result<BTreeMap<String, StateBinding>, Error> {
    #[derive(Deserialize, Default)]
    struct Module {
        #[serde(default)]
        resources: Vec<Resource>,
        #[serde(default)]
        child_modules: Vec<Module>,
    }
    #[derive(Deserialize)]
    struct Resource {
        address: String,
        mode: String,
        #[serde(default)]
        deposed_key: Option<String>,
        values: serde_json::Value,
    }
    #[derive(Deserialize)]
    struct Values {
        root_module: Module,
    }
    #[derive(Deserialize)]
    struct State {
        format_version: String,
        values: Option<Values>,
    }
    let state: State = serde_json::from_slice(bytes)
        .map_err(|_| Error::State("invalid OpenTofu state JSON; retain state for recovery"))?;
    if state.format_version.split('.').next() != Some("1") {
        return Err(Error::State("unsupported OpenTofu state JSON version"));
    }
    let mut bindings: BTreeMap<String, StateBinding> = BTreeMap::new();
    let mut seen = std::collections::BTreeSet::new();
    let mut modules = state
        .values
        .map(|values| vec![values.root_module])
        .unwrap_or_default();
    while let Some(module) = modules.pop() {
        modules.extend(module.child_modules);
        for resource in module.resources {
            if resource.address.is_empty()
                || !seen.insert((resource.address.clone(), resource.deposed_key.clone()))
                || resource.deposed_key.as_ref().is_some_and(String::is_empty)
                || !resource.values.is_object()
            {
                return Err(Error::State(
                    "duplicate or incomplete OpenTofu state object",
                ));
            }
            match resource.mode.as_str() {
                // Data observations carry no managed binding. Their contracts are
                // validated by their provider and by the generated plan.
                "data" => continue,
                "managed" => {}
                _ => return Err(Error::State("unsupported OpenTofu resource mode")),
            }
            let mut values = resource.values;
            if let Some((kind, _)) = resource.address.split_once('.') {
                nemoclaw_openshell::flatten(kind, &mut values);
                nemoclaw_fabric::agent::flatten(kind, &mut values);
            }
            let attributes: StateBinding = serde_json::from_value(values).map_err(|_| {
                Error::State("OpenTofu binding is unreadable; retain state for recovery")
            })?;
            if attributes.id.is_empty() {
                return Err(Error::State("unbound resource in OpenTofu state"));
            }
            let binding = bindings.entry(resource.address).or_default();
            if binding.id == attributes.id
                || binding.deposed.values().any(|id| id == &attributes.id)
            {
                return Err(Error::State(
                    "current and deposed objects share a physical identity",
                ));
            }
            if let Some(key) = resource.deposed_key {
                binding.deposed.insert(key, attributes.id);
            } else {
                binding.id = attributes.id;
                binding.spec = attributes.spec;
                binding.name = attributes.name;
                binding.namespace = attributes.namespace;
                binding.chart = attributes.chart;
                binding.workspace = attributes.workspace;
                binding.owner = attributes.owner;
                binding.generation = attributes.generation;
                binding.engine = attributes.engine;
                binding.compute_driver = attributes.compute_driver;
                binding.endpoint = attributes.endpoint;
                binding.image = attributes.image;
                binding.network_cidr = attributes.network_cidr;
                binding.kubeconfig_env = attributes.kubeconfig_env;
                binding.context = attributes.context;
                binding.authentication_profile = attributes.authentication_profile;
                binding.environment = attributes.environment;
                binding.service_urls = attributes.service_urls;
                binding.runtime_id = attributes.runtime_id;
                binding.input = attributes.input;
            }
        }
    }
    Ok(bindings)
}
pub(crate) use nemoclaw_runtime::files::{atomic_write, save_json};
