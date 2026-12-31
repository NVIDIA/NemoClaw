// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import os from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dockerCapture } from "../../adapters/docker/local-model-runtime";
import type { ObservedManagedVllmRuntime } from "../../domain/config/export-evidence";
import { detectNvidiaPlatform, listGpuNames, type NvidiaPlatform } from "../nim";
import { buildVllmServeCommand } from "../vllm-models";
import {
  getManagedInferenceVllmInstallPolicy,
  isHostLocalInferenceServingRecipe,
} from "./adapter-registry";
import { loadManagedInferenceCatalog, loadServingCatalog } from "./catalog-loader";
import { materializeHostLocalVllmModel } from "./host-local-vllm-selection";
import { observeManagedVllmForExport } from "./vllm-export-runtime";

vi.mock("../../adapters/docker/local-model-runtime", () => ({ dockerCapture: vi.fn() }));
vi.mock("../nim", async (original) => ({
  ...(await original<typeof import("../nim")>()),
  detectNvidiaPlatform: vi.fn(),
  listGpuNames: vi.fn(),
}));

const RTX_PRO_6000 = "NVIDIA RTX PRO 6000 Blackwell Server Edition";
const GIB = 2 ** 30;
const QWEN_STATION = "vllm.dgx-station-gb300.single.qwen3-6-27b-fp8";
const NEMOTRON_LINUX = "vllm.linux-amd64-nvidia.single.nemotron-3.5-lightning-30b-a3b-nvfp4";

/** Mock a machine that runs the container Classic starts for a catalog preset. */
function runPreset(presetId: string, gpus: readonly string[] = [], change: object = {}) {
  const preset = loadServingCatalog().presets.find(({ metadata }) => metadata.id === presetId)!;
  const { recipeRef, installPolicyRef, platform = "linux" } = preset.spec.plan;
  const recipe = loadManagedInferenceCatalog()
    .recipes.filter(isHostLocalInferenceServingRecipe)
    .find(({ metadata }) => metadata.id === recipeRef)!;
  const install = installPolicyRef
    ? getManagedInferenceVllmInstallPolicy(installPolicyRef)!
    : recipe.spec.serve.directInstall!;
  const model = materializeHostLocalVllmModel(recipe, install, platform);
  const container = {
    id: "a".repeat(64),
    startedAt: "2026-12-01T00:00:00Z",
    running: true,
    managed: "true",
    image: recipe.spec.runtime.image,
    command: ["-lc", buildVllmServeCommand(model, {})],
    ports: { "8000/tcp": [{ HostIp: "127.0.0.1", HostPort: "8000" }] },
    gpus: [{ DeviceIDs: platform === "station" ? ["0"] : null }],
    ...change,
  };
  mockDocker(["nemoclaw-vllm"], container);
  vi.mocked(detectNvidiaPlatform).mockReturnValue(platform as NvidiaPlatform);
  vi.mocked(listGpuNames).mockImplementation((device) =>
    device === undefined ? [...gpus] : gpus.slice(Number(device), Number(device) + 1),
  );
}

function mockDocker(names: readonly string[], container: object = {}) {
  vi.mocked(dockerCapture).mockImplementation(([, command]) =>
    command === "ls" ? names.join("\n") : JSON.stringify(container),
  );
}

const observed = () => observeManagedVllmForExport() as ObservedManagedVllmRuntime;

describe("managed vLLM config export", () => {
  beforeEach(() => {
    vi.stubEnv("NEMOCLAW_VLLM_EXTRA_ARGS_JSON", "");
    vi.spyOn(os, "totalmem").mockReturnValue(119 * GIB);
  });

  it("maps a DGX Station model that Classic runs without a key (#15307)", () => {
    runPreset(QWEN_STATION);
    const { service, changes } = observed();
    expect(service).toEqual({
      kind: "vllm",
      authentication: "bearer",
      hardware: { profile: "dgx-station", minGpuMemoryBytes: 48_000_000_000 },
      container: { ipc: "host", sharedMemoryGiB: 64, gpuDevices: ["0"] },
      model: {
        repository: "Qwen/Qwen3.6-27B-FP8",
        revision: "e89b16ebf1988b3d6befa7de50abc2d76f26eb09",
      },
      serving: {
        modelName: "Qwen/Qwen3.6-27B-FP8",
        port: 8000,
        contextTokens: 65_536,
        maxSequences: 2,
        batchTokens: 4096,
        startupTimeoutSeconds: 1800,
        speculativeTokens: 0,
        enforceEager: false,
        toolParser: "qwen3_coder",
        reasoningParser: "qwen3",
      },
      memory: { gpuMemoryUtilization: 0.7 },
    });
    expect(
      changes.map(({ field, before, after, value }) => [field, value ?? [before, after]]),
    ).toEqual([
      ["services.vllm.serving.contextTokens", ["262144", "65536"]],
      ["services.vllm.serving.maxSequences", ["4", "2"]],
      ["services.vllm.serving.batchTokens", ["vLLM default", "4096"]],
      [
        "services.vllm.serving",
        ["--load-format fastsafetensors", "--enable-prefix-caching", "--trust-remote-code"],
      ],
      ["services.vllm.authentication", ["none", "bearer"]],
      ["services.vllm.container.gpuDevices", ["0"]],
    ]);
  });

  it("maps a Linux AMD64 model that Classic protects with a key (#15307)", () => {
    runPreset(NEMOTRON_LINUX, [RTX_PRO_6000]);
    const { service, changes } = observed();
    expect(service).toMatchObject({
      authentication: "bearer",
      hardware: {
        profile: "rtx-pro-6000-blackwell",
        architecture: "amd64",
        minGpuMemoryBytes: 96_000_000_000,
      },
      container: { ipc: "host", sharedMemoryGiB: 32 },
      serving: {
        contextTokens: 65_536,
        maxSequences: 1,
        batchTokens: 4096,
        mambaBackend: "flashinfer",
        toolParser: "qwen3_coder",
        reasoningParser: "nemotron_v3",
      },
      memory: { gpuMemoryUtilization: 0.75 },
    });
    expect(changes.map(({ field }) => field)).not.toContain("services.vllm.authentication");
    // The container's environment holds the key, so the export must not ask Docker for it.
    expect(JSON.stringify(vi.mocked(dockerCapture).mock.calls)).not.toContain(".Config.Env");
  });

  it("maps DGX Spark memory to fixed sizes", () => {
    runPreset("vllm.dgx-spark-gb10.single.qwen3-6-27b-fp8", ["NVIDIA GB10"]);
    const { service, changes } = observed();
    expect(service.hardware).toEqual({ profile: "dgx-spark" });
    expect(service.memory).toEqual({
      gpuMemoryGiB: expect.any(Number),
      kvCacheGiB: 8,
      hostReserveGiB: 28,
    });
    expect(changes.map(({ field }) => field)).toContain("services.vllm.memory");
  });

  it("uses the model's own tool-call format, because v1 cannot set a chat template", () => {
    runPreset("vllm.dgx-station-gb300.single.nemotron-3.5-super-vl-120b-a12b-nvfp4");
    const { service, changes } = observed();
    expect(service.serving).toMatchObject({ toolParser: "qwen3_coder", batchTokens: 4096 });
    expect(changes).toContainEqual(
      expect.objectContaining({
        field: "services.vllm.serving.toolParser",
        before: "hermes",
        after: "qwen3_coder",
      }),
    );
    expect(JSON.stringify(changes)).not.toContain("--chat-template");
  });

  it.each([
    ["deepseek-v4-flash", 164],
    ["deepseek-r1-distill-llama-70b", 191],
  ])("asks for a GPU that fits the weights of %s", (model, gib) => {
    runPreset(`vllm.dgx-station-gb300.single.${model}`);
    expect(observed().service.hardware).toEqual({
      profile: "dgx-station",
      minGpuMemoryBytes: gib * GIB,
    });
  });

  it("reports a model's environment setting that v1 drops", () => {
    runPreset("vllm.dgx-spark-gb10.single.nemotron-3.5-lightning-30b-a3b-nvfp4");
    expect(observed().changes).toContainEqual(
      expect.objectContaining({
        kind: "omitted",
        value: expect.arrayContaining(["VLLM_USE_RUST_FRONTEND=0"]),
      }),
    );
  });

  it("uses the GPU that Classic pinned on a machine with different GPUs", () => {
    runPreset(NEMOTRON_LINUX, ["NVIDIA T4", RTX_PRO_6000], { gpus: [{ DeviceIDs: ["1"] }] });
    const { service } = observed();
    expect(service.hardware).toMatchObject({ profile: "rtx-pro-6000-blackwell" });
    expect(service.container.gpuDevices).toEqual(["1"]);
  });

  it("leaves out an empty GPU list", () => {
    runPreset(NEMOTRON_LINUX, [RTX_PRO_6000], { gpus: [{ DeviceIDs: [] }] });
    expect(observed().service.container).not.toHaveProperty("gpuDevices");
  });

  it.each([
    ["NVIDIA H100 80GB HBM3", "h100", "amd64"],
    ["Tesla A100-SXM4-80GB", "a100", "amd64"],
    ["NVIDIA A10G", "a10g", "amd64"],
    ["NVIDIA GeForce RTX 5090", "rtx-5090", "amd64"],
    ["NVIDIA GH200 480GB", "gh200", "arm64"],
  ])("names v1's hardware profile for %s", (gpu, profile, architecture) => {
    runPreset(`vllm.linux-${architecture}-nvidia.single.qwen3-6-27b-fp8`, [gpu, gpu]);
    const { service } = observed();
    expect(service.hardware).toMatchObject({ profile, architecture });
    // vLLM uses the first of two equal GPUs, and v1 needs its index.
    expect(service.container.gpuDevices).toEqual(["0"]);
  });

  it.each([
    ["an unlisted GPU", NEMOTRON_LINUX, ["NVIDIA RTX A6000"], {}, /no hardware profile.*A6000/u],
    ["different GPUs", NEMOTRON_LINUX, [RTX_PRO_6000, "NVIDIA T4"], {}, /different GPU models/u],
    ["a user's own server", QWEN_STATION, [], { managed: "" }, /did not start the vLLM/u],
    ["a stopped server", QWEN_STATION, [], { running: false }, /is not running/u],
    ["custom arguments", QWEN_STATION, [], { command: ["-lc", "vllm serve x"] }, /model list/u],
    ["another image", QWEN_STATION, [], { image: "vllm:latest" }, /model list/u],
    [
      "RTX Spark",
      "vllm.n1x.single.qwen3-6-35b-a3b-nvfp4",
      ["NVIDIA RTX Spark N1X"],
      {},
      /does not support this GPU yet: NVIDIA RTX Spark N1X/u,
    ],
    [
      "a model that is too large for DGX Spark",
      "vllm.dgx-spark-gb10.single.deepseek-r1-distill-llama-70b",
      ["NVIDIA GB10"],
      {},
      /does not fit the GPU memory/u,
    ],
    [
      "CPU offload",
      "vllm.dgx-station-gb300.single.nemotron-3-ultra-550b-a55b-nvfp4",
      [],
      {},
      /CPU memory/u,
    ],
  ])("stops with the reason for %s", (_label, preset, gpus, change, reason) => {
    runPreset(preset, gpus, change);
    expect(observeManagedVllmForExport()).toEqual({ unsupported: expect.stringMatching(reason) });
  });

  it("stops on a 64 GB DGX Spark, because v1 needs a larger one", () => {
    runPreset("vllm.dgx-spark-gb10.single-64gb.qwen3-6-35b-a3b-nvfp4", ["NVIDIA GB10"]);
    vi.mocked(os.totalmem).mockReturnValue(61.5 * GIB);
    expect(observeManagedVllmForExport()).toEqual({
      unsupported: "v1 needs a DGX Spark with at least 118 GiB of memory. This one has 61 GiB.",
    });
  });

  it.each([
    ["there is no vLLM container", [""], undefined, /did not start the vLLM/u],
    [
      "the model runs on two machines",
      ["nemoclaw-vllm-cluster-rank-0"],
      undefined,
      /two machines/u,
    ],
    ["the sandbox uses local NIM", [""], "nemoclaw-nim-alpha", /local NIM/u],
  ])("stops with the reason when %s", (_label, names, nimContainer, reason) => {
    mockDocker(names);
    expect(observeManagedVllmForExport(nimContainer)).toEqual({
      unsupported: expect.stringMatching(reason),
    });
  });

  it("does not take a Docker failure for a missing container", () => {
    vi.mocked(dockerCapture).mockImplementation(() => {
      throw new Error("Cannot connect to the Docker daemon");
    });
    expect(() => observeManagedVllmForExport()).toThrow("Docker daemon");
  });
});
