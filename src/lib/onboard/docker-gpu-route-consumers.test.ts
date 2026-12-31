// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";

import {
  enforceDockerGpuPatchPreserveNetwork,
  shouldSkipGpuBridgeProbe,
  shouldUseDockerGpuPatchHostNetwork,
  verifyDockerGpuSandboxLocalInference,
  verifyGpuSandboxAfterReady,
} from "./docker-gpu-local-inference";
import { resolveDockerGpuRoutePlan } from "./docker-gpu-route";
import { prepareSandboxGpuRoutePolicies } from "./sandbox-gpu-route-policy";

const GPU_CONFIG = { sandboxGpuEnabled: true };
const HOST_NETWORK_ENV = {
  NEMOCLAW_DOCKER_GPU_PATCH: "1",
  NEMOCLAW_DOCKER_GPU_PATCH_NETWORK: "host",
} as NodeJS.ProcessEnv;

describe("route-specific policy materialization", () => {
  it("rejects a retired route before materializing any broader policy", () => {
    const preparePolicy = vi.fn();
    expect(() =>
      prepareSandboxGpuRoutePolicies(
        "/repo/policy.yaml",
        ["telegram"],
        { directGpu: true },
        "native-with-fallback",
        preparePolicy,
      ),
    ).toThrow("Legacy Docker GPU compatibility has been removed");
    expect(preparePolicy).not.toHaveBeenCalled();
  });

  it("does not materialize a broader compatibility policy for ordinary Linux defaults (#6110)", () => {
    const preparePolicy = vi.fn((_base, _channels, options) => ({
      policyPath: options?.dockerGpuPatch ? "/tmp/compatibility.yaml" : "/tmp/native.yaml",
      appliedPresets: [],
    }));
    const defaultPlan = resolveDockerGpuRoutePlan(GPU_CONFIG, {
      dockerDriverGateway: true,
      env: { NEMOCLAW_DOCKER_GPU_PATCH: "auto" },
      platform: "linux",
    });

    const policies = prepareSandboxGpuRoutePolicies(
      "/repo/policy.yaml",
      [],
      { directGpu: true },
      defaultPlan,
      preparePolicy,
    );

    expect(defaultPlan).toBe("native-only");
    expect(preparePolicy).toHaveBeenCalledOnce();
    expect(preparePolicy).toHaveBeenCalledWith(
      "/repo/policy.yaml",
      [],
      expect.objectContaining({ dockerGpuPatch: false }),
    );
    expect(policies.compatibilityPolicyPath).toBeNull();
  });
});

describe("selected route consumers", () => {
  it("keeps native selection out of compatibility networking", async () => {
    const env = { ...HOST_NETWORK_ENV };
    const reverifyBridgeReachability = vi.fn();
    const options = {
      dockerDriverGateway: true,
      selectedRoute: "native" as const,
      platform: "linux" as NodeJS.Platform,
      env,
    };
    expect(shouldUseDockerGpuPatchHostNetwork(GPU_CONFIG, options)).toBe(false);
    expect(shouldSkipGpuBridgeProbe(true, "linux", "native", options)).toBe(false);
    expect(
      await enforceDockerGpuPatchPreserveNetwork("ollama-local", GPU_CONFIG, {
        ...options,
        reverifyBridgeReachability,
      }),
    ).toBe(false);
    expect(env.NEMOCLAW_DOCKER_GPU_PATCH_NETWORK).toBe("host");
    expect(reverifyBridgeReachability).not.toHaveBeenCalled();
  });

  it("skips compatibility-only inference gates after native wins", async () => {
    const execInSandbox = vi.fn();
    expect(
      await verifyDockerGpuSandboxLocalInference(GPU_CONFIG, "ollama-local", {
        sandboxName: "alpha",
        resolveInferenceRoute: vi.fn(),
        dockerDriverGateway: true,
        selectedRoute: "native",
        env: HOST_NETWORK_ENV,
      }),
    ).toEqual({ status: "skipped", reason: "not-docker-gpu-patch" });

    const verifyDirectSandboxGpu = vi.fn();
    await verifyGpuSandboxAfterReady(GPU_CONFIG, "ollama-local", {
      sandboxName: "alpha",
      resolveInferenceRoute: vi.fn(),
      dockerDriverGateway: true,
      selectedRoute: "native",
      verifyDirectSandboxGpu,
      selectedMode: () => null,
      runCaptureOpenshell: vi.fn(() => ""),
      deps: { execInSandbox, sleep: vi.fn() },
    });
    expect(verifyDirectSandboxGpu).toHaveBeenCalledWith("alpha");
    expect(execInSandbox).not.toHaveBeenCalled();
  });

  it("defers native proof diagnostics while automatic fallback owns recovery", async () => {
    const proofError = new Error("native CUDA proof failed");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        verifyGpuSandboxAfterReady(GPU_CONFIG, "ollama-local", {
          sandboxName: "alpha",
          resolveInferenceRoute: vi.fn(),
          dockerDriverGateway: true,
          selectedRoute: "native",
          verifyDirectSandboxGpu: vi.fn(() => {
            throw proofError;
          }),
          reportGpuProofFailure: false,
          selectedMode: () => null,
          runCaptureOpenshell: vi.fn(() => ""),
        }),
      ).rejects.toThrow(proofError);
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});
