// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import path from "node:path";

import type fs from "node:fs";

import { describe, expect, it, vi } from "vitest";

import {
  NEMOCLAW_OPENSHELL_GATEWAY_USER_SERVICE_MARKER,
  getTrustedActiveLinuxOpenShellGatewayUserServiceRuntimeEvidence,
} from "../docker-driver-gateway-service";

import {
  NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV,
  gatewayIdForStateDir,
} from "./process-environment";
import {
  resolveOwnedManagedServiceGatewayRuntimeProviderId,
  type ManagedServiceRuntimeOwnershipDeps,
  type ManagedServiceRuntimeOwnershipOptions,
} from "./managed-service-runtime-ownership";

const STATE_DIR = "/home/nvidia/.local/state/nemoclaw/openshell-docker-gateway";
const GATEWAY_BIN = "/usr/bin/openshell-gateway";
const STARTED_AT_MS = Date.parse("2026-12-18T10:00:00Z");

function makeOptions(
  overrides: Partial<ManagedServiceRuntimeOwnershipOptions> = {},
): ManagedServiceRuntimeOwnershipOptions {
  return {
    gatewayName: "nemoclaw",
    gatewayPort: 8080,
    stateDir: STATE_DIR,
    platform: "linux",
    uid: 1000,
    ...overrides,
  };
}

function makeEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const base: Record<string, string | undefined> = {
    OPENSHELL_DRIVERS: "docker",
    OPENSHELL_SERVER_PORT: "8080",
    OPENSHELL_GRPC_ENDPOINT: "https://127.0.0.1:8080",
    OPENSHELL_DB_URL: `sqlite:${path.join(STATE_DIR, "openshell.db")}`,
    [NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV]: gatewayIdForStateDir(STATE_DIR),
    ...overrides,
  };
  return Object.fromEntries(
    Object.entries(base).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function makeDeps(
  overrides: Partial<ManagedServiceRuntimeOwnershipDeps> = {},
  envOverrides: Record<string, string | undefined> = {},
): ManagedServiceRuntimeOwnershipDeps {
  return {
    loadDeclaration: () => ({ ok: true, declaration: null, source: null }),
    getServiceRuntimeEvidence: () => ({
      pid: 4242,
      executablePath: GATEWAY_BIN,
      startedAtMs: STARTED_AT_MS,
    }),
    readProcessUid: () => 1000,
    readProcessExecutable: () => GATEWAY_BIN,
    readProcessEnvironment: () => makeEnv(envOverrides),
    normalizeExecutablePath: (filePath) => filePath,
    ...overrides,
  };
}

describe("managed-service gateway runtime ownership", () => {
  it("resolves docker from a trusted active Linux systemd gateway on default Docker", () => {
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions({ requireDefaultDockerDaemon: true }),
        makeDeps(),
      ),
    ).toBe("docker");

    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions({ requireDefaultDockerDaemon: true }),
        makeDeps({}, { DOCKER_HOST: "unix:///var/run/docker.sock" }),
      ),
    ).toBe("docker");
  });

  it("allows un-authored recovery only when the service predates the failure by more than 1s", () => {
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions({ recoveryRecordedAt: "2026-12-18T10:00:02.000Z" }),
        makeDeps(),
      ),
    ).toBe("docker");

    // 1-second timestamp truncation boundary must fail closed.
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions({ recoveryRecordedAt: "2026-12-18T10:00:01.000Z" }),
        makeDeps(),
      ),
    ).toBeNull();

    // Service restarted after the failure cannot establish prior runtime ownership.
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions({ recoveryRecordedAt: "2026-12-18T09:59:59.000Z" }),
        makeDeps(),
      ),
    ).toBeNull();

    // Missing start timestamp fails closed for un-authored recovery.
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions({ recoveryRecordedAt: "2026-12-18T10:05:00.000Z" }),
        makeDeps({
          getServiceRuntimeEvidence: () => ({
            pid: 4242,
            executablePath: GATEWAY_BIN,
            startedAtMs: null,
          }),
        }),
      ),
    ).toBeNull();
  });

  it("refuses non-default DOCKER_HOST when default Docker authority is required", () => {
    const customDockerDeps = makeDeps({}, { DOCKER_HOST: "unix:///tmp/custom-docker.sock" });

    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions({ requireDefaultDockerDaemon: true }),
        customDockerDeps,
      ),
    ).toBeNull();
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions({ recoveryRecordedAt: "2026-12-18T10:05:00.000Z" }),
        customDockerDeps,
      ),
    ).toBeNull();
  });

  it("refuses non-Linux platforms, non-default ports, and externally supervised gateways", () => {
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions({ platform: "darwin" }),
        makeDeps(),
      ),
    ).toBeNull();
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions({ gatewayName: "nemoclaw-8081", gatewayPort: 8081 }),
        makeDeps(),
      ),
    ).toBeNull();
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions(),
        makeDeps({
          loadDeclaration: () => ({
            ok: true,
            source: "file",
            declaration: {
              version: 1,
              mode: "externally-supervised",
              endpoint: "https://127.0.0.1:8080",
              stateDir: STATE_DIR,
              supervisor: {
                kind: "systemd-system",
                serviceName: "openshell-gateway",
                execPath: GATEWAY_BIN,
              },
              requiredCapabilities: [],
            },
          }),
        }),
      ),
    ).toBeNull();
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions(),
        makeDeps({
          loadDeclaration: () => ({ ok: false, reason: "invalid declaration" }),
        }),
      ),
    ).toBeNull();
  });

  it("refuses foreign UID, mismatched/deleted executable, or PID recycling across env read", () => {
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions(),
        makeDeps({ readProcessUid: () => 2000 }),
      ),
    ).toBeNull();
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions(),
        makeDeps({ readProcessExecutable: () => `${GATEWAY_BIN} (deleted)` }),
      ),
    ).toBeNull();
    const readProcessExecutable = vi
      .fn<NonNullable<ManagedServiceRuntimeOwnershipDeps["readProcessExecutable"]>>()
      .mockReturnValueOnce(GATEWAY_BIN)
      .mockReturnValueOnce("/usr/bin/other");
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions(),
        makeDeps({ readProcessExecutable }),
      ),
    ).toBeNull();
  });

  it("refuses mismatched state directory, port, or portable/mixed driver environments", () => {
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions(),
        makeDeps({}, { OPENSHELL_DB_URL: "sqlite:/other/state/openshell.db" }),
      ),
    ).toBeNull();
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions(),
        makeDeps({}, { OPENSHELL_SERVER_PORT: "8081" }),
      ),
    ).toBeNull();
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions(),
        makeDeps({}, { OPENSHELL_GRPC_ENDPOINT: "https://127.0.0.1:8081" }),
      ),
    ).toBeNull();
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions(),
        makeDeps({}, { NETAVARK_FW: "iptables" }),
      ),
    ).toBeNull();
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions(),
        makeDeps({}, { OPENSHELL_PODMAN_SOCKET: "/run/user/1000/podman/podman.sock" }),
      ),
    ).toBeNull();
  });

  it("identifies podman when the managed service explicitly runs OPENSHELL_DRIVERS=podman", () => {
    expect(
      resolveOwnedManagedServiceGatewayRuntimeProviderId(
        makeOptions(),
        makeDeps({}, { OPENSHELL_DRIVERS: "podman" }),
      ),
    ).toBe("podman");
  });

  it("reads trusted active Linux systemd gateway identity and UTC start timestamp atomically (#14323)", () => {
    const home = "/home/nvidia";
    const servicePath = `${home}/.config/systemd/user/nemoclaw-openshell-gateway.service`;
    const gatewayBin = `${home}/.local/bin/openshell-gateway`;
    const nonSymlinkStat = (() => ({
      isSymbolicLink: () => false,
    })) as unknown as typeof fs.lstatSync;
    const showLine = (fragment: string, execPath: string) =>
      `FragmentPath=${fragment}\nExecStart={ path=${execPath} ; argv[]=${execPath} ; ignore_errors=no }`;
    const spawnOk = (stdout: string) => ({ status: 0, stdout, stderr: "" });
    const spawnSyncImpl = vi.fn(() =>
      spawnOk(
        [
          showLine(servicePath, gatewayBin),
          "ActiveState=active",
          "MainPID=4242",
          "ExecMainStartTimestamp=Fri 2026-12-18 10:00:00 UTC",
        ].join("\n"),
      ),
    );

    expect(
      getTrustedActiveLinuxOpenShellGatewayUserServiceRuntimeEvidence({
        commandExists: (command) => command === "systemctl",
        env: { HOME: home },
        existsSync: (candidate) => candidate === servicePath,
        home,
        lstatSync: nonSymlinkStat,
        platform: "linux",
        readFileSync: () => `# ${NEMOCLAW_OPENSHELL_GATEWAY_USER_SERVICE_MARKER}\n`,
        spawnSyncImpl,
      }),
    ).toEqual({
      pid: 4242,
      executablePath: gatewayBin,
      startedAtMs: Date.parse("2026-12-18T10:00:00Z"),
    });
    expect(spawnSyncImpl).toHaveBeenCalledWith(
      "systemctl",
      [
        "--user",
        "show",
        "nemoclaw-openshell-gateway",
        "--property=FragmentPath",
        "--property=ExecStart",
        "--property=ActiveState",
        "--property=MainPID",
        "--property=ExecMainStartTimestamp",
      ],
      expect.objectContaining({
        env: expect.objectContaining({ LC_ALL: "C", TZ: "UTC" }),
      }),
    );

    // Invalid calendar timestamp yields null startedAtMs while keeping live identity.
    const invalidTsSpawn = vi.fn(() =>
      spawnOk(
        [
          showLine(servicePath, gatewayBin),
          "ActiveState=active",
          "MainPID=4242",
          "ExecMainStartTimestamp=Sun 2026-02-31 10:00:00 UTC",
        ].join("\n"),
      ),
    );
    expect(
      getTrustedActiveLinuxOpenShellGatewayUserServiceRuntimeEvidence({
        commandExists: (command) => command === "systemctl",
        env: { HOME: home },
        existsSync: (candidate) => candidate === servicePath,
        home,
        lstatSync: nonSymlinkStat,
        platform: "linux",
        readFileSync: () => `# ${NEMOCLAW_OPENSHELL_GATEWAY_USER_SERVICE_MARKER}\n`,
        spawnSyncImpl: invalidTsSpawn,
      }),
    ).toEqual({
      pid: 4242,
      executablePath: gatewayBin,
      startedAtMs: null,
    });
  });
});
