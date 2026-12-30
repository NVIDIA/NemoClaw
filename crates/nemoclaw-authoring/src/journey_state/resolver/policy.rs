// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Prompt dependencies and presentation order for one resolution pass.

use super::*;

/// Collectors discover candidates from schemas. This policy owns which candidates
/// may be presented together and how guided inference decisions constrain them.
pub(super) struct QuestionPolicy<'a> {
    definition: &'a JourneyDefinition,
    decisions: &'a DecisionRecord,
    provider: Option<String>,
    model: Option<String>,
    preset: Option<ProviderPreset>,
    preset_pending: bool,
    managed_model_pending: bool,
    authored_service: Option<String>,
    endpoint_pending: Option<String>,
}

impl<'a> QuestionPolicy<'a> {
    pub(super) fn new(resolver: &'a QuestionResolver<'a>) -> Self {
        let provider = resolver.provider_path();
        let preset_provider = resolver.preset_provider_path();
        let preset_pending = resolver.definition.ask.contains(INFERENCE_PRESET)
            // A template's NIM is replaced by editing the template; only one
            // the provider choice wrote is asked again.
            && (preset_provider.is_some()
                || resolver.route_nim().is_some_and(|(route, _, _)| {
                    resolver.decisions.before_local_nim.is_some()
                        && resolver.decisions.local_nim_route == Some(route)
                }))
            && !resolver
                .position
                .selected_route
                .is_some_and(|route| resolver.decisions.accepted_presets.contains(&route));
        let managed_model_pending = !preset_pending
            && resolver.position.selected_route.is_some_and(|route| {
                resolver
                    .decisions
                    .managed_routes
                    .get(&route)
                    .is_some_and(|managed| !managed.model_accepted)
            });
        let authored_service = resolver
            .position
            .selected_route
            .and_then(|route| resolver.decisions.managed_routes.get(&route))
            .map(|managed| managed.service.clone());
        let endpoint_pending = resolver
            .position
            .selected_route
            .and_then(|route| resolver.decisions.selected_presets.get(&route))
            .filter(|preset| preset.profile().custom_endpoint)
            .and(provider.as_ref())
            .map(|path| format!("{path}/endpoint"))
            .filter(|path| !resolver.decisions.accepted.contains(path));
        Self {
            definition: &resolver.definition,
            decisions: resolver.decisions,
            provider,
            model: resolver.route_model_path(),
            preset: resolver.current_preset(),
            preset_pending,
            managed_model_pending,
            authored_service,
            endpoint_pending,
        }
    }

    pub(super) fn preset_pending(&self) -> bool {
        self.preset_pending
    }

    pub(super) fn managed_model_pending(&self) -> bool {
        self.managed_model_pending
    }

    pub(super) fn endpoint_pending(&self) -> Option<&str> {
        self.endpoint_pending.as_deref()
    }

    /// Exact selectors and scope selectors share the same provider API choices.
    pub(super) fn sdk_schema(&self, path: &str, mut schema: Value) -> Value {
        if self
            .provider
            .as_ref()
            .is_some_and(|provider| path == format!("{provider}/api"))
            && let Some(preset) = self.preset
        {
            schema["enum"] = Value::Array(
                preset
                    .apis()
                    .iter()
                    .map(|api| serde_json::to_value(api).expect("SDK API serializes"))
                    .collect(),
            );
        }
        schema
    }

    fn is_current_model(&self, target: &QuestionTarget) -> bool {
        matches!(target, QuestionTarget::SdkField { path, .. } if self.model.as_ref() == Some(path))
    }

    fn is_current_api(&self, target: &QuestionTarget) -> bool {
        matches!(target, QuestionTarget::SdkField { path, role: SdkFieldRole::ProviderApi }
            if self.provider.as_ref().is_some_and(|provider| path == &format!("{provider}/api")))
    }

    fn allows(&self, target: &QuestionTarget, model_pending: bool) -> bool {
        if matches!(target, QuestionTarget::RouteSelection { .. }) && model_pending {
            return false;
        }
        if self.preset_pending {
            if let QuestionTarget::SdkField { path, .. } = target
                && self
                    .provider
                    .as_ref()
                    .is_some_and(|provider| path.starts_with(&format!("{provider}/")))
            {
                return false;
            }
            if self.is_current_model(target) {
                return false;
            }
            if let QuestionTarget::SdkField { path, .. } = target
                && self.authored_service.as_ref().is_some_and(|service| {
                    path.starts_with(&format!("/spec/services/{}/", escape_pointer(service)))
                })
            {
                return false;
            }
        }
        if self.managed_model_pending
            && let QuestionTarget::SdkField { path, .. } = target
            && self.authored_service.as_ref().is_some_and(|service| {
                path.starts_with(&format!("/spec/services/{}/", escape_pointer(service)))
            })
        {
            return false;
        }
        self.endpoint_pending.is_none() || !self.is_current_model(target)
    }

    pub(super) fn apply(&self, values: &Value, work: &mut ResolutionWork) {
        let model_pending = work
            .questions
            .iter()
            .any(|question| self.is_current_model(&question.target));
        // Omission keeps a valid supplied value and leaves an absent optional
        // one unset; it cannot answer a missing requirement or an invalid value.
        let omits = |question: &JourneyQuestion| {
            self.definition.omit.contains(question.id())
                && question.reason != JourneyQuestionReason::InvalidSupplied
                && !(question.required && question.reason == JourneyQuestionReason::Missing)
        };
        let base = self.definition.base.supplied();
        for field in self
            .definition
            .omit
            .iter()
            .filter(|field| field.starts_with('/'))
        {
            match values.pointer(field) {
                None if sdk_field_schema_for(values, field)
                    .is_some_and(|(_, required)| !required) =>
                {
                    work.omitted.push(field.clone());
                }
                // A question omission does not remove, such as an invalid
                // value, is still asked even when another gate holds it back.
                Some(value)
                    if !work
                        .questions
                        .iter()
                        .any(|question| question.id() == field && !omits(question)) =>
                {
                    keep_supplied(
                        &mut work.kept,
                        field.clone(),
                        value,
                        base.pointer(field),
                        self.decisions.accepted.contains(field),
                    );
                }
                _ => {}
            }
        }
        work.questions
            .retain(|question| !omits(question) && self.allows(&question.target, model_pending));
        work.omitted.sort();
        work.omitted.dedup();
        for question in &mut work.questions {
            question.reopened_because = match &question.target {
                QuestionTarget::ModelSetting { route, .. } => self
                    .decisions
                    .reopened_model_settings
                    .get(&(*route, question.id().to_owned())),
                _ => self.decisions.reopened_by.get(question.id()),
            }
            .cloned();
        }
        work.questions.sort_by_key(|question| {
            let order_id = if question.id() == MANAGED_MODEL {
                INFERENCE_PRESET
            } else {
                question.id()
            };
            (
                matches!(question.target, QuestionTarget::RouteSelection { .. }),
                self.definition
                    .ask_order
                    .iter()
                    .position(|id| id == order_id)
                    .unwrap_or(usize::MAX),
                usize::from(question.id() == MANAGED_MODEL),
            )
        });
        // Preserve authored order for independent questions. The current API
        // must precede its model even when guidance lists the model first.
        if let (Some(api), Some(model)) = (
            work.questions
                .iter()
                .position(|q| self.is_current_api(&q.target)),
            work.questions
                .iter()
                .position(|q| self.is_current_model(&q.target)),
        ) && api > model
        {
            let question = work.questions.remove(api);
            work.questions.insert(model, question);
        }
        // A route's other overrides, such as its token limits, describe its
        // model, so they follow the model question.
        if let Some(model) = self.model.as_deref()
            && let Some(overrides) = model.strip_suffix("/model")
            && work.questions.iter().any(|question| question.id() == model)
        {
            let prefix = format!("{overrides}/");
            work.setting_dependencies.extend(
                work.questions
                    .iter()
                    .filter(|question| question.id() != model && question.id().starts_with(&prefix))
                    .map(|question| (model.to_owned(), question.id().to_owned())),
            );
        }
        // Keep exact guidance order among independent questions, but a setting
        // must follow its condition's inputs even when guidance names it first.
        let mut pending = std::mem::take(&mut work.questions);
        while !pending.is_empty() {
            let next = pending
                .iter()
                .position(|question| {
                    work.setting_dependencies.iter().all(|(before, after)| {
                        after != question.id()
                            || !pending.iter().any(|candidate| candidate.id() == before)
                    })
                })
                .expect("schema traversal produces acyclic setting dependencies");
            work.questions.push(pending.remove(next));
        }
    }
}
