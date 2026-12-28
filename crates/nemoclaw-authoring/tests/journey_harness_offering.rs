// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! A journey can offer a curated subset of the catalog's harnesses.

use nemoclaw_authoring::{Capabilities, JourneyDefinition, PartialDocument};
use serde_json::{Value, json};

const HARNESS: &str = "/spec/sandboxes/assistant/harness/kind";
const OPENCLAW: &str = "nvidia.fabric.openclaw";
const HERMES: &str = "nvidia.fabric.hermes";
const CLAUDE: &str = "nvidia.fabric.claude";

fn template(harness: &str) -> Value {
    let mut values: Value =
        serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    values["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!(harness);
    values
}

fn definition(values: Value) -> JourneyDefinition {
    JourneyDefinition::new(
        "offering",
        PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap(),
    )
    .ask([HARNESS])
}

fn menu(definition: &JourneyDefinition, capabilities: &Capabilities) -> Vec<Value> {
    let state = definition.start(capabilities).unwrap();
    let resolution = state.resolve(capabilities).unwrap();
    resolution.question(HARNESS).unwrap().choices().to_vec()
}

#[test]
fn offered_harnesses_replace_the_catalog_menu_in_the_offered_order() {
    let capabilities = Capabilities::available();
    let definition = definition(template(OPENCLAW)).offer_harnesses([OPENCLAW, HERMES]);
    assert_eq!(
        menu(&definition, &capabilities),
        [json!(OPENCLAW), json!(HERMES)]
    );
}

#[test]
fn a_definition_without_an_offering_keeps_every_catalog_harness() {
    let capabilities = Capabilities::available();
    let all: Vec<Value> = capabilities
        .harnesses()
        .iter()
        .map(|kind| json!(kind.as_str()))
        .collect();
    assert_eq!(menu(&definition(template(OPENCLAW)), &capabilities), all);
}

#[test]
fn a_template_harness_outside_the_offering_stays_suggested_and_joins_the_menu() {
    let capabilities = Capabilities::available();
    let definition = definition(template(CLAUDE)).offer_harnesses([OPENCLAW, HERMES]);
    let state = definition.start(&capabilities).unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let question = resolution.question(HARNESS).unwrap();
    assert_eq!(question.suggestion(), Some(&json!(CLAUDE)));
    assert_eq!(
        question.choices(),
        [json!(OPENCLAW), json!(HERMES), json!(CLAUDE)]
    );
}

#[test]
fn an_offered_harness_the_catalog_lacks_is_kept_with_a_warning_and_not_listed() {
    let capabilities = Capabilities::available();
    let definition =
        definition(template(OPENCLAW)).offer_harnesses([OPENCLAW, "nvidia.fabric.missing"]);
    assert_eq!(menu(&definition, &capabilities), [json!(OPENCLAW)]);
    let state = definition.start(&capabilities).unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    assert!(
        resolution
            .warnings()
            .iter()
            .any(|warning| warning.contains("nvidia.fabric.missing")),
        "{:?}",
        resolution.warnings()
    );
}

#[test]
fn an_empty_offering_is_rejected() {
    let capabilities = Capabilities::available();
    let empty: [&str; 0] = [];
    assert!(
        definition(template(OPENCLAW))
            .offer_harnesses(empty)
            .start(&capabilities)
            .is_err()
    );
}

#[test]
fn the_tree_preview_lists_only_the_offered_harnesses() {
    let capabilities = Capabilities::available();
    let tree = definition(template(OPENCLAW))
        .offer_harnesses([OPENCLAW, HERMES])
        .print_tree(&capabilities)
        .unwrap();
    assert!(tree.contains(HERMES), "{tree}");
    assert!(!tree.contains(CLAUDE), "{tree}");
}

const PI: &str = "nvidia.fabric.pi";

const SETTINGS: &str = "/spec/sandboxes/assistant/harness/settings";
const OVERRIDES: &str = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides";

/// A harness's starting values apply when the person chooses it and leave
/// with it, and its settings return when they choose it again.
#[test]
fn choosing_a_harness_applies_its_starting_values() {
    let capabilities = Capabilities::available();
    let pi = json!({"sdk": {"enabled": false}, "interfaces": {"terminal": {}}});
    let input = format!("{OVERRIDES}/extensions/input");
    let mut state = definition(template(OPENCLAW))
        .offer_harnesses([OPENCLAW, PI])
        .harness_values(
            PI,
            [(SETTINGS, pi.clone()), (input.as_str(), json!(["text"]))],
        )
        .start(&capabilities)
        .unwrap();
    assert_eq!(state.values().pointer(SETTINGS), None);
    state
        .answer(&capabilities, HARNESS, Some(json!(PI)))
        .unwrap();
    assert_eq!(state.values().pointer(SETTINGS), Some(&pi));
    assert_eq!(state.values().pointer(&input), Some(&json!(["text"])));
    state
        .answer(&capabilities, HARNESS, Some(json!(OPENCLAW)))
        .unwrap();
    assert_eq!(state.values().pointer(SETTINGS), None);
    assert_eq!(state.values().pointer(&input), None);
    state
        .answer(&capabilities, HARNESS, Some(json!(PI)))
        .unwrap();
    assert_eq!(state.values().pointer(SETTINGS), Some(&pi));
    assert_eq!(state.values().pointer(&input), Some(&json!(["text"])));
}

/// A template that names the harness keeps its own values.
#[test]
fn a_template_harness_keeps_its_own_values() {
    let capabilities = Capabilities::available();
    let mut values = template(PI);
    values["spec"]["sandboxes"]["assistant"]["harness"]["settings"] =
        json!({"sdk": {"enabled": true}});
    let state = definition(values)
        .harness_values(
            PI,
            [(
                SETTINGS,
                json!({"sdk": {"enabled": false}, "interfaces": {"terminal": {}}}),
            )],
        )
        .start(&capabilities)
        .unwrap();
    assert_eq!(
        state.values().pointer(SETTINGS),
        Some(&json!({"sdk": {"enabled": true}}))
    );
}

fn asked(state: &nemoclaw_authoring::JourneyState, capabilities: &Capabilities) -> Vec<String> {
    state
        .resolve(capabilities)
        .unwrap()
        .questions()
        .iter()
        .map(|question| question.id().to_owned())
        .filter(|id| id.starts_with(OVERRIDES))
        .collect()
}

/// Fields asked for one harness are asked only while it is the chosen one.
#[test]
fn harness_fields_are_asked_only_while_that_harness_is_chosen() {
    let capabilities = Capabilities::available();
    let max_tokens = format!("{OVERRIDES}/maxTokens");
    let mut state = definition(template(OPENCLAW))
        .offer_harnesses([OPENCLAW, PI])
        .ask_for_harness(PI, [max_tokens.clone()])
        .start(&capabilities)
        .unwrap();
    assert!(asked(&state, &capabilities).is_empty());
    state
        .answer(&capabilities, HARNESS, Some(json!(PI)))
        .unwrap();
    assert_eq!(
        asked(&state, &capabilities),
        std::slice::from_ref(&max_tokens)
    );
    state
        .answer(&capabilities, &max_tokens, Some(json!(8192)))
        .unwrap();
    assert!(asked(&state, &capabilities).is_empty());
    state
        .answer(&capabilities, HARNESS, Some(json!(OPENCLAW)))
        .unwrap();
    assert!(asked(&state, &capabilities).is_empty());
}

/// A route's model extension is checked against the chosen adapter's schema
/// for it, which the SDK leaves open.
#[test]
fn an_asked_model_extension_takes_the_adapters_schema() {
    let capabilities = Capabilities::available();
    let context_window = format!("{OVERRIDES}/extensions/context_window");
    let mut state = definition(template(PI))
        .ask([context_window.clone()])
        .start(&capabilities)
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let question = resolution.question(&context_window).unwrap();
    assert_eq!(question.schema()["type"], "integer");
    assert!(
        state
            .answer(&capabilities, &context_window, Some(json!(0)))
            .is_err()
    );
    state
        .answer(&capabilities, &context_window, Some(json!(131072)))
        .unwrap();
    assert_eq!(
        state.values().pointer(&context_window),
        Some(&json!(131072))
    );
}

/// Only the adapter knows which models need an extension, so an asked one can
/// be left out.
#[test]
fn an_asked_model_extension_is_optional() {
    let capabilities = Capabilities::available();
    let context_window = format!("{OVERRIDES}/extensions/context_window");
    let state = definition(template(PI))
        .ask([context_window.clone()])
        .start(&capabilities)
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    assert!(resolution.question(&context_window).unwrap().omittable());
}

/// A route's limits describe its model, so they are asked after it.
#[test]
fn a_routes_override_fields_follow_its_model() {
    let capabilities = Capabilities::available();
    let max_tokens = format!("{OVERRIDES}/maxTokens");
    let state = definition(template(PI))
        .ask([max_tokens.clone()])
        .ask([nemoclaw_authoring::JourneyScope::RouteModels])
        .start(&capabilities)
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let ids: Vec<&str> = resolution
        .questions()
        .iter()
        .map(|question| question.id())
        .collect();
    let position = |id: &str| ids.iter().position(|candidate| *candidate == id);
    let model = position(&format!("{OVERRIDES}/model")).expect("model asked");
    assert!(
        position(&max_tokens).expect("limit asked") > model,
        "{ids:?}"
    );
}
