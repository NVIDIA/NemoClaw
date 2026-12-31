// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";

import {
  createOnboardOpenShellInstallBindings,
  ensureOpenshellForOnboard,
  type OpenShellInstallDeps,
  type OpenShellInstallResult,
} from "./openshell-install";

function makeDeps(overrides: Partial<OpenShellInstallDeps> = {}) {
  const installResult: OpenShellInstallResult = {
    installed: true,
    localBin: "/tmp/openshell",
    futureShellPathHint: null,
  };
  const deps: OpenShellInstallDeps = {
    isLinuxDockerDriverGatewayEnabled: () => false,
    resolveOpenShellGatewayBinary: () => "/tmp/openshell-gateway",
    resolveOpenShellSandboxBinary: () => "/tmp/openshell-sandbox",
    resolveOpenShellComputeDriverBinary: () => "/tmp/openshell-driver-docker",
    getOpenShellComputeDriverVersion: () => "0.1.12",
    isOpenshellInstalled: () => true,
    installOpenshell: vi.fn(() => installResult),
    getInstalledOpenshellVersion: () => "0.0.72",
    getBlueprintMinOpenshellVersion: () => "0.0.72",
    getBlueprintMaxOpenshellVersion: () => "0.0.72",
    runCaptureOpenshell: () => "openshell 0.0.72",
    shouldUseOpenshellDevChannel: () => false,
    isOpenshellDevVersion: () => false,
    versionGte: (a, b) =>
      a.localeCompare(b, undefined, {
        numeric: true,
        sensitivity: "base",
      }) >= 0,
    hasRequiredOpenshellMessagingFeatures: () => true,
    shouldAllowOpenshellAboveBlueprintMax: () => false,
    cliDisplayName: () => "nemoclaw",
    log: vi.fn(),
    error: vi.fn(),
    exit: (code: number): never => {
      throw new Error(`exit ${code}`);
    },
    platform: "linux",
    arch: "x64",
    ...overrides,
  };
  return deps;
}

describe("ensureOpenshellForOnboard", () => {
  it("directs a failed install to the current OpenShell release repository", () => {
    const afterSuccessfulInstall = vi.fn();
    const deps = makeDeps({
      isOpenshellInstalled: () => false,
      installOpenshell: () => ({
        installed: false,
        localBin: null,
        futureShellPathHint: null,
      }),
    });

    expect(() => ensureOpenshellForOnboard(deps, { afterSuccessfulInstall })).toThrow("exit 1");
    expect(deps.error).toHaveBeenCalledWith(
      "  Install manually: https://github.com/ai-openshell/openshell/releases",
    );
    expect(afterSuccessfulInstall).not.toHaveBeenCalled();
  });

  it("binds lazy install dependencies and forwards trusted-owner persistence", () => {
    const installResult: OpenShellInstallResult = {
      installed: true,
      localBin: "/tmp/openshell",
      futureShellPathHint: null,
    };
    const getInstallDeps = vi.fn((exit?: (code: number) => never) =>
      makeDeps({
        isOpenshellInstalled: () => false,
        installOpenshell: () => installResult,
        exit: exit ?? makeDeps().exit,
      }),
    );
    const afterSuccessfulInstall = vi.fn();
    const bindings = createOnboardOpenShellInstallBindings({
      getInstallDeps,
      afterSuccessfulInstall,
    });
    const exitProcess = vi.fn((code: number): never => {
      throw new Error(`exit ${code}`);
    });
    const persistTrustedGatewayOwner = vi.fn();

    expect(
      bindings.areRequiredDockerDriverBinariesPresent("linux", {
        gatewayBin: "/tmp/gateway",
        sandboxBin: "/tmp/sandbox",
      }),
    ).toBe(true);
    expect(bindings.ensureOpenshellForOnboard(exitProcess, persistTrustedGatewayOwner)).toEqual(
      installResult,
    );

    expect(getInstallDeps).toHaveBeenNthCalledWith(1);
    expect(getInstallDeps).toHaveBeenNthCalledWith(2, exitProcess);
    expect(afterSuccessfulInstall).toHaveBeenCalledWith(persistTrustedGatewayOwner);
  });

  it.each(["linux", "darwin"] as const)(
    "reinstalls a partial %s installation before reconciling its gateway owner",
    (platform) => {
      const resolveDriver = vi
        .fn()
        .mockReturnValueOnce(null)
        .mockReturnValue("/tmp/openshell-driver-docker");
      const afterSuccessfulInstall = vi.fn();
      const deps = makeDeps({
        platform,
        getInstalledOpenshellVersion: () => "0.1.14",
        getBlueprintMinOpenshellVersion: () => "0.1.14",
        getBlueprintMaxOpenshellVersion: () => "0.1.14",
        runCaptureOpenshell: () => "openshell 0.1.14",
        isLinuxDockerDriverGatewayEnabled: () => true,
        resolveOpenShellComputeDriverBinary: resolveDriver,
      });

      ensureOpenshellForOnboard(deps, { afterSuccessfulInstall });

      expect(deps.installOpenshell).toHaveBeenCalledOnce();
      expect(afterSuccessfulInstall).toHaveBeenCalledOnce();
      expect(resolveDriver).toHaveBeenCalledTimes(2);
    },
  );

  it("stops before gateway-owner reconciliation when reinstall leaves the selected driver missing", () => {
    const afterSuccessfulInstall = vi.fn();
    const deps = makeDeps({
      isLinuxDockerDriverGatewayEnabled: () => true,
      resolveOpenShellComputeDriverBinary: () => null,
    });

    expect(() => ensureOpenshellForOnboard(deps, { afterSuccessfulInstall })).toThrow("exit 1");
    expect(deps.installOpenshell).toHaveBeenCalledOnce();
    expect(afterSuccessfulInstall).not.toHaveBeenCalled();
    expect(deps.error).toHaveBeenCalledWith(
      "  ✗ OpenShell requires gateway and supervisor binaries plus a selected compute driver at version 0.1.12 after installation.",
    );
  });

  it("reuses a complete selected-driver installation without requiring another driver", () => {
    const deps = makeDeps({
      isLinuxDockerDriverGatewayEnabled: () => true,
      resolveOpenShellComputeDriverBinary: () => "/tmp/openshell-driver-podman",
    });

    ensureOpenshellForOnboard(deps);

    expect(deps.installOpenshell).not.toHaveBeenCalled();
  });

  it.each(["linux", "darwin"] as const)(
    "repairs the selected %s compute driver before reconciling its gateway owner",
    (platform) => {
      const version = vi.fn().mockReturnValueOnce("0.1.11").mockReturnValue("0.1.12");
      const afterSuccessfulInstall = vi.fn();
      const deps = makeDeps({
        platform,
        isLinuxDockerDriverGatewayEnabled: () => true,
        getInstalledOpenshellVersion: () => "0.1.14",
        getBlueprintMinOpenshellVersion: () => "0.1.14",
        getBlueprintMaxOpenshellVersion: () => "0.1.14",
        runCaptureOpenshell: () => "openshell 0.1.14",
        getOpenShellComputeDriverVersion: version,
      });

      ensureOpenshellForOnboard(deps, { afterSuccessfulInstall });

      expect(deps.installOpenshell).toHaveBeenCalledOnce();
      expect(version).toHaveBeenNthCalledWith(1, "/tmp/openshell-driver-docker");
      expect(version).toHaveBeenNthCalledWith(2, "/tmp/openshell-driver-docker");
      expect(afterSuccessfulInstall).toHaveBeenCalledOnce();
    },
  );

  it.each([null, "0.1.11", "0.1.13", "0.1.14", "0.1.12-dev+g1234567"])(
    "stops before gateway-owner reconciliation when the repaired driver remains %s",
    (driverVersion) => {
      const afterSuccessfulInstall = vi.fn();
      const deps = makeDeps({
        isLinuxDockerDriverGatewayEnabled: () => true,
        getInstalledOpenshellVersion: () => "0.1.14",
        getBlueprintMinOpenshellVersion: () => "0.1.14",
        getBlueprintMaxOpenshellVersion: () => "0.1.14",
        runCaptureOpenshell: () => "openshell 0.1.14",
        getOpenShellComputeDriverVersion: () => driverVersion,
      });

      expect(() => ensureOpenshellForOnboard(deps, { afterSuccessfulInstall })).toThrow("exit 1");
      expect(deps.installOpenshell).toHaveBeenCalledOnce();
      expect(afterSuccessfulInstall).not.toHaveBeenCalled();
    },
  );

  it("runs trusted post-install reconciliation only after a successful install", () => {
    const afterSuccessfulInstall = vi.fn();
    const deps = makeDeps({
      isOpenshellInstalled: () => false,
      installOpenshell: () => ({
        installed: true,
        localBin: "/tmp/openshell",
        futureShellPathHint: null,
      }),
    });

    ensureOpenshellForOnboard(deps, { afterSuccessfulInstall });

    expect(afterSuccessfulInstall).toHaveBeenCalledOnce();
  });

  it("does not run post-install reconciliation when no install was needed", () => {
    const afterSuccessfulInstall = vi.fn();

    ensureOpenshellForOnboard(makeDeps(), { afterSuccessfulInstall });

    expect(afterSuccessfulInstall).not.toHaveBeenCalled();
  });

  it("reinstalls when the installed OpenShell lacks messaging rewrite or MCP L7 support", () => {
    const hasFeatures = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const deps = makeDeps({
      hasRequiredOpenshellMessagingFeatures: hasFeatures,
    });

    ensureOpenshellForOnboard(deps);

    expect(deps.installOpenshell).toHaveBeenCalledTimes(1);
    expect(deps.log).toHaveBeenCalledWith(
      "  OpenShell is missing provider credential rewrite or MCP L7 policy support. Reinstalling...",
    );
  });

  it("fails closed after reinstall if OpenShell still lacks messaging rewrite or MCP L7 support", () => {
    const deps = makeDeps({
      hasRequiredOpenshellMessagingFeatures: () => false,
    });

    expect(() => ensureOpenshellForOnboard(deps)).toThrow("exit 1");
    expect(deps.installOpenshell).toHaveBeenCalledTimes(1);
    expect(deps.error).toHaveBeenCalledWith(
      "  \u2717 openshell is missing provider credential rewrite or MCP L7 policy support.",
    );
  });

  it("applies the 0.1.14 floor during final validation when the blueprint omits a minimum", () => {
    const deps = makeDeps({
      isOpenshellInstalled: () => false,
      getInstalledOpenshellVersion: () => "0.0.81",
      getBlueprintMinOpenshellVersion: () => null,
      getBlueprintMaxOpenshellVersion: () => null,
      runCaptureOpenshell: () => "openshell 0.0.81",
    });

    expect(() => ensureOpenshellForOnboard(deps)).toThrow("exit 1");
    expect(deps.installOpenshell).toHaveBeenCalledTimes(1);
    expect(deps.error).toHaveBeenCalledWith(
      "  \u2717 openshell 0.0.81 is below the minimum required by this NemoClaw release.",
    );
    expect(deps.error).toHaveBeenCalledWith("    blueprint.yaml min_openshell_version: 0.1.14");
  });

  it("applies the exact 0.1.14 ceiling when the blueprint omits a maximum", () => {
    const deps = makeDeps({
      getInstalledOpenshellVersion: () => "0.1.15",
      getBlueprintMinOpenshellVersion: () => null,
      getBlueprintMaxOpenshellVersion: () => null,
      runCaptureOpenshell: () => "openshell 0.1.15",
    });

    expect(() => ensureOpenshellForOnboard(deps)).toThrow("exit 1");
    expect(deps.error).toHaveBeenCalledWith(
      "  \u2717 openshell 0.1.15 is above the maximum supported by this NemoClaw release.",
    );
    expect(deps.error).toHaveBeenCalledWith("    blueprint.yaml max_openshell_version: 0.1.14");
  });

  it("fails closed when the installed version remains unknown after installation", () => {
    const deps = makeDeps({
      isOpenshellInstalled: () => false,
      getInstalledOpenshellVersion: () => null,
      runCaptureOpenshell: () => "unknown build",
    });

    expect(() => ensureOpenshellForOnboard(deps)).toThrow("exit 1");
    expect(deps.installOpenshell).toHaveBeenCalledOnce();
    expect(deps.error).toHaveBeenCalledWith(
      "  \u2717 OpenShell version could not be determined after installation.",
    );
    expect(deps.error).toHaveBeenCalledWith("    Install exact stable OpenShell 0.1.14 and retry.");
  });
});
