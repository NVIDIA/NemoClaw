// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use schema_questions::collect_required_leaf_questions;

mod adapter_questions;
mod deployment_questions;
mod inference_questions;
mod native_questions;
mod policy;
mod schema_questions;
mod sdk_questions;

use policy::QuestionPolicy;

/// What omission guidance does with one field it names.
enum Omission<'a> {
    /// The field is absent and optional: leave it unset.
    Unset,
    /// The supplied value is valid: keep it without asking.
    Keep(&'a Value),
}

/// Omission keeps a valid supplied value and leaves an absent optional one
/// unset; it cannot answer a missing requirement or an invalid value (`None`).
fn guided_omission(value: Option<&Value>, valid: bool, required: bool) -> Option<Omission<'_>> {
    match value {
        None if !required => Some(Omission::Unset),
        Some(value) if valid => Some(Omission::Keep(value)),
        _ => None,
    }
}

/// Report a value omission kept without asking, but only while it is still
/// the base document's value and no answer replaced it.
fn keep_supplied(
    kept: &mut Vec<(String, Value)>,
    id: String,
    value: &Value,
    base: Option<&Value>,
    answered: bool,
) {
    if !answered && base == Some(value) {
        kept.push((id, value.clone()));
    }
}

/// Questions and diagnostics accumulated by one resolution pass.
#[derive(Default)]
pub(super) struct ResolutionWork {
    pub(super) questions: Vec<JourneyQuestion>,
    pub(super) setting_dependencies: Vec<(String, String)>,
    pub(super) omitted: Vec<String>,
    /// Supplied values that omission guidance kept without asking.
    pub(super) kept: Vec<(String, Value)>,
    pub(super) warnings: Vec<String>,
    pub(super) unverified: Vec<String>,
}

/// Pure interpretation of one session snapshot against a catalog snapshot.
/// It cannot accept answers or mutate authored values.
pub(super) struct QuestionResolver<'a> {
    /// The journey's definition, with the fields asked for the chosen harness.
    pub(super) definition: std::borrow::Cow<'a, JourneyDefinition>,
    pub(super) authored: &'a AuthoredValues,
    pub(super) decisions: &'a DecisionRecord,
    pub(super) position: &'a JourneyPosition,
    /// This machine's engines that answered; `None` until it was asked.
    pub(super) answered_engines: Option<&'a [DiscoveryRequest]>,
    /// Which qualified NIM models this machine runs.
    pub(super) local_nim: &'a crate::local_nim::LocalNimHost,
    pub(super) local_hardware: Option<&'a HardwareObservation>,
    pub(super) local_ollama: Option<&'a LocalOllamaObservation>,
    capabilities: &'a Capabilities,
}

impl<'a> QuestionResolver<'a> {
    pub(super) fn new(state: &'a JourneyState, capabilities: &'a Capabilities) -> Self {
        Self {
            definition: state
                .definition
                .for_harness(harness_kind(&state.authored.values)),
            authored: &state.authored,
            decisions: &state.decisions,
            position: &state.position,
            answered_engines: state.answered_engines.as_deref(),
            local_nim: &state.local_nim,
            local_hardware: state.local_hardware.as_ref(),
            local_ollama: state.local_ollama.as_ref(),
            capabilities,
        }
    }

    pub(super) fn resolve(&self) -> Result<JourneyResolution, Diagnostics> {
        let capabilities = self.capabilities;
        self.definition.validate_guidance(capabilities)?;
        let assessment = PartialDocument::from_value(self.authored.values.clone()).assess();
        let mut work = ResolutionWork::default();
        let policy = QuestionPolicy::new(self);
        self.collect_sdk_questions(&assessment, &policy, &mut work);
        self.collect_inference_questions(&policy, &mut work);
        self.collect_adapter_questions(capabilities, &mut work)?;
        let native_guidance = self
            .definition
            .ask_scopes
            .contains(&JourneyScope::NativeSettings)
            || self.definition.ask.iter().any(|field| native_field(field))
            || self.definition.omit.iter().any(|field| native_field(field));
        let inspect_values = assessment
            .document()
            .map(serde_json::to_value)
            .transpose()
            .map_err(|_| diagnostic("journey", "Cannot read deployment configuration."))?;
        let inspect_values = inspect_values.as_ref().unwrap_or(&self.authored.values);
        self.collect_deployment_questions(inspect_values, &mut work)?;
        self.collect_native_questions(
            inspect_values,
            assessment.document(),
            capabilities,
            native_guidance,
            &mut work,
        )?;

        self.collect_network_presets(&mut work);
        policy.apply(&self.authored.values, &mut work);
        Ok(self.resolution(work, assessment))
    }

    fn resolution(&self, work: ResolutionWork, assessment: PartialAssessment) -> JourneyResolution {
        JourneyResolution {
            questions: work.questions,
            omitted: work.omitted,
            kept: {
                let mut kept = work.kept;
                kept.sort_by(|a, b| a.0.cmp(&b.0));
                kept
            },
            warnings: work.warnings,
            information: {
                let mut information = self.catalog_information();
                if let Some(note) = self.network_presets_note() {
                    information.push(note);
                }
                information.extend(self.loopback_endpoint_note());
                information
            },
            unverified: work.unverified,
            assessment,
            target_required: !self.definition.target_prerequisites.is_empty(),
            target_assessment: (!self.definition.target_prerequisites.is_empty()).then(|| {
                DiscoveryAssessment {
                    status: CompatibilityStatus::Unverified,
                    reasons: vec![
                        "Target compatibility has not been observed for this desired state.".into(),
                    ],
                }
            }),
        }
    }
}
