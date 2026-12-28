<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Agent Configs release fixtures

`v0.1.0-agent-image-pins.ts` holds the agent images and the `ollama-proxy` component from the `version-pins.json` asset of the Agent Configs `v0.1.0` release.
Config export tests use it in place of the GitHub release lookup, so they run without network access.
