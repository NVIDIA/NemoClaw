// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Mutable journey answers and a single resolution API over sparse authored values.
//! Question collectors, answer updates, and evidence checks live in private modules.

use std::collections::{BTreeMap, BTreeSet};

use nemoclaw_sdk::config::{
    Document, ExternalTarget, InferenceApi, InferenceProviderKind, ManagedTarget,
};
use nemoclaw_sdk::discovery::{
    AgentImagesRequest, DiscoveryObservations, DiscoveryRequest, ObservationStatus,
    RuntimeImagesRequest,
};
use nemoclaw_sdk::hardware_discovery::HardwareObservation;
use nemoclaw_sdk::inference_discovery::AuthenticationStatus;
use nemoclaw_sdk::json_schema::schema_accepts;
use serde_json::{Map, Value};

use crate::{
    Capabilities, CompatibilityStatus, Diagnostics, DiscoveryAssessment, LocalOllamaObservation,
    ManagedServiceKind, PartialAssessment, PartialDocument, PartialIssueKind, ProviderPreset,
    diagnostics::diagnostic,
    identity::new_deployment_uid,
    journey_definition::{
        INFERENCE_PRESET, JourneyDefinition, JourneyScope, MANAGED_MODEL, NAME, NETWORK_PRESETS,
        NETWORK_TIER, adapter_field, adapter_schema, harness_question, is_harness_question,
        native_field, sandbox_path,
    },
    managed_models::{ManagedModelChoice, qualifying_models},
    sdk_schema::{
        finite_choices, sdk_discriminator, sdk_exclusive_required_fields, sdk_field_possible,
        sdk_field_schema, sdk_field_schema_for, sdk_selected_branch, sdk_variant_choice,
    },
    settings::SettingQuestion,
};

const ROUTE_SELECTION: &str = "route:selection";
/// Where the gateway runs: a keyed union answered by its key, such as `docker`.
const GATEWAY_TARGET: &str = "/spec/gateway/target";

/// Why an applicable decision is still open.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JourneyQuestionReason {
    Missing,
    ExplicitAsk,
    InvalidSupplied,
}

/// The domain decision a frontend is presenting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JourneyQuestionKind {
    Field,
    InferenceModel,
    Image,
    StructuralForm,
    MultipleSelection,
}

/// Where the journey found the sandbox image it chose without asking.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentImageSource {
    /// The one image this CLI's release publishes for the chosen harness. It
    /// comes with the harness, so changing it means choosing another harness.
    Release,
    /// The one usable image the engine offered for the harness. It is a
    /// default the user didn't confirm, so going back asks for it.
    Local,
}

/// The operation represented by a question. IDs remain stable UI keys; this
/// target carries the meaning needed to apply and record an answer.
#[derive(Clone, Debug, PartialEq, Eq)]
enum QuestionTarget {
    DeploymentName,
    NetworkPresets,
    NetworkTier,
    Harness,
    SdkField {
        path: String,
        role: SdkFieldRole,
    },
    StructuralForm {
        path: String,
    },
    RouteSelection {
        routes: Vec<(String, usize)>,
    },
    InferencePreset {
        route: usize,
    },
    ManagedModel {
        route: usize,
        kind: ManagedServiceKind,
    },
    AdapterSetting {
        adapter: String,
        pointer: String,
    },
    WorkflowSetting {
        pointer: String,
    },
    ModelSetting {
        route: usize,
        pointer: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SdkFieldRole {
    Plain,
    ProviderApi,
    ProviderEndpoint,
    GatewayTarget,
    GatewayManagement,
    GatewayEngine,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NativeSettingOwner {
    Workflow,
    Model(usize),
}

impl QuestionTarget {
    fn sdk(path: impl Into<String>) -> Self {
        let path = path.into();
        if path == NAME {
            return Self::DeploymentName;
        }
        if is_harness_question(&path) {
            return Self::Harness;
        }
        let segments = path.split('/').collect::<Vec<_>>();
        // A field of a deployment provider, keyed by the provider's name.
        let provider_field =
            segments.len() == 5 && segments[1] == "spec" && segments[2] == "inferenceProviders";
        let role = if path == GATEWAY_TARGET {
            SdkFieldRole::GatewayTarget
        } else if path == "/spec/gateway/management" {
            SdkFieldRole::GatewayManagement
        } else if is_gateway_engine(&path) {
            SdkFieldRole::GatewayEngine
        } else if provider_field && segments[4] == "api" {
            SdkFieldRole::ProviderApi
        } else if provider_field && segments[4] == "endpoint" {
            SdkFieldRole::ProviderEndpoint
        } else {
            SdkFieldRole::Plain
        };
        Self::SdkField { path, role }
    }
}

/// One currently applicable decision in the bounded journey surface.
#[derive(Clone, Debug, PartialEq)]
pub struct JourneyQuestion {
    id: String,
    target: QuestionTarget,
    reason: JourneyQuestionReason,
    reopened_because: Option<String>,
    note: Option<String>,
    required: bool,
    choices: Vec<Value>,
    kind: JourneyQuestionKind,
    suggestion: Option<Value>,
    schema: Value,
    title: Option<String>,
    description: Option<String>,
}

impl JourneyQuestion {
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn reason(&self) -> JourneyQuestionReason {
        self.reason
    }
    /// The earlier answer that caused an accepted decision to reopen.
    pub fn reopened_because(&self) -> Option<&str> {
        self.reopened_because.as_deref()
    }
    /// Why the question has no suggestion, when the target observations explain it.
    pub fn note(&self) -> Option<&str> {
        self.note.as_deref()
    }
    pub fn required(&self) -> bool {
        self.required
    }
    /// Whether the question may be left unanswered. An optional choice whose
    /// schema default is offered is not: omitting it would select that choice.
    /// An invalid supplied value can always be omitted, which removes it.
    pub fn omittable(&self) -> bool {
        !self.required
            && (self.reason == JourneyQuestionReason::InvalidSupplied
                || self
                    .schema
                    .get("default")
                    .is_none_or(|default| !self.choices.contains(default)))
    }
    pub fn choices(&self) -> &[Value] {
        &self.choices
    }
    /// Whether a checklist item is admitted by the current question's schema.
    pub fn choice_enabled(&self, value: &Value) -> bool {
        self.kind != JourneyQuestionKind::MultipleSelection
            || schema_accepts(&self.schema["items"], value) == Some(true)
    }
    pub fn kind(&self) -> JourneyQuestionKind {
        self.kind
    }
    /// Suggested model or image choices do not restrict an otherwise
    /// schema-valid answer.
    pub fn allows_custom_answer(&self) -> bool {
        matches!(
            self.kind,
            JourneyQuestionKind::InferenceModel | JourneyQuestionKind::Image
        )
    }
    pub fn suggestion(&self) -> Option<&Value> {
        self.suggestion.as_ref()
    }
    pub fn schema(&self) -> &Value {
        &self.schema
    }
    /// Display title from the SDK or Fabric schema, when one is advertised.
    pub fn title(&self) -> Option<&str> {
        self.title.as_deref()
    }
    /// Why the field exists, from the SDK or Fabric schema, when advertised.
    pub fn description(&self) -> Option<&str> {
        self.description
            .as_deref()
            .or_else(|| self.schema["description"].as_str())
    }
}

/// A fresh result, recomputed after each answer or catalog change.
#[derive(Clone, Debug)]
pub struct JourneyResolution {
    questions: Vec<JourneyQuestion>,
    omitted: Vec<String>,
    kept: Vec<(String, Value)>,
    warnings: Vec<String>,
    information: Vec<String>,
    unverified: Vec<String>,
    assessment: PartialAssessment,
    target_required: bool,
    target_assessment: Option<DiscoveryAssessment>,
}

impl JourneyResolution {
    pub fn questions(&self) -> &[JourneyQuestion] {
        &self.questions
    }
    pub fn question(&self, id: &str) -> Option<&JourneyQuestion> {
        self.questions.iter().find(|question| question.id == id)
    }
    pub fn next_question(&self) -> Option<&JourneyQuestion> {
        self.questions.first()
    }
    pub fn omitted(&self) -> &[String] {
        &self.omitted
    }
    /// Supplied values that omission guidance kept without asking, by question ID.
    pub fn kept(&self) -> &[(String, Value)] {
        &self.kept
    }
    pub fn warnings(&self) -> &[String] {
        &self.warnings
    }
    /// Informational authoring notes; these do not establish compatibility.
    pub fn information(&self) -> &[String] {
        &self.information
    }
    pub fn unverified(&self) -> &[String] {
        &self.unverified
    }
    pub fn assessment(&self) -> &PartialAssessment {
        &self.assessment
    }

    pub fn target_assessment(&self) -> Option<&DiscoveryAssessment> {
        self.target_assessment.as_ref()
    }

    /// SDK-valid desired state only after every question in this resolver's
    /// current surface is answered and no Fabric schema is unverified.
    /// Target compatibility remains a separate check.
    pub fn materialized_document(&self) -> Option<&Document> {
        if self.questions.is_empty() && self.unverified.is_empty() {
            self.assessment.document()
        } else {
            None
        }
    }

    /// A completed document without a known target conflict, and with any
    /// configured target prerequisites met.
    pub fn ready_document(&self) -> Option<&Document> {
        let document = self.materialized_document()?;
        if self.target_assessment.as_ref().is_some_and(|assessment| {
            assessment.status == CompatibilityStatus::Conflict
                || (self.target_required && assessment.status != CompatibilityStatus::Compatible)
        }) || (self.target_required && self.target_assessment.is_none())
        {
            return None;
        }
        Some(document)
    }
}

/// How a question has been handled in this run. Supplied values may still be
/// unreviewed when the definition deliberately asks for confirmation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DecisionStatus {
    Unreviewed,
    Accepted,
    Omitted,
    Reopened { because: String },
}

/// One mutable authoring run. Values, decisions, and navigation have distinct
/// owners; resolution reads them without changing the run.
#[derive(Clone, Debug)]
pub struct JourneyState {
    definition: JourneyDefinition,
    authored: AuthoredValues,
    decisions: DecisionRecord,
    position: JourneyPosition,
    /// This machine's engines that answered, in the order they were asked;
    /// `None` until the machine has been asked.
    answered_engines: Option<Vec<DiscoveryRequest>>,
    /// Which qualified NIM models this machine runs, once onboarding read it.
    local_nim: crate::local_nim::LocalNimHost,
    /// Observed host hardware for qualifying managed local vLLM/Ollama choices.
    local_hardware: Option<HardwareObservation>,
    /// Discovered local loopback Ollama daemon models for `ollamaProxy` reuse.
    local_ollama: Option<LocalOllamaObservation>,
}

impl JourneyState {
    pub(crate) fn new(definition: JourneyDefinition) -> Result<Self, Diagnostics> {
        let values = definition.base.supplied().clone();
        let selected_route = (routes_path(&values)
            .and_then(|path| values.pointer(&path))
            .and_then(Value::as_array)
            .map_or(0, Vec::len)
            <= 1)
            .then_some(0);
        let mut authored = AuthoredValues::new(values);
        authored.ensure_uid()?;
        Ok(Self {
            definition,
            authored,
            decisions: DecisionRecord::default(),
            position: JourneyPosition::new(selected_route),
            answered_engines: None,
            local_nim: Default::default(),
            local_hardware: None,
            local_ollama: None,
        })
    }

    /// Offer local NVIDIA NIM as a provider choice with the qualified models
    /// `host` runs, or say why it isn't offered.
    pub fn offer_local_nim(&mut self, host: crate::local_nim::LocalNimHost) {
        self.local_nim = host;
    }

    /// Keep the `candidates` this machine has that `observations` show as
    /// available. A runtime they offer becomes the suggestion when it is the
    /// only one, and choosing a runtime targets the engine that answered for it.
    /// A managed gateway's runtime that none answered for is reported first.
    pub fn use_local_engines(
        &mut self,
        candidates: &[DiscoveryRequest],
        observations: &DiscoveryObservations,
    ) {
        self.answered_engines = Some(
            candidates
                .iter()
                .filter(|request| {
                    observations
                        .get(*request)
                        .is_some_and(|engine| engine.status == ObservationStatus::Available)
                })
                .cloned()
                .collect(),
        );
    }

    /// Record this host's observed hardware so guided onboarding can offer
    /// qualified managed vLLM and Ollama setups for it.
    pub fn use_local_hardware(&mut self, observation: HardwareObservation) {
        self.local_hardware = Some(observation);
    }

    /// Record models reported by a local loopback Ollama daemon's `/api/tags`
    /// API so guided onboarding can offer reusing it through `ollamaProxy`.
    pub fn use_local_ollama(&mut self, observation: LocalOllamaObservation) {
        self.local_ollama = Some(observation);
    }

    /// Give the managed gateway `port` whenever its local target names none,
    /// because this machine already uses the default port. A runtime chosen
    /// later takes the same port.
    pub fn use_gateway_port(&mut self, port: u16) -> Result<(), Diagnostics> {
        self.authored.gateway_port = Some(port);
        self.authored.sync_gateway_port()
    }

    /// For the question with ID `question`, when it asks for a sandbox's
    /// image, the read of the images on the gateway's engine that install the
    /// sandbox's harness, once both are authored.
    pub fn agent_images_request(&self, question: &str) -> Option<AgentImagesRequest> {
        // The journey has one sandbox, so its harness is the one asked about.
        question
            .strip_prefix("/spec/sandboxes/")?
            .strip_suffix("/image/ref")?;
        let values = &self.authored.values;
        let (_, engine) = gateway_engine(values)?;
        let engine = values.pointer(&engine)?.as_str()?;
        let adapter_id = harness_kind(values)?;
        (!engine.is_empty() && !adapter_id.is_empty()).then(|| AgentImagesRequest {
            engine: engine.to_owned(),
            adapter_id: adapter_id.to_owned(),
        })
    }

    /// For the question with ID `question`, when it asks for the image of a
    /// managed service that runs on a managed Docker gateway's engine, the
    /// read of that engine's runtime images for the service's backend.
    pub fn runtime_images_request(&self, question: &str) -> Option<RuntimeImagesRequest> {
        let name = question
            .strip_prefix("/spec/services/")?
            .strip_suffix("/image")?;
        if name.is_empty() || name.contains('/') {
            return None;
        }
        let values = &self.authored.values;
        let service = values.pointer(&format!("/spec/services/{name}"))?;
        // A placed service runs on its own host, which onboarding doesn't read.
        if service.get("placement").is_some()
            || values
                .pointer("/spec/gateway/management")
                .and_then(Value::as_str)
                != Some("managed")
        {
            return None;
        }
        let backend = runtime_backend(service.get("kind")?.as_str()?)?;
        let (target, engine) = gateway_engine(values)?;
        let engine = values.pointer(&engine)?.as_str()?;
        let authenticated = service
            .get("authentication")
            .is_some_and(|authentication| !authentication.is_null());
        let mut labels =
            nemoclaw_sdk::services::installers::runtime_image_labels(backend, authenticated);
        // A NIM image serves only the model it was built from, as plans require.
        if backend == "nim"
            && let Some(model) = service.pointer("/model/name").and_then(Value::as_str)
        {
            labels.insert(
                nemoclaw_sdk::services::installers::NIM_MODEL_LABEL.into(),
                model.into(),
            );
        }
        (target == "docker" && !engine.is_empty()).then(|| RuntimeImagesRequest {
            engine: engine.to_owned(),
            backend: backend.to_owned(),
            labels,
        })
    }

    pub fn values(&self) -> &Value {
        &self.authored.values
    }

    /// Decision status for the currently selected route when the ID is route-scoped.
    pub fn decision_status(&self, id: &str) -> DecisionStatus {
        self.decisions.status(id, self.position.selected_route)
    }

    /// Recompute the applicable questions from this run without changing it.
    pub fn resolve(&self, capabilities: &Capabilities) -> Result<JourneyResolution, Diagnostics> {
        // An answer resolves the journey before and after it changes, and the
        // frontend resolves the answered journey again for the next question.
        // A resolution depends only on the run and the capabilities, and
        // comparing runs costs far less than resolving one, so keep the latest.
        const CAPACITY: usize = 4;
        type Resolved = (JourneyState, u64, Result<JourneyResolution, Diagnostics>);
        thread_local! {
            static RECENT: std::cell::RefCell<std::collections::VecDeque<Resolved>> =
                Default::default();
        }
        let known = RECENT.with_borrow(|recent| {
            recent
                .iter()
                .rev()
                .find(|(state, identity, _)| {
                    *identity == capabilities.identity && state.same_run(self)
                })
                .map(|(_, _, resolution)| resolution.clone())
        });
        if let Some(resolution) = known {
            return resolution;
        }
        let resolution = resolver::QuestionResolver::new(self, capabilities).resolve();
        RECENT.with_borrow_mut(|recent| {
            if recent.len() == CAPACITY {
                recent.pop_front();
            }
            recent.push_back((self.clone(), capabilities.identity, resolution.clone()));
        });
        resolution
    }

    /// Whether two runs resolve alike: every field is equal. Answers change
    /// the decisions, so they are compared first; the definition rarely
    /// differs and is the largest.
    fn same_run(&self, other: &Self) -> bool {
        let Self {
            definition,
            authored,
            decisions,
            position,
            answered_engines,
            local_nim,
            local_hardware,
            local_ollama,
        } = self;
        *decisions == other.decisions
            && *position == other.position
            && *answered_engines == other.answered_engines
            && *local_nim == other.local_nim
            && *local_hardware == other.local_hardware
            && *local_ollama == other.local_ollama
            && *authored == other.authored
            && *definition == other.definition
    }

    pub fn current_route(&self) -> Option<&str> {
        let index = self.position.selected_route?;
        self.authored
            .values
            .pointer(&format!(
                "{}/{index}/name",
                routes_path(&self.authored.values)?
            ))
            .and_then(Value::as_str)
    }
}

/// The backend label that the runtime image of a managed service `kind` sets,
/// which also names the image among a release's pins.
pub(crate) fn runtime_backend(kind: &str) -> Option<&'static str> {
    match kind {
        "vllm" => Some("vllm"),
        "ollama" => Some("ollama"),
        "ollamaProxy" => Some("ollama-proxy"),
        "llamaCpp" => Some("llama-cpp"),
        "nim" => Some("nim"),
        _ => None,
    }
}

mod answer;
mod authored_values;
mod decision_record;
mod journey_position;
mod local_nim;
mod mutation;
mod network;
mod observations;
mod paths;
mod resolver;
mod selection;

use authored_values::AuthoredValues;
use decision_record::DecisionRecord;
use journey_position::JourneyPosition;
use paths::{
    agent_path, escape_pointer, gateway_engine, gateway_target, harness_kind, harness_path,
    is_gateway_engine, native_value, routes_path, scalar_question, settings_path,
};
