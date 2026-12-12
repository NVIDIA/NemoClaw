<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Reference External Gateway

These files install a production OpenShell gateway for NemoClaw's external-gateway documents, such as [external-gateway.yaml](../external-gateway.yaml).
The gateway operator installs them with Helm and `kubectl`, and NemoClaw needs no access to the cluster.
[Choosing a Gateway](../../../../docs/build-deploy/kubernetes.md#choosing-a-gateway) compares this with a managed gateway.

| File | What It Sets |
|---|---|
| [values.yaml](values.yaml) | Chart values: two replicas on different nodes, sharing PostgreSQL; certificates that cert-manager issues and renews; OIDC tokens for clients; and a Gateway API listener on port 443 that re-encrypts to the gateway |
| [values-openshift.yaml](values-openshift.yaml) | The OpenShift changes, applied after `values.yaml`: a pass-through Route instead of the Gateway API, and user and group IDs from `restricted-v2` |
| [pod-disruption-budget.yaml](pod-disruption-budget.yaml) | OpenShell's PodDisruptionBudget, which keeps one replica serving while a node drains |
| [pod-monitor.yaml](pod-monitor.yaml) | OpenShell's PodMonitor, which scrapes each replica's metrics port |

Every setting is a documented value of the OpenShell chart, at the version NemoClaw pins.
OpenShell's guides explain them: [High Availability](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/kubernetes/high-availability.mdx), [Managing Certificates](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/kubernetes/managing-certificates.mdx), [Access Control](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/kubernetes/access-control.mdx), [Ingress](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/kubernetes/ingress.mdx), [OpenShift](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/kubernetes/openshift.mdx), and [Gateway Metrics](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/observability/gateway-metrics.mdx).

## Prerequisites

The files install release `openshell` in namespace `openshell`, whose names the anti-affinity rule, the PodDisruptionBudget, and the PodMonitor select.
Before the install, the cluster needs the following:

- Two or more schedulable nodes, because the replicas must run on different nodes.
- What [Preparing the Cluster](../../../../docs/build-deploy/kubernetes.md#preparing-the-cluster) lists for any NemoClaw gateway: Agent Sandbox, a StorageClass, and a network plugin that enforces NetworkPolicy.
- cert-manager, and an Issuer or ClusterIssuer that signs the gateway's host name, which `certManager.serverIssuerRef` names.
- On Kubernetes, a Gateway API implementation that supports BackendTLSPolicy, with the GatewayClass that `grpcRoute.gateway.className` names.
  With Envoy Gateway, also apply the `BackendTrafficPolicy` from [Reaching an External Gateway Through an Ingress](../../../../docs/build-deploy/kubernetes.md#reaching-an-external-gateway-through-an-ingress) after the install, because Envoy Gateway otherwise ends agent requests after 15 seconds.
- On OpenShift, a host name that reaches the cluster's router.
- PostgreSQL that every gateway pod can reach, with room for each replica's connections, and a Secret named `openshell-postgres` in the namespace whose `uri` key holds the connection URI.
- An OIDC issuer.
  NemoClaw's token needs the `admin_role` role, as [Preparing for Either Gateway](../../../../docs/build-deploy/kubernetes.md#preparing-for-either-gateway) describes.
  For an issuer whose certificate a private CA signed, create a ConfigMap whose `ca.crt` key holds that CA, and name it in `server.oidc.caConfigMapName`.
- For the PodMonitor, the Prometheus Operator.

## Installing the Gateway

Replace each `REPLACE` value in `values.yaml`, and in `values-openshift.yaml` on OpenShift.
Then install the chart at the `openshell` version that your release's `version-pins.json` lists as `components.gateway.version`, or for a source build the one in [versions.json](../../../../versions.json):

```sh
kubectl create namespace openshell
kubectl --namespace openshell create secret generic openshell-postgres \
  --from-literal=uri='postgresql://REPLACE_WITH_USER:REPLACE_WITH_PASSWORD@REPLACE_WITH_HOST:5432/openshell'
helm upgrade --install openshell oci://quay.io/ai-openshell/charts/openshell \
  --version "$OPENSHELL_VERSION" --namespace openshell \
  --values values.yaml --wait
kubectl apply -f pod-disruption-budget.yaml -f pod-monitor.yaml
```

On OpenShift, add `--values values-openshift.yaml` after `--values values.yaml`.

The gateway also needs the settings that [What the Gateway Operator Provides](../../../../docs/build-deploy/kubernetes.md#what-the-gateway-operator-provides) lists for your documents, such as `image_pull_secrets`, in the `openshell.drivers.kubernetes` table under `gatewayConfig`.

## Connecting NemoClaw

In a copy of [external-gateway.yaml](../external-gateway.yaml), or of the [OpenShift one](../../openshift/external-gateway.yaml), set `spec.gateway` as follows:

- `endpoint`: `https://` and the gateway's host name.
- `credential`: the variable that holds a token from the OIDC issuer for the gateway's audience.
- `tls`: delete `certificate` and `key`, because the gateway verifies no client certificates.
  Keep `ca` when a private CA signed the gateway's certificate from `serverIssuerRef`, and delete `tls` when a publicly trusted CA signed it.

Then plan and apply as [Connecting to the External Gateway](../../../../docs/build-deploy/kubernetes.md#connecting-to-the-external-gateway) describes.

## What Is Tested

A contract test renders `values.yaml`, alone and with `values-openshift.yaml`, in the pinned chart, and checks that the PodDisruptionBudget and the PodMonitor select the gateway's pods and no others.
The live kind case `kind-kubernetes-external` runs a NemoClaw deployment against the pinned chart with its own certificates and an OIDC token, but not with these files.

CI doesn't install these files.
They ran by hand on a three-node k3d cluster behind Envoy Gateway, with OpenShell 0.1.10 and then 0.1.12, as [#15121](https://github.com/NVIDIA/NemoClaw/issues/15121) records.
Each run deleted one of the two gateway pods while NemoClaw applied three OpenClaw sandboxes.
On 0.1.10 the apply succeeded.
On 0.1.12 the deleted pod was creating a sandbox, so the apply failed with `OpenShell did not confirm whether the create took effect`.
A second apply bound that sandbox, but OpenShell then refused to delete it, as [Current Limits](../../../../docs/resources/limits.md#data-and-cleanup) describes.
In both runs, all three agents replied, plans found no changes before and after the listener certificate was reissued, and Prometheus scraped both replicas.
The OpenShift variant has not run on OpenShift.
