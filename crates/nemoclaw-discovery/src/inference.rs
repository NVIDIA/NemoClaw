// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Inference catalog requests and observations, and direct credential availability.
use nemoclaw_backend::{
    Error, ObservationError, ObservationStatus, Secrets, validate_endpoint,
    validate_secret_reference,
};
use nemoclaw_openshell::profile::InferenceApi;
use serde::{Deserialize, Serialize};

#[cfg(feature = "client")]
pub use crate::inference_catalog::observe_endpoint;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EndpointRequest {
    pub endpoint: String,
    pub api: InferenceApi,
    pub credential_env: Option<String>,
}

impl EndpointRequest {
    fn validate_credential(&self) -> Result<(), Error> {
        if let Some(reference) = &self.credential_env {
            validate_secret_reference(reference)?;
        }
        Ok(())
    }

    pub fn validate(&self) -> Result<(), Error> {
        validate_endpoint(&self.endpoint, false)?;
        self.validate_credential()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthenticationStatus {
    Unknown,
    Required,
    Accepted,
    NotRequired,
    Denied,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EndpointObservation {
    pub status: ObservationStatus,
    pub reason: Option<String>,
    pub source: String,
    pub reachable: Option<bool>,
    pub authentication: AuthenticationStatus,
    pub models: Vec<String>,
    /// A catalog never establishes that generation, tools or streaming work.
    pub api_verified: bool,
}

impl EndpointObservation {
    /// A read that could not be made, recorded as unknown rather than absent.
    pub fn unknown(reason: &str) -> Self {
        Self {
            status: ObservationStatus::Unknown,
            reason: Some(reason.into()),
            source: "control_host_http_models".into(),
            reachable: None,
            authentication: AuthenticationStatus::Unknown,
            models: Vec::new(),
            api_verified: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialObservation {
    pub reference: String,
    pub status: ObservationStatus,
    pub reason: Option<String>,
}

/// Direct local availability check. This reports reference resolution only;
/// authentication and certificate validity require their owning client checks.
pub fn observe_credential(secrets: &dyn Secrets, reference: &str) -> CredentialObservation {
    let (status, reason) = match secrets.resolve(reference) {
        Ok(value) if !value.is_empty() => (ObservationStatus::Available, None),
        Ok(_) | Err(ObservationError::Authentication) => (
            ObservationStatus::Unavailable,
            Some("credential reference is not available".into()),
        ),
        Err(_) => (
            ObservationStatus::Unknown,
            Some("credential reference could not be resolved".into()),
        ),
    };
    CredentialObservation {
        reference: reference.into(),
        status,
        reason,
    }
}
