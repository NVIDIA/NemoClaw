// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import assert from "node:assert/strict";
import type { SpawnSyncOptions } from "node:child_process";

import type { HostLocalVllmSelectionResult } from "./serving/host-local-vllm-selection";
import type { VllmProfile } from "./vllm";

type ResolveHostLocalVllmSelection =
  (typeof import("./serving/host-local-vllm-selection"))["resolveHostLocalVllmSelection"];

const mocks = vi.hoisted(() => ({
  spawnSync: vi.fn((_file: string, _args: readonly string[], _options: SpawnSyncOptions) => ({
    status: 0,
    stdout: "default",
    stderr: "",
    pid: 1,
    output: [],
    signal: null,
  })),
  dockerCapture: vi.fn(),
  dockerForceRm: vi.fn(),
  dockerImageInspectFormat: vi.fn(),
  dockerPullWithProgressWatchdog: vi.fn(),
  dockerRunDetached: vi.fn(),
  dockerSpawn: vi.fn(),
  dockerStop: vi.fn(),
  ensureDualStationVllmApiKey: vi.fn(() => "b".repeat(64)),
  findUnwritableModelCachePath: vi.fn(),
  getGpuIndicesByName: vi.fn<(_pattern: RegExp) => number[]>(() => []),
  measureDirectorySizeBytes: vi.fn(),
  persistHostLocalVllmRuntimeReceipt: vi.fn(),
  probeDockerStorage: vi.fn(),
  probeHostStorage: vi.fn(),
  resolveHostLocalVllmSelection: vi.fn<ResolveHostLocalVllmSelection>(() => ({
    kind: "not-selected",
  })),
  runCapture: vi.fn(),
  runCurlProbe: vi.fn(),
  tryInstallManagedClusterManagedVllm: vi.fn(async () => ({
    kind: "not-selected" as const,
  })),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: mocks.spawnSync,
}));

vi.mock("../runner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runner")>()),
  runCapture: mocks.runCapture,
}));

vi.mock("../adapters/docker", () => ({
  dockerCapture: mocks.dockerCapture,
  dockerForceRm: mocks.dockerForceRm,
  dockerImageInspectFormat: mocks.dockerImageInspectFormat,
  dockerPullWithProgressWatchdog: mocks.dockerPullWithProgressWatchdog,
  dockerRunDetached: mocks.dockerRunDetached,
  dockerSpawn: mocks.dockerSpawn,
  dockerStop: mocks.dockerStop,
}));

vi.mock("../adapters/http/probe", () => ({
  runCurlProbe: mocks.runCurlProbe,
}));

vi.mock("./nim", () => ({
  getGpuIndicesByName: mocks.getGpuIndicesByName,
}));

vi.mock("./vllm-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vllm-storage")>();
  return {
    ...actual,
    findUnwritableModelCachePath: mocks.findUnwritableModelCachePath,
    measureDirectorySizeBytes: mocks.measureDirectorySizeBytes,
    probeDockerStorage: mocks.probeDockerStorage,
    probeHostStorage: mocks.probeHostStorage,
  };
});

vi.mock("./serving/vllm-managed-support", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./serving/vllm-managed-support")>();
  return {
    ...actual,
    ensureDualStationVllmApiKey: mocks.ensureDualStationVllmApiKey,
    persistHostLocalVllmRuntimeReceipt: mocks.persistHostLocalVllmRuntimeReceipt,
    resolveHostLocalVllmSelection: mocks.resolveHostLocalVllmSelection,
    tryInstallManagedClusterManagedVllm: mocks.tryInstallManagedClusterManagedVllm,
  };
});

import { detectVllmProfile, installVllm } from "./vllm";
import { formatStorageBytes } from "./vllm-storage";
import { loadManagedInferenceCatalog } from "./serving/catalog-loader";
import { resolveManagedInferenceServing } from "./serving/resolver";
import { isHostLocalInferenceServingRecipe } from "./serving/adapter-registry";
import { materializeHostLocalVllmSelection } from "./serving/host-local-vllm-selection";
import { buildVllmServeCommand } from "./vllm-models";
import {
  applyVllmInstallProbeDefaults,
  createVllmInstallSpies,
  mockSuccessfulVllmInstall,
  resetVllmInstallEnv,
  type VllmInstallSpies,
  vllmInstallTestReadiness,
  vllmContainerRow,
} from "./vllm-install.test-support";

type SelectedHostLocalVllm = Extract<HostLocalVllmSelectionResult, { kind: "selected" }>;

async function resolveActualHostLocalSelection(
  profile: VllmProfile,
  env: NodeJS.ProcessEnv = process.env,
  modelIntent = String(env.NEMOCLAW_VLLM_MODEL ?? "").trim(),
): Promise<SelectedHostLocalVllm> {
  const readinessReports = vllmInstallTestReadiness(profile, modelIntent);
  const actualSelection = await vi.importActual<
    typeof import("./serving/host-local-vllm-selection")
  >("./serving/host-local-vllm-selection");
  const selection = actualSelection.resolveHostLocalVllmSelection(profile, env, {
    automatic: true,
    readinessReports,
  });
  expect(selection.kind).toBe("selected");
  return selection as SelectedHostLocalVllm;
}

function declaredImageSize(selection: SelectedHostLocalVllm): string {
  return formatStorageBytes(BigInt(selection.profile.imageDownloadSizeBytes));
}

function declaredModelSize(selection: SelectedHostLocalVllm): string {
  return formatStorageBytes(
    BigInt(selection.profile.modelDownloadSizeBytes ?? selection.model.downloadSizeBytes),
  );
}

function vllmInstallTestReadinessAtMemory(profile: VllmProfile, availableMemoryBytes: number) {
  return vllmInstallTestReadiness(profile).map(({ nodeId, report }) => ({
    nodeId,
    report: {
      ...report,
      observations: report.observations.map((observation) =>
        observation.id === "host.gpu.memory_total_bytes" ||
        observation.id === "host.gpu.memory_per_device_bytes"
          ? { ...observation, value: availableMemoryBytes }
          : observation,
      ),
    },
  }));
}

function mockSuccessfulAuthenticatedReadiness(servedModelId: string): void {
  mocks.runCurlProbe
    .mockReturnValueOnce({
      ok: true,
      httpStatus: 200,
      curlStatus: 0,
      body: "",
      stderr: "",
      message: "",
    })
    .mockReturnValueOnce({
      ok: false,
      httpStatus: 401,
      curlStatus: 0,
      body: "",
      stderr: "",
      message: "HTTP 401",
    })
    .mockReturnValueOnce({
      ok: true,
      httpStatus: 200,
      curlStatus: 0,
      body: JSON.stringify({ data: [{ id: servedModelId }] }),
      stderr: "",
      message: "",
    });
}

describe("fixed catalog vLLM installs", () => {
  let spies: VllmInstallSpies;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runCurlProbe.mockReset();
    spies = createVllmInstallSpies();
    resetVllmInstallEnv();
    applyVllmInstallProbeDefaults(mocks);
    mocks.ensureDualStationVllmApiKey.mockReturnValue("b".repeat(64));
    mocks.getGpuIndicesByName.mockReturnValue([]);
    mocks.resolveHostLocalVllmSelection.mockReturnValue({ kind: "not-selected" });
    mocks.tryInstallManagedClusterManagedVllm.mockResolvedValue({ kind: "not-selected" });
  });

  afterEach(() => {
    spies.restore();
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it("recreates bearerless vLLM on the default daemon despite ambient remote Docker routing", async () => {
    process.env.DOCKER_CONTEXT = "remote-builder";
    process.env.DOCKER_HOST = "ssh://remote.example.test";
    process.env.DOCKER_CONFIG = "/tmp/remote-docker-config";
    process.env.DOCKER_TLS_VERIFY = "1";
    const profile = detectVllmProfile({ platform: "linux", type: "nvidia" })!;
    expect(profile.defaultModel.managedBearerAuth).toBeFalsy();
    const id = "a".repeat(64);
    const owned = () => vllmContainerRow(profile.containerName, { id, state: "exited" });
    mockSuccessfulVllmInstall(mocks, profile.containerName, [owned, owned]);

    const result = await installVllm(profile, {
      hasImage: false,
      nonInteractive: true,
      promptFn: vi.fn(),
    });

    expect(result, spies.errSpy.mock.calls.flat().join("\n")).toEqual({ ok: true });
    expect(mocks.dockerForceRm).toHaveBeenCalledWith(id, expect.any(Object));
    expect(mocks.dockerRunDetached).toHaveBeenCalledOnce();
    const options = [
      ...mocks.dockerCapture.mock.calls.map((call) => call[1]),
      ...mocks.dockerImageInspectFormat.mock.calls.map((call) => call[2]),
      ...mocks.dockerPullWithProgressWatchdog.mock.calls.map((call) => call[1]),
      ...mocks.dockerSpawn.mock.calls.map((call) => call[1]),
      ...mocks.dockerForceRm.mock.calls.map((call) => call[1]),
      ...mocks.dockerRunDetached.mock.calls.map((call) => call[1]),
    ];
    expect([...new Set(options.map((option) => option?.env?.DOCKER_CONTEXT))]).toEqual(["default"]);
    expect(
      options.flatMap((option) =>
        ["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_TLS_VERIFY"].filter(
          (name) => name in (option?.env ?? {}),
        ),
      ),
    ).toEqual([]);
    const launchOptions = mocks.dockerRunDetached.mock.calls[0]![1];
    const realDocker =
      await vi.importActual<typeof import("../adapters/docker/run")>("../adapters/docker/run");
    mocks.spawnSync.mockClear();
    realDocker.dockerRun(["context", "show"], launchOptions);
    expect(mocks.spawnSync).toHaveBeenCalledOnce();
    const childEnv = mocks.spawnSync.mock.calls[0]![2]?.env;
    expect(childEnv?.DOCKER_CONTEXT).toBe("default");
    expect(childEnv).not.toHaveProperty("DOCKER_HOST");
    expect(childEnv).not.toHaveProperty("DOCKER_CONFIG");
    expect(childEnv).not.toHaveProperty("DOCKER_TLS_VERIFY");
    const pullOptions = mocks.dockerPullWithProgressWatchdog.mock.calls[0]![1];
    pullOptions.spawnImpl(["pull", profile.image], {
      env: { DOCKER_HOST: "ssh://remote.example.test" },
    });
    expect(mocks.dockerSpawn).toHaveBeenLastCalledWith(
      ["pull", profile.image],
      expect.objectContaining({ env: launchOptions.env }),
    );
  });

  it("rejects an unsafe bridge before downloads or container replacement (#14083)", async () => {
    const profile = detectVllmProfile({ platform: "linux", type: "nvidia" })!;
    mockSuccessfulVllmInstall(mocks, profile.containerName);
    const capture = mocks.dockerCapture.getMockImplementation()!;
    mocks.dockerCapture.mockImplementation((args, ...rest) =>
      args[0] === "network" ? JSON.stringify([{ Gateway: "0.0.0.0" }]) : capture(args, ...rest),
    );

    const result = await installVllm(profile, {
      hasImage: true,
      nonInteractive: true,
      promptFn: vi.fn(),
    });

    expect(result).toEqual({ ok: false });
    expect(mocks.probeHostStorage).not.toHaveBeenCalled();
    expect(mocks.dockerPullWithProgressWatchdog).not.toHaveBeenCalled();
    expect(mocks.dockerSpawn).not.toHaveBeenCalled();
    expect(mocks.dockerForceRm).not.toHaveBeenCalled();
    expect(mocks.dockerRunDetached).not.toHaveBeenCalled();
    expect(spies.errSpy.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
      "requires one private OpenShell bridge address",
    );
  });

  it("rechecks the bridge after downloads before replacing a host-local container", async () => {
    const profile = detectVllmProfile({ platform: "linux", type: "nvidia" })!;
    mockSuccessfulVllmInstall(mocks, profile.containerName);
    const capture = mocks.dockerCapture.getMockImplementation()!;
    const bridge = vi.fn().mockReturnValueOnce("172.18.0.1").mockReturnValue("0.0.0.0");
    mocks.dockerCapture.mockImplementation((args, ...rest) =>
      args[0] === "network" ? JSON.stringify([{ Gateway: bridge() }]) : capture(args, ...rest),
    );

    const result = await installVllm(profile, {
      hasImage: true,
      nonInteractive: true,
      promptFn: vi.fn(),
    });

    expect(result).toEqual({ ok: false });
    expect(mocks.dockerSpawn).toHaveBeenCalled();
    expect(mocks.dockerForceRm).not.toHaveBeenCalled();
    expect(mocks.dockerRunDetached).not.toHaveBeenCalled();
  });

  it("reports automatic GPU memory rejection before install effects", async () => {
    const profile = detectVllmProfile({ platform: "n1x", type: "nvidia" })!;
    const availableMemoryBytes = 23_730_323_456;
    const readinessReports = vllmInstallTestReadinessAtMemory(profile, availableMemoryBytes);
    const actualSelection = await vi.importActual<
      typeof import("./serving/host-local-vllm-selection")
    >("./serving/host-local-vllm-selection");
    mocks.resolveHostLocalVllmSelection.mockImplementation((...args) =>
      actualSelection.resolveHostLocalVllmSelection(...args),
    );
    const reason = `vllm-install-test-host: GPU memory capacity ${String(availableMemoryBytes)} is below the recipe minimum 64000000000 bytes. Host: host.os.architecture=arm64, host.docker.runtime=docker. Choose another inference provider or an explicitly compatible serving profile.`;

    const result = await installVllm(profile, {
      hasImage: false,
      nonInteractive: true,
      promptFn: vi.fn(),
      readinessReports,
    });

    expect({
      result,
      errors: spies.errSpy.mock.calls,
      installEffects: {
        capture: mocks.runCapture.mock.calls.length,
        pull: mocks.dockerPullWithProgressWatchdog.mock.calls.length,
        run: mocks.dockerRunDetached.mock.calls.length,
      },
    }).toEqual({
      result: { ok: false },
      errors: expect.arrayContaining([[`  vLLM install failed: ${reason}`]]),
      installEffects: { capture: 0, pull: 0, run: 0 },
    });
  });

  it("reports the N1x memory rejection after interactive model selection", async () => {
    const profile = detectVllmProfile({ platform: "n1x", type: "nvidia" })!;
    const availableMemoryBytes = 23_730_323_456;
    const readinessReports = vllmInstallTestReadinessAtMemory(profile, availableMemoryBytes);
    const actualSelection = await vi.importActual<
      typeof import("./serving/host-local-vllm-selection")
    >("./serving/host-local-vllm-selection");
    mocks.resolveHostLocalVllmSelection.mockImplementation((...args) =>
      actualSelection.resolveHostLocalVllmSelection(...args),
    );
    const promptFn = vi.fn(async () => "1");
    const reason = `vllm-install-test-host: GPU memory capacity ${String(availableMemoryBytes)} is below the recipe minimum 64000000000 bytes.`;

    const result = await installVllm(profile, {
      hasImage: false,
      nonInteractive: false,
      promptFn,
      readinessReports,
    });

    expect({
      result,
      promptCalls: promptFn.mock.calls.length,
      errors: spies.errSpy.mock.calls,
      installEffects: {
        capture: mocks.runCapture.mock.calls.length,
        pull: mocks.dockerPullWithProgressWatchdog.mock.calls.length,
        run: mocks.dockerRunDetached.mock.calls.length,
      },
    }).toEqual({
      result: { ok: false },
      promptCalls: 1,
      errors: expect.arrayContaining([[`  vLLM install failed: ${reason}`]]),
      installEffects: { capture: 0, pull: 0, run: 0 },
    });
  });

  it.each([
    { platform: "spark", model: "muse-glimmer-30b" },
    { platform: "linux", model: "inferact/muse-glimmer-30b-nvfp4-w4a4" },
    { platform: "spark", model: "NEMOTRON-3.5-LIGHTNING-30B" },
    {
      platform: "linux",
      model: "nvidia/nvidia-nemotron-3.5-lightning-30b-a3b-nvfp4",
    },
  ] as const)(
    "installs the fixed $model catalog recipe on $platform",
    async ({ platform, model }) => {
      process.env.NEMOCLAW_VLLM_MODEL = model;
      const detectedProfile = detectVllmProfile({ platform, type: "nvidia" })!;
      const profile =
        platform === "linux"
          ? { ...detectedProfile, architecture: "x64" as const }
          : detectedProfile;
      const selection = await resolveActualHostLocalSelection(profile);
      const readinessReports = vllmInstallTestReadiness(profile);
      mocks.resolveHostLocalVllmSelection.mockReturnValue(selection);
      mockSuccessfulVllmInstall(mocks, selection.profile.containerName);
      mockSuccessfulAuthenticatedReadiness(selection.model.servedModelId ?? selection.model.id);

      const result = await installVllm(profile, {
        hasImage: true,
        nonInteractive: true,
        promptFn: vi.fn(),
        readinessReports,
        resolveManagedBridgeHost: () => "172.18.0.1",
      });

      expect(spies.errSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("does not accept NEMOCLAW_VLLM_MODEL"),
      );
      expect(result).toEqual({ ok: true });
      expect(mocks.dockerRunDetached).toHaveBeenCalledOnce();
      expect(mocks.dockerRunDetached.mock.calls[0]![0]).toEqual(
        expect.arrayContaining([...selection.model.runtime!.dockerRunArgs!]),
      );
    },
  );

  it("installs an explicitly selected fixed serving preset", async () => {
    const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
    const modelIntent = "muse-glimmer-30b";
    const selectedByModel = await resolveActualHostLocalSelection(
      profile,
      { NEMOCLAW_VLLM_MODEL: modelIntent },
      modelIntent,
    );
    process.env.NEMOCLAW_SERVING_PRESET = selectedByModel.presetId;
    const selection = await resolveActualHostLocalSelection(profile, process.env, modelIntent);
    const readinessReports = vllmInstallTestReadiness(profile, modelIntent);
    mocks.resolveHostLocalVllmSelection.mockReturnValue(selection);
    mockSuccessfulVllmInstall(mocks, selection.profile.containerName);
    mockSuccessfulAuthenticatedReadiness(selection.model.servedModelId ?? selection.model.id);

    const result = await installVllm(profile, {
      hasImage: true,
      nonInteractive: true,
      promptFn: vi.fn(),
      readinessReports,
      resolveManagedBridgeHost: () => "172.18.0.1",
    });

    expect(result).toEqual({ ok: true });
    expect(mocks.dockerRunDetached).toHaveBeenCalledOnce();
  });

  it.each([
    ["", undefined],
    ["nemotron-3.5-super-vl-120b", undefined],
    ["nemotron-3.5-super-vl-120b", "nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4"],
  ])(
    "carries the reviewed model guard for selection '%s' and checkpoint '%s'",
    async (requestedModel, checkpointModel) => {
      process.env.NEMOCLAW_VLLM_MODEL = requestedModel;
      process.env.HF_TOKEN = "hf_fixture_download_only";
      mocks.getGpuIndicesByName.mockReturnValue([0]);
      const profile = detectVllmProfile({ platform: "station", type: "nvidia" })!;
      const catalog = loadManagedInferenceCatalog();
      const presetId = "vllm.dgx-station-gb300.single.nemotron-3.5-super-vl-120b-a12b-nvfp4";
      const readinessReports = vllmInstallTestReadiness(profile, "nemotron-3.5-super-vl-120b");
      const resolved = resolveManagedInferenceServing(
        { readinessReports, topologyQualifications: [], intent: { preset: presetId } },
        catalog,
      );
      assert.ok(resolved.outcome === "selected", "Expected enabled test recipe to resolve");
      assert.ok(isHostLocalInferenceServingRecipe(resolved.recipe));
      const selected = materializeHostLocalVllmSelection(
        { ...resolved, recipe: resolved.recipe },
        profile,
      );
      mocks.resolveHostLocalVllmSelection.mockReturnValue({ kind: "selected", ...selected });
      mockSuccessfulVllmInstall(mocks, selected.profile.containerName);
      mockSuccessfulAuthenticatedReadiness(selected.model.servedModelId!);
      const result = await installVllm(profile, {
        hasImage: true,
        nonInteractive: true,
        promptFn: vi.fn(),
        modelIntent: checkpointModel,
        readinessReports,
        resolveManagedBridgeHost: () => "172.18.0.1",
      });
      expect(result, spies.errSpy.mock.calls.flat().join("\n")).toEqual({ ok: true });
      const [args, options] = mocks.dockerRunDetached.mock.calls[0]!;
      expect(args.at(-1)).toBe(buildVllmServeCommand(selected.model));
      expect(args).toContainEqual(
        expect.stringMatching(/target=\/root\/\.cache\/huggingface\/hub,readonly$/),
      );
      expect(args).toContain("34359738368b");
      expect(args).toContain("device=0");
      expect(args).not.toContainEqual(
        expect.stringMatching(/huggingface:\/root\/\.cache\/huggingface$/),
      );
      expect(args.join("\n")).not.toContain("b".repeat(64));
      expect(args.join("\n")).not.toContain("hf_fixture_download_only");
      expect(options.env.VLLM_API_KEY).toBe("b".repeat(64));
      expect(options.env).not.toHaveProperty("HF_TOKEN");
      expect(mocks.persistHostLocalVllmRuntimeReceipt).toHaveBeenCalledWith(
        expect.objectContaining({ serving: selected.profile.servingCatalog }),
      );
    },
  );

  /**
   * Resume replays NemoClaw's own checkpoint, so the preset-driven install
   * paths below run the real selection guard rather than a canned result.
   */
  async function withActualSelectionGuard(
    readinessReports?: ReturnType<typeof vllmInstallTestReadiness>,
  ): Promise<void> {
    const actualSelection = await vi.importActual<
      typeof import("./serving/host-local-vllm-selection")
    >("./serving/host-local-vllm-selection");
    mocks.resolveHostLocalVllmSelection.mockImplementation((base, env, options) =>
      actualSelection.resolveHostLocalVllmSelection(base, env, {
        ...options,
        readinessReports,
      }),
    );
  }

  it("stops before the registry installer when a selected recipe is malformed with extra arguments", async () => {
    process.env.NEMOCLAW_VLLM_EXTRA_ARGS_JSON = JSON.stringify(["--max-num-seqs", "2"]);
    const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
    const readinessReports = vllmInstallTestReadinessAtMemory(profile, 63_082_733_568);
    const resolver = await import("./serving/resolver");
    const selected = resolver.resolveManagedInferenceServing({
      readinessReports,
      topologyQualifications: [],
      intent: { provider: "vllm" },
    });
    assert(
      selected.outcome === "selected" &&
        !("topologyQualification" in selected) &&
        isHostLocalInferenceServingRecipe(selected.recipe),
    );
    const { recipe } = selected;
    vi.spyOn(resolver, "resolveManagedInferenceServing").mockReturnValue({
      ...selected,
      recipe: {
        ...recipe,
        spec: {
          ...recipe.spec,
          serve: {
            ...recipe.spec.serve,
            arguments: recipe.spec.serve.arguments.filter(({ name }) => name !== "--max-model-len"),
          },
        },
      },
    });
    await withActualSelectionGuard(readinessReports);
    const promptFn = vi.fn();
    expect(
      await installVllm(profile, {
        hasImage: true,
        nonInteractive: true,
        promptFn,
        readinessReports,
      }),
    ).toEqual({ ok: false });
    expect(spies.errSpy).toHaveBeenCalledWith(
      expect.stringContaining("host-local vLLM recipe must define one positive --max-model-len"),
    );
    expect(promptFn).not.toHaveBeenCalled();
    expect(mocks.dockerPullWithProgressWatchdog).not.toHaveBeenCalled();
    expect(mocks.dockerRunDetached).not.toHaveBeenCalled();
  });

  it.each(["automatic", "picker", "resume"] as const)(
    "installs the bounded Spark recipe through %s selection at the reported 64 GB capacity",
    async (mode) => {
      const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
      const readinessReports = vllmInstallTestReadinessAtMemory(profile, 61_614_325_760);
      await withActualSelectionGuard(readinessReports);
      mockSuccessfulVllmInstall(mocks, profile.containerName);

      const result = await installVllm(profile, {
        hasImage: true,
        nonInteractive: mode !== "picker",
        promptFn: vi.fn(async (question: string) => (question.includes("Continue") ? "y" : "1")),
        ...(mode === "resume" ? { modelIntent: "qwen3.6-35b-a3b-nvfp4" } : {}),
        readinessReports,
      });

      expect(result, spies.errSpy.mock.calls.flat().join("\n")).toEqual({ ok: true });
      expect(spies.logSpy).toHaveBeenCalledWith(
        "    Selected for your hardware: Qwen3.6 35B-A3B NVFP4 on one 64 GB DGX Spark",
      );
      expect(spies.logSpy).toHaveBeenCalledWith("    Context limit: 32768 tokens");
      expect(mocks.dockerRunDetached).toHaveBeenCalledOnce();
      const command = mocks.dockerRunDetached.mock.calls[0]![0].at(-1) as string;
      expect(command).toContain("vllm serve nvidia/Qwen3.6-35B-A3B-NVFP4");
      expect(command).toContain("--max-model-len 32768");
      expect(command).toContain("--max-num-seqs 1");
      expect(command).toContain("--max-num-batched-tokens 4096");
      expect(command).toContain("--gpu-memory-utilization 0.5");
      expect(command).toContain("--load-format safetensors");
      expect(command).toContain("--safetensors-load-strategy lazy");
      expect(command).not.toContain("--load-format fastsafetensors");
    },
  );

  it.each([
    ["automatic", ["--max-model-len", "8192"]],
    ["automatic", ["--max-num-seqs", "2", "--disable-log-requests"]],
    ["picker", ["--max-num-seqs", "2", "--disable-log-requests"]],
  ] as const)(
    "keeps the bounded Spark recipe through %s selection with %j (#14016)",
    async (mode, extraArgs) => {
      process.env.NEMOCLAW_VLLM_EXTRA_ARGS_JSON = JSON.stringify(extraArgs);
      const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
      const readinessReports = vllmInstallTestReadinessAtMemory(profile, 63_082_733_568);
      await withActualSelectionGuard(readinessReports);
      mockSuccessfulVllmInstall(mocks, profile.containerName);

      const result = await installVllm(profile, {
        hasImage: true,
        nonInteractive: mode === "automatic",
        promptFn: vi.fn(async (question: string) => (question.includes("Continue") ? "y" : "1")),
        readinessReports,
      });

      expect(result, spies.errSpy.mock.calls.flat().join("\n")).toEqual({ ok: true });
      expect(spies.logSpy).toHaveBeenCalledWith(
        "    Selected for your hardware: Qwen3.6 35B-A3B NVFP4 on one 64 GB DGX Spark",
      );
      expect(spies.logSpy).toHaveBeenCalledWith("    Recipe context limit: 32768 tokens");
      expect(spies.logSpy).toHaveBeenCalledWith(
        `    Extra serve args: ${extraArgs.length} token(s) from NEMOCLAW_VLLM_EXTRA_ARGS_JSON`,
      );
      const runArgs = mocks.dockerRunDetached.mock.calls[0]![0] as string[];
      expect(runArgs).toContain("com.nvidia.nemoclaw.managed-vllm=true");
      expect(runArgs.filter((arg) => arg.startsWith("com.nvidia.nemoclaw.serving-"))).toEqual([]);
      const command = runArgs.at(-1) as string;
      expect(command).toContain("--max-model-len 32768");
      expect(command).toContain("--gpu-memory-utilization 0.5");
      expect(command).toContain("--safetensors-load-strategy lazy");
      expect(command).not.toContain("--load-format fastsafetensors");
      expect(command).not.toContain("--trust-remote-code");
      expect(command).toContain("--max-num-seqs 1 ");
      expect(command.endsWith(" " + extraArgs.join(" "))).toBe(true);
    },
  );

  it.each([
    ...[
      "--trust-remote-code",
      "--trust_remote_code",
      "--trust-remote-code=true",
      "--trust_remote_code=true",
      "--trust-remote-c",
      "--trust_remote_c=true",
      "--t",
      "--config",
      "--config=/tmp/vllm.yaml",
      "--conf",
    ].map((argument) => ({
      raw: JSON.stringify([argument, "/tmp/vllm.yaml"]),
      message: "must not enable remote model code",
    })),
    { raw: "not JSON", message: "must be a JSON array" },
    { raw: '["--gpu-memory-utilization=2"]', message: "must be a decimal number" },
    { raw: '["--served-model-name"]', message: "must specify exactly one safe model ID" },
  ])("rejects $raw before managed dispatch or Docker work", async ({ raw, message }) => {
    process.env.NEMOCLAW_VLLM_EXTRA_ARGS_JSON = raw;
    const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
    await withActualSelectionGuard();
    const collector = vi
      .spyOn(await import("../readiness/host"), "createHostReadinessReport")
      .mockImplementation(() => {
        throw new Error("unexpected readiness collection");
      });

    const result = await installVllm(profile, {
      hasImage: true,
      nonInteractive: true,
      promptFn: vi.fn(),
    });

    expect(result).toEqual({ ok: false });
    expect(spies.errSpy).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(mocks.runCapture).not.toHaveBeenCalled();
    expect(collector).not.toHaveBeenCalled();
    expect(mocks.tryInstallManagedClusterManagedVllm).not.toHaveBeenCalled();
    expect(mocks.dockerPullWithProgressWatchdog).not.toHaveBeenCalled();
    expect(mocks.dockerRunDetached).not.toHaveBeenCalled();
  });

  it("resumes a checkpointed model under an explicitly selected serving preset", async () => {
    const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
    const modelIntent = "muse-glimmer-30b";
    const selected = await resolveActualHostLocalSelection(
      profile,
      { NEMOCLAW_VLLM_MODEL: modelIntent },
      modelIntent,
    );
    process.env.NEMOCLAW_SERVING_PRESET = selected.presetId;
    const readinessReports = vllmInstallTestReadiness(profile, modelIntent);
    await withActualSelectionGuard(readinessReports);
    const servedModelId = selected.model.servedModelId ?? selected.model.id;
    mockSuccessfulVllmInstall(mocks, selected.profile.containerName);
    mockSuccessfulAuthenticatedReadiness(servedModelId);
    const beforeInstall = vi.fn();

    const result = await installVllm(profile, {
      hasImage: true,
      nonInteractive: true,
      promptFn: vi.fn(),
      modelIntent,
      readinessReports,
      beforeInstall,
      resolveManagedBridgeHost: () => "172.18.0.1",
    });

    expect(spies.errSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("NEMOCLAW_SERVING_PRESET conflicts with NEMOCLAW_VLLM_MODEL"),
    );
    expect(result).toEqual({ ok: true });
    // The preset stays the model authority, so the install that onboarding
    // records is the one the preset selects.
    expect(beforeInstall).toHaveBeenCalledWith(servedModelId);
  });

  it("rejects a resumed model the serving preset does not select", async () => {
    const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
    const presetModel = "muse-glimmer-30b";
    const selected = await resolveActualHostLocalSelection(
      profile,
      { NEMOCLAW_VLLM_MODEL: presetModel },
      presetModel,
    );
    process.env.NEMOCLAW_SERVING_PRESET = selected.presetId;
    const readinessReports = vllmInstallTestReadiness(profile, presetModel);
    await withActualSelectionGuard(readinessReports);

    const result = await installVllm(profile, {
      hasImage: true,
      nonInteractive: true,
      promptFn: vi.fn(),
      modelIntent: "qwen3.6-35b-a3b-nvfp4",
      readinessReports,
    });

    expect(result).toEqual({ ok: false });
    expect(spies.errSpy).toHaveBeenCalledWith(
      expect.stringContaining("the resumed model 'qwen3.6-35b-a3b-nvfp4' does not match"),
    );
    expect(mocks.dockerPullWithProgressWatchdog).not.toHaveBeenCalled();
  });

  it("rejects a different model override before resuming vLLM", async () => {
    process.env.NEMOCLAW_VLLM_MODEL = "nemotron-3-ultra-550b-a55b";
    mocks.getGpuIndicesByName.mockReturnValue([0]);
    const profile = detectVllmProfile({ platform: "station", type: "nvidia" })!;

    const result = await installVllm(profile, {
      hasImage: true,
      nonInteractive: true,
      promptFn: vi.fn(),
      modelIntent: "nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4",
    });

    expect(result).toEqual({ ok: false });
    expect(spies.errSpy).toHaveBeenCalledWith(
      expect.stringContaining("the resumed model conflicts with NEMOCLAW_VLLM_MODEL"),
    );
    expect(mocks.dockerRunDetached).not.toHaveBeenCalled();
  });

  it("still rejects an operator model override against a serving preset", async () => {
    const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
    const presetModel = "muse-glimmer-30b";
    const selected = await resolveActualHostLocalSelection(
      profile,
      { NEMOCLAW_VLLM_MODEL: presetModel },
      presetModel,
    );
    process.env.NEMOCLAW_SERVING_PRESET = selected.presetId;
    process.env.NEMOCLAW_VLLM_MODEL = "qwen3.6-35b-a3b-nvfp4";
    const readinessReports = vllmInstallTestReadiness(profile, presetModel);
    await withActualSelectionGuard(readinessReports);

    const result = await installVllm(profile, {
      hasImage: true,
      nonInteractive: true,
      promptFn: vi.fn(),
      readinessReports,
    });

    expect(result).toEqual({ ok: false });
    expect(spies.errSpy).toHaveBeenCalledWith(
      expect.stringContaining("NEMOCLAW_SERVING_PRESET conflicts with NEMOCLAW_VLLM_MODEL"),
    );
    expect(mocks.dockerPullWithProgressWatchdog).not.toHaveBeenCalled();
  });

  const qwen = "qwen3.6-35b-a3b-nvfp4";
  it.each([
    { mode: "automatic", memoryBytes: 1_000_000_000, env: {}, modelIntent: undefined },
    {
      mode: "explicit",
      memoryBytes: 59_000_000_000,
      env: { NEMOCLAW_VLLM_MODEL: qwen },
      modelIntent: undefined,
    },
    { mode: "resume", memoryBytes: 59_000_000_000, env: {}, modelIntent: qwen },
  ])(
    "uses the registry for $mode selection below the Spark recipe memory floor with extra arguments",
    async ({ env, modelIntent, memoryBytes }) => {
      Object.assign(process.env, env);
      process.env.NEMOCLAW_VLLM_EXTRA_ARGS_JSON = '["--max-model-len","8192"]';
      const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
      const readinessReports = vllmInstallTestReadinessAtMemory(profile, memoryBytes);
      await withActualSelectionGuard(readinessReports);
      mockSuccessfulVllmInstall(mocks, profile.containerName);

      const result = await installVllm(profile, {
        hasImage: true,
        nonInteractive: true,
        promptFn: vi.fn(),
        modelIntent,
        readinessReports,
      });

      expect(result, spies.errSpy.mock.calls.flat().join("\n")).toEqual({ ok: true });
      expect(mocks.resolveHostLocalVllmSelection).toHaveReturnedWith({ kind: "not-selected" });
      const [runArgs] = mocks.dockerRunDetached.mock.calls[0] as [string[]];
      expect(runArgs.at(-1)).toMatch(/ --max-model-len 8192$/u);
    },
  );

  it("replays and refreshes a checkpointed model before Docker download work", async () => {
    const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
    const checkpointInstallIntent = vi.fn();
    mocks.resolveHostLocalVllmSelection.mockReturnValue({ kind: "not-selected" });
    mockSuccessfulVllmInstall(mocks, profile.containerName);

    const result = await installVllm(profile, {
      hasImage: true,
      nonInteractive: true,
      promptFn: vi.fn(),
      modelIntent: "QWEN3.6-35B-A3B-NVFP4",
      checkpointInstallIntent,
    });

    expect(result).toEqual({ ok: true });
    expect(mocks.resolveHostLocalVllmSelection).toHaveBeenCalledWith(
      profile,
      expect.objectContaining({ NEMOCLAW_VLLM_MODEL: "QWEN3.6-35B-A3B-NVFP4" }),
      expect.objectContaining({ automatic: true }),
    );
    expect(checkpointInstallIntent).toHaveBeenCalledWith("QWEN3.6-35B-A3B-NVFP4");
    expect(checkpointInstallIntent.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.dockerPullWithProgressWatchdog.mock.invocationCallOrder[0],
    );
  });

  it("declares the profile and both download sizes before the install gate (#12207)", async () => {
    const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
    const modelIntent = "nemotron-3-nano-4b";
    const selectedByModel = await resolveActualHostLocalSelection(
      profile,
      { NEMOCLAW_VLLM_MODEL: modelIntent },
      modelIntent,
    );
    process.env.NEMOCLAW_SERVING_PRESET = selectedByModel.presetId;
    const selection = await resolveActualHostLocalSelection(profile, process.env, modelIntent);
    const readinessReports = vllmInstallTestReadiness(profile, modelIntent);
    mocks.resolveHostLocalVllmSelection.mockReturnValue(selection);
    mockSuccessfulVllmInstall(mocks, selection.profile.containerName);
    mockSuccessfulAuthenticatedReadiness(selection.model.servedModelId ?? selection.model.id);
    const promptFn = vi.fn(async () => "y");

    const result = await installVllm(profile, {
      hasImage: false,
      nonInteractive: false,
      promptFn,
      readinessReports,
      resolveManagedBridgeHost: () => "172.18.0.1",
    });

    expect(result).toEqual({ ok: true });
    const declaration = spies.logSpy.mock.calls.map(([line]) => String(line));
    const gate = promptFn.mock.invocationCallOrder[0]!;
    const declaredBeforeGate = spies.logSpy.mock.invocationCallOrder
      .map((order, index) => (order < gate ? declaration[index]! : null))
      .filter((line): line is string => line !== null);
    expect(declaredBeforeGate).toContain(`    Serving profile: ${selection.presetId}`);
    expect(declaredBeforeGate).toContain(`    Recipe: ${selection.recipeId}`);
    expect(declaredBeforeGate).toContain(
      `    Image download on first run (${declaredImageSize(selection)}), cached after`,
    );
    expect(declaredBeforeGate).toContain(
      `    Model download on first run (${declaredModelSize(selection)}), cached after`,
    );
  });

  it("omits the image size line when the pinned image is already cached", async () => {
    const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
    const modelIntent = "nemotron-3-nano-4b";
    const selectedByModel = await resolveActualHostLocalSelection(
      profile,
      { NEMOCLAW_VLLM_MODEL: modelIntent },
      modelIntent,
    );
    process.env.NEMOCLAW_SERVING_PRESET = selectedByModel.presetId;
    const selection = await resolveActualHostLocalSelection(profile, process.env, modelIntent);
    mocks.resolveHostLocalVllmSelection.mockReturnValue(selection);
    mockSuccessfulVllmInstall(mocks, selection.profile.containerName);
    mockSuccessfulAuthenticatedReadiness(selection.model.servedModelId ?? selection.model.id);

    const result = await installVllm(profile, {
      hasImage: true,
      nonInteractive: true,
      promptFn: vi.fn(),
      readinessReports: vllmInstallTestReadiness(profile, modelIntent),
      resolveManagedBridgeHost: () => "172.18.0.1",
    });

    expect(result).toEqual({ ok: true });
    const declaration = spies.logSpy.mock.calls.map(([line]) => String(line));
    expect(declaration.filter((line) => line.includes("Image download on first run"))).toEqual([]);
    expect(declaration).toContain(
      `    Model download on first run (${declaredModelSize(selection)}), cached after`,
    );
  });

  it("still rejects extra serve arguments for a fixed catalog recipe", async () => {
    process.env.NEMOCLAW_VLLM_MODEL = "muse-glimmer-30b";
    process.env.NEMOCLAW_VLLM_EXTRA_ARGS_JSON = JSON.stringify(["--max-model-len", "4096"]);
    const profile = detectVllmProfile({ platform: "spark", type: "nvidia" })!;
    const readinessReports = vllmInstallTestReadiness(profile, "muse-glimmer-30b");
    await withActualSelectionGuard(readinessReports);

    const result = await installVllm(profile, {
      hasImage: true,
      nonInteractive: true,
      promptFn: vi.fn(),
      readinessReports,
    });

    expect(result).toEqual({ ok: false });
    expect(mocks.resolveHostLocalVllmSelection).toHaveReturnedWith({ kind: "not-selected" });
    expect(spies.errSpy).toHaveBeenCalledWith(
      expect.stringContaining("does not accept NEMOCLAW_VLLM_EXTRA_ARGS_JSON"),
    );
    expect(mocks.runCapture).not.toHaveBeenCalled();
    expect(mocks.dockerPullWithProgressWatchdog).not.toHaveBeenCalled();
    expect(mocks.dockerRunDetached).not.toHaveBeenCalled();
  });
});
