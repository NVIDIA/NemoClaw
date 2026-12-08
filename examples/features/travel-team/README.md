<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Travel Team

This example configures six Hermes roles: four researchers, a scheduler, and a buyer. A person or script passes results between them and supplies the approval before booking.

| Configuration | Behavior and prerequisites |
|---|---|
| [travel-team.yaml](travel-team.yaml) | Managed Docker gateway and Ollama on DGX Spark, plus hosted inference and web search. The booking key is registered, but the buyer does not send its credential placeholder. |
| [Single-root HCL project](hcl-flat/README.md) | The six-agent workflow in one root module, with authenticated booking, an enforced tool allowlist, and role instructions with handoff schemas. |
| [Layered HCL project](hcl/README.md) | The same workflow split into gateway, inference, and agents modules. |

## Choosing an HCL Layout

Both HCL projects configure the same six roles and integrations.
Choose the single-root layout when one team owns the deployment and its resources are easy to follow together.
Add module boundaries when a layer has a clear interface and a reason to reuse it or give a team ownership of it.

Modules add inputs, outputs, and another level of navigation.
They do not give each layer a separate state or deployment.
The modules in this example are local to the project and are not published.
Keep a single root when those boundaries do not help.

The examples are alternatives, not configurations to apply together.
Both default to the OpenShell workspace `travel-team`.
To try both on one gateway, use different workspace names and separate OpenTofu state.
Moving an existing state from the single-root layout to the module layout changes resource addresses; migrate the state deliberately before applying.

Keep the configuration, credentials, and state of each deployment separate. The YAML and HCL forms do not adopt one another's resources and do not have identical booking behavior.

For YAML, build the selected images, replace the deployment UID, image references, and illustrative endpoints, then follow the [shared procedure](../../README.md#prepare-and-run-a-yaml-example).
For HCL, follow the selected layout's setup and invocation instructions: [single-root](hcl-flat/README.md#run-it) or [layered](hcl/README.md#run-it).
The [single-root](hcl-flat/README.md#tried-live) and [layered](hcl/README.md#tried-live) READMEs record live evidence and its limits.
They do not qualify every YAML or hardware variant.
