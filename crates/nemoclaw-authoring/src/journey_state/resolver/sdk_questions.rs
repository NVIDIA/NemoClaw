// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::borrow::Cow;

impl QuestionResolver<'_> {
    /// The chosen adapter's schema for one of a route's model `extensions`,
    /// which the SDK leaves open for the adapter to define.
    fn model_extension_schema(&self, field: &str) -> Option<Value> {
        let (route, extension) = field.split_once("/overrides/extensions/")?;
        let route = route.strip_prefix("/spec/sandboxes/")?;
        let (_, index) = route.split_once("/agent/inference/routes/")?;
        if index.parse::<usize>().is_err() || extension.contains('/') {
            return None;
        }
        let harness = harness_kind(&self.authored.values)?;
        self.capabilities
            .model_extension_schemas
            .get(harness)?
            .pointer(&format!("/properties/{}", escape_pointer(extension)))
            .cloned()
    }

    pub(super) fn collect_sdk_questions(
        &self,
        assessment: &PartialAssessment,
        policy: &QuestionPolicy<'_>,
        work: &mut ResolutionWork,
    ) {
        let questions = &mut work.questions;
        let omitted = &mut work.omitted;
        let warnings = &mut work.warnings;
        for field in self.definition.ask.union(&self.definition.omit) {
            if field.starts_with('/')
                && sdk_field_schema_for(&self.authored.values, field).is_none()
                && sdk_field_possible(field)
            {
                warnings.push(format!(
                    "{field} is not applicable in the current SDK schema branch"
                ));
            }
        }
        let name = self.authored.values.pointer(NAME);
        let invalid_name = assessment
            .issues()
            .iter()
            .any(|issue| issue.path() == NAME && issue.kind() == PartialIssueKind::Invalid);
        if name.is_none()
            || invalid_name
            || (self.definition.ask.contains(NAME) && !self.decisions.accepted.contains(NAME))
        {
            questions.push(JourneyQuestion {
                target: QuestionTarget::DeploymentName,
                kind: JourneyQuestionKind::Field,
                reopened_because: None,
                note: None,
                id: NAME.into(),
                reason: if invalid_name {
                    JourneyQuestionReason::InvalidSupplied
                } else if name.is_none() {
                    JourneyQuestionReason::Missing
                } else {
                    JourneyQuestionReason::ExplicitAsk
                },
                required: true,
                choices: Vec::new(),
                suggestion: name
                    .cloned()
                    .or_else(|| name_from_harness(&self.authored.values)),
                schema: serde_json::json!({"type":"string"}),
                title: None,
                description: None,
            });
        }

        for field in &self.definition.ask {
            if field == NAME
                || is_harness_question(field)
                || field == INFERENCE_PRESET
                || adapter_field(field).is_some()
            {
                continue;
            }
            if self.decisions.omitted.contains(field) {
                omitted.push(field.clone());
                continue;
            }
            let Some((schema, required)) = sdk_field_schema_for(&self.authored.values, field)
            else {
                continue;
            };
            // The adapter decides which model extensions a model needs, so
            // the SDK can't require one.
            let required = required && self.model_extension_schema(field).is_none();
            let supplied = self.authored.values.pointer(field);
            let target = if field == GATEWAY_TARGET {
                target_schema(&self.authored.values, &schema)
            } else {
                None
            };
            // The target is answered by the key that names it.
            let (schema, value) = match target {
                Some(target) => (
                    target,
                    gateway_target(&self.authored.values)
                        .map(|key| Cow::Owned(Value::String(key.into())))
                        .or(supplied.map(Cow::Borrowed)),
                ),
                None => (
                    self.model_extension_schema(field)
                        .unwrap_or_else(|| policy.sdk_schema(field, schema)),
                    supplied.map(Cow::Borrowed),
                ),
            };
            let valid = value
                .as_deref()
                .is_some_and(|value| schema_accepts(&schema, value) == Some(true));
            if value.is_none() || !valid || !self.decisions.accepted.contains(field) {
                questions.push(JourneyQuestion {
                    target: QuestionTarget::sdk(field.clone()),
                    kind: JourneyQuestionKind::Field,
                    reopened_because: None,
                    note: None,
                    id: field.clone(),
                    reason: if value.is_some() && !valid {
                        JourneyQuestionReason::InvalidSupplied
                    } else if value.is_none() {
                        JourneyQuestionReason::Missing
                    } else {
                        JourneyQuestionReason::ExplicitAsk
                    },
                    required,
                    choices: if field == GATEWAY_TARGET {
                        let available = finite_choices(&schema);
                        match &self.definition.offered_targets {
                            Some(offered) => {
                                let mut menu: Vec<Value> = offered
                                    .iter()
                                    .map(|name| Value::String(name.clone()))
                                    .filter(|choice| available.contains(choice))
                                    .collect();
                                if let Some(current) = value.as_deref()
                                    && available.contains(current)
                                    && !menu.contains(current)
                                {
                                    menu.push(current.clone());
                                }
                                menu
                            }
                            None => available,
                        }
                    } else {
                        finite_choices(&schema)
                    },
                    suggestion: value
                        .map(Cow::into_owned)
                        .or_else(|| schema.get("default").cloned()),
                    schema,
                    title: None,
                    description: None,
                });
            }
        }

        // The SDK decides requiredness and supplied-value validity. A known
        // scalar can be answered even when the journey did not list it in
        // `ask`. Unconditional leaves of missing objects can be traversed;
        // arrays and conditional alternatives remain an explicit frontier.
        for issue in assessment.issues() {
            if issue.path() == NAME
                || is_harness_question(issue.path())
                || questions.iter().any(|question| question.id == issue.path())
            {
                continue;
            }
            let supplied = self.authored.values.pointer(issue.path());
            match issue.kind() {
                PartialIssueKind::Missing if supplied.is_none() => {}
                PartialIssueKind::Invalid | PartialIssueKind::Deferred if supplied.is_some() => {}
                _ => continue,
            }
            let Some((parent, _)) = issue.path().rsplit_once('/') else {
                continue;
            };
            let Some((schema, required)) =
                sdk_field_schema_for(&self.authored.values, issue.path())
            else {
                continue;
            };
            if issue.kind() == PartialIssueKind::Deferred
                && sdk_discriminator(&schema).is_none()
                && sdk_exclusive_required_fields(&schema).is_none()
            {
                continue;
            }
            if self.authored.values.pointer(parent).is_none() {
                continue;
            }
            let schema = policy.sdk_schema(issue.path(), schema);
            let choices = finite_choices(&schema);
            if !scalar_question(&schema, &choices) {
                collect_required_leaf_questions(
                    &self.authored.values,
                    issue.path(),
                    &schema,
                    &self.position.selected_forms,
                    questions,
                    0,
                );
                continue;
            }
            questions.push(JourneyQuestion {
                target: QuestionTarget::sdk(issue.path()),
                kind: JourneyQuestionKind::Field,
                reopened_because: None,
                note: None,
                id: issue.path().into(),
                reason: if issue.kind() == PartialIssueKind::Missing {
                    JourneyQuestionReason::Missing
                } else {
                    JourneyQuestionReason::InvalidSupplied
                },
                required: required || issue.kind() == PartialIssueKind::Missing,
                choices,
                suggestion: supplied.cloned().or_else(|| schema.get("default").cloned()),
                schema,
                title: None,
                description: None,
            });
        }
    }
}

/// The target question's schema: a choice of the target's keys, defaulting
/// to the key of the SDK's default target, which an omitted target selects.
/// Omitting the question would choose that default too, so it offers no
/// separate omission.
fn target_schema(values: &Value, union: &Value) -> Option<Value> {
    let mut schema = sdk_variant_choice(union)?;
    let default = if values
        .pointer("/spec/gateway/management")
        .and_then(Value::as_str)
        == Some("external")
    {
        serde_json::to_value(ExternalTarget::default())
    } else {
        serde_json::to_value(ManagedTarget::default())
    }
    .ok()?;
    if let Some(key) = default.as_object().and_then(|target| target.keys().next()) {
        schema["default"] = Value::String(key.clone());
    }
    Some(schema)
}

/// A name for a deployment that has none, from its agent's harness: the last
/// part of `nvidia.fabric.hermes` as a DNS label, `hermes`.
fn name_from_harness(values: &Value) -> Option<Value> {
    let kind = harness_kind(values)?;
    let label = kind
        .rsplit('.')
        .next()?
        .to_ascii_lowercase()
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() {
                character
            } else {
                '-'
            }
        })
        .take(63)
        .collect::<String>();
    let label = label.trim_matches('-');
    (!label.is_empty()).then(|| Value::String(label.into()))
}
