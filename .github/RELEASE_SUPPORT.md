<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

<!--
Staging copies this file into the notes of each release, without comments and
with repository links at the release tag. Name the version each claim covers,
and keep it within the evidence recorded for that version, as
internal-docs/contributing/releases.md describes. Staging fails until the file
names the release's version and, as code, each image the release ships.
-->

## Support matrix

**Release artifacts** lists what v0.1.0 ships for each configuration, and **Tested** lists what had run it by that release: a recorded run of the v0.1.0 artifacts, or the [live tests in CI](../internal-docs/contributing/release-candidates.md#support-matrix), which run `v1` commits from source rather than an installed release.
Other configurations are accepted but untested.
Choose a first deployment in the [prerequisites](../docs/get-started/prerequisites.md#before-the-first-deployment) and a harness in the [harness reference](../docs/reference/fabric-harnesses.md).
A managed gateway needs only the CLI archive, which deploys the OpenShell gateway that `version-pins.json` pins.

| Configuration | Release artifacts | Tested |
|---|---|---|
| Linux ARM64 client | `linux_arm64` archive | A [first OpenClaw reply](https://github.com/NVIDIA/NemoClaw/issues/12638#issuecomment-7417860973) from the v0.1.0 archive and image on Ubuntu 24.04, with a managed Docker gateway and OpenRouter instead of NVIDIA Endpoints; Docker and kind suites in CI |
| Linux AMD64 client | `linux_amd64` archive | Docker and kind suites, NVIDIA hosted inference, and GPU cases in CI |
| macOS client on Apple silicon | `darwin_arm64` package and archive | None |
| macOS client on Intel | None; [build `darwin_amd64`](../docs/build-deploy/build.md#building-a-native-bundle) | None |
| Native Windows x64 client | `windows_amd64` MSI and archive, without the first-reply path: OpenShell publishes no Windows CLI for `nemoclaw osh` | None; no Windows host has run a deployment |
| Windows client with [WSL2](../docs/get-started/prerequisites.md#preparing-windows-with-wsl2) | The Linux archive, in Ubuntu 22.04 or later | Not the v0.1.0 archive; a [Hermes source build](https://github.com/NVIDIA/NemoClaw/issues/14804#issuecomment-7169874797) replied in Ubuntu 24.04 ARM64 |
| Docker gateway | CLI archive | Docker suite in CI, and the Linux ARM64 reply |
| Kubernetes gateway | CLI archive | A managed gateway in the kind suite in CI |
| Podman and OpenShift gateways | CLI archive | None in CI |
| External inference endpoint | CLI archive | OpenClaw and Hermes on NVIDIA hosted inference in CI |
| [External Ollama through a managed proxy](../docs/agents-inference/inference.md#using-external-ollama-through-a-managed-proxy) | `ollama-proxy` image | Image checks in CI |
| Managed vLLM, Ollama, and llama.cpp | `vllm`, `ollama`, and `llama-cpp` images | GPU cases in CI on an RTX PRO 6000 Blackwell host |
| OpenClaw and Hermes harnesses | `openclaw` and `hermes` images | Live tests in CI |
| Codex, Deep Agents, Mini SWE Agent, Nooa, Nooa Bench, OpenCode, Pi, and Remote Agent harnesses | `codex`, `deepagents`, `mini-swe-agent`, `nooa`, `nooa-bench`, `opencode`, `pi`, and `remote-agent` images | Image checks in CI; no live test deploys them |
| Claude harness | None; [build the `claude` image](../docs/build-deploy/build.md#building-agent-images) | Image checks in CI |

## Known issues

[Current Limits](../docs/resources/limits.md) lists what this release doesn't do yet or hasn't tested, with the issue that tracks each.
