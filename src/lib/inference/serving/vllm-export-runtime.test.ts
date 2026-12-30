// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXPORTED_VLLM_PROFILE_ID } from "../../config/model";
import { servingCatalogDigest } from "./catalog";
import { managedInferenceDigest } from "./catalog-integrity";
import { loadManagedInferenceCatalog, loadServingCatalog } from "./catalog-loader";
import { servingProfileProvenance } from "./profile-provenance";
import { hostLocalVllmPreset } from "../../../../test/helpers/host-local-vllm-command";
import { runtimeAuthFingerprint } from "./runtime-auth-fingerprint";
import {
  HOST_LOCAL_VLLM_AUTH_LABEL,
  HOST_LOCAL_VLLM_CATALOG_LABEL,
  HOST_LOCAL_VLLM_MANAGED_LABEL,
  HOST_LOCAL_VLLM_PRESET_DIGEST_LABEL,
  HOST_LOCAL_VLLM_PRESET_LABEL,
  HOST_LOCAL_VLLM_RECIPE_DIGEST_LABEL,
  HOST_LOCAL_VLLM_RECIPE_LABEL,
  persistHostLocalVllmRuntimeReceipt,
} from "./vllm-host-local-lifecycle";
import { observeManagedVllmForExport, type VllmExportRuntimeOptions } from "./vllm-export-runtime";

const temporaryDirectories: string[] = [];
const key = "e".repeat(64);
const containerId = "a".repeat(64);
const imageId = `sha256:${"b".repeat(64)}`;
const stationPreset = "vllm.dgx-station-gb300.single.nemotron-3.5-super-vl-120b-a12b-nvfp4";
const rtxPro6000 = "NVIDIA RTX PRO 6000 Blackwell Server Edition";
const musePreset = "vllm.linux-amd64-nvidia.single.muse-glimmer-30b-nvfp4-w4a4";
const stationQwen = "vllm.dgx-station-gb300.single.qwen3-6-27b-fp8";
const sparkQwen = "vllm.dgx-spark-gb10.single.qwen3-6-27b-fp8";
const nanoPreset = "vllm.linux-amd64-nvidia.single.nemotron-3-nano-4b-fp8";

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function earlierBuildCatalog() {
  const { catalogDigest: _catalogDigest, ...payload } = loadServingCatalog();
  const previous = { ...payload, sourceRevision: "f".repeat(40) };
  return { ...previous, catalogDigest: servingCatalogDigest(previous) };
}

function fixture(
  presetId: string = EXPORTED_VLLM_PROFILE_ID,
  architecture = "amd64",
  catalog = loadServingCatalog(),
) {
  const provenance = servingProfileProvenance(catalog, presetId);
  const runtimeRecipe = loadManagedInferenceCatalog().recipes.find(
    ({ metadata }) => metadata.id === provenance.recipe.id,
  )!;
  const runtimeRecipeDigest = managedInferenceDigest(runtimeRecipe);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-vllm-export-"));
  temporaryDirectories.push(directory);
  const fingerprint = runtimeAuthFingerprint(key);
  persistHostLocalVllmRuntimeReceipt(
    {
      containerId,
      authFingerprint: fingerprint,
      serving: {
        catalogDigest: provenance.catalogDigest,
        presetId: provenance.preset.id,
        presetDigest: provenance.preset.digest,
        recipeId: provenance.recipe.id,
        recipeDigest: runtimeRecipeDigest,
      },
    },
    directory,
  );
  const image = {
    Id: imageId,
    Os: "linux",
    Architecture: architecture,
    Environment: ["PATH=/usr/bin"],
  };
  const network = {
    Id: "c".repeat(64),
    Name: "openshell-docker",
    Driver: "bridge",
    Config: [{ Gateway: "172.18.0.1", Subnet: "172.18.0.0/16" }],
  };
  const container = {
    Id: containerId,
    Name: "/nemoclaw-vllm",
    Image: imageId,
    StartedAt: "2026-09-10T10:00:00Z",
    Matches: true,
    State: { Running: true },
    Config: {
      Env: [`VLLM_API_KEY=${key}`],
      Labels: {
        [HOST_LOCAL_VLLM_AUTH_LABEL]: fingerprint,
        [HOST_LOCAL_VLLM_MANAGED_LABEL]: "true",
        [HOST_LOCAL_VLLM_CATALOG_LABEL]: provenance.catalogDigest,
        [HOST_LOCAL_VLLM_PRESET_LABEL]: provenance.preset.id,
        [HOST_LOCAL_VLLM_PRESET_DIGEST_LABEL]: provenance.preset.digest,
        [HOST_LOCAL_VLLM_RECIPE_LABEL]: provenance.recipe.id,
        [HOST_LOCAL_VLLM_RECIPE_DIGEST_LABEL]: runtimeRecipeDigest,
      },
    },
    NetworkSettings: {
      Ports: {
        "8000/tcp": [
          { HostIp: "127.0.0.1", HostPort: "18000" },
          { HostIp: "172.18.0.1", HostPort: "18000" },
        ],
      },
    },
  };
  const capture = vi.fn<NonNullable<VllmExportRuntimeOptions["capture"]>>((args) => {
    return JSON.stringify(
      { image, network, container }[args[0] as "image" | "network" | "container"],
    );
  });
  const loadApiKey = vi.fn(() => key);
  const options = {
    capture,
    platform: "linux",
    architecture: architecture === "amd64" ? "x64" : "arm64",
    gpus: () => [{ index: 0, name: presetId.includes("gb300") ? "NVIDIA GB300" : rtxPro6000 }],
    nvidiaPlatform: vi.fn<NonNullable<VllmExportRuntimeOptions["nvidiaPlatform"]>>(() => "linux"),
    ownership: vi.fn<NonNullable<VllmExportRuntimeOptions["ownership"]>>(() => ({
      kind: "unknown",
    })),
    authentication: { stateDir: directory, loadApiKey },
  };
  return { provenance, directory, image, network, container, capture, loadApiKey, options };
}

/** Classic starts a model without a key with the ownership label only, and writes no receipt. */
function keylessFixture(...args: Parameters<typeof fixture>) {
  const f = fixture(...args);
  fs.unlinkSync(path.join(f.directory, "host-local-vllm-runtime.json"));
  f.container.Config.Env = [];
  const labels: Record<string, string> = f.container.Config.Labels;
  for (const label of Object.keys(labels)) {
    labels[label] = label === HOST_LOCAL_VLLM_MANAGED_LABEL ? "true" : "";
  }
  return f;
}

describe("managed vLLM export observation", () => {
  it("binds one running runtime without retained provenance to the current catalog", () => {
    const f = fixture();
    f.capture.mockReturnValueOnce(JSON.stringify(f.provenance.preset.id));
    const result = observeManagedVllmForExport(undefined, f.options);
    expect(result).toMatchObject({
      containerId,
      imageId,
      networkId: f.network.Id,
      startedAt: f.container.StartedAt,
      serving: {
        profile: { id: EXPORTED_VLLM_PROFILE_ID },
        recipe: {
          id: f.provenance.recipe.id,
          digest: f.provenance.recipe.digest,
        },
        model: f.provenance.model,
        hostPort: 18000,
      },
    });
    expect(f.loadApiKey).toHaveBeenCalledOnce();
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(key);
    expect(serialized).not.toContain(runtimeAuthFingerprint(key));
    expect(serialized).not.toContain("VLLM_API_KEY");
    expect(serialized).not.toContain(f.directory);
    expect(f.capture.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([
      ["container", "inspect"],
      ["image", "inspect"],
      ["network", "inspect"],
      ["container", "inspect"],
    ]);
    expect(f.capture.mock.calls.map(([args]) => args[2])).toEqual([
      "--format",
      "--format",
      "--format",
      "--format",
    ]);
    expect(JSON.stringify(f.capture.mock.calls.map(([args]) => args))).not.toContain(key);
    const boundedCapture = expect.objectContaining({
      env: expect.objectContaining({ DOCKER_CONTEXT: "default" }),
      timeout: 5000,
      maxBuffer: 65536,
    });
    expect(f.capture.mock.calls.map(([, options]) => options)).toEqual([
      boundedCapture,
      boundedCapture,
      boundedCapture,
      boundedCapture,
    ]);
  });

  it.each([
    { preset: stationPreset, arch: "arm64", contextTokens: 49152, toolParser: "hermes" },
    { preset: musePreset, arch: "amd64", contextTokens: 32768, toolParser: "muse_glimmer" },
  ])(
    "reads the verified catalog settings for $preset",
    ({ preset, arch, contextTokens, toolParser }) => {
      const f = fixture(preset, arch);
      f.capture.mockReturnValueOnce(JSON.stringify(preset));
      expect(observeManagedVllmForExport(undefined, f.options).serving).toMatchObject({
        profile: { id: preset },
        model: f.provenance.model,
        settings: { contextTokens, toolParser },
      });
    },
  );

  it("keeps the Station launcher bound to the host's one GB300 device", () => {
    const f = fixture(stationPreset, "arm64");
    const result = observeManagedVllmForExport(f.provenance, f.options);
    expect(result.serving.container.gpuDevices).toEqual(["0"]);
    const format = f.capture.mock.calls.find(([args]) => args[0] === "container")?.[0][3];
    expect(format).toContain(
      '(eq (json (index .HostConfig.DeviceRequests 0).DeviceIDs) "[\\"0\\"]")',
    );
    expect(() =>
      observeManagedVllmForExport(f.provenance, {
        ...f.options,
        gpus: () => [0, 1].map((index) => ({ index, name: "NVIDIA GB300" })),
      }),
    ).toThrow("could not be verified");
  });

  it.each([
    { count: 1, container: {} },
    { count: 2, container: { gpuDevices: ["0"] } },
  ])("selects the first of $count identical AMD64 GPUs", ({ count, container }) => {
    const f = fixture();
    const gpus = () => Array.from({ length: count }, (_, index) => ({ index, name: rtxPro6000 }));
    const { serving } = observeManagedVllmForExport(f.provenance, { ...f.options, gpus });
    expect(serving.hardware).toEqual({
      platform: "linux",
      architecture: "amd64",
      gpuName: rtxPro6000,
      minGpuMemoryBytes: 96_000_000_000,
    });
    expect(serving.container).toEqual({ ipc: "host", sharedMemoryGiB: 32, ...container });
    // Classic passes every GPU to this container, so the launch check still expects all of them.
    const format = f.capture.mock.calls.find(([args]) => args[0] === "container")?.[0][3];
    expect(format).toContain('(eq (json (index .HostConfig.DeviceRequests 0).Count) "-1")');
  });

  it("refuses a host with different GPU models", () => {
    const f = fixture();
    const gpus = () => [
      { index: 0, name: rtxPro6000 },
      { index: 1, name: "NVIDIA T400 4GB" },
    ];
    expect(() => observeManagedVllmForExport(f.provenance, { ...f.options, gpus })).toThrow(
      /different GPU models/u,
    );
  });

  it.each([
    { label: "a two-machine model", kind: "dual-managed", message: /two machines/u },
    { label: "a user-started container", kind: "foreign", message: /does not manage/u },
    { label: "custom settings", kind: "managed", preset: "", message: /custom or older settings/u },
    {
      label: "an unexplained mismatch",
      kind: "managed",
      preset: EXPORTED_VLLM_PROFILE_ID,
      message: /could not be verified/u,
    },
    {
      label: "an unreadable container",
      kind: "managed",
      preset: { secret: "private-value" },
      message: /could not be verified/u,
    },
  ] as const)("explains the refusal of $label", ({ kind, message, ...row }) => {
    const f = fixture();
    f.container.Matches = false;
    f.options.ownership.mockReturnValue({ kind, containerId, running: true });
    f.capture.mockImplementation((args) => {
      const inspected = { image: f.image, network: f.network, container: f.container };
      return JSON.stringify(
        args[3]!.startsWith("{{$preset") && "preset" in row
          ? row.preset
          : inspected[args[0] as keyof typeof inspected],
      );
    });
    expect(() => observeManagedVllmForExport(f.provenance, f.options)).toThrow(message);
  });

  it("explains a missing container only when NemoClaw never recorded one", () => {
    const f = fixture();
    f.capture.mockReturnValue("");
    f.options.ownership.mockReturnValue({ kind: "absent" });
    expect(() => observeManagedVllmForExport(undefined, f.options)).toThrow(/does not manage/u);
    expect(() => observeManagedVllmForExport(f.provenance, f.options)).toThrow(
      /could not be verified/u,
    );
  });

  it("refuses a recorded two-machine DGX Spark profile before Docker access", () => {
    const f = fixture();
    const dual = servingProfileProvenance(
      loadServingCatalog(),
      "vllm.dgx-spark-gb10.dual.deepseek-v4-flash-0731",
    );
    expect(() =>
      observeManagedVllmForExport(dual, { ...f.options, architecture: "arm64" }),
    ).toThrow(/two machines/u);
    expect(f.capture).not.toHaveBeenCalled();
  });

  it("retains the earlier launch catalog for a Station runtime after a CLI upgrade", () => {
    const previous = earlierBuildCatalog();
    const f = fixture(stationPreset, "arm64", previous);
    f.capture.mockReturnValueOnce(JSON.stringify(stationPreset));
    expect(previous.catalogDigest).not.toBe(loadServingCatalog().catalogDigest);
    expect(observeManagedVllmForExport(undefined, f.options).serving).toMatchObject({
      catalogDigest: previous.catalogDigest,
      profile: { id: stationPreset },
      model: f.provenance.model,
      modelBytes: 75_063_319_581,
      hardware: { platform: "station", architecture: "arm64" },
    });
  });

  it("matches recorded AMD64 provenance to the earlier launch catalog after a CLI upgrade", () => {
    const previous = earlierBuildCatalog();
    const f = fixture(EXPORTED_VLLM_PROFILE_ID, "amd64", previous);
    expect(observeManagedVllmForExport(f.provenance, f.options).serving).toMatchObject({
      catalogDigest: previous.catalogDigest,
      profile: { id: EXPORTED_VLLM_PROFILE_ID, digest: f.provenance.preset.digest },
      model: f.provenance.model,
    });
  });

  it("rejects a changed runtime recipe even when the container matches its earlier receipt", () => {
    const f = fixture(stationPreset, "arm64", earlierBuildCatalog());
    const recipeDigest = `sha256:${"d".repeat(64)}`;
    f.container.Config.Labels[HOST_LOCAL_VLLM_RECIPE_DIGEST_LABEL] = recipeDigest;
    persistHostLocalVllmRuntimeReceipt(
      {
        containerId,
        authFingerprint: runtimeAuthFingerprint(key),
        serving: {
          catalogDigest: f.provenance.catalogDigest,
          presetId: f.provenance.preset.id,
          presetDigest: f.provenance.preset.digest,
          recipeId: f.provenance.recipe.id,
          recipeDigest,
        },
      },
      f.directory,
    );
    expect(() => observeManagedVllmForExport(f.provenance, f.options)).toThrow(
      "The managed vLLM runtime could not be verified for export.",
    );
  });

  it.each([
    [
      "foreign container",
      (f: ReturnType<typeof fixture>) => {
        f.container.Id = "d".repeat(64);
      },
    ],
    [
      "stopped container",
      (f: ReturnType<typeof fixture>) => {
        f.container.State.Running = false;
      },
    ],
    [
      "changed fixed configuration",
      (f: ReturnType<typeof fixture>) => {
        f.container.Matches = false;
      },
    ],
    [
      "substituted image",
      (f: ReturnType<typeof fixture>) => {
        f.container.Image = `sha256:${"d".repeat(64)}`;
      },
    ],
    [
      "foreign serving label",
      (f: ReturnType<typeof fixture>) => {
        f.container.Config.Labels[HOST_LOCAL_VLLM_RECIPE_DIGEST_LABEL] = `sha256:${"d".repeat(64)}`;
      },
    ],
    [
      "launch catalog that differs from the recorded sandbox provenance",
      (f: ReturnType<typeof fixture>) => {
        const catalogDigest = `sha256:${"d".repeat(64)}`;
        f.container.Config.Labels[HOST_LOCAL_VLLM_CATALOG_LABEL] = catalogDigest;
        persistHostLocalVllmRuntimeReceipt(
          {
            containerId,
            authFingerprint: runtimeAuthFingerprint(key),
            serving: {
              catalogDigest,
              presetId: f.provenance.preset.id,
              presetDigest: f.provenance.preset.digest,
              recipeId: f.provenance.recipe.id,
              recipeDigest: f.container.Config.Labels[HOST_LOCAL_VLLM_RECIPE_DIGEST_LABEL],
            },
          },
          f.directory,
        );
      },
    ],
    [
      "mismatched token",
      (f: ReturnType<typeof fixture>) => {
        f.container.Config.Env = [`VLLM_API_KEY=${"d".repeat(64)}`];
      },
    ],
    [
      "additional credential payload",
      (f: ReturnType<typeof fixture>) => {
        f.container.Config.Env.push("SECRET=private-value");
      },
    ],
    [
      "public listener",
      (f: ReturnType<typeof fixture>) => {
        f.container.NetworkSettings.Ports["8000/tcp"][0]!.HostIp = "0.0.0.0";
      },
    ],
    [
      "different bridge listener",
      (f: ReturnType<typeof fixture>) => {
        f.network.Config[0]!.Gateway = "172.19.0.1";
      },
    ],
    [
      "additional port",
      (f: ReturnType<typeof fixture>) => {
        Object.assign(f.container.NetworkSettings.Ports, { "9000/tcp": [] });
      },
    ],
    [
      "unsafe bridge",
      (f: ReturnType<typeof fixture>) => {
        f.network.Config[0]!.Gateway = "169.254.169.254";
      },
    ],
    [
      "wrong architecture",
      (f: ReturnType<typeof fixture>) => {
        f.image.Architecture = "arm64";
      },
    ],
    [
      "duplicate image environment",
      (f: ReturnType<typeof fixture>) => {
        f.image.Environment.push(f.image.Environment[0]!);
      },
    ],
    [
      "missing receipt",
      (f: ReturnType<typeof fixture>) => {
        fs.unlinkSync(path.join(f.directory, "host-local-vllm-runtime.json"));
      },
    ],
    [
      "oversized receipt",
      (f: ReturnType<typeof fixture>) => {
        fs.writeFileSync(path.join(f.directory, "host-local-vllm-runtime.json"), " ".repeat(65537));
      },
    ],
  ])("rejects %s without leaking private observations", (_label, change) => {
    const f = fixture();
    change(f);
    expect(() => observeManagedVllmForExport(f.provenance, f.options)).toThrow(
      "The managed vLLM runtime could not be verified for export.",
    );
  });

  it.each(["{malformed", "x".repeat(65537)])("redacts failed or malformed inspection", (value) => {
    const f = fixture();
    f.capture.mockReturnValue(value);
    expect(() => observeManagedVllmForExport(f.provenance, f.options)).toThrow(
      "The managed vLLM runtime could not be verified for export.",
    );
    expect(f.loadApiKey).not.toHaveBeenCalled();
  });

  it("redacts runtime inspection failures before private authentication access", () => {
    const f = fixture();
    f.capture.mockImplementation(() => {
      throw new Error("timeout credential-canary");
    });
    expect(() => observeManagedVllmForExport(f.provenance, f.options)).toThrow(
      "The managed vLLM runtime could not be verified for export.",
    );
    expect(f.loadApiKey).not.toHaveBeenCalled();
  });

  it("rejects a changed recorded recipe before Docker and credential access", () => {
    const f = fixture();
    expect(() =>
      observeManagedVllmForExport(
        { ...f.provenance, recipe: { ...f.provenance.recipe, digest: `sha256:${"f".repeat(64)}` } },
        f.options,
      ),
    ).toThrow();
    expect(f.capture).not.toHaveBeenCalled();
    expect(f.loadApiKey).not.toHaveBeenCalled();
  });

  it.each([
    { preset: nanoPreset, arch: "amd64", platform: "linux", contextTokens: 262_144 },
    { preset: stationQwen, arch: "arm64", platform: "station", contextTokens: 262_144 },
    { preset: sparkQwen, arch: "arm64", platform: "spark", contextTokens: 262_144 },
  ] as const)(
    "reads $preset, which Classic runs without a key",
    ({ preset, arch, platform, contextTokens }) => {
      const f = keylessFixture(preset, arch);
      f.options.nvidiaPlatform.mockReturnValue(platform);
      f.capture.mockReturnValueOnce(JSON.stringify(preset));
      const { serving } = observeManagedVllmForExport(undefined, f.options);
      expect(serving).toMatchObject({
        authentication: "none",
        catalogDigest: f.provenance.catalogDigest,
        profile: { id: preset, digest: f.provenance.preset.digest },
        model: f.provenance.model,
        hostPort: 18000,
        hardware: { platform, architecture: arch },
        settings: { contextTokens },
      });
      expect(serving.unmappedArguments).toEqual(
        expect.arrayContaining(["--load-format", "--trust-remote-code"]),
      );
      expect(f.loadApiKey).not.toHaveBeenCalled();
      // DGX Spark and DGX Station run the same command, so only the host's presets are compared.
      const format = f.capture.mock.calls[0]?.[0][3];
      expect(format).toContain(
        `{{if eq . ${JSON.stringify(hostLocalVllmPreset(preset).command)}}}{{$preset = ${JSON.stringify(preset)}}}{{end}}`,
      );
      expect(format?.includes(stationQwen)).toBe(platform === "station");
      expect(format?.includes(sparkQwen)).toBe(platform === "spark");
    },
  );

  it("keeps the recorded catalog of a keyless model", () => {
    const previous = earlierBuildCatalog();
    const f = keylessFixture(nanoPreset, "amd64", previous);
    expect(observeManagedVllmForExport(f.provenance, f.options).serving).toMatchObject({
      authentication: "none",
      catalogDigest: previous.catalogDigest,
    });
  });

  it.each([
    [
      "vllm.dgx-station-gb300.single.nemotron-3-ultra-550b-a55b-nvfp4",
      "station",
      /keeps part of its weights in CPU memory/u,
    ],
    ["vllm.n1x.single.qwen3-6-35b-a3b-nvfp4", "n1x", /RTX Spark \(N1X\)/u],
  ] as const)("refuses the keyless model %s with a reason", (preset, platform, message) => {
    const f = keylessFixture(preset, "arm64");
    f.options.nvidiaPlatform.mockReturnValue(platform);
    f.capture.mockReturnValueOnce(JSON.stringify(preset));
    expect(() => observeManagedVllmForExport(undefined, f.options)).toThrow(message);
    expect(f.capture).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "a key",
      (f: ReturnType<typeof fixture>) => {
        f.container.Config.Env = [`VLLM_API_KEY=${key}`];
      },
    ],
    [
      "a key fingerprint",
      (f: ReturnType<typeof fixture>) => {
        f.container.Config.Labels[HOST_LOCAL_VLLM_AUTH_LABEL] = runtimeAuthFingerprint(key);
      },
    ],
    [
      "no ownership label",
      (f: ReturnType<typeof fixture>) => {
        f.container.Config.Labels[HOST_LOCAL_VLLM_MANAGED_LABEL] = "";
      },
    ],
    [
      "a public listener",
      (f: ReturnType<typeof fixture>) => {
        f.container.NetworkSettings.Ports["8000/tcp"][0]!.HostIp = "0.0.0.0";
      },
    ],
    [
      "two host ports",
      (f: ReturnType<typeof fixture>) => {
        f.container.NetworkSettings.Ports["8000/tcp"][1]!.HostPort = "18001";
      },
    ],
    [
      "a changed launch",
      (f: ReturnType<typeof fixture>) => {
        f.container.Matches = false;
      },
    ],
  ])("rejects a keyless model whose container has %s", (_label, change) => {
    const f = keylessFixture(nanoPreset);
    change(f);
    expect(() => observeManagedVllmForExport(f.provenance, f.options)).toThrow(
      "The managed vLLM runtime could not be verified for export.",
    );
  });

  it("rejects an unqualified host before runtime inspection", () => {
    const f = fixture();
    expect(() =>
      observeManagedVllmForExport(f.provenance, { ...f.options, architecture: "arm64" }),
    ).toThrow();
    expect(f.capture).not.toHaveBeenCalled();
  });
});
