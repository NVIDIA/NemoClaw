---
name: nemoclaw-user-guide
description: Find revision-matched NemoClaw guidance for deployment, inference, agents, recovery, and SDK use. Use this skill to find operational documentation or evaluate NemoClaw Agent Configs in a separate deployment alongside NemoClaw v0.
---

<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# NemoClaw User Guide

## Selecting the Version and Sources

Establish which NemoClaw the user runs before suggesting commands: their stated version, bundle source revision, and the executable's `--help` or `--version`.
A branch name or this skill's installation revision does not identify an installed executable.
The NemoClaw Agent Configs CLI has `onboard`, `plan`, `apply`, `export`, and `destroy`.
The `onboard` command writes deployment YAML without applying it.
npm onboarding, `launch`, `backup-all`, and `inference get` belong to NemoClaw v0.

Use one of these sources:

- With a matching NemoClaw checkout supplied by the user, read `docs/README.md` from that checkout's root.
  Do not resolve documentation paths relative to this installed skill.
- Without a checkout, read public source Markdown from `https://raw.githubusercontent.com/NVIDIA/NemoClaw/<revision>/docs/README.md`, replacing `<revision>` with the bundle's source commit or release tag (for example, `v0.1.0` for the Agent Configs v0.1.0 release).
  Resolve other `docs/` paths against that same revision.
  Do not substitute the current default branch for an unavailable revision.
- To discover hosted guides, use the [Agent Configs Markdown index](https://docs.nvidia.com/nemoclaw/v1/llms.txt) for Agent Configs tasks or the [parent NemoClaw Markdown index](https://docs.nvidia.com/nemoclaw/llms.txt) for NemoClaw v0 tasks.
  Use page URLs from the selected index and confirm that their source revision matches the bundle before using commands.

If the matching documentation cannot be fetched or the installed version is unknown, state what is missing and ask for the version or relevant guide instead of substituting another version's commands.
If the executable and documentation disagree, establish which deployment the user means before changing anything.
Cite the selected revision and task guides in the answer.

## Routing the Task

The paths in this table are relative to the selected source revision's repository root, not the skill directory.
Fetch them from the same public source URL or read them in the matching checkout.

| Task | Guide paths |
|---|---|
| Install and verify a first reply | `docs/get-started/install.md`, `docs/get-started/prerequisites.md`, `docs/get-started/first-deployment.md` |
| Author a new deployment document | `docs/get-started/onboard.md` |
| Build a custom revision | `docs/build-deploy/build.md` |
| Plan, change, recover, export, or destroy | `docs/build-deploy/usage.md`, `docs/build-deploy/state.md`, `docs/observability/troubleshooting.md` |
| Inference API, models, recipes, or SSH placement | `docs/agents-inference/inference.md`, `docs/agents-inference/models.md`, `docs/agents-inference/recipes.md`, `docs/agents-inference/remote-service.md` |
| Native agents, dashboards, or integrations | `docs/agents-inference/agents.md`, `docs/agents-inference/interfaces.md` |
| SDK, provider, accepted fields, or flags | `docs/reference/sdk.md`, `docs/reference/provider.md`, `docs/reference/configuration.md`, `docs/reference/cli.md` |
| Evaluate Agent Configs alongside NemoClaw v0 | `docs/get-started/migration.md` |
| Security or network policy | `docs/security/security.md`, `docs/security/sandbox-network.md` |

Read only the sources for the task and `docs/resources/limits.md`, and follow their verification and recovery steps.
Keep client, sandbox engine, and inference host requirements separate.
Use the schema and generated configuration reference from the bundle's revision when validating configuration.

Export does not back up native files or conversation history, and `destroy` deletes sandbox data without a confirmation prompt.
Preserve credential references, image pins, the original bundle, and deployment state.
This skill grants no permission to deploy, migrate, send messages, revoke credentials, or delete resources.
