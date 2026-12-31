// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use nemoclaw_sdk::{
    compile::{Generations, compile, targets},
    config::Document,
};
use serde_json::{Value, json};

fn generations() -> Generations {
    ["workspace", "provider", "sandbox"]
        .map(|key| (key.into(), "a".repeat(32)))
        .into()
}

fn input(api: Value, attached: bool) -> Value {
    let mut value: Value = serde_saphyr::from_str(include_str!(
        "../../../examples/agents/fabric-openclaw.yaml"
    ))
    .unwrap();
    value["spec"]["sandboxes"]["assistant"]["integrations"] = json!({ "bookings": api });
    if attached {
        value["spec"]["sandboxes"]["assistant"]["agent"]["integrationRefs"] = json!(["bookings"]);
    }
    value
}

fn bookings() -> Value {
    json!({
        "kind": "api",
        "endpoints": ["https://bookings.example.com/mcp"],
        "credential": {"env": "BOOKINGS_API_KEY"}
    })
}

#[test]
fn an_attached_api_registers_its_credential_for_the_sandbox() {
    let doc = Document::parse(input(bookings(), true).to_string().as_bytes())
        .expect("api integration must parse");
    assert_eq!(
        Document::parse(doc.yaml().unwrap().as_bytes()).unwrap(),
        doc
    );
    let rows = targets(&doc, &generations()).unwrap();
    let api = rows
        .iter()
        .find(|r| r.kind == "api")
        .expect("an api target");
    assert_eq!(
        api.values["endpoints_json"],
        r#"["https://bookings.example.com/mcp"]"#
    );
    assert_eq!(api.values["credential_env"], "BOOKINGS_API_KEY");
    assert!(!api.values.contains_key("auth_style"));
    assert!(
        !api.values.contains_key("rest_json"),
        "without rules, the key reaches the endpoint's whole path subtree"
    );

    let graph = compile(&doc, &generations(), "0.1.0").unwrap();
    let (_, name) = api.address.split_once('.').unwrap();
    let resource = &graph["resource"]["openshell_api"][name];
    // Its executables come from the sandbox's harness.
    assert_eq!(
        resource["binaries"],
        json!("${jsondecode(data.fabric_harnesses.sandbox_assistant.binaries_json)}")
    );
    // The sandbox attaches its registration and waits for it.
    let sandbox = &graph["resource"]["openshell_sandbox"]["assistant"];
    assert!(
        sandbox["depends_on"]
            .as_array()
            .unwrap()
            .contains(&json!(api.address)),
        "{sandbox}"
    );
    assert!(
        sandbox["providers"].to_string().contains(&api.address),
        "{}",
        sandbox["providers"]
    );
}

/// Brave's search API, limited to its web search request.
fn brave_search() -> Value {
    json!({
        "kind": "api",
        "endpoints": ["https://api.search.brave.com"],
        "credential": {"env": "BRAVE_API_KEY"},
        "sandboxEnv": "BRAVE_API_KEY",
        "authStyle": "header",
        "headerName": "X-Subscription-Token",
        "rules": [{"allow": {"method": "GET", "path": "/res/v1/web/search"}}]
    })
}

#[test]
fn an_api_sends_its_key_only_with_the_requests_its_rules_allow() {
    let doc = Document::parse(input(brave_search(), true).to_string().as_bytes())
        .expect("api rules must parse");
    assert_eq!(
        Document::parse(doc.yaml().unwrap().as_bytes()).unwrap(),
        doc,
        "rules must survive export"
    );
    let rules = json!({"rules": [{"allow": {"method": "GET", "path": "/res/v1/web/search"}}]});
    let rows = targets(&doc, &generations()).unwrap();
    let api = rows.iter().find(|r| r.kind == "api").unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&api.values["rest_json"]).unwrap(),
        rules,
        "the registration's REST policy lists the rules"
    );
    let graph = compile(&doc, &generations(), "0.1.0").unwrap();
    let (_, name) = api.address.split_once('.').unwrap();
    assert_eq!(graph["resource"]["openshell_api"][name]["rest"], rules);
}

#[test]
fn an_api_can_send_its_key_in_a_named_header() {
    let mut api = bookings();
    api["authStyle"] = json!("header");
    api["headerName"] = json!("X-Api-Key");
    let doc = Document::parse(input(api, true).to_string().as_bytes()).unwrap();
    let rows = targets(&doc, &generations()).unwrap();
    let api = rows.iter().find(|r| r.kind == "api").unwrap();
    assert_eq!(api.values["auth_style"], "header");
    assert_eq!(api.values["header_name"], "X-Api-Key");
}

fn telegram(style: &str, template: &str) -> Value {
    json!({
        "kind": "api",
        "endpoints": ["https://api.telegram.org"],
        "credential": {"env": "TELEGRAM_BOT_TOKEN"},
        "sandboxEnv": "TELEGRAM_BOT_TOKEN",
        "authStyle": style,
        "pathTemplate": template
    })
}

#[test]
fn an_api_can_send_its_key_in_the_request_path() {
    for (style, compiled) in [("path", "path"), ("pathSubtree", "path_subtree")] {
        let doc = Document::parse(
            input(telegram(style, "/bot{credential}"), true)
                .to_string()
                .as_bytes(),
        )
        .unwrap_or_else(|error| panic!("{style}: {error}"));
        assert_eq!(
            Document::parse(doc.yaml().unwrap().as_bytes()).unwrap(),
            doc,
            "{style} must survive export"
        );
        let rows = targets(&doc, &generations()).unwrap();
        let api = rows.iter().find(|r| r.kind == "api").unwrap();
        assert_eq!(api.values["auth_style"], compiled);
        assert_eq!(api.values["path_template"], "/bot{credential}");
        assert_eq!(
            api.values["credential_env"], "TELEGRAM_BOT_TOKEN",
            "the target holds only the reference"
        );
    }
}

#[test]
fn one_api_sends_its_key_to_every_endpoint_under_the_chosen_variable() {
    let mut api = bookings();
    api["endpoints"] = json!([
        "https://integrate.api.nvidia.com/v1",
        "https://ai.api.nvidia.com/v1"
    ]);
    api["sandboxEnv"] = json!("NVIDIA_API_KEY");
    let doc = Document::parse(input(api, true).to_string().as_bytes())
        .expect("several endpoints and sandboxEnv must parse");
    let rows = targets(&doc, &generations()).unwrap();
    let api = rows.iter().find(|r| r.kind == "api").unwrap();
    let graph = compile(&doc, &generations(), "0.1.0").unwrap();
    let (_, name) = api.address.split_once('.').unwrap();
    let resource = &graph["resource"]["openshell_api"][name];
    assert_eq!(
        resource["endpoints"],
        json!([
            "https://integrate.api.nvidia.com/v1",
            "https://ai.api.nvidia.com/v1"
        ]),
        "one registration must cover every endpoint"
    );
    assert_eq!(resource["sandbox_env"], "NVIDIA_API_KEY");
}

#[test]
fn an_api_names_at_least_one_endpoint_and_a_valid_variable() {
    let mut legacy = bookings();
    legacy.as_object_mut().unwrap().remove("endpoints");
    legacy["endpoint"] = json!("https://bookings.example.com/mcp");
    let mut empty = bookings();
    empty["endpoints"] = json!([]);
    let mut bad_name = bookings();
    bad_name["sandboxEnv"] = json!("not a name");
    // An empty list would admit no request, so the key could never be sent.
    let mut no_rules = brave_search();
    no_rules["rules"] = json!([]);
    for (case, api) in [
        ("endpoint", legacy),
        ("no endpoints", empty),
        ("sandboxEnv", bad_name),
        ("empty rules", no_rules),
    ] {
        assert!(
            Document::parse(input(api, true).to_string().as_bytes()).is_err(),
            "{case} must be rejected"
        );
    }
}

#[test]
fn an_unattached_api_creates_nothing() {
    let doc = Document::parse(input(bookings(), false).to_string().as_bytes()).unwrap();
    let rows = targets(&doc, &generations()).unwrap();
    assert!(rows.iter().all(|r| r.kind != "api"));
}

fn booking_tools() -> Value {
    let mut api = bookings();
    api["mcp"] = json!({"rules": [
        {"allow": {"method": "initialize"}},
        {"allow": {"method": "notifications/initialized"}},
        {"allow": {"method": "tools/list"}},
        {"allow": {"method": "tools/call", "tool": "get_quote"}}
    ]});
    api
}

#[test]
fn the_credential_profile_limits_mcp_calls_without_a_second_rest_grant() {
    let api = booking_tools();
    let document = Document::parse(input(api.clone(), true).to_string().as_bytes())
        .expect("the booking API accepts an MCP policy");
    let exported = Document::parse(document.yaml().unwrap().as_bytes()).unwrap();
    let registrations = targets(&exported, &generations())
        .unwrap()
        .into_iter()
        .filter(|r| r.kind == "api")
        .collect::<Vec<_>>();
    let [profile] = registrations.as_slice() else {
        panic!("expected one credential profile");
    };
    assert_eq!(profile.values["credential_env"], "BOOKINGS_API_KEY");
    assert_eq!(
        serde_json::from_str::<Value>(&profile.values["mcp_json"]).unwrap(),
        api["mcp"]
    );
    assert!(!profile.values.contains_key("rest_json"));
}

#[test]
fn combining_rest_and_mcp_explains_which_fields_conflict() {
    let mut api = booking_tools();
    api["rules"] = json!([{"allow":{"method":"POST","path":"/mcp"}}]);
    let error = Document::parse(input(api, true).to_string().as_bytes())
        .unwrap_err()
        .to_string();
    assert!(error.contains("rules") && error.contains("mcp"), "{error}");
}

#[test]
fn a_governed_gateway_rejects_attached_mcp_rules_that_apf_would_override() {
    let mut value = input(booking_tools(), true);
    value["spec"]["gateway"]["policyAuthority"] = json!({"apf":{"registration":"external"}});
    let error = Document::parse(value.to_string().as_bytes())
        .unwrap_err()
        .to_string();
    assert!(error.contains("APF") && error.contains("mcp"), "{error}");
}

#[test]
fn noca_example_preserves_observation_only_policy() {
    let doc = Document::parse(&include_bytes!("../../../examples/features/noca.yaml")[..])
        .expect("NOCA example must parse");

    let exported = Document::parse(doc.yaml().unwrap().as_bytes()).unwrap();

    assert_eq!(doc, exported);

    let rows = targets(&exported, &generations()).unwrap();
    let api = rows.iter().find(|r| r.kind == "api").unwrap();

    assert_eq!(api.values["credential_env"], "NOCA_OBSERVER_TOKEN");

    assert_eq!(
        serde_json::from_str::<Value>(&api.values["rest_json"]).unwrap(),
        json!({
            "rules": [
                {"allow": {
                    "method": "GET",
                    "path": "/accessibility/windows"
                }}
            ]
        })
    );

    assert!(!api.values.contains_key("mcp_json"));
}
