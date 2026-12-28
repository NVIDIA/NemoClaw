<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Examples by Capability

Capabilities can be demonstrated in a basic configuration, a combined travel example, or a platform deployment. These links lead to the canonical files; requirements remain specific to each example.

Use the linked configuration's family README and the [shared run procedure](../README.md#prepare-and-run-a-yaml-example). Inclusion records what a file configures, not live qualification or compatibility with other combinations.

## Agent Authentication

- [hermes-auth.yaml](../features/hermes-auth.yaml)

## Autoscaling Integration

- [platforms/kubernetes/gpu-autoscaling/README.md](../platforms/kubernetes/gpu-autoscaling/README.md)

## Gateway Authentication and Publication

- [managed-oidc.yaml](../platforms/kubernetes/managed-oidc.yaml)
- [published-nodeport.yaml](../platforms/kubernetes/published-nodeport.yaml)
- [published-route.yaml](../platforms/openshift/published-route.yaml)

## Gateway Without Sandboxes

- [gateway-only.yaml](../platforms/docker/gateway-only.yaml)

## In-Cluster Deployment Jobs

Use the [runner guide](../platforms/kubernetes/in-cluster/README.md) with these files:

- [Deployment](../platforms/kubernetes/in-cluster/deployment.yaml), [service account and RBAC](../platforms/kubernetes/in-cluster/manifests/rbac.yaml), and [state claim](../platforms/kubernetes/in-cluster/manifests/state.yaml)
- Jobs to [plan](../platforms/kubernetes/in-cluster/manifests/plan.yaml), [apply](../platforms/kubernetes/in-cluster/manifests/apply.yaml), and [destroy](../platforms/kubernetes/in-cluster/manifests/destroy.yaml)

## Inference Routing

- [openclaw.yaml](../agents/openclaw.yaml)
- [inline-inference.yaml](../features/inline-inference.yaml)
- [multiple-models.yaml](../features/multiple-models.yaml)
- [multiple-providers.yaml](../features/multiple-providers.yaml)

## MCP Servers and Plugins

- [mcp.yaml](../features/mcp.yaml)
- [plugins.yaml](../features/plugins.yaml)

## Messaging Channels

- [discord-hermes.yaml](../features/discord-hermes.yaml)
- [discord-openclaw.yaml](../features/discord-openclaw.yaml)
- [slack-hermes.yaml](../features/slack-hermes.yaml)
- [slack-openclaw.yaml](../features/slack-openclaw.yaml)
- [teams-hermes.yaml](../features/teams-hermes.yaml)
- [teams-openclaw.yaml](../features/teams-openclaw.yaml)
- [telegram-hermes.yaml](../features/telegram-hermes.yaml)
- [telegram-openclaw.yaml](../features/telegram-openclaw.yaml)

## Multi-Tenant Deployments

- [multi-tenancy/deployment.yaml](../platforms/kubernetes/multi-tenancy/deployment.yaml)

## Policies and Multiple Sandboxes

- [explicit-policy.yaml](../features/explicit-policy.yaml)
- [multiple-sandboxes.yaml](../features/multiple-sandboxes.yaml)
- [shared-model.yaml](../platforms/docker/vllm/dgx-spark/shared-model.yaml)
- [shared-model.yaml](../platforms/docker/vllm/dgx-station/shared-model.yaml)

## Production Gateway

- [platforms/kubernetes/external-gateway/README.md](../platforms/kubernetes/external-gateway/README.md)
- [external-gateway/pod-disruption-budget.yaml](../platforms/kubernetes/external-gateway/pod-disruption-budget.yaml)
- [external-gateway/pod-monitor.yaml](../platforms/kubernetes/external-gateway/pod-monitor.yaml)
- [external-gateway/values-openshift.yaml](../platforms/kubernetes/external-gateway/values-openshift.yaml)
- [external-gateway/values.yaml](../platforms/kubernetes/external-gateway/values.yaml)

## Storage and Placement

- [hosted-nvidia.yaml](../platforms/kubernetes/hosted-inference/hosted-nvidia.yaml)
- [sandbox-placement.yaml](../platforms/kubernetes/sandbox-placement.yaml)

## Tools and Applications

- [application-container.yaml](../features/application-container.yaml)
- [noca.yaml](../features/noca.yaml)
- [web-search-openclaw.yaml](../features/web-search-openclaw.yaml)
- [web-search.yaml](../features/web-search.yaml)

## Travel Configurations

- [features/travel-team/README.md](../features/travel-team/README.md)
- [features/travel/README.md](../features/travel/README.md)
