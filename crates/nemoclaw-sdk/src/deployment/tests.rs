// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use crate::config::Gateway;

use super::opentofu::{command_environment, credential_environment, gateway_environment};
use super::*;

pub(super) fn kubernetes_context() -> (Document, crate::compile::Generations) {
    let original =
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap();
    let mut value = serde_json::to_value(original).unwrap();
    value["spec"]["gateway"] = json!({
        "management":"managed", "target": {"kubernetes": {
            "kubeconfig":{"env":"TEST_KUBECONFIG"}, "context":"test-cluster", "namespace":"test-agents",
            "authentication":{"profile":"development"}
        }}
    });
    value["spec"]["sandboxes"]["assistant"]["image"]["metadata"] =
        json!({"env":"TEST_IMAGE_METADATA"});
    let document = Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap();
    let generations = Record::new(document.clone()).unwrap().generations;
    (document, generations)
}

/// The same target without a kubeconfig and context: clients use the service
/// account of the pod that runs NemoClaw.
fn pod_document() -> Document {
    let (document, _) = kubernetes_context();
    let mut value = serde_json::to_value(&document).unwrap();
    let kubernetes = value["spec"]["gateway"]["target"]["kubernetes"]
        .as_object_mut()
        .unwrap();
    kubernetes.remove("kubeconfig");
    kubernetes.remove("context");
    Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap()
}

/// Only NemoClaw gets a development cluster's tokens, so plan and apply say
/// why; a cluster with the oidc profile takes the user's own sign-in, and an
/// external OIDC gateway gets the OpenShell arguments that register it once.
#[test]
fn bundled_openshell_access_follows_the_gateway_authentication() {
    let (cluster, _) = kubernetes_context();
    if crate::bundle::openshell_available() {
        let reason = openshell_cli::unavailable(&cluster.spec.gateway).unwrap();
        assert!(reason.contains("development"), "{reason}");
        let mut oidc = serde_json::to_value(&cluster.spec.gateway).unwrap();
        oidc["target"]["kubernetes"]["authentication"]["profile"] = json!("oidc");
        let reason = openshell_cli::unavailable(&serde_json::from_value(oidc.clone()).unwrap());
        assert!(reason.unwrap().contains("expose"), "{reason:?}");
        oidc["target"]["kubernetes"]["expose"] =
            json!({"endpoint":"https://gateway.example.com:30080", "service":{"type":"NodePort"}});
        assert_eq!(
            openshell_cli::unavailable(&serde_json::from_value(oidc).unwrap()),
            None
        );
    }
    assert_eq!(openshell_cli::registration(&cluster), None);
    let mut managed = serde_json::to_value(&cluster).unwrap();
    let kubernetes = &mut managed["spec"]["gateway"]["target"]["kubernetes"];
    kubernetes["authentication"] = json!({"profile":"oidc", "token":{"env":"GATEWAY_TOKEN"}});
    kubernetes["expose"] =
        json!({"endpoint":"https://gateway.example.com:30080", "service":{"type":"NodePort"}});
    managed["spec"]["gateway"]["config"]["openshell.gateway.oidc"] =
        json!({"issuer":"https://idp.example.com", "audience":"openshell"});
    let args = openshell_cli::registration(&serde_json::from_value(managed).unwrap()).unwrap();
    assert_eq!(
        args[4..],
        [
            "--oidc-issuer=https://idp.example.com",
            "--oidc-audience=openshell"
        ]
    );
    let local =
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap();
    assert_eq!(openshell_cli::registration(&local), None);
    let mut value = serde_json::to_value(local).unwrap();
    value["spec"]["gateway"]["endpoint"] = json!("https://gateway.example.com");
    value["spec"]["gateway"]["oidc"] = json!({
        "issuer":"https://idp.example.com/realms/openshell", "clientId":"openshell-cli",
        "scopes":"openid profile"
    });
    let oidc = Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap();
    assert_eq!(
        openshell_cli::registration(&oidc),
        Some(vec![
            "gateway".to_owned(),
            "add".to_owned(),
            "https://gateway.example.com".to_owned(),
            format!("--name={}", oidc.workspace()),
            "--oidc-issuer=https://idp.example.com/realms/openshell".to_owned(),
            "--oidc-client-id=openshell-cli".to_owned(),
            "--oidc-scopes=openid profile".to_owned(),
        ])
    );
}

/// An applied deployment keeps the cluster access it was applied with: a plan
/// whose recorded resource used the other access is refused, in both
/// directions.
#[test]
fn a_plan_cannot_switch_between_a_kubeconfig_and_the_pods_service_account() {
    const ADDRESS: &str = "openshell_kubernetes_storage.runtime";
    let (document, generations) = kubernetes_context();
    let row = |document: &Document| {
        compile::runtime_targets(document, &generations)
            .unwrap()
            .into_iter()
            .find(|target| target.address == ADDRESS)
            .unwrap()
            .values
    };
    let (kubeconfig, pod) = (row(&document), row(&pod_document()));
    let differing: Vec<&String> = kubeconfig
        .keys()
        .filter(|key| kubeconfig.get(*key) != pod.get(*key))
        .collect();
    assert_eq!(differing, ["context", "kubeconfig_env"]);
    let bindings = BTreeMap::from([(
        ADDRESS.into(),
        StateBinding {
            id: "namespace-uid".into(),
            ..Default::default()
        },
    )]);
    let plan = |action: &str, before: &Row, after: &Row| -> Plan {
        let mut before = json!(before);
        before["id"] = json!("namespace-uid");
        serde_json::from_value(json!({"resource_changes": [{
            "address": ADDRESS, "mode": "managed",
            "change": {"actions": [action], "before": before, "after": after}
        }]}))
        .unwrap()
    };
    for (prior, desired) in [(&kubeconfig, &pod), (&pod, &kubeconfig)] {
        let allowed = BTreeMap::from([(ADDRESS.to_owned(), desired.clone())]);
        assert!(matches!(
            check_plan(&plan("update", prior, desired), &allowed, &bindings),
            Err(Error::Conflict(_))
        ));
    }
    let allowed = BTreeMap::from([(ADDRESS.to_owned(), pod.clone())]);
    assert!(check_plan(&plan("no-op", &pod, &pod), &allowed, &bindings).is_ok());
}

/// A lookup of the caller's variables as a pod sets them, beside an ambient
/// kubeconfig that must never be used.
fn pod_variables(name: &str) -> Option<String> {
    match name {
        "KUBERNETES_SERVICE_HOST" => Some("10.96.0.1".into()),
        "KUBERNETES_SERVICE_PORT" => Some("443".into()),
        "KUBERNETES_SERVICE_PORT_HTTPS" => Some("443".into()),
        "KUBECONFIG" => Some("/home/agent/.kube/config".into()),
        _ => None,
    }
}

/// Resolves the kubeconfig and image metadata references of
/// `kubernetes_context`.
struct ClusterValues;
impl Secrets for ClusterValues {
    fn resolve(&self, name: &str) -> Result<String, crate::ObservationError> {
        match name {
            "TEST_KUBECONFIG" => Ok("/private/kubeconfig".into()),
            "TEST_IMAGE_METADATA" => Ok("/absent/image-metadata.json".into()),
            _ => Err(crate::ObservationError::Authentication),
        }
    }
}

/// The variables that select a cluster or its credentials.
fn cluster_variables(environment: &BTreeMap<String, String>) -> BTreeMap<&str, &str> {
    environment
        .iter()
        .filter(|(name, _)| name.starts_with("KUBE") || name.starts_with("TF_VAR_"))
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .collect()
}

/// Without a kubeconfig, providers find the API server through the two
/// variables a pod sets, and receive no kubeconfig path.
#[test]
fn without_a_kubeconfig_providers_receive_only_the_pods_api_server_address() {
    let temporary = tempfile::tempdir().unwrap();
    let mut deployment = Deployment::new(temporary.path(), Path::new("unused-bundle"))
        .with_secrets(Arc::new(ClusterValues));
    deployment.pod_environment = pod_variables;
    for gateway_only in [false, true] {
        let environment = deployment
            .provider_environment(&pod_document(), temporary.path(), gateway_only)
            .unwrap();
        assert_eq!(
            cluster_variables(&environment),
            BTreeMap::from([
                ("KUBERNETES_SERVICE_HOST", "10.96.0.1"),
                ("KUBERNETES_SERVICE_PORT", "443"),
            ]),
            "gateway only: {gateway_only}"
        );
    }
}

/// Outside a pod, an ambient kubeconfig is no fallback: a target without a
/// kubeconfig stops, naming the missing in-cluster configuration, and only
/// the two service variables are looked up. An empty one counts as unset.
#[test]
fn outside_a_pod_an_ambient_kubeconfig_is_never_used() {
    thread_local! {
        static ASKED: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
    }
    fn ambient(name: &str) -> Option<String> {
        ASKED.with(|asked| asked.borrow_mut().push(name.into()));
        match name {
            "KUBECONFIG" => Some("/home/agent/.kube/config".into()),
            "HOME" => Some("/home/agent".into()),
            _ => None,
        }
    }
    fn empty_host(name: &str) -> Option<String> {
        match name {
            "KUBERNETES_SERVICE_HOST" => Some(String::new()),
            _ => pod_variables(name),
        }
    }
    let temporary = tempfile::tempdir().unwrap();
    for lookup in [ambient as fn(&str) -> Option<String>, empty_host] {
        let mut deployment = Deployment::new(temporary.path(), Path::new("unused-bundle"))
            .with_secrets(Arc::new(ClusterValues));
        deployment.pod_environment = lookup;
        let error = deployment
            .provider_environment(&pod_document(), temporary.path(), false)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("in-cluster Kubernetes configuration is missing"),
            "{error}"
        );
    }
    let asked = ASKED.with(|asked| asked.take());
    assert!(
        asked
            .iter()
            .all(|name| name.starts_with("KUBERNETES_SERVICE_")),
        "{asked:?}"
    );
}

/// With a kubeconfig, providers receive its path and none of a pod's
/// variables, even when NemoClaw itself runs in a pod.
#[test]
fn with_a_kubeconfig_providers_receive_no_pod_api_server_address() {
    let temporary = tempfile::tempdir().unwrap();
    let mut deployment = Deployment::new(temporary.path(), Path::new("unused-bundle"))
        .with_secrets(Arc::new(ClusterValues));
    deployment.pod_environment = pod_variables;
    let kubeconfig = std::path::absolute("/private/kubeconfig")
        .unwrap()
        .to_string_lossy()
        .into_owned();
    for gateway_only in [false, true] {
        let environment = deployment
            .provider_environment(&kubernetes_context().0, temporary.path(), gateway_only)
            .unwrap();
        assert_eq!(
            cluster_variables(&environment),
            BTreeMap::from([(
                crate::kubernetes::gateway::KUBECONFIG_ENV,
                kubeconfig.as_str()
            )]),
            "gateway only: {gateway_only}"
        );
    }
}

/// The listed variables reach OpenTofu with their resolved values, and an
/// unset one fails before any cluster operation, like a credential reference.
#[test]
fn a_kubernetes_targets_listed_variables_reach_its_providers() {
    struct Values;
    impl Secrets for Values {
        fn resolve(&self, name: &str) -> Result<String, crate::ObservationError> {
            match name {
                "TEST_KUBECONFIG" => Ok("/private/kubeconfig".into()),
                "AWS_PROFILE" => Ok("cluster-admin".into()),
                _ => Err(crate::ObservationError::Authentication),
            }
        }
    }
    let (document, _) = kubernetes_context();
    let mut value = serde_json::to_value(&document).unwrap();
    value["spec"]["gateway"]["target"]["kubernetes"]["environment"] = json!(["AWS_PROFILE"]);
    let document = Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap();
    let temporary = tempfile::tempdir().unwrap();
    let deployment = Deployment::new(temporary.path(), Path::new("unused-bundle"))
        .with_secrets(Arc::new(Values));
    let environment = deployment
        .provider_environment(&document, temporary.path(), true)
        .unwrap();
    assert_eq!(environment["AWS_PROFILE"], "cluster-admin");

    value["spec"]["gateway"]["target"]["kubernetes"]["environment"] =
        json!(["AWS_PROFILE", "AWS_REGION"]);
    let unset = Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap();
    assert!(
        deployment
            .provider_environment(&unset, temporary.path(), true)
            .is_err()
    );
}

#[test]
fn relative_kubeconfig_keeps_its_callers_meaning_in_provider_directories() {
    struct Kubeconfig(String);
    impl Secrets for Kubeconfig {
        fn resolve(&self, name: &str) -> Result<String, crate::ObservationError> {
            assert_eq!(name, "TEST_KUBECONFIG");
            Ok(self.0.clone())
        }
    }
    // Do not change the process working directory: other tests run in parallel.
    let caller = std::env::current_dir().unwrap();
    let directory = tempfile::Builder::new()
        .prefix(".kubeconfig-test-")
        .tempdir_in(&caller)
        .unwrap();
    let config = directory.path().join("cluster.json");
    save_json(&config, &json!({
        "apiVersion": "v1", "kind": "Config", "current-context": "test-cluster",
        "clusters": [{"name": "fixture", "cluster": {"server": "https://127.0.0.1:9"}}],
        "contexts": [{"name": "test-cluster", "context": {"cluster": "fixture", "user": "fixture"}}],
        "users": [{"name": "fixture", "user": {}}],
    })).unwrap();
    let relative = config.strip_prefix(&caller).unwrap().to_path_buf();
    let direct = crate::kubernetes::ClusterTarget {
        kubeconfig: relative.clone(),
        context: "test-cluster".into(),
    };
    let selected = crate::kubernetes::server(&direct).unwrap();
    let deployment = Deployment::new(&directory.path().join("state"), Path::new("unused-bundle"))
        .with_secrets(Arc::new(Kubeconfig(
            relative.to_string_lossy().into_owned(),
        )));
    let (document, _) = kubernetes_context();
    for stage in ["runtime", ".export-copy"] {
        let working_directory = directory.path().join("state").join(stage);
        let environment = deployment
            .provider_environment(&document, &working_directory, true)
            .unwrap();
        for name in [
            "TEST_KUBECONFIG",
            crate::kubernetes::gateway::KUBECONFIG_ENV,
        ] {
            let provider_target = crate::kubernetes::ClusterTarget {
                kubeconfig: working_directory.join(&environment[name]),
                context: "test-cluster".into(),
            };
            assert_eq!(
                crate::kubernetes::server(&provider_target).ok(),
                Some(selected.clone()),
                "the {stage} provider must resolve {name} to the caller's selected cluster"
            );
        }
    }
}

/// Providers keep Fabric's own messages about failed agent operations in the
/// deployment's private state, wherever an operation runs OpenTofu.
#[test]
fn providers_keep_agent_diagnostics_in_the_state_directory() {
    struct Any;
    impl Secrets for Any {
        fn resolve(&self, _: &str) -> Result<String, crate::ObservationError> {
            Ok("a-long-test-credential".into())
        }
    }
    let document =
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap();
    let temporary = tempfile::tempdir().unwrap();
    let deployment =
        Deployment::new(temporary.path(), Path::new("unused-bundle")).with_secrets(Arc::new(Any));
    let expected = std::path::absolute(temporary.path())
        .unwrap()
        .join("diagnostics")
        .to_string_lossy()
        .into_owned();
    for (directory, gateway_only) in [
        (temporary.path().to_path_buf(), false),
        (temporary.path().join(".export-copy"), true),
    ] {
        let environment = deployment
            .provider_environment(&document, &directory, gateway_only)
            .unwrap();
        assert_eq!(environment[nemoclaw_backend::DIAGNOSTICS_ENV], expected);
    }
    // Configurations can't name it.
    assert!(matches!(
        credential_environment([nemoclaw_backend::DIAGNOSTICS_ENV], &Any, temporary.path()),
        Err(Error::Conflict(_))
    ));
}

#[test]
fn kubernetes_environment_is_operation_scoped_and_stable_across_export_directories() {
    struct ProvisioningOnly;
    impl Secrets for ProvisioningOnly {
        fn resolve(&self, name: &str) -> Result<String, crate::ObservationError> {
            if name == "TEST_KUBECONFIG" {
                Ok("/private/kubeconfig".into())
            } else {
                Err(crate::ObservationError::Authentication)
            }
        }
    }
    let (mut document, _) = kubernetes_context();
    document
        .spec
        .inference_providers
        .get_mut("local")
        .unwrap()
        .credential = Some(SecretRef {
        env: "UNREAD_INFERENCE_KEY".into(),
    });
    let temporary = tempfile::tempdir().unwrap();
    let deployment = Deployment::new(temporary.path(), Path::new("unused-bundle"))
        .with_secrets(Arc::new(ProvisioningOnly));
    let expected = temporary
        .path()
        .join("kubernetes")
        .to_string_lossy()
        .into_owned();
    // The SDK makes the kubeconfig path absolute; on Windows that adds a drive.
    let kubeconfig = std::path::absolute("/private/kubeconfig")
        .unwrap()
        .to_string_lossy()
        .into_owned();
    for directory in [
        temporary.path().to_path_buf(),
        temporary.path().join(".export-copy"),
    ] {
        let environment = deployment
            .provider_environment(&document, &directory, true)
            .unwrap();
        assert_eq!(environment[crate::kubernetes::STATE_ENV], expected);
        assert_eq!(environment["TEST_KUBECONFIG"], kubeconfig);
        assert_eq!(
            environment
                .get(crate::kubernetes::gateway::KUBECONFIG_ENV)
                .map(String::as_str),
            Some(kubeconfig.as_str())
        );
        assert!(!environment.contains_key(crate::kubernetes::TOKEN_ENV));
        assert!(!environment.contains_key("UNREAD_INFERENCE_KEY"));
    }
    // Providers open their own connections; the reserved names stay
    // unavailable to configurations.
    for name in [
        crate::kubernetes::STATE_ENV,
        crate::kubernetes::TOKEN_ENV,
        crate::kubernetes::CA_ENV,
        crate::kubernetes::CERT_ENV,
        crate::kubernetes::KEY_ENV,
    ] {
        assert!(matches!(
            credential_environment([name], &ProvisioningOnly, temporary.path()),
            Err(Error::Conflict(_))
        ));
    }
}

#[test]
fn gateway_observations_are_read_only_in_plans_and_discardable_during_teardown() {
    for address in [
        compile::GATEWAY_CAPABILITIES_ADDRESS,
        compile::GATEWAY_APPLY_CAPABILITIES_ADDRESS,
    ] {
        // The gate accepts only observations the compiled graph declares.
        let declared = BTreeMap::from([(address.to_string(), Row::new())]);
        for action in ["read", "no-op"] {
            let plan: Plan = serde_json::from_value(json!({"resource_changes":[{"mode":"data", "address":address, "change":{"actions":[action]}}]})).unwrap();
            assert!(
                check_plan(&plan, &declared, &BTreeMap::new())
                    .unwrap()
                    .is_empty()
            );
            assert!(
                crate::deployment::plan::check_plan(&plan, &declared, &BTreeMap::new())
                    .unwrap()
                    .is_empty()
            );
        }
        let plan: Plan = serde_json::from_value(json!({"resource_changes":[{"mode":"data", "address":address, "change":{"actions":["delete"]}}]})).unwrap();
        assert!(
            check_destroy_plan(&plan, &declared, &BTreeMap::new(), &BTreeSet::new())
                .unwrap()
                .is_empty()
        );
        for (mode, address, action) in [
            ("managed", address, "read"),
            ("data", "data.foreign.current", "read"),
            ("data", address, "create"),
            ("data", address, "delete"),
        ] {
            let value = json!({"mode":mode, "address":address, "change":{"actions":[action]}});
            let plan: Plan = serde_json::from_value(json!({"resource_changes":[value]})).unwrap();
            assert!(check_plan(&plan, &declared, &BTreeMap::new()).is_err());
            assert!(
                crate::deployment::plan::check_plan(&plan, &declared, &BTreeMap::new()).is_err()
            );
        }
        let change = json!({"mode":"data", "address":address, "change":{"actions":["read"]}});
        let duplicate: Plan =
            serde_json::from_value(json!({"resource_changes":[change, change]})).unwrap();
        assert!(check_plan(&duplicate, &declared, &BTreeMap::new()).is_err());
    }
}
#[test]
fn ordinary_plan_cannot_delete_replace_or_recreate_a_bound_resource() {
    let allowed = [("openshell_workspace.deployment".into(), Row::new())].into();
    let bound = [(
        "openshell_workspace.deployment".into(),
        StateBinding {
            id: "physical".into(),
            ..Default::default()
        },
    )]
    .into();
    for actions in [
        vec!["delete"],
        vec!["delete", "create"],
        vec!["create"],
        vec!["forget"],
    ] {
        let plan:Plan=serde_json::from_value(json!({"resource_changes":[{"address":"openshell_workspace.deployment","change":{"actions":actions,"before":{"id":"physical"}}}]})).unwrap();
        assert!(check_plan(&plan, &allowed, &bound).is_err());
    }
}
#[test]
fn reconstructible_recreation_uses_opentofu_state_after_refresh_only() {
    // After OpenTofu commits refresh, its next plan need not report absence again.
    // Supplied bindings must not override OpenTofu's reconstructible transitions.
    let address = "openshell_inference.example";
    let allowed = [(address.into(), Row::new())].into();
    let bindings = [(
        address.into(),
        StateBinding {
            id: "previous-registration".into(),
            ..Default::default()
        },
    )]
    .into();
    let plan: Plan = serde_json::from_value(json!({"resource_changes": [{
        "address": address,
        "change": {"actions": ["create"], "before": null, "after": {"name": "example"}}
    }]}))
    .unwrap();
    let changes = check_plan(&plan, &allowed, &bindings).unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].actions, ["create"]);
}

#[test]
fn reconstructible_resources_support_removal_replacement_and_confirmed_absence() {
    for kind in ["inference", "api", "agent"] {
        let address = format!("{}.example", crate::compile::resource_type(kind));
        let expected = [(address.clone(), Row::new())].into();
        let bindings = [(
            address.clone(),
            StateBinding {
                id: "physical".into(),
                ..Default::default()
            },
        )]
        .into();
        for actions in [
            json!(["update"]),
            json!(["delete", "create"]),
            json!(["create", "delete"]),
        ] {
            let plan: Plan = serde_json::from_value(json!({"resource_changes":[{
                "address":address,"change":{"actions":actions,"before":{"id":"physical"}}
            }]}))
            .unwrap();
            assert!(
                check_plan(&plan, &expected, &bindings).is_ok(),
                "{kind}: {actions}"
            );
        }
        let removal: Plan = serde_json::from_value(json!({"resource_changes":[{
            "address":address,"change":{"actions":["delete"],"before":{"id":"physical"}}
        }]}))
        .unwrap();
        assert!(check_plan(&removal, &BTreeMap::new(), &bindings).is_ok());
        let recreation: Plan = serde_json::from_value(json!({
            "resource_changes":[{"address":address,"change":{"actions":["create"],"after":{"name":"desired"}}}],
            "resource_drift":[{"address":address,"change":{"actions":["delete"],"before":{"id":"physical"}}}]
        })).unwrap();
        assert!(check_plan(&recreation, &expected, &bindings).is_ok());
        let removed_and_absent: Plan = serde_json::from_value(json!({
            "resource_changes":[{"address":address,"change":{"actions":["no-op"],"before":null,"after":null}}],
            "resource_drift":[{"address":address,"change":{"actions":["delete"],"before":{"id":"physical"}}}]
        })).unwrap();
        assert!(check_plan(&removed_and_absent, &BTreeMap::new(), &bindings).is_ok());
    }
}

#[test]
fn reconstructible_resource_plans_keep_scope_without_rechecking_provider_identity() {
    let address = "openshell_inference.example";
    let expected = [(address.into(), Row::new())].into();
    let bindings = [(
        address.into(),
        StateBinding {
            id: "previous".into(),
            ..Default::default()
        },
    )]
    .into();
    let plan: Plan = serde_json::from_value(json!({"resource_changes": [{
        "address": address, "change": {"actions": ["no-op"], "before": {"id": "refreshed"}, "after": {"id": "refreshed"}}
    }]})).unwrap();
    assert!(check_plan(&plan, &expected, &bindings).unwrap().is_empty());
    assert!(check_plan(&plan, &BTreeMap::new(), &BTreeMap::new()).is_err());
    let omitted: Plan = serde_json::from_value(json!({"resource_changes":[]})).unwrap();
    assert!(
        check_plan(&omitted, &BTreeMap::new(), &bindings)
            .unwrap()
            .is_empty()
    );
    assert!(check_plan(&omitted, &expected, &bindings).is_err());
}

#[test]
fn teardown_delegates_reconstructible_and_disposable_recovery_to_opentofu() {
    for address in [
        "openshell_inference.example",
        "openshell_api.example",
        "fabric_agent.example",
        "docker_container.runtime",
    ] {
        let allowed = BTreeMap::from([(address.into(), Row::new())]);
        let bindings = BTreeMap::from([(
            address.into(),
            StateBinding {
                id: "previous".into(),
                ..Default::default()
            },
        )]);
        let empty: Plan = serde_json::from_value(json!({})).unwrap();
        // A committed refresh need not repeat absence in subsequent plans.
        assert!(
            check_destroy_plan(&empty, &allowed, &bindings, &BTreeSet::new())
                .unwrap()
                .is_empty()
        );
        let absent: Plan = serde_json::from_value(json!({
            "resource_drift": [{"address":address, "change":{"actions":["delete"], "before":{"id":"refreshed-object"}}}],
            "resource_changes": [{"address":address, "change":{"actions":["no-op"], "before":null, "after":null}}]
        })).unwrap();
        assert!(
            check_destroy_plan(&absent, &allowed, &bindings, &BTreeSet::new())
                .unwrap()
                .is_empty()
        );
        assert!(
            check_destroy_plan(&absent, &BTreeMap::new(), &bindings, &BTreeSet::new()).is_err()
        );
        for deposed in [None, Some("refreshed-key")] {
            let change = json!({"address":address, "deposed":deposed, "change":{"actions":["delete"], "before":{"id":"refreshed-object"}}});
            let plan: Plan = serde_json::from_value(json!({"resource_changes":[change]})).unwrap();
            assert_eq!(
                check_destroy_plan(&plan, &allowed, &bindings, &BTreeSet::new())
                    .unwrap()
                    .len(),
                1
            );
            assert!(
                check_destroy_plan(&plan, &BTreeMap::new(), &bindings, &BTreeSet::new()).is_err()
            );
            assert!(
                check_destroy_plan(
                    &plan,
                    &allowed,
                    &bindings,
                    &BTreeSet::from([address.into()])
                )
                .is_err()
            );
        }
        for actions in [
            json!(["create"]),
            json!(["update"]),
            json!(["delete", "create"]),
            json!(["forget"]),
        ] {
            let plan: Plan = serde_json::from_value(
                json!({"resource_changes":[{"address":address, "change":{"actions":actions}}]}),
            )
            .unwrap();
            assert!(check_destroy_plan(&plan, &allowed, &bindings, &BTreeSet::new()).is_err());
        }
    }
}

#[test]
fn teardown_must_account_for_every_binding_and_retain_the_workspace() {
    let allowed = [("openshell_workspace.deployment".into(), Row::new())].into();
    let bound = [(
        "openshell_workspace.deployment".into(),
        StateBinding {
            id: "physical".into(),
            ..Default::default()
        },
    )]
    .into();
    let retained = ["openshell_workspace.deployment".into()].into();
    let plan: Plan = serde_json::from_value(json!({"resource_changes":[]})).unwrap();
    assert!(check_destroy_plan(&plan, &allowed, &bound, &retained).is_err());
    let plan:Plan=serde_json::from_value(json!({"resource_changes":[{"address":"openshell_workspace.deployment","change":{"actions":["delete"],"before":{"id":"physical"}}}]})).unwrap();
    assert!(check_destroy_plan(&plan, &allowed, &bound, &retained).is_err());
}

#[test]
fn credential_references_cannot_override_opentofu_control_variables() {
    struct Values;
    impl Secrets for Values {
        fn resolve(&self, _: &str) -> Result<String, crate::ObservationError> {
            Ok("foreign-config".into())
        }
    }
    let mut document =
        Document::parse(include_str!("../../tests/fixtures/config/local.yaml").as_bytes()).unwrap();
    let provider = document.spec.inference_providers.get_mut("local").unwrap();
    provider.endpoint = "https://example.com/v1".into();
    provider.credential = Some(SecretRef {
        env: "TF_CLI_CONFIG_FILE".into(),
    });
    assert!(command_environment(&document, &Values, Path::new("state")).is_err());
}

#[test]
fn credential_references_cannot_override_helm_or_kubernetes_controls() {
    struct Unresolved;
    impl Secrets for Unresolved {
        fn resolve(&self, _: &str) -> Result<String, crate::ObservationError> {
            panic!("reject a reserved credential reference before resolving its value")
        }
    }
    for name in [
        "HELM_DRIVER",
        "HELM_NAMESPACE",
        "HELM_REGISTRY_CONFIG",
        "KUBE_HOST",
        "KUBE_TOKEN",
        "KUBE_CONFIG_PATH",
        "KUBE_CONFIG_PATHS",
        "KUBE_INSECURE",
        "KUBERNETES_SERVICE_HOST",
        "KUBERNETES_SERVICE_PORT",
    ] {
        assert!(
            matches!(
                credential_environment([name], &Unresolved, Path::new("state")),
                Err(Error::Conflict(_))
            ),
            "reserved Helm/Kubernetes reference {name} was accepted",
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn schema_commands_do_not_require_inference_credentials() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    struct Unavailable(AtomicUsize);
    impl Secrets for Unavailable {
        fn resolve(&self, _: &str) -> Result<String, crate::ObservationError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Err(crate::ObservationError::Authentication)
        }
    }
    let bundle_directory = tempfile::tempdir().unwrap();
    let bundle = fixture_bundle(bundle_directory.path());
    fs::create_dir_all(bundle.tofu().parent().unwrap()).unwrap();
    // Execute an existing interpreter so inherited writable fixture descriptors
    // cannot make a newly written script fail to launch with ETXTBSY.
    std::os::unix::fs::symlink("/bin/sh", bundle.tofu()).unwrap();
    let state_directory = tempfile::tempdir().unwrap();
    // macOS temporary paths may traverse /var -> /private/var; the shell's PWD
    // uses the physical directory when checking the fixture's environment.
    let state_path = state_directory.path().canonicalize().unwrap();
    let store = Store::open(&state_path).unwrap();
    for operation in ["init", "show"] {
        fs::write(
            state_path.join(operation),
            b"#!/bin/sh\n[ \"$TF_IN_AUTOMATION\" = 1 ] && [ \"$TF_INPUT\" = 0 ] && [ \"$CHECKPOINT_DISABLE\" = 1 ] && [ \"$TF_CLI_CONFIG_FILE\" = \"$PWD/providers.tfrc\" ] || exit 1\nprintf '{}\\n'\n",
        )
        .unwrap();
    }
    let secrets = Arc::new(Unavailable::default());
    let deployment =
        Deployment::new(&state_path, bundle_directory.path()).with_secrets(secrets.clone());
    let mut document =
        Document::parse(include_str!("../../tests/fixtures/config/local.yaml").as_bytes()).unwrap();
    document
        .spec
        .inference_providers
        .get_mut("local")
        .unwrap()
        .credential = Some(SecretRef {
        env: "TEST_INFERENCE_CREDENTIAL".into(),
    });
    let cancel = CancellationToken::new();
    for args in [
        vec!["init", "-input=false"],
        vec!["show", "-json", "apply.plan"],
    ] {
        assert_eq!(
            deployment
                .tofu(&bundle, &store, &document, &args, &cancel)
                .await
                .unwrap(),
            b"{}\n"
        );
    }
    assert_eq!(secrets.0.load(Ordering::SeqCst), 0);
    for operation in ["plan", "apply"] {
        assert!(
            deployment
                .tofu(&bundle, &store, &document, &[operation], &cancel)
                .await
                .is_err()
        );
    }
    assert_eq!(secrets.0.load(Ordering::SeqCst), 2);
}

/// A plan that fails while a managed Podman gateway's container is stopped
/// names the container and the `podman` command that starts it. A gateway
/// whose container runs keeps OpenTofu's error.
#[cfg(unix)]
#[tokio::test]
async fn a_stopped_podman_gateway_container_is_named_with_how_to_start_it() {
    const NAME: &str = "nc-0123456789abcdef-gateway";
    let bundle_directory = tempfile::tempdir().unwrap();
    let bundle = fixture_bundle(bundle_directory.path());
    fs::create_dir_all(bundle.tofu().parent().unwrap()).unwrap();
    std::os::unix::fs::symlink("/bin/sh", bundle.tofu()).unwrap();
    let state_directory = tempfile::tempdir().unwrap();
    let store = Store::open(state_directory.path()).unwrap();
    // The full plan fails reading the gateway's objects through the stopped
    // gateway; a refresh of the gateway alone succeeds.
    fs::write(
        state_directory.path().join("plan"),
        "case \" $* \" in *' -refresh-only '*) : > gateway.plan; exit 0;; esac\n\
         echo 'Resource observation: observation transport failed' >&2\nexit 1\n",
    )
    .unwrap();
    let document = Document::parse(
        include_bytes!("../../../../examples/platforms/podman/managed-podman.yaml").as_slice(),
    )
    .unwrap();
    let engine = document.spec.gateway.as_managed().unwrap().engine();
    let deployment = Deployment::new(state_directory.path(), bundle_directory.path());
    let cancel = CancellationToken::new();
    let plan_with_gateway = |running: &str| {
        let refreshed = json!({"prior_state": {"values": {"root_module": {"resources": [{
            "address": "openshell_podman_gateway.runtime",
            "values": {"name": NAME, "engine": engine, "running": running}
        }]}}}});
        fs::write(
            state_directory.path().join("show"),
            format!("printf '%s\\n' '{refreshed}'\n"),
        )
        .unwrap();
        deployment.saved_plan(&bundle, &store, &document, "apply.plan", &cancel)
    };

    let Err(error) = plan_with_gateway("true").await else {
        panic!("a plan through an unreachable gateway succeeded");
    };
    assert!(
        error.to_string().contains("observation transport failed"),
        "{error}"
    );

    let Err(error) = plan_with_gateway("false").await else {
        panic!("a plan through a stopped gateway succeeded");
    };
    let Error::GatewayStopped { name, start } = error else {
        panic!("expected the stopped gateway's error, got {error}");
    };
    assert_eq!(name, NAME);
    assert_eq!(start, format!("podman --url {engine} start {NAME}"));
}

fn fixture_bundle(directory: &Path) -> Bundle {
    Bundle {
        directory: directory.into(),
        manifest: crate::bundle::Manifest {
            version: "0.1.0".into(),
            rust: "fixture".into(),
            opentofu: crate::compile::OPENTOFU_VERSION.into(),
            files: BTreeMap::new(),
        },
    }
}

/// Another OpenTofu file would join the root module, so preparation refuses it
/// before replacing the configuration.
#[test]
fn state_directory_refuses_foreign_opentofu_configuration() {
    let bundle_directory = tempfile::tempdir().unwrap();
    let bundle = fixture_bundle(bundle_directory.path());
    let state = tempfile::tempdir().unwrap();
    let store = Store::open(state.path()).unwrap();
    let deployment = Deployment::new(state.path(), bundle_directory.path());
    for name in [".terraform.lock.hcl", "terraform.tfstate", "apply.plan"] {
        fs::write(state.path().join(name), "{}").unwrap();
    }
    deployment
        .prepare(&bundle, &store, &json!({"prepared": 1}))
        .unwrap();
    deployment
        .prepare(&bundle, &store, &json!({"prepared": 2}))
        .unwrap();
    for name in ["extra.tf", "extra.tf.json", "extra.tofu", "extra.tofu.json"] {
        fs::write(state.path().join(name), "{}").unwrap();
        assert!(
            matches!(
                deployment.prepare(&bundle, &store, &json!({"prepared": 3})),
                Err(Error::Conflict(_))
            ),
            "{name} was accepted"
        );
        fs::remove_file(state.path().join(name)).unwrap();
    }
    let configuration: Value =
        serde_json::from_slice(&fs::read(state.path().join("main.tf.json")).unwrap()).unwrap();
    assert_eq!(configuration, json!({"prepared": 2}));
}

/// The mirror path keeps its spaces and uses forward slashes on every platform.
#[test]
fn provider_mirror_quotes_a_bundle_path_with_spaces() {
    let parent = tempfile::tempdir().unwrap();
    let bundle_directory = parent.path().join("NemoClaw bundle 0.1");
    fs::create_dir(&bundle_directory).unwrap();
    let state = tempfile::tempdir().unwrap();
    let store = Store::open(state.path()).unwrap();
    Deployment::new(state.path(), &bundle_directory)
        .prepare(&fixture_bundle(&bundle_directory), &store, &json!({}))
        .unwrap();
    let prefix = parent.path().to_string_lossy().replace('\\', "/");
    assert_eq!(
        fs::read_to_string(state.path().join("providers.tfrc")).unwrap(),
        format!(
            "provider_installation {{\n filesystem_mirror {{ path = \"{prefix}/NemoClaw bundle 0.1/providers\" }}\n}}\n"
        )
    );
}

#[test]
fn gateway_observation_resolves_only_gateway_credentials() {
    struct GatewayValues;
    impl Secrets for GatewayValues {
        fn resolve(&self, name: &str) -> Result<String, crate::ObservationError> {
            match name {
                "GATEWAY_TOKEN" | "GATEWAY_CA" | "GATEWAY_CERT" | "GATEWAY_KEY" => {
                    Ok(format!("test-{name}"))
                }
                _ => Err(crate::ObservationError::Authentication),
            }
        }
    }
    let mut document =
        Document::parse(include_str!("../../tests/fixtures/config/local.yaml").as_bytes()).unwrap();
    document.spec.gateway = serde_json::from_value(json!({
        "management": "external",
        "endpoint": "https://gateway.example.com",
        "credential": {"env": "GATEWAY_TOKEN"},
        "tls": {
            "ca": {"env": "GATEWAY_CA"},
            "certificate": {"env": "GATEWAY_CERT"},
            "key": {"env": "GATEWAY_KEY"}
        }
    }))
    .unwrap();
    document
        .spec
        .inference_providers
        .get_mut("local")
        .unwrap()
        .credential = Some(SecretRef {
        env: "INFERENCE_TOKEN".into(),
    });
    let sandbox = document.spec.sandboxes.get_mut("assistant").unwrap();
    sandbox.integrations = serde_json::from_value(json!({
        "search": {"kind": "webSearch", "provider": "brave", "credential": {"env": "SEARCH_KEY"}}
    }))
    .unwrap();
    sandbox.agent.integration_refs = vec!["search".into()];
    let environment = gateway_environment(&document, &GatewayValues, Path::new("state")).unwrap();
    for name in ["GATEWAY_TOKEN", "GATEWAY_CA", "GATEWAY_CERT", "GATEWAY_KEY"] {
        assert_eq!(environment[name], format!("test-{name}"));
    }
    assert!(!environment.contains_key("INFERENCE_TOKEN"));
    assert!(!environment.contains_key("SEARCH_KEY"));
    assert!(command_environment(&document, &GatewayValues, Path::new("state")).is_err());
    if let Gateway::External(gateway) = &mut document.spec.gateway {
        gateway.credential = Some(SecretRef {
            env: "TF_CLI_CONFIG_FILE".into(),
        });
    }
    assert!(matches!(
        gateway_environment(&document, &GatewayValues, Path::new("state")),
        Err(Error::Conflict(_))
    ));
}

#[test]
fn gateway_replacement_preserves_the_old_binding_and_rejects_other_actions() {
    let address = "openshell_podman_gateway.runtime";
    let expected = [(address.into(), Row::from([("spec".into(), "old".into())]))].into();
    let bindings = [(
        address.into(),
        StateBinding {
            id: "physical".into(),
            spec: "old".into(),
            ..Default::default()
        },
    )]
    .into();
    let plan:Plan = serde_json::from_value(json!({"resource_changes":[{"address":address,"change":{"actions":["delete","create"],"before":{"id":"physical","spec":"old"}}}]})).unwrap();
    assert_eq!(
        crate::deployment::plan::check_plan(&plan, &expected, &bindings)
            .unwrap()
            .len(),
        1
    );
    let mut wrong:Plan = serde_json::from_value(json!({"resource_changes":[{"address":address,"change":{"actions":["delete","create"],"before":{"id":"other","spec":"old"}}}]})).unwrap();
    assert!(crate::deployment::plan::check_plan(&wrong, &expected, &bindings).is_err());
    wrong.resource_changes.clear();
    assert!(crate::deployment::plan::check_plan(&wrong, &expected, &bindings).is_err());
    for action in [
        vec!["create"],
        vec!["delete"],
        vec!["forget"],
        vec!["create", "delete"],
    ] {
        let plan:Plan=serde_json::from_value(json!({"resource_changes":[{"address":address,"change":{"actions":action,"before":{"id":"physical","spec":"old"}}}]})).unwrap();
        assert!(crate::deployment::plan::check_plan(&plan, &expected, &bindings).is_err());
    }
}

#[test]
fn ollama_runtime_plan_allows_native_compute_and_cache_recovery() {
    let document =
        Document::parse(include_str!("../../tests/fixtures/config/managed-ollama.yaml").as_bytes())
            .unwrap();
    let record = Record::new(document.clone()).unwrap();
    let expected = allowed(&compile::runtime_targets(&document, &record.generations).unwrap());
    assert_eq!(expected.len(), 6);
    let mut bindings = BTreeMap::from([(
        "docker_container.ollama_service_ollama-server".into(),
        StateBinding {
            id: "container".into(),
            ..Default::default()
        },
    )]);
    let changes: Vec<_> = expected.iter().map(|(address,row)| json!({"address":address,"change":{"actions":["create"],"before":row}})).collect();
    let plan: Plan = serde_json::from_value(json!({"resource_changes":changes})).unwrap();
    assert!(check_plan(&plan, &expected, &bindings).is_ok());
    bindings.insert(
        "docker_volume.ollama_service_storage_ollama-server".into(),
        StateBinding {
            id: "engine/volume/created".into(),
            spec: String::new(),
            ..Default::default()
        },
    );
    assert!(check_plan(&plan, &expected, &bindings).is_ok());
    assert!(check_plan(&plan, &expected, &BTreeMap::new()).is_ok());
}

#[test]
fn public_operation_futures_fit_the_async_callers_stack_budget() {
    let document =
        Document::parse(include_str!("../../tests/fixtures/config/local.yaml").as_bytes()).unwrap();
    let deployment = Deployment::new(Path::new("unused-state"), Path::new("unused-bundle"));
    let cancel = CancellationToken::new();
    // Callers may compose several operations on a normal 2 MiB executor stack.
    // Keep each public future below 16 KiB; backend work can live on the heap.
    for (operation, size) in [
        (
            "plan",
            std::mem::size_of_val(&deployment.plan(&document, &cancel)),
        ),
        (
            "apply",
            std::mem::size_of_val(&deployment.apply(&document, &cancel)),
        ),
        ("export", std::mem::size_of_val(&deployment.export(&cancel))),
        (
            "plan_destroy",
            std::mem::size_of_val(&deployment.plan_destroy(&cancel)),
        ),
        (
            "destroy",
            std::mem::size_of_val(&deployment.destroy(&cancel)),
        ),
    ] {
        assert!(
            size <= 16 * 1024,
            "{operation} embeds {size} bytes in its caller"
        );
    }
}

#[test]
fn destroy_drift_errors_distinguish_undeclared_resources_from_missing_saved_ids() {
    let address = "openshell_workspace.workspace";
    let plan: Plan = serde_json::from_value(json!({
        "resource_drift":[{
            "address": address, "change": {"actions":["update"], "before":{"id":"saved-id"}}
        }],
        "resource_changes":[{
            "address": address, "change": {"actions":["delete"], "before":{"id":"saved-id"}}
        }]
    }))
    .unwrap();
    let allowed = [(address.into(), Row::new())].into();
    let bindings = [(
        address.into(),
        StateBinding {
            id: "saved-id".into(),
            ..Default::default()
        },
    )]
    .into();
    let retained = BTreeSet::new();
    assert_eq!(
        check_destroy_plan(&plan, &BTreeMap::new(), &bindings, &retained)
            .unwrap_err()
            .to_string(),
        "destroy plan reports changes to an undeclared resource"
    );
    assert_eq!(
        check_destroy_plan(&plan, &allowed, &BTreeMap::new(), &retained)
            .unwrap_err()
            .to_string(),
        "destroy plan reports changes to a resource without a saved ID"
    );
    assert!(check_destroy_plan(&plan, &allowed, &bindings, &retained).is_ok());
}

#[test]
fn runtime_plans_accept_only_declared_local_image_observations_and_teardown_deletions() {
    let document = Document::parse(
        include_bytes!("../../../../examples/platforms/docker/vllm/dgx-spark/two-models.yaml")
            .as_slice(),
    )
    .unwrap();
    let record = Record::new(document.clone()).unwrap();
    let targets = compile::runtime_targets(&document, &record.generations).unwrap();
    let mut allowed = allowed(&targets);
    let address = "data.docker_image.image_local".to_string();
    allowed.insert(address.clone(), Row::new());
    let resources: Vec<_> = targets.iter().map(|target| json!({"mode":"managed", "address":target.address, "change":{"actions":["create"]}})).collect();
    for (action, duplicate, valid) in [
        ("read", false, true),
        ("no-op", false, true),
        ("read", true, false),
        ("delete", false, false),
        ("create", false, false),
    ] {
        let observation = json!({"mode":"data", "address":address, "change":{"actions":[action]}});
        let mut changes = resources.clone();
        changes.push(observation.clone());
        if duplicate {
            changes.push(observation);
        }
        let plan: Plan = serde_json::from_value(json!({"resource_changes":changes})).unwrap();
        assert_eq!(
            crate::deployment::plan::check_plan(&plan, &allowed, &BTreeMap::new()).is_ok(),
            valid
        );
    }
    let foreign = "data.vllm_capacity.undeclared";
    for (address, valid) in [(address.as_str(), true), (foreign, false)] {
        let plan: Plan = serde_json::from_value(json!({"resource_changes":[{"mode":"data", "address":address, "change":{"actions":["delete"]}}]})).unwrap();
        assert_eq!(
            check_destroy_plan(&plan, &allowed, &BTreeMap::new(), &BTreeSet::new()).is_ok(),
            valid
        );
    }
}

#[test]
fn disposable_docker_compute_reconciles_while_durable_storage_does_not_recreate() {
    let compute = "docker_container.inference_service_model";
    let allowed = [(compute.into(), Row::new())].into();
    let bound = [(
        compute.into(),
        StateBinding {
            id: "old-container".into(),
            spec: String::new(),
            ..Default::default()
        },
    )]
    .into();
    for actions in [
        json!(["create"]),
        json!(["delete", "create"]),
        json!(["create", "delete"]),
        json!(["delete"]),
    ] {
        let plan: Plan = serde_json::from_value(json!({"resource_changes":[{"address":compute,"change":{"actions":actions,"before":{"id":"old-container"}}}]})).unwrap();
        assert_eq!(check_plan(&plan, &allowed, &bound).unwrap().len(), 1);
    }
    let storage = "vllm_credential_storage.model";
    let allowed = [(storage.into(), Row::new())].into();
    let bound = [(
        storage.into(),
        StateBinding {
            id: "daemon/data/created".into(),
            spec: String::new(),
            ..Default::default()
        },
    )]
    .into();
    let plan: Plan = serde_json::from_value(json!({"resource_changes":[{"address":storage,"change":{"actions":["create"],"before":null}}]})).unwrap();
    assert!(check_plan(&plan, &allowed, &bound).is_err());
}

#[test]
fn removed_disposable_compute_accepts_confirmed_absence() {
    let address = "docker_container.inference_service_model";
    let bindings = BTreeMap::from([(
        address.into(),
        StateBinding {
            id: "old-container".into(),
            ..Default::default()
        },
    )]);
    let plan: Plan = serde_json::from_value(json!({
        "resource_changes": [{"address": address, "change": {"actions": ["no-op"], "before": null, "after": null}}],
        "resource_drift": [{"address": address, "change": {"actions": ["delete"], "before": {"id": "old-container"}, "after": null}}]
    })).unwrap();
    assert!(
        check_plan(&plan, &BTreeMap::new(), &bindings)
            .unwrap()
            .is_empty()
    );
    assert!(
        crate::deployment::plan::check_plan(&plan, &BTreeMap::new(), &bindings)
            .unwrap()
            .is_empty()
    );
}

/// A bundle whose hashes are valid, so a request reaches the state guard.
/// Its files cannot execute, so a regression cannot start a deployment.
fn guard_bundle() -> tempfile::TempDir {
    let bundle_directory = tempfile::tempdir().unwrap();
    let mut manifest = crate::bundle::Manifest {
        version: "0.1.0".into(),
        rust: "1.98.1".into(),
        opentofu: crate::compile::OPENTOFU_VERSION.into(),
        files: Default::default(),
    };
    for name in crate::bundle::required_files(&manifest.version).unwrap() {
        let path = bundle_directory.path().join(&name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"non-executable fixture").unwrap();
        manifest
            .files
            .insert(name, crate::bundle::hash_file(&path).unwrap());
    }
    fs::write(
        bundle_directory.path().join("manifest.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
    bundle_directory
}

/// A gateway's exposure selects the address its endpoint names, so, like the
/// endpoint, whether a Service or a Route publishes it stays as first planned.
#[tokio::test]
async fn changing_a_gateway_exposure_preserves_saved_state() {
    let bundle_directory = guard_bundle();
    let (document, _) = kubernetes_context();
    // OpenShift accepts either exposure.
    let exposed = |endpoint: &str, expose: Option<serde_json::Value>| {
        let mut value = serde_json::to_value(&document).unwrap();
        let mut target = value["spec"]["gateway"]["target"]["kubernetes"].take();
        if let Some(mut expose) = expose {
            expose["endpoint"] = json!(endpoint);
            target["expose"] = expose;
        }
        value["spec"]["gateway"]["target"] = json!({"openshift": target});
        Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap()
    };
    let service = || Some(json!({"service": {"type": "NodePort"}}));
    let route = || Some(json!({"route": {}}));
    // A loopback endpoint takes no Route, and a Route no IP address, so the
    // endpoint check refuses a change between those first.
    let (loopback, host) = (
        "https://127.0.0.1:30851",
        "https://gateway.apps.example.com:443",
    );
    for (original, changed) in [
        (exposed(loopback, service()), exposed(loopback, None)),
        (exposed(loopback, None), exposed(loopback, service())),
        (exposed(host, service()), exposed(host, route())),
        (exposed(host, route()), exposed(host, service())),
    ] {
        let state_directory = tempfile::tempdir().unwrap();
        let store = Store::open(state_directory.path()).unwrap();
        store.save(&Record::new(original.clone()).unwrap()).unwrap();
        drop(store);
        let intent = state_directory.path().join("intent.json");
        let before = fs::read(&intent).unwrap();
        let deployment = Deployment::new(state_directory.path(), bundle_directory.path());
        let error = deployment
            .run(&changed, &CancellationToken::new(), false)
            .await
            .unwrap_err();
        assert!(
            matches!(error, Error::Conflict(message) if message.contains("exposure")),
            "{error:?}"
        );
        assert_eq!(fs::read(&intent).unwrap(), before);
    }
    // A Route's annotations aren't part of the exposure: Helm updates the
    // Route in place.
    let state_directory = tempfile::tempdir().unwrap();
    let store = Store::open(state_directory.path()).unwrap();
    store
        .save(&Record::new(exposed(host, route())).unwrap())
        .unwrap();
    drop(store);
    let annotated = exposed(
        host,
        Some(json!({
            "route": {"annotations": {"haproxy.router.openshift.io/timeout": "1h"}}
        })),
    );
    let error = Deployment::new(state_directory.path(), bundle_directory.path())
        .run(&annotated, &CancellationToken::new(), false)
        .await
        .unwrap_err();
    assert!(
        !matches!(error, Error::Conflict(message) if message.contains("exposure")),
        "{error:?}"
    );
}

#[tokio::test]
async fn changing_gateway_management_at_the_same_endpoint_preserves_saved_state() {
    let bundle_directory = guard_bundle();
    let external =
        Document::parse(include_str!("../../tests/fixtures/config/local.yaml").as_bytes()).unwrap();
    let mut managed = external.clone();
    let port = url::Url::parse(&external.spec.gateway.endpoint().unwrap())
        .unwrap()
        .port()
        .unwrap();
    managed.spec.gateway = Gateway::Managed(crate::config::ManagedGateway {
        target: crate::config::ManagedTarget::Docker(crate::config::LocalTarget {
            port,
            ..Default::default()
        }),
        ..Default::default()
    });
    managed.defaults();
    managed.validate().unwrap();
    for (original, changed) in [(&external, &managed), (&managed, &external)] {
        let state_directory = tempfile::tempdir().unwrap();
        let store = Store::open(state_directory.path()).unwrap();
        store.save(&Record::new(original.clone()).unwrap()).unwrap();
        drop(store);
        let intent = state_directory.path().join("intent.json");
        let before = fs::read(&intent).unwrap();
        let deployment = Deployment::new(state_directory.path(), bundle_directory.path());
        for apply in [false, true] {
            let error = deployment
                .run(changed, &CancellationToken::new(), apply)
                .await
                .unwrap_err();
            assert!(matches!(
                error,
                Error::Conflict("state is bound to a different deployment UID or gateway")
            ));
            assert_eq!(fs::read(&intent).unwrap(), before);
        }
    }
}

/// The target selects the engine or cluster that holds every resource the
/// state binds, so plan and apply refuse another target, in both directions,
/// before they read or change anything.
#[tokio::test]
async fn changing_the_gateway_target_preserves_saved_state() {
    let bundle_directory = guard_bundle();
    let external =
        Document::parse(include_str!("../../tests/fixtures/config/local.yaml").as_bytes()).unwrap();
    let mut local = external.clone();
    local.spec.gateway = Gateway::Managed(Default::default());
    local.defaults();
    local.validate().unwrap();
    let mut podman = local.clone();
    let gateway = podman.spec.gateway.as_managed_mut().unwrap();
    let mut settings = gateway.local().unwrap().clone();
    settings.engine = "unix:///run/user/1000/podman/podman.sock".into();
    gateway.target = crate::config::ManagedTarget::Podman(settings);
    podman.validate().unwrap();
    let (kubernetes, _) = kubernetes_context();
    let mut openshift = kubernetes.clone();
    let gateway = openshift.spec.gateway.as_managed_mut().unwrap();
    gateway.target =
        crate::config::ManagedTarget::OpenShift(Box::new(gateway.cluster().unwrap().clone()));
    openshift.validate().unwrap();
    let mut external_cluster = external.clone();
    let Gateway::External(gateway) = &mut external_cluster.spec.gateway else {
        panic!("expected an external gateway");
    };
    gateway.target =
        crate::config::ExternalTarget::Kubernetes(crate::config::ExternalCluster::default());
    for sandbox in external_cluster.spec.sandboxes.values_mut() {
        sandbox.image.metadata = Some(crate::config::FileRef {
            env: "TEST_IMAGE_METADATA".into(),
        });
    }
    external_cluster.validate().unwrap();
    for (original, changed) in [
        (&local, &podman),
        (&podman, &local),
        (&kubernetes, &openshift),
        (&openshift, &kubernetes),
        (&external, &external_cluster),
    ] {
        let state_directory = tempfile::tempdir().unwrap();
        let store = Store::open(state_directory.path()).unwrap();
        store.save(&Record::new(original.clone()).unwrap()).unwrap();
        drop(store);
        let intent = state_directory.path().join("intent.json");
        let before = fs::read(&intent).unwrap();
        let deployment = Deployment::new(state_directory.path(), bundle_directory.path());
        for apply in [false, true] {
            let error = deployment
                .run(changed, &CancellationToken::new(), apply)
                .await
                .unwrap_err();
            assert!(
                matches!(error, Error::Conflict(message) if message.contains("different gateway target")),
                "{error:?}"
            );
            assert_eq!(fs::read(&intent).unwrap(), before);
        }
    }
}

/// The endpoint is the address clients dial, so plan and apply refuse a
/// changed port, `expose.endpoint`, or external endpoint, and name the
/// endpoint, before they read or change anything.
#[tokio::test]
async fn changing_the_gateway_endpoint_preserves_saved_state() {
    let bundle_directory = guard_bundle();
    let external =
        Document::parse(include_str!("../../tests/fixtures/config/local.yaml").as_bytes()).unwrap();
    let mut moved = external.clone();
    let Gateway::External(gateway) = &mut moved.spec.gateway else {
        panic!("expected an external gateway");
    };
    gateway.endpoint = "http://127.0.0.1:17672".into();
    moved.validate().unwrap();
    let mut local = external.clone();
    local.spec.gateway = Gateway::Managed(Default::default());
    local.defaults();
    local.validate().unwrap();
    let mut ported = local.clone();
    let gateway = ported.spec.gateway.as_managed_mut().unwrap();
    gateway.target.local_mut().unwrap().port += 1;
    ported.validate().unwrap();
    let (kubernetes, _) = kubernetes_context();
    let exposed = |endpoint: &str| {
        let mut value = serde_json::to_value(&kubernetes).unwrap();
        value["spec"]["gateway"]["target"]["kubernetes"]["expose"] =
            json!({"endpoint": endpoint, "service": {"type": "NodePort"}});
        Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap()
    };
    let (published, republished) = (
        exposed("https://127.0.0.1:30851"),
        exposed("https://127.0.0.1:30852"),
    );
    for (original, changed) in [
        (&external, &moved),
        (&local, &ported),
        (&published, &republished),
    ] {
        let state_directory = tempfile::tempdir().unwrap();
        let store = Store::open(state_directory.path()).unwrap();
        store.save(&Record::new(original.clone()).unwrap()).unwrap();
        drop(store);
        let intent = state_directory.path().join("intent.json");
        let before = fs::read(&intent).unwrap();
        let deployment = Deployment::new(state_directory.path(), bundle_directory.path());
        for apply in [false, true] {
            let error = deployment
                .run(changed, &CancellationToken::new(), apply)
                .await
                .unwrap_err();
            assert!(
                matches!(error, Error::Conflict(message) if message.starts_with("state is bound to a different gateway endpoint:")),
                "{error:?}"
            );
            assert_eq!(fs::read(&intent).unwrap(), before);
        }
    }
}

/// The gateway volume's claim keeps the StorageClass it was created with, so
/// plan and apply refuse an added, removed, or changed `dataStorageClass`
/// before they read or change anything. Resources aren't bound: Helm restarts
/// the gateway with new ones.
#[tokio::test]
async fn changing_the_gateway_storage_class_preserves_saved_state() {
    let bundle_directory = guard_bundle();
    let (document, _) = kubernetes_context();
    let with = |settings: serde_json::Value| {
        let mut value = serde_json::to_value(&document).unwrap();
        value["spec"]["gateway"]["target"]["kubernetes"]
            .as_object_mut()
            .unwrap()
            .extend(settings.as_object().unwrap().clone());
        Document::parse(serde_json::to_vec(&value).unwrap().as_slice()).unwrap()
    };
    let (fast, slow) = (
        with(json!({"dataStorageClass": "fast"})),
        with(json!({"dataStorageClass": "slow"})),
    );
    for (original, changed) in [(&document, &fast), (&fast, &document), (&fast, &slow)] {
        let state_directory = tempfile::tempdir().unwrap();
        let store = Store::open(state_directory.path()).unwrap();
        store.save(&Record::new(original.clone()).unwrap()).unwrap();
        drop(store);
        let intent = state_directory.path().join("intent.json");
        let before = fs::read(&intent).unwrap();
        let deployment = Deployment::new(state_directory.path(), bundle_directory.path());
        for apply in [false, true] {
            let error = deployment
                .run(changed, &CancellationToken::new(), apply)
                .await
                .unwrap_err();
            assert!(
                matches!(error, Error::Conflict(message) if message.starts_with("state is bound to a different gateway StorageClass:")),
                "{error:?}"
            );
            assert_eq!(fs::read(&intent).unwrap(), before);
        }
    }
    let state_directory = tempfile::tempdir().unwrap();
    let store = Store::open(state_directory.path()).unwrap();
    store.save(&Record::new(fast.clone()).unwrap()).unwrap();
    drop(store);
    let resized = with(json!({
        "dataStorageClass": "fast",
        "resources": {"limits": {"cpu": "2", "memory": "4Gi"}}
    }));
    let error = Deployment::new(state_directory.path(), bundle_directory.path())
        .run(&resized, &CancellationToken::new(), false)
        .await
        .unwrap_err();
    assert!(
        !matches!(error, Error::Conflict(message) if message.starts_with("state is bound")),
        "{error:?}"
    );
}

#[test]
fn replacement_cleanup_reports_opentofu_objects_within_deployment_scope() {
    let address = "docker_container.runtime";
    let allowed = BTreeMap::from([(address.into(), Row::new())]);
    let bindings = BTreeMap::from([(
        address.into(),
        StateBinding {
            id: "current".into(),
            deposed: BTreeMap::from([("deadbeef".into(), "old".into())]),
            ..Default::default()
        },
    )]);
    let current =
        json!({"address":address,"change":{"actions":["no-op"],"before":{"id":"current"}}});
    let old = json!({"address":address,"deposed":"deadbeef","change":{"actions":["delete"],"before":{"id":"old"}}});
    let plan =
        |resources| serde_json::from_value::<Plan>(json!({"resource_changes":resources})).unwrap();
    let apply = plan(json!([current, old]));
    assert_eq!(check_plan(&apply, &allowed, &bindings).unwrap().len(), 1);
    assert_eq!(
        crate::deployment::plan::check_plan(&apply, &allowed, &bindings)
            .unwrap()
            .len(),
        1
    );
    assert!(export::settled(&bindings).is_err());
    let mut refreshed = old.clone();
    refreshed["deposed"] = json!("refreshed-key");
    refreshed["change"]["before"]["id"] = json!("refreshed-old-object");
    assert_eq!(
        check_plan(&plan(json!([current, refreshed])), &allowed, &bindings)
            .unwrap()
            .len(),
        1
    );
    let mut outside = old.clone();
    outside["address"] = json!("docker_container.foreign");
    assert!(check_plan(&plan(json!([current, outside])), &allowed, &bindings).is_err());
    assert!(check_plan(&plan(json!([current, old, old])), &allowed, &bindings).is_err());
    let mut delete = current.clone();
    delete["change"]["actions"] = json!(["delete"]);
    assert_eq!(
        check_destroy_plan(
            &plan(json!([delete, old])),
            &allowed,
            &bindings,
            &BTreeSet::new()
        )
        .unwrap()
        .len(),
        2
    );
    let mut only_old = bindings.clone();
    only_old.get_mut(address).unwrap().id.clear();
    assert_eq!(
        check_destroy_plan(&plan(json!([old])), &allowed, &only_old, &BTreeSet::new())
            .unwrap()
            .len(),
        1
    );
    // Refresh may confirm the old disposable object is already absent.
    let absent = json!({"address":address,"deposed":"deadbeef","change":{"actions":["no-op"],"before":null,"after":null}});
    assert!(
        check_plan(&plan(json!([current, absent])), &allowed, &bindings)
            .unwrap()
            .is_empty()
    );
    assert!(
        check_destroy_plan(
            &plan(json!([absent])),
            &allowed,
            &only_old,
            &BTreeSet::new()
        )
        .unwrap()
        .is_empty()
    );
    assert!(check_plan(&plan(json!([current])), &allowed, &bindings).is_ok());
    for durable in ["docker_volume.cache", "vllm_credential_storage.credentials"] {
        let bound = BTreeMap::from([(durable.into(), bindings[address].clone())]);
        let mut forbidden = old.clone();
        forbidden["address"] = json!(durable);
        assert!(
            check_destroy_plan(
                &plan(json!([forbidden])),
                &BTreeMap::from([(durable.into(), Row::new())]),
                &bound,
                &BTreeSet::from([durable.into()])
            )
            .is_err()
        );
    }
}

pub(super) fn example_documents() -> Vec<(String, Document)> {
    fn walk(directory: &std::path::Path, found: &mut Vec<std::path::PathBuf>) {
        for entry in fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, found);
            } else if path
                .extension()
                .is_some_and(|extension| extension == "yaml" || extension == "yml")
            {
                found.push(path);
            }
        }
    }
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples");
    let mut paths = Vec::new();
    walk(&root, &mut paths);
    paths.sort();
    paths
        .into_iter()
        .map(|path| {
            let name = path.strip_prefix(&root).unwrap().display().to_string();
            let document = Document::parse(fs::read(&path).unwrap().as_slice())
                .unwrap_or_else(|error| panic!("{name}: {error}"));
            (name, document)
        })
        .collect()
}

/// Each example's compiled deployment and runtime graphs with their plan-gate expectations.
fn compiled_examples() -> Vec<(String, Value, BTreeMap<String, Row>)> {
    let mut compiled = Vec::new();
    for (name, document) in example_documents() {
        let generations = Record::new(document.clone()).unwrap().generations;
        let deployment = compile::deployment_graph(&document, &generations, "0.0.0").unwrap();
        let targets: Vec<_> = deployment
            .objects
            .iter()
            .chain(&deployment.runtime)
            .cloned()
            .collect();
        let expected = with_observations(
            &allowed(&targets),
            &compile::observations(&deployment.graph),
        );
        compiled.push((name, deployment.graph, expected));
    }
    compiled
}

/// The data blocks a compiled graph declares, read directly from its JSON.
fn declared_reads(graph: &Value) -> BTreeSet<String> {
    let mut reads = BTreeSet::new();
    for (kind, instances) in graph["data"].as_object().into_iter().flatten() {
        for name in instances
            .as_object()
            .into_iter()
            .flatten()
            .map(|(name, _)| name)
        {
            reads.insert(format!("data.{kind}.{name}"));
        }
    }
    reads
}

/// A plan that creates every expected resource and reads the given data sources.
fn creation_plan(expected: &BTreeMap<String, Row>, reads: &[&str]) -> Plan {
    let changes: Vec<Value> = expected
        .keys()
        .filter(|address| !address.starts_with("data."))
        .map(
            |address| json!({"mode":"managed", "address":address, "change":{"actions":["create"]}}),
        )
        .chain(reads.iter().map(
            |address| json!({"mode":"data", "address":address, "change":{"actions":["read"]}}),
        ))
        .collect();
    serde_json::from_value(json!({ "resource_changes": changes })).unwrap()
}

const UNEXPECTED_OBSERVATION: &str = "plan contains an unexpected observation";

// Observations a plan could name without the compiled graph reading them.
const UNDECLARED_OBSERVATIONS: [&str; 5] = [
    "data.fabric_harnesses.sandbox_99",
    "data.host_engine.target_99",
    "data.host_engine.current",
    compile::GATEWAY_APPLY_CAPABILITIES_ADDRESS,
    "data.host_image.runtime_image_present_managed_gateway_runtime",
];

#[test]
fn every_observation_a_compiled_graph_reads_passes_plan_validation() {
    let compiled = compiled_examples();
    assert!(!compiled.is_empty());
    for (name, graph, expected) in compiled {
        let reads = declared_reads(&graph);
        let reads: Vec<&str> = reads.iter().map(String::as_str).collect();
        assert!(
            check_plan(
                &creation_plan(&expected, &reads),
                &expected,
                &BTreeMap::new()
            )
            .is_ok(),
            "{name}"
        );
    }
}

#[test]
fn plan_validation_rejects_observations_the_compiled_graph_does_not_read() {
    let mut rejected = 0;
    for (name, graph, expected) in compiled_examples() {
        let declared = compile::observations(&graph);
        for address in UNDECLARED_OBSERVATIONS
            .into_iter()
            .filter(|address| !declared.contains(*address))
        {
            assert!(
                matches!(
                    check_plan(
                        &creation_plan(&expected, &[address]),
                        &expected,
                        &BTreeMap::new()
                    ),
                    Err(Error::Conflict(UNEXPECTED_OBSERVATION))
                ),
                "{name} accepted {address}"
            );
            rejected += 1;
        }
    }
    assert!(rejected > 0);
}

#[test]
fn teardown_discards_only_observations_the_applied_graph_read() {
    let mut rejected = 0;
    for (name, document) in example_documents() {
        let generations = Record::new(document.clone()).unwrap().generations;
        for runtime in [false] {
            let compiled =
                compile::compile_teardown(&document, &generations, "0.0.0", &BTreeSet::new())
                    .unwrap();
            let deployment = compile::deployment_graph(&document, &generations, "0.0.0").unwrap();
            let applied = deployment.graph;
            let targets: Vec<_> = deployment
                .objects
                .into_iter()
                .chain(deployment.runtime)
                .collect();
            assert_eq!(
                compiled.observations,
                declared_reads(&applied),
                "{name} runtime={runtime}"
            );
            let expected = with_observations(&allowed(&targets), &compiled.observations);
            let discard = |addresses: Vec<&str>| -> Plan {
                let changes: Vec<Value> = addresses
                    .into_iter()
                    .map(|address| json!({"mode":"data", "address":address, "change":{"actions":["delete"]}}))
                    .collect();
                serde_json::from_value(json!({ "resource_changes": changes })).unwrap()
            };
            let declared = compiled.observations.iter().map(String::as_str).collect();
            assert!(
                check_destroy_plan(
                    &discard(declared),
                    &expected,
                    &BTreeMap::new(),
                    &BTreeSet::new()
                )
                .is_ok(),
                "{name} runtime={runtime}"
            );
            for address in UNDECLARED_OBSERVATIONS
                .into_iter()
                .filter(|address| !compiled.observations.contains(*address))
            {
                assert!(
                    matches!(
                        check_destroy_plan(
                            &discard(vec![address]),
                            &expected,
                            &BTreeMap::new(),
                            &BTreeSet::new()
                        ),
                        Err(Error::Conflict(UNEXPECTED_OBSERVATION))
                    ),
                    "{name} runtime={runtime} discarded {address}"
                );
                rejected += 1;
            }
        }
    }
    assert!(rejected > 0);
}

#[test]
fn declared_observations_still_reject_deposed_objects_and_unsupported_modes() {
    let address = compile::GATEWAY_CAPABILITIES_ADDRESS;
    let declared = BTreeMap::from([(address.to_string(), Row::new())]);
    let plan = |change: Value| -> Plan {
        serde_json::from_value(json!({ "resource_changes": [change] })).unwrap()
    };
    let deposed_read = json!({"mode":"data", "address":address, "deposed":"previous", "change":{"actions":["read"]}});
    let deposed_delete = json!({"mode":"data", "address":address, "deposed":"previous", "change":{"actions":["delete"]}});
    let imported = json!({"mode":"import", "address":address, "change":{"actions":["read"]}});

    assert!(matches!(
        check_plan(&plan(deposed_read.clone()), &declared, &BTreeMap::new()),
        Err(Error::Conflict(UNEXPECTED_OBSERVATION))
    ));
    for change in [deposed_read, deposed_delete] {
        assert!(matches!(
            check_destroy_plan(&plan(change), &declared, &BTreeMap::new(), &BTreeSet::new()),
            Err(Error::Conflict(UNEXPECTED_OBSERVATION))
        ));
    }
    assert!(matches!(
        check_plan(&plan(imported.clone()), &declared, &BTreeMap::new()),
        Err(Error::Conflict(
            "plan contains an unsupported resource mode"
        ))
    ));
    assert!(matches!(
        check_destroy_plan(
            &plan(imported),
            &declared,
            &BTreeMap::new(),
            &BTreeSet::new()
        ),
        Err(Error::Conflict(
            "plan contains an unsupported resource mode"
        ))
    ));
}

#[test]
fn an_existing_issuers_token_reaches_gateway_only_runs() {
    struct OidcValues;
    impl Secrets for OidcValues {
        fn resolve(&self, name: &str) -> Result<String, crate::ObservationError> {
            Ok(format!("test-{name}"))
        }
    }
    let (document, _) = kubernetes_context();
    let mut value = serde_json::to_value(&document).unwrap();
    value["spec"]["gateway"]["target"]["kubernetes"]["authentication"] = json!({
        "profile": "oidc",
        "token": {"env": "OIDC_TOKEN"}
    });
    value["spec"]["gateway"]["config"] = json!({"openshell.gateway.oidc": {
        "issuer": "https://login.example.com",
        "audience": "openshell"
    }});
    let document = Document::parse(value.to_string().as_bytes()).unwrap();
    let environment = gateway_environment(&document, &OidcValues, Path::new("state")).unwrap();
    assert_eq!(environment["OIDC_TOKEN"], "test-OIDC_TOKEN");
}

/// Plan passes OpenTofu exactly the references `plan_credential_names`
/// lists, for every example: a credential that only apply reads, including a
/// kind added later, never becomes one plan requires.
#[test]
fn plan_passes_opentofu_only_the_references_plan_reads() {
    fn yaml_files(directory: &std::path::Path, files: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                yaml_files(&path, files);
            } else if path
                .extension()
                .is_some_and(|extension| extension == "yaml")
            {
                files.push(path);
            }
        }
    }
    let mut files = Vec::new();
    yaml_files(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples"),
        &mut files,
    );
    let mut deferred = 0;
    for path in files {
        let document = Document::parse(std::fs::File::open(&path).unwrap()).unwrap();
        let passed = super::opentofu::plan_environment(&document);
        assert_eq!(
            passed.credential_names(),
            document.plan_credential_names(),
            "{}",
            path.display()
        );
        deferred += document.credential_names().len() - document.plan_credential_names().len();
    }
    // Some example names a credential that only apply reads.
    assert!(deferred > 0);
}

#[cfg(unix)]
#[tokio::test]
async fn initialize_reuses_verified_bundle_providers_and_reinitializes_when_bundle_or_lock_changes()
{
    use base64::Engine as _;
    use sha2::Digest as _;

    let platform = crate::bundle::platform().unwrap();
    let root = tempfile::tempdir().unwrap();
    let bundle_dir = root.path().join("bundle");
    let alt_dir = root.path().join("alt");
    let state_dir = root.path().join("state");
    fs::create_dir_all(&bundle_dir).unwrap();
    fs::create_dir_all(&alt_dir).unwrap();
    fs::create_dir_all(&state_dir).unwrap();
    let bundle_dir = bundle_dir.canonicalize().unwrap();
    let state_dir = state_dir.canonicalize().unwrap();
    let log_path = root.path().join("init.log");

    let write_provider = |base: &Path, source: &str, version: &str, name: &str, content: &[u8]| {
        use std::os::unix::fs::PermissionsExt as _;

        let rel = format!("providers/{source}/{version}/{platform}/{name}");
        let path = base.join(&rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, content).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        let digest = crate::bundle::hash_file(&path).unwrap();
        let summary = format!("{digest}  {name}\n");
        let h1 = format!(
            "h1:{}",
            base64::engine::general_purpose::STANDARD
                .encode(sha2::Sha256::digest(summary.as_bytes()))
        );
        (rel, digest, h1)
    };

    let alpha_src = "nvidia.github.io/nemoclaw/openshell";
    let beta_src = "registry.opentofu.org/hashicorp/helm";
    let (alpha_rel, alpha_digest, alpha_h1) = write_provider(
        &bundle_dir,
        alpha_src,
        "0.1.0",
        "terraform-provider-openshell_v0.1.0",
        b"alpha-v1",
    );
    let (beta_rel, beta_digest, beta_h1) = write_provider(
        &bundle_dir,
        beta_src,
        "3.3.0",
        "terraform-provider-helm_v3.3.0_x5",
        b"beta-v1",
    );

    // Execute `/bin/sh` directly (avoiding ETXTBSY on Linux under threaded
    // `cargo test`) with a `state_dir/init` script that logs every `init` call.
    let tofu_dir = bundle_dir.join("libexec");
    fs::create_dir_all(&tofu_dir).unwrap();
    let tofu_path = tofu_dir.join(crate::bundle::executable("tofu"));
    std::os::unix::fs::symlink("/bin/sh", &tofu_path).unwrap();
    fs::write(
        state_dir.join("init"),
        format!(
            "set -eu\nprintf '%s\\n' \"$*\" >> '{}'\n",
            log_path.display()
        ),
    )
    .unwrap();

    let mut files = BTreeMap::from([
        (alpha_rel.clone(), alpha_digest),
        (beta_rel.clone(), beta_digest),
    ]);
    let make_bundle = |files: &BTreeMap<String, String>| Bundle {
        directory: bundle_dir.clone(),
        manifest: crate::bundle::Manifest {
            version: "0.1.0".into(),
            rust: "fixture".into(),
            opentofu: crate::compile::OPENTOFU_VERSION.into(),
            files: files.clone(),
        },
    };
    let graph_both = json!({
        "terraform": {"required_providers": {
            "openshell": {"source": alpha_src, "version": "= 0.1.0"},
            "helm": {"source": beta_src, "version": "= 3.3.0"},
        }}
    });
    let graph_alpha_only = json!({
        "terraform": {"required_providers": {
            "openshell": {"source": alpha_src, "version": "= 0.1.0"},
        }}
    });

    let install_symlinks = |h1_alpha: &str, h1_beta: Option<&str>| {
        let _ = fs::remove_dir_all(state_dir.join(".terraform/providers"));
        let mut lock = format!(
            "provider \"{alpha_src}\" {{\n  version     = \"0.1.0\"\n  constraints = \"= 0.1.0\"\n  hashes = [\n    \"{h1_alpha}\",\n  ]\n}}\n"
        );
        let dst = state_dir
            .join(".terraform/providers")
            .join(alpha_src)
            .join("0.1.0")
            .join(&platform);
        fs::create_dir_all(dst.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(
            bundle_dir
                .join("providers")
                .join(alpha_src)
                .join("0.1.0")
                .join(&platform),
            &dst,
        )
        .unwrap();
        if let Some(h1_beta) = h1_beta {
            lock.push_str(&format!(
                "\nprovider \"{beta_src}\" {{\n  version     = \"3.3.0\"\n  constraints = \"= 3.3.0\"\n  hashes = [\n    \"{h1_beta}\",\n  ]\n}}\n"
            ));
            let dst = state_dir
                .join(".terraform/providers")
                .join(beta_src)
                .join("3.3.0")
                .join(&platform);
            fs::create_dir_all(dst.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(
                bundle_dir
                    .join("providers")
                    .join(beta_src)
                    .join("3.3.0")
                    .join(&platform),
                &dst,
            )
            .unwrap();
        }
        fs::write(state_dir.join(".terraform.lock.hcl"), lock).unwrap();
    };
    let init_count = || -> usize {
        fs::read_to_string(&log_path)
            .map(|text| text.lines().count())
            .unwrap_or(0)
    };

    let store = Store::open(&state_dir).unwrap();
    let deployment = Deployment::new(&state_dir, &bundle_dir);
    let cancel = CancellationToken::new();
    let bundle = make_bundle(&files);

    // 1. Fresh state directory must run `tofu init`.
    deployment
        .initialize(&bundle, &store, &graph_both, &cancel)
        .await
        .unwrap();
    assert_eq!(init_count(), 1);

    // Simulate the artifacts OpenTofu wrote during `tofu init`.
    install_symlinks(&alpha_h1, Some(&beta_h1));

    // 2. Re-initializing the same graph skips `tofu init`.
    deployment
        .initialize(&bundle, &store, &graph_both, &cancel)
        .await
        .unwrap();
    assert_eq!(
        init_count(),
        1,
        "same verified bundle should skip tofu init"
    );

    // 3. Re-initializing a subset of required_providers (e.g. compile_teardown)
    // skips `tofu init` and keeps the remaining locked providers intact.
    deployment
        .initialize(&bundle, &store, &graph_alpha_only, &cancel)
        .await
        .unwrap();
    assert_eq!(init_count(), 1, "subset graph should skip tofu init");

    // 4. Requiring a provider not yet in the lockfile triggers `tofu init`.
    install_symlinks(&alpha_h1, None);
    deployment
        .initialize(&bundle, &store, &graph_both, &cancel)
        .await
        .unwrap();
    assert_eq!(init_count(), 2, "missing provider must trigger tofu init");

    // 5. Re-signing a provider (same version, different bytes + manifest hash)
    // triggers `tofu init`.
    install_symlinks(&alpha_h1, Some(&beta_h1));
    let (_, signed_digest, signed_h1) = write_provider(
        &bundle_dir,
        alpha_src,
        "0.1.0",
        "terraform-provider-openshell_v0.1.0",
        b"alpha-v1-signed",
    );
    files.insert(alpha_rel.clone(), signed_digest);
    let signed_bundle = make_bundle(&files);
    deployment
        .initialize(&signed_bundle, &store, &graph_both, &cancel)
        .await
        .unwrap();
    assert_eq!(init_count(), 3, "re-signed provider must trigger tofu init");

    // 6. Tampered `.terraform.lock.hcl` triggers `tofu init`.
    install_symlinks(&signed_h1, Some(&beta_h1));
    fs::write(state_dir.join(".terraform.lock.hcl"), "invalid").unwrap();
    deployment
        .initialize(&signed_bundle, &store, &graph_both, &cancel)
        .await
        .unwrap();
    assert_eq!(init_count(), 4, "tampered lockfile must trigger tofu init");

    // 7. Symlink pointing to another bundle directory triggers `tofu init`.
    install_symlinks(&signed_h1, Some(&beta_h1));
    write_provider(
        &alt_dir,
        alpha_src,
        "0.1.0",
        "terraform-provider-openshell_v0.1.0",
        b"alpha-v1-signed",
    );
    let installed_alpha = state_dir
        .join(".terraform/providers")
        .join(alpha_src)
        .join("0.1.0")
        .join(&platform);
    fs::remove_file(&installed_alpha).unwrap();
    std::os::unix::fs::symlink(
        alt_dir
            .join("providers")
            .join(alpha_src)
            .join("0.1.0")
            .join(&platform),
        &installed_alpha,
    )
    .unwrap();
    deployment
        .initialize(&signed_bundle, &store, &graph_both, &cancel)
        .await
        .unwrap();
    assert_eq!(
        init_count(),
        5,
        "symlink to another directory must trigger tofu init"
    );

    // 8. Copied directory (non-symlink) skips `tofu init` when bytes and
    // execute permission match, and triggers `tofu init` when execute
    // permission is lost or any copied binary is modified.
    {
        use std::os::unix::fs::PermissionsExt as _;

        install_symlinks(&signed_h1, Some(&beta_h1));
        fs::remove_file(&installed_alpha).unwrap();
        fs::create_dir_all(&installed_alpha).unwrap();
        let copied_alpha = installed_alpha.join("terraform-provider-openshell_v0.1.0");
        fs::write(&copied_alpha, b"alpha-v1-signed").unwrap();
        fs::set_permissions(&copied_alpha, fs::Permissions::from_mode(0o755)).unwrap();
        deployment
            .initialize(&signed_bundle, &store, &graph_both, &cancel)
            .await
            .unwrap();
        assert_eq!(
            init_count(),
            5,
            "verified executable copied provider directory should skip tofu init"
        );

        fs::set_permissions(&copied_alpha, fs::Permissions::from_mode(0o644)).unwrap();
        deployment
            .initialize(&signed_bundle, &store, &graph_both, &cancel)
            .await
            .unwrap();
        assert_eq!(
            init_count(),
            6,
            "non-executable copied provider must trigger tofu init"
        );

        install_symlinks(&signed_h1, Some(&beta_h1));
        fs::remove_file(&installed_alpha).unwrap();
        fs::create_dir_all(&installed_alpha).unwrap();
        fs::write(&copied_alpha, b"tampered").unwrap();
        fs::set_permissions(&copied_alpha, fs::Permissions::from_mode(0o755)).unwrap();
        deployment
            .initialize(&signed_bundle, &store, &graph_both, &cancel)
            .await
            .unwrap();
        assert_eq!(
            init_count(),
            7,
            "tampered copied provider must trigger tofu init"
        );
    }

    // 9. Lockfile with invalid constraints triggers `tofu init`.
    install_symlinks(&signed_h1, Some(&beta_h1));
    let invalid_constraints = fs::read_to_string(state_dir.join(".terraform.lock.hcl"))
        .unwrap()
        .replace("constraints = \"= 0.1.0\"", "constraints = \"invalid\"");
    fs::write(state_dir.join(".terraform.lock.hcl"), invalid_constraints).unwrap();
    deployment
        .initialize(&signed_bundle, &store, &graph_both, &cancel)
        .await
        .unwrap();
    assert_eq!(
        init_count(),
        8,
        "invalid lockfile constraints must trigger tofu init"
    );
}
