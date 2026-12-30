// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { dockerCapture } from "../../adapters/docker/local-model-runtime";
import type { ObservedManagedVllm } from "../../domain/config/export-evidence";
import { mapVllmService } from "../../domain/config/export-vllm-service";
import { detectNvidiaPlatform, listGpuNames } from "../nim";
import { buildLocalManagedVllmDockerEnv } from "../vllm-docker-env";
import { buildVllmServeCommand } from "../vllm-models";
import {
  getManagedInferenceVllmInstallPolicy,
  isHostLocalInferenceServingRecipe,
} from "./adapter-registry";
import { loadManagedInferenceCatalog, loadServingCatalog } from "./catalog-loader";
import { hostLocalVllmGpuMemoryUtilization } from "./host-local-vllm-materialization";
import { materializeHostLocalVllmModel } from "./host-local-vllm-selection";
import {
  HOST_LOCAL_VLLM_CONTAINER_NAME,
  HOST_LOCAL_VLLM_MANAGED_LABEL,
} from "./vllm-host-local-lifecycle";

const NOT_MANAGED =
  "NemoClaw did not start the vLLM server behind this sandbox, or its container is not running. The export supports only vLLM that NemoClaw started.";
const UNKNOWN_LAUNCH =
  "This vLLM server does not run with the settings of a one-machine model in this version's model list. Custom arguments, older settings, and models that run on two machines are not supported.";

/** The container's environment holds the API key, so the format leaves the environment out. */
const CONTAINER_FORMAT = `{"id":{{json .Id}},"startedAt":{{json .State.StartedAt}},"running":{{json .State.Running}},"managed":{{json (index .Config.Labels "${HOST_LOCAL_VLLM_MANAGED_LABEL}")}},"image":{{json .Config.Image}},"command":{{json .Config.Cmd}},"ports":{{json .NetworkSettings.Ports}},"gpus":{{json .HostConfig.DeviceRequests}}}`;

interface VllmContainer {
  readonly id: string;
  readonly startedAt: string;
  readonly running: boolean;
  readonly managed: string;
  readonly image: string;
  readonly command: readonly string[] | null;
  readonly ports: Readonly<Record<string, readonly { HostPort: string }[] | null>>;
  readonly gpus: readonly { DeviceIDs: readonly string[] | null }[] | null;
}

function inspectContainer(): VllmContainer | undefined {
  const output = dockerCapture(
    ["container", "inspect", "--format", CONTAINER_FORMAT, HOST_LOCAL_VLLM_CONTAINER_NAME],
    { env: buildLocalManagedVllmDockerEnv(), ignoreError: true, timeout: 5_000 },
  );
  return output ? (JSON.parse(output) as VllmContainer) : undefined;
}

/**
 * The catalog recipe that Classic launched the container from. Classic labels a container with its
 * recipe only when it uses an API key, so the image and the launch command select the recipe.
 */
function launchedRecipe({ image, command }: VllmContainer) {
  const { recipes } = loadManagedInferenceCatalog();
  for (const { spec } of loadServingCatalog().presets) {
    const { recipeRef, installPolicyRef, platform = "linux" } = spec.plan;
    const recipe = recipes.find(({ metadata }) => metadata.id === recipeRef);
    if (!recipe || !isHostLocalInferenceServingRecipe(recipe)) continue;
    const install = installPolicyRef
      ? getManagedInferenceVllmInstallPolicy(installPolicyRef)
      : recipe.spec.serve.directInstall;
    if (!install || recipe.spec.runtime.image !== image) continue;
    const model = materializeHostLocalVllmModel(recipe, install, platform);
    if (buildVllmServeCommand(model, {}) === command?.at(-1)) {
      return { recipe, keyless: install.authentication === "none" };
    }
  }
  return undefined;
}

/** Read the vLLM server that Classic runs and map it to a v1 service, or say why v1 cannot. */
export function observeManagedVllmForExport(): ObservedManagedVllm {
  const container = inspectContainer();
  if (!container?.running || container.managed !== "true") return { unsupported: NOT_MANAGED };
  const launch = launchedRecipe(container);
  if (!launch) return { unsupported: UNKNOWN_LAUNCH };
  const gpuNames = listGpuNames();
  // Without a pinned GPU, the container sees every GPU and vLLM uses the first one.
  const gpuDevices = container.gpus?.[0]?.DeviceIDs ?? (gpuNames.length > 1 ? ["0"] : undefined);
  const mapped = mapVllmService({
    ...launch,
    platform: detectNvidiaPlatform(),
    gpuNames,
    gpuDevices,
    gpuMemoryUtilization: hostLocalVllmGpuMemoryUtilization(launch.recipe),
    trustRemoteCode: container.command?.at(-1)?.includes("--trust-remote-code") === true,
    port: Number(container.ports["8000/tcp"]?.[0]?.HostPort),
  });
  return "unsupported" in mapped
    ? mapped
    : { ...mapped, containerId: container.id, startedAt: container.startedAt };
}
