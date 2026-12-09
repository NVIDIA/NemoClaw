// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::*;
pub use nemoclaw_openshell::profile::InferenceApi;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Optional public model limits; planning checks bundled adapter field support.
pub struct RouteTuning {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "u32", range(min = 1, max = 4294967295u32))]
    /// Maximum output tokens requested from the native adapter. Planning rejects this field when the image's adapter does not accept it.
    pub max_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "f64")]
    /// Sampling temperature, passed to Fabric's temperature. Planning rejects this field when the image's adapter does not accept it; Fabric validates the range.
    pub temperature: Option<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "f64")]
    /// Nucleus sampling probability, passed to Fabric's top_p. Planning rejects this field when the image's adapter does not accept it; Fabric validates the range.
    pub top_p: Option<serde_json::Number>,
}
impl RouteTuning {
    pub fn validate(&self) -> Result<(), ConfigError> {
        super::schema::validate_tuning(self)?;
        Ok(())
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "kebab-case")]
/// Authentication method supported through the OpenShell provider.
pub enum AuthMethod {
    ApiKey,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Authenticate inference using the primary route's credential-bearing provider.
pub struct AgentAuth {
    /// API-key authentication. Interactive login is not supported.
    pub method: AuthMethod,
}
