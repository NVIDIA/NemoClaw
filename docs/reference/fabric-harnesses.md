<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Fabric Harnesses

Choose a harness before selecting an image, inference API, and management mode.
The table lists maintained examples, not a closed set of supported identifiers or live qualification of every model and host.
Available adapters and native settings constraints come from canonical NVIDIA NeMo Fabric descriptors packaged in the selected image.
Onboarding offers OpenClaw, Hermes, and Pi.
A template that names another harness from the bundled catalog keeps it as the suggested answer.
Without target metadata, compatibility remains unknown.
Use [inference API selection](../agents-inference/inference.md#choosing-the-request-api) for the protocol restrictions and [agent access](../agents-inference/agents.md#choosing-native-access) for interaction and session behavior.
The packaged harnesses support these configurations:

| `harness.kind` | Agents per Sandbox | Gateway and Inference Management | Maintained Example |
|---|---|---|---|
| `nvidia.fabric.openclaw` | One, with named model choices | External or managed | [OpenClaw](../../examples/agents/fabric-openclaw.yaml) |
| `nvidia.fabric.hermes` | One | External or managed | [Hermes](../../examples/agents/fabric-hermes.yaml), [managed Hermes](../../examples/platforms/docker/ollama/dgx-spark/managed-hermes.yaml) |
| `nvidia.fabric.langchain.deepagents` | One | External or managed, subject to API compatibility | [Deep Agents](../../examples/agents/fabric.yaml) |
| `nvidia.fabric.claude` | One | External or managed, subject to Anthropic Messages compatibility | [Claude](../../examples/agents/fabric-claude.yaml), [Claude Code with an experimental telemetry guard](../../examples/agents/claude-code-telemetry-guard.md) |
| `nvidia.fabric.codex` | One | External or managed, subject to API compatibility | [Codex](../../examples/agents/fabric-codex.yaml) |
| `nvidia.fabric.mini-swe-agent` | One | External or managed, subject to API compatibility | [Mini SWE Agent](../../examples/agents/fabric-mini-swe-agent.yaml) |
| `nvidia.fabric.nooa` | One | External or managed, subject to API compatibility | [Nooa](../../examples/agents/fabric-nooa.yaml) |
| `nvidia.fabric.nooa.bench-agent` | One | External or managed, subject to API compatibility | [Nooa Bench](../../examples/agents/fabric-nooa-bench.yaml) |
| `nvidia.fabric.remote-agent` | One | External or managed, subject to API compatibility | [Remote Agent](../../examples/agents/fabric-remote-agent.yaml) |
| `nvidia.fabric.pi` | One | External or managed, subject to API compatibility | [Pi](../../examples/agents/fabric-pi.yaml) |
| `nvidia.fabric.opencode` | One | External or managed, subject to API compatibility | [OpenCode](../../examples/agents/fabric-opencode.yaml) |

Managed inference means an accepted Ollama or vLLM service configuration, with that mode's prerequisites.
It does not promise arbitrary model compatibility.
The selected adapter’s settings schema supplies native constraints.
The current Fabric descriptor contract does not establish API-subtype compatibility for every adapter.
Missing claims remain unknown.
OpenCode refuses a plain-HTTP model endpoint outside loopback unless `harness.settings.insecure_http_model_hosts` lists its host, and Claude Code, Codex, and Pi do the same when NeMo Relay is enabled.
For an adapter whose settings declare `insecure_http_model_hosts`, NemoClaw adds the host of each such endpoint the deployment sends, and keeps any hosts you list.
NVIDIA OpenShell's policy DNS answers every name in a sandbox from `198.18.0.0/15`, which OpenClaw's `web_fetch`, `image`, and `pdf` tools refuse by default. For an adapter whose settings declare `tools.web.fetch.ssrfPolicy.allowRfc2544BenchmarkRange`, NemoClaw sets it to `true` unless `harness.settings` sets it.
Hermes's `web_extract` tool refuses the same range unless `harness.settings.security.fake_ip_ranges` lists it.
NemoClaw does not add the range, so set it as [web search](../agents-inference/agents.md#web-search) shows.
OpenShell's network policy still decides each connection.
Apply verifies configuration and readiness without generating a model response.
The external Ollama proxy uses OpenAI Completions.
Fabric metadata determines adapter compatibility.
The inference provider stays `management: external`, while NemoClaw manages only the proxy and its credential storage.
External services remain operated by their owners.
NemoClaw still owns its deployment's provider registration, endpoint profile, and sandbox.

Build an image for the selected harness using [the agent image procedure](../build-deploy/build.md#building-agent-images).
Releases don't include an image for `nvidia.fabric.claude`: the image bundles Anthropic's proprietary Claude Code CLI, which NVIDIA can't redistribute, so build it locally as [Building Agent Images](../build-deploy/build.md#building-agent-images) describes.
Replace example identities, endpoints, and local or placeholder image digests with your own values.
Keep the image, schema, and bundle matched to the desired configuration.
[Relay tracing](../agents-inference/agents.md#hermes-relay-tracing) does not change Hermes's adapter identifier.

The [configuration validator](../../crates/nemoclaw-sdk/src/config/validation.rs) checks deployment structure and transport contracts.
[Fabric compatibility assessment](../../crates/nemoclaw-fabric/src/capabilities.rs) checks the advertised native constraints for both onboarding and OpenTofu planning.
The [first-request procedure](../agents-inference/agents.md#running-one-agent-request) is the same for every harness.
A tested harness, model and platform matrix is tracked in [#12641](https://github.com/NVIDIA/NemoClaw/issues/12641).
