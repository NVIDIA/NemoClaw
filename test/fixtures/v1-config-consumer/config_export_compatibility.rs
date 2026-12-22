// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Parse one V0 export with the pinned v1 SDK and write the parsed document as JSON.
//! When `NEMOCLAW_V1_API_PROFILES_OUTPUT` is set, also compile each `kind: api` integration
//! through `nemoclaw_openshell::api::definition` so tests can verify the exact OpenShell
//! endpoint path/rule boundary v1 enforces.

use nemoclaw_openshell::api::{Rules, definition};
use nemoclaw_sdk::config::Document;
use serde_json::{Map, Value, json};
use std::{env, fs};

fn compile_api_profiles(serialized: &Value) -> Value {
    let mut out = Map::new();
    let Some(integrations) = serialized
        .get("spec")
        .and_then(|spec| spec.get("integrations"))
        .and_then(Value::as_object)
    else {
        return Value::Object(out);
    };
    for (name, integration) in integrations {
        if integration.get("kind").and_then(Value::as_str) != Some("api") {
            continue;
        }
        let endpoints: Vec<String> = integration
            .get("endpoints")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let auth_style = integration
            .get("authStyle")
            .and_then(Value::as_str)
            .unwrap_or("");
        let header_name = integration
            .get("headerName")
            .and_then(Value::as_str)
            .unwrap_or("");
        let path_template = integration
            .get("pathTemplate")
            .and_then(Value::as_str)
            .unwrap_or("");
        let sandbox_env = integration
            .get("sandboxEnv")
            .and_then(Value::as_str)
            .unwrap_or("");
        let rest_json = integration
            .get("rules")
            .map(|rules| json!({ "rules": rules }).to_string());
        let rules = match rest_json.as_deref() {
            Some(policy) => Rules::Rest(policy),
            None => Rules::Subtree,
        };
        let profile = definition(
            name,
            &endpoints,
            auth_style,
            header_name,
            path_template,
            rules,
            sandbox_env,
        )
        .unwrap_or_else(|error| {
            eprintln!("api integration '{name}' rejected by nemoclaw_openshell: {error:?}");
            std::process::exit(3);
        });
        let compiled_endpoints: Vec<Value> = profile
            .endpoints
            .iter()
            .map(|endpoint| {
                let compiled_rules: Vec<Value> = endpoint
                    .rules
                    .iter()
                    .filter_map(|rule| rule.allow.as_ref())
                    .map(|allow| json!({ "method": allow.method, "path": allow.path }))
                    .collect();
                json!({
                    "host": endpoint.host,
                    "port": endpoint.port,
                    "path": endpoint.path,
                    "protocol": endpoint.protocol,
                    "rules": compiled_rules,
                })
            })
            .collect();
        out.insert(name.clone(), json!({ "endpoints": compiled_endpoints }));
    }
    Value::Object(out)
}

fn main() {
    let input = env::var("NEMOCLAW_V1_CONFIG_INPUT").expect("missing config input");
    let output = env::var("NEMOCLAW_V1_DOCUMENT_OUTPUT").expect("missing document output");
    let bytes = fs::read(input).expect("cannot read export");
    let document = Document::parse(bytes.as_slice()).unwrap_or_else(|error| {
        eprintln!("configuration rejected: {error}");
        std::process::exit(2);
    });
    let serialized = serde_json::to_value(&document).expect("cannot convert parsed document");
    fs::write(
        output,
        serde_json::to_vec(&serialized).expect("cannot serialize parsed document"),
    )
    .expect("cannot write parsed document");
    if let Ok(api_output) = env::var("NEMOCLAW_V1_API_PROFILES_OUTPUT") {
        let profiles = compile_api_profiles(&serialized);
        fs::write(
            api_output,
            serde_json::to_vec(&profiles).expect("cannot serialize compiled api profiles"),
        )
        .expect("cannot write compiled api profiles");
    }
}
