// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use crate::{
    config::{Document, ServiceDefinition},
    services::contract::Installer,
};

#[test]
fn inference_removal_retains_cache_and_requires_authenticated_storage() {
    for (fixture, name, data) in [
        (
            include_str!("../../../tests/fixtures/config/managed-ollama.yaml"),
            "ollama-server",
            "docker_volume.ollama_service_storage_ollama-server",
        ),
        (
            include_str!("../../../tests/fixtures/config/spark.yaml"),
            "qwen",
            "docker_volume.inference_storage_inference_qwen",
        ),
        (
            include_str!("../../../../nemoclaw-e2e/cases/docker-openclaw-llama-cpp.yaml"),
            "qwen",
            "docker_volume.inference_storage_inference_qwen",
        ),
        (
            include_str!("../../../../nemoclaw-e2e/cases/docker-openclaw-nim.yaml"),
            "local-nim",
            "docker_volume.inference_storage_inference_local-nim",
        ),
    ] {
        for authenticated in [false, true] {
            let mut document = Document::parse(fixture.as_bytes()).unwrap();
            let service = document.spec.services.get_mut(name).unwrap();
            match service {
                ServiceDefinition::Vllm(service) => {
                    service.authentication =
                        authenticated.then_some(super::vllm::ServiceAuthentication::Bearer)
                }
                ServiceDefinition::LlamaCpp(service) => {
                    service.authentication =
                        authenticated.then_some(super::vllm::ServiceAuthentication::Bearer)
                }
                ServiceDefinition::Nim(service) => {
                    service.authentication =
                        authenticated.then_some(super::vllm::ServiceAuthentication::Bearer)
                }
                _ if authenticated => continue,
                _ => {}
            }
            let removal = document.spec.services[name]
                .remove(&document, name, &Default::default())
                .unwrap();
            if authenticated {
                let auth = format!("vllm_credential_storage.inference_{name}_auth");
                assert_eq!(removal.retained, [auth.clone(), data.into()]);
                assert_eq!(
                    removal.required_storage,
                    [(format!("nemoclaw_inference_service.inference_{name}"), auth)]
                );
            } else {
                assert_eq!(removal.retained, [data]);
                assert!(removal.required_storage.is_empty());
            }
        }
    }
}

#[test]
fn each_nim_bake_target_builds_its_model() {
    let bake = include_str!("../../../../../docker-bake.hcl");
    for model in ["nvidia/nemotron-3-nano", "meta/llama-3.1-8b-instruct"] {
        let target = super::nim_bake_target(model).expect("a qualified model's target");
        let key = target.strip_prefix("nim-").unwrap();
        let entry = bake
            .split_once(&format!("    {key} = {{"))
            .map(|(_, rest)| rest.split_once('}').unwrap().0)
            .unwrap_or_else(|| panic!("docker-bake.hcl has no {key} NIM model"));
        assert!(
            entry.contains(&format!("model = \"{model}\"")),
            "{key}: {entry}"
        );
    }
    assert_eq!(super::nim_bake_target("example/other"), None);
}
