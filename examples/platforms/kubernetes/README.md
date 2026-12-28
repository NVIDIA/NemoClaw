<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Kubernetes Examples

Choose an example, copy it to your own deployment directory, and replace the values its header lists.
[Deploying to Kubernetes](../../../docs/build-deploy/kubernetes.md) lists the cluster prerequisites and walks through plan, apply and destroy for a managed and an external gateway.

## Choose an Example

| File | Gateway | Agents and inference | What it shows |
|---|---|---|---|
| [managed-development.yaml](managed-development.yaml) | Managed, `development` profile | Three OpenClaw agents on hosted NVIDIA inference | The guide's starting point |
| [in-cluster/](in-cluster/README.md) | Managed, `development` profile | One OpenClaw agent on hosted NVIDIA inference | Run the CLI from Jobs with a service account, a mounted Secret, and persistent state |
| [sandbox-placement.yaml](sandbox-placement.yaml) | Managed, `development` profile | One OpenClaw agent on hosted NVIDIA inference | A node selector, a toleration, CPU and memory requests and limits, and the StorageClass and size of the sandbox's claim |
| [published-nodeport.yaml](published-nodeport.yaml) | Managed, `oidc` profile | One OpenClaw agent on hosted NVIDIA inference | A gateway that a NodePort Service publishes, for the OpenShell CLI |
| [published-route.yaml](../openshift/published-route.yaml) | Managed on OpenShift, `oidc` profile | One OpenClaw agent on hosted NVIDIA inference | A gateway that a pass-through OpenShift Route publishes, for the OpenShell CLI |
| [managed-oidc.yaml](managed-oidc.yaml) | Managed, `oidc` profile | OpenClaw and Hermes on hosted NVIDIA inference | [Tokens from your OIDC issuer](../../../docs/build-deploy/kubernetes.md#authenticating-through-an-existing-oidc-issuer) and [images from a private registry](../../../docs/build-deploy/kubernetes.md#referencing-registry-credentials) |
| [hosted-nvidia.yaml](hosted-inference/hosted-nvidia.yaml) and [hosted-nvidia.tf](hosted-inference/hosted-nvidia.tf) | Managed, `development` profile | OpenClaw and Hermes on hosted NVIDIA inference | Agent files on PVCs you create, in YAML and in HCL; [the GTC DC guide](../../gtc-dc/README.md#amd64-kubernetes-with-nvidia-cloud-inference) prepares the claims |
| [in-cluster-vllm.yaml](vllm/in-cluster-vllm.yaml) | Managed, `development` profile | One OpenClaw agent on a vLLM server you run, with a key | [A model server in the cluster](../../../docs/build-deploy/kubernetes.md#using-a-model-server-in-the-cluster) |
| [in-cluster-ollama.yaml](ollama/in-cluster-ollama.yaml) | Managed, `development` profile | One OpenClaw agent on an Ollama server you run, without a key | The same, for a server without a key |
| [external-gateway.yaml](external-gateway.yaml) | External | Three OpenClaw agents on an inference endpoint you name | [An external gateway](../../../docs/build-deploy/kubernetes.md#deploying-with-an-external-gateway), reached with TLS and a bearer token |
| [external-gateway/](external-gateway/README.md) | External, which its operator installs | None: chart values and manifests for the gateway itself | A production gateway for `external-gateway.yaml`: two replicas on PostgreSQL, certificates from cert-manager, OIDC tokens, metrics, and a Gateway API listener or OpenShift Route |
| [Multi-tenancy](multi-tenancy/README.md) | External, OIDC | One Hermes agent per team on hosted NVIDIA inference | Apply one tenant inventory and a shared template, let one team change its assistant through Git, and add a team while preserving existing namespaces and data |
| [gpu-autoscaling/](gpu-autoscaling/README.md) | Managed, `development` or `oidc` profile | OpenClaw and Hermes on GPU inference pods that Kubernetes scales | One sandbox per user on a shared, autoscaled model Service, with a load script |

[OpenShift examples](../openshift/README.md) holds `published-route.yaml` and the OpenShift versions of `managed-development.yaml` and `external-gateway.yaml`.
[Deploying to OpenShift](../../../docs/build-deploy/openshift.md) describes what differs on OpenShift.

## Testing the Runner Jobs

The live kind suite uses the [in-cluster manifests](in-cluster/README.md) with its own [OIDC deployment and stub model](../../../crates/nemoclaw-e2e/cases/kind-kubernetes-in-cluster.yaml).

## Testing NemoClaw Deployment Documents

Unit tests check every NemoClaw document here against the schema and compile it.
Integration scenarios plan `hosted-nvidia.yaml` and `hosted-nvidia.tf`, and run `external-gateway.yaml` against a fake gateway that requires its TLS and bearer token.
A contract test renders the chart values in `external-gateway/` with the pinned chart, as [its README](external-gateway/README.md#what-is-tested) describes.
No CI job deploys these files to a cluster: the live kind suite deploys its own documents in [crates/nemoclaw-e2e/cases](../../../crates/nemoclaw-e2e/cases), including `kind-kubernetes-external`, which installs the pinned chart as an external gateway.

For each configuration, follow the linked cluster guide, copy the file, replace its deployment UID and listed environment values, and run the [shared lifecycle procedure](../../README.md#prepare-and-run-a-yaml-example).
Expect the declared gateway and sandboxes; verify each agent with an explicit request before checking unchanged apply and retained teardown.
The [hosted-inference profile setup](../../guides/nemotron-super.md#amd64-kubernetes-with-nvidia-cloud-inference) includes operator-provisioned PVCs, image metadata, and HCL variables for `hosted-nvidia.yaml` and `hosted-nvidia.tf`.
