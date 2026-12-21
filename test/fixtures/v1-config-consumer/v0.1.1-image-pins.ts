// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Image pins in https://github.com/NVIDIA/NemoClaw/releases/download/v0.1.1/version-pins.json.
export const V1_RELEASE_PINS = {
  release: "v0.1.1",
  agentImages: [
    {
      adapters: ["nvidia.fabric.hermes"],
      reference:
        "ghcr.io/nvidia/nemoclaw/v1/hermes@sha256:06d10e264f9facfd302a9132678e079d73e54f262568bfcfc2bf7717cd1406d4",
    },
    {
      adapters: ["nvidia.fabric.openclaw"],
      reference:
        "ghcr.io/nvidia/nemoclaw/v1/openclaw@sha256:046b8eacfdadd1b5da2b39a5e0156d2648123fba9872e92265df9368815d97a6",
    },
    {
      adapters: ["nvidia.fabric.langchain.deepagents"],
      reference:
        "ghcr.io/nvidia/nemoclaw/v1/deepagents@sha256:104cda2ac9324e548aea69caf7048ee1ad8983322426ba2c5d30f4457fd431f2",
    },
  ],
  components: {
    vllm: {
      image:
        "ghcr.io/nvidia/nemoclaw/v1/vllm@sha256:e07dd08a9dfc2c1e9f2a4822497fd6b62498d7b61aed81e371055377a2ab446e",
      version: "v0.1.1",
    },
  },
};
