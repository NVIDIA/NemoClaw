// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import {
  assertNativeDockerGpuRoute,
  initialDockerGpuRoute,
  resolveDockerGpuRoutePlan,
  RETIRED_DOCKER_GPU_COMPATIBILITY_ERROR,
} from "./docker-gpu-route";

describe("native OpenShell GPU routing", () => {
  const nativeCases = [undefined, "", "0", "auto", " AUTO "].flatMap((control) =>
    [
      { host: "Linux" },
      { host: "WSL", dockerDesktopWsl: true },
      { host: "Jetson", hostGpuPlatform: "jetson" },
    ].map((host) => ({ control, ...host })),
  );
  it.each(nativeCases)(
    "uses native provisioning on $host with control $control",
    ({ control, dockerDesktopWsl, hostGpuPlatform }) => {
      const plan = resolveDockerGpuRoutePlan(
        { sandboxGpuEnabled: true, hostGpuPlatform },
        {
          dockerDriverGateway: true,
          platform: "linux",
          dockerDesktopWsl,
          env: { NEMOCLAW_DOCKER_GPU_PATCH: control },
        },
      );
      expect(initialDockerGpuRoute(plan)).toBe("native");
    },
  );

  it.each(["1", "fallback", "true", "2", "yes", "on"])(
    "rejects retired Docker GPU control %s with migration guidance",
    (control) => {
      expect(() =>
        resolveDockerGpuRoutePlan(
          { sandboxGpuEnabled: true },
          {
            dockerDriverGateway: true,
            platform: "linux",
            env: { NEMOCLAW_DOCKER_GPU_PATCH: control },
          },
        ),
      ).toThrow(RETIRED_DOCKER_GPU_COMPATIBILITY_ERROR);
    },
  );

  it.each(["compatibility-only", "native-with-fallback"] as const)(
    "rejects a retained %s plan before selecting a runtime",
    (plan) =>
      expect(() => initialDockerGpuRoute(plan)).toThrow(RETIRED_DOCKER_GPU_COMPATIBILITY_ERROR),
  );

  it("rejects a resumed compatibility route", () => {
    expect(() => assertNativeDockerGpuRoute("compatibility")).toThrow(
      RETIRED_DOCKER_GPU_COMPATIBILITY_ERROR,
    );
  });

  it("keeps CPU operation available when a retired GPU control remains set", () => {
    expect(
      resolveDockerGpuRoutePlan(
        { sandboxGpuEnabled: false },
        { dockerDriverGateway: true, env: { NEMOCLAW_DOCKER_GPU_PATCH: "1" } },
      ),
    ).toBe("none");
  });

  it("does not apply a Docker-only control to Podman", () => {
    expect(
      resolveDockerGpuRoutePlan(
        { sandboxGpuEnabled: true },
        { dockerDriverGateway: false, env: { NEMOCLAW_DOCKER_GPU_PATCH: "1" } },
      ),
    ).toBe("native-only");
  });
});
