// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Typed OpenTofu inputs of OpenShell objects and the JSON row fields that carry them.

use crate::{object_kind, type_name};
use nemoclaw_tofu::{Export, Reference, Structured, shape::Shape};
use serde_json::Value;

fn strings() -> Shape {
    Shape::List(Box::new(Shape::String))
}

/// Typed sandbox policy: authored rules and deployment-managed grants.
/// Every sandbox's inputs include it, so it is derived from the schema once.
fn policy_input() -> Shape {
    static POLICY: std::sync::LazyLock<Shape> = std::sync::LazyLock::new(|| {
        let schema = schemars::schema_for!(crate::runtime::PolicyInput).to_value();
        Shape::Object(
            nemoclaw_tofu::shape::fields(&schema, &[])
                .expect("the sandbox policy maps to OpenTofu"),
        )
    });
    POLICY.clone()
}

/// Typed API MCP policy, derived from the schema once like the sandbox policy.
fn mcp_input() -> Shape {
    static MCP: std::sync::LazyLock<Shape> = std::sync::LazyLock::new(|| {
        let schema = schemars::schema_for!(crate::api::McpPolicy).to_value();
        Shape::Object(
            nemoclaw_tofu::shape::fields(&schema, &[])
                .expect("the API's MCP policy maps to OpenTofu"),
        )
    });
    MCP.clone()
}

/// Typed API REST policy, derived from the schema once like the sandbox policy.
fn rest_input() -> Shape {
    static REST: std::sync::LazyLock<Shape> = std::sync::LazyLock::new(|| {
        let schema = schemars::schema_for!(crate::api::RestPolicy).to_value();
        Shape::Object(
            nemoclaw_tofu::shape::fields(&schema, &[])
                .expect("the API's REST policy maps to OpenTofu"),
        )
    });
    REST.clone()
}

/// One sandbox service endpoint, in OpenShell's terms.
fn service_input() -> nemoclaw_tofu::shape::Fields {
    use nemoclaw_tofu::shape::Field;
    let field = |json: &str, shape, required, description: &str| {
        (
            json.to_owned(),
            Field {
                json: json.into(),
                shape,
                required,
                description: description.into(),
            },
        )
    };
    use crate::fields::sandbox::service;
    [
        field(
            service::NAME,
            Shape::String,
            true,
            "Service name within the sandbox; empty is OpenShell's unnamed endpoint.",
        ),
        field(
            service::TARGET_PORT,
            Shape::Number,
            true,
            "Loopback TCP port the service listens on inside the sandbox.",
        ),
        field(
            service::AUTHORIZATION_MODE,
            Shape::String,
            false,
            "STRIP or BEARER_PASSTHROUGH; OpenShell uses STRIP when omitted.",
        ),
    ]
    .into()
}

/// The typed inputs of an object kind, and its typed observations.
pub fn structured_inputs(kind: &str) -> Vec<Structured> {
    use crate::fields::{self, api, sandbox};
    let input = |attribute, field, shape| Structured {
        attribute,
        field,
        shape,
    };
    match kind {
        "api" => vec![
            input(fields::BINARIES, fields::BINARIES_JSON, strings()),
            input(api::ENDPOINTS, api::ENDPOINTS_JSON, strings()),
            input(api::MCP, api::MCP_POLICY, mcp_input()),
            input(api::REST, api::REST_POLICY, rest_input()),
        ],
        "inference" => {
            vec![input(fields::BINARIES, fields::BINARIES_JSON, strings())]
        }
        "sandbox" => vec![
            input(sandbox::POLICY, sandbox::POLICY_JSON, policy_input()),
            input(
                sandbox::DRIVER_CONFIG,
                sandbox::DRIVER_CONFIG_JSON,
                Shape::Json,
            ),
            input(sandbox::GPU_COUNT, sandbox::GPU_COUNT, Shape::Number),
            input(
                sandbox::SERVICE,
                sandbox::SERVICES_JSON,
                Shape::ObjectList(service_input()),
            ),
            // Computed: the URLs the gateway reports, by service name.
            input(
                sandbox::SERVICE_URLS,
                sandbox::SERVICE_URLS_JSON,
                Shape::Map(Box::new(Shape::String)),
            ),
        ],
        _ => Vec::new(),
    }
}

/// The identity an object kind exports as its `ref`.
pub fn export(kind: &str) -> Option<Export> {
    use crate::fields;
    let fields: &[&'static str] = match kind {
        "workspace" => &[fields::NAME, fields::OWNER, fields::GENERATION, fields::ID],
        // Registrations name what sandboxes attach: `registration`.
        "inference" | "api" => &[
            fields::WORKSPACE,
            fields::NAME,
            fields::REGISTRATION,
            fields::OWNER,
            fields::GENERATION,
            fields::ID,
        ],
        "sandbox" => &[
            fields::WORKSPACE,
            fields::NAME,
            fields::OWNER,
            fields::GENERATION,
            fields::ID,
        ],
        _ => return None,
    };
    Some(Export {
        kind: crate::ref_type(kind),
        fields: fields.to_vec(),
    })
}

/// The type of the gateway's `ref`, which `data.openshell_gateway` exports.
pub const GATEWAY_TYPE: &str = "openshell_gateway";

/// The type of the `ref` a readiness read exports for a confirmed inference
/// server, which inference registrations take as `server`.
pub const INFERENCE_SERVER_TYPE: &str = "inference_server";

/// How to reach a gateway: `(ref attribute, row field)` for each part of
/// its `ref`. Rows carry them without the gateway observing them. A managed
/// Kubernetes gateway's `kubernetes` specification replaces the credential
/// variables: providers connect to it themselves.
pub const GATEWAY_FIELDS: [(&str, &str); 6] = [
    (crate::fields::gateway::ENDPOINT, "gateway_endpoint"),
    (
        crate::fields::gateway::CREDENTIAL_ENV,
        "gateway_credential_env",
    ),
    (crate::fields::gateway::TLS_CA_ENV, "gateway_tls_ca_env"),
    (
        crate::fields::gateway::TLS_CERTIFICATE_ENV,
        "gateway_tls_certificate_env",
    ),
    (crate::fields::gateway::TLS_KEY_ENV, "gateway_tls_key_env"),
    (crate::fields::gateway::KUBERNETES, "gateway_kubernetes"),
];

/// A row without the gateway connection it carries. Gateways never observe
/// how they were reached, so their objects compare without it.
pub fn without_gateway(
    row: &std::collections::BTreeMap<String, String>,
) -> std::collections::BTreeMap<String, String> {
    let mut row = row.clone();
    for (_, field) in GATEWAY_FIELDS {
        row.remove(field);
    }
    row
}

/// The `gateway` input every object reached through a gateway takes.
pub fn gateway_reference() -> Reference {
    Reference {
        attribute: crate::fields::GATEWAY,
        kind: GATEWAY_TYPE,
        fields: GATEWAY_FIELDS.to_vec(),
        list: false,
    }
}

/// The inputs of an object kind that take other objects' `ref`s.
pub fn references(kind: &str) -> Vec<Reference> {
    let mut references = object_references(kind);
    if !type_name(kind).is_empty() {
        references.insert(0, gateway_reference());
    }
    references
}

fn object_references(kind: &str) -> Vec<Reference> {
    use crate::fields::{self, inference, sandbox};
    let workspace = Reference {
        attribute: fields::WORKSPACE,
        kind: "openshell_workspace",
        fields: vec![(fields::NAME, fields::WORKSPACE)],
        list: false,
    };
    match kind {
        // An API registration belongs to its workspace's owner.
        "api" => vec![Reference {
            attribute: fields::WORKSPACE,
            kind: "openshell_workspace",
            fields: vec![
                (fields::NAME, fields::WORKSPACE),
                (fields::OWNER, fields::OWNER),
            ],
            list: false,
        }],
        // An inference registration belongs to its workspace's owner and
        // reaches the server a readiness read confirmed.
        "inference" => vec![
            Reference {
                attribute: fields::WORKSPACE,
                kind: "openshell_workspace",
                fields: vec![
                    (fields::NAME, fields::WORKSPACE),
                    (fields::OWNER, fields::OWNER),
                ],
                list: false,
            },
            Reference {
                attribute: inference::SERVER,
                kind: INFERENCE_SERVER_TYPE,
                fields: vec![
                    (inference::ENDPOINT, inference::ENDPOINT),
                    (fields::CREDENTIAL_ENV, fields::CREDENTIAL_ENV),
                    (fields::CREDENTIAL_SOURCE, fields::CREDENTIAL_SOURCE),
                ],
                list: false,
            },
        ],
        "sandbox" => vec![
            workspace,
            Reference {
                attribute: sandbox::PROVIDERS,
                kind: crate::PROVIDER_TYPE,
                fields: vec![(fields::REGISTRATION, sandbox::PROVIDER_NAMES_JSON)],
                list: true,
            },
        ],
        _ => Vec::new(),
    }
}

/// Rewrite an OpenShell object's OpenTofu values, from state or a plan, into
/// the row fields its `ref` inputs carry, and drop its exported `ref`, so they
/// compare with compiled rows. An omitted reference carries empty fields, as
/// omitted optional inputs do.
pub fn flatten(resource_type: &str, values: &mut Value) {
    let kind = object_kind(resource_type);
    let Some(object) = values.as_object_mut() else {
        return;
    };
    if type_name(kind) != resource_type {
        return;
    }
    object.remove(nemoclaw_tofu::REF);
    for reference in references(kind) {
        let Some(value) = object.remove(reference.attribute) else {
            continue;
        };
        if reference.list {
            let (attribute, field) = reference.fields[0];
            let names: Option<Vec<&str>> = value.as_array().map(|items| {
                items
                    .iter()
                    .filter_map(|item| item[attribute].as_str())
                    .collect()
            });
            let carried = names.map_or_else(String::new, |names| {
                serde_json::to_string(&names).expect("names serialize")
            });
            object.insert(field.into(), Value::String(carried));
            continue;
        }
        for (attribute, field) in reference.fields {
            let carried = value[attribute].as_str().unwrap_or_default();
            object.insert(field.into(), Value::String(carried.into()));
        }
    }
}
