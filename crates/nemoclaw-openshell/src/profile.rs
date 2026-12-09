// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! OpenShell provider profiles for native inference endpoints.

use nemoclaw_backend::{ConfigError, ObservationError};
use openshell_sdk::raw::proto;
use serde::{Deserialize, Serialize};
use std::{fmt, str::FromStr};

/// Inference provider implementation, independent of the request API and provider name.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, schemars::JsonSchema,
)]
#[schemars(inline)]
pub enum InferenceProviderKind {
    #[serde(rename = "openai")]
    Openai,
    #[serde(rename = "anthropic")]
    Anthropic,
}
impl InferenceProviderKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Openai => "openai",
            Self::Anthropic => "anthropic",
        }
    }
}
impl fmt::Display for InferenceProviderKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}
impl FromStr for InferenceProviderKind {
    type Err = ConfigError;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "openai" => Ok(Self::Openai),
            "anthropic" => Ok(Self::Anthropic),
            _ => Err(ConfigError::new("unsupported inference provider kind")),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "kebab-case")]
/// Wire API used by the agent through OpenShell; no protocol conversion is implied.
pub enum InferenceApi {
    OpenaiCompletions,
    OpenaiResponses,
    AnthropicMessages,
}
impl InferenceApi {
    /// Generic protocol default when no explicit API is authored.
    pub fn for_provider(provider: InferenceProviderKind) -> Self {
        match provider {
            InferenceProviderKind::Anthropic => Self::AnthropicMessages,
            InferenceProviderKind::Openai => Self::OpenaiCompletions,
        }
    }
}

/// Build the endpoint and credential projection for a native inference provider.
/// The caller must supply image-resolved binaries before importing the profile.
/// The variable sandboxes see an inference registration's key in.
pub fn inference_key_env(name: &str) -> String {
    format!(
        "NEMOCLAW_INFERENCE_{}_KEY",
        name.replace('-', "_").to_ascii_uppercase()
    )
}

pub fn definition(
    name: &str,
    endpoint: &str,
    kind: InferenceProviderKind,
    authenticated: bool,
) -> Result<proto::ProviderProfile, ObservationError> {
    // OpenShell checks the destination when sandboxes connect.
    nemoclaw_backend::validate_endpoint_url(endpoint).map_err(|_| ObservationError::Query)?;
    let url = url::Url::parse(endpoint).map_err(|_| ObservationError::Query)?;
    let allowed_ips = policy_host(&url)
        .and_then(|(_, ip)| ip)
        .into_iter()
        .collect::<Vec<_>>();
    profile(name, endpoint, kind, authenticated, &allowed_ips)
}

/// The host a policy endpoint names for `url`, and its address when the host
/// is a literal IP. OpenShell's proxy strips the brackets from an IPv6
/// request host before matching, so the policy names it without them.
pub(crate) fn policy_host(url: &url::Url) -> Option<(String, Option<std::net::IpAddr>)> {
    Some(match url.host()? {
        url::Host::Domain(name) => (name.to_owned(), None),
        url::Host::Ipv4(ip) => (ip.to_string(), Some(ip.into())),
        url::Host::Ipv6(ip) => (ip.to_string(), Some(ip.into())),
    })
}

/// Build a profile for a caller-verified cluster service endpoint.
/// Empty addresses defer destination grants until the provider observes the Service.
pub fn cluster_definition(
    name: &str,
    endpoint: &str,
    kind: InferenceProviderKind,
    authenticated: bool,
    addresses: &[std::net::IpAddr],
) -> Result<proto::ProviderProfile, ObservationError> {
    let url = url::Url::parse(endpoint).map_err(|_| ObservationError::Query)?;
    if url.scheme() != "http"
        || !url
            .host_str()
            .is_some_and(|host| host.ends_with(".svc.cluster.local"))
        || url.port().is_none_or(|port| port == 0)
        || url.path() != "/v1"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || addresses
            .iter()
            .any(|address| !service_address_allowed(address))
    {
        return Err(ObservationError::BindingMismatch);
    }
    profile(name, endpoint, kind, authenticated, addresses)
}

/// Accept a unicast Service address: one an endpoint may name, excluding
/// loopback and broadcast.
pub fn service_address_allowed(address: &std::net::IpAddr) -> bool {
    !nemoclaw_backend::forbidden_address(*address)
        && !address.is_loopback()
        && !matches!(address, std::net::IpAddr::V4(ip) if ip.is_broadcast())
}

fn profile(
    name: &str,
    endpoint: &str,
    kind: InferenceProviderKind,
    authenticated: bool,
    addresses: &[std::net::IpAddr],
) -> Result<proto::ProviderProfile, ObservationError> {
    if name.is_empty()
        || name.len() > 40
        || !name.as_bytes()[0].is_ascii_lowercase()
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(ObservationError::Query);
    }
    let url = url::Url::parse(endpoint).map_err(|_| ObservationError::Query)?;
    if url.query().is_some()
        || url.fragment().is_some()
        || url.path().contains(['*', '?', '[', ']', '{', '}'])
    {
        return Err(ObservationError::Query);
    }
    let (host, _) = policy_host(&url).ok_or(ObservationError::Query)?;
    let port = url.port_or_known_default().ok_or(ObservationError::Query)?;
    let id = format!("nemoclaw-inference-{name}");
    let key = inference_key_env(name);
    let path = format!("{}/**", url.path().trim_end_matches('/'));
    // Private addresses require an explicit destination-validation grant. Grant
    // only the selected literal address, never a whole private network.
    let allowed_ips: Vec<String> = addresses
        .iter()
        .map(|ip| format!("{ip}/{}", if ip.is_ipv4() { 32 } else { 128 }))
        .collect();
    let policy = openshell_policy::parse_sandbox_policy(
        &serde_json::json!({
            "version": 1,
            "network_policies": { &id: {
                "name": id,
                "endpoints": [{"host": host, "port": port, "path": path,
                    "protocol": "rest", "access": "full", "allowed_ips": allowed_ips}],
                "binaries": []
            }}
        })
        .to_string(),
    )
    .map_err(|_| ObservationError::Query)?;
    let rule = &policy.network_policies[&id];
    Ok(proto::ProviderProfile {
        id,
        display_name: format!("NemoClaw inference {name}"),
        category: proto::ProviderProfileCategory::Inference as i32,
        inference_capable: true,
        credentials: if authenticated {
            vec![proto::ProviderProfileCredential {
                name: key.clone(),
                env_vars: vec![key],
                required: true,
                auth_style: if kind == InferenceProviderKind::Anthropic {
                    "header"
                } else {
                    "bearer"
                }
                .into(),
                header_name: if kind == InferenceProviderKind::Anthropic {
                    "x-api-key"
                } else {
                    "Authorization"
                }
                .into(),
                ..Default::default()
            }]
        } else {
            vec![]
        },
        endpoints: rule.endpoints.clone(),
        binaries: rule.binaries.clone(),
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cluster_profiles_accept_only_plain_service_endpoints_and_unicast_addresses() {
        let endpoint = "http://model.agents.svc.cluster.local:8000/v1";
        let addresses: Vec<std::net::IpAddr> =
            vec!["10.96.0.42".parse().unwrap(), "fd00::42".parse().unwrap()];
        let cluster = |endpoint: &str, addresses: &[std::net::IpAddr]| {
            cluster_definition(
                "model",
                endpoint,
                InferenceProviderKind::Openai,
                false,
                addresses,
            )
        };
        let profile = cluster(endpoint, &addresses).unwrap();
        assert_eq!(profile.endpoints.len(), 1);
        assert_eq!(profile.endpoints[0].host, "model.agents.svc.cluster.local");
        assert_eq!(profile.endpoints[0].port, 8000);
        assert_eq!(
            profile.endpoints[0].allowed_ips,
            ["10.96.0.42/32", "fd00::42/128"]
        );
        // Creation defers the grant until the provider observes the Service.
        assert!(
            cluster(endpoint, &[]).unwrap().endpoints[0]
                .allowed_ips
                .is_empty()
        );
        for rejected in [
            "https://model.agents.svc.cluster.local:8000/v1",
            "http://model.agents.svc:8000/v1",
            "http://inference.example.com:8000/v1",
            "http://model.agents.svc.cluster.local/v1",
            "http://model.agents.svc.cluster.local:8000/v2",
            "http://model.agents.svc.cluster.local:8000/v1/chat",
            "http://user@model.agents.svc.cluster.local:8000/v1",
            "http://user:secret@model.agents.svc.cluster.local:8000/v1",
            "http://model.agents.svc.cluster.local:8000/v1?debug=1",
            "http://model.agents.svc.cluster.local:8000/v1#fragment",
        ] {
            assert_eq!(
                cluster(rejected, &addresses).err(),
                Some(ObservationError::BindingMismatch),
                "{rejected}"
            );
        }
        for address in [
            "0.0.0.0",
            "127.0.0.1",
            "224.0.0.1",
            "169.254.1.1",
            "255.255.255.255",
            "::",
            "::1",
            "ff02::1",
            "fe80::1",
            "::ffff:10.0.0.1",
            "::127.0.0.1",
            "64:ff9b::127.0.0.1",
            "fd00:ec2::254",
        ] {
            let address: std::net::IpAddr = address.parse().unwrap();
            assert!(!service_address_allowed(&address), "{address}");
            assert_eq!(
                cluster(endpoint, &[addresses[0], address]).err(),
                Some(ObservationError::BindingMismatch),
                "{address}"
            );
        }
    }

    #[test]
    fn inference_credentials_and_policy_are_bound_to_the_selected_endpoint() {
        let profile = definition(
            "local",
            "http://172.20.0.1:11436/v1",
            InferenceProviderKind::Openai,
            true,
        )
        .unwrap();
        assert_eq!(profile.id, "nemoclaw-inference-local");
        assert_eq!(
            profile.credentials[0].env_vars,
            ["NEMOCLAW_INFERENCE_LOCAL_KEY"]
        );
        assert_eq!(profile.endpoints.len(), 1);
        let endpoint = &profile.endpoints[0];
        assert_eq!(endpoint.host, "172.20.0.1");
        assert_eq!(endpoint.port, 11436);
        assert_eq!(endpoint.path, "/v1/**");
        assert_eq!(endpoint.protocol, "rest");
        assert!(endpoint.allowed_ips.contains(&"172.20.0.1/32".to_string()));
        let other = definition(
            "hosted",
            "https://api.example.com/v1",
            InferenceProviderKind::Anthropic,
            true,
        )
        .unwrap();
        assert_ne!(
            other.credentials[0].env_vars,
            profile.credentials[0].env_vars
        );
        assert_eq!(other.credentials[0].header_name, "x-api-key");
    }

    #[test]
    fn endpoint_projection_grants_no_implicit_interpreters() {
        let profile = definition(
            "local",
            "http://172.20.0.1:11436/v1",
            InferenceProviderKind::Openai,
            false,
        )
        .unwrap();
        assert!(profile.binaries.is_empty());
        assert_eq!(profile.endpoints.len(), 1);
        assert_eq!(profile.endpoints[0].allowed_ips, ["172.20.0.1/32"]);
    }

    #[test]
    fn ipv6_literal_endpoints_grant_their_address_under_the_host_the_proxy_matches() {
        // OpenShell's proxy strips the brackets from a request's IPv6 host
        // before it matches the policy's endpoint host.
        let profile = definition(
            "local",
            "http://[fd00::1]:11434/v1",
            InferenceProviderKind::Openai,
            false,
        )
        .unwrap();
        assert_eq!(profile.endpoints.len(), 1);
        let endpoint = &profile.endpoints[0];
        assert_eq!(endpoint.host, "fd00::1");
        assert_eq!(endpoint.port, 11434);
        assert_eq!(endpoint.allowed_ips, ["fd00::1/128"]);
    }

    #[test]
    fn credentialless_models_need_no_placeholder_and_invalid_urls_fail_closed() {
        assert!(
            definition(
                "local",
                "http://172.20.0.1:11434/v1",
                InferenceProviderKind::Openai,
                false
            )
            .unwrap()
            .credentials
            .is_empty()
        );
        for endpoint in [
            "https://user:secret@example.com/v1",
            "https://example.com/v1?key=secret",
            "https://example.com/v1#fragment",
            "file:///tmp/model",
        ] {
            assert!(definition("local", endpoint, InferenceProviderKind::Openai, true).is_err());
        }
    }

    #[test]
    fn profiles_leave_destination_checks_to_openshell() {
        // OpenShell validates destinations when sandboxes connect, so a profile
        // takes any well-formed endpoint: its gateway-host alias, container
        // names, and public hosts. Only literal IP hosts are pinned.
        for endpoint in [
            "http://host.openshell.internal:11434/v1",
            "http://ollama:11434/v1",
            "http://inference.example.com/v1",
        ] {
            let profile =
                definition("local", endpoint, InferenceProviderKind::Openai, true).unwrap();
            assert!(profile.endpoints[0].allowed_ips.is_empty(), "{endpoint}");
        }
    }
}
