<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Architecture Overview

NemoClaw Agent Configs turns a desired-state document into resources for one or more NVIDIA OpenShell sandboxes.
Each sandbox runs one agent harness through NVIDIA NeMo Fabric.

The diagram follows a deployment from YAML to a running agent and shows how a native agent request reaches the model.

```mermaid
---
config:
  htmlLabels: false
---
flowchart TB
    accTitle: NemoClaw deployment and agent request flow
    accDescr: NemoClaw compiles deployment YAML into an OpenTofu graph. Providers configure OpenShell resources and Fabric runs the agent in a sandbox. A request enters through the agent's native interface and OpenShell routes model calls to the inference endpoint.
    YAML["Deployment YAML"] --> CLI["NemoClaw CLI or Rust SDK"]
    CLI --> TOFU["OpenTofu and providers"]
    TOFU -->|"Configure resources"| GW["OpenShell gateway"]
    GW -->|"Runs sandbox"| AGENT["Fabric and agent harness"]
    USER["Native agent interface"] -->|"Agent request"| AGENT
    AGENT -->|"Model request"| ROUTE["OpenShell inference routing"]
    ROUTE --> ENDPOINT["Inference endpoint"]
```

## Components

The deployment and runtime components have the following responsibilities.

| Component | Responsibility |
|---|---|
| NemoClaw CLI and Rust SDK | Validate the YAML, check deployment state and resource ownership, and coordinate plan and apply. |
| OpenTofu and bundled providers | Order resource changes, reconcile resources, and record resource state. |
| NVIDIA OpenShell | Runs the gateway and sandboxes, enforces sandbox policy, and routes inference through attached providers. |
| NVIDIA NeMo Fabric and agent harness | Fabric configures and runs the harness in the sandbox. The harness handles native requests, model and tool calls, and sessions. |
| Inference endpoint | Serves model requests. An external operator can run the endpoint, or NemoClaw can manage a model service on a supported Docker engine. |

<a name="following-a-deployment"></a>

## Data Flow

A successful apply confirms that the configured resources passed their applicable readiness checks.
A separate agent request verifies that the running agent can return a reply.

1. **Declare the deployment.**
   Write YAML that specifies the gateway, inference connections, named sandboxes, and the Fabric agent for each sandbox.
1. **Preview the changes.**
   The SDK validates the document, checks saved state and resource identities, and compiles the OpenTofu graph.
   A plan previews changes without mutating runtime resources.
1. **Apply the configuration.**
   The SDK checks its plan before the providers reconcile resources.
   OpenShell starts the sandboxes, and Fabric configures and starts the selected harnesses.
1. **Verify an agent reply.**
   Send a request through the agent's native interface.
   OpenShell routes the harness's model requests through the sandbox's attached inference provider.
   Check the reply to verify the agent and model together.

The [first deployment guide](../get-started/first-deployment.md) walks through these stages with OpenClaw.
Refer to [Troubleshooting](../observability/troubleshooting.md#inference-and-agent-readiness) for the evidence each stage provides.

## Deployment Topologies

Choose a gateway that matches where you want to run the agent sandboxes.

| Environment | Gateway and Inference |
|---|---|
| [Local Docker](../get-started/first-deployment.md#using-local-docker-and-nvidia-endpoints) | NemoClaw manages the gateway. Use a hosted endpoint or a supported Docker model service. |
| [Rootless Podman on Linux](../build-deploy/usage.md#using-a-managed-podman-gateway) | NemoClaw manages the gateway through the local Podman API service. Provide an inference endpoint that the sandboxes can reach. |
| [Kubernetes](../build-deploy/kubernetes.md) or [OpenShift](../build-deploy/openshift.md) | NemoClaw can install the gateway or use one that a gateway operator runs. Provide an inference endpoint that the sandboxes can reach from the cluster. |
| [Existing OpenShell gateway and inference endpoint](../get-started/first-deployment.md#using-an-existing-gateway-and-inference-endpoint) | Supply the gateway connection and a reachable model endpoint. The respective operators manage their lifecycles. |

## Understanding Ownership and Data Lifetime

NemoClaw reconciles resources that belong to the deployment.
You or the platform operator retain control of external gateways and model endpoints.
Deployment state binds owned resources to the deployment's unique identifier and records progress for [recovery](../build-deploy/usage.md#recovering-an-interrupted-operation).
Incomplete observations and ownership mismatches stop operations that require confirmed resource identity or absence.

Export writes deployment configuration only.
Sandbox replacement or destroy can remove writable files and conversation history.
Use mounted volumes for files that must survive replacement, and follow [Deployment State](../build-deploy/state.md#deletion-and-retention) for retained resources and cleanup.

## Related Topics

Use these references to configure the deployment or access the running agent.

- [Ecosystem](ecosystem.md)
- [Agent Interfaces](../agents-inference/interfaces.md)
- [Inference](../agents-inference/inference.md)
- [YAML Configuration Reference](../reference/configuration.md)
