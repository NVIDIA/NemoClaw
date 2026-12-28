// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use nemoclaw_sdk::config::Document;
use serde_json::{Value, json};

#[test]
fn anthropic_with_claude_should_work() {
    let desired = DesiredState::from_yaml(include_bytes!(
        "../../../examples/agents/fabric-claude.yaml"
    ))
    .provider_endpoint("https://api.anthropic.com/v1")
    .provider_credential("ANTHROPIC_API_KEY");
    let document = Document::parse(desired.yaml().as_bytes()).unwrap();
    let desired = normalized(&document);
    assert_eq!(
        desired["spec"]["inferenceProviders"]["local"]["provider"],
        "anthropic"
    );
    assert_eq!(
        desired["spec"]["inferenceProviders"]["local"]["endpoint"],
        "https://api.anthropic.com/v1"
    );
    assert_eq!(
        desired["spec"]["sandboxes"]["assistant"]["harness"]["kind"],
        "nvidia.fabric.claude"
    );
    assert_eq!(document.credential_names(), ["ANTHROPIC_API_KEY"]);
}

#[test]
fn anthropic_compatible_endpoint_should_work() {
    let desired = DesiredState::from_yaml(include_bytes!(
        "../../../examples/agents/fabric-claude.yaml"
    ))
    .provider_endpoint("https://anthropic.example.com/v1")
    .provider_credential("COMPATIBLE_ANTHROPIC_API_KEY");
    let document = Document::parse(desired.yaml().as_bytes()).unwrap();
    let desired = normalized(&document);
    assert_eq!(
        desired["spec"]["inferenceProviders"]["local"]["provider"],
        "anthropic"
    );
    assert_eq!(
        desired["spec"]["inferenceProviders"]["local"]["endpoint"],
        "https://anthropic.example.com/v1"
    );
    assert_eq!(
        document.credential_names(),
        ["COMPATIBLE_ANTHROPIC_API_KEY"]
    );
}

#[test]
fn openai_compatible_endpoint_with_tuning_should_work() {
    let desired = DesiredState::from_yaml(include_bytes!("../../../examples/agents/openclaw.yaml"))
        .provider_credential("COMPATIBLE_API_KEY");
    let document = Document::parse(desired.yaml().as_bytes()).unwrap();
    let desired = normalized(&document);
    let overrides =
        &desired["spec"]["sandboxes"]["assistant"]["agent"]["inference"]["routes"][0]["overrides"];
    assert_eq!(
        desired["spec"]["inferenceProviders"]["local"]["api"],
        "openai-responses"
    );
    assert_eq!(
        desired["spec"]["inferenceProviders"]["local"]["endpoint"],
        "https://inference.example.com/v1"
    );
    assert_eq!(document.credential_names(), ["COMPATIBLE_API_KEY"]);
    assert_eq!(overrides["maxTokens"], 8192);
}

#[test]
fn openai_endpoint_should_work() {
    let desired = DesiredState::from_yaml(include_bytes!("../../../examples/agents/openclaw.yaml"))
        .provider_endpoint("https://api.openai.com/v1")
        .provider_credential("OPENAI_API_KEY");
    let document = Document::parse(desired.yaml().as_bytes()).unwrap();
    let desired = normalized(&document);
    assert_eq!(
        desired["spec"]["inferenceProviders"]["local"]["endpoint"],
        "https://api.openai.com/v1"
    );
    assert_eq!(document.credential_names(), ["OPENAI_API_KEY"]);
}

#[test]
fn openrouter_endpoint_should_work() {
    let desired = DesiredState::from_yaml(include_bytes!("../../../examples/agents/openclaw.yaml"))
        .provider_endpoint("https://openrouter.ai/api/v1")
        .provider_credential("OPENROUTER_API_KEY");
    let document = Document::parse(desired.yaml().as_bytes()).unwrap();
    let desired = normalized(&document);
    assert_eq!(
        desired["spec"]["inferenceProviders"]["local"]["endpoint"],
        "https://openrouter.ai/api/v1"
    );
    assert_eq!(document.credential_names(), ["OPENROUTER_API_KEY"]);
}

#[test]
fn deep_agents_should_work() {
    let yaml = include_bytes!("../../../examples/agents/fabric.yaml");
    let document = Document::parse(yaml.as_slice()).unwrap();
    let desired = normalized(&document);
    assert_eq!(
        desired["spec"]["sandboxes"]["assistant"]["harness"]["kind"],
        "nvidia.fabric.langchain.deepagents"
    );
}

#[test]
fn multiple_openclaw_sandboxes_with_policy_tools_and_observability_should_work() {
    let yaml = include_bytes!(
        "../../../examples/platforms/docker/vllm/remote/amd64/full-featured-openclaw.yaml"
    );
    let document = Document::parse(yaml.as_slice()).unwrap();
    let desired = normalized(&document);
    let sandboxes = desired["spec"]["sandboxes"].as_object().unwrap();
    assert_eq!(sandboxes.len(), 3);
    assert_eq!(sandboxes["researcher"]["agent"]["name"], "researcher");
    assert_eq!(sandboxes["writer"]["agent"]["name"], "writer");
    assert_eq!(sandboxes["reader"]["agent"]["name"], "reader");
    assert_eq!(
        sandboxes["reader"]["agent"]["tools"]["enabled"],
        json!(["read"])
    );
    assert_eq!(
        desired["spec"]["harnesses"]["assistant"]["runtime"]["timeout_seconds"],
        900
    );
}

#[test]
fn pi_should_work() {
    let yaml = include_bytes!("../../../examples/agents/fabric-pi.yaml");
    let document = Document::parse(yaml.as_slice()).unwrap();
    let desired = normalized(&document);
    assert_eq!(
        desired["spec"]["sandboxes"]["assistant"]["harness"]["kind"],
        "nvidia.fabric.pi"
    );
}

#[test]
fn managed_ollama_should_work() {
    let yaml =
        include_bytes!("../../../examples/platforms/docker/ollama/dgx-spark/managed-ollama.yaml");
    let document = Document::parse(yaml.as_slice()).unwrap();
    let desired = normalized(&document);
    let service = desired["spec"]["inferenceProviders"]["local"]["serviceRef"]
        .as_str()
        .unwrap();
    assert_eq!(desired["spec"]["services"][service]["kind"], "ollama");
}

#[test]
fn managed_vllm_should_work() {
    let yaml =
        include_bytes!("../../../examples/platforms/podman/vllm/remote/amd64/nemotron-amd64.yaml");
    let document = Document::parse(yaml.as_slice()).unwrap();
    let desired = normalized(&document);
    let service = desired["spec"]["inferenceProviders"]["nemotron"]["serviceRef"]
        .as_str()
        .unwrap();
    assert_eq!(desired["spec"]["services"][service]["kind"], "vllm");
    assert_eq!(
        desired["spec"]["services"][service]["hardware"]["minComputeCapability"],
        90
    );
}

#[test]
fn external_ollama_proxy_should_work() {
    let desired = DesiredState::from_yaml(include_bytes!(
        "../../../examples/platforms/docker/ollama/dgx-spark/managed-ollama.yaml"
    ))
    .external_ollama_proxy();
    let document = Document::parse(desired.yaml().as_bytes()).unwrap();
    let desired = normalized(&document);
    let service = desired["spec"]["inferenceProviders"]["local"]["serviceRef"]
        .as_str()
        .unwrap();
    assert_eq!(
        desired["spec"]["services"][service]["upstream"]["endpoint"],
        "http://127.0.0.1:11434/v1"
    );
    assert_eq!(
        desired["spec"]["services"][service]["endpoint"],
        "http://172.20.0.1:11435/v1"
    );
}

#[test]
fn managed_podman_with_an_explicit_gateway_port_should_work() {
    let desired = DesiredState::from_yaml(include_bytes!(
        "../../../examples/platforms/podman/managed-podman.yaml"
    ))
    .gateway_port(17891);
    let document = Document::parse(desired.yaml().as_bytes()).unwrap();
    let desired = normalized(&document);
    assert_eq!(desired["spec"]["gateway"]["management"], "managed");
    assert_eq!(
        desired["spec"]["gateway"]["target"]["podman"]["engine"],
        "unix:///run/user/1000/podman/podman.sock"
    );
    assert_eq!(
        desired["spec"]["gateway"]["target"]["podman"]["port"],
        17891
    );
    assert_eq!(
        document.spec.gateway.endpoint().as_deref(),
        Some("http://127.0.0.1:17891")
    );
}

#[test]
fn openclaw_should_work() {
    let yaml = include_bytes!("../../../examples/agents/openclaw.yaml");
    let document = Document::parse(yaml.as_slice()).unwrap();
    let desired = normalized(&document);
    assert_eq!(
        desired["spec"]["sandboxes"]["assistant"]["harness"]["kind"],
        "nvidia.fabric.openclaw"
    );
}

#[test]
fn brave_web_search_should_work() {
    let yaml = include_bytes!("../../../examples/features/web-search.yaml");
    let document = Document::parse(yaml.as_slice()).unwrap();
    let desired = normalized(&document);
    let search = &desired["spec"]["integrations"]["search"];
    assert_eq!(search["kind"], "api");
    assert_eq!(search["endpoints"], json!(["https://api.search.brave.com"]));
    assert_eq!(
        search["rules"],
        json!([{"allow": {"method": "GET", "path": "/res/v1/web/search"}}])
    );
    assert_eq!(
        desired["spec"]["integrations"]["search"]["credential"]["env"],
        "BRAVE_API_KEY"
    );
    assert_eq!(document.credential_names(), ["BRAVE_API_KEY"]);
}

#[test]
fn invalid_sandbox_names_are_rejected() {
    let desired = DesiredState::openclaw().sandbox_name("Not A DNS Label");
    let result = Document::parse(desired.yaml().as_bytes());
    assert!(
        result.is_err(),
        "sandbox names must remain valid DNS labels"
    );
}

#[test]
fn image_input_modalities_are_not_supported_yet() {
    let desired = DesiredState::openclaw().inference_inputs(&["text", "image"]);
    let result = Document::parse(desired.yaml().as_bytes());
    assert!(
        result.is_err(),
        "configuration must reject unsupported model input modalities"
    );
}

#[test]
fn gemini_is_not_supported_yet() {
    let desired = DesiredState::openclaw().provider_kind("google", "gemini-generate");
    let result = Document::parse(desired.yaml().as_bytes());
    assert!(
        result.is_err(),
        "configuration must reject unsupported Gemini providers"
    );
}

#[test]
fn llama_cpp_accepts_a_pinned_gguf_and_rejects_a_mutable_revision() {
    let text = include_bytes!("../../nemoclaw-e2e/cases/docker-openclaw-llama-cpp.yaml");
    let document = Document::parse(text.as_slice()).expect("managed llama.cpp configuration");
    let desired = normalized(&document);
    assert_eq!(desired["spec"]["services"]["qwen"]["kind"], "llamaCpp");
    let mut bad = desired;
    bad["spec"]["services"]["qwen"]["model"]["revision"] = json!("main");
    assert!(Document::parse(serde_json::to_vec(&bad).unwrap().as_slice()).is_err());
}

#[test]
fn nim_accepts_an_operator_file_reference_without_loading_the_credential() {
    let document = Document::parse(
        include_bytes!("../../nemoclaw-e2e/cases/docker-openclaw-nim.yaml").as_slice(),
    )
    .expect("native NIM configuration with a Docker-host credential file reference");
    let desired = normalized(&document);
    assert_eq!(
        desired["spec"]["services"]["local-nim"]["ngcCredential"]["file"],
        "/etc/nemoclaw/secrets/ngc-key-v1"
    );
    assert_eq!(
        Document::parse(document.yaml().unwrap().as_bytes()).unwrap(),
        document
    );
}

#[test]
fn nim_preserves_native_chat_template_arguments_and_rejects_a_nonobject() {
    let mut input: Value = serde_saphyr::from_slice(include_bytes!(
        "../../nemoclaw-e2e/cases/docker-openclaw-nim.yaml"
    ))
    .unwrap();
    let arguments = json!({"tools_in_user_message": false});
    input["spec"]["services"]["local-nim"]["model"]["chatTemplateKwargs"] = arguments.clone();
    let document = Document::parse(serde_json::to_vec(&input).unwrap().as_slice()).unwrap();
    assert_eq!(
        normalized(&document)["spec"]["services"]["local-nim"]["model"]["chatTemplateKwargs"],
        arguments
    );
    input["spec"]["services"]["local-nim"]["model"]["chatTemplateKwargs"] = false.into();
    assert!(Document::parse(serde_json::to_vec(&input).unwrap().as_slice()).is_err());
}

#[test]
fn nim_rejects_literal_credentials_unsupported_engines_and_shared_backend_networks() {
    let document = Document::parse(
        include_bytes!("../../nemoclaw-e2e/cases/docker-openclaw-nim.yaml").as_slice(),
    )
    .unwrap();
    let desired = normalized(&document);
    for (field, value) in [
        ("ngcCredential", json!({"value":"a-literal-key"})),
        ("ngcCredential", json!({"file":"relative/key"})),
        ("backend", json!("tensorrt")),
        ("backendNetworkCIDR", json!("172.30.121.0/24")),
        ("backendNetworkCIDR", json!("172.30.122.1/24")),
    ] {
        let mut bad = desired.clone();
        bad["spec"]["services"]["local-nim"][field] = value;
        assert!(
            Document::parse(bad.to_string().as_bytes()).is_err(),
            "must reject invalid NIM {field}"
        );
    }
    let mut collision = desired;
    let mut second = collision["spec"]["services"]["local-nim"].clone();
    second["serving"]["port"] = json!(18890);
    collision["spec"]["services"]["another-nim"] = second;
    assert!(
        Document::parse(collision.to_string().as_bytes()).is_err(),
        "two NIM models cannot share a private backend bridge"
    );
}

#[test]
fn nim_rejects_a_backend_subnet_that_contains_its_publication_host() {
    let mut desired = normalized(
        &Document::parse(
            include_bytes!("../../nemoclaw-e2e/cases/docker-openclaw-nim.yaml").as_slice(),
        )
        .unwrap(),
    );
    let service = &mut desired["spec"]["services"]["local-nim"];
    service["placement"] =
        json!({"engine":"ssh://operator@gpu-box", "networkCIDR":"172.30.123.0/24"});
    service["publication"] =
        json!({"endpoint":"http://10.0.0.8:18888/v1", "bindAddress":"10.0.0.8"});
    service["backendNetworkCIDR"] = json!("10.0.0.0/24");
    assert!(
        Document::parse(desired.to_string().as_bytes()).is_err(),
        "backend subnet must not overlap the published host address"
    );
}

#[test]
fn model_routing_is_not_supported_yet() {
    let desired = DesiredState::openclaw().model_router();
    let result = Document::parse(desired.yaml().as_bytes());
    assert!(
        result.is_err(),
        "configuration must reject unsupported model-routing intent"
    );
}

#[test]
fn sandbox_resource_sizing_is_not_supported_yet() {
    let desired = DesiredState::openclaw().sandbox_resources();
    let result = Document::parse(desired.yaml().as_bytes());
    assert!(
        result.is_err(),
        "configuration must reject unsupported sandbox resource sizing"
    );
}

#[test]
fn serving_profile_provenance_is_not_supported_yet() {
    let desired = DesiredState::openclaw().serving_profile();
    let result = Document::parse(desired.yaml().as_bytes());
    assert!(
        result.is_err(),
        "configuration must reject unsupported serving-profile provenance"
    );
}

#[test]
fn host_mounts_are_not_supported_yet() {
    let desired = DesiredState::openclaw().host_mount();
    let result = Document::parse(desired.yaml().as_bytes());
    assert!(
        result.is_err(),
        "configuration must reject unsupported read-only host mounts"
    );
}

#[test]
fn hermes_provider_tools_are_not_supported_yet() {
    let desired = DesiredState::openclaw().hermes_provider_tools();
    let result = Document::parse(desired.yaml().as_bytes());
    assert!(
        result.is_err(),
        "configuration must reject unsupported Hermes provider tools"
    );
}

#[test]
fn trusted_private_hosts_are_not_supported_yet() {
    let desired = DesiredState::openclaw().trusted_private_hosts();
    let result = Document::parse(desired.yaml().as_bytes());
    assert!(
        result.is_err(),
        "configuration must reject unsupported trusted private hosts"
    );
}

#[test]
fn tavily_search_preserves_its_rules_and_credential_reference() {
    // The agent guide's Tavily definition in place of the example's Brave one.
    let desired =
        DesiredState::from_yaml(include_bytes!("../../../examples/features/web-search.yaml"))
            .tavily_search();
    let document = Document::parse(desired.yaml().as_bytes()).expect("Tavily intent must parse");
    assert_eq!(document.credential_names(), ["TAVILY_API_KEY"]);
    let normalized = serde_json::to_value(&document).unwrap();
    let search = &normalized["spec"]["integrations"]["search"];
    assert_eq!(search["endpoints"], json!(["https://api.tavily.com"]));
    assert_eq!(
        search["rules"],
        json!([
            {"allow": {"method": "POST", "path": "/search"}},
            {"allow": {"method": "POST", "path": "/extract"}}
        ])
    );
    assert_eq!(
        Document::parse(document.yaml().unwrap().as_bytes()).unwrap(),
        document
    );
}

#[test]
fn messaging_channels_are_not_supported_yet() {
    let desired = DesiredState::openclaw().messaging_channel();
    let result = Document::parse(desired.yaml().as_bytes());
    assert!(
        result.is_err(),
        "configuration must reject unsupported messaging channels"
    );
}

fn normalized(document: &Document) -> Value {
    serde_json::to_value(document).unwrap()
}

struct DesiredState {
    value: Value,
}

impl DesiredState {
    fn openclaw() -> Self {
        Self::from_yaml(include_bytes!(
            "../../../examples/agents/fabric-openclaw.yaml"
        ))
    }

    fn from_yaml(yaml: &[u8]) -> Self {
        Self {
            value: serde_saphyr::from_slice(yaml).unwrap(),
        }
    }

    /// The document's sole sandbox definition.
    fn sandbox(&mut self) -> &mut Value {
        let sandboxes = self.value["spec"]["sandboxes"].as_object_mut().unwrap();
        assert_eq!(sandboxes.len(), 1);
        sandboxes.values_mut().next().unwrap()
    }

    /// The document's sole deployment-level provider definition.
    fn provider(&mut self) -> &mut Value {
        let providers = self.value["spec"]["inferenceProviders"]
            .as_object_mut()
            .unwrap();
        assert_eq!(providers.len(), 1);
        providers.values_mut().next().unwrap()
    }

    fn provider_endpoint(mut self, endpoint: &str) -> Self {
        self.provider()["endpoint"] = json!(endpoint);
        self
    }

    fn provider_credential(mut self, environment_variable: &str) -> Self {
        self.provider()["credential"] = json!({"env": environment_variable});
        self
    }

    fn provider_kind(mut self, provider: &str, api: &str) -> Self {
        self.provider()["provider"] = json!(provider);
        self.provider()["api"] = json!(api);
        self
    }

    fn inference_inputs(mut self, inputs: &[&str]) -> Self {
        self.sandbox()["agent"]["inference"]["routes"][0]["overrides"]["input"] = json!(inputs);
        self
    }

    fn sandbox_name(mut self, name: &str) -> Self {
        let sandbox = self.sandbox().take();
        self.value["spec"]["sandboxes"] = json!({name: sandbox});
        self
    }

    fn model_router(mut self) -> Self {
        self.value["spec"]["modelRouter"] =
            json!({"profile": "balanced", "routes": ["hosted", "local"]});
        self
    }

    fn sandbox_resources(mut self) -> Self {
        self.sandbox()["resources"] = json!({"cpu": "4", "memory": "16Gi"});
        self
    }

    fn serving_profile(mut self) -> Self {
        self.value["spec"]["servingProfile"] =
            json!({"id": "vllm.dgx-spark.example", "catalogDigest": "sha256:proposal"});
        self
    }

    /// The settings of the gateway's target, whichever it is.
    fn target(&mut self) -> &mut Value {
        let target = &mut self.value["spec"]["gateway"]["target"];
        let key = target.as_object().unwrap().keys().next().unwrap().clone();
        &mut target[key]
    }

    fn host_mount(mut self) -> Self {
        self.target()["hostMounts"] = json!([{
            "source": "/home/user/project",
            "target": "/sandbox/project",
            "readOnly": true
        }]);
        self
    }

    fn hermes_provider_tools(mut self) -> Self {
        self.sandbox()["harness"]["providerAuthentication"] = json!({"method": "oauth"});
        self.sandbox()["harness"]["toolGateways"] = json!(["nous-web"]);
        self.sandbox()["credentialPlaceholderExtensions"] = json!(["TELEGRAM_BOT_TOKEN_AGENT_A"]);
        self
    }

    fn trusted_private_hosts(mut self) -> Self {
        self.sandbox()["network"]["trustedPrivateHosts"] =
            json!(["10.10.0.12", "inference.corp.example"]);
        self
    }

    fn tavily_search(mut self) -> Self {
        self.value["spec"]["integrations"]["search"] = json!({
            "kind": "api",
            "endpoints": ["https://api.tavily.com"],
            "credential": {"env": "TAVILY_API_KEY"},
            "sandboxEnv": "TAVILY_API_KEY",
            "rules": [
                {"allow": {"method": "POST", "path": "/search"}},
                {"allow": {"method": "POST", "path": "/extract"}}
            ]
        });
        self
    }

    fn messaging_channel(mut self) -> Self {
        self.sandbox()["channels"] =
            json!([{"kind": "slack", "credential": {"env": "SLACK_BOT_TOKEN"}}]);
        self
    }

    fn external_ollama_proxy(mut self) -> Self {
        let service = &mut self.value["spec"]["services"]["ollama-server"];
        let model = service["model"]["name"].clone();
        *service = json!({
            "kind": "ollamaProxy",
            "image": format!("nc-ollama-proxy@sha256:{}", "a".repeat(64)),
            "endpoint": "http://172.20.0.1:11435/v1",
            "upstream": {
                "endpoint": "http://127.0.0.1:11434/v1",
                "model": {"name": model, "digest": "a".repeat(64)},
            }
        });
        self
    }

    fn gateway_port(mut self, port: u16) -> Self {
        self.target()["port"] = json!(port);
        self
    }

    fn yaml(&self) -> String {
        serde_saphyr::to_string(&self.value).unwrap()
    }
}
