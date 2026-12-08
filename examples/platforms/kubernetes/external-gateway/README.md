<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Operator-Managed High-Availability External Gateway

These templates configure an operator-managed OpenShell gateway for production Kubernetes and OpenShift clusters at NemoClaw's pinned OpenShell version (`0.0.48`).
Once the gateway is running, deploy NemoClaw agents against it with [external-gateway.yaml](../external-gateway.yaml) or [OpenShift external-gateway.yaml](../../openshift/external-gateway.yaml), as [Deploying With an External Gateway](../../../../docs/build-deploy/kubernetes.md#deploying-with-an-external-gateway) describes.

## Files

| File | Purpose |
|---|---|
| [values.yaml.example](values.yaml.example) | Base Helm values for Kubernetes: two Deployment replicas backed by PostgreSQL (`server.externalDbSecret`), pod anti-affinity, cert-manager TLS certificates, OIDC authentication, `ClusterIP` Service, and a Gateway API `GRPCRoute` with `BackendTLSPolicy` |
| [values-openshift.yaml.example](values-openshift.yaml.example) | OpenShift overlay applied after `values.yaml`: switches from `GRPCRoute` to a TLS-passthrough `openshiftRoute` and leaves UID and `fsGroup` unset for `restricted-v2` admission |
| [poddisruptionbudget.yaml.example](poddisruptionbudget.yaml.example) | `PodDisruptionBudget` keeping at least one gateway replica available during voluntary node drains |
| [podmonitor.yaml.example](podmonitor.yaml.example) | Prometheus Operator `PodMonitor` scraping `/metrics` on port `metrics` (`9090`) every 30 seconds |

## Before You Install

1. Install [Agent Sandbox 1.0.3](https://github.com/kubernetes-sigs/agent-sandbox/releases/tag/v1.0.3) and confirm a network plugin enforces `NetworkPolicy`.
2. Provision PostgreSQL and create the `openshell-postgres` Secret in the `openshell` namespace with a `uri` key (`postgresql://USER:PASSWORD@HOST:5432/openshell`).
   Multi-replica Deployments require PostgreSQL; the chart's default SQLite database works only for a single StatefulSet replica.
3. Install cert-manager and confirm the `ClusterIssuer` (or `Issuer`) named in `certManager.serverIssuerRef` exists.
4. Configure an OIDC issuer with a role claim carrying admin and user roles, and create the `oidc-issuer-ca` ConfigMap (`ca.crt`) in the `openshell` namespace if a private CA signed the issuer.
5. On standard Kubernetes with Gateway API, create the parent `Gateway` (`openshell-gateway` in `gateway-system`) and apply a `BackendTrafficPolicy` disabling the proxy's default request timeout on the generated `GRPCRoute` ([Reaching an External Gateway Through an Ingress](../../../../docs/build-deploy/kubernetes.md#reaching-an-external-gateway-through-an-ingress)).

## Installing the Gateway

Copy the example files to working copies, replace the placeholder hostnames, issuer URLs, and Secret names, and install the pinned OpenShell chart:

```sh
# Standard Kubernetes (Gateway API GRPCRoute)
helm upgrade --install openshell oci://ghcr.io/nvidia/openshell/charts/openshell \
  --version 0.0.48 --namespace openshell --create-namespace \
  -f values.yaml

# OpenShift (TLS-passthrough Route + restricted-v2 security contexts)
helm upgrade --install openshell oci://ghcr.io/nvidia/openshell/charts/openshell \
  --version 0.0.48 --namespace openshell --create-namespace \
  -f values.yaml -f values-openshift.yaml
```

Then apply the disruption budget and, if Prometheus Operator is installed, the `PodMonitor`:

```sh
kubectl apply -f poddisruptionbudget.yaml
kubectl apply -f podmonitor.yaml
```

## Security Notes

- The chart's metrics listener (`service.metricsPort: 9090`) serves plaintext unauthenticated HTTP by default.
  Keep `service.type: ClusterIP` and restrict ingress to port `9090` with a `NetworkPolicy`, or enable `metrics.tls` with dedicated Secrets separate from the gateway's client CA.
- Because `values.yaml.example` terminates client TLS at the Gateway API listener (`grpcRoute.backendTLSPolicy.enabled: true`), `server.tls.enableMtls` is set to `false` and clients authenticate with OIDC bearer tokens.
  On OpenShift, the passthrough Route forwards TLS unmodified, so you can leave `enableMtls: false` for OIDC-only access or set `enableMtls: true` for mutual TLS.

## What Is Tested

Unit tests check that every `.yaml.example` file here parses as valid YAML and sets the expected chart keys and label selectors.
No CI job deploys this multi-replica Helm configuration to a live cluster or runs a replica-failover check ([current limits](../../../../docs/resources/limits.md#platforms-models-and-placement)).
