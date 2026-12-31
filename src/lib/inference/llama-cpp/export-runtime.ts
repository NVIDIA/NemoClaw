// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import os from "node:os";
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

/** Read a Docker answer. A Docker failure throws, so it cannot look like a missing container. */
function docker(...args: string[]): string {
  return dockerCapture(["container", ...args], {
    env: buildLocalManagedVllmDockerEnv(),
    timeout: 5_000,
  });
}

function containerIsRunning(): boolean {
  const filter = `name=${MANAGED_LLAMA_CPP_CONTAINER_NAME}`;
  const names = docker("ls", "--filter", filter, "--format", "{{.Names}}").split("\n");
  return names.includes(MANAGED_LLAMA_CPP_CONTAINER_NAME);
}

function inspectContainer(): LlamaCppContainer {
  const output = docker("inspect", "--format", CONTAINER_FORMAT, MANAGED_LLAMA_CPP_CONTAINER_NAME);
  return JSON.parse(output) as LlamaCppContainer;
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
  if (!containerIsRunning()) return { unsupported: NOT_MANAGED };
  const container = inspectContainer();
  if (!container.running || container.managed !== "true") return { unsupported: NOT_MANAGED };
  const recipe = launchedRecipe(container);
  if (!recipe) return { unsupported: UNKNOWN_LAUNCH };
  // Classic pins a GPU or asks Docker for one, and Docker then gives the container GPU 0.
  const pinned = container.gpus?.[0]?.DeviceIDs?.[0];
  const gpus = listGpuNames(pinned);
  const mapped = mapLlamaCppService({
    recipe,
    platform: detectNvidiaPlatform(),
    wsl: runsOnWslOnly(recipe),
    architecture: process.arch === "arm64" ? "arm64" : "amd64",
    hostMemoryBytes: os.totalmem(),
    gpuNames: gpus.slice(0, 1),
    gpuDevice: pinned ?? (gpus.length > 1 ? "0" : undefined),
    port: recipe.spec.serve.port,
  });
  return "unsupported" in mapped
    ? mapped
    : { ...mapped, containerId: container.id, startedAt: container.startedAt };
}
