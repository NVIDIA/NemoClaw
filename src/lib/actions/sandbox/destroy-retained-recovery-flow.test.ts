// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

import {
  configureFailedGatewayList,
  createDestroyHarness,
  resetDestroyModuleCache,
  sandboxListJson,
} from "../../../../test/helpers/destroy-flow-test-harness";
import type { SessionCancellationRecovery } from "../../state/onboard-session";
import type { RetainedSandboxRecoveryRecord } from "../../state/onboard-session/retained-sandbox-recovery";
import { GATEWAY_PORT } from "../../core/ports";
import { getNemoclawStateRoot, nemoclawStateRoot, resolveHome } from "../../state/state-root";

function retainedRecoveryRecord(sandboxId = "sb-alpha"): RetainedSandboxRecoveryRecord {
  return {
    schemaVersion: 1,
    recordId: "f".repeat(64),
    sandboxName: "alpha",
    sandboxIdentityFingerprint: createHash("sha256").update(sandboxId).digest("hex"),
    identityWasUnavailable: false,
    gatewayName: "nemoclaw-19080",
    gatewayPort: 19080,
    lifecycleGeneration: "generation-alpha",
    createAttemptNonce: "c".repeat(62),
    resources: {
      sharedInferenceProviders: [],
      sandboxScopedProviders: [],
      credentialEnvironmentVariables: [],
    },
    reason: "retained_after_sandbox_creation_failure",
    recordedAt: "2026-08-28T00:00:00.000Z",
  };
}

function retainedRecoveryRecordWithoutIdentity(): RetainedSandboxRecoveryRecord {
  return {
    ...retainedRecoveryRecord(),
    sandboxIdentityFingerprint: null,
    identityWasUnavailable: true,
  };
}

function cancellationRecoveryFor(
  record: RetainedSandboxRecoveryRecord,
): SessionCancellationRecovery {
  return {
    reason: record.reason,
    sandboxName: record.sandboxName,
    sandboxIdentityFingerprint: record.sandboxIdentityFingerprint,
    gatewayName: record.gatewayName,
    gatewayPort: record.gatewayPort,
    lifecycleGeneration: record.lifecycleGeneration!,
    createAttemptNonce: record.createAttemptNonce,
    recordedAt: record.recordedAt,
  };
}

function prepublicationRecoveryHarness(
  options: {
    partialLifecycleGeneration?: boolean;
    reservationSessionId?: string;
    sandboxPresent?: boolean;
    sessionRecoveryOverrides?: Partial<SessionCancellationRecovery>;
  } = {},
) {
  const recovery = retainedRecoveryRecord();
  const harness = createDestroyHarness({
    sandboxPresent: options.sandboxPresent ?? false,
    dockerRunResult: { status: 0, stdout: "" },
    registryEntryOverrides: {
      pendingRouteReservation: true,
      reservationSessionId: options.reservationSessionId ?? "session-alpha",
      ...(options.partialLifecycleGeneration
        ? { lifecycleGeneration: recovery.lifecycleGeneration! }
        : {}),
    },
    retainedRecoveryRecords: [recovery],
  });
  harness.sessionState.cancellationRecovery = {
    ...cancellationRecoveryFor(recovery),
    ...options.sessionRecoveryOverrides,
  };
  return { harness, recovery };
}

describe("destroySandbox retained recovery flow", () => {
  let exitSpy: MockInstance;
  let originalGatewayEnv: string | undefined;

  beforeEach(() => {
    originalGatewayEnv = process.env.OPENSHELL_GATEWAY;
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number | string | null) => {
      throw new Error(`process.exit(${code ?? 0})`);
    }) as never);
  });

  afterEach(() => {
    originalGatewayEnv === undefined
      ? delete process.env.OPENSHELL_GATEWAY
      : (process.env.OPENSHELL_GATEWAY = originalGatewayEnv);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetDestroyModuleCache();
  });

  it(
    "reconstructs a missing recovery record from the verified-create registry checkpoint (#11096)",
    { timeout: 30_000 },
    async () => {
      const recovery = retainedRecoveryRecord();
      const pendingCreateIdentity = {
        schemaVersion: 1 as const,
        state: "verified-create" as const,
        gatewayName: recovery.gatewayName,
        gatewayPort: recovery.gatewayPort,
        sandboxName: recovery.sandboxName,
        lifecycleGeneration: recovery.lifecycleGeneration!,
        sandboxIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
        createAttemptNonce: recovery.createAttemptNonce,
        route: "native" as const,
      };
      const harness = createDestroyHarness({
        sandboxPresent: false,
        dockerRunResult: { status: 0, stdout: "" },
        registryEntryOverrides: {
          pendingRouteReservation: true,
          reservationSessionId: "failed-create-session",
          lifecycleGeneration: recovery.lifecycleGeneration!,
          lifecycleLiveIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
          pendingCreateIdentity,
        },
        reconstructRetainedRecoveryRecord: recovery,
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).resolves.toBeUndefined();

      expect(harness.reconstructRetainedSandboxRecoverySpy).toHaveBeenCalledWith(
        expect.objectContaining({ pendingCreateIdentity }),
      );
      expect(
        harness.runOpenshellSpy.mock.calls.some(
          ([args]) =>
            Array.isArray(args) &&
            args[0] === "sandbox" &&
            args[1] === "delete" &&
            args[2] === "alpha",
        ),
      ).toBe(false);
      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledWith(recovery);
      expect(harness.removeSandboxSpy).toHaveBeenCalledWith("alpha");
      expect(exitSpy).not.toHaveBeenCalled();
    },
  );

  it(
    "reconciles exact session-owned recovery before pending identity publication (#11418)",
    { timeout: 30_000 },
    async () => {
      const { harness, recovery } = prepublicationRecoveryHarness();

      await expect(harness.destroySandbox("alpha", { yes: true })).resolves.toBeUndefined();

      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledWith(recovery);
      expect(harness.removeSandboxSpy).toHaveBeenCalledWith("alpha");
      expect(exitSpy).not.toHaveBeenCalled();
    },
  );

  it(
    "refuses pre-publication recovery owned by another session (#11418)",
    { timeout: 30_000 },
    async () => {
      const { harness, recovery } = prepublicationRecoveryHarness({
        reservationSessionId: "different-session",
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "process.exit(1)",
      );

      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
      expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
      expect(harness.errorSpy.mock.calls.map(([message]) => String(message))).toEqual([
        expect.stringContaining("Cause:"),
        expect.stringContaining("Retained state:"),
        expect.stringContaining("Next action:"),
        expect.stringContaining(
          `Diagnostic reference: retained recovery record ID ${recovery.recordId}`,
        ),
        expect.stringMatching(/backup/i),
      ]);
    },
  );

  it(
    "refuses pre-publication recovery when the session tuple differs (#11418)",
    { timeout: 30_000 },
    async () => {
      const { harness } = prepublicationRecoveryHarness({
        sessionRecoveryOverrides: { createAttemptNonce: "d".repeat(62) },
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "process.exit(1)",
      );

      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
      expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
    },
  );

  it(
    "refuses partially published registry identity during recovery (#11418)",
    { timeout: 30_000 },
    async () => {
      const { harness } = prepublicationRecoveryHarness({
        partialLifecycleGeneration: true,
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "process.exit(1)",
      );

      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
      expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
    },
  );

  it(
    "preserves a live sandbox after selecting pre-publication recovery (#11418)",
    { timeout: 30_000 },
    async () => {
      const { harness } = prepublicationRecoveryHarness({ sandboxPresent: true });

      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "process.exit(1)",
      );

      expect(harness.errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Retained sandbox identity could not be inspected"),
      );
      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
      expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
    },
  );

  it(
    "rejects an ambient gateway endpoint override before identity-free recovery probing",
    { timeout: 30_000 },
    async () => {
      vi.stubEnv("OPENSHELL_GATEWAY_ENDPOINT", "https://foreign.invalid");
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      const recovery = retainedRecoveryRecordWithoutIdentity();
      const harness = createDestroyHarness({
        sandboxPresent: false,
        dockerRunResult: { status: 0, stdout: "" },
        registryEntryOverrides: { lifecycleGeneration: recovery.lifecycleGeneration! },
        retainedRecoveryRecords: [recovery],
      });
      harness.sessionState.cancellationRecovery = cancellationRecoveryFor(recovery);

      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "OpenShell may bypass the gateway recorded for this sandbox",
      );

      expect(harness.captureOpenshellSpy).not.toHaveBeenCalled();
      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["gateway", "select", expect.any(String)],
        expect.anything(),
      );
      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
    },
  );

  it(
    "preserves a live gateway during identity-free recovery without global gateway state",
    { timeout: 30_000 },
    async () => {
      const recovery = retainedRecoveryRecordWithoutIdentity();
      const harness = createDestroyHarness({
        sandboxPresent: false,
        dockerRunResult: { status: 0, stdout: "" },
        registryEntryOverrides: { lifecycleGeneration: recovery.lifecycleGeneration! },
        retainedRecoveryRecords: [recovery],
      });
      harness.sessionState.cancellationRecovery = cancellationRecoveryFor(recovery);
      configureFailedGatewayList(harness);
      vi.stubEnv("OPENSHELL_GATEWAY", "");

      harness.captureOpenshellSpy
        .mockReturnValueOnce({
          status: 0,
          output: "[]",
          stdout: "[]",
          stderr: "",
        })
        .mockReturnValue({
          status: 0,
          output: sandboxListJson(["survivor"]),
          stdout: sandboxListJson(["survivor"]),
          stderr: "",
        });

      await expect(
        harness.destroySandbox("alpha", { yes: true, cleanupGateway: true }),
      ).rejects.toThrow("process.exit(1)");

      expect(harness.captureOpenshellSpy).toHaveBeenNthCalledWith(
        1,
        ["sandbox", "list", "-g", recovery.gatewayName, "--output", "json"],
        expect.objectContaining({ replaceEnv: true }),
      );
      expect(harness.captureOpenshellSpy).toHaveBeenNthCalledWith(
        2,
        ["sandbox", "list", "-g", recovery.gatewayName],
        expect.objectContaining({ replaceEnv: true }),
      );
      const initialProbeOptions = harness.captureOpenshellSpy.mock.calls[0]?.[1];
      const finalProbeOptions = harness.captureOpenshellSpy.mock.calls[1]?.[1];
      expect(initialProbeOptions?.env).not.toHaveProperty("OPENSHELL_GATEWAY");
      expect(finalProbeOptions?.env).not.toHaveProperty("OPENSHELL_GATEWAY");
      expect(harness.cleanupGatewaySpy).not.toHaveBeenCalled();
      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["gateway", "list", "-o", "json"],
        expect.anything(),
      );
      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["gateway", "select", expect.any(String)],
        expect.anything(),
      );
      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
      expect(harness.removeSandboxSpy).toHaveBeenCalledWith("alpha");
    },
  );

  it(
    "removes every container after OpenShell confirms the retained sandbox absent (#10547)",
    { timeout: 30_000 },
    async () => {
      const recovery = retainedRecoveryRecord();
      const sandboxContainerId = "a".repeat(64);
      const bootstrapContainerId = "b".repeat(64);
      const identityRows = [sandboxContainerId, bootstrapContainerId]
        .map((id) => `${id}\topenshell\tdefault\tsb-alpha\t\t`)
        .join("\n");
      const harness = createDestroyHarness({
        sandboxPresent: false,
        dockerOrphanIds: [bootstrapContainerId],
        dockerRunResult: { status: 0, stdout: identityRows },
        registryEntryOverrides: {
          lifecycleGeneration: recovery.lifecycleGeneration!,
          lifecycleLiveIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
        },
        retainedRecoveryRecords: [recovery],
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).resolves.toBeUndefined();

      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
      expect(harness.dockerRunSpy).toHaveBeenCalledWith(
        ["rm", "-f", bootstrapContainerId],
        expect.objectContaining({ ignoreError: true }),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledWith(recovery);
      expect(harness.removeSandboxSpy).toHaveBeenCalledWith("alpha");
      expect(harness.sessionState.sandboxName).toBeNull();
      expect(exitSpy).not.toHaveBeenCalled();

      const exactRemovalCallsAfterCleanup = harness.dockerRunSpy.mock.calls.filter(
        ([args]) => Array.isArray(args) && args[0] === "rm" && args[1] === "-f",
      ).length;
      harness.setSandboxPresent(false);
      harness.setRegistryEntryPresent(false);
      harness.setRetainedRecoveryRecords([]);
      harness.setDockerIdentityResult({ status: 0, stdout: "" });

      await expect(harness.destroySandbox("alpha", { yes: true })).resolves.toBeUndefined();

      expect(
        harness.dockerRunSpy.mock.calls.filter(
          ([args]) => Array.isArray(args) && args[0] === "rm" && args[1] === "-f",
        ),
      ).toHaveLength(exactRemovalCallsAfterCleanup);
      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledOnce();
    },
  );

  it(
    "preserves recovery when a foreign name-labeled container appears after continuity checks (#10547)",
    { timeout: 30_000 },
    async () => {
      const recovery = retainedRecoveryRecord();
      const sandboxContainerId = "a".repeat(64);
      const bootstrapContainerId = "b".repeat(64);
      const foreignContainerId = "e".repeat(64);
      const identityRows = [sandboxContainerId, bootstrapContainerId]
        .map((id) => `${id}\topenshell\tdefault\tsb-alpha\t\t`)
        .join("\n");
      const harness = createDestroyHarness({
        sandboxPresent: false,
        dockerNameLabeledIds: [bootstrapContainerId, foreignContainerId],
        dockerOrphanIds: [bootstrapContainerId],
        dockerRunResult: { status: 0, stdout: identityRows },
        registryEntryOverrides: {
          lifecycleGeneration: recovery.lifecycleGeneration!,
          lifecycleLiveIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
        },
        retainedRecoveryRecords: [recovery],
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "process.exit(1)",
      );

      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
      expect(harness.dockerRunSpy).not.toHaveBeenCalledWith(
        ["rm", "-f", expect.any(String)],
        expect.anything(),
      );
      expect(harness.errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("outside the retained identity set"),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
    },
  );

  it(
    "preserves live recovery when OpenShell identity cannot be inspected (#10863)",
    { timeout: 30_000 },
    async () => {
      const recovery = retainedRecoveryRecord();
      const harness = createDestroyHarness({
        dockerRunResult: { status: 0, stdout: "" },
        registryEntryOverrides: {
          lifecycleGeneration: recovery.lifecycleGeneration!,
          lifecycleLiveIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
        },
        retainedRecoveryRecords: [recovery],
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "process.exit(1)",
      );

      expect(harness.errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("sandbox identity could not be inspected"),
      );
      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
      expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
    },
  );

  it(
    "destroys a live retained sandbox with matching identity (#10863)",
    { timeout: 30_000 },
    async () => {
      const recovery = retainedRecoveryRecord();
      const containerId = "a".repeat(64);
      const harness = createDestroyHarness({
        liveListOutput: "Id: sb-alpha",
        dockerRunResult: {
          status: 0,
          stdout: `${containerId}\topenshell\tdefault\tsb-alpha\t\t`,
        },
        registryEntryOverrides: {
          lifecycleGeneration: recovery.lifecycleGeneration!,
          lifecycleLiveIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
        },
        retainedRecoveryRecords: [recovery],
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).resolves.toBeUndefined();

      expect(harness.runOpenshellSpy).toHaveBeenCalledWith(
        ["sandbox", "delete", "-g", recovery.gatewayName, "alpha"],
        expect.anything(),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledWith(recovery);
      expect(harness.removeSandboxSpy).toHaveBeenCalledWith("alpha");
      expect(exitSpy).not.toHaveBeenCalled();
    },
  );

  it(
    "destroys a matching live retained sandbox without a host Docker container (#10863)",
    { timeout: 30_000 },
    async () => {
      const recovery = retainedRecoveryRecord("sandbox-alpha");
      const harness = createDestroyHarness({
        liveListOutput: "Id: sandbox-alpha",
        dockerRunResult: { status: 0, stdout: "" },
        registryEntryOverrides: {
          lifecycleGeneration: recovery.lifecycleGeneration!,
          lifecycleLiveIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
        },
        retainedRecoveryRecords: [recovery],
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).resolves.toBeUndefined();

      expect(harness.runOpenshellSpy).toHaveBeenCalledWith(
        ["sandbox", "delete", "-g", recovery.gatewayName, "alpha"],
        expect.anything(),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledWith(recovery);
      expect(harness.removeSandboxSpy).toHaveBeenCalledWith("alpha");
      expect(exitSpy).not.toHaveBeenCalled();
    },
  );

  it(
    "reconciles a lone recovery record without identity after OpenShell confirms absence (#10863)",
    { timeout: 30_000 },
    async () => {
      const recovery = retainedRecoveryRecordWithoutIdentity();
      const harness = createDestroyHarness({
        sandboxPresent: false,
        dockerRunResult: { status: 0, stdout: "" },
        registryEntryOverrides: {
          lifecycleGeneration: recovery.lifecycleGeneration!,
        },
        retainedRecoveryRecords: [recovery],
      });
      harness.captureOpenshellSpy.mockReturnValue({
        status: 0,
        output: "[]",
        stdout: "[]",
        stderr: "",
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).resolves.toBeUndefined();

      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledWith(recovery);
      expect(harness.removeSandboxSpy).toHaveBeenCalledWith("alpha");
      expect(exitSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a replacement sandbox", "Id: sandbox-replacement", undefined],
    ["unknown presence", "Id: sb-alpha", { status: 1, stdout: "", stderr: "" }],
  ])(
    "preserves retained identity when OpenShell reports %s (#10863)",
    async (_scenario, liveListOutput, sandboxListResult) => {
      const recovery = retainedRecoveryRecord();
      const harness = createDestroyHarness({
        liveListOutput,
        dockerRunResult: { status: 0, stdout: "" },
        registryEntryOverrides: {
          lifecycleGeneration: recovery.lifecycleGeneration!,
          lifecycleLiveIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
        },
        retainedRecoveryRecords: [recovery],
        ...(sandboxListResult ? { sandboxListResult } : {}),
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "process.exit(1)",
      );

      expect(harness.events).toEqual([]);
      expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
      expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
    },
  );

  it("refuses retained identity drift at the delete boundary (#10863)", async () => {
    const recovery = retainedRecoveryRecord();
    const harness = createDestroyHarness({
      dockerRunResult: { status: 0, stdout: "" },
      registryEntryOverrides: {
        lifecycleGeneration: recovery.lifecycleGeneration!,
        lifecycleLiveIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
      },
      retainedRecoveryRecords: [recovery],
    });
    let identityReads = 0;
    harness.captureOpenshellSpy.mockImplementation((args: string[]) => {
      identityReads += Number(args[0] === "sandbox" && args[1] === "get");
      return {
        status: 0,
        output: `Id: ${identityReads < 5 ? "sb-alpha" : "sandbox-replacement"}`,
      };
    });

    await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow("process.exit(1)");

    expect(harness.events).toContain("detach");
    expect(harness.events).not.toContain("delete");
    expect(harness.errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Retained sandbox identity changed at the delete boundary"),
    );
    expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
    expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
  });

  it("preserves matching retained recovery after deletion fails (#10863)", async () => {
    const recovery = retainedRecoveryRecord();
    const harness = createDestroyHarness({
      liveListOutput: "Id: sb-alpha",
      deleteStatus: 7,
      deleteOutput: "delete failed",
      dockerRunResult: { status: 0, stdout: "" },
      registryEntryOverrides: {
        lifecycleGeneration: recovery.lifecycleGeneration!,
        lifecycleLiveIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
      },
      retainedRecoveryRecords: [recovery],
    });

    await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow("process.exit(7)");

    expect(harness.events).toContain("delete");
    expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
    expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
  });

  it.each([
    ["present", undefined, "reports a sandbox present"],
    ["a failed list command", { status: 1, stdout: "", stderr: "" }, "could not determine"],
    [
      "list diagnostics",
      { status: 0, stdout: "[]", stderr: "gateway unavailable" },
      "could not determine",
    ],
    ["malformed list output", { status: 0, stdout: "not-json", stderr: "" }, "could not determine"],
  ])(
    "preserves a recovery record without identity when OpenShell reports %s (#10863)",
    { timeout: 30_000 },
    async (_case, sandboxListResult, expectedPresence) => {
      const recovery = retainedRecoveryRecordWithoutIdentity();
      const harness = createDestroyHarness({
        dockerRunResult: { status: 0, stdout: "" },
        registryEntryOverrides: {
          lifecycleGeneration: recovery.lifecycleGeneration!,
        },
        retainedRecoveryRecords: [recovery],
        ...(sandboxListResult ? { sandboxListResult } : {}),
      });
      const captureResult = sandboxListResult ?? {
        status: 0,
        stdout: sandboxListJson(["alpha"]),
        stderr: "",
      };
      harness.captureOpenshellSpy.mockReturnValue({
        ...captureResult,
        output: captureResult.stdout ?? "",
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "process.exit(1)",
      );

      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
      expect(harness.dockerRunSpy).not.toHaveBeenCalledWith(
        ["rm", "-f", expect.any(String)],
        expect.anything(),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
      expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
      const output = harness.errorSpy.mock.calls.flat().join("\n");
      expect(output).not.toContain("openshell sandbox delete");
      expect(output).toContain("Preserve");
      expect(output).toContain(expectedPresence);
    },
  );

  it(
    "preserves a recovery record without identity when a residual container exists (#10863)",
    { timeout: 30_000 },
    async () => {
      const recovery = retainedRecoveryRecordWithoutIdentity();
      const containerId = "a".repeat(64);
      const harness = createDestroyHarness({
        sandboxPresent: false,
        dockerRunResult: {
          status: 0,
          stdout: `${containerId}\topenshell\tdefault\tsb-alpha\t\t`,
        },
        registryEntryOverrides: {
          lifecycleGeneration: recovery.lifecycleGeneration!,
        },
        retainedRecoveryRecords: [recovery],
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "process.exit(1)",
      );

      expect(harness.errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("has no durable sandbox identity"),
      );
      expect(harness.dockerRunSpy).not.toHaveBeenCalledWith(
        ["rm", "-f", containerId],
        expect.anything(),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
      expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
    },
  );

  it(
    "finishes retained cleanup after OpenShell already removed the sandbox (#10547)",
    { timeout: 30_000 },
    async () => {
      const recovery = retainedRecoveryRecord();
      const bootstrapContainerId = "b".repeat(64);
      const pendingCreateIdentity = {
        schemaVersion: 1 as const,
        state: "verified-create" as const,
        gatewayName: recovery.gatewayName,
        gatewayPort: recovery.gatewayPort,
        sandboxName: recovery.sandboxName,
        lifecycleGeneration: recovery.lifecycleGeneration!,
        sandboxIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
        createAttemptNonce: recovery.createAttemptNonce,
        route: "none" as const,
      };
      const harness = createDestroyHarness({
        sandboxPresent: false,
        dockerOrphanIds: [bootstrapContainerId],
        dockerRunResult: {
          status: 0,
          stdout: `${bootstrapContainerId}\topenshell\tdefault\tsb-alpha\t\t`,
        },
        registryEntryOverrides: {
          lifecycleGeneration: recovery.lifecycleGeneration!,
          lifecycleLiveIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
          pendingCreateIdentity,
        },
        retainedRecoveryRecords: [recovery],
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).resolves.toBeUndefined();

      expect(harness.dockerRunSpy).toHaveBeenCalledWith(
        ["rm", "-f", bootstrapContainerId],
        expect.objectContaining({ ignoreError: true }),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledWith(recovery);
      expect(exitSpy).not.toHaveBeenCalled();
    },
  );

  it(
    "fails closed and then retires the lone record after recovery authority loss (#10547)",
    { timeout: 30_000 },
    async () => {
      const recovery = retainedRecoveryRecord();
      const bootstrapContainerId = "b".repeat(64);
      const harness = createDestroyHarness({
        sandboxPresent: false,
        dockerOrphanIds: [bootstrapContainerId],
        dockerRunResult: {
          status: 0,
          stdout: `${bootstrapContainerId}\topenshell\tdefault\tsb-alpha\t\t`,
        },
        registryEntryOverrides: {
          lifecycleGeneration: recovery.lifecycleGeneration!,
          lifecycleLiveIdentityFingerprint: recovery.sandboxIdentityFingerprint!,
        },
        retainedRecoveryRecords: [recovery],
      });
      harness.resolveRetainedSandboxRecoverySpy
        .mockImplementation(() => {
          harness.setRetainedRecoveryRecords([]);
          return true;
        })
        .mockReturnValueOnce(false);

      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "process.exit(1)",
      );

      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledWith(recovery);
      expect(harness.errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("local recovery cleanup was not confirmed"),
      );
      expect(harness.errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Resolve the recovery record conflict"),
      );
      expect(
        harness.logSpy.mock.calls.some(([message]) =>
          String(message).includes("Sandbox 'alpha' destroyed"),
        ),
      ).toBe(false);
      expect(harness.removeSandboxSpy).toHaveBeenCalledWith("alpha");
      expect(exitSpy).toHaveBeenCalledWith(1);

      const exactRemovalCallsAfterFailure = harness.dockerRunSpy.mock.calls.filter(
        ([args]) => Array.isArray(args) && args[0] === "rm" && args[1] === "-f",
      ).length;
      harness.setRegistryEntryPresent(false);
      harness.setSandboxPresent(false);
      harness.setDockerIdentityResult({ status: 0, stdout: "" });
      exitSpy.mockClear();
      harness.logSpy.mockClear();

      await expect(harness.destroySandbox("alpha", { yes: true })).resolves.toBeUndefined();

      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledTimes(2);
      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenLastCalledWith(recovery);
      expect(
        harness.dockerRunSpy.mock.calls.filter(
          ([args]) => Array.isArray(args) && args[0] === "rm" && args[1] === "-f",
        ),
      ).toHaveLength(exactRemovalCallsAfterFailure);
      expect(
        harness.logSpy.mock.calls.some(([message]) =>
          String(message).includes("Sandbox 'alpha' destroyed"),
        ),
      ).toBe(true);
      expect(exitSpy).not.toHaveBeenCalled();

      harness.logSpy.mockClear();
      await expect(harness.destroySandbox("alpha", { yes: true })).resolves.toBeUndefined();
      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledTimes(2);
    },
  );

  it(
    "selects only the retained record matching observed Docker identity without a registry row (#10547)",
    { timeout: 30_000 },
    async () => {
      const matchingRecovery = retainedRecoveryRecord();
      const olderRecovery = {
        ...retainedRecoveryRecord("sb-older"),
        recordId: "e".repeat(64),
        lifecycleGeneration: "generation-older",
      };
      const sandboxContainerId = "a".repeat(64);
      const bootstrapContainerId = "b".repeat(64);
      const identityRows = [sandboxContainerId, bootstrapContainerId]
        .map((id) => `${id}\topenshell\tdefault\tsb-alpha\t\t`)
        .join("\n");
      const harness = createDestroyHarness({
        registryEntryPresent: false,
        sandboxPresent: false,
        dockerOrphanIds: [bootstrapContainerId],
        dockerRunResult: { status: 0, stdout: identityRows },
        retainedRecoveryRecords: [olderRecovery, matchingRecovery],
      });

      await expect(harness.destroySandbox("alpha", { yes: true })).resolves.toBeUndefined();

      expect(harness.dockerRunSpy).toHaveBeenCalledWith(
        ["rm", "-f", bootstrapContainerId],
        expect.objectContaining({ ignoreError: true }),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledOnce();
      expect(harness.resolveRetainedSandboxRecoverySpy).toHaveBeenCalledWith(matchingRecovery);
      expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalledWith(olderRecovery);
      expect(harness.migrateLegacyCloudflaredStateSpy).toHaveBeenCalledWith(
        { sandboxName: "alpha", gatewayPort: matchingRecovery.gatewayPort },
        { recoverySandboxName: "alpha" },
      );
      expect(harness.runOpenshellSpy).toHaveBeenCalledWith(
        ["sandbox", "list", "-g", matchingRecovery.gatewayName, "-o", "json"],
        expect.objectContaining({ ignoreError: true }),
      );
      expect(exitSpy).not.toHaveBeenCalled();
    },
  );

  const backupPath = path.join(getNemoclawStateRoot(), "rebuild-backups", "alpha", "2026-11-23");
  const backupRecord = {
    version: 2,
    sandboxName: "alpha",
    timestamp: "2026-11-23T00:00:00.000Z",
    agentType: "openclaw",
    agentVersion: null,
    expectedVersion: null,
    nativeState: { root: "/sandbox", archive: "native-home.tar", sha256: "a".repeat(64) },
    backupPath,
    blueprintDigest: null,
    backupComplete: true,
  };
  const unconfirmedBackupMessage =
    "  NemoClaw could not identify a backup location for 'alpha'. Backup files or unreadable records may still exist under the NemoClaw rebuild-backups directory. Inspect it before any manual cleanup.";
  it.each([
    {
      backupState: "recorded",
      lookup: () => backupRecord,
      expectedMessage: `  Latest backup record lists: ${backupPath} (native-home.tar should hold the agent home and workspace). NemoClaw has not verified this recorded location or archive. Confirm the location, copy the backup somewhere safe, and verify its contents before any manual cleanup.`,
    },
    {
      backupState: "unconfirmed",
      lookup: () => null,
      expectedMessage: unconfirmedBackupMessage,
    },
    ...[
      "/tmp/untrusted-location",
      path.join(getNemoclawStateRoot(), "rebuild-backups", "other", "untrusted-location"),
      `${backupPath}/../untrusted-location`,
      `${backupPath}\u001b]52;c;untrusted-location\u0007`,
      `${backupPath}\nuntrusted-location`,
      `${backupPath}\u202euntrusted-location`,
    ].map((untrustedPath) => ({
      backupState: `untrusted ${JSON.stringify(untrustedPath)}`,
      lookup: () => ({ ...backupRecord, backupPath: untrustedPath }),
      expectedMessage: unconfirmedBackupMessage,
    })),
    {
      backupState: "unreadable",
      lookup: () => {
        throw new Error("permission denied");
      },
      expectedMessage:
        "  NemoClaw could not read the rebuild-backups directory for 'alpha', so it cannot say whether a backup exists. Check the directory permissions before any manual cleanup.",
    },
  ])(
    "refuses ambiguous retained recovery and reports $backupState backup evidence (#10547, #14323)",
    { timeout: 30_000 },
    async ({ lookup, expectedMessage }) => {
      const firstRecovery = retainedRecoveryRecord();
      const secondRecovery = {
        ...firstRecovery,
        recordId: "e".repeat(64),
        lifecycleGeneration: "generation-second",
        createAttemptNonce: "d".repeat(62),
      };
      const harness = createDestroyHarness({
        registryEntryPresent: true,
        dockerRunResult: {
          status: 0,
          stdout: `${"a".repeat(64)}\topenshell\tdefault\tsb-alpha\t\t`,
        },
        retainedRecoveryRecords: [firstRecovery, secondRecovery],
      });
      harness.getLatestBackupSpy.mockImplementation(lookup);

      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "process.exit(1)",
      );

      expect(harness.errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("could not select exactly one recovery record"),
      );
      expect(harness.getLatestBackupSpy).toHaveBeenCalledWith("alpha", GATEWAY_PORT);
      const backupMessages = harness.errorSpy.mock.calls
        .map(([message]) => String(message))
        .filter((message) => /backup/i.test(message));
      expect(backupMessages).toEqual([expectedMessage]);
      expect(harness.errorSpy.mock.calls.flat().join("\n")).not.toMatch(
        /untrusted-location|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/u,
      );
      expect(harness.runOpenshellSpy).not.toHaveBeenCalledWith(
        ["sandbox", "delete", "alpha"],
        expect.anything(),
      );
      expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
      expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
    },
  );
  it("uses only the owning registry root for ambiguous recovery", { timeout: 30_000 }, async () => {
    const ownerPort = GATEWAY_PORT === 29081 ? 29082 : 29081;
    const first = retainedRecoveryRecord();
    const harness = createDestroyHarness({
      registryGatewayPort: ownerPort,
      registryEntryOverrides: { gatewayPort: ownerPort, gatewayName: `nemoclaw-${ownerPort}` },
      retainedRecoveryRecords: [first, { ...first, recordId: "e".repeat(64) }],
      dockerRunResult: { status: 0, stdout: `${"a".repeat(64)}\topenshell\tdefault\tsb-alpha` },
    });
    const ownerPath = path.join(
      nemoclawStateRoot(resolveHome(), ownerPort),
      "rebuild-backups",
      "alpha",
      "2026-11-23",
    );
    harness.getLatestBackupSpy.mockImplementation((_name, port) => ({
      ...backupRecord,
      backupPath: port === ownerPort ? ownerPath : "/tmp/wrong-gateway-canary",
    }));
    await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow("process.exit(1)");
    const output = harness.errorSpy.mock.calls.flat().join("\n");
    expect(output).not.toContain("wrong-gateway-canary");
    expect(harness.getLatestBackupSpy).toHaveBeenCalledExactlyOnceWith("alpha", ownerPort);
    expect(output).toContain(`Latest backup record lists: ${ownerPath}`);
    expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
    expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
  });
  it(
    "does not select an ambient backup when registry ownership is unknown",
    { timeout: 30_000 },
    async () => {
      const first = retainedRecoveryRecord();
      const harness = createDestroyHarness({
        registryEntryPresent: false,
        retainedRecoveryRecords: [first, { ...first, recordId: "e".repeat(64) }],
        dockerRunResult: { status: 0, stdout: `${"a".repeat(64)}\topenshell\tdefault\tsb-alpha` },
      });
      harness.getLatestBackupSpy.mockReturnValue({
        ...backupRecord,
        backupPath: "/tmp/wrong-gateway-canary",
      });
      await expect(harness.destroySandbox("alpha", { yes: true })).rejects.toThrow(
        "process.exit(1)",
      );
      expect(harness.getLatestBackupSpy).not.toHaveBeenCalled();
      const output = harness.errorSpy.mock.calls.flat().join("\n");
      expect(output).toContain("could not identify a backup location");
      expect(output).not.toContain("wrong-gateway-canary");
      expect(harness.resolveRetainedSandboxRecoverySpy).not.toHaveBeenCalled();
      expect(harness.removeSandboxSpy).not.toHaveBeenCalled();
    },
  );
});
