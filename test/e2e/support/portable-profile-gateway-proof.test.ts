// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ChildProcess } from "node:child_process";
import * as childProcess from "node:child_process";

import { afterEach, describe, expect, it, test, vi } from "vitest";

import { createMockGatewayChild } from "../../helpers/mock-gateway-child.ts";
import { spawnObservedChild } from "../fixtures/observed-child-process.ts";
import type { TestProgress } from "../fixtures/progress.ts";
import {
  recordPortableSandboxDiagnostics,
  verifyPinnedPodmanGatewayStarts,
} from "../live/portable-profile-gateway-proof.ts";

vi.mock("node:child_process", async () => ({
  ...(await vi.importActual<typeof import("node:child_process")>("node:child_process")),
  spawnSync: vi.fn(),
}));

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
  vi.restoreAllMocks();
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
    const secret = `nvapi-${"fixture".repeat(4)}`;
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = verifyPinnedPodmanGatewayStarts("gateway", {}, progress, async () => {
      gateway.stderr.write(`compute rejected; authorization: Bearer ${secret}\n`);
      await callback();
    }).then(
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
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("compute rejected"));
    expect(diagnostic.mock.calls.flat().join("\n")).not.toContain(secret);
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

const id = "a".repeat(64);
const socketPath = "/run/user/1002/podman/podman.sock";
const logsArgs = ["--url", `unix://${socketPath}`, "logs", id];

test("does not inspect containers after sandbox creation succeeds (#12603)", () => {
  recordPortableSandboxDiagnostics(socketPath, "hermes-portable-e2e", 0);
  expect(childProcess.spawnSync).not.toHaveBeenCalled();
});

test.each([
  { status: 0, remainingCalls: [logsArgs], output: /sandbox startup failure/u },
  { status: 1, remainingCalls: [], output: /Sandbox diagnostic inventory \(status 1\)/u },
])(
  "captures only selected fixture logs after inventory status $status (#12603)",
  ({ status, remainingCalls, output }) => {
    const secret = `nvapi-${"fixture".repeat(4)}`;
    const capture = vi
      .mocked(childProcess.spawnSync)
      .mockReturnValueOnce({
        status,
        stdout: `${id}\nnot-an-id\n`,
        stderr: "",
        pid: 1,
        signal: null,
        output: [],
      })
      .mockReturnValue({
        status: 1,
        stdout: "sandbox startup failure",
        stderr: `Bearer ${secret}`,
        pid: 1,
        signal: null,
        output: [],
      });
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => undefined);
    recordPortableSandboxDiagnostics(socketPath, "hermes-portable-e2e", 1);
    expect(capture).toHaveBeenCalledTimes(remainingCalls.length + 1);
    expect(capture.mock.calls[0]?.[1]).toEqual([
      "--url",
      "unix:///run/user/1002/podman/podman.sock",
      "ps",
      "--all",
      "--no-trunc",
      "--filter",
      "label=openshell.ai/sandbox-name=hermes-portable-e2e",
      "--format",
      "{{.ID}}",
    ]);
    expect(capture.mock.calls.slice(1).map((call) => call[1])).toEqual(remainingCalls);
    expect(diagnostic.mock.calls.flat().join("\n")).toMatch(output);
    expect(diagnostic.mock.calls.flat().join("\n")).not.toContain(secret);
  },
);
