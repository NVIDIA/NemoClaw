<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Agent Configs release fixtures

`v0.1.0-agent-image-pins.ts` holds the agent images and the `ollama-proxy` component from the `version-pins.json` asset of the Agent Configs `v0.1.0` release.
`v0.1.2-image-pins.ts` holds the agent images and the `vllm` component from the same asset of the `v0.1.2` release.
Config export tests use them in place of the GitHub release lookup, so they run without network access.
