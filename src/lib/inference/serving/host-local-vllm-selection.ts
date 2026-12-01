// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import os from "node:os";

import { getBuildIdentity } from "../../core/version.js";
import { sanitizeReadinessText } from "../../readiness/sanitize.js";
import { createHostReadinessReport } from "../../readiness/host.js";
import type { VllmProfile } from "../vllm.js";
import type { VllmModelDef, VllmPlatform } from "../vllm-models.js";
import { VLLM_EXTRA_ARGS_ENV } from "../vllm-models.js";
import {
  HOST_LOCAL_VLLM_LIFECYCLE_REF,
  HOST_LOCAL_VLLM_MATERIALIZER_REF,
  getManagedInferenceVllmInstallPolicy,
  isHostLocalInferenceServingRecipe,
} from "./adapter-registry.js";
import {
  hostLocalVllmDockerRunArguments,
  hostLocalVllmGpuMemoryUtilization,
  hostLocalVllmModelArguments,
} from "./host-local-vllm-materialization.js";
import { resolveManagedInferenceServing } from "./resolver.js";
import type {
  HostLocalInferenceServingRecipe,
  ManagedInferenceReadinessSource,
  ResolvedHostLocalInferenceSelection,
  VllmDirectInstallPolicy,
} from "./types.js";

export interface MaterializedHostLocalVllmSelection {
  readonly displayName?: string;
  readonly profile: VllmProfile;
  readonly model: VllmModelDef;
  readonly presetId: string;
  readonly recipeId: string;
}

export type HostLocalVllmSelectionResult =
  | { readonly kind: "not-selected" }
  | { readonly kind: "rejected"; readonly reason: string }
  | ({ readonly kind: "selected" } & MaterializedHostLocalVllmSelection);

function positiveIntegerArgument(recipe: HostLocalInferenceServingRecipe, name: string): number {
  const matches = recipe.spec.serve?.arguments?.filter((argument) => argument.name === name);
  const value = matches?.length === 1 ? matches[0]!.value : undefined;
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/u.test(value)
        ? Number(value)
        : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`host-local vLLM recipe must define one positive ${name}`);
  }
  return parsed;
}

/** Materialize the same fixed model command for installation and read-only runtime verification. */
export function materializeHostLocalVllmModel(
  recipe: HostLocalInferenceServingRecipe,
  directInstall: VllmDirectInstallPolicy,
  platform: VllmPlatform,
): VllmModelDef {
  const runtime = recipe.spec.runtime;
  const serveEnvironment = {
    ...runtime.environment,
    HF_HOME: runtime.modelCache.target,
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
  };
  const gpuMemoryUtilization = hostLocalVllmGpuMemoryUtilization(recipe);
  return {
    id: recipe.spec.model.id,
    label: recipe.spec.model.displayName,
    envValue: recipe.spec.model.environmentValue,
    downloadSizeBytes: recipe.spec.model.downloadSizeBytes,
    maxModelLen: positiveIntegerArgument(recipe, "--max-model-len"),
    revision: recipe.spec.model.revision,
    reviewedCode: recipe.spec.model.reviewedCode,
    trustRemoteCode: false,
    servedModelId: recipe.spec.model.servedName,
    modelArgs: hostLocalVllmModelArguments(recipe),
    gated: recipe.spec.model.gated,
    platforms: [platform],
    minComputeCapability: runtime.minimumComputeCapability,
    ...(Object.keys(serveEnvironment).length > 0 ? { serveEnv: serveEnvironment } : {}),
    runtime: {
      image: runtime.image,
      imageDownloadSizeBytes: runtime.imageDownloadSizeBytes,
      modelDownloadSizeBytes: recipe.spec.model.downloadSizeBytes,
      loadTimeoutSec: recipe.spec.readiness.timeoutSeconds,
      pullTimeoutSec: runtime.pullTimeoutSeconds,
      minComputeCapability: runtime.minimumComputeCapability,
      minGpuMemoryBytes: runtime.minimumGpuMemoryBytes,
      gpuMemoryUtilization,
      dockerRunArgs: hostLocalVllmDockerRunArguments(recipe),
      dockerRunArgsMode: "replace",
    },
    installFastSafetensors: recipe.spec.model.installFastSafetensors,
    ...(directInstall.authentication === "bearer" ? { managedBearerAuth: true as const } : {}),
    ...(directInstall.fixedArguments ? { fixedServeCommand: true as const } : {}),
  };
}

export function materializeHostLocalVllmSelection(
  selection: ResolvedHostLocalInferenceSelection,
  baseProfile: VllmProfile,
): MaterializedHostLocalVllmSelection {
  const { recipe, preset } = selection;
  if (
    recipe.spec.backend !== "vllm" ||
    recipe.spec.execution.materializerRef !== HOST_LOCAL_VLLM_MATERIALIZER_REF ||
    recipe.spec.execution.lifecycleRef !== HOST_LOCAL_VLLM_LIFECYCLE_REF
  ) {
    throw new Error("selected serving preset is not a host-local vLLM recipe");
  }
  const runtime = recipe.spec.runtime;
  const directInstall = preset.spec.plan.installPolicyRef
    ? getManagedInferenceVllmInstallPolicy(preset.spec.plan.installPolicyRef)
    : recipe.spec.serve.directInstall;
  const hostArchitecture = baseProfile.architecture ?? process.arch;
  const expectedRuntimeArchitecture =
    hostArchitecture === "x64" ? "amd64" : hostArchitecture === "arm64" ? "arm64" : null;
  if (!expectedRuntimeArchitecture || runtime.architecture !== expectedRuntimeArchitecture) {
    throw new Error(
      `host-local vLLM recipe architecture ${runtime.architecture} does not match host architecture ${hostArchitecture}`,
    );
  }
  const servedModelId = recipe.spec.model.servedName;
  if (
    !runtime?.image ||
    !runtime.imageDownloadSizeBytes ||
    !runtime.pullTimeoutSeconds ||
    !servedModelId ||
    !recipe.spec.model.downloadSizeBytes ||
    recipe.spec.model.gated === undefined ||
    recipe.spec.model.installFastSafetensors === undefined ||
    !directInstall ||
    !recipe.spec.readiness?.timeoutSeconds
  ) {
    throw new Error("host-local vLLM recipe is missing required runtime or model fields");
  }
  const model = materializeHostLocalVllmModel(recipe, directInstall, baseProfile.platform);
  // Preserve platform GPU selection when the installer applies the recipe's container arguments.
  model.runtime = { ...model.runtime!, catalogPresetId: preset.metadata.id };
  const gpuMemoryUtilization = hostLocalVllmGpuMemoryUtilization(recipe);
  return {
    displayName: preset.metadata.displayName,
    presetId: preset.metadata.id,
    recipeId: recipe.metadata.id,
    model,
    profile: {
      ...baseProfile,
      image: runtime.image,
      imageDownloadSizeBytes: runtime.imageDownloadSizeBytes,
      imageUnpackedSizeBytes:
        runtime.imageUnpackedSizeBytes ??
        (runtime.image === baseProfile.image ? baseProfile.imageUnpackedSizeBytes : undefined),
      pullTimeoutSec: runtime.pullTimeoutSeconds,
      loadTimeoutSec: recipe.spec.readiness.timeoutSeconds,
      modelDownloadSizeBytes: recipe.spec.model.downloadSizeBytes,
      minComputeCapability: runtime.minimumComputeCapability,
      minGpuMemoryBytes: runtime.minimumGpuMemoryBytes,
      gpuMemoryUtilization,
      defaultModel: model,
      servingCatalog: directInstall.catalogReceipt
        ? {
            catalogDigest: selection.catalogDigest,
            presetId: preset.metadata.id,
            presetDigest: selection.presetDigest,
            recipeId: recipe.metadata.id,
            recipeDigest: selection.recipeDigest,
          }
        : undefined,
    },
  };
}

export function vllmPresetConflict(env: NodeJS.ProcessEnv): string | null {
  if (!env.NEMOCLAW_SERVING_PRESET?.trim()) return null;
  if (env.NEMOCLAW_VLLM_MODEL?.trim())
    return "NEMOCLAW_SERVING_PRESET conflicts with NEMOCLAW_VLLM_MODEL";
  if (env[VLLM_EXTRA_ARGS_ENV]?.trim())
    return `NEMOCLAW_SERVING_PRESET conflicts with ${VLLM_EXTRA_ARGS_ENV}`;
  return null;
}

export function resolveHostLocalVllmSelection(
  baseProfile: VllmProfile,
  env: NodeJS.ProcessEnv = process.env,
  options: {
    readonly automatic?: boolean;
    readonly readinessReports?: readonly ManagedInferenceReadinessSource[];
  } = {},
): HostLocalVllmSelectionResult {
  const presetId = String(env.NEMOCLAW_SERVING_PRESET ?? "").trim();
  const model = String(env.NEMOCLAW_VLLM_MODEL ?? "").trim();
  if (!presetId && !model && !options.automatic) return { kind: "not-selected" };
  const conflict = vllmPresetConflict(env);
  if (conflict) return { kind: "rejected", reason: conflict };
  // Operator-owned serve arguments are appended to a catalog recipe's
  // arguments, so they must not hide the recipe the host would otherwise get
  // (#14016). A fixed recipe cannot take them, and a host the catalog cannot
  // match never could, so those cases keep using the established installer.
  const operatorServeArguments = Boolean(String(env[VLLM_EXTRA_ARGS_ENV] ?? "").trim());
  const readinessReports =
    options.readinessReports ??
    ([
      {
        nodeId: os.hostname(),
        report: createHostReadinessReport(getBuildIdentity()),
      },
    ] satisfies readonly ManagedInferenceReadinessSource[]);
  const resolution = resolveManagedInferenceServing({
    readinessReports,
    topologyQualifications: [],
    intent: presetId
      ? { preset: presetId }
      : model
        ? { provider: "vllm", vllmModel: model }
        : { provider: "vllm" },
  });
  if (resolution.outcome !== "selected") {
    if (
      operatorServeArguments &&
      (resolution.outcome === "no-match" || resolution.modelHostRequirementsUnmet)
    ) {
      return { kind: "not-selected" };
    }
    const hostFacts =
      resolution.outcome === "no-match"
        ? readinessReports[0]?.report.observations
            .filter(
              ({ id, state }) =>
                state === "present" &&
                (id === "host.os.architecture" || id === "host.docker.runtime"),
            )
            .map(({ id, value }) => sanitizeReadinessText(`${id}=${String(value)}`, 256))
            .join(", ")
        : undefined;
    return {
      kind: "rejected",
      reason: hostFacts
        ? `${resolution.message} Host: ${hostFacts}. Choose another inference provider or an explicitly compatible serving profile.`
        : resolution.message,
    };
  }
  if ("topologyQualification" in resolution) {
    return {
      kind: "rejected",
      reason: `Serving preset ${resolution.preset.metadata.id} requires a managed topology.`,
    };
  }
  if (!isHostLocalInferenceServingRecipe(resolution.recipe)) {
    return {
      kind: "rejected",
      reason: `Serving preset ${resolution.preset.metadata.id} is not a host-local vLLM preset.`,
    };
  }
  try {
    const vllmResolution: ResolvedHostLocalInferenceSelection = {
      outcome: "selected",
      selection: resolution.selection,
      catalogDigest: resolution.catalogDigest,
      presetDigest: resolution.presetDigest,
      recipeDigest: resolution.recipeDigest,
      preset: resolution.preset,
      recipe: resolution.recipe,
    };
    const materialized = materializeHostLocalVllmSelection(vllmResolution, baseProfile);
    if (operatorServeArguments && materialized.model.fixedServeCommand) {
      return { kind: "not-selected" };
    }
    return { kind: "selected", ...materialized };
  } catch (error) {
    return { kind: "rejected", reason: (error as Error).message };
  }
}
