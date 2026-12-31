// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Read-only facts about a deployment target.
//!
//! The provider's data sources and onboarding read the target through the same
//! functions: a plan through OpenTofu, because apply reads again and resources
//! consume the results, and onboarding directly, with `observe`.
#[cfg(feature = "client")]
mod engine;
#[cfg(feature = "client")]
mod facts;
#[cfg(feature = "client")]
pub mod gateway;
pub mod hardware;
pub mod inference;
#[cfg(feature = "client")]
mod inference_catalog;
#[cfg(feature = "client")]
mod local;
pub mod runtime_images;
mod types;

#[cfg(feature = "client")]
pub use engine::{
    Direct, Engine, Engines, GATEWAY_PORT_TAKEN, check_gateway_port, gateway_engine_info,
    is_missing, optional, remote,
};
#[cfg(feature = "client")]
pub use facts::{
    DirectEngineProbe, docker_desktop, observe_engine, observe_engine_facts,
    observe_gateway_prerequisites, observe_hardware, observe_host,
};
pub use hardware::{EngineFeatures, GpuObservation, HardwareObservation, engine_features};
pub use inference::{
    AuthenticationStatus, CredentialObservation, EndpointObservation, EndpointRequest,
    observe_credential,
};
#[cfg(feature = "client")]
pub use inference_catalog::observe_endpoint;
#[cfg(feature = "client")]
pub use local::local_engine_candidates;
#[cfg(feature = "client")]
pub use nemoclaw_docker::ssh_command;
#[cfg(feature = "client")]
pub use nemoclaw_fabric::{judge_image, observe_agent_images, observe_fabric};
#[cfg(feature = "client")]
pub use runtime_images::observe_runtime_images;
pub use runtime_images::{RuntimeImagesObservation, RuntimeImagesRequest};
pub use types::{
    AgentImagesObservation, AgentImagesRequest, CredentialRequest, DiscoveryObservation,
    DiscoveryObservations, DiscoveryQuery, DiscoveryRequest, EngineObservation, EngineProbe,
    FabricObservation, FabricRequest, GATEWAY_PREREQUISITES, GatewayCapabilities,
    GatewayObservation, GatewayPrerequisitesObservation, GatewayRequest, HardwareRequest,
    ObservationStatus, Query, RuntimeImageObservation, distinct,
};

/// Answer each distinct query, reading independent facts concurrently. A read
/// that fails is an unknown observation, never absence, so the only error is
/// cancellation. An image read on a platform takes it from its engine's answer.
#[cfg(feature = "client")]
pub async fn observe(
    queries: &[DiscoveryQuery],
    engines: &dyn Engines,
    secrets: &dyn nemoclaw_backend::Secrets,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<DiscoveryObservations, nemoclaw_backend::Error> {
    use futures_util::future::join_all;
    use nemoclaw_backend::Error;

    let distinct = distinct(queries);
    let work = async {
        let platforms: Vec<DiscoveryRequest> = distinct
            .iter()
            .filter_map(|query| match query {
                DiscoveryQuery::Fabric(FabricRequest {
                    platform: Some(request),
                    ..
                }) => Some(request.clone()),
                _ => None,
            })
            .collect();
        let engines_read = join_all(
            platforms
                .iter()
                .map(|request| async move { (request, observe_engine(engines, request).await) }),
        )
        .await;
        let platform = |request: &Option<DiscoveryRequest>| {
            request.as_ref().and_then(|request| {
                engines_read
                    .iter()
                    .find(|(read, _)| *read == request)
                    .map(|(_, observed)| observed)
            })
        };
        let answers = join_all(distinct.iter().map(|query| async {
            let observation = match query {
                DiscoveryQuery::Engine(request) => match platform(&Some(request.clone())) {
                    Some(observed) => DiscoveryObservation::Engine(observed.clone()),
                    None => DiscoveryObservation::Engine(observe_engine(engines, request).await),
                },
                DiscoveryQuery::Hardware(request) => {
                    DiscoveryObservation::Hardware(observe_hardware(engines, &request.engine).await)
                }
                DiscoveryQuery::Fabric(FabricRequest {
                    engine,
                    image,
                    requirements,
                    platform: requested,
                    metadata_env,
                }) => {
                    // A cluster image is read from its metadata bundle, not an engine.
                    let mut observed = match metadata_env {
                        Some(name) => {
                            nemoclaw_fabric::image_metadata::observe(secrets, name, image)
                        }
                        None => observe_fabric(engines, engine, image).await,
                    };
                    let platform = platform(requested);
                    judge_image(
                        &mut observed,
                        image,
                        requirements,
                        platform.and_then(|engine| engine.architecture.as_deref()),
                        platform.and_then(|engine| engine.operating_system.as_deref()),
                    );
                    DiscoveryObservation::Fabric(observed)
                }
                DiscoveryQuery::Inference(request) => {
                    DiscoveryObservation::Inference(observe_endpoint(request, secrets).await)
                }
                DiscoveryQuery::Gateway(GatewayRequest {
                    connection,
                    compute_drivers,
                }) => DiscoveryObservation::Gateway(
                    gateway::observe_gateway(connection, compute_drivers, secrets).await,
                ),
                DiscoveryQuery::Credential(request) => DiscoveryObservation::Credential(
                    observe_credential(secrets, &request.reference),
                ),
                DiscoveryQuery::AgentImages(request) => DiscoveryObservation::AgentImages(
                    observe_agent_images(engines, &request.engine, &request.adapter_id).await,
                ),
                DiscoveryQuery::RuntimeImages(request) => DiscoveryObservation::RuntimeImages(
                    observe_runtime_images(
                        engines,
                        &request.engine,
                        &request.backend,
                        &request.labels,
                    )
                    .await,
                ),
            };
            ((*query).clone(), observation)
        }))
        .await;
        let mut observed = DiscoveryObservations::new();
        for (query, observation) in answers {
            observed.record(query, observation);
        }
        observed
    };
    tokio::select! {
        () = cancel.cancelled() => Err(Error::Cancelled),
        observed = work => Ok(observed),
    }
}
