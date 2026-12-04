// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { gatewayAdaptersForTest } from "../../../../test/helpers/openshell-gateway-adapters";
import { createRequire } from "node:module";

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

import type { OpenShellStateRpcIssue } from "../../adapters/openshell/gateway-drift";

type GatewayStateModule = typeof import("./gateway-state");

const requireDist = createRequire(import.meta.url);
const gatewayDrift = requireDist("../../adapters/openshell/gateway-drift.js");
const openshellRuntime = requireDist("../../adapters/openshell/runtime.js");
const gatewayRuntime = requireDist("../../gateway-runtime-action.js");
const registry = requireDist("../../state/registry.js");
const crossPortRegistry = requireDist("../../state/registry/cross-port.js");
const gatewaySelect = requireDist("./gateway-select.js");
const gatewayState: GatewayStateModule = requireDist("./gateway-state.js");
const failureClassifier = requireDist("./gateway-failure-classifier.js");
const orphanDetection = requireDist("../../domain/maintenance/orphan-detection.js");

const driftIssue: OpenShellStateRpcIssue = {
  kind: "image_drift",
  drift: {
    containerName: "openshell-cluster-nemoclaw",
    currentImage: "ghcr.io/nvidia/openshell/cluster:0.0.36",
    currentVersion: "0.0.36",
    expectedVersion: "0.0.37",
  },
};

function mockExit() {
  return vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
    throw new Error(`process.exit(${code ?? 0})`);
  }) as never);
}

describe("sandbox gateway state drift guard", () => {
  let exitSpy: ReturnType<typeof mockExit>;
  let errorSpy: MockInstance;
  let spies: MockInstance[];
  let captureOpenshellSpy: MockInstance;
  let captureOpenshellForStatusSpy: MockInstance;
  let detectPreflightIssueSpy: MockInstance;
  let getNamedGatewayLifecycleStateSpy: MockInstance;
  let getSandboxSpy: MockInstance;
  let findSandboxAcrossGatewayRootsSpy: MockInstance;
  let gatewaySelectSpy: MockInstance;
  let recoverNamedGatewayRuntimeSpy: MockInstance;
  let selectGatewaySpy: MockInstance;
  let removeSandboxSpy: MockInstance;

  beforeEach(() => {
    spies = [];
    exitSpy = mockExit();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    getSandboxSpy = vi.spyOn(registry, "getSandbox").mockReturnValue(null);
    findSandboxAcrossGatewayRootsSpy = vi
      .spyOn(crossPortRegistry, "findSandboxAcrossGatewayRoots")
      .mockImplementation((name: unknown) => {
        const entry = registry.getSandbox(String(name));
        return entry
          ? { entry, gatewayPort: entry.gatewayPort ?? null, registryFile: "/test/sandboxes.json" }
          : null;
      });
    gatewaySelectSpy = vi
      .spyOn(gatewaySelect, "selectSandboxOwningGateway")
      .mockResolvedValue({ outcome: "selected", gatewayName: "nemoclaw" });

    captureOpenshellSpy = vi
      .spyOn(openshellRuntime, "captureOpenshell")
      .mockReturnValue({ status: 0, output: "Sandbox:\n  Name: alpha\n  Phase: Ready" });
    captureOpenshellForStatusSpy = vi
      .spyOn(openshellRuntime, "captureOpenshellForStatus")
      .mockResolvedValue({ status: 0, output: "Sandbox:\n  Name: alpha\n  Phase: Ready" });
    const adapters = gatewayAdaptersForTest();
    selectGatewaySpy = adapters.lifecycle.selectGateway;
    spies.push(
      vi
        .spyOn(
          requireDist("../../adapters/openshell/gateway-lifecycle-cli.js"),
          "createCliOpenShellGatewayLifecycle",
        )
        .mockReturnValue(adapters.lifecycle),
    );
    removeSandboxSpy = vi.spyOn(registry, "removeSandbox").mockImplementation(() => undefined);

    detectPreflightIssueSpy = vi
      .spyOn(gatewayDrift, "detectOpenShellStateRpcPreflightIssue")
      .mockReturnValue(driftIssue);
    getNamedGatewayLifecycleStateSpy = vi
      .spyOn(gatewayRuntime, "getNamedGatewayLifecycleState")
      .mockResolvedValue({
        state: "healthy_named",
        status: "",
      } as never);
    recoverNamedGatewayRuntimeSpy = vi
      .spyOn(gatewayRuntime, "recoverNamedGatewayRuntime")
      .mockResolvedValue({
        recovered: false,
      } as never);

    spies.push(
      vi.spyOn(openshellRuntime, "getOpenshellBinary").mockReturnValue("/fixture/openshell"),
      detectPreflightIssueSpy,
      vi.spyOn(gatewayDrift, "detectOpenShellStateRpcResultIssue").mockResolvedValue(null),
      vi
        .spyOn(gatewayDrift, "formatOpenShellStateRpcIssue")
        .mockReturnValue([
          "",
          "  OpenShell gateway schema preflight failed before checking status.",
          "  No sandbox data was changed.",
        ]),
      captureOpenshellSpy,
      captureOpenshellForStatusSpy,
      selectGatewaySpy,
      vi.spyOn(openshellRuntime, "isCommandTimeout").mockReturnValue(false),
      getNamedGatewayLifecycleStateSpy,
      getSandboxSpy,
      findSandboxAcrossGatewayRootsSpy,
      gatewaySelectSpy,
      recoverNamedGatewayRuntimeSpy,
      removeSandboxSpy,
    );
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    vi.unstubAllEnvs();
    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("status lookup returns schema-mismatch state before sandbox get", async () => {
    const lookup = await gatewayState.getSandboxGatewayStateForStatus("alpha");

    expect(lookup.state).toBe("gateway_schema_mismatch");
    expect(lookup.output).toContain("No sandbox data was changed.");
    expect(detectPreflightIssueSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        timeoutMs: expect.any(Number),
      }),
    );
    expect(captureOpenshellForStatusSpy).not.toHaveBeenCalled();
  });

  it("threads the status probe timeout into gateway drift preflight", async () => {
    vi.stubEnv("NEMOCLAW_STATUS_PROBE_TIMEOUT_MS", "123");
    detectPreflightIssueSpy.mockReturnValue(null);

    await gatewayState.getSandboxGatewayStateForStatus("alpha");

    expect(detectPreflightIssueSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        timeoutMs: 123,
      }),
    );
    expect(captureOpenshellForStatusSpy).toHaveBeenCalledWith(
      ["sandbox", "get", "alpha"],
      expect.objectContaining({ timeout: 123 }),
    );
  });

  it("recover/connect liveness guard exits without removing registry entries on schema mismatch", async () => {
    await expect(gatewayState.ensureLiveSandboxOrExit("alpha")).rejects.toThrow("process.exit(1)");

    expect(removeSandboxSpy).not.toHaveBeenCalled();
    expect(captureOpenshellSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["none", null, "run `nemoclaw alpha destroy` to remove the stale local entry"],
    [
      "resumable",
      orphanDetection.interruptedRebuildRemediation("nemoclaw", "alpha"),
      "Run `nemoclaw alpha rebuild --yes` to recreate it from that backup.",
    ],
    [
      "unverified",
      orphanDetection.unverifiedRebuildRecoveryRemediation(
        "nemoclaw",
        "alpha",
        "Marker is damaged.",
      ),
      "kept recovery state that could not be verified: Marker is damaged.",
    ],
  ])(
    "preserves a missing sandbox's registry entry with %s retained recovery guidance (#14323)",
    async (_kind, recoveryLine, expected) => {
      detectPreflightIssueSpy.mockReturnValue(null);
      getSandboxSpy.mockReturnValue({ name: "alpha", gatewayName: "nemoclaw", gatewayPort: 8080 });
      captureOpenshellSpy.mockReturnValue({
        status: 1,
        output: `Error: code: 'Some requested entity was not found', message: "sandbox not found"`,
      });
      getNamedGatewayLifecycleStateSpy.mockResolvedValue({
        state: "healthy_named",
        status: "Gateway: nemoclaw\nStatus: Connected",
      });
      vi.spyOn(failureClassifier, "getMissingSandboxRetainedRecoveryGuidance").mockReturnValue(
        recoveryLine,
      );

      await expect(gatewayState.ensureLiveSandboxOrExit("alpha")).rejects.toThrow(
        "process.exit(1)",
      );

      const output = errorSpy.mock.calls.flat().join("\n");
      expect(output).toContain(
        "Your local registry entry has been preserved — nothing was removed.",
      );
      expect(output).toContain(expected);
      // Destroy advice would abandon retained recovery state.
      expect(output.includes("to remove the stale local entry")).toBe(recoveryLine === null);
      expect(removeSandboxSpy).not.toHaveBeenCalled();
    },
  );

  it("preserves registry state and prints deterministic guidance after targeting the owning gateway (#2276)", async () => {
    vi.stubEnv("NEMOCLAW_NON_INTERACTIVE", "1");
    detectPreflightIssueSpy.mockReturnValue(null);
    getSandboxSpy.mockReturnValue({
      name: "alpha",
      gatewayName: "nemoclaw",
      gatewayPort: 8080,
    });
    captureOpenshellSpy.mockReturnValue({
      status: 1,
      output: `Error: code: 'Some requested entity was not found', message: "sandbox not found"`,
    });
    getNamedGatewayLifecycleStateSpy.mockResolvedValue({
      state: "connected_other",
      activeGateway: "openshell",
      status: "Gateway: openshell\nStatus: Connected",
    });

    await expect(gatewayState.ensureLiveSandboxOrExit("alpha")).rejects.toThrow("process.exit(1)");

    const output = errorSpy.mock.calls.flat().join("\n");
    expect(output).toContain("Your sandbox has NOT been removed");
    expect(output).toContain("openshell gateway select nemoclaw");
    expect(output).not.toMatch(/Press (?:enter|any key)|\?\s+\[/i);
    expect(gatewaySelectSpy).toHaveBeenCalledWith("alpha");
    expect(removeSandboxSpy).not.toHaveBeenCalled();
  });

  it.each([
    {
      lifecycle: { state: "missing_named", status: "No gateway configured" },
      expected: "gateway is no longer configured or its metadata/runtime has been lost",
    },
    {
      lifecycle: {
        state: "named_unreachable",
        status: "Gateway: nemoclaw\nConnection refused",
      },
      expected: "gateway exists in metadata, but its API is refusing connections after restart",
    },
  ])(
    "preserves registry state when the named gateway reports $lifecycle.state",
    async ({ lifecycle, expected }) => {
      detectPreflightIssueSpy.mockReturnValue(null);
      getSandboxSpy.mockReturnValue({
        name: "alpha",
        gatewayName: "nemoclaw",
        gatewayPort: 8080,
      });
      captureOpenshellSpy.mockReturnValue({
        status: 1,
        output: `Error: code: 'Some requested entity was not found', message: "sandbox not found"`,
      });
      getNamedGatewayLifecycleStateSpy.mockResolvedValue(lifecycle);

      await expect(gatewayState.ensureLiveSandboxOrExit("alpha")).rejects.toThrow(
        "process.exit(1)",
      );

      expect(errorSpy.mock.calls.flat().join("\n")).toContain(expected);
      expect(removeSandboxSpy).not.toHaveBeenCalled();
    },
  );

  it("propagates schema mismatch after selecting the named gateway", async () => {
    getNamedGatewayLifecycleStateSpy.mockResolvedValue({
      state: "connected_other",
      activeGateway: "openshell",
      status: "Gateway: openshell\nStatus: Connected",
    });

    const lookup = await gatewayState.reconcileMissingAgainstNamedGateway("alpha", {
      state: "missing",
      output: "NotFound",
    });

    expect(lookup.state).toBe("gateway_schema_mismatch");
    expect(lookup.output).toContain("No sandbox data was changed.");
    expect(selectGatewaySpy).toHaveBeenCalledWith({
      target: { kind: "named", gatewayName: "nemoclaw" },
    });
    expect(removeSandboxSpy).not.toHaveBeenCalled();
  });

  it("does not select a gateway when its lifecycle probe blocks recovery (#10421)", async () => {
    getNamedGatewayLifecycleStateSpy.mockResolvedValue({
      state: "connected_other",
      activeGateway: "openshell",
      status: "",
      recoveryBlocked: true,
    });
    const missing = { state: "missing", output: "NotFound" };

    await expect(
      gatewayState.reconcileMissingAgainstNamedGateway("alpha", missing),
    ).resolves.toEqual(missing);

    expect(selectGatewaySpy).not.toHaveBeenCalled();
    expect(removeSandboxSpy).not.toHaveBeenCalled();
  });

  it("routes gateway-error recovery to the sandbox persisted gateway", async () => {
    detectPreflightIssueSpy.mockReturnValue(null);
    getSandboxSpy.mockReturnValue({
      name: "alpha",
      gatewayName: "nemoclaw-8090",
      gatewayPort: 8090,
    });
    gatewaySelectSpy.mockReturnValue({
      outcome: "selected",
      gatewayName: "nemoclaw-8090",
    });
    recoverNamedGatewayRuntimeSpy.mockResolvedValue({
      recovered: true,
      via: "start",
    });
    const getState = vi
      .fn()
      .mockResolvedValueOnce({ state: "gateway_error", output: "transport error" })
      .mockResolvedValueOnce({ state: "present", output: "Sandbox:\n  Name: alpha" });

    const lookup = await gatewayState.getReconciledSandboxGatewayState("alpha", { getState });

    expect(lookup).toEqual(
      expect.objectContaining({
        state: "present",
        recoveredGateway: true,
        recoveryVia: "start",
      }),
    );
    expect(recoverNamedGatewayRuntimeSpy).toHaveBeenCalledWith({ gatewayName: "nemoclaw-8090" });
  });

  it("does not classify a no-spec reply as deletion when inventory cannot confirm it", async () => {
    detectPreflightIssueSpy.mockReturnValue(null);
    captureOpenshellSpy.mockReturnValue({
      status: 1,
      output:
        'status: Internal, message: "sandbox has no spec", details: [], metadata: MetadataMap {}',
    });

    const lookup = await gatewayState.getSandboxGatewayState("alpha");

    expect(lookup.state).toBe("unknown_error");
    expect(lookup.output).not.toContain("sandbox has no spec");
  });

  it("keeps the async status probe fail-closed when no-spec inventory is unknown", async () => {
    detectPreflightIssueSpy.mockReturnValue(null);
    captureOpenshellForStatusSpy.mockResolvedValue({
      status: 1,
      output:
        'status: Internal, message: "sandbox has no spec", details: [], metadata: MetadataMap {}',
    });

    const lookup = await gatewayState.getSandboxGatewayStateForStatus("alpha");

    expect(lookup.state).toBe("unknown_error");
    expect(lookup.output).not.toContain("sandbox has no spec");
  });

  it("selects the sandbox's owning gateway and retries when the active gateway is a sibling that has no spec for it", async () => {
    detectPreflightIssueSpy.mockReturnValue(null);
    getSandboxSpy.mockReturnValue({
      name: "instance-a",
      gatewayName: "nemoclaw",
      gatewayPort: 8080,
    });
    getNamedGatewayLifecycleStateSpy.mockResolvedValue({
      state: "connected_other",
      activeGateway: "nemoclaw-8081",
      status: "Gateway: nemoclaw-8081\nStatus: Connected",
    });
    captureOpenshellSpy.mockReturnValueOnce({
      status: 0,
      output: "Sandbox:\n  Name: instance-a\n  Phase: Ready",
    });

    const retry = await gatewayState.reconcileMissingAgainstNamedGateway("instance-a", {
      state: "missing",
      output: 'status: Internal, message: "sandbox has no spec"',
    });

    expect(retry).toEqual(
      expect.objectContaining({
        state: "present",
        recoveredGateway: true,
        recoveryVia: "select",
      }),
    );
    expect(selectGatewaySpy).toHaveBeenCalledWith({
      target: { kind: "named", gatewayName: "nemoclaw" },
    });
    expect(removeSandboxSpy).not.toHaveBeenCalled();
  });
});
