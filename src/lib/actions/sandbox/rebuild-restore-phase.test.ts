// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as restoreWindow from "./runtime/openclaw-lifecycle";
import { runRebuildRestorePhase } from "./rebuild-restore-phase";
import * as snapshotRestore from "./snapshot/restore-authority";

const backupManifest = {
  agentType: "openclaw",
  backupPath: "/backups/alpha/timestamp",
} as never;

describe("rebuild filesystem restore", () => {
  beforeEach(() => {
    vi.spyOn(restoreWindow, "beginUnregisteredOpenClawBackupQuiesce").mockResolvedValue({
      ok: true,
      window: { sandboxName: "alpha", kind: "backup" },
    });
    vi.spyOn(restoreWindow, "abortUnregisteredOpenClawPostRestoreDoctor").mockResolvedValue({
      ok: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("restores complete native state through managed authority without replaying policy state", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const restore = vi
      .spyOn(snapshotRestore, "restoreRecreatedSandboxStateWithManagedAuthority")
      .mockResolvedValue({
        success: true,
        restoredDirs: ["."],
        restoredFiles: [],
        failedDirs: [],
        failedFiles: [],
      });

    const result = await runRebuildRestorePhase({
      sandboxName: "alpha",
      targetAgentType: "openclaw",
      backupManifest,
      log: vi.fn(),
    });

    expect(restore).toHaveBeenCalledWith(
      "alpha",
      backupManifest,
      { targetAgentType: "openclaw" },
      { getSandbox: expect.any(Function) },
    );
    expect(result).toEqual({
      restoreSucceeded: true,
      openClawDoctorWindow: { sandboxName: "alpha", kind: "backup" },
    });
    expect(restoreWindow.beginUnregisteredOpenClawBackupQuiesce).toHaveBeenCalledExactlyOnceWith(
      "alpha",
      undefined,
    );
    expect(
      vi.mocked(restoreWindow.beginUnregisteredOpenClawBackupQuiesce).mock.invocationCallOrder[0],
    ).toBeLessThan(restore.mock.invocationCallOrder[0]!);
  });

  it("keeps the gateway-down window after restoring native OpenClaw state (#11764)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(snapshotRestore, "restoreRecreatedSandboxStateWithManagedAuthority").mockResolvedValue(
      {
        success: true,
        restoredDirs: ["."],
        restoredFiles: [],
        failedDirs: [],
        failedFiles: [],
      },
    );

    await expect(
      runRebuildRestorePhase({
        sandboxName: "alpha",
        targetAgentType: "openclaw",
        backupManifest,
        log: vi.fn(),
      }),
    ).resolves.toMatchObject({
      restoreSucceeded: true,
      openClawDoctorWindow: { sandboxName: "alpha", kind: "backup" },
    });
  });

  it("uses the same whole-state restore for custom images", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const restore = vi
      .spyOn(snapshotRestore, "restoreRecreatedSandboxStateWithManagedAuthority")
      .mockResolvedValue({
        success: true,
        restoredDirs: ["."],
        restoredFiles: [],
        failedDirs: [],
        failedFiles: [],
      });

    await runRebuildRestorePhase({
      sandboxName: "alpha",
      targetAgentType: "openclaw",
      backupManifest,
      log: vi.fn(),
    });

    expect(restore).toHaveBeenCalledWith(
      "alpha",
      backupManifest,
      { targetAgentType: "openclaw" },
      { getSandbox: expect.any(Function) },
    );
  });

  it("carries the frozen OpenShell target into SSH restore reads (#10514)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const restore = vi
      .spyOn(snapshotRestore, "restoreRecreatedSandboxStateWithManagedAuthority")
      .mockResolvedValue({
        success: true,
        restoredDirs: ["."],
        restoredFiles: [],
        failedDirs: [],
        failedFiles: [],
      });
    const runtimeSelection = {
      gatewayName: "nemoclaw-8081",
      localTlsDir: "/authority/tls",
      workspace: "default",
    };

    await runRebuildRestorePhase({
      sandboxName: "alpha",
      targetAgentType: "openclaw",
      backupManifest,
      runtimeSelection,
      log: vi.fn(),
    });

    expect(restore).toHaveBeenCalledWith(
      "alpha",
      backupManifest,
      { targetAgentType: "openclaw", runtimeSelection },
      { getSandbox: expect.any(Function) },
    );
  });

  it("migrates retired Hermes dashboard state after the whole-home transfer", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const verifyHermesRestoredStartup = vi.fn();
    const restore = vi
      .spyOn(snapshotRestore, "restoreRecreatedSandboxStateWithManagedAuthority")
      .mockResolvedValue({
        success: true,
        restoredDirs: ["."],
        restoredFiles: [],
        failedDirs: [],
        failedFiles: [],
        verifyHermesRestoredStartup,
      });
    const migrate = vi.fn().mockResolvedValue({ status: 0, stdout: "", stderr: "" });

    await expect(
      runRebuildRestorePhase({
        sandboxName: "hermes",
        targetAgentType: "hermes",
        backupManifest: { agentType: "hermes", backupPath: "/tmp/rebuild-backup" } as never,
        log: vi.fn(),
        migrateHermesLegacyDashboardState: migrate,
      }),
    ).resolves.toEqual({ restoreSucceeded: true, verifyHermesRestoredStartup });
    expect(restore).toHaveBeenCalledOnce();
    expect(migrate).toHaveBeenCalledExactlyOnceWith("hermes", undefined);
    expect(restore.mock.invocationCallOrder[0]).toBeLessThan(migrate.mock.invocationCallOrder[0]!);
    expect(verifyHermesRestoredStartup).toHaveBeenCalledTimes(2);
    expect(verifyHermesRestoredStartup.mock.invocationCallOrder[0]).toBeLessThan(
      migrate.mock.invocationCallOrder[0]!,
    );
    expect(migrate.mock.invocationCallOrder[0]).toBeLessThan(
      verifyHermesRestoredStartup.mock.invocationCallOrder[1]!,
    );
  });

  it.each([
    {
      when: "before",
      makeVerification: () => vi.fn().mockRejectedValue(new Error("restored startup changed")),
      migrations: 0,
    },
    {
      when: "during",
      makeVerification: () =>
        vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockRejectedValue(new Error("restored startup changed")),
      migrations: 1,
    },
  ])(
    "rejects a restored startup that changes $when migration",
    async ({ makeVerification, migrations }) => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const verifyHermesRestoredStartup = makeVerification();
      vi.spyOn(
        snapshotRestore,
        "restoreRecreatedSandboxStateWithManagedAuthority",
      ).mockResolvedValue({
        success: true,
        restoredDirs: ["."],
        restoredFiles: [],
        failedDirs: [],
        failedFiles: [],
        verifyHermesRestoredStartup,
      });
      const migrate = vi.fn().mockResolvedValue({ status: 0, stdout: "", stderr: "" });
      const result = await runRebuildRestorePhase({
        sandboxName: "hermes",
        targetAgentType: "hermes",
        backupManifest,
        log: vi.fn(),
        migrateHermesLegacyDashboardState: migrate,
      });
      expect(result.restoreSucceeded).toBe(false);
      expect(migrate).toHaveBeenCalledTimes(migrations);
    },
  );

  it("fails closed when retired Hermes dashboard state cannot be migrated", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(snapshotRestore, "restoreRecreatedSandboxStateWithManagedAuthority").mockResolvedValue(
      {
        success: true,
        restoredDirs: ["."],
        restoredFiles: [],
        failedDirs: [],
        failedFiles: [],
      },
    );

    const result = await runRebuildRestorePhase({
      sandboxName: "hermes",
      targetAgentType: "hermes",
      backupManifest: { agentType: "hermes", backupPath: "/tmp/rebuild-backup" } as never,
      log: vi.fn(),
      migrateHermesLegacyDashboardState: vi.fn().mockResolvedValue({
        status: 1,
        stdout: "",
        stderr: "conflicting legacy state",
      }),
    });

    expect(result).toEqual({ restoreSucceeded: false });
    expect(consoleError.mock.calls.flat().join("\n")).toContain(
      "may contain a partial legacy dashboard-state migration",
    );
  });

  it("fails closed when the Hermes migration transport throws", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(snapshotRestore, "restoreRecreatedSandboxStateWithManagedAuthority").mockResolvedValue(
      {
        success: true,
        restoredDirs: ["."],
        restoredFiles: [],
        failedDirs: [],
        failedFiles: [],
      },
    );
    const log = vi.fn();

    const result = await runRebuildRestorePhase({
      sandboxName: "hermes",
      targetAgentType: "hermes",
      backupManifest: { agentType: "hermes", backupPath: "/tmp/rebuild-backup" } as never,
      log,
      migrateHermesLegacyDashboardState: vi
        .fn()
        .mockRejectedValue(new Error("sandbox command transport failed")),
    });

    expect(result).toEqual({ restoreSucceeded: false });
    expect(log).toHaveBeenCalledWith(
      "Hermes legacy dashboard-state migration transport failed: sandbox command transport failed",
    );
  });

  it("surfaces a filesystem restore failure without inventing policy recovery", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.fn();
    vi.spyOn(snapshotRestore, "restoreRecreatedSandboxStateWithManagedAuthority").mockResolvedValue(
      {
        success: false,
        restoredDirs: [],
        restoredFiles: [],
        failedDirs: ["."],
        failedFiles: [],
        error: "native state archive failed validation",
      },
    );

    const result = await runRebuildRestorePhase({
      sandboxName: "alpha",
      targetAgentType: "openclaw",
      backupManifest,
      log,
    });

    expect(result).toEqual({ restoreSucceeded: false });
    expect(consoleError).toHaveBeenCalledWith(
      "  Restore blocked: native state archive failed validation",
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("error=native state archive failed validation"),
    );
  });

  it("enters and returns the OpenClaw backup-quiesce window even when no backup archive exists", async () => {
    const restore = vi.spyOn(snapshotRestore, "restoreRecreatedSandboxStateWithManagedAuthority");

    const result = await runRebuildRestorePhase({
      sandboxName: "alpha",
      targetAgentType: "openclaw",
      backupManifest: null,
      log: vi.fn(),
    });

    expect(restore).not.toHaveBeenCalled();
    expect(restoreWindow.beginUnregisteredOpenClawBackupQuiesce).toHaveBeenCalledExactlyOnceWith(
      "alpha",
      undefined,
    );
    expect(result).toEqual({
      restoreSucceeded: true,
      openClawDoctorWindow: { sandboxName: "alpha", kind: "backup" },
    });
  });
});
