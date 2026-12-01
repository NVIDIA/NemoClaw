<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# NemoClaw Agent Configs in the Agent Deployment Ecosystem

<a name="ecosystem"></a>

NemoClaw Agent Configs brings deployment, sandboxing, and agent execution together in one desired-state configuration.
It uses OpenTofu to apply resource changes, NVIDIA OpenShell to provide the sandbox and inference routing, and NVIDIA NeMo Fabric to configure and run the agent harness.

<a name="understanding-each-component"></a>

## NemoClaw Within the Agent Stack

Each component owns a part of the deployment or runtime.

| Component | Responsibility |
|---|---|
| NemoClaw Agent Configs | Turns deployment YAML into resources, connects inference, and retains deployment information for recovery. |
| [OpenTofu](../reference/provider.md) | Orders resource changes and records resource state. |
| [NVIDIA OpenShell](https://docs.nvidia.com/openshell/about/overview) | Runs sandboxes, enforces filesystem, process, and network policy, and delivers provider credentials to authorized destinations. |
| [NVIDIA NeMo Fabric](https://docs.nvidia.com/nemo/fabric/) | Discovers adapters, validates and maps native configuration, and starts, invokes, and stops agent runtimes. |
| Agent harness, such as OpenClaw, Hermes, or Pi | Handles requests, calls models and tools, and manages native sessions. |
| Inference service | Serves model requests through a hosted endpoint or a managed service such as Ollama or vLLM. |

The [Overview of NemoClaw Agent Configs](overview.md) describes deployment workflows.
[Architecture Overview](architecture-overview.md) traces sandbox creation and model requests.
The [accepted scope](../../internal-docs/design/scope.md#upstream-boundaries) defines upstream responsibilities.

<a name="choosing-where-to-start"></a>

## Compare Each Related Product's Purpose by Use Case

Start with the component that owns the deployment or runtime task you want to perform.

### Deployment and Sandbox Management

Choose the tool based on who will configure and operate the deployment.

| Component | Use It To |
|---|---|
| NemoClaw Agent Configs | Manage a gateway, inference, policies, and agent sandboxes from one deployment document. Start with [Checking Prerequisites](../get-started/prerequisites.md). |
| NVIDIA OpenShell | Run a workload in a sandbox and own its image, policy, and runtime integration. Refer to the [OpenShell documentation](https://docs.nvidia.com/openshell/). |

### Agent Execution and Integration

Choose the interface based on how your users or application send requests.

| Component | Use It To |
|---|---|
| NVIDIA NeMo Fabric | Build an application or evaluation that invokes different harnesses through a common API. Your application owns its deployment workflow. Refer to the [Fabric documentation](https://docs.nvidia.com/nemo/fabric/). |
| Agent harness | Operate the deployed agent through its native interface and manage its native sessions. Refer to [Agent Runtimes](../agents-inference/agents.md#choosing-native-access). |

## Matching the Components to Your Deployment

Use the bundle, image, schema, and documentation from the same NemoClaw release.
For a source build, match them to its revision.
Check your harness, image, model, and platform combination against [Fabric Harnesses](../reference/fabric-harnesses.md), [Compatibility Across Releases](../reference/compatibility.md), and [Current Limits](../resources/limits.md).
For the Agent Configs image path, refer to [Building Agent Images](../build-deploy/build.md#building-agent-images).
