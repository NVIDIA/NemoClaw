// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxEntry } from "../state/registry/types";
import { prepareHermesSnapshotIntegrity } from "./hermes-snapshot-integrity";

const mocks = vi.hoisted(() => ({
  resolveTarget: vi.fn(),
  execute: vi.fn(),
  requireProvider: vi.fn(),
  startSandbox: vi.fn(),
  stopSandbox: vi.fn(),
  lifecycle: vi.fn(),
}));
vi.mock("../onboard/runtime-provider/current", () => ({ CURRENT_RUNTIME_PROVIDER_BUNDLES: [] }));
vi.mock("../onboard/runtime-provider/registry", () => ({
  requireRuntimeProviderBundleForSandbox: mocks.requireProvider,
}));
vi.mock("../adapters/openshell/sandbox-lifecycle-sdk", () => ({
  createSdkOpenShellSandboxStateLifecycle: mocks.lifecycle,
}));
vi.mock("./privileged-exec", () => ({ registeredSandboxNames: () => ["alpha"] }));

const fingerprint = "f".repeat(64);
const archive = "c".repeat(64);
const sandbox = {
  name: "alpha",
  agent: "hermes",
  gatewayName: "selected-gateway",
  lifecycleLiveIdentityFingerprint: fingerprint,
} as SandboxEntry;
const inputs = {
  config: Buffer.from("model: archived\n"),
  configSha256: "a".repeat(64),
  envSha256: "b".repeat(64),
};
const result = (stdout = "", status = 0) => ({
  status,
  signal: null,
  stdout: Buffer.from(stdout),
  stderr: Buffer.from("private diagnostics"),
});
const action = (command: string[]) => command[3];
const actions = () => mocks.execute.mock.calls.map(([input]) => action(input.command));

async function begin() {
  const prepared = await prepareHermesSnapshotIntegrity("alpha", () => sandbox);
  await prepared.begin(archive);
  return prepared;
}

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
    mocks.execute.mockImplementation(({ command }) =>
      result(
        action(command) === "--help"
          ? "--restore-snapshot-env-sha256 ENV_SHA256\n"
          : action(command) === "capability"
            ? "hermes-snapshot-maintenance-v1\n"
            : "",
      ),
    );
    mocks.lifecycle.mockReturnValue(mocks);
    mocks.stopSandbox.mockResolvedValue({ kind: "accepted" });
    mocks.startSandbox.mockResolvedValue({ kind: "accepted" });
  });

  it("holds fresh startup before archive copy and publishes exact bytes before release", async () => {
    const prepared = await begin();
    expect(actions()).toEqual(["--help", "capability", "arm", "wait"]);
    expect(mocks.stopSandbox).toHaveBeenCalledExactlyOnceWith({
      sandboxName: "alpha",
      sandboxIdentityFingerprint: fingerprint,
      target: { kind: "named", gatewayName: "selected-gateway" },
      timeoutMs: 75_000,
    });
    expect(mocks.startSandbox).toHaveBeenCalledExactlyOnceWith({
      sandboxName: "alpha",
      sandboxIdentityFingerprint: fingerprint,
      target: { kind: "named", gatewayName: "selected-gateway" },
      timeoutMs: 135_000,
    });
    expect(mocks.stopSandbox.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.startSandbox.mock.invocationCallOrder[0]!,
    );
    const armed = mocks.execute.mock.calls.find(([input]) => action(input.command) === "arm")![0];
    expect(prepared.wrapRestoreCommand("bash -ceu 'copy archive'")).toEqual([
      "/usr/bin/python3",
      "-I",
      "/usr/local/lib/nemoclaw/hermes-snapshot-maintenance.py",
      "restore",
      armed.command[4],
      archive,
      "bash -ceu 'copy archive'",
    ]);
    await prepared.publish(inputs);
    expect(actions()).not.toContain("release");
    expect(mocks.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        sandbox,
        sandboxName: "alpha",
        expectedResourceHandle: "replacement-1",
        sanitizeEnvironment: true,
        input: inputs.config,
        timeoutMs: 150_000,
        command: [
          "/usr/bin/python3",
          "-I",
          "/usr/local/lib/nemoclaw/hermes-snapshot-maintenance.py",
          "publish",
          armed.command[4],
          archive,
          inputs.configSha256,
          inputs.envSha256,
        ],
      }),
    );
    await prepared.release();
    expect(actions().at(-1)).toBe("release");
    expect(() => prepared.wrapRestoreCommand("copy")).toThrow("hold");
  });

  it.each(["--help", "capability"])(
    "rejects unsupported %s before stop or archive mutation",
    async (failed) => {
      mocks.execute.mockImplementation(({ command }) =>
        result(action(command) === failed ? "old image" : "--restore-snapshot-env-sha256"),
      );
      await expect(prepareHermesSnapshotIntegrity("alpha", () => sandbox)).rejects.toThrow(
        "updated image",
      );
      expect(mocks.stopSandbox).not.toHaveBeenCalled();
      expect(actions()).not.toContain("arm");
    },
  );

  it("uses the snapshot transport environment unchanged for immutable lifecycle calls", async () => {
    const selection = {
      gatewayName: "selected-gateway",
      workspace: "default",
      localTlsDir: "/fixture/tls",
    };
    const selectedEnv = {
      OPENSHELL_GATEWAY: selection.gatewayName,
      OPENSHELL_WORKSPACE: selection.workspace,
      OPENSHELL_LOCAL_TLS_DIR: selection.localTlsDir,
    };
    const prepared = await prepareHermesSnapshotIntegrity("alpha", () => sandbox, selection);
    await prepared.begin(archive, selectedEnv);
    expect(mocks.lifecycle).toHaveBeenCalledExactlyOnceWith({ env: selectedEnv });
    expect(mocks.lifecycle.mock.calls[0]![0].env).toBe(selectedEnv);
  });

  it.each([{ name: "other" }, { lifecycleLiveIdentityFingerprint: undefined }])(
    "rejects missing immutable authority before capability execution (%j)",
    async (patch) => {
      await expect(
        prepareHermesSnapshotIntegrity("alpha", () => ({ ...sandbox, ...patch })),
      ).rejects.toThrow(/authority/);
      expect(mocks.execute).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      kind: "provider",
      identity: { providerId: "provider-b", resourceHandle: "replacement-1" },
      target: sandbox,
    },
    {
      kind: "resource",
      identity: { providerId: "provider-a", resourceHandle: "replacement-2" },
      target: sandbox,
    },
    {
      kind: "fingerprint",
      identity: { providerId: "provider-a", resourceHandle: "replacement-1" },
      target: { ...sandbox, lifecycleLiveIdentityFingerprint: "e".repeat(64) },
    },
    {
      kind: "missing",
      identity: { providerId: "provider-a", resourceHandle: "replacement-1" },
      target: null,
    },
  ])("refuses changed $kind before stop", async ({ identity, target }) => {
    const resolve = vi.fn<() => SandboxEntry | null>(() => sandbox);
    const prepared = await prepareHermesSnapshotIntegrity("alpha", resolve);
    mocks.execute.mockClear();
    mocks.resolveTarget.mockReturnValue(identity);
    resolve.mockReturnValue(target);
    await expect(prepared.begin(archive)).rejects.toThrow(/authority|identity/);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.stopSandbox).not.toHaveBeenCalled();
  });

  it.each([
    {
      failed: "stop",
      configure: () => mocks.stopSandbox.mockResolvedValue({ kind: "failed" }),
      starts: 0,
    },
    {
      failed: "start",
      configure: () => mocks.startSandbox.mockResolvedValue({ kind: "failed" }),
      starts: 1,
    },
    {
      failed: "wait",
      configure: () => {
        const execute = mocks.execute.getMockImplementation()!;
        mocks.execute.mockImplementation((input) =>
          action(input.command) === "wait" ? result("", 1) : execute(input),
        );
      },
      starts: 1,
    },
  ])(
    "retains the armed hold on $failed failure without releasing it",
    async ({ configure, starts }) => {
      configure();
      const prepared = await prepareHermesSnapshotIntegrity("alpha", () => sandbox);
      await expect(prepared.begin(archive)).rejects.toThrow(/failed/);
      expect(actions()).toContain("arm");
      expect(actions()).not.toContain("release");
      expect(() => prepared.wrapRestoreCommand("copy")).toThrow("hold");
      expect(mocks.startSandbox).toHaveBeenCalledTimes(starts);
    },
  );

  it("checks replacement resource after restart before authorizing copy", async () => {
    mocks.startSandbox.mockImplementation(async () => {
      mocks.resolveTarget.mockReturnValue({
        providerId: "provider-a",
        resourceHandle: "replacement-2",
      });
      return { kind: "accepted" };
    });
    await expect(begin()).rejects.toThrow("identity changed");
    expect(actions()).not.toContain("wait");
  });

  it("does not discover a running resource while it is stopped", async () => {
    mocks.stopSandbox.mockImplementation(async () => {
      mocks.resolveTarget.mockImplementation(() => {
        throw new Error("running container unavailable");
      });
      return { kind: "accepted" };
    });
    mocks.startSandbox.mockImplementation(async () => {
      mocks.resolveTarget.mockReturnValue({
        providerId: "provider-a",
        resourceHandle: "replacement-1",
      });
      return { kind: "accepted" };
    });
    await expect(begin()).resolves.toHaveProperty("release");
  });

  it("retains the hold when publication fails and keeps private output out of errors", async () => {
    const prepared = await begin();
    mocks.execute.mockImplementation(({ command }) =>
      result("", action(command) === "publish" ? 1 : 0),
    );
    await expect(prepared.publish(inputs)).rejects.toThrow(
      "Hermes snapshot integrity publication failed",
    );
    expect(actions()).not.toContain("release");
  });

  it("refuses release if startup dies after publication", async () => {
    const prepared = await begin();
    await prepared.publish(inputs);
    mocks.execute.mockReturnValue(result("", 1));
    await expect(prepared.release()).rejects.toThrow("maintenance check failed");
    expect(actions()).not.toContain("release");
  });
});
