// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Kubernetes gateways on an explicitly selected cluster.
//!
//! Every operation connects with the kubeconfig file and context named in the
//! deployment YAML, or, when it names neither, with the service account of the
//! pod that runs NemoClaw. `KUBECONFIG` and `~/.kube/config` are never
//! consulted, and a named kubeconfig ignores the pod's service variables, so
//! one deployment cannot reach another cluster by accident.

pub mod auth;
pub mod cluster;
pub mod connection;
pub mod gateway;
mod ingress;
pub mod issuer;
pub mod operations;
pub mod receipt;
pub mod storage;

use crate::{Error, ObservationError, config::ManagedGateway};
use kube::config::{KubeConfigOptions, Kubeconfig, KubeconfigError};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// NemoClaw resources surrounding the Helm release.
pub const STORAGE_KIND: &str = "kubernetes_storage";
pub const AUTH_KIND: &str = "kubernetes_auth";
pub const GATEWAY_KIND: &str = "kubernetes_gateway";
/// Environment names that carry the gateway's generated client credentials
/// from the runtime stage to the OpenShell provider. Authored references may
/// not use them.
pub const TOKEN_ENV: &str = "NEMOCLAW_MANAGED_K8S_TOKEN";
pub const CA_ENV: &str = "NEMOCLAW_MANAGED_K8S_CA";
pub const CERT_ENV: &str = "NEMOCLAW_MANAGED_K8S_CERT";
pub const KEY_ENV: &str = "NEMOCLAW_MANAGED_K8S_KEY";
/// Directory holding the gateway's private receipt and generated material.
pub const STATE_ENV: &str = "NEMOCLAW_KUBERNETES_STATE";
/// The variables a pod's service account configuration reads to find the
/// API server; its token and CA are fixed files in the pod.
pub const POD_VARIABLES: [&str; 2] = ["KUBERNETES_SERVICE_HOST", "KUBERNETES_SERVICE_PORT"];

/// The managed specification one Kubernetes resource is compiled from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Spec {
    pub layout: u32,
    pub kind: String,
    pub name: String,
    pub owner: String,
    pub generation: String,
    pub settings: ManagedGateway,
}

impl Spec {
    pub fn validate(&self) -> Result<(), Error> {
        let identifier = crate::config::constraints::matches;
        if self.layout != 1
            || !matches!(self.kind.as_str(), STORAGE_KIND | AUTH_KIND | GATEWAY_KIND)
            || !identifier(r"^nc-[a-f0-9]{16}-gateway$", &self.name)
            || !identifier(r"^[a-f0-9-]{36}$", &self.owner)
            || !identifier(r"^[a-f0-9]{32}$", &self.generation)
            || self.settings.cluster().is_none()
        {
            return Err(Error::Conflict(
                "invalid managed Kubernetes identity or layout",
            ));
        }
        self.settings.validate_managed()?;
        Ok(())
    }
    /// The same deployment's specification for its other resource kind.
    pub fn with_kind(&self, kind: &str) -> Self {
        Self {
            kind: kind.into(),
            ..self.clone()
        }
    }
    pub fn decode(value: &str) -> Result<Self, Error> {
        let spec: Self = serde_json::from_str(value)
            .map_err(|_| Error::Conflict("invalid managed Kubernetes specification"))?;
        spec.validate()?;
        Ok(spec)
    }
    pub fn encode(&self) -> Result<String, Error> {
        self.validate()?;
        serde_json::to_string(self)
            .map_err(|_| Error::State("cannot encode Kubernetes specification"))
    }
    /// Resource attributes naming this specification's resource; the
    /// `environment` list is carried as JSON in `environment_json`, and
    /// `kubeconfig_env` and `context` are empty without a kubeconfig.
    ///
    /// # Errors
    /// Returns an error if the specification is invalid.
    pub fn row(&self) -> Result<crate::backend::Row, Error> {
        self.validate()?;
        let target = self
            .settings
            .cluster()
            .ok_or(Error::State("missing Kubernetes settings"))?;
        let driver = self.settings.compute_driver().as_str().to_owned();
        let profile = serde_json::to_value(target.authentication.profile)
            .ok()
            .and_then(|value| value.as_str().map(str::to_owned))
            .ok_or(Error::State("cannot encode Kubernetes authentication"))?;
        let mut row: crate::backend::Row = ATTRIBUTES
            .into_iter()
            .zip([
                self.name.clone(),
                self.owner.clone(),
                self.generation.clone(),
                driver,
                target
                    .kubeconfig
                    .as_ref()
                    .map(|file| file.env.clone())
                    .unwrap_or_default(),
                target.context.clone().unwrap_or_default(),
                target.namespace.clone(),
                profile,
            ])
            .map(|(attribute, value)| (attribute.to_owned(), value))
            .collect();
        if !target.environment.is_empty() {
            row.insert(
                ENVIRONMENT_FIELD.into(),
                serde_json::to_string(&target.environment)
                    .map_err(|_| Error::State("cannot encode Kubernetes environment"))?,
            );
        }
        // An OIDC profile's settings travel as JSON; development has none.
        if target.authentication.profile == crate::config::KubernetesAuthenticationProfile::Oidc {
            let mut settings = serde_json::to_value(&target.authentication)
                .map_err(|_| Error::State("cannot encode Kubernetes authentication"))?;
            settings
                .as_object_mut()
                .map(|object| object.remove("profile"));
            row.insert(OIDC_FIELD.into(), settings.to_string());
        }
        if self.kind == GATEWAY_KIND
            && let Some(ingress) = &target.service_ingress
        {
            let settings = serde_json::to_value(ingress::Publication {
                settings: ingress.clone(),
                gateway_endpoint: target
                    .expose
                    .as_ref()
                    .filter(|e| e.service.is_some())
                    .map(|e| e.endpoint.clone()),
            })
            .map_err(|_| Error::State("cannot encode Kubernetes service ingress"))?;
            row.insert(INGRESS_FIELD.into(), settings.to_string());
        }
        Ok(row)
    }
    /// The `kind` resource's specification named by its attributes.
    ///
    /// # Errors
    /// Returns an incomplete observation for missing attributes and a conflict
    /// for invalid ones.
    pub fn from_row(kind: &str, row: &crate::backend::Row) -> Result<Self, Error> {
        if !matches!(kind, STORAGE_KIND | AUTH_KIND | GATEWAY_KIND) {
            return Err(ObservationError::BindingMismatch.into());
        }
        let get = |attribute: &str| {
            row.get(attribute)
                .filter(|value| !value.is_empty())
                .cloned()
                .ok_or(ObservationError::Incomplete)
        };
        // Empty when no kubeconfig is named; the specification's validation
        // requires both or neither.
        let optional = |attribute: &str| {
            row.get(attribute)
                .map(|value| (!value.is_empty()).then(|| value.clone()))
                .ok_or(ObservationError::Incomplete)
        };
        let invalid = || Error::Conflict("invalid managed Kubernetes attribute");
        let parse = |attribute: &str| -> Result<serde_json::Value, Error> {
            Ok(serde_json::Value::String(get(attribute)?))
        };
        let provider: crate::config::ComputeDriver =
            serde_json::from_value(parse("compute_driver")?).map_err(|_| invalid())?;
        if !provider.is_kubernetes() {
            return Err(invalid());
        }
        let environment = match row.get(ENVIRONMENT_FIELD).filter(|value| !value.is_empty()) {
            Some(encoded) => serde_json::from_str(encoded).map_err(|_| invalid())?,
            None => Vec::new(),
        };
        let mut authentication = match row.get(OIDC_FIELD).filter(|value| !value.is_empty()) {
            Some(encoded) => {
                serde_json::from_str::<serde_json::Value>(encoded).map_err(|_| invalid())?
            }
            None => serde_json::json!({}),
        };
        if !authentication.is_object() {
            return Err(invalid());
        }
        authentication["profile"] = parse("authentication_profile")?;
        let authentication: crate::config::KubernetesAuthentication =
            serde_json::from_value(authentication).map_err(|_| invalid())?;
        let (service_ingress, expose) = match row.get(INGRESS_FIELD).filter(|v| !v.is_empty()) {
            Some(value) if kind == GATEWAY_KIND => {
                use crate::config::{ExposureService, ExposureServiceType, KubernetesExpose};
                let publication: ingress::Publication =
                    serde_json::from_str(value).map_err(|_| invalid())?;
                let expose = publication
                    .gateway_endpoint
                    .map(|endpoint| KubernetesExpose {
                        endpoint,
                        service: Some(ExposureService {
                            service_type: ExposureServiceType::NodePort,
                        }),
                        route: None,
                    });
                (Some(publication.settings), expose)
            }
            Some(_) => return Err(invalid()),
            None => (None, None),
        };
        let cluster = Box::new(crate::config::ManagedKubernetes {
            kubeconfig: optional("kubeconfig_env")?.map(|env| crate::config::FileRef { env }),
            context: optional("context")?,
            namespace: get("namespace")?,
            authentication,
            environment,
            service_ingress,
            expose,
            // StorageClass and resource requests configure only Helm.
            data_storage_class: None,
            resources: None,
        });
        let spec = Self {
            layout: 1,
            kind: kind.into(),
            name: get("name")?,
            owner: get("owner")?,
            generation: get("generation")?,
            settings: ManagedGateway {
                target: match provider {
                    crate::config::ComputeDriver::OpenShift => {
                        crate::config::ManagedTarget::OpenShift(cluster)
                    }
                    _ => crate::config::ManagedTarget::Kubernetes(cluster),
                },
                ..Default::default()
            },
        };
        spec.validate()?;
        Ok(spec)
    }
}

/// String attributes of the managed Kubernetes resources. The provider
/// derives the gateway endpoint from the target when it connects.
pub const ATTRIBUTES: [&str; 8] = [
    "name",
    "owner",
    "generation",
    "compute_driver",
    "kubeconfig_env",
    "context",
    "namespace",
    "authentication_profile",
];
/// Row field carrying the `environment` list as JSON.
pub const ENVIRONMENT_FIELD: &str = "environment_json";
/// Row field carrying an OIDC profile's settings as JSON.
pub const OIDC_FIELD: &str = "oidc_json";
/// Only the gateway resource provisions the application Service and policy.
pub const INGRESS_FIELD: &str = "service_ingress_json";
pub static SERVICE_INGRESS: std::sync::LazyLock<nemoclaw_tofu::Structured> =
    std::sync::LazyLock::new(|| {
        let schema = schemars::schema_for!(ingress::Publication).to_value();
        nemoclaw_tofu::Structured {
            attribute: "service_ingress",
            field: INGRESS_FIELD,
            shape: crate::hcl_schema::Shape::Object(
                crate::hcl_schema::fields(&schema, &[]).expect("typed service ingress"),
            ),
        }
    });

/// Check one attribute without the others, explaining a rejected value
/// without echoing it.
pub fn check_attribute(attribute: &str, value: &str) -> Result<(), &'static str> {
    let (pattern, requirement) = match attribute {
        "name" => (
            r"^nc-[a-f0-9]{16}-gateway$",
            "must be nc-, 16 lowercase hexadecimal characters, and -gateway",
        ),
        "owner" => (r"^[a-f0-9-]{36}$", "must be a lowercase UUID"),
        "generation" => (
            r"^[a-f0-9]{32}$",
            "must be 32 lowercase hexadecimal characters",
        ),
        "compute_driver" => (
            r"^(kubernetes|openshift)$",
            "must be kubernetes or openshift",
        ),
        "authentication_profile" => (r"^(development|oidc)$", "must be development or oidc"),
        "namespace" => (
            r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$",
            "must be a Kubernetes namespace name",
        ),
        // Empty when the pod's service account replaces a kubeconfig.
        "kubeconfig_env" => (
            r"^(?:[A-Z_][A-Z0-9_]*)?$",
            "must be empty or an uppercase environment variable name",
        ),
        _ => return Ok(()),
    };
    if crate::config::constraints::matches(pattern, value) {
        Ok(())
    } else {
        Err(requirement)
    }
}

/// The kubeconfig file and context a deployment names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClusterTarget {
    pub kubeconfig: PathBuf,
    pub context: String,
}

// Resolve before handing the path to children that run in a state directory.
pub(crate) fn kubeconfig_path(value: &str) -> Result<PathBuf, ObservationError> {
    std::path::absolute(value).map_err(|_| ObservationError::Authentication)
}

/// Connect to the target's context. The kubeconfig's exec credential plugins
/// run as written, with this process's environment: the caller's in the SDK,
/// and the platform variables plus the gateway target's `environment` inside
/// OpenTofu's providers.
pub async fn connect(target: &ClusterTarget) -> Result<kube::Client, ObservationError> {
    let kubeconfig =
        Kubeconfig::read_from(&target.kubeconfig).map_err(|_| ObservationError::Authentication)?;
    let options = KubeConfigOptions {
        context: Some(target.context.clone()),
        ..KubeConfigOptions::default()
    };
    let config = kube::Config::from_custom_kubeconfig(kubeconfig, &options)
        .await
        .map_err(|error| match error {
            // A context the kubeconfig lacks is a configuration error, not rejected credentials.
            KubeconfigError::LoadContext(_) => ObservationError::MissingContext(
                ObservationError::sanitized_detail(&target.context),
            ),
            _ => ObservationError::Authentication,
        })?;
    client(config)
}

/// Connect with the service account of the pod this process runs in:
/// `KUBERNETES_SERVICE_HOST` and `KUBERNETES_SERVICE_PORT` locate the API
/// server, and the pod's service account files hold the token and CA. Unlike
/// `kube::Config::infer`, this never reads a kubeconfig.
pub fn connect_in_cluster() -> Result<kube::Client, ObservationError> {
    let config = kube::Config::incluster().map_err(|_| ObservationError::Authentication)?;
    client(config)
}

pub use connection::Connection;

/// The managed Kubernetes gateway's specification, or `None` for other
/// gateways. Providers connect to the gateway with it.
pub fn gateway_spec(
    document: &crate::config::Document,
    generations: &crate::compile::Generations,
) -> Result<Option<Spec>, Error> {
    let Some(settings) = document
        .spec
        .gateway
        .as_managed()
        .filter(|settings| settings.cluster().is_some())
    else {
        return Ok(None);
    };
    let spec = Spec {
        layout: 1,
        kind: GATEWAY_KIND.into(),
        name: format!("{}-gateway", document.workspace()),
        owner: document.metadata.uid.clone(),
        generation: generations
            .get(GATEWAY_KIND)
            .ok_or(ObservationError::Incomplete)?
            .clone(),
        settings: settings.clone(),
    };
    spec.validate()?;
    Ok(Some(spec))
}

/// The API server URL the target's context selects.
pub fn server(target: &ClusterTarget) -> Result<String, ObservationError> {
    let kubeconfig =
        Kubeconfig::read_from(&target.kubeconfig).map_err(|_| ObservationError::Authentication)?;
    let context = kubeconfig
        .contexts
        .iter()
        .find(|context| context.name == target.context)
        .and_then(|context| context.context.as_ref())
        .ok_or(ObservationError::Authentication)?;
    kubeconfig
        .clusters
        .iter()
        .find(|cluster| cluster.name == context.cluster)
        .and_then(|cluster| cluster.cluster.as_ref())
        .and_then(|cluster| cluster.server.clone())
        .ok_or(ObservationError::Authentication)
}

/// A client for `config`. The workspace links both rustls providers, so one
/// must be chosen; the provider binary installs ring at startup, and this
/// covers every other caller.
pub fn client(config: kube::Config) -> Result<kube::Client, ObservationError> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    kube::Client::try_from(config).map_err(|_| ObservationError::Transport)
}
