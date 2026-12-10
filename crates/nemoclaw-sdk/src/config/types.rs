// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::ServiceDefinition;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// Desired configuration for one deployment. Fields describe authored input before SDK normalization.
pub struct Document {
    #[serde(rename = "apiVersion")]
    /// Configuration API version understood by this SDK.
    pub api_version: String,
    #[serde(rename = "kind")]
    /// Configuration document kind.
    pub kind: String,
    #[serde(rename = "metadata")]
    /// Deployment name and durable ownership identity.
    pub metadata: Metadata,
    #[serde(rename = "spec")]
    /// Gateway, inference provider, and sandbox configuration.
    pub spec: Spec,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// Deployment identity persists across apply, export, recovery, and destroy.
pub struct Metadata {
    #[serde(rename = "name")]
    /// Lowercase deployment name.
    pub name: String,
    #[serde(rename = "uid")]
    /// Immutable deployment UUID. Use a fresh UUID for a new deployment and retain it for later operations. Either case is accepted; NemoClaw stores it lowercase.
    pub uid: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// Managed packages declared under services are installed independently of their consumers.
pub struct Spec {
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[schemars(default)]
    /// Named harness configurations available through harnessRef. Selecting a definition reuses configuration; runtime processes belong to each sandbox.
    pub harnesses: std::collections::BTreeMap<String, Harness>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[schemars(default)]
    /// Named inference configurations available through inferenceRef. Definitions resolve providers in their own scope and create no resources until selected.
    pub inferences: std::collections::BTreeMap<String, Inference>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[schemars(default)]
    /// Named integration definitions shared by agents through integrationRefs. Definitions alone grant no access.
    pub integrations: std::collections::BTreeMap<String, super::Integration>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[schemars(default)]
    /// Named managed container services to install, verify once, and remove during destroy. Inference providers may consume their connection through serviceRef.
    pub services: std::collections::BTreeMap<String, ServiceDefinition>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[schemars(default)]
    /// Named complete OpenShell sandbox policies available to sandbox networks through policyRef. Unselected policies are validated but apply to no sandbox.
    pub policies: std::collections::BTreeMap<String, super::ExplicitPolicy>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[schemars(default)]
    /// Named network grants available to sandbox networks through grantRefs. Each selected grant becomes a policy rule with its definition's name; unselected grants are validated but grant nothing.
    pub grants: std::collections::BTreeMap<String, super::Grant>,
    #[serde(rename = "gateway")]
    /// OpenShell gateway connection or managed gateway settings.
    pub gateway: Gateway,
    #[serde(
        rename = "inferenceProviders",
        default,
        skip_serializing_if = "std::collections::BTreeMap::is_empty"
    )]
    #[schemars(default)]
    /// Named inference definitions available to sandbox routes through providerRef. Unselected definitions create no resources or credential requirements.
    pub inference_providers: std::collections::BTreeMap<String, InferenceProvider>,
    #[serde(rename = "sandboxes")]
    /// Named sandboxes: up to 256 with a kubernetes or openshift gateway target, whose cluster schedules them, and up to 32 with docker or podman, which run every sandbox on one host. Each runs one agent through its selected Fabric adapter and attaches at most 32 providers, OpenShell's limit per sandbox: its selected inference providers, web search, and api integrations. Declaration order does not select a default sandbox or agent. An empty map deploys no agents, and applications can create their own sandboxes through OpenShell's API.
    pub sandboxes: std::collections::BTreeMap<String, Sandbox>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schemars(default, length(max = 32))]
    /// Registries whose images NemoClaw pulls through Docker with the logins of the machine running OpenTofu, from its Docker configuration file. Lists addresses only; credentials stay in that file or its credential store.
    pub registries: Vec<Registry>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
/// A registry NemoClaw authenticates to when pulling images through Docker.
pub struct Registry {
    #[schemars(length(min = 1, max = 253))]
    /// Registry address, such as nvcr.io or registry.example.com:5000, matching its entry in the Docker configuration file.
    pub address: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "String", length(min = 1, max = 4096))]
    /// Absolute path of the Docker configuration file that holds the login, on the machine running OpenTofu. Defaults to `.docker/config.json` in the user's home directory; `DOCKER_CONFIG` is not read.
    pub config_file: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// Environment variable whose value is a bearer or API credential; the configuration holds no credential value.
pub struct SecretRef {
    #[serde(rename = "env")]
    /// Uppercase name of the caller environment variable that holds the credential. NEMOCLAW_KUBERNETES_STATE and the NEMOCLAW_MANAGED_K8S_, HELM_, KUBE_, and KUBERNETES_SERVICE_ prefixes are reserved for runtime controls.
    pub env: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// Environment variable whose value is the path of a local file; the configuration holds neither the path nor the file.
pub struct FileRef {
    #[serde(rename = "env")]
    /// Uppercase name of the caller environment variable that holds the local file path. NEMOCLAW_KUBERNETES_STATE and the NEMOCLAW_MANAGED_K8S_, HELM_, KUBE_, and KUBERNETES_SERVICE_ prefixes are reserved for runtime controls.
    pub env: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// Gateway TLS file references: the CA certificate that verifies the gateway, and a client certificate and key, which must appear together, when the gateway requires one.
pub struct TLS {
    #[serde(rename = "ca")]
    /// Environment variable whose value names the local CA certificate file.
    pub ca: FileRef,
    #[serde(rename = "certificate", skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FileRef")]
    /// Environment variable whose value names the local client certificate file. Requires key.
    pub certificate: Option<FileRef>,
    #[serde(rename = "key", skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FileRef")]
    /// Environment variable whose value names the local client private-key file. Requires certificate.
    pub key: Option<FileRef>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "management", rename_all = "lowercase")]
/// Install a gateway on a local engine or an existing cluster, or connect to an existing gateway.
pub enum Gateway {
    /// A gateway installed and managed by this deployment. The SDK pins its image.
    #[schemars(title = "Managed gateway")]
    Managed(ManagedGateway),
    /// An existing gateway managed outside this deployment.
    #[schemars(title = "External gateway")]
    External(ExternalGateway),
}

impl Default for Gateway {
    fn default() -> Self {
        Self::External(ExternalGateway::default())
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// Installation settings for a managed gateway: where NemoClaw installs it, and OpenShell's own gateway settings.
pub struct ManagedGateway {
    #[serde(rename = "target")]
    #[schemars(default)]
    /// Where NemoClaw installs the gateway, which also selects the compute driver it runs every sandbox with. Omission selects Docker with its defaults.
    pub target: ManagedTarget,
    #[serde(rename = "config", skip_serializing_if = "Option::is_none")]
    #[schemars(default, extend("additionalProperties" = {"anyOf": [{"type": "object"}, {"type": "array", "items": {"type": "object"}}]}))]
    /// OpenShell gateway settings in the OpenShell Helm chart's gatewayConfig format: each key names a TOML table, such as openshell.drivers.docker, and holds its fields; nested maps are inline tables, and a list of maps is an array of tables. Docker and Podman gateways write it into the configuration file of each new gateway container, so a change replaces the container and keeps its data; Kubernetes and OpenShift pass it to the chart's gatewayConfig. OpenShell validates the settings; keys NemoClaw manages are rejected. Must not contain secrets.
    pub config: Option<crate::managed::gateway_config::GatewayConfig>,
    #[serde(rename = "policyAuthority", skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "PolicyAuthority")]
    /// Who authors sandbox policy on this gateway; omission means NemoClaw does.
    pub policy_authority: Option<PolicyAuthority>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
/// Where NemoClaw installs a managed gateway: exactly one of docker, podman, kubernetes, and openshift. Each holds only the settings NemoClaw uses to install the gateway there; OpenShell's own settings stay in config and each sandbox's driverConfig.
pub enum ManagedTarget {
    /// A gateway container on a local Docker engine, which runs every sandbox on that engine.
    Docker(LocalTarget),
    /// A gateway container on a local rootless Linux Podman engine, which runs every sandbox on that engine. Rootful, remote, and other platforms are unqualified.
    Podman(LocalTarget),
    /// OpenShell's gateway chart on an existing Kubernetes cluster, which schedules every sandbox.
    Kubernetes(Box<super::ManagedKubernetes>),
    /// OpenShell's gateway chart on an existing OpenShift cluster, which schedules every sandbox. The namespace assigns the gateway's user and group IDs, and only this target publishes the gateway through a Route.
    #[serde(rename = "openshift")]
    OpenShift(Box<super::ManagedKubernetes>),
}

impl Default for ManagedTarget {
    fn default() -> Self {
        Self::Docker(LocalTarget::default())
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// A managed gateway container on a local engine.
pub struct LocalTarget {
    #[serde(rename = "engine", skip_serializing_if = "String::is_empty")]
    #[schemars(default)]
    /// The local engine's API service, which NemoClaw installs the gateway with and which runs every sandbox: a Unix socket, or on Windows a local engine's named pipe such as `npipe:////./pipe/docker_engine`, in which case the gateway binds `/var/run/docker.sock` in the engine's VM, as it does on macOS for Docker Desktop's, Colima's, Rancher Desktop's, or a Podman machine's socket.
    pub engine: String,
    #[serde(rename = "port", skip_serializing_if = "is_zero_port")]
    #[schemars(default)]
    /// Loopback TCP port the gateway listens on, from 1024 through 65535. NemoClaw and the OpenShell CLI reach the gateway at `http://127.0.0.1:PORT`.
    pub port: u16,
    #[serde(rename = "networkCIDR", skip_serializing_if = "String::is_empty")]
    #[schemars(default)]
    /// Canonical private IPv4 /24 of the network the gateway and its sandboxes share.
    pub network_cidr: String,
    #[serde(
        rename = "imagePullPolicy",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(default, with = "super::ImagePullPolicy")]
    /// Image acquisition before local container creation.
    pub image_pull_policy: Option<super::ImagePullPolicy>,
    /// Whether the engine is Docker Desktop, as observed when the deployment
    /// was first planned, or selected by `compile --docker-desktop`. Docker
    /// Desktop also opens each published port on macOS or Windows, which have
    /// no address on the engine's bridges, so
    /// managed services publish on loopback there. Not part of the configuration.
    #[serde(skip)]
    #[schemars(skip)]
    pub docker_desktop: bool,
}

fn is_zero_port(port: &u16) -> bool {
    *port == 0
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
/// The component that authors every sandbox's policy on a gateway, instead of NemoClaw.
pub struct PolicyAuthority {
    #[serde(rename = "apf")]
    /// APF's admission interceptor replaces each sandbox's policy with its signed bundle's, and APF serves the provider profiles. Sandboxes must not set a policy, policyRef, grants, or grantRefs, and API integrations must not set mcp. NemoClaw requires APF's provenance on each sandbox, records each policy APF issues with a new provenance token, and asks APF to issue its policy again when the loaded policy changes without one.
    pub apf: ApfPolicyAuthority,
}

impl PolicyAuthority {
    /// APF's connection settings, when NemoClaw registers APF with the gateway.
    pub fn managed(&self) -> Option<&ManagedApf> {
        match &self.apf {
            ApfPolicyAuthority::Managed(apf) => Some(apf),
            ApfPolicyAuthority::External(_) => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "registration", rename_all = "lowercase")]
/// Who registers APF with the gateway as its interceptor and provider-profile source.
pub enum ApfPolicyAuthority {
    /// NemoClaw registers APF in a managed Docker gateway's configuration file.
    #[schemars(title = "Registered by NemoClaw")]
    Managed(ManagedApf),
    /// The gateway's operator registers APF, such as in spec.gateway.config. Required on an external gateway.
    #[schemars(title = "Registered by the gateway's operator")]
    External(ExternalApf),
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// APF's connection settings, which NemoClaw writes into the gateway's configuration. spec.gateway.config must not register interceptors or provider-profile sources.
pub struct ManagedApf {
    #[serde(rename = "endpoint")]
    /// APF's gRPC origin as the gateway reaches it: `https://HOST[:PORT]`, without a path.
    pub endpoint: String,
    #[serde(rename = "tls", skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "InterceptorTls")]
    /// The CA certificate that verifies APF; omission uses the gateway's system roots.
    pub tls: Option<InterceptorTls>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
/// No settings: the operator's registration holds APF's connection.
pub struct ExternalApf {}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// TLS file reference for a service the gateway dials.
pub struct InterceptorTls {
    #[serde(rename = "ca")]
    /// Environment variable whose value names the local CA certificate file. NemoClaw copies the certificate into the gateway's storage.
    pub ca: FileRef,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// Connection settings for an existing gateway. Credentials and TLS require HTTPS.
pub struct ExternalGateway {
    #[serde(rename = "target")]
    #[schemars(default)]
    /// Where the existing gateway runs its sandboxes; omission selects Docker. Planning checks it against the compute driver the gateway reports.
    pub target: ExternalTarget,
    /// Gateway HTTP(S) origin, without a path.
    pub endpoint: String,
    #[serde(rename = "credential", skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "SecretRef")]
    /// Optional bearer credential reference for an external HTTPS gateway.
    pub credential: Option<SecretRef>,
    /// Login settings for the bundled OpenShell CLI. OpenShell owns login and token renewal; deployment operations still use credential.env. The client secret, when needed, comes from OPENSHELL_OIDC_CLIENT_SECRET in the CLI process environment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "GatewayOidc")]
    pub oidc: Option<GatewayOidc>,
    #[serde(rename = "tls", skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "TLS")]
    /// Optional TLS references for an external HTTPS gateway: a CA alone, or with a client certificate and key for mutual TLS.
    pub tls: Option<TLS>,
    #[serde(rename = "policyAuthority", skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "PolicyAuthority")]
    /// Who authors sandbox policy on this gateway; omission means NemoClaw does.
    pub policy_authority: Option<PolicyAuthority>,
}

/// OIDC login for the bundled OpenShell CLI, without credentials.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GatewayOidc {
    /// HTTPS issuer URL, including its realm path when required.
    #[schemars(length(min = 1, max = 2048))]
    pub issuer: String,
    /// Identity-provider client registered for browser, device-code, or client-credentials login.
    #[schemars(length(min = 1, max = 253), regex(pattern = r"^[^\x00-\x20\x7f]+$"))]
    pub client_id: String,
    /// API audience requested at login; omission uses the client ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "String", length(min = 1, max = 253))]
    pub audience: Option<String>,
    /// Space-separated OAuth scopes requested at login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "String", length(min = 1, max = 2048))]
    pub scopes: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
/// Where an existing gateway runs its sandboxes: exactly one of docker, podman, kubernetes, and openshift.
pub enum ExternalTarget {
    /// A gateway that runs sandboxes on a Docker engine.
    Docker(ExternalEngine),
    /// A gateway that runs sandboxes on a Podman engine.
    Podman(ExternalEngine),
    /// A gateway that runs sandboxes on a Kubernetes cluster.
    Kubernetes(ExternalCluster),
    /// A gateway that runs sandboxes on an OpenShift cluster.
    #[serde(rename = "openshift")]
    OpenShift(ExternalCluster),
}

impl Default for ExternalTarget {
    fn default() -> Self {
        Self::Docker(ExternalEngine::default())
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// The engine holding an existing gateway's sandbox images.
pub struct ExternalEngine {
    /// Engine containing the sandbox images, used only for image metadata inspection. Required for deployment planning; omission permits retained-state teardown.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    #[schemars(default)]
    pub engine: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
/// No settings: each sandbox's image.metadata stands in for an engine NemoClaw could inspect.
pub struct ExternalCluster {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
/// Choose an endpoint for external inference or serviceRef for a managed service.
pub struct InferenceProvider {
    #[serde(rename = "provider")]
    /// OpenShell provider implementation. Must match the selected API family.
    pub provider: super::InferenceProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "super::InferenceApi")]
    /// Request API. Omission selects anthropic-messages for Anthropic providers and openai-completions for OpenAI providers. NemoClaw uses it to read the endpoint's model catalog; agents use the protocol their adapter selects for the provider.
    pub api: Option<super::InferenceApi>,
    #[serde(default, rename = "endpoint", skip_serializing_if = "String::is_empty")]
    #[schemars(default)]
    /// Inference HTTP(S) URL owned outside the deployment. Required without serviceRef and excluded with serviceRef.
    #[schemars(extend("x-nemoclaw-required" = "Without serviceRef"))]
    pub endpoint: String,
    #[serde(rename = "credential", skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "SecretRef")]
    /// Optional API credential reference for an external HTTPS endpoint. Excluded by serviceRef.
    pub credential: Option<SecretRef>,
    #[serde(
        rename = "serviceRef",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(default, with = "String")]
    /// Name of a managed service in spec.services. Excludes endpoint and credential.
    pub service_ref: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
/// Inference definition owned by one route, with the fields of an inferenceProviders entry and its own name.
pub struct InlineInferenceProvider {
    #[serde(rename = "name")]
    /// Provider name. Must not shadow an enclosing definition.
    pub name: String,
    #[serde(flatten)]
    /// Connection settings, as in a named inference definition.
    pub definition: InferenceProvider,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// The gateway owns sandbox creation and dependency placement.
pub struct Sandbox {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "Harness")]
    /// Inline harness configuration. Exactly one of harness or harnessRef is required. The sandbox agent uses this harness implementation.
    pub harness: Option<Harness>,
    #[serde(
        rename = "harnessRef",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(default, with = "String")]
    /// Name of a visible harness configuration. Excludes inline harness.
    pub harness_ref: Option<String>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[schemars(default)]
    /// Named harness configurations available through harnessRef. Selecting a definition reuses configuration; runtime processes belong to each sandbox.
    pub harnesses: std::collections::BTreeMap<String, Harness>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[schemars(default)]
    /// Named inference configurations available through inferenceRef. Definitions resolve providers in their own scope and create no resources until selected.
    pub inferences: std::collections::BTreeMap<String, Inference>,
    #[serde(
        rename = "inferenceProviders",
        default,
        skip_serializing_if = "std::collections::BTreeMap::is_empty"
    )]
    #[schemars(default)]
    /// Named inference definitions visible to this sandbox's routes through providerRef. Names must not shadow deployment definitions.
    pub inference_providers: std::collections::BTreeMap<String, InferenceProvider>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[schemars(default)]
    /// Named integration definitions selected by this sandbox's agent through integrationRefs. Names must not collide with deployment definitions.
    pub integrations: std::collections::BTreeMap<String, super::Integration>,
    #[serde(rename = "image")]
    #[schemars(default)]
    /// Immutable agent image that contains the selected Fabric adapter and, on Kubernetes, is compatible with the gateway's runtime user and group IDs. Required: no default image is published.
    pub image: Image,
    #[serde(rename = "network")]
    #[schemars(default)]
    /// Sandbox network policy; omission selects isolated egress with grants for declared inference. Changing network rules, middleware bindings, or grants updates the running sandbox in place; changing filesystem, Landlock, or process settings replaces it.
    pub network: super::Network,
    #[serde(
        rename = "driverConfig",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(default, with = "serde_json::Map<String, serde_json::Value>")]
    /// OpenShell's per-driver sandbox configuration, such as mounts, passed through unchanged. NemoClaw sets nothing in it. The gateway must allow driver configuration: on a managed gateway, unless driverConfig is empty, spec.gateway.config must set allow_driver_config: true in the compute driver's table, such as openshell.drivers.docker, or plan rejects the sandbox.
    pub driver_config: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(with = "u32", range(min = 1))]
    /// GPUs OpenShell assigns to the sandbox's programs, as its resource_requirements.gpu.count; separate from inference services. OpenShell picks the devices unless driverConfig names them. Changing the count replaces the sandbox; omission requests none.
    pub gpus: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 1))]
    /// CPU limit OpenShell gives the sandbox, as a quantity such as 500m or 2, passed to its resources.limits.cpu: Docker and Podman apply it as a runtime limit, Kubernetes as the container's request and limit. OpenShell validates it. Changing it replaces the sandbox; omission sets no limit.
    pub cpu: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 1))]
    /// Memory limit OpenShell gives the sandbox, as a quantity such as 512Mi or 4Gi, passed to its resources.limits.memory: Docker and Podman apply it as a runtime limit, Kubernetes as the container's request and limit. OpenShell validates it. Changing it replaces the sandbox; omission sets no limit.
    pub memory: Option<String>,
    #[serde(
        rename = "serviceExposures",
        default,
        skip_serializing_if = "std::collections::BTreeMap::is_empty"
    )]
    #[schemars(default)]
    /// OpenShell service exposures, keyed by service name: loopback ports in the sandbox that the gateway makes reachable at a URL it reports. OpenShell checks each name when it exposes the service. Changing them updates the running sandbox's endpoints in place.
    pub service_exposures: std::collections::BTreeMap<String, ServiceExposure>,
    #[serde(rename = "agent")]
    /// The configured agent hosted by this sandbox in one Fabric runtime. Deploy additional agents in separate sandboxes.
    pub agent: Agent,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
/// One OpenShell service exposure: a loopback port the gateway makes reachable.
pub struct ServiceExposure {
    #[serde(rename = "targetPort")]
    #[schemars(range(min = 1, max = 65535))]
    /// Loopback TCP port the service listens on inside the sandbox.
    pub target_port: u16,
    #[serde(
        rename = "authorizationMode",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(default, with = "AuthorizationMode")]
    /// How OpenShell treats an incoming application Authorization header. Omission leaves OpenShell's default, STRIP.
    pub authorization_mode: Option<AuthorizationMode>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
/// OpenShell's service authorization modes.
pub enum AuthorizationMode {
    /// Remove the Authorization header before the request reaches the service.
    Strip,
    /// Pass a bearer Authorization header through to the service.
    BearerPassthrough,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// Sandbox image identity.
pub struct Image {
    #[serde(rename = "ref")]
    #[schemars(default)]
    /// Immutable image reference, pinned by SHA-256 digest. Required on every gateway target. Use the selected release's image digest or build from the same source revision. Onboarding links the matching image build and registry-access guides.
    pub ref_: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FileRef")]
    /// Environment reference to the absolute path of a local OCI metadata bundle for `ref`; required for Kubernetes and OpenShift, where no local engine can be inspected. Destroy does not read it. Its index, manifest, configuration, and Fabric catalog are verified against `ref` before use. The bundle holds no image layers or credentials. Docker and Podman inspect their engine instead.
    pub metadata: Option<FileRef>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// One agent instance with its own inference choices, tools, and integrations.
pub struct Agent {
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[schemars(default)]
    /// Named integration definitions attached directly to this agent. Names must not collide with definitions in enclosing scopes.
    pub integrations: std::collections::BTreeMap<String, super::Integration>,
    #[serde(
        default,
        rename = "integrationRefs",
        skip_serializing_if = "Vec::is_empty"
    )]
    #[schemars(default)]
    /// Unique integration names selected from spec.integrations or this sandbox's integrations. Omission selects no enclosing definitions.
    pub integration_refs: Vec<String>,
    #[serde(rename = "name")]
    /// Lowercase agent name.
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "Inference")]
    /// Inline inference configuration. Exactly one of inference or inferenceRef is required.
    pub inference: Option<Inference>,
    #[serde(
        rename = "inferenceRef",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(default, with = "String")]
    /// Name of an enclosing inference configuration. Excludes inline inference.
    pub inference_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "super::AgentAuth")]
    /// Require API-key authentication through the selected routed provider. The provider must supply a credential.
    pub auth: Option<super::AgentAuth>,
    #[serde(
        rename = "definitionFile",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(default, with = "DefinitionFile")]
    /// Requires apiVersion nemoclaw.nvidia.com/v1alpha2. A NemoClawAgent file that holds this agent's instructions, tools, skills, mcp, and workflow, which the agent then sets none of inline. Plan, apply, and compile read it, so only a document read from a file can name one. The deployment keeps the agent's name, inference, integrations, and auth and the sandbox's network, so editing the file cannot change what the sandbox reaches or which credentials it receives. Apply replaces the sandbox only when the sections the file holds change; destroy and export do not read it.
    pub definition_file: Option<DefinitionFile>,
    /// The sections plan read from `definition_file`. Not part of the
    /// configuration: the intent record keeps them, so destroy and export
    /// do not read the file.
    #[serde(skip)]
    #[schemars(skip)]
    pub definition: Option<AgentDefinition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's instructions section, passed to Fabric unchanged: the agent's system prompt and instruction files. Fabric validates it against the selected adapter.
    pub instructions: Option<FabricSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's tools section, passed to Fabric unchanged, such as enabled, blocked, and definitions. Fabric validates tool identifiers against the selected adapter; this does not change OS-level filesystem permissions.
    pub tools: Option<FabricSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's skills section, passed to Fabric unchanged, such as directories and duplicates. Paths are absolute sandbox paths.
    pub skills: Option<FabricSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's MCP section, passed to Fabric unchanged. NemoClaw grants no network access or credentials for the servers it names.
    pub mcp: Option<FabricSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's workflow section, passed to Fabric unchanged: the registered workflow target the agent runs.
    pub workflow: Option<FabricSection>,
}

/// One section of Fabric's agent configuration, passed to Fabric unchanged.
pub type FabricSection = serde_json::Map<String, serde_json::Value>;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// The NemoClawAgent file an agent takes its Fabric sections from.
pub struct DefinitionFile {
    #[serde(rename = "path")]
    #[schemars(length(min = 1, max = 4096))]
    /// Path of the file, relative to the deployment document's directory; it can leave that directory through `..` or a symbolic link. An absolute path is refused, so the document and its definition files can move together.
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "String")]
    /// The file's SHA-256 digest: `sha256:` followed by the 64 lowercase hexadecimal digits that sha256sum prints for it. Plan refuses a file with other bytes, so changing the definition needs a deployment edit, as changing an image does. Omission follows the file.
    pub digest: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// The Fabric sections an agent definition holds, which NemoClaw passes to Fabric unchanged.
pub struct AgentSections {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's instructions section, passed to Fabric unchanged: the agent's system prompt and instruction files. Fabric validates it against the selected adapter.
    pub instructions: Option<FabricSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's tools section, passed to Fabric unchanged, such as enabled, blocked, and definitions. Fabric validates tool identifiers against the selected adapter; this does not change OS-level filesystem permissions.
    pub tools: Option<FabricSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's skills section, passed to Fabric unchanged, such as directories and duplicates. Paths are absolute sandbox paths, which the image or the deployment's mounts supply.
    pub skills: Option<FabricSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's MCP section, passed to Fabric unchanged. NemoClaw grants no network access or credentials for the servers it names.
    pub mcp: Option<FabricSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's workflow section, passed to Fabric unchanged: the registered workflow target the agent runs.
    pub workflow: Option<FabricSection>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// An agent definition file: the Fabric sections of each agent whose definitionFile names it. It has no metadata; the deployment names the agent.
pub struct AgentDocument {
    #[serde(rename = "apiVersion")]
    /// Configuration API version of the deployments that name the file.
    pub api_version: String,
    #[serde(rename = "kind")]
    /// Agent definition file kind.
    pub kind: String,
    #[serde(rename = "spec")]
    /// The agent's Fabric sections. Any other agent field, such as name, inference, or auth, stays in the deployment.
    pub spec: AgentSections,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
/// The sections an agent's definition file held when plan read it, with the
/// file's path and digest.
pub struct AgentDefinition {
    /// The file's path, as `definitionFile.path` names it.
    pub path: String,
    /// `sha256:` and the SHA-256 of the file's bytes.
    pub digest: String,
    /// The sections the file's `spec` held.
    pub sections: AgentSections,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// Agent inference routing.
pub struct Inference {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "String")]
    /// Initial model choice by route name. Required with multiple routes; omission selects the sole route.
    pub default: Option<String>,
    #[serde(rename = "routes")]
    /// One or more uniquely named model choices. Fabric validates native multiple-model support.
    pub routes: Vec<Route>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// Native model connection authorized through an attached OpenShell provider.
pub struct Route {
    #[serde(rename = "name")]
    /// Unique lowercase name for this model choice.
    pub name: String,
    #[serde(
        rename = "providerRef",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(default, with = "String")]
    /// Name of an enclosing inference provider. Exactly one of providerRef or provider is required.
    pub provider_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "InlineInferenceProvider")]
    /// Inline inference definition owned by this route. Excludes providerRef and must not shadow an enclosing definition.
    pub provider: Option<InlineInferenceProvider>,
    #[serde(rename = "overrides")]
    /// Model selection, shared limits, and optional native settings.
    pub overrides: Overrides,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(!default)]
#[serde(default, deny_unknown_fields)]
/// Model settings for one named inference choice.
pub struct Overrides {
    #[serde(rename = "model")]
    /// Model identifier. For a managed service, match its served model: vLLM's recipe serving.modelName, serving.modelName, or model.repository; Ollama's model.name; an Ollama proxy's upstream.model.name.
    pub model: String,
    #[serde(flatten)]
    /// Shared public model limits. Native model settings belong in settings.
    pub tuning: super::RouteTuning,
    #[serde(
        rename = "harnessProvider",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(default, with = "String")]
    /// Fabric model provider the harness uses, such as custom. Defaults to the inference provider's API family.
    pub harness_provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "serde_json::Map<String, serde_json::Value>")]
    /// Opaque native model settings validated by Fabric's selected model schema.
    pub settings: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "serde_json::Map<String, serde_json::Value>")]
    /// Model fields the selected adapter declares as extensions, such as Pi's context_window; Fabric validates them.
    pub extensions: Option<serde_json::Map<String, serde_json::Value>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
/// One harness runtime configuration. Every sandbox runs its own instance for its configured agent.
pub struct Harness {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "serde_json::Map<String, serde_json::Value>")]
    /// Opaque native settings validated by the selected Fabric adapter.
    pub settings: Option<serde_json::Map<String, serde_json::Value>>,
    /// Fabric harness implementation for the sandbox agent.
    pub kind: super::HarnessKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's runtime section, passed to Fabric unchanged, such as timeout_seconds and max_turns. The deployment sets artifacts and, where both the CLI's Fabric catalog and the image's adapter accept it, keep_state; a different authored value fails.
    pub runtime: Option<FabricSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's environment section, passed to Fabric unchanged. The deployment sets provider to local and workspace to /sandbox/workspace; a different authored value fails.
    pub environment: Option<FabricSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's discovery section, passed to Fabric unchanged: additional descriptor discovery paths in the sandbox.
    pub discovery: Option<FabricSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's telemetry section, passed to Fabric unchanged, such as providers.relay. NemoClaw grants no network access for its exporters.
    pub telemetry: Option<FabricSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "FabricSection")]
    /// Fabric's relay section, passed to Fabric unchanged, such as Relay plugins. Relay validates and activates them.
    pub relay: Option<FabricSection>,
}
