// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Retained legacy plan names are rejected at the create boundary, including resumed callers.
export type DockerGpuRoutePlan =
  | "none"
  | "native-only"
  | "compatibility-only"
  | "native-with-fallback";

export type SelectedDockerGpuRoute = "none" | "native" | "compatibility";

export type DockerGpuRouteConfig = {
  sandboxGpuEnabled: boolean;
  hostGpuPlatform?: string | null;
};

export type DockerGpuRouteOptions = {
  dockerDriverGateway: boolean;
  dockerDesktopWsl?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  log?: (message: string) => void;
};

export const RETIRED_DOCKER_GPU_COMPATIBILITY_ERROR =
  "Legacy Docker GPU compatibility has been removed. Unset NEMOCLAW_DOCKER_GPU_PATCH or set it to 0 or auto. Configure NVIDIA CDI for native OpenShell GPU access, or use --no-gpu.";

/** OpenShell owns GPU provisioning and authenticated workload identity. */
export function resolveDockerGpuRoutePlan(
  config: DockerGpuRouteConfig,
  options: DockerGpuRouteOptions,
): DockerGpuRoutePlan {
  if (!config.sandboxGpuEnabled) return "none";
  const platform = options.platform ?? process.platform;
  if (options.dockerDriverGateway && (platform === "linux" || options.dockerDesktopWsl)) {
    const control = String((options.env ?? process.env).NEMOCLAW_DOCKER_GPU_PATCH ?? "")
      .trim()
      .toLowerCase();
    if (control !== "" && control !== "0" && control !== "auto") {
      throw new Error(RETIRED_DOCKER_GPU_COMPATIBILITY_ERROR);
    }
  }
  return "native-only";
}

export function assertNativeDockerGpuRoute(route: SelectedDockerGpuRoute): void {
  if (route === "compatibility") throw new Error(RETIRED_DOCKER_GPU_COMPATIBILITY_ERROR);
}

export function initialDockerGpuRoute(plan: DockerGpuRoutePlan): SelectedDockerGpuRoute {
  if (plan === "none") return "none";
  if (plan === "native-only") return "native";
  throw new Error(RETIRED_DOCKER_GPU_COMPATIBILITY_ERROR);
}
