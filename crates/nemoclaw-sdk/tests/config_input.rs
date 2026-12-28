// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use nemoclaw_sdk::config::{DEFAULT_GATEWAY_IMAGE, Document};
use serde_json::{Value, json};

fn input(name: &str) -> Value {
    crate::support::example(name)
}

fn parse(value: &Value) -> Result<Document, nemoclaw_sdk::config::ConfigError> {
    Document::parse(value.to_string().as_bytes())
}

/// No published agent image exists to default to, so a document that omits
/// the image would validate and then fail in the engine's pull, after the
/// gateway exists. Every runtime therefore rejects it up front and points at
/// the instructions for building one.
#[test]
fn omitted_or_empty_image_is_rejected_on_every_runtime() {
    for name in [
        "agents/fabric-openclaw.yaml",
        "platforms/podman/managed-podman.yaml",
    ] {
        for image in [None, Some(json!({})), Some(json!({"ref": ""}))] {
            let mut document = input(name);
            let sandbox = document["spec"]["sandboxes"]["assistant"]
                .as_object_mut()
                .unwrap();
            match image {
                Some(image) => sandbox.insert("image".into(), image),
                None => sandbox.remove("image"),
            };
            let error = parse(&document).unwrap_err().to_string();
            assert!(
                error.contains("spec.sandboxes.assistant")
                    && error
                        .contains("image.ref must name an agent image pinned by a SHA-256 digest")
                    && error.contains("docs/build-deploy/build.md#building-agent-images"),
                "{name}: {error}"
            );
        }
    }
}

/// The SDK pins the managed gateway image, so neither a defaulted document nor
/// its export names it, and both stay valid when that pin changes.
#[test]
fn defaulted_and_exported_documents_name_no_gateway_image() {
    for name in [
        "platforms/docker/vllm/dgx-spark/vllm.yaml",
        "platforms/docker/ollama/dgx-spark/managed-ollama.yaml",
        "platforms/podman/managed-podman.yaml",
    ] {
        let document = parse(&input(name)).unwrap();
        let defaulted = serde_json::to_value(&document).unwrap();
        assert!(
            defaulted["spec"]["gateway"].get("image").is_none(),
            "{name}"
        );
        let exported = document.yaml().unwrap();
        assert!(!exported.contains(DEFAULT_GATEWAY_IMAGE), "{name}");
        assert_eq!(Document::parse(exported.as_bytes()).unwrap(), document);
    }
}

#[test]
fn application_references_do_not_enable_yaml_anchors_aliases_or_merges() {
    let original = include_str!("../../../examples/agents/fabric-openclaw.yaml");
    for replacement in [
        "metadata: &metadata",
        "metadata: *metadata",
        "metadata:\n  <<: {name: merged}",
    ] {
        let yaml = original.replacen("metadata:", replacement, 1);
        assert!(Document::parse(yaml.as_bytes()).is_err());
    }
}

#[test]
fn omitted_empty_and_zero_values_produce_the_same_defaults() {
    let mut omitted = input("../crates/nemoclaw-sdk/tests/fixtures/config/inline-recipe.yaml");
    for key in ["port", "engine", "networkCIDR"] {
        omitted["spec"]["gateway"]["target"]["docker"]
            .as_object_mut()
            .unwrap()
            .remove(key);
    }
    for key in ["runtime", "network"] {
        omitted["spec"]["sandboxes"]["assistant"]
            .as_object_mut()
            .unwrap()
            .remove(key);
    }
    for key in ["serving", "memory"] {
        omitted["spec"]["services"]["qwen"]
            .as_object_mut()
            .unwrap()
            .remove(key);
    }
    let expected = parse(&omitted).unwrap();
    let mut explicit = omitted.clone();
    for key in ["engine", "networkCIDR"] {
        explicit["spec"]["gateway"]["target"]["docker"][key] = json!("");
    }
    explicit["spec"]["gateway"]["target"]["docker"]["port"] = json!(0);
    explicit["spec"]["sandboxes"]["assistant"]["network"] = json!({"tier": ""});
    explicit["spec"]["services"]["qwen"]["serving"] = json!({
        "port": 0, "contextTokens": 0, "maxSequences": 0, "batchTokens": 0,
        "startupTimeoutSeconds": 0, "speculativeTokens": 0,
        "toolParser": "", "reasoningParser": ""
    });
    explicit["spec"]["services"]["qwen"]["memory"] = json!({
        "hostReserveGiB": 0, "kvCacheGiB": 0, "minAvailableGiB": 0,
        "minFreeGiB": 0, "freeGateGiB": 0, "consecutiveSamples": 0,
        "gpuMemoryGiB": 0
    });
    assert_eq!(parse(&explicit).unwrap(), expected);
    assert_eq!(parse(&explicit).unwrap().digest(), expected.digest());
    for path in [
        "/spec/gateway/target/docker/port",
        "/spec/sandboxes/assistant/image",
        "/spec/services/qwen/serving/port",
    ] {
        let mut invalid = explicit.clone();
        *invalid.pointer_mut(path).unwrap() = Value::Null;
        assert!(parse(&invalid).is_err(), "{path}");
    }
}

#[test]
fn required_fields_and_mutually_exclusive_provider_forms_are_rejected() {
    let baseline = input("agents/fabric-openclaw.yaml");
    for path in [
        "/apiVersion",
        "/kind",
        "/metadata/name",
        "/metadata/uid",
        "/spec/gateway/management",
        "/spec/gateway/endpoint",
        "/spec/inferenceProviders/local/provider",
        "/spec/sandboxes/assistant/harness",
    ] {
        let mut invalid = baseline.clone();
        let (parent, key) = path.rsplit_once('/').unwrap();
        invalid
            .pointer_mut(parent)
            .unwrap()
            .as_object_mut()
            .unwrap()
            .remove(key);
        assert!(parse(&invalid).is_err(), "{path}");
    }
    for field in ["endpoint", "credential", "ollama"] {
        let mut invalid = input("../crates/nemoclaw-sdk/tests/fixtures/config/inline-recipe.yaml");
        invalid["spec"]["inferenceProviders"]["qwen"][field] = match field {
            "endpoint" => json!("https://inference.example.com/v1"),
            "credential" => json!({"env": "MODEL_TOKEN"}),
            _ => json!({}),
        };
        assert!(parse(&invalid).is_err(), "{field}");
    }
}

#[test]
fn only_route_settings_permit_nested_null_values() {
    let mut value = input("agents/fabric-pi.yaml");
    let overrides = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides";
    value.pointer_mut(overrides).unwrap()["settings"] = json!({});
    let pointer = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/settings";
    *value.pointer_mut(pointer).unwrap() = json!({"future": [null, {"nested": null}]});
    parse(&value).unwrap();
    *value.pointer_mut(pointer).unwrap() = Value::Null;
    assert!(parse(&value).is_err());
}

#[test]
fn service_image_error_identifies_the_required_digest_pin() {
    let original = input("../crates/nemoclaw-sdk/tests/fixtures/config/inline-recipe.yaml");
    for image in ["local/runtime:latest", "local/runtime@sha256:short"] {
        let mut value = original.clone();
        value["spec"]["services"]["qwen"]["image"] = json!(image);
        let error = parse(&value).unwrap_err().to_string();
        assert!(error.contains("spec.services.qwen.image"), "{error}");
        assert!(
            error.contains("service image must be pinned by a SHA-256 digest"),
            "{error}"
        );
        assert!(!error.contains(image), "{error}");
    }
    parse(&original).unwrap();
}
