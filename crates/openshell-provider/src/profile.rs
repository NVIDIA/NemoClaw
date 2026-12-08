// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use nemoclaw_openshell::api::{MCP_POLICY, REST_POLICY};
use nemoclaw_openshell::fields::{self, api, inference as inference_fields, sandbox};

const BINARIES: &str = "nemoclaw.nvidia.com/binaries";
const ENDPOINT: &str = "nemoclaw.nvidia.com/endpoint";
const PROVIDER_TYPE: &str = "nemoclaw.nvidia.com/provider-type";
const AUTHENTICATED: &str = "nemoclaw.nvidia.com/authenticated";
const CLUSTER_SOURCE: &str = "nemoclaw.nvidia.com/cluster-source";
const CLUSTER_ADDRESSES: &str = "nemoclaw.nvidia.com/cluster-addresses";
const AUTH_STYLE: &str = "nemoclaw.nvidia.com/auth-style";
const HEADER_NAME: &str = "nemoclaw.nvidia.com/header-name";
const PATH_TEMPLATE: &str = "nemoclaw.nvidia.com/path-template";
const SANDBOX_ENV: &str = "nemoclaw.nvidia.com/sandbox-env";
const ENDPOINTS: &str = "nemoclaw.nvidia.com/endpoints";

/// Each ownership and definition field, and the profile annotation that carries it.
const FIELDS: [(&str, &str); 15] = [
    (fields::OWNER, OWNER),
    (fields::GENERATION, GENERATION),
    (fields::BINARIES_JSON, BINARIES),
    (inference_fields::ENDPOINT, ENDPOINT),
    (api::ENDPOINTS_JSON, ENDPOINTS),
    ("provider_type", PROVIDER_TYPE),
    ("authenticated", AUTHENTICATED),
    (inference_fields::CLUSTER_SOURCE, CLUSTER_SOURCE),
    ("cluster_addresses", CLUSTER_ADDRESSES),
    (api::AUTH_STYLE, AUTH_STYLE),
    (api::HEADER_NAME, HEADER_NAME),
    (api::PATH_TEMPLATE, PATH_TEMPLATE),
    (fields::SANDBOX_ENV, SANDBOX_ENV),
    (MCP_POLICY, "nemoclaw.nvidia.com/mcp-policy"),
    (REST_POLICY, "nemoclaw.nvidia.com/rest-policy"),
];

fn annotations(fields: Row) -> Result<std::collections::HashMap<String, String>, ObservationError> {
    fields
        .into_iter()
        .map(|(field, value)| {
            let (_, key) = FIELDS
                .iter()
                .find(|(name, _)| *name == field)
                .ok_or(ObservationError::Incomplete)?;
            Ok(((*key).into(), value))
        })
        .collect()
}

fn binaries(want: &Row) -> Result<Vec<proto::NetworkBinary>, ObservationError> {
    let paths: Vec<String> = serde_json::from_str(
        want.get(fields::BINARIES_JSON)
            .ok_or(ObservationError::Incomplete)?,
    )
    .map_err(|_| ObservationError::Query)?;
    if paths.is_empty()
        || paths.iter().any(|path| {
            !path.starts_with('/')
                || path.contains('\0')
                || path.split('/').any(|part| part == "..")
        })
    {
        return Err(ObservationError::Query);
    }
    Ok(paths
        .into_iter()
        .map(|path| proto::NetworkBinary { path })
        .collect())
}

pub(super) fn cluster_source(
    want: &Row,
    services: &dyn Services,
) -> Result<bool, ObservationError> {
    let Some(_) = want
        .get(inference_fields::CLUSTER_SOURCE)
        .filter(|source| !source.is_empty())
    else {
        return Ok(false);
    };
    services.validate_cluster_source(want)?;
    Ok(true)
}

fn native_definition(
    want: &Row,
    services: &dyn Services,
) -> Result<proto::ProviderProfile, ObservationError> {
    let name = want[fields::NAME]
        .strip_prefix("nemoclaw-inference-")
        .ok_or(ObservationError::Query)?;
    let authenticated = match want.get("authenticated").map(String::as_str) {
        Some("true") => true,
        Some("false") => false,
        _ => return Err(ObservationError::Query),
    };
    let kind = if want.get("provider_type").is_some_and(|s| s == "anthropic") {
        nemoclaw_openshell::profile::InferenceProviderKind::Anthropic
    } else {
        nemoclaw_openshell::profile::InferenceProviderKind::Openai
    };
    let cluster = cluster_source(want, services)?;
    let mut profile = if cluster {
        let addresses: Vec<std::net::IpAddr> = serde_json::from_str(
            want.get("cluster_addresses")
                .ok_or(ObservationError::Incomplete)?,
        )
        .map_err(|_| ObservationError::BindingMismatch)?;
        if addresses.is_empty() {
            return Err(ObservationError::Incomplete);
        }
        nemoclaw_openshell::profile::cluster_definition(
            name,
            &want[inference_fields::ENDPOINT],
            kind,
            authenticated,
            &addresses,
        )?
    } else {
        inference_profile(name, &want[inference_fields::ENDPOINT], kind, authenticated)?
    };
    profile.binaries = binaries(want)?;
    let mut metadata: Row = [
        fields::OWNER,
        fields::GENERATION,
        inference_fields::ENDPOINT,
        "provider_type",
        "authenticated",
        fields::BINARIES_JSON,
    ]
    .into_iter()
    .map(|key| (key.into(), want.get(key).cloned().unwrap_or_default()))
    .collect();
    if cluster {
        metadata.insert(
            inference_fields::CLUSTER_SOURCE.into(),
            want[inference_fields::CLUSTER_SOURCE].clone(),
        );
        metadata.insert(
            "cluster_addresses".into(),
            want["cluster_addresses"].clone(),
        );
    }
    profile.annotations = annotations(metadata)?;
    Ok(profile)
}

/// The observed field holding the variable an APF-served profile's credential
/// reaches the sandbox in.
pub(super) const APF_CREDENTIAL_VARIABLE: &str = "credential_variable";

/// The variable a profile's credential reaches the sandbox in, or empty for a
/// profile without one.
pub(super) fn credential_variable(profile: &proto::ProviderProfile) -> &str {
    profile
        .credentials
        .first()
        .and_then(|c| c.env_vars.first())
        .map(String::as_str)
        .unwrap_or_default()
}

/// The variable NemoClaw tells the agent to read the credential of the profile
/// half `want` from: the inference key when authenticated, or the API key.
/// Empty when the profile needs no credential.
pub(super) fn apf_credential_variable(want: &Row) -> Result<String, ObservationError> {
    let name = want
        .get(fields::NAME)
        .map(String::as_str)
        .unwrap_or_default();
    if let Some(registration) = name.strip_prefix("nemoclaw-inference-") {
        return Ok(match want.get("authenticated").map(String::as_str) {
            Some("true") => nemoclaw_openshell::profile::inference_key_env(registration),
            _ => String::new(),
        });
    }
    let api = name
        .strip_prefix("nemoclaw-api-")
        .ok_or(ObservationError::Query)?;
    Ok(
        match want.get(fields::SANDBOX_ENV).filter(|env| !env.is_empty()) {
            Some(env) => env.clone(),
            None => nemoclaw_openshell::api::credential_key(api),
        },
    )
}

pub(super) fn api_definition(want: &Row) -> Result<proto::ProviderProfile, ObservationError> {
    let name = want[fields::NAME]
        .strip_prefix("nemoclaw-api-")
        .ok_or(ObservationError::Query)?;
    let mcp = want.get(MCP_POLICY).map(String::as_str).unwrap_or_default();
    let rest = want
        .get(REST_POLICY)
        .map(String::as_str)
        .unwrap_or_default();
    let sandbox_env = want
        .get(fields::SANDBOX_ENV)
        .map(String::as_str)
        .unwrap_or_default();
    let path_template = want
        .get(api::PATH_TEMPLATE)
        .map(String::as_str)
        .unwrap_or_default();
    let mut profile = nemoclaw_openshell::api::definition(
        name,
        &nemoclaw_openshell::api::endpoints(&want[api::ENDPOINTS_JSON])?,
        &want[api::AUTH_STYLE],
        &want[api::HEADER_NAME],
        path_template,
        nemoclaw_openshell::api::Rules::from_fields(mcp, rest)?,
        sandbox_env,
    )?;
    profile.binaries = binaries(want)?;
    // A default variable name is recorded as no annotation at all.
    let metadata = [
        fields::OWNER,
        fields::GENERATION,
        api::ENDPOINTS_JSON,
        fields::BINARIES_JSON,
        api::AUTH_STYLE,
        api::HEADER_NAME,
    ]
    .into_iter()
    .map(|field| (field.into(), want[field].clone()))
    .chain((!mcp.is_empty()).then(|| (MCP_POLICY.into(), mcp.into())))
    .chain((!rest.is_empty()).then(|| (REST_POLICY.into(), rest.into())))
    .chain((!sandbox_env.is_empty()).then(|| (fields::SANDBOX_ENV.into(), sandbox_env.into())))
    // A profile without a path placement records no annotation, as before.
    .chain((!path_template.is_empty()).then(|| (api::PATH_TEMPLATE.into(), path_template.into())))
    .collect();
    profile.annotations = annotations(metadata)?;
    Ok(profile)
}

fn row(
    mut profile: proto::ProviderProfile,
    workspace: &str,
    name: &str,
    catalog_entry: bool,
    services: &dyn Services,
) -> Result<Row, ObservationError> {
    let metadata: Row = FIELDS
        .iter()
        .filter_map(|(field, key)| {
            let value = profile.annotations.get(*key)?;
            Some(((*field).into(), value.clone()))
        })
        .collect();
    let owner = metadata.get(fields::OWNER).cloned().unwrap_or_default();
    let generation = metadata
        .get(fields::GENERATION)
        .cloned()
        .unwrap_or_default();
    let is_api = name.starts_with("nemoclaw-api-");
    if (!name.starts_with("nemoclaw-inference-") && !is_api)
        || profile.id != name
        || profile.resource_version == 0
        || if catalog_entry {
            profile.source != "user" || profile.scope != "workspace"
        } else {
            !profile.source.is_empty() || !profile.scope.is_empty()
        }
        || owner.is_empty()
        || generation.is_empty()
    {
        return Err(ObservationError::BindingMismatch);
    }
    let id = format!("{workspace}/{name}/{}", profile.resource_version);
    profile.resource_version = 0;
    profile.source.clear();
    profile.scope.clear();
    let mut row_fields: Row = [
        inference_fields::ENDPOINT,
        "provider_type",
        "authenticated",
        inference_fields::CLUSTER_SOURCE,
    ]
    .map(|key| (key.into(), String::new()))
    .into();
    row_fields.extend([
        (fields::NAME.into(), name.into()),
        (fields::OWNER.into(), owner.clone()),
        (fields::GENERATION.into(), generation.clone()),
        (
            fields::BINARIES_JSON.into(),
            metadata
                .get(fields::BINARIES_JSON)
                .cloned()
                .ok_or(ObservationError::Incomplete)?,
        ),
    ]);
    let expected = if is_api {
        for policy in [MCP_POLICY, REST_POLICY] {
            if let Some(rules) = metadata.get(policy) {
                row_fields.insert(policy.into(), rules.clone());
            }
        }
        // Empty means the derived variable name, or no path placement.
        for field in [fields::SANDBOX_ENV, api::PATH_TEMPLATE] {
            row_fields.insert(
                field.into(),
                metadata.get(field).cloned().unwrap_or_default(),
            );
        }
        row_fields.remove(inference_fields::ENDPOINT);
        for field in [api::ENDPOINTS_JSON, api::AUTH_STYLE, api::HEADER_NAME] {
            row_fields.insert(
                field.into(),
                metadata
                    .get(field)
                    .cloned()
                    .ok_or(ObservationError::Incomplete)?,
            );
        }
        api_definition(&row_fields)?
    } else {
        row_fields.extend([
            (fields::NAME.into(), name.into()),
            (fields::OWNER.into(), owner.clone()),
            (fields::GENERATION.into(), generation.clone()),
        ]);
        for key in [inference_fields::ENDPOINT, "provider_type", "authenticated"] {
            row_fields.insert(
                key.into(),
                metadata
                    .get(key)
                    .cloned()
                    .ok_or(ObservationError::Incomplete)?,
            );
        }
        if let Some(source) = metadata.get(inference_fields::CLUSTER_SOURCE) {
            row_fields.insert(inference_fields::CLUSTER_SOURCE.into(), source.clone());
            row_fields.insert(
                "cluster_addresses".into(),
                metadata
                    .get("cluster_addresses")
                    .cloned()
                    .ok_or(ObservationError::Incomplete)?,
            );
        }
        native_definition(&row_fields, services)?
    };
    if profile != expected {
        return Err(ObservationError::BindingMismatch);
    }
    row_fields.remove("cluster_addresses");
    row_fields.extend(
        [
            (fields::ID, id),
            (fields::NAME, name.into()),
            (fields::WORKSPACE, workspace.into()),
            (fields::OWNER, owner),
            (fields::GENERATION, generation),
        ]
        .into_iter()
        .map(|(k, v)| (k.into(), v)),
    );
    Ok(row_fields)
}
async fn checked_profile_row_with<F>(
    profile: proto::ProviderProfile,
    workspace: &str,
    name: &str,
    catalog_entry: bool,
    removing: bool,
    services: &dyn Services,
    check: impl FnOnce(Row) -> F,
) -> Result<Row, ObservationError>
where
    F: std::future::Future<Output = Result<Vec<std::net::IpAddr>, ObservationError>>,
{
    let fields = row(profile.clone(), workspace, name, catalog_entry, services)?;
    if !removing && cluster_source(&fields, services)? {
        let addresses = check(fields.clone()).await?;
        let mut current = fields.clone();
        current.insert(
            "cluster_addresses".into(),
            serde_json::to_string(&addresses).map_err(|_| ObservationError::Incomplete)?,
        );
        if native_definition(&current, services)?.endpoints != profile.endpoints {
            return Err(ObservationError::BindingMismatch);
        }
    }
    Ok(fields)
}

impl ConnectedOpenShellGateway {
    pub(super) async fn sandbox_cluster_grants(
        &self,
        want: &Row,
    ) -> Result<network::ClusterGrants, ObservationError> {
        let input = network::policy_input(want)?;
        let mut grants = network::ClusterGrants::new();
        for name in &input.cluster_grants {
            let profile = self
                .client
                .raw_grpc()
                .get_provider_profile(self.request(proto::GetProviderProfileRequest {
                    id: name.clone(),
                    workspace_scope: Some(proto::workspace_selector(&want[fields::WORKSPACE])),
                }))
                .await
                .map_err(|error| remote_error(&error))?
                .into_inner()
                .profile
                .ok_or(ObservationError::Incomplete)?;
            let fields = self
                .checked_profile_row(profile.clone(), &want[fields::WORKSPACE], name, true, false)
                .await?;
            grants.insert(
                name.clone(),
                cluster_grant(want, name, &profile, &fields, self.services.as_ref())?,
            );
        }
        network::granted_row_policy(want, &grants)?;
        Ok(grants)
    }
    async fn checked_profile_row(
        &self,
        profile: proto::ProviderProfile,
        workspace: &str,
        name: &str,
        catalog_entry: bool,
        removing: bool,
    ) -> Result<Row, ObservationError> {
        checked_profile_row_with(
            profile,
            workspace,
            name,
            catalog_entry,
            removing,
            self.services.as_ref(),
            |fields| async move { self.services.cluster_addresses(&fields).await },
        )
        .await
    }

    /// The profile OpenShell holds under `name`, if any.
    async fn fetch_profile(
        &self,
        workspace: &str,
        name: &str,
    ) -> Result<Option<proto::ProviderProfile>, ObservationError> {
        authoritative(
            self.client
                .raw_grpc()
                .get_provider_profile(self.request(proto::GetProviderProfileRequest {
                    id: name.into(),
                    workspace_scope: Some(proto::workspace_selector(workspace)),
                }))
                .await,
        )?
        .map(|response| response.profile.ok_or(ObservationError::Incomplete))
        .transpose()
    }

    pub(super) async fn observe_profile(
        &self,
        workspace: &str,
        name: &str,
        removing: bool,
    ) -> Result<Option<Row>, ObservationError> {
        match self.fetch_profile(workspace, name).await? {
            Some(profile) => self
                .checked_profile_row(profile, workspace, name, true, removing)
                .await
                .map(Some),
            None => Ok(None),
        }
    }
    /// The profile APF's interceptor serves under `name`. OpenShell sets a
    /// profile's source, so an interceptor source means the gateway took it
    /// from an interceptor's snapshot, not from an import. Its content is
    /// APF's, verified by APF; NemoClaw reads at most one credential from it,
    /// which [`apf_credential_variable`] says where to find.
    pub(super) async fn apf_profile(
        &self,
        workspace: &str,
        name: &str,
    ) -> Result<Option<proto::ProviderProfile>, ObservationError> {
        let Some(profile) = self.fetch_profile(workspace, name).await? else {
            return Ok(None);
        };
        if profile.id != name
            || !profile.source.starts_with("interceptor/")
            || profile.credentials.len() > 1
            || profile.credentials.iter().any(|c| c.env_vars.len() != 1)
        {
            return Err(ObservationError::BindingMismatch);
        }
        Ok(Some(profile))
    }

    /// [`Self::apf_profile`] as the profile half of a credential resource.
    pub(super) async fn observe_apf_profile(
        &self,
        workspace: &str,
        name: &str,
    ) -> Result<Option<Row>, ObservationError> {
        Ok(self.apf_profile(workspace, name).await?.map(|profile| {
            [
                (
                    fields::ID.into(),
                    format!("{}/{}", profile.source, profile.id),
                ),
                (fields::NAME.into(), profile.id.clone()),
                (fields::WORKSPACE.into(), workspace.into()),
                (
                    APF_CREDENTIAL_VARIABLE.into(),
                    credential_variable(&profile).into(),
                ),
            ]
            .into()
        }))
    }

    pub(super) async fn create_profile(&self, want: &Row) -> Result<String, ObservationError> {
        let is_api = want[fields::NAME].starts_with("nemoclaw-api-");
        if !is_api && !want[fields::NAME].starts_with("nemoclaw-inference-") {
            return Err(ObservationError::Query);
        }
        let mut observed = want.clone();
        if cluster_source(want, self.services.as_ref())? {
            let addresses = self.services.cluster_addresses(want).await?;
            observed.insert(
                "cluster_addresses".into(),
                serde_json::to_string(&addresses).map_err(|_| ObservationError::Incomplete)?,
            );
        }
        let response = crate::creation::create(
            proto::ImportProviderProfilesRequest {
                workspace_scope: Some(proto::workspace_selector(&want[fields::WORKSPACE])),
                profiles: vec![proto::ProviderProfileImportItem {
                    profile: Some(if is_api {
                        api_definition(want)?
                    } else {
                        native_definition(&observed, self.services.as_ref())?
                    }),
                    source: "NemoClaw".into(),
                }],
                ..Default::default()
            },
            self.retry_window,
            remote_error,
            |message| {
                let (mut client, request) = (self.client.raw_grpc(), self.request(message));
                async move { Ok(client.import_provider_profiles(request).await?.into_inner()) }
            },
        )
        .await?;
        if !response.imported || response.profiles.len() != 1 {
            return Err(ObservationError::Incomplete);
        }
        let row = self
            .checked_profile_row(
                response.profiles.into_iter().next().unwrap(),
                &want[fields::WORKSPACE],
                &want[fields::NAME],
                false,
                false,
            )
            .await?;
        verify_identity(want, &row)?;
        Ok(row[fields::ID].clone())
    }
}

fn cluster_grant(
    want: &Row,
    name: &str,
    profile: &proto::ProviderProfile,
    row_fields: &Row,
    services: &dyn Services,
) -> Result<Vec<String>, ObservationError> {
    if want.get(fields::OWNER) != row_fields.get(fields::OWNER)
        || !cluster_source(row_fields, services)?
        || profile.id != name
    {
        return Err(ObservationError::BindingMismatch);
    }
    let provider = name
        .strip_prefix("nemoclaw-inference-")
        .ok_or(ObservationError::BindingMismatch)?;
    if !inference::provider_names(&want[sandbox::PROVIDER_NAMES_JSON])?
        .iter()
        .any(|name| name == provider)
    {
        return Err(ObservationError::BindingMismatch);
    }
    let policy = row_policy(want)?;
    let rule = policy
        .network_policies
        .get(name)
        .ok_or(ObservationError::BindingMismatch)?;
    if rule.endpoints.len() != 1 || profile.endpoints.len() != 1 {
        return Err(ObservationError::BindingMismatch);
    }
    let mut endpoint = profile.endpoints[0].clone();
    let addresses = std::mem::take(&mut endpoint.allowed_ips);
    if endpoint != rule.endpoints[0] {
        return Err(ObservationError::BindingMismatch);
    }
    Ok(addresses)
}

#[cfg(test)]
mod tests {
    use super::*;
    use prost::Message;

    #[test]
    fn unsupported_profile_metadata_returns_an_error_instead_of_panicking() {
        let result = std::panic::catch_unwind(|| {
            annotations(Row::from([("unknown_field".into(), "value".into())]))
        });
        assert!(
            result.is_ok(),
            "unsupported metadata must return an observation error"
        );
        assert_eq!(result.unwrap(), Err(ObservationError::Incomplete));
    }
    fn native_fields(kind: &str, authenticated: bool) -> Row {
        [
            ("binaries_json", r#"["/srv/python3.99","/srv/bun"]"#),
            ("name", "nemoclaw-inference-test"),
            ("owner", "deployment"),
            ("generation", "generation"),
            ("endpoint", "https://inference.example.com/v1"),
            ("provider_type", kind),
            (
                "authenticated",
                if authenticated { "true" } else { "false" },
            ),
        ]
        .into_iter()
        .map(|(key, value)| (key.into(), value.into()))
        .collect()
    }

    /// The fields of an API profile that sends its key only with the requests
    /// its REST rules list.
    fn rest_api_fields() -> Row {
        let mut fields = native_fields("", true);
        fields.insert("name".into(), "nemoclaw-api-search".into());
        fields.insert(
            "endpoints_json".into(),
            r#"["https://api.search.brave.com"]"#.into(),
        );
        fields.insert("auth_style".into(), "header".into());
        fields.insert("header_name".into(), "X-Subscription-Token".into());
        fields.insert(
            nemoclaw_openshell::api::REST_POLICY.into(),
            r#"{"rules":[{"allow":{"method":"GET","path":"/res/v1/web/search"}}]}"#.into(),
        );
        fields
    }

    #[test]
    fn executable_grants_require_observed_paths_and_reject_live_broadening() {
        for encoded in ["[]", "{}", r#"["python"]"#, r#"["/srv/../bin/python"]"#] {
            let mut want = native_fields("", true);
            want.insert("binaries_json".into(), encoded.into());
            assert!(native_definition(&want, &DockerServices).is_err());
            let mut api = rest_api_fields();
            api.insert("binaries_json".into(), encoded.into());
            assert!(api_definition(&api).is_err());
        }
        let mut profile = native_definition(&native_fields("", true), &DockerServices).unwrap();
        assert_eq!(
            profile
                .binaries
                .iter()
                .map(|binary| binary.path.as_str())
                .collect::<Vec<_>>(),
            ["/srv/python3.99", "/srv/bun"]
        );
        profile.resource_version = 1;
        profile.source = "user".into();
        profile.scope = "workspace".into();
        assert!(
            row(
                profile.clone(),
                "workspace",
                &profile.id,
                true,
                &DockerServices
            )
            .is_ok()
        );
        profile.binaries.clear();
        assert!(
            row(
                profile.clone(),
                "workspace",
                &profile.id,
                true,
                &DockerServices
            )
            .is_err()
        );
    }

    #[test]
    fn imported_profiles_survive_wire_round_trips() {
        let mut profiles = vec![api_definition(&rest_api_fields()).unwrap()];
        for kind in ["", "anthropic"] {
            for authenticated in [false, true] {
                profiles.push(
                    native_definition(&native_fields(kind, authenticated), &DockerServices)
                        .unwrap(),
                );
            }
        }
        for mut profile in profiles {
            profile.resource_version = 1;
            profile.source = "user".into();
            profile.scope = "workspace".into();
            let bytes = profile.encode_to_vec();
            for _ in 0..64 {
                let decoded = proto::ProviderProfile::decode(bytes.as_slice()).unwrap();
                let observed =
                    row(decoded, "workspace", &profile.id, true, &DockerServices).unwrap();
                assert_eq!(observed["owner"], "deployment");
                assert_eq!(observed["generation"], "generation");
                assert_eq!(observed["id"], format!("workspace/{}/1", profile.id));
            }
        }
    }

    #[test]
    fn profile_observation_rejects_missing_ambiguous_or_foreign_metadata() {
        let want = native_fields("", true);
        let mut profile = native_definition(&want, &DockerServices).unwrap();
        profile.resource_version = 1;
        profile.source = "user".into();
        profile.scope = "workspace".into();
        let observed = row(
            profile.clone(),
            "workspace",
            &profile.id,
            true,
            &DockerServices,
        )
        .unwrap();
        verify_identity(&want, &observed).unwrap();
        for key in [
            OWNER,
            GENERATION,
            BINARIES,
            ENDPOINT,
            PROVIDER_TYPE,
            AUTHENTICATED,
        ] {
            let mut missing = profile.clone();
            assert!(missing.annotations.remove(key).is_some(), "{key}");
            assert!(
                row(missing, "workspace", &profile.id, true, &DockerServices).is_err(),
                "missing {key}"
            );
        }
        for value in ["", "{}", "null", "not JSON", "[7]"] {
            let mut malformed = profile.clone();
            malformed.annotations.insert(BINARIES.into(), value.into());
            assert!(row(malformed, "workspace", &profile.id, true, &DockerServices).is_err());
        }
        let mut unknown = profile.clone();
        unknown
            .annotations
            .insert("nemoclaw.nvidia.com/unexpected".into(), "value".into());
        assert!(row(unknown, "workspace", &profile.id, true, &DockerServices).is_err());
        for key in [OWNER, GENERATION] {
            let mut foreign = profile.clone();
            foreign
                .annotations
                .insert(key.into(), "someone-else".into());
            let observed = row(foreign, "workspace", &profile.id, true, &DockerServices).unwrap();
            assert_eq!(
                verify_identity(&want, &observed),
                Err(ObservationError::BindingMismatch)
            );
        }
    }

    #[test]
    fn api_profiles_round_trip_legacy_rest_and_enforced_mcp() {
        let mut want = native_fields("", true);
        want.insert("name".into(), "nemoclaw-api-booking".into());
        want.insert(
            "endpoints_json".into(),
            r#"["http://10.42.0.7:8080/mcp/"]"#.into(),
        );
        want.insert("auth_style".into(), String::new());
        want.insert("header_name".into(), String::new());

        let mut legacy = api_definition(&want).unwrap();
        want.insert(MCP_POLICY.into(), String::new());
        assert_eq!(api_definition(&want).unwrap(), legacy);
        assert_eq!(legacy.endpoints[0].protocol, "rest");
        assert_eq!(legacy.endpoints[0].path, "/mcp/**");
        legacy.resource_version = 1;
        legacy.source = "user".into();
        legacy.scope = "workspace".into();
        assert!(
            !row(legacy, "workspace", &want["name"], true, &DockerServices)
                .unwrap()
                .contains_key(MCP_POLICY)
        );

        // A chosen variable name survives the round trip; the default reads back empty.
        let mut named = want.clone();
        named.insert("sandbox_env".into(), "NVIDIA_API_KEY".into());
        let mut chosen = api_definition(&named).unwrap();
        chosen.resource_version = 1;
        chosen.source = "user".into();
        chosen.scope = "workspace".into();
        assert_eq!(
            row(chosen, "workspace", &want["name"], true, &DockerServices).unwrap()["sandbox_env"],
            "NVIDIA_API_KEY"
        );

        want.insert(MCP_POLICY.into(), r#"{"rules":[]}"#.into());
        assert!(api_definition(&want).is_err());
        let mcp = r#"{"rules":[{"allow":{"method":"tools/call","tool":"get_quote"}}]}"#;
        want.insert(MCP_POLICY.into(), mcp.into());
        let mut profile = api_definition(&want).unwrap();
        let [endpoint] = profile.endpoints.as_slice() else {
            panic!("expected one endpoint");
        };
        assert_eq!(endpoint.protocol, "mcp");
        assert_eq!(endpoint.path, "/mcp/");
        assert_eq!(endpoint.allowed_ips, ["10.42.0.7/32"]);
        assert_eq!(
            endpoint.enforcement(),
            proto::NetworkEnforcementMode::Enforce
        );
        assert_eq!(endpoint.access(), proto::NetworkAccessPreset::Unspecified);
        assert_eq!(endpoint.rules.len(), 1);
        profile.resource_version = 1;
        profile.source = "user".into();
        profile.scope = "workspace".into();
        let read = |profile| row(profile, "workspace", &want["name"], true, &DockerServices);
        assert_eq!(read(profile.clone()).unwrap()[MCP_POLICY], mcp);
        profile.endpoints[0].rules.clear();
        assert_eq!(read(profile), Err(ObservationError::BindingMismatch));
    }

    #[test]
    fn api_profiles_round_trip_enforced_rest_rules_and_refuse_both_policies() {
        use nemoclaw_openshell::api::REST_POLICY;
        let mut want = native_fields("", true);
        want.insert("name".into(), "nemoclaw-api-search".into());
        want.insert(
            "endpoints_json".into(),
            r#"["https://api.search.brave.com"]"#.into(),
        );
        want.insert("auth_style".into(), "header".into());
        want.insert("header_name".into(), "X-Subscription-Token".into());
        let rest = r#"{"rules":[{"allow":{"method":"GET","path":"/res/v1/web/search"}}]}"#;
        want.insert(REST_POLICY.into(), rest.into());
        let mut profile = api_definition(&want).unwrap();
        let [endpoint] = profile.endpoints.as_slice() else {
            panic!("expected one endpoint");
        };
        assert_eq!(endpoint.protocol, "rest");
        assert_eq!(
            endpoint.enforcement(),
            proto::NetworkEnforcementMode::Enforce
        );
        assert_eq!(endpoint.rules.len(), 1);
        profile.resource_version = 1;
        profile.source = "user".into();
        profile.scope = "workspace".into();
        let read = |profile| row(profile, "workspace", &want["name"], true, &DockerServices);
        let observed = read(profile.clone()).unwrap();
        assert_eq!(observed[REST_POLICY], rest);
        assert!(!observed.contains_key(MCP_POLICY));
        profile.endpoints[0].rules.clear();
        assert_eq!(read(profile), Err(ObservationError::BindingMismatch));

        let mut both = want.clone();
        both.insert(
            MCP_POLICY.into(),
            r#"{"rules":[{"allow":{"method":"tools/call","tool":"x"}}]}"#.into(),
        );
        assert!(api_definition(&both).is_err());
    }

    #[test]
    fn profile_metadata_is_one_annotation_per_field() {
        let native = native_definition(&native_fields("anthropic", true), &DockerServices).unwrap();
        assert_eq!(
            native.annotations,
            [
                (OWNER, "deployment"),
                (GENERATION, "generation"),
                (BINARIES, r#"["/srv/python3.99","/srv/bun"]"#),
                (ENDPOINT, "https://inference.example.com/v1"),
                (PROVIDER_TYPE, "anthropic"),
                (AUTHENTICATED, "true"),
            ]
            .map(|(key, value)| (key.to_owned(), value.to_owned()))
            .into()
        );
    }

    const FIXTURE_CLUSTER_SOURCE: &str = "fixture-cluster-source";
    const CLUSTER_ENDPOINT: &str = "http://model.agents.svc.cluster.local:8000/v1";

    /// Accepts only the fixture cluster source; tests supply observed addresses.
    struct ClusterServices;

    #[async_trait::async_trait]
    impl Services for ClusterServices {
        fn validate_credential_source(
            &self,
            _: &str,
            _: &str,
            _: &str,
        ) -> Result<(), ObservationError> {
            Err(ObservationError::Incomplete)
        }

        async fn resolve_credential_source(
            &self,
            _: &str,
            _: &str,
            _: &str,
        ) -> Result<String, ObservationError> {
            panic!("profile tests must not resolve credentials")
        }

        fn validate_cluster_source(&self, fields: &Row) -> Result<(), ObservationError> {
            if fields.get("cluster_source").map(String::as_str) == Some(FIXTURE_CLUSTER_SOURCE)
                && fields.get("owner").is_some_and(|owner| !owner.is_empty())
            {
                Ok(())
            } else {
                Err(ObservationError::BindingMismatch)
            }
        }

        async fn cluster_addresses(
            &self,
            _: &Row,
        ) -> Result<Vec<std::net::IpAddr>, ObservationError> {
            panic!("profile tests must supply observed addresses explicitly")
        }
    }

    /// A sandbox whose managed inference rule takes its addresses from the
    /// cluster profile it uses, and that profile's desired fields.
    fn cluster_case() -> (Row, Row) {
        let rows = nemoclaw_test_fixtures::openshell::contract_rows("fabric-openclaw");
        let row = |kind: &str| {
            rows.iter()
                .find(|(name, _)| *name == kind)
                .unwrap()
                .1
                .clone()
        };
        let mut fields = row("provider_profile");
        fields.insert("endpoint".into(), CLUSTER_ENDPOINT.into());
        fields.insert("cluster_source".into(), FIXTURE_CLUSTER_SOURCE.into());
        fields.insert(
            "cluster_addresses".into(),
            r#"["10.96.0.42","fd00::42"]"#.into(),
        );
        let mut sandbox = row("sandbox");
        let mut policy: serde_json::Value = serde_json::from_str(&sandbox["policy_json"]).unwrap();
        let grant = policy["managed"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|rule| rule["name"] == fields["name"].as_str())
            .unwrap();
        let endpoint = &mut grant["endpoints"][0];
        endpoint["host"] = "model.agents.svc.cluster.local".into();
        endpoint["port"] = 8000.into();
        endpoint["allowed_ips"] = serde_json::json!([]);
        policy["cluster_grants"] = serde_json::json!([fields["name"]]);
        sandbox.insert("policy_json".into(), policy.to_string());
        (sandbox, fields)
    }

    #[test]
    fn docker_services_reject_cluster_profiles() {
        let (_, fields) = cluster_case();
        assert_eq!(
            native_definition(&fields, &DockerServices).err(),
            Some(ObservationError::BindingMismatch)
        );
    }

    #[test]
    fn owned_cluster_profiles_grant_exact_observed_addresses_and_reject_others() {
        let (_, fields) = cluster_case();
        let mut profile = native_definition(&fields, &ClusterServices).unwrap();
        assert_eq!(
            profile.endpoints[0].allowed_ips,
            ["10.96.0.42/32", "fd00::42/128"]
        );
        assert_eq!(profile.annotations[CLUSTER_SOURCE], FIXTURE_CLUSTER_SOURCE);
        profile.resource_version = 1;
        profile.source = "user".into();
        profile.scope = "workspace".into();
        let observed = row(
            profile.clone(),
            "workspace",
            &profile.id,
            true,
            &ClusterServices,
        )
        .unwrap();
        assert_eq!(observed["cluster_source"], FIXTURE_CLUSTER_SOURCE);
        assert!(!observed.contains_key("cluster_addresses"));
        for addresses in [
            r#"[]"#,
            r#"["255.255.255.255"]"#,
            r#"["::ffff:127.0.0.1"]"#,
            r#"["::ffff:10.0.0.1"]"#,
            r#"["10.0.0.0/8"]"#,
        ] {
            let mut want = fields.clone();
            want.insert("cluster_addresses".into(), addresses.into());
            assert!(
                native_definition(&want, &ClusterServices).is_err(),
                "{addresses}"
            );
        }
        let mut missing = fields.clone();
        missing.remove("cluster_addresses");
        assert!(native_definition(&missing, &ClusterServices).is_err());
        let mut broader = profile.clone();
        broader.endpoints[0].allowed_ips = vec!["10.0.0.0/8".into()];
        assert!(row(broader, "workspace", &profile.id, true, &ClusterServices).is_err());
    }

    #[test]
    fn cluster_grants_resolve_the_endpoint_ambiguity_with_the_provider_profile() {
        let (sandbox, fields) = cluster_case();
        let profile = native_definition(&fields, &ClusterServices).unwrap();
        let grants = [(profile.id.clone(), profile.endpoints[0].allowed_ips.clone())].into();
        let layer = openshell_policy::ProviderPolicyLayer {
            rule_name: "_provider_fixture".into(),
            rule: proto::NetworkPolicyRule {
                name: "_provider_fixture".into(),
                endpoints: profile.endpoints,
                binaries: profile.binaries,
            },
        };
        let ungranted = openshell_policy::compose_effective_policy(
            &row_policy(&sandbox).unwrap(),
            std::slice::from_ref(&layer),
        );
        assert_eq!(
            openshell_policy::find_endpoint_ambiguities(&ungranted).len(),
            1
        );
        let request = connected::create_sandbox_request(&sandbox, &grants).unwrap();
        let actual = request.spec.unwrap().policy.unwrap();
        let effective = openshell_policy::compose_effective_policy(&actual, &[layer]);
        let conflicts = openshell_policy::find_endpoint_ambiguities(&effective);
        assert!(conflicts.is_empty(), "{conflicts:?}");
    }

    #[tokio::test]
    async fn profile_removal_validates_recorded_grants_when_the_service_is_absent() {
        let (_, fields) = cluster_case();
        let mut profile = native_definition(&fields, &ClusterServices).unwrap();
        profile.resource_version = 1;
        profile.source = "user".into();
        profile.scope = "workspace".into();
        let check = |profile: proto::ProviderProfile, removing, observed| async move {
            let id = profile.id.clone();
            checked_profile_row_with(
                profile,
                "workspace",
                &id,
                true,
                removing,
                &ClusterServices,
                |_| async { observed },
            )
            .await
        };
        let absent = Err(ObservationError::BindingMismatch);
        assert!(check(profile.clone(), false, absent.clone()).await.is_err());
        assert!(check(profile.clone(), true, absent.clone()).await.is_ok());
        let moved = Ok(vec!["10.96.0.43".parse().unwrap()]);
        assert_eq!(
            check(profile.clone(), false, moved).await.err(),
            Some(ObservationError::BindingMismatch)
        );
        profile.endpoints[0].allowed_ips = vec!["10.0.0.0/8".into()];
        assert!(check(profile, true, absent).await.is_err());
    }

    #[test]
    fn cluster_sandbox_grants_require_the_matching_owned_profile_and_exact_host_addresses() {
        let (sandbox, fields) = cluster_case();
        let profile = native_definition(&fields, &ClusterServices).unwrap();
        let addresses =
            cluster_grant(&sandbox, &profile.id, &profile, &fields, &ClusterServices).unwrap();
        let grants: network::ClusterGrants = [(profile.id.clone(), addresses)].into();
        assert!(connected::create_sandbox_request(&sandbox, &grants).is_ok());
        for replacement in [
            vec![],
            vec!["10.0.0.0/8".into()],
            vec!["::ffff:10.0.0.1/128".into()],
            vec!["255.255.255.255/32".into()],
            vec![
                "10.96.0.42/32".into(),
                "10.96.0.43/32".into(),
                "10.96.0.44/32".into(),
            ],
            vec!["10.96.0.42/32".into(), "10.96.0.42/32".into()],
        ] {
            let mut bad = grants.clone();
            bad.insert(profile.id.clone(), replacement);
            assert!(connected::create_sandbox_request(&sandbox, &bad).is_err());
        }
        assert!(connected::create_sandbox_request(&sandbox, &Default::default()).is_err());
        let mut extra = grants.clone();
        extra.insert("unexpected".into(), vec!["10.96.0.43/32".into()]);
        assert!(connected::create_sandbox_request(&sandbox, &extra).is_err());
        for field in ["owner", "cluster_source"] {
            let mut wrong = fields.clone();
            wrong.remove(field);
            assert!(
                cluster_grant(&sandbox, &profile.id, &profile, &wrong, &ClusterServices).is_err(),
                "{field}"
            );
        }
        for field in ["host", "port", "path"] {
            let mut wrong = profile.clone();
            match field {
                "host" => wrong.endpoints[0].host = "foreign.example".into(),
                "port" => wrong.endpoints[0].port += 1,
                _ => wrong.endpoints[0].path = "/**".into(),
            }
            assert!(
                cluster_grant(&sandbox, &profile.id, &wrong, &fields, &ClusterServices).is_err(),
                "{field}"
            );
        }
        let mut unlisted = sandbox.clone();
        unlisted.insert("provider_names_json".into(), "[]".into());
        assert!(
            cluster_grant(&unlisted, &profile.id, &profile, &fields, &ClusterServices).is_err()
        );
    }

    #[tokio::test]
    async fn sandbox_refresh_verifies_current_grants_but_removal_uses_recorded_policy() {
        let (sandbox, fields) = cluster_case();
        let profile = native_definition(&fields, &ClusterServices).unwrap();
        let grants: network::ClusterGrants =
            [(profile.id.clone(), profile.endpoints[0].allowed_ips.clone())].into();
        let request = connected::create_sandbox_request(&sandbox, &grants).unwrap();
        let response = proto::SandboxResponse {
            sandbox: Some(proto::Sandbox {
                metadata: Some(proto::ObjectMeta {
                    id: "sandbox-id".into(),
                    name: request.name,
                    workspace: sandbox["workspace"].clone(),
                    labels: request.labels,
                    annotations: request.annotations,
                    ..Default::default()
                }),
                spec: request.spec,
                status: Some(proto::SandboxStatus {
                    phase: proto::SandboxPhase::Ready as i32,
                    ..Default::default()
                }),
                ..Default::default()
            }),
            ..Default::default()
        };
        let (workspace, name) = (&sandbox["workspace"], &sandbox["name"]);
        // The sandbox has no later policy revision; teardown reads none.
        let check = |response: proto::SandboxResponse, removing: bool, observed| async move {
            let current = (!removing)
                .then(|| response.sandbox.as_ref()?.spec.as_ref()?.policy.clone())
                .flatten();
            checked_sandbox_row_with(
                response,
                workspace,
                name,
                removing,
                current.as_ref(),
                |_| async { observed },
            )
            .await
        };
        let current = check(response.clone(), false, Ok(grants.clone()))
            .await
            .unwrap();
        assert_eq!(current.2, grants);
        let mut moved = grants.clone();
        moved.insert(profile.id, vec!["10.96.0.43/32".into()]);
        assert!(check(response.clone(), false, Ok(moved)).await.is_err());
        let absent = Err(ObservationError::BindingMismatch);
        assert!(
            check(response.clone(), false, absent.clone())
                .await
                .is_err()
        );
        assert!(check(response.clone(), true, absent.clone()).await.is_ok());
        let mut drift = response;
        drift
            .sandbox
            .as_mut()
            .unwrap()
            .spec
            .as_mut()
            .unwrap()
            .policy
            .as_mut()
            .unwrap()
            .filesystem
            .as_mut()
            .unwrap()
            .read_write
            .push("/".into());
        assert!(check(drift, true, absent).await.is_err());
    }
}
