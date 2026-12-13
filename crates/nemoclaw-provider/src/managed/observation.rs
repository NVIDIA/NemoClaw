// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use crate::config::ComputeDriver;
#[cfg(test)]
#[path = "observation_tests.rs"]
mod tests;

use super::{GATEWAY_DATA_PATH, GATEWAY_KIND, GENERATION_LABEL, OWNER_LABEL, Spec};
use crate::{Error, ObservationError, docker::Engine};
use bollard::models::{ContainerInspectResponse, NetworkInspect, Volume};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    time::Duration,
};
#[derive(Clone, Debug)]
pub struct RuntimeObservation {
    pub spec: Spec,
    pub id: String,
    pub container_id: String,
    pub data_path: String,
    pub running: bool,
    pub started_at: String,
    /// A verified legacy launch that needs a planned container replacement.
    pub storage_migration: String,
}
pub(crate) fn verify_labels(
    want: &HashMap<String, String>,
    actual: &HashMap<String, String>,
) -> Result<(), Error> {
    if want
        .iter()
        .any(|(key, value)| value.is_empty() || actual.get(key) != Some(value))
    {
        return Err(ObservationError::BindingMismatch.into());
    }
    Ok(())
}
pub(crate) fn verify_volume(
    spec: &Spec,
    volume: &Volume,
    data_root: Option<&str>,
) -> Result<(), Error> {
    let canonical = |path: &str| {
        path.starts_with('/')
            && path
                .split('/')
                .skip(1)
                .all(|part| !matches!(part, "" | "." | ".."))
    };
    let root = data_root
        .filter(|root| canonical(root))
        .ok_or(ObservationError::Incomplete)?;
    verify_labels(
        &[
            (OWNER_LABEL.into(), spec.owner.clone()),
            (GENERATION_LABEL.into(), spec.generation.clone()),
        ]
        .into(),
        &volume.labels,
    )?;
    if volume.name != spec.volume()
        || volume.created_at.as_ref().is_none_or(String::is_empty)
        || volume.driver != "local"
        || !volume.options.is_empty()
        || !canonical(&volume.mountpoint)
        || !volume.mountpoint.starts_with(&format!("{root}/volumes/"))
        || !volume.mountpoint.ends_with("/_data")
    {
        return Err(Error::Conflict(
            "managed persistent volume identity or configuration drifted",
        ));
    }
    Ok(())
}
pub(crate) fn verify_network(spec: &Spec, network: &NetworkInspect) -> Result<(), Error> {
    let labels = network
        .labels
        .as_ref()
        .ok_or(ObservationError::Incomplete)?;
    let ipam = network.ipam.as_ref().ok_or(ObservationError::Incomplete)?;
    let config = ipam.config.as_ref().ok_or(ObservationError::Incomplete)?;
    if labels.get(OWNER_LABEL) != Some(&spec.owner)
        || network.id.as_ref().is_none_or(String::is_empty)
        || network.name.as_ref() != Some(&spec.network())
        || network.driver.as_deref() != Some("bridge")
        || network.internal.unwrap_or(false)
        || network.enable_ipv6.unwrap_or(false)
        || ipam.driver.as_deref() != Some("default")
        || config.len() != 1
        || config[0].subnet.as_deref() != Some(spec.network_cidr())
        || config[0].gateway.as_deref() != Some(&spec.bridge()?)
    {
        return Err(Error::Conflict(
            "managed bridge identity, ownership or configuration drifted",
        ));
    }
    if spec.kind == GATEWAY_KIND {
        verify_labels(
            &[
                (OWNER_LABEL.into(), spec.owner.clone()),
                (GENERATION_LABEL.into(), spec.generation.clone()),
            ]
            .into(),
            labels,
        )?;
    }
    Ok(())
}
fn normalized(mut value: Value) -> Value {
    match &mut value {
        Value::Object(map) => {
            map.retain(|_, value| !value.is_null());
            for value in map.values_mut() {
                *value = normalized(value.take());
            }
        }
        Value::Array(values) => {
            for value in values {
                *value = normalized(value.take());
            }
        }
        _ => {}
    }
    value
}
fn list(value: &Value) -> Value {
    if value.is_null() {
        json!([])
    } else {
        normalized(value.clone())
    }
}
fn environment(values: Option<&[String]>) -> BTreeMap<&str, &str> {
    values
        .into_iter()
        .flatten()
        .map(|value| {
            let (key, value) = value.split_once('=').unwrap_or((value, ""));
            (key, value)
        })
        .collect()
}
pub(crate) fn verify_container(
    spec: &Spec,
    container: &ContainerInspectResponse,
    data_path: &str,
    image_env: Option<&[String]>,
    image_id: &str,
) -> Result<(), Error> {
    if container.id.as_ref().is_none_or(String::is_empty)
        || container
            .state
            .as_ref()
            .and_then(|state| state.running)
            .is_none()
    {
        return Err(ObservationError::Incomplete.into());
    }
    let config = container
        .config
        .as_ref()
        .ok_or(ObservationError::Incomplete)?;
    let host = container
        .host_config
        .as_ref()
        .ok_or(ObservationError::Incomplete)?;
    verify_labels(
        &spec.labels()?,
        config.labels.as_ref().ok_or(ObservationError::Incomplete)?,
    )?;
    let expected = spec.container(data_path)?;
    let expected_host = expected
        .host_config
        .as_ref()
        .expect("compiled host configuration");
    if container
        .name
        .as_deref()
        .map(|name| name.trim_start_matches('/'))
        != Some(&spec.name)
        || container.image.as_deref() != Some(image_id)
        || config.image != expected.image
        || config.user.as_deref().unwrap_or("") != expected.user.as_deref().unwrap_or("")
        || config.entrypoint.as_deref().unwrap_or(&[])
            != expected.entrypoint.as_deref().unwrap_or(&[])
        || config.cmd.as_deref().unwrap_or(&[]) != expected.cmd.as_deref().unwrap_or(&[])
        || host.network_mode != expected_host.network_mode
        || host.privileged.unwrap_or(false)
        || !host.cap_add.as_ref().is_none_or(Vec::is_empty)
        || host.auto_remove.unwrap_or(false)
        || host.pid_mode.as_deref().unwrap_or("") != expected_host.pid_mode.as_deref().unwrap_or("")
        || (if host.ipc_mode.as_deref().is_none_or(|m| m.is_empty()) {
            "private"
        } else {
            host.ipc_mode.as_deref().unwrap()
        }) != expected_host.ipc_mode.as_deref().unwrap_or("private")
        || !host.devices.as_ref().is_none_or(Vec::is_empty)
        || host.memory.unwrap_or(0) != expected_host.memory.unwrap_or(0)
        || host.memory_swap.unwrap_or(0) != expected_host.memory_swap.unwrap_or(0)
    {
        return Err(Error::Conflict(
            "managed container configuration or memory protection drifted",
        ));
    }
    if spec.kind == crate::managed::GATEWAY_KIND && spec.compute_driver == ComputeDriver::Docker {
        let address = container
            .network_settings
            .as_ref()
            .and_then(|settings| settings.networks.as_ref())
            .and_then(|networks| networks.get(&spec.network()))
            .and_then(|endpoint| endpoint.ip_address.as_deref());
        if address != Some(spec.gateway_address()?.as_str()) {
            return Err(Error::Conflict("managed gateway address drifted"));
        }
    }
    let actual = serde_json::to_value(host).map_err(|_| ObservationError::Incomplete)?;
    let expected_json = serde_json::to_value(expected_host).expect("host serialization");
    for field in ["CapDrop", "SecurityOpt", "DeviceRequests", "Ulimits"] {
        if list(&actual[field]) != list(&expected_json[field]) {
            return Err(Error::Conflict(
                "managed runtime limits or protection drifted",
            ));
        }
    }
    if normalized(actual["PortBindings"].clone())
        .as_object()
        .filter(|map| !map.is_empty())
        != normalized(expected_json["PortBindings"].clone())
            .as_object()
            .filter(|map| !map.is_empty())
    {
        return Err(Error::Conflict("managed port binding drifted"));
    }
    let restart = host
        .restart_policy
        .as_ref()
        .ok_or(ObservationError::Incomplete)?;
    if restart.name != expected_host.restart_policy.as_ref().unwrap().name
        || restart.maximum_retry_count.unwrap_or(0) != 0
    {
        return Err(Error::Conflict("managed runtime restart policy drifted"));
    }
    let mut expected_env = environment(image_env);
    expected_env.extend(environment(expected.env.as_deref()));
    if environment(config.env.as_deref()) != expected_env {
        return Err(Error::Conflict("managed runtime environment drifted"));
    }
    let mounts = container
        .mounts
        .as_ref()
        .ok_or(ObservationError::Incomplete)?;
    let desired = expected_host.mounts.as_ref().expect("compiled mounts");
    if mounts.len() != desired.len() {
        return Err(Error::Conflict("managed runtime mounts drifted"));
    }
    for wanted in desired {
        if !mounts.iter().any(|actual| {
            actual.typ.as_ref().map(ToString::to_string)
                == wanted.typ.as_ref().map(ToString::to_string)
                && actual.destination == wanted.target
                && actual.rw == Some(!wanted.read_only.unwrap_or(false))
                && if wanted
                    .typ
                    .as_ref()
                    .is_some_and(|kind| kind.to_string() == "volume")
                {
                    actual.name == wanted.source
                } else {
                    actual.source == wanted.source
                }
        }) {
            return Err(Error::Conflict(
                "managed persistent storage binding drifted",
            ));
        }
    }
    Ok(())
}
impl Engine {
    /// Observe application readiness through the Docker provider's current ID.
    /// Persistent storage validation is separate from disposable compute identity.
    pub async fn observe_service(
        &self,
        spec: &Spec,
        id: &str,
    ) -> Result<Option<RuntimeObservation>, Error> {
        spec.validate_runtime()?;
        if spec.process.is_none() || id.is_empty() {
            return Err(Error::State(
                "service readiness requires a provider container identity",
            ));
        }
        if self.endpoint() != spec.engine() {
            return Err(Error::Conflict(
                "service engine differs from its explicit specification",
            ));
        }
        let work = async {
            let Some(container) = self.container(id).await? else {
                return Ok(None);
            };
            let container_id = container
                .id
                .filter(|value| !value.is_empty())
                .ok_or(ObservationError::Incomplete)?;
            if container_id != id
                || container
                    .name
                    .as_deref()
                    .map(|name| name.trim_start_matches('/'))
                    != Some(spec.name.as_str())
            {
                return Err(ObservationError::BindingMismatch.into());
            }
            let state = container.state.ok_or(ObservationError::Incomplete)?;
            Ok(Some(RuntimeObservation {
                spec: spec.clone(),
                id: container_id.clone(),
                container_id,
                data_path: "/data".into(),
                storage_migration: String::new(),
                running: state.running.ok_or(ObservationError::Incomplete)?,
                started_at: state
                    .started_at
                    .filter(|value| !value.is_empty())
                    .ok_or(ObservationError::Incomplete)?,
            }))
        };
        tokio::time::timeout(Duration::from_secs(20), work)
            .await
            .map_err(|_| ObservationError::Transport)?
    }

    pub async fn observe_gateway(
        &self,
        spec: &Spec,
        id: &str,
    ) -> Result<Option<RuntimeObservation>, Error> {
        if spec.kind != GATEWAY_KIND || spec.process.is_some() {
            return Err(Error::Conflict(
                "service compute is observed through its Docker provider ID",
            ));
        }
        spec.validate_runtime()?;
        if self.endpoint() != spec.engine() {
            return Err(Error::Conflict(
                "runtime engine differs from its explicit specification",
            ));
        }
        let work = async {
            let info = self.info().await?;
            let container = self.managed_container(spec, &spec.name).await?;
            let volume = self.volume(&spec.volume()).await?;
            let network = self.network(&spec.network()).await?;
            if container.is_none() && volume.is_none() && network.is_none() {
                return if id.is_empty() {
                    Ok(None)
                } else {
                    Err(Error::Conflict(
                        "bound managed runtime disappeared; automatic replacement forbidden",
                    ))
                };
            }
            if container.is_none() && (volume.is_some() || network.is_some()) {
                if let Some(volume) = &volume {
                    verify_volume(spec, volume, info.docker_root_dir.as_deref())?;
                }
                if let Some(network) = &network {
                    verify_network(spec, network)?;
                }
                return Err(if id.is_empty() {
                    Error::PartialRuntime
                } else {
                    Error::Conflict(
                        "bound container missing; persistent data retained and recreation forbidden",
                    )
                });
            }
            let container = container.ok_or(ObservationError::Incomplete)?;
            let volume = volume.ok_or(ObservationError::Incomplete)?;
            let network = network.ok_or(ObservationError::Incomplete)?;
            verify_volume(spec, &volume, info.docker_root_dir.as_deref())?;
            verify_network(spec, &network)?;
            let image = self
                .image(
                    container
                        .image
                        .as_deref()
                        .ok_or(ObservationError::Incomplete)?,
                )
                .await?
                .ok_or(ObservationError::Incomplete)?;
            let image_config = image.config.as_ref().ok_or(ObservationError::Incomplete)?;
            let image_id = image
                .id
                .as_deref()
                .filter(|id| !id.is_empty())
                .ok_or(ObservationError::Incomplete)?;
            let data_path =
                if spec.compute_driver == ComputeDriver::Podman
                    && container.mounts.iter().flatten().any(|mount| {
                        mount.destination.as_deref() == Some(volume.mountpoint.as_str())
                    })
                {
                    &volume.mountpoint
                } else {
                    GATEWAY_DATA_PATH
                };
            verify_container(
                spec,
                &container,
                data_path,
                image_config.env.as_deref(),
                image_id,
            )?;
            let container_id = container.id.ok_or(ObservationError::Incomplete)?;
            let mut actual = format!(
                "{}/{}/{}/{}",
                spec.binding_namespace(info.id.as_deref(), network.id.as_deref())?,
                container_id,
                volume.created_at.ok_or(ObservationError::Incomplete)?,
                network.id.ok_or(ObservationError::Incomplete)?
            );
            // The configuration file is written before each start from this
            // specification; a change to it replaces the container.
            let signing = self
                .read_file(
                    &container_id,
                    &format!("{GATEWAY_DATA_PATH}/tls/jwt/public.pem"),
                    128 << 10,
                )
                .await?
                .ok_or(ObservationError::Incomplete)?;
            let encryption = self
                .read_file(
                    &container_id,
                    &format!(
                        "{GATEWAY_DATA_PATH}/state/openshell/gateway/credentials/key-encryption-key.bin"
                    ),
                    32,
                )
                .await?
                .ok_or(ObservationError::Incomplete)?;
            actual = gateway_identity(&actual, &signing, &encryption)?;
            if !id.is_empty() && id != actual {
                return Err(ObservationError::BindingMismatch.into());
            }
            let state = container.state.ok_or(ObservationError::Incomplete)?;
            Ok(Some(RuntimeObservation {
                spec: spec.clone(),
                id: actual,
                container_id,
                data_path: GATEWAY_DATA_PATH.into(),
                running: state.running.ok_or(ObservationError::Incomplete)?,
                started_at: state.started_at.unwrap_or_default(),
                storage_migration: if spec.compute_driver == ComputeDriver::Podman
                    && data_path == GATEWAY_DATA_PATH
                {
                    "sandbox storage is not exposed at the engine host path".into()
                } else {
                    String::new()
                },
            }))
        };
        tokio::time::timeout(Duration::from_secs(20), work)
            .await
            .map_err(|_| ObservationError::Transport)?
    }
    pub async fn observe_gateway_removal(
        &self,
        spec: &Spec,
        id: &str,
    ) -> Result<Option<RuntimeObservation>, Error> {
        if spec.kind != GATEWAY_KIND || spec.process.is_some() {
            return Err(Error::Conflict(
                "service compute is observed through its Docker provider ID",
            ));
        }
        spec.validate_runtime()?;
        if id.is_empty() {
            return Err(Error::Conflict(
                "runtime deletion requires an established identity",
            ));
        }
        let info = self.info().await?;
        let network = if spec.compute_driver == ComputeDriver::Podman {
            let network = self
                .network(&spec.network())
                .await?
                .ok_or(ObservationError::Incomplete)?;
            verify_network(spec, &network)?;
            Some(network)
        } else {
            None
        };
        if !id.starts_with(&format!(
            "{}/",
            spec.binding_namespace(
                info.id.as_deref(),
                network.as_ref().and_then(|n| n.id.as_deref())
            )?
        )) {
            return Err(ObservationError::BindingMismatch.into());
        }
        match self.observe_gateway(spec, "").await {
            Err(Error::PartialRuntime) => Ok(None),
            Ok(Some(observed)) if observed.id != id => {
                Err(ObservationError::BindingMismatch.into())
            }
            result => result,
        }
    }
}

fn gateway_identity(base: &str, signing: &[u8], encryption: &[u8]) -> Result<String, Error> {
    if signing.is_empty() {
        return Err(Error::Conflict("gateway signing identity is unobservable"));
    }
    if encryption.len() != 32 {
        return Err(Error::Conflict(
            "gateway credential encryption key is unobservable; restart forbidden",
        ));
    }
    let digest = |bytes: &[u8]| -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    };
    Ok(format!("{base}/{}/{}", digest(signing), digest(encryption)))
}
