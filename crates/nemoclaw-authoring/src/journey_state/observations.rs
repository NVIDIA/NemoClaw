// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::selection::model_identifier;
use super::*;
use crate::{BUILD_AGENT_IMAGES, BUILD_RUNTIME_IMAGES};

impl JourneyState {
    /// Resolve questions and readiness against the observations gathered so far.
    /// A vendor's recommended models, narrowed to those its endpoint lists,
    /// are the model suggestions, while target observations can block
    /// readiness. Credential availability is the review's to report; an empty
    /// sheet leaves compatibility unverified.
    pub fn resolve_with_observations(
        &self,
        capabilities: &Capabilities,
        observations: &DiscoveryObservations,
    ) -> Result<JourneyResolution, Diagnostics> {
        let mut resolution = self.resolve(capabilities)?;
        // A host that can run only one local runtime makes it the suggestion,
        // even over a supplied value; the user still decides.
        let answered = self.answered_engines.as_deref().unwrap_or_default();
        let mut runtimes: Vec<&str> = Vec::new();
        for engine in answered {
            if !runtimes.contains(&engine.compute_driver.as_str()) {
                runtimes.push(engine.compute_driver.as_str());
            }
        }
        if let [only] = runtimes.as_slice()
            && let Some(question) = resolution
                .questions
                .iter_mut()
                .find(|question| question.id == GATEWAY_TARGET)
        {
            question.suggestion = Some(Value::String((*only).into()));
        }
        if !observations.is_empty()
            && let Some(document) = resolution.assessment.document()
        {
            resolution.target_assessment = Some(crate::assess_target(document, observations)?);
        }
        // Without an engine for its target, a managed Docker gateway falls back
        // to the SDK's default socket, whose read reports a mismatch rather
        // than the cause. So that socket is not offered as the engine either:
        // accepting it would author a socket no engine answered on.
        if let Some((target, path)) = self.target_without_local_engine() {
            let reason = format!(
                "No {target} engine answered on this machine. Start it, or set spec.gateway.target.{target}.engine to its socket."
            );
            // The question states the cause where the user answers; the
            // assessment keeps it for review.
            if let Some(question) = resolution
                .questions
                .iter_mut()
                .find(|question| question.id == path)
            {
                question.suggestion = None;
                question.note = Some(reason.clone());
            }
            // Podman has no default engine, so its document stays incomplete
            // and no target was assessed; the cause is still the first thing
            // to report.
            resolution
                .target_assessment
                .get_or_insert_with(|| crate::DiscoveryAssessment {
                    status: crate::CompatibilityStatus::Unverified,
                    reasons: Vec::new(),
                })
                .reasons
                .insert(0, reason);
        }
        self.offer_agent_images(capabilities, &mut resolution.questions, observations);
        self.offer_runtime_images(capabilities, &mut resolution.questions, observations);
        let Some(document) = resolution.assessment.document() else {
            return Ok(resolution);
        };
        let Some(request) = crate::inference_request_for_document(document, self.current_route())
            .ok()
            .flatten()
        else {
            return Ok(resolution);
        };
        let Some(observed) = observations.get(&request) else {
            return Ok(resolution);
        };
        if let Some(note) = catalog_credential_note(&request, observed) {
            resolution.information.push(note);
            // An authentication requirement says nothing about the offline
            // recommendations. It still blocks fact-gated bulk acceptance.
            if self.catalog_preset().is_none()
                && let Some(path) = self.route_model_path()
                && let Some(question) = resolution
                    .questions
                    .iter_mut()
                    .find(|question| question.id == path)
            {
                question.choices.clear();
                question.suggestion = None;
            }
            return Ok(resolution);
        }
        if observed.status != ObservationStatus::Available {
            return Ok(resolution);
        }
        let Some(path) = self.route_model_path() else {
            return Ok(resolution);
        };
        let preset = self.catalog_preset();
        // A list with no usable entry says nothing about what the endpoint offers.
        let listed: Vec<&str> = observed
            .models
            .iter()
            .map(|model| model_identifier(preset, model))
            .filter(|model| {
                !model.is_empty() && model.len() <= 512 && !model.chars().any(char::is_control)
            })
            .collect();
        // A vendor with recommendations offers only those the endpoint lists,
        // since its full catalog holds models that cannot drive an agent.
        // Endpoints without recommendations offer what they list, and so does
        // a vendor whose endpoint lists none of its recommendations, rather
        // than leaving the user with an empty menu.
        let vendor = preset.filter(|_| !listed.is_empty());
        if let Some(question) = resolution
            .questions
            .iter_mut()
            .find(|question| question.id == path)
        {
            let mut offer_listed = true;
            if let Some(preset) = vendor {
                let recommended = preset.recommended_models();
                let missing = |value: &Value| {
                    value.as_str().is_some_and(|model| {
                        recommended.contains(&model) && !listed.contains(&model)
                    })
                };
                question.choices.retain(|choice| !missing(choice));
                if question.suggestion.as_ref().is_some_and(missing) {
                    question.suggestion = question.choices.first().cloned();
                }
                offer_listed = !question.choices.iter().any(|choice| {
                    choice
                        .as_str()
                        .is_some_and(|model| recommended.contains(&model))
                });
            }
            if offer_listed {
                if let Some(suggestion) = question.suggestion.clone()
                    && !question.choices.contains(&suggestion)
                {
                    question.choices.push(suggestion);
                }
                for model in &listed {
                    let value = Value::String((*model).into());
                    if !question.choices.contains(&value) {
                        question.choices.push(value);
                    }
                }
            }
        }
        // The endpoint's list also checks a model the user typed. Say so only
        // once the model is settled, and never echo it: it may be sensitive.
        if !listed.is_empty()
            && !resolution
                .questions
                .iter()
                .any(|question| question.id == path)
            && let Some(model) = self.authored.values.pointer(&path).and_then(Value::as_str)
            && !listed.contains(&model_identifier(preset, model))
        {
            resolution.information.push(
                "The endpoint's model list does not include the selected model. Check the identifier before you deploy."
                    .into(),
            );
        }
        Ok(resolution)
    }

    /// Offer each sandbox image question the images on the engine that install
    /// its harness, suggesting the newest that a read hasn't rejected unless the
    /// suggestion is one of them; with none, link the build instructions. A
    /// rejected image is still offered, with why it can't run the configuration.
    fn offer_agent_images(
        &self,
        capabilities: &Capabilities,
        questions: &mut [JourneyQuestion],
        observations: &DiscoveryObservations,
    ) {
        let build_guide = nemoclaw_sdk::documentation_url(BUILD_AGENT_IMAGES);
        for question in questions {
            let Some(request) = self.agent_images_request(&question.id) else {
                continue;
            };
            let Some(observed) = observations
                .get(&request)
                .filter(|observed| observed.status == ObservationStatus::Available)
            else {
                continue;
            };
            let mut references: Vec<Value> = observed
                .references
                .iter()
                .cloned()
                .map(Value::String)
                .collect();
            if observed
                .references
                .iter()
                .all(|reference| observations.image_rejection(reference).is_some())
                && let Some(published) = capabilities.release_images.get(&request.adapter_id)
            {
                for reference in published
                    .iter()
                    .filter(|reference| observations.image_rejection(reference).is_none())
                {
                    let value = Value::String(reference.clone());
                    if !references.contains(&value) {
                        references.push(value);
                    }
                }
                if references.len() > observed.references.len() {
                    question.note = Some("No usable local image was found. The release image is a suggestion; apply pulls it and checks compatibility.".into());
                }
            }
            if references.is_empty() {
                question.note = Some(observed.reason.as_ref().map_or_else(
                    || {
                        format!(
                            "No image on this engine installs {}; see {build_guide}.",
                            request.adapter_id
                        )
                    },
                    |reason| format!("{reason} See {build_guide}."),
                ));
                continue;
            }
            let rejected = observed.references.iter().find_map(|reference| {
                observations
                    .image_rejection(reference)
                    .map(|reason| (reference, reason))
            });
            if let Some((reference, reason)) = rejected {
                question.note = Some(format!(
                    "{reference} can't run this configuration: {reason}. Enter another image, or see {build_guide} to build one."
                ));
            }
            let usable = |image: &Value| {
                image
                    .as_str()
                    .is_some_and(|reference| observations.image_rejection(reference).is_none())
            };
            if let Some(named) = self.template_image(&question.id) {
                let named = Value::String(named.to_owned());
                if usable(&named) {
                    if !references.contains(&named) {
                        references.insert(0, named.clone());
                    }
                    question.suggestion = Some(named);
                }
            }
            let suggestion = question.suggestion.as_ref();
            if !suggestion.is_some_and(|image| references.contains(image) && usable(image)) {
                question.suggestion = references
                    .iter()
                    .find(|reference| usable(reference))
                    .or(references.first())
                    .cloned();
            }
            question.choices = references;
        }
    }

    /// Offer each managed service image question the runtime images on the
    /// gateway's engine for the service's backend, newest first, or the
    /// release's runtime image when the engine has none; with neither, link
    /// the build instructions. An explicit non-placeholder suggestion stays
    /// selectable as the default; otherwise the suggestion is the first offered
    /// image.
    fn offer_runtime_images(
        &self,
        capabilities: &Capabilities,
        questions: &mut [JourneyQuestion],
        observations: &DiscoveryObservations,
    ) {
        let build_guide = nemoclaw_sdk::documentation_url(BUILD_RUNTIME_IMAGES);
        for question in questions {
            let Some(request) = self.runtime_images_request(&question.id) else {
                continue;
            };
            let Some(observed) = observations
                .get(&request)
                .filter(|observed| observed.status == ObservationStatus::Available)
            else {
                continue;
            };
            let mut references: Vec<Value> = observed
                .references
                .iter()
                .cloned()
                .map(Value::String)
                .collect();
            let used_release_fallback = references.is_empty()
                && capabilities
                    .release_runtime_images
                    .get(&request.backend)
                    .is_some_and(|published| {
                        references.push(Value::String(published.clone()));
                        true
                    });
            if references.is_empty() {
                question.note = Some(observed.reason.as_ref().map_or_else(
                    || {
                        format!(
                            "No image on this engine runs {}; see {build_guide}.",
                            request.backend
                        )
                    },
                    |reason| format!("{reason} See {build_guide}."),
                ));
                continue;
            }
            let mut retained_explicit = false;
            if let Some(explicit) = question.suggestion.as_ref().filter(|image| {
                image
                    .as_str()
                    .is_some_and(|reference| !nemoclaw_sdk::config::is_placeholder_image(reference))
                    && schema_accepts(&question.schema, image) == Some(true)
            }) && !references.contains(explicit)
            {
                references.insert(0, explicit.clone());
                retained_explicit = true;
            }
            if used_release_fallback {
                // Say why the engine's own images aren't offered, when the
                // read found some it couldn't use.
                let found = observed.reason.clone().unwrap_or_else(|| {
                    format!("No {} image was found on this engine.", request.backend)
                });
                let offered = if retained_explicit {
                    "The release image is also offered; apply pulls it."
                } else {
                    "The release image is a suggestion; apply pulls it."
                };
                question.note = Some(format!("{found} {offered}"));
            }
            if !question
                .suggestion
                .as_ref()
                .is_some_and(|image| references.contains(image))
            {
                question.suggestion = references.first().cloned();
            }
            question.kind = JourneyQuestionKind::Image;
            question.choices = references;
        }
    }

    /// Answer each managed service image question with the sole runtime image
    /// offered for it, unless the document names another image that isn't the
    /// template's placeholder or the read found images it couldn't offer, and
    /// return the image it chose last. The read depends on the target and the
    /// engine, so it waits until neither is open.
    pub fn answer_single_runtime_images(
        &mut self,
        capabilities: &Capabilities,
        observations: &DiscoveryObservations,
    ) -> Option<String> {
        let resolution = self
            .resolve_with_observations(capabilities, observations)
            .ok()?;
        let open = |id: &str| resolution.questions().iter().any(|open| open.id() == id);
        if open(GATEWAY_TARGET)
            || gateway_engine(&self.authored.values).is_some_and(|(_, engine)| open(&engine))
        {
            return None;
        }
        let mut answered = None;
        for question in resolution.questions() {
            // When the read found images it couldn't offer, the question's
            // note says why, so the user sees it.
            if !self
                .runtime_images_request(question.id())
                .and_then(|request| observations.get(&request))
                .is_some_and(|observed| {
                    observed.status == ObservationStatus::Available && observed.reason.is_none()
                })
            {
                continue;
            }
            let [only] = question.choices() else {
                continue;
            };
            let Some(only) = only.as_str() else {
                continue;
            };
            if self
                .authored
                .values
                .pointer(question.id())
                .and_then(Value::as_str)
                .is_some_and(|named| {
                    named != only && !nemoclaw_sdk::config::is_placeholder_image(named)
                })
            {
                continue;
            }
            if self
                .answer(
                    capabilities,
                    question.id(),
                    Some(Value::String(only.to_owned())),
                )
                .is_ok()
            {
                self.decisions.defaulted.insert(question.id().to_owned());
                answered = Some(only.to_owned());
            }
        }
        answered
    }

    /// Answer the sandbox image question with the image this CLI's release
    /// publishes for the harness, or else with the sole usable local or release
    /// image for it, unless the document names another, and say which source
    /// answered. Rejected choices remain visible but do not count. The release
    /// image depends only on the harness, so it answers once the harness is
    /// chosen. The local read depends on the harness, the target and the
    /// engine, so it waits until none of their questions is open.
    pub fn answer_single_agent_images(
        &mut self,
        capabilities: &Capabilities,
        observations: &DiscoveryObservations,
    ) -> Option<AgentImageSource> {
        let resolution = self
            .resolve_with_observations(capabilities, observations)
            .ok()?;
        let open = |id: &str| resolution.questions().iter().any(|open| open.id() == id);
        if harness_question(&self.authored.values).is_some_and(|id| open(&id)) {
            return None;
        }
        if self.answer_release_image(capabilities, observations, &resolution) {
            return Some(AgentImageSource::Release);
        }
        if open(GATEWAY_TARGET)
            || gateway_engine(&self.authored.values).is_some_and(|(_, engine)| open(&engine))
        {
            return None;
        }
        let mut answered = false;
        for question in resolution.questions() {
            if !self
                .agent_images_request(question.id())
                .and_then(|request| observations.get(&request))
                .is_some_and(|observed| observed.status == ObservationStatus::Available)
            {
                continue;
            }
            let mut usable = question
                .choices()
                .iter()
                .filter_map(Value::as_str)
                .filter(|reference| observations.image_rejection(reference).is_none());
            let Some(only) = usable.next() else {
                continue;
            };
            if usable.next().is_some() {
                continue;
            }
            if self
                .authored
                .values
                .pointer(question.id())
                .is_some_and(|named| named.as_str() != Some(only))
            {
                continue;
            }
            // A reference the schema rejects leaves the question to its user.
            if self
                .answer(
                    capabilities,
                    question.id(),
                    Some(Value::String(only.to_owned())),
                )
                .is_ok()
            {
                self.decisions.defaulted.insert(question.id().to_owned());
                answered = true;
            }
        }
        answered.then_some(AgentImageSource::Local)
    }

    /// Answer the open sandbox image question with the one image this CLI's
    /// release publishes for the chosen harness that no read rejected, and say
    /// whether it answered. A template's own image for the harness it names
    /// stays the suggestion, so a template can name another image.
    fn answer_release_image(
        &mut self,
        capabilities: &Capabilities,
        observations: &DiscoveryObservations,
        resolution: &JourneyResolution,
    ) -> bool {
        let values = &self.authored.values;
        let (Some(sandbox), Some(adapter)) = (sandbox_path(values), harness_kind(values)) else {
            return false;
        };
        let id = format!("{sandbox}/image/ref");
        if resolution.question(&id).is_none() {
            return false;
        }
        let mut published = capabilities
            .release_images
            .get(adapter)
            .into_iter()
            .flatten()
            .filter(|reference| observations.image_rejection(reference).is_none());
        let (Some(only), None) = (published.next(), published.next()) else {
            return false;
        };
        if self.template_image(&id).is_some() {
            return false;
        }
        let only = only.clone();
        if self
            .answer(capabilities, &id, Some(Value::String(only)))
            .is_err()
        {
            return false;
        }
        self.decisions.defaulted.insert(id);
        true
    }

    /// The image the template names at the sandbox image question `id`, when
    /// it is a real reference, the template names the harness now chosen, and
    /// the document still holds it. It stays the suggestion, so a template can
    /// name an image the engine and the release don't offer.
    fn template_image(&self, id: &str) -> Option<&str> {
        let values = &self.authored.values;
        let base = self.definition.base.supplied();
        let named = values.pointer(id).and_then(Value::as_str)?;
        (!nemoclaw_sdk::config::is_placeholder_image(named)
            && base.pointer(id).and_then(Value::as_str) == Some(named)
            && harness_kind(base).is_some()
            && harness_kind(base) == harness_kind(values))
        .then_some(named)
    }

    /// Withdraw each image the journey chose itself once a read finds it can't
    /// run the configuration, so its question asks again, and say whether any
    /// was withdrawn. An image the user chose stays, and the review reports it.
    pub fn withdraw_rejected_images(&mut self, observations: &DiscoveryObservations) -> bool {
        let rejected: Vec<String> = self
            .decisions
            .defaulted
            .iter()
            .filter(|id| {
                self.authored
                    .values
                    .pointer(id)
                    .and_then(Value::as_str)
                    .is_some_and(|image| observations.image_rejection(image).is_some())
            })
            .cloned()
            .collect();
        for id in &rejected {
            if self.authored.put_sdk_field(id, None).is_ok() {
                self.decisions.defaulted.remove(id);
                self.decisions.accepted.remove(id);
            }
        }
        !rejected.is_empty()
    }

    /// The chosen local target of a managed gateway without an authored
    /// engine, and that engine's path, when this machine was asked and no
    /// engine answered for that target.
    fn target_without_local_engine(&self) -> Option<(&str, String)> {
        let answered = self.answered_engines.as_deref()?;
        let values = &self.authored.values;
        if values
            .pointer("/spec/gateway/management")
            .and_then(Value::as_str)
            != Some("managed")
        {
            return None;
        }
        let (target, path) = gateway_engine(values)?;
        (values.pointer(&path).is_none()
            && !answered
                .iter()
                .any(|engine| engine.compute_driver.as_str() == target))
        .then_some((target, path))
    }

    /// Accept remaining suggestions as one explicit, fact-gated action.
    /// Required questions without a suggestion and route choices stay manual.
    pub fn delegate_remaining(
        &self,
        capabilities: &Capabilities,
        observations: &DiscoveryObservations,
    ) -> Result<Self, Diagnostics> {
        self.check_delegation(capabilities, observations)?;
        let mut candidate = self.clone();
        for _ in 0..256 {
            let resolution = candidate.resolve_with_observations(capabilities, observations)?;
            let Some(question) = resolution.next_question() else {
                if resolution.materialized_document().is_some() {
                    candidate.check_delegation(capabilities, observations)?;
                    return Ok(candidate);
                }
                return Err(diagnostic(
                    "delegation",
                    "Remaining SDK or Fabric constraints need individual answers.",
                ));
            };
            if question.id == ROUTE_SELECTION {
                return Err(diagnostic(
                    "delegation",
                    "Select each inference route before delegating its questions.",
                ));
            }
            // A choice that cannot be omitted takes its schema default.
            let value = question.suggestion.clone().or_else(|| {
                (!question.omittable())
                    .then(|| question.schema.get("default").cloned())
                    .flatten()
            });
            if value.is_none() && question.required {
                return Err(diagnostic(
                    "delegation",
                    "A required question has no safe suggested answer.",
                ));
            }
            candidate.answer(capabilities, question.id(), value)?;
        }
        Err(diagnostic(
            "delegation",
            "Too many questions remain to delegate safely.",
        ))
    }

    pub(super) fn check_delegation(
        &self,
        capabilities: &Capabilities,
        observations: &DiscoveryObservations,
    ) -> Result<(), Diagnostics> {
        if !harness_question(&self.authored.values)
            .is_some_and(|id| self.decisions.accepted.contains(&id))
        {
            return Err(diagnostic(
                "delegation",
                "Choose a harness before delegating settings.",
            ));
        }
        if self.route_nim().is_some() {
            return Err(diagnostic(
                "delegation",
                "Local NVIDIA NIM has no model catalog to confirm defaults against, \
                 so answer the remaining questions.",
            ));
        }
        let resolution = self.resolve(capabilities)?;
        let document = resolution
            .assessment()
            .document()
            .ok_or_else(|| diagnostic("delegation", "The desired state is not SDK-valid yet."))?;
        let target = crate::assess_target(document, observations)?;
        if target.status != CompatibilityStatus::Compatible {
            return Err(diagnostic(
                "delegation",
                "Target engine and image compatibility is not verified.",
            ));
        }
        let request = crate::inference_request_for_document(document, self.current_route())?
            .ok_or_else(|| {
                diagnostic(
                    "delegation",
                    "A model the deployment serves itself has no catalog to confirm \
                     defaults against, so answer the remaining questions.",
                )
            })?;
        let endpoint = observations
            .get(&request)
            .ok_or_else(|| diagnostic("delegation", "Model discovery is missing or stale."))?;
        if let Some(note) = catalog_credential_note(&request, endpoint) {
            return Err(diagnostic("inference:catalog:credential", &note));
        }
        if endpoint.status != ObservationStatus::Available
            || endpoint.reachable != Some(true)
            || !matches!(
                endpoint.authentication,
                AuthenticationStatus::Accepted | AuthenticationStatus::NotRequired
            )
        {
            return Err(diagnostic(
                "delegation",
                "The model catalog could not be verified.",
            ));
        }
        let model = self
            .route_model_path()
            .and_then(|path| self.authored.values.pointer(&path))
            .and_then(Value::as_str)
            .ok_or_else(|| {
                diagnostic("delegation", "Choose a model before delegating settings.")
            })?;
        let preset = self.catalog_preset();
        let model = model_identifier(preset, model);
        if !endpoint
            .models
            .iter()
            .any(|advertised| model_identifier(preset, advertised) == model)
        {
            return Err(diagnostic(
                "delegation",
                "The selected model was not advertised by the endpoint.",
            ));
        }
        Ok(())
    }
}

/// Only a reachable server's explicit authentication requirement establishes
/// this condition. A denied key or unreachable catalog remains a real failure.
fn catalog_credential_note(
    request: &nemoclaw_sdk::inference_discovery::EndpointRequest,
    endpoint: &nemoclaw_sdk::inference_discovery::EndpointObservation,
) -> Option<String> {
    if endpoint.status != ObservationStatus::Unavailable
        || endpoint.reachable != Some(true)
        || endpoint.authentication != AuthenticationStatus::Required
    {
        return None;
    }
    request.credential_env.as_ref().map(|reference| format!(
        "Model catalog needs credential {reference}. Set it to see model suggestions and use bulk acceptance, or enter a model identifier to continue individually."
    ))
}
