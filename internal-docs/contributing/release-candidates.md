<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Release Candidate Notes

These notes track unreleased changes and release candidates on `v1`.
For published release history, refer to the [release notes](../../docs/changelog/overview.md) and [GitHub Releases](https://github.com/NVIDIA/NemoClaw/releases).
To cut or qualify a `v0.1.N-rc.M`, follow [Staging From a Tag](releases.md#staging-from-a-tag).
Before [publishing](releases.md#publishing), rescan the approved candidate and use its exact commit for the final tag.
For `v0.1.0` and earlier release candidates (`v0.1.0-rc1` through `v0.1.0-rc12` and `v0.1.0-rc.1` through `v0.1.0-rc.7`), refer to git history and [GitHub Releases](https://github.com/NVIDIA/NemoClaw/releases).

## Product Changes

The development branch provides desired-state YAML, a Rust SDK, the `onboard`/`plan`/`apply`/`export`/`destroy` CLI, and a bundled OpenTofu provider.
Refer to [the overview](../../docs/about/overview.md) for implemented boundaries and [the CLI reference](../../docs/reference/cli.md) for commands.

### Changes Since v0.1.1

- The CLI bundle uses OpenTofu 1.13.12. OpenClaw, Hermes, and Pi use Node.js 26.15.1, and the managed Ollama image uses Ollama 0.40.25.
- The CLI runner and the Ollama, llama.cpp, and vLLM runtime images include Ubuntu's `login` and `passwd` security updates.

### Changes Since v0.1.0

- The managed llama.cpp runtime image builds on llama.cpp's CUDA 13.5 server image from release v1.1.1, with the same GPU architectures and retained notices ([#14968](https://github.com/NVIDIA/NemoClaw/issues/14968)). Rebuild it to use it.
- The bundle upgrades OpenTofu to 1.13.11, and the agent image build upgrades uv to 0.13.13 and refreshes the `python:3.14.10-slim-trixie` and `rust:1.100.0-slim-trixie` index digests.
- Agent images use Python 3.14.11 (`python:3.14.11-slim-trixie`, shipping `openssl 3.5.10-1~deb13u1`).

## Breaking Changes and Migration

Earlier CLI commands, schemas, and state formats have no compatibility guarantees.
See [migration](../../docs/get-started/migration.md) for where each earlier task lives now, and [state](../../docs/build-deploy/state.md) for data preservation.

### Breaking Changes Since v0.1.0

- OpenShell upgrades from `0.1.10` to `0.1.12` (#15214). Existing `v0.1.0` deployments must be destroyed with `v0.1.0` before upgrading.

## Support Matrix

These tables describe `v1` as of these notes: what it accepts, and what CI runs it on.
A configuration without an automated run is accepted but untested.
They aren't a support statement: v1 has [no support policy yet](../../docs/resources/limits.md#installation-and-releases).
[Current limits](../../docs/resources/limits.md) lists what v1 doesn't do or hasn't tested, and [#12641](https://github.com/NVIDIA/NemoClaw/issues/12641) tracks a tested matrix of harness, model, provider, and platform combinations.

### Client Platforms

Each release attaches the CLI for these platforms.
[Installing the CLI](../../docs/get-started/install.md) lists each archive's requirements, and [current limits](../../docs/resources/limits.md#installation-and-releases) what the executables lack.
[CI / Bundle](../../.github/workflows/rust.yml) runs the unit, contract, and integration tests on each one.

| Platform | Archive | Deploys | Live tests in CI |
|---|---|---|---|
| Linux ARM64 | `linux_arm64` | Yes | Docker and kind suites |
| Linux AMD64 | `linux_amd64` | Yes | Docker and kind suites, the cases on NVIDIA hosted inference, and the GPU cases |
| macOS ARM64 | `darwin_arm64` | Yes | None |
| Windows AMD64 | `windows_amd64` | Yes, through a local engine's named pipe or SSH; no Windows host has run a deployment | None |

The builder also accepts `darwin_amd64`, but no release attaches it and CI doesn't build it.

### Gateway Runtimes

Sandboxes and model services run on Linux engines or clusters.
The agent and runtime images are built for `linux/arm64` and `linux/amd64`.

| `spec.gateway.target` | Accepted | Live tests in CI |
|---|---|---|
| `docker` | Managed or external gateway; managed vLLM, Ollama, llama.cpp, and container services, and the native NIM candidate | Docker suite, the cases on NVIDIA hosted inference, and the GPU cases |
| `podman` | Managed rootless gateway on a local Linux engine or, from a Windows or macOS client, a Podman machine, or external gateway; model services only on a Docker host through [SSH placement](../../docs/agents-inference/remote-service.md) | None |
| `kubernetes` | Managed or external gateway, with external inference endpoints | kind suite |
| `openshift` | Managed or external gateway, with external inference endpoints | None; [run by hand](live-tests.md#openshift-gateway) on OpenShift Local |

### Model Services

| Service | Live tests in CI |
|---|---|
| External endpoint, such as NVIDIA hosted inference | OpenClaw and Hermes on NVIDIA hosted inference, on Linux AMD64; stub endpoints in the Docker and kind suites |
| Managed vLLM | OpenClaw on the GPU runner, and NVIDIA Nemotron on NVIDIA DGX Station by manual dispatch |
| Managed Ollama | Hermes on the GPU runner |
| Managed llama.cpp | OpenClaw on the GPU runner, in the [`docker-openclaw-llama-cpp`](../../crates/nemoclaw-e2e/cases/docker-openclaw-llama-cpp.yaml) case |
| Native NIM, a candidate | None; [qualified by hand](https://github.com/NVIDIA/NemoClaw/issues/14556#issuecomment-7016789006) on DGX Spark and L40S |
| External Ollama through a managed proxy | None; contract and integration tests run it against fixtures |

### Harnesses

The image workflow builds and checks an image for each harness in the [Fabric harness table](../../docs/reference/fabric-harnesses.md): OpenClaw, Hermes, Deep Agents, Claude, Codex, Mini SWE Agent, Nooa, Nooa Bench, Remote Agent, Pi, and OpenCode.
The live tests deploy OpenClaw and Hermes.
No live test deploys the others.
Onboarding offers OpenClaw and Hermes.

### GPUs

Managed vLLM, Ollama, llama.cpp, and NIM services check the GPU against the service's [hardware profile](../../docs/agents-inference/models.md#choosing-a-hardware-profile), such as `dgx-spark`, `dgx-station`, `h100`, or `rtx-pro-6000-blackwell`, or, for vLLM, llama.cpp, and NIM, its dedicated GPU requirements.
Accepting a profile doesn't qualify that GPU.
A sandbox's [`gpus`](../../docs/agents-inference/agents.md#gpu-access-for-agent-tools) asks OpenShell for GPUs for the agent's tools; no live test requests them.

| GPU host | Live tests |
|---|---|
| NVIDIA RTX PRO 6000 Blackwell, Linux AMD64 | The GPU cases, on CI's GPU runner, on `v1` pushes and manual runs |
| DGX Station (GB300), Linux ARM64 | One case, by manual dispatch of Live / HCL |
| DGX Spark (GB10), Linux ARM64 | None |
| Other GPUs, Windows/WSL, and macOS | None |

Serving one model on several GPUs isn't supported ([#14384](https://github.com/NVIDIA/NemoClaw/issues/14384)).

## Qualification and Known Issues

Refer to [current limits](../../docs/resources/limits.md) for what v1 doesn't do yet or hasn't tested, with the issue tracking each.

## Previous Releases

The separate NemoClaw v0 product contains the earlier main guides and changelog.
Use [earlier documentation](../../docs/get-started/migration.md#finding-earlier-documentation) to find that product's release notes.
