// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Publish the shared supervisor's application listener separately from
//! the gateway API. OpenShell owns hostnames, TLS termination and routing.

use super::{
    Spec,
    cluster::{Cluster, GENERATION_LABEL, NOT_ADOPTED, Owned},
    receipt::Receipt,
};
use crate::{ObservationError, config::KubernetesServiceIngress};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;

pub(super) const LISTENER_PORT: u16 = 9443;

/// Inputs of the gateway resource's service_ingress block. Only an explicit
/// gateway NodePort adds the second Service; a Route stays with Helm.
#[derive(Serialize, Deserialize, schemars::JsonSchema)]
pub(super) struct Publication {
    #[serde(flatten)]
    pub settings: KubernetesServiceIngress,
    /// Optional API endpoint from expose.service. Publish only its gRPC port, never metrics.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(default, with = "String")]
    pub gateway_endpoint: Option<String>,
}

pub(super) struct Ingress<'a> {
    spec: &'a Spec,
    namespace: &'a str,
    settings: &'a KubernetesServiceIngress,
}

impl<'a> Ingress<'a> {
    pub(super) fn new(spec: &'a Spec) -> Option<Self> {
        let target = spec.settings.cluster()?;
        Some(Self {
            spec,
            namespace: &target.namespace,
            settings: target.service_ingress.as_ref()?,
        })
    }

    fn selector(&self) -> Value {
        json!({
            "app.kubernetes.io/name": "openshell-supervisor",
            "app.kubernetes.io/instance": self.spec.name,
            "app.kubernetes.io/component": "supervisor",
        })
    }

    // Install the policy first and withdraw the Service first. Local keeps
    // the client's source IP for the policy at the receiving node.
    fn objects(&self) -> Result<Vec<Value>, ObservationError> {
        let metadata =
            json!({"name": format!("{}-apps", self.spec.name), "namespace": self.namespace});
        let selector = self.selector();
        let from: Vec<_> = self
            .settings
            .source_cidrs
            .iter()
            .map(|cidr| json!({"ipBlock":{"cidr":cidr}}))
            .collect();
        let port = self.settings.node_port().ok_or(ObservationError::Query)?;
        let mut objects = vec![
            json!({
                "apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy", "metadata": metadata,
                "spec": {
                    "podSelector": {"matchLabels": selector}, "policyTypes": ["Ingress"],
                    "ingress": [{"from": from, "ports": [{"protocol":"TCP", "port":LISTENER_PORT}]}]
                }
            }),
            json!({
                "apiVersion":"v1", "kind":"Service", "metadata":metadata,
                "spec":{
                    "type":"NodePort", "externalTrafficPolicy":"Local", "selector":selector,
                    "ports":[{"name":"https", "protocol":"TCP", "port":LISTENER_PORT,
                              "targetPort":"app", "nodePort":port}]
                }
            }),
        ];
        // The chart publishes all ports of its Service together. Keep the
        // host-count metric on ClusterIP and publish only the API here.
        if let Some(expose) = self.spec.settings.cluster().and_then(|t| t.expose.as_ref())
            && expose.service.is_some()
        {
            let node_port = url::Url::parse(&expose.endpoint)
                .ok()
                .and_then(|url| url.port_or_known_default())
                .ok_or(ObservationError::Query)?;
            objects.push(json!({
                "apiVersion": "v1", "kind": "Service",
                "metadata": {"name": format!("{}-api", self.spec.name), "namespace": self.namespace},
                "spec": {
                    "type": "NodePort",
                    "selector": {"app.kubernetes.io/name": "openshell", "app.kubernetes.io/instance": self.spec.name},
                    "ports": [{"name":"grpc", "protocol":"TCP", "appProtocol":"grpc",
                               "port":super::operations::GATEWAY_PORT, "targetPort":"grpc", "nodePort":node_port}]
                }
            }));
        }
        Ok(objects)
    }

    pub(super) async fn plan(
        &self,
        cluster: &Cluster,
        receipt: Option<&Receipt>,
    ) -> Result<(), ObservationError> {
        if !cluster
            .secret_exists(self.namespace, &self.settings.tls_secret_name)
            .await?
        {
            return Err(ObservationError::Backend(
                "serviceIngress requires an existing TLS Secret in the gateway namespace; create it before planning",
            ));
        }
        for (index, object) in self.objects()?.iter().enumerate() {
            let address = Owned::new(object, "");
            if receipt.is_none_or(|r| index >= r.service_ingress.len())
                && cluster.get(&address).await?.is_some()
            {
                return Err(address.changed(NOT_ADOPTED));
            }
        }
        Ok(())
    }

    // A generic Service cannot choose the owner from a pool of supervisors.
    // Check the installed chart's selector, not only the requested topology.
    async fn supervisor(&self, cluster: &Cluster) -> Result<(), ObservationError> {
        let address = Owned {
            api_version: "apps/v1".into(),
            kind: "Deployment".into(),
            name: format!("{}-supervisor", self.spec.name),
            namespace: self.namespace.into(),
            uid: String::new(),
        };
        let supervisor = cluster
            .get(&address)
            .await?
            .ok_or(ObservationError::Incomplete)?;
        let annotations = supervisor.metadata.annotations.as_ref();
        let annotation = |key: &str| annotations.and_then(|map| map.get(key)).map(String::as_str);
        if annotation("meta.helm.sh/release-name") != Some(&self.spec.name)
            || annotation("meta.helm.sh/release-namespace") != Some(self.namespace)
            || supervisor.data["spec"]["selector"]["matchLabels"] != self.selector()
            || supervisor.data["spec"]["replicas"] != 1
        {
            return Err(address.changed("must be the gateway release's single shared supervisor"));
        }
        Ok(())
    }

    /// A partial installation remains bound but not running. During removal
    /// accept a completed delete whose receipt write was interrupted.
    pub(super) async fn observe(
        &self,
        cluster: &Cluster,
        receipt: &Receipt,
        removing: bool,
    ) -> Result<bool, ObservationError> {
        let objects = self.objects()?;
        let recorded = &receipt.service_ingress;
        if recorded.len() > objects.len() {
            return Err(ObservationError::BindingMismatch);
        }
        for (owned, wanted) in recorded.iter().zip(&objects) {
            if owned.uid.is_empty() || *owned != Owned::new(wanted, &owned.uid) {
                return Err(ObservationError::BindingMismatch);
            }
            if removing && cluster.get(owned).await?.is_none() {
                continue;
            }
            let object = cluster.verify(owned).await?;
            if object
                .metadata
                .labels
                .as_ref()
                .and_then(|labels| labels.get(GENERATION_LABEL))
                != Some(&self.spec.generation)
            {
                return Err(owned.changed("no longer carries this gateway's generation"));
            }
            // The API assigns other Service fields, such as clusterIP.
            if !removing
                && wanted["spec"]
                    .as_object()
                    .unwrap()
                    .iter()
                    .any(|(key, value)| object.data["spec"][key] != *value)
            {
                return Err(owned.changed("no longer matches the serviceIngress settings"));
            }
        }
        if !removing {
            self.supervisor(cluster).await?;
        }
        Ok(recorded.len() == objects.len())
    }

    pub(super) async fn ensure(
        &self,
        cluster: &Cluster,
        receipt: &mut Receipt,
        directory: &Path,
    ) -> Result<(), ObservationError> {
        self.supervisor(cluster).await?;
        for object in self
            .objects()?
            .into_iter()
            .skip(receipt.service_ingress.len())
        {
            receipt.service_ingress.push(cluster.create(object).await?);
            receipt.save(directory)?;
        }
        Ok(())
    }
}
