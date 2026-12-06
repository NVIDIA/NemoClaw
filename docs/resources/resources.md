<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Documentation and Project Resources

Use the [documentation index](../README.md) for Agent Configs v0.1.0 and [Release Notes](../changelog/overview.md) for release status.
Keep the documentation, configuration schema, and runtime bundle matched to the source revision you use.

## Documentation for Coding Agents

Repository Markdown and the [generated field reference](../reference/configuration.md) are available in this checkout. The reference and its JSON Schema belong to this checkout's source revision.
Use the ones from the bundle's revision for validation.
Use the [CLI reference](../reference/cli.md) for accepted commands. If you use NemoClaw v0, [evaluate NemoClaw Agent Configs in a separate deployment](../get-started/migration.md).

<a name="choosing-the-v1-sources"></a>

### Choosing NemoClaw Agent Configs Documentation

Match the guide, bundle, and schema to the same implementation revision before using any hosted or checkout-local reference.
Choose a source by its use:

| Source | Use |
|---|---|
| The `v0.1.0` tag's `docs/README.md` and task guides | Release-specific guidance. Use the [generated field reference](../reference/configuration.md) from the matching worktree and the JSON Schema from the installed archive. |
| [NemoClaw Agent Configs staging overview](https://nvidia-nemoclaw-staging.docs.buildwithfern.com/nemoclaw/v1/overview) | Preview the guide on the staging site. |
| [NemoClaw Agent Configs Markdown index](https://nvidia-nemoclaw-staging.docs.buildwithfern.com/nemoclaw/v1/llms.txt) | Discover pages in the guide. |
| [NemoClaw Agent Configs overview as Markdown](https://nvidia-nemoclaw-staging.docs.buildwithfern.com/nemoclaw/v1/overview.md) | Fetch the overview as text. Append `.md` to another page URL in the same guide for that page. |

Staging updates after successful pushes to `v1`.
Inspect its revision-pinned source links when matching it to a bundle.
For hosted NemoClaw Agent Configs guides, use the index at `/nemoclaw/v1/llms.txt`. For NemoClaw v0 guides, start with the [parent NemoClaw Markdown index](https://docs.nvidia.com/nemoclaw/llms.txt).
Before running commands from a hosted guide, confirm that it matches your installed version and source revision.
The local preview shows the Agent Configs guide as **Latest**.
Generic Markdown headers might point at the unversioned index or advertise an MCP server.
Those headers don't establish that search is limited to NemoClaw Agent Configs or that MCP is available.
Documentation search, MCP, and product-scoped results are tracked in [#12644](https://github.com/NVIDIA/NemoClaw/issues/12644).

### Giving an Agent the Documentation Task

Use this prompt with an assistant that can read your checkout, replacing the final line with your task:

```text
Help me use NemoClaw Agent Configs v0.1.0.
Read docs/README.md, docs/about/overview.md, and the guide for my task from this checkout.
Use CLI and configuration references from the same source revision as my bundle, starting with docs/reference/configuration.md.
For hosted NemoClaw Agent Configs documentation, use the index at /nemoclaw/v1/llms.txt.
Keep NemoClaw v0 commands and procedures separate from NemoClaw Agent Configs guidance.
Treat anything listed in docs/resources/limits.md as not yet available or tested.
Identify the client, sandbox engine, inference host, image digests, and deployment state path before deployment work.
Describe which resources an operation changes or retains and how to verify its result.
Use credential references; do not request secret values in chat or put them in YAML or command arguments.
Preserve the original bundle and state for recovery; export does not back up agent files or history.
My task: [describe the task and environment]
```

This prompt routes documentation.
It does not supply missing installers, native-data migration, or gateway provisioning.

<a name="using-the-documentation-skill-from-a-checkout"></a>

### Installing the Documentation Skill

The [NemoClaw user-guide skill](../../.agents/skills/nemoclaw-user-guide/SKILL.md) is a standalone `SKILL.md` file for version selection and task routing.
It fetches public documentation from the bundle's source revision, so recipients do not need a NemoClaw checkout.
An existing matching checkout can also supply the guides.
The assistant needs file-writing access to install the skill and network access to download it and read public documentation.
If the client protects skill directories, grant access to write the project-local destination before continuing.
Installation writes one project-local file; it does not install NemoClaw or change deployments.

Choose the client and project-local destination from this table.
Use a client version with Agent Skills support; for GitHub Copilot in VS Code, use agent mode.

| Client | Destination | Invoking the Skill |
|---|---|---|
| [Codex](https://developers.openai.com/codex/skills) | `.agents/skills/nemoclaw-user-guide/SKILL.md` | Use `$nemoclaw-user-guide` followed by your question. |
| [Claude Code](https://code.claude.com/docs/en/skills) | `.claude/skills/nemoclaw-user-guide/SKILL.md` | Use `/nemoclaw-user-guide` followed by your question. |
| [Cursor](https://cursor.com/docs/context/skills) | `.cursor/skills/nemoclaw-user-guide/SKILL.md` | Type `/` in Agent chat and select `nemoclaw-user-guide`. |
| [GitHub Copilot in VS Code](https://code.visualstudio.com/docs/agent-customization/agent-skills) | `.github/skills/nemoclaw-user-guide/SKILL.md` | Type `/` in agent-mode chat and select `nemoclaw-user-guide`. |

Start your assistant in the project where you want the skill, then use this prompt, replacing `[client]` with a client from the table:

```text
Install the NemoClaw documentation skill in this project for [client].
Resolve the v1 branch of NVIDIA/NemoClaw on GitHub to a full commit SHA.
Download https://raw.githubusercontent.com/NVIDIA/NemoClaw/<SHA>/.agents/skills/nemoclaw-user-guide/SKILL.md using that SHA.
For Codex, save it as .agents/skills/nemoclaw-user-guide/SKILL.md.
For Claude Code, save it as .claude/skills/nemoclaw-user-guide/SKILL.md.
For Cursor, save it as .cursor/skills/nemoclaw-user-guide/SKILL.md.
For GitHub Copilot in VS Code, save it as .github/skills/nemoclaw-user-guide/SKILL.md.
Do not overwrite an existing skill or install anything outside this project.
Check that the download succeeded and the file has name: nemoclaw-user-guide in its YAML frontmatter.
Report the source URL, resolved SHA, destination, and SHA-256 checksum.
Do not install NemoClaw, run deployment commands, or change other files.
```

The full SHA pins the downloaded skill; save the assistant's report to reproduce that installation.
To install a previously recorded revision, replace the resolution instruction with that SHA.
The skill revision is independent of your bundle's revision: the skill selects guides matching the bundle when answering a task.
If installation fails, remove only the incomplete `SKILL.md` created by that attempt before retrying.
Review an existing installation before replacing it to update.

### Using and Removing the Installed Skill

Start a new session in the same project.
Invoke the skill using the client-specific method in the table, followed by your question.
For example:

```text
Use the nemoclaw-user-guide skill. I use the NemoClaw Agent Configs v0.1.0 release.
How do onboard, plan, and apply differ? Explain without running deployment commands.
Cite the matching revision and guides. Do not use NemoClaw v0 instructions.
```

Verify that the answer cites Agent Configs guides at the requested release or source revision and keeps NemoClaw v0 procedures separate.
If the client does not list the skill, confirm its project directory and destination, then restart it.
In Claude Code, a personal skill with the same name takes precedence; check for a conflicting personal installation.
For discovery details, refer to the client documentation linked in the table.
For another assistant with project file access, download the same file to `.agents/skills/nemoclaw-user-guide/SKILL.md` and ask it to read that file before answering your question.
This explicit-read path does not require automatic skill discovery.

To remove the installation, delete only the project's `nemoclaw-user-guide/SKILL.md` at the destination reported during installation, then start a new session.
The skill only routes documentation; review its cited guides before operational work.
For an Agent Configs evaluation using a NemoClaw v0 export, refer to [starting a separate deployment from a NemoClaw v0 export](../get-started/migration.md#starting-from-the-earlier-export).

## Getting Help

Use [NemoClaw issues](https://github.com/NVIDIA/NemoClaw/issues) for reproducible implementation or documentation problems and [discussions](https://github.com/NVIDIA/NemoClaw/discussions) for product questions or proposed capabilities.
Identify the NemoClaw Agent Configs revision, bundle, relevant configuration, expected behavior, and the failure observed.
Follow [diagnostic collection](../observability/troubleshooting.md#capturing-the-failing-operation) before sharing output.
Exclude credential values and private deployment data.

[NemoClaw Community](https://github.com/NVIDIA/nemoclaw-community) hosts community solutions and examples.
Check their target version before using them with NemoClaw Agent Configs.
Community examples do not establish product support or qualification.
Refer to [Current Limits](limits.md) before choosing a deployment configuration.

## Licenses and Source Notices

Original NemoClaw code uses [Apache-2.0](../../LICENSE).
Read the notices for components and derived code:

- [Agent runtime sources](../../image/NOTICE.md).
- [Runtime memory and serving policy attribution](../../crates/nemoclaw-runtime/NOTICE.md).
- [vLLM runtime and NVIDIA Nemotron configuration sources](../../image/vllm/NOTICE.md).
- [Ollama runtime sources](../../image/ollama/NOTICE.md).
- [llama.cpp runtime sources](../../image/llama-cpp/NOTICE.md).

## Reporting a Security Issue

Use the private reporting channels in [SECURITY.md](../../SECURITY.md).
The [security guide](../security/security.md) describes current controls and their qualification limits.
