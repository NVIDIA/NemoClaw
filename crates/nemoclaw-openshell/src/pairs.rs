// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The OpenShell provider profile and registration rows that an
//! `openshell_inference` or `openshell_api` row owns.
use crate::fields::{self, api, inference};
use std::collections::BTreeMap;

type Row = BTreeMap<String, String>;

fn value<'a>(row: &'a Row, field: &str) -> &'a str {
    row.get(field).map(String::as_str).unwrap_or_default()
}

/// The workspace, identity, and gateway connection both rows share.
fn common(row: &Row) -> Row {
    [fields::WORKSPACE, fields::OWNER, fields::GENERATION]
        .into_iter()
        .chain(crate::GATEWAY_FIELDS.map(|(_, field)| field))
        .filter_map(|field| Some((field.to_owned(), row.get(field)?.clone())))
        .collect()
}

/// Who owns the pair's profile: NemoClaw, or APF's interceptor when it
/// governs the gateway's policy. Both halves carry it.
fn authority(row: &Row, profile: &mut Row, registration: &mut Row) {
    if let Some(authority) = row.get(fields::POLICY_AUTHORITY).filter(|a| !a.is_empty()) {
        profile.insert(fields::POLICY_AUTHORITY.into(), authority.clone());
        registration.insert(fields::POLICY_AUTHORITY.into(), authority.clone());
    }
}

/// The registration row's binding to the object it established.
fn bind(registration: &mut Row, row: &Row) {
    if let Some(id) = row.get(fields::ID).filter(|id| !id.is_empty()) {
        registration.insert(fields::ID.into(), id.clone());
    }
}

/// The profile and registration an API credential resource owns. Changing the
/// host reference keeps the profile's placeholder and the registration name.
pub fn api_rows(row: &Row) -> (Row, Row) {
    let profile = format!("nemoclaw-api-{}", value(row, fields::NAME));
    let mut profile_row = common(row);
    profile_row.insert(fields::NAME.into(), profile.clone());
    for field in [
        api::ENDPOINTS_JSON,
        fields::BINARIES_JSON,
        api::AUTH_STYLE,
        api::HEADER_NAME,
        api::PATH_TEMPLATE,
        fields::SANDBOX_ENV,
    ] {
        profile_row.insert(field.into(), value(row, field).into());
    }
    for policy in [api::MCP_POLICY, api::REST_POLICY] {
        let rules = value(row, policy);
        if !rules.is_empty() {
            profile_row.insert(policy.into(), rules.into());
        }
    }
    let mut registration = common(row);
    registration.extend([
        (fields::NAME.into(), value(row, fields::NAME).into()),
        ("profile_name".into(), profile),
        ("provider_type".into(), "api".into()),
        (
            api::ENDPOINTS_JSON.into(),
            value(row, api::ENDPOINTS_JSON).into(),
        ),
        (
            fields::CREDENTIAL_ENV.into(),
            value(row, fields::CREDENTIAL_ENV).into(),
        ),
        // The profile holds it; the registration checks its profile against it.
        (
            fields::SANDBOX_ENV.into(),
            value(row, fields::SANDBOX_ENV).into(),
        ),
    ]);
    bind(&mut registration, row);
    authority(row, &mut profile_row, &mut registration);
    (profile_row, registration)
}

/// The provider type an inference `api` registers: Anthropic's, or the
/// OpenAI-compatible default. `None` for an unknown API.
pub fn inference_provider_type(api: &str) -> Option<&'static str> {
    match api {
        "openai-completions" | "openai-responses" => Some(""),
        "anthropic-messages" => Some("anthropic"),
        _ => None,
    }
}

/// The profile and registration rows an inference row owns, or `None` for an
/// unknown API. The profile is named after the registration, which finds it
/// by that name.
pub fn inference_rows(row: &Row) -> Option<(Row, Row)> {
    let provider_type = inference_provider_type(value(row, inference::API))?;
    let authenticated = !value(row, fields::CREDENTIAL_ENV).is_empty()
        || !value(row, fields::CREDENTIAL_SOURCE).is_empty();
    let mut profile_row = common(row);
    profile_row.extend([
        (
            fields::NAME.into(),
            format!("nemoclaw-inference-{}", value(row, fields::NAME)),
        ),
        (
            inference::ENDPOINT.into(),
            value(row, inference::ENDPOINT).into(),
        ),
        ("provider_type".into(), provider_type.into()),
        ("authenticated".into(), authenticated.to_string()),
        (
            fields::BINARIES_JSON.into(),
            value(row, fields::BINARIES_JSON).into(),
        ),
        (
            inference::CLUSTER_SOURCE.into(),
            value(row, inference::CLUSTER_SOURCE).into(),
        ),
    ]);
    let mut registration_row = common(row);
    registration_row.extend([
        (fields::NAME.into(), value(row, fields::NAME).into()),
        (
            inference::ENDPOINT.into(),
            value(row, inference::ENDPOINT).into(),
        ),
        (
            fields::CREDENTIAL_ENV.into(),
            value(row, fields::CREDENTIAL_ENV).into(),
        ),
        (
            fields::CREDENTIAL_SOURCE.into(),
            value(row, fields::CREDENTIAL_SOURCE).into(),
        ),
        ("provider_type".into(), provider_type.into()),
    ]);
    bind(&mut registration_row, row);
    authority(row, &mut profile_row, &mut registration_row);
    Some((profile_row, registration_row))
}
