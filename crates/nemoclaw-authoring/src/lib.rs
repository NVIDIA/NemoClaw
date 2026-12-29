// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Frontend-independent authoring of NemoClaw desired-state documents.
//!
//! A [`JourneyDefinition`] combines sparse desired-state values with question
//! guidance. A [`JourneyState`] owns authored values, accepted decisions, and
//! journey position. Its read-only resolver derives current questions and
//! produces a validated SDK document when authoring decisions are complete.
//! Credential references never require loading credential values.
//! Prompts, rendering, file I/O, and deployment execution belong to consumers.

mod capabilities;
mod deployment;
mod diagnostics;
mod discovery_queries;
mod identity;
mod journey_definition;
mod journey_state;
mod journey_tree;
mod local_nim;
mod managed_models;
mod network_presets;
mod partial_document;
mod provider_presets;
mod target_assessment;

pub use capabilities::Capabilities;
pub use diagnostics::{Diagnostic, Diagnostics};
pub use discovery_queries::{
    credential_queries, discovery_queries, inference_request_for_document,
};
pub use identity::new_deployment_uid;
pub use journey_definition::{
    JourneyDefinition, JourneyScope, JourneySelector, TargetPrerequisite,
};
pub use journey_state::{
    AgentImageSource, DecisionStatus, JourneyQuestion, JourneyQuestionKind, JourneyQuestionReason,
    JourneyResolution, JourneyState,
};
pub use local_nim::{LOCAL_NIM, LocalNimHost, NIM_GPU_MEMORY_GIB, NIM_MODELS, NimModel};
pub use managed_models::{
    LocalOllamaModel, LocalOllamaObservation, ManagedModelEntry, ManagedServiceKind,
    QualifiedManagedModel, managed_model_label, qualifying_models,
};
pub use network_presets::{
    DEFAULT_NETWORK_TIER, NETWORK_TIERS, NetworkPreset, NetworkTier, network_presets,
};
pub use partial_document::{PartialAssessment, PartialDocument, PartialIssue, PartialIssueKind};
pub use provider_presets::ProviderPreset;
pub use target_assessment::{CompatibilityStatus, DiscoveryAssessment, assess_target};

/// Source-relative path to the agent image guide; resolve it with
/// [`nemoclaw_sdk::documentation_url`] for the running build.
pub const BUILD_AGENT_IMAGES: &str = "docs/build-deploy/build.md#building-agent-images";

/// Source-relative path to the runtime image guide; resolve it with
/// [`nemoclaw_sdk::documentation_url`] for the running build.
pub const BUILD_RUNTIME_IMAGES: &str = "docs/build-deploy/build.md#building-a-runtime-image";

mod fingerprint;
mod sdk_schema;
mod settings;
