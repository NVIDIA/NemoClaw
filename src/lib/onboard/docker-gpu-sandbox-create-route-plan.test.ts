// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import {
  resolveDockerGpuSandboxCreatePlan,
  resolveProfileGpuCreatePlan,
} from "./docker-gpu-sandbox-create";

describe("native GPU create and rebuild planning", () => {
  it.each([true, false])("uses native GPU creation when WSL preparation returns %s", (prepared) => {
    const prepare = vi.fn(() => prepared);
    const result = resolveDockerGpuSandboxCreatePlan(
      { sandboxGpuEnabled: true },
      {
        dockerDriverGateway: true,
        dockerDesktopWsl: true,
        platform: "linux",
        env: {},
        prepareWslNvidiaCdi: prepare,
      },
    );
    expect(result.gpuRoutePlan).toBe("native-only");
    expect(prepare).toHaveBeenCalledOnce();
  });

  it.each(["1", "fallback", "true"])(
    "rejects retired control %s before WSL preparation",
    (control) => {
      const prepare = vi.fn(() => true);
      expect(() =>
        resolveDockerGpuSandboxCreatePlan(
          { sandboxGpuEnabled: true },
          {
            dockerDriverGateway: true,
            dockerDesktopWsl: true,
            platform: "linux",
            env: { NEMOCLAW_DOCKER_GPU_PATCH: control },
            prepareWslNvidiaCdi: prepare,
          },
        ),
      ).toThrow("Legacy Docker GPU compatibility has been removed");
      expect(prepare).not.toHaveBeenCalled();
    },
  );

  it("propagates CDI preparation failure without a compatibility retry", () => {
    expect(() =>
      resolveDockerGpuSandboxCreatePlan(
        { sandboxGpuEnabled: true },
        {
          dockerDriverGateway: true,
          dockerDesktopWsl: true,
          env: {},
          prepareWslNvidiaCdi: () => {
            throw new Error("CDI unavailable");
          },
        },
      ),
    ).toThrow("CDI unavailable");
  });

  it("does not prepare CDI when GPU use is disabled", () => {
    const prepare = vi.fn(() => true);
    expect(
      resolveDockerGpuSandboxCreatePlan(
        { sandboxGpuEnabled: false },
        { dockerDriverGateway: true, dockerDesktopWsl: true, prepareWslNvidiaCdi: prepare },
      ).gpuRoutePlan,
    ).toBe("none");
    expect(prepare).not.toHaveBeenCalled();
  });

  it("keeps portable Podman on its native route without Docker host effects", () => {
    const prepare = vi.fn(() => true);
    const detect = vi.fn(() => true);
    expect(
      resolveDockerGpuSandboxCreatePlan(
        { sandboxGpuEnabled: true },
        {
          dockerDriverGateway: true,
          portableLifecycle: true,
          detectDockerDesktopWsl: detect,
          prepareWslNvidiaCdi: prepare,
          env: { NEMOCLAW_DOCKER_GPU_PATCH: "1" },
          platform: "linux",
        },
      ).gpuRoutePlan,
    ).toBe("native-only");
    expect(prepare).not.toHaveBeenCalled();
    expect(detect).not.toHaveBeenCalled();
    expect(
      resolveProfileGpuCreatePlan(
        { sandboxGpuEnabled: true },
        true,
        { NEMOCLAW_DOCKER_GPU_PATCH: "1", NEMOCLAW_EXPERIMENTAL_PROFILE: "portable" },
        "linux",
      ).gpuRoutePlan,
    ).toBe("native-only");
  });
});
