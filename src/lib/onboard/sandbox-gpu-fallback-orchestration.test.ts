// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import {
  executeSandboxGpuCreatePlan,
  type SandboxGpuCreateAttemptFailure,
} from "./sandbox-gpu-create-attempt";

describe("native GPU creation without compatibility recreation", () => {
  it.each(["compatibility-only", "native-with-fallback"] as const)(
    "rejects retained plan %s before submitting a create",
    async (plan) => {
      const runAttempt = vi.fn();
      await expect(executeSandboxGpuCreatePlan(plan, { runAttempt })).rejects.toThrow(
        "Legacy Docker GPU compatibility has been removed",
      );
      expect(runAttempt).not.toHaveBeenCalled();
    },
  );

  it.each(["create", "readiness", "gpu-proof"] as const)(
    "retains a native %s failure without deleting or recreating its sandbox",
    async (stage) => {
      const failure: SandboxGpuCreateAttemptFailure = {
        ok: false,
        route: "native",
        stage,
        error: new Error("GPU unavailable"),
        fallbackEligible: true,
      };
      const runAttempt = vi.fn(async () => failure);
      const captureNativeFailure = vi.fn();
      expect(
        await executeSandboxGpuCreatePlan("native-only", { runAttempt, captureNativeFailure }),
      ).toBe(failure);
      expect(runAttempt).toHaveBeenCalledExactlyOnceWith("native");
      expect(captureNativeFailure).toHaveBeenCalledWith(failure);
    },
  );

  it("preserves the native failure when diagnostic capture fails", async () => {
    const failure: SandboxGpuCreateAttemptFailure = {
      ok: false,
      route: "native",
      stage: "create",
      error: new Error("GPU unavailable"),
      fallbackEligible: false,
    };
    expect(
      await executeSandboxGpuCreatePlan("native-only", {
        runAttempt: async () => failure,
        captureNativeFailure: () => {
          throw new Error("diagnostic unavailable");
        },
      }),
    ).toBe(failure);
  });

  it("returns a successful native create and records its route", async () => {
    const result = { ok: true as const, route: "native" as const, value: "sandbox-id" };
    const traceEvent = vi.fn();
    expect(
      await executeSandboxGpuCreatePlan("native-only", {
        runAttempt: async () => result,
        traceEvent,
      }),
    ).toBe(result);
    expect(traceEvent).toHaveBeenCalledExactlyOnceWith("gpu_native_success", { route: "native" });
  });
});
