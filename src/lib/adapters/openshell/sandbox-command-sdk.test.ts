// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureManagedGatewayStateRoot } from "../../onboard/gateway/state-dir";
import { writeDockerDriverGatewayBinding } from "../../onboard/gateway/state-dir";
import { connectManagedOpenShellSdk } from "./sdk";
import { createSdkOpenShellSandboxCommandExecutor } from "./sandbox-command-sdk";
import { wrapSandboxCommandWithDeadline } from "./sandbox-command-deadline";

const roots: string[] = [];
const request = (timeoutSeconds = 120) =>
  ({
    sandboxName: "alpha",
    target: { kind: "named" as const, gatewayName: "nemoclaw" },
    command: ["/usr/local/bin/openclaw", "skills", "list"],
    timeoutSeconds,
  }) as const;

function tlsBundle(): string {
  const stateDir = fs.mkdtempSync(path.join(import.meta.dirname, ".nemoclaw-sdk-test-"));
  roots.push(stateDir);
  ensureManagedGatewayStateRoot({
    gatewayName: "nemoclaw-9443",
    gatewayPort: 9443,
    stateDir,
  });
  fs.mkdirSync(path.join(stateDir, "tls", "client"), { mode: 0o700, recursive: true });
  fs.writeFileSync(path.join(stateDir, "tls", "ca.crt"), "ca");
  fs.writeFileSync(path.join(stateDir, "tls", "client", "tls.crt"), "cert");
  fs.writeFileSync(path.join(stateDir, "tls", "client", "tls.key"), "key");
  return stateDir;
}

function unmarkedDefaultTlsBundle(): { homeDir: string; stateDir: string } {
  const homeDir = fs.mkdtempSync(path.join(import.meta.dirname, ".nemoclaw-sdk-default-test-"));
  roots.push(homeDir);
  const stateDir = path.join(homeDir, ".local", "state", "nemoclaw", "openshell-docker-gateway");
  fs.mkdirSync(path.join(stateDir, "tls", "client"), { mode: 0o700, recursive: true });
  fs.writeFileSync(path.join(stateDir, "tls", "ca.crt"), "ca");
  fs.writeFileSync(path.join(stateDir, "tls", "client", "tls.crt"), "cert");
  fs.writeFileSync(path.join(stateDir, "tls", "client", "tls.key"), "key");
  return { homeDir, stateDir };
}

function externalTlsBundle(port = 9443): { declaration: string; stateDir: string } {
  const stateDir = fs.mkdtempSync(path.join(import.meta.dirname, ".nemoclaw-sdk-external-test-"));
  roots.push(stateDir);
  fs.mkdirSync(path.join(stateDir, "tls", "client"), { mode: 0o700, recursive: true });
  fs.writeFileSync(path.join(stateDir, "tls", "ca.crt"), "ca");
  fs.writeFileSync(path.join(stateDir, "tls", "client", "tls.crt"), "cert");
  fs.writeFileSync(path.join(stateDir, "tls", "client", "tls.key"), "key");
  const declaration = path.join(stateDir, "gateway-management.json");
  fs.writeFileSync(
    declaration,
    JSON.stringify({
      version: 1,
      mode: "externally-supervised",
      endpoint: `https://127.0.0.1:${String(port)}`,
      stateDir,
      supervisor: {
        kind: "systemd-system",
        serviceName: "openshell-gateway.service",
        execPath: "/usr/local/bin/openshell-gateway",
      },
      requiredCapabilities: ["gateway.health", "sandbox.exec"],
    }),
  );
  return { declaration, stateDir };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { force: true, recursive: true });
});

describe("OpenShell SDK sandbox command executor", () => {
  it("connects to a marked managed gateway with its local mTLS identity", async () => {
    const stateDir = tlsBundle();
    const connect = vi.fn().mockResolvedValue({ sandbox: {} });

    await connectManagedOpenShellSdk(
      { kind: "named", gatewayName: "nemoclaw-9443" },
      {
        env: { NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR: stateDir },
        homeDir: "/unused",
        loadSdk: async () => ({ OpenShellClient: { connect } }),
      },
    );

    expect(connect).toHaveBeenCalledWith({
      gateway: "https://127.0.0.1:9443",
      caCert: Buffer.from("ca"),
      clientCert: Buffer.from("cert"),
      clientKey: Buffer.from("key"),
    });

    const homeDir = fs.mkdtempSync(path.join(import.meta.dirname, ".nemoclaw-sdk-binding-test-"));
    roots.push(homeDir);
    writeDockerDriverGatewayBinding(homeDir, 9443, {
      stateDir,
      dockerNetworkName: "custom-network",
    });
    connect.mockClear();
    await connectManagedOpenShellSdk(
      { kind: "named", gatewayName: "nemoclaw-9443" },
      {
        env: {},
        homeDir,
        loadSdk: async () => ({ OpenShellClient: { connect } }),
      },
    );
    expect(connect).toHaveBeenCalledExactlyOnceWith({
      gateway: "https://127.0.0.1:9443",
      caCert: Buffer.from("ca"),
      clientCert: Buffer.from("cert"),
      clientKey: Buffer.from("key"),
    });
  });

  it("connects to the owner-private canonical default state created before markers", async () => {
    const { homeDir } = unmarkedDefaultTlsBundle();
    const connect = vi.fn().mockResolvedValue({ sandbox: {} });

    await connectManagedOpenShellSdk(
      { kind: "named", gatewayName: "nemoclaw" },
      {
        env: { HOME: homeDir },
        homeDir,
        loadSdk: async () => ({ OpenShellClient: { connect } }),
      },
    );

    expect(connect).toHaveBeenCalledWith({
      gateway: "https://127.0.0.1:8080",
      caCert: Buffer.from("ca"),
      clientCert: Buffer.from("cert"),
      clientKey: Buffer.from("key"),
    });
  });

  it("rejects an unmarked explicit gateway state override", async () => {
    const { stateDir } = unmarkedDefaultTlsBundle();

    await expect(
      connectManagedOpenShellSdk(
        { kind: "named", gatewayName: "nemoclaw" },
        {
          env: { NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR: stateDir },
          homeDir: "/unused",
          loadSdk: async () => ({ OpenShellClient: { connect: vi.fn() } }),
        },
      ),
    ).rejects.toThrow(/managed gateway state root marker/u);
    const homeDir = fs.mkdtempSync(
      path.join(import.meta.dirname, ".nemoclaw-sdk-unmarked-binding-"),
    );
    roots.push(homeDir);
    writeDockerDriverGatewayBinding(homeDir, 8080, {
      stateDir,
      dockerNetworkName: "custom-network",
    });
    await expect(
      connectManagedOpenShellSdk(
        { kind: "named", gatewayName: "nemoclaw" },
        { env: {}, homeDir, loadSdk: async () => ({ OpenShellClient: { connect: vi.fn() } }) },
      ),
    ).rejects.toThrow(/managed gateway state root marker/u);
  });

  it.each([false, true])(
    "connects to an unmarked externally supervised gateway with explicit state override=%s (#12389)",
    async (explicitOverride) => {
      const { declaration, stateDir } = externalTlsBundle();
      const connect = vi.fn().mockResolvedValue({ sandbox: {} });

      await connectManagedOpenShellSdk(
        { kind: "named", gatewayName: "nemoclaw-9443" },
        {
          env: {
            NEMOCLAW_GATEWAY_MANAGEMENT: declaration,
            ...(explicitOverride ? { NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR: stateDir } : {}),
          },
          homeDir: "/unused",
          loadSdk: async () => ({ OpenShellClient: { connect } }),
        },
      );

      expect(connect).toHaveBeenCalledWith({
        gateway: "https://127.0.0.1:9443",
        caCert: Buffer.from("ca"),
        clientCert: Buffer.from("cert"),
        clientKey: Buffer.from("key"),
      });
    },
  );

  it("rejects a public externally supervised gateway state root (#12389)", async () => {
    const { declaration, stateDir } = externalTlsBundle();
    fs.chmodSync(stateDir, 0o755);
    const connect = vi.fn();

    await expect(
      connectManagedOpenShellSdk(
        { kind: "named", gatewayName: "nemoclaw-9443" },
        {
          env: { NEMOCLAW_GATEWAY_MANAGEMENT: declaration },
          loadSdk: async () => ({ OpenShellClient: { connect } }),
        },
      ),
    ).rejects.toThrow(/mode 0700/u);
    expect(connect).not.toHaveBeenCalled();
  });

  it("rejects an external declaration for a different gateway port (#12389)", async () => {
    const { declaration, stateDir } = externalTlsBundle(9444);
    const connect = vi.fn();

    await expect(
      connectManagedOpenShellSdk(
        { kind: "named", gatewayName: "nemoclaw-9443" },
        {
          env: {
            NEMOCLAW_GATEWAY_MANAGEMENT: declaration,
            NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR: stateDir,
          },
          loadSdk: async () => ({ OpenShellClient: { connect } }),
        },
      ),
    ).rejects.toThrow(/gateway declaration.*selected gateway/u);
    expect(connect).not.toHaveBeenCalled();
  });

  it("rejects a state override that differs from the external declaration (#12389)", async () => {
    const { declaration } = externalTlsBundle();
    const connect = vi.fn();

    await expect(
      connectManagedOpenShellSdk(
        { kind: "named", gatewayName: "nemoclaw-9443" },
        {
          env: {
            NEMOCLAW_GATEWAY_MANAGEMENT: declaration,
            NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR: "/home/ubuntu/other-gateway",
          },
          loadSdk: async () => ({ OpenShellClient: { connect } }),
        },
      ),
    ).rejects.toThrow(/gateway declaration.*state directory override/u);
    expect(connect).not.toHaveBeenCalled();
  });

  it("streams native output and preserves the exit status", async () => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let receivedOptions: unknown;
    const execStream = vi.fn(async function* (
      _name: string,
      _command: string[],
      options?: unknown,
    ) {
      receivedOptions = options;
      yield { stream: "stdout" as const, data: Buffer.from("native out\n") };
      yield { stream: "stderr" as const, data: Buffer.from("native err\n") };
      yield { type: "exit" as const, exitCode: 7 };
    });
    const executor = createSdkOpenShellSandboxCommandExecutor({
      connect: async () => ({
        sandbox: { execStream },
      }),
      stdout: (data) => stdout.push(data),
      stderr: (data) => stderr.push(data),
    });

    const completion = await executor.runStreaming(request());
    expect(completion.outcome).toEqual({ kind: "completed", exitCode: 7 });
    expect(Buffer.concat(stdout).toString()).toBe("native out\n");
    expect(Buffer.concat(stderr).toString()).toBe("native err\n");
    expect(receivedOptions).toMatchObject({
      noLoginShell: true,
      timeoutSecs: 120,
    });
    expect(execStream.mock.calls[0]?.[1]).toEqual(
      wrapSandboxCommandWithDeadline(request().command, 120),
    );
    completion.release();
  });

  it("reports the optional SDK package as unavailable", async () => {
    const executor = createSdkOpenShellSandboxCommandExecutor({
      connect: vi
        .fn()
        .mockRejectedValue(
          new Error("Cannot find package '@nvidia/openshell-sdk' imported from /app/skill.js"),
        ),
    });

    const completion = await executor.runStreaming(request());
    expect(completion.outcome).toMatchObject({
      kind: "failed",
      error: { kind: "unavailable" },
    });
    completion.release();
  });

  it("cancels an in-flight connect signal and closes a late-resolving SDK client on abort", async () => {
    let connectSignal: AbortSignal | undefined;
    let resolveConnect!: () => void;
    const close = vi.fn().mockResolvedValue(undefined);
    const execStream = vi.fn(async function* () {
      yield { type: "exit" as const, exitCode: 0 };
    });
    const executor = createSdkOpenShellSandboxCommandExecutor({
      connect: (_target, signal) => {
        connectSignal = signal;
        return new Promise((resolve) => {
          resolveConnect = () => resolve({ sandbox: { execStream }, close });
        });
      },
    });

    const controller = new AbortController();
    const pending = executor.runStreaming({ ...request(), signal: controller.signal });
    controller.abort();
    const completion = await pending;

    expect(completion.outcome).toMatchObject({
      kind: "failed",
      error: { kind: "cancelled" },
    });
    expect(connectSignal?.aborted).toBe(true);
    expect(execStream).not.toHaveBeenCalled();

    resolveConnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
    completion.release();
  });

  it("bounds hanging client.close() after cancellation and returns the cancelled outcome", async () => {
    const close = vi.fn(() => new Promise<void>(() => {}));
    const onCleanupTimeout = vi.fn();
    const executor = createSdkOpenShellSandboxCommandExecutor({
      closeTimeoutMs: 25,
      onCleanupTimeout,
      connect: async () => ({
        sandbox: {
          execStream: () => ({
            [Symbol.asyncIterator]: () => ({
              next: () => new Promise<never>(() => {}),
              return: async () => ({ done: true as const, value: undefined }),
            }),
          }),
        },
        close,
      }),
    });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 15);
    const completion = await executor.runStreaming({ ...request(), signal: controller.signal });

    expect(completion.outcome).toMatchObject({
      kind: "failed",
      error: { kind: "cancelled" },
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(onCleanupTimeout).toHaveBeenCalledWith(
      "OpenShell SDK client close timed out after 25ms.",
    );
    completion.release();
  });
});
