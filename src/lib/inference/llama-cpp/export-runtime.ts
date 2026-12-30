// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import type * as TypeBoxValueModule from "typebox/value" with { "resolution-mode": "import" };
import {
  EXPORTED_LLAMA_CPP_PROFILE_ID,
  EXPORTED_LLAMA_CPP_RECIPE_ID,
  ManagedLlamaCppExportServingSchema,
  type ManagedLlamaCppExportServing,
  type ObservedManagedLlamaCppRuntime,
} from "../../domain/config/export-evidence";
import { createDockerLlamaCppHostLocalOperation } from "../../onboard/runtime-provider/docker-llama-cpp-operation";
import {
  serializeHostLocalInferenceReceipt,
  type HostLocalInferenceOperation,
} from "../../onboard/runtime-provider/host-local-inference";
import { requirePersistedEngineAuthority } from "../../onboard/runtime-provider/persisted-engine-authority";
import { requireSandboxHostLocalInferenceProvenance } from "../../state/registry/host-local-inference";
import type { SandboxEntry } from "../../state/registry/types";
import { queryNvidiaGpuFields } from "../nim";
import type { ResolvedLlamaCppInferenceSelection } from "../serving/types";
import { LLAMA_CPP_PROVIDER_NAME } from "./contract";
import {
  inspectManagedLlamaCppRuntimeExact,
  MANAGED_LLAMA_CPP_CONTAINER_NAME,
  resolveManagedLlamaCppOwnerSelection,
} from "./managed-installer";
import {
  loadManagedLlamaCppOwner,
  loadManagedLlamaCppReceipt,
  managedLlamaCppStatePaths,
} from "./managed-state";

const { Check } = require("typebox/value") as typeof TypeBoxValueModule;
const MIB = 2 ** 20;

/** One NVIDIA GPU as `nvidia-smi` reports it on the source host. */
export interface ObservedExportGpu {
  readonly index: number;
  readonly computeCapability: number;
  readonly memoryBytes: number;
}

/**
 * Classic starts the runtime with `docker run --gpus driver=nvidia,count=1`, and Docker resolves
 * a count of one to device index 0.
 */
const CLASSIC_GPU_INDEX = 0;

export interface LlamaCppExportRuntimeOptions {
  readonly platform?: string;
  readonly architecture?: string;
  readonly homeDirectory?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly createOperation?: (env: NodeJS.ProcessEnv) => HostLocalInferenceOperation;
  readonly inspectExact?: typeof inspectManagedLlamaCppRuntimeExact;
  readonly readGpus?: () => readonly ObservedExportGpu[];
}

function fail(): never {
  throw new Error("The managed llama.cpp runtime could not be verified for export.");
}

/** The `nvidia-smi` columns that `parseExportGpuInventory` reads, in its order. */
const GPU_INVENTORY_FIELDS = ["index", "compute_cap", "memory.total"] as const;

/** Parse `GPU_INVENTORY_FIELDS` rows from `nvidia-smi`; any malformed row fails. */
export function parseExportGpuInventory(output: string): ObservedExportGpu[] {
  const gpus = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const match = /^(\d{1,3})\s*,\s*(\d{1,2})\.(\d)\s*,\s*(\d{1,9})$/u.exec(line);
      if (!match) fail();
      return {
        index: Number(match[1]),
        computeCapability: Number(match[2]) * 10 + Number(match[3]),
        memoryBytes: Number(match[4]) * MIB,
      };
    });
  if (gpus.length === 0) fail();
  return gpus;
}

function readHostGpus(): ObservedExportGpu[] {
  return parseExportGpuInventory(queryNvidiaGpuFields(GPU_INVENTORY_FIELDS));
}

/** The preset's minimum driver, as a v1 major version. */
function minimumDriverMajor(selection: ResolvedLlamaCppInferenceSelection): number {
  const driver = selection.preset.spec.requirements?.all.find(
    (requirement) =>
      "readiness" in requirement && requirement.readiness.id === "host.gpu.driver_version",
  );
  if (
    !driver ||
    !("readiness" in driver) ||
    !("comparison" in driver.readiness) ||
    driver.readiness.comparison.operator !== "version-at-least"
  )
    fail();
  const major = Number(String(driver.readiness.comparison.value).split(".")[0]);
  if (!Number.isSafeInteger(major)) fail();
  return major;
}

/**
 * Classic sets no GPU compute or memory floor for this profile, so both come from the GPU that the
 * Classic runtime uses; the export report asks for destination review. v1 exposes every GPU unless
 * the service selects one, and then requires exactly one, so a host with several selects GPU 0.
 */
function observedGpu(
  selection: ResolvedLlamaCppInferenceSelection,
  gpus: readonly ObservedExportGpu[],
): Pick<ManagedLlamaCppExportServing, "hardware" | "gpuDevices"> {
  const used = gpus.filter(({ index }) => index === CLASSIC_GPU_INDEX);
  const [gpu] = used;
  if (used.length !== 1 || !gpu) fail();
  return {
    hardware: {
      architecture: "amd64",
      minComputeCapability: gpu.computeCapability,
      minGpuMemoryBytes: gpu.memoryBytes,
      minDriverMajor: minimumDriverMajor(selection),
    },
    ...(gpus.length > 1 ? { gpuDevices: [String(CLASSIC_GPU_INDEX)] } : {}),
  };
}

/** Only serving behavior that v1's llamaCpp service reproduces is exported. */
function exportableRecipe(selection: ResolvedLlamaCppInferenceSelection) {
  const { recipe } = selection;
  const { serve } = recipe.spec;
  const [file] = recipe.spec.model.files;
  if (
    recipe.metadata.id !== EXPORTED_LLAMA_CPP_RECIPE_ID ||
    selection.preset.metadata.id !== EXPORTED_LLAMA_CPP_PROFILE_ID ||
    recipe.spec.model.files.length !== 1 ||
    !file ||
    serve.chatTemplate !== "nemotron-v3-embedded" ||
    serve.chatTemplateArguments !== undefined ||
    serve.reasoning !== undefined ||
    serve.kvCache.key !== "f16" ||
    serve.kvCache.value !== "f16"
  )
    fail();
  return { recipe, serve, file };
}

/** The owner's private receipt, which must be the one the sandbox route was published with. */
function publishedReceipt(entry: Readonly<SandboxEntry>, homeDir: string) {
  const registryReceipt = entry.hostLocalInferenceReceipt;
  if (typeof registryReceipt !== "string") fail();
  const provenance = requireSandboxHostLocalInferenceProvenance(
    entry.hostLocalInferenceProvenance,
    registryReceipt,
  );
  if (provenance.runtimeOwnerSandboxName !== entry.name) fail();
  const paths = managedLlamaCppStatePaths(homeDir, entry.gatewayPort ?? undefined);
  // Status reads the same way: the owner file decides whether private state exists.
  if (!fs.existsSync(paths.ownerPath)) fail();
  const owner = loadManagedLlamaCppOwner(paths);
  if (!owner || owner.sandboxName !== entry.name || owner.gpuDeviceUuid !== undefined) fail();
  const receipt = loadManagedLlamaCppReceipt(paths);
  if (!receipt || serializeHostLocalInferenceReceipt(receipt) !== registryReceipt) fail();
  return {
    paths,
    owner,
    receipt,
    receiptSha256: createHash("sha256").update(registryReceipt).digest("hex"),
  };
}

/**
 * Read the managed llama.cpp runtime that serves one sandbox, for export only. It reads the
 * owner's private state and inspects the exact container with the readers that `status` uses, so
 * it starts nothing and, with complete Classic state, writes nothing.
 */
export function observeManagedLlamaCppForExport(
  entry: Readonly<SandboxEntry>,
  options: LlamaCppExportRuntimeOptions = {},
): ObservedManagedLlamaCppRuntime {
  try {
    if (
      (options.platform ?? process.platform) !== "linux" ||
      (options.architecture ?? process.arch) !== "x64" ||
      entry.provider !== LLAMA_CPP_PROVIDER_NAME
    )
      fail();
    const homeDir = fs.realpathSync(options.homeDirectory ?? os.homedir());
    const { paths, owner, receipt, receiptSha256 } = publishedReceipt(entry, homeDir);
    const selection = resolveManagedLlamaCppOwnerSelection(owner);
    const { recipe, serve, file } = exportableRecipe(selection);
    if (
      receipt.service !== "llama-cpp" ||
      receipt.runtime.kind !== "container" ||
      receipt.runtime.name !== MANAGED_LLAMA_CPP_CONTAINER_NAME ||
      receipt.runtime.model?.recipeId !== owner.recipeId ||
      receipt.runtime.model.digest !== file.digest
    )
      fail();
    const operation = (options.createOperation ?? createDockerLlamaCppHostLocalOperation)(
      options.env ?? process.env,
    );
    requirePersistedEngineAuthority(
      receipt.engineAuthority,
      "docker",
      operation.engine,
      operation.bindingSha256,
    );
    const inspected = (options.inspectExact ?? inspectManagedLlamaCppRuntimeExact)({
      homeDir,
      operation,
      paths,
      receipt,
      selection,
    });
    if (
      !inspected.running ||
      inspected.receipt.runtime.kind !== "container" ||
      inspected.receipt.runtime.runtimeId !== receipt.runtime.runtimeId
    )
      fail();
    const serving = {
      backend: "llamaCpp",
      catalogDigest: selection.catalogDigest,
      profile: { id: selection.preset.metadata.id, digest: selection.presetDigest },
      recipe: { id: recipe.metadata.id, digest: selection.recipeDigest },
      model: {
        id: recipe.spec.model.id,
        revision: recipe.spec.model.revision,
        servedName: recipe.spec.model.servedName,
        file: file.path,
        sha256: file.digest,
        sizeBytes: file.sizeBytes,
      },
      runtime: { image: { ref: recipe.spec.runtime.image } },
      hostPort: receipt.endpoint.port,
      ...observedGpu(selection, (options.readGpus ?? readHostGpus)()),
      settings: {
        contextTokens: serve.contextSize,
        batchTokens: serve.batchSize,
        microBatchTokens: serve.microBatchSize,
        startupTimeoutSeconds: recipe.spec.readiness.timeoutSeconds,
      },
      resources: { ...recipe.spec.runtime.resources },
    };
    if (!Check(ManagedLlamaCppExportServingSchema, serving)) fail();
    return { serving, containerId: receipt.runtime.runtimeId, receiptSha256 };
  } catch {
    fail();
  }
}
