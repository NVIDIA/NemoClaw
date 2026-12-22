// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Agent images and the ollama-proxy and vllm components in
// https://github.com/NVIDIA/NemoClaw/releases/download/v0.1.0/version-pins.json.
export const V1_RELEASE_PINS = {
  release: "v0.1.0",
  agentImages: [
    {
      adapters: ["nvidia.fabric.hermes"],
      reference:
        "ghcr.io/nvidia/nemoclaw/v1/hermes@sha256:afc4eef5866e2d717fd9a2e7d2d28368b8adde107770af030f9863140a1a2359",
    },
    {
      adapters: ["nvidia.fabric.openclaw"],
      reference:
        "ghcr.io/nvidia/nemoclaw/v1/openclaw@sha256:7f075e75b59e49120cc3fbb4cefbb8c6b4d70bf2d71f8693bbce4006119b4b6a",
    },
    {
      adapters: ["nvidia.fabric.langchain.deepagents"],
      reference:
        "ghcr.io/nvidia/nemoclaw/v1/deepagents@sha256:f05516e38a296c1e2f7d81ee0eec90cb4cfbe193b57bc4ec688edece97bcbec3",
    },
  ],
  components: {
    "ollama-proxy": {
      image:
        "ghcr.io/nvidia/nemoclaw/v1/ollama-proxy@sha256:7d0fb3a1cf7a968ae4d3da076404524f3ddb28d9bda102b0d1731137d0e2f494",
      version: "v0.1.0",
    },
    vllm: {
      image:
        "ghcr.io/nvidia/nemoclaw/v1/vllm@sha256:ee181924bce5697bf2b329f16237ec8b7658f30b01fedea19969cc6ef73e4b4f",
      version: "v0.1.0",
    },
  },
};
