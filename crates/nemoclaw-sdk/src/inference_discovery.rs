// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Document-derived inference catalog requests and direct credential availability.
use crate::{
    Error, Secrets,
    config::{ConfigError, Document, InferenceApi, InferenceProvider, InferenceTarget},
};
pub use nemoclaw_discovery::inference::{
    AuthenticationStatus, CredentialObservation, EndpointObservation, EndpointRequest,
    observe_credential,
};

/// The catalog read for a provider with an external endpoint.
/// A service-backed provider returns `None`: its owner checks readiness.
/// An omitted API takes the provider's protocol default. The result is not
/// validated, so callers choose whether an unusable endpoint is an error.
pub fn for_external_provider(
    provider: &InferenceProvider,
) -> Result<Option<EndpointRequest>, ConfigError> {
    if provider.service_ref.is_some() {
        return Ok(None);
    }
    let InferenceTarget::External {
        endpoint,
        credential,
    } = provider.target()?
    else {
        return Ok(None);
    };
    Ok(Some(EndpointRequest {
        endpoint: endpoint.into(),
        api: provider
            .api
            .unwrap_or(InferenceApi::for_provider(provider.provider)),
        credential_env: credential.map(|credential| credential.env.clone()),
    }))
}

/// Reuse the configuration owner's deduplicated list of required references.
/// No returned observation contains resolved values or local file paths.
pub fn observe_credentials(
    document: &Document,
    secrets: &dyn Secrets,
) -> Result<Vec<CredentialObservation>, Error> {
    document.validate()?;
    Ok(document
        .credential_names()
        .into_iter()
        .map(|reference| observe_credential(secrets, reference))
        .collect())
}

/// Resolve every selected route through the configuration owner's scoped providers.
/// Shared external endpoint/API/reference tuples are read only once. Managed
/// services retain their owning readiness checks and generated credentials.
pub fn endpoint_requests(document: &Document) -> Result<Vec<EndpointRequest>, Error> {
    document.validate()?;
    let mut requests = Vec::new();
    for sandbox in document.sandboxes() {
        for provider in document.sandbox_inference_providers(sandbox)? {
            let Some(request) = for_external_provider(provider.definition)? else {
                continue;
            };
            // NemoClaw reads a catalog itself only from endpoints its own
            // connection rules allow; others, such as plain HTTP to a host
            // name, have no catalog read. OpenShell governs sandbox traffic.
            if request.validate().is_err() {
                continue;
            }
            if !requests.contains(&request) {
                requests.push(request);
            }
        }
    }
    requests.sort_by_cached_key(|request| {
        serde_json::to_string(request).expect("serializable endpoint request")
    });
    Ok(requests)
}
