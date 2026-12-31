// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { V1Alpha1LlamaCppService } from "../../config/v1alpha1-export";
import type { NvidiaPlatform } from "../../inference/nim";
import type { LlamaCppServingRecipe } from "../../inference/serving/types";
import type { ExportOmission } from "./export-omissions";
import { v1GpuProfile, v1SparkMemory, type Unsupported } from "./export-vllm-service";

const GIB = 2 ** 30;

/** The highest values that v1's llamaCpp service accepts, from v1's configuration schema at v0.1.2. */
const V1_MAX = {
  contextTokens: 131_072,
  batchTokens: 4096,
  microBatchTokens: 4096,
  startupTimeoutSeconds: 3600,
} as const;

/** v1 needs this much GPU memory besides the GGUF weights, and runs llama-server with this timeout. */
const RUNTIME_GIB = 2;
const V1_REQUEST_TIMEOUT_SECONDS = 900;
/** v1 keeps this much host memory for the machine by default, and wants 20 GiB more free to start. */
const V1_HOST_RESERVE_GIB = 32;
const V1_START_HEADROOM_GIB = 20;

/** The llama.cpp server that Classic runs: its catalog recipe and the machine it runs on. */
export interface ClassicLlamaCpp {
  readonly recipe: LlamaCppServingRecipe;
  readonly platform: NvidiaPlatform;
  readonly wsl: boolean;
  readonly architecture: "amd64" | "arm64";
  readonly hostMemoryBytes: number;
  /** The GPU that Classic's server uses, or none when nvidia-smi is unavailable. */
  readonly gpuNames: readonly string[];
  /** The GPU to name in v1: Classic's pinned GPU, or GPU 0 on a machine with several. */
  readonly gpuDevice?: string;
  readonly port: number;
}

export type LlamaCppServiceExport = {
  readonly service: Omit<V1Alpha1LlamaCppService, "image">;
  readonly changes: readonly ExportOmission[];
};

const SERVICE = "services.llama-cpp";

function changed(field: string, before: unknown, after: unknown, message: string): ExportOmission {
  return {
    field: `${SERVICE}.${field}`,
    kind: "changed",
    before: String(before),
    after: String(after),
    message,
  };
}

/** The machine in v1's terms. The GPU memory budget covers the weights and v1's runtime reserve. */
function v1Hardware(
  llama: ClassicLlamaCpp,
  gpuMemoryGiB: number,
): Pick<V1Alpha1LlamaCppService, "hardware"> | Unsupported {
  if (llama.wsl) {
    return {
      unsupported:
        "Classic runs this llama.cpp model on WSL. The export supports llama.cpp on native Linux only.",
    };
  }
  // DGX Spark shares host memory with its GPU, so v1 sets no GPU memory size for it.
  if (llama.platform === "spark") {
    return v1SparkMemory(llama.hostMemoryBytes) ?? { hardware: { profile: "dgx-spark" } };
  }
  const minGpuMemoryBytes = gpuMemoryGiB * GIB;
  if (llama.platform === "station") {
    return { hardware: { profile: "dgx-station", minGpuMemoryBytes } };
  }
  const gpu = v1GpuProfile(llama.gpuNames, "llama.cpp");
  if ("unsupported" in gpu) return gpu;
  return {
    hardware: { profile: gpu.profile, architecture: llama.architecture, minGpuMemoryBytes },
  };
}

/** v1 accepts low, medium, or high; the report lists a lowered Classic value. */
function reasoningStrength(llama: ClassicLlamaCpp, changes: ExportOmission[]) {
  const strength = llama.recipe.spec.serve.chatTemplateArguments?.reasoningStrength;
  if (strength === undefined) return {};
  if (strength !== "xhigh") return { reasoningStrength: strength };
  changes.push(
    changed("serving.reasoningStrength", strength, "high", "v1 accepts low, medium, or high."),
  );
  return { reasoningStrength: "high" as const };
}

/**
 * v1 fixes these llama-server settings: f16 K/V cache, the model's own template, a 900 s timeout,
 * and no metrics endpoint, which Classic always serves.
 */
function droppedArguments({ serve }: LlamaCppServingRecipe["spec"]): string[] {
  const dropped: string[] = ["--metrics"];
  if (serve.chatTemplate === "container-jinja-file") {
    dropped.push(`--chat-template-file ${serve.chatTemplateFile ?? ""}`);
  }
  if (serve.reasoning) {
    dropped.push(
      `--reasoning-format ${serve.reasoning.format} --reasoning ${serve.reasoning.mode}`,
    );
  }
  if (serve.kvCache.key !== "f16" || serve.kvCache.value !== "f16") {
    dropped.push(`--cache-type-k ${serve.kvCache.key} --cache-type-v ${serve.kvCache.value}`);
  }
  if (serve.limits.requestTimeoutSeconds !== V1_REQUEST_TIMEOUT_SECONDS) {
    dropped.push(`--timeout ${serve.limits.requestTimeoutSeconds}`);
  }
  return dropped;
}

/** Map the llama-server settings. The report lists each value above v1's limit and each dropped one. */
function mapServing(llama: ClassicLlamaCpp) {
  const { model, serve, readiness } = llama.recipe.spec;
  const changes: ExportOmission[] = [];
  const capped = (name: keyof typeof V1_MAX, value: number) => {
    const max = V1_MAX[name];
    if (value > max)
      changes.push(changed(`serving.${name}`, value, max, `v1 accepts at most ${max}.`));
    return Math.min(value, max);
  };
  const serving = {
    modelName: model.servedName,
    port: llama.port,
    contextTokens: capped("contextTokens", serve.contextSize),
    batchTokens: capped("batchTokens", serve.batchSize),
    microBatchTokens: capped("microBatchTokens", serve.microBatchSize),
    startupTimeoutSeconds: capped("startupTimeoutSeconds", readiness.timeoutSeconds),
    ...reasoningStrength(llama, changes),
  };
  const dropped = droppedArguments(llama.recipe.spec);
  if (dropped.length > 0) {
    changes.push({
      field: `${SERVICE}.serving`,
      kind: "omitted",
      message: "v1 has no setting for these llama-server arguments.",
      value: dropped,
    });
  }
  return { serving, changes };
}

/** What v1 needs free to start the service: on DGX Spark, the GPU budget comes from host memory. */
function budgetReview(llama: ClassicLlamaCpp, gpuMemoryGiB: number): string {
  const start =
    llama.platform === "spark"
      ? `the machine has ${gpuMemoryGiB + V1_START_HEADROOM_GIB} GiB of memory available`
      : `the GPU has this much free and the machine has ${V1_HOST_RESERVE_GIB + V1_START_HEADROOM_GIB} GiB of memory available`;
  return `Classic sets no GPU memory budget. This is the smallest that v1 accepts for the model: its size and 2 GiB. v1 starts the service only when ${start}. Raise it if the context needs more.`;
}

/** Map a Classic llama.cpp server to a v1 service, and list each setting that v1 changes or drops. */
export function mapLlamaCppService(llama: ClassicLlamaCpp): LlamaCppServiceExport | Unsupported {
  const { model, runtime } = llama.recipe.spec;
  const [file] = model.files;
  if (model.files.length !== 1 || !file) {
    return { unsupported: "This llama.cpp model has several GGUF files. v1 serves one file." };
  }
  // The smallest budget that v1 accepts for the GGUF; v1 starts the service only with this much free.
  const gpuMemoryGiB = Math.ceil(file.sizeBytes / GIB + RUNTIME_GIB);
  const machine = v1Hardware(llama, gpuMemoryGiB);
  if ("unsupported" in machine) return machine;
  const { serving, changes } = mapServing(llama);
  const { memoryBytes, writableStorageBytes, pidsLimit } = runtime.resources;
  const memoryLimitGiB = Math.ceil(memoryBytes / GIB);
  if (memoryLimitGiB * GIB !== memoryBytes) {
    const message = "v1 sets the container memory limit in whole GiB.";
    changes.push(changed("container.memoryLimitGiB", memoryBytes, memoryLimitGiB, message));
  }
  changes.push({
    field: `${SERVICE}.container`,
    kind: "omitted",
    message: "v1 has no writable-storage or process limit for a model container.",
    value: { writableStorageBytes, pidsLimit },
  });
  const gpuDevices = llama.gpuDevice === undefined ? undefined : [llama.gpuDevice];
  if (gpuDevices) {
    changes.push({
      field: `${SERVICE}.container.gpuDevices`,
      kind: "review",
      message: "Check that it names the correct GPU on the destination machine.",
      value: gpuDevices,
    });
  }
  changes.push({
    field: `${SERVICE}.memory.gpuMemoryGiB`,
    kind: "review",
    message: budgetReview(llama, gpuMemoryGiB),
    value: gpuMemoryGiB,
  });
  const service = {
    kind: "llamaCpp",
    authentication: "bearer",
    ...machine,
    container: {
      memoryLimitGiB,
      ...(gpuDevices ? { gpuDevices } : {}),
    },
    model: {
      repository: model.id,
      revision: model.revision,
      file: file.path,
      sha256: file.digest.replace(/^sha256:/u, ""),
      sizeBytes: file.sizeBytes,
    },
    serving,
    memory: { gpuMemoryGiB },
  } as const;
  return { service, changes };
}
