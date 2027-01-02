// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;

/// Read-only interpretation of the current route and its provider.
struct SelectionView<'a> {
    values: &'a Value,
    decisions: &'a DecisionRecord,
    position: &'a JourneyPosition,
    local_hardware: Option<&'a HardwareObservation>,
    local_ollama: Option<&'a LocalOllamaObservation>,
}

impl SelectionView<'_> {
    fn route_model_path(&self) -> Option<String> {
        let index = self.position.selected_route?;
        Some(format!(
            "{}/{index}/overrides/model",
            routes_path(self.values)?
        ))
    }

    /// The selected route and the name of the external deployment provider it references.
    fn route_provider(&self) -> Option<(usize, String)> {
        let route = self.position.selected_route?;
        let reference = self
            .values
            .pointer(&format!(
                "{}/{route}/providerRef",
                routes_path(self.values)?
            ))?
            .as_str()?;
        self.provider(reference)?
            .get("serviceRef")
            .is_none()
            .then(|| (route, reference.to_owned()))
    }

    /// The selected route and provider when eligible for `inference:preset`:
    /// either an external provider or one the journey itself switched to a
    /// managed service. Pre-authored managed templates stay untouched.
    fn preset_route_provider(&self) -> Option<(usize, String)> {
        let route = self.position.selected_route?;
        let reference = self
            .values
            .pointer(&format!(
                "{}/{route}/providerRef",
                routes_path(self.values)?
            ))?
            .as_str()?;
        let provider = self.provider(reference)?;
        let authored_service = provider
            .get("serviceRef")
            .and_then(Value::as_str)
            .is_some_and(|service| {
                self.decisions
                    .managed_routes
                    .values()
                    .any(|managed| managed.service == service)
            });
        (provider.get("serviceRef").is_none() || authored_service)
            .then(|| (route, reference.to_owned()))
    }

    /// The selected route, its provider and the NIM service the provider
    /// refers to, when the route uses a managed NIM.
    fn route_nim(&self) -> Option<(usize, String, String)> {
        let route = self.position.selected_route?;
        let reference = self
            .values
            .pointer(&format!(
                "{}/{route}/providerRef",
                routes_path(self.values)?
            ))?
            .as_str()?;
        let service = self.provider(reference)?.get("serviceRef")?.as_str()?;
        (self
            .values
            .pointer("/spec/services")?
            .get(service)?
            .get("kind")?
            .as_str()?
            == "nim")
            .then(|| (route, reference.to_owned(), service.to_owned()))
    }

    fn provider(&self, name: &str) -> Option<&Value> {
        self.values.pointer("/spec/inferenceProviders")?.get(name)
    }

    fn provider_path(&self) -> Option<String> {
        self.route_provider()
            .map(|(_, provider)| format!("/spec/inferenceProviders/{}", escape_pointer(&provider)))
    }

    fn preset_provider_path(&self) -> Option<String> {
        self.preset_route_provider()
            .map(|(_, provider)| format!("/spec/inferenceProviders/{}", escape_pointer(&provider)))
    }

    fn is_managed_docker_gateway(&self) -> bool {
        if self
            .values
            .pointer("/spec/gateway/management")
            .and_then(Value::as_str)
            != Some("managed")
            || gateway_target(self.values) != Some("docker")
        {
            return false;
        }
        // Only qualify against this host's GPUs when the Docker engine is
        // unset (local default) or a local socket / Windows named pipe.
        self.values
            .pointer("/spec/gateway/target/docker/engine")
            .and_then(Value::as_str)
            .is_none_or(|engine| engine.starts_with("unix:///") || engine.starts_with("npipe://"))
    }

    fn qualifying_managed_models(&self, kind: ManagedServiceKind) -> Vec<ManagedModelChoice> {
        if !self.is_managed_docker_gateway() {
            return Vec::new();
        }
        if kind == ManagedServiceKind::OllamaProxy {
            let Some(ollama) = self.local_ollama else {
                return Vec::new();
            };
            let proxy_endpoint = self.ollama_proxy_endpoint(ollama.proxy_port);
            let mut seen = BTreeSet::new();
            return ollama
                .models
                .iter()
                .filter(|model| {
                    crate::managed_models::valid_ollama_model_name(&model.name)
                        && model.digest.len() == 64
                        && model.digest.bytes().all(|b| b.is_ascii_hexdigit())
                        && seen.insert(model.name.as_str())
                })
                .map(|model| ManagedModelChoice {
                    id: model.name.clone(),
                    max_tokens: None,
                    service_value: ollama.service_value(&proxy_endpoint, model),
                })
                .collect();
        }
        self.local_hardware
            .map(|hardware| {
                qualifying_models(hardware, kind)
                    .into_iter()
                    .map(|model| ManagedModelChoice {
                        id: model.entry.id.to_owned(),
                        max_tokens: model.entry.max_tokens,
                        service_value: model.service_value(),
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Resolve the managed Docker gateway's bridge IPv4 address (matching
    /// `ManagedTarget::bridge()` / SDK default `172.30.<sha256(uid)[0]>.1`)
    /// and pick the first port from `base_port` not already used by another
    /// service in `spec.services`.
    fn ollama_proxy_endpoint(&self, base_port: u16) -> String {
        let bridge = self
            .values
            .pointer("/spec/gateway/target/docker/networkCIDR")
            .and_then(Value::as_str)
            .and_then(|cidr| cidr.strip_suffix(".0/24"))
            .map(|prefix| format!("{prefix}.1"))
            .unwrap_or_else(|| {
                let uid = self
                    .values
                    .pointer("/metadata/uid")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let octet = <sha2::Sha256 as sha2::Digest>::digest(uid.as_bytes())[0];
                format!("172.30.{octet}.1")
            });
        let own_service = self
            .position
            .selected_route
            .and_then(|route| self.decisions.managed_routes.get(&route))
            .map(|managed| managed.service.as_str());
        let used: BTreeSet<&str> = self
            .values
            .pointer("/spec/services")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter(|(name, _)| Some(name.as_str()) != own_service)
            .filter_map(|(_, service)| service.get("endpoint").and_then(Value::as_str))
            .collect();
        (base_port..base_port.saturating_add(100))
            .map(|port| format!("http://{bridge}:{port}/v1"))
            .find(|endpoint| !used.contains(endpoint.as_str()))
            .unwrap_or_else(|| format!("http://{bridge}:{base_port}/v1"))
    }

    fn qualifying_managed_kinds(&self) -> Vec<ManagedServiceKind> {
        ManagedServiceKind::ALL
            .into_iter()
            .filter(|kind| !self.qualifying_managed_models(*kind).is_empty())
            .collect()
    }

    fn current_managed_kind(&self) -> Option<ManagedServiceKind> {
        let route = self.position.selected_route?;
        self.decisions
            .managed_routes
            .get(&route)
            .map(|managed| managed.kind)
    }

    fn current_preset_choice(&self) -> Option<String> {
        if let Some(kind) = self.current_managed_kind() {
            return Some(kind.preset_id().to_owned());
        }
        self.current_preset().map(|preset| preset.id().to_owned())
    }

    fn current_preset(&self) -> Option<ProviderPreset> {
        let (route, name) = self.route_provider()?;
        if let Some(preset) = self.decisions.selected_presets.get(&route).copied() {
            return Some(preset);
        }
        let provider = self.provider(&name)?;
        let kind: InferenceProviderKind =
            serde_json::from_value(provider.get("provider")?.clone()).ok()?;
        let endpoint = provider.get("endpoint")?.as_str()?;
        ProviderPreset::for_endpoint(kind, endpoint).or_else(|| {
            ProviderPreset::ALL
                .into_iter()
                .find(|preset| preset.profile().kind == kind && preset.profile().custom_endpoint)
        })
    }

    /// The current preset when it names a vendor's fixed endpoint and the
    /// provider still uses that endpoint.
    fn vendor_preset(&self) -> Option<ProviderPreset> {
        let preset = self.current_preset()?;
        let profile = preset.profile();
        let (_, name) = self.route_provider()?;
        let provider = self.provider(&name)?;
        (!profile.custom_endpoint
            && provider.get("endpoint")?.as_str()? == profile.endpoint
            && provider.get("provider")?.as_str()? == profile.kind.as_str())
        .then_some(preset)
    }

    fn catalog_preset(&self) -> Option<ProviderPreset> {
        let preset = self.current_preset()?;
        let profile = preset.profile();
        let (_, name) = self.route_provider()?;
        let provider = self.provider(&name)?;
        // Editing the endpoint can leave the earlier preset decision in the
        // journey. A vendor catalog must not follow it to a different server.
        (provider.get("endpoint")?.as_str()? == profile.endpoint
            && provider.get("provider")?.as_str()? == profile.kind.as_str()
            && !preset.recommended_models().is_empty())
        .then_some(preset)
    }
}

impl JourneyState {
    fn selection(&self) -> SelectionView<'_> {
        SelectionView {
            values: &self.authored.values,
            decisions: &self.decisions,
            position: &self.position,
            local_hardware: self.local_hardware.as_ref(),
            local_ollama: self.local_ollama.as_ref(),
        }
    }
    pub(super) fn route_model_path(&self) -> Option<String> {
        self.selection().route_model_path()
    }
    pub(super) fn preset_route_provider(&self) -> Option<(usize, String)> {
        self.selection().preset_route_provider()
    }
    pub(super) fn route_provider(&self) -> Option<(usize, String)> {
        self.selection().route_provider()
    }
    pub(super) fn current_preset(&self) -> Option<ProviderPreset> {
        self.selection().current_preset()
    }
    pub(super) fn current_preset_choice(&self) -> Option<String> {
        self.selection().current_preset_choice()
    }
    pub(super) fn is_managed_docker_gateway(&self) -> bool {
        self.selection().is_managed_docker_gateway()
    }
    pub(super) fn qualifying_managed_models(
        &self,
        kind: ManagedServiceKind,
    ) -> Vec<ManagedModelChoice> {
        self.selection().qualifying_managed_models(kind)
    }
    pub(super) fn route_nim(&self) -> Option<(usize, String, String)> {
        self.selection().route_nim()
    }

    pub(super) fn catalog_preset(&self) -> Option<ProviderPreset> {
        self.selection().catalog_preset()
    }
}

impl super::resolver::QuestionResolver<'_> {
    fn selection(&self) -> SelectionView<'_> {
        SelectionView {
            values: &self.authored.values,
            decisions: self.decisions,
            position: self.position,
            local_hardware: self.local_hardware,
            local_ollama: self.local_ollama,
        }
    }
    pub(super) fn route_model_path(&self) -> Option<String> {
        self.selection().route_model_path()
    }
    pub(super) fn provider_path(&self) -> Option<String> {
        self.selection().provider_path()
    }
    pub(super) fn preset_provider_path(&self) -> Option<String> {
        self.selection().preset_provider_path()
    }
    pub(super) fn current_preset(&self) -> Option<ProviderPreset> {
        self.selection().current_preset()
    }
    pub(super) fn current_preset_choice(&self) -> Option<String> {
        self.selection().current_preset_choice()
    }
    pub(super) fn current_managed_kind(&self) -> Option<ManagedServiceKind> {
        self.selection().current_managed_kind()
    }
    pub(super) fn qualifying_managed_kinds(&self) -> Vec<ManagedServiceKind> {
        self.selection().qualifying_managed_kinds()
    }
    pub(super) fn qualifying_managed_models(
        &self,
        kind: ManagedServiceKind,
    ) -> Vec<ManagedModelChoice> {
        self.selection().qualifying_managed_models(kind)
    }

    pub(super) fn catalog_preset(&self) -> Option<ProviderPreset> {
        self.selection().catalog_preset()
    }

    pub(super) fn vendor_preset(&self) -> Option<ProviderPreset> {
        self.selection().vendor_preset()
    }

    pub(super) fn route_nim(&self) -> Option<(usize, String, String)> {
        self.selection().route_nim()
    }
}

/// The model name to compare with a model list. Gemini's endpoint adds a
/// `models/` prefix that the recommended identifiers don't have.
pub(super) fn model_identifier(preset: Option<ProviderPreset>, model: &str) -> &str {
    match preset {
        Some(ProviderPreset::Gemini) => model.strip_prefix("models/").unwrap_or(model),
        _ => model,
    }
}
