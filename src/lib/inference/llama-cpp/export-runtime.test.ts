// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import os from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dockerCapture } from "../../adapters/docker/local-model-runtime";
import type { ObservedManagedLlamaCppRuntime } from "../../domain/config/export-evidence";
import { detectNvidiaPlatform, listGpuNames, type NvidiaPlatform } from "../nim";
import { isLlamaCppServingRecipe } from "../serving/adapter-registry";
import { loadManagedInferenceCatalog, loadServingCatalog } from "../serving/catalog-loader";
import { observeManagedLlamaCppForExport } from "./export-runtime";
import { buildLlamaCppHostLocalServerArgv } from "./host-local-runtime";
import {
  MANAGED_LLAMA_CPP_CONTAINER_NAME,
  managedLlamaCppLaunchContract,
} from "./managed-installer";

vi.mock("../../adapters/docker/local-model-runtime", () => ({ dockerCapture: vi.fn() }));
vi.mock("../nim", async (original) => ({
  ...(await original<typeof import("../nim")>()),
  detectNvidiaPlatform: vi.fn(),
  listGpuNames: vi.fn(),
}));

const RTX_PRO_6000 = "NVIDIA RTX PRO 6000 Blackwell Server Edition";
const GIB = 2 ** 30;
const NEMOTRON_LINUX = "llama-cpp.linux-amd64-nvidia.single.nemotron-3-nano-30b-a3b";
const NEMOTRON_SPARK = "llama-cpp.dgx-spark-gb10.single.nemotron-3-nano-30b-a3b";
const MUSE_SPARK = "llama-cpp.dgx-spark-gb10.single.muse-glimmer-30b";
const QWEN_N1X = "llama-cpp.n1x-wsl-arm64.single.qwen3-6-35b-a3b";
const QWEN_STATION = "llama-cpp.station-gb300-wsl-arm64.single.qwen3-6-35b-a3b";

function recipeOf(presetId: string) {
  const preset = loadServingCatalog().presets.find(({ metadata }) => metadata.id === presetId)!;
  return loadManagedInferenceCatalog()
    .recipes.filter(isLlamaCppServingRecipe)
    .find(({ metadata }) => metadata.id === preset.spec.plan.recipeRef)!;
}

/** Mock a machine that runs the container Classic starts for a catalog preset. */
function runPreset(
  presetId: string,
  machine: { platform?: NvidiaPlatform; gpus?: readonly string[] } = {},
  change: object = {},
) {
  const recipe = recipeOf(presetId);
  const container = {
    id: "a".repeat(64),
    startedAt: "2026-12-01T00:00:00Z",
    running: true,
    managed: "true",
    image: recipe.spec.runtime.image,
    command: buildLlamaCppHostLocalServerArgv(managedLlamaCppLaunchContract(recipe)),
    gpus: [{ DeviceIDs: null }],
    ...change,
  };
  mockDocker([MANAGED_LLAMA_CPP_CONTAINER_NAME], container);
  vi.mocked(detectNvidiaPlatform).mockReturnValue(machine.platform ?? "linux");
  const gpus = machine.gpus ?? [RTX_PRO_6000];
  // nvidia-smi --id=<index> names one GPU; without it, every GPU.
  vi.mocked(listGpuNames).mockImplementation((device) =>
    device === undefined ? [...gpus] : gpus.slice(Number(device), Number(device) + 1),
  );
}

/** Docker lists the running containers and inspects one, as the real CLI answers. */
function mockDocker(names: readonly string[], container: object = {}) {
  vi.mocked(dockerCapture).mockImplementation(([, command]) =>
    command === "ls" ? names.join("\n") : JSON.stringify(container),
  );
}

const observed = () => observeManagedLlamaCppForExport() as ObservedManagedLlamaCppRuntime;
const fields = (changes: ObservedManagedLlamaCppRuntime["changes"]) =>
  changes.map(({ field, before, after, value }) => [field, value ?? [before, after]]);
const raise = (error: Error): never => {
  throw error;
};

describe("managed llama.cpp config export (#15307)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A 128 GB DGX Spark reports about 119 GiB of memory to the operating system.
    vi.spyOn(os, "totalmem").mockReturnValue(119 * GIB);
  });

  it("maps the Linux AMD64 Nemotron model to a llamaCpp service on v1's GPU profile", () => {
    runPreset(NEMOTRON_LINUX);
    const { service, changes, containerId } = observed();
    expect(containerId).toBe("a".repeat(64));
    expect(service).toEqual({
      kind: "llamaCpp",
      authentication: "bearer",
      hardware: {
        profile: "rtx-pro-6000-blackwell",
        architecture: process.arch === "arm64" ? "arm64" : "amd64",
        minGpuMemoryBytes: 24 * 2 ** 30,
      },
      container: { memoryLimitGiB: 48 },
      model: {
        repository: "unsloth/Nemotron-3-Nano-30B-A3B-GGUF",
        revision: "9ad8b366c308f931b2a96b9306f0b41aef9cd405",
        file: "Nemotron-3-Nano-30B-A3B-UD-Q4_K_XL.gguf",
        sha256: "627f5b04aedc97f967332f331bd75b7a4ed2f33ca83e6ee74b44235cc1887890",
        sizeBytes: 22_833_947_424,
      },
      serving: {
        modelName: "nvidia-nemotron-3-nano-30b-a3b",
        port: 8081,
        contextTokens: 131_072,
        batchTokens: 2048,
        microBatchTokens: 512,
        startupTimeoutSeconds: 1800,
      },
      memory: { gpuMemoryGiB: 24 },
    });
    expect(fields(changes)).toEqual([
      ["services.llama-cpp.serving.contextTokens", ["262144", "131072"]],
      ["services.llama-cpp.container", { writableStorageBytes: 42_949_672_960, pidsLimit: 256 }],
      ["services.llama-cpp.memory.gpuMemoryGiB", 24],
    ]);
    // The API key reaches the container through a file; the export never asks Docker for secrets.
    expect(JSON.stringify(vi.mocked(dockerCapture).mock.calls)).not.toContain(".Config.Env");
  });

  it("selects GPU 0, which Classic's runtime uses, on a host with several GPUs", () => {
    runPreset(NEMOTRON_LINUX, { gpus: ["NVIDIA L40S", "NVIDIA L40S"] });
    const { service, changes } = observed();
    expect(service.hardware).toMatchObject({ profile: "l40s" });
    expect(service.container).toEqual({ memoryLimitGiB: 48, gpuDevices: ["0"] });
    expect(fields(changes)).toContainEqual(["services.llama-cpp.container.gpuDevices", ["0"]]);
  });

  it("uses GPU 0, which Classic's runtime uses, on a host with different GPUs", () => {
    runPreset(NEMOTRON_LINUX, { gpus: [RTX_PRO_6000, "NVIDIA L4"] });
    const { service } = observed();
    expect(service.hardware).toMatchObject({ profile: "rtx-pro-6000-blackwell" });
    expect(service.container.gpuDevices).toEqual(["0"]);
  });

  it("uses the GPU that Classic pinned", () => {
    runPreset(
      NEMOTRON_LINUX,
      { gpus: ["NVIDIA L4", RTX_PRO_6000] },
      { gpus: [{ DeviceIDs: ["1"] }] },
    );
    const { service } = observed();
    expect(service.hardware).toMatchObject({ profile: "rtx-pro-6000-blackwell" });
    expect(service.container.gpuDevices).toEqual(["1"]);
  });

  it("stops on a DGX Spark with less memory than v1's profile needs", () => {
    runPreset(NEMOTRON_SPARK, { platform: "spark", gpus: ["NVIDIA GB10"] });
    vi.mocked(os.totalmem).mockReturnValue(61.5 * GIB);
    expect(observeManagedLlamaCppForExport()).toEqual({
      unsupported: "v1 needs a DGX Spark with at least 118 GiB of memory. This one has 61 GiB.",
    });
  });

  it("does not take a Docker failure for a missing container", () => {
    // As the real command runner does: an ignored failure reads as empty output.
    const failure = new Error("Cannot connect to the Docker daemon");
    vi.mocked(dockerCapture).mockImplementation((_args, options) =>
      options?.ignoreError ? "" : raise(failure),
    );
    expect(() => observeManagedLlamaCppForExport()).toThrow("Docker daemon");
  });

  it.each([
    [NEMOTRON_SPARK, undefined],
    [MUSE_SPARK, "low"],
  ])("maps %s on DGX Spark to v1's unified-memory profile", (presetId, reasoningStrength) => {
    runPreset(presetId, { platform: "spark", gpus: ["NVIDIA GB10"] });
    const { service } = observed();
    expect(service.hardware).toEqual({ profile: "dgx-spark" });
    expect(service.serving.reasoningStrength).toBe(reasoningStrength);
    expect(service.memory.gpuMemoryGiB).toBe(Math.ceil(service.model.sizeBytes / 2 ** 30 + 2));
  });

  it.each([
    ["N1X", QWEN_N1X, { platform: "n1x" }, {}, /WSL/u],
    ["DGX Station on WSL", QWEN_STATION, { platform: "station" }, {}, /WSL/u],
    [
      "an unlisted GPU",
      NEMOTRON_LINUX,
      { gpus: ["NVIDIA RTX A6000"] },
      {},
      /no hardware profile.*A6000/u,
    ],
    ["a user's own server", NEMOTRON_LINUX, {}, { managed: "" }, /did not start the llama\.cpp/u],
    ["a stopped server", NEMOTRON_LINUX, {}, { running: false }, /is not running/u],
    [
      "custom arguments",
      NEMOTRON_LINUX,
      {},
      { command: ["--model", "/models/x.gguf"] },
      /model list/u,
    ],
    ["another image", NEMOTRON_LINUX, {}, { image: "llama-server:latest" }, /model list/u],
  ] as const)("stops with the reason for %s", (_label, presetId, machine, change, reason) => {
    runPreset(presetId, machine, change);
    expect(observeManagedLlamaCppForExport()).toEqual({
      unsupported: expect.stringMatching(reason),
    });
  });

  it("stops with the reason when there is no llama.cpp container", () => {
    mockDocker([""]);
    expect(observeManagedLlamaCppForExport()).toEqual({
      unsupported: expect.stringMatching(/did not start the llama\.cpp/u),
    });
  });

  it("maps every catalog preset on its own machine, or stops with a reason", () => {
    const machines: Record<string, Parameters<typeof runPreset>[1]> = {
      [NEMOTRON_LINUX]: {},
      [NEMOTRON_SPARK]: { platform: "spark", gpus: ["NVIDIA GB10"] },
      [MUSE_SPARK]: { platform: "spark", gpus: ["NVIDIA GB10"] },
      [QWEN_N1X]: { platform: "n1x" },
      [QWEN_STATION]: { platform: "station" },
    };
    const presets = loadServingCatalog()
      .presets.filter(({ spec }) => spec.plan.backend === "install-llama-cpp")
      .map(({ metadata }) => metadata.id)
      .sort();
    expect(presets).toEqual(Object.keys(machines).sort());
    const outcome = Object.fromEntries(
      presets.map((id) => {
        runPreset(id, machines[id]);
        return [id, "unsupported" in observeManagedLlamaCppForExport() ? "stops" : "maps"];
      }),
    );
    expect(outcome).toEqual({
      [NEMOTRON_LINUX]: "maps",
      [NEMOTRON_SPARK]: "maps",
      [MUSE_SPARK]: "maps",
      [QWEN_N1X]: "stops",
      [QWEN_STATION]: "stops",
    });
  });
});
