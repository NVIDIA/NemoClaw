// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxEntry } from "../state/registry/types";
import { prepareHermesSnapshotIntegrity } from "./hermes-snapshot-integrity";

const mocks = vi.hoisted(() => ({
  resolveTarget: vi.fn(),
  execute: vi.fn(),
  requireProvider: vi.fn(),
}));
vi.mock("../onboard/runtime-provider/current", () => ({ CURRENT_RUNTIME_PROVIDER_BUNDLES: [] }));
vi.mock("../onboard/runtime-provider/registry", () => ({
  requireRuntimeProviderBundleForSandbox: mocks.requireProvider,
}));
vi.mock("./privileged-exec", () => ({ registeredSandboxNames: () => ["alpha"] }));

const sandbox = { name: "alpha", agent: "hermes" } as SandboxEntry;
const inputs = {
  config: Buffer.from("model: archived\n"),
  configSha256: "a".repeat(64),
  envSha256: "b".repeat(64),
};

describe("Hermes snapshot target authority", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireProvider.mockReturnValue({
      identity: { id: "provider-a" },
      lifecycle: { supported: true, privilegedSandboxControl: mocks },
    });
    mocks.resolveTarget.mockReturnValue({
      providerId: "provider-a",
      resourceHandle: "replacement-1",
    });
    mocks.execute.mockReturnValue({
      status: 0,
      signal: null,
      stdout: Buffer.from("--restore-snapshot-env-sha256 ENV_SHA256\nupdated=1\n"),
      stderr: Buffer.alloc(0),
    });
  });

  it("publishes exact archive bytes to the pinned prepared registration before registry publication", async () => {
    const resolve = vi.fn(() => sandbox);
    const prepared = await prepareHermesSnapshotIntegrity("alpha", resolve);
    await prepared.assertCurrent();
    await prepared.publish(inputs);
    expect(resolve).toHaveBeenCalledTimes(4);
    expect(mocks.execute).toHaveBeenCalledTimes(2);
    expect(mocks.execute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sandbox,
        sandboxName: "alpha",
        expectedResourceHandle: "replacement-1",
        input: inputs.config,
        sanitizeEnvironment: true,
        registeredSandboxNames: ["alpha"],
        command: expect.arrayContaining([
          "write-config",
          "--expected-config-sha256",
          inputs.configSha256,
          "--restore-snapshot-env-sha256",
          inputs.envSha256,
        ]),
      }),
    );
  });

  it.each([
    { kind: "provider", providerId: "provider-b", resourceHandle: "replacement-1" },
    { kind: "resource", providerId: "provider-a", resourceHandle: "replacement-2" },
  ])("rejects $kind replacement before publication", async ({ providerId, resourceHandle }) => {
    const resolve = vi.fn<() => SandboxEntry | null>(() => sandbox);
    const prepared = await prepareHermesSnapshotIntegrity("alpha", resolve);
    mocks.execute.mockClear();
    mocks.resolveTarget.mockReturnValue({ providerId, resourceHandle });
    await expect(prepared.publish(inputs)).rejects.toThrow(/authority|identity/);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("rejects a missing target before publication", async () => {
    const resolve = vi.fn<() => SandboxEntry | null>(() => sandbox);
    const prepared = await prepareHermesSnapshotIntegrity("alpha", resolve);
    mocks.execute.mockClear();
    resolve.mockReturnValue(null);
    await expect(prepared.publish(inputs)).rejects.toThrow("authority");
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("rejects an older image before authorizing filesystem restore", async () => {
    mocks.execute.mockReturnValue({
      status: 0,
      signal: null,
      stdout: Buffer.from("older guard help\n"),
      stderr: Buffer.alloc(0),
    });
    await expect(prepareHermesSnapshotIntegrity("alpha", () => sandbox)).rejects.toThrow(
      "updated image",
    );
    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        expectedResourceHandle: "replacement-1",
        command: expect.arrayContaining(["--help"]),
      }),
    );
  });

  it("rejects a resolver returning another sandbox name", async () => {
    await expect(
      prepareHermesSnapshotIntegrity("alpha", () => ({ ...sandbox, name: "other" })),
    ).rejects.toThrow("authority");
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("reports failure when the pinned provider rejects publication without exposing command output", async () => {
    const prepared = await prepareHermesSnapshotIntegrity("alpha", () => sandbox);
    mocks.execute.mockReturnValue({
      status: 1,
      signal: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from("private value"),
    });
    await expect(prepared.publish(inputs)).rejects.toThrow(
      "Hermes snapshot integrity publication failed",
    );
  });
});
