// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { expect, it } from "vitest";

import { EXPORTED_VLLM_RECIPE_ID } from "../../../src/lib/config/model.ts";
import { V1_IMAGE_REF_PLACEHOLDER } from "../../../src/lib/domain/config/export-document.ts";
import {
  mapVllmService,
  type VllmServiceExport,
} from "../../../src/lib/domain/config/export-vllm-service.ts";
import { isHostLocalInferenceServingRecipe } from "../../../src/lib/inference/serving/adapter-registry.ts";
import { loadManagedInferenceCatalog } from "../../../src/lib/inference/serving/catalog-loader.ts";
import { hostLocalVllmGpuMemoryUtilization } from "../../../src/lib/inference/serving/host-local-vllm-materialization.ts";
import { parseConfigExport } from "../live/config-export/config-export-validation.ts";
import { document } from "./config-export-consumer-evidence-fixture.ts";

/** Give the live check the service that the export writes on the live job's machine. */
function parseLiveExport(image: string) {
  const recipe = loadManagedInferenceCatalog()
    .recipes.filter(isHostLocalInferenceServingRecipe)
    .find(({ metadata }) => metadata.id === EXPORTED_VLLM_RECIPE_ID)!;
  const { service } = mapVllmService({
    recipe,
    keyless: false,
    platform: "linux",
    hostMemoryBytes: 2 ** 37,
    gpuNames: ["NVIDIA RTX PRO 6000 Blackwell Server Edition"],
    gpuMemoryUtilization: hostLocalVllmGpuMemoryUtilization(recipe),
    trustRemoteCode: false,
    port: 18_000,
  }) as VllmServiceExport;
  const candidate = document({ model: service.serving.modelName });
  Object.assign(candidate.spec, { services: { vllm: { ...service, image } } });
  return parseConfigExport(JSON.stringify(candidate));
}

it("the live check accepts the exported vLLM service with a release image only (#15307)", () => {
  const image = `ghcr.io/nvidia/nemoclaw/v1/vllm@sha256:${"b".repeat(64)}`;
  expect(parseLiveExport(image).spec.services).toMatchObject({ vllm: { image } });
  expect(() => parseLiveExport(V1_IMAGE_REF_PLACEHOLDER)).toThrow(
    "complete v1alpha1 export contract",
  );
});
