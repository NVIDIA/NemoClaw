// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
#[cfg(test)]
#[path = "mutation_tests.rs"]
mod tests;

use super::{
    GATEWAY_DATA_PATH, GATEWAY_KIND, RuntimeObservation, Spec,
    observation::{verify_network, verify_volume},
};
use crate::{Error, ObservationError, config::ComputeDriver, docker::Engine};
use bollard::{
    models::{NetworkCreateRequest, NetworkInspect, VolumeCreateRequest},
    query_parameters::{CreateContainerOptions, CreateImageOptions, StopContainerOptions},
};
use futures_util::StreamExt;
use serde_json::json;

const MISSING_IMAGE: &str = "image is absent from the selected engine and imagePullPolicy is Never; load the pinned image there or allow pulling";

fn image_pull_policy(spec: &Spec) -> crate::config::ImagePullPolicy {
    spec.gateway.image_pull_policy().unwrap_or_default()
}
impl Engine {
    pub async fn ensure_gateway(&self, spec: &Spec, id: &str) -> Result<RuntimeObservation, Error> {
        if spec.kind != GATEWAY_KIND || spec.process.is_some() {
            return Err(Error::Conflict(
                "service lifecycle belongs to the Docker provider",
            ));
        }
        let observed = match self.observe_gateway(spec, id).await {
            Err(Error::PartialRuntime) => None,
            result => result?,
        };
        if let Some(observed) = &observed
            && observed.running
        {
            return Ok(observed.clone());
        }
        if observed.is_some() {
            self.ensure_image(spec).await?;
        }
        if observed.is_none() {
            if !id.is_empty() {
                return Err(Error::Conflict("bound runtime missing; resources retained"));
            }
            self.ensure_image(spec).await?;
            self.ensure_network(spec).await?;
            let mut volume = self.volume(&spec.volume()).await?;
            if volume.is_none() {
                self.api
                    .create_volume(VolumeCreateRequest {
                        name: Some(spec.volume()),
                        driver: Some("local".into()),
                        labels: Some(spec.labels()?),
                        ..Default::default()
                    })
                    .await
                    .map_err(|error| self.remote(&error))?;
                volume = self.volume(&spec.volume()).await?;
            }
            let volume = volume.ok_or(ObservationError::Incomplete)?;
            verify_volume(spec, &volume, self.info().await?.docker_root_dir.as_deref())?;
            let data_path = if spec.compute_driver == ComputeDriver::Podman {
                &volume.mountpoint
            } else {
                GATEWAY_DATA_PATH
            };
            let created = self
                .api
                .create_container(
                    Some(CreateContainerOptions {
                        name: Some(spec.name.clone()),
                        ..Default::default()
                    }),
                    spec.container(data_path)?,
                )
                .await
                .map_err(|error| self.remote(&error))?;
            if created.id.is_empty() {
                return Err(ObservationError::Incomplete.into());
            }
        }
        // Start only the freshly observed immutable container ID. A lost create
        // or start reply is reconciled by the next explicit apply, never retried.
        let observed = self
            .observe_gateway(spec, id)
            .await?
            .ok_or(Error::Conflict(
                "runtime changed before start; retained for inspection",
            ))?;
        if !observed.running {
            // The configuration file belongs to the container, not to storage:
            // write it before each start so it always matches this
            // specification. A changed configuration replaces the container.
            let config = spec.gateway_config(GATEWAY_DATA_PATH)?;
            self.write_files(
                &observed.container_id,
                GATEWAY_DATA_PATH,
                &[("gateway.toml", config.as_bytes(), 0o600)],
            )
            .await?;
            self.api
                .start_container(&observed.container_id, None)
                .await
                .map_err(|error| self.remote(&error))?;
        }
        self.observe_gateway(spec, id).await?.ok_or(Error::Conflict(
            "cannot observe the runtime after starting it; keep the state directory and run apply again with the same configuration",
        ))
    }
    pub(crate) async fn ensure_image(&self, spec: &Spec) -> Result<(), Error> {
        let image = self
            .acquire_image(spec.image(), image_pull_policy(spec))
            .await?;
        self.validate_runtime_image(&image).await
    }
    /// Inspect the pinned local image without pulling. Apply validates it again
    /// after acquisition, including images that are absent during planning.
    pub(crate) async fn check_planned_image(&self, spec: &Spec) -> Result<(), Error> {
        match self.image(spec.image()).await? {
            Some(image) => self.validate_runtime_image(&image).await,
            None if image_pull_policy(spec) == crate::config::ImagePullPolicy::Never => {
                Err(Error::Conflict(MISSING_IMAGE))
            }
            None => Ok(()),
        }
    }
    async fn validate_runtime_image(
        &self,
        image: &bollard::models::ImageInspect,
    ) -> Result<(), Error> {
        let engine = self.info().await?;
        if image.id.as_ref().is_none_or(String::is_empty)
            || !gateway_architecture_matches(
                image.architecture.as_deref(),
                engine.architecture.as_deref(),
            )
            || image.os.as_deref() != Some("linux")
        {
            return Err(Error::Conflict(
                "runtime image is unavailable or incompatible with the execution target",
            ));
        }
        Ok(())
    }
    pub(crate) async fn acquire_image(
        &self,
        reference: &str,
        policy: crate::config::ImagePullPolicy,
    ) -> Result<bollard::models::ImageInspect, Error> {
        use crate::config::ImagePullPolicy;
        let mut image = self.image(reference).await?;
        if policy == ImagePullPolicy::Always
            || (policy == ImagePullPolicy::IfNotPresent && image.is_none())
        {
            self.pull_image(reference).await?;
            image = self.image(reference).await?;
        }
        image.ok_or(Error::Conflict(MISSING_IMAGE))
    }
    pub(crate) async fn pull_image(&self, image: &str) -> Result<(), Error> {
        use crate::{
            ByteProgress, DownloadPhase,
            download::{Reporter, layer_id},
        };
        let mut progress = Reporter::new(image);
        let options = CreateImageOptions {
            from_image: Some(image.into()),
            ..Default::default()
        };
        let mut stream = self.api.create_image(Some(options), None, None);
        while let Some(event) = stream.next().await {
            let event = event.map_err(|error| match &error {
                bollard::errors::Error::DockerStreamError { error: message }
                    // The classic image store fails to register a layer and the containerd
                    // image store fails to extract it.
                    if (message.starts_with("failed to register layer:")
                        || message.contains("failed to extract layer "))
                        && message.ends_with("no space left on device") =>
                {
                    Error::Conflict(
                        "image pull failed: no space left on device while writing a layer. Check engine storage, free space on the engine host, and retry the pull",
                    )
                }
                _ => self.remote(&error),
            })?;
            if event.error_detail.is_some() {
                return Err(Error::Conflict(
                    "pinned image pull failed; inspect retained engine state",
                ));
            }
            // Never forward registry text. Only known phases and digest-like IDs
            // are progress; authoritative errors continue through the pull result.
            let phase = match event.status.as_deref() {
                Some("Downloading") => Some(DownloadPhase::Downloading),
                Some("Extracting") => Some(DownloadPhase::Extracting),
                Some("Verifying Checksum") => Some(DownloadPhase::Verifying),
                Some("Pull complete" | "Already exists") => Some(DownloadPhase::Complete),
                _ => None,
            };
            if let (Some(phase), Some(layer)) = (phase, layer_id(event.id.as_deref())) {
                let bytes = event.progress_detail.and_then(|detail| {
                    Some(ByteProgress {
                        completed: u64::try_from(detail.current?).ok()?,
                        total: detail
                            .total
                            .and_then(|total| u64::try_from(total).ok())
                            .filter(|total| *total > 0),
                    })
                });
                progress.report(Some(layer), phase, bytes);
            }
        }
        if self.image(image).await?.is_none() {
            return Err(Error::Conflict("pinned image pull incomplete"));
        }
        progress.complete();
        Ok(())
    }
    /// Validate the gateway network and check its subnet before creation.
    pub(crate) async fn check_planned_network(&self, spec: &Spec) -> Result<(), Error> {
        self.checked_network(spec).await?;
        Ok(())
    }
    /// Observe an owned network, or check that its subnet is available for creation.
    /// This performs no mutations and must be repeated immediately before creation.
    pub(crate) async fn checked_network(
        &self,
        spec: &Spec,
    ) -> Result<Option<NetworkInspect>, Error> {
        if let Some(network) = self.network(&spec.network()).await? {
            verify_network(spec, &network)?;
            return Ok(Some(network));
        }
        let networks = self
            .api
            .list_networks(None)
            .await
            .map_err(|error| self.remote(&error))?;
        let desired = spec
            .network_cidr()
            .parse::<ipnet::Ipv4Net>()
            .map_err(|_| Error::Conflict("invalid gateway subnet"))?;
        for network in networks {
            for config in network
                .ipam
                .and_then(|ipam| ipam.config)
                .unwrap_or_default()
            {
                if let Some(subnet) = config
                    .subnet
                    .and_then(|subnet| subnet.parse::<ipnet::Ipv4Net>().ok())
                    && (desired.contains(&subnet.network()) || subnet.contains(&desired.network()))
                {
                    return Err(Error::Conflict(
                        "managed gateway subnet overlaps an existing Docker network; set the gateway target's networkCIDR to a free private /24",
                    ));
                }
            }
        }
        Ok(None)
    }
    pub(crate) async fn ensure_network(&self, spec: &Spec) -> Result<(), Error> {
        if self.checked_network(spec).await?.is_some() {
            return Ok(());
        }
        let request:NetworkCreateRequest=serde_json::from_value(json!({"Name":spec.network(),"Driver":"bridge","Labels":spec.labels()?,"IPAM":{"Driver":"default","Config":[{"Subnet":spec.network_cidr(),"Gateway":spec.bridge()?}]}})).map_err(|_|Error::State("invalid compiled gateway network"))?;
        self.api
            .create_network(request)
            .await
            .map_err(|error| self.remote(&error))?;
        let network = self
            .network(&spec.network())
            .await?
            .ok_or(ObservationError::Incomplete)?;
        verify_network(spec, &network)
    }
    pub async fn replace_gateway(&self, spec: &Spec, id: &str) -> Result<(), Error> {
        if spec.kind != GATEWAY_KIND || spec.process.is_some() || id.is_empty() {
            return Err(Error::Conflict(
                "only a bound managed gateway container may be replaced",
            ));
        }
        let observed = self
            .observe_gateway(spec, id)
            .await?
            .ok_or(ObservationError::Incomplete)?;
        if observed.running {
            self.api
                .stop_container(
                    &observed.container_id,
                    Some(StopContainerOptions {
                        t: Some(60),
                        ..Default::default()
                    }),
                )
                .await
                .map_err(|error| self.remote(&error))?;
        }
        if let Err(error) = self
            .api
            .remove_container(&observed.container_id, None)
            .await
        {
            // A lost delete reply must not leave a binding to a container
            // the engine already removed. Confirm absence without retrying
            // the mutation; uncertain observations still retain the binding.
            if self.observe_gateway_removal(spec, id).await?.is_some() {
                return Err(self.remote(&error));
            }
        }
        Ok(())
    }
    pub async fn remove_gateway(&self, spec: &Spec, id: &str) -> Result<(), Error> {
        if spec.kind != GATEWAY_KIND || spec.process.is_some() {
            return Err(Error::Conflict(
                "service lifecycle belongs to the Docker provider",
            ));
        }
        if self.observe_gateway_removal(spec, id).await?.is_none() {
            return Ok(());
        }
        self.replace_gateway(spec, id).await?;
        if self.observe_gateway_removal(spec, id).await?.is_some() {
            return Err(Error::Conflict(
                "runtime deletion was not confirmed; retain state and rerun destroy",
            ));
        }
        Ok(())
    }
}

fn gateway_architecture_matches(image: Option<&str>, engine: Option<&str>) -> bool {
    matches!(
        (image, engine),
        (Some("amd64"), Some("amd64" | "x86_64")) | (Some("arm64"), Some("arm64" | "aarch64"))
    )
}
