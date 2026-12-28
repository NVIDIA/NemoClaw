// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::GATEWAY_STORAGE_KIND;
use super::{GATEWAY_KIND, Spec, Storage};
use crate::{
    Error, ObservationError,
    backend::{Backend, Mutation, Row},
    docker::Engine,
};
pub struct ManagedBackend {
    engine: Engine,
    storage_kind: Option<&'static str>,
}
impl ManagedBackend {
    pub fn new(engine: Engine) -> Self {
        Self {
            engine,
            storage_kind: None,
        }
    }
    pub(crate) fn storage(engine: Engine, storage_kind: &'static str) -> Self {
        Self {
            engine,
            storage_kind: Some(storage_kind),
        }
    }
    pub fn supports(kind: &str) -> bool {
        matches!(kind, GATEWAY_KIND | GATEWAY_STORAGE_KIND)
    }
    async fn observe(
        &self,
        kind: &str,
        row: &Row,
        apply: bool,
        removing: bool,
    ) -> Result<Option<Row>, Error> {
        if !Self::supports(kind) && self.storage_kind != Some(kind) {
            return Err(ObservationError::BindingMismatch.into());
        }
        if self.engine.endpoint() != connection_endpoint(kind, row)? {
            return Err(ObservationError::BindingMismatch.into());
        }
        let id = row.get("id").map(String::as_str).unwrap_or("");
        let storage = if self.storage_kind == Some(kind) {
            Some(Storage::from_row(row)?)
        } else {
            None
        };
        let mut result = match &storage {
            Some(storage) => storage.row()?,
            None => gateway_row(kind, row)?,
        };
        for attribute in [
            "image_pull_policy",
            nemoclaw_sdk::managed::CONFIG_ATTRIBUTE,
            nemoclaw_sdk::managed::TELEMETRY_ATTRIBUTE,
        ] {
            if let Some(value) = row.get(attribute) {
                result.insert(attribute.into(), value.clone());
            }
        }
        let identity = if let Some(spec) = storage {
            let engine = &self.engine;
            if apply {
                Some(super::ensure_storage(&spec, engine, id).await?)
            } else {
                super::observe_storage(&spec, engine, id).await?
            }
        } else {
            let spec = configured_specification(kind, row)?;
            let engine = &self.engine;
            if kind == GATEWAY_STORAGE_KIND {
                engine
                    .gateway_storage_binding(&spec, id, apply)
                    .await?
                    .map(|(id, mountpoint)| {
                        result.insert("data_path".into(), super::GATEWAY_DATA_PATH.into());
                        result.insert("mountpoint".into(), mountpoint);
                        id
                    })
            } else {
                let observed = if apply {
                    Some(engine.ensure_gateway(&spec, id).await?)
                } else if removing {
                    engine.observe_gateway_removal(&spec, id).await?
                } else {
                    engine.observe_gateway(&spec, id).await?
                };
                observed.map(|observed| {
                    result.insert("running".into(), observed.running.to_string());
                    result.insert("storage_migration".into(), observed.storage_migration);
                    observed.id
                })
            }
        };
        Ok(identity.map(|id| {
            result.insert("id".into(), id);
            result
        }))
    }
}
/// The configured gateway attributes an observation reports. Observations
/// report every field, so Docker gateway storage reports its omitted
/// endpoint as empty.
fn gateway_row(kind: &str, row: &Row) -> Result<Row, Error> {
    let mut result = specification(kind, row)?.gateway_row(kind)?;
    result.entry("endpoint".into()).or_default();
    Ok(result)
}
fn specification(kind: &str, row: &Row) -> Result<Spec, Error> {
    if !ManagedBackend::supports(kind) {
        return Err(ObservationError::BindingMismatch.into());
    }
    Spec::from_gateway_row(kind, row)
}
fn configured_specification(kind: &str, row: &Row) -> Result<Spec, Error> {
    let mut spec = specification(kind, row)?;
    let policy = crate::config::ImagePullPolicy::from_row(row)?;
    if let Some(process) = &mut spec.process {
        process.image_pull_policy = policy;
    } else if let Some(local) = spec.gateway.target.local_mut() {
        local.image_pull_policy = policy;
    }
    Ok(spec)
}
fn diagnostic(error: &Error) -> ObservationError {
    match error {
        Error::Observation(error) => error.clone(),
        Error::State(message) | Error::Conflict(message) => ObservationError::Backend(message),
        Error::PartialRuntime => ObservationError::Backend(
            "managed container is absent but owned persistent resources remain",
        ),
        _ => ObservationError::Incomplete,
    }
}
#[async_trait::async_trait]
impl Backend for ManagedBackend {
    async fn plan(&self, kind: &str, desired: &Row, prior: Option<&Row>) -> Result<(), Error> {
        if kind != GATEWAY_KIND {
            if prior.is_none() {
                match self.observe(kind, desired, false, false).await {
                    Err(Error::PartialRuntime) => {}
                    other => {
                        other?;
                    }
                }
                // Apply creates the gateway network with the storage, after the
                // first plan has bound the deployment, so check its subnet here.
                if kind == GATEWAY_STORAGE_KIND {
                    let spec = configured_specification(kind, desired)?;
                    tokio::time::timeout(
                        std::time::Duration::from_secs(30),
                        self.engine.check_planned_network(&spec),
                    )
                    .await
                    .map_err(|_| Error::State("runtime prerequisite observation timed out"))??;
                }
            }
            return Ok(());
        }
        let want = configured_specification(kind, desired)?;
        want.validate_runtime()?;
        let old = prior
            .map(|row| specification(kind, row))
            .transpose()?
            .unwrap_or_else(|| want.clone());
        if self.engine.endpoint() != want.engine()
            || old.owner != want.owner
            || old.generation != want.generation
            || old.name != want.name
            || old.engine() != want.engine()
        {
            return Err(ObservationError::BindingMismatch.into());
        }
        if prior.is_some_and(|row| row.get("id").is_none_or(String::is_empty)) {
            return Err(ObservationError::Incomplete.into());
        }

        let work = async {
            if prior.is_none()
                && let Some(container) = self.engine.managed_container(&want, &want.name).await?
            {
                // Core also sends a null prior when planning replacement. Check
                // ownership here without comparing the old process configuration.
                super::observation::verify_labels(
                    &[
                        (super::OWNER_LABEL.into(), want.owner.clone()),
                        (super::GENERATION_LABEL.into(), want.generation.clone()),
                    ]
                    .into(),
                    container
                        .config
                        .as_ref()
                        .and_then(|config| config.labels.as_ref())
                        .ok_or(ObservationError::Incomplete)?,
                )?;
            }
            self.engine.check_planned_network(&want).await?;
            self.engine.check_planned_image(&want).await
        };
        tokio::time::timeout(std::time::Duration::from_secs(30), work)
            .await
            .map_err(|_| Error::State("runtime prerequisite observation timed out"))?
    }

    async fn read(
        &self,
        kind: &str,
        prior: &Row,
        removing: bool,
    ) -> Result<Option<Row>, ObservationError> {
        self.observe(kind, prior, false, removing)
            .await
            .map_err(|error| diagnostic(&error))
    }
    async fn ensure(&self, kind: &str, desired: &Row) -> Mutation {
        match self.observe(kind, desired, true, false).await {
            Ok(Some(row)) => Mutation::complete(row),
            Ok(None) => Mutation::failed(ObservationError::Incomplete),
            Err(error) => Mutation::failed(diagnostic(&error)),
        }
    }
    async fn remove(
        &self,
        kind: &str,
        prior: &Row,
        destroying: bool,
    ) -> Result<(), ObservationError> {
        if self.engine.endpoint() != connection_endpoint(kind, prior)? {
            return Err(ObservationError::BindingMismatch);
        }
        if kind != GATEWAY_KIND {
            return Err(ObservationError::Backend(
                "persistent storage deletion is forbidden",
            ));
        }
        let spec = specification(kind, prior).map_err(|error| diagnostic(&error))?;
        let id = prior
            .get("id")
            .filter(|id| !id.is_empty())
            .ok_or(ObservationError::Incomplete)?;
        let engine = &self.engine;
        if destroying {
            engine.remove_gateway(&spec, id).await
        } else {
            engine.replace_gateway(&spec, id).await
        }
        .map_err(|error| diagnostic(&error))
    }
}

/// Extract connection selection before constructing the resource backend.
pub fn connection_endpoint(kind: &str, row: &Row) -> Result<String, ObservationError> {
    if ManagedBackend::supports(kind) {
        return specification(kind, row)
            .map(|spec| spec.engine().to_owned())
            .map_err(|error| diagnostic(&error));
    }
    let Some(encoded) = row.get("spec") else {
        return Storage::from_row(row)
            .map(|storage| storage.engine)
            .map_err(|error| diagnostic(&error));
    };
    if let Ok(spec) = serde_json::from_str::<Spec>(encoded) {
        if spec.kind != kind {
            return Err(ObservationError::BindingMismatch);
        }
        spec.validate().map_err(|error| diagnostic(&error))?;
        Ok(spec.engine().to_owned())
    } else {
        Err(ObservationError::Incomplete)
    }
}

/// Select the resource's execution target before observing or mutating it.
pub fn runtime_engine(
    connections: &crate::docker::Connections,
    kind: &str,
    row: &Row,
) -> Result<Engine, Error> {
    let endpoint = connection_endpoint(kind, row)?;
    let service = row
        .get("spec")
        .and_then(|encoded| serde_json::from_str::<Spec>(encoded).ok())
        .is_some_and(|spec| spec.process.is_some());
    if service {
        service_engine(connections, &endpoint)
    } else {
        connections.resolve(&endpoint)
    }
}

/// Apply the same explicit host-observer selection to resource and group checks.
pub(crate) fn service_engine(
    connections: &crate::docker::Connections,
    endpoint: &str,
) -> Result<Engine, Error> {
    let engine = connections.resolve(endpoint)?;
    if engine.endpoint().starts_with("ssh://") && !engine.host_observer_explicit {
        return Ok(engine.with_host_observer(std::sync::Arc::new(crate::hardware::SshHost)));
    }
    Ok(engine)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docker::fixture::Fixture;
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    #[test]
    fn observations_report_every_gateway_attribute_for_both_drivers() {
        let fixtures: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("reference.json")).unwrap();
        let gateway: Spec = serde_json::from_str(fixtures[0]["spec"].as_str().unwrap()).unwrap();
        for driver in [
            nemoclaw_sdk::config::ComputeDriver::Docker,
            nemoclaw_sdk::config::ComputeDriver::Podman,
        ] {
            let mut gateway = gateway.clone();
            gateway.compute_driver = driver;
            let local = gateway.gateway.local().unwrap().clone();
            gateway.gateway.target = match driver {
                nemoclaw_sdk::config::ComputeDriver::Podman => {
                    nemoclaw_sdk::config::ManagedTarget::Podman(local)
                }
                _ => nemoclaw_sdk::config::ManagedTarget::Docker(local),
            };
            for (kind, spec) in [
                (GATEWAY_KIND, gateway.clone()),
                (GATEWAY_STORAGE_KIND, gateway.storage()),
            ] {
                let observed = gateway_row(kind, &spec.gateway_row(kind).unwrap()).unwrap();
                let definition = crate::resource_definition(kind).unwrap();
                for attribute in definition.attributes() {
                    // The observation adds the identity and acquisition policy.
                    if !definition.is_computed(attribute)
                        && !matches!(attribute, "id" | "image_pull_policy")
                        && attribute != nemoclaw_sdk::managed::CONFIG_ATTRIBUTE
                    {
                        assert!(
                            observed.contains_key(attribute),
                            "{driver:?} {kind}.{attribute}"
                        );
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn shared_backend_preserves_storage_identity_and_diagnostics_without_recreation() {
        let response = Arc::new(Mutex::new((404, json!({}))));
        let state = response.clone();
        let fixture = Fixture::engine(move |request| {
            assert_eq!(
                request.method, "GET",
                "observation or rejection mutated Docker"
            );
            let (code, body) = if request.path == "/info" {
                (
                    200,
                    json!({"ID":"engine","DockerRootDir":"/var/lib/docker"}),
                )
            } else {
                state.lock().unwrap().clone()
            };
            Some((code, serde_json::to_vec(&body).unwrap()))
        })
        .await;
        let storage = Storage {
            name: "nc-0123456789abcdef-inference-data".into(),
            owner: "302ff5e1-088d-42ce-959f-4ff4c3570c13".into(),
            generation: "b".repeat(32),
            engine: fixture.endpoint.clone(),
        };
        let mut row = storage.row().unwrap();
        row.insert("id".into(), String::new());
        const STORAGE_KIND: &str = "test_storage";
        let backend =
            ManagedBackend::storage(Engine::connect(&fixture.endpoint).unwrap(), STORAGE_KIND);
        assert_eq!(backend.read(STORAGE_KIND, &row, false).await.unwrap(), None);
        *response.lock().unwrap() = (
            200,
            json!({"Name":storage.name,"Driver":"local","CreatedAt":"created","Labels":{super::super::OWNER_LABEL:storage.owner,super::super::GENERATION_LABEL:storage.generation},"Options":{},"Scope":"local","Mountpoint":"/var/lib/docker/volumes/data/_data"}),
        );
        row = backend
            .read(STORAGE_KIND, &row, false)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            row["id"],
            "engine/nc-0123456789abcdef-inference-data/created"
        );
        assert_eq!(
            backend
                .ensure(STORAGE_KIND, &row)
                .await
                .into_parts()
                .0
                .unwrap(),
            row
        );
        for code in [401, 403, 500, 404] {
            response.lock().unwrap().0 = code;
            assert!(backend.read(STORAGE_KIND, &row, false).await.is_err());
            assert!(backend.ensure(STORAGE_KIND, &row).await.error().is_some());
            assert!(backend.remove(STORAGE_KIND, &row, true).await.is_err());
        }
        response.lock().unwrap().0 = 200;
        response.lock().unwrap().1["Labels"][super::super::OWNER_LABEL] = json!("foreign");
        assert!(backend.read(STORAGE_KIND, &row, false).await.is_err());
        assert!(backend.ensure(STORAGE_KIND, &row).await.error().is_some());
    }
}
