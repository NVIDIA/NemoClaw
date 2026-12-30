// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EXPORTED_LLAMA_CPP_PROFILE_ID } from "../../domain/config/export-evidence";
import type { HostLocalInferenceReceipt } from "../../onboard/runtime-provider/host-local-inference";
import { serializeHostLocalInferenceReceipt } from "../../onboard/runtime-provider/host-local-inference";
import { requirePersistedEngineAuthority } from "../../onboard/runtime-provider/persisted-engine-authority";
import { createSandboxHostLocalInferenceProvenance } from "../../state/registry/host-local-inference";
import type { SandboxEntry } from "../../state/registry/types";
import { loadServingCatalog } from "../serving/catalog-loader";
import { servingProfileProvenance } from "../serving/profile-provenance";
import { queryNvidiaGpuFields } from "../nim";
import { observeManagedLlamaCppForExport, parseExportGpuInventory } from "./export-runtime";
import { managedLlamaCppStatePaths } from "./managed-state";

vi.mock("../nim", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../nim")>()),
  queryNvidiaGpuFields: vi.fn(),
}));
vi.mock("../../onboard/runtime-provider/persisted-engine-authority", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../onboard/runtime-provider/persisted-engine-authority")
  >()),
  requirePersistedEngineAuthority: vi.fn(),
}));

const GATEWAY_PORT = 18_080;
const SANDBOX = "alpha";
const GIB = 2 ** 30;

let home: string;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llama-export-")));
  vi.mocked(requirePersistedEngineAuthority).mockReset();
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function recipeFile() {
  const provenance = servingProfileProvenance(loadServingCatalog(), EXPORTED_LLAMA_CPP_PROFILE_ID);
  const recipe = loadServingCatalog().recipes.find(
    ({ metadata }) => metadata.id === provenance.recipe.id,
  ) as unknown as { spec: { model: { files: { digest: string }[] } } };
  return { provenance, digest: recipe.spec.model.files[0]!.digest };
}

function receipt(
  overrides: { port?: number; modelDigest?: string } = {},
): HostLocalInferenceReceipt {
  const { provenance, digest } = recipeFile();
  return {
    schemaVersion: 1,
    providerId: "docker",
    service: "llama-cpp",
    engineAuthority: {
      schemaVersion: 1,
      providerId: "docker",
      operation: "host-local-inference",
      engineId: "docker",
      authorityId: "docker:unix-socket",
      bindingSha256: "d".repeat(64),
    },
    endpoint: {
      host: "host.openshell.internal",
      port: overrides.port ?? 8081,
      networkName: "nemoclaw-llama-cpp-internal",
    },
    runtime: {
      kind: "container",
      runtimeId: "6".repeat(64),
      name: "nemoclaw-llama-cpp",
      imageRef: provenance.runtimeImage,
      probeImageRef: `nvcr.io/nvidia/vllm@sha256:${"5".repeat(64)}`,
      specSha256: "7".repeat(64),
      model: {
        planDigest: `sha256:${"8".repeat(64)}`,
        recipeId: provenance.recipe.id,
        generation: "9".repeat(64),
        digest: overrides.modelDigest ?? digest,
        sizeBytes: 22_833_947_424,
      },
      gpu: { vendor: "nvidia", count: 1 },
    },
  } as HostLocalInferenceReceipt;
}

function writePrivate(file: string, value: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, value, { mode: 0o600 });
}

/** Write the owner's private state and return the registry entry that onboarding records. */
function managedSource(
  options: {
    owner?: Record<string, unknown>;
    /** The receipt that onboarding published, in the registry and the private state. */
    receipt?: HostLocalInferenceReceipt;
    /** A private receipt that differs from the published one. */
    stateReceipt?: HostLocalInferenceReceipt;
    preset?: string;
  } = {},
): SandboxEntry {
  const provenance = servingProfileProvenance(
    loadServingCatalog(),
    options.preset ?? EXPORTED_LLAMA_CPP_PROFILE_ID,
  );
  const paths = managedLlamaCppStatePaths(home, GATEWAY_PORT);
  for (const directory of [path.dirname(paths.stateDir), paths.stateDir]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
  }
  writePrivate(
    paths.ownerPath,
    `${JSON.stringify({
      schemaVersion: 1,
      sandboxName: SANDBOX,
      catalogDigest: provenance.catalogDigest,
      presetDigest: provenance.preset.digest,
      recipeDigest: provenance.recipe.digest,
      recipeId: provenance.recipe.id,
      ...options.owner,
    })}\n`,
  );
  const published = serializeHostLocalInferenceReceipt(options.receipt ?? receipt());
  writePrivate(
    paths.receiptPath,
    options.stateReceipt ? serializeHostLocalInferenceReceipt(options.stateReceipt) : published,
  );
  return {
    name: SANDBOX,
    provider: "llama-cpp-local",
    gatewayPort: GATEWAY_PORT,
    servingProfileProvenance: provenance,
    hostLocalInferenceReceipt: published,
    hostLocalInferenceProvenance: createSandboxHostLocalInferenceProvenance(SANDBOX, published),
  } as SandboxEntry;
}

const operation = { engine: { capture: vi.fn() }, bindingSha256: "d".repeat(64) };

function observe(
  entry: SandboxEntry,
  overrides: Partial<Parameters<typeof observeManagedLlamaCppForExport>[1]> = {},
) {
  const inspectExact = vi.fn(({ receipt: inspected }: { receipt: HostLocalInferenceReceipt }) => ({
    running: true,
    receipt: inspected,
  }));
  const readGpus = vi.fn(() => [
    { index: 1, computeCapability: 89, memoryBytes: 48 * GIB },
    { index: 0, computeCapability: 120, memoryBytes: 96 * GIB },
  ]);
  const run = () =>
    observeManagedLlamaCppForExport(entry, {
      platform: "linux",
      architecture: "x64",
      homeDirectory: home,
      env: {},
      createOperation: () => operation as never,
      inspectExact: inspectExact as never,
      readGpus,
      ...overrides,
    });
  return { run, inspectExact, readGpus };
}

describe("managed llama.cpp export runtime (#15307)", () => {
  it("maps the verified runtime, catalog recipe, and Classic's GPU 0 to export evidence", () => {
    const entry = managedSource();
    const { run, inspectExact } = observe(entry);
    const { provenance, digest } = recipeFile();

    expect(run()).toEqual({
      containerId: "6".repeat(64),
      receiptSha256: createHash("sha256").update(entry.hostLocalInferenceReceipt!).digest("hex"),
      serving: {
        backend: "llamaCpp",
        catalogDigest: provenance.catalogDigest,
        profile: { id: EXPORTED_LLAMA_CPP_PROFILE_ID, digest: provenance.preset.digest },
        recipe: { id: provenance.recipe.id, digest: provenance.recipe.digest },
        model: {
          id: "unsloth/Nemotron-3-Nano-30B-A3B-GGUF",
          revision: "9ad8b366c308f931b2a96b9306f0b41aef9cd405",
          servedName: "nvidia-nemotron-3-nano-30b-a3b",
          file: "Nemotron-3-Nano-30B-A3B-UD-Q4_K_XL.gguf",
          sha256: digest,
          sizeBytes: 22_833_947_424,
        },
        runtime: { image: { ref: provenance.runtimeImage } },
        hostPort: 8081,
        hardware: {
          architecture: "amd64",
          minComputeCapability: 120,
          minGpuMemoryBytes: 96 * GIB,
          minDriverMajor: 580,
        },
        // Classic's `--gpus count=1` serves on GPU 0, so a host with several GPUs selects it.
        gpuDevices: ["0"],
        settings: {
          contextTokens: 262_144,
          batchTokens: 2048,
          microBatchTokens: 512,
          startupTimeoutSeconds: 1800,
        },
        resources: {
          memoryBytes: 51_539_607_552,
          writableStorageBytes: 42_949_672_960,
          pidsLimit: 256,
        },
      },
    });
    expect(requirePersistedEngineAuthority).toHaveBeenCalledWith(
      expect.objectContaining({ bindingSha256: "d".repeat(64) }),
      "docker",
      operation.engine,
      operation.bindingSha256,
    );
    expect(inspectExact).toHaveBeenCalledWith(
      expect.objectContaining({
        homeDir: home,
        receipt: expect.objectContaining({ service: "llama-cpp" }),
      }),
    );
  });

  it("reads GPU 0 from the columns it asks nvidia-smi for", () => {
    const gpus: Record<string, string>[] = [
      { index: "0", compute_cap: "8.9", "memory.total": "46068", name: "NVIDIA L40S" },
      { index: "1", compute_cap: "12.0", "memory.total": "97887", name: "NVIDIA RTX PRO 6000" },
    ];
    // A fake nvidia-smi: one CSV row per GPU with the requested columns in the requested order.
    vi.mocked(queryNvidiaGpuFields).mockImplementation((fields) =>
      gpus.map((gpu) => fields.map((field) => gpu[field] ?? "[N/A]").join(", ")).join("\n"),
    );
    const { serving } = observe(managedSource(), { readGpus: undefined }).run();
    expect(serving.hardware).toMatchObject({
      minComputeCapability: 89,
      minGpuMemoryBytes: 46_068 * 2 ** 20,
    });
    expect(serving.gpuDevices).toEqual(["0"]);
  });

  it("selects no GPU device on a host with one GPU", () => {
    const { run } = observe(managedSource(), {
      readGpus: () => [{ index: 0, computeCapability: 89, memoryBytes: 24 * GIB }],
    });
    const { serving } = run();
    expect(serving).not.toHaveProperty("gpuDevices");
    expect(serving.hardware).toMatchObject({
      minComputeCapability: 89,
      minGpuMemoryBytes: 24 * GIB,
    });
  });

  it("refuses a GPU inventory without the GPU that Classic uses", () => {
    const { run } = observe(managedSource(), {
      readGpus: () => [{ index: 1, computeCapability: 89, memoryBytes: 24 * GIB }],
    });
    expect(run).toThrow("could not be verified for export");
  });

  it("reads the owner's existing private state without creating any file", () => {
    const entry = managedSource();
    const list = () => fs.readdirSync(home, { recursive: true }).map(String).sort();
    const before = list();
    observe(entry).run();
    expect(list()).toEqual(before);
  });

  it.each([
    ["a macOS host", { platform: "darwin" }],
    ["an ARM64 host", { architecture: "arm64" }],
  ])("refuses %s", (_label, overrides) => {
    expect(() => observe(managedSource(), overrides).run()).toThrow(
      "could not be verified for export",
    );
  });

  it.each([
    [
      "no private owner",
      () => {
        const entry = managedSource();
        fs.rmSync(managedLlamaCppStatePaths(home, GATEWAY_PORT).ownerPath);
        return entry;
      },
    ],
    ["an owner for another sandbox", () => managedSource({ owner: { sandboxName: "beta" } })],
    [
      "a Station GPU binding",
      () => managedSource({ owner: { gpuDeviceUuid: "GPU-12345678-1234-1234-1234-123456789abc" } }),
    ],
    [
      "a private receipt the registry did not publish",
      () => managedSource({ stateReceipt: receipt({ port: 9000 }) }),
    ],
    [
      "a published receipt for another GGUF",
      () => managedSource({ receipt: receipt({ modelDigest: `sha256:${"f".repeat(64)}` }) }),
    ],
  ])("refuses %s before inspecting the container", (_label, source) => {
    const { run, inspectExact } = observe(source());
    expect(run).toThrow("could not be verified for export");
    expect(inspectExact).not.toHaveBeenCalled();
  });

  it("refuses a registry route whose provenance does not bind its receipt", () => {
    const entry = managedSource();
    const { run } = observe({
      ...entry,
      hostLocalInferenceProvenance: {
        ...entry.hostLocalInferenceProvenance!,
        receiptSha256: "0".repeat(64),
      },
    });
    expect(run).toThrow("could not be verified for export");
  });

  it("refuses a runtime that a different sandbox owns", () => {
    const entry = managedSource();
    const { run } = observe({ ...entry, name: "clone" });
    expect(run).toThrow("could not be verified for export");
  });

  it("refuses an engine whose authority differs from the receipt", () => {
    vi.mocked(requirePersistedEngineAuthority).mockImplementation(() => {
      throw new Error("engine changed");
    });
    const { run, inspectExact } = observe(managedSource());
    expect(run).toThrow("could not be verified for export");
    expect(inspectExact).not.toHaveBeenCalled();
  });

  it("refuses a stopped runtime", () => {
    const entry = managedSource();
    const { run } = observe(entry, {
      inspectExact: (() => ({ running: false, receipt: receipt() })) as never,
    });
    expect(run).toThrow("could not be verified for export");
  });

  it("refuses when the host GPUs cannot be read", () => {
    const { run } = observe(managedSource(), {
      readGpus: () => parseExportGpuInventory(""),
    });
    expect(run).toThrow("could not be verified for export");
  });
});

describe("export GPU inventory", () => {
  it("parses the index, compute capability, and memory of each GPU", () => {
    expect(parseExportGpuInventory("0, 12.0, 97887\n1, 8.9, 46068\n")).toEqual([
      { index: 0, computeCapability: 120, memoryBytes: 97_887 * 2 ** 20 },
      { index: 1, computeCapability: 89, memoryBytes: 46_068 * 2 ** 20 },
    ]);
  });

  it.each(["", "0, [N/A], 46068", "0, 8.9, [N/A]", "8.9, 46068", "0, 8.9"])(
    "refuses %j",
    (output) => {
      expect(() => parseExportGpuInventory(output)).toThrow();
    },
  );
});
