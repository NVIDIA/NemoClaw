// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { expect, it } from "vitest";
import { V1_IMAGE_REF_PLACEHOLDER } from "../../../src/lib/domain/config/export-document.ts";
import { parseConfigExport } from "../live/config-export/config-export-validation.ts";
import { document } from "./config-export-consumer-evidence-fixture.ts";

it("requires explicit MTP off in the live AMD64 vLLM export contract", () => {
  const modelName = "nvidia-nemotron-3.5-lightning-30b-a3b-nvfp4";
  const candidate = document({ model: modelName });
  const serving = {
    modelName,
    mambaBackend: "flashinfer",
    enforceEager: false,
    toolParser: "qwen3_coder",
    reasoningParser: "nemotron_v3",
    port: 18_000,
    contextTokens: 65_536,
    maxSequences: 1,
    batchTokens: 4096,
    speculativeTokens: 0,
    startupTimeoutSeconds: 1800,
  };
  Object.assign(candidate.spec.sandboxes.sandbox!.agent.inference.routes[0]!, {
    providerRef: "managed-vllm",
  });
  Object.assign(candidate.spec, {
    inferenceProviders: {
      "managed-vllm": { provider: "openai", api: "openai-completions", serviceRef: "vllm" },
    },
    services: {
      vllm: {
        kind: "vllm",
        authentication: "bearer",
        hardware: {
          architecture: "amd64",
          minComputeCapability: 90,
          minGpuMemoryBytes: 96_000_000_000,
          minDriverMajor: 580,
        },
        container: { ipc: "host", sharedMemoryGiB: 32 },
        image: V1_IMAGE_REF_PLACEHOLDER,
        model: {
          repository: "nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4",
          revision: "0dcd680e5585c791728c83342b311d0a0026dbeb",
        },
        serving,
        memory: { gpuMemoryUtilization: 0.75 },
      },
    },
  });
  const parse = () => parseConfigExport(JSON.stringify(candidate));
  expect(parse().spec.services?.vllm).toMatchObject({ serving: { speculativeTokens: 0 } });
  serving.speculativeTokens = 3;
  expect(parse).toThrow("complete v1alpha1 export contract");
  Reflect.deleteProperty(serving, "speculativeTokens");
  expect(parse).toThrow("complete v1alpha1 export contract");
});
