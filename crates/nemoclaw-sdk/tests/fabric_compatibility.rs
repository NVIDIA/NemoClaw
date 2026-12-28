// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use nemoclaw_sdk::fabric_catalog::FabricCatalog;
use serde_json::json;

#[test]
fn public_fabric_configuration_passes_through_without_overriding_deployment_bindings() {
    use nemoclaw_sdk::config::Document;
    let mut input: serde_json::Value =
        serde_saphyr::from_str(include_str!("fixtures/config/local.yaml")).unwrap();
    let agent = &mut input["spec"]["sandboxes"]["assistant"]["agent"];
    agent["mcp"] = json!({"servers":{"custom":{"transport":"stdio","url":"owned-fixture","exposure":"harness_native"}}});
    agent["skills"] = json!({"paths":["/sandbox/workspace/skills/supplied-skill"]});
    agent["tools"] = json!({"enabled":["read"],"blocked":["exec"]});
    let harness = &mut input["spec"]["sandboxes"]["assistant"]["harness"];
    harness["relay"] = json!({"plugins":{"dynamic":[{"manifest":"/plugins/example/relay-plugin.toml","config":{"mode":"route"}}]}});
    harness["telemetry"] = json!({"providers":{"relay":{}}});
    harness["runtime"] = json!({"max_turns":3,"timeout_seconds":900});
    let doc = Document::parse(input.to_string().as_bytes()).unwrap();
    let actual =
        nemoclaw_sdk::fabric_config::for_sandbox(&doc, doc.sandbox("assistant").unwrap()).unwrap();
    assert_eq!(actual["runtime"]["max_turns"], 3);
    assert_eq!(actual["runtime"]["timeout_seconds"], 900);
    assert_eq!(actual["runtime"]["artifacts"], "/sandbox/artifacts");
    for (owner, section) in [
        ("agent", "mcp"),
        ("agent", "tools"),
        ("harness", "relay"),
        ("harness", "telemetry"),
    ] {
        assert_eq!(
            actual[section], input["spec"]["sandboxes"]["assistant"][owner][section],
            "{section} reaches Fabric unchanged"
        );
    }
    assert_eq!(
        actual["skills"], input["spec"]["sandboxes"]["assistant"]["agent"]["skills"],
        "skills must pass through without driverConfig"
    );
    input["spec"]["sandboxes"]["assistant"]["driverConfig"] = json!({"docker": {"mounts": [
        {"type": "volume", "source": "caller-workspace", "target": "/sandbox/workspace", "read_only": false}
    ]}});
    let doc = Document::parse(input.to_string().as_bytes()).unwrap();
    let actual =
        nemoclaw_sdk::fabric_config::for_sandbox(&doc, doc.sandbox("assistant").unwrap()).unwrap();
    assert_eq!(
        actual["skills"], input["spec"]["sandboxes"]["assistant"]["agent"]["skills"],
        "workspace mounts must not add or replace skill paths"
    );
    input["spec"]["sandboxes"]["assistant"]["harness"]["runtime"]["artifacts"] =
        json!("/elsewhere");
    let doc = Document::parse(input.to_string().as_bytes()).unwrap();
    assert!(
        nemoclaw_sdk::fabric_config::for_sandbox(&doc, doc.sandbox("assistant").unwrap()).is_err(),
        "an authored section cannot change a deployment-owned field"
    );
}

#[test]
fn agents_keep_their_state_where_the_adapter_accepts_it() {
    // Fabric gives every runtime of an agent one state folder when asked, and
    // rejects the request for an adapter that doesn't accept it, so the SDK asks
    // only where the descriptor accepts `runtime.keep_state`.
    let project = |text: &[u8]| {
        let doc = nemoclaw_sdk::config::Document::parse(text).unwrap();
        nemoclaw_sdk::fabric_config::for_sandbox(&doc, doc.sandboxes().next().unwrap()).unwrap()
    };
    let hermes = project(include_bytes!(
        "../../../examples/agents/fabric-hermes.yaml"
    ));
    assert_eq!(hermes["runtime"]["keep_state"], true, "{hermes}");
    let openclaw = project(include_bytes!("../../../examples/agents/openclaw.yaml"));
    assert_eq!(openclaw["runtime"]["keep_state"], true, "{openclaw}");
    let pi = project(include_bytes!("../../../examples/agents/fabric-pi.yaml"));
    assert_eq!(pi["runtime"]["keep_state"], true, "{pi}");
    let remote = project(include_bytes!(
        "../../../examples/agents/fabric-remote-agent.yaml"
    ));
    assert!(remote["runtime"].get("keep_state").is_none(), "{remote}");
}

/// An image built from another Fabric revision can carry an adapter that
/// doesn't keep its state in an agent-named folder, although the CLI's bundled
/// one does (#14798). Planning against that image passes: the agent runs
/// without kept state instead of failing on a field the user never wrote.
#[test]
fn an_image_whose_adapter_keeps_no_state_runs_without_kept_state() {
    use nemoclaw_sdk::{
        discovery::{DiscoveryQuery, plan_queries},
        fabric_capabilities::{Support, assess_fabric},
    };
    let mut image = FabricCatalog::bundled_ref().clone();
    for adapter in &mut image.adapters {
        if let Some(accepts) = adapter.descriptor["config"]["accepts"].as_array_mut() {
            accepts.retain(|field| field != "runtime.keep_state");
        }
    }
    let document = nemoclaw_sdk::config::Document::parse(
        include_bytes!("../../../examples/agents/fabric-hermes.yaml").as_slice(),
    )
    .unwrap();
    let mut checked = 0;
    for query in plan_queries(&document).unwrap() {
        let DiscoveryQuery::Fabric(request) = query else {
            continue;
        };
        assert_eq!(
            request.requirements.configuration["runtime"]["keep_state"],
            true
        );
        let report = assess_fabric(&image, &request.requirements);
        assert_eq!(report.status, Support::Supported, "{:?}", report.checks);
        checked += 1;
    }
    assert!(checked > 0);
}

#[test]
fn generated_base_urls_go_only_to_adapters_that_accept_them() {
    // Fabric rejects a normalized field an adapter does not accept, so the SDK
    // sends its generated base URL only where the descriptor accepts one.
    let remote = nemoclaw_sdk::config::Document::parse(
        include_bytes!("../../../examples/agents/fabric-remote-agent.yaml").as_slice(),
    )
    .unwrap();
    let config =
        nemoclaw_sdk::fabric_config::for_sandbox(&remote, remote.sandbox("assistant").unwrap())
            .unwrap();
    assert!(
        config["models"]["default"].get("base_url").is_none(),
        "{config}"
    );
    assert!(
        config["models"]["default"]["api_key_env"].is_string(),
        "{config}"
    );

    let openclaw = nemoclaw_sdk::config::Document::parse(
        include_bytes!("../../../examples/agents/openclaw.yaml").as_slice(),
    )
    .unwrap();
    let config =
        nemoclaw_sdk::fabric_config::for_sandbox(&openclaw, openclaw.sandbox("assistant").unwrap())
            .unwrap();
    assert_eq!(
        config["models"]["default"]["base_url"],
        "https://inference.example.com/v1"
    );
}

#[test]
fn opencode_trusts_the_plain_http_model_hosts_the_deployment_names() {
    // Fabric's OpenCode adapter refuses a plain-HTTP model endpoint outside
    // loopback unless its harness settings list the host, so the deployment
    // lists the hosts of the endpoints it sends.
    let text = include_str!("../../../examples/agents/fabric-opencode.yaml");
    let project = |text: &str| {
        let doc = nemoclaw_sdk::config::Document::parse(text.as_bytes()).unwrap();
        nemoclaw_sdk::fabric_config::for_sandbox(&doc, doc.sandboxes().next().unwrap()).unwrap()
    };
    let config = project(text);
    assert_eq!(
        config["models"]["default"]["base_url"],
        "http://172.20.0.1:11446/v1"
    );
    assert_eq!(
        config["harness"]["settings"]["insecure_http_model_hosts"],
        json!(["172.20.0.1"]),
        "{config}"
    );

    // An authored host stays beside the endpoint's.
    let authored = text.replace(
        "        kind: nvidia.fabric.opencode\n",
        "        kind: nvidia.fabric.opencode\n        settings:\n          insecure_http_model_hosts: [models.example.com]\n",
    );
    assert_ne!(authored, text);
    let config = project(&authored);
    assert_eq!(
        config["harness"]["settings"]["insecure_http_model_hosts"],
        json!(["models.example.com", "172.20.0.1"]),
        "{config}"
    );

    // An HTTPS endpoint needs no trust.
    let https = text.replace(
        "http://172.20.0.1:11446/v1",
        "https://inference.example.com/v1",
    );
    assert_ne!(https, text);
    let config = project(&https);
    assert_eq!(config["harness"]["settings"], json!({}), "{config}");

    // Pi declares the setting too, for its Relay gateway.
    let pi = project(include_str!("../../../examples/agents/fabric-pi.yaml"));
    assert_eq!(
        pi["harness"]["settings"]["insecure_http_model_hosts"],
        json!(["172.20.0.1"]),
        "{pi}"
    );

    // Hermes declares no such setting, and Fabric rejects undeclared settings.
    let hermes = project(include_str!("../../../examples/agents/fabric-hermes.yaml"));
    assert!(
        hermes["models"]["default"]["base_url"]
            .as_str()
            .is_some_and(|url| url.starts_with("http://")),
        "{hermes}"
    );
    assert_eq!(hermes["harness"]["settings"], json!({}), "{hermes}");
}

#[test]
fn openclaw_fetches_hosts_that_policy_dns_answers() {
    // OpenShell's policy DNS answers every name from 198.18.0.0/15 and decides
    // each connection itself; OpenClaw's fetch tools refuse that range unless
    // told it belongs to such a proxy.
    let text = include_str!("../../../examples/agents/openclaw.yaml");
    let project = |text: &str| {
        let doc = nemoclaw_sdk::config::Document::parse(text.as_bytes()).unwrap();
        nemoclaw_sdk::fabric_config::for_sandbox(&doc, doc.sandboxes().next().unwrap()).unwrap()
    };
    let config = project(text);
    assert_eq!(
        config["harness"]["settings"]["tools"]["web"]["fetch"]["ssrfPolicy"],
        json!({"allowRfc2544BenchmarkRange": true}),
        "{config}"
    );

    // An authored value stays, beside the harness's other tools settings.
    let authored = text.replace(
        "        kind: nvidia.fabric.openclaw\n",
        "        kind: nvidia.fabric.openclaw\n        settings:\n          tools:\n            toolSearch: false\n            web:\n              fetch:\n                ssrfPolicy:\n                  allowRfc2544BenchmarkRange: false\n",
    );
    assert_ne!(authored, text);
    let config = project(&authored);
    assert_eq!(
        config["harness"]["settings"]["tools"],
        json!({"toolSearch": false, "web": {"fetch": {"ssrfPolicy": {"allowRfc2544BenchmarkRange": false}}}}),
        "{config}"
    );

    // Hermes declares no such setting, and Fabric rejects undeclared settings.
    let hermes = project(include_str!("../../../examples/agents/fabric-hermes.yaml"));
    assert_eq!(hermes["harness"]["settings"], json!({}), "{hermes}");
}

#[test]
fn hermes_web_extraction_preserves_the_authored_openshell_proxy_range() {
    use nemoclaw_sdk::config::Document;

    let text = include_str!("../../../examples/agents/fabric-hermes.yaml");
    let default = Document::parse(text.as_bytes()).unwrap();
    let actual =
        nemoclaw_sdk::fabric_config::for_sandbox(&default, default.sandbox("assistant").unwrap())
            .unwrap();
    assert!(actual["harness"]["settings"].get("security").is_none());

    let mut input: serde_json::Value = serde_saphyr::from_str(text).unwrap();
    input["spec"]["sandboxes"]["assistant"]["harness"]["settings"] = json!({
        "security": {"fake_ip_ranges": ["198.18.0.0/15"]},
    });
    let doc = Document::parse(input.to_string().as_bytes()).unwrap();
    let actual =
        nemoclaw_sdk::fabric_config::for_sandbox(&doc, doc.sandbox("assistant").unwrap()).unwrap();
    assert_eq!(
        actual["harness"]["settings"]["security"]["fake_ip_ranges"],
        json!(["198.18.0.0/15"])
    );
}

#[test]
fn openclaw_receives_relay_settings_for_a_mounted_plugin() {
    use nemoclaw_sdk::config::Document;

    let mut input: serde_json::Value =
        serde_saphyr::from_str(include_str!("../../../examples/agents/openclaw.yaml")).unwrap();
    let plugin_path = "/sandbox/workspace/plugins/nemo-relay-openclaw";
    let harness = &mut input["spec"]["sandboxes"]["assistant"]["harness"];
    harness["settings"]["relay_plugin_path"] = json!(plugin_path);
    harness["telemetry"] = json!({"providers": {"relay": {}}});
    let doc = Document::parse(input.to_string().as_bytes()).unwrap();
    let actual =
        nemoclaw_sdk::fabric_config::for_sandbox(&doc, doc.sandbox("assistant").unwrap()).unwrap();
    assert_eq!(
        actual["harness"]["settings"]["relay_plugin_path"],
        plugin_path
    );
    assert_eq!(actual["telemetry"], json!({"providers": {"relay": {}}}));
}

#[test]
fn managed_messaging_settings_reach_both_fabric_adapters() {
    use nemoclaw_sdk::config::Document;

    for (text, settings) in [
        (
            include_str!("../../../examples/agents/fabric-hermes.yaml"),
            json!({
                "sdk": {"enabled": false},
                "platforms": {"telegram": {"enabled": true}},
                "telegram": {"allow_from": ["123456789"]},
            }),
        ),
        (
            include_str!("../../../examples/agents/openclaw.yaml"),
            json!({
                "channel_config": {"channels": {"telegram": {
                    "botToken": {"source": "env", "provider": "default", "id": "TELEGRAM_BOT_TOKEN"},
                    "dmPolicy": "allowlist",
                    "allowFrom": ["tg:123456789"],
                    "groupPolicy": "disabled",
                }}},
            }),
        ),
    ] {
        let mut input: serde_json::Value = serde_saphyr::from_str(text).unwrap();
        input["spec"]["sandboxes"]["assistant"]["harness"]["settings"] = settings.clone();
        let doc = Document::parse(input.to_string().as_bytes()).unwrap();
        let actual =
            nemoclaw_sdk::fabric_config::for_sandbox(&doc, doc.sandbox("assistant").unwrap())
                .unwrap();
        for (field, value) in settings.as_object().unwrap() {
            assert_eq!(&actual["harness"]["settings"][field], value);
        }
    }
}

#[test]
fn declared_model_extensions_get_the_provider_api_and_authored_fields() {
    // Pi declares `api`, `context_window`, and `max_tokens` as model extensions.
    let pi = nemoclaw_sdk::config::Document::parse(
        include_bytes!("../../../examples/agents/fabric-pi.yaml").as_slice(),
    )
    .unwrap();
    let model = &nemoclaw_sdk::fabric_config::for_sandbox(&pi, pi.sandbox("assistant").unwrap())
        .unwrap()["models"]["default"];
    assert_eq!(model["api"], "openai-completions", "{model}");
    assert_eq!(model["context_window"], 32768, "{model}");
    assert_eq!(model["max_tokens"], 4096, "{model}");

    // OpenClaw declares a model `api` too, so it calls each provider with
    // the API the provider declares: an anthropic provider gets the Messages
    // API, which carries the key in x-api-key where OpenShell places it.
    let text = include_str!("../../../examples/agents/openclaw.yaml");
    let openclaw = nemoclaw_sdk::config::Document::parse(text.as_bytes()).unwrap();
    let config =
        nemoclaw_sdk::fabric_config::for_sandbox(&openclaw, openclaw.sandbox("assistant").unwrap())
            .unwrap();
    assert_eq!(
        config["models"]["default"]["api"], "openai-responses",
        "{config}"
    );
    let anthropic = text.replace(
        "      provider: openai\n      api: openai-responses\n",
        "      provider: anthropic\n      api: anthropic-messages\n",
    );
    assert_ne!(anthropic, text);
    let anthropic = nemoclaw_sdk::config::Document::parse(anthropic.as_bytes()).unwrap();
    let config = nemoclaw_sdk::fabric_config::for_sandbox(
        &anthropic,
        anthropic.sandbox("assistant").unwrap(),
    )
    .unwrap();
    assert_eq!(
        config["models"]["default"]["api"], "anthropic-messages",
        "{config}"
    );

    // Extensions cannot replace a field the deployment sets.
    let reserved = text.replace(
        "                maxTokens: 8192\n",
        "                maxTokens: 8192\n                extensions:\n                  base_url: https://elsewhere.example.com/v1\n",
    );
    assert_ne!(reserved, text);
    let reserved = nemoclaw_sdk::config::Document::parse(reserved.as_bytes()).unwrap();
    assert!(
        nemoclaw_sdk::fabric_config::for_sandbox(&reserved, reserved.sandbox("assistant").unwrap())
            .is_err()
    );
}

#[test]
fn routes_set_the_harness_provider_and_sampling() {
    let text = include_str!("../../../examples/agents/openclaw.yaml");
    let plain = nemoclaw_sdk::config::Document::parse(text.as_bytes()).unwrap();
    let model =
        &nemoclaw_sdk::fabric_config::for_sandbox(&plain, plain.sandbox("assistant").unwrap())
            .unwrap()["models"]["default"];
    // Without them, the provider is the inference provider's API family and
    // no sampling is sent.
    assert_eq!(model["provider"], "openai", "{model}");
    assert!(model.get("temperature").is_none(), "{model}");
    assert!(model.get("top_p").is_none(), "{model}");

    let tuned = text.replace(
        "                maxTokens: 8192\n",
        "                maxTokens: 8192\n                harnessProvider: custom\n                temperature: 0.2\n                topP: 0.9\n",
    ).replace("example-reasoning-model", "example-reasoning-model:Q4_K_M");
    assert_ne!(tuned, text);
    let tuned = nemoclaw_sdk::config::Document::parse(tuned.as_bytes()).unwrap();
    let model =
        &nemoclaw_sdk::fabric_config::for_sandbox(&tuned, tuned.sandbox("assistant").unwrap())
            .unwrap()["models"]["default"];
    assert_eq!(model["provider"], "custom", "{model}");
    assert_eq!(model["model"], "example-reasoning-model:Q4_K_M", "{model}");
    assert_eq!(model["temperature"], 0.2, "{model}");
    assert_eq!(model["top_p"], 0.9, "{model}");
    assert_eq!(model["max_tokens"], 8192, "{model}");
}

/// A bundled adapter that accepts none of the tuning fields: Codex's descriptor
/// accepts only `models.base_url` among model fields and declares no model
/// extension. Pi's model extension declares `max_tokens`, which planning
/// accepts as a legacy extension field.
const NO_TUNING: &str = "nvidia.fabric.codex";

/// What planning reports as unsupported for the document's sandboxes: the
/// error that stops the queries from being built, or the reasons of every
/// unsupported check on the bundled catalog. Plan fails on either, before any
/// resource changes.
fn plan_rejections(input: &serde_json::Value) -> Vec<String> {
    use nemoclaw_sdk::{
        discovery::{DiscoveryQuery, plan_queries},
        fabric_capabilities::{Support, assess_fabric},
    };
    let document = nemoclaw_sdk::config::Document::parse(input.to_string().as_bytes()).unwrap();
    let queries = match plan_queries(&document) {
        Ok(queries) => queries,
        Err(error) => return vec![error.to_string()],
    };
    queries
        .into_iter()
        .filter_map(|query| match query {
            DiscoveryQuery::Fabric(request) => Some(request),
            _ => None,
        })
        .flat_map(|request| {
            assess_fabric(FabricCatalog::bundled_ref(), &request.requirements)
                .checks
                .into_iter()
                .filter(|check| check.status == Support::Unsupported)
                .map(|check| check.reason)
        })
        .collect()
}

/// The shipped example with its harness replaced.
fn example_with_harness(kind: &str) -> serde_json::Value {
    let mut input: serde_json::Value =
        serde_saphyr::from_str(include_str!("../../../examples/agents/openclaw.yaml")).unwrap();
    input["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!(kind);
    input
}

const ROUTE: &str = "spec.sandboxes[assistant].agent.inference.routes[primary]";

#[test]
fn planning_rejects_model_tuning_the_adapter_does_not_accept() {
    for (authored, value) in [
        ("maxTokens", json!(8192)),
        ("temperature", json!(0.2)),
        ("topP", json!(0.9)),
    ] {
        let mut input = example_with_harness(NO_TUNING);
        input["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"][0]["overrides"] =
            json!({"model":"test-model", authored:value});
        let rejections = plan_rejections(&input);
        assert!(
            rejections
                .iter()
                .any(|reason| reason.contains(&format!("{ROUTE}.overrides.{authored}"))),
            "{authored}: {rejections:?}"
        );
    }
}

#[test]
fn planning_rejects_extension_tuning_the_adapter_does_not_accept() {
    for (field, value) in [
        ("max_tokens", json!(8192)),
        ("temperature", json!(0.2)),
        ("top_p", json!(0.9)),
    ] {
        let mut input = example_with_harness(NO_TUNING);
        input["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"][0]["overrides"] =
            json!({"model":"test-model", "extensions": {field:value}});
        let rejections = plan_rejections(&input);
        assert!(
            rejections
                .iter()
                .any(|reason| reason.contains(&format!("{ROUTE}.overrides.extensions.{field}"))),
            "{field}: {rejections:?}"
        );
    }
}

#[test]
fn rejected_tuning_names_the_referenced_inference_definition() {
    for shared in [false, true] {
        let mut input = example_with_harness(NO_TUNING);
        let sandbox = &mut input["spec"]["sandboxes"]["assistant"];
        let mut inference = sandbox["agent"]
            .as_object_mut()
            .unwrap()
            .remove("inference")
            .unwrap();
        inference["routes"][0]["overrides"] = json!({"model":"test-model", "maxTokens":8192});
        sandbox["agent"]["inferenceRef"] = json!("shared");
        let expected = if shared {
            input["spec"]["inferences"]["shared"] = inference;
            "spec.inferences[shared].routes[primary].overrides.maxTokens"
        } else {
            sandbox["inferences"]["shared"] = inference;
            "spec.sandboxes[assistant].inferences[shared].routes[primary].overrides.maxTokens"
        };
        let rejections = plan_rejections(&input);
        assert!(
            rejections.iter().any(|reason| reason.contains(expected)),
            "{rejections:?}"
        );
    }
}

/// Codex's descriptor accepts neither `tools.enabled` nor `tools.blocked`.
#[test]
fn planning_rejects_tool_settings_the_adapter_does_not_accept() {
    let mut input = example_with_harness(NO_TUNING);
    input["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"][0]["overrides"] =
        json!({"model":"test-model"});
    input["spec"]["sandboxes"]["assistant"]["agent"]["tools"] = json!({"enabled": ["bash"]});
    let rejections = plan_rejections(&input);
    assert!(
        rejections
            .iter()
            .any(|reason| reason.contains("spec.sandboxes[assistant].agent.tools.enabled")),
        "{rejections:?}"
    );
}

/// OpenClaw declares no `api` interface.
#[test]
fn planning_names_the_authored_interface_setting_the_adapter_does_not_declare() {
    let mut input = example_with_harness("nvidia.fabric.openclaw");
    input["spec"]["sandboxes"]["assistant"]["harness"]["settings"] =
        json!({"interfaces": {"api": {"port": 8642}}});
    let rejections = plan_rejections(&input);
    assert!(
        rejections
            .iter()
            .any(|reason| reason
                .contains("spec.sandboxes[assistant].harness.settings.interfaces.api")),
        "{rejections:?}"
    );
}

#[test]
fn a_configuration_the_adapter_accepts_plans() {
    let mut input = example_with_harness("nvidia.fabric.openclaw");
    input["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"][0]["overrides"] =
        json!({"model":"test-model", "maxTokens":8192, "temperature":0.2});
    input["spec"]["sandboxes"]["assistant"]["agent"]["tools"] = json!({"enabled": ["read"]});
    input["spec"]["sandboxes"]["assistant"]["harness"]["settings"] =
        json!({"interfaces": {"dashboard": {"enabled": true, "port": 18789}}});
    assert_eq!(plan_rejections(&input), Vec::<String>::new());
}

#[test]
fn null_sampling_extensions_remain_unset_for_adapter_acceptance() {
    let mut input: serde_json::Value =
        serde_saphyr::from_str(include_str!("../../../examples/agents/openclaw.yaml")).unwrap();
    input["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!(NO_TUNING);
    input["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"][0]["overrides"] = json!({"model":"test-model", "extensions": {"max_tokens":null,"temperature":null,"top_p":null}});
    let document = nemoclaw_sdk::config::Document::parse(input.to_string().as_bytes()).unwrap();
    let config =
        nemoclaw_sdk::fabric_config::for_sandbox(&document, document.sandbox("assistant").unwrap())
            .expect("Fabric treats null optional sampling fields as unset");
    for field in ["max_tokens", "temperature", "top_p"] {
        assert!(config["models"]["primary"][field].is_null());
    }
}

/// Fabric refuses an invalid value before it checks the adapter; planning still
/// names the field the user wrote.
#[test]
fn planning_names_the_authored_field_of_an_invalid_model_value() {
    let mut input = example_with_harness("nvidia.fabric.openclaw");
    input["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"][0]["overrides"] =
        json!({"model":"test-model", "topP": 1.5});
    let rejections = plan_rejections(&input);
    assert!(
        rejections
            .iter()
            .any(|reason| reason.starts_with(&format!("{ROUTE}.overrides.topP:"))),
        "{rejections:?}"
    );
}

/// The NOOA example's sandbox, edited by `edit`, assessed against `catalog`:
/// each check's status and reason.
fn assess_nooa_example(
    catalog: &FabricCatalog,
    edit: impl FnOnce(&mut serde_json::Value),
) -> nemoclaw_sdk::fabric_capabilities::CompatibilityReport {
    use nemoclaw_sdk::config::Document;
    use nemoclaw_sdk::fabric_capabilities::{assess_fabric, requirements_for_sandbox};
    let mut input: serde_json::Value =
        serde_saphyr::from_str(include_str!("../../../examples/agents/fabric-nooa.yaml")).unwrap();
    edit(&mut input["spec"]["sandboxes"]["assistant"]);
    let doc = Document::parse(input.to_string().as_bytes()).unwrap();
    let requirements = requirements_for_sandbox(&doc, doc.sandbox("assistant").unwrap()).unwrap();
    assess_fabric(catalog, &requirements)
}

fn unsupported_reasons(
    report: &nemoclaw_sdk::fabric_capabilities::CompatibilityReport,
) -> Vec<&str> {
    use nemoclaw_sdk::fabric_capabilities::Support;
    report
        .checks
        .iter()
        .filter(|check| check.status == Support::Unsupported)
        .map(|check| check.reason.as_str())
        .collect()
}

/// A sandbox with a workflow is checked like any other: NOOA's adapter takes
/// no `max_tokens`, so a route's `maxTokens` fails the plan, naming the route.
#[test]
fn planning_rejects_a_field_a_workflow_sandboxs_adapter_refuses() {
    use nemoclaw_sdk::fabric_capabilities::Support;
    let catalog = FabricCatalog::bundled();
    let unchanged = assess_nooa_example(&catalog, |_| {});
    assert_eq!(
        unchanged.status,
        Support::Supported,
        "{:?}",
        unchanged.checks
    );
    let report = assess_nooa_example(&catalog, |sandbox| {
        sandbox["agent"]["inference"]["routes"][0]["overrides"]["maxTokens"] = 64.into();
    });
    let reasons = unsupported_reasons(&report);
    assert!(
        reasons.iter().any(|reason| reason.starts_with(
            "spec.sandboxes[assistant].agent.inference.routes[primary].overrides.maxTokens:"
        )),
        "{reasons:?}"
    );
}

/// A workflow target the image doesn't register can't run, so the plan fails
/// on the field that selects it.
#[test]
fn planning_rejects_a_workflow_target_the_image_does_not_register() {
    let report = assess_nooa_example(&FabricCatalog::bundled(), |sandbox| {
        sandbox["agent"]["workflow"]["target_id"] = "nvidia.nooa.unregistered".into();
    });
    let reasons = unsupported_reasons(&report);
    assert!(
        reasons
            .iter()
            .any(|reason| reason.starts_with("spec.sandboxes[assistant].agent.workflow.target_id:")),
        "{reasons:?}"
    );
}

/// An image whose catalog records no workflow targets may predate them, so
/// its workflow is left to Fabric when the agent starts instead of failing.
#[test]
fn a_catalog_without_workflow_targets_leaves_the_workflow_unverified() {
    use nemoclaw_sdk::fabric_capabilities::Support;
    let mut catalog = FabricCatalog::bundled();
    catalog.targets.clear();
    let report = assess_nooa_example(&catalog, |_| {});
    assert_eq!(report.status, Support::Unknown, "{:?}", report.checks);
    assert!(
        report
            .checks
            .iter()
            .any(|check| check.status == Support::Unknown
                && check
                    .reason
                    .starts_with("spec.sandboxes[assistant].agent.workflow.target_id:")),
        "{:?}",
        report.checks
    );
}

/// Whether a registered target suits the selected adapter is Fabric's rule:
/// NOOA's target on the bench adapter fails the plan on the target.
#[test]
fn fabric_rejects_a_registered_target_of_another_adapter() {
    let report = assess_nooa_example(&FabricCatalog::bundled(), |sandbox| {
        sandbox["harness"]["kind"] = "nvidia.fabric.nooa.bench-agent".into();
    });
    let reasons = unsupported_reasons(&report);
    assert!(
        reasons
            .iter()
            .any(|reason| reason.starts_with("spec.sandboxes[assistant].agent.workflow.target_id:")),
        "{:?}",
        report.checks
    );
}
