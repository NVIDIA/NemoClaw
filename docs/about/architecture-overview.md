<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Architecture Overview

NemoClaw Agent Configs turns a desired-state document into resources for one or more NVIDIA OpenShell sandboxes.
Each sandbox runs one agent harness through NVIDIA NeMo Fabric.

The diagram follows a deployment from YAML to a running agent and shows how an agent request reaches the model.
Solid green arrows show the deployment path.
Dashed gray arrows show an agent request and the model requests the harness makes, with their replies.

```mermaid
---
config:
  htmlLabels: false
  flowchart:
    rankSpacing: 80
    subGraphTitleMargin:
      top: 12
      bottom: 16
  themeCSS: ".cluster-label text, .cluster-label span { fill: currentColor; color: inherit; font-weight: bold; } .marker { fill: #8C8C8C; stroke: #8C8C8C; }"
---
flowchart TB
    accTitle: NemoClaw deployment and agent request flow
    accDescr: On your host, the NemoClaw CLI or Rust SDK compiles deployment YAML into an OpenTofu graph, and the bundled providers reconcile resources on the NVIDIA OpenShell gateway. The gateway creates each sandbox, where NVIDIA NeMo Fabric starts the agent harness. An agent request travels from the OpenShell CLI through the gateway to the harness. The harness sends model requests through the OpenShell sandbox proxy, which injects provider credentials and forwards them to the inference endpoint.

    subgraph HOST["Your host"]
        YAML["Deployment YAML"]
        CLI["NemoClaw CLI or Rust SDK"]
        TOFU["OpenTofu and NemoClaw providers"]
        OSH["OpenShell CLI"]
    end

    subgraph OPENSHELL["NVIDIA OpenShell gateway"]
        API["Gateway API"]
        subgraph SANDBOX["Sandbox"]
            FABRIC["NVIDIA NeMo Fabric"]
            HARNESS["Agent harness"]
            PROXY["OpenShell sandbox proxy"]
        end
    end

    ENDPOINT["Inference endpoint"]

    YAML --> CLI
    CLI -->|"plan, apply"| TOFU
    TOFU -->|"Reconcile"| API
    API -->|"Create sandbox"| FABRIC
    FABRIC -->|"Start"| HARNESS
    OSH <-.->|"Agent request"| API
    API <-.-> HARNESS
    PROXY <-.->|"Model request"| HARNESS
    ENDPOINT <-.->|"Credentials added"| PROXY

    classDef input fill:#FFFFFF,stroke:#76B900,stroke-width:2px,color:#000000
    classDef nvidia fill:#76B900,stroke:#5E9400,stroke-width:1px,color:#000000
    classDef agent fill:#1A1A1A,stroke:#76B900,stroke-width:2px,color:#FFFFFF
    classDef external fill:#F2F2F2,stroke:#666666,stroke-width:1px,stroke-dasharray:4 3,color:#000000

    class YAML,OSH input
    class CLI,TOFU,API,FABRIC,PROXY nvidia
    class HARNESS agent
    class ENDPOINT external

    style HOST fill:transparent,stroke:#999999,stroke-width:1px
    style OPENSHELL fill:transparent,stroke:#76B900,stroke-width:2px
    style SANDBOX fill:transparent,stroke:#76B900,stroke-width:1px,stroke-dasharray:5 4

    linkStyle 0,1,2,3,4 stroke:#76B900,stroke-width:2px
    linkStyle 5,6,7,8 stroke:#8C8C8C,stroke-width:2px
```

## Components

The deployment and runtime components have the following responsibilities.

| Component | Responsibility |
|---|---|
| NemoClaw CLI and Rust SDK | Validates the YAML, checks deployment state and resource ownership, and coordinates plan and apply. |
| OpenTofu and bundled providers | Orders resource changes, reconciles resources, and records resource state. |
| NVIDIA OpenShell | Runs the gateway and sandboxes, controls access to them, enforces sandbox policy, and routes inference through attached providers. |
| NVIDIA NeMo Fabric and agent harness | Fabric configures and runs the harness in the sandbox. The harness handles native requests, model and tool calls, and sessions. |
| Inference endpoint | Serves model requests. An external operator can run the endpoint, or NemoClaw can manage a model service on a supported Docker engine. |

## Following a Deployment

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
   Send a request through the agent's native interface, which you reach through OpenShell.
   OpenShell routes the harness's model requests through the sandbox's attached inference provider.
   Check the reply to verify the agent and model together.

The [first deployment guide](../get-started/first-deployment.md) walks through these stages with OpenClaw or Hermes.
Refer to [Troubleshooting](../observability/troubleshooting.md#inference-and-agent-readiness) for the evidence each stage provides.

## Deployment Topologies

Choose a gateway that matches where you want to run the agent sandboxes.

| Environment | Gateway and Inference |
|---|---|
| [Local Docker](../get-started/first-deployment.md#writing-the-deployment-with-onboarding) | NemoClaw manages the gateway. Use a hosted endpoint or a supported Docker model service. |
| [Rootless Podman on Linux](../build-deploy/usage.md#using-a-managed-podman-gateway) | NemoClaw manages the gateway through the local Podman API service. Provide an inference endpoint that the sandboxes can reach, or a managed vLLM or Ollama service on a Docker host through [SSH placement](../agents-inference/remote-service.md). |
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
