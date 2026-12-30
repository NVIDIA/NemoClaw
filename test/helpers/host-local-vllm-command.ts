// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  getManagedInferenceVllmInstallPolicy,
  isHostLocalInferenceServingRecipe,
} from "../../src/lib/inference/serving/adapter-registry";
import {
  loadManagedInferenceCatalog,
  loadServingCatalog,
} from "../../src/lib/inference/serving/catalog-loader";
import { materializeHostLocalVllmModel } from "../../src/lib/inference/serving/host-local-vllm-selection";
import { buildVllmServeCommand } from "../../src/lib/inference/vllm-models";

/** The recipe behind a one-machine vLLM preset, and the command that Classic starts for it. */
export function hostLocalVllmPreset(presetId: string) {
  const preset = loadServingCatalog().presets.find(({ metadata }) => metadata.id === presetId);
  const recipe = loadManagedInferenceCatalog().recipes.find(
    ({ metadata }) => metadata.id === preset?.spec.plan.recipeRef,
  );
  if (!preset || !recipe || !isHostLocalInferenceServingRecipe(recipe)) {
    throw new Error(`Not a one-machine vLLM preset: ${presetId}`);
  }
  const { installPolicyRef, platform = "linux" } = preset.spec.plan;
  const install = installPolicyRef
    ? getManagedInferenceVllmInstallPolicy(installPolicyRef)
    : recipe.spec.serve.directInstall;
  if (!install) throw new Error(`The preset has no direct install: ${presetId}`);
  const model = materializeHostLocalVllmModel(recipe, install, platform);
  return { recipe, install, platform, command: buildVllmServeCommand(model, {}) };
}
