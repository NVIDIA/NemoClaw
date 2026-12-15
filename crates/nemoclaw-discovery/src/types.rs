// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Request and observation types shared by the SDK, onboarding, and providers.
use crate::{
    hardware::HardwareObservation,
    inference::{CredentialObservation, EndpointObservation, EndpointRequest},
    runtime_images::{RuntimeImagesObservation, RuntimeImagesRequest},
};
pub use nemoclaw_backend::ObservationStatus;
use nemoclaw_fabric::capabilities::{FabricRequirements, Support};
pub use nemoclaw_fabric::{AgentImagesObservation, FabricObservation};
use nemoclaw_openshell::{ComputeDriver, Connection};
pub use nemoclaw_openshell::{GatewayCapabilities, GatewayObservation};
use serde::{Deserialize, Serialize};

/// Facts about a managed gateway's engine that change what a deployment
/// compiles. The SDK has no engine client; the caller supplies one.
pub trait EngineProbe: Send + Sync {
    /// Whether the Docker engine at `engine` is Docker Desktop; `None` when it
    /// can't be read.
    fn docker_desktop<'a>(
        &'a self,
        engine: &'a str,
    ) -> futures_util::future::BoxFuture<'a, Option<bool>>;
}

/// A read of the target, identified by everything that determines its answer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DiscoveryQuery {
    Engine(DiscoveryRequest),
    Hardware(HardwareRequest),
    /// An image read, judged against what its sandbox requires.
    Fabric(FabricRequest),
    Inference(EndpointRequest),
    Gateway(GatewayRequest),
    /// Whether a credential reference resolves locally; never its value.
    Credential(CredentialRequest),
    /// The images on an engine that install an adapter, which onboarding
    /// offers for a sandbox image; a plan never lists them.
    AgentImages(AgentImagesRequest),
    /// The runtime images on an engine for a managed service's backend, which
    /// onboarding offers for the service's image; a plan never lists them.
    RuntimeImages(RuntimeImagesRequest),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HardwareRequest {
    pub engine: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FabricRequest {
    pub engine: String,
    pub image: String,
    pub requirements: FabricRequirements,
    /// The engine whose platform the image must run on: a managed
    /// gateway's. An external gateway's image store does not establish it.
    pub platform: Option<DiscoveryRequest>,
    /// On Kubernetes and OpenShift, where no engine can inspect the image,
    /// the environment variable naming its metadata bundle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata_env: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GatewayRequest {
    pub connection: Connection,
    pub compute_drivers: Vec<ComputeDriver>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialRequest {
    pub reference: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentImagesRequest {
    pub engine: String,
    pub adapter_id: String,
}

/// What a target read reports, given only its query's inputs. Plan and
/// onboarding share these facts; a read that needs a plan's own resources is a
/// `PlanObservation` instead.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "observation", rename_all = "snake_case")]
pub enum DiscoveryObservation {
    Engine(EngineObservation),
    Hardware(HardwareObservation),
    Fabric(FabricObservation),
    Inference(EndpointObservation),
    Gateway(GatewayObservation),
    Credential(CredentialObservation),
    AgentImages(AgentImagesObservation),
    RuntimeImages(RuntimeImagesObservation),
}

impl DiscoveryObservation {
    pub fn status(&self) -> ObservationStatus {
        match self {
            Self::Engine(value) => value.status,
            Self::Hardware(value) => value.status,
            Self::Fabric(value) => value.status,
            Self::Inference(value) => value.status,
            Self::Gateway(value) => value.status,
            Self::Credential(value) => value.status,
            Self::AgentImages(value) => value.status,
            Self::RuntimeImages(value) => value.status,
        }
    }
}

/// A kind of read and the observation type that answers it.
pub trait Query: PartialEq + Sized {
    type Observation;

    /// This query, if `query` is of this kind.
    fn from_query(query: &DiscoveryQuery) -> Option<&Self>;

    /// The answer, if `observation` is of this kind.
    fn from_observation(observation: &DiscoveryObservation) -> Option<&Self::Observation>;
}

macro_rules! query_kinds {
    ($($variant:ident($request:ty) => $observation:ty),+ $(,)?) => {$(
        impl Query for $request {
            type Observation = $observation;

            fn from_query(query: &DiscoveryQuery) -> Option<&Self> {
                match query {
                    DiscoveryQuery::$variant(request) => Some(request),
                    _ => None,
                }
            }

            fn from_observation(observation: &DiscoveryObservation) -> Option<&$observation> {
                match observation {
                    DiscoveryObservation::$variant(observed) => Some(observed),
                    _ => None,
                }
            }
        }
    )+};
}

query_kinds! {
    Engine(DiscoveryRequest) => EngineObservation,
    Hardware(HardwareRequest) => HardwareObservation,
    Fabric(FabricRequest) => FabricObservation,
    Inference(EndpointRequest) => EndpointObservation,
    Gateway(GatewayRequest) => GatewayObservation,
    Credential(CredentialRequest) => CredentialObservation,
    AgentImages(AgentImagesRequest) => AgentImagesObservation,
    RuntimeImages(RuntimeImagesRequest) => RuntimeImagesObservation,
}

/// Any kind of read, answered by any kind of observation.
impl Query for DiscoveryQuery {
    type Observation = DiscoveryObservation;

    fn from_query(query: &DiscoveryQuery) -> Option<&Self> {
        Some(query)
    }

    fn from_observation(observation: &DiscoveryObservation) -> Option<&Self::Observation> {
        Some(observation)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Entry {
    query: DiscoveryQuery,
    observation: DiscoveryObservation,
}

/// Observations keyed by the query that produced them. A query absent from the
/// collection was never asked; one that failed holds an unknown observation.
/// Queries are not orderable, so the collection keeps them in the order recorded.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct DiscoveryObservations {
    entries: Vec<Entry>,
}

impl DiscoveryObservations {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with(mut self, query: DiscoveryQuery, observation: DiscoveryObservation) -> Self {
        self.record(query, observation);
        self
    }

    /// Record an observation; a later record of the same query replaces the earlier one.
    pub fn record(&mut self, query: DiscoveryQuery, observation: DiscoveryObservation) {
        match self.entries.iter_mut().find(|entry| entry.query == query) {
            Some(entry) => entry.observation = observation,
            None => self.entries.push(Entry { query, observation }),
        }
    }

    pub fn merge(&mut self, other: DiscoveryObservations) {
        for entry in other.entries {
            self.record(entry.query, entry.observation);
        }
    }

    /// Whether nothing has been asked yet.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Whether `query` was asked, whatever kind its recorded answer is.
    pub fn contains<Q: Query>(&self, query: &Q) -> bool {
        self.entries
            .iter()
            .any(|entry| Q::from_query(&entry.query) == Some(query))
    }

    /// The answer to `query`; a query of a kind the answer does not match is unanswered.
    pub fn get<Q: Query>(&self, query: &Q) -> Option<&Q::Observation> {
        self.entries
            .iter()
            .find(|entry| Q::from_query(&entry.query) == Some(query))
            .and_then(|entry| Q::from_observation(&entry.observation))
    }

    /// Why the latest read of `image` found it can't run the configuration
    /// it was checked against: its first unsupported check. `None` when no
    /// read of the image found it unsupported.
    pub fn image_rejection(&self, image: &str) -> Option<&str> {
        let report = self.entries.iter().rev().find_map(|entry| {
            match (&entry.query, &entry.observation) {
                (DiscoveryQuery::Fabric(request), DiscoveryObservation::Fabric(observed))
                    if request.image == image =>
                {
                    Some(observed.compatibility.as_ref())
                }
                _ => None,
            }
        })??;
        (report.status == Support::Unsupported)
            .then(|| {
                report
                    .checks
                    .iter()
                    .find(|check| check.status == Support::Unsupported)
            })
            .flatten()
            .map(|check| check.reason.as_str())
    }

    /// The distinct queries not yet asked, in the order given.
    pub fn missing(&self, queries: &[DiscoveryQuery]) -> Vec<DiscoveryQuery> {
        distinct(queries)
            .into_iter()
            .filter(|query| !self.contains(*query))
            .cloned()
            .collect()
    }
}

/// The queries without repeats, in the order first given.
pub fn distinct(queries: &[DiscoveryQuery]) -> Vec<&DiscoveryQuery> {
    let mut distinct: Vec<&DiscoveryQuery> = Vec::new();
    for query in queries {
        if !distinct.contains(&query) {
            distinct.push(query);
        }
    }
    distinct
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveryRequest {
    pub engine: String,
    pub compute_driver: ComputeDriver,
}

/// Whether an engine can host a managed OpenShell gateway with a compute
/// driver, and why not.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GatewayPrerequisitesObservation {
    pub status: ObservationStatus,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EngineObservation {
    pub status: ObservationStatus,
    pub reason: Option<String>,
    pub source: String,
    pub server_version: Option<String>,
    pub architecture: Option<String>,
    pub operating_system: Option<String>,
    pub memory_bytes: Option<u64>,
    pub cpus: Option<i64>,
}

/// The discovery observation a managed gateway's prerequisite read reports;
/// plan reports fold it into the engine observation.
pub const GATEWAY_PREREQUISITES: &str = "gateway_prerequisites";

impl EngineObservation {
    /// This engine as a managed gateway's host: its facts, taking the status
    /// and reason of `prerequisites` when they are less available.
    pub fn with_prerequisites(mut self, prerequisites: GatewayPrerequisitesObservation) -> Self {
        let rank = |status: &ObservationStatus| match status {
            ObservationStatus::Unavailable => 0,
            ObservationStatus::Unknown => 1,
            ObservationStatus::Available => 2,
        };
        if rank(&prerequisites.status) < rank(&self.status) {
            self.status = prerequisites.status;
            self.reason = prerequisites.reason;
        }
        self
    }

    /// A read that could not be made, recorded as unknown rather than absent.
    pub fn unknown(reason: &str) -> Self {
        Self {
            status: ObservationStatus::Unknown,
            reason: Some(reason.into()),
            source: "engine_info".into(),
            server_version: None,
            architecture: None,
            operating_system: None,
            memory_bytes: None,
            cpus: None,
        }
    }
}

/// Compatibility of a managed inference image with the compiled runtime contract.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeImageObservation {
    pub status: ObservationStatus,
    pub source: String,
}
