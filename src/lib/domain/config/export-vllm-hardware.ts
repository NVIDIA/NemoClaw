// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  V1_GPU_PROFILES,
  V1_VLLM_MEMORY,
  type V1Alpha1VllmService,
  type V1GpuProfile,
} from "../../config/v1alpha1-export";
import type { ManagedVllmExportServing } from "./export-evidence";

const GIB = 2 ** 30;

export type V1VllmHardware = Pick<V1Alpha1VllmService, "hardware" | "memory">;

/** Match a GPU name as v1 does: the profile's product name, then nothing, a space, or a hyphen. */
function v1GpuProfile(gpuName = ""): V1GpuProfile | undefined {
  const product = gpuName.replace(/^(?:NVIDIA|Tesla) /u, "");
  return (Object.keys(V1_GPU_PROFILES) as V1GpuProfile[]).find((profile) => {
    const family = V1_GPU_PROFILES[profile];
    return (
      product === family || product.startsWith(`${family} `) || product.startsWith(`${family}-`)
    );
  });
}

function sparkHardware(
  modelBytes: number,
  gpuMemoryUtilization: number,
): V1VllmHardware | undefined {
  const { kvCacheGiB, runtimeGiB, spark } = V1_VLLM_MEMORY;
  const gpuMemoryGiB = Math.min(
    Math.floor(spark.hostMemoryGiB * gpuMemoryUtilization),
    spark.hostMemoryGiB - spark.hostReserveGiB,
  );
  if (modelBytes + (kvCacheGiB + runtimeGiB) * GIB > gpuMemoryGiB * GIB) return undefined;
  return {
    hardware: { profile: "dgx-spark" },
    memory: { gpuMemoryGiB, kvCacheGiB, hostReserveGiB: spark.hostReserveGiB },
  };
}

/**
 * The v1 hardware profile and GPU memory settings for a verified Classic deployment.
 *
 * v1 assumes a 16 GiB budget when `memory` is absent, and refuses to start a model whose weights
 * do not fit the budget. `plan` does not check this, so every export must state a budget.
 */
export function v1VllmHardware(
  serving: Pick<ManagedVllmExportServing, "hardware" | "modelBytes" | "settings">,
): V1VllmHardware | { readonly unsupported: string } {
  const { hardware, modelBytes } = serving;
  const { gpuMemoryUtilization } = serving.settings;
  if (hardware.platform === "spark") {
    return (
      sparkHardware(modelBytes, gpuMemoryUtilization) ?? {
        unsupported: "This vLLM model does not fit the GPU memory that v1 allows on DGX Spark.",
      }
    );
  }
  // v1 accepts a percentage only beside a minimum GPU size, and checks the weights against
  // that percentage of the minimum.
  const needed = (modelBytes + V1_VLLM_MEMORY.runtimeGiB * GIB) / gpuMemoryUtilization;
  const minGpuMemoryBytes = Math.max(
    hardware.minGpuMemoryBytes ?? 0,
    Math.ceil(needed / GIB) * GIB,
  );
  const memory = { gpuMemoryUtilization };
  if (hardware.platform === "station") {
    return { hardware: { profile: "dgx-station", minGpuMemoryBytes }, memory };
  }
  const profile = v1GpuProfile(hardware.gpuName);
  if (!profile) {
    return {
      unsupported: `v1 has no hardware profile for this GPU: ${hardware.gpuName ?? "unknown"}.`,
    };
  }
  return {
    hardware: { profile, architecture: hardware.architecture, minGpuMemoryBytes },
    memory,
  };
}
