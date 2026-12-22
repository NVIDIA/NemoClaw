// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Local NVIDIA NIM as an onboarding provider choice (#15378).

use nemoclaw_authoring::{
    Capabilities, JourneyDefinition, JourneyScope, JourneyState, LOCAL_NIM, LocalNimHost,
    NIM_MODELS, PartialDocument, ProviderPreset,
};
use serde_json::{Value, json};

const NANO: &str = "nvidia/nemotron-3-nano";
const LLAMA: &str = "meta/llama-3.1-8b-instruct";
const MODEL: &str = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model";

fn guided() -> JourneyState {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    JourneyDefinition::new("guided-nim", base)
        .ask(["/spec/sandboxes/assistant/harness/kind", "inference:preset"])
        .ask([JourneyScope::InferenceApi])
        .ask([JourneyScope::RouteModels])
        .ask([JourneyScope::DeploymentFields])
        .start(&capabilities)
        .unwrap()
}

/// A host that runs every qualified model except those `unfit` names, each
/// with the reason it can't.
fn host(unfit: &[(&str, &str)]) -> LocalNimHost {
    LocalNimHost::Read {
        gpu: None,
        models: NIM_MODELS
            .iter()
            .map(|model| {
                let reason = unfit
                    .iter()
                    .find(|(name, _)| *name == model.name)
                    .map(|(_, reason)| (*reason).to_owned());
                (model.name.to_owned(), reason)
            })
            .collect(),
    }
}

fn preset_choices(state: &JourneyState) -> Vec<Value> {
    state
        .resolve(&Capabilities::available())
        .unwrap()
        .question("inference:preset")
        .unwrap()
        .choices()
        .to_vec()
}

fn choose_nim(unfit: &[(&str, &str)]) -> JourneyState {
    let capabilities = Capabilities::available();
    let mut state = guided();
    state.offer_local_nim(host(unfit));
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    state
}

#[test]
fn nemotron_3_nano_is_the_first_qualified_nim_model() {
    let names: Vec<_> = NIM_MODELS.iter().map(|model| model.name).collect();
    assert_eq!(names, [NANO, LLAMA]);
}

#[test]
fn local_nim_is_offered_only_where_this_machine_runs_a_qualified_model() {
    let mut state = guided();
    assert!(
        !preset_choices(&state).contains(&json!(LOCAL_NIM)),
        "an unread machine isn't offered NIM"
    );
    state.offer_local_nim(host(&[]));
    assert!(preset_choices(&state).contains(&json!(LOCAL_NIM)));
    state.offer_local_nim(host(&[
        (NANO, "needs 40 GiB of GPU memory"),
        (LLAMA, "needs 40 GiB of GPU memory"),
    ]));
    assert!(!preset_choices(&state).contains(&json!(LOCAL_NIM)));
    let resolution = state.resolve(&Capabilities::available()).unwrap();
    let note = resolution
        .question("inference:preset")
        .unwrap()
        .note()
        .unwrap_or_default()
        .to_owned();
    assert!(note.contains("Local NVIDIA NIM"), "{note}");
    assert!(note.contains("needs 40 GiB of GPU memory"), "{note}");
    state.offer_local_nim(LocalNimHost::Unreadable(
        "nvidia-smi is not installed".into(),
    ));
    assert!(!preset_choices(&state).contains(&json!(LOCAL_NIM)));
    let resolution = state.resolve(&Capabilities::available()).unwrap();
    let note = resolution.question("inference:preset").unwrap().note();
    assert!(
        note.is_some_and(|note| note.contains("nvidia-smi is not installed")),
        "{note:?}"
    );
}

#[test]
fn choosing_local_nim_writes_the_qualified_service_for_the_first_model_that_fits() {
    let state = choose_nim(&[(NANO, "needs 40 GiB of GPU memory")]);
    let values = state.values();
    let route = &values["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"][0];
    let provider = route["providerRef"].as_str().unwrap();
    let service_name = values["spec"]["inferenceProviders"][provider]["serviceRef"]
        .as_str()
        .expect("the provider refers to the NIM service");
    let service = &values["spec"]["services"][service_name];
    assert_eq!(service["kind"], "nim");
    assert_eq!(service["model"]["name"], LLAMA);
    assert_eq!(
        service["model"]["profile"],
        "092ed4213624e774d24cdaf84e3b6222839bab2008a21d3c214ab46626366f90"
    );
    assert_eq!(service["model"]["toolParser"], "llama3_json");
    assert_eq!(service["memory"]["gpuMemoryGiB"], 40);
    assert_eq!(route["overrides"]["model"], LLAMA);
    assert_eq!(
        values["spec"]["sandboxes"]["assistant"]["agent"]["tools"]["enabled"],
        json!(["read", "write"])
    );
    assert!(
        values["spec"]["inferenceProviders"]
            .get("nvidia-prod")
            .is_none()
    );

    let resolution = state.resolve(&Capabilities::available()).unwrap();
    let model = resolution.question(MODEL).unwrap();
    assert_eq!(model.choices(), [json!(LLAMA)], "only the models that fit");
    assert!(!model.allows_custom_answer());
    for field in ["image", "ngcCredential/file"] {
        let id = format!("/spec/services/{service_name}/{field}");
        assert!(resolution.question(&id).is_some(), "{id} is asked");
    }
    assert!(
        resolution
            .question(&format!("/spec/inferenceProviders/{provider}/api"))
            .is_none()
    );
}

#[test]
fn choosing_another_nim_model_rewrites_its_service() {
    let capabilities = Capabilities::available();
    let mut state = choose_nim(&[]);
    assert_eq!(state.values().pointer(MODEL), Some(&json!(NANO)));
    state
        .answer(&capabilities, MODEL, Some(json!(LLAMA)))
        .unwrap();
    let values = state.values();
    let service = values["spec"]["services"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap();
    assert_eq!(service["model"]["name"], LLAMA);
    assert_eq!(service["model"]["toolParser"], "llama3_json");
    assert!(
        state
            .answer(&capabilities, MODEL, Some(json!("meta/llama-3.3-70b")))
            .is_err(),
        "only a qualified NIM model can be chosen"
    );
}

#[test]
fn switching_from_local_nim_to_a_hosted_provider_restores_the_hosted_setup() {
    let capabilities = Capabilities::available();
    let mut expected = guided();
    expected.offer_local_nim(host(&[]));
    expected
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!(ProviderPreset::NvidiaEndpoints.id())),
        )
        .unwrap();
    let mut state = choose_nim(&[]);
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!(ProviderPreset::NvidiaEndpoints.id())),
        )
        .unwrap();
    assert_eq!(state.values(), expected.values());
}

#[test]
fn the_provider_question_keeps_local_nim_selected_when_revisited() {
    let capabilities = Capabilities::available();
    let state = choose_nim(&[]);
    let resolution = state.resolve(&capabilities).unwrap();
    assert!(resolution.question("inference:preset").is_none());
    let mut revisited = state.clone();
    revisited
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    assert_eq!(revisited.values(), state.values());
}

#[test]
fn the_nim_image_question_looks_for_images_built_for_the_chosen_model() {
    let capabilities = Capabilities::available();
    let template =
        String::from_utf8(include_bytes!("../../../examples/onboarding/openclaw.yaml").to_vec())
            .unwrap()
            .replace(
                "docker: {}",
                "docker:\n        engine: unix:///var/run/docker.sock",
            );
    let mut state = JourneyDefinition::new(
        "guided-nim",
        PartialDocument::from_yaml(template.as_bytes()).unwrap(),
    )
    .ask(["inference:preset"])
    .ask([JourneyScope::RouteModels])
    .ask([JourneyScope::DeploymentFields])
    .start(&capabilities)
    .unwrap();
    state.offer_local_nim(host(&[]));
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    let request = state
        .runtime_images_request("/spec/services/local-nim/image")
        .expect("the NIM image question reads the engine");
    assert_eq!(request.backend, "nim");
    assert_eq!(
        request
            .labels
            .get("org.nemoclaw.nim.model")
            .map(String::as_str),
        Some(NANO)
    );
}

#[test]
fn on_a_machine_with_several_gpus_the_nim_service_selects_the_one_that_was_checked() {
    let capabilities = Capabilities::available();
    let mut state = guided();
    let LocalNimHost::Read { models, .. } = host(&[]) else {
        unreachable!()
    };
    state.offer_local_nim(LocalNimHost::Read {
        gpu: Some("GPU-1234".into()),
        models,
    });
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    assert_eq!(
        state
            .values()
            .pointer("/spec/services/local-nim/container/gpuDevices"),
        Some(&json!(["GPU-1234"]))
    );
    state
        .answer(&capabilities, MODEL, Some(json!(LLAMA)))
        .unwrap();
    assert_eq!(
        state
            .values()
            .pointer("/spec/services/local-nim/container/gpuDevices"),
        Some(&json!(["GPU-1234"])),
        "another model keeps the GPU"
    );
}
