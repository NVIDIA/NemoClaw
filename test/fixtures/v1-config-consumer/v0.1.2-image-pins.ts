// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Image pins in https://github.com/NVIDIA/NemoClaw/releases/download/v0.1.2/version-pins.json.
export const V1_RELEASE_PINS = {
  release: "v0.1.2",
  agentImages: [
    {
      adapters: ["nvidia.fabric.hermes"],
      reference:
        "ghcr.io/nvidia/nemoclaw/v1/hermes@sha256:25c236b74518eb713a6b8c3b5fe08a3e1e9d7d85cf36e4a7a913bc6bf3b3c764",
    },
    {
      adapters: ["nvidia.fabric.openclaw"],
      reference:
        "ghcr.io/nvidia/nemoclaw/v1/openclaw@sha256:45745412680d926bea288e371dd1c8370c5be8c9fe9bc7d566397afa4f34a815",
    },
    {
      adapters: ["nvidia.fabric.langchain.deepagents"],
      reference:
        "ghcr.io/nvidia/nemoclaw/v1/deepagents@sha256:a7dd8d80f42638d0af5fa7ac73b096fc195de738827f60d41300694030d1bc70",
    },
  ],
  components: {
    "llama-cpp": {
      image:
        "ghcr.io/nvidia/nemoclaw/v1/llama-cpp@sha256:4d754a711bf0d6d3a69f08bb8272a86694ff539cf68fb259fdf759cd67c85d82",
      version: "v0.1.2",
    },
    vllm: {
      image:
        "ghcr.io/nvidia/nemoclaw/v1/vllm@sha256:89734837c045d550ba81249c869a6bcce5330147bb33137f488d2f9687d3be15",
      version: "v0.1.2",
    },
  },
};
