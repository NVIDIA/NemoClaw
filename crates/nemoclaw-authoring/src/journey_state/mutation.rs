// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl JourneyState {
    pub(super) fn reopen_models_for_provider(&mut self, provider: &str, cause: &str) {
        for index in self.routes_for_provider(provider) {
            let model = format!(
                "{}/{index}/overrides/model",
                routes_path(&self.authored.values).expect("provider routes")
            );
            self.decisions.reopen(&model, cause);
            self.position.completed_routes.remove(&index);
            self.decisions.forget_model_settings(index);
        }
    }

    fn routes_for_provider(&self, provider: &str) -> Vec<usize> {
        routes_path(&self.authored.values)
            .and_then(|path| self.authored.values.pointer(&path))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
            .filter_map(|(index, route)| {
                (route.get("providerRef").and_then(Value::as_str) == Some(provider))
                    .then_some(index)
            })
            .collect()
    }

    fn unique_service_name(&self, base: &str) -> String {
        let existing = self
            .authored
            .values
            .pointer("/spec/services")
            .and_then(Value::as_object);
        let taken = |name: &str| existing.is_some_and(|services| services.contains_key(name));
        if !taken(base) {
            return base.to_owned();
        }
        for n in 2.. {
            let candidate = format!("{base}-{n}");
            if !taken(&candidate) {
                return candidate;
            }
        }
        unreachable!()
    }

    pub(super) fn remove_authored_service_for_routes(&mut self, routes: &[usize]) {
        let mut removed_names = Vec::new();
        for &route_index in routes {
            if let Some(service_name) = self.decisions.authored_services.remove(&route_index) {
                removed_names.push(service_name);
            }
        }
        for service_name in removed_names {
            // Keep the service if another route still references it.
            if self
                .decisions
                .authored_services
                .values()
                .any(|other| other == &service_name)
            {
                continue;
            }
            if let Some(services) = self
                .authored
                .values
                .pointer_mut("/spec/services")
                .and_then(Value::as_object_mut)
            {
                services.remove(&service_name);
                if services.is_empty()
                    && let Some(spec) = self
                        .authored
                        .values
                        .pointer_mut("/spec")
                        .and_then(Value::as_object_mut)
                {
                    spec.remove("services");
                }
            }
            let prefix = format!("/spec/services/{}/", escape_pointer(&service_name));
            self.decisions
                .accepted
                .retain(|id| !id.starts_with(&prefix));
            self.decisions.omitted.retain(|id| !id.starts_with(&prefix));
            self.decisions
                .defaulted
                .retain(|id| !id.starts_with(&prefix));
            self.decisions
                .reopened_by
                .retain(|id, _| !id.starts_with(&prefix));
        }
    }

    fn apply_managed_route_overrides(
        &mut self,
        routes_base: &str,
        route_index: usize,
        model_id: &str,
        max_tokens: Option<u32>,
    ) -> Result<(), Diagnostics> {
        let route_path = format!("{routes_base}/{route_index}");
        let route = self
            .authored
            .values
            .pointer_mut(&route_path)
            .and_then(Value::as_object_mut)
            .ok_or_else(|| diagnostic("journey", "The route must be an object."))?;
        let overrides = route
            .entry("overrides")
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or_else(|| diagnostic("journey", "The route needs model overrides."))?;
        overrides.insert("model".into(), Value::String(model_id.into()));
        let max_tokens_path = format!("{route_path}/overrides/maxTokens");
        if let Some(tokens) = max_tokens {
            overrides.insert("maxTokens".into(), serde_json::json!(tokens));
            self.decisions.authored_max_tokens.insert(route_index);
            self.decisions.accepted.insert(max_tokens_path);
        } else if self.decisions.authored_max_tokens.remove(&route_index) {
            overrides.remove("maxTokens");
            self.decisions.accepted.remove(&max_tokens_path);
        }
        self.decisions
            .accepted
            .insert(format!("{route_path}/overrides/model"));
        self.decisions.forget_model_settings(route_index);
        Ok(())
    }

    pub(super) fn put_managed_inference(
        &mut self,
        kind: ManagedServiceKind,
    ) -> Result<(), Diagnostics> {
        let (route_index, name) = self.preset_route_provider().ok_or_else(|| {
            diagnostic(
                "journey",
                "Managed inference requires a selected route with an editable provider.",
            )
        })?;
        // Re-confirming the same managed kind preserves the chosen model and image.
        if self.decisions.selected_managed_inference.get(&route_index) == Some(&kind)
            && self.decisions.authored_services.contains_key(&route_index)
        {
            return Ok(());
        }
        let qualifying = self.qualifying_managed_models(kind);
        let initial = qualifying.first().ok_or_else(|| {
            diagnostic(
                "journey",
                "No qualified model is available for this host's observed hardware.",
            )
        })?;
        let provider_path = format!("/spec/inferenceProviders/{}", escape_pointer(&name));
        let routes_base = routes_path(&self.authored.values)
            .ok_or_else(|| diagnostic("journey", "Inference routes are unavailable."))?;
        let sibling_routes = self.routes_for_provider(&name);
        self.remove_authored_service_for_routes(&sibling_routes);
        let service_name = self.unique_service_name(kind.service_name());
        let spec = self
            .authored
            .values
            .pointer_mut("/spec")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| diagnostic("journey", "Spec must be an object."))?;
        let services = spec
            .entry("services")
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or_else(|| diagnostic("journey", "Services must be an object."))?;
        services.insert(service_name.clone(), initial.service_value());

        let provider = self
            .authored
            .values
            .pointer_mut(&provider_path)
            .and_then(Value::as_object_mut)
            .ok_or_else(|| diagnostic("journey", "The shared provider must be an object."))?;
        provider.insert("provider".into(), Value::String("openai".into()));
        provider.insert("serviceRef".into(), Value::String(service_name.clone()));
        provider.remove("endpoint");
        provider.remove("credential");
        provider.remove("api");

        for route in &sibling_routes {
            self.apply_managed_route_overrides(
                &routes_base,
                *route,
                initial.entry.id,
                initial.entry.max_tokens,
            )?;
            self.decisions.selected_presets.remove(route);
            self.decisions.accepted_presets.remove(route);
            self.decisions
                .selected_managed_inference
                .insert(*route, kind);
            self.decisions
                .authored_services
                .insert(*route, service_name.clone());
            self.decisions.accepted_managed_models.remove(route);
        }
        Ok(())
    }

    pub(super) fn put_managed_model(
        &mut self,
        kind: ManagedServiceKind,
        model_id: &str,
    ) -> Result<(), Diagnostics> {
        let (route_index, name) = self.preset_route_provider().ok_or_else(|| {
            diagnostic(
                "journey",
                "Managed model selection requires a selected route.",
            )
        })?;
        let qualifying = self.qualifying_managed_models(kind);
        let chosen = qualifying
            .into_iter()
            .find(|candidate| candidate.entry.id == model_id)
            .ok_or_else(|| {
                diagnostic(
                    "journey",
                    "The selected model does not qualify for this host's hardware.",
                )
            })?;
        let service_name = self
            .decisions
            .authored_services
            .get(&route_index)
            .cloned()
            .unwrap_or_else(|| self.unique_service_name(kind.service_name()));
        let existing_image = self
            .authored
            .values
            .pointer(&format!(
                "/spec/services/{}/image",
                escape_pointer(&service_name)
            ))
            .cloned();
        let mut service_value = chosen.service_value();
        if let Some(image) = existing_image
            && let Some(object) = service_value.as_object_mut()
        {
            object.insert("image".into(), image);
        }
        let services = self
            .authored
            .values
            .pointer_mut("/spec/services")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| diagnostic("journey", "Services must be an object."))?;
        services.insert(service_name, service_value);

        let routes_base = routes_path(&self.authored.values)
            .ok_or_else(|| diagnostic("journey", "Inference routes are unavailable."))?;
        for route in self.routes_for_provider(&name) {
            self.apply_managed_route_overrides(
                &routes_base,
                route,
                chosen.entry.id,
                chosen.entry.max_tokens,
            )?;
        }
        Ok(())
    }

    /// Revert every journey-authored managed service back to the default hosted
    /// preset when the gateway is no longer a local managed Docker target.
    pub(super) fn revert_authored_services_to_hosted(
        &mut self,
        cause: &str,
    ) -> Result<(), Diagnostics> {
        let managed_routes: Vec<usize> = self.decisions.authored_services.keys().copied().collect();
        if managed_routes.is_empty() {
            return Ok(());
        }
        let saved_route = self.position.selected_route;
        let mut reverted_routes = Vec::new();
        for route in managed_routes {
            if !self.decisions.authored_services.contains_key(&route) {
                continue;
            }
            self.position.selected_route = Some(route);
            self.put_inference_preset(ProviderPreset::NvidiaEndpoints)?;
            reverted_routes.push(route);
        }
        self.position.selected_route = saved_route;
        for route in reverted_routes {
            self.decisions.accepted_presets.remove(&route);
        }
        self.decisions.reopen(INFERENCE_PRESET, cause);
        Ok(())
    }

    pub(super) fn put_inference_preset(
        &mut self,
        preset: ProviderPreset,
    ) -> Result<(), Diagnostics> {
        let (route_index, name) = self.preset_route_provider().ok_or_else(|| {
            diagnostic(
                "journey",
                "Inference presets require a selected route using an external provider.",
            )
        })?;
        let provider_path = format!("/spec/inferenceProviders/{}", escape_pointer(&name));
        let routes_base = routes_path(&self.authored.values)
            .ok_or_else(|| diagnostic("journey", "Inference routes are unavailable."))?;
        let route_path = format!("{routes_base}/{route_index}");
        let api_path = format!("{provider_path}/api");
        let endpoint_path = format!("{provider_path}/endpoint");
        let sibling_routes = self.routes_for_provider(&name);
        let was_managed = self
            .decisions
            .selected_managed_inference
            .contains_key(&route_index);
        let previous = self.current_preset();
        if !was_managed && previous == Some(preset) {
            self.decisions.selected_presets.insert(route_index, preset);
            return Ok(());
        }
        if was_managed {
            self.remove_authored_service_for_routes(&sibling_routes);
            for &route in &sibling_routes {
                self.decisions.selected_managed_inference.remove(&route);
                self.decisions.accepted_managed_models.remove(&route);
                if self.decisions.authored_max_tokens.remove(&route) {
                    let max_tokens_path = format!("{routes_base}/{route}/overrides/maxTokens");
                    if let Some(overrides) = self
                        .authored
                        .values
                        .pointer_mut(&format!("{routes_base}/{route}/overrides"))
                        .and_then(Value::as_object_mut)
                    {
                        overrides.remove("maxTokens");
                    }
                    self.decisions.accepted.remove(&max_tokens_path);
                }
            }
        }
        let before_values = self.authored.values.clone();
        let profile = preset.profile();
        let old_api = self
            .authored
            .values
            .pointer(&api_path)
            .cloned()
            .and_then(|value| serde_json::from_value::<InferenceApi>(value).ok());
        let api = old_api
            .filter(|api| preset.apis().contains(api))
            .unwrap_or(preset.apis()[0]);
        let provider = self
            .authored
            .values
            .pointer_mut(&provider_path)
            .and_then(Value::as_object_mut)
            .ok_or_else(|| diagnostic("journey", "The shared provider must be an object."))?;
        provider.remove("serviceRef");
        provider.insert(
            "provider".into(),
            Value::String(profile.kind.as_str().into()),
        );
        provider.insert(
            "api".into(),
            serde_json::to_value(api).expect("SDK API serializes"),
        );
        // A compatible preset's endpoint is a placeholder that names no
        // server; the endpoint question asks for the user's own.
        if profile.custom_endpoint {
            provider.remove("endpoint");
        } else {
            provider.insert("endpoint".into(), Value::String(profile.endpoint.into()));
        }
        provider.insert(
            "credential".into(),
            serde_json::json!({"env": profile.credential}),
        );
        let route = self
            .authored
            .values
            .pointer_mut(&route_path)
            .and_then(Value::as_object_mut)
            .ok_or_else(|| diagnostic("journey", "The route must be an object."))?;
        let overrides = route
            .get_mut("overrides")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| diagnostic("journey", "The route needs model overrides."))?;
        if let Some(model) = profile.default_model {
            overrides.insert("model".into(), Value::String(model.into()));
        } else {
            overrides.remove("model");
        }
        for route in self.routes_for_provider(&name) {
            self.decisions.selected_presets.remove(&route);
            self.decisions.accepted_presets.remove(&route);
        }
        self.reopen_models_for_provider(&name, INFERENCE_PRESET);
        self.decisions.selected_presets.insert(route_index, preset);
        for field in [
            api_path,
            endpoint_path,
            format!("{provider_path}/credential/env"),
        ] {
            self.decisions.reopen(&field, INFERENCE_PRESET);
            self.decisions.omitted.remove(&field);
        }
        for field in self.decisions.accepted.clone() {
            if field.starts_with('/')
                && before_values.pointer(&field) != self.authored.values.pointer(&field)
            {
                self.decisions.reopen(&field, INFERENCE_PRESET);
                self.decisions.omitted.remove(&field);
            }
        }
        Ok(())
    }
}
