<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# NemoClaw

> [!NOTE]
> With Agent Configs, describe an agent deployment in YAML, then preview and apply it through the CLI.
> [Understand Agent Configs](https://docs.nvidia.com/nemoclaw/v1/overview) or [try the first-deployment tutorial](https://docs.nvidia.com/nemoclaw/v1/get-started).
> If you use [NemoClaw v0](https://github.com/NVIDIA/NemoClaw/tree/v0), [evaluate NemoClaw Agent Configs in a separate deployment](https://docs.nvidia.com/nemoclaw/v1/migration) without changing the original.

## NemoClaw Agent Configs

Configure and deploy sandboxed AI agents from a YAML file.
Choose agents, models, tools, and network access, then preview and apply deployment changes through the CLI or Rust SDK.

[Install the v0.1.2 or later CLI](https://docs.nvidia.com/nemoclaw/v1/install) and follow the [first-deployment tutorial](https://docs.nvidia.com/nemoclaw/v1/get-started) to verify an OpenClaw or Hermes reply.
Starting with v0.1.2, releases also attach a [one-command installer](docs/get-started/install.md#installing-with-one-command) for Linux and Apple silicon macOS that starts onboarding.

On any Windows host, [prepare Ubuntu under WSL2](https://docs.nvidia.com/nemoclaw/v1/prerequisites#preparing-windows-with-wsl2) and use the Linux installer or bundle there.
The native Windows installer installs the CLI, but it doesn't reach a first reply on local Docker: OpenShell has no Windows CLI to send the request, and no Windows host has run a local Docker deployment.

<a href="https://docs.nvidia.com/nemoclaw/v1/get-started#gh-light-mode-only">
  <picture>
    <source media="(max-width: 700px)" srcset="docs/assets/deployment-workflow-mobile-light.svg">
    <img src="docs/assets/deployment-workflow-light.svg" alt="Define, plan, and apply a NemoClaw deployment. Open the first-deployment tutorial.">
  </picture>
</a>
<a href="https://docs.nvidia.com/nemoclaw/v1/get-started#gh-dark-mode-only">
  <picture>
    <source media="(max-width: 700px)" srcset="docs/assets/deployment-workflow-mobile.svg">
    <img src="docs/assets/deployment-workflow.svg" alt="Define, plan, and apply a NemoClaw deployment. Open the first-deployment tutorial.">
  </picture>
</a>

### What You Can Do

Use NemoClaw Agent Configs to configure and operate sandboxed agents:

| Outcome | How |
|---|---|
| Run sandboxed agents | Deploy OpenClaw or Hermes in an NVIDIA OpenShell sandbox and connect through its [native interfaces](https://docs.nvidia.com/nemoclaw/v1/interfaces). |
| Connect models | Use hosted endpoints or run managed vLLM, Ollama, or llama.cpp services, as [inference configuration](https://docs.nvidia.com/nemoclaw/v1/inference) describes. |
| Add skills and tools | Load [skill folders](https://docs.nvidia.com/nemoclaw/v1/agents#skills-on-a-mounted-volume) and connect [MCP servers](https://docs.nvidia.com/nemoclaw/v1/agents#additional-agent-integrations). |
| Set access | Declare [network policy](https://docs.nvidia.com/nemoclaw/v1/sandbox-network) and route [API credentials](https://docs.nvidia.com/nemoclaw/v1/agents#key-authenticated-apis) through OpenShell. |
| Persist files | Keep files that must survive sandbox replacement on [mounted storage](https://docs.nvidia.com/nemoclaw/v1/state#keeping-agent-files-on-mounted-volumes). Files alone do not resume a conversation. |

### What's New in Agent Configs

NemoClaw Agent Configs replaces separate lifecycle commands with a desired-state workflow.
One YAML file describes the deployment, so you can review changes before they affect running agents.
`nemoclaw plan` previews the changes, and `nemoclaw apply` makes them.

| New Workflow | How |
|---|---|
| Fix a setting and redeploy from the same YAML | Edit a setting in the file, such as the `targetPort` of a [service exposure](https://docs.nvidia.com/nemoclaw/v1/interfaces#exposing-a-service-through-the-gateway), then preview, apply, and retry if apply fails. That edit updates the running sandbox in place; [other changes](https://docs.nvidia.com/nemoclaw/v1/usage#choosing-the-change-path), such as changing sandbox CPU or memory limits, replace the sandbox. |
| Restart a stopped agent in its existing sandbox | When `nemoclaw plan` reports `agent runtime is not running`, apply the same YAML to start the agent again in its sandbox, which keeps its files. Reapplying does not fix an agent that runs but does not answer; refer to [replacing an unusable runtime](https://docs.nvidia.com/nemoclaw/v1/usage#replacing-workloads-after-an-unusable-runtime). |
| Retry an interrupted deployment | After fixing the cause, apply again with the original bundle, YAML, and state directory. Read [interrupted-operation recovery](https://docs.nvidia.com/nemoclaw/v1/usage#recovering-an-interrupted-operation) first: after a failed agent start, the retry creates the agent in a new sandbox and deletes the old sandbox's files. |
| Deploy different agents together | Declare several agents in one YAML file, each in its own sandbox with its own network policy and model selection, as the [multiple-sandbox example](examples/features/multiple-sandboxes.yaml) shows. |
| Deploy agents as pods on Kubernetes or OpenShift | Run each agent's sandbox as a pod on an existing cluster, using the same agent images as Docker and Podman. Check the [cluster prerequisites](https://docs.nvidia.com/nemoclaw/v1/kubernetes#preparing-for-either-gateway), [what differs on OpenShift](https://docs.nvidia.com/nemoclaw/v1/openshift#what-differs-on-openshift), and [platform limits](https://docs.nvidia.com/nemoclaw/v1/limits#platforms-models-and-placement). |

Support depends on the selected agent, image, model, and platform.
Check [current limits](https://docs.nvidia.com/nemoclaw/v1/limits) before choosing a configuration.
[Out of Scope](https://docs.nvidia.com/nemoclaw/v1/out-of-scope) explains what Agent Configs leaves to other components by design.

### Watching a Deployment

[![Watch NemoClaw plan, apply, and destroy a deployment with verbose output](docs/assets/terminal-lifecycle-verbose.png)](docs/assets/terminal-lifecycle-verbose.mp4)

The [43-second lifecycle recording](docs/assets/terminal-lifecycle-verbose.mp4) shows plan, apply, and destroy with `--verbose`. Images are cached, and the plan-review pause is shortened. The recording does not send an inference request.

## Start Here

- [Understand NemoClaw](https://docs.nvidia.com/nemoclaw/v1/overview).
- [Deploy OpenClaw or Hermes and verify a first reply](docs/get-started/first-deployment.md).
- [Author deployment YAML with onboarding](https://docs.nvidia.com/nemoclaw/v1/onboard).
- [Browse shipped examples](examples/README.md) for focused agent configurations, deployment features, and platform setups.
- [Explore community recipes](#community-recipes) for use cases that combine agent configurations with skills, services, and other tools.
- [Build NemoClaw from source](https://docs.nvidia.com/nemoclaw/v1/build) for a custom revision or build-only target.
- [Build and onboard from source](https://docs.nvidia.com/nemoclaw/v1/from-source) on an Apple silicon Mac or in WSL2.
- [Configure and operate a deployment](https://docs.nvidia.com/nemoclaw/v1/usage).
- [Use the SDK](https://docs.nvidia.com/nemoclaw/v1/sdk).
- [Browse all documentation](https://docs.nvidia.com/nemoclaw/v1/index).

### Community Recipes

[NVIDIA/nemoclaw-community](https://github.com/NVIDIA/nemoclaw-community) hosts use-case recipes with deployment YAML, skills, supporting services, and setup instructions.
Start with these Agent Configs recipes:

- [NV Tech Assistant](https://github.com/NVIDIA/nemoclaw-community/tree/main/examples/recipes/nvidia/nv-tech-assistant-agent-configs) runs OpenClaw with a skill for answering NVIDIA technical questions using permitted sources.
- [Deep Research Worker](https://github.com/NVIDIA/nemoclaw-community/tree/main/examples/recipes/community/deep-research-worker/agent-configs) connects OpenClaw to a separate DeepAgents worker through a skill that delegates research tasks.

Each recipe documents its required NemoClaw version, credentials, and limitations.

## Roadmap

The [GitHub milestones](https://github.com/NVIDIA/NemoClaw/milestones) track planned work, including [GTC DC 2026](https://github.com/NVIDIA/NemoClaw/milestone/12), [planned NemoClaw v0 features for Agent Configs](https://github.com/NVIDIA/NemoClaw/milestone/14), and [GTC SJC 2027](https://github.com/NVIDIA/NemoClaw/milestone/13).
Milestone placement alone does not promise a delivery date.
For current support, check the [NemoClaw v0 task comparison](https://docs.nvidia.com/nemoclaw/v1/migration) and [current limits](https://docs.nvidia.com/nemoclaw/v1/limits).

## Contributing

Follow the [commit sign-off instructions](CONTRIBUTING.md#signing-your-work) for every contribution.
Read the [accepted scope](internal-docs/design/scope.md) and follow [AGENTS.md](AGENTS.md) for repository workflow and required checks.
Follow [WRITING.md](WRITING.md) for explanatory text and the [documentation contributor guide](internal-docs/contributing/documentation.md) for documentation changes.
Report potential vulnerabilities through the private channels in [SECURITY.md](SECURITY.md).

## Licenses

Original NemoClaw code uses [Apache-2.0](LICENSE).

The repository includes the following vendored crates:

- `tf-provider` uses [Apache-2.0](crates/vendor/tf-provider/LICENSE). Its [source notice](crates/vendor/tf-provider/NOTICE.md) identifies the upstream revision and NemoClaw changes.
- `openshell-sdk` uses [Apache-2.0](crates/vendor/openshell-sdk/LICENSE). Its [source notice](crates/vendor/openshell-sdk/NOTICE.md) records the upstream revision and manifest changes. The SDK also includes [third-party licenses and notices](crates/vendor/openshell-sdk/THIRD-PARTY-NOTICES).
