// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::{
    app::JourneyWizard,
    labels::{label, terminal_text},
    logo::BrandImage,
    terminal::{
        KeyAction, accept_review, agent_images_probe, ask_target, check_express, credential_probe,
        discover_before_input, host_pending, image_probe, key_action, local_engine_probe,
        model_catalog_probe, paste_action, prepare_before_input, runtime_images_probe,
    },
};
use crate::{Source, load_journey};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use nemoclaw_authoring::{
    Capabilities, JourneyDefinition, JourneyQuestionKind, PartialDocument, TargetPrerequisite,
    discovery_queries, inference_request_for_document,
};
use nemoclaw_sdk::discovery::DiscoveryObservations;
use nemoclaw_sdk::{
    CancellationToken, Error,
    config::{ComputeDriver, Document},
    discovery::{
        AgentImagesObservation, AgentImagesRequest, CredentialRequest, DiscoveryObservation,
        DiscoveryQuery, DiscoveryRequest, EngineObservation, FabricObservation, GatewayObservation,
        ObservationStatus, RuntimeImagesObservation,
    },
    hardware_discovery::HardwareObservation,
    inference_discovery::{CredentialObservation, EndpointObservation},
};
use ratatui::{Terminal, backend::TestBackend};
use serde_json::Value;

#[test]
fn a_tall_terminal_keeps_the_full_wordmark_on_questions() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    let mut terminal = Terminal::new(TestBackend::new(120, 50)).unwrap();
    terminal.draw(|frame| wizard.render(frame)).unwrap();
    let screen = terminal.backend().to_string();
    assert!(screen.contains("███╗"), "missing wordmark: {screen}");
    assert!(
        screen
            .chars()
            .any(|character| ('\u{2800}'..='\u{28ff}').contains(&character)),
        "missing the prior logo texture: {screen}"
    );
}

#[test]
fn a_short_terminal_and_the_review_show_a_one_line_wordmark() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    let question = screen(&wizard, 120, 40);
    assert!(!question.contains("███╗"), "{question}");
    assert!(
        question.lines().next().unwrap().contains("NEMOCLAW"),
        "{question}"
    );
    let mut review = reviewing_wizard(unverified_engine());
    let tall = screen(&review, 120, 80);
    assert!(tall.contains("███╗"), "{tall}");
    review.toggle_configuration();
    let expanded = screen(&review, 120, 80);
    assert!(expanded.contains("███╗"), "{expanded}");
}

#[test]
fn compatible_terminal_keeps_the_brand_image_beside_the_wordmark() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let wizard = JourneyWizard::new(capabilities, state);
    for (height, beside) in [(50, "██╔██╗"), (30, "NEMOCLAW")] {
        let mut terminal = Terminal::new(TestBackend::new(120, height)).unwrap();
        terminal
            .draw(|frame| wizard.render_with_brand(frame, Some(BrandImage::from_id(0x12_34_56))))
            .unwrap();
        let screen = terminal.backend().to_string();
        assert!(
            screen
                .lines()
                .any(|line| line.contains('\u{10eeee}') && line.contains(beside)),
            "{screen}"
        );
        // Both rows of the image are placed.
        assert_eq!(
            screen
                .lines()
                .filter(|line| line.contains('\u{10eeee}'))
                .count(),
            2,
            "{screen}"
        );
    }
}

#[test]
fn narrow_terminal_asks_for_resize_instead_of_clipping_questions() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    let mut terminal = Terminal::new(TestBackend::new(70, 20)).unwrap();
    terminal.draw(|frame| wizard.render(frame)).unwrap();
    let screen = terminal.backend().to_string();
    assert!(screen.contains("Resize to continue."), "{screen}");
    assert!(!screen.contains("Deployment name"), "{screen}");
}

#[test]
fn review_scroll_reveals_later_yaml_without_changing_the_document() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    for _ in 0..40 {
        wizard.advance();
        if wizard.accepted {
            break;
        }
    }
    assert!(wizard.accepted);
    wizard.toggle_configuration();
    let before_document = wizard.document().unwrap().yaml().unwrap();
    let mut terminal = Terminal::new(TestBackend::new(100, 24)).unwrap();
    terminal.draw(|frame| wizard.render(frame)).unwrap();
    let first = terminal.backend().to_string();
    for _ in 0..12 {
        wizard.next();
    }
    terminal.draw(|frame| wizard.render(frame)).unwrap();
    let later = terminal.backend().to_string();
    assert_ne!(first, later, "review did not scroll");
    assert_eq!(wizard.document().unwrap().yaml().unwrap(), before_document);
}

#[test]
fn external_terminal_text_escapes_controls_without_changing_the_value() {
    let value = "fixture\u{1b}[31m\n\u{202e}agent";
    assert_eq!(terminal_text(value), "fixture\\u{1b}[31m\\n\\u{202e}agent");
    assert_eq!(value, "fixture\u{1b}[31m\n\u{202e}agent");
}

#[test]
fn root_adapter_alternatives_accept_json_object_input() {
    use nemoclaw_sdk::fabric_catalog::FabricCatalog;

    let mut catalog = FabricCatalog::bundled();
    let mut adapter = catalog.adapters[0].clone();
    adapter.descriptor["adapter_id"] = serde_json::json!("fixture-root-agent");
    adapter.descriptor["settings_schema"] = serde_json::json!({
        "oneOf": [
            {"type":"object", "properties":{"token":{"type":"string"}}, "required":["token"], "additionalProperties":false},
            {"type":"object", "properties":{"port":{"type":"integer"}}, "required":["port"], "additionalProperties":false}
        ]
    });
    catalog.adapters = vec![adapter];
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    values["spec"]["sandboxes"]["assistant"]["harness"]["kind"] =
        serde_json::json!("fixture-root-agent");
    values["spec"]["sandboxes"]["assistant"]["harness"]
        .as_object_mut()
        .unwrap()
        .remove("settings");
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let state = JourneyDefinition::new("root-alternatives", base)
        .start(&capabilities)
        .unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state);
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), "adapter:fixture-root-agent:");
    assert_eq!(label(&question), "Adapter settings");
    wizard.input = r#"{"port":443}"#.into();
    assert_eq!(
        wizard.answer_from_input(&question).unwrap(),
        Some(serde_json::json!({"port":443}))
    );
}

#[cfg(unix)]
#[test]
fn the_ngc_key_file_is_checked_on_this_machine_before_it_is_accepted() {
    use nemoclaw_authoring::{LOCAL_NIM, LocalNimHost, NIM_MODELS};
    use std::os::unix::fs::PermissionsExt;

    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    let mut state = JourneyDefinition::new("nim", base)
        .ask(["inference:preset"])
        .ask([nemoclaw_authoring::JourneyScope::DeploymentFields])
        .start(&capabilities)
        .unwrap();
    state.offer_local_nim(LocalNimHost::Read {
        gpu: None,
        models: NIM_MODELS
            .iter()
            .map(|model| (model.name.to_owned(), None))
            .collect(),
    });
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(serde_json::json!(LOCAL_NIM)),
        )
        .unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    wizard.check_host_files = true;
    let id = "/spec/services/local-nim/ngcCredential/file";
    wizard.submit(Some(serde_json::json!(NIM_IMAGE))).unwrap();
    let at_key_question = |wizard: &JourneyWizard| {
        wizard
            .question()
            .unwrap()
            .is_some_and(|question| question.id() == id)
    };
    assert!(
        at_key_question(&wizard),
        "{:?}",
        wizard.question().unwrap().map(|q| q.id().to_owned())
    );

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ngc-key");
    wizard.input = path.display().to_string();
    wizard.advance();
    assert_eq!(
        wizard.error.as_deref(),
        Some(
            format!(
                "{} doesn't exist. Save your NGC API key in a file on this machine and give its path.",
                path.display()
            )
            .as_str()
        )
    );
    assert!(
        at_key_question(&wizard),
        "a missing key file isn't accepted"
    );

    std::fs::write(&path, "nvapi-0123456789abcdef\n").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    wizard.input = path.display().to_string();
    wizard.advance();
    assert_eq!(wizard.error, None);
    assert!(!at_key_question(&wizard), "a readable key file is accepted");
}

#[test]
fn a_field_that_takes_text_or_an_object_accepts_plain_text() {
    use nemoclaw_authoring::{JourneyScope, LOCAL_NIM, LocalNimHost, NIM_MODELS};

    // A NIM service's `authentication` is `bearer` or an object; Enter on its
    // `bearer` suggestion, or typing it, must not be read as JSON.
    let capabilities = Capabilities::available();
    let base = || {
        PartialDocument::from_yaml(include_bytes!(
            "../../../../examples/onboarding/openclaw.yaml"
        ))
        .unwrap()
    };
    let mut chosen = JourneyDefinition::new("nim", base())
        .ask(["inference:preset"])
        .start(&capabilities)
        .unwrap();
    chosen.offer_local_nim(LocalNimHost::Read {
        gpu: None,
        models: NIM_MODELS
            .iter()
            .map(|model| (model.name.to_owned(), None))
            .collect(),
    });
    chosen
        .answer(
            &capabilities,
            "inference:preset",
            Some(serde_json::json!(LOCAL_NIM)),
        )
        .unwrap();
    let template = PartialDocument::from_yaml(chosen.values().to_string().as_bytes()).unwrap();
    let state = JourneyDefinition::new("template-nim", template)
        .ask([JourneyScope::DeploymentFields])
        .start(&capabilities)
        .unwrap();
    let id = "/spec/services/local-nim/authentication";
    let question = state
        .resolve(&capabilities)
        .unwrap()
        .question(id)
        .cloned()
        .expect("a template's NIM authentication is asked");
    assert_eq!(question.suggestion(), Some(&serde_json::json!("bearer")));
    let mut wizard = JourneyWizard::new(capabilities, state);
    assert_eq!(
        wizard.answer_from_input(&question).unwrap(),
        Some(serde_json::json!("bearer")),
        "Enter accepts the suggestion"
    );
    wizard.input = "bearer".into();
    assert_eq!(
        wizard.answer_from_input(&question).unwrap(),
        Some(serde_json::json!("bearer"))
    );
}

#[test]
fn enter_on_a_suggestion_keeps_its_type() {
    use nemoclaw_authoring::{JourneyScope, LOCAL_NIM, LocalNimHost, NIM_MODELS};

    // The Llama NIM's `tools_in_user_message: false` has no declared type;
    // saved as the text "false", the chat template reads it as true.
    let capabilities = Capabilities::available();
    let mut chosen = JourneyDefinition::new(
        "nim",
        PartialDocument::from_yaml(include_bytes!(
            "../../../../examples/onboarding/openclaw.yaml"
        ))
        .unwrap(),
    )
    .ask(["inference:preset"])
    .start(&capabilities)
    .unwrap();
    chosen.offer_local_nim(LocalNimHost::Read {
        gpu: None,
        models: NIM_MODELS
            .iter()
            .map(|model| (model.name.to_owned(), None))
            .collect(),
    });
    chosen
        .answer(
            &capabilities,
            "inference:preset",
            Some(serde_json::json!(LOCAL_NIM)),
        )
        .unwrap();
    let mut values = chosen.values().clone();
    values["spec"]["services"]["local-nim"]["model"]["chatTemplateKwargs"] =
        serde_json::json!({"tools_in_user_message": false});
    let state = JourneyDefinition::new(
        "template-nim",
        PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap(),
    )
    .ask([JourneyScope::DeploymentFields])
    .start(&capabilities)
    .unwrap();
    let id = "/spec/services/local-nim/model/chatTemplateKwargs/tools_in_user_message";
    let question = state
        .resolve(&capabilities)
        .unwrap()
        .question(id)
        .cloned()
        .expect("a template's NIM chat template setting is asked");
    let wizard = JourneyWizard::new(capabilities, state);
    assert_eq!(
        wizard.answer_from_input(&question).unwrap(),
        Some(serde_json::json!(false))
    );
}

#[test]
fn resolver_failure_is_not_reported_as_a_finished_questionnaire() {
    use nemoclaw_sdk::fabric_catalog::FabricCatalog;

    let mut catalog = FabricCatalog::bundled();
    let mut first = catalog.adapters[0].clone();
    first.descriptor["adapter_id"] = serde_json::json!("fixture-schema-agent");
    first.descriptor["settings_schema"] =
        serde_json::json!({"type":"object","properties":{"a":{"type":"string"}}});
    let mut second = first.clone();
    second.descriptor["settings_schema"] =
        serde_json::json!({"type":"object","properties":{"b":{"type":"boolean"}}});
    catalog.adapters = vec![first, second];
    let capabilities = Capabilities::from_catalog(&catalog);
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    values["spec"]["sandboxes"]["assistant"]["harness"]["kind"] =
        serde_json::json!("fixture-schema-agent");
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let state = JourneyDefinition::new("conflicting-descriptors", base)
        .start(&capabilities)
        .unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state);
    assert!(wizard.question().is_err());
    wizard.started = true;
    wizard.advance();
    assert!(!wizard.accepted);
    assert!(
        wizard
            .error
            .as_deref()
            .unwrap()
            .contains("ambiguous setting schemas")
    );
    wizard.next();
    wizard.previous();
    let mut terminal = Terminal::new(TestBackend::new(160, 30)).unwrap();
    terminal.draw(|frame| wizard.render(frame)).unwrap();
    let screen = terminal.backend().to_string();
    assert!(
        screen.contains("Press ← to go back"),
        "missing recovery hint: {screen}"
    );
}

#[test]
fn configured_target_prerequisite_blocks_save_until_observed() {
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    let state = JourneyDefinition::new("target-gated", base)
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
        .require_target([TargetPrerequisite::EngineAndImageCompatible])
        .start(&capabilities)
        .unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    assert!(wizard.question().unwrap().is_none());
    wizard.advance();
    assert!(!wizard.accepted);
    assert_eq!(wizard.error, None);
    assert!(
        flat(&screen(&wizard, 100, 30)).contains("Target compatibility"),
        "the review must say what it waits for"
    );
}

#[test]
fn wizard_uses_the_shared_resolver_for_an_sdk_form_choice() {
    let capabilities = Capabilities::available();
    let mut values: serde_json::Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    values["spec"]["sandboxes"]["assistant"]["agent"]
        .as_object_mut()
        .unwrap()
        .remove("inference");
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let state = JourneyDefinition::new("agent-form", base)
        .start(&capabilities)
        .unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state);
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), "form:/spec/sandboxes/assistant/agent");
    assert_eq!(label(&question), "Choose agent form");
    wizard
        .submit(Some(serde_json::json!("inferenceRef")))
        .unwrap();
    assert_eq!(
        wizard.question().unwrap().unwrap().id(),
        "/spec/sandboxes/assistant/agent/inferenceRef"
    );
}

#[test]
fn enter_uses_the_supplied_choice_suggestion() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.advance();
    assert_eq!(
        wizard.question().unwrap().unwrap().id(),
        "/spec/sandboxes/assistant/harness/kind"
    );
    wizard.advance();
    assert_eq!(
        wizard
            .state()
            .values()
            .pointer("/spec/sandboxes/assistant/harness/kind"),
        Some(&serde_json::json!("nvidia.fabric.openclaw"))
    );
}

#[test]
fn back_restores_the_previous_answer_without_rewriting_the_template() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let harness = "/spec/sandboxes/assistant/harness/kind";
    let original = state.values().pointer(harness).cloned();
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard
        .submit(Some(serde_json::json!("nvidia.fabric.hermes")))
        .unwrap();
    assert_eq!(wizard.question().unwrap().unwrap().id(), "/metadata/name");
    wizard.back();
    assert_eq!(wizard.question().unwrap().unwrap().id(), harness);
    assert_eq!(wizard.state().values().pointer(harness), original.as_ref());
}

/// A template's sandbox keeps its name. The harness question holds that name
/// and keeps its friendly text.
#[test]
fn a_template_sandbox_keeps_its_name_in_questions_and_text() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("template.yaml");
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    let sandboxes = values["spec"]["sandboxes"].as_object_mut().unwrap();
    let sandbox = sandboxes.remove("assistant").unwrap();
    sandboxes.insert("reviewer".into(), sandbox);
    std::fs::write(&path, serde_json::to_vec(&values).unwrap()).unwrap();
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Template(&path), &capabilities).unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state);
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), "/spec/sandboxes/reviewer/harness/kind");
    assert_eq!(
        super::labels::title(&question),
        "Which agent do you want to run?"
    );
    wizard
        .submit(Some(serde_json::json!("nvidia.fabric.hermes")))
        .unwrap();
    let sandboxes = wizard.state().values()["spec"]["sandboxes"]
        .as_object()
        .unwrap();
    assert_eq!(sandboxes.keys().collect::<Vec<_>>(), ["reviewer"]);
    assert_eq!(
        sandboxes["reviewer"]["harness"]["kind"],
        "nvidia.fabric.hermes"
    );
}

#[test]
fn optional_question_can_be_omitted_through_the_new_wizard() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    for _ in 0..30 {
        if wizard
            .question()
            .unwrap()
            .is_some_and(|question| question.omittable())
        {
            let id = wizard.question().unwrap().unwrap().id().to_owned();
            wizard.submit(None).unwrap();
            assert_eq!(
                wizard.state().decision_status(&id),
                nemoclaw_authoring::DecisionStatus::Omitted
            );
            return;
        }
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    panic!("the default journey has no optional question");
}

#[test]
fn default_path_reaches_a_valid_document_through_the_new_wizard() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    for _ in 0..40 {
        wizard.advance();
        if wizard.accepted {
            break;
        }
        assert!(
            wizard.error.is_none(),
            "question={:?} error={:?}",
            wizard
                .question()
                .unwrap()
                .map(|question| question.id().to_owned()),
            wizard.error
        );
    }
    assert!(
        wizard.accepted,
        "remaining={:?}",
        wizard
            .question()
            .unwrap()
            .map(|question| question.id().to_owned())
    );
    assert!(wizard.document().is_ok());
}

/// The agent image the tests type, since no default image exists to suggest.
/// It isn't the all-zero placeholder digest, which onboarding refuses.
const AGENT_IMAGE: &str =
    "nc-fabric@sha256:6666666666666666666666666666666666666666666666666666666666666666";

/// The default journey with the agent image answered, since the journey has no
/// default image to suggest.
fn load_defaults(capabilities: &Capabilities) -> nemoclaw_authoring::JourneyState {
    let mut state = load_journey(Source::Defaults, capabilities).unwrap();
    state
        .answer(
            capabilities,
            "/spec/sandboxes/assistant/image/ref",
            Some(serde_json::json!(AGENT_IMAGE)),
        )
        .unwrap();
    state
}

/// Accept every suggestion, type the agent image the journey cannot suggest,
/// and return the questions in the order asked.
fn questions_until_review(wizard: &mut JourneyWizard) -> Vec<String> {
    wizard.started = true;
    let mut asked = Vec::new();
    for _ in 0..40 {
        if let Some(question) = wizard.question().unwrap() {
            asked.push(question.id().to_owned());
            if question.id().ends_with("/image/ref") {
                wizard.submit(Some(serde_json::json!(AGENT_IMAGE))).unwrap();
                if wizard.accepted {
                    return asked;
                }
                continue;
            }
        }
        wizard.advance();
        assert!(wizard.error.is_none(), "{asked:?}: {:?}", wizard.error);
        if wizard.accepted {
            return asked;
        }
    }
    panic!("the journey did not reach review: {asked:?}");
}

#[test]
fn default_journey_asks_route_choices_and_leaves_adapter_settings_at_their_defaults() {
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state);
    assert_eq!(
        questions_until_review(&mut wizard),
        [
            "/spec/sandboxes/assistant/harness/kind",
            "/metadata/name",
            "/spec/gateway/target",
            "inference:preset",
            "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model",
            "/spec/sandboxes/assistant/image/ref",
            "network:tier",
            "network:presets",
            "/spec/gateway/target/docker/engine",
        ]
    );
}

/// The default journey on a machine whose one Docker engine answered as `status`.
async fn wizard_with_one_docker_engine(
    status: nemoclaw_sdk::discovery::ObservationStatus,
) -> JourneyWizard {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let candidate = DiscoveryRequest {
        engine: "unix:///home/me/.colima/docker.sock".into(),
        compute_driver: ComputeDriver::Docker,
    };
    let mut wizard =
        JourneyWizard::new(capabilities, state).with_local_engine_candidates(vec![candidate]);
    let queries = local_engine_probe(&wizard);
    let reply = async move |queries: Vec<DiscoveryQuery>, _: &CancellationToken| {
        let mut observed = DiscoveryObservations::new();
        for query in queries {
            observed.record(
                query,
                DiscoveryObservation::Engine(engine_observation(status)),
            );
        }
        Ok(observed)
    };
    assert!(
        ask_target(
            &mut wizard,
            reply,
            queries,
            &CancellationToken::new(),
            &mut std::collections::VecDeque::new(),
            || Ok(None),
        )
        .await
        .unwrap()
    );
    wizard
}

#[tokio::test]
async fn the_only_engine_that_answered_is_recorded_without_asking_for_its_socket() {
    use nemoclaw_sdk::discovery::ObservationStatus;
    let mut wizard = wizard_with_one_docker_engine(ObservationStatus::Available).await;
    let asked = questions_until_review(&mut wizard);
    let engine = "/spec/gateway/target/docker/engine";
    assert!(!asked.iter().any(|id| id == engine), "{asked:?}");
    let saved: Value = serde_saphyr::from_str(&wizard.saved_yaml().unwrap()).unwrap();
    assert_eq!(
        saved.pointer(engine),
        Some(&serde_json::json!("unix:///home/me/.colima/docker.sock"))
    );
    wizard.accepted = false;
    wizard.toggle_configuration();
    assert!(
        screen(&wizard, 160, 120).contains("engine: unix:///home/me/.colima/docker.sock"),
        "the review shows the engine it recorded"
    );
}

#[test]
fn a_hermes_run_is_named_after_its_agent() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), "/spec/sandboxes/assistant/harness/kind");
    wizard.selected = question
        .choices()
        .iter()
        .position(|choice| choice == "nvidia.fabric.hermes")
        .unwrap();
    wizard.selection_changed = true;
    wizard.advance();
    let name = wizard.question().unwrap().unwrap();
    assert_eq!(name.id(), "/metadata/name");
    assert_eq!(name.suggestion(), Some(&serde_json::json!("hermes")));
    questions_until_review(&mut wizard);
    let saved: Value = serde_saphyr::from_str(&wizard.saved_yaml().unwrap()).unwrap();
    assert_eq!(saved["metadata"]["name"], "hermes");
}

#[test]
fn review_names_the_default_balanced_tier_without_saving_a_tier() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    questions_until_review(&mut wizard);
    let yaml = wizard.saved_yaml().unwrap();
    assert!(!yaml.contains("tier"), "{yaml}");
    wizard.accepted = false;
    let screen = flat(&screen(&wizard, 160, 120));
    assert!(
        screen.contains("Internet Balanced — the model endpoint, plus "),
        "{screen}"
    );
    // The summary comes before the YAML, where the review opens.
    wizard.toggle_configuration();
    let lines = review_text(&wizard);
    let internet = lines.iter().position(|line| line.contains("Internet"));
    let yaml = lines
        .iter()
        .position(|line| line.starts_with("│ apiVersion:"));
    assert!(internet.is_some() && internet < yaml, "{lines:#?}");
}

#[test]
fn review_repeats_why_release_images_were_unavailable() {
    let mut wizard = reviewing_wizard_with("nvidia.fabric.openclaw");
    wizard.release_warning =
        Some("Release image suggestions are unavailable for v0.1.2: offline.".into());
    let text = review_text(&wizard).join("\n");
    assert!(
        text.contains("Release image suggestions are unavailable for v0.1.2: offline."),
        "{text}"
    );
}

/// The review's lines as plain text.
fn review_text(wizard: &JourneyWizard) -> Vec<String> {
    wizard
        .review_lines(u16::MAX)
        .iter()
        .map(|line| line.to_string())
        .collect()
}

/// The review of the default journey with `harness`, saving to
/// `deployment.yaml`. This machine answered for no engine.
fn reviewing_wizard_with(harness: &str) -> JourneyWizard {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state)
        .with_local_engine_candidates(vec![])
        .with_output("deployment.yaml".into());
    wizard.started = true;
    wizard.submit(Some(serde_json::json!(harness))).unwrap();
    questions_until_review(&mut wizard);
    wizard.accepted = false;
    wizard
}

/// The review of the journey `path` starts. This machine answered for no engine.
fn reviewing_template(path: &std::path::Path) -> JourneyWizard {
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Template(path), &capabilities).unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state).with_local_engine_candidates(vec![]);
    questions_until_review(&mut wizard);
    wizard.accepted = false;
    wizard
}

#[test]
fn at_120x40_the_review_shows_the_agent_model_and_image_without_scrolling() {
    let wizard = reviewing_wizard_with("nvidia.fabric.hermes");
    let screen = screen(&wizard, 120, 40);
    let text = flat(&screen);
    for row in [
        "Agent Hermes",
        "Name hermes",
        "Runtime Docker on this machine",
        "Provider NVIDIA Endpoints",
        "Model nvidia/nemotron-3.5-super-vl-120b-a12b",
        "Image nc-fabric",
        "Internet Balanced — the model endpoint, plus ",
        "Ready to set up hermes",
        "Next: when you run apply, we'll ask for NVIDIA_API_KEY",
        "Show YAML",
        "Press Enter to save to deployment.yaml.",
    ] {
        assert!(text.contains(row), "{row:?} is not on screen: {screen}");
    }
    assert!(
        text.find("Image nc-fabric") < text.find("Show YAML"),
        "{screen}"
    );
    // The saved file's details stay in the YAML, not the summary.
    let summary = &text[..text.find("Show YAML").unwrap()];
    for detail in ["unix://", "managed", "uid"] {
        assert!(!summary.contains(detail), "{detail:?} in {summary}");
    }
}

#[test]
fn the_configuration_file_opens_under_the_summary_as_the_saved_yaml() {
    let mut wizard = reviewing_wizard_with("nvidia.fabric.openclaw");
    let saved = wizard.saved_yaml().unwrap();
    assert!(saved.contains("uid: "), "{saved}");
    // Collapsed, the review names the file and how to open it.
    let collapsed = review_text(&wizard);
    let heading = collapsed
        .iter()
        .position(|line| line.starts_with("▸ Show YAML"))
        .expect("Show YAML heading");
    assert!(
        collapsed[heading].contains("Tab shows it"),
        "{collapsed:#?}"
    );
    assert!(
        !collapsed.iter().any(|line| line.contains("apiVersion")),
        "{collapsed:#?}"
    );
    wizard.press(key(KeyCode::Tab));
    let open = review_text(&wizard);
    assert!(open[heading].starts_with("▾ Show YAML"), "{open:#?}");
    let file = open[heading + 1..heading + 1 + saved.lines().count()]
        .iter()
        .map(|line| {
            line.strip_prefix("│ ")
                .unwrap_or_else(|| panic!("{line:?}"))
        })
        .collect::<Vec<_>>();
    assert_eq!(file, saved.lines().collect::<Vec<_>>());
    assert_eq!(open[heading + 1 + saved.lines().count()], "╰─");
}

#[test]
fn a_template_with_an_api_and_grants_summarizes_both() {
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    values["spec"]["integrations"] = serde_json::json!({
        "search": {
            "kind": "api",
            "endpoints": ["https://api.search.brave.com"],
            "credential": {"env": "BRAVE_API_KEY"},
            "authStyle": "header",
            "headerName": "X-Subscription-Token",
            "rules": [{"allow": {"method": "GET", "path": "/res/v1/web/search"}}]
        }
    });
    let sandbox = &mut values["spec"]["sandboxes"]["assistant"];
    sandbox["harness"]["kind"] = serde_json::json!("nvidia.fabric.hermes");
    sandbox["agent"]["integrationRefs"] = serde_json::json!(["search"]);
    sandbox["network"] = serde_json::json!({
        "tier": "isolated",
        "grants": {"documentation": {"endpoints": [{"host": "docs.example.com", "port": 443}]}}
    });
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("template.yaml");
    std::fs::write(&path, serde_json::to_vec(&values).unwrap()).unwrap();
    let wizard = reviewing_template(&path);
    let text = flat(&screen(&wizard, 160, 60));
    assert!(text.contains("ask for BRAVE_API_KEY"), "{text}");
    assert!(
        text.contains("Internet Isolated — only the model and API endpoints, plus documentation"),
        "{text}"
    );
}

#[test]
fn a_template_with_referenced_grants_summarizes_them_beside_its_own() {
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    values["spec"]["grants"] = serde_json::json!({
        "github": {"endpoints": [{"host": "api.github.com", "port": 443}]}
    });
    values["spec"]["sandboxes"]["assistant"]["network"] = serde_json::json!({
        "tier": "isolated",
        "grants": {"documentation": {"endpoints": [{"host": "docs.example.com", "port": 443}]}},
        "grantRefs": ["github"]
    });
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("template.yaml");
    std::fs::write(&path, serde_json::to_vec(&values).unwrap()).unwrap();
    let wizard = reviewing_template(&path);
    let text = flat(&screen(&wizard, 160, 60));
    assert!(
        text.contains("Internet Isolated — only the model endpoint, plus documentation and GitHub"),
        "{text}"
    );
}

#[test]
fn the_runtime_menu_names_each_runtime_and_offers_no_omit() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    for _ in 0..5 {
        if wizard
            .question()
            .unwrap()
            .is_some_and(|question| question.id() == "/spec/gateway/target")
        {
            break;
        }
        wizard.advance();
    }
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), "/spec/gateway/target");
    let screen = screen(&wizard, 140, 40);
    for label in ["Docker", "Podman"] {
        assert!(screen.contains(label), "{label}: {screen}");
    }
    for hidden in ["Kubernetes", "OpenShift", "kubernetes"] {
        assert!(!screen.contains(hidden), "{hidden}: {screen}");
    }
    assert!(!screen.contains("Omit"), "{screen}");
    assert!(
        !screen.contains("Ctrl+O"),
        "the footer offers no omit key: {screen}"
    );
    // The last choice is the last runtime; there is nothing after it.
    for _ in 0..10 {
        wizard.next();
    }
    assert_eq!(wizard.choice_index(&question), question.choices().len() - 1);
}

#[test]
fn default_journey_saves_the_reviewed_deployment_without_unasked_sdk_defaults() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    questions_until_review(&mut wizard);
    let yaml = wizard.saved_yaml().unwrap();
    let saved: Value = serde_saphyr::from_str(&yaml).unwrap();
    let docker = saved["spec"]["gateway"]["target"]["docker"]
        .as_object()
        .unwrap();
    assert!(!docker.contains_key("port"), "{yaml}");
    assert!(!docker.contains_key("networkCIDR"), "{yaml}");
    assert_eq!(
        saved.pointer("/spec/sandboxes/assistant/harness/settings"),
        Some(&serde_json::json!({"interfaces": {"dashboard": {"port": 18789}}})),
        "{yaml}"
    );
    assert_eq!(
        Document::parse(yaml.as_bytes()).unwrap(),
        wizard.document().unwrap()
    );
}

#[test]
fn saved_yaml_keeps_the_sdk_field_order_and_values() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    questions_until_review(&mut wizard);
    let saved = wizard.saved_yaml().unwrap();
    let full = wizard.document().unwrap().yaml().unwrap();
    let mut remaining = super::saved::entries(&full).into_iter();
    for entry in super::saved::entries(&saved) {
        assert!(
            remaining.any(|candidate| candidate == entry),
            "{entry:?} is out of the SDK's order or differs:\n{saved}\n---\n{full}"
        );
    }
}

/// Building the saved configuration serializes, reads back, and validates the
/// whole document, so redrawing or scrolling the review reuses it.
#[test]
fn review_builds_the_saved_configuration_once_until_the_journey_changes() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    questions_until_review(&mut wizard);
    wizard.accepted = false;
    screen(&wizard, 100, 24);
    let built = wizard.configurations();
    for _ in 0..3 {
        screen(&wizard, 100, 24);
        wizard.next();
    }
    wizard.saved_yaml().unwrap();
    assert_eq!(wizard.configurations(), built);

    wizard.back();
    questions_until_review(&mut wizard);
    wizard.accepted = false;
    screen(&wizard, 100, 24);
    let rebuilt = wizard.configurations();
    assert!(rebuilt > built);
    screen(&wizard, 100, 24);
    assert_eq!(wizard.configurations(), rebuilt);
}

#[test]
fn a_configuration_that_cannot_be_saved_says_why_and_keeps_the_review_open() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    questions_until_review(&mut wizard);
    wizard.accepted = false;
    wizard.fail_configuration("the saved configuration does not reproduce the reviewed document");
    for (width, height) in [(80, 24), (140, 40)] {
        let screen = screen(&wizard, width, height);
        let text = flat(&screen);
        assert!(
            text.contains("Cannot save: the saved configuration does not reproduce"),
            "{screen}"
        );
        assert!(!text.contains("Enter save"), "{screen}");
    }
    wizard.advance();
    assert!(!wizard.accepted);
    assert!(wizard.saved_yaml().is_err());
}

#[test]
fn a_template_value_is_saved_even_when_it_matches_the_sdk_default() {
    let directory = tempfile::tempdir().unwrap();
    let template = directory.path().join("template.yaml");
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    values["spec"]["gateway"]["target"]["docker"]["port"] = 17681.into();
    std::fs::write(&template, values.to_string()).unwrap();
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Template(&template), &capabilities).unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state);
    questions_until_review(&mut wizard);
    let saved: Value = serde_saphyr::from_str(&wizard.saved_yaml().unwrap()).unwrap();
    assert_eq!(
        saved.pointer("/spec/gateway/target/docker/port"),
        Some(&Value::from(17681))
    );
}

#[test]
fn review_shows_the_configuration_that_will_be_saved() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    questions_until_review(&mut wizard);
    wizard.accepted = false;
    wizard.toggle_configuration();
    let screen = screen(&wizard, 160, 400);
    for line in wizard.saved_yaml().unwrap().lines() {
        assert!(screen.contains(line), "{line:?} is not on screen: {screen}");
    }
    assert!(!screen.contains("networkCIDR"), "{screen}");
}

#[test]
fn another_harness_omits_its_optional_settings_and_asks_required_ones() {
    let capabilities = Capabilities::available();
    let harness = "/spec/sandboxes/assistant/harness/kind";
    let mut state = load_defaults(&capabilities);
    state
        .answer(
            &capabilities,
            harness,
            Some(serde_json::json!("nvidia.fabric.hermes")),
        )
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    assert!(
        resolution
            .questions()
            .iter()
            .all(|question| !question.id().starts_with("adapter:")),
        "{:?}",
        resolution.questions()
    );
    // A template's harness outside the offering joins the menu for its run.
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("template.yaml");
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    values["spec"]["sandboxes"]["assistant"]["harness"]["kind"] =
        serde_json::json!("nvidia.fabric.remote-agent");
    std::fs::write(&path, serde_json::to_vec(&values).unwrap()).unwrap();
    let mut state = load_journey(Source::Template(&path), &capabilities).unwrap();
    state
        .answer(
            &capabilities,
            harness,
            Some(serde_json::json!("nvidia.fabric.remote-agent")),
        )
        .unwrap();
    let adapter_questions = state
        .resolve(&capabilities)
        .unwrap()
        .questions()
        .iter()
        .filter(|question| question.id().starts_with("adapter:"))
        .map(|question| question.id().to_owned())
        .collect::<Vec<_>>();
    assert_eq!(
        adapter_questions,
        ["adapter:nvidia.fabric.remote-agent:/base_url"]
    );
}

/// Lines of the review section listing template values kept by omission.
fn from_template_section(wizard: &JourneyWizard) -> Option<Vec<String>> {
    let lines = wizard
        .review_lines(u16::MAX)
        .iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    let start = lines
        .iter()
        .position(|line| line == "From your template:")?;
    Some(
        lines[start + 1..]
            .iter()
            .take_while(|line| !line.is_empty())
            .cloned()
            .collect(),
    )
}

#[test]
fn default_journey_suggests_its_own_name_and_lists_nothing_from_a_template() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    wizard.advance();
    let name = wizard.question().unwrap().unwrap();
    assert_eq!(name.id(), "/metadata/name");
    assert_eq!(name.suggestion(), Some(&serde_json::json!("openclaw")));
    questions_until_review(&mut wizard);
    assert_eq!(from_template_section(&wizard), None);
}

#[test]
fn template_values_kept_by_omission_are_listed_at_review() {
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    values["spec"]["sandboxes"]["assistant"]["harness"]["settings"] =
        serde_json::json!({"startup_timeout_seconds": 45});
    values["spec"]["gateway"]["target"]["docker"]["networkCIDR"] =
        serde_json::json!("172.30.77.0/24");
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("template.yaml");
    std::fs::write(&path, values.to_string()).unwrap();
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Template(&path), &capabilities).unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state);
    let asked = questions_until_review(&mut wizard);
    assert!(
        !asked
            .iter()
            .any(|id| id.ends_with("/startup_timeout_seconds")
                || id == "/spec/gateway/target/docker/networkCIDR"),
        "{asked:?}"
    );
    let document = wizard.document().unwrap();
    assert_eq!(
        document.spec.sandboxes["assistant"]
            .harness
            .as_ref()
            .and_then(|harness| harness.settings.as_ref())
            .and_then(|settings| settings.get("startup_timeout_seconds")),
        Some(&serde_json::json!(45))
    );
    // Values set through a question, such as the provider behind the
    // inference preset, were part of the journey and are not repeated.
    let mut section = from_template_section(&wizard).expect("From your template section");
    section.sort();
    assert_eq!(
        section,
        [
            "Docker: network CIDR: 172.30.77.0/24",
            "Startup timeout seconds: 45",
        ]
    );
}

#[test]
fn mixed_local_and_hosted_template_reaches_review_without_losing_routes() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../examples/platforms/docker/vllm/dgx-spark/local-and-hosted.yaml");
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Template(&path), &capabilities).unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state);
    for _ in 0..80 {
        wizard.advance();
        if wizard.accepted {
            break;
        }
        assert!(
            wizard.error.is_none(),
            "question={:?} error={:?}",
            wizard
                .question()
                .unwrap()
                .map(|question| question.id().to_owned()),
            wizard.error
        );
    }
    assert!(
        wizard.accepted,
        "remaining={:?}",
        wizard
            .question()
            .unwrap()
            .map(|question| question.id().to_owned())
    );
    let document = wizard.document().unwrap();
    assert_eq!(
        document.spec.sandboxes["assistant"]
            .agent
            .inference
            .as_ref()
            .unwrap()
            .routes
            .len(),
        2
    );
}

#[test]
fn a_template_with_several_routes_gets_a_model_row_for_each() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../examples/platforms/docker/vllm/dgx-spark/local-and-hosted.yaml");
    let wizard = reviewing_template(&path);
    let text = flat(&screen(&wizard, 160, 60));
    for row in [
        "Model local (default): local service · nvidia/Qwen3.8-27B-NVFP4",
        "Model hosted: hosted.example · replace-with-your-hosted-model",
        "ask for HOSTED_API_KEY",
    ] {
        assert!(text.contains(row), "{row:?} is not on screen: {text}");
    }
}

/// Walk one example's sparse journey to review, requiring friendly text for every question.
/// Examples with more than one sandbox are outside the single-sandbox journey.
fn example_reaches_review(relative: &str) {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../examples")
        .join(relative);
    let document = Document::parse(std::fs::read(&path).unwrap().as_slice())
        .unwrap_or_else(|error| panic!("{relative}: {error}"));
    if document.spec.sandboxes.len() != 1 {
        return;
    }
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Template(&path), &capabilities)
        .unwrap_or_else(|error| panic!("{relative}: {error}"));
    let mut wizard = JourneyWizard::new(capabilities, state);
    let mut missing_text = std::collections::BTreeSet::new();
    for _ in 0..100 {
        if let Ok(Some(question)) = wizard.question() {
            if let Some(missing) = super::labels::missing_text(&question) {
                missing_text.insert(format!("{} has no {missing}", question.id()));
            }
            // A user replaces the example's placeholder digest, which
            // onboarding refuses.
            if wizard
                .placeholder(&question)
                .is_some_and(|suggested| nemoclaw_sdk::config::is_placeholder_image(&suggested))
            {
                type_text(&mut wizard, AGENT_IMAGE);
            }
            // A user replaces the example's placeholder endpoint too.
            if question.id().starts_with("/spec/inferenceProviders/")
                && wizard
                    .placeholder(&question)
                    .is_some_and(|suggested| suggested.contains(".example.com"))
            {
                type_text(&mut wizard, "https://models.internal.example/v1");
            }
        }
        wizard.advance();
        if wizard.accepted || wizard.error.is_some() {
            break;
        }
    }
    assert!(
        wizard.accepted,
        "{relative}: question={:?} error={:?}",
        wizard
            .question()
            .unwrap()
            .map(|question| question.id().to_owned()),
        wizard.error
    );
    // Add friendly text in text.json for NemoClaw-owned questions.
    assert!(missing_text.is_empty(), "{relative}: {missing_text:#?}");
    let saved = wizard
        .saved_yaml()
        .unwrap_or_else(|error| panic!("{relative}: {error}"));
    assert_eq!(
        Document::parse(saved.as_bytes()).unwrap(),
        wizard.document().unwrap(),
        "{relative}"
    );
}

/// Rendering, the next question, and advancing share one resolution until an
/// answer, undo, or observation changes what the journey resolves to.
#[test]
fn an_unchanged_journey_resolves_once_until_an_answer_or_observation_changes_it() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.advance();
    let first = wizard.question().unwrap().unwrap();
    for _ in 0..3 {
        assert_eq!(wizard.question().unwrap().unwrap().id(), first.id());
        let _ = wizard.document();
    }
    assert_eq!(wizard.resolutions(), 1);

    wizard.advance();
    let second = wizard.question().unwrap().unwrap();
    assert_ne!(second.id(), first.id());
    // Answering resolves the new state once more, and only once.
    assert_eq!(wizard.resolutions(), 2);

    wizard.back();
    assert_eq!(wizard.question().unwrap().unwrap().id(), first.id());
    assert_eq!(wizard.resolutions(), 3);

    let document = Document::parse(
        include_bytes!(
            "../../../../examples/platforms/docker/ollama/dgx-spark/managed-ollama.yaml"
        )
        .as_slice(),
    )
    .unwrap();
    let engine = discovery_queries(&document, None)
        .unwrap()
        .into_iter()
        .find(|query| matches!(query, DiscoveryQuery::Engine(_)))
        .unwrap();
    let mut observed = DiscoveryObservations::new();
    observed.record(
        engine,
        DiscoveryObservation::Engine(nemoclaw_sdk::discovery::EngineObservation {
            status: nemoclaw_sdk::discovery::ObservationStatus::Unavailable,
            reason: Some("fixture".into()),
            source: "fixture".into(),
            server_version: None,
            architecture: None,
            operating_system: None,
            memory_bytes: None,
            cpus: None,
        }),
    );
    wizard.remember(observed);
    wizard.question().unwrap();
    assert_eq!(wizard.resolutions(), 4);
}

// One test per NemoClaw configuration, generated by build.rs, so examples run
// in parallel with separate time limits and a new example is covered without listing it.
mod example_journeys {
    include!(concat!(env!("OUT_DIR"), "/example_journeys.rs"));
}

#[test]
fn helm_chart_files_are_not_onboarding_journeys() {
    let generated = include_str!(concat!(env!("OUT_DIR"), "/example_journeys.rs"));
    assert!(
        !generated.contains("Chart.yaml"),
        "Helm chart files must not become onboarding journeys"
    );
    assert!(
        !generated.contains("templates/deployment.yaml"),
        "Helm templates must not become onboarding journeys"
    );
    assert!(generated.contains("platforms/kubernetes/gpu-autoscaling/openclaw-ollama.yaml"));
    assert!(generated.contains("platforms/kubernetes/gpu-autoscaling-k8s/hermes-vllm.yaml"));
    assert!(generated.contains("platforms/kubernetes/gpu-autoscaling-k8s/openclaw-ollama.yaml"));
    assert!(generated.contains("platforms/kubernetes/gpu-autoscaling-k8s/deepagents-nim.yaml"));
    assert!(
        !generated.contains("gpu-autoscaling/hermes-nim.yaml"),
        "Hermes uses the vLLM pairing file"
    );
    assert!(
        !generated.contains("gpu-autoscaling/v1/"),
        "pairing files live in the example root"
    );
}

#[test]
fn offline_vendor_menu_selects_a_catalog_alternative() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    for _ in 0..12 {
        if wizard
            .question()
            .unwrap()
            .as_ref()
            .is_some_and(|question| question.kind() == JourneyQuestionKind::InferenceModel)
        {
            break;
        }
        wizard.advance();
    }
    let question = wizard.question().unwrap().unwrap();
    let model = serde_json::json!("nvidia/nemotron-3-ultra-550b-a55b");
    wizard.selected = question
        .choices()
        .iter()
        .position(|choice| choice == &model)
        .unwrap();
    wizard.selection_changed = true;
    wizard.started = true;
    let mut terminal = Terminal::new(TestBackend::new(140, 40)).unwrap();
    terminal.draw(|frame| wizard.render(frame)).unwrap();
    let screen = terminal.backend().to_string();
    assert!(
        screen.contains("nvidia/nemotron-3-ultra-550b-a55b"),
        "{screen}"
    );
    assert!(screen.contains("Type another model"), "{screen}");
    wizard.advance();
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    assert_eq!(wizard.state().values().pointer(question.id()), Some(&model));
}

#[test]
fn discovered_model_menu_keeps_a_custom_text_answer() {
    use nemoclaw_sdk::{
        discovery::ObservationStatus,
        inference_discovery::{AuthenticationStatus, EndpointObservation},
    };
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    for _ in 0..12 {
        if wizard
            .question()
            .unwrap()
            .as_ref()
            .is_some_and(|question| question.allows_custom_answer())
        {
            break;
        }
        wizard.advance();
    }
    let document = wizard
        .state()
        .resolve(&wizard.capabilities)
        .unwrap()
        .assessment()
        .document()
        .unwrap()
        .clone();
    wizard.record(
        DiscoveryQuery::Inference(
            inference_request_for_document(&document, wizard.state().current_route())
                .unwrap()
                .unwrap(),
        ),
        DiscoveryObservation::Inference(EndpointObservation {
            status: ObservationStatus::Available,
            reason: None,
            source: "fixture".into(),
            reachable: Some(true),
            authentication: AuthenticationStatus::Accepted,
            models: vec![
                "nvidia/nemotron-3-ultra-550b-a55b".into(),
                "vendor/discovered".into(),
            ],
            api_verified: false,
        }),
    );
    let question = wizard.question().unwrap().unwrap();
    // The endpoint lists a model that is not recommended, so only the
    // recommended model it lists is offered.
    assert_eq!(
        question.choices(),
        [serde_json::json!("nvidia/nemotron-3-ultra-550b-a55b")]
    );
    let mut terminal = Terminal::new(TestBackend::new(140, 40)).unwrap();
    terminal.draw(|frame| wizard.render(frame)).unwrap();
    let screen = terminal.backend().to_string();
    assert!(!screen.contains("vendor/discovered"), "{screen}");
    assert!(screen.contains("Type another model"), "{screen}");
    wizard.selected = question.choices().len();
    wizard.selection_changed = true;
    wizard.advance();
    assert!(wizard.custom_answer);
    wizard.input = "private/custom".into();
    wizard.advance();
    assert_eq!(
        wizard.state().values().pointer(question.id()),
        Some(&serde_json::json!("private/custom"))
    );
}

#[tokio::test]
async fn a_key_typed_while_the_model_catalog_is_read_does_not_choose_from_the_resolved_menu() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    for _ in 0..12 {
        if wizard
            .question()
            .unwrap()
            .as_ref()
            .is_some_and(|question| question.allows_custom_answer())
        {
            break;
        }
        wizard.advance();
    }
    let query = model_catalog_probe(&wizard).unwrap();
    let shown = wizard.question().unwrap().unwrap().suggestion().cloned();
    // The endpoint answers slowly and lists only a model other than the
    // suggestion on screen, so the resolved menu suggests a different one.
    let document = wizard
        .state()
        .resolve(&wizard.capabilities)
        .unwrap()
        .assessment()
        .document()
        .unwrap()
        .clone();
    let request = inference_request_for_document(&document, wizard.state().current_route())
        .unwrap()
        .unwrap();
    let read = {
        let request = request.clone();
        async move |_: Vec<DiscoveryQuery>, _: &CancellationToken| {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            Ok(DiscoveryObservations::new().with(
                DiscoveryQuery::Inference(request),
                DiscoveryObservation::Inference(EndpointObservation {
                    status: ObservationStatus::Available,
                    reason: None,
                    source: "fixture".into(),
                    reachable: Some(true),
                    authentication:
                        nemoclaw_sdk::inference_discovery::AuthenticationStatus::Accepted,
                    models: vec!["nvidia/nemotron-3-ultra-550b-a55b".into()],
                    api_verified: false,
                }),
            ))
        }
    };
    let enter = crossterm::event::Event::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE));
    let mut queue = std::collections::VecDeque::new();
    assert!(
        ask_target(
            &mut wizard,
            read,
            vec![query],
            &CancellationToken::new(),
            &mut queue,
            || Ok(Some(enter.clone())),
        )
        .await
        .unwrap()
    );
    let resolved = wizard.question().unwrap().unwrap();
    assert_ne!(resolved.suggestion().cloned(), shown);
    assert!(queue.is_empty(), "{queue:?}");
}

#[test]
fn tui_preserves_podman_as_an_authored_target_choice() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    for _ in 0..5 {
        if wizard
            .question()
            .unwrap()
            .is_some_and(|question| question.id() == "/spec/gateway/target")
        {
            break;
        }
        wizard.advance();
    }
    let question = wizard.question().unwrap().unwrap();
    wizard.selected = question
        .choices()
        .iter()
        .position(|choice| choice == "podman")
        .unwrap();
    wizard.selection_changed = true;
    wizard.advance();
    assert!(wizard.error.is_none());
    assert_eq!(
        wizard.state().values().pointer(question.id()),
        Some(&serde_json::json!({"podman": {}}))
    );
}

/// A host as onboarding found it: the engines its environment named, and what
/// each said when asked.
#[derive(serde::Deserialize)]
struct RecordedHost {
    candidates: Vec<DiscoveryRequest>,
    observations: DiscoveryObservations,
}

#[tokio::test]
async fn enter_accepts_the_runtime_this_machine_can_run_and_targets_its_engine() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    // Only Podman answered when this machine was read, but the template says Docker.
    let host: RecordedHost = serde_json::from_str(include_str!(
        "../../../../crates/nemoclaw-authoring/tests/fixtures/observations/podman-only.json"
    ))
    .unwrap();
    let podman = host
        .candidates
        .iter()
        .find(|candidate| candidate.compute_driver.as_str() == "podman")
        .unwrap()
        .engine
        .clone();
    let mut wizard = JourneyWizard::new(capabilities, state)
        .with_local_engine_candidates(host.candidates.clone());
    let queries = local_engine_probe(&wizard);
    let replay = async |_: Vec<DiscoveryQuery>, _: &CancellationToken| Ok(host.observations);
    assert!(
        ask_target(
            &mut wizard,
            replay,
            queries,
            &CancellationToken::new(),
            &mut std::collections::VecDeque::new(),
            || Ok(None),
        )
        .await
        .unwrap()
    );
    for _ in 0..5 {
        if wizard
            .question()
            .unwrap()
            .is_some_and(|question| question.id() == "/spec/gateway/target")
        {
            break;
        }
        wizard.advance();
    }
    wizard.advance();
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    assert_eq!(
        wizard.state().values().pointer("/spec/gateway/target"),
        Some(&serde_json::json!({"podman": {"engine": podman}}))
    );
}

#[test]
fn review_uses_authoring_readiness_for_an_observed_target_conflict() {
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    let state = JourneyDefinition::new("conflicted-target", base)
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
    let document = state
        .resolve(&capabilities)
        .unwrap()
        .materialized_document()
        .unwrap()
        .clone();
    let mut wizard = JourneyWizard::new(capabilities, state);
    let engine = discovery_queries(&document, None)
        .unwrap()
        .into_iter()
        .find(|query| matches!(query, DiscoveryQuery::Engine(_)))
        .expect("a managed gateway reads its engine");
    wizard.record(engine, DiscoveryObservation::Engine(conflicting_engine()));
    wizard.started = true;
    wizard.advance();

    assert!(!wizard.accepted);
    assert_eq!(wizard.error, None);
    assert!(
        flat(&screen(&wizard, 100, 40)).contains("The selected engine does not meet"),
        "the review must say why saving is blocked"
    );
}

/// A target that cannot be reached: every read is recorded as unknown,
/// deterministically and without any process or network.
async fn unreachable(
    queries: Vec<DiscoveryQuery>,
    _: &CancellationToken,
) -> Result<DiscoveryObservations, Error> {
    let mut observed = DiscoveryObservations::new();
    for query in queries {
        let observation = match &query {
            DiscoveryQuery::Engine(_) => {
                DiscoveryObservation::Engine(EngineObservation::unknown("unreachable"))
            }
            DiscoveryQuery::Inference(_) => {
                DiscoveryObservation::Inference(EndpointObservation::unknown("unreachable"))
            }
            DiscoveryQuery::Credential(request) => {
                DiscoveryObservation::Credential(CredentialObservation {
                    reference: request.reference.clone(),
                    status: ObservationStatus::Unknown,
                    reason: Some("unreachable".into()),
                })
            }
            DiscoveryQuery::Gateway(_) => {
                DiscoveryObservation::Gateway(GatewayObservation::unknown("unreachable"))
            }
            DiscoveryQuery::Hardware(_) => {
                DiscoveryObservation::Hardware(HardwareObservation::unknown_because("unreachable"))
            }
            other => panic!("unexpected read {other:?}"),
        };
        observed.record(query, observation);
    }
    Ok(observed)
}

const DOCKER_ENGINE: &str = "unix:///home/me/.colima/docker.sock";
const HERMES_IMAGE: &str =
    "nc-fabric@sha256:1111111111111111111111111111111111111111111111111111111111111111";

/// The default journey for `harness` on a machine whose one Docker engine
/// answered, at the sandbox image question.
fn at_the_image_question(harness: &str) -> JourneyWizard {
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard.submit(Some(serde_json::json!(harness))).unwrap();
    to_the_image_question(wizard)
}

/// `state` on a machine whose one Docker engine answered, with the first
/// question open.
fn on_one_docker_engine(
    capabilities: Capabilities,
    state: nemoclaw_authoring::JourneyState,
) -> JourneyWizard {
    let candidate = DiscoveryRequest {
        engine: DOCKER_ENGINE.into(),
        compute_driver: ComputeDriver::Docker,
    };
    let mut wizard = JourneyWizard::new(capabilities, state)
        .with_local_engine_candidates(vec![candidate.clone()]);
    wizard.remember(DiscoveryObservations::new().with(
        DiscoveryQuery::Engine(candidate),
        DiscoveryObservation::Engine(engine_observation(ObservationStatus::Available)),
    ));
    wizard.started = true;
    wizard
}

/// Accept suggestions until the sandbox image question is open.
fn to_the_image_question(mut wizard: JourneyWizard) -> JourneyWizard {
    for _ in 0..12 {
        if wizard
            .question()
            .unwrap()
            .is_some_and(|question| question.id().ends_with("/image/ref"))
        {
            return wizard;
        }
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    panic!("the journey did not reach the image question");
}

/// The engine's images that install the harness asked about.
fn agent_images(references: &[&str]) -> DiscoveryObservation {
    DiscoveryObservation::AgentImages(AgentImagesObservation {
        status: ObservationStatus::Available,
        reason: None,
        details: Default::default(),
        references: references
            .iter()
            .map(|reference| (*reference).into())
            .collect(),
    })
}

const OLDER_HERMES_IMAGE: &str =
    "nc-fabric@sha256:2222222222222222222222222222222222222222222222222222222222222222";
const OPENCLAW_IMAGE: &str =
    "nc-fabric@sha256:4444444444444444444444444444444444444444444444444444444444444444";
const IMAGE_QUESTION: &str = "/spec/sandboxes/assistant/image/ref";

const RELEASE_IMAGE: &str = "ghcr.io/nvidia/nemoclaw/v1/hermes@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const RELEASE_OPENCLAW_IMAGE: &str = "ghcr.io/nvidia/nemoclaw/v1/openclaw@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";

/// The bundled capabilities with suggestions from a `v0.1.0-rc.5` release
/// that lists `images` for Hermes.
fn with_release_images(images: &[&str]) -> Capabilities {
    let images: Vec<(&str, &str)> = images
        .iter()
        .map(|reference| ("nvidia.fabric.hermes", *reference))
        .collect();
    with_published_images(&images)
}

/// The bundled capabilities of a `v0.1.0-rc.5` release CLI whose release
/// publishes one image for each harness.
fn on_a_release_cli() -> Capabilities {
    with_published_images(&[
        ("nvidia.fabric.openclaw", RELEASE_OPENCLAW_IMAGE),
        ("nvidia.fabric.hermes", RELEASE_IMAGE),
    ])
}

/// The bundled capabilities with suggestions from a `v0.1.0-rc.5` release
/// that lists each `(adapter, reference)` image.
fn with_published_images(images: &[(&str, &str)]) -> Capabilities {
    let images: Vec<Value> = images
        .iter()
        .map(|(adapter, reference)| serde_json::json!({"reference": reference, "adapters": [adapter]}))
        .collect();
    let pins = serde_json::json!({
        "release": "v0.1.0-rc.5",
        "components": {"fabric": {
            "version": nemoclaw_sdk::fabric_catalog::FabricCatalog::bundled_ref().fabric_revision
        }},
        "agentImages": images,
    });
    Capabilities::available()
        .with_release_pins(pins.to_string().as_bytes(), "v0.1.0-rc.5")
        .unwrap()
}

/// `capabilities`' default journey for `harness` at the image question, after
/// the engine listed `local` images for it.
fn with_local_images(capabilities: Capabilities, harness: &str, local: &[&str]) -> JourneyWizard {
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard.submit(Some(serde_json::json!(harness))).unwrap();
    let mut wizard = to_the_image_question(wizard);
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(local));
    wizard
}

/// Record that Fabric can't run the configuration with the document's image.
fn reject_the_documents_image(wizard: &mut JourneyWizard) {
    use nemoclaw_sdk::fabric_capabilities::{CapabilityCheck, CompatibilityReport, Support};
    let document = wizard
        .resolution()
        .unwrap()
        .assessment()
        .document()
        .cloned()
        .unwrap();
    let query = nemoclaw_sdk::discovery::plan_queries(&document)
        .unwrap()
        .into_iter()
        .find(|query| matches!(query, DiscoveryQuery::Fabric(_)))
        .unwrap();
    wizard.record(
        query,
        DiscoveryObservation::Fabric(FabricObservation {
            status: ObservationStatus::Available,
            image_id: Some(format!("sha256:{}", "c".repeat(64))),
            compatibility: Some(CompatibilityReport {
                status: Support::Unsupported,
                adapter_id: Some("nvidia.fabric.hermes".into()),
                checks: vec![CapabilityCheck {
                    requirement: "fixture_runtime".into(),
                    status: Support::Unsupported,
                    reason: "the image cannot run this configuration".into(),
                }],
            }),
            ..FabricObservation::unknown("fixture")
        }),
    );
}

/// Accept every suggestion until review, failing if the image is asked for,
/// and checking that no local image list is read on the way.
fn to_review_without_an_image_question(wizard: &mut JourneyWizard) {
    for _ in 0..40 {
        assert_eq!(agent_images_probe(wizard), None, "local images were read");
        let Some(question) = wizard.question().unwrap() else {
            return;
        };
        assert_ne!(question.id(), IMAGE_QUESTION, "the image was asked for");
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    panic!("the journey did not reach review");
}

fn image_of(wizard: &JourneyWizard) -> Option<&str> {
    wizard
        .state()
        .values()
        .pointer(IMAGE_QUESTION)
        .and_then(Value::as_str)
}

#[test]
fn on_a_release_cli_choosing_the_harness_chooses_its_release_image() {
    for (harness, image) in [
        ("nvidia.fabric.openclaw", RELEASE_OPENCLAW_IMAGE),
        ("nvidia.fabric.hermes", RELEASE_IMAGE),
    ] {
        let capabilities = on_a_release_cli();
        let state = load_journey(Source::Defaults, &capabilities).unwrap();
        // The engine holds another image for the harness; the release's wins.
        let mut wizard = on_one_docker_engine(capabilities, state);
        wizard.submit(Some(serde_json::json!(harness))).unwrap();
        assert_eq!(image_of(&wizard), Some(image), "{harness}");
        let text = flat(&screen(&wizard, 160, 40));
        assert!(
            text.contains(image) && text.contains("v0.1.0-rc.5"),
            "{text}"
        );
        to_review_without_an_image_question(&mut wizard);
        let yaml = wizard.configuration().unwrap().unwrap();
        assert!(yaml.contains(image), "{yaml}");
    }
}

#[test]
fn going_back_from_the_question_after_the_harness_lets_another_harness_change_the_image() {
    let capabilities = on_a_release_cli();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard
        .submit(Some(serde_json::json!("nvidia.fabric.openclaw")))
        .unwrap();
    assert_eq!(image_of(&wizard), Some(RELEASE_OPENCLAW_IMAGE));
    wizard.back();
    assert_eq!(
        wizard.question().unwrap().unwrap().id(),
        "/spec/sandboxes/assistant/harness/kind"
    );
    wizard
        .submit(Some(serde_json::json!("nvidia.fabric.hermes")))
        .unwrap();
    assert_eq!(image_of(&wizard), Some(RELEASE_IMAGE));
    to_review_without_an_image_question(&mut wizard);
}

/// The express OpenClaw template after `edit`, on a release CLI and a
/// machine whose one Docker engine answered, after choosing `harness`.
fn release_template_with(edit: impl FnOnce(&mut Value), harness: &str) -> JourneyWizard {
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    edit(&mut values);
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("template.yaml");
    std::fs::write(&path, values.to_string()).unwrap();
    let capabilities = on_a_release_cli();
    let state = load_journey(Source::Template(&path), &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard.submit(Some(serde_json::json!(harness))).unwrap();
    wizard
}

#[test]
fn a_template_image_is_kept_for_its_harness_and_replaced_by_the_release_image_otherwise() {
    let mut kept =
        release_template_with(with_image(Some(OPENCLAW_IMAGE)), "nvidia.fabric.openclaw");
    assert_eq!(image_of(&kept), Some(OPENCLAW_IMAGE));
    let asked = questions_until_review(&mut kept);
    assert!(asked.iter().any(|id| id == IMAGE_QUESTION), "{asked:?}");

    let switched = release_template_with(with_image(Some(OPENCLAW_IMAGE)), "nvidia.fabric.hermes");
    assert_eq!(image_of(&switched), Some(RELEASE_IMAGE));

    // The template's own image is a placeholder digest, which names no image.
    let placeholder = release_template_with(|_| {}, "nvidia.fabric.openclaw");
    assert_eq!(image_of(&placeholder), Some(RELEASE_OPENCLAW_IMAGE));
}

/// A template's own image for its harness stays the suggestion and a choice
/// at the image question, even when the engine doesn't hold it. (#15366)
#[test]
fn a_template_image_the_engine_lacks_stays_the_suggestion_beside_local_images() {
    const LOCAL_OPENCLAW_IMAGE: &str =
        "nc-fabric@sha256:5555555555555555555555555555555555555555555555555555555555555555";
    let wizard = release_template_with(with_image(Some(OPENCLAW_IMAGE)), "nvidia.fabric.openclaw");
    let mut wizard = to_the_image_question(wizard);
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(&[LOCAL_OPENCLAW_IMAGE]));
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), IMAGE_QUESTION);
    assert_eq!(
        question.suggestion(),
        Some(&serde_json::json!(OPENCLAW_IMAGE))
    );
    assert_eq!(
        question.choices(),
        &[
            serde_json::json!(OPENCLAW_IMAGE),
            serde_json::json!(LOCAL_OPENCLAW_IMAGE)
        ]
    );
    wizard.advance();
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    assert_eq!(image_of(&wizard), Some(OPENCLAW_IMAGE));
}

/// An engine image chosen because it is the only one there is a default the
/// user didn't confirm, so going back asks for it even when the release also
/// lists it. (#15366)
#[test]
fn a_local_image_the_release_also_lists_is_asked_for_again_on_back() {
    const SECOND: &str = "ghcr.io/nvidia/nemoclaw/v1/alternate@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let mut wizard = with_local_images(
        with_release_images(&[RELEASE_IMAGE, SECOND]),
        "nvidia.fabric.hermes",
        &[RELEASE_IMAGE],
    );
    assert_eq!(image_of(&wizard), Some(RELEASE_IMAGE));
    assert_ne!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    let text = flat(&screen(&wizard, 160, 40));
    assert!(text.contains("Automatically selected image"), "{text}");
    assert!(text.contains("back to change"), "{text}");
    wizard.back();
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
}

#[test]
fn a_release_image_the_review_rejects_is_asked_for_again_without_offering_it() {
    let capabilities = on_a_release_cli();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard
        .submit(Some(serde_json::json!("nvidia.fabric.hermes")))
        .unwrap();
    to_review_without_an_image_question(&mut wizard);
    reject_the_documents_image(&mut wizard);
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), IMAGE_QUESTION);
    assert_ne!(
        question.suggestion(),
        Some(&serde_json::json!(RELEASE_IMAGE))
    );
    assert_eq!(image_of(&wizard), None);
}

#[test]
fn release_images_for_another_harness_are_not_offered() {
    let wizard = with_local_images(
        with_release_images(&[RELEASE_IMAGE]),
        "nvidia.fabric.openclaw",
        &[],
    );
    assert!(wizard.state().values().pointer(IMAGE_QUESTION).is_none());
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), IMAGE_QUESTION);
    assert!(
        !question
            .choices()
            .contains(&serde_json::json!(RELEASE_IMAGE))
    );
}

#[test]
fn multiple_release_images_stay_choices_and_an_explicit_rejection_blocks_review() {
    const SECOND: &str = "ghcr.io/nvidia/nemoclaw/v1/alternate@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let mut wizard = with_local_images(
        with_release_images(&[RELEASE_IMAGE, SECOND]),
        "nvidia.fabric.hermes",
        &[],
    );
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), IMAGE_QUESTION);
    assert_eq!(
        question.choices(),
        &[serde_json::json!(RELEASE_IMAGE), serde_json::json!(SECOND)]
    );
    wizard.submit(Some(serde_json::json!(SECOND))).unwrap();
    while wizard.question().unwrap().is_some() {
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    reject_the_documents_image(&mut wizard);
    assert_eq!(
        wizard
            .state()
            .values()
            .pointer(IMAGE_QUESTION)
            .and_then(Value::as_str),
        Some(SECOND),
        "an explicit choice stays authored for review instead of silently replacing it"
    );
    assert_eq!(
        wizard
            .resolution()
            .unwrap()
            .target_assessment()
            .unwrap()
            .status,
        nemoclaw_authoring::CompatibilityStatus::Conflict
    );
}

#[test]
fn image_choices_show_engine_metadata_without_changing_the_saved_digest() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(
        query,
        DiscoveryObservation::AgentImages(
            serde_json::from_value(serde_json::json!({
                "status": "available", "reason": null,
                "references": [HERMES_IMAGE, OLDER_HERMES_IMAGE],
                "details": {HERMES_IMAGE: {
                    "tags": ["hermes:local"], "created": 1795550400,
                    "revision": "abc123"
                }}
            }))
            .unwrap(),
        ),
    );
    let text = flat(&screen(&wizard, 160, 45));
    for expected in ["hermes:local", "2026-11-24", "abc123", "nc-fabric"] {
        assert!(text.contains(expected), "missing {expected}: {text}");
    }
    wizard.advance();
    assert_eq!(
        wizard.state().values().pointer(IMAGE_QUESTION),
        Some(&serde_json::json!(HERMES_IMAGE))
    );
}

/// The row marking the active choice names the image Enter would save, at
/// every position in a list of long references too tall for a short terminal,
/// and again after the terminal is resized. (#15320)
#[test]
fn a_short_terminal_keeps_the_image_enter_would_save_on_screen() {
    let references: Vec<String> = (1..=6)
        .map(|n| {
            format!(
                "registry.example.com/a-long-organization-name/nemoclaw-hermes-agent@sha256:{}",
                n.to_string().repeat(64)
            )
        })
        .collect();
    let details: serde_json::Map<String, Value> = references
        .iter()
        .enumerate()
        .map(|(index, reference)| {
            (
                reference.clone(),
                serde_json::json!({"tags": [format!("image-{}", index + 1)]}),
            )
        })
        .collect();
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(
        query,
        DiscoveryObservation::AgentImages(
            serde_json::from_value(serde_json::json!({
                "status": "available", "reason": null,
                "references": references, "details": details,
            }))
            .unwrap(),
        ),
    );
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), IMAGE_QUESTION);
    assert_eq!(question.choices().len(), references.len());
    let active = |wizard: &JourneyWizard, width, height| {
        let question = wizard.question().unwrap().unwrap();
        let saved = question.choices()[wizard.choice_index(&question)]
            .as_str()
            .unwrap()
            .to_owned();
        let tag = format!(
            "image-{} ",
            references.iter().position(|r| *r == saved).unwrap() + 1
        );
        let screen = screen(wizard, width, height);
        assert!(
            screen
                .lines()
                .any(|line| line.contains('●') && line.contains(&tag)),
            "at {width}×{height} the active row must name {saved}:\n{screen}"
        );
    };
    for _ in 0..references.len() {
        wizard.press(key(KeyCode::Up));
    }
    for _ in 0..references.len() {
        for (width, height) in [(80, 24), (72, 24), (140, 40)] {
            active(&wizard, width, height);
        }
        wizard.press(key(KeyCode::Down));
    }
    for _ in 0..references.len() {
        wizard.press(key(KeyCode::Up));
        active(&wizard, 80, 24);
    }
    // The last image is drawn only after scrolling; Enter must save it.
    for _ in 0..references.len() {
        wizard.press(key(KeyCode::Down));
    }
    active(&wizard, 80, 24);
    wizard.press(key(KeyCode::Enter));
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    assert_eq!(
        wizard
            .state()
            .values()
            .pointer(IMAGE_QUESTION)
            .and_then(Value::as_str),
        references.last().map(String::as_str),
        "Enter must save the image the screen showed as active"
    );
}

/// Images whose tag lists fill the picker still differ on the active row: it
/// starts with the start of the digest, so long tags can't push the only
/// identifying part below the screen. (#15320)
#[test]
fn long_tags_leave_the_active_image_digest_on_screen() {
    let tags: Vec<String> = (1..=40)
        .map(|n| format!("registry.example.com/team/nemoclaw-hermes-agent:release-{n}"))
        .collect();
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(
        query,
        DiscoveryObservation::AgentImages(
            serde_json::from_value(serde_json::json!({
                "status": "available", "reason": null,
                "references": [HERMES_IMAGE, OLDER_HERMES_IMAGE],
                "details": {
                    HERMES_IMAGE: {"tags": tags},
                    OLDER_HERMES_IMAGE: {"tags": tags},
                }
            }))
            .unwrap(),
        ),
    );
    for (image, digest) in [
        (HERMES_IMAGE, "sha256:111111111111"),
        (OLDER_HERMES_IMAGE, "sha256:222222222222"),
    ] {
        let question = wizard.question().unwrap().unwrap();
        assert_eq!(
            question.choices()[wizard.choice_index(&question)],
            serde_json::json!(image)
        );
        let screen = screen(&wizard, 80, 24);
        assert!(
            screen
                .lines()
                .any(|line| line.contains('●') && line.contains(digest)),
            "the active row must name {digest}:\n{screen}"
        );
        wizard.press(key(KeyCode::Down));
    }
}

/// Scrolling to a choice far down a long list keeps the question's title on
/// screen, so the list never appears without saying what it answers. (#15320)
#[test]
fn a_scrolled_choice_list_keeps_the_question_title_on_screen() {
    let tags: Vec<String> = (1..=40)
        .map(|n| format!("registry.example.com/team/nemoclaw-hermes-agent:release-{n}"))
        .collect();
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(
        query,
        DiscoveryObservation::AgentImages(
            serde_json::from_value(serde_json::json!({
                "status": "available", "reason": null,
                "references": [HERMES_IMAGE, OLDER_HERMES_IMAGE],
                "details": {
                    HERMES_IMAGE: {"tags": tags},
                    OLDER_HERMES_IMAGE: {"tags": tags},
                }
            }))
            .unwrap(),
        ),
    );
    let title = super::labels::title(&wizard.question().unwrap().unwrap());
    for _ in 0..2 {
        for (width, height) in [(80, 24), (72, 24)] {
            let screen = screen(&wizard, width, height);
            assert_eq!(
                screen.matches(title.as_str()).count(),
                1,
                "at {width}×{height} the title {title:?} must show once:\n{screen}"
            );
            assert!(screen.contains('●'), "{screen}");
        }
        wizard.press(key(KeyCode::Down));
    }
}

#[test]
fn compatible_review_distinguishes_metadata_from_runtime_and_inference_checks() {
    let wizard = reviewing_wizard_with("nvidia.fabric.hermes");
    let resolution = wizard.state().resolve(&wizard.capabilities).unwrap();
    let rows = super::summary::rows(
        resolution.assessment().document().unwrap(),
        &super::summary::Facts {
            capabilities: &wizard.capabilities,
            observations: wizard.observations(),
            target: Some(nemoclaw_authoring::CompatibilityStatus::Compatible),
            network_tier: None,
        },
    );
    let image = rows.iter().find(|row| row.label == "Image").unwrap();
    assert_eq!(image.status.as_ref().unwrap().text, "✓ compatible");
    let detail = image.detail.as_deref().unwrap_or_default();
    assert!(detail.contains("test prompt"), "{detail}");
}

#[test]
fn review_names_the_full_inference_url_before_a_request_is_attempted() {
    let document = nemoclaw_sdk::config::Document::parse(
        include_bytes!("../../../../examples/onboarding/openclaw.yaml").as_slice(),
    )
    .unwrap();
    let capabilities = Capabilities::available();
    let rows = super::summary::rows(
        &document,
        &super::summary::Facts {
            capabilities: &capabilities,
            observations: &DiscoveryObservations::new(),
            target: None,
            network_tier: None,
        },
    );
    assert!(
        rows.iter()
            .any(|row| row.label == "Provider" && row.value.contains("NVIDIA Endpoints"))
    );
}

#[test]
fn review_requests_gateway_credentials_at_plan_time() {
    let document = nemoclaw_sdk::config::Document::parse(
        include_bytes!("../../../../examples/platforms/kubernetes/external-gateway.yaml")
            .as_slice(),
    )
    .unwrap();
    let mut value = serde_json::to_value(document).unwrap();
    value["spec"]["inferenceProviders"]["inference"]["credential"]["env"] =
        serde_json::json!("GATEWAY_TOKEN");
    let document =
        nemoclaw_sdk::config::Document::parse(serde_json::to_vec(&value).unwrap().as_slice())
            .unwrap();
    let mut observations = DiscoveryObservations::new();
    for reference in document.plan_credential_names() {
        observations.record(
            DiscoveryQuery::Credential(CredentialRequest {
                reference: reference.into(),
            }),
            DiscoveryObservation::Credential(CredentialObservation {
                reference: reference.into(),
                status: ObservationStatus::Unavailable,
                reason: None,
            }),
        );
    }
    let capabilities = Capabilities::available();
    let steps = super::summary::next_steps(
        &document,
        &super::summary::Facts {
            capabilities: &capabilities,
            observations: &observations,
            target: None,
            network_tier: None,
        },
    );
    let step = steps
        .iter()
        .find(|step| step.headline.contains("GATEWAY_TOKEN"))
        .unwrap();
    assert!(step.headline.contains("ask for GATEWAY_TOKEN"));
}

#[test]
fn a_discovered_image_is_named_when_its_question_is_skipped() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(&[HERMES_IMAGE]));
    assert_ne!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    let text = flat(&screen(&wizard, 160, 40));
    assert!(text.contains("Automatically selected image"), "{text}");
    assert!(
        text.contains("only image discovered for this harness"),
        "{text}"
    );
    assert!(text.contains(HERMES_IMAGE), "{text}");
    assert!(text.contains("back to change"), "{text}");
}

#[test]
fn a_matching_image_without_a_digest_explains_how_to_rebuild_it() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, DiscoveryObservation::AgentImages(AgentImagesObservation {
        status: ObservationStatus::Available,
        reason: Some("Matching images have no repository digest. Enable the containerd image store and rebuild.".into()),
        references: vec![],
        details: Default::default(),
    }));
    let text = flat(&screen(&wizard, 160, 40));
    assert!(text.contains("no repository digest"), "{text}");
    assert!(text.contains("containerd"), "{text}");
    assert!(!text.contains("No image on this engine installs"), "{text}");
}

#[test]
fn an_image_tag_is_rejected_with_the_required_reference_format() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let error = wizard
        .submit(Some(serde_json::json!("hermes:latest")))
        .unwrap_err()
        .to_string();
    assert!(error.contains("NAME@sha256:"), "{error}");
    assert!(error.contains("repository digest"), "{error}");
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
}

#[test]
fn the_image_question_suggests_the_newest_of_the_local_images_that_install_the_chosen_harness() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).expect("the image question reads the engine's images");
    assert_eq!(
        query,
        DiscoveryQuery::AgentImages(AgentImagesRequest {
            engine: DOCKER_ENGINE.into(),
            adapter_id: "nvidia.fabric.hermes".into(),
        })
    );
    wizard.record(query, agent_images(&[HERMES_IMAGE, OLDER_HERMES_IMAGE]));
    assert_eq!(
        agent_images_probe(&wizard),
        None,
        "the images are read once"
    );
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), IMAGE_QUESTION);
    assert_eq!(
        question.suggestion(),
        Some(&serde_json::json!(HERMES_IMAGE))
    );
    assert_eq!(
        question.choices(),
        [
            serde_json::json!(HERMES_IMAGE),
            serde_json::json!(OLDER_HERMES_IMAGE)
        ]
    );
}

#[test]
fn exactly_one_local_image_for_the_harness_is_chosen_without_asking_and_saved() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(&[HERMES_IMAGE]));
    let mut asked = Vec::new();
    while let Some(question) = wizard.question().unwrap() {
        assert!(
            asked.len() < 40,
            "the journey did not reach review: {asked:?}"
        );
        asked.push(question.id().to_owned());
        wizard.advance();
        assert!(wizard.error.is_none(), "{asked:?}: {:?}", wizard.error);
    }
    assert!(!asked.iter().any(|id| id == IMAGE_QUESTION), "{asked:?}");
    let yaml = wizard.configuration().unwrap().unwrap();
    assert!(yaml.contains(HERMES_IMAGE), "{yaml}");
    let review = screen(&wizard, 160, 60);
    assert!(review.contains("nc-fabric"), "{review}");
}

/// The only image on the engine for the harness is chosen without asking, but
/// when the review's read finds it can't run the configuration, onboarding
/// asks for the image again, says why, and doesn't choose it again (#14798).
#[test]
fn an_only_image_that_cannot_run_the_configuration_is_asked_for_with_the_reason() {
    use nemoclaw_sdk::discovery::plan_queries;
    use nemoclaw_sdk::fabric_capabilities::{CapabilityCheck, CompatibilityReport, Support};
    const REJECTION: &str = "spec.sandboxes[assistant].harness.runtime.keep_state: the adapter does not declare that it keeps its state in an agent-named folder";
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(&[HERMES_IMAGE]));
    while wizard.question().unwrap().is_some() {
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    let document = wizard
        .resolution()
        .unwrap()
        .assessment()
        .document()
        .cloned()
        .unwrap();
    let image_query = plan_queries(&document)
        .unwrap()
        .into_iter()
        .find(|query| matches!(query, DiscoveryQuery::Fabric(_)))
        .unwrap();
    wizard.record(
        image_query,
        DiscoveryObservation::Fabric(FabricObservation {
            status: ObservationStatus::Available,
            compatibility: Some(CompatibilityReport {
                status: Support::Unsupported,
                adapter_id: Some("nvidia.fabric.hermes".into()),
                checks: vec![CapabilityCheck {
                    requirement: "fabric_configuration".into(),
                    status: Support::Unsupported,
                    reason: REJECTION.into(),
                }],
            }),
            ..FabricObservation::unknown("fixture")
        }),
    );
    let question = wizard
        .question()
        .unwrap()
        .expect("the image is asked for again");
    assert_eq!(question.id(), IMAGE_QUESTION);
    let note = question.note().unwrap_or_default();
    assert!(
        note.contains(HERMES_IMAGE) && note.contains(REJECTION),
        "{note}"
    );
    let text = flat(&screen(&wizard, 160, 60));
    assert!(text.contains("can't run this configuration"), "{text}");
}

/// The chosen image is only a default: going back from the next question asks
/// for it, so the user can enter another image.
#[test]
fn going_back_from_the_question_after_a_chosen_image_asks_for_the_image() {
    const REGISTRY_IMAGE: &str = "registry.example/agents/hermes@sha256:1111111111111111111111111111111111111111111111111111111111111111";
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(&[HERMES_IMAGE]));
    assert_ne!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    wizard.back();
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), IMAGE_QUESTION);
    assert_eq!(
        question.suggestion(),
        Some(&serde_json::json!(HERMES_IMAGE))
    );
    wizard
        .submit(Some(serde_json::json!(REGISTRY_IMAGE)))
        .unwrap();
    let mut asked = Vec::new();
    while let Some(question) = wizard.question().unwrap() {
        assert!(
            asked.len() < 40,
            "the journey did not reach review: {asked:?}"
        );
        asked.push(question.id().to_owned());
        wizard.advance();
        assert!(wizard.error.is_none(), "{asked:?}: {:?}", wizard.error);
    }
    let yaml = wizard.configuration().unwrap().unwrap();
    assert!(
        yaml.contains(REGISTRY_IMAGE) && !yaml.contains(HERMES_IMAGE),
        "{yaml}"
    );
}

/// A read that lands after going back to the image question doesn't answer it
/// again under the user.
#[test]
fn a_late_read_does_not_answer_the_image_question_going_back_reached() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query.clone(), agent_images(&[HERMES_IMAGE]));
    assert_ne!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    wizard.back();
    wizard.record(query, agent_images(&[HERMES_IMAGE]));
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    assert!(wizard.automatic_image.is_none());
}

/// A rejected entry at the reopened image question keeps the question open,
/// rather than bringing back the image the user went back to replace.
#[test]
fn a_rejected_image_at_the_reopened_question_keeps_it_open() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(&[HERMES_IMAGE]));
    wizard.back();
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    assert!(
        wizard
            .submit(Some(serde_json::json!("hermes:latest")))
            .is_err()
    );
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
}

#[test]
fn an_image_the_engine_could_not_list_is_still_asked() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(
        query,
        DiscoveryObservation::AgentImages(AgentImagesObservation {
            status: ObservationStatus::Unknown,
            reason: Some("the engine did not answer".into()),
            references: vec![HERMES_IMAGE.into()],
            details: Default::default(),
        }),
    );
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
}

/// The express OpenClaw template after `edit`, on a machine whose one Docker
/// engine answered, at the sandbox image question with the engine holding
/// `local`.
fn template_at_the_image_question(edit: impl FnOnce(&mut Value), local: &[&str]) -> JourneyWizard {
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    edit(&mut values);
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("template.yaml");
    std::fs::write(&path, values.to_string()).unwrap();
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Template(&path), &capabilities).unwrap();
    let mut wizard = to_the_image_question(on_one_docker_engine(capabilities, state));
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(local));
    wizard
}

/// Name `image` as the template's sandbox image, or none.
fn with_image(image: Option<&str>) -> impl FnOnce(&mut Value) {
    move |values| {
        let sandbox = values["spec"]["sandboxes"]["assistant"]
            .as_object_mut()
            .unwrap();
        match image {
            Some(image) => sandbox.insert("image".into(), serde_json::json!({"ref": image})),
            None => sandbox.remove("image"),
        };
    }
}

#[test]
fn a_template_image_is_asked_about_unless_it_is_the_one_local_image() {
    // The template's own image is a placeholder digest, which names no image,
    // so the engine's image is suggested.
    let placeholder = template_at_the_image_question(|_| {}, &[OPENCLAW_IMAGE]);
    let question = placeholder.question().unwrap().unwrap();
    assert_eq!(question.id(), IMAGE_QUESTION);
    assert_eq!(
        question.suggestion(),
        Some(&serde_json::json!(OPENCLAW_IMAGE))
    );
    // The template names another image, which stays the suggestion beside the
    // engine's image. (#15366)
    let other = template_at_the_image_question(with_image(Some(HERMES_IMAGE)), &[OPENCLAW_IMAGE]);
    let question = other.question().unwrap().unwrap();
    assert_eq!(question.id(), IMAGE_QUESTION);
    assert_eq!(
        question.suggestion(),
        Some(&serde_json::json!(HERMES_IMAGE))
    );
    assert!(
        question
            .choices()
            .contains(&serde_json::json!(OPENCLAW_IMAGE))
    );
    let same = template_at_the_image_question(with_image(Some(OPENCLAW_IMAGE)), &[OPENCLAW_IMAGE]);
    let next = same
        .question()
        .unwrap()
        .map(|question| question.id().to_owned());
    assert_ne!(next.as_deref(), Some(IMAGE_QUESTION));
}

/// On an engine without a matching image, the starter template's placeholder
/// digest is offered at the image question, but neither Enter nor delegating
/// the remaining answers saves it; a real digest still can be. (#15321)
#[test]
fn the_template_placeholder_digest_is_not_saved_as_the_image() {
    let placeholder = format!("@sha256:{}", "0".repeat(64));
    let mut wizard = template_at_the_image_question(|_| {}, &[]);
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    wizard.advance();
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    let error = wizard.error.clone().expect("Enter refuses the placeholder");
    assert!(error.contains("placeholder"), "{error}");
    wizard.delegate();
    assert!(!wizard.reviewing(), "delegating must not accept it either");
    assert!(
        !wizard
            .configuration()
            .and_then(Result::ok)
            .is_some_and(|yaml| yaml.contains(&placeholder))
    );
    type_text(&mut wizard, OPENCLAW_IMAGE);
    wizard.advance();
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    assert_eq!(
        wizard.state().values().pointer(IMAGE_QUESTION),
        Some(&serde_json::json!(OPENCLAW_IMAGE))
    );
}

#[test]
fn the_one_image_of_a_harness_the_sandbox_refers_to_is_chosen() {
    let wizard = template_at_the_image_question(
        |values| {
            let sandbox = values["spec"]["sandboxes"]["assistant"]
                .as_object_mut()
                .unwrap();
            sandbox.remove("harness");
            sandbox.remove("image");
            sandbox.insert("harnessRef".into(), serde_json::json!("shared"));
            values["spec"]["harnesses"] =
                serde_json::json!({"shared": {"kind": "nvidia.fabric.openclaw"}});
        },
        &[OPENCLAW_IMAGE],
    );
    assert_eq!(
        wizard.state().values().pointer(IMAGE_QUESTION),
        Some(&serde_json::json!(OPENCLAW_IMAGE))
    );
}

#[test]
fn an_engine_the_journey_still_asks_about_keeps_the_image_question_open() {
    // No engine answered on the template's socket, so the engine question
    // follows the image question, and the engine chosen there may not hold
    // the image.
    let wizard = template_at_the_image_question(
        |values| {
            values["spec"]["gateway"]["target"]["docker"]["engine"] =
                serde_json::json!("unix:///other/engine.sock");
            with_image(None)(values);
        },
        &[OPENCLAW_IMAGE],
    );
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
}

#[test]
fn going_back_to_a_question_the_image_read_depends_on_leaves_the_image_unanswered() {
    // The template names the engine, so the images stay read at the earlier
    // questions, where the harness or target chosen next may not match them.
    for earlier in [
        "/spec/sandboxes/assistant/harness/kind",
        "/spec/gateway/target",
    ] {
        let mut wizard = template_at_the_image_question(
            |values| {
                values["spec"]["gateway"]["target"]["docker"]["engine"] =
                    serde_json::json!(DOCKER_ENGINE);
                with_image(None)(values);
            },
            &[OPENCLAW_IMAGE],
        );
        assert!(wizard.state().values().pointer(IMAGE_QUESTION).is_some());
        for _ in 0..14 {
            if wizard.question().unwrap().unwrap().id() == earlier {
                break;
            }
            wizard.back();
        }
        assert_eq!(wizard.question().unwrap().unwrap().id(), earlier);
        assert_eq!(
            wizard.state().values().pointer(IMAGE_QUESTION),
            None,
            "{earlier}"
        );
    }
}

#[tokio::test]
async fn keys_typed_while_the_one_image_is_read_do_not_answer_the_next_question() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    let mut queued = std::collections::VecDeque::new();
    let enter = crossterm::event::Event::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE));
    let mut typed = vec![enter];
    // The read ends once the key has been taken off the input.
    let taken = tokio::sync::Notify::new();
    let read = async |queries: Vec<DiscoveryQuery>, _: &CancellationToken| {
        taken.notified().await;
        Ok(observe_fixture(queries))
    };
    let answered = ask_target(
        &mut wizard,
        read,
        vec![query],
        &CancellationToken::new(),
        &mut queued,
        || {
            let event = typed.pop();
            if event.is_some() {
                taken.notify_one();
            }
            Ok(event)
        },
    )
    .await;
    assert!(answered.unwrap());
    assert_ne!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    assert!(queued.is_empty(), "{queued:?}");
}

/// What an engine that holds one hermes image, and an inference endpoint
/// that cannot be reached, say to `queries`.
fn observe_fixture(queries: Vec<DiscoveryQuery>) -> DiscoveryObservations {
    let mut observed = DiscoveryObservations::new();
    for query in queries {
        let observation = match &query {
            DiscoveryQuery::AgentImages(_) => agent_images(&[HERMES_IMAGE]),
            DiscoveryQuery::Inference(_) => {
                DiscoveryObservation::Inference(EndpointObservation::unknown("unreachable"))
            }
            other => panic!("unexpected read {other:?}"),
        };
        observed.record(query, observation);
    }
    observed
}

#[tokio::test]
async fn the_question_after_the_one_image_is_read_for_before_input() {
    // Chain an image question directly into a model question so this test
    // exercises discover_before_input's multi-pass loop independently of the
    // default onboarding question order.
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!("../defaults.yaml")).unwrap();
    let state = JourneyDefinition::new("image-then-model", base)
        .ask([
            "/spec/sandboxes/assistant/harness/kind",
            "/metadata/name",
            "/spec/gateway/target",
            IMAGE_QUESTION,
        ])
        .ask([nemoclaw_authoring::JourneyScope::RouteModels])
        .omit([nemoclaw_authoring::JourneyScope::ActiveAdapterSettings])
        .start(&capabilities)
        .unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard
        .submit(Some(serde_json::json!("nvidia.fabric.hermes")))
        .unwrap();
    let mut wizard = to_the_image_question(wizard);
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    let reads = std::cell::RefCell::new(Vec::new());
    let read = async |queries: Vec<DiscoveryQuery>, _: &CancellationToken| {
        reads.borrow_mut().push(queries.clone());
        Ok(observe_fixture(queries))
    };
    let discovered = discover_before_input(
        &mut wizard,
        read,
        &CancellationToken::new(),
        &mut std::collections::VecDeque::new(),
        || Ok(None),
        |_| Ok(()),
    )
    .await;
    discovered.unwrap();
    let reads = reads.into_inner();
    assert!(
        matches!(
            reads.as_slice(),
            [images, catalog]
                if matches!(images[..], [DiscoveryQuery::AgentImages(_)])
                    && matches!(catalog[..], [DiscoveryQuery::Inference(_)])
        ),
        "{reads:?}"
    );
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.kind(), JourneyQuestionKind::InferenceModel);
}

#[test]
fn without_a_local_image_for_the_harness_the_image_question_says_how_to_build_one() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(&[]));
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.suggestion(), None);
    let note = question
        .note()
        .expect("the question says why it suggests no image");
    assert!(
        note.contains("/docs/build-deploy/build.md#building-agent-images")
            && !note.contains("/blob/v1/"),
        "{note}"
    );
}

/// Ask the target without a terminal: nobody types during the read.
async fn ask(wizard: &mut JourneyWizard, queries: Vec<DiscoveryQuery>) -> bool {
    ask_target(
        wizard,
        unreachable,
        queries,
        &CancellationToken::new(),
        &mut std::collections::VecDeque::new(),
        || Ok(None),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn a_new_questionnaire_asks_which_engines_this_machine_has_exactly_once() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let candidates = [
        "unix:///home/me/.colima/docker.sock",
        "unix:///run/user/501/podman/podman.sock",
    ]
    .into_iter()
    .zip([ComputeDriver::Docker, ComputeDriver::Podman])
    .map(|(engine, compute_driver)| DiscoveryRequest {
        engine: engine.into(),
        compute_driver,
    })
    .collect::<Vec<_>>();
    let mut wizard =
        JourneyWizard::new(capabilities, state).with_local_engine_candidates(candidates.clone());
    let asked: Vec<DiscoveryQuery> = candidates.into_iter().map(DiscoveryQuery::Engine).collect();
    assert_eq!(local_engine_probe(&wizard), asked);

    let queries = local_engine_probe(&wizard);
    assert!(ask(&mut wizard, queries).await);

    // Each read is recorded, even though none could be made, so none is repeated.
    assert!(local_engine_probe(&wizard).is_empty());
    for query in &asked {
        assert!(wizard.observations().contains(query));
    }
}

#[tokio::test]
async fn the_model_catalog_is_asked_when_the_model_question_comes_and_only_once() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    assert_eq!(model_catalog_probe(&wizard), None, "no model question yet");

    for _ in 0..12 {
        if wizard
            .question()
            .unwrap()
            .is_some_and(|question| question.kind() == JourneyQuestionKind::InferenceModel)
        {
            break;
        }
        wizard.advance();
    }
    let document = wizard
        .state()
        .resolve(&wizard.capabilities)
        .unwrap()
        .assessment()
        .document()
        .unwrap()
        .clone();
    let request = inference_request_for_document(&document, wizard.state().current_route())
        .unwrap()
        .unwrap();
    let query = model_catalog_probe(&wizard).expect("the model question needs its catalog");
    assert_eq!(query, DiscoveryQuery::Inference(request.clone()));

    assert!(ask(&mut wizard, vec![query]).await);

    assert_eq!(
        model_catalog_probe(&wizard),
        None,
        "the catalog is read once"
    );
    assert!(wizard.observations().get(&request).is_some());
}

#[tokio::test]
async fn credentials_are_checked_when_review_opens_and_only_once() {
    let mut wizard = reviewing_wizard(unverified_engine());
    let asked = vec![DiscoveryQuery::Credential(CredentialRequest {
        reference: "NVIDIA_API_KEY".into(),
    })];
    assert_eq!(credential_probe(&wizard), asked);

    assert!(ask(&mut wizard, asked).await);

    assert!(credential_probe(&wizard).is_empty(), "each is checked once");
    let text = flat(&screen(&wizard, 100, 40));
    assert!(
        text.contains("when you run apply, we'll ask for NVIDIA_API_KEY"),
        "{text}"
    );
    assert!(!text.contains("export NVIDIA_API_KEY="), "{text}");
}

/// Read as `unreachable` does, except that the engine holds no image.
async fn without_images(
    queries: Vec<DiscoveryQuery>,
    cancel: &CancellationToken,
) -> Result<DiscoveryObservations, Error> {
    let (images, rest): (Vec<_>, Vec<_>) = queries
        .into_iter()
        .partition(|query| matches!(query, DiscoveryQuery::Fabric(_)));
    let mut observed = unreachable(rest, cancel).await?;
    for query in images {
        observed.record(
            query,
            DiscoveryObservation::Fabric(FabricObservation {
                status: ObservationStatus::Unavailable,
                reason: Some("image is not present on the selected engine".into()),
                ..FabricObservation::unknown("fixture")
            }),
        );
    }
    Ok(observed)
}

#[tokio::test]
async fn review_reads_the_image_once_and_says_how_to_get_an_absent_one() {
    let mut wizard = reviewing_wizard(unverified_engine());
    let asked = image_probe(&wizard);
    assert!(
        asked
            .iter()
            .any(|query| matches!(query, DiscoveryQuery::Fabric(_))),
        "{asked:?}"
    );
    assert!(
        ask_target(
            &mut wizard,
            without_images,
            asked,
            &CancellationToken::new(),
            &mut std::collections::VecDeque::new(),
            || Ok(None),
        )
        .await
        .unwrap()
    );
    assert!(image_probe(&wizard).is_empty(), "the image is read once");
    for (width, height) in [(160, 40), (80, 30)] {
        let text = flat(&screen(&wizard, width, height));
        assert!(
            text.contains("will download on first start"),
            "{width}x{height}: {text}"
        );
        // Source-pinned links can wrap within any path segment.
        let unwrapped: String = text
            .chars()
            .filter(|c| !c.is_whitespace() && !matches!(c, '"' | '┃' | '│'))
            .collect();
        assert!(
            unwrapped.contains("/docs/build-deploy/build.md#building-agent-images"),
            "{width}x{height}: {text}"
        );
        assert!(!text.contains("/blob/v1/"), "{text}");
        assert!(!text.contains("not checked"), "{width}x{height}: {text}");
        assert!(
            !text.contains("not been observed"),
            "{width}x{height}: {text}"
        );
    }
}

#[tokio::test]
async fn the_enter_that_reveals_an_absent_image_shows_it_before_saving() {
    let mut wizard = reviewing_wizard(unverified_engine());
    let enter = async |wizard: &mut JourneyWizard| {
        accept_review(
            wizard,
            without_images,
            &CancellationToken::new(),
            &mut std::collections::VecDeque::new(),
            || Ok(None),
        )
        .await
        .unwrap()
    };
    assert!(enter(&mut wizard).await);
    assert!(!wizard.accepted, "the read changed what the review showed");
    assert!(flat(&screen(&wizard, 160, 40)).contains("not present"));
    assert!(enter(&mut wizard).await);
    assert!(wizard.accepted, "the review now shows what saving reads");
}

#[tokio::test]
async fn a_buffered_escape_or_ctrl_c_stops_the_save() {
    use crossterm::event::Event;
    use std::collections::VecDeque;

    for (key, interrupted) in [
        (KeyEvent::from(KeyCode::Esc), false),
        (
            KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL),
            true,
        ),
    ] {
        let mut wizard = reviewing_wizard(unverified_engine());
        let cancel = CancellationToken::new();
        let mut queued = VecDeque::new();
        assert!(
            accept_review(&mut wizard, without_images, &cancel, &mut queued, || {
                Ok(None)
            })
            .await
            .unwrap()
        );
        assert!(
            !wizard.accepted,
            "the updated verdict requires another Enter"
        );

        // The final read can finish before the next poll sees the cancellation
        // behind a terminal event already waiting to be read.
        let mut pending = VecDeque::from([Event::Resize(80, 30), Event::Key(key)]);
        let result = accept_review(&mut wizard, without_images, &cancel, &mut queued, || {
            Ok(pending.pop_front())
        })
        .await;
        if interrupted {
            assert!(matches!(result, Err(Error::Cancelled)), "{result:?}");
        } else {
            assert!(matches!(result, Ok(false)), "{result:?}");
        }
        assert!(!wizard.accepted, "cancellation must stop the save");
    }
}

#[test]
fn a_target_onboarding_did_not_read_is_not_checked_without_asking_for_action() {
    let wizard = reviewing_wizard_with("nvidia.fabric.hermes");
    assert!(wizard.resolution().unwrap().target_assessment().is_none());
    // The image is too long to share a line with its verdict on this screen.
    let text = flat(&screen(&wizard, 100, 40));
    assert!(!text.contains("not checked"), "{text}");
}

#[test]
fn questions_do_not_check_credentials() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    for _ in 0..40 {
        if wizard.question().unwrap().is_none() {
            return;
        }
        assert!(credential_probe(&wizard).is_empty());
        wizard.advance();
    }
    panic!("the journey did not reach review");
}

#[test]
fn credential_availability_appears_on_review_and_not_on_questions() {
    for (status, expected) in [
        (
            ObservationStatus::Available,
            "API key NVIDIA_API_KEY · ✓ found in your environment",
        ),
        (
            ObservationStatus::Unavailable,
            "Next: when you run apply, we'll ask for NVIDIA_API_KEY",
        ),
    ] {
        let capabilities = Capabilities::available();
        let state = load_defaults(&capabilities);
        let mut wizard =
            JourneyWizard::new(capabilities, state).with_local_engine_candidates(vec![]);
        wizard.record(
            DiscoveryQuery::Credential(CredentialRequest {
                reference: "NVIDIA_API_KEY".into(),
            }),
            DiscoveryObservation::Credential(CredentialObservation {
                reference: "NVIDIA_API_KEY".into(),
                status,
                reason: None,
            }),
        );
        wizard.started = true;
        for _ in 0..40 {
            if wizard.question().unwrap().is_none() {
                break;
            }
            for (width, height) in [(160, 35), (72, 24)] {
                let text = flat(&screen(&wizard, width, height));
                assert!(!text.contains("NVIDIA_API_KEY ·"), "{text}");
            }
            wizard.advance();
        }
        assert!(wizard.question().unwrap().is_none(), "review");
        for (width, height) in [(160, 35), (72, 24)] {
            let text = flat(&screen(&wizard, width, height));
            assert!(text.contains(expected), "{width}x{height}: {text}");
            let unset = status == ObservationStatus::Unavailable;
            if width >= 100 {
                let hints = [
                    "https://build.nvidia.com/settings/api-keys",
                    "kept out of the YAML",
                ];
                for hint in hints {
                    assert_eq!(
                        text.contains(hint),
                        unset,
                        "{hint} at {width}x{height}: {text}"
                    );
                }
            }
            assert!(!text.contains("non-interactive"), "{text}");
            assert!(!text.contains("export NVIDIA_API_KEY="), "{text}");
        }
        if status == ObservationStatus::Unavailable {
            let text = review_text(&wizard).join(" ");
            assert!(
                text.contains("Need a key? Get one at https://build.nvidia.com/settings/api-keys"),
                "{text}"
            );
        }
    }
}

#[test]
fn missing_catalog_key_does_not_occupy_the_error_slot_or_hide_engine_failures() {
    use nemoclaw_sdk::{
        discovery::{FabricObservation, ObservationStatus, plan_queries},
        fabric_capabilities::{CompatibilityReport, ImageMetadata, Support},
        fabric_catalog::FabricCatalog,
        inference_discovery::AuthenticationStatus,
    };
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    let mut state = JourneyDefinition::new("catalog-note", base)
        .ask(["/spec/sandboxes/assistant/harness/kind", "/metadata/name"])
        .start(&capabilities)
        .unwrap();
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(serde_json::json!("nvidia.fabric.openclaw")),
        )
        .unwrap();
    let document = state
        .resolve(&capabilities)
        .unwrap()
        .assessment()
        .document()
        .unwrap()
        .clone();
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    let catalog = FabricCatalog::bundled();
    let engine_query = plan_queries(&document)
        .unwrap()
        .into_iter()
        .find(|q| matches!(q, DiscoveryQuery::Engine(_)))
        .unwrap();
    wizard.record(
        engine_query.clone(),
        DiscoveryObservation::Engine(EngineObservation {
            status: ObservationStatus::Available,
            reason: None,
            source: "fixture".into(),
            server_version: Some("1".into()),
            architecture: Some("aarch64".into()),
            operating_system: Some("linux".into()),
            memory_bytes: None,
            cpus: None,
        }),
    );
    let image_query = plan_queries(&document)
        .unwrap()
        .into_iter()
        .find(|q| matches!(q, DiscoveryQuery::Fabric(_)))
        .unwrap();
    wizard.record(
        image_query,
        DiscoveryObservation::Fabric(FabricObservation {
            status: ObservationStatus::Available,
            reason: None,
            source: "fixture".into(),
            image_id: Some("sha256:observed".into()),
            catalog: Some(catalog),
            image: ImageMetadata {
                architecture: Some("arm64".into()),
                operating_system: Some("linux".into()),
                repo_digests: vec![document.spec.sandboxes["assistant"].image.ref_.clone()],
                ..Default::default()
            },
            compatibility: Some(CompatibilityReport {
                status: Support::Supported,
                adapter_id: None,
                checks: Vec::new(),
            }),
        }),
    );
    let request = inference_request_for_document(&document, wizard.state().current_route())
        .unwrap()
        .unwrap();
    wizard.record(
        DiscoveryQuery::Inference(request),
        DiscoveryObservation::Inference(EndpointObservation {
            status: ObservationStatus::Unavailable,
            reason: None,
            source: "fixture".into(),
            reachable: Some(true),
            authentication: AuthenticationStatus::Required,
            models: Vec::new(),
            api_verified: false,
        }),
    );
    let before = wizard.state().values().clone();
    wizard.delegate();
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    assert_eq!(wizard.state().values(), &before);
    assert!(wizard.history.is_empty());
    let mut terminal = Terminal::new(TestBackend::new(160, 35)).unwrap();
    terminal.draw(|frame| wizard.render(frame)).unwrap();
    assert!(
        terminal
            .backend()
            .to_string()
            .contains("Model catalog needs credential NVIDIA_API_KEY")
    );
    wizard.record(
        engine_query,
        DiscoveryObservation::Engine(EngineObservation {
            status: ObservationStatus::Unavailable,
            reason: None,
            source: "fixture".into(),
            server_version: None,
            architecture: None,
            operating_system: None,
            memory_bytes: None,
            cpus: None,
        }),
    );
    wizard.delegate();
    assert!(
        wizard
            .error
            .as_deref()
            .unwrap()
            .contains("Target engine and image compatibility")
    );
}

/// Ask this machine about one Docker engine, which answers as `status` says,
/// then accept suggestions up to the engine question.
async fn wizard_at_engine_question(
    status: nemoclaw_sdk::discovery::ObservationStatus,
) -> JourneyWizard {
    let mut wizard = wizard_with_one_docker_engine(status).await;
    wizard.started = true;
    for _ in 0..20 {
        if wizard
            .question()
            .unwrap()
            .is_some_and(|question| question.id() == "/spec/gateway/target/docker/engine")
        {
            return wizard;
        }
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    panic!("the journey never asked for the engine");
}

fn screen(wizard: &JourneyWizard, width: u16, height: u16) -> String {
    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    terminal.draw(|frame| wizard.render(frame)).unwrap();
    terminal.backend().to_string()
}

#[tokio::test]
async fn engine_question_says_why_it_has_no_suggestion_when_no_engine_answered() {
    use nemoclaw_sdk::discovery::ObservationStatus;
    let wizard = wizard_at_engine_question(ObservationStatus::Unavailable).await;
    for (width, height) in [(80, 24), (140, 40)] {
        let screen = screen(&wizard, width, height);
        let flat = flat(&screen);
        assert!(
            flat.contains("No docker engine answered on this machine."),
            "{screen}"
        );
        assert!(flat.contains("to its socket."), "{screen}");
    }
}

/// The default journey at review. This machine answered for no engine, and the
/// engine the document names was read as `engine`.
fn reviewing_wizard(engine: EngineObservation) -> JourneyWizard {
    let capabilities = Capabilities::available();
    let mut state = load_defaults(&capabilities);
    // The document is complete once the agent, its name, and its image are chosen.
    for (id, answer) in [
        (
            "/spec/sandboxes/assistant/harness/kind",
            "nvidia.fabric.openclaw",
        ),
        ("/metadata/name", "openclaw"),
        ("/spec/sandboxes/assistant/image/ref", AGENT_IMAGE),
    ] {
        state
            .answer(&capabilities, id, Some(serde_json::json!(answer)))
            .unwrap();
    }
    let document = state
        .resolve(&capabilities)
        .unwrap()
        .assessment()
        .document()
        .unwrap()
        .clone();
    let query = discovery_queries(&document, state.current_route())
        .unwrap()
        .into_iter()
        .find(|query| matches!(query, DiscoveryQuery::Engine(_)))
        .expect("a managed gateway reads its engine");
    let mut observed = DiscoveryObservations::new();
    observed.record(query, DiscoveryObservation::Engine(engine));
    let mut wizard = JourneyWizard::new(capabilities, state).with_local_engine_candidates(vec![]);
    wizard.remember(observed);
    wizard.started = true;
    for _ in 0..40 {
        if wizard.question().unwrap().is_none() {
            return wizard;
        }
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    panic!("the journey did not reach review");
}

fn unverified_engine() -> EngineObservation {
    EngineObservation::unknown("fixture")
}

fn conflicting_engine() -> EngineObservation {
    EngineObservation {
        reason: Some("target rejected engine".into()),
        ..engine_observation(nemoclaw_sdk::discovery::ObservationStatus::Unavailable)
    }
}

/// An engine the fixture host read as `status`.
fn engine_observation(status: nemoclaw_sdk::discovery::ObservationStatus) -> EngineObservation {
    EngineObservation {
        status,
        reason: None,
        source: "fixture".into(),
        server_version: None,
        architecture: None,
        operating_system: None,
        memory_bytes: None,
        cpus: None,
    }
}

/// Scroll the review as far as it goes; it draws first so the view knows its limit.
fn scroll_to_end(wizard: &mut JourneyWizard, width: u16, height: u16) {
    screen(wizard, width, height);
    for _ in 0..500 {
        wizard.next();
    }
}

/// The last screen of the review.
fn review_end(wizard: &mut JourneyWizard, width: u16, height: u16) -> String {
    scroll_to_end(wizard, width, height);
    screen(wizard, width, height)
}

fn flat(screen: &str) -> String {
    screen.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn drawn(wizard: &JourneyWizard, width: u16, height: u16) -> ratatui::buffer::Buffer {
    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    terminal.draw(|frame| wizard.render(frame)).unwrap();
    terminal.backend().buffer().clone()
}

/// The foreground of the first cell of `needle` on the rendered screen.
fn foreground_of(wizard: &JourneyWizard, needle: &str) -> ratatui::style::Color {
    let buffer = drawn(wizard, 100, 40);
    for y in 0..buffer.area.height {
        let row = (0..buffer.area.width)
            .map(|x| buffer[(x, y)].symbol().to_owned())
            .collect::<String>();
        if let Some(column) = row.find(needle) {
            let x = row[..column].chars().count() as u16;
            return buffer[(x, y)].fg;
        }
    }
    panic!("{needle:?} is not on screen");
}

#[test]
fn review_opens_with_the_unverified_target_and_every_reason_above_the_yaml() {
    let wizard = reviewing_wizard(unverified_engine());
    for (width, height) in [(72, 30), (80, 30), (140, 40)] {
        let screen = screen(&wizard, width, height);
        let text = flat(&screen);
        for expected in [
            "Image nc-fabric",
            "not checked yet",
            "No docker engine answered on this machine.",
            "The selected engine remains unverified.",
            "The selected image's Fabric capabilities have not been observed.",
        ] {
            assert!(text.contains(expected), "{width}x{height}: {screen}");
        }
        if let Some(yaml) = screen.find("kind:") {
            assert!(screen.find("not checked yet") < Some(yaml), "{screen}");
        }
        assert!(!text.contains("Target:"), "{screen}");
    }
    for unverified in ["not checked yet", "No docker engine answered"] {
        assert_eq!(foreground_of(&wizard, unverified), super::view::WARNING);
    }
}

#[test]
fn a_target_conflict_blocks_saving_and_says_why_on_the_review() {
    let mut wizard = reviewing_wizard(conflicting_engine());
    for (width, height) in [(80, 24), (140, 40)] {
        wizard.review_scroll = 0;
        let screen = screen(&wizard, width, height);
        let text = flat(&screen);
        assert!(
            text.contains("This setup can't run on this machine yet:"),
            "{screen}"
        );
        // The conflict prevents saving, so it leads the screen.
        assert!(
            text.find("This setup can't run on this machine yet:") < text.find("Agent OpenClaw"),
            "{screen}"
        );
        assert!(text.contains("Image nc-fabric"), "{screen}");
        assert!(text.contains("conflict"), "{screen}");
        assert!(
            text.contains("The selected engine does not meet gateway prerequisites."),
            "{screen}"
        );
        assert!(!text.contains("Enter save"), "{screen}");
        let end = flat(&review_end(&mut wizard, width, height));
        assert!(!end.contains("Press Enter to save"), "{end}");
    }
    wizard.advance();
    assert!(!wizard.accepted);
    assert_eq!(wizard.error, None);
}

#[test]
fn a_target_conflict_is_shown_in_the_error_colour() {
    let wizard = reviewing_wizard(conflicting_engine());
    assert_eq!(
        foreground_of(&wizard, "This setup can't run on this machine yet:"),
        super::view::ERROR
    );
}

#[test]
fn an_unverified_target_still_saves() {
    let mut wizard = reviewing_wizard(unverified_engine());
    assert!(flat(&screen(&wizard, 80, 24)).contains("Enter save"));
    assert!(flat(&review_end(&mut wizard, 80, 24)).contains("Press Enter to save."));
    wizard.advance();
    assert!(wizard.accepted);
}

#[test]
fn review_scroll_stops_at_the_last_line_and_shows_a_scrollbar() {
    let mut wizard = reviewing_wizard(unverified_engine());
    let last = wizard.saved_yaml().map_or_else(
        |_| String::new(),
        |yaml| yaml.lines().last().unwrap().trim().to_owned(),
    );
    assert!(!last.is_empty());
    wizard.toggle_configuration();
    assert!(screen(&wizard, 80, 24).contains('┃'), "no scrollbar");
    scroll_to_end(&mut wizard, 80, 24);
    let bottom = screen(&wizard, 80, 24);
    assert!(flat(&bottom).contains(&last), "{bottom}");
    let capped = wizard.review_scroll;
    wizard.previous();
    assert_eq!(wizard.review_scroll, capped - 1);
    assert!(
        !screen(&wizard, 80, 400).contains('┃'),
        "a short review needs no scrollbar"
    );
}

#[test]
fn an_unverified_target_the_journey_requires_blocks_saving_in_the_error_colour() {
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    let state = JourneyDefinition::new("target-gated", base)
        .require_target([TargetPrerequisite::EngineAndImageCompatible])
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
    let document = state
        .resolve(&capabilities)
        .unwrap()
        .assessment()
        .document()
        .unwrap()
        .clone();
    let engine = discovery_queries(&document, None)
        .unwrap()
        .into_iter()
        .find(|query| matches!(query, DiscoveryQuery::Engine(_)))
        .unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.record(engine, DiscoveryObservation::Engine(unverified_engine()));
    wizard.started = true;
    assert!(wizard.question().unwrap().is_none());
    let text = flat(&screen(&wizard, 100, 40));
    assert!(
        text.contains("This setup can't run on this machine yet:"),
        "{text}"
    );
    assert!(!text.contains("Enter save"), "{text}");
    assert_eq!(
        foreground_of(&wizard, "This setup can't run on this machine yet:"),
        super::view::ERROR
    );
}

/// The scrollbar's symbols down the review's right edge, top to bottom.
fn scrollbar_column(wizard: &JourneyWizard, width: u16, height: u16) -> String {
    let buffer = drawn(wizard, width, height);
    (4..height - 2)
        .map(|y| buffer[(width - 3, y)].symbol().to_owned())
        .collect()
}

#[test]
fn the_scrollbar_thumb_reaches_each_end_with_the_review() {
    let mut wizard = reviewing_wizard(unverified_engine());
    wizard.toggle_configuration();
    let top = scrollbar_column(&wizard, 80, 24);
    assert!(top.starts_with('┃'), "{top}");
    scroll_to_end(&mut wizard, 80, 24);
    let bottom = scrollbar_column(&wizard, 80, 24);
    assert!(bottom.ends_with('┃'), "{bottom}");
}

#[test]
fn review_opens_at_the_top_after_going_back_and_returning() {
    let mut wizard = reviewing_wizard(unverified_engine());
    wizard.toggle_configuration();
    screen(&wizard, 80, 24);
    for _ in 0..10 {
        wizard.next();
    }
    assert!(wizard.review_scroll > 0);
    wizard.back();
    wizard.advance();
    assert!(wizard.question().unwrap().is_none());
    assert_eq!(wizard.review_scroll, 0);
}

#[test]
fn the_default_harness_menu_offers_openclaw_hermes_then_pi() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.advance();
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), "/spec/sandboxes/assistant/harness/kind");
    assert_eq!(
        question.choices(),
        [
            serde_json::json!("nvidia.fabric.openclaw"),
            serde_json::json!("nvidia.fabric.hermes"),
            serde_json::json!("nvidia.fabric.pi")
        ]
    );
    assert_eq!(
        question.suggestion(),
        Some(&serde_json::json!("nvidia.fabric.openclaw"))
    );
}

fn key(code: KeyCode) -> KeyEvent {
    KeyEvent::new(code, KeyModifiers::NONE)
}

fn type_text(wizard: &mut JourneyWizard, text: &str) {
    for character in text.chars() {
        wizard.press(key(KeyCode::Char(character)));
    }
}

/// The default journey at the question `id`, accepting every suggestion before it.
fn wizard_at(id: &str) -> JourneyWizard {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    for _ in 0..20 {
        if wizard
            .question()
            .unwrap()
            .is_some_and(|question| question.id() == id)
        {
            return wizard;
        }
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    panic!("the default journey never asked {id}");
}

/// The text answer's line on screen: the one with the cursor.
fn input_line(wizard: &JourneyWizard) -> String {
    screen(wizard, 100, 40)
        .lines()
        .find(|line| line.contains('▌'))
        .expect("a text question draws a cursor")
        .trim_matches('"')
        .trim()
        // The focus bar beside the active question.
        .trim_start_matches('┃')
        .trim()
        .to_owned()
}

#[test]
fn after_tab_backspace_removes_one_character_of_the_suggestion() {
    let mut wizard = wizard_at("/metadata/name");
    wizard.press(key(KeyCode::Tab));
    wizard.press(key(KeyCode::Backspace));
    assert_eq!(input_line(&wizard), "opencla▌");
    type_text(&mut wizard, "w-2");
    wizard.press(key(KeyCode::Enter));
    assert_eq!(
        wizard.state().values().pointer("/metadata/name"),
        Some(&serde_json::json!("openclaw-2"))
    );
}

#[test]
fn an_emptied_answer_shows_the_suggestion_as_a_placeholder_not_as_typed_text() {
    let mut wizard = wizard_at("/metadata/name");
    type_text(&mut wizard, "x");
    wizard.press(key(KeyCode::Backspace));
    // The cursor comes before the suggestion, which is marked in text.
    assert_eq!(input_line(&wizard), "▌openclaw  (suggested)");
    let placeholder = foreground_of(&wizard, "openclaw");
    type_text(&mut wizard, "openclaw");
    assert_ne!(
        placeholder,
        foreground_of(&wizard, "openclaw"),
        "the placeholder is drawn unlike typed text"
    );
}

#[test]
fn enter_on_an_empty_answer_accepts_the_suggestion() {
    let mut wizard = wizard_at("/metadata/name");
    type_text(&mut wizard, "x");
    wizard.press(key(KeyCode::Backspace));
    wizard.press(key(KeyCode::Enter));
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    assert_eq!(
        wizard.state().values().pointer("/metadata/name"),
        Some(&serde_json::json!("openclaw"))
    );
}

#[test]
fn typing_replaces_the_placeholder() {
    let mut wizard = wizard_at("/metadata/name");
    type_text(&mut wizard, "my-agent");
    assert_eq!(input_line(&wizard), "my-agent▌");
    wizard.press(key(KeyCode::Enter));
    assert_eq!(
        wizard.state().values().pointer("/metadata/name"),
        Some(&serde_json::json!("my-agent"))
    );
}

#[test]
fn an_optional_suggested_value_is_left_out_with_the_omit_key_the_screen_names() {
    let engine = "/spec/gateway/target/docker/engine";
    let mut wizard = wizard_at(engine);
    let question = wizard.question().unwrap().unwrap();
    assert!(question.omittable() && question.suggestion().is_some());
    // The narrowest terminal the wizard draws still names the key.
    let screen = screen(&wizard, 72, 24);
    assert!(screen.contains("Ctrl+O  skip"), "{screen}");
    wizard.press(KeyEvent::new(KeyCode::Char('o'), KeyModifiers::CONTROL));
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    assert_eq!(
        wizard.state().decision_status(engine),
        nemoclaw_authoring::DecisionStatus::Omitted
    );
    assert_eq!(wizard.state().values().pointer(engine), None);
}

#[test]
fn a_suggested_text_question_names_every_key_at_the_narrowest_width() {
    let wizard = wizard_at("/metadata/name");
    let screen = screen(&wizard, 72, 24);
    for keys in ["Tab  edit suggestion", "Enter  continue", "Esc  quit"] {
        assert!(screen.contains(keys), "{keys}: {screen}");
    }
}

#[test]
fn another_model_entry_starts_empty_because_enter_needs_a_typed_identifier() {
    let mut wizard =
        wizard_at("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model");
    let question = wizard.question().unwrap().unwrap();
    assert!(question.suggestion().is_some());
    wizard.selected = question.choices().len();
    wizard.selection_changed = true;
    wizard.press(key(KeyCode::Enter));
    assert!(wizard.custom_answer);
    assert_eq!(input_line(&wizard), "▌");
    wizard.press(key(KeyCode::Tab));
    wizard.press(key(KeyCode::Enter));
    assert_eq!(wizard.error.as_deref(), Some("Enter a model identifier."));
}

#[test]
fn an_explicit_policy_is_not_summarized_as_isolated() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../examples/features/explicit-policy.yaml");
    let wizard = reviewing_template(&path);
    let text = flat(&screen(&wizard, 160, 60));
    assert!(
        text.contains("Internet Custom rules from your configuration file"),
        "{text}"
    );
    assert!(!text.contains("Isolated"), "{text}");
}

#[test]
fn a_referenced_policy_is_not_summarized_as_isolated() {
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/features/explicit-policy.yaml"
    ))
    .unwrap();
    let network = &mut values["spec"]["sandboxes"]["assistant"]["network"];
    let policy = network["policy"]["explicit"].take();
    *network = serde_json::json!({"policyRef": "docs-only"});
    values["spec"]["policies"] = serde_json::json!({"docs-only": policy});
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("template.yaml");
    std::fs::write(&path, serde_json::to_vec(&values).unwrap()).unwrap();
    let wizard = reviewing_template(&path);
    let text = flat(&screen(&wizard, 160, 60));
    assert!(
        text.contains("Internet Custom rules from your configuration file"),
        "{text}"
    );
    assert!(!text.contains("Isolated"), "{text}");
}

#[test]
fn a_gateway_whose_policy_apf_authors_is_not_summarized_as_isolated() {
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/onboarding/openclaw.yaml"
    ))
    .unwrap();
    values["spec"]["gateway"]["policyAuthority"] = serde_json::json!({
        "apf": {"registration": "managed", "endpoint": "https://host.docker.internal:18202"}
    });
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("template.yaml");
    std::fs::write(&path, serde_json::to_vec(&values).unwrap()).unwrap();
    let wizard = reviewing_template(&path);
    let text = flat(&screen(&wizard, 160, 60));
    assert!(
        text.contains("Internet Managed by your cluster's network policy"),
        "{text}"
    );
    assert!(!text.contains("Isolated"), "{text}");
}

#[test]
fn an_open_configuration_file_marks_and_rules_its_wrapped_lines() {
    let mut wizard = reviewing_wizard_with("nvidia.fabric.hermes");
    wizard.toggle_configuration();
    let longest = wizard
        .saved_yaml()
        .unwrap()
        .lines()
        .map(|line| line.chars().count())
        .max()
        .unwrap();
    assert!(longest > 72, "no line wraps at 72 columns");
    // Scroll to the first screen that shows a wrapped line.
    screen(&wizard, 72, 24);
    for _ in 0..500 {
        if screen(&wizard, 72, 24).contains('↪') {
            break;
        }
        wizard.next();
    }
    let screen = screen(&wizard, 72, 24);
    let rows = screen
        .lines()
        .map(|line| line.trim_matches('"').trim_start())
        .skip_while(|line| !line.starts_with('│'))
        .take_while(|line| line.starts_with('│'))
        .collect::<Vec<_>>();
    assert!(rows.len() > 5, "{screen}");
    let yaml = wizard.saved_yaml().unwrap();
    let mut continued = 0;
    for row in rows {
        let Some(text) = row.strip_prefix('│') else {
            panic!("{row:?} in {screen}");
        };
        // The scrollbar track ends the row.
        let text = text.trim().trim_end_matches(['│', '┃']).trim();
        assert!(!text.is_empty(), "a wrap leaves a blank row in {screen}");
        if text.starts_with('↪') {
            continued += 1;
        } else {
            assert!(
                yaml.lines().any(|line| line.trim_start().starts_with(text)),
                "{row:?} continues a line without a marker in {screen}"
            );
        }
    }
    assert!(continued > 0, "{screen}");
}

#[test]
fn the_review_footer_fits_the_narrowest_terminal() {
    let mut wizard = reviewing_wizard_with("nvidia.fabric.hermes");
    for _ in 0..2 {
        let text = flat(&screen(&wizard, 72, 24));
        for key in ["Enter save", "Tab YAML", "Esc quit"] {
            assert!(text.contains(key), "{key:?} in {text}");
        }
        wizard.toggle_configuration();
    }
}

const SERVICE_IMAGE_QUESTION: &str = "/spec/services/super/image";
const VLLM_IMAGE: &str =
    "nc-prototype-vllm@sha256:7777777777777777777777777777777777777777777777777777777777777777";
const OLDER_VLLM_IMAGE: &str =
    "nc-prototype-vllm@sha256:8888888888888888888888888888888888888888888888888888888888888888";
const RELEASE_VLLM_IMAGE: &str = "ghcr.io/nvidia/nemoclaw/v1/vllm@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/// The DGX Spark OpenClaw example, a managed vLLM service named `super`, on a
/// machine whose one Docker engine answered, at the service's image question.
/// The example's placeholder agent image is replaced on the way.
fn at_the_service_image_question(capabilities: Capabilities) -> JourneyWizard {
    at_the_service_image_question_with(capabilities, |_| {})
}

/// The DGX Spark OpenClaw example after `edit`, at the service's image question.
fn at_the_service_image_question_with(
    capabilities: Capabilities,
    edit: impl FnOnce(&mut Value),
) -> JourneyWizard {
    let mut values: Value = serde_saphyr::from_slice(include_bytes!(
        "../../../../examples/platforms/docker/vllm/dgx-spark/openclaw-dgx-spark.yaml"
    ))
    .unwrap();
    edit(&mut values);
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("template.yaml");
    std::fs::write(&path, values.to_string()).unwrap();
    let state = load_journey(Source::Template(&path), &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    for _ in 0..60 {
        let question = wizard.question().unwrap().expect("a question");
        if question.id() == SERVICE_IMAGE_QUESTION {
            return wizard;
        }
        if question.id() == IMAGE_QUESTION {
            wizard.submit(Some(serde_json::json!(AGENT_IMAGE))).unwrap();
            continue;
        }
        wizard.advance();
        assert!(
            wizard.error.is_none(),
            "{}: {:?}",
            question.id(),
            wizard.error
        );
    }
    panic!("the journey did not reach the service image question");
}

/// The engine's runtime images for the backend asked about.
fn runtime_images(references: &[&str]) -> DiscoveryObservation {
    DiscoveryObservation::RuntimeImages(RuntimeImagesObservation {
        status: ObservationStatus::Available,
        reason: None,
        references: references
            .iter()
            .map(|reference| (*reference).into())
            .collect(),
    })
}

/// The bundled capabilities with a `v0.1.0-rc.5` release whose pins name
/// `image` as its vLLM runtime.
fn with_release_vllm_image(image: &str) -> Capabilities {
    let pins = serde_json::json!({
        "release": "v0.1.0-rc.5",
        "components": {
            "fabric": {
                "version": nemoclaw_sdk::fabric_catalog::FabricCatalog::bundled_ref().fabric_revision
            },
            "vllm": {"image": image, "version": "v0.1.0-rc.5"},
        },
        "agentImages": [],
    });
    Capabilities::available()
        .with_release_pins(pins.to_string().as_bytes(), "v0.1.0-rc.5")
        .unwrap()
}

#[test]
fn the_only_vllm_image_on_the_engine_answers_the_service_image_question() {
    let mut wizard = at_the_service_image_question(Capabilities::available());
    let query = runtime_images_probe(&wizard).expect("the service image question reads the engine");
    assert_eq!(
        query,
        DiscoveryQuery::RuntimeImages(nemoclaw_sdk::discovery::RuntimeImagesRequest {
            engine: "unix:///var/run/docker.sock".into(),
            backend: "vllm".into(),
            // The example's service uses bearer authentication.
            labels: [
                ("org.nemoclaw.backend", "vllm"),
                ("org.nemoclaw.inference.authentication", "bearer-v1"),
                ("org.nemoclaw.inference.routes", "openai-v2"),
            ]
            .into_iter()
            .map(|(key, value)| (key.into(), value.into()))
            .collect(),
        })
    );
    wizard.record(query, runtime_images(&[VLLM_IMAGE]));
    assert_ne!(
        wizard
            .question()
            .unwrap()
            .map(|question| question.id().to_owned()),
        Some(SERVICE_IMAGE_QUESTION.to_owned()),
        "the sole image should answer the question"
    );
    assert_eq!(
        wizard.state().values().pointer(SERVICE_IMAGE_QUESTION),
        Some(&serde_json::json!(VLLM_IMAGE))
    );
    let text = flat(&screen(&wizard, 160, 40));
    assert!(
        text.contains("only image discovered for this service's runtime"),
        "{text}"
    );
    assert!(text.contains(VLLM_IMAGE), "{text}");
}

#[test]
fn several_vllm_images_stay_a_choice_that_suggests_the_newest() {
    let mut wizard = at_the_service_image_question(Capabilities::available());
    let query = runtime_images_probe(&wizard).unwrap();
    wizard.record(query, runtime_images(&[VLLM_IMAGE, OLDER_VLLM_IMAGE]));
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), SERVICE_IMAGE_QUESTION);
    assert_eq!(
        question.choices(),
        [
            serde_json::json!(VLLM_IMAGE),
            serde_json::json!(OLDER_VLLM_IMAGE)
        ]
    );
    assert_eq!(question.suggestion(), Some(&serde_json::json!(VLLM_IMAGE)));
}

#[test]
fn the_release_vllm_image_answers_when_the_engine_has_none() {
    let mut wizard = at_the_service_image_question(with_release_vllm_image(RELEASE_VLLM_IMAGE));
    let query = runtime_images_probe(&wizard).unwrap();
    wizard.record(query, runtime_images(&[]));
    assert_eq!(
        wizard.state().values().pointer(SERVICE_IMAGE_QUESTION),
        Some(&serde_json::json!(RELEASE_VLLM_IMAGE))
    );
}

/// When the engine holds vLLM images it can't offer, the release image is
/// offered beside the read's reason instead of being chosen without asking.
#[test]
fn engine_images_the_read_could_not_offer_keep_its_reason_beside_the_release_image() {
    let mut wizard = at_the_service_image_question(with_release_vllm_image(RELEASE_VLLM_IMAGE));
    let query = runtime_images_probe(&wizard).unwrap();
    let reason = "Images for vllm were found, but none has a repository digest. On Docker Desktop, enable the containerd image store and rebuild the image.";
    wizard.record(
        query,
        DiscoveryObservation::RuntimeImages(RuntimeImagesObservation {
            status: ObservationStatus::Available,
            reason: Some(reason.into()),
            references: Vec::new(),
        }),
    );
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), SERVICE_IMAGE_QUESTION);
    assert_eq!(question.choices(), [serde_json::json!(RELEASE_VLLM_IMAGE)]);
    let note = question.note().unwrap_or_default();
    assert!(note.contains("containerd image store"), "{note}");
    assert!(note.contains("release image"), "{note}");
    assert!(!note.contains("No vllm image was found"), "{note}");
}

#[test]
fn an_engine_without_vllm_images_links_the_runtime_build_instructions() {
    let mut wizard = at_the_service_image_question(Capabilities::available());
    let query = runtime_images_probe(&wizard).unwrap();
    wizard.record(query, runtime_images(&[]));
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), SERVICE_IMAGE_QUESTION);
    let note = question.note().unwrap_or_default();
    assert!(note.contains("building-a-runtime-image"), "{note}");
}

#[test]
fn an_explicit_template_service_image_stays_the_default_and_enter_keeps_it() {
    let mut wizard = at_the_service_image_question_with(Capabilities::available(), |values| {
        values["spec"]["services"]["super"]["image"] = serde_json::json!(OLDER_VLLM_IMAGE);
    });
    let query = runtime_images_probe(&wizard).unwrap();
    wizard.record(query, runtime_images(&[VLLM_IMAGE]));
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), SERVICE_IMAGE_QUESTION);
    assert_eq!(
        question.choices(),
        [
            serde_json::json!(OLDER_VLLM_IMAGE),
            serde_json::json!(VLLM_IMAGE)
        ]
    );
    assert_eq!(
        question.suggestion(),
        Some(&serde_json::json!(OLDER_VLLM_IMAGE))
    );
    wizard.press(key(KeyCode::Enter));
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    assert_eq!(
        wizard.state().values().pointer(SERVICE_IMAGE_QUESTION),
        Some(&serde_json::json!(OLDER_VLLM_IMAGE))
    );
}

#[test]
fn going_back_from_an_automatically_selected_runtime_image_allows_typing_another() {
    let mut wizard = at_the_service_image_question(Capabilities::available());
    let query = runtime_images_probe(&wizard).unwrap();
    wizard.record(query, runtime_images(&[VLLM_IMAGE]));
    assert_eq!(
        wizard.state().values().pointer(SERVICE_IMAGE_QUESTION),
        Some(&serde_json::json!(VLLM_IMAGE))
    );
    wizard.press(key(KeyCode::Left));
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), SERVICE_IMAGE_QUESTION);
    assert!(question.allows_custom_answer());
    let shown = flat(&screen(&wizard, 140, 40));
    assert!(shown.contains("Type another image"), "{shown}");
    wizard.press(key(KeyCode::Down));
    wizard.press(key(KeyCode::Enter));
    assert!(wizard.custom_answer);
    for ch in OLDER_VLLM_IMAGE.chars() {
        wizard.press(key(KeyCode::Char(ch)));
    }
    wizard.press(key(KeyCode::Enter));
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    assert_eq!(
        wizard.state().values().pointer(SERVICE_IMAGE_QUESTION),
        Some(&serde_json::json!(OLDER_VLLM_IMAGE))
    );
}

/// A read that lands after going back to the service image question doesn't
/// answer it again under the user.
#[test]
fn a_late_read_does_not_answer_the_service_image_question_going_back_reached() {
    let mut wizard = at_the_service_image_question(Capabilities::available());
    let query = runtime_images_probe(&wizard).unwrap();
    wizard.record(query.clone(), runtime_images(&[VLLM_IMAGE]));
    assert_ne!(
        wizard.question().unwrap().unwrap().id(),
        SERVICE_IMAGE_QUESTION
    );
    wizard.press(key(KeyCode::Left));
    wizard.record(query, runtime_images(&[VLLM_IMAGE]));
    assert_eq!(
        wizard.question().unwrap().unwrap().id(),
        SERVICE_IMAGE_QUESTION
    );
    assert!(wizard.automatic_image.is_none());
    // Answering moves on as before.
    wizard.press(key(KeyCode::Enter));
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    assert_eq!(
        wizard.state().values().pointer(SERVICE_IMAGE_QUESTION),
        Some(&serde_json::json!(VLLM_IMAGE))
    );
}

#[test]
fn an_explicit_template_service_image_stays_the_default_over_release_fallback() {
    let mut wizard =
        at_the_service_image_question_with(with_release_vllm_image(RELEASE_VLLM_IMAGE), |values| {
            values["spec"]["services"]["super"]["image"] = serde_json::json!(OLDER_VLLM_IMAGE);
        });
    let query = runtime_images_probe(&wizard).unwrap();
    wizard.record(query, runtime_images(&[]));
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), SERVICE_IMAGE_QUESTION);
    assert_eq!(
        question.choices(),
        [
            serde_json::json!(OLDER_VLLM_IMAGE),
            serde_json::json!(RELEASE_VLLM_IMAGE)
        ]
    );
    assert_eq!(
        question.suggestion(),
        Some(&serde_json::json!(OLDER_VLLM_IMAGE))
    );
    let note = question.note().unwrap_or_default();
    assert!(note.contains("also offered"), "{note}");
    wizard.press(key(KeyCode::Enter));
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    assert_eq!(
        wizard.state().values().pointer(SERVICE_IMAGE_QUESTION),
        Some(&serde_json::json!(OLDER_VLLM_IMAGE))
    );
}

/// A machine whose firmware is `firmware`, with 128 GiB of memory and `gpus`.
fn dgx_host(
    firmware: nemoclaw_runtime::hardware::firmware::FirmwareIdentity,
    gpus: &[(&str, u32)],
) -> crate::express::Host {
    use nemoclaw_runtime::hardware::{Capacity, GIB, Gpu, GpuMemory};
    let mut capacity = Capacity {
        firmware,
        architecture: "arm64".into(),
        total: 128 * GIB,
        available: 120 * GIB,
        free: 100 * GIB,
        ..Default::default()
    };
    capacity.set_gpus(
        gpus.iter()
            .enumerate()
            .map(|(index, (name, compute))| Gpu {
                pci_device_id: None,
                index: index as u32,
                uuid: format!("GPU-{index}0000000-0000-0000-0000-000000000000"),
                name: (*name).into(),
                driver_major: 580,
                compute_capability: *compute,
                memory: (*compute == 103).then_some(GpuMemory {
                    total: 252 * GIB,
                    free: 250 * GIB,
                }),
            })
            .collect(),
    );
    crate::express::Host {
        firmware,
        capacity: Ok(capacity),
        ollama: None,
    }
}

fn dgx_spark() -> crate::express::Host {
    dgx_host(
        nemoclaw_runtime::hardware::firmware::FirmwareIdentity::DgxSpark,
        &[("NVIDIA GB10", 121)],
    )
}

/// The default journey on a machine whose one Docker engine answered, on the
/// welcome screen after onboarding read `host` for Express.
fn welcomed_on(host: crate::express::Host, mode: crate::ExpressMode) -> JourneyWizard {
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard.started = false;
    assert!(host_pending(&wizard));
    check_express(&mut wizard, mode, host).unwrap();
    assert!(!host_pending(&wizard));
    wizard
}

#[test]
fn the_welcome_screen_offers_express_on_a_qualifying_dgx_spark() {
    let wizard = welcomed_on(dgx_spark(), crate::ExpressMode::Offer);
    let text = flat(&screen(&wizard, 160, 40));
    assert!(
        text.contains("Detected DGX Spark with NVIDIA GB10."),
        "{text}"
    );
    assert!(
        text.contains("nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4"),
        "{text}"
    );
    assert!(text.contains("Enter Express"), "{text}");
    assert!(text.contains("G choose step by step"), "{text}");
}

#[test]
fn express_asks_only_for_the_images_discovery_leaves_open_and_saves_the_live_case_deployment() {
    let mut wizard = welcomed_on(dgx_spark(), crate::ExpressMode::Offer);
    wizard.advance();
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(&[OPENCLAW_IMAGE]));
    assert_eq!(
        wizard.question().unwrap().unwrap().id(),
        SERVICE_IMAGE_QUESTION
    );
    let query = runtime_images_probe(&wizard).unwrap();
    wizard.record(query, runtime_images(&[VLLM_IMAGE]));
    assert!(wizard.reviewing(), "{:?}", wizard.question());
    wizard.advance();
    assert!(wizard.accepted, "{:?}", wizard.error);
    let saved: Value = serde_saphyr::from_str(&wizard.saved_yaml().unwrap()).unwrap();
    for (pointer, expected) in [
        ("/spec/gateway/target/docker/engine", DOCKER_ENGINE),
        ("/spec/sandboxes/assistant/image/ref", OPENCLAW_IMAGE),
        ("/spec/services/super/image", VLLM_IMAGE),
        ("/spec/services/super/hardware/profile", "dgx-spark"),
        (
            "/spec/sandboxes/assistant/harness/kind",
            "nvidia.fabric.openclaw",
        ),
    ] {
        assert_eq!(
            saved.pointer(pointer),
            Some(&serde_json::json!(expected)),
            "{pointer}"
        );
    }
}

#[test]
fn review_and_receipt_include_managed_service_runtime_image() {
    let mut wizard = welcomed_on(dgx_spark(), crate::ExpressMode::Offer);
    wizard.advance();
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(&[OPENCLAW_IMAGE]));
    let query = runtime_images_probe(&wizard).unwrap();
    wizard.record(query, runtime_images(&[VLLM_IMAGE]));
    assert!(wizard.reviewing(), "{:?}", wizard.question());

    let shown = screen(&wizard, 120, 44);
    assert!(shown.contains("Service image"), "{shown}");
    assert!(
        shown.contains(&super::view::friendly_image_name(VLLM_IMAGE)),
        "{shown}"
    );

    let mut receipt = Vec::new();
    super::receipt::Receipt::of(&wizard)
        .write(&mut receipt, false)
        .unwrap();
    let receipt = String::from_utf8(receipt).unwrap();
    assert!(receipt.contains("Service image"), "{receipt}");
    assert!(
        receipt.contains(&super::view::friendly_image_name(VLLM_IMAGE)),
        "{receipt}"
    );
}

#[test]
fn g_on_the_welcome_screen_and_back_from_express_lead_to_the_guided_questions() {
    let mut wizard = welcomed_on(dgx_spark(), crate::ExpressMode::Offer);
    wizard.advance();
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    wizard.back();
    assert!(!wizard.started);
    wizard.press(key(KeyCode::Char('g')));
    assert_eq!(
        wizard.question().unwrap().unwrap().id(),
        "/spec/sandboxes/assistant/harness/kind"
    );
}

#[test]
fn a_dgx_station_that_fails_a_check_says_why_and_begins_the_guided_questions() {
    let display_only = dgx_host(
        nemoclaw_runtime::hardware::firmware::FirmwareIdentity::DgxStation,
        &[("NVIDIA RTX PRO 2000 Blackwell", 120)],
    );
    let mut wizard = welcomed_on(display_only, crate::ExpressMode::Offer);
    let text = flat(&screen(&wizard, 160, 40));
    assert!(
        text.contains("Express isn't available on this DGX Station: No GB300 GPU"),
        "{text}"
    );
    assert!(text.contains("Enter start"), "{text}");
    wizard.advance();
    assert_eq!(
        wizard.question().unwrap().unwrap().id(),
        "/spec/sandboxes/assistant/harness/kind"
    );
}

#[test]
fn required_express_starts_without_the_offer_or_fails_with_the_reason() {
    let wizard = welcomed_on(dgx_spark(), crate::ExpressMode::Require);
    assert!(wizard.started);
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    for (host, expected) in [
        (
            dgx_host(
                nemoclaw_runtime::hardware::firmware::FirmwareIdentity::Other,
                &[],
            ),
            "Express needs a DGX Spark or DGX Station.",
        ),
        (
            dgx_host(
                nemoclaw_runtime::hardware::firmware::FirmwareIdentity::DgxStation,
                &[],
            ),
            "Express isn't available on this DGX Station: No GB300 GPU",
        ),
    ] {
        let capabilities = Capabilities::available();
        let state = load_journey(Source::Defaults, &capabilities).unwrap();
        let mut wizard = on_one_docker_engine(capabilities, state);
        wizard.started = false;
        let error = check_express(&mut wizard, crate::ExpressMode::Require, host)
            .unwrap_err()
            .to_string();
        assert!(error.starts_with(expected), "{error}");
    }
}

#[tokio::test]
async fn the_machine_is_read_once_its_engines_answer_and_express_is_not_offered_when_off() {
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let candidate = DiscoveryRequest {
        engine: DOCKER_ENGINE.into(),
        compute_driver: ComputeDriver::Docker,
    };
    let wizard =
        JourneyWizard::new(capabilities, state).with_local_engine_candidates(vec![candidate]);
    assert!(!host_pending(&wizard));
    let wizard = welcomed_on(dgx_spark(), crate::ExpressMode::Offer);
    assert!(!host_pending(&wizard));
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard.started = false;
    // Local NVIDIA NIM reads the machine even when Express is off.
    assert!(host_pending(&wizard));
    assert!(
        prepare_before_input(
            &mut wizard,
            crate::ExpressMode::Off,
            async |_, _| Ok(DiscoveryObservations::new()),
            async |_| Ok(dgx_spark()),
            &CancellationToken::new(),
            &mut std::collections::VecDeque::new(),
            || Ok(None),
            |_| Ok(()),
        )
        .await
        .unwrap()
    );
    assert!(!host_pending(&wizard));
    assert!(wizard.express.is_none(), "Express is off");
    assert!(!wizard.started);
}

#[test]
fn express_on_a_docker_engine_that_refused_the_user_names_the_refusal() {
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let candidate = DiscoveryRequest {
        engine: "unix:///var/run/docker.sock".into(),
        compute_driver: ComputeDriver::Docker,
    };
    let mut wizard = JourneyWizard::new(capabilities, state)
        .with_local_engine_candidates(vec![candidate.clone()]);
    wizard.remember(DiscoveryObservations::new().with(
        DiscoveryQuery::Engine(candidate),
        DiscoveryObservation::Engine(EngineObservation {
            reason: Some("observation permission denied".into()),
            ..engine_observation(ObservationStatus::Unknown)
        }),
    ));
    check_express(&mut wizard, crate::ExpressMode::Offer, dgx_spark()).unwrap();
    let text = flat(&screen(&wizard, 240, 40));
    assert!(
        text.contains(
            "The Docker engine at unix:///var/run/docker.sock didn't answer: observation permission denied."
        ),
        "{text}"
    );
    assert!(text.contains("docker group"), "{text}");
}

#[test]
fn express_after_a_skipped_engine_read_says_it_was_skipped_not_that_docker_is_down() {
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let candidate = DiscoveryRequest {
        engine: "unix:///var/run/docker.sock".into(),
        compute_driver: ComputeDriver::Docker,
    };
    let mut wizard = JourneyWizard::new(capabilities, state)
        .with_local_engine_candidates(vec![candidate.clone()]);
    wizard.skipped_reads.push(DiscoveryQuery::Engine(candidate));
    check_express(&mut wizard, crate::ExpressMode::Offer, dgx_spark()).unwrap();
    let text = flat(&screen(&wizard, 240, 40));
    assert!(text.contains("engine check was skipped"), "{text}");
    assert!(!text.contains("Start Docker"), "{text}");
}

#[test]
fn the_welcome_screen_shows_the_existing_deployment_notice() {
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let wizard = JourneyWizard::new(capabilities, state).with_welcome_notice(
        "The state in .nemoclaw belongs to deployment demo.\nTo keep them apart, press Esc and run: nemoclaw onboard --state-dir .nemoclaw-2"
            .into(),
    );
    let text = flat(&screen(&wizard, 120, 40));
    assert!(
        text.contains("The state in .nemoclaw belongs to deployment demo."),
        "{text}"
    );
    assert!(
        text.contains("nemoclaw onboard --state-dir .nemoclaw-2"),
        "{text}"
    );
}

#[test]
fn express_on_an_engine_whose_error_names_the_fix_says_it_once() {
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let candidate = DiscoveryRequest {
        engine: "unix:///var/run/docker.sock".into(),
        compute_driver: ComputeDriver::Docker,
    };
    let mut wizard = JourneyWizard::new(capabilities, state)
        .with_local_engine_candidates(vec![candidate.clone()]);
    wizard.remember(DiscoveryObservations::new().with(
        DiscoveryQuery::Engine(candidate),
        DiscoveryObservation::Engine(EngineObservation {
            reason: Some(
                "Cannot connect to engine unix:///var/run/docker.sock: permission denied on the \
                 engine's socket; for Docker, add your user to the docker group (sudo usermod -aG \
                 docker $USER), then start a new login shell and retry"
                    .into(),
            ),
            ..engine_observation(ObservationStatus::Unknown)
        }),
    ));
    check_express(&mut wizard, crate::ExpressMode::Offer, dgx_spark()).unwrap();
    let text = flat(&screen(&wizard, 240, 40));
    assert_eq!(text.matches("docker group").count(), 1, "{text}");
    assert_eq!(
        text.matches("unix:///var/run/docker.sock").count(),
        1,
        "{text}"
    );
}

#[tokio::test]
async fn required_express_discovers_images_before_accepting_input() {
    let candidate = DiscoveryRequest {
        engine: DOCKER_ENGINE.into(),
        compute_driver: ComputeDriver::Docker,
    };
    let read_for = |agents: &'static [&'static str], runtimes: &'static [&'static str]| {
        async move |queries: Vec<DiscoveryQuery>, _: &CancellationToken| {
            let mut observed = DiscoveryObservations::new();
            for query in queries {
                let observation = match &query {
                    DiscoveryQuery::Engine(_) => DiscoveryObservation::Engine(engine_observation(
                        ObservationStatus::Available,
                    )),
                    DiscoveryQuery::AgentImages(_) => agent_images(agents),
                    DiscoveryQuery::RuntimeImages(_) => runtime_images(runtimes),
                    DiscoveryQuery::Fabric(_) => DiscoveryObservation::Fabric(FabricObservation {
                        status: ObservationStatus::Available,
                        ..FabricObservation::unknown("fixture")
                    }),
                    _ => continue,
                };
                observed.record(query, observation);
            }
            Ok(observed)
        }
    };

    // One matching image of each kind reaches review without a keypress.
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state)
        .with_local_engine_candidates(vec![candidate.clone()]);
    let mut queued = std::collections::VecDeque::new();
    let continued = prepare_before_input(
        &mut wizard,
        crate::ExpressMode::Require,
        read_for(&[OPENCLAW_IMAGE], &[VLLM_IMAGE]),
        async |_| Ok(dgx_spark()),
        &CancellationToken::new(),
        &mut queued,
        || Ok(None),
        |_| Ok(()),
    )
    .await
    .unwrap();
    assert!(continued);
    assert!(wizard.reviewing(), "{:?}", wizard.question());

    // Multiple agent images show their choices immediately without a keypress.
    const OLDER_OPENCLAW_IMAGE: &str =
        "nc-fabric@sha256:9999999999999999999999999999999999999999999999999999999999999999";
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard =
        JourneyWizard::new(capabilities, state).with_local_engine_candidates(vec![candidate]);
    let mut queued = std::collections::VecDeque::new();
    let continued = prepare_before_input(
        &mut wizard,
        crate::ExpressMode::Require,
        read_for(&[OPENCLAW_IMAGE, OLDER_OPENCLAW_IMAGE], &[VLLM_IMAGE]),
        async |_| Ok(dgx_spark()),
        &CancellationToken::new(),
        &mut queued,
        || Ok(None),
        |_| Ok(()),
    )
    .await
    .unwrap();
    assert!(continued);
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), IMAGE_QUESTION);
    assert_eq!(
        question.choices(),
        [
            serde_json::json!(OPENCLAW_IMAGE),
            serde_json::json!(OLDER_OPENCLAW_IMAGE),
        ]
    );
}

#[tokio::test]
async fn keys_typed_before_express_changes_the_welcome_screen_are_dropped() {
    use crossterm::event::Event;

    for mode in [crate::ExpressMode::Offer, crate::ExpressMode::Require] {
        let candidate = DiscoveryRequest {
            engine: DOCKER_ENGINE.into(),
            compute_driver: ComputeDriver::Docker,
        };
        let capabilities = Capabilities::available();
        let state = load_journey(Source::Defaults, &capabilities).unwrap();
        let mut wizard =
            JourneyWizard::new(capabilities, state).with_local_engine_candidates(vec![candidate]);
        let mut queued = std::collections::VecDeque::from([
            Event::Key(key(KeyCode::Enter)),
            Event::Resize(120, 40),
        ]);
        let mut pending = std::collections::VecDeque::from([
            Event::Key(key(KeyCode::Enter)),
            Event::Resize(140, 45),
        ]);
        let continued = prepare_before_input(
            &mut wizard,
            mode,
            async |queries, _| {
                let mut observed = DiscoveryObservations::new();
                for query in queries {
                    let observation = match &query {
                        DiscoveryQuery::Engine(_) => DiscoveryObservation::Engine(
                            engine_observation(ObservationStatus::Available),
                        ),
                        DiscoveryQuery::AgentImages(_) => agent_images(&[OPENCLAW_IMAGE]),
                        DiscoveryQuery::RuntimeImages(_) => runtime_images(&[VLLM_IMAGE]),
                        DiscoveryQuery::Fabric(_) => {
                            DiscoveryObservation::Fabric(FabricObservation {
                                status: ObservationStatus::Available,
                                ..FabricObservation::unknown("fixture")
                            })
                        }
                        _ => continue,
                    };
                    observed.record(query, observation);
                }
                Ok(observed)
            },
            async |_| Ok(dgx_spark()),
            &CancellationToken::new(),
            &mut queued,
            || Ok(pending.pop_front()),
            |_| Ok(()),
        )
        .await
        .unwrap();
        assert!(continued, "{mode:?}");
        assert_eq!(wizard.started, mode == crate::ExpressMode::Require);
        assert!(
            queued.iter().all(|event| !matches!(event, Event::Key(_))),
            "{mode:?}: stale keys survived Express changing the screen: {queued:?}"
        );
        assert!(
            queued.contains(&Event::Resize(120, 40)) && queued.contains(&Event::Resize(140, 45)),
            "{mode:?}: resize events should be preserved: {queued:?}"
        );
    }
}

#[tokio::test]
async fn cancellation_keys_in_the_post_express_drain_are_not_swallowed() {
    use crossterm::event::Event;

    for (event, expect_cancelled) in [
        (key(KeyCode::Esc), false),
        (
            KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL),
            true,
        ),
    ] {
        let capabilities = Capabilities::available();
        let state = load_journey(Source::Defaults, &capabilities).unwrap();
        let mut wizard = on_one_docker_engine(capabilities, state);
        wizard.started = false;
        let mut queued = std::collections::VecDeque::new();
        let mut pending = std::collections::VecDeque::from([Event::Key(event)]);
        let result = prepare_before_input(
            &mut wizard,
            crate::ExpressMode::Offer,
            async |_, _| Ok(DiscoveryObservations::new()),
            // Resolve immediately so wait_for_discovery does not poll before
            // the post-check_express drain runs.
            async |_| Ok(dgx_spark()),
            &CancellationToken::new(),
            &mut queued,
            || Ok(pending.pop_front()),
            |_| Ok(()),
        )
        .await;
        if expect_cancelled {
            let err = result.unwrap_err();
            assert!(
                err.downcast_ref::<Error>()
                    .is_some_and(|error| matches!(error, Error::Cancelled)),
                "{err}"
            );
        } else {
            assert!(!result.unwrap(), "Esc was swallowed by the stale-key drain");
        }
    }
}

#[test]
fn welcome_screen_navigation_does_not_carry_into_express_or_guided_questions() {
    const OLDER_OPENCLAW_IMAGE: &str =
        "nc-fabric@sha256:9999999999999999999999999999999999999999999999999999999999999999";
    let mut wizard = welcomed_on(dgx_spark(), crate::ExpressMode::Offer);
    wizard.press(key(KeyCode::Down));
    wizard.press(key(KeyCode::Char('x')));
    wizard.press(key(KeyCode::Enter));
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(&[OPENCLAW_IMAGE, OLDER_OPENCLAW_IMAGE]));
    let question = wizard.question().unwrap().unwrap();
    assert_eq!(question.id(), IMAGE_QUESTION);
    assert_eq!(wizard.choice_index(&question), 0);
    assert!(!wizard.selection_changed);
    assert!(wizard.input.is_empty());
}

#[tokio::test]
async fn escape_cancels_the_express_host_read_and_ctrl_c_cancels_onboarding() {
    use crossterm::event::Event;

    let run_with_key = async |event: KeyEvent| {
        let capabilities = Capabilities::available();
        let state = load_journey(Source::Defaults, &capabilities).unwrap();
        let mut wizard = on_one_docker_engine(capabilities, state);
        wizard.started = false;
        let mut queued = std::collections::VecDeque::new();
        let mut sent = false;
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            prepare_before_input(
                &mut wizard,
                crate::ExpressMode::Offer,
                async |_, _| Ok(DiscoveryObservations::new()),
                async |cancel| {
                    cancel.cancelled().await;
                    Err(Error::Cancelled)
                },
                &CancellationToken::new(),
                &mut queued,
                move || {
                    if sent {
                        Ok(None)
                    } else {
                        sent = true;
                        Ok(Some(Event::Key(event)))
                    }
                },
                |_| Ok(()),
            ),
        )
        .await
        .expect("host read did not respond to cancellation key");
        (result, wizard)
    };

    // Esc cancels the read; the welcome screen stays, without Express.
    let (continued, wizard) = run_with_key(key(KeyCode::Esc)).await;
    assert!(continued.unwrap());
    assert!(wizard.express.is_none());
    assert!(!host_pending(&wizard));
    // The provider question says why it offers no local NIM.
    let resolution = wizard.resolution().unwrap();
    let note = resolution
        .question("inference:preset")
        .and_then(|question| question.note())
        .unwrap_or_default();
    assert!(note.contains("GPU check was skipped"), "{note}");
    let (cancelled, _) =
        run_with_key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL)).await;
    let err = cancelled.unwrap_err();
    assert!(
        err.downcast_ref::<Error>()
            .is_some_and(|error| matches!(error, Error::Cancelled)),
        "{err}"
    );
}

/// Esc during the engine read, with `mode`; the host is a DGX Spark.
async fn escape_the_engine_read(
    mode: crate::ExpressMode,
) -> (Result<bool, Box<dyn std::error::Error>>, JourneyWizard) {
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = JourneyWizard::new(capabilities, state).with_local_engine_candidates(vec![
        DiscoveryRequest {
            engine: "unix:///var/run/docker.sock".into(),
            compute_driver: ComputeDriver::Docker,
        },
    ]);
    wizard.started = false;
    let mut sent = false;
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        prepare_before_input(
            &mut wizard,
            mode,
            async |_, cancel: &CancellationToken| {
                cancel.cancelled().await;
                Err(Error::Cancelled)
            },
            async |_| Ok(dgx_spark()),
            &CancellationToken::new(),
            &mut std::collections::VecDeque::new(),
            move || {
                if sent {
                    Ok(None)
                } else {
                    sent = true;
                    Ok(Some(crossterm::event::Event::Key(key(KeyCode::Esc))))
                }
            },
            |_| Ok(()),
        ),
    )
    .await
    .expect("the engine read did not respond to Esc");
    (result, wizard)
}

#[tokio::test]
async fn escaping_the_engine_read_says_express_skipped_its_engine_check() {
    let (continued, wizard) = escape_the_engine_read(crate::ExpressMode::Offer).await;
    assert!(continued.unwrap());
    let text = flat(&screen(&wizard, 240, 40));
    assert!(text.contains("engine check was skipped"), "{text}");
    assert!(!text.contains("Start Docker"), "{text}");
}

#[tokio::test]
async fn escaping_a_read_that_required_express_needs_cancels_onboarding() {
    let (result, _) = escape_the_engine_read(crate::ExpressMode::Require).await;
    let err = result.unwrap_err();
    assert!(
        err.downcast_ref::<Error>()
            .is_some_and(|error| matches!(error, Error::Cancelled)),
        "{err}"
    );
}

#[test]
fn a_failed_express_journey_makes_express_unavailable_in_offer_mode_and_errors_in_require_mode() {
    use nemoclaw_sdk::fabric_catalog::FabricCatalog;

    let mut catalog = FabricCatalog::bundled();
    let openclaw = catalog
        .adapters
        .iter()
        .find(|adapter| adapter.descriptor["adapter_id"] == "nvidia.fabric.openclaw")
        .unwrap()
        .clone();
    let mut conflicting = openclaw.clone();
    conflicting.descriptor["settings_schema"] =
        serde_json::json!({"type": "object", "properties": {"conflict": {"type": "boolean"}}});
    catalog.adapters.push(conflicting);
    let capabilities = Capabilities::from_catalog(&catalog);

    // Build a valid default state from normal capabilities, then test check_express
    // against the conflicting capabilities that break express_journey.
    let normal = Capabilities::available();
    let state = load_journey(Source::Defaults, &normal).unwrap();

    let mut offer_wizard = on_one_docker_engine(capabilities.clone(), state.clone());
    offer_wizard.started = false;
    check_express(&mut offer_wizard, crate::ExpressMode::Offer, dgx_spark()).unwrap();
    let text = flat(&screen(&offer_wizard, 160, 40));
    assert!(
        text.contains("Express isn't available on this DGX Spark:"),
        "{text}"
    );

    let mut require_wizard = on_one_docker_engine(capabilities, state);
    require_wizard.started = false;
    assert!(
        check_express(
            &mut require_wizard,
            crate::ExpressMode::Require,
            dgx_spark()
        )
        .is_err()
    );
}

fn at_network_checklist() -> JourneyWizard {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    for _ in 0..40 {
        let id = wizard.question().unwrap().map(|q| q.id().to_owned());
        if id.as_deref() == Some("network:presets") {
            break;
        }
        if id.as_deref() == Some("network:tier") {
            wizard.submit(Some(serde_json::json!("custom"))).unwrap();
            continue;
        }
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    assert_eq!(wizard.question().unwrap().unwrap().id(), "network:presets");
    wizard
}

#[test]
fn the_network_checklist_text_fits_a_tier_that_already_checked_presets() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    for _ in 0..40 {
        let id = wizard.question().unwrap().map(|q| q.id().to_owned());
        if id.as_deref() == Some("network:presets") {
            break;
        }
        if id.as_deref() == Some("network:tier") {
            wizard.submit(Some(serde_json::json!("balanced"))).unwrap();
            continue;
        }
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    assert_eq!(wizard.question().unwrap().unwrap().id(), "network:presets");
    let shown = flat(&screen(&wizard, 160, 45));
    // Balanced has already checked presets, so "only its model provider"
    // would contradict the list below it.
    assert!(!shown.contains("only its model provider"), "{shown}");
    assert!(shown.contains("Press Space"), "{shown}");
}

#[test]
fn network_checklist_toggles_several_presets_and_enter_writes_both_grants() {
    let mut wizard = at_network_checklist();
    wizard.press(KeyEvent::new(KeyCode::Char(' '), KeyModifiers::NONE));
    wizard.press(KeyEvent::new(KeyCode::Down, KeyModifiers::NONE));
    wizard.press(KeyEvent::new(KeyCode::Char(' '), KeyModifiers::NONE));
    let rendered = screen(&wizard, 120, 45);
    assert!(rendered.contains("■  GitHub"), "{rendered}");
    assert!(rendered.contains("■  npm"), "{rendered}");
    wizard.press(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE));
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    let grants = &wizard.state().values()["spec"]["sandboxes"]["assistant"]["network"]["grants"];
    assert!(grants.get("github").is_some(), "agent needs GitHub access");
    assert!(
        grants.get("github-tools").is_some(),
        "tools need GitHub access"
    );
    assert!(grants.get("npm").is_some(), "agent needs npm access");
    assert!(grants.get("npm-tools").is_some(), "tools need npm access");
    wizard.back();
    let revisited = screen(&wizard, 120, 45);
    assert!(
        revisited.contains("■  GitHub"),
        "revisiting must retain selections: {revisited}"
    );
    wizard.press(KeyEvent::new(KeyCode::Char(' '), KeyModifiers::NONE));
    wizard.advance();
    let grants = &wizard.state().values()["spec"]["sandboxes"]["assistant"]["network"]["grants"];
    assert!(
        grants.get("github").is_none(),
        "deselection removes the harness grant"
    );
    assert!(
        grants.get("github-tools").is_none(),
        "deselection removes the tool grant"
    );
    assert!(grants.get("npm").is_some(), "other selections survive");
}

#[test]
fn the_default_balanced_tier_prechecks_its_presets() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    for _ in 0..40 {
        if wizard
            .question()
            .unwrap()
            .is_some_and(|q| q.id() == "network:presets")
        {
            break;
        }
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    let rendered = screen(&wizard, 120, 45);
    for checked in ["npm", "PyPI", "Hugging Face", "Brave Search"] {
        assert!(rendered.contains(&format!("■  {checked}")), "{rendered}");
    }
    assert!(!rendered.contains("■  GitHub"), "{rendered}");
    wizard.advance();
    let grants = &wizard.state().values()["spec"]["sandboxes"]["assistant"]["network"]["grants"];
    assert_eq!(grants.as_object().unwrap().len(), 8, "{grants}");
    let rail = flat(&screen(&wizard, 160, 60));
    assert!(
        rail.contains("Balanced — the model endpoint")
            && !rail.contains("Isolated — only the model endpoint"),
        "the step list agrees with review: {rail}"
    );
}

#[test]
fn network_checklist_requires_enter_before_delegating_pending_marks() {
    let mut wizard = at_network_checklist();
    assert!(wizard.can_delegate());
    wizard.press(key(KeyCode::Char(' ')));
    assert!(!wizard.can_delegate(), "first toggle needs confirmation");
    wizard.advance();
    assert!(wizard.can_delegate());
    wizard.back();
    assert!(!wizard.can_delegate(), "restored marks need confirmation");
}

#[test]
fn network_checklist_footer_fits_the_narrowest_terminal() {
    let text = flat(&screen(&at_network_checklist(), 72, 24));
    for key in ["Space toggle", "Enter continue", "Esc quit"] {
        assert!(text.contains(key), "{key:?} in {text}");
    }
}

#[test]
fn network_checklist_marks_survive_automatic_image_selection() {
    let checklist = at_network_checklist().question().unwrap().unwrap();
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    // The default journey asks for the image first. Seed pending marks
    // directly to exercise discovery independently of question order without
    // triggering the going-back guard that suppresses automatic selection.
    let marks = vec![Value::from("github")];
    wizard.checked = Some(marks.clone());
    wizard.remember(DiscoveryObservations::new().with(query, agent_images(&[HERMES_IMAGE])));
    assert_eq!(
        wizard
            .automatic_image
            .as_ref()
            .map(|image| image.reference.as_str()),
        Some(HERMES_IMAGE)
    );
    assert_eq!(wizard.checked(&checklist), marks);
}

#[test]
fn target_question_shows_detected_and_not_detected_engine_status() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let docker = DiscoveryRequest {
        engine: "unix:///home/me/.docker/run/docker.sock".into(),
        compute_driver: ComputeDriver::Docker,
    };
    let podman = DiscoveryRequest {
        engine: "unix:///run/podman/podman.sock".into(),
        compute_driver: ComputeDriver::Podman,
    };
    let mut wizard = JourneyWizard::new(capabilities, state)
        .with_local_engine_candidates(vec![docker.clone(), podman.clone()]);
    wizard.record(
        DiscoveryQuery::Engine(docker.clone()),
        DiscoveryObservation::Engine(engine_observation(ObservationStatus::Available)),
    );
    wizard.record(
        DiscoveryQuery::Engine(podman.clone()),
        DiscoveryObservation::Engine(engine_observation(ObservationStatus::Unavailable)),
    );
    wizard.started = true;
    while wizard
        .question()
        .unwrap()
        .is_some_and(|q| q.id() != "/spec/gateway/target")
    {
        wizard.advance();
    }
    let rendered = screen(&wizard, 100, 30);
    let docker_line = rendered
        .lines()
        .find(|line| line.contains("Docker"))
        .unwrap_or_default();
    let podman_line = rendered
        .lines()
        .find(|line| line.contains("Podman"))
        .unwrap_or_default();
    assert!(
        docker_line.contains("detected"),
        "Docker row should show detected status:
{rendered}"
    );
    assert!(
        podman_line.contains("not detected"),
        "Podman row should show not detected status:
{rendered}"
    );
}

#[test]
fn image_question_uses_high_level_description_and_clean_choice_labels() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(
        query,
        DiscoveryObservation::AgentImages(
            serde_json::from_value(serde_json::json!({
                "status": "available",
                "reason": null,
                "references": [HERMES_IMAGE, OLDER_HERMES_IMAGE],
                "details": {
                    HERMES_IMAGE: {"tags": ["nemoclaw-hermes:local"]},
                    OLDER_HERMES_IMAGE: {"tags": []}
                }
            }))
            .unwrap(),
        ),
    );
    let rendered = screen(&wizard, 100, 30);
    let text = flat(&rendered);
    assert!(
        !text.contains("Immutable image reference"),
        "description should avoid low-level digest jargon:
{rendered}"
    );
    assert!(
        !text.contains("tags not advertised"),
        "untagged image row should not print 'tags not advertised':
{rendered}"
    );
    let active_line = rendered
        .lines()
        .find(|line| line.contains("nemoclaw-hermes:local"))
        .unwrap_or_default();
    assert!(
        active_line.contains("nemoclaw-hermes:local") && !active_line.contains("sha256:"),
        "unique tagged choice should hide the SHA column:
{rendered}"
    );
}

#[test]
fn image_choices_group_official_release_and_local_images_with_friendly_names() {
    const SECOND_RELEASE: &str = "ghcr.io/nvidia/nemoclaw/v1/hermes@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let capabilities = with_release_images(&[RELEASE_IMAGE, SECOND_RELEASE]);
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard
        .submit(Some(serde_json::json!("nvidia.fabric.hermes")))
        .unwrap();
    let mut wizard = to_the_image_question(wizard);
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(
        query,
        DiscoveryObservation::AgentImages(
            serde_json::from_value(serde_json::json!({
                "status": "available",
                "reason": null,
                "references": [RELEASE_IMAGE, HERMES_IMAGE],
                "details": {
                    RELEASE_IMAGE: {"tags": ["ghcr.io/nvidia/nemoclaw/v1/hermes:v0.1.0-rc.5"]},
                    HERMES_IMAGE: {"tags": ["localhost/nemoclaw-hermes:local"]}
                }
            }))
            .unwrap(),
        ),
    );
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    let rendered = screen(&wizard, 100, 30);
    assert!(
        rendered.contains("Official release"),
        "expected Official release section header:
{rendered}"
    );
    assert!(
        rendered.contains("Local images"),
        "expected Local images section header:
{rendered}"
    );
    assert!(
        rendered.contains("Official Hermes image · v0.1.0-rc.5"),
        "expected friendly official release label:
{rendered}"
    );
    assert!(
        !rendered.contains("ghcr.io/"),
        "image choice rows should not show raw registry URLs:
{rendered}"
    );
    // Distinct labeled choices should hide the SHA column.
    let official_row = rendered
        .lines()
        .find(|line| line.contains("Official Hermes image"))
        .unwrap_or_default();
    assert_eq!(
        official_row.matches("sha256:").count(),
        0,
        "distinct official row should hide the SHA column:
{official_row}"
    );
}

/// The screen's lines without the quotes `TestBackend` draws around them.
fn screen_lines(wizard: &JourneyWizard, width: u16, height: u16) -> Vec<String> {
    screen(wizard, width, height)
        .lines()
        .map(|line| line.trim_matches('"').trim_end().to_owned())
        .collect()
}

fn ctrl(character: char) -> KeyEvent {
    KeyEvent::new(KeyCode::Char(character), KeyModifiers::CONTROL)
}

#[test]
fn completed_answers_stay_on_a_rail_above_the_active_question() {
    let mut wizard = wizard_at("/metadata/name");
    type_text(&mut wizard, "demo-agent");
    wizard.press(key(KeyCode::Enter));
    let question = wizard.question().unwrap().unwrap();
    let title = super::labels::title(&question);
    let lines = screen_lines(&wizard, 120, 44);
    let row = |needle: &str| {
        lines
            .iter()
            .position(|line| line.contains(needle))
            .unwrap_or_else(|| panic!("no {needle}: {lines:#?}"))
    };
    let agent = row("OpenClaw");
    let name = row("demo-agent");
    let active = row(&title);
    assert!(agent < name && name < active, "{lines:#?}");
    assert!(lines[agent].contains("Agent"), "{}", lines[agent]);
    assert!(lines[name].contains("Name"), "{}", lines[name]);
    // Values line up in one column.
    assert_eq!(
        lines[agent].find("OpenClaw"),
        lines[name].find("demo-agent"),
        "{lines:#?}"
    );

    wizard.press(key(KeyCode::BackTab));
    assert_eq!(
        wizard.question().unwrap().unwrap().id(),
        "/metadata/name",
        "Shift+Tab goes back"
    );
    assert!(
        !screen(&wizard, 120, 44).contains("demo-agent"),
        "going back takes the answer off the rail"
    );
}

#[test]
fn the_rail_counts_earlier_steps_when_they_do_not_all_fit() {
    let mut wizard =
        wizard_at("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model");
    for index in 0..12 {
        wizard.rail.push(Some(super::app::RailStep {
            label: format!("Step {index}"),
            value: format!("value-{index}"),
        }));
    }
    let short = screen(&wizard, 100, 24);
    let tall = screen(&wizard, 120, 80);
    assert!(
        tall.contains("OpenClaw") && tall.contains("value-11"),
        "{tall}"
    );
    assert!(short.contains("earlier steps"), "{short}");
    assert!(short.contains("value-11"), "the latest step stays: {short}");
    // The question and its choices keep their room.
    let question = wizard.question().unwrap().unwrap();
    assert!(short.contains(&super::labels::title(&question)), "{short}");
    wizard.press(key(KeyCode::Enter));
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
}

#[test]
fn text_answers_edit_at_the_cursor() {
    let mut wizard = wizard_at("/metadata/name");
    type_text(&mut wizard, "my agent");
    wizard.press(key(KeyCode::Left));
    wizard.press(key(KeyCode::Left));
    type_text(&mut wizard, "X");
    assert_eq!(wizard.input, "my ageXnt");
    let shown = screen(&wizard, 100, 40);
    assert!(shown.contains("my ageXnt"), "{shown}");
    // Mid-text, the character under the cursor is shown in reverse.
    let buffer = drawn(&wizard, 100, 40);
    assert!(
        buffer.content.iter().any(|cell| cell.symbol() == "n"
            && cell.modifier.contains(ratatui::style::Modifier::REVERSED)),
        "no cursor on the text"
    );
    wizard.press(key(KeyCode::Home));
    type_text(&mut wizard, "<");
    wizard.press(ctrl('e'));
    type_text(&mut wizard, ">");
    assert_eq!(wizard.input, "<my ageXnt>");
    wizard.press(ctrl('a'));
    wizard.press(key(KeyCode::Delete));
    wizard.press(key(KeyCode::End));
    wizard.press(key(KeyCode::Backspace));
    assert_eq!(wizard.input, "my ageXnt");
    wizard.press(ctrl('w'));
    assert_eq!(wizard.input, "my ");
    wizard.press(key(KeyCode::Left));
    wizard.press(ctrl('u'));
    assert_eq!(wizard.input, " ");
    wizard.press(key(KeyCode::Backspace));
    wizard.press(key(KeyCode::Delete));
    assert_eq!(wizard.input, "");
    // With nothing typed, ← goes back, as the screen says.
    wizard.press(key(KeyCode::Left));
    assert_ne!(wizard.question().unwrap().unwrap().id(), "/metadata/name");
}

#[test]
fn alt_left_goes_back_while_typing() {
    let mut wizard = wizard_at("/metadata/name");
    type_text(&mut wizard, "typed");
    wizard.press(KeyEvent::new(KeyCode::Left, KeyModifiers::ALT));
    assert_ne!(wizard.question().unwrap().unwrap().id(), "/metadata/name");
}

#[test]
fn a_paste_lands_at_the_cursor_as_one_clean_line() {
    let mut wizard = wizard_at("/metadata/name");
    type_text(&mut wizard, "ab");
    wizard.press(key(KeyCode::Left));
    wizard.paste("1\n2\u{1b}[31m\r\n");
    assert_eq!(wizard.input, "a1 2[31mb");
    // A menu has no text to paste into.
    let mut menu = wizard_at("/spec/gateway/target");
    menu.paste("docker");
    assert!(menu.input.is_empty());
}

#[test]
fn number_keys_answer_a_short_menu() {
    let mut wizard = wizard_at("/spec/sandboxes/assistant/harness/kind");
    let question = wizard.question().unwrap().unwrap();
    let hermes = question
        .choices()
        .iter()
        .position(|choice| super::labels::choice(&question, choice) == "Hermes")
        .expect("Hermes is offered");
    let digit = char::from_digit(hermes as u32 + 1, 10).unwrap();
    assert!(
        screen(&wizard, 120, 44).contains(&format!("{digit} ○  Hermes")),
        "the menu shows the number"
    );
    wizard.press(key(KeyCode::Char(digit)));
    assert_ne!(
        wizard.question().unwrap().unwrap().id(),
        question.id(),
        "the number answers"
    );
    assert_eq!(
        wizard
            .state()
            .values()
            .pointer("/spec/sandboxes/assistant/harness/kind"),
        Some(&question.choices()[hermes])
    );
}

#[test]
fn j_and_k_move_through_a_menu() {
    let mut wizard = wizard_at("/spec/sandboxes/assistant/harness/kind");
    let question = wizard.question().unwrap().unwrap();
    let start = wizard.choice_index(&question);
    wizard.press(key(KeyCode::Char('j')));
    assert_eq!(wizard.choice_index(&question), start + 1);
    wizard.press(key(KeyCode::Char('k')));
    assert_eq!(wizard.choice_index(&question), start);
    assert!(wizard.input.is_empty(), "navigation keys are not typed");
}

#[test]
fn slash_filters_a_long_menu_and_esc_closes_the_filter_first() {
    let references: Vec<String> = (0..12)
        .map(|index| {
            format!(
                "localhost/claw-{index:02}@sha256:{}",
                format!("{index:x}")
                    .repeat(64)
                    .get(..64)
                    .unwrap()
                    .to_owned()
            )
        })
        .collect();
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard
        .submit(Some(serde_json::json!("nvidia.fabric.hermes")))
        .unwrap();
    let mut wizard = to_the_image_question(wizard);
    let query = agent_images_probe(&wizard).unwrap();
    let details: serde_json::Map<String, Value> = references
        .iter()
        .enumerate()
        .map(|(index, reference)| {
            (
                reference.clone(),
                serde_json::json!({"tags": [format!("localhost/claw-{index:02}:local")]}),
            )
        })
        .collect();
    wizard.record(
        query,
        DiscoveryObservation::AgentImages(
            serde_json::from_value(serde_json::json!({
                "status": "available",
                "reason": null,
                "references": references,
                "details": details,
            }))
            .unwrap(),
        ),
    );
    let question = wizard.question().unwrap().unwrap();
    assert!(
        super::app::filterable(&question),
        "{:?}",
        question.choices()
    );
    assert!(
        !screen(&wizard, 120, 60).contains("1 ●"),
        "long menus are not numbered"
    );
    wizard.press(key(KeyCode::Char('/')));
    assert!(wizard.filtering());
    type_text(&mut wizard, "claw-07");
    let shown = screen(&wizard, 120, 60);
    assert!(shown.contains("claw-07:local"), "{shown}");
    assert!(!shown.contains("claw-06:local"), "{shown}");
    assert!(shown.contains("1 of 12"), "{shown}");
    // Esc closes the filter and keeps the choice it found.
    wizard.press(key(KeyCode::Esc));
    assert!(!wizard.filtering());
    assert!(screen(&wizard, 120, 60).contains("claw-06:local"));
    wizard.press(key(KeyCode::Enter));
    assert_eq!(
        wizard
            .state()
            .values()
            .pointer("/spec/sandboxes/assistant/image/ref"),
        Some(&Value::String(references[7].clone()))
    );
}

#[test]
fn slash_filter_matches_image_tags_and_labels_and_ignores_left_arrow() {
    let release_ref_1 = format!(
        "ghcr.io/nvidia/nemoclaw/agent-hermes@sha256:{}",
        "a".repeat(64)
    );
    let release_ref_2 = format!(
        "ghcr.io/nvidia/nemoclaw/agent-hermes@sha256:{}",
        "b".repeat(64)
    );
    let capabilities = with_published_images(&[
        ("nvidia.fabric.hermes", &release_ref_1),
        ("nvidia.fabric.hermes", &release_ref_2),
    ]);
    let mut references: Vec<String> = vec![release_ref_1.clone(), release_ref_2.clone()];
    references.extend((1..=10).map(|index| {
        format!(
            "localhost/img-{index:02}@sha256:{}",
            format!("{index:x}")
                .repeat(64)
                .get(..64)
                .unwrap()
                .to_owned()
        )
    }));
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard
        .submit(Some(serde_json::json!("nvidia.fabric.hermes")))
        .unwrap();
    let mut wizard = to_the_image_question(wizard);
    let query = agent_images_probe(&wizard).unwrap();
    let details: serde_json::Map<String, Value> = references
        .iter()
        .enumerate()
        .map(|(index, reference)| {
            let tags = if index < 2 {
                vec!["ghcr.io/nvidia/nemoclaw/agent-hermes:v0.1.0-rc.5".to_owned()]
            } else if index == 5 {
                vec![
                    "localhost/my-custom-build:dev".to_owned(),
                    "localhost/second-hidden-tag:alt".to_owned(),
                ]
            } else {
                vec![format!("localhost/img-{index:02}:local")]
            };
            (reference.clone(), serde_json::json!({"tags": tags}))
        })
        .collect();
    wizard.record(
        query,
        DiscoveryObservation::AgentImages(
            serde_json::from_value(serde_json::json!({
                "status": "available",
                "reason": null,
                "references": references,
                "details": details,
            }))
            .unwrap(),
        ),
    );
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);

    // Filter by local tag that does not appear in the raw digest reference.
    wizard.press(key(KeyCode::Char('/')));
    type_text(&mut wizard, "custom-build");
    let shown = screen(&wizard, 120, 60);
    assert!(shown.contains("my-custom-build:dev (+1 more)"), "{shown}");
    assert!(shown.contains("1 of 12"), "{shown}");
    assert!(shown.contains("Esc  clear filter"), "{shown}");
    assert!(shown.contains("⇧Tab  back"), "{shown}");

    // Filter by a secondary tag hidden behind "(+1 more)" in the primary label.
    wizard.press(KeyEvent::new(KeyCode::Char('u'), KeyModifiers::CONTROL));
    type_text(&mut wizard, "second-hidden-tag");
    let shown = screen(&wizard, 120, 60);
    assert!(shown.contains("my-custom-build:dev (+1 more)"), "{shown}");
    assert!(shown.contains("1 of 12"), "{shown}");

    // Left arrow while filtering must not navigate back out of the question.
    wizard.press(key(KeyCode::Left));
    assert!(wizard.filtering());
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);

    // Filter by the rendered official release label.
    wizard.press(KeyEvent::new(KeyCode::Char('u'), KeyModifiers::CONTROL));
    type_text(&mut wizard, "v0.1.0-rc.5");
    let shown = screen(&wizard, 120, 60);
    assert!(
        shown.contains("Official Hermes image · v0.1.0-rc.5"),
        "{shown}"
    );
    assert!(shown.contains("2 of 12"), "{shown}");
}

#[test]
fn the_screen_leaves_the_terminal_background_and_honours_no_color() {
    let wizard = wizard_at("/spec/sandboxes/assistant/harness/kind");
    let mut scene = super::motion::Scene::settled();
    let draw = |scene: &super::motion::Scene| {
        let mut terminal = Terminal::new(TestBackend::new(120, 44)).unwrap();
        terminal
            .draw(|frame| wizard.render_scene(frame, None, scene))
            .unwrap();
        terminal.backend().buffer().clone()
    };
    let colored = draw(&scene);
    let backgrounds: Vec<_> = colored
        .content
        .iter()
        .filter(|cell| cell.bg != ratatui::style::Color::Reset)
        .map(|cell| cell.symbol().to_owned())
        .collect::<Vec<_>>();
    // Every cell preserves the terminal's native background.
    assert!(backgrounds.is_empty(), "{backgrounds:?}");
    scene.color = false;
    let plain = draw(&scene);
    assert!(
        plain
            .content
            .iter()
            .all(|cell| cell.fg == ratatui::style::Color::Reset
                && cell.bg == ratatui::style::Color::Reset),
        "NO_COLOR draws colour"
    );
    // Without colour the selection still reads.
    let text: String = plain.content.iter().map(|cell| cell.symbol()).collect();
    assert!(text.contains('●') && text.contains('○'), "{text}");
}

#[test]
fn a_new_title_resolves_from_braille_noise_into_text() {
    let wizard = wizard_at("/spec/sandboxes/assistant/harness/kind");
    let title = super::labels::title(&wizard.question().unwrap().unwrap());
    let draw = |decode: f32| {
        let mut scene = super::motion::Scene::settled();
        scene.decode = decode;
        let mut terminal = Terminal::new(TestBackend::new(120, 44)).unwrap();
        terminal
            .draw(|frame| wizard.render_scene(frame, None, &scene))
            .unwrap();
        terminal.backend().to_string()
    };
    let start = draw(0.0);
    assert!(!start.contains(&title), "{start}");
    let line = start
        .lines()
        .find(|line| line.contains('●'))
        .expect("the title line");
    assert!(
        line.chars()
            .any(|character| ('\u{2801}'..='\u{28ff}').contains(&character)),
        "{line}"
    );
    assert!(draw(1.0).contains(&title));
}

#[test]
fn discovery_shows_a_live_status_inline_without_replacing_the_hairline() {
    let wizard = at_the_image_question("nvidia.fabric.hermes");
    let mut scene = super::motion::Scene::settled();
    scene.status = Some("Listing local images…");
    scene.pose.scanning = true;
    for height in [30, 50] {
        let mut terminal = Terminal::new(TestBackend::new(120, height)).unwrap();
        terminal
            .draw(|frame| wizard.render_scene(frame, None, &scene))
            .unwrap();
        let shown = terminal.backend().to_string();
        assert!(shown.contains("Listing local images…"), "{shown}");
        assert!(
            shown.contains("─"),
            "wordmark hairline should stay intact:
{shown}"
        );
    }
}

#[test]
fn the_celebration_wave_keeps_the_review_text() {
    let wizard = reviewing_wizard(unverified_engine());
    let settled = screen(&wizard, 120, 50);
    for progress in [0.0, 0.5, 0.99] {
        let mut scene = super::motion::Scene::settled();
        scene.wave = Some(progress);
        let mut terminal = Terminal::new(TestBackend::new(120, 50)).unwrap();
        terminal
            .draw(|frame| wizard.render_scene(frame, None, &scene))
            .unwrap();
        assert_eq!(terminal.backend().to_string(), settled);
    }
}

#[test]
fn while_text_is_typed_the_footer_names_shift_tab_for_back() {
    let mut wizard = wizard_at("/metadata/name");
    assert!(screen(&wizard, 72, 24).contains("←  back"));
    type_text(&mut wizard, "demo");
    let shown = screen(&wizard, 72, 24);
    assert!(shown.contains("⇧Tab  back     Esc  quit"), "{shown}");
}

/// An AMD64 machine with one NVIDIA L40S, which runs every qualified NIM model.
fn l40s_host() -> crate::express::Host {
    use nemoclaw_runtime::hardware::{Capacity, GIB, Gpu, GpuMemory, firmware::FirmwareIdentity};
    let mut capacity = Capacity {
        firmware: FirmwareIdentity::Other,
        architecture: "amd64".into(),
        total: 64 * GIB,
        available: 64 * GIB,
        free: 64 * GIB,
        disk_free: 400 * GIB,
        ..Default::default()
    };
    capacity.set_gpus(vec![Gpu {
        pci_device_id: None,
        index: 0,
        uuid: "GPU-0".into(),
        name: "NVIDIA L40S".into(),
        driver_major: 595,
        compute_capability: 89,
        memory: Some(GpuMemory {
            total: 46068 * 1024 * 1024,
            free: 46068 * 1024 * 1024,
        }),
    }]);
    crate::express::Host {
        firmware: FirmwareIdentity::Other,
        ollama: None,
        capacity: Ok(capacity),
    }
}

const NIM_IMAGE: &str = "nc-prototype-nim-nemotron-3-nano@sha256:7777777777777777777777777777777777777777777777777777777777777777";

#[tokio::test]
async fn a_machine_whose_gpu_runs_nim_saves_a_local_nim_deployment() {
    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let candidate = DiscoveryRequest {
        engine: DOCKER_ENGINE.into(),
        compute_driver: ComputeDriver::Docker,
    };
    let mut wizard =
        JourneyWizard::new(capabilities, state).with_local_engine_candidates(vec![candidate]);
    let read_engines = async |queries: Vec<DiscoveryQuery>, _: &CancellationToken| {
        let mut observed = DiscoveryObservations::new();
        for query in queries {
            if let DiscoveryQuery::Engine(_) = &query {
                observed.record(
                    query,
                    DiscoveryObservation::Engine(engine_observation(ObservationStatus::Available)),
                );
            }
        }
        Ok(observed)
    };
    // A template turns Express off; local NIM is still offered.
    assert!(
        prepare_before_input(
            &mut wizard,
            crate::ExpressMode::Off,
            read_engines,
            async |_| Ok(l40s_host()),
            &CancellationToken::new(),
            &mut std::collections::VecDeque::new(),
            || Ok(None),
            |_| Ok(()),
        )
        .await
        .unwrap()
    );
    wizard.started = true;
    let mut asked = Vec::new();
    for _ in 0..40 {
        let Some(question) = wizard.question().unwrap() else {
            wizard.advance();
            assert!(wizard.error.is_none(), "{asked:?}: {:?}", wizard.error);
            if wizard.accepted {
                break;
            }
            continue;
        };
        let id = question.id().to_owned();
        asked.push(id.clone());
        let answer = if id == "inference:preset" {
            let label = super::labels::choice(&question, &serde_json::json!("nim-local"));
            assert_eq!(label, "Local NVIDIA NIM: run a model on this machine's GPU");
            Some(serde_json::json!("nim-local"))
        } else if id.ends_with("/overrides/model") {
            assert_eq!(
                question.choices(),
                [
                    serde_json::json!("nvidia/nemotron-3-nano"),
                    serde_json::json!("meta/llama-3.1-8b-instruct")
                ]
            );
            None
        } else if id.ends_with("/ngcCredential/file") {
            Some(serde_json::json!("/home/me/ngc-key"))
        } else if id == "/spec/services/local-nim/image" {
            Some(serde_json::json!(NIM_IMAGE))
        } else if id.ends_with("/image/ref") {
            Some(serde_json::json!(AGENT_IMAGE))
        } else {
            None
        };
        match answer {
            Some(answer) => wizard.submit(Some(answer)).unwrap(),
            None => wizard.advance(),
        }
        assert!(wizard.error.is_none(), "{asked:?}: {:?}", wizard.error);
        if wizard.accepted {
            break;
        }
    }
    assert!(wizard.accepted, "{asked:?}");
    let saved = wizard.saved_yaml().unwrap();
    let document = Document::parse(saved.as_bytes()).unwrap();
    let saved: Value = serde_saphyr::from_str(&saved).unwrap();
    assert!(document.spec.services.contains_key("local-nim"));
    for (pointer, expected) in [
        ("/spec/services/local-nim/kind", "nim"),
        (
            "/spec/services/local-nim/model/name",
            "nvidia/nemotron-3-nano",
        ),
        ("/spec/services/local-nim/image", NIM_IMAGE),
        (
            "/spec/services/local-nim/ngcCredential/file",
            "/home/me/ngc-key",
        ),
        ("/spec/inferenceProviders/local-nim/serviceRef", "local-nim"),
        (
            "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model",
            "nvidia/nemotron-3-nano",
        ),
    ] {
        assert_eq!(
            saved.pointer(pointer),
            Some(&serde_json::json!(expected)),
            "{pointer}"
        );
    }
    assert!(
        saved
            .pointer("/spec/inferenceProviders/nvidia-prod")
            .is_none()
    );
}

/// The default journey after choosing "Other OpenAI-compatible endpoint", at
/// the endpoint question.
fn at_the_compatible_endpoint_question() -> JourneyWizard {
    let mut wizard = wizard_at("inference:preset");
    wizard
        .submit(Some(serde_json::json!("openai-compatible")))
        .unwrap();
    for _ in 0..6 {
        if wizard
            .question()
            .unwrap()
            .is_some_and(|question| question.id().ends_with("/endpoint"))
        {
            return wizard;
        }
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    panic!("the journey never asked for the compatible endpoint");
}

#[test]
fn enter_on_a_compatible_endpoint_does_not_continue_with_a_placeholder() {
    let mut wizard = at_the_compatible_endpoint_question();
    let endpoint = wizard.question().unwrap().unwrap().id().to_owned();
    assert!(
        !flat(&screen(&wizard, 120, 40)).contains("example.com"),
        "the placeholder is shown as a suggestion"
    );
    wizard.press(key(KeyCode::Enter));
    assert_eq!(wizard.question().unwrap().unwrap().id(), endpoint);
    assert_eq!(wizard.state().values().pointer(&endpoint), None);
    assert!(wizard.error.is_some());

    type_text(&mut wizard, "https://inference.example.com/v1");
    wizard.press(key(KeyCode::Enter));
    assert_eq!(wizard.question().unwrap().unwrap().id(), endpoint);
    assert_eq!(wizard.state().values().pointer(&endpoint), None);
    let error = wizard.error.clone().unwrap_or_default();
    assert!(error.contains("placeholder"), "{error}");
    // The question is on screen; an internal field name adds nothing.
    assert!(!error.contains("journey:"), "{error}");
}

#[test]
fn a_model_question_without_suggestions_asks_only_for_an_id() {
    let mut wizard = at_the_compatible_endpoint_question();
    type_text(&mut wizard, "http://192.168.1.20:8000/v1");
    wizard.press(key(KeyCode::Enter));
    for _ in 0..6 {
        let question = wizard.question().unwrap().unwrap();
        if question.id().ends_with("/overrides/model") {
            break;
        }
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    let question = wizard.question().unwrap().unwrap();
    assert!(
        question.id().ends_with("/overrides/model"),
        "{}",
        question.id()
    );
    assert!(question.choices().is_empty());
    let shown = flat(&screen(&wizard, 140, 40));
    assert!(!shown.contains("Pick a suggestion"), "{shown}");
    assert!(shown.contains("Enter a model ID"), "{shown}");
}

#[test]
fn a_loopback_endpoint_is_accepted_and_the_review_says_the_sandbox_cannot_reach_it() {
    let mut wizard = at_the_compatible_endpoint_question();
    type_text(&mut wizard, "http://localhost:8000/v1");
    wizard.press(key(KeyCode::Enter));
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    for _ in 0..12 {
        if wizard.reviewing() {
            break;
        }
        let question = wizard.question().unwrap().unwrap();
        if question.id().ends_with("/image/ref") {
            wizard.submit(Some(serde_json::json!(AGENT_IMAGE))).unwrap();
        } else if question.id().ends_with("/overrides/model") {
            wizard.submit(Some(serde_json::json!("org/model"))).unwrap();
        } else {
            wizard.advance();
        }
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    assert!(wizard.reviewing(), "{:?}", wizard.question());
    let review = review_text(&wizard).join(" ");
    // The endpoint's review row has the same label as its rail step.
    assert!(!review.contains("*: endpoint"), "{review}");
    assert!(review.contains("Endpoint"), "{review}");
    assert!(
        review.contains("the sandbox can't reach this host's loopback"),
        "{review}"
    );
}

#[test]
fn the_release_images_warning_is_the_note_on_the_sandbox_image_question() {
    let warning = "Release image suggestions are unavailable for v0.1.0: HTTP status client error (404 Not Found). Choose a local image or enter a digest.";
    let wizard = at_the_image_question("nvidia.fabric.hermes").with_release_warning(warning.into());
    assert!(flat(&screen(&wizard, 160, 40)).contains(warning));
    let other = wizard_at("/metadata/name").with_release_warning(warning.into());
    assert!(!flat(&screen(&other, 160, 40)).contains("Release image suggestions"));
}

#[test]
fn without_a_local_image_the_note_names_the_agent_not_its_adapter() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(&[]));
    let text = flat(&screen(&wizard, 200, 40));
    assert!(
        text.contains("No image on this engine installs Hermes"),
        "{text}"
    );
    assert!(!text.contains("nvidia.fabric.hermes"), "{text}");
}

/// The default journey with Pi chosen, at its question `suffix`.
fn pi_at(suffix: &str) -> JourneyWizard {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let mut wizard = JourneyWizard::new(capabilities, state);
    wizard.started = true;
    wizard
        .submit(Some(serde_json::json!("nvidia.fabric.pi")))
        .unwrap();
    for _ in 0..20 {
        if wizard
            .question()
            .unwrap()
            .is_some_and(|question| question.id().ends_with(suffix))
        {
            return wizard;
        }
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    panic!("the Pi journey never asked {suffix}");
}

#[test]
fn a_token_limit_with_a_unit_suffix_asks_for_a_whole_number_of_tokens() {
    for suffix in ["/overrides/maxTokens", "/extensions/context_window"] {
        let mut wizard = pi_at(suffix);
        let id = wizard.question().unwrap().unwrap().id().to_owned();
        type_text(&mut wizard, "128k");
        wizard.press(key(KeyCode::Enter));
        assert_eq!(wizard.question().unwrap().unwrap().id(), id);
        assert_eq!(
            wizard.error.as_deref(),
            Some("Enter a whole number of tokens."),
            "{suffix}"
        );
        wizard.press(KeyEvent::new(KeyCode::Char('u'), KeyModifiers::CONTROL));
        type_text(&mut wizard, "131072");
        wizard.press(key(KeyCode::Enter));
        assert!(wizard.error.is_none(), "{suffix}: {:?}", wizard.error);
        assert_eq!(
            wizard.state().values().pointer(&id),
            Some(&serde_json::json!(131072)),
            "{suffix}"
        );
    }
}

const QUIT_PROMPT: &str = "Press Esc again to quit; nothing is saved.";

#[test]
fn escape_before_any_answer_quits_at_once() {
    let mut wizard = wizard_at("/spec/sandboxes/assistant/harness/kind");
    assert_eq!(
        key_action(&mut wizard, key(KeyCode::Esc), false, LARGE),
        KeyAction::Quit
    );
}

#[test]
fn escape_after_an_answer_asks_once_and_quits_on_the_second_press() {
    let mut wizard = wizard_at("/metadata/name");
    assert_eq!(
        key_action(&mut wizard, key(KeyCode::Esc), false, LARGE),
        KeyAction::Handled
    );
    assert!(flat(&screen(&wizard, 120, 40)).contains(QUIT_PROMPT));
    assert_eq!(
        key_action(&mut wizard, key(KeyCode::Esc), false, LARGE),
        KeyAction::Quit
    );
}

#[test]
fn a_paste_dismisses_the_quit_prompt_without_acting() {
    let mut wizard = wizard_at("/metadata/name");
    key_action(&mut wizard, key(KeyCode::Esc), false, LARGE);
    assert!(flat(&screen(&wizard, 120, 40)).contains(QUIT_PROMPT));
    paste_action(&mut wizard, "pasted", LARGE);
    assert!(wizard.input.is_empty(), "{:?}", wizard.input);
    assert!(!flat(&screen(&wizard, 120, 40)).contains(QUIT_PROMPT));
    // The next Esc asks again rather than quitting.
    assert_eq!(
        key_action(&mut wizard, key(KeyCode::Esc), false, LARGE),
        KeyAction::Handled
    );
    let mut fresh = wizard_at("/metadata/name");
    paste_action(&mut fresh, "pasted", LARGE);
    assert_eq!(fresh.input, "pasted");
    // Like a key, a paste can't change a question the screen doesn't show.
    let mut small = wizard_at("/metadata/name");
    paste_action(&mut small, "pasted", SMALL);
    assert!(small.input.is_empty());
}

#[test]
fn another_key_dismisses_the_quit_prompt_without_acting() {
    let mut wizard = wizard_at("/metadata/name");
    key_action(&mut wizard, key(KeyCode::Esc), false, LARGE);
    assert_eq!(
        key_action(&mut wizard, key(KeyCode::Enter), false, LARGE),
        KeyAction::Handled
    );
    assert_eq!(
        wizard.question().unwrap().unwrap().id(),
        "/metadata/name",
        "the dismissing key answered the question"
    );
    assert!(!flat(&screen(&wizard, 120, 40)).contains(QUIT_PROMPT));
    // The next Esc asks again rather than quitting.
    assert_eq!(
        key_action(&mut wizard, key(KeyCode::Esc), false, LARGE),
        KeyAction::Handled
    );
}

#[test]
fn escape_leaves_a_custom_answer_for_the_choices() {
    let mut wizard =
        wizard_at("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model");
    let question = wizard.question().unwrap().unwrap();
    assert!(question.allows_custom_answer());
    wizard.selected = question.choices().len();
    wizard.selection_changed = true;
    wizard.press(key(KeyCode::Enter));
    assert!(wizard.custom_answer);
    assert!(flat(&screen(&wizard, 120, 40)).contains("Esc choices"));
    type_text(&mut wizard, "org/typed");
    assert_eq!(
        key_action(&mut wizard, key(KeyCode::Esc), false, LARGE),
        KeyAction::Handled
    );
    assert!(!wizard.custom_answer);
    assert!(wizard.input.is_empty());
    assert_eq!(wizard.question().unwrap().unwrap().id(), question.id());
    assert!(!flat(&screen(&wizard, 120, 40)).contains(QUIT_PROMPT));
}

#[test]
fn ctrl_c_cancels_at_once() {
    let mut wizard = wizard_at("/metadata/name");
    let ctrl_c = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
    assert_eq!(
        key_action(&mut wizard, ctrl_c, false, LARGE),
        KeyAction::Cancel
    );
    assert_eq!(
        key_action(&mut wizard, ctrl_c, false, SMALL),
        KeyAction::Cancel
    );
}

const LARGE: ratatui::layout::Rect = ratatui::layout::Rect::new(0, 0, 120, 40);
const SMALL: ratatui::layout::Rect = ratatui::layout::Rect::new(0, 0, 70, 20);

#[test]
fn a_terminal_too_small_to_show_the_question_ignores_keys_except_quitting() {
    let mut wizard = wizard_at("/spec/sandboxes/assistant/harness/kind");
    let id = wizard.question().unwrap().unwrap().id().to_owned();
    for pressed in [
        key(KeyCode::Enter),
        key(KeyCode::Down),
        key(KeyCode::Char('2')),
        key(KeyCode::Char('x')),
        KeyEvent::new(KeyCode::Char('d'), KeyModifiers::CONTROL),
        KeyEvent::new(KeyCode::Char('o'), KeyModifiers::CONTROL),
    ] {
        assert_eq!(
            key_action(&mut wizard, pressed, true, SMALL),
            KeyAction::Handled,
            "{pressed:?}"
        );
        assert_eq!(wizard.question().unwrap().unwrap().id(), id, "{pressed:?}");
        assert_eq!(wizard.choice_index(&wizard.question().unwrap().unwrap()), 0);
        assert!(wizard.input.is_empty(), "{pressed:?}");
    }
    assert_eq!(
        key_action(&mut wizard, key(KeyCode::Esc), true, SMALL),
        KeyAction::Quit
    );

    let mut answered = wizard_at("/metadata/name");
    assert_eq!(
        key_action(&mut answered, key(KeyCode::Esc), true, SMALL),
        KeyAction::Handled
    );
    assert!(flat(&screen(&answered, 70, 20)).contains(QUIT_PROMPT));
    assert_eq!(
        key_action(&mut answered, key(KeyCode::Esc), true, SMALL),
        KeyAction::Quit
    );
}

#[tokio::test]
async fn escape_during_a_read_skips_it_and_keeps_the_question_on_screen() {
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let mut escaped = false;
    discover_before_input(
        &mut wizard,
        async |_, cancel: &CancellationToken| {
            cancel.cancelled().await;
            Err(Error::Cancelled)
        },
        &CancellationToken::new(),
        &mut std::collections::VecDeque::new(),
        || {
            if escaped {
                Ok(None)
            } else {
                escaped = true;
                Ok(Some(crossterm::event::Event::Key(key(KeyCode::Esc))))
            }
        },
        |_| Ok(()),
    )
    .await
    .unwrap();
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    // The skipped read isn't attempted again on the next pass.
    discover_before_input(
        &mut wizard,
        async |queries: Vec<DiscoveryQuery>, _: &CancellationToken| {
            panic!("read again: {queries:?}")
        },
        &CancellationToken::new(),
        &mut std::collections::VecDeque::new(),
        || Ok(None),
        |_| Ok(()),
    )
    .await
    .unwrap();
    // Answering again asks for it once more: the reply may differ now.
    wizard.back();
    wizard.advance();
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    let asked = std::cell::Cell::new(false);
    discover_before_input(
        &mut wizard,
        async |_, cancel: &CancellationToken| {
            asked.set(true);
            cancel.cancelled().await;
            Err(Error::Cancelled)
        },
        &CancellationToken::new(),
        &mut std::collections::VecDeque::new(),
        || Ok(Some(crossterm::event::Event::Key(key(KeyCode::Esc)))),
        |_| Ok(()),
    )
    .await
    .unwrap();
    assert!(
        asked.get(),
        "a read escaped before an answer changed stays skipped"
    );
}

#[test]
fn service_image_choices_and_rail_label_the_runtime_not_the_sandbox_harness() {
    let local = "ghcr.io/nvidia/nemoclaw/vllm@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let mut wizard = at_the_service_image_question(with_release_vllm_image(RELEASE_VLLM_IMAGE));
    let query = runtime_images_probe(&wizard).expect("service image probe");
    wizard.record(query, runtime_images(&[RELEASE_VLLM_IMAGE, local]));

    let shown = screen(&wizard, 120, 44);
    assert!(
        !shown.contains("Official OpenClaw image"),
        "service image must not be labelled as the sandbox harness:\n{shown}"
    );
    assert!(
        shown.contains("Official vLLM image · v0.1.0-rc.5"),
        "expected Official vLLM release label:\n{shown}"
    );

    // Selecting the official runtime image should also label the rail as vLLM, not OpenClaw.
    wizard.press(key(KeyCode::Enter));
    let rail_values: Vec<&str> = wizard
        .rail
        .iter()
        .flatten()
        .map(|step| step.value.as_str())
        .collect();
    assert!(
        rail_values
            .iter()
            .any(|value| value.contains("Official vLLM image")),
        "expected vLLM runtime image on the rail: {rail_values:?}"
    );
    assert!(
        !rail_values
            .iter()
            .any(|value| value.contains("Official OpenClaw image")),
        "rail must not label the service image as OpenClaw: {rail_values:?}"
    );
}

#[test]
fn service_image_menu_shows_the_selected_digest_even_when_repo_names_differ() {
    let first =
        "nc-live-images@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let second =
        "nc-prototype-vllm@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let mut wizard = at_the_service_image_question(Capabilities::available());
    let query = runtime_images_probe(&wizard).expect("service image probe");
    wizard.record(query, runtime_images(&[first, second]));

    let shown = screen(&wizard, 120, 40);
    assert!(
        shown.contains("Selected image: sha256:aaaaaaaaaaaa"),
        "active runtime image digest must be visible:\n{shown}"
    );

    wizard.press(key(KeyCode::Down));
    let shown = screen(&wizard, 120, 40);
    assert!(
        shown.contains("Selected image: sha256:bbbbbbbbbbbb"),
        "second runtime image digest must be visible after Down:\n{shown}"
    );
}

#[test]
fn letter_keys_on_a_choice_menu_do_not_corrupt_input_or_block_delegation() {
    let mut wizard = wizard_at("/spec/gateway/target");
    assert!(wizard.can_delegate());
    wizard.press(key(KeyCode::Char('a')));
    wizard.press(key(KeyCode::Char('q')));
    assert!(
        wizard.input.is_empty(),
        "menu must ignore character typing: {:?}",
        wizard.input
    );
    assert!(
        wizard.can_delegate(),
        "stray letter keys on a menu must not block Ctrl+D delegation"
    );
    let shown = screen(&wizard, 72, 24);
    assert!(
        shown.contains("←  back"),
        "footer must keep ← back on a menu:\n{shown}"
    );
}

#[test]
fn scanning_on_non_loading_question_does_not_reserve_loading_rect() {
    let wizard = at_network_checklist();
    let mut t0 = super::motion::Scene::settled();
    t0.pose.scanning = true;
    let mut terminal = Terminal::new(TestBackend::new(120, 45)).unwrap();
    terminal
        .draw(|frame| wizard.render_scene(frame, None, &t0))
        .unwrap();
    assert_eq!(
        wizard.loading.get(),
        None,
        "non-image/non-model question must not reserve a loading rect"
    );

    let mut debounced = t0;
    debounced.status = Some("Reading the target for defaults…");
    terminal
        .draw(|frame| wizard.render_scene(frame, None, &debounced))
        .unwrap();
    assert_eq!(wizard.loading.get(), None);
    let shown = terminal.backend().to_string();
    assert!(
        !shown.contains("Reading the target for defaults…"),
        "non-loading question should not overwrite its lines with a spinner: {shown}"
    );
    assert!(shown.contains("GitHub"), "{shown}");

    let image_wizard = at_the_image_question("nvidia.fabric.hermes");
    let mut image_t0 = super::motion::Scene::settled();
    image_t0.pose.scanning = true;
    terminal
        .draw(|frame| image_wizard.render_scene(frame, None, &image_t0))
        .unwrap();
    assert!(
        image_wizard.loading.get().is_some(),
        "image question must reserve a loading rect at t=0 for Stage::tick"
    );
}

#[test]
fn review_scan_reserves_loading_rect_and_renders_debounced_status() {
    let wizard = reviewing_wizard(unverified_engine());
    let mut t0 = super::motion::Scene::settled();
    t0.pose.scanning = true;
    let mut terminal = Terminal::new(TestBackend::new(120, 50)).unwrap();
    let snapshot = terminal
        .draw(|frame| wizard.render_scene(frame, None, &t0))
        .unwrap()
        .buffer
        .clone();
    let loading_area = wizard
        .loading
        .get()
        .expect("review scan at t=0 must reserve a loading rect for Stage::tick");
    let mut debounced = t0;
    debounced.status = Some("Checking your environment…");
    terminal
        .draw(|frame| {
            let buffer = frame.buffer_mut();
            buffer.clone_from(&snapshot);
            super::view::render_loading(buffer, loading_area, &debounced);
        })
        .unwrap();
    let shown = terminal.backend().to_string();
    assert!(
        shown.contains("Checking your environment…"),
        "debounced review scan status should appear via Stage::tick: {shown}"
    );
}

#[test]
fn welcome_scan_reserves_loading_rect_and_renders_debounced_status() {
    let capabilities = Capabilities::available();
    let state = load_defaults(&capabilities);
    let wizard = JourneyWizard::new(capabilities, state);
    let mut t0 = super::motion::Scene::settled();
    t0.pose.scanning = true;
    let mut terminal = Terminal::new(TestBackend::new(120, 45)).unwrap();
    let snapshot = terminal
        .draw(|frame| wizard.render_scene(frame, None, &t0))
        .unwrap()
        .buffer
        .clone();
    let loading_area = wizard
        .loading
        .get()
        .expect("welcome scan at t=0 must reserve a loading rect for Stage::tick");
    let mut debounced = t0;
    debounced.status = Some("Scanning local engines…");
    terminal
        .draw(|frame| {
            let buffer = frame.buffer_mut();
            buffer.clone_from(&snapshot);
            super::view::render_loading(buffer, loading_area, &debounced);
        })
        .unwrap();
    let shown = terminal.backend().to_string();
    assert!(
        shown.contains("Scanning local engines…"),
        "debounced welcome scan status should appear via Stage::tick: {shown}"
    );
    assert!(shown.contains("Welcome to NemoClaw"), "{shown}");
    assert!(shown.contains("Press Enter to start."), "{shown}");
}

#[test]
fn review_collapses_preset_tools_companion_grants_to_match_rail() {
    let mut wizard = at_network_checklist();
    wizard.press(KeyEvent::new(KeyCode::Char(' '), KeyModifiers::NONE));
    wizard.press(KeyEvent::new(KeyCode::Down, KeyModifiers::NONE));
    wizard.press(KeyEvent::new(KeyCode::Char(' '), KeyModifiers::NONE));
    wizard.press(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE));
    assert!(wizard.error.is_none(), "{:?}", wizard.error);
    while wizard.question().unwrap().is_some() {
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    let review = flat(&screen(&wizard, 120, 50));
    assert!(
        review.contains("plus GitHub and npm"),
        "review should match the progressive rail: {review}"
    );
    assert!(
        !review.contains("github-tools") && !review.contains("npm-tools"),
        "internal -tools companion grants should be collapsed in review: {review}"
    );
}

#[test]
fn withdrawing_a_rejected_local_image_prunes_its_stale_rail_row() {
    use nemoclaw_sdk::discovery::plan_queries;
    use nemoclaw_sdk::fabric_capabilities::{CapabilityCheck, CompatibilityReport, Support};
    const REPLACEMENT_IMAGE: &str = "registry.example/agents/hermes@sha256:2222222222222222222222222222222222222222222222222222222222222222";
    let mut wizard = at_the_image_question("nvidia.fabric.hermes");
    let query = agent_images_probe(&wizard).unwrap();
    wizard.record(query, agent_images(&[HERMES_IMAGE]));
    assert!(
        wizard
            .rail
            .iter()
            .flatten()
            .any(|step| step.label == "Image"),
        "auto-selected local image should be on the rail"
    );
    while wizard.question().unwrap().is_some() {
        wizard.advance();
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    let document = wizard
        .resolution()
        .unwrap()
        .assessment()
        .document()
        .cloned()
        .unwrap();
    let image_query = plan_queries(&document)
        .unwrap()
        .into_iter()
        .find(|query| matches!(query, DiscoveryQuery::Fabric(_)))
        .unwrap();
    wizard.record(
        image_query,
        DiscoveryObservation::Fabric(FabricObservation {
            status: ObservationStatus::Available,
            compatibility: Some(CompatibilityReport {
                status: Support::Unsupported,
                adapter_id: Some("nvidia.fabric.hermes".into()),
                checks: vec![CapabilityCheck {
                    requirement: "fabric_configuration".into(),
                    status: Support::Unsupported,
                    reason: "unsupported test fixture".into(),
                }],
            }),
            ..FabricObservation::unknown("fixture")
        }),
    );
    assert_eq!(wizard.question().unwrap().unwrap().id(), IMAGE_QUESTION);
    assert_eq!(wizard.rail.len(), wizard.history.len());
    assert!(
        wizard
            .rail
            .iter()
            .flatten()
            .all(|step| step.label != "Image"),
        "stale rejected Image row should be pruned from the rail: {:?}",
        wizard.rail
    );
    let reopened = screen(&wizard, 120, 50);
    assert!(
        !reopened.contains("◇ Image"),
        "reopened image prompt should not show stale Image row: {reopened}"
    );
    wizard
        .submit(Some(serde_json::json!(REPLACEMENT_IMAGE)))
        .unwrap();
    let image_rows: Vec<_> = wizard
        .rail
        .iter()
        .flatten()
        .filter(|step| step.label == "Image")
        .collect();
    assert_eq!(
        image_rows.len(),
        1,
        "re-selecting an image should leave exactly one Image row: {image_rows:?}"
    );
}

#[test]
fn guided_onboarding_on_a_qualified_gpu_host_offers_and_labels_managed_vllm() {
    use crate::express::{ExpressMode, Host};
    use nemoclaw_runtime::hardware::{Capacity, GIB, Gpu, GpuMemory, firmware::FirmwareIdentity};

    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard.started = false;
    let mut capacity = Capacity {
        firmware: FirmwareIdentity::Other,
        architecture: "amd64".into(),
        total: 128 * GIB,
        available: 120 * GIB,
        free: 120 * GIB,
        ..Default::default()
    };
    capacity.set_gpus(vec![Gpu {
        pci_device_id: None,
        index: 0,
        uuid: "GPU-33333333-3333-3333-3333-333333333333".into(),
        name: "NVIDIA RTX PRO 6000 Blackwell".into(),
        driver_major: 580,
        compute_capability: 120,
        memory: Some(GpuMemory {
            total: 96 * GIB,
            free: 96 * GIB,
        }),
    }]);
    let host = Host {
        firmware: FirmwareIdentity::Other,
        capacity: Ok(capacity),
        ollama: None,
    };
    // Non-DGX host gets no Express offer, but its GPU still feeds guided onboarding.
    assert!(!super::terminal::check_express(&mut wizard, ExpressMode::Offer, host).unwrap());
    wizard.begin(false);
    for answer in ["nvidia.fabric.openclaw", "local-vllm", "docker"] {
        wizard.submit(Some(serde_json::json!(answer))).unwrap();
    }

    let preset = wizard.question().unwrap().unwrap();
    assert_eq!(preset.id(), "inference:preset");
    assert_eq!(
        super::labels::choice(&preset, &serde_json::json!("managed-vllm")),
        "Managed vLLM (local GPU)"
    );
    assert_eq!(
        super::labels::choice(&preset, &serde_json::json!("managed-ollama")),
        "Managed Ollama (local GPU)"
    );

    wizard
        .submit(Some(serde_json::json!("managed-vllm")))
        .unwrap();
    let model = wizard.question().unwrap().unwrap();
    assert_eq!(model.id(), "inference:managed_model");
    assert_eq!(super::labels::missing_text(&model), None);
    assert_eq!(
        super::labels::choice(&model, &serde_json::json!("Qwen/Qwen3-4B")),
        "Qwen3 4B"
    );
    wizard
        .submit(Some(serde_json::json!("Qwen/Qwen3-4B")))
        .unwrap();
    let vllm_image = format!("ghcr.io/nvidia/nemoclaw/v1/vllm@sha256:{}", "d".repeat(64));
    let mut seen_questions = Vec::new();
    for _ in 0..10 {
        if wizard.reviewing() {
            break;
        }
        let q = wizard.question().unwrap().unwrap();
        seen_questions.push(q.id().to_owned());
        if q.id().ends_with("/image/ref") {
            wizard.submit(Some(serde_json::json!(AGENT_IMAGE))).unwrap();
        } else if q.id() == "/spec/services/vllm/image" {
            wizard.submit(Some(serde_json::json!(vllm_image))).unwrap();
        } else {
            wizard.advance();
        }
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    assert!(
        !seen_questions
            .iter()
            .any(|id| id.ends_with("/overrides/maxTokens")),
        "unexpected maxTokens prompt in guided managed vLLM: {seen_questions:?}"
    );
    assert!(
        seen_questions.contains(&"/spec/services/vllm/image".to_owned()),
        "expected service image question: {seen_questions:?}"
    );
    assert!(wizard.reviewing(), "{:?}", wizard.question());
    let yaml = wizard.saved_yaml().unwrap();
    assert!(yaml.contains("kind: vllm"), "{yaml}");
    assert!(yaml.contains("profile: rtx-pro-6000-blackwell"), "{yaml}");
}

#[test]
fn guided_onboarding_offers_and_saves_reused_local_ollama_proxy() {
    use crate::express::{ExpressMode, Host};
    use nemoclaw_authoring::{LocalOllamaModel, LocalOllamaObservation};
    use nemoclaw_runtime::hardware::firmware::FirmwareIdentity;

    let capabilities = Capabilities::available();
    let state = load_journey(Source::Defaults, &capabilities).unwrap();
    let mut wizard = on_one_docker_engine(capabilities, state);
    wizard.started = false;
    let host = Host {
        firmware: FirmwareIdentity::Other,
        capacity: Err("no gpu".into()),
        ollama: Some(LocalOllamaObservation {
            upstream_endpoint: "http://127.0.0.1:11434/v1".into(),
            proxy_port: 11435,
            models: vec![LocalOllamaModel {
                name: "llama3.2:3b".into(),
                digest: "c".repeat(64),
            }],
        }),
    };
    assert!(!super::terminal::check_express(&mut wizard, ExpressMode::Offer, host).unwrap());
    wizard.begin(false);
    for answer in ["nvidia.fabric.openclaw", "local-ollama", "docker"] {
        wizard.submit(Some(serde_json::json!(answer))).unwrap();
    }
    let preset = wizard.question().unwrap().unwrap();
    assert_eq!(
        super::labels::choice(&preset, &serde_json::json!("reuse-local-ollama")),
        "Reuse local Ollama (existing daemon)"
    );
    wizard
        .submit(Some(serde_json::json!("reuse-local-ollama")))
        .unwrap();
    let model_q = wizard.question().unwrap().unwrap();
    assert_eq!(model_q.id(), "inference:managed_model");
    assert_eq!(model_q.choices(), &[serde_json::json!("llama3.2:3b")]);
    wizard
        .submit(Some(serde_json::json!("llama3.2:3b")))
        .unwrap();
    let proxy_image = format!(
        "ghcr.io/nvidia/nemoclaw/v1/ollama-proxy@sha256:{}",
        "d".repeat(64)
    );
    for _ in 0..10 {
        if wizard.reviewing() {
            break;
        }
        let q = wizard.question().unwrap().unwrap();
        if q.id().ends_with("/image/ref") {
            wizard.submit(Some(serde_json::json!(AGENT_IMAGE))).unwrap();
        } else if q.id() == "/spec/services/ollama-proxy/image" {
            assert_eq!(
                wizard.image_subject_label(Some(q.id())).as_deref(),
                Some("Ollama proxy")
            );
            wizard.submit(Some(serde_json::json!(proxy_image))).unwrap();
        } else {
            wizard.advance();
        }
        assert!(wizard.error.is_none(), "{:?}", wizard.error);
    }
    assert!(wizard.reviewing(), "{:?}", wizard.question());
    let yaml = wizard.saved_yaml().unwrap();
    assert!(yaml.contains("kind: ollamaProxy"), "{yaml}");
    assert!(yaml.contains("serviceRef: ollama-proxy"), "{yaml}");
    assert!(yaml.contains(&"c".repeat(64)), "{yaml}");
    assert!(
        !yaml.contains("endpoint: http://127.0.0.1:11435/v1"),
        "proxy endpoint must use the gateway bridge IP, not loopback: {yaml}"
    );
}
