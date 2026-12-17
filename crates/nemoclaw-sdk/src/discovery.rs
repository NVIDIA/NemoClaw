// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! What a deployment needs to know about its target, and what each read reports.
use crate::config::{ConfigError, Document};
pub use nemoclaw_discovery::{
    AgentImagesObservation, AgentImagesRequest, CredentialRequest, DiscoveryObservation,
    DiscoveryObservations, DiscoveryQuery, DiscoveryRequest, EngineObservation, FabricObservation,
    FabricRequest, GATEWAY_PREREQUISITES, GatewayCapabilities, GatewayObservation,
    GatewayPrerequisitesObservation, GatewayRequest, HardwareRequest, ObservationStatus, Query,
    RuntimeImageObservation, RuntimeImagesObservation, RuntimeImagesRequest, distinct,
};

/// The reads a plan makes of the target for `document`, in the order it names
/// them: the gateway, each external inference endpoint, the hardware of every
/// engine that services or a managed gateway use, a managed gateway's engine,
/// and one image read per sandbox. The image reads are per sandbox, sorted by
/// sandbox name, because each carries that sandbox's own requirements, and a
/// managed gateway's image reads run on its engine's platform.
pub fn plan_queries(document: &Document) -> Result<Vec<DiscoveryQuery>, ConfigError> {
    let mut queries = vec![DiscoveryQuery::Gateway(GatewayRequest {
        connection: document.spec.gateway.connection(),
        compute_drivers: vec![document.spec.gateway.compute_driver()],
    })];
    queries.extend(
        crate::inference_discovery::endpoint_requests(document)
            .map_err(|_| ConfigError::new("inference discovery inputs are invalid"))?
            .into_iter()
            .map(DiscoveryQuery::Inference),
    );
    let mut engines = crate::services::discovery_engines(document)?;
    if let Some(gateway) = document.spec.gateway.as_local_managed() {
        engines.insert(gateway.engine().to_owned());
    }
    queries.extend(
        engines
            .into_iter()
            .map(|engine| DiscoveryQuery::Hardware(HardwareRequest { engine })),
    );
    // A cluster has no engine to read images from; their metadata bundles
    // answer instead.
    let engine = document.spec.gateway.engine();
    let platform = document
        .spec
        .gateway
        .as_local_managed()
        .map(|_| DiscoveryRequest {
            engine: engine.into(),
            compute_driver: document.spec.gateway.compute_driver(),
        });
    queries.extend(platform.clone().map(DiscoveryQuery::Engine));
    for sandbox in document.sandboxes() {
        queries.push(DiscoveryQuery::Fabric(FabricRequest {
            engine: engine.into(),
            image: sandbox.image.ref_.clone(),
            requirements: crate::fabric_capabilities::requirements_for_sandbox(document, sandbox)?,
            platform: platform.clone(),
            metadata_env: sandbox
                .image
                .metadata
                .as_ref()
                .map(|metadata| metadata.env.clone()),
        }));
    }
    Ok(queries)
}
