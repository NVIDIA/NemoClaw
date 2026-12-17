// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! A search API is an `api` integration: these tests cover how its
//! definitions are scoped, attached, and shared, with Brave's search API.
use crate::provider_scope;
use nemoclaw_sdk::{
    compile::{Generations, compile, targets},
    config::{Document, schema::input_schema},
};
use serde_json::{Value, json};

fn generations() -> Generations {
    ["workspace", "provider", "sandbox"]
        .map(|key| (key.into(), "a".repeat(32)))
        .into()
}

/// Brave's search API, admitting only its web search request.
fn brave() -> Value {
    json!({
        "kind": "api",
        "endpoints": ["https://api.search.brave.com"],
        "credential": {"env": "SEARCH_KEY"},
        "sandboxEnv": "BRAVE_API_KEY",
        "authStyle": "header",
        "headerName": "X-Subscription-Token",
        "rules": [{"allow": {"method": "GET", "path": "/res/v1/web/search"}}]
    })
}

/// Tavily's search API, admitting only its search and extract requests.
fn tavily() -> Value {
    json!({
        "kind": "api",
        "endpoints": ["https://api.tavily.com"],
        "credential": {"env": "TAVILY_KEY"},
        "sandboxEnv": "TAVILY_API_KEY",
        "rules": [
            {"allow": {"method": "POST", "path": "/search"}},
            {"allow": {"method": "POST", "path": "/extract"}}
        ]
    })
}

/// Whether a sandbox's managed policy grants a search API itself.
fn grants_search_in_sandbox_policy(policy: &Value) -> bool {
    policy["managed"].as_array().unwrap().iter().any(|rule| {
        rule["endpoints"]
            .as_array()
            .unwrap()
            .iter()
            .any(|endpoint| {
                ["api.search.brave.com", "api.tavily.com"]
                    .contains(&endpoint["host"].as_str().unwrap())
            })
    })
}

fn input() -> Value {
    let mut value: Value = serde_saphyr::from_str(include_str!(
        "../../../examples/agents/fabric-openclaw.yaml"
    ))
    .unwrap();
    value["spec"]["sandboxes"]["assistant"]["integrations"] = json!({"search": brave()});
    value["spec"]["sandboxes"]["assistant"]["agent"]["integrationRefs"] = json!(["search"]);
    value
}

/// The OpenShell providers a compiled sandbox attaches.
fn attached(row: &nemoclaw_sdk::compile::Target) -> Vec<String> {
    serde_json::from_str(&row.values["provider_names_json"]).unwrap()
}

#[test]
fn search_rejects_unknown_and_duplicate_references() {
    for refs in [json!(["missing"]), json!(["search", "search"])] {
        let mut value = input();
        value["spec"]["sandboxes"]["assistant"]["agent"]["integrationRefs"] = refs;
        assert!(Document::parse(value.to_string().as_bytes()).is_err());
    }
    let mut value = input();
    value["spec"]["sandboxes"]["assistant"]["agent"]["tools"] = json!({"enabled":["read"]});
    assert!(Document::parse(value.to_string().as_bytes()).is_ok());
}

#[test]
fn shared_integration_references_grant_only_the_selected_agents() {
    let mut value = input();
    value["spec"]["sandboxes"]["assistant"]
        .as_object_mut()
        .unwrap()
        .remove("integrations");
    value["spec"]["integrations"] = json!({"search": brave()});
    let mut writer = value["spec"]["sandboxes"]["assistant"].clone();
    writer["agent"]["name"] = json!("writer");
    let mut reader = writer.clone();
    reader["agent"]["name"] = json!("reader");
    reader["agent"]
        .as_object_mut()
        .unwrap()
        .remove("integrationRefs");
    value["spec"]["sandboxes"]["writer"] = writer;
    value["spec"]["sandboxes"]["reader"] = reader;
    for name in ["assistant", "writer"] {
        value["spec"]["sandboxes"][name]["agent"]["integrationRefs"] = json!(["search"]);
    }
    let doc = Document::parse(value.to_string().as_bytes()).expect("shared definitions must parse");
    assert!(
        jsonschema::validator_for(&input_schema())
            .unwrap()
            .is_valid(&value)
    );
    let graph = compile(&doc, &generations(), "0.1.0").unwrap();
    assert_eq!(
        graph["resource"]["openshell_sandbox"]["reader"]["depends_on"],
        json!([
            provider_scope::address(
                &graph["resource"]["openshell_inference"],
                "inference",
                "local"
            ),
            "data.openshell_gateway.apply"
        ])
    );
    let rows = targets(&doc, &generations()).unwrap();
    let [search] = rows
        .iter()
        .filter(|row| row.kind == "api")
        .collect::<Vec<_>>()[..]
    else {
        panic!("the sandboxes share one registration")
    };
    for row in rows.iter().filter(|row| row.kind == "sandbox") {
        let policy: Value = serde_json::from_str(&row.values["policy_json"]).unwrap();
        // The registration's profile grants the search API; the sandbox's
        // policy does not.
        assert!(!grants_search_in_sandbox_policy(&policy));
        assert_eq!(
            attached(row).contains(&search.values["name"]),
            row.values["name"] != "reader",
            "{}",
            row.values["name"]
        );
    }
    assert_eq!(
        doc.credential_names()
            .iter()
            .filter(|name| **name == "SEARCH_KEY")
            .count(),
        1
    );
    assert_eq!(
        Document::parse(doc.yaml().unwrap().as_bytes()).unwrap(),
        doc
    );
}

#[test]
fn agent_inline_and_enclosing_definitions_compile_to_the_same_search_grants() {
    let value = input();
    let expected = targets(
        &Document::parse(value.to_string().as_bytes()).unwrap(),
        &generations(),
    )
    .unwrap();
    for scope in ["deployment", "agent"] {
        let mut value = value.clone();
        let definitions = value["spec"]["sandboxes"]["assistant"]
            .as_object_mut()
            .unwrap()
            .remove("integrations")
            .unwrap();
        if scope == "deployment" {
            value["spec"]["integrations"] = definitions;
        } else {
            value["spec"]["sandboxes"]["assistant"]["agent"]
                .as_object_mut()
                .unwrap()
                .remove("integrationRefs");
            value["spec"]["sandboxes"]["assistant"]["agent"]["integrations"] = definitions;
        }
        let doc = Document::parse(value.to_string().as_bytes())
            .expect("inline and shared definitions must parse");
        assert!(
            jsonschema::validator_for(&input_schema())
                .unwrap()
                .is_valid(&value)
        );
        assert_eq!(targets(&doc, &generations()).unwrap(), expected);
        assert_eq!(
            Document::parse(doc.yaml().unwrap().as_bytes()).unwrap(),
            doc
        );
    }
}

#[test]
fn unused_definitions_create_no_search_resources_policy_or_secret_requirements() {
    let mut value = input();
    value["spec"]["sandboxes"]["assistant"]["agent"]["integrationRefs"] = json!([]);
    let doc = Document::parse(value.to_string().as_bytes()).unwrap();
    let rows = targets(&doc, &generations()).unwrap();
    assert_eq!(rows.len(), 5);
    assert!(!serde_json::to_string(&rows).unwrap().contains("brave"));
    assert!(!doc.credential_names().contains(&"SEARCH_KEY"));
    assert!(doc.yaml().unwrap().contains("SEARCH_KEY"));

    // An unused deployment definition adds nothing either.
    let mut value = input();
    let baseline = Document::parse(value.to_string().as_bytes()).unwrap();
    value["spec"]["integrations"] = json!({"unused": tavily()});
    let document = Document::parse(value.to_string().as_bytes()).unwrap();
    assert_eq!(
        targets(&document, &generations()).unwrap(),
        targets(&baseline, &generations()).unwrap()
    );
    assert_eq!(document.credential_names(), baseline.credential_names());
}

#[test]
fn integration_scopes_reject_shadowing_and_sibling_sandbox_references() {
    let original = input();
    let definitions = original["spec"]["sandboxes"]["assistant"]["integrations"].clone();
    let mut shared_collision = original.clone();
    shared_collision["spec"]["integrations"] = definitions.clone();
    let mut local_collision = original.clone();
    local_collision["spec"]["sandboxes"]["assistant"]["agent"]["integrations"] =
        definitions.clone();
    let mut global_collision = original.clone();
    global_collision["spec"]["sandboxes"]["assistant"]
        .as_object_mut()
        .unwrap()
        .remove("integrations");
    global_collision["spec"]["integrations"] = definitions.clone();
    global_collision["spec"]["sandboxes"]["assistant"]["agent"]["integrations"] =
        definitions.clone();
    let mut sibling = original;
    sibling["spec"]["sandboxes"]["assistant"]
        .as_object_mut()
        .unwrap()
        .remove("integrations");
    let mut other = sibling["spec"]["sandboxes"]["assistant"].clone();
    other["agent"]
        .as_object_mut()
        .unwrap()
        .remove("integrationRefs");
    other["agent"]["integrations"] = definitions;
    sibling["spec"]["sandboxes"]["other"] = other;
    for value in [shared_collision, local_collision, global_collision, sibling] {
        assert!(Document::parse(value.to_string().as_bytes()).is_err());
    }
}

#[test]
fn schema_and_parser_reject_unsupported_integration_shapes() {
    let validator = jsonschema::validator_for(&input_schema()).unwrap();
    let definition = brave();
    let mut cases = Vec::new();
    for patch in [
        json!({"kind":"voiceclaw"}),
        // The retired search kind and its provider field.
        json!({"kind":"webSearch"}),
        json!({"provider":"brave"}),
        json!({"agentRefs":["main"]}),
        json!({"credential":{"env":"invalid-secret-name"}}),
        json!({"rules":[{"allow":{"method":"GET","path":"/","host":"other.example.com"}}]}),
    ] {
        let mut changed = definition.clone();
        changed
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        cases.push(json!({"search":changed}));
    }
    cases.push(json!({"Bad Name":definition}));
    cases.push(json!({"webSearch":{"provider":"brave","credential":{"env":"SEARCH_KEY"}}}));
    for definitions in cases {
        let mut value = input();
        value["spec"]["sandboxes"]["assistant"]["integrations"] = definitions.clone();
        assert!(
            Document::parse(value.to_string().as_bytes()).is_err(),
            "{definitions}"
        );
        assert!(!validator.is_valid(&value), "{definitions}");
    }
}

#[test]
fn sandboxes_share_a_search_registration_only_through_one_definition() {
    // Two sandboxes that attach the same definition share its registration.
    let mut value = input();
    let other = value["spec"]["sandboxes"]["assistant"].clone();
    value["spec"]["sandboxes"]["other"] = other;
    let doc = Document::parse(value.to_string().as_bytes()).unwrap();
    let rows = targets(&doc, &generations()).unwrap();
    assert_eq!(rows.iter().filter(|row| row.kind == "api").count(), 1);
    assert_eq!(doc.credential_names(), vec!["SEARCH_KEY"]);

    // One name can't register two keys for the same image.
    value["spec"]["sandboxes"]["other"]["integrations"]["search"]["credential"]["env"] =
        json!("OTHER_KEY");
    let doc = Document::parse(value.to_string().as_bytes()).unwrap();
    let error = targets(&doc, &generations()).unwrap_err();
    assert!(
        error.to_string().contains("api registration conflicts"),
        "{error}"
    );

    // Separately named definitions register separately, and each sandbox
    // waits for its own.
    let definitions = value["spec"]["sandboxes"]["other"]
        .as_object_mut()
        .unwrap()
        .remove("integrations")
        .unwrap();
    value["spec"]["sandboxes"]["other"]["integrations"] =
        json!({"other-search": definitions["search"]});
    value["spec"]["sandboxes"]["other"]["agent"]["integrationRefs"] = json!(["other-search"]);
    let doc = Document::parse(value.to_string().as_bytes()).unwrap();
    let rows = targets(&doc, &generations()).unwrap();
    let search: Vec<_> = rows.iter().filter(|row| row.kind == "api").collect();
    assert_eq!(search.len(), 2);
    let graph = compile(&doc, &generations(), "0.1.0").unwrap();
    for (sandbox, credential) in [("assistant", "SEARCH_KEY"), ("other", "OTHER_KEY")] {
        let selected = search
            .iter()
            .find(|row| row.values["credential_env"] == credential)
            .unwrap();
        assert_eq!(
            graph["resource"]["openshell_sandbox"][sandbox]["depends_on"],
            json!([
                provider_scope::address(
                    &graph["resource"]["openshell_inference"],
                    "inference",
                    "local"
                ),
                selected.address,
                "data.openshell_gateway.apply"
            ])
        );
    }
    assert_eq!(
        Document::parse(doc.yaml().unwrap().as_bytes()).unwrap(),
        doc
    );
}

#[test]
fn a_search_api_attaches_whatever_the_harness_and_its_tool_settings() {
    for harness in [
        "nvidia.fabric.openclaw",
        "nvidia.fabric.hermes",
        "nvidia.fabric.langchain.deepagents",
        "nvidia.fabric.pi",
    ] {
        let mut value = input();
        value["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!(harness);
        value["spec"]["sandboxes"]["assistant"]["agent"]["tools"] = json!({"enabled":["read"]});
        let doc = Document::parse(value.to_string().as_bytes())
            .unwrap_or_else(|error| panic!("{harness}: {error}"));
        let rows = targets(&doc, &generations()).unwrap();
        let search = rows.iter().find(|row| row.kind == "api").unwrap();
        let sandbox = rows.iter().find(|row| row.kind == "sandbox").unwrap();
        assert!(
            attached(sandbox).contains(&search.values["name"]),
            "{harness}"
        );
    }
}

#[test]
fn one_agent_can_attach_both_brave_and_tavily() {
    let mut value = input();
    value["spec"]["sandboxes"]["assistant"]["integrations"]["tavily"] = tavily();
    value["spec"]["sandboxes"]["assistant"]["agent"]["integrationRefs"] =
        json!(["search", "tavily"]);
    let doc = Document::parse(value.to_string().as_bytes()).expect("two search APIs must parse");
    let rows = targets(&doc, &generations()).unwrap();
    let search: Vec<_> = rows.iter().filter(|row| row.kind == "api").collect();
    assert_eq!(search.len(), 2);
    let sandbox = rows.iter().find(|row| row.kind == "sandbox").unwrap();
    for registration in &search {
        assert!(attached(sandbox).contains(&registration.values["name"]));
    }
    assert_eq!(doc.credential_names(), vec!["SEARCH_KEY", "TAVILY_KEY"]);
}
