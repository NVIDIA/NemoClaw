// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl QuestionResolver<'_> {
    pub(super) fn collect_inference_questions(
        &self,
        policy: &QuestionPolicy<'_>,
        work: &mut ResolutionWork,
    ) {
        let questions = &mut work.questions;
        if self
            .definition
            .ask_scopes
            .contains(&JourneyScope::RouteModels)
        {
            if let Some(path) = self.route_model_path() {
                if let Some(existing) = questions.iter_mut().find(|question| question.id == path) {
                    existing.kind = JourneyQuestionKind::InferenceModel;
                } else if !self.decisions.accepted.contains(&path)
                    && let Some((schema, required)) = sdk_field_schema(&path)
                {
                    let value = self.authored.values.pointer(&path);
                    questions.push(JourneyQuestion {
                        target: QuestionTarget::sdk(path.clone()),
                        kind: JourneyQuestionKind::InferenceModel,
                        reopened_because: None,
                        note: None,
                        id: path,
                        reason: if value.is_some() {
                            JourneyQuestionReason::ExplicitAsk
                        } else {
                            JourneyQuestionReason::Missing
                        },
                        required,
                        choices: Vec::new(),
                        suggestion: value.cloned(),
                        schema,
                        title: None,
                        description: None,
                    });
                }
            }
            if let Some(routes) = routes_path(&self.authored.values)
                .and_then(|path| self.authored.values.pointer(&path))
                .and_then(Value::as_array)
                && routes.len() > 1
            {
                let choices = routes
                    .iter()
                    .enumerate()
                    .filter(|(index, _)| {
                        Some(*index) != self.position.selected_route
                            && !self.position.completed_routes.contains(index)
                    })
                    .filter_map(|(_, route)| route.get("name").cloned())
                    .collect::<Vec<_>>();
                let choices = if self.position.selected_route.is_none() {
                    routes
                        .iter()
                        .filter_map(|route| route.get("name").cloned())
                        .collect::<Vec<_>>()
                } else {
                    choices
                };
                if !choices.is_empty() {
                    questions.push(JourneyQuestion {
                        target: QuestionTarget::RouteSelection {
                            routes: routes
                                .iter()
                                .enumerate()
                                .filter_map(|(index, route)| {
                                    route
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .map(|name| (name.to_owned(), index))
                                })
                                .collect(),
                        },
                        kind: JourneyQuestionKind::Field,
                        reopened_because: None,
                        note: None,
                        id: ROUTE_SELECTION.into(),
                        reason: JourneyQuestionReason::Missing,
                        required: true,
                        choices,
                        suggestion: None,
                        schema: serde_json::json!({"type":"string"}),
                        title: None,
                        description: None,
                    });
                }
            }
        }

        let nim_models = crate::journey_state::local_nim::offered_nim_models(
            &self.authored.values,
            self.local_nim,
        );
        let route_nim = self.route_nim();
        // The route the provider choice put a local NIM on, if it's this one.
        let chose_nim_here = self.decisions.before_local_nim.is_some()
            && route_nim.as_ref().map(|(route, _, _)| *route) == self.decisions.local_nim_route;
        if policy.preset_pending() {
            let mut choices: Vec<Value> = ProviderPreset::ALL
                .into_iter()
                .map(|preset| Value::String(preset.id().into()))
                .collect();
            for kind in self.qualifying_managed_kinds() {
                choices.push(Value::String(kind.preset_id().into()));
            }
            let runs_nim = self.decisions.before_local_nim.is_none()
                && crate::journey_state::local_nim::runs_nim(&self.authored.values);
            if chose_nim_here
                || (!nim_models.is_empty()
                    && self.decisions.before_local_nim.is_none()
                    && !runs_nim)
            {
                choices.push(Value::String(crate::local_nim::LOCAL_NIM.into()));
            }
            let suggestion = if route_nim.is_some() {
                Some(Value::String(crate::local_nim::LOCAL_NIM.into()))
            } else {
                self.current_preset_choice()
                    .filter(|choice| {
                        choices
                            .iter()
                            .any(|candidate| candidate.as_str() == Some(choice.as_str()))
                    })
                    .map(Value::String)
            };
            questions.push(JourneyQuestion {
                target: QuestionTarget::InferencePreset {
                    route: self.position.selected_route.expect("selected route"),
                },
                kind: JourneyQuestionKind::Field,
                reopened_because: None,
                note: if runs_nim && !nim_models.is_empty() {
                    Some(crate::journey_state::local_nim::RUNS_NIM.to_owned())
                } else {
                    crate::journey_state::local_nim::local_nim_note(
                        &self.authored.values,
                        self.local_nim,
                    )
                },
                id: INFERENCE_PRESET.into(),
                reason: if suggestion.is_some() {
                    JourneyQuestionReason::ExplicitAsk
                } else {
                    JourneyQuestionReason::Missing
                },
                required: true,
                choices,
                suggestion,
                schema: serde_json::json!({"type":"string"}),
                title: None,
                description: None,
            });
        }
        if policy.managed_model_pending()
            && let Some(kind) = self.current_managed_kind()
            && let Some(route) = self.position.selected_route
        {
            let qualifying = self.qualifying_managed_models(kind);
            let choices: Vec<Value> = qualifying
                .into_iter()
                .map(|model| Value::String(model.id))
                .collect();
            if !choices.is_empty() {
                let current = self
                    .route_model_path()
                    .and_then(|path| self.authored.values.pointer(&path).cloned())
                    .filter(|value| choices.contains(value));
                let suggestion = current.or_else(|| choices.first().cloned());
                let description = if kind == ManagedServiceKind::OllamaProxy {
                    "Choose an installed model from your local Ollama daemon (Ollama must listen only on loopback)."
                } else {
                    "Choose a qualified model for this host's GPU and memory."
                };
                questions.push(JourneyQuestion {
                    target: QuestionTarget::ManagedModel { route, kind },
                    kind: JourneyQuestionKind::Field,
                    reopened_because: None,
                    note: None,
                    id: MANAGED_MODEL.into(),
                    reason: JourneyQuestionReason::ExplicitAsk,
                    required: true,
                    choices,
                    suggestion,
                    schema: serde_json::json!({"type":"string"}),
                    title: Some(format!("{} model", kind.label())),
                    description: Some(description.into()),
                });
            }
        }
        if self
            .definition
            .ask_scopes
            .contains(&JourneyScope::InferenceApi)
            && let Some(provider) = self.provider_path()
        {
            let path = format!("{provider}/api");
            // A vendor's preset decides its API, or the provider's protocol
            // default applies; exact guidance still asks.
            if !self.decisions.accepted.contains(&path)
                && self.vendor_preset().is_none()
                && !questions.iter().any(|question| question.id == path)
                && let Some((schema, required)) = sdk_field_schema(&path)
            {
                let schema = policy.sdk_schema(&path, schema);
                let value = self.authored.values.pointer(&path);
                questions.push(JourneyQuestion {
                    target: QuestionTarget::sdk(path.clone()),
                    kind: JourneyQuestionKind::Field,
                    reopened_because: None,
                    note: None,
                    id: path,
                    reason: if value.is_some() {
                        JourneyQuestionReason::ExplicitAsk
                    } else {
                        JourneyQuestionReason::Missing
                    },
                    required,
                    choices: finite_choices(&schema),
                    suggestion: value.cloned(),
                    schema,
                    title: None,
                    description: None,
                });
            }
        }
        if let Some(endpoint) = policy.endpoint_pending()
            && !questions.iter().any(|question| question.id == endpoint)
        {
            let endpoint = endpoint.to_owned();
            let schema = sdk_field_schema(&endpoint)
                .expect("external provider endpoint is in the SDK schema")
                .0;
            questions.push(JourneyQuestion {
                target: QuestionTarget::sdk(endpoint.clone()),
                kind: JourneyQuestionKind::Field,
                reopened_because: None,
                note: None,
                id: endpoint.clone(),
                reason: JourneyQuestionReason::ExplicitAsk,
                required: true,
                choices: Vec::new(),
                suggestion: self.authored.values.pointer(&endpoint).cloned(),
                schema,
                title: None,
                description: None,
            });
        }

        // A local NIM the provider choice wrote serves only the qualified
        // models this machine runs; a template's NIM keeps its own.
        if chose_nim_here
            && let Some(path) = self.route_model_path()
            && let Some(question) = questions.iter_mut().find(|question| question.id == path)
        {
            question.kind = JourneyQuestionKind::Field;
            question.choices = nim_models
                .iter()
                .map(|model| Value::String(model.name.into()))
                .collect();
        }
        if let Some(preset) = self.catalog_preset()
            && let Some(path) = self.route_model_path()
            && let Some(question) = questions.iter_mut().find(|question| question.id == path)
        {
            question.kind = JourneyQuestionKind::InferenceModel;
            // Preserve a supplied custom model as the default menu selection.
            if let Some(suggestion) = question.suggestion.clone() {
                question.choices.push(suggestion);
            }
            for model in preset.recommended_models() {
                let value = Value::String((*model).into());
                if !question.choices.contains(&value) {
                    question.choices.push(value);
                }
            }
            question.description = Some(format!(
                "Curated {} suggestions; other model identifiers remain available. Catalog membership does not verify endpoint access or inference support.",
                preset.label()
            ));
        }
    }

    /// A note when the selected route's external provider is on a loopback
    /// address, which the sandbox can't reach. The endpoint stays: the user
    /// may move the model server before deploying.
    pub(super) fn loopback_endpoint_note(&self) -> Option<String> {
        let endpoint = self
            .provider_path()
            .and_then(|path| self.authored.values.pointer(&format!("{path}/endpoint")))
            .and_then(Value::as_str)?;
        let host = super::super::answer::endpoint_host(endpoint)?;
        super::super::answer::is_loopback_host(&host).then(|| {
            format!(
                "The inference endpoint {endpoint} is on a loopback address, and the sandbox can't reach this host's loopback. Use an address the sandbox can reach."
            )
        })
    }

    pub(super) fn catalog_information(&self) -> Vec<String> {
        let Some(preset) = self.catalog_preset() else {
            return Vec::new();
        };
        let Some(model) = self
            .route_model_path()
            .and_then(|path| self.authored.values.pointer(&path))
            .and_then(Value::as_str)
        else {
            return Vec::new();
        };
        let model = super::super::selection::model_identifier(Some(preset), model);
        if preset.recommended_models().contains(&model) {
            Vec::new()
        } else {
            // Authored identifiers may contain sensitive text; do not echo it.
            vec![format!(
                "The selected model is outside the curated {} catalog. It is retained as a custom model; inference support is unverified.",
                preset.label()
            )]
        }
    }
}
