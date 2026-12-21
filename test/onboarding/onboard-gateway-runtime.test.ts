// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import { hasOpenShellVmDriverChildProcessFromPsOutput } from "../../src/lib/onboard/vm-driver-process.js";

const {
  areRequiredDockerDriverBinariesPresent,
  findReadableNvidiaCdiSpecFiles,
  getDockerDriverGatewayEnv,
  getDockerDriverGatewayRuntimeDriftFromSnapshot,
  getGatewayStartEnv,
  isDockerDriverGatewayPortListener,
  isLinuxDockerDriverGatewayEnabled,
  parseDockerCdiSpecDirs,
  shouldAllowOpenshellAboveBlueprintMax,
  shouldRequireDockerDriverEnv,
} = require("../../src/lib/onboard") as {
  areRequiredDockerDriverBinariesPresent: (
    platform?: NodeJS.Platform,
    binaries?: {
      gatewayBin?: string | null;
      sandboxBin?: string | null;
      computeDriverBin?: string | null;
      vmDriverBin?: string | null;
    },
    arch?: NodeJS.Architecture,
  ) => boolean;
  findReadableNvidiaCdiSpecFiles: (dirs: string[]) => string[];
  getDockerDriverGatewayEnv: (
    versionOutput?: string | null,
    platform?: NodeJS.Platform,
  ) => Record<string, string>;
  getDockerDriverGatewayRuntimeDriftFromSnapshot: (snapshot: {
    processEnv: Record<string, string> | null;
    processExe: string | null;
    desiredEnv: Record<string, string>;
    gatewayBin?: string | null;
  }) => { reason: string } | null;
  getGatewayStartEnv: () => Record<string, string>;
  isDockerDriverGatewayPortListener: (
    portCheck: {
      ok: boolean;
      process?: string;
      pid?: number | null;
    },
    opts?: {
      platform?: NodeJS.Platform;
      arch?: NodeJS.Architecture;
      gatewayBin?: string | null;
      isPidAliveFn?: (pid: number) => boolean;
      isDockerDriverGatewayProcessFn?: (pid: number, gatewayBin?: string | null) => boolean;
    },
  ) => boolean;
  isLinuxDockerDriverGatewayEnabled: (
    platform?: NodeJS.Platform,
    arch?: NodeJS.Architecture,
  ) => boolean;
  parseDockerCdiSpecDirs: (value?: string | null) => string[];
  shouldAllowOpenshellAboveBlueprintMax: (
    versionOutput?: string | null,
    platform?: NodeJS.Platform,
    env?: NodeJS.ProcessEnv,
  ) => boolean;
  shouldRequireDockerDriverEnv: (platform?: NodeJS.Platform) => boolean;
};

describe("onboard gateway runtime helpers", () => {
  it("models the OpenShell standalone gateway environment", () => {
    expect(isLinuxDockerDriverGatewayEnabled("linux")).toBe(true);
    expect(isLinuxDockerDriverGatewayEnabled("darwin", "arm64")).toBe(true);
    expect(isLinuxDockerDriverGatewayEnabled("darwin", "x64")).toBe(false);
    expect(isLinuxDockerDriverGatewayEnabled("win32")).toBe(false);
    const linuxEnv = getDockerDriverGatewayEnv("openshell 0.1.13", "linux");
    expect(linuxEnv.OPENSHELL_DRIVERS).toBe("docker");
    expect(linuxEnv.OPENSHELL_BIND_ADDRESS).toBe("127.0.0.1");
    expect(linuxEnv.OPENSHELL_GRPC_ENDPOINT).toBe("https://127.0.0.1:8080");
    expect(linuxEnv.OPENSHELL_LOCAL_TLS_DIR).toContain(
      path.join("nemoclaw", "openshell-docker-gateway", "tls"),
    );
    expect(linuxEnv.OPENSHELL_SSH_GATEWAY_HOST).toBe("127.0.0.1");
    expect(linuxEnv.OPENSHELL_CLUSTER_IMAGE).toBeUndefined();
    expect(linuxEnv.OPENSHELL_DOCKER_SUPERVISOR_IMAGE).toBe(
      "quay.io/ai-openshell/supervisor@sha256:ada21677d2a9c8eb5b7ae10bc626f354cd83e1c96cef7d314c407b4975353433",
    );

    const originalOverlayFix = process.env.NEMOCLAW_DISABLE_OVERLAY_FIX;
    process.env.NEMOCLAW_DISABLE_OVERLAY_FIX = "1";
    try {
      expect(getGatewayStartEnv()).toMatchObject({
        OPENSHELL_BIND_ADDRESS: "127.0.0.1",
        OPENSHELL_SERVER_PORT: "8080",
        OPENSHELL_SSH_GATEWAY_HOST: "127.0.0.1",
        OPENSHELL_SSH_GATEWAY_PORT: "8080",
      });
    } finally {
      if (originalOverlayFix === undefined) {
        delete process.env.NEMOCLAW_DISABLE_OVERLAY_FIX;
      } else {
        process.env.NEMOCLAW_DISABLE_OVERLAY_FIX = originalOverlayFix;
      }
    }
  });

  it("requires platform-specific standalone gateway binaries", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-driver-version-"));
    onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }));
    const driver = path.join(directory, "openshell-driver-docker");
    fs.writeFileSync(driver, '#!/bin/sh\necho "openshell-driver-docker 0.1.12"\n', {
      mode: 0o755,
    });
    expect(
      areRequiredDockerDriverBinariesPresent(
        "darwin",
        {
          computeDriverBin: driver,
          gatewayBin: "/tmp/openshell-gateway",
          sandboxBin: null,
          vmDriverBin: "/tmp/openshell-driver-vm",
        },
        "arm64",
      ),
    ).toBe(true);
    expect(
      areRequiredDockerDriverBinariesPresent("linux", {
        computeDriverBin: driver,
        gatewayBin: "/tmp/openshell-gateway",
        sandboxBin: null,
        vmDriverBin: null,
      }),
    ).toBe(false);
    expect(
      areRequiredDockerDriverBinariesPresent("linux", {
        computeDriverBin: driver,
        gatewayBin: "/tmp/openshell-gateway",
        sandboxBin: "/tmp/openshell-sandbox",
        vmDriverBin: null,
      }),
    ).toBe(true);
    expect(
      areRequiredDockerDriverBinariesPresent(
        "darwin",
        {
          computeDriverBin: driver,
          gatewayBin: "/tmp/openshell-gateway",
          sandboxBin: null,
          vmDriverBin: null,
        },
        "arm64",
      ),
    ).toBe(true);
    expect(
      areRequiredDockerDriverBinariesPresent(
        "darwin",
        {
          computeDriverBin: driver,
          gatewayBin: null,
          sandboxBin: "/tmp/openshell-sandbox",
          vmDriverBin: "/tmp/openshell-driver-vm",
        },
        "arm64",
      ),
    ).toBe(false);
    expect(
      areRequiredDockerDriverBinariesPresent(
        "darwin",
        {
          computeDriverBin: driver,
          gatewayBin: null,
          sandboxBin: null,
          vmDriverBin: null,
        },
        "arm64",
      ),
    ).toBe(false);
    expect(
      areRequiredDockerDriverBinariesPresent(
        "darwin",
        {
          computeDriverBin: driver,
          gatewayBin: null,
          sandboxBin: null,
        },
        "x64",
      ),
    ).toBe(true);
  });

  it("requires Docker-driver process env verification only where /proc is available", () => {
    expect(shouldRequireDockerDriverEnv("linux")).toBe(true);
    expect(shouldRequireDockerDriverEnv("darwin")).toBe(false);
    expect(shouldRequireDockerDriverEnv("win32")).toBe(false);
  });

  it("detects VM-driver children attached to a macOS standalone gateway", () => {
    const psOutput = [
      " 1000     1 /Users/me/.local/bin/openshell-gateway",
      " 1001  1000 /Users/me/.local/bin/openshell-driver-vm --bind-socket /tmp/compute.sock",
      " 1002  1001 /Users/me/.local/bin/openshell-driver-vm --internal-run-vm",
      " 1003  1000 /usr/bin/other-process",
    ].join("\n");
    expect(hasOpenShellVmDriverChildProcessFromPsOutput(1000, psOutput)).toBe(true);
    expect(hasOpenShellVmDriverChildProcessFromPsOutput(1001, psOutput)).toBe(true);
    expect(hasOpenShellVmDriverChildProcessFromPsOutput(1003, psOutput)).toBe(false);
  });

  it("detects stale Docker-driver gateway runtime state before reuse", () => {
    const desiredEnv = getDockerDriverGatewayEnv("openshell 0.1.13", "linux");
    const gatewayBin = process.execPath;

    expect(
      getDockerDriverGatewayRuntimeDriftFromSnapshot({
        processEnv: desiredEnv,
        processExe: gatewayBin,
        desiredEnv,
        gatewayBin,
      }),
    ).toBeNull();

    expect(
      getDockerDriverGatewayRuntimeDriftFromSnapshot({
        processEnv: {
          ...desiredEnv,
          OPENSHELL_DOCKER_SUPERVISOR_IMAGE: "ghcr.io/nvidia/openshell/supervisor:0.0.115",
        },
        processExe: gatewayBin,
        desiredEnv,
        gatewayBin,
      })?.reason,
    ).toContain("OPENSHELL_DOCKER_SUPERVISOR_IMAGE=");

    expect(
      getDockerDriverGatewayRuntimeDriftFromSnapshot({
        processEnv: {
          ...desiredEnv,
          OPENSHELL_BIND_ADDRESS: "0.0.0.0",
        },
        processExe: gatewayBin,
        desiredEnv,
        gatewayBin,
      })?.reason,
    ).toContain("OPENSHELL_BIND_ADDRESS=");

    expect(
      getDockerDriverGatewayRuntimeDriftFromSnapshot({
        processEnv: desiredEnv,
        processExe: `${gatewayBin} (deleted)`,
        desiredEnv,
        gatewayBin,
      })?.reason,
    ).toContain("replaced on disk");

    expect(
      getDockerDriverGatewayRuntimeDriftFromSnapshot({
        processEnv: null,
        processExe: gatewayBin,
        desiredEnv,
        gatewayBin,
      })?.reason,
    ).toContain("process environment");
  });

  it("reuses a healthy containerized-compat gateway whose parent is /usr/bin/docker (#4520)", () => {
    const desiredEnv = getDockerDriverGatewayEnv("openshell 0.1.13", "linux");

    // The compat gateway is a `docker run ... /opt/nemoclaw/openshell-gateway`
    // parent, so /proc/<pid>/exe is /usr/bin/docker. The runtime identity sets
    // driftGatewayBin=null to skip the executable comparison; with that null
    // preserved, a healthy compat gateway is NOT judged stale.
    expect(
      getDockerDriverGatewayRuntimeDriftFromSnapshot({
        processEnv: desiredEnv,
        processExe: "/usr/bin/docker",
        desiredEnv,
        gatewayBin: null,
      }),
    ).toBeNull();

    // Regression guard: if a caller coalesces the null back to the host binary
    // (the old `?? gatewayBin` bug), the same healthy gateway is falsely stale.
    expect(
      getDockerDriverGatewayRuntimeDriftFromSnapshot({
        processEnv: desiredEnv,
        processExe: "/usr/bin/docker",
        desiredEnv,
        gatewayBin: "/home/user/.local/bin/openshell-gateway",
      })?.reason,
    ).toMatch(/^executable=.* \(expected \/home\/user\/\.local\/bin\/openshell-gateway\)$/);
  });

  it("recognizes an existing Docker-driver gateway listener on Docker-driver platforms", () => {
    const opts = {
      platform: "linux" as NodeJS.Platform,
      isPidAliveFn: (pid: number) => pid === 1234,
      isDockerDriverGatewayProcessFn: (pid: number, gatewayBin?: string | null) =>
        pid === 1234 && gatewayBin === "/opt/openshell/openshell-gateway",
      gatewayBin: "/opt/openshell/openshell-gateway",
    };
    expect(
      isDockerDriverGatewayPortListener({ ok: false, process: "openshell", pid: 1234 }, opts),
    ).toBe(true);
    expect(
      isDockerDriverGatewayPortListener({ ok: false, process: "openshell-", pid: 1234 }, opts),
    ).toBe(true);
    expect(isDockerDriverGatewayPortListener({ ok: false, process: "node", pid: 1234 }, opts)).toBe(
      false,
    );
    expect(
      isDockerDriverGatewayPortListener(
        { ok: false, process: "openshell", pid: 1234 },
        { ...opts, platform: "darwin", arch: "arm64" },
      ),
    ).toBe(true);
    expect(
      isDockerDriverGatewayPortListener(
        { ok: false, process: "openshell", pid: 1234 },
        { ...opts, platform: "win32" },
      ),
    ).toBe(false);
    expect(
      isDockerDriverGatewayPortListener(
        { ok: false, process: "openshell", pid: 4321 },
        { ...opts, isPidAliveFn: () => false },
      ),
    ).toBe(false);
  });

  it("recognizes Docker CDI and rejects every above-maximum version", () => {
    expect(parseDockerCdiSpecDirs('["/etc/cdi","/var/run/cdi"]')).toEqual([
      "/etc/cdi",
      "/var/run/cdi",
    ]);
    expect(parseDockerCdiSpecDirs("")).toEqual([]);
    expect(
      shouldAllowOpenshellAboveBlueprintMax("openshell 0.0.40.dev1+gabcdef", "linux", {
        NEMOCLAW_OPENSHELL_CHANNEL: "dev",
      }),
    ).toBe(false);
    expect(
      shouldAllowOpenshellAboveBlueprintMax("openshell 0.0.40.dev1+gabcdef", "linux", {
        NEMOCLAW_OPENSHELL_CHANNEL: "auto",
      }),
    ).toBe(false);
    expect(
      shouldAllowOpenshellAboveBlueprintMax("openshell 0.0.40", "linux", {
        NEMOCLAW_OPENSHELL_CHANNEL: "dev",
      }),
    ).toBe(false);
  });

  it("requires readable NVIDIA CDI spec files, not just CDI directories", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-cdi-specs-"));
    try {
      const emptyDir = path.join(tmpDir, "empty");
      const cdiDir = path.join(tmpDir, "cdi");
      fs.mkdirSync(emptyDir);
      fs.mkdirSync(cdiDir);
      fs.writeFileSync(path.join(cdiDir, "unrelated.yaml"), "kind: example.com/device\n");
      expect(findReadableNvidiaCdiSpecFiles([emptyDir, cdiDir])).toEqual([]);

      const specPath = path.join(cdiDir, "gpu-devices.yaml");
      fs.writeFileSync(
        specPath,
        ["cdiVersion: 0.6.0", "kind: nvidia.com/gpu", "devices:", "  - name: all", ""].join("\n"),
      );
      expect(findReadableNvidiaCdiSpecFiles([emptyDir, cdiDir])).toEqual([specPath]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
