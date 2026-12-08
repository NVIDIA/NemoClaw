// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

#[cfg(test)]
mod fake_gateway_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tls_tests;

pub mod agent;
mod client;
mod composite;
mod connected;
mod creation;
mod credential;
mod driver_config;
mod gateway_source;
mod gpu;
mod limits;
mod network;
mod profile;
mod provider;
mod services;
pub use nemoclaw_openshell::pairs::inference_rows;
pub use nemoclaw_openshell::{policy::policy_json, profile::definition as inference_profile};
mod inference;
use inference::{PROVIDERS_ENV, inference_environment};
use network::{row_policy, validate_row_policy};
mod gateway;
mod transport;
use nemoclaw_backend::{ObservationError, Row};

pub use client::{
    GatewayClient, GatewayConfig, GatewayConnection, GatewaySettings, KubernetesConnection,
    KubernetesConnector, OpenShellBackend,
};
pub use gateway_source::{GatewayDataSource, GatewayState, observe_with_wait};
pub use nemoclaw_backend::{EnvironmentSecrets, Secrets};
use nemoclaw_openshell::credential_metadata;
use openshell_sdk::raw::proto;
pub use provider::OpenShellProvider;
use transport::ConnectedOpenShellGateway;
pub use transport::{OpenShell, RESPONSE_LIMIT, SandboxPhase};

/// Deployment-owned inference service identity and credential checks.
#[async_trait::async_trait]
pub trait Services: Send + Sync {
    fn validate_credential_source(
        &self,
        source: &str,
        owner: &str,
        endpoint: &str,
    ) -> Result<(), ObservationError>;
    async fn resolve_credential_source(
        &self,
        source: &str,
        owner: &str,
        endpoint: &str,
    ) -> Result<String, ObservationError>;
    /// Verify the retained source owner, exact endpoint, and authentication mode.
    fn validate_cluster_source(&self, row: &Row) -> Result<(), ObservationError>;
    /// Observe addresses only after verifying the retained Service identity.
    async fn cluster_addresses(&self, row: &Row)
    -> Result<Vec<std::net::IpAddr>, ObservationError>;
}

/// Docker credentials for callers without managed cluster services.
pub struct DockerServices;

#[async_trait::async_trait]
impl Services for DockerServices {
    fn validate_credential_source(
        &self,
        source: &str,
        owner: &str,
        endpoint: &str,
    ) -> Result<(), ObservationError> {
        nemoclaw_docker::credentials::Source::parse(source, owner, endpoint).map(|_| ())
    }

    async fn resolve_credential_source(
        &self,
        source: &str,
        owner: &str,
        endpoint: &str,
    ) -> Result<String, ObservationError> {
        nemoclaw_docker::credentials::resolve(&nemoclaw_docker::credentials::Source::parse(
            source, owner, endpoint,
        )?)
        .await
    }

    fn validate_cluster_source(&self, _: &Row) -> Result<(), ObservationError> {
        Err(ObservationError::BindingMismatch)
    }

    async fn cluster_addresses(&self, _: &Row) -> Result<Vec<std::net::IpAddr>, ObservationError> {
        Err(ObservationError::BindingMismatch)
    }
}

pub const OWNER: &str = "nemoclaw.nvidia.com/uid";
pub const GENERATION: &str = "nemoclaw.nvidia.com/generation";
pub use nemoclaw_openshell::credential_metadata::CREDENTIAL_SOURCE;
/// The label naming the variable a registration took its credential from when
/// it was created. OpenShell keeps a provider's labels when it updates the
/// provider, so after a rotation only the resource's state names the variable.
pub const CREDENTIAL: &str = "nemoclaw.nvidia.com/credential-env";
pub const AGENT: &str = "nemoclaw.nvidia.com/agent";
pub const AGENT_RUNTIME: &str = "nemoclaw.nvidia.com/agent-runtime";

use nemoclaw_openshell::remote_error;
fn sdk_error(error: openshell_sdk::SdkError) -> ObservationError {
    if let Some(status) = error.grpc_status() {
        return remote_error(status);
    }
    match error {
        openshell_sdk::SdkError::Connect { .. } => ObservationError::Transport,
        openshell_sdk::SdkError::Auth { .. } | openshell_sdk::SdkError::Tls { .. } => {
            ObservationError::Authentication
        }
        _ => ObservationError::Incomplete,
    }
}
fn authoritative<T>(
    result: Result<tonic::Response<T>, tonic::Status>,
) -> Result<Option<T>, ObservationError> {
    match result {
        Ok(response) => Ok(Some(response.into_inner())),
        Err(status) if status.code() == tonic::Code::NotFound => Ok(None),
        Err(status) => Err(remote_error(&status)),
    }
}
fn base(
    meta: Option<proto::ObjectMeta>,
    name: &str,
    removing: bool,
) -> Result<Row, ObservationError> {
    let meta = meta.ok_or(ObservationError::Incomplete)?;
    if meta.name != name || (!removing && meta.deletion_time.is_some()) {
        return Err(ObservationError::BindingMismatch);
    }
    use nemoclaw_openshell::fields;
    let row: Row = [
        (fields::ID, meta.id),
        (fields::NAME, meta.name),
        (
            fields::OWNER,
            meta.labels.get(OWNER).cloned().unwrap_or_default(),
        ),
        (
            fields::GENERATION,
            meta.labels.get(GENERATION).cloned().unwrap_or_default(),
        ),
    ]
    .into_iter()
    .map(|(k, v)| (k.into(), v))
    .collect();
    if row.values().any(String::is_empty) {
        return Err(ObservationError::Incomplete);
    }
    Ok(row)
}
fn workspace_row(
    response: proto::GetWorkspaceResponse,
    name: &str,
    removing: bool,
) -> Result<Row, ObservationError> {
    let workspace = response.workspace.ok_or(ObservationError::Incomplete)?;
    let phase = workspace.status.ok_or(ObservationError::Incomplete)?.phase;
    if phase != 1 && !(removing && phase == 2) {
        return Err(ObservationError::Incomplete);
    }
    base(workspace.metadata, name, removing)
}
fn provider_row(
    response: proto::ProviderResponse,
    name: &str,
    removing: bool,
    services: &dyn Services,
) -> Result<Row, ObservationError> {
    let provider = response.provider.ok_or(ObservationError::Incomplete)?;
    if provider.r#type == format!("nemoclaw-api-{name}") {
        let metadata = provider
            .metadata
            .as_ref()
            .ok_or(ObservationError::Incomplete)?;
        if metadata.workspace.is_empty()
            || provider.profile_workspace != metadata.workspace
            || provider.config.len() != 1
            || metadata.labels.contains_key(CREDENTIAL_SOURCE)
            || !credential_metadata::unpack(&metadata.annotations)?.is_empty()
        {
            return Err(ObservationError::BindingMismatch);
        }
        let endpoints = provider
            .config
            .get(nemoclaw_openshell::api::ENDPOINTS_CONFIG)
            .filter(|endpoints| !endpoints.is_empty())
            .ok_or(ObservationError::Incomplete)?
            .clone();
        let credential = metadata
            .labels
            .get(CREDENTIAL)
            .filter(|credential| !credential.is_empty())
            .ok_or(ObservationError::Incomplete)?
            .clone();
        // OpenShell reports credential names with their values redacted. The
        // one name is the variable sandboxes see; empty means the default.
        let sandbox_env = match provider.credentials.keys().collect::<Vec<_>>()[..] {
            [key] if *key != nemoclaw_openshell::api::credential_key(name) => key.clone(),
            _ => String::new(),
        };
        use nemoclaw_openshell::fields::{self, api};
        let mut row = base(provider.metadata, name, removing)?;
        row.extend([
            (fields::SANDBOX_ENV.into(), sandbox_env),
            (api::ENDPOINTS_JSON.into(), endpoints),
            (fields::CREDENTIAL_ENV.into(), credential),
            ("provider_type".into(), "api".into()),
            ("profile_name".into(), provider.r#type),
            (fields::CREDENTIAL_SOURCE.into(), String::new()),
        ]);
        return Ok(row);
    }
    if provider.r#type != format!("nemoclaw-inference-{name}")
        || provider
            .metadata
            .as_ref()
            .is_none_or(|m| m.workspace.is_empty() || provider.profile_workspace != m.workspace)
    {
        return Err(ObservationError::Incomplete);
    }
    let credential = provider
        .metadata
        .as_ref()
        .and_then(|m| m.labels.get(CREDENTIAL))
        .cloned()
        .unwrap_or_default();
    let metadata = provider
        .metadata
        .as_ref()
        .ok_or(ObservationError::Incomplete)?;
    if metadata.labels.contains_key(CREDENTIAL_SOURCE) {
        return Err(ObservationError::BindingMismatch);
    }
    let source = credential_metadata::unpack(&metadata.annotations)?;
    let mut row = base(provider.metadata, name, removing)?;
    let key = if provider.config.contains_key("ANTHROPIC_BASE_URL") {
        "ANTHROPIC_BASE_URL"
    } else {
        "OPENAI_BASE_URL"
    };
    let endpoint = provider
        .config
        .get(key)
        .filter(|v| !v.is_empty())
        .ok_or(ObservationError::Incomplete)?;
    use nemoclaw_openshell::fields::{self, inference};
    if !source.is_empty() {
        if !credential.is_empty() {
            return Err(ObservationError::BindingMismatch);
        }
        services.validate_credential_source(&source, &row[fields::OWNER], endpoint)?;
    }
    row.insert("profile_name".into(), String::new());
    row.insert(fields::CREDENTIAL_SOURCE.into(), source);
    row.insert(inference::ENDPOINT.into(), endpoint.clone());
    row.insert(fields::CREDENTIAL_ENV.into(), credential);
    row.insert(
        "provider_type".into(),
        if provider.config.contains_key("ANTHROPIC_BASE_URL") {
            "anthropic"
        } else {
            ""
        }
        .into(),
    );
    Ok(row)
}
/// A sandbox's row, checked against `current`, the policy it holds now:
/// its latest revision, or the one it was created with until it has one.
/// Without one, as for teardown and for checks of a bound sandbox's identity
/// and launch, its network rules and grants go unchecked.
fn sandbox_row(
    response: proto::SandboxResponse,
    name: &str,
    removing: bool,
    current: Option<&proto::SandboxPolicy>,
) -> Result<(Row, bool, network::ClusterGrants), ObservationError> {
    let sandbox = response.sandbox.ok_or(ObservationError::Incomplete)?;
    let meta = sandbox
        .metadata
        .as_ref()
        .ok_or(ObservationError::Incomplete)?;
    let spec = sandbox.spec.ok_or(ObservationError::Incomplete)?;
    let template = spec.template.ok_or(ObservationError::Incomplete)?;
    let driver_config = driver_config::observed(template.driver_config.as_ref());
    let gpu_count = gpu::observed(spec.resource_requirements.as_ref());
    let (cpu, memory) = limits::observed(template.resources.as_ref());
    let image = template.image;
    let environment: Row = spec.environment.into_iter().collect();
    let inference = environment.get(PROVIDERS_ENV).cloned().unwrap_or_default();
    let launch_json = meta
        .annotations
        .get(agent::LAUNCH)
        .ok_or(ObservationError::Incomplete)?
        .clone();
    let policy_input = meta
        .annotations
        .get(agent::POLICY)
        .ok_or(ObservationError::Incomplete)?
        .clone();
    let launch = nemoclaw_openshell::runtime::Launch::from_json(&launch_json)?;
    let input: nemoclaw_openshell::runtime::PolicyInput =
        serde_json::from_str(&policy_input).map_err(|_| ObservationError::Incomplete)?;
    let mut expected_environment = launch.environment.clone();
    if !inference.is_empty() {
        expected_environment.insert(PROVIDERS_ENV.into(), inference.clone());
    }
    // A sandbox keeps the startup settings of the policy it was created with,
    // but its network rules change in place.
    let created = spec.policy.as_ref().ok_or(ObservationError::Incomplete)?;
    let grants = current
        .map(|current| network::recorded_grants(&input, current))
        .transpose()?
        .unwrap_or_default();
    let (authority, provenance) = policy_authority(&meta.annotations)?;
    // APF admitted a sandbox NemoClaw did not declare APF-governed, so its
    // policy is APF's, not the one NemoClaw authored.
    if authority.is_empty()
        && !removing
        && APF_PROVENANCE
            .iter()
            .any(|key| meta.annotations.contains_key(*key))
    {
        return Err(ObservationError::BindingMismatch);
    }
    // NemoClaw authored the policy unless APF governs it; APF's admission
    // replaces the submitted policy with its bundle's.
    if authority.is_empty() {
        if network::startup_settings(created)?
            != network::startup_settings(&launch.policy(&input)?)?
        {
            return Err(ObservationError::BindingMismatch);
        }
        if let Some(current) = current
            && !network::loaded_policy_contains(
                current,
                &policy_json(&launch.granted_policy(&input, &grants)?)?,
            )?
        {
            return Err(ObservationError::BindingMismatch);
        }
    }
    let expected_providers = inference::provider_names(&inference)?;
    if spec.providers != expected_providers {
        return Err(ObservationError::BindingMismatch);
    }
    if image.is_empty() || spec.command != launch.command || environment != expected_environment {
        return Err(ObservationError::BindingMismatch);
    }
    let phase = sandbox.status.ok_or(ObservationError::Incomplete)?.phase;
    let phase = proto::SandboxPhase::try_from(phase).map_err(|_| ObservationError::Incomplete)?;
    if phase == proto::SandboxPhase::Unspecified {
        return Err(ObservationError::Incomplete);
    }
    let ready = phase == proto::SandboxPhase::Ready && meta.deletion_time.is_none();
    let mut row = base(sandbox.metadata.clone(), name, removing)?;
    use nemoclaw_openshell::fields::sandbox as sb;
    row.insert(sb::PROVIDER_NAMES_JSON.into(), inference);
    row.insert(sb::IMAGE.into(), image);
    row.insert(sb::DRIVER_CONFIG_JSON.into(), driver_config);
    row.insert(sb::GPU_COUNT.into(), gpu_count);
    row.insert(sb::CPU.into(), cpu);
    row.insert(sb::MEMORY.into(), memory);
    row.insert(sb::POLICY_JSON.into(), policy_input);
    row.insert(sb::LAUNCH_JSON.into(), launch_json);
    row.insert(POLICY_AUTHORITY.into(), authority.into());
    row.insert(POLICY_PROVENANCE.into(), provenance);
    // Empty until the loaded policy is observed.
    row.insert(POLICY_HASH.into(), String::new());
    // Empty unless OpenShell reports that the sandbox exited.
    row.insert(EXITED.into(), String::new());
    // Phase is used by active checks, but is not a Terraform schema attribute.
    Ok((row, ready, grants))
}
/// The sandbox attribute naming who authors its policy: empty for NemoClaw,
/// `apf` for APF's admission interceptor.
pub(crate) use nemoclaw_openshell::fields::POLICY_AUTHORITY;
/// The sandbox annotation recording [`POLICY_AUTHORITY`] at creation.
pub(crate) const POLICY_AUTHORITY_ANNOTATION: &str = "nemoclaw.nvidia.com/policy-authority";
/// The provenance APF records on each sandbox whose policy it admitted.
const APF_PROVENANCE: [&str; 5] = [
    "apf.nvidia.com/bundle-id",
    "apf.nvidia.com/signer-identity",
    "apf.nvidia.com/document-digest",
    "apf.nvidia.com/policy-version",
    APF_PROVENANCE_TOKEN,
];
/// APF's token for the policy it issued, new with each issue.
const APF_PROVENANCE_TOKEN: &str = "apf.nvidia.com/provenance-token";

/// Who authored an observed sandbox's policy, and for an APF-governed
/// sandbox, APF's provenance token: empty when APF's provenance is incomplete.
/// The token's signature is not verified here yet.
fn policy_authority(
    annotations: &std::collections::HashMap<String, String>,
) -> Result<(&'static str, String), ObservationError> {
    match annotations
        .get(POLICY_AUTHORITY_ANNOTATION)
        .map(String::as_str)
    {
        None => Ok(("", String::new())),
        Some("apf") => {
            let complete = APF_PROVENANCE
                .iter()
                .all(|key| annotations.get(*key).is_some_and(|v| !v.is_empty()));
            let token = annotations
                .get(APF_PROVENANCE_TOKEN)
                .filter(|_| complete)
                .cloned()
                .unwrap_or_default();
            Ok(("apf", token))
        }
        Some(_) => Err(ObservationError::BindingMismatch),
    }
}

/// Plan APF to issue its policy again to a governed sandbox whose loaded policy
/// was observed not to be the one APF issued: the reissued policy's token and
/// hash are unknown until apply. Carry them otherwise.
fn reissue_when_unproven(
    name: &str,
    prior: &nemoclaw_tofu::State,
) -> Option<tf_provider::value::Value<String>> {
    use tf_provider::value::Value;
    let governed = matches!(prior.get(POLICY_AUTHORITY), Some(Value::Value(a)) if a == "apf");
    match prior.get(POLICY_PROVENANCE) {
        Some(Value::Value(token)) if governed && token.is_empty() => Some(Value::Unknown),
        _ => nemoclaw_tofu::carry_prior(name, prior),
    }
}

/// The state attribute recording why OpenShell reports the sandbox exited:
/// its terminal phase, reason, and exit code. A sandbox that exited plans a
/// replacement.
pub(crate) use nemoclaw_openshell::fields::sandbox::EXITED;
/// The state attribute recording the loaded policy revision's hash.
pub(crate) use nemoclaw_openshell::fields::sandbox::POLICY_HASH;
/// The state attribute recording APF's provenance token for an APF-governed
/// sandbox's loaded policy. Empty when that policy is not the one APF issued,
/// which plans asking APF to issue it again.
pub(crate) use nemoclaw_openshell::fields::sandbox::POLICY_PROVENANCE;

/// Why a sandbox's latest policy revision isn't in force: the sandbox
/// refused it.
pub(crate) const POLICY_REFUSED: &str =
    "the sandbox failed to load its latest policy revision; apply a policy it can load";
/// Why a changed policy isn't in force after the sandbox refused it.
pub(crate) const POLICY_RESTORED: &str =
    "the sandbox failed to load the changed policy, so its previous policy was restored";

/// The hash of the loaded policy revision, once it keeps every declared rule.
/// `expected` is `None` when APF authored the policy: NemoClaw then declares
/// no rules, and only records the hash.
fn active_policy(
    response: proto::GetSandboxPolicyStatusResponse,
    expected: Option<&str>,
) -> Result<String, ObservationError> {
    let revision = response.revision.ok_or(ObservationError::Incomplete)?;
    // The sandbox's load error stays private, as its admission diagnostics do.
    if revision.status == proto::PolicyStatus::Failed as i32 {
        return Err(ObservationError::SandboxConfigurationRejected {
            reason: POLICY_REFUSED,
        });
    }
    let policy = revision
        .policy
        .as_ref()
        .ok_or(ObservationError::Incomplete)?;
    if response.active_version == 0
        || response.active_version != revision.version
        || revision.status != proto::PolicyStatus::Loaded as i32
        || revision.policy_hash.is_empty()
    {
        return Err(ObservationError::Incomplete);
    }
    if let Some(expected) = expected
        && !network::loaded_policy_contains(policy, expected)?
    {
        return Err(ObservationError::Incomplete);
    }
    Ok(revision.policy_hash)
}

async fn checked_sandbox_row_with<F>(
    response: proto::SandboxResponse,
    workspace: &str,
    name: &str,
    removing: bool,
    current: Option<&proto::SandboxPolicy>,
    check: impl FnOnce(Row) -> F,
) -> Result<(Row, bool, network::ClusterGrants), ObservationError>
where
    F: std::future::Future<Output = Result<network::ClusterGrants, ObservationError>>,
{
    let (mut row, ready, grants) = sandbox_row(response, name, removing, current)?;
    row.insert(
        nemoclaw_openshell::fields::WORKSPACE.into(),
        workspace.into(),
    );
    if !removing && check(row.clone()).await? != grants {
        return Err(ObservationError::BindingMismatch);
    }
    Ok((row, ready, grants))
}

mod mutation;
pub fn verify_identity(expected: &Row, observed: &Row) -> Result<(), ObservationError> {
    use nemoclaw_openshell::fields;
    for field in [fields::OWNER, fields::GENERATION] {
        if expected.get(field).is_none_or(String::is_empty)
            || expected.get(field) != observed.get(field)
        {
            return Err(ObservationError::BindingMismatch);
        }
    }
    if expected.get(fields::ID).is_some_and(|id| !id.is_empty())
        && expected.get(fields::ID) != observed.get(fields::ID)
    {
        return Err(ObservationError::BindingMismatch);
    }
    Ok(())
}

/// A profile's executables change in place only when its observation reported
/// them empty: the profile was missing, and recreating it leaves the
/// registration a sandbox attaches in place. Any other change replaces the
/// resource.
fn binaries_changes(field: &str, prior: &nemoclaw_tofu::State, _: &nemoclaw_tofu::State) -> bool {
    use tf_provider::value::Value;
    field == nemoclaw_openshell::fields::BINARIES_JSON
        && !matches!(prior.get(field), Some(Value::Null) | None)
        && !matches!(prior.get(field), Some(Value::Value(value)) if value.is_empty() || value == "[]")
}

/// An inference resource's replacement rule: authentication mode, then
/// executables.
fn inference_changes(
    field: &str,
    prior: &nemoclaw_tofu::State,
    proposed: &nemoclaw_tofu::State,
) -> bool {
    authentication_mode_changes(field, prior, proposed) || binaries_changes(field, prior, proposed)
}

/// Credential references rotate in place; adding or removing authentication
/// requires replacement.
fn authentication_mode_changes(
    field: &str,
    prior: &nemoclaw_tofu::State,
    proposed: &nemoclaw_tofu::State,
) -> bool {
    field == nemoclaw_openshell::fields::CREDENTIAL_ENV
        && authentication_mode(prior) != authentication_mode(proposed)
}

fn authentication_mode(state: &nemoclaw_tofu::State) -> Option<bool> {
    use nemoclaw_openshell::fields;
    use tf_provider::value::Value;
    let mut authenticated = false;
    for field in [fields::CREDENTIAL_ENV, fields::CREDENTIAL_SOURCE] {
        match state.get(field) {
            Some(Value::Unknown) => return None,
            Some(Value::Value(value)) => authenticated |= !value.is_empty(),
            Some(Value::Null) | None => {}
        }
    }
    Some(authenticated)
}

/// The registration a provider row registers: its name.
fn provider_registration(known: &Row, unknown: &[&str]) -> Option<String> {
    (!unknown.contains(&nemoclaw_openshell::fields::NAME)).then(|| {
        known
            .get(nemoclaw_openshell::fields::NAME)
            .cloned()
            .unwrap_or_default()
    })
}

/// The variable sandboxes see an inference registration's key in; empty for
/// a server that needs none.
fn inference_sandbox_env(known: &Row, unknown: &[&str]) -> Option<String> {
    use nemoclaw_openshell::fields;
    if [
        fields::NAME,
        fields::CREDENTIAL_ENV,
        fields::CREDENTIAL_SOURCE,
    ]
    .iter()
    .any(|field| unknown.contains(field))
    {
        return None;
    }
    let value = |field: &str| known.get(field).map(String::as_str).unwrap_or_default();
    let authenticated =
        !value(fields::CREDENTIAL_ENV).is_empty() || !value(fields::CREDENTIAL_SOURCE).is_empty();
    Some(if authenticated {
        nemoclaw_openshell::profile::inference_key_env(value(fields::NAME))
    } else {
        String::new()
    })
}

/// The digest of the credential value a registration holds, which NemoClaw
/// records when it registers the value, since OpenShell never reports it. A
/// plan that reads another value in the registration's credential variable,
/// or names another variable, leaves the digest unknown, and the registration
/// updates in place with the value. NemoClaw's deployment graph replaces the
/// sandboxes that attach the registration when the digest changes, so their
/// agents start with the value. Empty when the registration takes no
/// credential from a variable.
trait CredentialDigest {
    fn credential_digest(self) -> Self;
}
impl CredentialDigest for nemoclaw_tofu::Definition {
    fn credential_digest(self) -> Self {
        use credential::CREDENTIAL_DIGEST;
        self.computed(CREDENTIAL_DIGEST, credential::plan)
            .unknown_when_changed(
                CREDENTIAL_DIGEST,
                nemoclaw_openshell::fields::CREDENTIAL_ENV,
            )
            .optional(&[CREDENTIAL_DIGEST])
            .sensitive(&[CREDENTIAL_DIGEST])
    }
}

/// OpenShell objects and their planning rules.
pub fn definitions() -> [nemoclaw_tofu::Definition; 4] {
    use nemoclaw_openshell::fields::{self, api, inference, sandbox};
    use nemoclaw_tofu::Definition;
    [
        Definition::new(
            "workspace",
            &[fields::NAME, fields::OWNER, fields::GENERATION],
            &[],
        ),
        Definition::new(
            composite::API,
            &[
                fields::WORKSPACE,
                fields::NAME,
                fields::OWNER,
                fields::GENERATION,
                api::ENDPOINTS_JSON,
                fields::CREDENTIAL_ENV,
                fields::BINARIES_JSON,
                api::AUTH_STYLE,
                api::HEADER_NAME,
                api::PATH_TEMPLATE,
                fields::SANDBOX_ENV,
                POLICY_AUTHORITY,
                api::MCP_POLICY,
                api::REST_POLICY,
            ],
            &[fields::CREDENTIAL_ENV, fields::BINARIES_JSON],
        )
        .optional(&[
            api::ENDPOINTS_JSON,
            fields::CREDENTIAL_ENV,
            fields::BINARIES_JSON,
            api::AUTH_STYLE,
            api::HEADER_NAME,
            api::PATH_TEMPLATE,
            fields::SANDBOX_ENV,
            POLICY_AUTHORITY,
            api::MCP_POLICY,
            api::REST_POLICY,
        ])
        // Omission selects the default, not the previous value.
        .reset_when_omitted(&[
            api::ENDPOINTS_JSON,
            fields::CREDENTIAL_ENV,
            fields::BINARIES_JSON,
            api::AUTH_STYLE,
            api::HEADER_NAME,
            api::PATH_TEMPLATE,
            fields::SANDBOX_ENV,
            POLICY_AUTHORITY,
        ])
        .validate_inputs(composite::validate_api)
        .replaces(binaries_changes)
        .derived(fields::REGISTRATION, provider_registration)
        .credential_digest(),
        // An inference server's profile and registration, as one resource
        // whose owner is its workspace's and whose endpoint and credential
        // come from the server's ref. A rotated credential reference updates
        // in place, since OpenShell refuses to delete a registration a sandbox
        // attaches; adding or removing authentication, or any other change,
        // replaces them. The schema lists the server's fields and `binaries` as
        // optional, and plans require them: an observation reports them empty
        // when their half of the pair is missing, which shows as drift.
        Definition::new(
            composite::INFERENCE,
            &[
                fields::WORKSPACE,
                fields::NAME,
                fields::OWNER,
                fields::GENERATION,
                inference::ENDPOINT,
                fields::CREDENTIAL_ENV,
                fields::CREDENTIAL_SOURCE,
                inference::API,
                fields::BINARIES_JSON,
                inference::CLUSTER_SOURCE,
                POLICY_AUTHORITY,
            ],
            &[fields::CREDENTIAL_ENV, fields::BINARIES_JSON],
        )
        .optional(&[
            inference::ENDPOINT,
            fields::CREDENTIAL_ENV,
            fields::CREDENTIAL_SOURCE,
            fields::BINARIES_JSON,
            inference::CLUSTER_SOURCE,
            POLICY_AUTHORITY,
        ])
        // Omission selects the default, not the previous value.
        .reset_when_omitted(&[
            fields::CREDENTIAL_ENV,
            fields::CREDENTIAL_SOURCE,
            fields::BINARIES_JSON,
            inference::CLUSTER_SOURCE,
            POLICY_AUTHORITY,
        ])
        .validate_inputs(composite::validate_inference)
        .replaces(inference_changes)
        .derived(fields::REGISTRATION, provider_registration)
        .derived(fields::SANDBOX_ENV, inference_sandbox_env)
        .credential_digest(),
        Definition::new(
            "sandbox",
            &[
                fields::WORKSPACE,
                fields::NAME,
                fields::OWNER,
                fields::GENERATION,
                sandbox::IMAGE,
                sandbox::LAUNCH_JSON,
                sandbox::POLICY_JSON,
                sandbox::PROVIDER_NAMES_JSON,
                sandbox::DRIVER_CONFIG_JSON,
                sandbox::GPU_COUNT,
                sandbox::CPU,
                sandbox::MEMORY,
                POLICY_AUTHORITY,
                services::FIELD,
            ],
            // Service exposures change on the live sandbox, as `openshell
            // service expose` and `openshell service delete` change them, and
            // so do its network rules, as `openshell policy set` changes them.
            &[services::FIELD, sandbox::POLICY_JSON],
        )
        // Any other policy change replaces the sandbox.
        .replaces(network::policy_changes)
        // The policy hash is empty until the loaded policy is observed.
        .optional(&[
            POLICY_AUTHORITY,
            sandbox::POLICY_JSON,
            sandbox::PROVIDER_NAMES_JSON,
            sandbox::DRIVER_CONFIG_JSON,
            sandbox::GPU_COUNT,
            sandbox::CPU,
            sandbox::MEMORY,
            services::FIELD,
            POLICY_HASH,
            POLICY_PROVENANCE,
            EXITED,
        ])
        // Omission means NemoClaw authors the policy, not the previous value.
        .reset_when_omitted(&[POLICY_AUTHORITY])
        .validate_inputs(network::validate_sandbox_inputs)
        // The URLs the gateway reports for the exposures; changed exposures
        // report theirs when applied.
        .computed(services::URLS, nemoclaw_tofu::carry_prior)
        .unknown_when_changed(services::URLS, services::FIELD)
        // The loaded policy's hash, OpenShell's additions included; later
        // observations must find the same one. Network rules changed in place
        // load as a new revision, whose hash is known once applied.
        .computed(POLICY_HASH, reissue_when_unproven)
        .unknown_when_changed(POLICY_HASH, sandbox::POLICY_JSON)
        // APF's token for an APF-governed sandbox's loaded policy; a policy APF
        // did not issue is planned to be issued again in place, with a new
        // token and hash.
        .computed(POLICY_PROVENANCE, reissue_when_unproven)
        // OpenShell doesn't restart an exited sandbox, so it is replaced.
        .computed(EXITED, nemoclaw_tofu::replace_when_observed)
        .replace_on_change(&[EXITED]),
    ]
    .map(lifecycle_rules)
    .map(|mut definition| {
        // Each object names the gateway that holds it; the gateway does not
        // observe how it was reached, so rows carry the connection.
        let gateway = nemoclaw_openshell::GATEWAY_FIELDS.map(|(_, field)| field);
        definition.fields.extend(gateway);
        // Credential and TLS references rotate in place; another endpoint is
        // another gateway, which retained objects refuse.
        definition.mutable.extend(&gateway[1..]);
        definition.optional.extend(&gateway[1..]);
        definition.carried.extend(gateway);
        definition.structured = nemoclaw_openshell::structured_inputs(definition.kind);
        definition.export = nemoclaw_openshell::export(definition.kind);
        definition.references = nemoclaw_openshell::references(definition.kind);
        // Version 1 took refs instead of names; version 2 takes a generic
        // launch instead of a Fabric runtime binding. Earlier state is rejected.
        let definition = definition
            .schema_version(2)
            .generated(fields::GENERATION, nemoclaw_backend::generate_generation);
        // A sandbox belongs to its workspace's owner, which the provider
        // can't generate, so it's required. The workspace and credential
        // resources generate theirs or take their workspace's.
        if definition.kind == "sandbox" {
            definition
        } else {
            definition.generated(fields::OWNER, nemoclaw_backend::generate_owner)
        }
    })
}

/// Retained objects keep their bindings and refuse replacement.
fn lifecycle_rules(definition: nemoclaw_tofu::Definition) -> nemoclaw_tofu::Definition {
    use nemoclaw_openshell::{OpenShellLifecycle, openshell_lifecycle};
    use nemoclaw_tofu::Protection;
    match openshell_lifecycle(definition.kind) {
        // OpenTofu's prevent_destroy retains a workspace; generated graphs set
        // it. Without it, explicit teardown may delete the workspace.
        Some(OpenShellLifecycle::Retained) => definition
            .protect(Protection::UnlessDestroying)
            .refuse_replacement(),
        Some(OpenShellLifecycle::Reconstructible) | None => definition,
    }
}
