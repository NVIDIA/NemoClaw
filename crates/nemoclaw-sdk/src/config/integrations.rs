// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::{ConfigError, Document, NamedSandbox, SecretRef};
pub use nemoclaw_openshell::api::McpPolicy;
use nemoclaw_openshell::policy::PolicyAllowRule;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
/// Integration configuration attached inline to an agent or selected through integrationRefs. Unsupported kinds are rejected.
pub enum Integration {
    /// A key-authenticated HTTP API, such as a web search API or an MCP service, with a gateway-held key.
    Api(Api),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// A key-authenticated HTTP API. OpenShell injects the key into requests from the harness's executables to each endpoint's host, port and path subtree, or only into the requests its rules allow.
pub struct Api {
    #[schemars(length(min = 1))]
    /// The API's HTTPS URLs, and wss URLs for its WebSocket endpoints. One key reaches each URL's host, port and path subtree, and OpenShell replaces the key in a WebSocket client's text messages.
    pub endpoints: Vec<String>,
    /// Host environment reference holding the API key.
    pub credential: SecretRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "String")]
    /// Variable name the sandbox sees for the key, such as NVIDIA_API_KEY for tools that read it. Defaults to `NEMOCLAW_API_<registration>_KEY`.
    pub sandbox_env: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "ApiAuthStyle")]
    /// How the key is sent: bearer, the default, as a bearer token; header, as the raw value of headerName; path, in place of {credential} in pathTemplate, which must match the request path exactly; or pathSubtree, the same with any path beneath the template.
    pub auth_style: Option<ApiAuthStyle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "String")]
    /// The header that carries the key. Defaults to Authorization for bearer; required for header.
    pub header_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "String")]
    /// The request path that carries the key, such as /bot{credential}: an absolute path with {credential} exactly once. Required for path and pathSubtree.
    pub path_template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "Vec<PolicyAllowRule>", length(min = 1))]
    /// REST requests that can use the key, selected by method and path glob on one HTTPS host. Without rules or mcp, the key reaches each endpoint's whole path subtree.
    pub rules: Option<Vec<PolicyAllowRule>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "McpPolicy")]
    /// MCP methods and tools that can use the key on one exact HTTP(S) endpoint. Omit rules at the integration level. Unavailable when APF serves the credential profile.
    pub mcp: Option<McpPolicy>,
}

impl Api {
    /// The REST policy OpenShell enforces for the API's endpoint: the
    /// requests its REST rules list, if present.
    pub(crate) fn rest_policy(&self) -> Option<String> {
        self.rules
            .as_ref()
            .map(|rules| serde_json::json!({ "rules": rules }).to_string())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
/// How an API key is sent.
pub enum ApiAuthStyle {
    Bearer,
    Header,
    Path,
    PathSubtree,
}

impl ApiAuthStyle {
    pub fn name(self) -> &'static str {
        match self {
            Self::Bearer => "bearer",
            Self::Header => "header",
            Self::Path => "path",
            Self::PathSubtree => "path_subtree",
        }
    }
}

/// An API definition attached to a sandbox.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RuntimeApi {
    pub name: String,
    pub api: Api,
    pub agent_refs: Vec<String>,
}

impl RuntimeApi {
    /// The OpenShell registration: one per definition and image scope, since
    /// its executables come from the sandbox's harness.
    pub(crate) fn registration(&self, image_scope: &str) -> String {
        format!("{}-{}", self.name, &image_scope[..12])
    }
}
/// A definition and its explicitly attached agents in one sandbox.
#[derive(Debug)]
pub struct IntegrationBinding<'a> {
    /// Name of the selected definition in its declaration scope.
    pub name: &'a str,
    /// Owning agent for an inline definition; None for an enclosing definition.
    pub agent: Option<&'a str>,
    pub definition: &'a Integration,
    pub agent_refs: Vec<&'a str>,
}

impl<'a> NamedSandbox<'a> {
    /// Resolve deployment and sandbox definitions without implicitly granting access.
    pub fn integration_bindings(
        self,
        shared: &'a BTreeMap<String, Integration>,
    ) -> Result<Vec<IntegrationBinding<'a>>, ConfigError> {
        let sandbox = self.definition;
        validate_definitions(shared)?;
        validate_definitions(&sandbox.integrations)?;
        if sandbox
            .integrations
            .keys()
            .any(|name| shared.contains_key(name))
        {
            return Err(ConfigError::new(
                "sandbox integration names must not shadow deployment definitions",
            ));
        }
        let mut bindings = BTreeMap::new();
        let agent = &sandbox.agent;
        validate_definitions(&agent.integrations)?;
        if agent
            .integrations
            .keys()
            .any(|name| shared.contains_key(name) || sandbox.integrations.contains_key(name))
        {
            return Err(ConfigError::new(
                "agent integration names must not shadow enclosing definitions",
            ));
        }
        let mut names = BTreeSet::new();
        let references = agent
            .integration_refs
            .iter()
            .enumerate()
            .map(|(index, name)| {
                let definition = sandbox
                    .integrations
                    .get(name)
                    .or_else(|| shared.get(name))
                    .ok_or_else(|| {
                        super::references::missing_reference(
                            "integration",
                            name,
                            shared
                                .keys()
                                .chain(sandbox.integrations.keys())
                                .map(String::as_str),
                        )
                        .or_at(&format!(
                            "/spec/sandboxes/{}/agent/integrationRefs/{index}",
                            self.name
                        ))
                    })?;
                Ok::<_, ConfigError>((None, name.as_str(), definition))
            });
        let inline = agent
            .integrations
            .iter()
            .map(|(name, definition)| Ok((Some(agent.name.as_str()), name.as_str(), definition)));
        for definition in references.chain(inline) {
            let (owner, name, definition) = definition?;
            if !names.insert(name) {
                return Err(ConfigError::new(
                    "agent integration references must be unique",
                ));
            }
            bindings
                .entry((owner, name))
                .or_insert_with(|| IntegrationBinding {
                    name,
                    agent: owner,
                    definition,
                    agent_refs: Vec::new(),
                })
                .agent_refs
                .push(&agent.name);
        }

        Ok(bindings.into_values().collect())
    }
}

impl Document {
    /// The APIs attached to a sandbox's agent.
    pub(crate) fn apis(&self, sandbox: NamedSandbox<'_>) -> Result<Vec<RuntimeApi>, ConfigError> {
        let mut apis = Vec::new();
        for binding in sandbox.integration_bindings(&self.spec.integrations)? {
            let Integration::Api(api) = binding.definition;
            let mut agent_refs: Vec<String> =
                binding.agent_refs.into_iter().map(str::to_owned).collect();
            agent_refs.sort();
            apis.push(RuntimeApi {
                name: binding.name.to_owned(),
                api: api.clone(),
                agent_refs,
            });
        }
        apis.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(apis)
    }
}

fn validate_definitions(definitions: &BTreeMap<String, Integration>) -> Result<(), ConfigError> {
    super::schema::validate_property("Spec", "integrations", &definitions)
}
