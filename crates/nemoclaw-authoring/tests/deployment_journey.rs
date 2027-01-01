// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use nemoclaw_authoring::{
    Capabilities, JourneyDefinition, JourneyQuestionReason, JourneyScope, PartialDocument,
};
use nemoclaw_sdk::config::Document;
use serde_json::json;

fn example(name: &str) -> PartialDocument {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../examples")
        .join(name);
    PartialDocument::from_yaml(&std::fs::read(path).unwrap()).unwrap()
}

fn journey(name: &str) -> nemoclaw_authoring::JourneyState {
    let capabilities = Capabilities::available();
    JourneyDefinition::new(name, example(name))
        .ask([JourneyScope::DeploymentFields])
        .start(&capabilities)
        .unwrap()
}

#[test]
fn supplied_deployment_field_is_asked_before_unrelated_required_answers() {
    let capabilities = Capabilities::available();
    let mut supplied = PartialDocument::from_yaml(include_bytes!("fixtures/minimum-inline.yaml"))
        .unwrap()
        .supplied()
        .clone();
    supplied["spec"]["gateway"] = json!({
        "management": "external",
        "endpoint": "http://127.0.0.1:19001"
    });
    let base = PartialDocument::from_yaml(supplied.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("sparse-deployment", base)
        .ask([JourneyScope::DeploymentFields])
        .start(&capabilities)
        .unwrap();
    let path = "/spec/gateway/endpoint";
    let resolution = state.resolve(&capabilities).unwrap();
    assert!(resolution.assessment().document().is_none());
    let question = resolution
        .question(path)
        .expect("supplied endpoint question");
    assert_eq!(question.reason(), JourneyQuestionReason::ExplicitAsk);
    assert_eq!(
        question.suggestion(),
        Some(&json!("http://127.0.0.1:19001"))
    );
    state
        .answer(&capabilities, path, Some(json!("http://127.0.0.1:19002")))
        .unwrap();
    assert_eq!(
        state.values().pointer(path),
        Some(&json!("http://127.0.0.1:19002"))
    );
}

#[test]
fn unknown_supplied_deployment_field_can_be_removed() {
    let capabilities = Capabilities::available();
    let mut supplied = example("onboarding/openclaw.yaml").supplied().clone();
    supplied["spec"]["gateway"]["enginee"] = json!("unix:///var/run/docker.sock");
    let base = PartialDocument::from_yaml(supplied.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("unknown-deployment-field", base)
        .ask([JourneyScope::DeploymentFields])
        .start(&capabilities)
        .unwrap();
    let path = "/spec/gateway/enginee";
    let question = state
        .resolve(&capabilities)
        .unwrap()
        .question(path)
        .cloned()
        .expect("unknown field question");
    assert_eq!(question.reason(), JourneyQuestionReason::InvalidSupplied);
    assert!(!question.required());
    assert!(state.answer(&capabilities, path, Some(json!("x"))).is_err());
    state.answer(&capabilities, path, None).unwrap();
    assert_eq!(state.values().pointer(path), None);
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
fn deployment_questions_carry_titles_and_sdk_descriptions() {
    let capabilities = Capabilities::available();
    let resolution = journey("agents/fabric-pi.yaml")
        .resolve(&capabilities)
        .unwrap();
    let endpoint = resolution
        .question("/spec/gateway/endpoint")
        .expect("gateway endpoint question");
    assert_eq!(endpoint.title(), Some("Gateway: endpoint"));
    assert_eq!(
        endpoint.description(),
        Some("Gateway HTTP(S) origin, without a path.")
    );
}

#[test]
fn external_gateway_questions_preserve_deployment_and_reject_invalid_or_stale_answers() {
    let capabilities = Capabilities::available();
    let mut state = journey("agents/fabric-pi.yaml");
    let resolution = state.resolve(&capabilities).unwrap();
    assert!(resolution.question("/spec/gateway/endpoint").is_some());
    assert!(
        resolution
            .question("/spec/gateway/target/docker/engine")
            .is_none()
    );
    assert!(resolution.question("/metadata/uid").is_none());
    let before = state.values().clone();
    assert!(
        state
            .answer(&capabilities, "/metadata/uid", Some(json!("bad")))
            .is_err()
    );
    assert!(
        state
            .answer(
                &capabilities,
                "/spec/gateway/endpoint",
                Some(json!("invalid-url"))
            )
            .is_err()
    );
    assert_eq!(state.values(), &before);
    state
        .answer(
            &capabilities,
            "/spec/gateway/endpoint",
            Some(json!("http://127.0.0.1:19001")),
        )
        .unwrap();
    let mut expected = before;
    expected["spec"]["gateway"]["endpoint"] = json!("http://127.0.0.1:19001");
    assert_eq!(state.values(), &expected);
}

#[test]
fn managed_service_questions_use_sdk_types_and_keep_recipe_as_one_value() {
    let capabilities = Capabilities::available();
    let mut state = journey("platforms/podman/vllm/remote/dgx-spark/remote-vllm.yaml");
    let resolution = state.resolve(&capabilities).unwrap();
    for path in [
        "/spec/services/qwen/placement/engine",
        "/spec/services/qwen/publication/endpoint",
        "/spec/services/qwen/model/revision",
        "/spec/services/qwen/serving/contextTokens",
        "/spec/services/qwen/memory/gpuMemoryGiB",
    ] {
        assert!(resolution.question(path).is_some(), "missing {path}");
    }
    let before = state.values().clone();
    let path = "/spec/services/qwen/serving/contextTokens";
    assert!(state.answer(&capabilities, path, Some(json!(-1))).is_err());
    assert_eq!(state.values(), &before);

    let recipe = journey("../crates/nemoclaw-sdk/tests/fixtures/config/inline-recipe.yaml");
    let resolution = recipe.resolve(&capabilities).unwrap();
    let recipes = resolution
        .questions()
        .iter()
        .filter(|question| question.id().contains("/recipe"))
        .collect::<Vec<_>>();
    assert_eq!(recipes.len(), 1);
    assert!(recipes[0].schema().get("$defs").is_some());
    assert!(recipes[0].suggestion().unwrap().is_object());
}

#[test]
fn optional_supplied_deployment_field_can_be_omitted_through_the_shared_question() {
    let capabilities = Capabilities::available();
    let mut supplied = example("onboarding/openclaw.yaml").supplied().clone();
    supplied["spec"]["gateway"]["target"]["docker"]["imagePullPolicy"] = json!("Never");
    let base = PartialDocument::from_yaml(supplied.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("optional-deployment", base)
        .ask([JourneyScope::DeploymentFields])
        .start(&capabilities)
        .unwrap();
    let path = "/spec/gateway/target/docker/imagePullPolicy";
    let resolution = state.resolve(&capabilities).unwrap();
    let question = resolution.question(path).expect("deployment question");
    assert!(!question.required());
    assert_eq!(question.suggestion(), Some(&json!("Never")));

    state.answer(&capabilities, path, None).unwrap();
    assert!(state.values().pointer(path).is_none());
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
fn deployment_questions_follow_the_selected_sdk_hardware_form() {
    let capabilities = Capabilities::available();
    let dedicated = journey("platforms/podman/vllm/remote/amd64/nemotron-amd64.yaml");
    let question = dedicated
        .resolve(&capabilities)
        .unwrap()
        .question("/spec/services/nemotron/hardware/architecture")
        .cloned()
        .expect("dedicated hardware architecture question");
    assert!(question.required());
    assert_eq!(question.choices(), &[json!("amd64")]);

    let profiled = journey("platforms/podman/vllm/remote/dgx-spark/remote-vllm.yaml");
    let question = profiled
        .resolve(&capabilities)
        .unwrap()
        .question("/spec/services/qwen/hardware/profile")
        .cloned()
        .expect("profiled hardware question");
    assert!(question.required());
    assert_eq!(question.suggestion(), Some(&json!("dgx-spark")));
}

#[test]
fn single_sandbox_examples_offer_existing_sdk_values_without_changing_them() {
    fn is_nemoclaw_config(path: &std::path::Path) -> bool {
        let Ok(bytes) = std::fs::read(path) else {
            return false;
        };
        String::from_utf8_lossy(&bytes).lines().any(|line| {
            let line = line.trim();
            line.starts_with("apiVersion:") && line.contains("nemoclaw.nvidia.com/")
        })
    }
    fn files(root: &std::path::Path, result: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(root).unwrap() {
            let entry = entry.unwrap();
            // Event aliases are covered through their canonical platform files.
            if entry.file_name() == "gtc-dc" {
                continue;
            }
            // Local recipe state, such as .local, is not a repository example.
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let path = entry.path();
            // The reference external gateway holds Helm values and Kubernetes manifests,
            // not NemoClaw documents; the chart contract test renders them.
            if path.ends_with("platforms/kubernetes/external-gateway") {
                continue;
            }
            if path.is_dir() {
                files(&path, result);
            } else if path
                .extension()
                .is_some_and(|ext| ext == "yaml" || ext == "yml")
                && is_nemoclaw_config(&path)
            {
                result.push(path);
            }
        }
    }
    let capabilities = Capabilities::available();
    let mut paths = Vec::new();
    files(
        &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples"),
        &mut paths,
    );
    let mut covered = 0;
    for path in paths {
        let bytes = std::fs::read(&path).unwrap();
        let document = Document::parse(bytes.as_slice()).unwrap();
        if document.spec.sandboxes.len() != 1 {
            continue;
        }
        let base = PartialDocument::from_yaml(&bytes).unwrap();
        let mut state = JourneyDefinition::new("example", base)
            .ask([JourneyScope::DeploymentFields])
            .start(&capabilities)
            .unwrap();
        let before = serde_json::to_value(&document).unwrap();
        let resolution = state.resolve(&capabilities).unwrap();
        let questions = resolution
            .questions()
            .iter()
            .filter(|question| {
                question.reason() == JourneyQuestionReason::ExplicitAsk
                    && question.id().starts_with('/')
            })
            .collect::<Vec<_>>();
        assert!(!questions.is_empty(), "{}", path.display());
        for question in &questions {
            assert_eq!(question.suggestion(), before.pointer(question.id()));
            assert_eq!(
                nemoclaw_sdk::json_schema::schema_accepts(
                    question.schema(),
                    question.suggestion().unwrap()
                ),
                Some(true),
                "{}",
                question.id()
            );
        }
        let first = questions[0];
        state
            .answer(&capabilities, first.id(), first.suggestion().cloned())
            .unwrap();
        let after = state.resolve(&capabilities).unwrap();
        assert_eq!(
            serde_json::to_value(after.assessment().document().unwrap()).unwrap(),
            before
        );
        covered += 1;
    }
    assert!(covered > 0, "no single-sandbox example was checked");
}

#[test]
fn network_presets_keep_deployment_questions_for_resources_named_network() {
    let capabilities = Capabilities::available();
    let mut values = example("onboarding/openclaw.yaml").supplied().clone();
    let sandboxes = values["spec"]["sandboxes"].as_object_mut().unwrap();
    let sandbox = sandboxes.remove("assistant").unwrap();
    sandboxes.insert("network".into(), sandbox);
    let service = example("platforms/podman/vllm/remote/dgx-spark/remote-vllm.yaml");
    values["spec"]["services"]["network"] = service.supplied()["spec"]["services"]["qwen"].clone();
    let state = JourneyDefinition::new(
        "network",
        PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap(),
    )
    .ask([JourneyScope::DeploymentFields])
    .ask(["network:presets"])
    .start(&capabilities)
    .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    for path in [
        "/spec/sandboxes/network/image/ref",
        "/spec/services/network/placement/engine",
    ] {
        assert!(resolution.question(path).is_some(), "{path}");
    }
}

#[test]
fn network_presets_allow_removing_unknown_network_fields() {
    let capabilities = Capabilities::available();
    let mut values = example("onboarding/openclaw.yaml").supplied().clone();
    values["spec"]["sandboxes"]["assistant"]["network"] = json!({"grantz": []});
    let mut state = JourneyDefinition::new(
        "network",
        PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap(),
    )
    .ask([JourneyScope::DeploymentFields])
    .ask(["network:presets"])
    .start(&capabilities)
    .unwrap();
    let path = "/spec/sandboxes/assistant/network/grantz";
    assert_eq!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(path)
            .unwrap()
            .reason(),
        JourneyQuestionReason::InvalidSupplied
    );
    state.answer(&capabilities, path, None).unwrap();
    assert!(state.values().pointer(path).is_none());
}

#[test]
fn service_image_rejects_tags_and_placeholder_digests_with_helpful_messages() {
    let capabilities = Capabilities::available();
    let mut state = journey("platforms/podman/vllm/remote/dgx-spark/remote-vllm.yaml");
    let path = "/spec/services/qwen/image";
    let before = state.values().clone();

    let tag_err = state
        .answer(&capabilities, path, Some(json!("vllm/vllm-openai:latest")))
        .unwrap_err()
        .to_string();
    assert!(
        tag_err.contains("Use an immutable repository digest"),
        "expected friendly digest guidance, got: {tag_err}"
    );
    assert_eq!(state.values(), &before);

    let placeholder = format!("ghcr.io/nvidia/nemoclaw/vllm@sha256:{}", "0".repeat(64));
    let placeholder_err = state
        .answer(&capabilities, path, Some(json!(placeholder)))
        .unwrap_err()
        .to_string();
    assert!(
        placeholder_err.contains("all-zero placeholder digest")
            && placeholder_err.contains("service image"),
        "expected service placeholder rejection, got: {placeholder_err}"
    );
    assert_eq!(state.values(), &before);
}
