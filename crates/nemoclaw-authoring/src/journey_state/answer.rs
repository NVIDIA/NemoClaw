// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn is_image_ref_question(id: &str) -> bool {
    id.strip_prefix("/spec/sandboxes/")
        .and_then(|rest| rest.strip_suffix("/image/ref"))
        .is_some_and(|name| !name.is_empty() && !name.contains('/'))
        || id
            .strip_prefix("/spec/services/")
            .and_then(|rest| rest.strip_suffix("/image"))
            .is_some_and(|name| !name.is_empty() && !name.contains('/'))
}

impl JourneyState {
    /// Accept or omit an active answer. Previously accepted fields may be
    /// revisited; invalid answers leave the state unchanged.
    pub fn answer(
        &mut self,
        capabilities: &Capabilities,
        id: &str,
        value: Option<Value>,
    ) -> Result<(), Diagnostics> {
        let resolution = self.resolve(capabilities)?;
        let question = if let Some(question) = resolution.question(id) {
            question.clone()
        } else if matches!(
            self.decision_status(id),
            DecisionStatus::Accepted | DecisionStatus::Omitted
        ) {
            self.revisitable_question(capabilities, id)?
        } else {
            return Err(diagnostic("journey", "This question is not active."));
        };
        if value.is_none() && question.required {
            return Err(diagnostic("journey", "This question is required."));
        }
        if value.is_none() && !question.omittable() {
            return Err(diagnostic(
                "journey",
                "Omitting this question would select its default; choose it instead.",
            ));
        }
        if question.target == QuestionTarget::Harness && question.choices.is_empty() {
            return Err(diagnostic(
                "journey",
                "No harness choices are advertised by the current Fabric catalog.",
            ));
        }
        if let Some(value) = &value
            && !question.choices.is_empty()
            && !question.choices.contains(value)
            && !question.allows_custom_answer()
            && question.kind != JourneyQuestionKind::MultipleSelection
        {
            return Err(diagnostic(
                "journey",
                "The answer is not an advertised choice.",
            ));
        }
        if let Some(value) = &value
            && schema_accepts(&question.schema, value) != Some(true)
        {
            if is_image_ref_question(id) {
                return Err(diagnostic(
                    "journey",
                    "Use an immutable repository digest: NAME@sha256: followed by 64 hexadecimal digits. A tag or image config ID cannot replace a repository digest; inspect RepoDigests on the selected engine.",
                ));
            }
            return Err(diagnostic(
                "journey",
                "The answer does not satisfy its field schema.",
            ));
        }
        // A template's placeholder digest satisfies the schema but names no
        // image.
        if is_image_ref_question(id)
            && value
                .as_ref()
                .and_then(Value::as_str)
                .is_some_and(nemoclaw_sdk::config::is_placeholder_image)
        {
            let message = if id.starts_with("/spec/services/") {
                "This is the template's all-zero placeholder digest, which names no image. Enter the digest of the service image."
            } else {
                "This is the template's all-zero placeholder digest, which names no image. Enter the image's reference from the Images table of the release notes, or the digest of an image you built."
            };
            return Err(diagnostic("journey", message));
        }
        if matches!(
            question.target,
            QuestionTarget::SdkField {
                role: SdkFieldRole::ProviderEndpoint,
                ..
            }
        ) && let Some(endpoint) = value.as_ref().and_then(Value::as_str)
        {
            nemoclaw_sdk::config::validate_endpoint_url(endpoint)
                .map_err(|error| diagnostic("journey", &error.to_string()))?;
            if endpoint_host(endpoint).is_some_and(|host| is_placeholder_host(&host)) {
                return Err(diagnostic(
                    "journey",
                    "This endpoint is a placeholder; example.com names no inference server. Enter your inference endpoint's URL.",
                ));
            }
        }
        let mut candidate = self.clone();
        let omitted = value.is_none();
        match &question.target {
            QuestionTarget::NetworkPresets => {
                candidate
                    .put_network_presets(value.clone().unwrap_or_else(|| serde_json::json!([])))?;
            }
            QuestionTarget::NetworkTier => {
                candidate
                    .put_network_tier(value.as_ref().and_then(Value::as_str).expect("required"))?;
            }
            QuestionTarget::DeploymentName => {
                candidate.authored.put_name(value.expect("required"))?;
                if PartialDocument::from_value(candidate.authored.values.clone())
                    .assess()
                    .issues()
                    .iter()
                    .any(|issue| issue.path() == NAME && issue.kind() == PartialIssueKind::Invalid)
                {
                    return Err(diagnostic(
                        "journey",
                        "The deployment name does not satisfy the SDK schema.",
                    ));
                }
            }
            QuestionTarget::Harness => {
                candidate.keep_local_nim_for(value.as_ref().and_then(Value::as_str))?;
                candidate.authored.put_harness(
                    &candidate.position,
                    value.expect("required"),
                    &self.definition.harness_values,
                )?;
                candidate.drop_network_presets_without_harness_support()?;
            }
            QuestionTarget::StructuralForm { path } => {
                let selected = value
                    .as_ref()
                    .and_then(Value::as_str)
                    .expect("advertised form")
                    .to_owned();
                for other in question
                    .choices()
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|other| *other != selected)
                {
                    let field = format!("{path}/{}", escape_pointer(other));
                    candidate.authored.put_sdk_field(&field, None)?;
                    candidate.decisions.accepted.remove(&field);
                }
                candidate
                    .position
                    .selected_forms
                    .insert(path.into(), selected);
            }
            QuestionTarget::RouteSelection { routes } => {
                let name = value
                    .as_ref()
                    .and_then(Value::as_str)
                    .expect("advertised route");
                let index = routes
                    .iter()
                    .find_map(|(route_name, index)| (route_name == name).then_some(*index))
                    .ok_or_else(|| diagnostic("journey", "The selected route is unavailable."))?;
                candidate.position.select_route(index);
            }
            QuestionTarget::InferencePreset { .. } => {
                let choice = value
                    .as_ref()
                    .and_then(Value::as_str)
                    .expect("advertised preset");
                let local = candidate.route_nim().is_some();
                if choice == crate::local_nim::LOCAL_NIM {
                    if !local {
                        // A local NIM replaces a hosted provider, so a managed
                        // service the journey wrote goes back to hosted first.
                        if candidate.position.selected_route.is_some_and(|route| {
                            candidate.decisions.managed_routes.contains_key(&route)
                        }) {
                            candidate.put_inference_preset(ProviderPreset::NvidiaEndpoints)?;
                        }
                        // The model chosen before, if this machine still runs it.
                        let offered = candidate.offered_nim_models();
                        let left = candidate
                            .decisions
                            .left_local_nim
                            .as_ref()
                            .map(|left| left.model.as_str());
                        let model = *offered
                            .iter()
                            .find(|model| Some(model.name) == left)
                            .or_else(|| offered.first())
                            .ok_or_else(|| {
                                diagnostic(
                                    "journey",
                                    "No qualified NIM model runs on this machine.",
                                )
                            })?;
                        candidate.put_local_nim(model)?;
                    }
                } else {
                    if local {
                        candidate.leave_local_nim()?;
                    }
                    if let Some(kind) = ManagedServiceKind::from_preset_id(choice) {
                        candidate.put_managed_inference(kind)?;
                    } else {
                        candidate.put_inference_preset(
                            ProviderPreset::from_id(choice).expect("advertised preset"),
                        )?;
                    }
                }
            }
            QuestionTarget::ManagedModel { kind, .. } => {
                let model = value
                    .as_ref()
                    .and_then(Value::as_str)
                    .expect("advertised managed model");
                candidate.put_managed_model(*kind, model)?;
            }
            QuestionTarget::AdapterSetting { adapter, pointer } => {
                if harness_kind(&candidate.authored.values) != Some(adapter.as_str()) {
                    return Err(diagnostic("journey", "This adapter setting is not active."));
                }
                candidate.authored.put_setting(pointer, value.clone())?;
            }
            QuestionTarget::WorkflowSetting { pointer } => {
                candidate.authored.put_native_field(
                    NativeSettingOwner::Workflow,
                    pointer,
                    value.clone(),
                )?;
            }
            QuestionTarget::ModelSetting { route, pointer } => {
                candidate.authored.put_native_field(
                    NativeSettingOwner::Model(*route),
                    pointer,
                    value.clone(),
                )?;
            }
            QuestionTarget::SdkField { path, role } => {
                let previous = candidate.authored.values.pointer(path).cloned();
                // The provider's key names it; its routes refer to that name.
                let provider_for_dependency = if matches!(
                    role,
                    SdkFieldRole::ProviderApi | SdkFieldRole::ProviderEndpoint
                ) {
                    path.rsplit('/')
                        .nth(1)
                        .map(|key| key.replace("~1", "/").replace("~0", "~"))
                } else {
                    None
                };
                let before = candidate.authored.values.clone();
                // The target question answers with a key. The same key keeps
                // its settings; another key starts without the previous ones.
                let written = match (role, &value) {
                    (SdkFieldRole::GatewayTarget, Some(Value::String(key))) => {
                        let settings = previous
                            .as_ref()
                            .and_then(|target| target.get(key))
                            .cloned()
                            .unwrap_or_else(|| Value::Object(Map::new()));
                        Some(Value::Object(Map::from_iter([(key.clone(), settings)])))
                    }
                    _ => value.clone(),
                };
                candidate.authored.put_sdk_field(path, written)?;
                if previous != candidate.authored.values.pointer(path).cloned() {
                    candidate.authored.remove_inactive_siblings(path, &before);
                    if let Some(provider) = provider_for_dependency {
                        candidate.reopen_models_for_provider(&provider, path);
                    }
                }
                if *role == SdkFieldRole::GatewayEngine {
                    candidate.authored.generated_gateway_engine = false;
                }
                // A NIM serves only the model its service names: another
                // qualified model rewrites the service, and its image is asked
                // again. A template's NIM keeps the model it was written with.
                let nim_model_answer = candidate.route_nim().is_some()
                    && candidate.route_model_path().as_deref() == Some(path.as_str());
                if nim_model_answer
                    && let Some(name) = value.as_ref().and_then(Value::as_str)
                    && previous.as_ref().and_then(Value::as_str) != Some(name)
                {
                    let model = crate::local_nim::NimModel::named(name).ok_or_else(|| {
                        let names = crate::local_nim::NIM_MODELS
                            .iter()
                            .map(|model| model.name)
                            .collect::<Vec<_>>()
                            .join(", ");
                        diagnostic(
                            "journey",
                            &format!("A local NIM serves only its qualified models: {names}."),
                        )
                    })?;
                    if candidate.chose_local_nim() {
                        candidate.put_nim_model(model)?;
                    } else {
                        candidate.put_template_nim_model(model)?;
                    }
                }
                if candidate.decisions.before_local_nim.is_some()
                    && let Some(reason) =
                        super::local_nim::gateway_blocks_nim(&candidate.authored.values)
                {
                    return Err(diagnostic(
                        "journey",
                        &format!("{reason} Choose another provider first."),
                    ));
                }
                if matches!(
                    role,
                    SdkFieldRole::GatewayTarget | SdkFieldRole::GatewayManagement
                ) {
                    candidate.authored.sync_gateway_engine_for_target(
                        candidate.answered_engines.as_deref().unwrap_or_default(),
                    )?;
                    candidate.authored.sync_gateway_port()?;
                }
                if matches!(
                    role,
                    SdkFieldRole::GatewayTarget
                        | SdkFieldRole::GatewayManagement
                        | SdkFieldRole::GatewayEngine
                ) && !candidate.is_managed_docker_gateway()
                    && !candidate.decisions.managed_routes.is_empty()
                {
                    candidate.revert_authored_services_to_hosted(path)?;
                }
                // Another NIM model needs its own image, which is asked again.
                if !nim_model_answer
                    && self
                        .definition
                        .ask_scopes
                        .contains(&JourneyScope::DeploymentFields)
                    && !self
                        .definition
                        .for_harness(harness_kind(&self.authored.values))
                        .ask
                        .contains(path)
                    && resolution.question(id).is_some()
                    && PartialDocument::from_value(self.authored.values.clone())
                        .assess()
                        .document()
                        .is_some()
                    && PartialDocument::from_value(candidate.authored.values.clone())
                        .assess()
                        .document()
                        .is_none()
                {
                    return Err(diagnostic(
                        "journey",
                        "The deployment answer invalidates the SDK document.",
                    ));
                }
            }
        }
        candidate
            .decisions
            .record_answer(id, &question.target, omitted);
        // Later answers start by resolving, so never commit a state that cannot resolve.
        for question in candidate.resolve(capabilities)?.questions() {
            if question.required {
                candidate
                    .decisions
                    .reopen_omission(question.id(), &question.target, id);
            }
        }
        *self = candidate;
        Ok(())
    }

    pub(super) fn revisitable_question(
        &self,
        capabilities: &Capabilities,
        id: &str,
    ) -> Result<JourneyQuestion, Diagnostics> {
        let mut previous = self.clone();
        let target = previous
            .decisions
            .targets
            .get(id)
            .cloned()
            .ok_or_else(|| diagnostic("journey", "This question is no longer applicable."))?;
        previous.decisions.accepted.remove(id);
        if let QuestionTarget::InferencePreset { route } = target {
            previous.decisions.accepted_presets.remove(&route);
        }
        if let QuestionTarget::ManagedModel { route, .. } = target
            && let Some(managed) = previous.decisions.managed_routes.get_mut(&route)
        {
            managed.model_accepted = false;
        }
        previous.decisions.omitted.remove(id);
        let suggestion = match &target {
            QuestionTarget::NetworkPresets => {
                Some(serde_json::json!(self.decisions.network_presets))
            }
            QuestionTarget::NetworkTier => self.decisions.network_tier.clone().map(Value::String),
            QuestionTarget::DeploymentName => {
                let value = previous.authored.values.pointer(NAME).cloned();
                previous
                    .authored
                    .values
                    .pointer_mut("/metadata")
                    .and_then(Value::as_object_mut)
                    .ok_or_else(|| diagnostic("journey", "Metadata must be an object."))?
                    .remove("name");
                value
            }
            QuestionTarget::Harness => {
                let owner_path = harness_path(&previous.authored.values)
                    .ok_or_else(|| diagnostic("journey", "Harness is unavailable."))?;
                let value = previous
                    .authored
                    .values
                    .pointer(&format!("{owner_path}/kind"))
                    .cloned();
                previous
                    .authored
                    .values
                    .pointer_mut(&owner_path)
                    .and_then(Value::as_object_mut)
                    .ok_or_else(|| diagnostic("journey", "Harness must be an object."))?
                    .remove("kind");
                value
            }
            QuestionTarget::AdapterSetting { adapter, pointer } => {
                if harness_kind(&previous.authored.values) != Some(adapter.as_str()) {
                    return Err(diagnostic(
                        "journey",
                        "This question is no longer applicable.",
                    ));
                }
                let value = previous
                    .authored
                    .values
                    .pointer(&format!(
                        "{}{pointer}",
                        settings_path(&previous.authored.values).ok_or_else(|| diagnostic(
                            "journey",
                            "Harness settings are unavailable."
                        ))?
                    ))
                    .cloned();
                previous.authored.put_setting(pointer, None)?;
                value
            }
            QuestionTarget::InferencePreset { .. } if self.route_nim().is_some() => {
                Some(Value::String(crate::local_nim::LOCAL_NIM.into()))
            }
            QuestionTarget::InferencePreset { .. } => {
                self.current_preset_choice().map(Value::String)
            }
            QuestionTarget::ManagedModel { .. } => self
                .route_model_path()
                .and_then(|path| self.authored.values.pointer(&path).cloned()),
            QuestionTarget::StructuralForm { path } => {
                let selected = previous
                    .position
                    .selected_forms
                    .remove(path)
                    .ok_or_else(|| {
                        diagnostic("journey", "This structural choice is no longer applicable.")
                    })?;
                previous
                    .authored
                    .put_sdk_field(&format!("{path}/{}", escape_pointer(&selected)), None)?;
                Some(Value::String(selected))
            }
            QuestionTarget::WorkflowSetting { .. } => {
                previous.definition.ask.insert(id.into());
                native_value(
                    &previous.authored.values,
                    previous.position.selected_route,
                    id,
                )
                .cloned()
            }
            QuestionTarget::ModelSetting { .. } => {
                let route = previous.position.selected_route.ok_or_else(|| {
                    diagnostic("journey", "Select a route before model settings.")
                })?;
                let key = (route, id.to_owned());
                previous.decisions.accepted_model_settings.remove(&key);
                previous.decisions.omitted_model_settings.remove(&key);
                previous.definition.ask.insert(id.into());
                native_value(&previous.authored.values, Some(route), id).cloned()
            }
            QuestionTarget::SdkField { path, role }
                if sdk_field_schema_for(&self.authored.values, path).is_some()
                    || (self
                        .definition
                        .ask_scopes
                        .contains(&JourneyScope::DeploymentFields)
                        && self.authored.values.pointer(path).is_some()) =>
            {
                if *role == SdkFieldRole::GatewayTarget {
                    gateway_target(&previous.authored.values).map(|key| Value::String(key.into()))
                } else {
                    previous.authored.values.pointer(path).cloned()
                }
            }
            _ => {
                return Err(diagnostic(
                    "journey",
                    "This question is no longer applicable.",
                ));
            }
        };
        let mut question = previous.resolve(capabilities)?.question(id).cloned();
        if question.is_none()
            && let QuestionTarget::SdkField { path, .. } = &target
        {
            // An implicit missing-field question disappears after its first
            // answer. Recreate the gap in this temporary copy to recover its
            // current schema without changing the accepted document.
            previous.authored.put_sdk_field(path, None)?;
            question = previous.resolve(capabilities)?.question(id).cloned();
        }
        let mut question = question
            .ok_or_else(|| diagnostic("journey", "This question is no longer applicable."))?;
        if suggestion.is_some() {
            question.suggestion = suggestion;
        }
        Ok(question)
    }
}

/// The host of an endpoint URL that already passed endpoint validation.
pub(super) fn endpoint_host(endpoint: &str) -> Option<url::Host> {
    url::Url::parse(endpoint)
        .ok()?
        .host()
        .map(|host| host.to_owned())
}

/// Whether `host` is `example.com` or under it: the domain of the compatible
/// presets' placeholder endpoints, reserved so that it names no real server.
fn is_placeholder_host(host: &url::Host) -> bool {
    let url::Host::Domain(domain) = host else {
        return false;
    };
    let domain = domain.trim_end_matches('.');
    domain == "example.com" || domain.ends_with(".example.com")
}

/// Whether `host` is a loopback address or the unspecified address: inside a
/// sandbox, each names the sandbox, never this host.
pub(super) fn is_loopback_host(host: &url::Host) -> bool {
    match host {
        url::Host::Domain(domain) => {
            let domain = domain.trim_end_matches('.');
            domain == "localhost" || domain.ends_with(".localhost")
        }
        url::Host::Ipv4(address) => address.is_loopback() || address.is_unspecified(),
        url::Host::Ipv6(address) => address.is_loopback() || address.is_unspecified(),
    }
}
