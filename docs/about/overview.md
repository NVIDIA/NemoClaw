<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Overview of NemoClaw Agent Configs

NemoClaw Agent Configs uses reusable YAML to deploy supported AI agents in NVIDIA OpenShell sandboxes.
Define the gateway, inference connections, sandbox policies, and agent settings, then use the NemoClaw CLI or Rust SDK to preview and apply changes.

<a name="where-to-start"></a>

## Skip Ahead

Choose a guide based on where you are in your deployment.

| Goal | Guide |
|---|---|
| Verify host, runtime, and model requirements | [Checking Prerequisites](../get-started/prerequisites.md) |
| Launch OpenClaw or Hermes and verify a reply | [Deploying Your First Agent](../get-started/first-deployment.md) |
| Evaluate Agent Configs alongside your existing NemoClaw v0 deployment | [Evaluating Agent Configs Alongside NemoClaw v0](../get-started/migration.md) |
| Investigate a deployment or runtime failure | [Troubleshooting](../observability/troubleshooting.md) |

<a name="what-you-can-do"></a>

## Use Cases

Choose a workflow based on what you want to deploy and how you manage infrastructure.

- [Manage Multiple Agent Sandboxes](../build-deploy/usage.md#configuring-sandboxes-and-inference).
  Define one agent per sandbox and connect each sandbox to a hosted or managed inference provider.
- [Review and Apply Deployment Changes](../build-deploy/usage.md).
  Preview changes, apply them, export deployed configuration, or remove resources.
  Deployment state supports recovery after an interruption.
- [Deploy on Kubernetes](../build-deploy/kubernetes.md) or [OpenShift](../build-deploy/openshift.md).
  Use a supported cluster configuration and an inference endpoint that the sandboxes can reach.
- [Automate Deployments With the Rust SDK](../reference/sdk.md).
  Integrate the desired-state operations into an application.
- [Use the Providers in Your Own OpenTofu Project](../build-deploy/opentofu-project.md).
  Manage configuration, pipelines, and state through your OpenTofu workflow.

## Core Concepts

A desired-state document describes the deployment you want.
A plan shows proposed resource changes, and an apply reconciles resources with the document and checks readiness.
To verify an agent and model response, send a request through the [agent's native interface](../agents-inference/agents.md#choosing-native-access).

Deployment state records resource ownership and supports recovery.
Use the [retention guidance for your harness](../build-deploy/state.md#choosing-what-to-retain-for-each-harness) when saving agent files or conversations.
The NemoClaw CLI doesn't invoke agents, manage channels, or take snapshots.
[Out of Scope](../resources/out-of-scope.md) lists what to use instead, and [Current Limits](../resources/limits.md) lists what Agent Configs does not do yet or has not tested.

## Release Compatibility

Use the v0.1.0 bundle, configuration schema, and images together.
For a source build, match them to the same source revision.
Refer to [Compatibility Across Releases](../reference/compatibility.md) and [Release Notes](../changelog/overview.md).

## Related Topics

Use these guides to write a deployment document or explore the components.

- [Authoring and Launching a Deployment With Onboarding](../get-started/onboard.md)
- [Architecture Overview](architecture-overview.md)
- [Ecosystem](ecosystem.md)
