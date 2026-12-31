// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { type DockerGpuRoutePlan, resolveDockerGpuRoutePlan } from "./docker-gpu-route";
import { isPortableExperimentalProfile } from "./experimental/portable-profile";
import { detectWslDockerDesktopStatus } from "./wsl-docker-desktop-gpu";
import { prepareWslNvidiaCdi } from "./wsl-nvidia-cdi/prepare";

type DockerGpuSandboxConfig = {
  sandboxGpuEnabled: boolean;
  sandboxGpuDevice?: string | null;
  hostGpuPlatform?: string | null;
};

type DockerGpuSandboxCreatePlan = {
  gpuRoutePlan: DockerGpuRoutePlan;
  logMessage: string | null;
};

// NemoClaw onboarding is a short-lived process, and the active Docker daemon cannot switch
// between native Linux and Docker Desktop WSL during one run. Cache that stable host fact for the
// process lifetime; tests that substitute the probe explicitly reset it between scenarios.
let cachedDockerDesktopWslRuntime: boolean | null = null;

export function isDockerDesktopWslRuntime(): boolean {
  if (cachedDockerDesktopWslRuntime === null) {
    cachedDockerDesktopWslRuntime = detectWslDockerDesktopStatus({}) === "docker-desktop";
  }
  return cachedDockerDesktopWslRuntime;
}

export function resetIsDockerDesktopWslRuntimeCache(): void {
  cachedDockerDesktopWslRuntime = null;
}

export function resolveProfileGpuCreatePlan(
  config: DockerGpuSandboxConfig,
  dockerDriverGateway: boolean,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): DockerGpuSandboxCreatePlan {
  return resolveDockerGpuSandboxCreatePlan(config, {
    dockerDriverGateway,
    // Rootless Podman owns every portable sandbox regardless of agent: the
    // compatibility recreation discovers containers by docker-driver labels
    // and can never match a podman-driver sandbox (#9462), so keep the whole
    // profile on native GPU injection, not only OpenClaw (#9068).
    portableLifecycle: isPortableExperimentalProfile(env),
    env,
    platform,
  });
}

export function resolveDockerGpuSandboxCreatePlan(
  config: DockerGpuSandboxConfig,
  options: {
    dockerDriverGateway: boolean;
    dockerDesktopWsl?: boolean;
    detectDockerDesktopWsl?: () => boolean;
    prepareWslNvidiaCdi?: typeof prepareWslNvidiaCdi;
    env?: NodeJS.ProcessEnv;
    portableLifecycle?: boolean;
    platform?: NodeJS.Platform;
    log?: (message: string) => void;
  },
): DockerGpuSandboxCreatePlan {
  const env = options.env ?? process.env;
  const portableLifecycle = options.portableLifecycle === true;
  const dockerDesktopWsl = portableLifecycle
    ? false
    : (options.dockerDesktopWsl ?? (options.detectDockerDesktopWsl ?? isDockerDesktopWslRuntime)());
  const gpuRoutePlan = resolveDockerGpuRoutePlan(config, {
    // The hidden portable profile reaches OpenShell through its Docker-compatible
    // endpoint, but rootless Podman owns sandbox lifecycle. Keep Docker-only
    // container substitution out of that lifecycle path.
    dockerDriverGateway: options.dockerDriverGateway && !portableLifecycle,
    dockerDesktopWsl,
    env,
    platform: options.platform,
    log: options.log,
  });
  if (
    config.sandboxGpuEnabled &&
    options.dockerDriverGateway &&
    !portableLifecycle &&
    dockerDesktopWsl
  ) {
    (options.prepareWslNvidiaCdi ?? prepareWslNvidiaCdi)({ env });
  }
  const logMessage = config.sandboxGpuEnabled
    ? "  Direct sandbox GPU enabled; using native OpenShell GPU provisioning."
    : null;
  return { gpuRoutePlan, logMessage };
}
