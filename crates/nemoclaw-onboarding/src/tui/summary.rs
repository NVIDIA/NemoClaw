// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The review's plain summary of a completed document. Every row reads the
//! SDK document the review saves, so the summary cannot disagree with it.

use super::{labels, view::friendly_image_name};
use nemoclaw_authoring::{BUILD_AGENT_IMAGES, Capabilities, CompatibilityStatus, ProviderPreset};
use nemoclaw_sdk::{
    config::{Document, InferenceTarget, NamedSandbox, ServiceDefinition},
    discovery::{
        CredentialRequest, DiscoveryObservations, DiscoveryQuery, ObservationStatus, plan_queries,
    },
};

/// One labelled fact, with an optional status after it.
pub(super) struct Row {
    pub label: String,
    pub value: String,
    pub status: Option<Status>,
    /// What to do about the status, on its own line under the value.
    pub detail: Option<String>,
}

impl Row {
    fn plain(label: impl Into<String>, value: String) -> Self {
        Self {
            label: label.into(),
            value,
            status: None,
            detail: None,
        }
    }
}

pub(super) struct Status {
    pub text: &'static str,
    /// Whether the person must act on it before plan can use the deployment.
    pub attention: bool,
}

impl Status {
    const fn fine(text: &'static str) -> Self {
        Self {
            text,
            attention: false,
        }
    }
    const fn attention(text: &'static str) -> Self {
        Self {
            text,
            attention: true,
        }
    }
}

/// What the review needs to state beside the document.
pub(super) struct Facts<'a> {
    pub capabilities: &'a Capabilities,
    pub observations: &'a DiscoveryObservations,
    /// The target's verdict, or `None` when the target was not read.
    pub target: Option<CompatibilityStatus>,
    /// The network tier whose presets the checklist still holds.
    pub network_tier: Option<&'a str>,
}

/// Forward-looking note shown at the bottom of the summary for a credential
/// that will be requested when the user starts the agent.
pub(super) struct NextStep {
    pub headline: String,
    pub detail: Option<String>,
}

pub(super) fn rows(document: &Document, facts: &Facts<'_>) -> Vec<Row> {
    let mut rows = Vec::new();
    let mut shown = Vec::<String>::new();
    for sandbox in document.sandboxes() {
        let agent = document.sandbox_harness(sandbox).map_or_else(
            |_| "unknown".into(),
            |harness| {
                labels::field_value(
                    "/spec/sandboxes/*/harness/kind",
                    &serde_json::Value::String(harness.kind.as_str().to_owned()),
                )
            },
        );
        rows.push(Row::plain(
            labels::step_for_id("/spec/sandboxes/*/harness/kind"),
            agent.clone(),
        ));
        rows.push(Row::plain(
            labels::step_for_id("/metadata/name"),
            document.metadata.name.clone(),
        ));
        rows.push(Row::plain(
            labels::step_for_id("/spec/gateway/target"),
            runs_on(document),
        ));
        let mut keys = Vec::new();
        if let Ok(inference) = document.sandbox_inference(sandbox) {
            let several = inference.routes.len() > 1;
            let default = inference.default_route().ok().map(|route| &route.name);
            for route in &inference.routes {
                let provider = document.sandbox_route_provider(sandbox, route).ok();
                let source = provider.and_then(provider_label);
                if several {
                    let mut value = String::new();
                    value.push_str(&route.name);
                    if default == Some(&route.name) {
                        value.push_str(" (default)");
                    }
                    value.push_str(": ");
                    if let Some(source) = source {
                        value.push_str(&format!("{source} · {}", route.overrides.model));
                    } else {
                        value.push_str(&route.overrides.model);
                    }
                    rows.push(Row::plain(
                        labels::step_for_id(
                            "/spec/sandboxes/*/agent/inference/routes/*/overrides/model",
                        ),
                        value,
                    ));
                } else {
                    if let Some(source) = source {
                        rows.push(Row::plain(labels::step_for_id("inference:preset"), source));
                    }
                    rows.push(Row::plain(
                        labels::step_for_id(
                            "/spec/sandboxes/*/agent/inference/routes/*/overrides/model",
                        ),
                        route.overrides.model.clone(),
                    ));
                }
                if let Some(InferenceTarget::External { endpoint, .. }) =
                    provider.and_then(|provider| provider.target().ok())
                    && ProviderPreset::for_endpoint(provider.unwrap().provider, endpoint).is_none()
                {
                    rows.push(Row::plain(
                        labels::step_for_id("/spec/inferenceProviders/*/endpoint"),
                        endpoint.to_owned(),
                    ));
                }
                if let Some(credential) = provider.and_then(|provider| provider.credential.as_ref())
                    && !keys.contains(&credential.env)
                {
                    keys.push(credential.env.clone());
                }
            }
        }
        let apis = !sandbox
            .integration_bindings(&document.spec.integrations)
            .unwrap_or_default()
            .is_empty();
        rows.push(image_row(
            sandbox,
            &agent,
            facts.capabilities,
            facts.target,
            image_absent(document, sandbox, facts.observations),
        ));
        rows.push(Row::plain(
            labels::step_for_id("network:presets"),
            network(document, sandbox, apis, facts.network_tier),
        ));
        for key in keys {
            if is_credential_set(&key, facts.observations) {
                rows.push(Row {
                    label: "API key".into(),
                    value: key.clone(),
                    status: Some(Status::fine("✓ found in your environment")),
                    detail: None,
                });
            }
            shown.push(key);
        }
    }
    let multiple_services = document.spec.services.len() > 1;
    for (name, service) in &document.spec.services {
        let image = format_image_value(
            service_image(service),
            Some(service_kind_label(service)),
            facts.capabilities,
        );
        let value = if multiple_services {
            format!("{name}: {image}")
        } else {
            image
        };
        rows.push(Row::plain(
            labels::step_for_id("/spec/services/*/image"),
            value,
        ));
    }
    for reference in document.credential_names() {
        if !shown.iter().any(|shown| shown == reference)
            && is_credential_set(reference, facts.observations)
        {
            rows.push(Row {
                label: "Credential".into(),
                value: reference.to_owned(),
                status: Some(Status::fine("✓ found in your environment")),
                detail: None,
            });
        }
    }
    rows
}

/// Forward-looking notes for credentials that aren't already set in the
/// environment, shown calmly at the bottom of the summary instead of as a
/// warning in the settings block.
pub(super) fn next_steps(document: &Document, facts: &Facts<'_>) -> Vec<NextStep> {
    let plan_credentials = document.plan_credential_names();
    let mut seen = Vec::<String>::new();
    let mut steps = Vec::new();
    for reference in document.credential_names() {
        if seen.iter().any(|s| s == reference) {
            continue;
        }
        seen.push(reference.to_owned());
        if is_credential_set(reference, facts.observations) {
            continue;
        }
        let stage = if plan_credentials.contains(&reference) {
            "plan"
        } else {
            "apply"
        };
        let headline = format!(
            "Next: when you run {stage}, we'll ask for {reference} (kept out of the YAML)."
        );
        let detail = ProviderPreset::for_credential_reference(reference)
            .and_then(ProviderPreset::key_url)
            .map(|url| format!("Need a key? Get one at {url}."));
        steps.push(NextStep { headline, detail });
    }
    steps
}

fn is_credential_set(reference: &str, observations: &DiscoveryObservations) -> bool {
    observations
        .get(&CredentialRequest {
            reference: reference.into(),
        })
        .is_some_and(|credential| credential.status == ObservationStatus::Available)
}

/// The vendor preset whose endpoint the provider uses, else the endpoint's
/// host, else the deployment service that serves it.
fn provider_label(provider: &nemoclaw_sdk::config::InferenceProvider) -> Option<String> {
    match provider.target().ok()? {
        InferenceTarget::External { endpoint, .. } => Some(
            ProviderPreset::for_endpoint(provider.provider, endpoint)
                .map(|preset| preset.label().to_owned())
                .unwrap_or_else(|| host(endpoint)),
        ),
        InferenceTarget::Service { name } => Some(format!("{name} service")),
    }
}

/// `https://hosted.example:8443/v1` reads as `hosted.example:8443`.
fn host(endpoint: &str) -> String {
    url::Url::parse(endpoint)
        .ok()
        .and_then(|url| {
            let host = url.host_str()?.to_owned();
            Some(match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host,
            })
        })
        .unwrap_or_else(|| endpoint.to_owned())
}

/// The runtime and where its gateway runs, without the engine socket. The
/// SDK accepts only a socket on this machine for a local managed gateway.
fn runs_on(document: &Document) -> String {
    let gateway = &document.spec.gateway;
    let runtime = labels::field_value(
        "/spec/gateway/target",
        &serde_json::Value::String(gateway.compute_driver().as_str().into()),
    );
    if gateway.as_kubernetes().is_some() {
        format!("{runtime} cluster (managed by NemoClaw)")
    } else if gateway.as_local_managed().is_some() {
        format!("{runtime} on this machine")
    } else {
        format!(
            "{runtime} at {}",
            host(&gateway.endpoint().unwrap_or_default())
        )
    }
}

/// Whether plan's read of the sandbox's image found that the engine doesn't hold it.
fn image_absent(
    document: &Document,
    sandbox: NamedSandbox<'_>,
    observations: &DiscoveryObservations,
) -> bool {
    plan_queries(document)
        .unwrap_or_default()
        .iter()
        .any(|query| match query {
            DiscoveryQuery::Fabric(request) if request.image == sandbox.image.ref_ => observations
                .get(request)
                .is_some_and(|observed| observed.status == ObservationStatus::Unavailable),
            _ => false,
        })
}

/// The agent's image and target readiness in plain language.
fn image_row(
    sandbox: NamedSandbox<'_>,
    agent: &str,
    capabilities: &Capabilities,
    target: Option<CompatibilityStatus>,
    absent: bool,
) -> Row {
    let label = labels::step_for_id("/spec/sandboxes/*/image/ref");
    let value = format_image_value(&sandbox.image.ref_, Some(agent), capabilities);
    if absent && target != Some(CompatibilityStatus::Conflict) {
        let build_guide = nemoclaw_sdk::documentation_url(BUILD_AGENT_IMAGES);
        return Row {
            status: Some(Status::fine("will download on first start")),
            detail: Some(format!("Building from source? See {build_guide}")),
            ..Row::plain(label, value)
        };
    }
    let status = match target {
        Some(CompatibilityStatus::Compatible) => Some(Status::fine("✓ compatible")),
        Some(CompatibilityStatus::Conflict) => Some(Status::attention("✗ conflict")),
        Some(CompatibilityStatus::Unverified) => Some(Status::attention("◌ not checked yet")),
        None => None,
    };
    Row {
        status,
        detail: (target == Some(CompatibilityStatus::Compatible))
            .then(|| "After starting, send a test prompt to confirm the model replies.".into()),
        ..Row::plain(label, value)
    }
}

fn service_image(service: &ServiceDefinition) -> &str {
    match service {
        ServiceDefinition::Ollama(service) => &service.image,
        ServiceDefinition::OllamaProxy(service) => &service.image,
        ServiceDefinition::Vllm(service) => &service.image,
        ServiceDefinition::LlamaCpp(service) => &service.image,
        ServiceDefinition::Nim(service) => &service.image,
        ServiceDefinition::Container(service) => &service.image,
    }
}

fn service_kind_label(service: &ServiceDefinition) -> &'static str {
    match service {
        ServiceDefinition::Ollama(_) => "Ollama",
        ServiceDefinition::OllamaProxy(_) => "Ollama proxy",
        ServiceDefinition::Vllm(_) => "vLLM",
        ServiceDefinition::LlamaCpp(_) => "llama.cpp",
        ServiceDefinition::Nim(_) => "NIM",
        ServiceDefinition::Container(_) => "container",
    }
}

/// Shared image label formatter used by both the progressive rail and the
/// review summary.
pub(super) fn format_image_value(
    reference: &str,
    agent: Option<&str>,
    capabilities: &Capabilities,
) -> String {
    let agent = agent.unwrap_or("agent");
    if reference.is_empty() {
        "none".to_owned()
    } else if let Some(release) = capabilities.image_release(reference) {
        format!("Official {agent} image · {release}")
    } else if reference.starts_with("ghcr.io/nvidia/nemoclaw/") {
        format!("Official {agent} image")
    } else {
        friendly_image_name(reference)
    }
}

/// Shared runtime choice formatter used by the progressive rail so it matches
/// the review summary's `Runtime` row.
pub(super) fn format_runtime_choice(choice: &str) -> String {
    match choice {
        "docker" => "Docker on this machine".into(),
        "podman" => "Podman on this machine".into(),
        "kubernetes" => "Kubernetes cluster (managed by NemoClaw)".into(),
        "openshift" => "OpenShift cluster (managed by NemoClaw)".into(),
        other => other.to_owned(),
    }
}

/// Shared internet access formatter used by both the progressive rail and the
/// review summary.
pub(super) fn format_internet_grants(grants: &[String], apis: bool, tier: Option<&str>) -> String {
    let endpoints = std::iter::once("model")
        .chain(apis.then_some("API"))
        .collect::<Vec<_>>();
    let endpoints = listed(&endpoints, "endpoint");
    let mut text = match tier {
        Some(tier) if !grants.is_empty() => format!("{} — the {endpoints}", tier_label(tier)),
        Some(tier) => format!("{} — only the {endpoints}", tier_label(tier)),
        None => format!("Isolated — only the {endpoints}"),
    };
    let grant_refs = grants.iter().map(String::as_str).collect::<Vec<_>>();
    if !grant_refs.is_empty() {
        let names = match grant_refs.as_slice() {
            [only] => (*only).to_owned(),
            [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
            [] => String::new(),
        };
        text.push_str(&format!(", plus {names}"));
    }
    text
}

/// A tier's name as the review shows it, such as `Balanced`.
fn tier_label(tier: &str) -> String {
    let mut chars = tier.chars();
    chars
        .next()
        .map(|first| first.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}

/// What the agent can reach on the internet, in plain language.
fn network(
    document: &Document,
    sandbox: NamedSandbox<'_>,
    apis: bool,
    tier: Option<&str>,
) -> String {
    if document.spec.gateway.policy_authority().is_some() {
        return "Managed by your cluster's network policy".into();
    }
    let Ok(network) = document.sandbox_network(sandbox) else {
        return "unknown".into();
    };
    if network.explicit.is_some() {
        return "Custom rules from your configuration file".into();
    }
    let grants = display_grant_names(network.grants.keys().copied());
    format_internet_grants(&grants, apis, tier)
}

/// Map grant keys to display labels, collapsing `<preset>-tools` companion
/// grants when `<preset>` is a known network preset and both exist.
fn display_grant_names<'a>(keys: impl IntoIterator<Item = &'a str> + Clone) -> Vec<String> {
    let all: Vec<&'a str> = keys.into_iter().collect();
    let presets = nemoclaw_authoring::network_presets();
    all.iter()
        .copied()
        .filter(|grant| {
            !grant.strip_suffix("-tools").is_some_and(|base| {
                all.contains(&base) && presets.iter().any(|preset| preset.name == base)
            })
        })
        .map(|grant| {
            labels::field_value("network:presets", &serde_json::Value::String(grant.into()))
        })
        .collect()
}

/// `a endpoint`, `a and b endpoints`, `a, b and c endpoints`.
fn listed(items: &[&str], noun: &str) -> String {
    let plural = if items.len() > 1 { "s" } else { "" };
    let items = match items {
        [] => String::new(),
        [only] => (*only).to_owned(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    };
    format!("{items} {noun}{plural}")
}

#[cfg(test)]
mod tests {
    use super::display_grant_names;

    #[test]
    fn collapses_known_preset_tools_companion_only_when_pair_exists() {
        assert_eq!(
            display_grant_names(["github", "github-tools", "npm", "npm-tools"]),
            vec!["GitHub", "npm"]
        );
        assert_eq!(
            display_grant_names(["github-tools"]),
            vec!["github-tools"],
            "standalone -tools grant without its preset pair stays visible"
        );
        assert_eq!(
            display_grant_names(["custom", "custom-tools"]),
            vec!["custom", "custom-tools"],
            "unknown preset -tools pair stays visible"
        );
    }
}
