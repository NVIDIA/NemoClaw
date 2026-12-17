// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Kubernetes preparation, authentication and gateway observation resources.
//!
//! Each row carries the cluster target and identity as attributes. Operations
//! connect with the kubeconfig and context they name, or with the pod's service
//! account when both are empty, and keep their receipt in the directory the SDK
//! passes through `NEMOCLAW_KUBERNETES_STATE`.

use crate::{
    Error, ObservationError,
    backend::{Backend, Mutation, Row},
};
use async_trait::async_trait;
use nemoclaw_sdk::kubernetes::{
    AUTH_KIND, GATEWAY_KIND, INGRESS_FIELD, SERVICE_INGRESS, STORAGE_KIND, Spec,
    operations::{Operations, Response},
};

#[derive(Default)]
pub struct KubernetesBackend;

impl KubernetesBackend {
    pub fn new() -> Self {
        Self
    }
    pub fn supports(kind: &str) -> bool {
        matches!(kind, STORAGE_KIND | AUTH_KIND | GATEWAY_KIND)
    }
}

/// The recorded identity, ignoring the empty value OpenTofu plans for an
/// unknown computed attribute.
fn bound_id(row: &Row) -> Option<&str> {
    row.get("id")
        .map(String::as_str)
        .filter(|id| !id.is_empty())
}

fn spec(kind: &str, row: &Row) -> Result<Spec, ObservationError> {
    Spec::from_row(kind, row).map_err(|error| match error {
        Error::Observation(error) => error,
        _ => ObservationError::Query,
    })
}

/// The provider row for an observation, or `None` when nothing exists.
fn row(spec: &Spec, response: Response) -> Result<Option<Row>, ObservationError> {
    let Some(id) = response.id else {
        return Ok(None);
    };
    let running = response.running.ok_or(ObservationError::Incomplete)?;
    let mut result = spec.row().map_err(|_| ObservationError::Query)?;
    // Observations report every field; an omitted environment is empty.
    result
        .entry(nemoclaw_sdk::kubernetes::ENVIRONMENT_FIELD.into())
        .or_default();
    result
        .entry(nemoclaw_sdk::kubernetes::OIDC_FIELD.into())
        .or_default();
    result.insert("id".into(), id);
    result.insert("running".into(), running.to_string());
    if spec.kind == GATEWAY_KIND {
        result.entry(INGRESS_FIELD.into()).or_default();
    }
    if spec.kind == AUTH_KIND {
        let release_present = response
            .release_present
            .ok_or(ObservationError::Incomplete)?;
        result.insert("release_present".into(), release_present.to_string());
    }
    Ok(Some(result))
}

async fn operations(spec: &Spec) -> Result<Operations, ObservationError> {
    Operations::from_environment(spec).await
}

fn failed_mutation(
    error: ObservationError,
    observed: Result<Option<Row>, ObservationError>,
) -> Mutation {
    match observed {
        Ok(Some(row)) => Mutation::partial(row, error),
        Ok(None) | Err(_) => Mutation::failed(error),
    }
}

// A shared supervisor's TCP probe is ready before the gateway can assign
// sandboxes to it. Wait for the gateway's documented host count, never retry
// a CreateSandbox mutation. No credentials or public metrics listener needed.
async fn wait_for_supervisor(endpoint: &str) -> Result<(), ObservationError> {
    use std::time::Duration;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|_| ObservationError::Transport)?;
    let url = format!("{endpoint}/metrics");
    let attached = async || -> Option<bool> {
        let mut response = client
            .get(&url)
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > 4 * 1024 * 1024 {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        let count = std::str::from_utf8(&bytes)
            .ok()?
            .lines()
            .find_map(|line| line.strip_prefix("openshell_server_supervisor_hosts "))?;
        Some(count.trim().parse::<f64>().ok()? == 1.0)
    };
    // The chart initially creates an empty token Secret; kubelet projects
    // the gateway's first update on its next volume synchronization.
    tokio::time::timeout(Duration::from_secs(180), async {
        while attached().await != Some(true) {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }).await.map_err(|_| ObservationError::Backend(
        "the gateway did not report one attached shared supervisor within 180 seconds; check the supervisor and retry apply with the same state",
    ))
}

#[async_trait]
impl Backend for KubernetesBackend {
    async fn plan(&self, kind: &str, desired: &Row, prior: Option<&Row>) -> Result<(), Error> {
        let want = spec(kind, desired)?;
        if let Some(prior) = prior
            && spec(kind, prior)? != want
        {
            return Err(Error::Conflict(
                "managed Kubernetes target or identity changed; resources retained",
            ));
        }
        // A new deployment must not meet an object it would refuse at apply;
        // checking now stops the plan before any change is made.
        if prior.is_none() {
            operations(&want).await?.plan(&want).await?;
        }
        Ok(())
    }

    async fn read(
        &self,
        kind: &str,
        prior: &Row,
        removing: bool,
    ) -> Result<Option<Row>, ObservationError> {
        let spec = spec(kind, prior)?;
        let operations = operations(&spec).await?;
        let response = if removing {
            operations.read_for_removal(&spec, bound_id(prior)).await?
        } else {
            operations.read(&spec, bound_id(prior)).await?
        };
        let row = row(&spec, response)?;
        // Storage is retained: once recorded, it never reads as absent.
        if row.is_none() && kind == STORAGE_KIND && bound_id(prior).is_some() {
            return Err(ObservationError::Incomplete);
        }
        Ok(row)
    }

    async fn ensure(&self, kind: &str, desired: &Row) -> Mutation {
        let spec = match spec(kind, desired) {
            Ok(spec) => spec,
            Err(error) => return Mutation::failed(error),
        };
        let operations = match operations(&spec).await {
            Ok(operations) => operations,
            Err(error) => return Mutation::failed(error),
        };
        let result = async {
            let response = operations.ensure(&spec, bound_id(desired)).await?;
            if response.running == Some(true)
                && let Some(metrics) = operations.supervisor_metrics(&spec).await?
            {
                wait_for_supervisor(metrics.endpoint()).await?;
            }
            Ok(response)
        }
        .await;
        match result {
            Ok(response) => match row(&spec, response) {
                Ok(Some(row)) => Mutation::complete(row),
                Ok(None) => Mutation::failed(ObservationError::Incomplete),
                Err(error) => Mutation::failed(error),
            },
            Err(error) => {
                // A verified receipt may contain objects from a partially
                // completed create. Keep their binding so destroy can clean
                // them up, without retrying the mutation or hiding its error.
                let observed = operations
                    .read_for_removal(&spec, bound_id(desired))
                    .await
                    .and_then(|response| row(&spec, response));
                failed_mutation(error, observed)
            }
        }
    }

    async fn remove(
        &self,
        kind: &str,
        prior: &Row,
        destroying: bool,
    ) -> Result<(), ObservationError> {
        // Storage is retained, and the gateway is removed only by destroy.
        if kind == STORAGE_KIND || !destroying {
            return Err(ObservationError::BindingMismatch);
        }
        let spec = spec(kind, prior)?;
        operations(&spec)
            .await?
            .remove(&spec, bound_id(prior))
            .await
    }
}

/// Kubernetes platform resources and their planning rules.
pub(crate) fn definitions() -> [crate::Definition; 3] {
    use crate::{Protection, carry_prior, rerun_when_stopped};
    use nemoclaw_sdk::kubernetes::{ENVIRONMENT_FIELD, OIDC_FIELD, check_attribute};
    use nemoclaw_tofu::shape::Shape;
    let typed = |kind| {
        crate::services::schema_definition(kind)
            // Without a kubeconfig, NemoClaw uses the pod's service account
            // and both connection fields stay empty.
            .optional(&["kubeconfig_env", "context", ENVIRONMENT_FIELD, OIDC_FIELD])
            .structured(
                "environment",
                ENVIRONMENT_FIELD,
                Shape::List(Box::new(Shape::String)),
            )
            .structured("oidc", OIDC_FIELD, Shape::Json)
            .validate_attribute(|attribute, value| {
                check_attribute(attribute, value).map_err(Into::into)
            })
            .generated("owner", nemoclaw_backend::generate_owner)
            .generated("generation", nemoclaw_backend::generate_generation)
    };
    [
        typed(STORAGE_KIND)
            .computed("running", rerun_when_stopped)
            .protect(Protection::Always)
            .refuse_replacement()
            .keep_running_during_destroy(),
        typed(GATEWAY_KIND)
            .optional(&[INGRESS_FIELD])
            .structured(
                SERVICE_INGRESS.attribute,
                INGRESS_FIELD,
                SERVICE_INGRESS.shape.clone(),
            )
            .computed("running", rerun_when_stopped)
            .refuse_replacement(),
        typed(AUTH_KIND)
            .computed("running", rerun_when_stopped)
            .computed("release_present", carry_prior),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn waits_for_one_attached_shared_supervisor_before_sandbox_creation() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let server = crate::docker::fixture::Fixture::start_tcp(move |request| {
            assert_eq!(request.path, "/metrics");
            let hosts = match count.fetch_add(1, Ordering::Relaxed) {
                0 => 0,
                1 => 2,
                _ => 1,
            };
            Some((200, format!("# TYPE openshell_server_supervisor_hosts gauge\nopenshell_server_supervisor_hosts {hosts}\n").into_bytes()))
        }).await;
        wait_for_supervisor(&server.endpoint).await.unwrap();
        assert_eq!(calls.load(Ordering::Relaxed), 3);
    }

    fn spec_row(kind: &str) -> Row {
        target_row(
            kind,
            json!({
                "kubeconfig": {"env": "TEST_CLUSTER_CONFIG"}, "context": "selected", "namespace": "agents",
                "authentication": {"profile": "development"}
            }),
        )
    }

    /// The same resource without a kubeconfig: operations use the service
    /// account of the pod that runs NemoClaw.
    fn pod_row(kind: &str) -> Row {
        target_row(
            kind,
            json!({"namespace": "agents", "authentication": {"profile": "development"}}),
        )
    }

    fn target_row(kind: &str, kubernetes: serde_json::Value) -> Row {
        let spec: Spec = serde_json::from_value(json!({
            "layout": 1, "kind": kind, "name": "nc-0123456789abcdef-gateway",
            "owner": "11111111-1111-4111-8111-111111111111", "generation": "0123456789abcdef0123456789abcdef",
            "settings": {
                "target": {"kubernetes": kubernetes}
            }
        }))
        .unwrap();
        spec.row().unwrap()
    }

    fn fixture(kind: &str) -> Spec {
        Spec::from_row(kind, &spec_row(kind)).unwrap()
    }

    /// Recorded state for a bound `kind` resource.
    fn bound(kind: &str, observed: &[(&str, &str)]) -> crate::State {
        use tf_provider::value::Value;
        spec_row(kind)
            .into_iter()
            .map(|(name, value)| (name, Value::Value(value)))
            .chain(
                observed
                    .iter()
                    .map(|(name, value)| ((*name).into(), Value::Value((*value).into()))),
            )
            .collect()
    }

    #[test]
    fn an_empty_planned_identity_is_not_a_recorded_one() {
        assert_eq!(bound_id(&Row::new()), None);
        assert_eq!(bound_id(&Row::from([("id".into(), String::new())])), None);
        assert_eq!(
            bound_id(&Row::from([("id".into(), "uid-1".into())])),
            Some("uid-1")
        );
    }

    #[test]
    fn an_observation_without_running_is_incomplete() {
        let source = fixture(GATEWAY_KIND);
        let missing = Response {
            id: Some("uid-1".into()),
            running: None,
            ..Response::default()
        };
        assert_eq!(row(&source, missing), Err(ObservationError::Incomplete));
        let absent = Response::default();
        assert_eq!(row(&source, absent), Ok(None));
    }

    #[test]
    fn observations_report_every_attribute_including_an_omitted_environment() {
        for kind in [STORAGE_KIND, AUTH_KIND, GATEWAY_KIND] {
            let observed = row(
                &fixture(kind),
                Response {
                    id: Some("uid-1".into()),
                    running: Some(true),
                    release_present: Some(true),
                },
            )
            .unwrap()
            .unwrap();
            let definition = crate::resource_definition(kind).unwrap();
            for attribute in definition.attributes() {
                assert!(observed.contains_key(attribute), "{kind}.{attribute}");
            }
        }
    }

    /// A resource without a kubeconfig observes empty `kubeconfig_env` and
    /// `context`; the provider's adapter still accepts the refresh.
    #[tokio::test]
    async fn a_resource_without_a_kubeconfig_refreshes_completely() {
        use nemoclaw_tofu::{Backend, Mutation, ResourceAdapter};
        use tf_provider::{
            Diagnostics, Resource,
            value::{Value, ValueEmpty},
        };
        struct Observer(Row);
        #[async_trait::async_trait]
        impl Backend for Observer {
            async fn read(
                &self,
                _: &str,
                _: &Row,
                _: bool,
            ) -> Result<Option<Row>, ObservationError> {
                Ok(Some(self.0.clone()))
            }
            async fn ensure(&self, _: &str, _: &Row) -> Mutation {
                unreachable!("a refresh does not mutate resources")
            }
            async fn remove(&self, _: &str, _: &Row, _: bool) -> Result<(), ObservationError> {
                unreachable!("a refresh does not remove resources")
            }
        }
        for kind in [STORAGE_KIND, AUTH_KIND, GATEWAY_KIND] {
            let source = Spec::from_row(kind, &pod_row(kind)).unwrap();
            let observed = row(
                &source,
                Response {
                    id: Some("uid-1".into()),
                    running: Some(true),
                    release_present: Some(true),
                },
            )
            .unwrap()
            .unwrap();
            let state = observed
                .iter()
                .map(|(name, value)| (name.clone(), Value::Value(value.clone())))
                .collect();
            let adapter = ResourceAdapter::new(
                crate::resource_definition(kind).unwrap(),
                std::sync::Arc::new(Observer(observed)),
            );
            let mut diags = Diagnostics::default();
            adapter
                .read(
                    &mut diags,
                    state,
                    ValueEmpty::default(),
                    ValueEmpty::default(),
                )
                .await;
            assert!(diags.errors.is_empty(), "{kind}: {diags:?}");
        }
    }

    #[test]
    fn authentication_requires_an_independent_release_observation() {
        let source = fixture(AUTH_KIND);
        let missing = Response {
            id: Some("issuer-uid".into()),
            running: Some(true),
            release_present: None,
        };
        assert_eq!(row(&source, missing), Err(ObservationError::Incomplete));
        for present in [false, true] {
            let observed = row(
                &source,
                Response {
                    id: Some("issuer-uid".into()),
                    running: Some(true),
                    release_present: Some(present),
                },
            )
            .unwrap()
            .unwrap();
            assert_eq!(observed["release_present"], present.to_string());
        }
    }

    #[test]
    fn authentication_planning_preserves_only_refreshed_release_observation() {
        let definition = crate::resource_definition(AUTH_KIND).unwrap();
        for present in ["false", "true"] {
            let prior = bound(
                AUTH_KIND,
                &[
                    ("id", "issuer-uid"),
                    ("running", "true"),
                    ("release_present", present),
                ],
            );
            let mut proposed = prior.clone();
            proposed.insert("release_present".into(), tf_provider::value::Value::Unknown);
            let (planned, replacements) = crate::plan_update(&definition, &prior, proposed);
            assert_eq!(planned["release_present"], prior["release_present"]);
            assert!(replacements.is_empty());
        }
    }

    #[test]
    fn an_incomplete_apply_retains_a_verified_partial_binding_and_its_error() {
        let source = fixture(AUTH_KIND);
        let observed = row(
            &source,
            Response {
                id: Some("recorded-issuer-uid".into()),
                running: Some(false),
                release_present: Some(false),
            },
        );
        let mutation = failed_mutation(ObservationError::Permission, observed);
        assert_eq!(mutation.error(), Some(ObservationError::Permission));
        let state = mutation
            .state()
            .expect("retain the verified identity for teardown");
        assert_eq!(state["id"], "recorded-issuer-uid");
        assert_eq!(state["running"], "false");
        assert_eq!(state["namespace"], "agents");
        assert_eq!(state["kubeconfig_env"], "TEST_CLUSTER_CONFIG");
    }

    #[test]
    fn failed_or_absent_readback_never_invents_a_partial_binding() {
        for observed in [
            Ok(None),
            Err(ObservationError::Authentication),
            Err(ObservationError::Transport),
            Err(ObservationError::BindingMismatch),
            Err(ObservationError::Incomplete),
        ] {
            let mutation = failed_mutation(ObservationError::Permission, observed);
            assert!(mutation.state().is_none());
            assert_eq!(mutation.error(), Some(ObservationError::Permission));
        }
    }

    #[tokio::test]
    async fn a_changed_specification_is_never_planned_as_an_update() {
        let prior = spec_row(GATEWAY_KIND);
        let mut desired = spec_row(GATEWAY_KIND);
        desired.insert("namespace".into(), "elsewhere".into());
        assert!(matches!(
            KubernetesBackend::new()
                .plan(GATEWAY_KIND, &desired, Some(&prior))
                .await,
            Err(Error::Conflict(_))
        ));
        KubernetesBackend::new()
            .plan(GATEWAY_KIND, &prior, Some(&prior))
            .await
            .unwrap();
    }

    /// An applied deployment keeps the access it was applied with: switching
    /// between a kubeconfig and the pod's service account is refused in both
    /// directions, and the pod's own access plans as unchanged.
    #[tokio::test]
    async fn switching_between_a_kubeconfig_and_the_pods_service_account_is_refused() {
        let backend = KubernetesBackend::new();
        for kind in [STORAGE_KIND, AUTH_KIND, GATEWAY_KIND] {
            let (kubeconfig, pod) = (spec_row(kind), pod_row(kind));
            assert_eq!(pod["kubeconfig_env"], "");
            assert_eq!(pod["context"], "");
            for (prior, desired) in [(&kubeconfig, &pod), (&pod, &kubeconfig)] {
                assert!(
                    matches!(
                        backend.plan(kind, desired, Some(prior)).await,
                        Err(Error::Conflict(_))
                    ),
                    "{kind}: {} to {}",
                    prior["kubeconfig_env"],
                    desired["kubeconfig_env"]
                );
            }
            backend.plan(kind, &pod, Some(&pod)).await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_row_for_another_resource_type_is_refused() {
        let storage = spec_row(STORAGE_KIND);
        assert_eq!(
            spec("managed_gateway", &storage).err(),
            Some(ObservationError::BindingMismatch)
        );
    }

    #[tokio::test]
    async fn storage_is_never_removed_and_the_gateway_only_by_destroy() {
        let backend = KubernetesBackend::new();
        assert_eq!(
            backend
                .remove(STORAGE_KIND, &spec_row(STORAGE_KIND), true)
                .await,
            Err(ObservationError::BindingMismatch)
        );
        assert_eq!(
            backend
                .remove(GATEWAY_KIND, &spec_row(GATEWAY_KIND), false)
                .await,
            Err(ObservationError::BindingMismatch)
        );
    }
}
