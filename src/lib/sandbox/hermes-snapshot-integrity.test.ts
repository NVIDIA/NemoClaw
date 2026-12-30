// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxEntry } from "../state/registry/types";
import type { OpenShellRuntimeSelection } from "../adapters/openshell/runtime-selection";
import { managedImageRuntimeIdentity } from "../onboard/managed-image/agents";
import {
  prepareHermesSnapshotIntegrity as prepareIntegrity,
  type SnapshotTargetResolver,
} from "./hermes-snapshot-integrity";

const mocks = vi.hoisted(() => ({
  resolveTarget: vi.fn(),
  execute: vi.fn(),
  executeAsSandboxUser: vi.fn(),
  requireProvider: vi.fn(),
  startSandbox: vi.fn(),
  stopSandbox: vi.fn(),
  lifecycle: vi.fn(),
  probe: vi.fn(),
  completion: vi.fn(),
}));
vi.mock("../adapters/sandbox/ordinary-command", () => ({
  executeOrdinarySandboxArgvCommand: (name: string, command: string[], ...rest: unknown[]) =>
    (command[0] === "curl" ? mocks.probe : mocks.completion)(name, command, ...rest),
}));
vi.mock("../onboard/runtime-provider/current", () => ({ CURRENT_RUNTIME_PROVIDER_BUNDLES: [] }));
vi.mock("../onboard/runtime-provider/registry", () => ({
  requireRuntimeProviderBundleForSandbox: mocks.requireProvider,
}));
vi.mock("../adapters/openshell/sandbox-lifecycle-sdk", () => ({
  createSdkOpenShellSandboxStateLifecycle: mocks.lifecycle,
}));
vi.mock("./privileged-exec", () => ({ registeredSandboxNames: () => ["alpha"] }));

const healthProbe = { url: "http://localhost:8642/health", port: 8642, timeout_seconds: 90 };
const prepareHermesSnapshotIntegrity = (
  name: string,
  resolve: SnapshotTargetResolver,
  selection?: OpenShellRuntimeSelection,
) => prepareIntegrity(name, resolve, healthProbe, selection);
const probeResponse = (stdout = '{"status":"ok"}', exitCode = 0) => ({
  status: exitCode,
  stdout,
  stderr: "",
});
const owner = managedImageRuntimeIdentity("hermes");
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
  afterEach(() => vi.useRealTimers());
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
            ? "hermes-snapshot-maintenance-v2\n"
            : "",
      ),
    );
    mocks.executeAsSandboxUser.mockReturnValue(result("updated=1\n"));
    mocks.lifecycle.mockReturnValue(mocks);
    mocks.stopSandbox.mockResolvedValue({ kind: "accepted" });
    mocks.startSandbox.mockResolvedValue({ kind: "accepted" });
    mocks.probe.mockResolvedValue(probeResponse());
    mocks.completion.mockResolvedValue(probeResponse(""));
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
    expect(mocks.executeAsSandboxUser).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sandboxUser: `${owner.uid}:${owner.gid}`,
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
          "restore",
          armed.command[4],
          archive,
          "exec /opt/hermes/.venv/bin/python -I /usr/local/lib/nemoclaw/hermes-runtime-config-guard.py" +
            " write-config --hermes-dir /sandbox/.hermes" +
            ` --expected-config-sha256 ${inputs.configSha256}` +
            ` --restore-snapshot-env-sha256 ${inputs.envSha256}`,
        ],
      }),
    );
    const published = actions().indexOf("publish");
    expect(mocks.executeAsSandboxUser.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.execute.mock.invocationCallOrder[published]!,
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

  it("retains the hold when the owner write fails and keeps private output out of errors", async () => {
    const prepared = await begin();
    mocks.executeAsSandboxUser.mockReturnValue(result("", 1));
    await expect(prepared.publish(inputs)).rejects.toThrow(
      /^Hermes snapshot integrity publication failed; (?!.*private diagnostics)/,
    );
    expect(actions()).not.toContain("publish");
    expect(actions()).not.toContain("release");
  });

  it("retains the hold when root cannot record the publication", async () => {
    const prepared = await begin();
    mocks.execute.mockImplementation(({ command }) =>
      result("", action(command) === "publish" ? 1 : 0),
    );
    await expect(prepared.publish(inputs)).rejects.toThrow("maintenance publish failed");
    expect(actions()).not.toContain("release");
  });

  it("refuses release if startup dies after publication", async () => {
    const prepared = await begin();
    await prepared.publish(inputs);
    mocks.execute.mockReturnValue(result("", 1));
    await expect(prepared.release()).rejects.toThrow("maintenance check failed");
    expect(actions()).not.toContain("release");
  });

  it("keeps post-restore writers pending until released native startup is healthy", async () => {
    const prepared = await begin();
    await prepared.publish(inputs);
    await prepared.release();
    let finishProbe!: (value: ReturnType<typeof probeResponse>) => void;
    mocks.probe.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishProbe = resolve;
        }),
    );
    const writeRestoredCredential = vi.fn();
    const verification = prepared.assertReleased().then(writeRestoredCredential);
    try {
      await vi.waitFor(() => {
        expect(
          mocks.probe.mock.calls.length + writeRestoredCredential.mock.calls.length,
        ).toBeGreaterThan(0);
      });
      expect(writeRestoredCredential).not.toHaveBeenCalled();
      expect(mocks.probe).toHaveBeenCalledOnce();
      finishProbe(probeResponse());
      await verification;
      expect(writeRestoredCredential).toHaveBeenCalledOnce();
      expect(actions().at(-1)).toBe("verify-release");
    } finally {
      finishProbe?.(probeResponse());
      await verification;
    }
  });

  it("observes a prepared unregistered target through its selected gateway, environment and API port", async () => {
    const selection = {
      gatewayName: "selected-gateway",
      workspace: "default",
      localTlsDir: "/fixture/tls",
    };
    const env = {
      OPENSHELL_GATEWAY: selection.gatewayName,
      OPENSHELL_LOCAL_TLS_DIR: selection.localTlsDir,
    };
    const prepared = await prepareHermesSnapshotIntegrity(
      "alpha",
      () => ({ ...sandbox, hermesApiPort: 8647 }),
      selection,
    );
    await prepared.begin(archive, env);
    await prepared.publish(inputs);
    await prepared.release();
    await prepared.assertReleased();
    expect(mocks.probe).toHaveBeenCalledExactlyOnceWith(
      "alpha",
      ["curl", "-sf", "--max-time", "3", "http://localhost:8647/health"],
      expect.any(Number),
      {
        gatewayName: selection.gatewayName,
        runtimeSelection: selection,
        runtimeEnv: env,
        honorCallerTimeout: true,
      },
    );
    expect(mocks.probe.mock.calls[0][2]).toBeLessThanOrEqual(5_000);
    const before = actions().filter((value) => value === "verify-release").length;
    await prepared.assertReleased();
    expect(mocks.probe).toHaveBeenCalledOnce();
    expect(actions().filter((value) => value === "verify-release")).toHaveLength(before + 1);
  });

  it("retries only read-only unhealthy observations within the original readiness budget", async () => {
    vi.useFakeTimers();
    const prepared = await begin();
    await prepared.publish(inputs);
    await prepared.release();
    mocks.probe
      .mockResolvedValueOnce(probeResponse('{"status":"ok"}', 1))
      .mockResolvedValueOnce(probeResponse("not ready"))
      .mockRejectedValueOnce(new Error("transport unavailable"))
      .mockResolvedValueOnce(probeResponse("ok"));
    const verification = prepared.assertReleased();
    await vi.runAllTimersAsync();
    await expect(verification).resolves.toBeUndefined();
    expect(mocks.probe).toHaveBeenCalledTimes(4);
    expect(mocks.startSandbox).toHaveBeenCalledOnce();
    expect(actions().filter((value) => value === "release")).toHaveLength(1);
  });

  it("waits for the entrypoint to finish startup after the API is healthy", async () => {
    vi.useFakeTimers();
    const prepared = await begin();
    await prepared.publish(inputs);
    await prepared.release();
    mocks.completion.mockResolvedValueOnce(probeResponse("", 1));
    const verification = prepared.assertReleased();
    await vi.runAllTimersAsync();
    await expect(verification).resolves.toBeUndefined();
    expect(mocks.completion).toHaveBeenCalledTimes(2);
    expect(mocks.completion.mock.calls[0]![1].at(-1)).toContain("hermes-startup-completion.py");
  });

  it.each([
    {
      name: "resource",
      mutate: () =>
        mocks.resolveTarget.mockReturnValue({
          providerId: "provider-a",
          resourceHandle: "replacement-2",
        }),
    },
    { name: "released generation", mutate: () => mocks.execute.mockReturnValue(result("", 1)) },
  ])("rejects a changed $name even when the API responds healthy", async ({ mutate }) => {
    const prepared = await begin();
    await prepared.publish(inputs);
    await prepared.release();
    mocks.probe.mockImplementation(async () => {
      mutate();
      return probeResponse();
    });
    await expect(prepared.assertReleased()).rejects.toThrow(
      /identity changed|verify-release failed/,
    );
  });

  it("rejects an allocated API port change before probing the restored target", async () => {
    let entry = sandbox;
    const prepared = await prepareHermesSnapshotIntegrity("alpha", () => entry);
    await prepared.begin(archive);
    await prepared.publish(inputs);
    await prepared.release();
    entry = { ...sandbox, hermesApiPort: 8647 };
    await expect(prepared.assertReleased()).rejects.toThrow("identity changed");
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("does not reset the declared startup deadline after an unhealthy release", async () => {
    vi.useFakeTimers();
    const prepared = await begin();
    await prepared.publish(inputs);
    await prepared.release();
    mocks.probe.mockResolvedValue(probeResponse("", 1));
    const verification = expect(prepared.assertReleased()).rejects.toThrow("did not become ready");
    await vi.advanceTimersByTimeAsync(90_000);
    await verification;
    const calls = mocks.probe.mock.calls.length;
    expect(calls).toBeGreaterThan(1);
    expect(mocks.probe.mock.calls.every((call) => call[2] > 0 && call[2] <= 5_000)).toBe(true);
    await expect(prepared.assertReleased()).rejects.toThrow("did not become ready");
    expect(mocks.probe).toHaveBeenCalledTimes(calls);
  });

  it("rejects health observed after the original release deadline", async () => {
    vi.useFakeTimers();
    const prepared = await begin();
    await prepared.publish(inputs);
    await prepared.release();
    mocks.probe.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 90_001);
      return probeResponse();
    });
    await expect(prepared.assertReleased()).rejects.toThrow("deadline expired");
    expect(mocks.probe).toHaveBeenCalledOnce();
  });
});
