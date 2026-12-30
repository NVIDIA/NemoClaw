// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Local NVIDIA NIM as an onboarding provider choice (#15378).

use nemoclaw_authoring::{
    Capabilities, DecisionStatus, JourneyDefinition, JourneyScope, JourneyState, LOCAL_NIM,
    LocalNimHost, NIM_MODELS, PartialDocument, ProviderPreset,
};
use nemoclaw_sdk::discovery::DiscoveryObservations;
use serde_json::{Value, json};

const NANO: &str = "nvidia/nemotron-3-nano";
const LLAMA: &str = "meta/llama-3.1-8b-instruct";
const NANO_IMAGE: &str = "nc-prototype-nim-nemotron-3-nano@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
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

/// The guided journey started from `values` instead of the OpenClaw example.
fn guided_from(values: &Value) -> JourneyState {
    let capabilities = Capabilities::available();
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    JourneyDefinition::new("guided-nim", base)
        .ask([
            "/spec/sandboxes/assistant/harness/kind",
            "/spec/gateway/target",
            "inference:preset",
        ])
        .ask([JourneyScope::InferenceApi])
        .ask([JourneyScope::RouteModels])
        .ask([JourneyScope::DeploymentFields])
        .ask([MODEL])
        .start(&capabilities)
        .unwrap()
}

fn example() -> Value {
    guided().values().clone()
}

#[test]
fn local_nim_is_offered_only_beside_a_managed_gateway_on_local_docker() {
    let mut remote = example();
    remote["spec"]["gateway"]["target"]["docker"]["engine"] = json!("ssh://builder@gpu-host");
    let mut podman = example();
    podman["spec"]["gateway"]["target"] = json!({"podman": {}});
    for values in [remote, podman] {
        let mut state = guided_from(&values);
        state.offer_local_nim(host(&[]));
        assert!(
            !preset_choices(&state).contains(&json!(LOCAL_NIM)),
            "{}",
            values["spec"]["gateway"]
        );
        let resolution = state.resolve(&Capabilities::available()).unwrap();
        let note = resolution.question("inference:preset").unwrap().note();
        assert!(
            note.is_some_and(|note| note.contains("local Docker engine")),
            "{note:?}"
        );
    }
}

#[test]
fn a_chosen_local_nim_keeps_the_gateway_on_local_docker() {
    let capabilities = Capabilities::available();
    let mut state = guided_from(&example());
    state.offer_local_nim(host(&[]));
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    let before = state.values().clone();
    let error = state
        .answer(&capabilities, "/spec/gateway/target", Some(json!("podman")))
        .unwrap_err();
    assert!(error.to_string().contains("local Docker engine"), "{error}");
    assert_eq!(state.values(), &before);
}

#[test]
fn a_template_nim_keeps_the_model_it_was_written_with() {
    let capabilities = Capabilities::available();
    let mut template = choose_nim(&[]).values().clone();
    let other = "meta/llama-3.3-70b-instruct";
    template["spec"]["services"]["local-nim"]["model"]["name"] = json!(other);
    *template.pointer_mut(MODEL).unwrap() = json!(other);
    for host in [LocalNimHost::Unread, host(&[])] {
        let mut state = guided_from(&template);
        state.offer_local_nim(host);
        let resolution = state.resolve(&capabilities).unwrap();
        let question = resolution.question(MODEL).expect("the model is asked");
        assert!(question.choices().is_empty(), "{:?}", question.choices());
        state
            .answer(&capabilities, MODEL, Some(json!(other)))
            .unwrap();
        assert_eq!(
            state.values()["spec"]["services"]["local-nim"]["model"]["name"],
            other
        );
    }
}

#[test]
fn switching_the_agent_away_from_openclaw_removes_the_local_nim() {
    let capabilities = Capabilities::available();
    let mut state = choose_nim(&[]);
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.hermes")),
        )
        .unwrap();
    let values = state.values();
    assert!(values.pointer("/spec/services/local-nim").is_none());
    assert!(
        values
            .pointer("/spec/inferenceProviders/local-nim")
            .is_none()
    );
    assert_ne!(
        values.pointer("/spec/sandboxes/assistant/agent/inference/routes/0/providerRef"),
        Some(&json!("local-nim"))
    );
    assert_ne!(
        values.pointer("/spec/sandboxes/assistant/agent/tools"),
        Some(&json!({"enabled": ["read", "write"]}))
    );
}

#[test]
fn switching_the_agent_away_from_local_nim_asks_for_the_provider_again() {
    let capabilities = Capabilities::available();
    let mut state = choose_nim(&[]);
    assert_eq!(
        state.decision_status("inference:preset"),
        DecisionStatus::Accepted
    );
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.hermes")),
        )
        .unwrap();
    assert_eq!(
        state.decision_status("inference:preset"),
        DecisionStatus::Unreviewed
    );
}

#[test]
fn returning_to_local_nim_keeps_the_ngc_key_file_and_image() {
    let capabilities = Capabilities::available();
    let mut state = choose_nim(&[]);
    let file = "/spec/services/local-nim/ngcCredential/file";
    let image = "/spec/services/local-nim/image";
    state
        .answer(&capabilities, file, Some(json!("/home/me/ngc-key")))
        .unwrap();
    state
        .answer(&capabilities, image, Some(json!(NANO_IMAGE)))
        .unwrap();
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!(ProviderPreset::NvidiaEndpoints.id())),
        )
        .unwrap();
    assert!(state.values().pointer(file).is_none());
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    assert_eq!(
        state.values().pointer(file),
        Some(&json!("/home/me/ngc-key"))
    );
    assert_eq!(state.values().pointer(image), Some(&json!(NANO_IMAGE)));

    // An image built for one model isn't reused for another.
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!(ProviderPreset::NvidiaEndpoints.id())),
        )
        .unwrap();
    state.offer_local_nim(host(&[(NANO, "needs more GPU memory")]));
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    assert_eq!(
        state.values().pointer(file),
        Some(&json!("/home/me/ngc-key"))
    );
    assert_eq!(
        state
            .values()
            .pointer("/spec/services/local-nim/model/name"),
        Some(&json!(LLAMA))
    );
    assert_eq!(state.values().pointer(image), None);
}

#[test]
fn leaving_local_nim_keeps_answers_given_while_it_was_chosen() {
    let capabilities = Capabilities::available();
    let base =
        PartialDocument::from_yaml(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
            .unwrap();
    let setting = "adapter:nvidia.fabric.openclaw:/connect_timeout_seconds";
    let mut state = JourneyDefinition::new("guided-nim", base)
        .ask(["inference:preset", setting])
        .ask([JourneyScope::RouteModels])
        .ask([JourneyScope::DeploymentFields])
        .start(&capabilities)
        .unwrap();
    state.offer_local_nim(host(&[]));
    let hosted = json!(ProviderPreset::NvidiaEndpoints.id());
    for _ in 0..2 {
        state
            .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
            .unwrap();
        state
            .answer(&capabilities, "inference:preset", Some(hosted.clone()))
            .unwrap();
    }
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    state
        .answer(&capabilities, setting, Some(json!(45)))
        .unwrap();
    state
        .answer(&capabilities, "inference:preset", Some(hosted))
        .unwrap();
    let settings = &state.values()["spec"]["sandboxes"]["assistant"]["harness"]["settings"];
    assert_eq!(settings["connect_timeout_seconds"], 45);
    assert!(settings.get("tools").is_none(), "{settings}");
    assert!(state.values().pointer("/spec/services").is_none());
}

#[test]
fn changing_the_nim_model_after_its_image_asks_for_the_new_models_image() {
    let capabilities = Capabilities::available();
    let mut state = choose_nim(&[]);
    let file = "/spec/services/local-nim/ngcCredential/file";
    let image = "/spec/services/local-nim/image";
    state
        .answer(&capabilities, file, Some(json!("/home/me/ngc-key")))
        .unwrap();
    state
        .answer(&capabilities, image, Some(json!(NANO_IMAGE)))
        .unwrap();
    state
        .answer(&capabilities, MODEL, Some(json!(LLAMA)))
        .unwrap();
    assert_eq!(state.values().pointer(image), None);
    assert_eq!(
        state.values().pointer(file),
        Some(&json!("/home/me/ngc-key"))
    );
    let resolution = state.resolve(&capabilities).unwrap();
    assert!(resolution.question(image).is_some());
    let llama_image = format!("nc-prototype-nim-llama-3-1-8b@sha256:{}", "b".repeat(64));
    state
        .answer(&capabilities, image, Some(json!(llama_image)))
        .unwrap();
}

#[test]
fn changing_a_template_nims_model_keeps_its_other_settings() {
    let capabilities = Capabilities::available();
    let mut template = choose_nim(&[]).values().clone();
    let other = "meta/llama-3.3-70b-instruct";
    let service = "/spec/services/local-nim";
    template["spec"]["services"]["local-nim"]["model"]["name"] = json!(other);
    template["spec"]["services"]["local-nim"]["serving"]["contextTokens"] = json!(8192);
    template["spec"]["services"]["local-nim"]["image"] = json!(NANO_IMAGE);
    *template.pointer_mut(MODEL).unwrap() = json!(other);
    let mut state = guided_from(&template);
    state.offer_local_nim(host(&[]));

    let refused = state.answer(&capabilities, MODEL, Some(json!("example/unqualified")));
    assert!(refused.is_err(), "the NIM can't serve an unqualified model");
    assert_eq!(state.values().pointer(MODEL), Some(&json!(other)));

    state
        .answer(&capabilities, MODEL, Some(json!(LLAMA)))
        .unwrap();
    let values = state.values();
    let nim = values.pointer(service).unwrap();
    assert_eq!(nim["model"]["name"], LLAMA);
    assert_eq!(nim["model"]["toolParser"], "llama3_json");
    assert_eq!(nim["serving"]["contextTokens"], 8192, "{nim}");
    assert!(nim.get("image").is_none(), "an image serves one model");
    assert!(
        state
            .resolve(&capabilities)
            .unwrap()
            .question(&format!("{service}/image"))
            .is_some()
    );
}

#[test]
fn delegating_with_local_nim_says_to_answer_the_remaining_questions() {
    let capabilities = Capabilities::available();
    let mut state = guided();
    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.openclaw")),
        )
        .unwrap();
    state.offer_local_nim(host(&[]));
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();

    let refusal = state
        .delegate_remaining(&capabilities, &DiscoveryObservations::new())
        .unwrap_err();
    assert_eq!(
        refusal.to_string(),
        "delegation: Local NVIDIA NIM has no model catalog to confirm defaults against, \
         so answer the remaining questions."
    );
}

#[test]
fn each_qualified_nim_model_has_an_end_to_end_case_with_its_settings() {
    for (model, yaml) in [
        (
            NANO,
            include_str!("../../nemoclaw-e2e/cases/docker-openclaw-nim-nano.yaml"),
        ),
        (
            LLAMA,
            include_str!("../../nemoclaw-e2e/cases/docker-openclaw-nim.yaml"),
        ),
    ] {
        nemoclaw_sdk::config::Document::parse(yaml.as_bytes()).unwrap();
        let case: Value = serde_saphyr::from_str(yaml).unwrap();
        let service = case.pointer("/spec/services/local-nim").unwrap();
        let qualified = nemoclaw_authoring::NimModel::named(model)
            .unwrap()
            .service_settings();
        for field in [
            "kind",
            "backend",
            "authentication",
            "hardware",
            "model",
            "serving",
            "memory",
        ] {
            assert_eq!(service.get(field), qualified.get(field), "{model}: {field}");
        }
        assert_eq!(
            case.pointer("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model"),
            Some(&json!(model))
        );
    }
}

#[test]
fn a_template_nim_isnt_offered_hosted_providers_it_cant_switch_to() {
    let capabilities = Capabilities::available();
    let template = choose_nim(&[]).values().clone();
    for host in [LocalNimHost::Unread, host(&[])] {
        let mut state = guided_from(&template);
        state.offer_local_nim(host);
        let resolution = state.resolve(&capabilities).unwrap();
        assert!(
            resolution.question("inference:preset").is_none(),
            "a template's NIM is replaced by editing the template"
        );
        assert!(resolution.question(MODEL).is_some());
    }
}

/// The example with a second route, `secondary`, on the same hosted provider.
fn two_routes() -> Value {
    let mut values = example();
    let routes = values
        .pointer_mut("/spec/sandboxes/assistant/agent/inference/routes")
        .unwrap()
        .as_array_mut()
        .unwrap();
    let mut second = routes[0].clone();
    second["name"] = json!("secondary");
    routes.push(second);
    values
}

#[test]
fn local_nim_chosen_on_one_route_leaves_other_routes_as_they_were() {
    let capabilities = Capabilities::available();
    let second_model = "/spec/sandboxes/assistant/agent/inference/routes/1/overrides/model";
    let mut state = guided_from(&two_routes());
    state.offer_local_nim(host(&[]));
    state
        .answer(&capabilities, "route:selection", Some(json!("primary")))
        .unwrap();
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    // Finish the first route, so the route question is asked again.
    let image = "/spec/services/local-nim/image";
    let key = "/spec/services/local-nim/ngcCredential/file";
    let default = "/spec/sandboxes/assistant/agent/inference/default";
    for _ in 0..12 {
        let resolution = state.resolve(&capabilities).unwrap();
        if resolution.question("route:selection").is_some() {
            break;
        }
        let question = &resolution.questions()[0];
        let answer = match question.id() {
            id if id == image => json!(NANO_IMAGE),
            id if id == key => json!("/etc/nemoclaw/ngc-key"),
            id if id == default => json!("primary"),
            _ => question.suggestion().cloned().expect("a suggested answer"),
        };
        let id = question.id().to_owned();
        state.answer(&capabilities, &id, Some(answer)).unwrap();
    }
    state
        .answer(&capabilities, "route:selection", Some(json!("secondary")))
        .unwrap();

    assert!(
        !preset_choices(&state).contains(&json!(LOCAL_NIM)),
        "one local NIM serves one route"
    );
    let hosted_preset = state
        .resolve(&capabilities)
        .unwrap()
        .question("inference:preset")
        .unwrap()
        .suggestion()
        .cloned();
    state
        .answer(&capabilities, "inference:preset", hosted_preset)
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let question = resolution
        .question(second_model)
        .expect("its model is asked");
    let nim_models: Vec<Value> = NIM_MODELS.iter().map(|model| json!(model.name)).collect();
    assert_ne!(
        question.choices(),
        nim_models.as_slice(),
        "the hosted route's models aren't limited to NIM's"
    );
    let hosted = state.values().pointer(second_model).cloned();
    state
        .answer(
            &capabilities,
            second_model,
            Some(json!("example/hosted-model")),
        )
        .unwrap();
    assert_ne!(state.values().pointer(second_model).cloned(), hosted);
    assert_eq!(
        state.values()["spec"]["services"]["local-nim"]["model"]["name"],
        NANO,
        "answering the hosted route leaves the NIM as it was"
    );
}

/// A journey over `values` that asks only the provider and its settings, for
/// sandboxes that refer to a shared harness or inference.
fn guided_shared(values: &Value) -> JourneyState {
    let base = PartialDocument::from_yaml(values.to_string().as_bytes()).unwrap();
    let mut state = JourneyDefinition::new("guided-nim", base)
        .ask(["inference:preset"])
        .ask([JourneyScope::InferenceApi])
        .ask([JourneyScope::RouteModels])
        .ask([JourneyScope::DeploymentFields])
        .start(&Capabilities::available())
        .unwrap();
    state.offer_local_nim(host(&[]));
    state
}

/// The example with its harness moved to `spec.harnesses.shared`.
fn shared_harness() -> Value {
    let mut values = example();
    let harness = values["spec"]["sandboxes"]["assistant"]
        .as_object_mut()
        .unwrap()
        .remove("harness")
        .unwrap();
    values["spec"]["harnesses"] = json!({"shared": harness});
    values["spec"]["sandboxes"]["assistant"]["harnessRef"] = json!("shared");
    values
}

/// The example with its routes moved to `spec.inferences.chat`.
fn shared_inference() -> Value {
    let mut values = example();
    let inference = values["spec"]["sandboxes"]["assistant"]["agent"]
        .as_object_mut()
        .unwrap()
        .remove("inference")
        .unwrap();
    values["spec"]["inferences"] = json!({"chat": inference});
    values["spec"]["sandboxes"]["assistant"]["agent"]["inferenceRef"] = json!("chat");
    values
}

#[test]
fn local_nim_writes_its_tool_settings_to_a_shared_harness() {
    let capabilities = Capabilities::available();
    let mut state = guided_shared(&shared_harness());
    let hosted = state.clone();
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    let values = state.values();
    assert_eq!(
        values.pointer("/spec/harnesses/shared/settings/tools"),
        Some(&json!({"toolSearch": false, "codeMode": false}))
    );
    assert!(
        values
            .pointer("/spec/sandboxes/assistant/harness")
            .is_none(),
        "{}",
        values["spec"]["sandboxes"]["assistant"]
    );
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!(ProviderPreset::NvidiaEndpoints.id())),
        )
        .unwrap();
    let mut expected = hosted;
    expected
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!(ProviderPreset::NvidiaEndpoints.id())),
        )
        .unwrap();
    assert_eq!(state.values(), expected.values());
}

#[test]
fn local_nim_serves_routes_from_a_shared_inference() {
    let capabilities = Capabilities::available();
    let mut state = guided_shared(&shared_inference());
    assert!(preset_choices(&state).contains(&json!(LOCAL_NIM)));
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    let values = state.values();
    assert_eq!(
        values.pointer("/spec/inferences/chat/routes/0/providerRef"),
        Some(&json!("local-nim"))
    );
    assert_eq!(
        values.pointer("/spec/sandboxes/assistant/agent/tools"),
        Some(&json!({"enabled": ["read", "write"]}))
    );
    assert!(
        values
            .pointer("/spec/sandboxes/assistant/agent/inference")
            .is_none()
    );
}

#[test]
fn choosing_local_nim_again_keeps_the_model_chosen_before() {
    let capabilities = Capabilities::available();
    let mut state = choose_nim(&[]);
    state
        .answer(&capabilities, MODEL, Some(json!(LLAMA)))
        .unwrap();
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!(ProviderPreset::NvidiaEndpoints.id())),
        )
        .unwrap();
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    assert_eq!(
        state
            .values()
            .pointer("/spec/services/local-nim/model/name"),
        Some(&json!(LLAMA))
    );
    assert_eq!(state.values().pointer(MODEL), Some(&json!(LLAMA)));
}

#[test]
fn a_template_that_runs_a_nim_isnt_offered_another() {
    let capabilities = Capabilities::available();
    // Route `secondary` serves the template's own NIM, `my-nim`.
    let nim = choose_nim(&[]).values().clone();
    let mut values = two_routes();
    values["spec"]["services"] = json!({"my-nim": nim["spec"]["services"]["local-nim"]});
    values["spec"]["inferenceProviders"]["my-nim"] =
        json!({"provider": "openai", "serviceRef": "my-nim"});
    let secondary = "/spec/sandboxes/assistant/agent/inference/routes/1";
    *values
        .pointer_mut(&format!("{secondary}/providerRef"))
        .unwrap() = json!("my-nim");
    values.pointer_mut(secondary).unwrap()["overrides"] = json!({"model": NANO});
    let mut state = guided_from(&values);
    state.offer_local_nim(host(&[]));
    state
        .answer(&capabilities, "route:selection", Some(json!("primary")))
        .unwrap();
    assert!(!preset_choices(&state).contains(&json!(LOCAL_NIM)));
    let resolution = state.resolve(&capabilities).unwrap();
    let note = resolution.question("inference:preset").unwrap().note();
    assert!(
        note.is_some_and(|note| note.contains("already runs")),
        "{note:?}"
    );
    assert!(
        state
            .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
            .is_err()
    );
}

/// A DGX Spark, which qualifies a managed vLLM service.
fn spark() -> nemoclaw_sdk::hardware_discovery::HardwareObservation {
    use nemoclaw_sdk::{
        discovery::ObservationStatus,
        hardware_discovery::{GpuObservation, HardwareObservation},
    };
    const GIB: u64 = 1 << 30;
    HardwareObservation {
        status: ObservationStatus::Available,
        source: "host_nvidia_smi".into(),
        architecture: Some("arm64".into()),
        operating_system: Some("linux".into()),
        memory_bytes: Some(128 * GIB),
        available_memory_bytes: Some(120 * GIB),
        gpu_status: ObservationStatus::Available,
        gpu_inventory_complete: true,
        gpus: vec![GpuObservation {
            id: Some("GPU-00000000-0000-0000-0000-000000000000".into()),
            name: Some("NVIDIA GB10".into()),
            memory_total_bytes: None,
            memory_free_bytes: None,
            memory_supported: Some(false),
            driver_major: Some(580),
            compute_capability: Some(121),
        }],
        ..HardwareObservation::unknown()
    }
}

#[test]
fn local_nim_and_a_managed_vllm_service_replace_each_other() {
    let capabilities = Capabilities::available();
    let mut state = guided();
    state.offer_local_nim(host(&[]));
    state.use_local_hardware(spark());
    let choices = preset_choices(&state);
    assert!(choices.contains(&json!("managed-vllm")), "{choices:?}");
    assert!(choices.contains(&json!(LOCAL_NIM)), "{choices:?}");
    let provider = "/spec/inferenceProviders";
    let provider_of = |state: &JourneyState| {
        let name = state.values()["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"]
            [0]["providerRef"]
            .as_str()
            .unwrap()
            .to_owned();
        state
            .values()
            .pointer(&format!("{provider}/{name}/serviceRef"))
            .cloned()
    };

    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-vllm")),
        )
        .unwrap();
    assert_eq!(provider_of(&state), Some(json!("vllm")));

    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    assert_eq!(provider_of(&state), Some(json!("local-nim")));
    assert!(state.values().pointer("/spec/services/vllm").is_none());
    assert!(state.values().pointer("/spec/services/local-nim").is_some());

    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-vllm")),
        )
        .unwrap();
    assert_eq!(provider_of(&state), Some(json!("vllm")));
    assert!(state.values().pointer("/spec/services/local-nim").is_none());
    assert!(
        state
            .values()
            .pointer(&format!("{provider}/local-nim"))
            .is_none()
    );
}

/// Answer the selected route's questions until onboarding asks for a route.
fn finish_route(state: &mut JourneyState) {
    let capabilities = Capabilities::available();
    for _ in 0..80 {
        let resolution = state.resolve(&capabilities).unwrap();
        if resolution.questions().is_empty() || resolution.question("route:selection").is_some() {
            return;
        }
        let question = &resolution.questions()[0];
        let id = question.id().to_owned();
        let answer = match id.as_str() {
            "/spec/services/local-nim/image" => Some(json!(NANO_IMAGE)),
            "/spec/services/local-nim/ngcCredential/file" => Some(json!("/etc/nemoclaw/ngc-key")),
            "/spec/sandboxes/assistant/agent/inference/default" => Some(json!("primary")),
            id if id.ends_with("/image/ref") => Some(json!(
                "nc-fabric@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
            )),
            id if id.ends_with("/image") => Some(json!(
                "nc-prototype-vllm@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
            )),
            _ => question
                .suggestion()
                .cloned()
                .or_else(|| question.choices().first().cloned()),
        };
        state.answer(&capabilities, &id, answer).unwrap();
    }
    panic!("the route never finished");
}

#[test]
fn leaving_local_nim_joins_a_managed_service_that_took_over_its_provider() {
    let capabilities = Capabilities::available();
    let mut state = guided_from(&two_routes());
    state.offer_local_nim(host(&[]));
    state.use_local_hardware(spark());
    state
        .answer(&capabilities, "route:selection", Some(json!("primary")))
        .unwrap();
    state
        .answer(&capabilities, "inference:preset", Some(json!(LOCAL_NIM)))
        .unwrap();
    finish_route(&mut state);
    state
        .answer(&capabilities, "route:selection", Some(json!("secondary")))
        .unwrap();
    state
        .answer(
            &capabilities,
            "inference:preset",
            Some(json!("managed-vllm")),
        )
        .unwrap();
    finish_route(&mut state);

    state
        .answer(
            &capabilities,
            "/spec/sandboxes/assistant/harness/kind",
            Some(json!("nvidia.fabric.hermes")),
        )
        .unwrap();

    // The shared provider now serves the vLLM service, so the route that left
    // the NIM uses that service's model and is offered again to ask its provider.
    let routes = &state.values()["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"];
    assert_eq!(routes[0]["providerRef"], json!("nvidia-prod"));
    assert_eq!(
        routes[0]["overrides"]["model"],
        routes[1]["overrides"]["model"]
    );
    // The service's model is decided; it isn't asked again as free text.
    let model = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model";
    let max_tokens = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/maxTokens";
    let resolution = state.resolve(&capabilities).unwrap();
    assert!(resolution.question(model).is_none());
    assert!(resolution.question(max_tokens).is_none());
    assert_eq!(state.decision_status(model), DecisionStatus::Accepted);
    finish_route(&mut state);
    state
        .answer(&capabilities, "route:selection", Some(json!("primary")))
        .unwrap();
    let resolution = state.resolve(&capabilities).unwrap();
    let preset = resolution.question("inference:preset").unwrap();
    assert_eq!(preset.suggestion(), Some(&json!("managed-vllm")));
    assert_eq!(
        state.decision_status("inference:preset"),
        DecisionStatus::Unreviewed
    );
}
