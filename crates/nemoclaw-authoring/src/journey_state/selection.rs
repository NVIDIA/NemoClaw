// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;

/// Read-only interpretation of the current route and its provider.
struct SelectionView<'a> {
    values: &'a Value,
    decisions: &'a DecisionRecord,
    position: &'a JourneyPosition,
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
        }
    }
    pub(super) fn route_model_path(&self) -> Option<String> {
        self.selection().route_model_path()
    }
    pub(super) fn route_provider(&self) -> Option<(usize, String)> {
        self.selection().route_provider()
    }
    pub(super) fn current_preset(&self) -> Option<ProviderPreset> {
        self.selection().current_preset()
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
        }
    }
    pub(super) fn route_model_path(&self) -> Option<String> {
        self.selection().route_model_path()
    }
    pub(super) fn provider_path(&self) -> Option<String> {
        self.selection().provider_path()
    }
    pub(super) fn current_preset(&self) -> Option<ProviderPreset> {
        self.selection().current_preset()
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
