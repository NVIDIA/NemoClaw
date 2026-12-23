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

    pub(super) fn remove_authored_service_for_route(&mut self, route_index: usize) {
        let Some(service_name) = self.decisions.authored_services.remove(&route_index) else {
            return;
        };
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
        let qualifying = self.qualifying_managed_models(kind);
        let initial = qualifying.first().ok_or_else(|| {
            diagnostic(
                "journey",
                "No qualified model is available for this host's observed hardware.",
            )
        })?;
        let provider_path = format!("/spec/inferenceProviders/{}", escape_pointer(&name));
        let route_path = format!(
            "{}/{route_index}",
            routes_path(&self.authored.values)
                .ok_or_else(|| diagnostic("journey", "Inference routes are unavailable."))?
        );
        self.remove_authored_service_for_route(route_index);
        let service_name = kind.service_name().to_owned();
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
        overrides.insert("model".into(), Value::String(initial.entry.id.into()));
        if let Some(max_tokens) = initial.entry.max_tokens {
            overrides.insert("maxTokens".into(), serde_json::json!(max_tokens));
        } else {
            overrides.remove("maxTokens");
        }

        let model_path = format!("{route_path}/overrides/model");
        for route in self.routes_for_provider(&name) {
            self.decisions.selected_presets.remove(&route);
            self.decisions.accepted_presets.remove(&route);
        }
        self.decisions
            .selected_managed_inference
            .insert(route_index, kind);
        self.decisions
            .authored_services
            .insert(route_index, service_name);
        self.decisions.accepted_managed_models.remove(&route_index);
        self.decisions.accepted.insert(model_path);
        self.decisions.forget_model_settings(route_index);
        Ok(())
    }

    pub(super) fn put_managed_model(
        &mut self,
        kind: ManagedServiceKind,
        model_id: &str,
    ) -> Result<(), Diagnostics> {
        let (route_index, _) = self.preset_route_provider().ok_or_else(|| {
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
            .unwrap_or_else(|| kind.service_name().to_owned());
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

        let route_path = format!(
            "{}/{route_index}",
            routes_path(&self.authored.values)
                .ok_or_else(|| diagnostic("journey", "Inference routes are unavailable."))?
        );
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
        overrides.insert("model".into(), Value::String(chosen.entry.id.into()));
        if let Some(max_tokens) = chosen.entry.max_tokens {
            overrides.insert("maxTokens".into(), serde_json::json!(max_tokens));
        } else {
            overrides.remove("maxTokens");
        }
        self.decisions
            .accepted
            .insert(format!("{route_path}/overrides/model"));
        self.decisions.forget_model_settings(route_index);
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
        let route_path = format!(
            "{}/{route_index}",
            routes_path(&self.authored.values)
                .ok_or_else(|| { diagnostic("journey", "Inference routes are unavailable.") })?
        );
        let api_path = format!("{provider_path}/api");
        let endpoint_path = format!("{provider_path}/endpoint");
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
            self.remove_authored_service_for_route(route_index);
            self.decisions
                .selected_managed_inference
                .remove(&route_index);
            self.decisions.accepted_managed_models.remove(&route_index);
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
