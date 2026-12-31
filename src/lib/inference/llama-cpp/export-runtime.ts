// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import { dockerCapture } from "../../adapters/docker/local-model-runtime";
import type { ObservedManagedLlamaCpp } from "../../domain/config/export-evidence";
import { mapLlamaCppService } from "../../domain/config/export-llama-cpp-service";
import { detectNvidiaPlatform, listGpuNames } from "../nim";
import { isLlamaCppServingRecipe } from "../serving/adapter-registry";
import { loadManagedInferenceCatalog, loadServingCatalog } from "../serving/catalog-loader";
import type { LlamaCppServingRecipe } from "../serving/types";
import { buildLocalManagedVllmDockerEnv } from "../vllm-docker-env";
import { buildLlamaCppHostLocalServerArgv } from "./host-local-runtime";
import {
  MANAGED_LLAMA_CPP_CONTAINER_NAME,
  MANAGED_LLAMA_CPP_OWNER_LABEL,
  managedLlamaCppLaunchContract,
} from "./managed-installer";

const NOT_MANAGED =
  "NemoClaw did not start the llama.cpp server behind this sandbox, or its container is not running. The export supports only llama.cpp that NemoClaw started.";
const UNKNOWN_LAUNCH =
  "This llama.cpp server does not run with the settings of a model in this version's model list.";

/** The container's environment is left out: the format reads no configuration it does not need. */
const CONTAINER_FORMAT = `{"id":{{json .Id}},"startedAt":{{json .State.StartedAt}},"running":{{json .State.Running}},"managed":{{json (index .Config.Labels "${MANAGED_LLAMA_CPP_OWNER_LABEL}")}},"image":{{json .Config.Image}},"command":{{json .Config.Cmd}},"gpus":{{json .HostConfig.DeviceRequests}}}`;

interface LlamaCppContainer {
  readonly id: string;
  readonly startedAt: string;
  readonly running: boolean;
  readonly managed: string | null;
  readonly image: string;
  readonly command: readonly string[] | null;
  readonly gpus: readonly { DeviceIDs: readonly string[] | null }[] | null;
}

function inspectContainer(): LlamaCppContainer | undefined {
  const output = dockerCapture(
    ["container", "inspect", "--format", CONTAINER_FORMAT, MANAGED_LLAMA_CPP_CONTAINER_NAME],
    { env: buildLocalManagedVllmDockerEnv(), ignoreError: true, timeout: 5_000 },
  );
  return output ? (JSON.parse(output) as LlamaCppContainer) : undefined;
}

/** The catalog recipe whose image and llama-server command the container runs. */
function launchedRecipe({ image, command }: LlamaCppContainer) {
  return loadManagedInferenceCatalog()
    .recipes.filter(isLlamaCppServingRecipe)
    .find(
      (recipe) =>
        recipe.spec.runtime.image === image &&
        isDeepStrictEqual(
          [...buildLlamaCppHostLocalServerArgv(managedLlamaCppLaunchContract(recipe))],
          command,
        ),
    );
}

const WSL_REQUIREMENT = /^host\.(?:os\.wsl$|platform\.wsl_)/u;

/** Classic runs a recipe on WSL only when every preset that uses it requires WSL. */
function runsOnWslOnly(recipe: LlamaCppServingRecipe): boolean {
  const presets = loadServingCatalog().presets.filter(
    ({ spec }) => spec.plan.recipeRef === recipe.metadata.id,
  );
  return (
    presets.length > 0 &&
    presets.every(({ spec }) =>
      spec.requirements?.all.some(
        (requirement) =>
          "readiness" in requirement && WSL_REQUIREMENT.test(requirement.readiness.id),
      ),
    )
  );
}

/** Read the llama.cpp server that Classic runs and map it to a v1 service, or say why v1 cannot. */
export function observeManagedLlamaCppForExport(): ObservedManagedLlamaCpp {
  const container = inspectContainer();
  if (!container?.running || container.managed !== "true") return { unsupported: NOT_MANAGED };
  const recipe = launchedRecipe(container);
  if (!recipe) return { unsupported: UNKNOWN_LAUNCH };
  const gpuNames = listGpuNames();
  // Classic asks Docker for one GPU, and Docker gives the container the first one.
  const gpuDevices = container.gpus?.[0]?.DeviceIDs ?? (gpuNames.length > 1 ? ["0"] : undefined);
  const mapped = mapLlamaCppService({
    recipe,
    platform: detectNvidiaPlatform(),
    wsl: runsOnWslOnly(recipe),
    architecture: process.arch === "arm64" ? "arm64" : "amd64",
    gpuNames,
    gpuDevices,
    port: recipe.spec.serve.port,
  });
  return "unsupported" in mapped
    ? mapped
    : { ...mapped, containerId: container.id, startedAt: container.startedAt };
}
