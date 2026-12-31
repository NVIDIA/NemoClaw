// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { V1Alpha1VllmService } from "../../config/v1alpha1-export";
import type { NvidiaPlatform } from "../../inference/nim";
import type { HostLocalInferenceServingRecipe } from "../../inference/serving/types";
import type { ExportOmission } from "./export-omissions";

const GIB = 2 ** 30;

/** The highest values that v1 accepts, from v1's configuration schema at v0.1.2. */
const V1_MAX = {
  contextTokens: 65_536,
  maxSequences: 2,
  batchTokens: 4096,
  startupTimeoutSeconds: 3600,
} as const;

/** Memory that v1 needs on the GPU besides the weights, and v1's fixed DGX Spark sizes. */
const RUNTIME_GIB = 2;
const KV_CACHE_GIB = 8;
const SPARK = { hostGiB: 118, hostReserveGiB: 28 } as const;

/** v1's GPU hardware profiles and the product name that each one matches, at v0.1.2. */
const GPU_PROFILES: Readonly<Record<string, string>> = {
  gb200: "GB200",
  gb300: "GB300",
  gh200: "GH200",
  h100: "H100",
  h200: "H200",
  a100: "A100",
  a10: "A10",
  a10g: "A10G",
  a40: "A40",
  l4: "L4",
  l40: "L40",
  l40s: "L40S",
  t4: "T4",
  "rtx-6000-ada": "RTX 6000 Ada",
  "rtx-pro-6000-blackwell": "RTX PRO 6000 Blackwell",
  "rtx-3090": "GeForce RTX 3090",
  "rtx-4090": "GeForce RTX 4090",
  "rtx-5090": "GeForce RTX 5090",
};

/** The vLLM server that Classic runs: its catalog recipe and the machine it runs on. */
export interface ClassicVllm {
  readonly recipe: HostLocalInferenceServingRecipe;
  readonly keyless: boolean;
  readonly platform: NvidiaPlatform;
  readonly hostMemoryBytes: number;
  /** The pinned GPU, or every GPU of the machine. */
  readonly gpuNames: readonly string[];
  readonly gpuDevice?: string;
  readonly gpuMemoryUtilization: number;
  readonly trustRemoteCode: boolean;
  readonly port: number;
}

export type Unsupported = { readonly unsupported: string };
type Machine = Pick<V1Alpha1VllmService, "hardware" | "memory">;
export type VllmServiceExport = {
  readonly service: Omit<V1Alpha1VllmService, "image">;
  readonly changes: readonly ExportOmission[];
};

/** Why v1's `dgx-spark` profile refuses a DGX Spark with less memory, or nothing. */
export function v1SparkMemory(hostMemoryBytes: number): Unsupported | undefined {
  const actualGiB = hostMemoryBytes / GIB;
  if (actualGiB >= SPARK.hostGiB) return undefined;
  return {
    unsupported: `v1 needs a DGX Spark with at least ${SPARK.hostGiB} GiB of memory. This one has ${Math.floor(actualGiB)} GiB.`,
  };
}

function sparkMachine(vllm: ClassicVllm): Machine | Unsupported {
  const tooSmall = v1SparkMemory(vllm.hostMemoryBytes);
  if (tooSmall) return tooSmall;
  const { hostGiB, hostReserveGiB } = SPARK;
  const gpuMemoryGiB = Math.min(
    Math.floor(hostGiB * vllm.gpuMemoryUtilization),
    hostGiB - hostReserveGiB,
  );
  const modelGiB = vllm.recipe.spec.model.downloadSizeBytes / GIB;
  if (modelGiB + KV_CACHE_GIB + RUNTIME_GIB > gpuMemoryGiB) {
    return {
      unsupported: "This vLLM model does not fit the GPU memory that v1 allows on DGX Spark.",
    };
  }
  return {
    hardware: { profile: "dgx-spark" },
    memory: { gpuMemoryGiB, kvCacheGiB: KV_CACHE_GIB, hostReserveGiB },
  };
}

/**
 * The machine in v1's terms. `memory` is always set: without it, v1 assumes a 16 GiB budget and
 * refuses to start a larger model. A percentage also needs a minimum GPU size that fits the model.
 */
function v1Machine(vllm: ClassicVllm): Machine | Unsupported {
  const { recipe, platform, gpuNames, gpuMemoryUtilization } = vllm;
  const { downloadSizeBytes } = recipe.spec.model;
  const { architecture, minimumGpuMemoryBytes = 0 } = recipe.spec.runtime;
  if (platform === "spark") return sparkMachine(vllm);
  const minGpuMemoryBytes = Math.max(
    minimumGpuMemoryBytes,
    Math.ceil((downloadSizeBytes / GIB + RUNTIME_GIB) / gpuMemoryUtilization) * GIB,
  );
  const memory = { gpuMemoryUtilization };
  if (platform === "station") {
    return { hardware: { profile: "dgx-station", minGpuMemoryBytes }, memory };
  }
  const gpu = v1GpuProfile(gpuNames, "vLLM");
  if ("unsupported" in gpu) return gpu;
  return { hardware: { profile: gpu.profile, architecture, minGpuMemoryBytes }, memory };
}

/** v1's hardware profile for the machine's GPUs, or why the export cannot name one. */
export function v1GpuProfile(
  gpuNames: readonly string[],
  server: string,
): { readonly profile: string } | Unsupported {
  const names = [...new Set(gpuNames)];
  if (names.length > 1) {
    return {
      unsupported: `This machine has different GPU models, and the export cannot tell which one ${server} uses: ${names.join(", ")}.`,
    };
  }
  // v1 matches a product name followed by nothing, a space, or a hyphen.
  const product = `${names[0]?.replace(/^(?:NVIDIA|Tesla) /u, "") ?? ""} `.replaceAll("-", " ");
  const profile = Object.keys(GPU_PROFILES).find((id) =>
    product.startsWith(`${GPU_PROFILES[id]} `),
  );
  if (product.startsWith("RTX Spark ")) {
    return { unsupported: `The export does not support this GPU yet: ${names[0]}.` };
  }
  if (!profile) {
    return { unsupported: `v1 has no hardware profile for this GPU: ${names[0] ?? "unknown"}.` };
  }
  return { profile };
}

function changed(field: string, before: unknown, after: unknown, message: string): ExportOmission {
  return {
    field: `services.vllm.${field}`,
    kind: "changed",
    before: String(before),
    after: String(after),
    message,
  };
}

/** Map the vLLM settings. The report lists each value that v1 limits, changes, or drops. */
function mapServing(vllm: ClassicVllm) {
  const { model, runtime, serve, readiness } = vllm.recipe.spec;
  const changes: ExportOmission[] = [];
  const args = new Map(serve.arguments.map(({ name, value }) => [name, value]));
  const take = (name: string) => {
    const value = args.get(name);
    args.delete(name);
    return value === undefined ? undefined : String(value);
  };
  // Without a value, v1 uses its own low default, so the export writes the maximum.
  const capped = (name: keyof typeof V1_MAX, value: string | number = "vLLM default") => {
    const max = V1_MAX[name];
    if (Number(value) <= max) return Number(value);
    changes.push(changed(`serving.${name}`, value, max, `v1 accepts at most ${max}.`));
    return max;
  };
  // The packaged template makes the model write tool calls for the `hermes` parser. v1 has no
  // template setting, so the model writes them in its own format.
  const toolParser = take("--tool-call-parser");
  const v1ToolParser = args.delete("--chat-template") ? "qwen3_coder" : toolParser;
  if (v1ToolParser !== toolParser) {
    const message = "v1 has no chat template setting, so the model uses its own tool-call format.";
    changes.push(changed("serving.toolParser", toolParser, v1ToolParser, message));
  }
  const serving = {
    modelName: model.servedName,
    port: vllm.port,
    contextTokens: capped("contextTokens", take("--max-model-len")),
    maxSequences: capped("maxSequences", take("--max-num-seqs")),
    batchTokens: capped("batchTokens", take("--max-num-batched-tokens")),
    startupTimeoutSeconds: capped("startupTimeoutSeconds", readiness.timeoutSeconds),
    speculativeTokens: 0,
    enforceEager: args.delete("--enforce-eager"),
    mambaBackend: take("--mamba-backend"),
    toolParser: v1ToolParser,
    reasoningParser: take("--reasoning-parser"),
  } as const;
  args.delete("--gpu-memory-utilization");
  args.delete("--enable-auto-tool-choice");
  const dropped = [...args].map(([name, value]) =>
    value === undefined ? name : `${name} ${value}`,
  );
  if (vllm.trustRemoteCode) dropped.push("--trust-remote-code");
  dropped.push(...Object.entries(runtime.environment).map((entry) => entry.join("=")));
  if (dropped.length > 0) {
    changes.push({
      field: "services.vllm.serving",
      kind: "omitted",
      message: "v1 has no setting for these vLLM options in a service that uses hardware.",
      value: dropped,
    });
  }
  return { serving, changes };
}

/** Map a Classic vLLM server to a v1 service, and list each setting that v1 changes or drops. */
export function mapVllmService(vllm: ClassicVllm): VllmServiceExport | Unsupported {
  const { model, runtime, serve } = vllm.recipe.spec;
  if (serve.arguments.some(({ name }) => name === "--cpu-offload-gb")) {
    return {
      unsupported:
        "This vLLM model keeps part of its weights in CPU memory. v1 has no setting for that.",
    };
  }
  const machine = v1Machine(vllm);
  if ("unsupported" in machine) return machine;
  const { serving, changes } = mapServing(vllm);
  if (vllm.keyless) {
    const message = "Classic uses no API key for this model. v1 creates one.";
    changes.push(changed("authentication", "none", "bearer", message));
  }
  if ("gpuMemoryGiB" in machine.memory) {
    const after = `${machine.memory.gpuMemoryGiB} GiB`;
    const message = "On DGX Spark, v1 accepts a fixed size and not a percentage.";
    changes.push(changed("memory", vllm.gpuMemoryUtilization, after, message));
  }
  const gpuDevices = vllm.gpuDevice === undefined ? undefined : [vllm.gpuDevice];
  if (gpuDevices) {
    changes.push({
      field: "services.vllm.container.gpuDevices",
      kind: "review",
      message: "Check the GPU index on the destination machine.",
      value: gpuDevices,
    });
  }
  const sharedMemoryGiB = Math.floor(runtime.sharedMemoryBytes / GIB);
  const service = {
    kind: "vllm",
    authentication: "bearer",
    ...machine,
    container: {
      ipc: "host",
      ...(sharedMemoryGiB > 0 ? { sharedMemoryGiB } : {}),
      ...(gpuDevices ? { gpuDevices } : {}),
    },
    model: { repository: model.id, revision: model.revision },
    serving,
  } as const;
  return { service, changes };
}
