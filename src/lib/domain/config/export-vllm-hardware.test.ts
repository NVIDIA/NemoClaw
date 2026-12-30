// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { type V1VllmHardware, v1VllmHardware } from "./export-vllm-hardware";

const GIB = 2 ** 30;
const superVl = 75_063_319_581;
const lightning = 21_561_882_284;
const muse = 25_447_097_878;

type Input = Parameters<typeof v1VllmHardware>[0];
const convert = (
  hardware: Partial<Input["hardware"]>,
  modelBytes: number,
  gpuMemoryUtilization: number,
) =>
  v1VllmHardware({
    hardware: { platform: "linux", architecture: "amd64", ...hardware },
    modelBytes,
    settings: {
      contextTokens: 49_152,
      startupTimeoutSeconds: 3600,
      speculativeTokens: 0,
      enforceEager: false,
      gpuMemoryUtilization,
    },
  });
const station = { platform: "station", architecture: "arm64" } as const;
const spark = { platform: "spark", architecture: "arm64" } as const;

/** v1 v0.1.2 `validate_weights`: weights, KV cache, and 2 GiB must fit the declared budget. */
function fitsV1Budget(modelBytes: number, result: ReturnType<typeof v1VllmHardware>) {
  const { hardware, memory } = result as V1VllmHardware;
  const [budget, kvCacheGiB] =
    "gpuMemoryGiB" in memory
      ? [memory.gpuMemoryGiB * GIB, memory.kvCacheGiB]
      : [
          "minGpuMemoryBytes" in hardware
            ? Math.floor(hardware.minGpuMemoryBytes * memory.gpuMemoryUtilization)
            : 16 * GIB,
          0,
        ];
  return modelBytes + (kvCacheGiB + 2) * GIB <= budget;
}

describe("v1 vLLM hardware and memory", () => {
  it("keeps the Classic percentage on DGX Station and adds the minimum GPU size v1 needs", () => {
    const result = convert(station, superVl, 0.85);
    expect(result).toEqual({
      hardware: { profile: "dgx-station", minGpuMemoryBytes: 85 * GIB },
      memory: { gpuMemoryUtilization: 0.85 },
    });
    expect(fitsV1Budget(superVl, result)).toBe(true);
  });

  it.each([
    { model: "Super VL", modelBytes: superVl, utilization: 0.7, gpuMemoryGiB: 82 },
    { model: "Lightning", modelBytes: lightning, utilization: 0.65, gpuMemoryGiB: 76 },
    { model: "Muse Glimmer", modelBytes: muse, utilization: 0.75, gpuMemoryGiB: 88 },
  ])(
    "writes a fixed budget for $model on DGX Spark",
    ({ modelBytes, utilization, gpuMemoryGiB }) => {
      const result = convert(spark, modelBytes, utilization);
      expect(result).toEqual({
        hardware: { profile: "dgx-spark" },
        memory: { gpuMemoryGiB, kvCacheGiB: 8, hostReserveGiB: 28 },
      });
      expect(fitsV1Budget(modelBytes, result)).toBe(true);
    },
  );

  it("leaves the host reserve free when Classic used most of DGX Spark memory", () => {
    expect(convert(spark, lightning, 0.95)).toMatchObject({
      memory: { gpuMemoryGiB: 90, hostReserveGiB: 28 },
    });
  });

  it("refuses a model that does not fit the DGX Spark budget", () => {
    expect(convert(spark, 131 * GIB, 0.7)).toEqual({
      unsupported: "This vLLM model does not fit the GPU memory that v1 allows on DGX Spark.",
    });
  });

  it.each([
    ["NVIDIA RTX PRO 6000 Blackwell Server Edition", "rtx-pro-6000-blackwell"],
    ["NVIDIA H100 80GB HBM3", "h100"],
    ["NVIDIA H200 NVL", "h200"],
    ["NVIDIA A100-SXM4-80GB", "a100"],
    ["NVIDIA A10G", "a10g"],
    ["NVIDIA L40S", "l40s"],
    ["Tesla T4", "t4"],
    ["NVIDIA RTX 6000 Ada Generation", "rtx-6000-ada"],
    ["NVIDIA GeForce RTX 5090", "rtx-5090"],
  ])("names the v1 profile for %s", (gpuName, profile) => {
    const result = convert({ gpuName, minGpuMemoryBytes: 96_000_000_000 }, lightning, 0.75);
    expect(result).toEqual({
      hardware: { profile, architecture: "amd64", minGpuMemoryBytes: 96_000_000_000 },
      memory: { gpuMemoryUtilization: 0.75 },
    });
    expect(fitsV1Budget(lightning, result)).toBe(true);
  });

  it("keeps the architecture of a listed GPU on ARM64", () => {
    expect(
      convert({ architecture: "arm64", gpuName: "NVIDIA GH200 480GB" }, lightning, 0.75),
    ).toMatchObject({ hardware: { profile: "gh200", architecture: "arm64" } });
  });

  it.each(["NVIDIA B200", "NVIDIA A1000", "NVIDIA RTX PRO 5000 Blackwell", undefined])(
    "refuses the unlisted GPU %s",
    (gpuName) => {
      expect(convert({ gpuName }, lightning, 0.75)).toEqual({
        unsupported: `v1 has no hardware profile for this GPU: ${gpuName ?? "unknown"}.`,
      });
    },
  );
});
