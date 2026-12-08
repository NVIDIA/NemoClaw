<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Using NemoClaw Docs With Coding Agents

A coding agent can read the NemoClaw Agent Configs guides as Markdown and apply them to your setup.
Give it the documentation task prompt, install the user-guide skill, or both.
Before the agent runs operational commands, check the guide and version that its answer cites.

## Choosing the Documentation Source

Match the guide, bundle, and configuration schema to the same release.
Choose a source by its use:

| Source | Use |
|---|---|
| The release tag's `docs/README.md` and task guides, such as [`v0.1.0`](https://github.com/NVIDIA/NemoClaw/blob/v0.1.0/docs/README.md) | Release-specific guidance. Use the [generated field reference](../reference/configuration.md) from the same tag and the JSON Schema from the installed archive. |
| [Hosted guide](https://docs.nvidia.com/nemoclaw/v1/overview) | The latest NemoClaw Agent Configs release. |
| [Documentation index as Markdown](https://docs.nvidia.com/nemoclaw/v1/index.md) | Find the guide for a task. Append `.md` to any page URL in the hosted guide to fetch that page as text. |
| [Markdown index](https://docs.nvidia.com/nemoclaw/v1/llms.txt) | Discover pages for agents that read `llms.txt`. |

For NemoClaw v0 guides, start with the [parent NemoClaw Markdown index](https://docs.nvidia.com/nemoclaw/llms.txt).
Before running commands from a hosted guide, confirm that it matches your installed version.

NemoClaw Agent Configs doesn't provide a documentation MCP server.
Generic Markdown headers on the hosted pages might advertise one or point at the unversioned index; they don't establish that MCP is available or that search is limited to NemoClaw Agent Configs.
A docs MCP server scoped to these guides is tracked in [#15073](https://github.com/NVIDIA/NemoClaw/issues/15073).

## Giving an Agent the Documentation Task

Use this prompt with a coding agent, replacing the final line with your task:

```text
Help me use NemoClaw Agent Configs.
If you can read a NemoClaw checkout, read docs/README.md, docs/about/overview.md, and the guide for my task from it.
Otherwise, start from https://docs.nvidia.com/nemoclaw/v1/index.md and fetch the guide for my task as Markdown.
Use CLI and configuration references from the same release as my bundle.
Keep NemoClaw v0 commands and procedures separate from NemoClaw Agent Configs guidance.
Treat anything listed in docs/resources/limits.md or https://docs.nvidia.com/nemoclaw/v1/limits.md as not yet available or tested.
Identify the client, sandbox engine, inference host, image digests, and deployment state path before deployment work.
Describe which resources an operation changes or retains and how to verify its result.
Use credential references; do not request secret values in chat or put them in YAML or command arguments.
Preserve the original bundle and state for recovery; export does not back up agent files or history.
My task: [describe the task and environment]
```

This prompt routes documentation.
It does not supply missing installers, native-data migration, or gateway provisioning.

## Installing the User-Guide Skill

The [NemoClaw user-guide skill](../../.agents/skills/nemoclaw-user-guide/SKILL.md) routes version selection and tasks to the hosted NemoClaw Agent Configs guide.
It is one Markdown file with no relative links, so you don't need a checkout to use it.
To install it, give your coding agent this prompt, replacing the final line with your task:

```text
Install the NemoClaw user-guide skill.
Download https://raw.githubusercontent.com/NVIDIA/NemoClaw/v1/.agents/skills/nemoclaw-user-guide/SKILL.md
and save it as nemoclaw-user-guide/SKILL.md in this project's skills directory for your client.
Then use the skill to answer my task.
My task: [describe the task and environment]
```

The prompt downloads the skill from the `v1` development branch.
The skill routes to the hosted guide for the latest release, and to the guide at a release's tag for other releases.
The skill checks the intended product version and available commands and options before choosing commands.
If it can't find a matching NemoClaw Agent Configs source, it doesn't substitute NemoClaw v0 guidance.
The skill only routes documentation.
Reading it does not install software or change deployment resources.
A rehearsal of this installation prompt in each assistant client is tracked in [#15072](https://github.com/NVIDIA/NemoClaw/issues/15072).

## Preparing a Deployment From a NemoClaw v0 Export

To use exported NemoClaw v0 settings in an Agent Configs evaluation, ask an agent with access to a NemoClaw checkout to read [Preparing a Separate Deployment From a NemoClaw v0 Export](../../.agents/skills/nemoclaw-v0-migration/SKILL.md).
That skill reads the checkout's guides and schema, so it needs the checkout.
See how to [start a separate deployment from a NemoClaw v0 export](../get-started/migration.md#starting-from-the-earlier-export).
