// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::{decision_record::ManagedRoute, *};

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

    pub(super) fn routes_for_provider(&self, provider: &str) -> Vec<usize> {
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

    /// Serve `route` from the managed service another route on its provider
    /// uses, with that route's model, when the provider now refers to one.
    pub(super) fn join_managed_service(&mut self, route: usize) -> Result<(), Diagnostics> {
        let Some(routes_base) = routes_path(&self.authored.values) else {
            return Ok(());
        };
        let Some(provider) = self
            .authored
            .values
            .pointer(&format!("{routes_base}/{route}/providerRef"))
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            return Ok(());
        };
        let Some((sibling, managed)) = self
            .routes_for_provider(&provider)
            .into_iter()
            .filter(|&sibling| sibling != route)
            .find_map(|sibling| {
                Some((
                    sibling,
                    self.decisions.managed_routes.get(&sibling)?.clone(),
                ))
            })
        else {
            return Ok(());
        };
        let overrides = self
            .authored
            .values
            .pointer(&format!("{routes_base}/{sibling}/overrides"));
        let Some(model) = overrides
            .and_then(|overrides| overrides.get("model"))
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            return Ok(());
        };
        let max_tokens = managed
            .wrote_max_tokens
            .then(|| overrides.and_then(|overrides| overrides.get("maxTokens")))
            .flatten()
            .and_then(Value::as_u64)
            .and_then(|tokens| u32::try_from(tokens).ok());
        let wrote_max_tokens =
            self.write_managed_overrides(&routes_base, route, &model, max_tokens)?;
        for setting in ["model", "maxTokens"] {
            self.decisions
                .reopened_by
                .remove(&format!("{routes_base}/{route}/overrides/{setting}"));
        }
        self.decisions.managed_routes.insert(
            route,
            ManagedRoute {
                wrote_max_tokens,
                ..managed
            },
        );
        Ok(())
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
        (2..)
            .map(|n| format!("{base}-{n}"))
            .find(|name| !taken(name))
            .expect("unbounded range")
    }

    fn clear_managed_routes(&mut self, routes: &[usize], routes_base: &str) {
        let removed: Vec<String> = routes
            .iter()
            .filter_map(|&route| {
                let managed = self.decisions.managed_routes.remove(&route)?;
                if managed.wrote_max_tokens {
                    if let Some(overrides) = self
                        .authored
                        .values
                        .pointer_mut(&format!("{routes_base}/{route}/overrides"))
                        .and_then(Value::as_object_mut)
                    {
                        overrides.remove("maxTokens");
                    }
                    self.decisions
                        .accepted
                        .remove(&format!("{routes_base}/{route}/overrides/maxTokens"));
                }
                Some(managed.service)
            })
            .collect();
        for service_name in removed {
            if self
                .decisions
                .managed_routes
                .values()
                .any(|other| other.service == service_name)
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
            for set in [
                &mut self.decisions.accepted,
                &mut self.decisions.omitted,
                &mut self.decisions.defaulted,
            ] {
                set.retain(|id| !id.starts_with(&prefix));
            }
            self.decisions
                .reopened_by
                .retain(|id, _| !id.starts_with(&prefix));
        }
    }

    fn write_managed_service(
        &mut self,
        service_name: &str,
        mut value: Value,
        preserve_image: bool,
    ) -> Result<(), Diagnostics> {
        if preserve_image
            && let Some(image) = self
                .authored
                .values
                .pointer(&format!(
                    "/spec/services/{}/image",
                    escape_pointer(service_name)
                ))
                .cloned()
            && let Some(object) = value.as_object_mut()
        {
            object.insert("image".into(), image);
        }
        self.authored
            .values
            .pointer_mut("/spec")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| diagnostic("journey", "Spec must be an object."))?
            .entry("services")
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or_else(|| diagnostic("journey", "Services must be an object."))?
            .insert(service_name.to_owned(), value);
        Ok(())
    }

    fn write_managed_overrides(
        &mut self,
        routes_base: &str,
        route_index: usize,
        model_id: &str,
        max_tokens: Option<u32>,
    ) -> Result<bool, Diagnostics> {
        let route_path = format!("{routes_base}/{route_index}");
        let overrides = self
            .authored
            .values
            .pointer_mut(&route_path)
            .and_then(Value::as_object_mut)
            .ok_or_else(|| diagnostic("journey", "The route must be an object."))?
            .entry("overrides")
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or_else(|| diagnostic("journey", "The route needs model overrides."))?;
        overrides.insert("model".into(), Value::String(model_id.into()));
        let max_tokens_path = format!("{route_path}/overrides/maxTokens");
        let wrote_max_tokens = if let Some(tokens) = max_tokens {
            overrides.insert("maxTokens".into(), serde_json::json!(tokens));
            self.decisions.accepted.insert(max_tokens_path);
            true
        } else {
            if self
                .decisions
                .managed_routes
                .get(&route_index)
                .is_some_and(|managed| managed.wrote_max_tokens)
            {
                overrides.remove("maxTokens");
                self.decisions.accepted.remove(&max_tokens_path);
            }
            false
        };
        self.decisions
            .accepted
            .insert(format!("{route_path}/overrides/model"));
        self.decisions.forget_model_settings(route_index);
        Ok(wrote_max_tokens)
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
        if self
            .decisions
            .managed_routes
            .get(&route_index)
            .is_some_and(|managed| managed.kind == kind)
        {
            return Ok(());
        }
        let initial = self
            .qualifying_managed_models(kind)
            .into_iter()
            .next()
            .ok_or_else(|| {
                diagnostic(
                    "journey",
                    if kind == ManagedServiceKind::OllamaProxy {
                        "No installed model is available from the local Ollama daemon."
                    } else {
                        "No qualified model is available for this host's observed hardware."
                    },
                )
            })?;
        let routes_base = routes_path(&self.authored.values)
            .ok_or_else(|| diagnostic("journey", "Inference routes are unavailable."))?;
        let sibling_routes = self.routes_for_provider(&name);
        self.clear_managed_routes(&sibling_routes, &routes_base);
        let service_name = self.unique_service_name(kind.service_name());
        self.write_managed_service(&service_name, initial.service_value, false)?;

        let provider = self
            .authored
            .values
            .pointer_mut(&format!(
                "/spec/inferenceProviders/{}",
                escape_pointer(&name)
            ))
            .and_then(Value::as_object_mut)
            .ok_or_else(|| diagnostic("journey", "The shared provider must be an object."))?;
        provider.insert("provider".into(), Value::String("openai".into()));
        provider.insert("serviceRef".into(), Value::String(service_name.clone()));
        for key in ["endpoint", "credential", "api"] {
            provider.remove(key);
        }

        for route in sibling_routes {
            let wrote_max_tokens =
                self.write_managed_overrides(&routes_base, route, &initial.id, initial.max_tokens)?;
            self.decisions.selected_presets.remove(&route);
            self.decisions.accepted_presets.remove(&route);
            self.decisions.managed_routes.insert(
                route,
                ManagedRoute {
                    kind,
                    service: service_name.clone(),
                    model_accepted: false,
                    wrote_max_tokens,
                },
            );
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
        let chosen = self
            .qualifying_managed_models(kind)
            .into_iter()
            .find(|candidate| candidate.id == model_id)
            .ok_or_else(|| {
                diagnostic(
                    "journey",
                    if kind == ManagedServiceKind::OllamaProxy {
                        "The selected model is not installed on the local Ollama daemon."
                    } else {
                        "The selected model does not qualify for this host's hardware."
                    },
                )
            })?;
        let service_name = self
            .decisions
            .managed_routes
            .get(&route_index)
            .map(|managed| managed.service.clone())
            .unwrap_or_else(|| self.unique_service_name(kind.service_name()));
        self.write_managed_service(&service_name, chosen.service_value, true)?;
        let routes_base = routes_path(&self.authored.values)
            .ok_or_else(|| diagnostic("journey", "Inference routes are unavailable."))?;
        for route in self.routes_for_provider(&name) {
            let wrote_max_tokens =
                self.write_managed_overrides(&routes_base, route, &chosen.id, chosen.max_tokens)?;
            if let Some(managed) = self.decisions.managed_routes.get_mut(&route) {
                managed.wrote_max_tokens = wrote_max_tokens;
            }
        }
        Ok(())
    }

    /// Revert every journey-authored managed service back to the default hosted
    /// preset when the gateway is no longer a local managed Docker target.
    pub(super) fn revert_authored_services_to_hosted(
        &mut self,
        cause: &str,
    ) -> Result<(), Diagnostics> {
        let managed_routes: Vec<usize> = self.decisions.managed_routes.keys().copied().collect();
        let saved_route = self.position.selected_route;
        let mut reverted = Vec::new();
        for route in managed_routes {
            if self.decisions.managed_routes.contains_key(&route) {
                self.position.selected_route = Some(route);
                self.put_inference_preset(ProviderPreset::NvidiaEndpoints)?;
                reverted.push(route);
            }
        }
        self.position.selected_route = saved_route;
        for route in reverted {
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
        let was_managed = self.decisions.managed_routes.contains_key(&route_index);
        if !was_managed && self.current_preset() == Some(preset) {
            self.decisions.selected_presets.insert(route_index, preset);
            return Ok(());
        }
        if was_managed {
            self.clear_managed_routes(&sibling_routes, &routes_base);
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
