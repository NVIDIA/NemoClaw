// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use nemoclaw_e2e::image_runtime::targets;
use nemoclaw_e2e::openshell::Fixture;
use nemoclaw_sdk::{ObservationError, backend::Backend, compile::Generations, config::Document};
use openshell_provider::{OpenShell, Secrets};
use std::sync::Arc;
struct Key(&'static str);
impl Secrets for Key {
    fn resolve(&self, name: &str) -> Result<String, ObservationError> {
        assert_eq!(name, "SEARCH_KEY");
        Ok(self.0.into())
    }
}
#[tokio::test]
async fn search_preserves_credentials_on_unchanged_ensure_and_removes_owned_registrations() {
    let brave = serde_json::json!({
        "kind": "api", "endpoints": ["https://api.search.brave.com"],
        "credential": {"env": "SEARCH_KEY"}, "sandboxEnv": "BRAVE_API_KEY",
        "authStyle": "header", "headerName": "X-Subscription-Token",
        "rules": [{"allow": {"method": "GET", "path": "/res/v1/web/search"}}]
    });
    let tavily = serde_json::json!({
        "kind": "api", "endpoints": ["https://api.tavily.com"],
        "credential": {"env": "SEARCH_KEY"}, "sandboxEnv": "TAVILY_API_KEY",
        "rules": [
            {"allow": {"method": "POST", "path": "/search"}},
            {"allow": {"method": "POST", "path": "/extract"}}
        ]
    });
    for (search, credential_env) in [(brave, "BRAVE_API_KEY"), (tavily, "TAVILY_API_KEY")] {
        search_credential_lifecycle(search, credential_env).await;
    }
}

/// The profile and registration the `openshell_api` resource a search API
/// compiles to owns, with its REST policy, exercised through the OpenShell
/// client directly.
async fn search_credential_lifecycle(search: serde_json::Value, credential_env: &str) {
    let fixture = Fixture::start().await;
    let mut doc = Document::parse(
        include_str!("../../../../examples/agents/fabric-openclaw.yaml").as_bytes(),
    )
    .unwrap();
    nemoclaw_e2e::point_gateway_at(&mut doc, &fixture.endpoint);
    doc.spec.integrations =
        serde_json::from_value(serde_json::json!({ "search": search })).unwrap();
    doc.spec
        .sandboxes
        .get_mut("assistant")
        .unwrap()
        .agent
        .integration_refs = vec!["search".into()];
    let client = OpenShell::connect(
        &doc.spec.gateway.connection(),
        Arc::new(Key("owned-search-key")),
    )
    .unwrap();
    let generations: Generations = ["workspace", "provider", "sandbox"]
        .map(|k| (k.into(), "a".repeat(32)))
        .into();
    let targets = targets(&doc, &generations).unwrap();
    assert!(
        client
            .ensure("workspace", &targets[0].values)
            .await
            .error()
            .is_none()
    );
    let search = &targets.iter().find(|t| t.kind == "api").unwrap().values;
    let (profile, target) = nemoclaw_openshell::pairs::api_rows(search);
    let profile = &profile;
    fixture.state.lock().unwrap().lose_create = true;
    // The import is sent again with its request ID, and the gateway answers
    // with the profile the first attempt imported.
    let recovered = client.ensure("provider_profile", profile).await;
    assert!(recovered.error().is_none(), "{:?}", recovered.error());
    assert_eq!(fixture.state.lock().unwrap().replays, 1);
    let profile = recovered.into_parts().0.unwrap();
    let target = &target;
    let result = client.ensure("provider", target).await;
    assert!(result.error().is_none(), "{:?}", result.error());
    let provider = result.into_parts().0.unwrap();
    assert!(
        !serde_json::to_string(&provider)
            .unwrap()
            .contains("owned-search-key")
    );
    let key = format!("{}/{}", doc.workspace(), provider["name"]);
    {
        let state = fixture.state.lock().unwrap();
        let stored = &state.providers[&key];
        assert_eq!(stored.credentials[credential_env], "owned-search-key");
        assert_eq!(
            stored.config[nemoclaw_openshell::api::ENDPOINTS_CONFIG],
            search["endpoints_json"]
        );
        assert_eq!(stored.profile_workspace, doc.workspace());
    }
    let effects = fixture.state.lock().unwrap().effects;
    let changed_key_client = OpenShell::connect(
        &doc.spec.gateway.connection(),
        Arc::new(Key("changed-search-key")),
    )
    .unwrap();
    let unchanged = changed_key_client.ensure("provider", target).await;
    assert!(unchanged.error().is_none(), "{:?}", unchanged.error());
    assert_eq!(unchanged.into_parts().0.unwrap()["id"], provider["id"]);
    {
        let state = fixture.state.lock().unwrap();
        assert_eq!(state.effects, effects);
        assert_eq!(
            state.providers[&key].credentials[credential_env],
            "owned-search-key"
        );
    }
    let key = format!("{}/{}", doc.workspace(), profile["name"]);
    let original = fixture.state.lock().unwrap().profiles[&key].clone();
    fixture
        .state
        .lock()
        .unwrap()
        .profiles
        .get_mut(&key)
        .unwrap()
        .credentials[0]
        .header_name = "X-Unexpected-Token".into();
    assert!(
        client
            .read("provider_profile", &profile, false)
            .await
            .is_err()
    );
    assert!(
        client
            .remove("provider_profile", &profile, true)
            .await
            .is_err()
    );
    fixture.state.lock().unwrap().profiles.insert(key, original);
    client.remove("provider", &provider, true).await.unwrap();
    fixture.state.lock().unwrap().lose_delete = true;
    assert!(
        client
            .remove("provider_profile", &profile, true)
            .await
            .is_err()
    );
    client
        .remove("provider_profile", &profile, true)
        .await
        .unwrap();
    assert!(fixture.state.lock().unwrap().profiles.is_empty());
    assert!(fixture.state.lock().unwrap().providers.is_empty());
}

#[tokio::test]
async fn separate_search_credentials_reach_only_their_selected_sandbox_attachments() {
    struct Keys;
    impl Secrets for Keys {
        fn resolve(&self, reference: &str) -> Result<String, ObservationError> {
            match reference {
                "SEARCH_A" | "SEARCH_B" => Ok(format!("fixture-{reference}")),
                _ => Err(ObservationError::Authentication),
            }
        }
    }
    let fixture = Fixture::start().await;
    let mut doc = Document::parse(
        include_str!("../../../../examples/agents/fabric-openclaw.yaml").as_bytes(),
    )
    .unwrap();
    nemoclaw_e2e::point_gateway_at(&mut doc, &fixture.endpoint);
    let other = doc.spec.sandboxes["assistant"].clone();
    doc.spec.sandboxes.insert("other".into(), other);
    // An `api` registration is named for its definition, so each sandbox's
    // own key takes a definition of its own name.
    for (sandbox, (name, reference)) in doc
        .spec
        .sandboxes
        .values_mut()
        .zip([("search-a", "SEARCH_A"), ("search-b", "SEARCH_B")])
    {
        sandbox.integrations = serde_json::from_value(serde_json::json!({name: {
            "kind": "api", "endpoints": ["https://api.search.brave.com"],
            "credential": {"env": reference}, "sandboxEnv": "BRAVE_API_KEY",
            "authStyle": "header", "headerName": "X-Subscription-Token",
            "rules": [{"allow": {"method": "GET", "path": "/res/v1/web/search"}}]
        }}))
        .unwrap();
        sandbox.agent.integration_refs = vec![name.into()];
    }
    let generations: Generations = ["workspace", "provider", "sandbox"]
        .map(|k| (k.into(), "a".repeat(32)))
        .into();
    let targets = targets(&doc, &generations).unwrap();
    let client = OpenShell::connect(&doc.spec.gateway.connection(), Arc::new(Keys)).unwrap();
    // API targets expand to the profile and registration they own.
    for kind in [
        "workspace",
        "provider_profile",
        "provider",
        "api",
        "sandbox",
    ] {
        for target in targets.iter().filter(|t| t.kind == kind) {
            let rows = if kind == "api" {
                let (profile, registration) = nemoclaw_openshell::pairs::api_rows(&target.values);
                vec![("provider_profile", profile), ("provider", registration)]
            } else {
                vec![(kind, target.values.clone())]
            };
            for (kind, row) in rows {
                let result = client.ensure(kind, &row).await;
                assert!(result.error().is_none(), "{kind}: {:?}", result.error());
            }
        }
    }
    let state = fixture.state.lock().unwrap();
    for (sandbox, reference) in doc.sandboxes().zip(["SEARCH_A", "SEARCH_B"]) {
        let search = targets
            .iter()
            .find(|t| t.kind == "api" && t.values["credential_env"] == reference)
            .unwrap();
        let registration = search.values["name"].clone();
        let stored = &state.providers[&format!("{}/{}", doc.workspace(), registration)];
        assert_eq!(
            stored.credentials["BRAVE_API_KEY"],
            format!("fixture-{reference}")
        );
        let attached = &state.sandboxes[&format!("{}/{}", doc.workspace(), sandbox.name)]
            .spec
            .as_ref()
            .unwrap()
            .providers;
        assert_eq!(
            attached
                .iter()
                .filter(|name| name.starts_with("search-"))
                .collect::<Vec<_>>(),
            vec![&registration]
        );
    }
}
