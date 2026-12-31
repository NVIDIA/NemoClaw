// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ChildProcess } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createMockGatewayChild } from "../../helpers/mock-gateway-child.ts";
import { spawnObservedChild } from "../fixtures/observed-child-process.ts";
import type { TestProgress } from "../fixtures/progress.ts";
import { verifyPinnedPodmanGatewayStarts } from "../live/portable-profile-gateway-proof.ts";

vi.mock("../fixtures/observed-child-process.ts", () => ({ spawnObservedChild: vi.fn() }));

function gatewayFixture(stopsAfterKill: boolean) {
  const gateway = createMockGatewayChild(stopsAfterKill);
  vi.mocked(spawnObservedChild).mockReturnValue(gateway as unknown as ChildProcess);
  return gateway;
}

// The child boundary is mocked; no canonical progress capability or real process is needed.
const progress = {} as TestProgress;

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("pinned Podman gateway cleanup", () => {
  it("rejects a gateway terminated by a signal before readiness", async () => {
    vi.useFakeTimers();
    const gateway = gatewayFixture(true);
    const whileRunning = vi.fn(async () => undefined);
    const result = verifyPinnedPodmanGatewayStarts("gateway", {}, progress, whileRunning).catch(
      (error: unknown) => error,
    );
    gateway.stdout.write("Using compute driver driver=podman\n");
    await vi.advanceTimersByTimeAsync(100);
    gateway.signalCode = "SIGTERM";
    gateway.emit("exit", null, "SIGTERM");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toBeInstanceOf(Error);
    expect(whileRunning).not.toHaveBeenCalled();
  });

  const callbackFailure = new Error("gateway probe failed");
  it.each([
    { name: "successful", callback: async () => undefined, expected: undefined },
    {
      name: "failed",
      callback: async () => {
        throw callbackFailure;
      },
      expected: callbackFailure,
    },
  ])("awaits forced exit after a $name callback", async ({ callback, expected }) => {
    vi.useFakeTimers();
    const gateway = gatewayFixture(true);
    let settled = false;
    const result = verifyPinnedPodmanGatewayStarts("gateway", {}, progress, callback).then(
      () => {
        settled = true;
        return undefined;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    gateway.stdout.write("Using compute driver driver=podman\n");
    await vi.advanceTimersByTimeAsync(2_100);
    expect(gateway.kill).toHaveBeenCalledWith("SIGTERM");
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(gateway.kill).toHaveBeenCalledWith("SIGKILL");
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toBe(expected);
    expect(gateway.signalCode).toBe("SIGKILL");
  });

  it("retains the probe failure when the gateway cannot be stopped", async () => {
    vi.useFakeTimers();
    const gateway = gatewayFixture(false);
    const primary = new Error("gateway probe failed");
    const result = verifyPinnedPodmanGatewayStarts("gateway", {}, progress, async () => {
      throw primary;
    }).catch((error: unknown) => error);
    gateway.stdout.write("Using compute driver driver=podman\n");
    await vi.advanceTimersByTimeAsync(6_100);
    const failure = await result;
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).cause).toBe(primary);
    expect((failure as AggregateError).errors).toEqual([
      primary,
      expect.objectContaining({ message: expect.stringContaining("did not stop after SIGKILL") }),
    ]);
  });
});
