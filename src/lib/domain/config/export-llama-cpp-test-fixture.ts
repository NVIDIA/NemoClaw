// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  EXPORTED_LLAMA_CPP_PROFILE_ID,
  EXPORTED_LLAMA_CPP_RECIPE_ID,
  type ManagedLlamaCppExportServing,
} from "./export-evidence";

const digest = `sha256:${"a".repeat(64)}`;

/** Managed llama.cpp serving evidence for the admitted Classic profile. */
export function llamaCppServing(
  overrides: Partial<ManagedLlamaCppExportServing["settings"]> = {},
  extra: Partial<ManagedLlamaCppExportServing> = {},
): ManagedLlamaCppExportServing {
  return {
    backend: "llamaCpp",
    catalogDigest: digest,
    profile: { id: EXPORTED_LLAMA_CPP_PROFILE_ID, digest },
    recipe: { id: EXPORTED_LLAMA_CPP_RECIPE_ID, digest },
    model: {
      id: "unsloth/Nemotron-3-Nano-30B-A3B-GGUF",
      revision: "9ad8b366c308f931b2a96b9306f0b41aef9cd405",
      servedName: "nvidia-nemotron-3-nano-30b-a3b",
      file: "Nemotron-3-Nano-30B-A3B-UD-Q4_K_XL.gguf",
      sha256: `sha256:${"b".repeat(64)}`,
      sizeBytes: 22_833_947_424,
    },
    runtime: { image: { ref: `ghcr.io/nvidia/nemoclaw/llama-cpp-server@${digest}` } },
    hostPort: 8081,
    hardware: {
      architecture: "amd64",
      minComputeCapability: 120,
      minGpuMemoryBytes: 102_642_810_880,
      minDriverMajor: 580,
    },
    settings: {
      contextTokens: 262_144,
      batchTokens: 2048,
      microBatchTokens: 512,
      startupTimeoutSeconds: 1800,
      ...overrides,
    },
    resources: {
      memoryBytes: 51_539_607_552,
      writableStorageBytes: 42_949_672_960,
      pidsLimit: 256,
    },
    ...extra,
  } as ManagedLlamaCppExportServing;
}

/** The verified inference section of a managed llama.cpp sandbox. */
export function llamaCppInference(...args: Parameters<typeof llamaCppServing>) {
  return {
    provider: "llama-cpp-local",
    model: "nvidia-nemotron-3-nano-30b-a3b",
    api: "openai-completions",
    serving: llamaCppServing(...args),
  } as const;
}
