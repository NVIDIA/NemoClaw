---
name: nemoclaw-user-guide
description: Find revision-matched NemoClaw guidance for deployment, inference, agents, recovery, and SDK use. Use this skill to find operational documentation or evaluate NemoClaw Agent Configs in a separate deployment alongside NemoClaw v0.
---

<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# NemoClaw User Guide

This skill is a single file.
It links only to published pages, so it works without a NemoClaw checkout.

## Select the Version

Establish which NemoClaw the user runs before suggesting commands: their stated version, the checkout's README and revision if they have one, and the executable's `--help` or `--version`.
A branch name doesn't identify an installed executable.
The NemoClaw Agent Configs CLI has `onboard`, `plan`, `apply`, `export`, and `destroy`.
The `onboard` command writes deployment YAML without applying it.
npm onboarding, `launch`, `backup-all`, and `inference get` belong to NemoClaw v0.

For NemoClaw Agent Configs, fetch the Markdown pages in the table below.
For other pages, start at the [NemoClaw Agent Configs Markdown index](https://docs.nvidia.com/nemoclaw/v1/llms.txt) and append `.md` to a page URL.
If a NemoClaw Agent Configs docs MCP server is configured and answers, you may search with it, but use only results under `https://docs.nvidia.com/nemoclaw/v1/`.
For NemoClaw v0, use the [parent NemoClaw Markdown index](https://docs.nvidia.com/nemoclaw/llms.txt).
The hosted guide matches the latest NemoClaw Agent Configs release.
For another release, read the guide at that release's tag on GitHub.
Its `docs/README.md` lists each guide's file, such as `https://raw.githubusercontent.com/NVIDIA/NemoClaw/v0.1.0/docs/README.md`.
If the user has a checkout, prefer its `docs/` directory, which matches its revision.
Confirm that the guide matches the installed version before suggesting commands.
If the matching documentation isn't available, say so instead of substituting another version's commands.
If the executable and the documentation disagree, establish which deployment the user means before changing anything.

## Route the Task

| Task | NemoClaw Agent Configs source |
|---|---|
| Install and verify a first reply | [Install](https://docs.nvidia.com/nemoclaw/v1/install.md), [prerequisites](https://docs.nvidia.com/nemoclaw/v1/prerequisites.md), [first deployment](https://docs.nvidia.com/nemoclaw/v1/get-started.md) |
| Author a new deployment document | [Onboarding](https://docs.nvidia.com/nemoclaw/v1/onboard.md) |
| Build a custom revision | [Build from source](https://docs.nvidia.com/nemoclaw/v1/build.md) |
| Plan, change, recover, export, or destroy | [Usage](https://docs.nvidia.com/nemoclaw/v1/usage.md), [state](https://docs.nvidia.com/nemoclaw/v1/state.md), [troubleshooting](https://docs.nvidia.com/nemoclaw/v1/troubleshooting.md) |
| Inference API, models, recipes, or SSH placement | [Inference](https://docs.nvidia.com/nemoclaw/v1/inference.md), [models](https://docs.nvidia.com/nemoclaw/v1/models.md), [recipes](https://docs.nvidia.com/nemoclaw/v1/recipes.md), [remote service](https://docs.nvidia.com/nemoclaw/v1/remote-service.md) |
| Native agents, dashboards, or integrations | [Agents](https://docs.nvidia.com/nemoclaw/v1/agents.md), [interfaces](https://docs.nvidia.com/nemoclaw/v1/interfaces.md) |
| SDK, provider, accepted fields, or flags | [SDK](https://docs.nvidia.com/nemoclaw/v1/sdk.md), [provider](https://docs.nvidia.com/nemoclaw/v1/provider.md), [configuration](https://docs.nvidia.com/nemoclaw/v1/reference/configuration.md), [CLI](https://docs.nvidia.com/nemoclaw/v1/reference/cli.md) |
| Evaluate Agent Configs alongside NemoClaw v0 | [Separate deployment guide](https://docs.nvidia.com/nemoclaw/v1/migration.md) |
| Security or network policy | [Security](https://docs.nvidia.com/nemoclaw/v1/security.md), [sandbox policy](https://docs.nvidia.com/nemoclaw/v1/sandbox-network.md) |
| Unsupported or untested capabilities | [Current limits](https://docs.nvidia.com/nemoclaw/v1/limits.md) |

Read only the sources for the task, and follow their verification and recovery steps.
Copy commands, flags, and field names exactly from the page text.
If your fetch tool returns a summary instead of the page, fetch the page with a tool that returns it unchanged, or tell the user that you couldn't confirm the exact text.
Check each command against the CLI reference for the user's release, such as the hosted [CLI reference](https://docs.nvidia.com/nemoclaw/v1/reference/cli.md) for the latest release.
**TBD** marks something not yet verified.
Keep client, sandbox engine, and inference host requirements separate.
Cite the pages you used.

Export doesn't back up native files or conversation history, and `destroy` deletes sandbox data without a confirmation prompt.
Preserve credential references, image pins, the original bundle, and deployment state.
This skill grants no permission to deploy, migrate, send messages, revoke credentials, or delete resources.
