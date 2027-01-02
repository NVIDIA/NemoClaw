// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use nemoclaw_authoring::{
    Capabilities, DecisionStatus, JourneyDefinition, JourneyQuestionKind, JourneyQuestionReason,
    JourneyScope, PartialDocument,
};
use nemoclaw_sdk::discovery::DiscoveryObservations;
use nemoclaw_sdk::fabric_catalog::FabricCatalog;
use serde_json::json;

fn minimum() -> PartialDocument {
    PartialDocument::from_yaml(
        b"apiVersion: nemoclaw.nvidia.com/v1alpha1\nkind: NemoClawConfig\nspec:\n  sandboxes:\n    assistant: {}\n",
    )
    .unwrap()
}

#[test]
fn empty_sandbox_asks_for_harness_form_before_inline_harness_kind() {
    let capabilities = Capabilities::available();
    let mut inline = JourneyDefinition::new("inline-form", minimum())
        .start(&capabilities)
        .unwrap();
    let form = "form:/spec/sandboxes/assistant";
    let initial = inline.resolve(&capabilities).unwrap();
    let question = initial.question(form).expect("sandbox form question");
    assert_eq!(question.choices(), &[json!("harness"), json!("harnessRef")]);
    assert!(
        initial
            .question("/spec/sandboxes/assistant/harness/kind")
            .is_none()
    );
    inline
        .answer(&capabilities, form, Some(json!("harness")))
        .unwrap();
    let inline_questions = inline.resolve(&capabilities).unwrap();
    let harness = inline_questions
        .question("/spec/sandboxes/assistant/harness/kind")
        .expect("inline harness kind");
    assert!(!harness.choices().is_empty());
    assert_eq!(
        inline_questions
            .questions()
            .iter()
            .filter(|question| question.id() == "/spec/sandboxes/assistant/harness/kind")
            .count(),
        1
    );

    let mut referenced = JourneyDefinition::new("reference-form", minimum())
        .start(&capabilities)
        .unwrap();
    referenced
        .answer(&capabilities, form, Some(json!("harnessRef")))
        .unwrap();
    let reference = referenced.resolve(&capabilities).unwrap();
    assert!(
        reference
            .question("/spec/sandboxes/assistant/harnessRef")
            .is_some()
    );
    assert!(
        reference
            .question("/spec/sandboxes/assistant/harness/kind")
            .is_none()
    );
}

#[test]
fn omitted_optional_sdk_field_stays_absent_even_when_its_scope_is_asked() {
    let capabilities = Capabilities::available();
    let mut supplied: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    supplied["spec"]["inferenceProviders"]["nvidia-prod"]
        .as_object_mut()
        .unwrap()
        .remove("api");
    let base = PartialDocument::from_yaml(supplied.to_string().as_bytes()).unwrap();
    let path = "/spec/inferenceProviders/nvidia-prod/api";
    let state = JourneyDefinition::new("omit-sdk-api", base)
        .ask([JourneyScope::InferenceApi])
        .omit([
            path,
            "adapter:nvidia.fabric.openclaw:/agent_id",
            "adapter:nvidia.fabric.openclaw:/channel_config",
            "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/interfaces",
            "adapter:nvidia.fabric.openclaw:/openclaw_command",
            "adapter:nvidia.fabric.openclaw:/port_range",
            "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
            "adapter:nvidia.fabric.openclaw:/shutdown_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/agents",
            "adapter:nvidia.fabric.openclaw:/plugins",
            "adapter:nvidia.fabric.openclaw:/tools",
        ])
        .start(&capabilities)
        .unwrap();

    let resolution = state.resolve(&capabilities).unwrap();
    assert!(resolution.question(path).is_none());
    assert!(resolution.omitted().iter().any(|field| field == path));
    assert!(
        resolution.materialized_document().is_some(),
        "questions={:?} unverified={:?} issues={:?}",
        resolution.questions(),
        resolution.unverified(),
        resolution.assessment().issues()
    );
    assert!(state.values().pointer(path).is_none());
}

#[test]
fn exact_and_scope_guidance_share_one_inference_api_question() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let path = "/spec/inferenceProviders/nvidia-prod/api";
    let mut state = JourneyDefinition::new("same-api-decision", base)
        .ask([path])
        .ask([JourneyScope::InferenceApi])
        .start(&capabilities)
        .unwrap();

    let resolution = state.resolve(&capabilities).unwrap();
    assert_eq!(
        resolution
            .questions()
            .iter()
            .filter(|question| question.id() == path)
            .count(),
        1,
        "one SDK field must be one decision even with two selectors"
    );
    state
        .answer(&capabilities, path, Some(json!("openai-completions")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(path)
            .is_none()
    );
}

#[test]
fn exact_and_scope_guidance_keep_route_model_question_kind() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let path = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model";
    let state = JourneyDefinition::new("same-model-decision", base)
        .ask([path])
        .ask([JourneyScope::RouteModels])
        .start(&capabilities)
        .unwrap();

    let resolution = state.resolve(&capabilities).unwrap();
    let matches = resolution
        .questions()
        .iter()
        .filter(|question| question.id() == path)
        .collect::<Vec<_>>();
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0].kind(), JourneyQuestionKind::InferenceModel);
    assert!(matches[0].allows_custom_answer());
}

#[test]
fn asked_inference_api_precedes_route_model_in_question_order() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let mut state = JourneyDefinition::new("api-before-model", base)
        .ask([JourneyScope::RouteModels])
        .ask(["/spec/inferenceProviders/nvidia-prod/api"])
        .start(&capabilities)
        .unwrap();
    let api_path = "/spec/inferenceProviders/nvidia-prod/api";
    let model_path = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model";

    let first = state.resolve(&capabilities).unwrap();
    let api = first.question(api_path).expect("asked API");
    assert!(first.question(model_path).is_some());
    assert_eq!(first.next_question().unwrap().id(), api_path);
    state
        .answer(
            &capabilities,
            api_path,
            Some(api.suggestion().expect("supplied API").clone()),
        )
        .unwrap();
    let next = state.resolve(&capabilities).unwrap();
    assert_eq!(
        next.question(model_path).expect("model after API").kind(),
        JourneyQuestionKind::InferenceModel
    );
}

#[test]
fn omit_guidance_keeps_supplied_sdk_values_without_asking() {
    let capabilities = Capabilities::available();
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["spec"]["gateway"]["target"]["docker"]["port"] = json!(17699);
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let state = JourneyDefinition::new("supplied", base)
        .ask([JourneyScope::DeploymentFields])
        .omit([
            "/metadata/name",
            "/spec/inferenceProviders/nvidia-prod/api",
            "/spec/gateway/target/docker/port",
        ])
        .start(&capabilities)
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    for path in [
        "/metadata/name",
        "/spec/inferenceProviders/nvidia-prod/api",
        "/spec/gateway/target/docker/port",
    ] {
        assert!(resolution.question(path).is_none(), "{path} was asked");
        assert!(!resolution.omitted().contains(&path.to_owned()), "{path}");
    }
    assert_eq!(
        state.values().pointer("/spec/gateway/target/docker/port"),
        Some(&json!(17699))
    );
    assert_eq!(
        state.values().pointer("/metadata/name"),
        Some(&json!("openclaw-nvidia-hosted"))
    );
}

#[test]
fn omit_guidance_still_asks_absent_required_sdk_fields() {
    let capabilities = Capabilities::available();
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["metadata"].as_object_mut().unwrap().remove("name");
    values["spec"]["gateway"] = json!({"management": "external"});
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let resolution = JourneyDefinition::new("required", base)
        .omit(["/metadata/name", "/spec/gateway/endpoint"])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    for path in ["/metadata/name", "/spec/gateway/endpoint"] {
        let question = resolution
            .question(path)
            .unwrap_or_else(|| panic!("{path} was not asked"));
        assert!(question.required(), "{path}");
        assert_eq!(question.reason(), JourneyQuestionReason::Missing, "{path}");
    }
}

#[test]
fn omit_guidance_keeps_valid_supplied_adapter_settings_and_asks_the_rest() {
    let capabilities = Capabilities::available();
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["spec"]["sandboxes"]["assistant"]["harness"]["settings"] =
        json!({"startup_timeout_seconds": 45, "read_timeout_seconds": "slow"});
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let state = JourneyDefinition::new("supplied-settings", base)
        .omit([
            "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/agents",
            "adapter:nvidia.fabric.openclaw:/plugins",
            "adapter:nvidia.fabric.openclaw:/tools",
            "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
        ])
        .omit([JourneyScope::ActiveAdapterSettings])
        .start(&capabilities)
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    assert!(
        resolution
            .question("adapter:nvidia.fabric.openclaw:/startup_timeout_seconds")
            .is_none()
    );
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/harness/settings/startup_timeout_seconds"),
        Some(&json!(45))
    );
    assert_eq!(
        resolution
            .question("adapter:nvidia.fabric.openclaw:/read_timeout_seconds")
            .expect("invalid supplied setting")
            .reason(),
        JourneyQuestionReason::InvalidSupplied
    );

    let mut remote = values.clone();
    remote["spec"]["sandboxes"]["assistant"]["harness"] =
        json!({"kind": "nvidia.fabric.remote-agent"});
    let base = PartialDocument::from_yaml(remote.to_string().as_bytes()).unwrap();
    let resolution = JourneyDefinition::new("required-setting", base)
        .omit(["adapter:nvidia.fabric.remote-agent:/base_url"])
        .omit([JourneyScope::ActiveAdapterSettings])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    assert!(
        resolution
            .question("adapter:nvidia.fabric.remote-agent:/base_url")
            .expect("required setting")
            .required()
    );
}

#[test]
fn omit_guidance_reports_the_supplied_values_it_kept_without_asking() {
    let capabilities = Capabilities::available();
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["spec"]["sandboxes"]["assistant"]["harness"]["settings"] =
        json!({"startup_timeout_seconds": 45});
    values["spec"]["gateway"]["target"]["docker"]["networkCIDR"] = json!("172.30.77.0/24");
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let resolution = JourneyDefinition::new("kept", base)
        .ask([JourneyScope::DeploymentFields])
        .omit([JourneyScope::ActiveAdapterSettings])
        .omit([
            "/spec/gateway/target/docker/port",
            "/spec/gateway/target/docker/networkCIDR",
        ])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    // Supplied values that guidance never omitted, such as the provider
    // endpoint, are not reported: only omission hides a value from the journey.
    assert_eq!(
        resolution.kept(),
        [
            (
                "/spec/gateway/target/docker/networkCIDR".to_owned(),
                json!("172.30.77.0/24")
            ),
            (
                "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds".to_owned(),
                json!(45)
            ),
        ]
    );
    assert!(
        resolution
            .omitted()
            .contains(&"/spec/gateway/target/docker/port".to_owned())
    );
}

#[test]
fn answers_to_omitted_required_fields_are_not_reported_as_kept() {
    let capabilities = Capabilities::available();
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["spec"]["gateway"] = json!({"management": "external"});
    values["spec"]["sandboxes"]["assistant"]["harness"] =
        json!({"kind": "nvidia.fabric.remote-agent"});
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("answered", base)
        .omit([JourneyScope::ActiveAdapterSettings])
        .omit(["/spec/gateway/endpoint"])
        .start(&capabilities)
        .unwrap();
    state
        .answer(
            &capabilities,
            "/spec/gateway/endpoint",
            Some(json!("https://gateway.example.com")),
        )
        .unwrap();
    state
        .answer(
            &capabilities,
            "adapter:nvidia.fabric.remote-agent:/base_url",
            Some(json!("https://agent.example.com")),
        )
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    assert!(resolution.question("/spec/gateway/endpoint").is_none());
    assert!(
        resolution
            .question("adapter:nvidia.fabric.remote-agent:/base_url")
            .is_none()
    );
    assert_eq!(resolution.kept(), []);
}

#[test]
fn adapter_settings_scope_omit_leaves_absent_optional_settings_unset_for_any_harness() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let resolution = JourneyDefinition::new("express", base.clone())
        .omit([JourneyScope::ActiveAdapterSettings])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    assert!(
        resolution.questions().is_empty(),
        "{:?}",
        resolution.questions()
    );
    assert!(
        resolution
            .omitted()
            .contains(&"adapter:nvidia.fabric.openclaw:/openclaw_command".to_owned())
    );

    let mut hermes = base.supplied().clone();
    hermes["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("nvidia.fabric.hermes");
    let hermes = PartialDocument::from_yaml(hermes.to_string().as_bytes()).unwrap();
    let resolution = JourneyDefinition::new("express-hermes", hermes)
        .omit([JourneyScope::ActiveAdapterSettings])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    assert!(
        resolution
            .questions()
            .iter()
            .all(|question| !question.id().starts_with("adapter:")),
        "{:?}",
        resolution.questions()
    );

    let resolution = JourneyDefinition::new("express-with-home", base.clone())
        .omit([JourneyScope::ActiveAdapterSettings])
        .ask(["adapter:nvidia.fabric.openclaw:/agent_id"])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    assert_eq!(
        resolution
            .questions()
            .iter()
            .map(|question| question.id())
            .collect::<Vec<_>>(),
        ["adapter:nvidia.fabric.openclaw:/agent_id"]
    );

    assert!(
        JourneyDefinition::new("contradictory", base.clone())
            .ask([JourneyScope::ActiveAdapterSettings])
            .omit([JourneyScope::ActiveAdapterSettings])
            .start(&capabilities)
            .is_err()
    );
    assert!(
        JourneyDefinition::new("unsupported-scope", base)
            .omit([JourneyScope::RouteModels])
            .start(&capabilities)
            .is_err()
    );
}

#[test]
fn missing_required_sdk_leaf_values_become_questions_without_guidance() {
    let capabilities = Capabilities::available();
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["metadata"].as_object_mut().unwrap().remove("name");
    values["spec"]["sandboxes"]["assistant"]["agent"]
        .as_object_mut()
        .unwrap()
        .remove("name");
    values["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"][0]
        .as_object_mut()
        .unwrap()
        .remove("name");
    values["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"][0]["overrides"]
        .as_object_mut()
        .unwrap()
        .remove("model");
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("missing-leaves", base)
        .start(&capabilities)
        .unwrap();
    for (path, value) in [
        ("/metadata/name", "deployment"),
        ("/spec/sandboxes/assistant/agent/name", "agent"),
        (
            "/spec/sandboxes/assistant/agent/inference/routes/0/name",
            "primary",
        ),
        (
            "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model",
            "nvidia/selected-model",
        ),
    ] {
        let resolution = state.resolve(&capabilities).unwrap();
        let question = resolution
            .question(path)
            .unwrap_or_else(|| panic!("missing {path}"));
        assert_eq!(question.reason(), JourneyQuestionReason::Missing);
        state
            .answer(&capabilities, path, Some(json!(value)))
            .unwrap();
    }
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .assessment()
            .document()
            .is_some()
    );
}

#[test]
fn exclusive_sdk_forms_become_choices_then_ask_for_the_selected_field() {
    let capabilities = Capabilities::available();
    let mut agent_values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    agent_values["spec"]["sandboxes"]["assistant"]["agent"]
        .as_object_mut()
        .unwrap()
        .remove("inference");
    let agent_base = PartialDocument::from_yaml(agent_values.to_string().as_bytes()).unwrap();
    let mut agent = JourneyDefinition::new("agent-form", agent_base)
        .start(&capabilities)
        .unwrap();
    let agent_form = "form:/spec/sandboxes/assistant/agent";
    let question = agent
        .resolve(&capabilities)
        .unwrap()
        .question(agent_form)
        .cloned()
        .unwrap();
    assert_eq!(
        question.choices(),
        &[json!("inference"), json!("inferenceRef")]
    );
    assert!(question.required());
    assert_eq!(question.kind(), JourneyQuestionKind::StructuralForm);
    agent
        .answer(&capabilities, agent_form, Some(json!("inferenceRef")))
        .unwrap();
    let selected = agent.resolve(&capabilities).unwrap();
    assert!(selected.question(agent_form).is_none());
    assert!(
        selected
            .question("/spec/sandboxes/assistant/agent/inferenceRef")
            .is_some()
    );
    assert!(
        agent
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inferenceRef")
            .is_none()
    );
    agent
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/agent/inferenceRef",
            Some(json!("shared")),
        )
        .unwrap();
    agent
        .answer(&capabilities, agent_form, Some(json!("inference")))
        .unwrap();
    assert!(
        agent
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inferenceRef")
            .is_none(),
        "switching forms must remove the incompatible supplied branch"
    );

    let mut route_values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    route_values["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"][0]
        .as_object_mut()
        .unwrap()
        .remove("providerRef");
    let route_base = PartialDocument::from_yaml(route_values.to_string().as_bytes()).unwrap();
    let mut route = JourneyDefinition::new("route-form", route_base)
        .start(&capabilities)
        .unwrap();
    let route_form = "form:/spec/sandboxes/assistant/agent/inference/routes/0";
    let question = route
        .resolve(&capabilities)
        .unwrap()
        .question(route_form)
        .cloned()
        .unwrap();
    assert_eq!(
        question.choices(),
        &[json!("provider"), json!("providerRef")]
    );
    route
        .answer(&capabilities, route_form, Some(json!("providerRef")))
        .unwrap();
    assert!(
        route
            .resolve(&capabilities)
            .unwrap()
            .question("/spec/sandboxes/assistant/agent/inference/routes/0/providerRef")
            .is_some()
    );
}

#[test]
fn missing_object_parent_exposes_its_unconditional_required_fields() {
    let capabilities = Capabilities::available();
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["spec"]["sandboxes"]["assistant"]
        .as_object_mut()
        .unwrap()
        .remove("agent");
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("missing-agent", base)
        .start(&capabilities)
        .unwrap();
    let name = "/spec/sandboxes/assistant/agent/name";
    assert_eq!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(name)
            .unwrap()
            .reason(),
        JourneyQuestionReason::Missing
    );
    state
        .answer(&capabilities, name, Some(json!("primary")))
        .unwrap();
    assert_eq!(state.values().pointer(name), Some(&json!("primary")));
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .assessment()
            .document()
            .is_none()
    );
}

#[test]
fn invalid_supplied_sdk_leaf_is_an_editable_question_without_guidance() {
    let capabilities = Capabilities::available();
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["spec"]["sandboxes"]["assistant"]["agent"]["name"] = json!("Bad Name");
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("repair", base)
        .start(&capabilities)
        .unwrap();
    let path = "/spec/sandboxes/assistant/agent/name";
    assert_eq!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(path)
            .unwrap()
            .reason(),
        JourneyQuestionReason::InvalidSupplied
    );
    state
        .answer(&capabilities, path, Some(json!("valid-name")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .assessment()
            .document()
            .is_some()
    );
}

#[test]
fn invalid_optional_sdk_leaf_can_be_omitted_without_guidance() {
    let capabilities = Capabilities::available();
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    // The port must be from 1024 through 65535.
    values["spec"]["gateway"]["target"]["docker"]["port"] = json!(80);
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("repair-optional", base)
        .start(&capabilities)
        .unwrap();
    let path = "/spec/gateway/target/docker/port";
    let question = state
        .resolve(&capabilities)
        .unwrap()
        .question(path)
        .cloned()
        .unwrap();
    assert_eq!(question.reason(), JourneyQuestionReason::InvalidSupplied);
    assert!(!question.required());
    state.answer(&capabilities, path, None).unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .assessment()
            .document()
            .is_some()
    );
}

#[test]
fn sparse_journey_follows_nested_fabric_conditionals() {
    let mut catalog = FabricCatalog::bundled();
    let mut adapter = catalog.adapters[0].clone();
    adapter.descriptor["adapter_id"] = json!("fixture-schema-agent");
    adapter.descriptor["settings_schema"] = json!({
        "type":"object", "properties":{"mode":{"type":"string","enum":["basic","remote"],"default":"basic"}}, "required":["mode"],
        "if":{"properties":{"mode":{"const":"remote"}},"required":["mode"]},
        "then":{"properties":{"region":{"type":"string","enum":["west","east"]}},"required":["region"]}
    });
    catalog.adapters = vec![adapter];
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut base: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    base["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("fixture-schema-agent");
    let mut state = JourneyDefinition::new(
        "conditional",
        PartialDocument::from_yaml(base.to_string().as_bytes()).unwrap(),
    )
    .start(&capabilities)
    .unwrap();
    let mode = "adapter:fixture-schema-agent:/mode";
    let region = "adapter:fixture-schema-agent:/region";
    let mode_question = state
        .resolve(&capabilities)
        .unwrap()
        .question(mode)
        .cloned()
        .unwrap();
    assert_eq!(mode_question.suggestion(), Some(&json!("basic")));
    assert_eq!(mode_question.choices(), &[json!("basic"), json!("remote")]);
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(region)
            .is_none()
    );
    state
        .answer(&capabilities, mode, Some(json!("remote")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(region)
            .is_some()
    );
    assert!(
        state
            .answer(&capabilities, region, Some(json!("invalid")))
            .is_err()
    );
    state
        .answer(&capabilities, region, Some(json!("west")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_some()
    );
}

fn conditional_settings_schema() -> serde_json::Value {
    json!({
        "type":"object",
        "properties":{
            "api_key":{"type":"string","minLength":1},
            "mode":{"type":"string","enum":["basic","remote"]}
        },
        "required":["mode"],
        "if":{"properties":{"mode":{"const":"remote"}},"required":["mode"]},
        "then":{"required":["api_key"]}
    })
}

fn conditional_adapter_journey() -> (Capabilities, nemoclaw_authoring::JourneyState) {
    let mut catalog = FabricCatalog::bundled();
    catalog.adapters.truncate(1);
    catalog.adapters[0].descriptor["adapter_id"] = json!("fixture.conditional");
    catalog.adapters[0].descriptor["settings_schema"] = conditional_settings_schema();
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut base: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    base["spec"]["sandboxes"]["assistant"]["harness"] =
        json!({"kind":"fixture.conditional","settings":{}});
    let state = JourneyDefinition::new(
        "conditional-settings",
        PartialDocument::from_yaml(base.to_string().as_bytes()).unwrap(),
    )
    .start(&capabilities)
    .unwrap();
    (capabilities, state)
}

#[test]
fn conditional_settings_ask_the_controller_before_its_dependent() {
    let (capabilities, state) = conditional_adapter_journey();
    let resolution = state.resolve(&capabilities).unwrap();
    let settings = resolution
        .questions()
        .iter()
        .filter(|question| question.id().starts_with("adapter:fixture.conditional:"))
        .map(|question| question.id())
        .collect::<Vec<_>>();
    assert_eq!(
        settings,
        [
            "adapter:fixture.conditional:/mode",
            "adapter:fixture.conditional:/api_key"
        ]
    );
}

#[test]
fn conditional_settings_reopen_an_omitted_adapter_setting_after_an_edit() {
    let (capabilities, mut state) = conditional_adapter_journey();
    let mode = "adapter:fixture.conditional:/mode";
    let key = "adapter:fixture.conditional:/api_key";
    state
        .answer(&capabilities, mode, Some(json!("basic")))
        .unwrap();
    state.answer(&capabilities, key, None).unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_some()
    );

    state
        .answer(&capabilities, mode, Some(json!("remote")))
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let question = resolution.question(key).expect("required setting reopens");
    assert!(question.required());
    assert_eq!(question.reopened_because(), Some(mode));
    assert_eq!(
        state.decision_status(key),
        DecisionStatus::Reopened {
            because: mode.into()
        }
    );
    assert!(!resolution.omitted().contains(&key.to_owned()));
    assert!(resolution.materialized_document().is_none());
    assert!(state.answer(&capabilities, key, None).is_err());
    state
        .answer(&capabilities, key, Some(json!("fixture-value")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_some()
    );
    assert_eq!(state.decision_status(key), DecisionStatus::Accepted);
}

#[test]
fn conditional_settings_keep_controllers_first_with_exact_ask_guidance() {
    let (capabilities, initial) = conditional_adapter_journey();
    let mode = "adapter:fixture.conditional:/mode";
    let key = "adapter:fixture.conditional:/api_key";
    for guidance in [vec![key], vec![key, mode]] {
        let state = JourneyDefinition::new(
            "conditional-guidance",
            PartialDocument::from_yaml(initial.values().to_string().as_bytes()).unwrap(),
        )
        .ask(guidance)
        .start(&capabilities)
        .unwrap();
        let resolution = state.resolve(&capabilities).unwrap();
        let position = |id| {
            resolution
                .questions()
                .iter()
                .position(|q| q.id() == id)
                .unwrap()
        };
        assert!(position(mode) < position(key));
    }
}

fn conditional_native_journey(model: bool) -> (Capabilities, nemoclaw_authoring::JourneyState) {
    let mut catalog = FabricCatalog::bundled();
    catalog.adapters.truncate(1);
    let adapter = &mut catalog.adapters[0];
    adapter.descriptor["adapter_id"] = json!("fixture.conditional");
    adapter.descriptor["settings_schema"] = json!({"type":"object","properties":{}});
    let mut base: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    base["spec"]["sandboxes"]["assistant"]["harness"] = json!({"kind":"fixture.conditional"});
    if model {
        adapter.descriptor["model_schema"] = json!({
            "type":"object", "properties":{"settings":conditional_settings_schema()},
            "required":["settings"]
        });
    } else {
        adapter.descriptor["config"]["schema"] = json!({"type":"object","required":["workflow"]});
        base["spec"]["sandboxes"]["assistant"]["agent"]["workflow"] =
            json!({"target_id":"fixture.target","settings":{}});
        catalog.targets = vec![json!({"descriptor":{
            "type":"workflow", "id":"fixture.target", "adapter_id":"fixture.conditional",
            "spec":{"settings_schema":conditional_settings_schema()}
        },"provenance":[]})];
    }
    let capabilities = Capabilities::from_catalog(&catalog);
    let state = JourneyDefinition::new(
        "conditional-native",
        PartialDocument::from_yaml(base.to_string().as_bytes()).unwrap(),
    )
    .ask([JourneyScope::NativeSettings])
    .ask([if model {
        "model:/api_key"
    } else {
        "workflow:/settings/api_key"
    }])
    .start(&capabilities)
    .unwrap();
    (capabilities, state)
}

fn check_native_omission_reopens(model: bool) {
    let (capabilities, mut state) = conditional_native_journey(model);
    let prefix = if model {
        "model:"
    } else {
        "workflow:/settings"
    };
    let mode = format!("{prefix}/mode");
    let key = format!("{prefix}/api_key");
    let initial = state.resolve(&capabilities).unwrap();
    let position = |id| {
        initial
            .questions()
            .iter()
            .position(|q| q.id() == id)
            .unwrap()
    };
    assert!(position(&mode) < position(&key));
    if !model {
        state
            .answer(
                &capabilities,
                "workflow:/target_id",
                Some(json!("fixture.target")),
            )
            .unwrap();
    }
    state
        .answer(&capabilities, &mode, Some(json!("basic")))
        .unwrap();
    state.answer(&capabilities, &key, None).unwrap();
    assert_eq!(state.decision_status(&key), DecisionStatus::Omitted);
    state
        .answer(&capabilities, &mode, Some(json!("remote")))
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let question = resolution
        .question(&key)
        .expect("required native setting reopens");
    assert!(question.required());
    assert_eq!(question.reopened_because(), Some(mode.as_str()));
    assert_eq!(
        state.decision_status(&key),
        DecisionStatus::Reopened {
            because: mode.clone()
        }
    );
    assert!(!resolution.omitted().contains(&key));
    assert!(resolution.materialized_document().is_none());
    assert!(state.answer(&capabilities, &key, None).is_err());
    state
        .answer(&capabilities, &key, Some(json!("fixture-value")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_some()
    );
}

#[test]
fn conditional_settings_reopen_an_omitted_workflow_setting_after_an_edit() {
    check_native_omission_reopens(false);
}

#[test]
fn conditional_settings_reopen_an_omitted_model_setting_after_an_edit() {
    check_native_omission_reopens(true);
}

#[test]
fn nested_adapter_guidance_asks_omits_and_warns_from_the_active_schema() {
    let mut catalog = FabricCatalog::bundled();
    let mut adapter = catalog.adapters[0].clone();
    adapter.descriptor["adapter_id"] = json!("fixture.nested-guidance");
    adapter.descriptor["settings_schema"] = json!({
        "type":"object",
        "properties":{
            "native":{
                "type":"object",
                "properties":{
                    "region":{"type":"string","enum":["west","east"]},
                    "flavor":{"type":"string"}
                },
                "required":["region"]
            }
        }
    });
    catalog.adapters = vec![adapter];
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut base: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    base["spec"]["sandboxes"]["assistant"]["harness"] = json!({
        "kind":"fixture.nested-guidance",
        "settings":{"native":{"region":"west"}}
    });
    let state = JourneyDefinition::new(
        "nested-guidance",
        PartialDocument::from_yaml(base.to_string().as_bytes()).unwrap(),
    )
    .ask([
        "adapter:fixture.nested-guidance:/native/region",
        "adapter:fixture.nested-guidance:/native/typo",
    ])
    .omit(["adapter:fixture.nested-guidance:/native/flavor"])
    .start(&capabilities)
    .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let region = resolution
        .question("adapter:fixture.nested-guidance:/native/region")
        .expect("supplied nested setting is asked");
    assert_eq!(region.reason(), JourneyQuestionReason::ExplicitAsk);
    assert_eq!(region.suggestion(), Some(&json!("west")));
    assert!(
        resolution
            .omitted()
            .contains(&"adapter:fixture.nested-guidance:/native/flavor".to_owned())
    );
    assert!(
        resolution
            .warnings()
            .iter()
            .any(|warning| warning.contains("adapter:fixture.nested-guidance:/native/typo"))
    );

    base["spec"]["sandboxes"]["assistant"]["harness"]["settings"]["native"] = json!({});
    let required_omit = JourneyDefinition::new(
        "required-nested-omit",
        PartialDocument::from_yaml(base.to_string().as_bytes()).unwrap(),
    )
    .omit(["adapter:fixture.nested-guidance:/native/region"])
    .start(&capabilities)
    .unwrap();
    assert!(
        required_omit
            .resolve(&capabilities)
            .unwrap()
            .question("adapter:fixture.nested-guidance:/native/region")
            .expect("omitted required setting is still asked")
            .required()
    );
}

#[test]
fn root_fabric_alternatives_are_answered_through_the_journey() {
    let mut catalog = FabricCatalog::bundled();
    let mut adapter = catalog.adapters[0].clone();
    adapter.descriptor["adapter_id"] = json!("fixture-root-agent");
    adapter.descriptor["settings_schema"] = json!({
        "oneOf": [
            {"type":"object", "properties":{"token":{"type":"string"}}, "required":["token"], "additionalProperties":false},
            {"type":"object", "properties":{"port":{"type":"integer"}}, "required":["port"], "additionalProperties":false}
        ]
    });
    catalog.adapters = vec![adapter];
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut base: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    base["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("fixture-root-agent");
    base["spec"]["sandboxes"]["assistant"]["harness"]
        .as_object_mut()
        .unwrap()
        .remove("settings");
    let mut state = JourneyDefinition::new(
        "root-alternatives",
        PartialDocument::from_yaml(base.to_string().as_bytes()).unwrap(),
    )
    .start(&capabilities)
    .unwrap();

    let root = "adapter:fixture-root-agent:";
    let resolution = state.resolve(&capabilities).unwrap();
    let question = resolution.question(root).expect("root settings question");
    assert!(question.required());
    assert_eq!(question.reason(), JourneyQuestionReason::Missing);
    assert!(question.suggestion().is_none());
    assert!(
        state
            .answer(&capabilities, root, Some(json!({"port":"bad"})))
            .is_err()
    );
    state
        .answer(&capabilities, root, Some(json!({"port":443})))
        .unwrap();
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/harness/settings"),
        Some(&json!({"port":443}))
    );
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_some()
    );

    let supplied = PartialDocument::from_yaml(state.values().to_string().as_bytes()).unwrap();
    let review = JourneyDefinition::new("review-root", supplied)
        .ask([root])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    let question = review
        .question(root)
        .expect("supplied root is deliberately asked");
    assert_eq!(question.reason(), JourneyQuestionReason::ExplicitAsk);
    assert_eq!(question.suggestion(), Some(&json!({"port":443})));
}

#[test]
fn changed_adapter_schema_reopens_an_invalid_answer_without_rewriting_it() {
    let mut catalog = FabricCatalog::bundled();
    let mut adapter = catalog.adapters[0].clone();
    adapter.descriptor["adapter_id"] = json!("fixture-schema-agent");
    adapter.descriptor["settings_schema"] = json!({
        "type":"object", "properties":{"mode":{"type":"string","enum":["basic"]}}, "required":["mode"]
    });
    catalog.adapters = vec![adapter.clone()];
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut value: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    value["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("fixture-schema-agent");
    let base = PartialDocument::from_yaml(value.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("changed-descriptor", base)
        .start(&capabilities)
        .unwrap();
    let field = "adapter:fixture-schema-agent:/mode";
    state
        .answer(&capabilities, field, Some(json!("basic")))
        .unwrap();
    let before = state.values().clone();
    adapter.descriptor["settings_schema"] = json!({
        "type":"object", "properties":{"mode":{"type":"string","enum":["revised"],"default":"revised"}}, "required":["mode"]
    });
    catalog.adapters = vec![adapter];
    let changed = Capabilities::from_catalog(&catalog);
    let question = state
        .resolve(&changed)
        .unwrap()
        .question(field)
        .cloned()
        .unwrap();
    assert_eq!(question.reason(), JourneyQuestionReason::InvalidSupplied);
    assert_eq!(question.choices(), &[json!("revised")]);
    assert_eq!(state.values(), &before);
    state
        .answer(&changed, field, Some(json!("revised")))
        .unwrap();
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/harness/settings/mode"),
        Some(&json!("revised"))
    );
}

#[test]
fn conflicting_adapter_descriptors_do_not_select_a_schema_by_catalog_order() {
    let mut catalog = FabricCatalog::bundled();
    let mut first = catalog.adapters[0].clone();
    first.descriptor["adapter_id"] = json!("fixture-schema-agent");
    first.descriptor["settings_schema"] =
        json!({"type":"object","properties":{"a":{"type":"string"}}});
    let mut second = first.clone();
    second.descriptor["settings_schema"] =
        json!({"type":"object","properties":{"b":{"type":"boolean"}}});
    catalog.adapters = vec![first, second];
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut value: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    value["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("fixture-schema-agent");
    let base = PartialDocument::from_yaml(value.to_string().as_bytes()).unwrap();
    let state = JourneyDefinition::new("conflicting-descriptors", base)
        .start(&capabilities)
        .unwrap();
    let error = state.resolve(&capabilities).unwrap_err();
    assert!(
        error.to_string().contains("ambiguous setting schemas"),
        "{error}"
    );
}

#[test]
fn omitting_a_nested_optional_setting_does_not_create_its_parent_object() {
    let mut catalog = FabricCatalog::bundled();
    catalog.adapters.truncate(1);
    catalog.adapters[0].descriptor["adapter_id"] = json!("test.optional-settings");
    catalog.adapters[0].descriptor["settings_schema"] = json!({
        "type":"object", "properties":{"native":{"type":"object", "properties":{"enabled":{"type":"boolean"}}}}
    });
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut value: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    value["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("test.optional-settings");
    let base = PartialDocument::from_yaml(value.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("nested-optional", base)
        .start(&capabilities)
        .unwrap();
    let field = "adapter:test.optional-settings:/native";
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(field)
            .is_some()
    );
    state.answer(&capabilities, field, None).unwrap();
    assert!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/harness/settings/native")
            .is_none()
    );
}

#[test]
fn conditional_native_model_settings_survive_a_model_change_and_sdk_roundtrip() {
    let mut catalog = FabricCatalog::bundled();
    let mut adapter = catalog.adapters[0].clone();
    adapter.descriptor["adapter_id"] = json!("fixture.model-owner");
    adapter.descriptor["settings_schema"] = json!({"type":"object","properties":{}});
    adapter.descriptor["model_schema"] = json!({
        "type":"object","properties":{"settings":{"type":"object",
            "properties":{"variant":{"type":"string","enum":["quick","thorough"],"default":"quick"}},
            "required":["variant"],
            "if":{"properties":{"variant":{"const":"thorough"}},"required":["variant"]},
            "then":{"properties":{"budget":{"type":"integer","minimum":1}},"required":["budget"]}
        }}
    });
    catalog.adapters = vec![adapter];
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut value: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    value["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("fixture.model-owner");
    let base = PartialDocument::from_yaml(value.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("conditional-native", base)
        .ask([JourneyScope::NativeSettings])
        .ask([JourneyScope::RouteModels])
        .start(&capabilities)
        .unwrap();
    let variant = "model:/variant";
    let budget = "model:/budget";
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(variant)
            .is_some()
    );
    state
        .answer(&capabilities, variant, Some(json!("thorough")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(budget)
            .is_some()
    );
    assert!(state.answer(&capabilities, budget, Some(json!(0))).is_err());
    state.answer(&capabilities, budget, Some(json!(3))).unwrap();
    let model = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model";
    state
        .answer(&capabilities, model, Some(json!("different-model")))
        .unwrap();
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/settings"),
        Some(&json!({"variant":"thorough","budget":3}))
    );
    let document = state
        .resolve(&capabilities)
        .unwrap()
        .assessment()
        .document()
        .unwrap()
        .clone();
    let reopened =
        nemoclaw_sdk::config::Document::parse(document.yaml().unwrap().as_bytes()).unwrap();
    assert_eq!(reopened, document);
}

#[test]
fn sparse_journey_asks_existing_deployment_fields_and_checks_complete_sdk_edits() {
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!(
        "../../../examples/platforms/podman/vllm/remote/dgx-spark/remote-vllm.yaml"
    ))
    .unwrap();
    let mut state = JourneyDefinition::new("deployment", base)
        .ask([JourneyScope::DeploymentFields])
        .start(&capabilities)
        .unwrap();
    let path = "/spec/services/qwen/serving/contextTokens";
    let resolution = state.resolve(&capabilities).unwrap();
    assert!(resolution.question(path).is_some());
    let before = state.values().clone();
    assert!(state.answer(&capabilities, path, Some(json!(-1))).is_err());
    assert_eq!(state.values(), &before);
    state
        .answer(&capabilities, path, Some(json!(16384)))
        .unwrap();
    assert_eq!(state.values().pointer(path), Some(&json!(16384)));
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(path)
            .is_none()
    );
}

/// NOOA runs a workflow target, so onboarding offers the targets its image registers.
#[test]
fn a_nooa_journey_offers_the_workflow_targets_its_image_registers() {
    let capabilities = Capabilities::available();
    let mut partial: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("fixtures/minimum-inline.yaml")).unwrap();
    partial["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("nvidia.fabric.nooa");
    let state = JourneyDefinition::new(
        "nooa-target",
        PartialDocument::from_yaml(partial.to_string().as_bytes()).unwrap(),
    )
    .ask([JourneyScope::NativeSettings])
    .start(&capabilities)
    .unwrap();
    let resolved = state.resolve(&capabilities).unwrap();
    let question = resolved.question("workflow:/target_id").unwrap();
    let registered: Vec<serde_json::Value> = FabricCatalog::bundled()
        .targets
        .iter()
        .filter(|target| target["descriptor"]["adapter_id"] == "nvidia.fabric.nooa")
        .map(|target| target["descriptor"]["id"].clone())
        .collect();
    assert!(
        !registered.is_empty(),
        "the catalog registers no NOOA target"
    );
    assert_eq!(question.choices(), registered.as_slice());
}

#[test]
fn sparse_journey_uses_workflow_and_model_owner_schemas() {
    let mut catalog = FabricCatalog::bundled();
    let mut adapter = catalog.adapters[0].clone();
    adapter.descriptor["adapter_id"] = json!("fixture.native-owner");
    adapter.descriptor["settings_schema"] = json!({"type":"object","properties":{}});
    adapter.descriptor["config"]["schema"] = json!({"type":"object","required":["workflow"]});
    adapter.descriptor["model_schema"] = json!({"type":"object","properties":{"settings":{"type":"object","properties":{"variant":{"type":"string","enum":["quick","thorough"]}},"required":["variant"]}}});
    catalog.adapters = vec![adapter];
    catalog.targets = vec![json!({"descriptor":{
        "type":"workflow","id":"fixture.target","adapter_id":"fixture.native-owner",
        "spec":{"settings_schema":{"type":"object","properties":{"region":{"type":"string","enum":["west","east"]}},"required":["region"]}}
    },"provenance":[]})];
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut partial: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("fixtures/minimum-inline.yaml")).unwrap();
    partial["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("fixture.native-owner");
    let mut sparse = JourneyDefinition::new(
        "sparse-native",
        PartialDocument::from_yaml(partial.to_string().as_bytes()).unwrap(),
    )
    .ask([JourneyScope::NativeSettings])
    .start(&capabilities)
    .unwrap();
    let pending = sparse.resolve(&capabilities).unwrap();
    assert!(pending.assessment().document().is_none());
    assert!(pending.question("workflow:/target_id").is_some());
    sparse
        .answer(
            &capabilities,
            "workflow:/target_id",
            Some(json!("fixture.target")),
        )
        .unwrap();
    assert!(
        sparse
            .resolve(&capabilities)
            .unwrap()
            .question("workflow:/settings/region")
            .is_some()
    );
    sparse
        .answer(
            &capabilities,
            "workflow:/settings/region",
            Some(json!("west")),
        )
        .unwrap();
    assert_eq!(
        sparse
            .values()
            .pointer("/spec/sandboxes/assistant/agent/workflow/settings/region"),
        Some(&json!("west"))
    );
    let mut base: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    base["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("fixture.native-owner");
    let mut state = JourneyDefinition::new(
        "native",
        PartialDocument::from_yaml(base.to_string().as_bytes()).unwrap(),
    )
    .ask([JourneyScope::NativeSettings])
    .start(&capabilities)
    .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("workflow:/target_id")
            .is_some()
    );
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("model:/variant")
            .is_some()
    );
    state
        .answer(
            &capabilities,
            "workflow:/target_id",
            Some(json!("fixture.target")),
        )
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("workflow:/settings/region")
            .is_some()
    );
    state
        .answer(
            &capabilities,
            "workflow:/settings/region",
            Some(json!("west")),
        )
        .unwrap();
    state
        .answer(&capabilities, "model:/variant", Some(json!("quick")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_some()
    );
}

#[test]
fn exact_native_guidance_uses_active_fabric_fields_without_asking_the_whole_scope() {
    let mut catalog = FabricCatalog::bundled();
    let mut adapter = catalog.adapters[0].clone();
    adapter.descriptor["adapter_id"] = json!("fixture.exact-native");
    adapter.descriptor["settings_schema"] = json!({"type":"object","properties":{}});
    adapter.descriptor["config"]["schema"] = json!({"type":"object","required":["workflow"]});
    adapter.descriptor["model_schema"] = json!({"type":"object","properties":{"settings":{"type":"object","properties":{
        "variant":{"type":"string","enum":["quick","thorough"]},
        "temperature":{"type":"number"}
    }}}});
    catalog.adapters = vec![adapter];
    catalog.targets = vec![json!({"descriptor":{
        "type":"workflow","id":"fixture.target","adapter_id":"fixture.exact-native",
        "spec":{"settings_schema":{"type":"object","properties":{
            "region":{"type":"string","enum":["west","east"]}
        }}}
    },"provenance":[]})];
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut supplied: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    supplied["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("fixture.exact-native");
    let base = PartialDocument::from_yaml(supplied.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("exact-native", base.clone())
        .ask(["workflow:/target_id", "model:/variant"])
        .omit(["workflow:/settings/region"])
        .start(&capabilities)
        .unwrap();

    let first = state.resolve(&capabilities).unwrap();
    assert!(first.question("workflow:/target_id").is_some());
    assert!(first.question("model:/variant").is_some());
    assert!(first.question("model:/temperature").is_none());
    state
        .answer(
            &capabilities,
            "workflow:/target_id",
            Some(json!("fixture.target")),
        )
        .unwrap();
    let next = state.resolve(&capabilities).unwrap();
    assert!(next.question("workflow:/settings/region").is_none());
    assert!(next.omitted().contains(&"workflow:/settings/region".into()));
    state
        .answer(&capabilities, "model:/variant", Some(json!("quick")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("model:/variant")
            .is_none()
    );

    let mut with_supplied = supplied;
    with_supplied["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"][0]["overrides"]
        ["settings"] = json!({"variant":"quick"});
    let supplied_model = PartialDocument::from_yaml(with_supplied.to_string().as_bytes()).unwrap();
    let kept = JourneyDefinition::new("supplied-model", supplied_model)
        .omit(["model:/variant"])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    assert!(kept.question("model:/variant").is_none());
    assert_eq!(kept.kept(), [("model:/variant".to_owned(), json!("quick"))]);

    let mut required_catalog = catalog;
    required_catalog.targets[0]["descriptor"]["spec"]["settings_schema"]["required"] =
        json!(["region"]);
    let required_capabilities = Capabilities::from_catalog(&required_catalog);
    let mut required_omission = JourneyDefinition::new("required-region", base.clone())
        .ask(["workflow:/target_id"])
        .omit(["workflow:/settings/region"])
        .start(&required_capabilities)
        .unwrap();
    required_omission
        .answer(
            &required_capabilities,
            "workflow:/target_id",
            Some(json!("fixture.target")),
        )
        .unwrap();
    assert!(
        required_omission
            .resolve(&required_capabilities)
            .unwrap()
            .question("workflow:/settings/region")
            .expect("omitted required native setting is still asked")
            .required()
    );
    let unreachable = JourneyDefinition::new("future-native-field", base)
        .ask(["model:/future_setting"])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    assert!(unreachable.question("model:/future_setting").is_none());
    assert!(
        unreachable
            .warnings()
            .iter()
            .any(|warning| warning.contains("model:/future_setting")),
        "warnings={:?}",
        unreachable.warnings()
    );
}

/// An OpenClaw configuration whose native settings break the adapter's schema:
/// startup timeouts must be positive.
fn invalid_openclaw_settings() -> PartialDocument {
    let mut value: serde_json::Value =
        serde_saphyr::from_str(include_str!("../../../examples/onboarding/openclaw.yaml")).unwrap();
    value["spec"]["sandboxes"]["assistant"]["harness"]["settings"]["startup_timeout_seconds"] =
        json!(0);
    PartialDocument::from_yaml(value.to_string().as_bytes()).unwrap()
}

#[test]
fn invalid_complete_native_settings_cannot_reach_review() {
    let capabilities = Capabilities::available();
    let result = JourneyDefinition::new("native-validation", invalid_openclaw_settings())
        .ask([JourneyScope::NativeSettings])
        .omit([
            "adapter:nvidia.fabric.openclaw:/agent_id",
            "adapter:nvidia.fabric.openclaw:/channel_config",
            "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/interfaces",
            "adapter:nvidia.fabric.openclaw:/openclaw_command",
            "adapter:nvidia.fabric.openclaw:/port_range",
            "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
            "adapter:nvidia.fabric.openclaw:/shutdown_timeout_seconds",
        ])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    assert!(
        !result.unverified().is_empty()
            || result
                .question("adapter:nvidia.fabric.openclaw:/startup_timeout_seconds")
                .is_some(),
        "invalid native settings must be reported"
    );
    assert!(result.materialized_document().is_none());
}

#[test]
fn invalid_native_settings_block_review_without_native_prompt_guidance() {
    let capabilities = Capabilities::available();
    let resolution = JourneyDefinition::new("express-invalid-native", invalid_openclaw_settings())
        .omit([
            "adapter:nvidia.fabric.openclaw:/agent_id",
            "adapter:nvidia.fabric.openclaw:/channel_config",
            "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/interfaces",
            "adapter:nvidia.fabric.openclaw:/openclaw_command",
            "adapter:nvidia.fabric.openclaw:/port_range",
            "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
            "adapter:nvidia.fabric.openclaw:/shutdown_timeout_seconds",
        ])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();

    assert!(resolution.assessment().document().is_some());
    assert!(resolution.materialized_document().is_none());
    assert!(
        resolution
            .question("adapter:nvidia.fabric.openclaw:/startup_timeout_seconds")
            .is_some()
            || !resolution.unverified().is_empty(),
        "invalid native settings must remain visible without prompt guidance"
    );
}

#[test]
fn discovered_models_narrow_a_vendor_menu_without_restricting_custom_answers() {
    use nemoclaw_authoring::inference_request_for_document;
    use nemoclaw_sdk::{
        discovery::{DiscoveryObservation, DiscoveryQuery, ObservationStatus},
        inference_discovery::{AuthenticationStatus, EndpointObservation},
    };
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let mut state = JourneyDefinition::new("discovered", base)
        .ask([JourneyScope::RouteModels])
        .start(&capabilities)
        .unwrap();
    let document = state
        .resolve(&capabilities)
        .unwrap()
        .assessment()
        .document()
        .unwrap()
        .clone();
    let request = inference_request_for_document(&document, state.current_route())
        .unwrap()
        .unwrap();
    let catalog = |status| {
        DiscoveryObservation::Inference(EndpointObservation {
            status,
            reason: None,
            source: "fixture".into(),
            reachable: Some(true),
            authentication: AuthenticationStatus::Accepted,
            models: vec![
                "nvidia/nemotron-3-ultra-550b-a55b".into(),
                "vendor/discovered-model".into(),
            ],
            api_verified: false,
        })
    };
    let observations = DiscoveryObservations::new().with(
        DiscoveryQuery::Inference(request.clone()),
        catalog(ObservationStatus::Available),
    );
    let model = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model";
    let discovered = state
        .resolve_with_observations(&capabilities, &observations)
        .unwrap();
    let question = discovered.question(model).unwrap();
    // The example's NVIDIA endpoint is a vendor with recommendations: only
    // those the endpoint lists are offered, never the rest of its catalog.
    assert_eq!(
        question.choices(),
        [json!("nvidia/nemotron-3-ultra-550b-a55b")]
    );
    assert!(question.allows_custom_answer());
    assert_eq!(question.kind(), JourneyQuestionKind::InferenceModel);
    let preset = JourneyDefinition::new(
        "preset",
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap(),
    )
    .ask(["inference:preset"])
    .start(&capabilities)
    .unwrap()
    .resolve(&capabilities)
    .unwrap();
    assert!(
        !preset
            .question("inference:preset")
            .unwrap()
            .allows_custom_answer()
    );
    // A catalog read for another endpoint does not describe this route.
    let offline = state
        .resolve(&capabilities)
        .unwrap()
        .question(model)
        .unwrap()
        .choices()
        .to_vec();
    let mut other = request.clone();
    other.endpoint = "https://other.example/v1".into();
    let stale = DiscoveryObservations::new().with(
        DiscoveryQuery::Inference(other),
        catalog(ObservationStatus::Available),
    );
    assert_eq!(
        state
            .resolve_with_observations(&capabilities, &stale)
            .unwrap()
            .question(model)
            .unwrap()
            .choices(),
        offline
    );
    let unknown = DiscoveryObservations::new().with(
        DiscoveryQuery::Inference(request),
        catalog(ObservationStatus::Unknown),
    );
    assert_eq!(
        state
            .resolve_with_observations(&capabilities, &unknown)
            .unwrap()
            .question(model)
            .unwrap()
            .choices(),
        offline
    );
    state
        .answer(&capabilities, model, Some(json!("private/custom")))
        .unwrap();
    assert_eq!(
        state.values().pointer(model),
        Some(&json!("private/custom"))
    );
}

#[test]
fn target_question_offers_the_sdk_schema_targets_in_order() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let state = JourneyDefinition::new("target", base)
        .ask(["/spec/gateway/target"])
        .start(&capabilities)
        .unwrap();
    let question = state
        .resolve(&capabilities)
        .unwrap()
        .question("/spec/gateway/target")
        .unwrap()
        .clone();
    assert_eq!(
        question.choices(),
        [
            json!("docker"),
            json!("podman"),
            json!("kubernetes"),
            json!("openshift")
        ]
    );
    // The template's `target: {docker: {}}` is answered by its key.
    assert_eq!(question.suggestion(), Some(&json!("docker")));
}

#[test]
fn an_external_gateway_offers_the_same_targets() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/agents/fabric-pi.yaml"))
            .unwrap();
    let mut state = JourneyDefinition::new("target", base)
        .ask(["/spec/gateway/target"])
        .start(&capabilities)
        .unwrap();
    let question = state
        .resolve(&capabilities)
        .unwrap()
        .question("/spec/gateway/target")
        .unwrap()
        .clone();
    assert_eq!(
        question.choices(),
        [
            json!("docker"),
            json!("podman"),
            json!("kubernetes"),
            json!("openshift")
        ]
    );
    assert_eq!(question.suggestion(), Some(&json!("docker")));
    state
        .answer(
            &capabilities,
            "/spec/gateway/target",
            Some(json!("openshift")),
        )
        .unwrap();
    assert_eq!(
        state.values().pointer("/spec/gateway/target"),
        Some(&json!({"openshift": {}}))
    );
}

#[test]
fn choosing_the_same_target_keeps_its_settings_and_another_drops_them() {
    let capabilities = Capabilities::available();
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["spec"]["gateway"]["target"] =
        json!({"docker": {"port": 17699, "networkCIDR": "172.30.77.0/24"}});
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("target", base)
        .ask(["/spec/gateway/target"])
        .start(&capabilities)
        .unwrap();
    let target = "/spec/gateway/target";
    state
        .answer(&capabilities, target, Some(json!("docker")))
        .unwrap();
    assert_eq!(
        state.values().pointer(target),
        Some(&json!({"docker": {"port": 17699, "networkCIDR": "172.30.77.0/24"}}))
    );
    // Revisiting the answered question offers the same choices.
    state
        .answer(&capabilities, target, Some(json!("kubernetes")))
        .unwrap();
    assert_eq!(
        state.values().pointer(target),
        Some(&json!({"kubernetes": {}}))
    );
    // The cluster's required settings are asked next.
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("/spec/gateway/target/kubernetes/namespace")
            .is_some()
    );
    state
        .answer(&capabilities, target, Some(json!("docker")))
        .unwrap();
    assert_eq!(state.values().pointer(target), Some(&json!({"docker": {}})));
}

#[test]
fn choosing_podman_updates_the_matching_managed_gateway_default() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let mut state = JourneyDefinition::new("target", base)
        .ask(["/spec/gateway/target"])
        .start(&capabilities)
        .unwrap();
    let podman = "unix:///run/user/501/podman/podman.sock";
    crate::support::found_local_engines(
        &mut state,
        &[(podman, nemoclaw_sdk::config::ComputeDriver::Podman)],
    );
    state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("podman")))
        .unwrap();
    assert_eq!(
        state.values().pointer("/spec/gateway/target"),
        Some(&json!({"podman": {"engine": podman}}))
    );
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .assessment()
            .document()
            .is_some()
    );
}

#[test]
fn a_runtime_no_local_engine_answered_for_gets_no_guessed_engine() {
    use nemoclaw_sdk::config::ComputeDriver;
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let mut state = JourneyDefinition::new("target", base)
        .ask(["/spec/gateway/target"])
        .start(&capabilities)
        .unwrap();
    let docker = "unix:///home/me/.colima/docker.sock";
    crate::support::found_local_engines(&mut state, &[(docker, ComputeDriver::Docker)]);
    let target = "/spec/gateway/target";
    state
        .answer(&capabilities, target, Some(json!("docker")))
        .unwrap();
    assert_eq!(
        state.values().pointer("/spec/gateway/target/docker/engine"),
        Some(&json!(docker))
    );
    // Only Docker answered: Podman gets no engine, not Docker's.
    state
        .answer(&capabilities, target, Some(json!("podman")))
        .unwrap();
    assert_eq!(state.values().pointer(target), Some(&json!({"podman": {}})));
}

/// A journey whose machine was asked about its engines and answered only for Docker.
fn docker_only_journey(
    capabilities: &Capabilities,
    ask: &[&str],
) -> (nemoclaw_authoring::JourneyState, DiscoveryObservations) {
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let mut state = JourneyDefinition::new("target", base)
        .ask(ask.iter().copied())
        .start(capabilities)
        .unwrap();
    let observations = crate::support::found_local_engines(
        &mut state,
        &[(
            "unix:///home/me/.colima/docker.sock",
            nemoclaw_sdk::config::ComputeDriver::Docker,
        )],
    );
    (state, observations)
}

fn first_target_reason(
    state: &nemoclaw_authoring::JourneyState,
    capabilities: &Capabilities,
    observations: &DiscoveryObservations,
) -> Option<String> {
    state
        .resolve_with_observations(capabilities, observations)
        .unwrap()
        .target_assessment()
        .and_then(|assessment| assessment.reasons.first().cloned())
}

#[test]
fn a_runtime_no_local_engine_answered_for_is_reported_first() {
    let capabilities = Capabilities::available();
    let (mut state, observations) = docker_only_journey(&capabilities, &["/spec/gateway/target"]);
    state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("podman")))
        .unwrap();
    assert_eq!(
        first_target_reason(&state, &capabilities, &observations).as_deref(),
        Some(NO_ENGINE_REASON)
    );
}

/// Answer `id` with whatever the journey suggests, as pressing Enter does.
fn accept_suggestion(
    state: &mut nemoclaw_authoring::JourneyState,
    capabilities: &Capabilities,
    observations: &DiscoveryObservations,
    id: &str,
) -> Result<(), nemoclaw_authoring::Diagnostics> {
    let suggestion = state
        .resolve_with_observations(capabilities, observations)
        .unwrap()
        .question(id)
        .unwrap()
        .suggestion()
        .cloned();
    state.answer(capabilities, id, suggestion)
}

#[test]
fn accepting_suggestions_never_points_a_runtime_without_a_local_engine_at_dockers_socket() {
    let capabilities = Capabilities::available();
    let engine = "/spec/gateway/target/podman/engine";
    let (mut state, observations) =
        docker_only_journey(&capabilities, &["/spec/gateway/target", engine]);
    state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("podman")))
        .unwrap();
    // Podman requires its socket, and nothing is suggested for it.
    assert!(accept_suggestion(&mut state, &capabilities, &observations, engine).is_err());
    assert_eq!(state.values().pointer(engine), None);
    assert_eq!(
        first_target_reason(&state, &capabilities, &observations).as_deref(),
        Some(NO_ENGINE_REASON)
    );
}

#[test]
fn a_machine_that_was_never_asked_keeps_the_default_engine_suggestion() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let engine = "/spec/gateway/target/docker/engine";
    let state = JourneyDefinition::new("target", base)
        .ask([engine])
        .start(&capabilities)
        .unwrap();
    assert_eq!(
        state
            .resolve_with_observations(&capabilities, &DiscoveryObservations::new())
            .unwrap()
            .question(engine)
            .unwrap()
            .suggestion(),
        Some(&json!("unix:///var/run/docker.sock"))
    );
}

#[test]
fn an_explicit_gateway_engine_is_not_reported_as_missing() {
    let capabilities = Capabilities::available();
    let engine = "/spec/gateway/target/podman/engine";
    let (mut state, observations) =
        docker_only_journey(&capabilities, &["/spec/gateway/target", engine]);
    state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("podman")))
        .unwrap();
    state
        .answer(
            &capabilities,
            engine,
            Some(json!("unix:///srv/podman.sock")),
        )
        .unwrap();
    assert!(
        first_target_reason(&state, &capabilities, &observations)
            .is_some_and(|reason| !reason.starts_with("No podman engine"))
    );
}

/// A journey that is ready to delegate, and the current facts that let it.
/// Each fact is a field so a test can break exactly one before observing.
struct DelegationFacts {
    state: nemoclaw_authoring::JourneyState,
    document: nemoclaw_sdk::config::Document,
    engine: Option<nemoclaw_sdk::discovery::EngineObservation>,
    image: Option<nemoclaw_sdk::discovery::FabricObservation>,
    endpoint: Option<nemoclaw_sdk::inference_discovery::EndpointObservation>,
    credentials: Vec<nemoclaw_sdk::inference_discovery::CredentialObservation>,
}

impl DelegationFacts {
    fn query(&self) -> nemoclaw_sdk::discovery::DiscoveryQuery {
        nemoclaw_sdk::discovery::DiscoveryQuery::Inference(
            nemoclaw_authoring::inference_request_for_document(
                &self.document,
                self.state.current_route(),
            )
            .unwrap()
            .unwrap(),
        )
    }

    fn observations(&self) -> DiscoveryObservations {
        use nemoclaw_sdk::discovery::{CredentialRequest, DiscoveryObservation, DiscoveryQuery};
        let mut observations = crate::support::target_observations(
            &self.document,
            self.engine.clone(),
            self.image.clone(),
        );
        if let Some(endpoint) = &self.endpoint {
            observations.record(
                self.query(),
                DiscoveryObservation::Inference(endpoint.clone()),
            );
        }
        for credential in &self.credentials {
            observations.record(
                DiscoveryQuery::Credential(CredentialRequest {
                    reference: credential.reference.clone(),
                }),
                DiscoveryObservation::Credential(credential.clone()),
            );
        }
        observations
    }

    /// The refusal text, or "delegated" when nothing stopped it.
    fn delegation_refusal(&self, capabilities: &Capabilities) -> String {
        match self
            .state
            .delegate_remaining(capabilities, &self.observations())
        {
            Ok(_) => "delegated".into(),
            Err(refusal) => refusal.to_string(),
        }
    }
}

fn delegation_facts(capabilities: &Capabilities) -> DelegationFacts {
    use nemoclaw_sdk::{
        discovery::ObservationStatus,
        inference_discovery::{AuthenticationStatus, CredentialObservation, EndpointObservation},
    };
    // Delegation refuses the starter file's placeholder digest, so the
    // template names a stand-in image instead.
    let template = include_str!("../../../examples/onboarding/openclaw.yaml").replace(
        &format!("@sha256:{}", "0".repeat(64)),
        &format!("@sha256:{}", "1".repeat(64)),
    );
    let base = PartialDocument::from_yaml(template.as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("delegate", base)
        .ask([
            "/spec/sandboxes/assistant/harness/kind",
            "/metadata/name",
            "inference:preset",
        ])
        .ask([JourneyScope::RouteModels])
        .ask([JourneyScope::InferenceApi])
        .ask([JourneyScope::ActiveAdapterSettings])
        .ask([JourneyScope::NativeSettings])
        .ask([JourneyScope::DeploymentFields])
        .start(capabilities)
        .unwrap();
    state
        .answer(
            capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.openclaw")),
        )
        .unwrap();
    let document = state
        .resolve(capabilities)
        .unwrap()
        .assessment()
        .document()
        .unwrap()
        .clone();
    let model = document.spec.sandboxes["assistant"]
        .agent
        .inference
        .as_ref()
        .unwrap()
        .routes[0]
        .overrides
        .model
        .clone();
    let credentials = document
        .credential_names()
        .into_iter()
        .map(|reference| CredentialObservation {
            reference: reference.into(),
            status: ObservationStatus::Available,
            reason: None,
        })
        .collect();
    DelegationFacts {
        engine: Some(crate::support::available_engine()),
        image: Some(crate::support::installed_image(&document)),
        endpoint: Some(EndpointObservation {
            status: ObservationStatus::Available,
            reason: None,
            source: "fixture".into(),
            reachable: Some(true),
            authentication: AuthenticationStatus::Accepted,
            models: vec![model],
            api_verified: false,
        }),
        credentials,
        state,
        document,
    }
}

#[test]
fn sparse_journey_delegation_requires_current_target_observations() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let mut state = JourneyDefinition::new("delegate", base)
        .ask(["/spec/sandboxes/assistant/harness/kind", "/metadata/name"])
        .start(&capabilities)
        .unwrap();
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.openclaw")),
        )
        .unwrap();
    let refusal = state
        .delegate_remaining(&capabilities, &DiscoveryObservations::new())
        .unwrap_err();
    assert_eq!(
        refusal.to_string(),
        "delegation: Target engine and image compatibility is not verified."
    );
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("/metadata/name")
            .is_some()
    );
}

#[test]
fn sparse_journey_delegates_suggestions_with_compatible_current_observations() {
    let capabilities = Capabilities::available();
    let facts = delegation_facts(&capabilities);
    let delegated = facts
        .state
        .delegate_remaining(&capabilities, &facts.observations())
        .unwrap();
    assert!(
        delegated
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_some()
    );
    assert_eq!(
        delegated.values().pointer("/metadata/name"),
        facts.state.values().pointer("/metadata/name")
    );
}

#[test]
fn delegation_accepts_a_gemini_model_listed_with_its_prefix() {
    let capabilities = Capabilities::available();
    let mut facts = delegation_facts(&capabilities);
    facts
        .state
        .answer(&capabilities, "inference:preset", Some(json!("gemini")))
        .unwrap();
    facts.document = facts
        .state
        .resolve(&capabilities)
        .unwrap()
        .assessment()
        .document()
        .unwrap()
        .clone();
    facts.endpoint.as_mut().unwrap().models = vec!["models/gemini-3.6-flash".into()];
    assert_eq!(facts.delegation_refusal(&capabilities), "delegated");
}

#[test]
fn delegation_is_refused_with_the_diagnostic_of_the_one_fact_that_fails() {
    use nemoclaw_sdk::inference_discovery::{AuthenticationStatus, EndpointObservation};
    let capabilities = Capabilities::available();
    // (row name, the one fact to break, the refusal it must produce)
    type Row = (&'static str, fn(&mut DelegationFacts), &'static str);
    let rows: [Row; 7] = [
        (
            "engine unavailable",
            |facts| facts.engine = Some(crate::support::rejecting_engine()),
            "Target engine and image compatibility is not verified.",
        ),
        (
            "engine not observed",
            |facts| facts.engine = None,
            "Target engine and image compatibility is not verified.",
        ),
        (
            "endpoint missing",
            |facts| facts.endpoint = None,
            "Model discovery is missing or stale.",
        ),
        (
            "endpoint unknown",
            |facts| facts.endpoint = Some(EndpointObservation::unknown("timed out")),
            "The model catalog could not be verified.",
        ),
        (
            "endpoint unreachable",
            |facts| facts.endpoint.as_mut().unwrap().reachable = Some(false),
            "The model catalog could not be verified.",
        ),
        (
            "endpoint authentication denied",
            |facts| facts.endpoint.as_mut().unwrap().authentication = AuthenticationStatus::Denied,
            "The model catalog could not be verified.",
        ),
        (
            "model not advertised",
            |facts| facts.endpoint.as_mut().unwrap().models = vec!["another-model".into()],
            "The selected model was not advertised by the endpoint.",
        ),
    ];
    for (name, break_fact, message) in rows {
        let mut facts = delegation_facts(&capabilities);
        assert!(
            !facts.credentials.is_empty(),
            "{name}: no credential to break"
        );
        break_fact(&mut facts);
        assert_eq!(
            facts.delegation_refusal(&capabilities),
            format!("delegation: {message}"),
            "{name}"
        );
    }
}

#[test]
fn delegation_accepts_when_a_credential_was_never_observed() {
    let capabilities = Capabilities::available();
    let mut facts = delegation_facts(&capabilities);
    facts.credentials.clear();
    assert_eq!(facts.delegation_refusal(&capabilities), "delegated");
}

#[test]
fn credential_availability_neither_blocks_delegation_nor_becomes_a_note() {
    use nemoclaw_sdk::discovery::ObservationStatus;
    let capabilities = Capabilities::available();
    for status in [
        ObservationStatus::Available,
        ObservationStatus::Unavailable,
        ObservationStatus::Unknown,
    ] {
        let mut facts = delegation_facts(&capabilities);
        facts.credentials[0].status = status;
        facts.credentials[0].reason = Some("PRIVATE_SENTINEL".into());
        assert_eq!(facts.delegation_refusal(&capabilities), "delegated");
        let resolution = facts
            .state
            .resolve_with_observations(&capabilities, &facts.observations())
            .unwrap();
        let reference = &facts.credentials[0].reference;
        let notes = [resolution.information(), resolution.warnings()].concat();
        let notes = notes.join(" ");
        assert!(!notes.contains(reference), "{notes}");
        assert!(!notes.contains("PRIVATE_SENTINEL"), "{notes}");
    }
}

#[test]
fn a_credential_never_checked_says_nothing_about_its_availability() {
    let capabilities = Capabilities::available();
    let mut facts = delegation_facts(&capabilities);
    facts.credentials.clear();
    let resolution = facts
        .state
        .resolve_with_observations(&capabilities, &facts.observations())
        .unwrap();
    assert!(resolution.information().is_empty());
}

#[test]
fn missing_catalog_key_keeps_curated_suggestions_without_allowing_delegation() {
    use nemoclaw_sdk::{discovery::ObservationStatus, inference_discovery::AuthenticationStatus};
    let capabilities = Capabilities::available();
    let mut facts = delegation_facts(&capabilities);
    for _ in 0..64 {
        let resolution = facts.state.resolve(&capabilities).unwrap();
        let question = resolution.next_question().unwrap();
        if question.kind() == nemoclaw_authoring::JourneyQuestionKind::InferenceModel {
            break;
        }
        facts
            .state
            .answer(&capabilities, question.id(), question.suggestion().cloned())
            .unwrap();
    }
    let endpoint = facts.endpoint.as_mut().unwrap();
    endpoint.status = ObservationStatus::Unavailable;
    endpoint.authentication = AuthenticationStatus::Required;
    endpoint.models.clear();
    facts.credentials[0].status = ObservationStatus::Unavailable;
    let resolution = facts
        .state
        .resolve_with_observations(&capabilities, &facts.observations())
        .unwrap();
    let note = resolution.information().join(" ");
    assert!(note.contains("Model catalog needs credential"), "{note}");
    let model = resolution
        .questions()
        .iter()
        .find(|q| q.kind() == nemoclaw_authoring::JourneyQuestionKind::InferenceModel)
        .unwrap();
    assert!(
        model
            .choices()
            .contains(&json!("nvidia/nemotron-3.5-super-vl-120b-a12b"))
    );
    assert!(model.suggestion().is_some());
    // Without the catalog, bulk acceptance cannot establish model compatibility.
    // The frontend can keep this separate from actual compatibility errors.
    let diagnostics = facts
        .state
        .delegate_remaining(&capabilities, &facts.observations())
        .unwrap_err();
    assert_eq!(
        diagnostics.items()[0].field(),
        "inference:catalog:credential"
    );
    assert!(!diagnostics.to_string().contains("could not be verified"));
    facts.engine = Some(crate::support::rejecting_engine());
    assert_eq!(
        facts.delegation_refusal(&capabilities),
        "delegation: Target engine and image compatibility is not verified."
    );
}

#[test]
fn delegation_is_refused_for_a_route_backed_by_a_managed_service() {
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!(
        "../../../examples/platforms/docker/ollama/dgx-spark/managed-ollama.yaml"
    ))
    .unwrap();
    let mut state = JourneyDefinition::new("delegate", base)
        .ask(["/spec/sandboxes/assistant/harness/kind"])
        .start(&capabilities)
        .unwrap();
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.openclaw")),
        )
        .unwrap();
    let document = state
        .resolve(&capabilities)
        .unwrap()
        .assessment()
        .document()
        .unwrap()
        .clone();
    let observations = crate::support::target_observations(
        &document,
        Some(crate::support::available_engine()),
        Some(crate::support::installed_image(&document)),
    );
    let refusal = state
        .delegate_remaining(&capabilities, &observations)
        .unwrap_err();
    assert_eq!(
        refusal.to_string(),
        "delegation: A model the deployment serves itself has no catalog to confirm \
         defaults against, so answer the remaining questions."
    );
}

#[test]
fn delegation_is_refused_before_a_harness_is_accepted() {
    let capabilities = Capabilities::available();
    let facts = delegation_facts(&capabilities);
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let state = JourneyDefinition::new("delegate", base)
        .ask(["/spec/sandboxes/assistant/harness/kind"])
        .start(&capabilities)
        .unwrap();
    let refusal = state
        .delegate_remaining(&capabilities, &facts.observations())
        .unwrap_err();
    assert_eq!(
        refusal.to_string(),
        "delegation: Choose a harness before delegating settings."
    );
}

#[test]
fn sparse_journey_visits_each_route_and_keeps_its_model_answers_separate() {
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!(
        "../../../examples/platforms/docker/vllm/dgx-spark/local-and-hosted.yaml"
    ))
    .unwrap();
    let mut state = JourneyDefinition::new("routes", base)
        .ask([JourneyScope::RouteModels])
        .omit([
            "adapter:nvidia.fabric.openclaw:/agent_id",
            "adapter:nvidia.fabric.openclaw:/channel_config",
            "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/interfaces",
            "adapter:nvidia.fabric.openclaw:/openclaw_command",
            "adapter:nvidia.fabric.openclaw:/port_range",
            "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
            "adapter:nvidia.fabric.openclaw:/shutdown_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/agents",
            "adapter:nvidia.fabric.openclaw:/plugins",
            "adapter:nvidia.fabric.openclaw:/tools",
        ])
        .start(&capabilities)
        .unwrap();
    let route = "route:selection";
    let hosted_model = "/spec/sandboxes/assistant/agent/inference/routes/1/overrides/model";
    let local_model = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model";
    let first = state.resolve(&capabilities).unwrap();
    assert_eq!(
        first.question(route).unwrap().choices(),
        &[json!("local"), json!("hosted")]
    );
    assert!(first.question(hosted_model).is_none());
    state
        .answer(&capabilities, route, Some(json!("hosted")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(hosted_model)
            .is_some()
    );
    state
        .answer(
            &capabilities,
            hosted_model,
            Some(json!("replacement-model")),
        )
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(route)
            .is_some()
    );
    state
        .answer(&capabilities, route, Some(json!("local")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(local_model)
            .is_some()
    );
    state
        .answer(
            &capabilities,
            local_model,
            Some(json!("nvidia/Qwen3.8-27B-NVFP4")),
        )
        .unwrap();
    let resolved = state.resolve(&capabilities).unwrap();
    assert!(resolved.question(route).is_none());
    assert_eq!(
        state.values().pointer(hosted_model),
        Some(&json!("replacement-model"))
    );
    assert!(resolved.materialized_document().is_some());
}

#[test]
fn referenced_inference_routes_are_selected_and_edited_through_the_same_journey() {
    let capabilities = Capabilities::available();
    let mut document = nemoclaw_sdk::config::Document::parse(
        &include_bytes!("../../../examples/features/multiple-providers.yaml")[..],
    )
    .unwrap();
    document
        .spec
        .sandboxes
        .retain(|name, _| name == "researcher");
    let base =
        PartialDocument::from_yaml(serde_json::to_vec(&document).unwrap().as_slice()).unwrap();
    let mut state = JourneyDefinition::new("referenced-routes", base)
        .ask([JourneyScope::RouteModels])
        .start(&capabilities)
        .unwrap();
    let path = "/spec/inferences/smart-and-fast/routes/1/overrides/model";
    let original = state.values().clone();
    assert_eq!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("route:selection")
            .unwrap()
            .choices(),
        &[json!("smart"), json!("fast")]
    );
    state
        .answer(&capabilities, "route:selection", Some(json!("fast")))
        .unwrap();
    assert_eq!(state.current_route(), Some("fast"));
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(path)
            .is_some()
    );
    state
        .answer(&capabilities, path, Some(json!("new-local-model")))
        .unwrap();
    assert_eq!(
        state.values().pointer(path),
        Some(&json!("new-local-model"))
    );
    assert_eq!(
        state
            .values()
            .pointer("/spec/inferences/smart-and-fast/routes/0"),
        original.pointer("/spec/inferences/smart-and-fast/routes/0")
    );
    let before_invalid = state.values().clone();
    assert!(
        state
            .answer(&capabilities, "route:selection", Some(json!("absent")))
            .is_err()
    );
    assert_eq!(state.values(), &before_invalid);
    document
        .spec
        .inferences
        .get_mut("smart-and-fast")
        .unwrap()
        .routes[1]
        .overrides
        .model = "new-local-model".into();
    assert_eq!(
        state
            .resolve(&capabilities)
            .unwrap()
            .assessment()
            .document()
            .unwrap(),
        &document
    );
}

#[test]
fn referenced_harness_settings_are_owned_by_the_referenced_definition() {
    let capabilities = Capabilities::available();
    let mut document = nemoclaw_sdk::config::Document::parse(
        &include_bytes!("../../../examples/features/multiple-models.yaml")[..],
    )
    .unwrap();
    document
        .spec
        .sandboxes
        .retain(|name, _| name == "researcher");
    let base =
        PartialDocument::from_yaml(serde_json::to_vec(&document).unwrap().as_slice()).unwrap();
    let mut state = JourneyDefinition::new("referenced-harness", base)
        .ask([JourneyScope::ActiveAdapterSettings])
        .start(&capabilities)
        .unwrap();
    let field = "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds";
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(field)
            .is_some()
    );
    state.answer(&capabilities, field, Some(json!(61))).unwrap();
    assert_eq!(
        state
            .values()
            .pointer("/spec/harnesses/assistant/settings/startup_timeout_seconds"),
        Some(&json!(61))
    );
    assert!(
        state
            .values()
            .pointer("/spec/sandboxes/researcher/harness")
            .is_none()
    );
}

#[test]
fn revisiting_a_referenced_harness_choice_does_not_create_an_inline_harness() {
    let capabilities = Capabilities::available();
    let mut document = nemoclaw_sdk::config::Document::parse(
        &include_bytes!("../../../examples/features/multiple-models.yaml")[..],
    )
    .unwrap();
    document
        .spec
        .sandboxes
        .retain(|name, _| name == "researcher");
    let base =
        PartialDocument::from_yaml(serde_json::to_vec(&document).unwrap().as_slice()).unwrap();
    let mut state = JourneyDefinition::new("referenced-harness-choice", base)
        .ask(["/spec/sandboxes/researcher/harness/kind"])
        .start(&capabilities)
        .unwrap();
    let field = "/spec/sandboxes/researcher/harness/kind";
    state
        .answer(&capabilities, field, Some(json!("nvidia.fabric.openclaw")))
        .unwrap();
    state
        .answer(&capabilities, field, Some(json!("nvidia.fabric.hermes")))
        .unwrap();
    assert_eq!(
        state.values().pointer("/spec/harnesses/assistant/kind"),
        Some(&json!("nvidia.fabric.hermes"))
    );
    assert!(
        state
            .values()
            .pointer("/spec/sandboxes/researcher/harness")
            .is_none()
    );
}

#[test]
fn referenced_model_settings_are_written_to_the_selected_route() {
    let capabilities = Capabilities::available();
    let mut document = nemoclaw_sdk::config::Document::parse(
        &include_bytes!("../../../examples/features/multiple-models.yaml")[..],
    )
    .unwrap();
    document
        .spec
        .sandboxes
        .retain(|name, _| name == "researcher");
    // nooa is a bundled adapter whose models take native settings.
    let mut document = serde_json::to_value(&document).unwrap();
    document["spec"]["harnesses"]["assistant"]["kind"] = json!("nvidia.fabric.nooa");
    let base = PartialDocument::from_yaml(document.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("referenced-model", base)
        .ask([JourneyScope::RouteModels])
        .ask([JourneyScope::NativeSettings])
        .start(&capabilities)
        .unwrap();
    state
        .answer(&capabilities, "route:selection", Some(json!("fast")))
        .unwrap();
    let field = "model:/client_type";
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(field)
            .is_some()
    );
    state
        .answer(&capabilities, field, Some(json!("responses")))
        .unwrap();
    assert_eq!(
        state
            .values()
            .pointer("/spec/inferences/smart-and-fast/routes/1/overrides/settings/client_type"),
        Some(&json!("responses"))
    );
    assert!(
        state
            .values()
            .pointer("/spec/sandboxes/researcher/agent/inference")
            .is_none()
    );
}

#[test]
fn workflow_answers_belong_to_the_agent_when_the_harness_is_referenced() {
    let mut catalog = FabricCatalog::bundled();
    let mut adapter = catalog.adapters[0].clone();
    adapter.descriptor["adapter_id"] = json!("fixture.workflow-owner");
    adapter.descriptor["settings_schema"] = json!({"type":"object","properties":{}});
    adapter.descriptor["config"]["schema"] = json!({"type":"object","required":["workflow"]});
    catalog.adapters = vec![adapter];
    catalog.targets = vec![json!({"descriptor":{
        "type":"workflow","id":"fixture.target","adapter_id":"fixture.workflow-owner",
        "spec":{"settings_schema":{"type":"object","properties":{}}}
    },"provenance":[]})];
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut document = nemoclaw_sdk::config::Document::parse(
        &include_bytes!("../../../examples/features/multiple-models.yaml")[..],
    )
    .unwrap();
    document
        .spec
        .sandboxes
        .retain(|name, _| name == "researcher");
    let mut value = serde_json::to_value(&document).unwrap();
    value["spec"]["harnesses"]["assistant"]["kind"] = json!("fixture.workflow-owner");
    let base = PartialDocument::from_yaml(value.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("referenced-workflow", base)
        .ask([JourneyScope::NativeSettings])
        .start(&capabilities)
        .unwrap();
    let field = "workflow:/target_id";
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(field)
            .is_some()
    );
    state
        .answer(&capabilities, field, Some(json!("fixture.target")))
        .unwrap();
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/researcher/agent/workflow/target_id"),
        Some(&json!("fixture.target"))
    );
    assert!(
        state
            .values()
            .pointer("/spec/harnesses/assistant/workflow")
            .is_none(),
        "the shared harness definition must not receive one agent's workflow"
    );
    assert!(
        state
            .values()
            .pointer("/spec/sandboxes/researcher/harness")
            .is_none()
    );
}

#[test]
fn omitting_an_implicit_api_keeps_the_sdk_default_without_writing_an_override() {
    let capabilities = Capabilities::available();
    let bytes = include_bytes!("../../../examples/features/explicit-policy.yaml");
    let original = nemoclaw_sdk::config::Document::parse(&bytes[..]).unwrap();
    let base = PartialDocument::from_yaml(bytes).unwrap();
    let mut state = JourneyDefinition::new("implicit-api", base)
        .ask([JourneyScope::InferenceApi])
        .start(&capabilities)
        .unwrap();
    let path = "/spec/inferenceProviders/local/api";
    let question = state
        .resolve(&capabilities)
        .unwrap()
        .question(path)
        .cloned()
        .unwrap();
    assert!(!question.required());
    assert!(question.suggestion().is_none());
    state.answer(&capabilities, path, None).unwrap();
    assert!(state.values().pointer(path).is_none());
    assert_eq!(
        state
            .resolve(&capabilities)
            .unwrap()
            .assessment()
            .document()
            .unwrap(),
        &original
    );
}

#[test]
fn absent_optional_adapter_settings_remain_unsupplied_until_answered() {
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!(
        "../../../examples/features/explicit-policy.yaml"
    ))
    .unwrap();
    let mut state = JourneyDefinition::new("optional-adapter", base)
        .ask([JourneyScope::ActiveAdapterSettings])
        .start(&capabilities)
        .unwrap();
    let field = "adapter:nvidia.fabric.openclaw:/openclaw_command";
    let question = state
        .resolve(&capabilities)
        .unwrap()
        .question(field)
        .cloned()
        .unwrap();
    assert!(!question.required());
    assert!(question.suggestion().is_none());
    state.answer(&capabilities, field, None).unwrap();
    assert!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/harness/settings/cli")
            .is_none()
    );
}

#[test]
fn editing_a_route_model_preserves_explicit_credential_references() {
    let capabilities = Capabilities::available();
    let yaml = include_str!("../../../examples/onboarding/openclaw.yaml")
        .replace("NVIDIA_API_KEY", "NVIDIA_INFERENCE_API_KEY");
    let base = PartialDocument::from_yaml(yaml.as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("credential-reference", base)
        .ask([JourneyScope::RouteModels])
        .start(&capabilities)
        .unwrap();
    let model = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model";
    state
        .answer(
            &capabilities,
            model,
            Some(json!("organization/selected-model")),
        )
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let document = resolution.assessment().document().unwrap();
    assert_eq!(document.credential_names(), ["NVIDIA_INFERENCE_API_KEY"]);
    assert_eq!(
        document.inference_provider().unwrap().endpoint,
        "https://integrate.api.nvidia.com/v1"
    );
}

#[test]
fn route_preset_changes_only_the_selected_external_provider() {
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!(
        "../../../examples/platforms/docker/vllm/dgx-spark/local-and-hosted.yaml"
    ))
    .unwrap();
    let mut state = JourneyDefinition::new("route-presets", base)
        .ask([JourneyScope::RouteModels])
        .ask(["inference:preset"])
        .start(&capabilities)
        .unwrap();
    let before = state.values().clone();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("inference:preset")
            .is_none()
    );
    state
        .answer(&capabilities, "route:selection", Some(json!("local")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("inference:preset")
            .is_none()
    );
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model",
            Some(json!("nvidia/Qwen3.8-27B-NVFP4")),
        )
        .unwrap();
    state
        .answer(&capabilities, "route:selection", Some(json!("hosted")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("inference:preset")
            .is_some()
    );
    state
        .answer(&capabilities, "inference:preset", Some(json!("openai")))
        .unwrap();
    assert_eq!(
        state.values().pointer("/spec/inferenceProviders/local"),
        before.pointer("/spec/inferenceProviders/local")
    );
    assert_eq!(
        state.values()["spec"]["inferenceProviders"]
            .as_object()
            .unwrap()
            .keys()
            .collect::<Vec<_>>(),
        ["hosted", "local"]
    );
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inference/routes/1/providerRef"),
        Some(&json!("hosted"))
    );
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model"),
        before.pointer("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model")
    );
}

#[test]
fn partial_journey_recomputes_questions_after_answers_and_omissions() {
    let capabilities = Capabilities::available();
    let definition = JourneyDefinition::new("minimum", minimum());
    let mut state = definition.start(&capabilities).unwrap();
    let questions = state.resolve(&capabilities).unwrap();
    assert!(questions.question("/metadata/name").is_some());
    assert!(
        questions
            .question("form:/spec/sandboxes/assistant")
            .is_some()
    );
    assert!(
        questions
            .question("/spec/sandboxes/assistant/harness/kind")
            .is_none()
    );
    assert!(
        questions
            .question("adapter:nvidia.fabric.openclaw:/openclaw_command")
            .is_none()
    );

    state
        .answer(
            &capabilities,
            "/metadata/name",
            Some(json!("my-deployment")),
        )
        .unwrap();
    state
        .answer(
            &capabilities,
            "form:/spec/sandboxes/assistant",
            Some(json!("harness")),
        )
        .unwrap();
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.openclaw")),
        )
        .unwrap();
    let questions = state.resolve(&capabilities).unwrap();
    assert!(questions.question("/metadata/name").is_none());
    assert!(
        questions
            .question("adapter:nvidia.fabric.openclaw:/openclaw_command")
            .is_some()
    );

    state
        .answer(
            &capabilities,
            "adapter:nvidia.fabric.openclaw:/openclaw_command",
            None,
        )
        .unwrap();
    let questions = state.resolve(&capabilities).unwrap();
    assert!(
        questions
            .question("adapter:nvidia.fabric.openclaw:/openclaw_command")
            .is_none()
    );
    assert!(
        questions
            .omitted()
            .contains(&"adapter:nvidia.fabric.openclaw:/openclaw_command".to_owned())
    );
    assert!(questions.assessment().document().is_none());
}

#[test]
fn accepting_a_supplied_suggestion_resolves_an_explicit_ask() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let definition = JourneyDefinition::new("guided", base).ask(["/metadata/name"]);
    let mut state = definition.start(&capabilities).unwrap();
    let suggested = state
        .resolve(&capabilities)
        .unwrap()
        .question("/metadata/name")
        .unwrap()
        .suggestion()
        .cloned()
        .unwrap();

    state
        .answer(&capabilities, "/metadata/name", Some(suggested))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("/metadata/name")
            .is_none()
    );
}

#[test]
fn existing_onboarding_fields_resolve_and_materialize_without_a_draft() {
    let capabilities = Capabilities::available();
    let mut sparse: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    sparse
        .pointer_mut("/spec/sandboxes/assistant/agent/inference/routes/0/overrides")
        .unwrap()
        .as_object_mut()
        .unwrap()
        .remove("model");
    let base = PartialDocument::from_yaml(sparse.to_string().as_bytes()).unwrap();
    let fields = [
        "/metadata/name",
        "/spec/sandboxes/assistant/harness/kind",
        "/spec/gateway/target",
        "/spec/inferenceProviders/nvidia-prod/provider",
        "/spec/inferenceProviders/nvidia-prod/api",
        "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model",
    ];
    let definition = JourneyDefinition::new("guided", base).ask(fields).omit([
        "adapter:nvidia.fabric.openclaw:/agent_id",
        "adapter:nvidia.fabric.openclaw:/channel_config",
        "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds",
        "adapter:nvidia.fabric.openclaw:/interfaces",
        "adapter:nvidia.fabric.openclaw:/openclaw_command",
        "adapter:nvidia.fabric.openclaw:/port_range",
        "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
        "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
        "adapter:nvidia.fabric.openclaw:/shutdown_timeout_seconds",
        "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds",
        "adapter:nvidia.fabric.openclaw:/agents",
        "adapter:nvidia.fabric.openclaw:/plugins",
        "adapter:nvidia.fabric.openclaw:/tools",
    ]);
    let mut state = definition.start(&capabilities).unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .assessment()
            .document()
            .is_none()
    );
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_none()
    );
    for field in fields {
        assert!(
            state
                .resolve(&capabilities)
                .unwrap()
                .question(field)
                .is_some(),
            "{field}"
        );
    }
    let mut seen = Vec::new();
    for _ in fields {
        let question = state
            .resolve(&capabilities)
            .unwrap()
            .next_question()
            .cloned()
            .unwrap();
        let field = question.id();
        seen.push(field.to_owned());
        let value = match field {
            "/metadata/name" => json!("new-deployment"),
            "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model" => {
                let before = state.values().clone();
                assert!(
                    state
                        .answer(&capabilities, field, Some(json!("bad model")))
                        .is_err()
                );
                assert_eq!(state.values(), &before);
                json!("nvidia/another-model")
            }
            _ => question.suggestion().cloned().unwrap(),
        };
        state.answer(&capabilities, field, Some(value)).unwrap();
    }
    assert_eq!(seen, fields);
    let resolved = state.resolve(&capabilities).unwrap();
    assert!(
        resolved.questions().is_empty(),
        "{:?}",
        resolved.questions()
    );
    assert!(
        resolved.unverified().is_empty(),
        "{:?}",
        resolved.unverified()
    );
    let document = resolved.materialized_document().unwrap();
    assert_eq!(document.metadata.name, "new-deployment");
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model"),
        Some(&json!("nvidia/another-model"))
    );
}

#[test]
fn inference_preset_updates_sparse_values_and_reopens_dependent_answers() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let preset = "inference:preset";
    let api = "/spec/inferenceProviders/nvidia-prod/api";
    let model = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model";
    let name = "/metadata/name";
    let mut state = JourneyDefinition::new("preset", base)
        .ask([name, preset, api, model])
        .omit([
            "adapter:nvidia.fabric.openclaw:/agent_id",
            "adapter:nvidia.fabric.openclaw:/channel_config",
            "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/interfaces",
            "adapter:nvidia.fabric.openclaw:/openclaw_command",
            "adapter:nvidia.fabric.openclaw:/port_range",
            "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
            "adapter:nvidia.fabric.openclaw:/shutdown_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/agents",
            "adapter:nvidia.fabric.openclaw:/plugins",
            "adapter:nvidia.fabric.openclaw:/tools",
        ])
        .start(&capabilities)
        .unwrap();

    assert_eq!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(preset)
            .unwrap()
            .suggestion(),
        Some(&json!("nvidia-endpoints"))
    );
    state
        .answer(&capabilities, name, Some(json!("my-deployment")))
        .unwrap();
    state
        .answer(&capabilities, preset, Some(json!("nvidia-endpoints")))
        .unwrap();
    state
        .answer(&capabilities, api, Some(json!("openai-completions")))
        .unwrap();
    state
        .answer(&capabilities, model, Some(json!("nvidia/my-model")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_some()
    );

    let before = state.values().clone();
    assert!(
        state
            .answer(&capabilities, preset, Some(json!("unknown")))
            .is_err()
    );
    assert_eq!(state.values(), &before);
    state
        .answer(&capabilities, preset, Some(json!("anthropic")))
        .unwrap();
    let reopened = state.resolve(&capabilities).unwrap();
    assert_eq!(
        reopened.question(model).unwrap().reopened_because(),
        Some(preset)
    );
    assert_eq!(
        reopened.question(api).unwrap().reopened_because(),
        Some(preset)
    );
    assert_eq!(
        state
            .values()
            .pointer("/spec/inferenceProviders/nvidia-prod/provider"),
        Some(&json!("anthropic"))
    );
    assert_eq!(
        state.values()["spec"]["inferenceProviders"]
            .as_object()
            .unwrap()
            .keys()
            .collect::<Vec<_>>(),
        ["nvidia-prod"]
    );
    assert_eq!(
        state
            .values()
            .pointer("/spec/inferenceProviders/nvidia-prod/api"),
        Some(&json!("anthropic-messages"))
    );
    assert_eq!(
        state
            .values()
            .pointer("/spec/inferenceProviders/nvidia-prod/endpoint"),
        Some(&json!("https://api.anthropic.com"))
    );
    assert_eq!(
        state
            .values()
            .pointer("/spec/inferenceProviders/nvidia-prod/credential/env"),
        Some(&json!("ANTHROPIC_API_KEY"))
    );
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inference/routes/0/providerRef"),
        Some(&json!("nvidia-prod"))
    );
    assert_eq!(
        state.values().pointer(model),
        Some(&json!("claude-sonnet-4-6"))
    );
    let resolved = state.resolve(&capabilities).unwrap();
    assert!(resolved.question(name).is_none());
    assert!(resolved.question(api).is_some());
    assert!(resolved.question(model).is_some());
    assert!(resolved.materialized_document().is_none());
    assert!(
        state
            .answer(&capabilities, api, Some(json!("openai-completions")))
            .is_err()
    );
    state
        .answer(&capabilities, api, Some(json!("anthropic-messages")))
        .unwrap();
    state
        .answer(&capabilities, model, Some(json!("claude-sonnet-4-6")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_some()
    );
}

#[test]
fn compatible_inference_preset_requires_an_endpoint_answer() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let mut state = JourneyDefinition::new("custom", base)
        .ask([
            "inference:preset",
            "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model",
        ])
        .start(&capabilities)
        .unwrap();
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("openai-compatible")),
        )
        .unwrap();
    let resolved = state.resolve(&capabilities).unwrap();
    assert!(
        resolved
            .question("/spec/inferenceProviders/nvidia-prod/endpoint")
            .is_some()
    );
    assert!(
        resolved
            .question("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model")
            .is_none()
    );
    assert!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model")
            .is_none()
    );
    assert!(resolved.materialized_document().is_none());
    let endpoint = "/spec/inferenceProviders/nvidia-prod/endpoint";
    let before = state.values().clone();
    assert!(
        state
            .answer(&capabilities, endpoint, Some(json!("file:///tmp/model")))
            .is_err()
    );
    assert_eq!(state.values(), &before);
    state
        .answer(
            &capabilities,
            endpoint,
            Some(json!("https://inference.internal.example/v1")),
        )
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model")
            .is_some()
    );
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model",
            Some(json!("org/model")),
        )
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(endpoint)
            .is_none()
    );
}

#[test]
fn inference_dependencies_wait_for_preset_and_custom_endpoint() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let api = "/spec/inferenceProviders/nvidia-prod/api";
    let model = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model";
    let endpoint = "/spec/inferenceProviders/nvidia-prod/endpoint";
    let preset = "inference:preset";
    let mut state = JourneyDefinition::new("order", base)
        .ask([api, model, preset])
        .start(&capabilities)
        .unwrap();
    let before = state.resolve(&capabilities).unwrap();
    assert_eq!(before.next_question().unwrap().id(), preset);
    assert!(before.question(api).is_none());
    assert!(before.question(model).is_none());

    state
        .answer(&capabilities, preset, Some(json!("openai-compatible")))
        .unwrap();
    let after = state.resolve(&capabilities).unwrap();
    assert!(after.question(api).is_some());
    assert!(after.question(endpoint).is_some());
    assert!(after.question(model).is_none());
    state
        .answer(
            &capabilities,
            endpoint,
            Some(json!("https://inference.internal.example/v1")),
        )
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(model)
            .is_some()
    );
}

#[test]
fn changing_inference_api_reopens_the_accepted_model_but_keeps_identity() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let mut state = JourneyDefinition::new("api-dependency", base)
        .ask([
            "/metadata/name",
            "/spec/inferenceProviders/nvidia-prod/endpoint",
            "/spec/inferenceProviders/nvidia-prod/api",
        ])
        .ask([JourneyScope::RouteModels])
        .start(&capabilities)
        .unwrap();
    let name = "/metadata/name";
    let api = "/spec/inferenceProviders/nvidia-prod/api";
    let model = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model";
    let endpoint = "/spec/inferenceProviders/nvidia-prod/endpoint";
    state
        .answer(&capabilities, name, Some(json!("my-project")))
        .unwrap();
    state
        .answer(&capabilities, model, Some(json!("nvidia/selected-model")))
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(model)
            .is_none()
    );
    state
        .answer(&capabilities, api, Some(json!("openai-responses")))
        .unwrap();
    let resolved = state.resolve(&capabilities).unwrap();
    assert_eq!(
        resolved.question(model).unwrap().reopened_because(),
        Some(api)
    );
    assert_eq!(
        state.decision_status(model),
        DecisionStatus::Reopened {
            because: api.into()
        }
    );
    assert_eq!(state.decision_status(name), DecisionStatus::Accepted);
    assert!(resolved.question(name).is_none());
    assert_eq!(
        state.values().pointer(model),
        Some(&json!("nvidia/selected-model"))
    );
    state
        .answer(&capabilities, model, Some(json!("nvidia/selected-model")))
        .unwrap();
    state
        .answer(
            &capabilities,
            endpoint,
            Some(json!("https://new.internal.example/v1")),
        )
        .unwrap();
    assert_eq!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(model)
            .unwrap()
            .reopened_because(),
        Some(endpoint)
    );
}

#[test]
fn changing_the_second_provider_api_reopens_its_route_model() {
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!(
        "../../../examples/platforms/docker/vllm/dgx-spark/local-and-hosted.yaml"
    ))
    .unwrap();
    let mut state = JourneyDefinition::new("second-provider-api", base)
        .ask([JourneyScope::RouteModels])
        .ask(["/spec/inferenceProviders/hosted/api"])
        .start(&capabilities)
        .unwrap();
    let api = "/spec/inferenceProviders/hosted/api";
    let model = "/spec/sandboxes/assistant/agent/inference/routes/1/overrides/model";
    state
        .answer(&capabilities, "route:selection", Some(json!("hosted")))
        .unwrap();
    state
        .answer(&capabilities, model, Some(json!("vendor/selected-model")))
        .unwrap();
    state
        .answer(&capabilities, api, Some(json!("openai-responses")))
        .unwrap();
    assert_eq!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(model)
            .unwrap()
            .reopened_because(),
        Some(api)
    );
}

#[test]
fn optional_sdk_question_can_be_deliberately_omitted() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let mut state = JourneyDefinition::new("optional-api", base)
        .ask(["/spec/inferenceProviders/nvidia-prod/api"])
        .omit([
            "adapter:nvidia.fabric.openclaw:/agent_id",
            "adapter:nvidia.fabric.openclaw:/channel_config",
            "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/interfaces",
            "adapter:nvidia.fabric.openclaw:/openclaw_command",
            "adapter:nvidia.fabric.openclaw:/port_range",
            "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
            "adapter:nvidia.fabric.openclaw:/shutdown_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/agents",
            "adapter:nvidia.fabric.openclaw:/plugins",
            "adapter:nvidia.fabric.openclaw:/tools",
        ])
        .start(&capabilities)
        .unwrap();
    let question = state
        .resolve(&capabilities)
        .unwrap()
        .next_question()
        .cloned()
        .unwrap();
    assert!(!question.required());
    state.answer(&capabilities, question.id(), None).unwrap();
    let resolved = state.resolve(&capabilities).unwrap();
    assert!(resolved.omitted().contains(&question.id().to_owned()));
    assert!(resolved.materialized_document().is_some());
}

#[test]
fn invalid_answer_does_not_mutate_a_sparse_journey() {
    let capabilities = Capabilities::available();
    let mut state = JourneyDefinition::new("minimum", minimum())
        .start(&capabilities)
        .unwrap();
    assert!(
        state
            .answer(&capabilities, "/metadata/name", Some(json!("Bad Name")))
            .is_err()
    );
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("/metadata/name")
            .is_some()
    );
}

#[test]
fn switching_harness_reopens_the_active_adapter_without_losing_its_values() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let definition =
        JourneyDefinition::new("switch", base).ask(["/spec/sandboxes/assistant/harness/kind"]);
    let mut state = definition.start(&capabilities).unwrap();
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.openclaw")),
        )
        .unwrap();
    state
        .answer(
            &capabilities,
            "adapter:nvidia.fabric.openclaw:/agent_id",
            Some(json!("kept-agent")),
        )
        .unwrap();
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.hermes")),
        )
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("adapter:nvidia.fabric.hermes:/terminal_timeout")
            .is_some()
    );
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.openclaw")),
        )
        .unwrap();
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/harness/settings/agent_id"),
        Some(&json!("kept-agent"))
    );
}

#[test]
fn accepted_answers_can_be_revisited_without_losing_other_values() {
    let capabilities = Capabilities::available();
    let mut state = JourneyDefinition::new("minimum", minimum())
        .start(&capabilities)
        .unwrap();
    state
        .answer(&capabilities, "/metadata/name", Some(json!("first")))
        .unwrap();
    state
        .answer(&capabilities, "/metadata/name", Some(json!("second")))
        .unwrap();
    state
        .answer(
            &capabilities,
            "form:/spec/sandboxes/assistant",
            Some(json!("harness")),
        )
        .unwrap();
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.openclaw")),
        )
        .unwrap();
    state
        .answer(
            &capabilities,
            "adapter:nvidia.fabric.openclaw:/agent_id",
            Some(json!("alpha")),
        )
        .unwrap();
    state
        .answer(
            &capabilities,
            "adapter:nvidia.fabric.openclaw:/agent_id",
            Some(json!("beta")),
        )
        .unwrap();

    assert_eq!(
        state.values().pointer("/metadata/name"),
        Some(&json!("second"))
    );
    assert_eq!(
        state
            .values()
            .pointer("/spec/sandboxes/assistant/harness/settings/agent_id"),
        Some(&json!("beta"))
    );
}

#[test]
fn fabric_invalid_value_reopens_a_question_even_when_sdk_document_is_valid() {
    let capabilities = Capabilities::available();
    let mut base: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    base["spec"]["sandboxes"]["assistant"]["harness"]["settings"] = json!({"openclaw_command": 42});
    let base = PartialDocument::from_yaml(base.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("fabric-invalid", base)
        .start(&capabilities)
        .unwrap();
    let resolved = state.resolve(&capabilities).unwrap();
    assert!(resolved.assessment().document().is_some());
    assert_eq!(
        resolved
            .question("adapter:nvidia.fabric.openclaw:/openclaw_command")
            .unwrap()
            .reason(),
        JourneyQuestionReason::InvalidSupplied
    );

    state
        .answer(
            &capabilities,
            "adapter:nvidia.fabric.openclaw:/openclaw_command",
            Some(json!("openclaw")),
        )
        .unwrap();
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question("adapter:nvidia.fabric.openclaw:/openclaw_command")
            .is_none()
    );
}

#[test]
fn fully_supplied_express_definition_has_no_current_questions() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let definition = JourneyDefinition::new("express", base).omit([
        "adapter:nvidia.fabric.openclaw:/agent_id",
        "adapter:nvidia.fabric.openclaw:/channel_config",
        "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds",
        "adapter:nvidia.fabric.openclaw:/interfaces",
        "adapter:nvidia.fabric.openclaw:/openclaw_command",
        "adapter:nvidia.fabric.openclaw:/port_range",
        "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
        "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
        "adapter:nvidia.fabric.openclaw:/shutdown_timeout_seconds",
        "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds",
        "adapter:nvidia.fabric.openclaw:/agents",
        "adapter:nvidia.fabric.openclaw:/plugins",
        "adapter:nvidia.fabric.openclaw:/tools",
    ]);

    let resolved = definition
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    assert!(resolved.questions().is_empty());
    assert!(resolved.assessment().document().is_some());
    assert!(resolved.unverified().is_empty());
}

#[test]
fn missing_catalog_schema_keeps_unreachable_guidance_as_a_warning() {
    let capabilities = Capabilities::from_harnesses(["nvidia.fabric.openclaw".parse().unwrap()]);
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let definition =
        JourneyDefinition::new("catalog-gap", base).ask(["adapter:nvidia.fabric.hermes:/mode"]);

    let resolved = definition
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    assert!(
        resolved
            .warnings()
            .iter()
            .any(|warning| warning.contains("adapter:nvidia.fabric.hermes:/mode"))
    );
    assert!(!resolved.unverified().is_empty());
}

#[test]
fn supplied_template_can_finish_a_guided_journey_through_one_resolver() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let definition = JourneyDefinition::new("guided-complete", base)
        .ask(["/metadata/name", "/spec/sandboxes/assistant/harness/kind"])
        .omit([
            "adapter:nvidia.fabric.openclaw:/agent_id",
            "adapter:nvidia.fabric.openclaw:/channel_config",
            "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/interfaces",
            "adapter:nvidia.fabric.openclaw:/openclaw_command",
            "adapter:nvidia.fabric.openclaw:/port_range",
            "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
            "adapter:nvidia.fabric.openclaw:/shutdown_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/agents",
            "adapter:nvidia.fabric.openclaw:/plugins",
            "adapter:nvidia.fabric.openclaw:/tools",
        ]);
    let mut state = definition.start(&capabilities).unwrap();
    assert_eq!(state.resolve(&capabilities).unwrap().questions().len(), 2);
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .assessment()
            .document()
            .is_some()
    );
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .materialized_document()
            .is_none()
    );

    state
        .answer(
            &capabilities,
            "/metadata/name",
            Some(json!("guided-complete")),
        )
        .unwrap();
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.openclaw")),
        )
        .unwrap();
    let resolved = state.resolve(&capabilities).unwrap();

    assert!(resolved.questions().is_empty());
    assert!(resolved.unverified().is_empty());
    assert!(resolved.materialized_document().is_some());
    assert_eq!(
        resolved.assessment().document().unwrap().metadata.name,
        "guided-complete"
    );
}

#[test]
fn absent_harness_catalog_cannot_silently_accept_an_unadvertised_choice() {
    let capabilities = Capabilities::from_harnesses([]);
    let mut state = JourneyDefinition::new("empty-catalog", minimum())
        .start(&capabilities)
        .unwrap();
    let resolved = state.resolve(&capabilities).unwrap();
    assert!(
        resolved
            .question("form:/spec/sandboxes/assistant")
            .is_some()
    );
    state
        .answer(
            &capabilities,
            "form:/spec/sandboxes/assistant",
            Some(json!("harness")),
        )
        .unwrap();
    let resolved = state.resolve(&capabilities).unwrap();
    assert!(
        resolved
            .question("/spec/sandboxes/assistant/harness/kind")
            .is_some()
    );
    assert!(!resolved.unverified().is_empty());
    assert!(
        state
            .answer(
                &capabilities,
                "/spec/sandboxes/assistant/harness/kind",
                Some(json!("nvidia.fabric.openclaw"))
            )
            .is_err()
    );
}

#[test]
fn missing_gateway_asks_for_the_schema_discriminator() {
    let base = PartialDocument::from_yaml(
        b"apiVersion: nemoclaw.nvidia.com/v1alpha1\nkind: NemoClawConfig\nspec:\n  sandboxes:\n    assistant: {}\n",
    )
    .unwrap();
    let capabilities = Capabilities::available();
    let mut journey = JourneyDefinition::new("gateway", base)
        .start(&capabilities)
        .unwrap();
    let question = journey
        .resolve(&capabilities)
        .unwrap()
        .question("/spec/gateway/management")
        .cloned()
        .expect("gateway discriminator from SDK schema");
    assert!(question.required());
    assert_eq!(question.choices(), &[json!("managed"), json!("external")]);
    journey
        .answer(&capabilities, question.id(), Some(json!("managed")))
        .unwrap();
    assert_eq!(
        journey.values().pointer("/spec/gateway/management"),
        Some(&json!("managed"))
    );
    assert!(
        journey
            .resolve(&capabilities)
            .unwrap()
            .question("/spec/gateway/management")
            .is_none()
    );
}

#[test]
fn external_gateway_choice_reveals_its_required_endpoint() {
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["spec"]["gateway"] = json!({});
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let capabilities = Capabilities::available();
    let mut journey = JourneyDefinition::new("external-gateway", base)
        .omit([
            "adapter:nvidia.fabric.openclaw:/agent_id",
            "adapter:nvidia.fabric.openclaw:/channel_config",
            "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/interfaces",
            "adapter:nvidia.fabric.openclaw:/openclaw_command",
            "adapter:nvidia.fabric.openclaw:/port_range",
            "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
            "adapter:nvidia.fabric.openclaw:/shutdown_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/agents",
            "adapter:nvidia.fabric.openclaw:/plugins",
            "adapter:nvidia.fabric.openclaw:/tools",
        ])
        .start(&capabilities)
        .unwrap();
    assert!(
        journey
            .resolve(&capabilities)
            .unwrap()
            .question("/spec/gateway/management")
            .is_some()
    );
    journey
        .answer(
            &capabilities,
            "/spec/gateway/management",
            Some(json!("external")),
        )
        .unwrap();
    let endpoint = journey
        .resolve(&capabilities)
        .unwrap()
        .question("/spec/gateway/endpoint")
        .cloned()
        .expect("external gateway endpoint");
    assert!(endpoint.required());
    journey
        .answer(
            &capabilities,
            endpoint.id(),
            Some(json!("https://gateway.example.com")),
        )
        .unwrap();
    let resolution = journey.resolve(&capabilities).unwrap();
    assert!(
        resolution.materialized_document().is_some(),
        "questions={:?} unverified={:?} issues={:?}",
        resolution.questions(),
        resolution.unverified(),
        resolution.assessment().issues()
    );
}

#[test]
fn supplied_gateway_discriminator_can_be_deliberately_asked() {
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let capabilities = Capabilities::available();
    let journey = JourneyDefinition::new("gateway-choice", base)
        .ask(["/spec/gateway/management"])
        .start(&capabilities)
        .unwrap();
    let question = journey
        .resolve(&capabilities)
        .unwrap()
        .question("/spec/gateway/management")
        .cloned()
        .expect("explicit gateway question");
    assert_eq!(question.suggestion(), Some(&json!("managed")));
    assert_eq!(question.choices(), &[json!("managed"), json!("external")]);
}

#[test]
fn sdk_guidance_can_name_a_field_in_a_later_gateway_branch() {
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let capabilities = Capabilities::available();
    let mut journey = JourneyDefinition::new("future-gateway-field", base)
        .ask(["/spec/gateway/management", "/spec/gateway/tls"])
        .start(&capabilities)
        .unwrap();
    let before = journey.resolve(&capabilities).unwrap();
    assert!(before.question("/spec/gateway/tls").is_none());
    assert!(
        before
            .warnings()
            .iter()
            .any(|warning| warning.contains("/spec/gateway/tls"))
    );
    journey
        .answer(
            &capabilities,
            "/spec/gateway/management",
            Some(json!("external")),
        )
        .unwrap();
    let after = journey.resolve(&capabilities).unwrap();
    assert!(after.question("/spec/gateway/tls").is_some());

    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let mut omitted = JourneyDefinition::new("omit-future-gateway-field", base)
        .ask(["/spec/gateway/management"])
        .omit(["/spec/gateway/tls"])
        .start(&capabilities)
        .unwrap();
    omitted
        .answer(
            &capabilities,
            "/spec/gateway/management",
            Some(json!("external")),
        )
        .unwrap();
    assert!(
        omitted
            .resolve(&capabilities)
            .unwrap()
            .omitted()
            .contains(&"/spec/gateway/tls".to_owned())
    );
}

#[test]
fn invalid_supplied_gateway_discriminator_is_a_repair_question() {
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["spec"]["gateway"]["management"] = json!("unknown");
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let capabilities = Capabilities::available();
    let mut journey = JourneyDefinition::new("repair-gateway", base)
        .start(&capabilities)
        .unwrap();
    let question = journey
        .resolve(&capabilities)
        .unwrap()
        .question("/spec/gateway/management")
        .cloned()
        .expect("invalid discriminator is editable");
    assert_eq!(question.reason(), JourneyQuestionReason::InvalidSupplied);
    journey
        .answer(&capabilities, question.id(), Some(json!("managed")))
        .unwrap();
    assert!(
        journey
            .resolve(&capabilities)
            .unwrap()
            .question("/spec/gateway/management")
            .is_none()
    );
}

#[test]
fn accepted_implicit_gateway_choice_can_be_revisited() {
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["spec"]["gateway"] = json!({});
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let capabilities = Capabilities::available();
    let mut journey = JourneyDefinition::new("revisit-gateway", base)
        .start(&capabilities)
        .unwrap();
    journey
        .answer(
            &capabilities,
            "/spec/gateway/management",
            Some(json!("managed")),
        )
        .unwrap();
    journey
        .answer(
            &capabilities,
            "/spec/gateway/management",
            Some(json!("external")),
        )
        .unwrap();
    assert!(
        journey
            .resolve(&capabilities)
            .unwrap()
            .question("/spec/gateway/endpoint")
            .is_some()
    );
}

#[test]
fn switching_gateway_management_drops_fields_from_the_previous_branch() {
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    // A target's `networkCIDR` is defined only for managed gateways; its
    // `engine` is defined for both forms.
    values["spec"]["gateway"]["target"] = json!({"podman": {"networkCIDR": "10.200.0.0/24"}});
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let capabilities = Capabilities::available();
    let mut journey = JourneyDefinition::new("switch-gateway", base)
        .ask(["/spec/gateway/target", "/spec/gateway/management"])
        .omit([
            "adapter:nvidia.fabric.openclaw:/agent_id",
            "adapter:nvidia.fabric.openclaw:/channel_config",
            "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/interfaces",
            "adapter:nvidia.fabric.openclaw:/openclaw_command",
            "adapter:nvidia.fabric.openclaw:/port_range",
            "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
            "adapter:nvidia.fabric.openclaw:/shutdown_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/agents",
            "adapter:nvidia.fabric.openclaw:/plugins",
            "adapter:nvidia.fabric.openclaw:/tools",
        ])
        .start(&capabilities)
        .unwrap();
    let podman = json!("unix:///run/user/501/podman/podman.sock");
    crate::support::found_local_engines(
        &mut journey,
        &[(
            "unix:///run/user/501/podman/podman.sock",
            nemoclaw_sdk::config::ComputeDriver::Podman,
        )],
    );
    journey
        .answer(&capabilities, "/spec/gateway/target", Some(json!("podman")))
        .unwrap();
    assert_eq!(
        journey.values().pointer("/spec/gateway/target"),
        Some(&json!({"podman": {"networkCIDR": "10.200.0.0/24", "engine": podman}}))
    );
    journey
        .answer(
            &capabilities,
            "/spec/gateway/management",
            Some(json!("external")),
        )
        .unwrap();
    assert_eq!(
        journey.values().pointer("/spec/gateway/target"),
        Some(&json!({"podman": {"engine": podman}}))
    );
    journey
        .answer(
            &capabilities,
            "/spec/gateway/endpoint",
            Some(json!("https://gateway.example.com")),
        )
        .unwrap();
    let resolution = journey.resolve(&capabilities).unwrap();
    assert!(
        resolution.materialized_document().is_some(),
        "questions={:?} issues={:?}",
        resolution.questions(),
        resolution.assessment().issues()
    );
    journey
        .answer(
            &capabilities,
            "/spec/gateway/management",
            Some(json!("managed")),
        )
        .unwrap();
    assert_eq!(
        journey
            .values()
            .pointer("/spec/gateway/target/podman/engine"),
        Some(&podman)
    );
    assert!(journey.resolve(&capabilities).is_ok());
}

#[test]
fn answer_that_leaves_the_journey_unresolvable_is_rejected() {
    let mut catalog = FabricCatalog::bundled();
    let mut first = catalog.adapters[0].clone();
    first.descriptor["adapter_id"] = json!("fixture-schema-agent");
    first.descriptor["settings_schema"] =
        json!({"type":"object","properties":{"a":{"type":"string"}}});
    let mut second = first.clone();
    second.descriptor["settings_schema"] =
        json!({"type":"object","properties":{"b":{"type":"boolean"}}});
    catalog.adapters.extend([first, second]);
    let capabilities = Capabilities::from_catalog(&catalog);
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let mut journey = JourneyDefinition::new("unresolvable-answer", base)
        .ask(["/spec/sandboxes/assistant/harness/kind"])
        .start(&capabilities)
        .unwrap();
    let before = journey.values().clone();
    assert!(
        journey
            .answer(
                &capabilities,
                "/spec/sandboxes/assistant/harness/kind",
                Some(json!("fixture-schema-agent")),
            )
            .is_err()
    );
    assert_eq!(journey.values(), &before);
    assert!(journey.resolve(&capabilities).is_ok());
}

#[test]
fn omitted_endpoint_is_asked_after_switching_to_an_external_gateway() {
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let capabilities = Capabilities::available();
    let mut journey = JourneyDefinition::new("omitted-endpoint", base)
        .ask(["/spec/gateway/management"])
        .omit(["/spec/gateway/endpoint"])
        .start(&capabilities)
        .unwrap();
    assert!(
        journey
            .resolve(&capabilities)
            .unwrap()
            .question("/spec/gateway/endpoint")
            .is_none()
    );
    journey
        .answer(
            &capabilities,
            "/spec/gateway/management",
            Some(json!("external")),
        )
        .unwrap();
    let resolution = journey.resolve(&capabilities).unwrap();
    let endpoint = resolution
        .question("/spec/gateway/endpoint")
        .expect("required endpoint");
    assert!(endpoint.required());
}

#[test]
fn adapter_setting_questions_carry_fabric_descriptions() {
    let mut values: serde_json::Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["spec"]["sandboxes"]["assistant"]["harness"] = json!({"kind": "nvidia.fabric.hermes"});
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let capabilities = Capabilities::available();
    let resolution = JourneyDefinition::new("described-settings", base)
        .ask(["adapter:nvidia.fabric.hermes:/terminal_timeout"])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    let described = resolution
        .question("adapter:nvidia.fabric.hermes:/terminal_timeout")
        .expect("described setting");
    let catalog = FabricCatalog::bundled();
    let hermes = catalog
        .adapters
        .iter()
        .find(|adapter| adapter.adapter_id() == "nvidia.fabric.hermes")
        .expect("the catalog has the Hermes adapter");
    let description =
        hermes.descriptor["settings_schema"]["properties"]["terminal_timeout"]["description"]
            .as_str();
    assert!(
        description.is_some(),
        "Fabric describes no terminal_timeout"
    );
    assert_eq!(described.description(), description);
    // Fabric does not describe Pi's `extensions`; no generic text stands in for it.
    values["spec"]["sandboxes"]["assistant"]["harness"] = json!({"kind": "nvidia.fabric.pi"});
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let resolution = JourneyDefinition::new("undescribed-settings", base)
        .ask(["adapter:nvidia.fabric.pi:/extensions"])
        .start(&capabilities)
        .unwrap()
        .resolve(&capabilities)
        .unwrap();
    let undescribed = resolution
        .question("adapter:nvidia.fabric.pi:/extensions")
        .expect("undescribed setting");
    assert_eq!(undescribed.title(), None);
    assert_eq!(undescribed.description(), None);
}

#[test]
fn deployment_identity_is_generated_when_missing_and_never_asked() {
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!("fixtures/minimum-inline.yaml")).unwrap();
    let journey = JourneyDefinition::new("minimum-inline", base)
        .start(&capabilities)
        .unwrap();
    let uid = journey.values().pointer("/metadata/uid").cloned();
    assert!(
        uid.as_ref().is_some_and(serde_json::Value::is_string),
        "{uid:?}"
    );
    assert!(
        journey
            .resolve(&capabilities)
            .unwrap()
            .question("/metadata/uid")
            .is_none()
    );

    let supplied = "12345678-1234-4234-9234-123456789abc";
    let mut values = PartialDocument::from_yaml(include_bytes!("fixtures/minimum-inline.yaml"))
        .unwrap()
        .supplied()
        .clone();
    values["metadata"] = json!({"uid": supplied});
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let journey = JourneyDefinition::new("supplied-identity", base)
        .start(&capabilities)
        .unwrap();
    assert_eq!(
        journey.values().pointer("/metadata/uid"),
        Some(&json!(supplied))
    );
}

#[test]
fn minimally_supplied_inline_envelope_materializes_through_one_resolver() {
    let base = PartialDocument::from_yaml(include_bytes!("fixtures/minimum-inline.yaml")).unwrap();
    let capabilities = Capabilities::available();
    let mut journey = JourneyDefinition::new("minimum-inline", base)
        .omit([
            "adapter:nvidia.fabric.openclaw:/agent_id",
            "adapter:nvidia.fabric.openclaw:/channel_config",
            "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/interfaces",
            "adapter:nvidia.fabric.openclaw:/openclaw_command",
            "adapter:nvidia.fabric.openclaw:/port_range",
            "adapter:nvidia.fabric.openclaw:/read_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/relay_plugin_path",
            "adapter:nvidia.fabric.openclaw:/shutdown_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/startup_timeout_seconds",
            "adapter:nvidia.fabric.openclaw:/agents",
            "adapter:nvidia.fabric.openclaw:/plugins",
            "adapter:nvidia.fabric.openclaw:/tools",
        ])
        .start(&capabilities)
        .unwrap();
    let answers = [
        ("/metadata/name", json!("minimum-inline")),
        ("/spec/gateway/management", json!("managed")),
        (
            "/spec/inferenceProviders/nvidia-prod/provider",
            json!("openai"),
        ),
        (
            "/spec/sandboxes/assistant/harness/kind",
            json!("nvidia.fabric.openclaw"),
        ),
        (
            "/spec/sandboxes/assistant/image/ref",
            json!(format!("nc-fabric@sha256:{}", "1".repeat(64))),
        ),
        ("/spec/sandboxes/assistant/agent/name", json!("primary")),
        (
            "/spec/sandboxes/assistant/agent/inference/routes/0/name",
            json!("primary"),
        ),
        (
            "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model",
            json!("nvidia/nemotron-3.5-super-vl-120b-a12b"),
        ),
    ];
    for (id, answer) in answers {
        let resolution = journey.resolve(&capabilities).unwrap();
        assert!(
            resolution.question(id).is_some(),
            "missing question {id}: {:?}",
            resolution.assessment().issues()
        );
        journey.answer(&capabilities, id, Some(answer)).unwrap();
    }
    let resolution = journey.resolve(&capabilities).unwrap();
    assert!(
        resolution.materialized_document().is_some(),
        "questions={:?} issues={:?} unverified={:?}",
        resolution.questions(),
        resolution.assessment().issues(),
        resolution.unverified(),
    );
}

const NO_ENGINE_REASON: &str = "No podman engine answered on this machine. Start it, or set spec.gateway.target.podman.engine to its socket.";

fn engine_note(
    state: &nemoclaw_authoring::JourneyState,
    capabilities: &Capabilities,
    observations: &DiscoveryObservations,
    engine: &str,
) -> Option<String> {
    state
        .resolve_with_observations(capabilities, observations)
        .unwrap()
        .question(engine)
        .expect("the engine question is asked")
        .note()
        .map(str::to_owned)
}

#[test]
fn the_engine_question_states_why_a_runtime_without_a_local_engine_has_no_suggestion() {
    let capabilities = Capabilities::available();
    let engine = "/spec/gateway/target/podman/engine";
    let (mut state, observations) =
        docker_only_journey(&capabilities, &["/spec/gateway/target", engine]);
    state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("podman")))
        .unwrap();
    let resolution = state
        .resolve_with_observations(&capabilities, &observations)
        .unwrap();
    let question = resolution.question(engine).unwrap();
    assert_eq!(question.suggestion(), None);
    assert_eq!(question.note(), Some(NO_ENGINE_REASON));
}

#[test]
fn the_engine_question_has_no_note_when_an_engine_answered() {
    let capabilities = Capabilities::available();
    let engine = "/spec/gateway/target/docker/engine";
    let (mut state, observations) =
        docker_only_journey(&capabilities, &["/spec/gateway/target", engine]);
    state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("docker")))
        .unwrap();
    let resolution = state
        .resolve_with_observations(&capabilities, &observations)
        .unwrap();
    let question = resolution.question(engine).unwrap();
    assert_eq!(question.note(), None);
    assert_eq!(
        question.suggestion(),
        Some(&json!("unix:///home/me/.colima/docker.sock"))
    );
}

#[test]
fn the_engine_question_has_no_note_before_the_machine_was_asked() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let engine = "/spec/gateway/target/docker/engine";
    let state = JourneyDefinition::new("target", base)
        .ask([engine])
        .start(&capabilities)
        .unwrap();
    assert_eq!(
        engine_note(&state, &capabilities, &DiscoveryObservations::new(), engine),
        None
    );
}

#[test]
fn an_authored_engine_clears_the_engine_question_note() {
    let capabilities = Capabilities::available();
    let engine = "/spec/gateway/target/podman/engine";
    let (mut state, observations) =
        docker_only_journey(&capabilities, &["/spec/gateway/target", engine]);
    state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("podman")))
        .unwrap();
    assert_eq!(
        engine_note(&state, &capabilities, &observations, engine).as_deref(),
        Some(NO_ENGINE_REASON)
    );
    state
        .answer(
            &capabilities,
            engine,
            Some(json!("unix:///srv/podman.sock")),
        )
        .unwrap();
    let resolution = state
        .resolve_with_observations(&capabilities, &observations)
        .unwrap();
    assert_eq!(
        resolution
            .question(engine)
            .and_then(|question| question.note()),
        None
    );
}

#[test]
fn key_urls_belong_to_hosted_presets_and_not_to_compatible_endpoints() {
    use nemoclaw_authoring::ProviderPreset;
    for preset in ProviderPreset::ALL {
        let url = preset.key_url();
        assert_eq!(
            url.is_none(),
            matches!(
                preset,
                ProviderPreset::OpenAiCompatible | ProviderPreset::AnthropicCompatible
            ),
            "{}",
            preset.id()
        );
        if let Some(url) = url {
            assert!(url.starts_with("https://"), "{}", preset.id());
        }
    }
}
