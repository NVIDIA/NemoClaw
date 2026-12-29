// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as restoreWindow from "../actions/sandbox/runtime/openclaw-lifecycle";
import { finalizeCreatedSandbox } from "./created-sandbox-finalization";
import { OnboardSnapshotRestoreIncompleteError } from "./sandbox-create/identity-boundary";
import { runAsyncWithPostCreateRecovery } from "./sandbox-create/orchestration";
import {
  hermesRestoreDependencies,
  hermesRestoreOptions,
  preparedRestoreAuthority,
} from "./__test-helpers__/snapshot-restore-finalization";

beforeEach(() => {
  vi.spyOn(restoreWindow, "beginUnregisteredOpenClawBackupQuiesce").mockResolvedValue({
    ok: true,
    window: { sandboxName: "openclaw", kind: "backup" },
  });
});

afterEach(() => vi.restoreAllMocks());

describe("created sandbox snapshot retry", () => {
  it.each(
    (["migration", "route write", "gateway readiness"] as const).flatMap((failure) =>
      (["complete", "incomplete", "thrown"] as const).map((cleanup) => ({ failure, cleanup })),
    ),
  )(
    "preserves snapshot retry after $failure only when offline cleanup is complete ($cleanup)",
    async ({ failure, cleanup }) => {
      const { deps } = hermesRestoreDependencies();
      const routeError = new Error("native route write interrupted");
      const preserveSnapshotRestoreForResume = vi.fn((cause?: unknown): never => {
        throw new OnboardSnapshotRestoreIncompleteError("openclaw", cause);
      });
      vi.spyOn(restoreWindow, "prepareUnregisteredOpenClawPostRestoreDoctor").mockImplementation(
        async ({ sandboxName }) =>
          failure === "migration"
            ? { ok: false, stage: "doctor", detail: "migration interrupted" }
            : { ok: true, window: { sandboxName } },
      );
      const abort = vi
        .spyOn(restoreWindow, "abortUnregisteredOpenClawPostRestoreDoctor")
        .mockImplementation(
          {
            complete: async () => ({ ok: true as const }),
            incomplete: async () => ({
              ok: false as const,
              stage: "abort" as const,
              detail: "cleanup incomplete",
            }),
            thrown: async () => {
              throw new Error("cleanup transport interrupted");
            },
          }[cleanup],
        );
      const finish = vi
        .spyOn(restoreWindow, "finishUnregisteredOpenClawPostRestoreDoctor")
        .mockResolvedValue({
          ok: false,
          stage: "restart",
          detail: "gateway did not become healthy",
        });
      const recordRecovery = vi.fn();
      const revalidateSnapshotRestoreRetry = vi.fn();
      const writeRestoredOpenclawInferenceRoute = vi.fn(
        {
          migration: async () => {},
          "route write": async () => {
            throw routeError;
          },
          "gateway readiness": async () => {},
        }[failure],
      );
      const operation = runAsyncWithPostCreateRecovery(
        () =>
          finalizeCreatedSandbox(
            {
              ...hermesRestoreOptions(),
              sandboxName: "openclaw",
              targetAgentType: "openclaw",
              restoreBackupPath: "/tmp/original-openclaw-backup",
              gatewayName: "nemoclaw-9090",
              reconcileOpenClawInference: true,
            },
            {
              ...deps,
              ...preparedRestoreAuthority("openclaw"),
              preserveSnapshotRestoreForResume,
              writeRestoredOpenclawInferenceRoute,
            },
          ),
        recordRecovery,
        revalidateSnapshotRestoreRetry,
      );
      await expect(operation).rejects.toMatchObject(
        {
          complete: {
            name: "OnboardSnapshotRestoreIncompleteError",
            cause: {
              migration: expect.objectContaining({
                message: "OpenClaw restored state migration failed (doctor).",
              }),
              "route write": routeError,
              "gateway readiness": expect.objectContaining({
                message: "OpenClaw restored gateway did not return healthy (restart).",
              }),
            }[failure],
          },
          incomplete: {
            name: "Error",
            message:
              "Offline restore cleanup did not converge; snapshot resume authority was not released.",
          },
          thrown: { name: "Error", message: "cleanup transport interrupted" },
        }[cleanup],
      );
      expect(preserveSnapshotRestoreForResume).toHaveBeenCalledTimes(
        cleanup === "complete" ? 1 : 0,
      );
      expect(revalidateSnapshotRestoreRetry).toHaveBeenCalledTimes(cleanup === "complete" ? 1 : 0);
      expect(recordRecovery).toHaveBeenCalledTimes(cleanup === "complete" ? 0 : 1);
      expect(abort).toHaveBeenCalledOnce();
      expect(finish).toHaveBeenCalledTimes(failure === "gateway readiness" ? 1 : 0);
      expect(writeRestoredOpenclawInferenceRoute).toHaveBeenCalledTimes(
        failure === "migration" ? 0 : 1,
      );
      expect(deps.register).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      failure: "thrown",
      abort: async (): Promise<never> => {
        throw new Error("cleanup transport failed");
      },
      message: "cleanup transport failed",
    },
    {
      failure: "incomplete",
      abort: async () => ({ ok: false, stage: "restart", detail: "cleanup failed" }) as never,
      message: "cleanup did not converge",
    },
  ])("does not mark failed OpenClaw cleanup $failure as resumable", async ({ abort, message }) => {
    const { deps } = hermesRestoreDependencies();
    const preserveSnapshotRestoreForResume = vi.fn(deps.preserveSnapshotRestoreForResume);
    vi.spyOn(restoreWindow, "abortUnregisteredOpenClawPostRestoreDoctor").mockImplementation(abort);
    await expect(
      finalizeCreatedSandbox(
        {
          ...hermesRestoreOptions(),
          sandboxName: "openclaw",
          targetAgentType: "openclaw",
          restoreBackupPath: "/tmp/original-openclaw-backup",
        },
        {
          ...deps,
          ...preparedRestoreAuthority("openclaw"),
          preserveSnapshotRestoreForResume,
          restoreRecreatedSandboxState: async () => {
            throw new Error("copy interrupted");
          },
        },
      ),
    ).rejects.toThrow(message);
    expect(preserveSnapshotRestoreForResume).not.toHaveBeenCalled();
    expect(deps.register).not.toHaveBeenCalled();
  });

  it.each([
    {
      failure: "returned failure",
      restore: async () => ({
        success: false,
        restoredDirs: [],
        failedDirs: ["."],
        restoredFiles: [],
        failedFiles: [],
        error: "copy interrupted",
      }),
      message: "copy interrupted",
    },
    {
      failure: "thrown failure",
      restore: async (): Promise<never> => {
        throw new Error("transport interrupted");
      },
      message: "transport interrupted",
    },
  ])(
    "keeps a qualified original snapshot resumable after a $failure",
    async ({ restore, message }) => {
      const { deps } = hermesRestoreDependencies();
      const preserveSnapshotRestoreForResume = vi.fn(deps.preserveSnapshotRestoreForResume);
      await expect(
        finalizeCreatedSandbox(hermesRestoreOptions(), {
          ...deps,
          restoreRecreatedSandboxState: restore,
          preserveSnapshotRestoreForResume,
        }),
      ).rejects.toThrow(message);
      expect(preserveSnapshotRestoreForResume).toHaveBeenCalledOnce();
      expect(preserveSnapshotRestoreForResume).toHaveBeenCalledWith(expect.any(Error));
      expect(deps.register).not.toHaveBeenCalled();
    },
  );

  it("rechecks the restored Hermes startup before migration and publication", async () => {
    const { deps, order } = hermesRestoreDependencies();
    await finalizeCreatedSandbox(
      {
        ...hermesRestoreOptions(),
        preUpgradeBackup: true,
        restoreBackupPath: "/tmp/hermes-backup",
      },
      deps,
    );
    expect(order).toEqual(["restore", "verify", "migrate", "verify", "verify", "register"]);
  });

  it.each([
    {
      failure: "before migration",
      configure: (
        verify: ReturnType<typeof hermesRestoreDependencies>["verifyHermesRestoredStartup"],
      ) => verify.mockRejectedValueOnce(new Error("restored startup was replaced")),
      expectedOrder: ["restore", "verify"],
      expectedSuccessNotes: 0,
    },
    {
      failure: "after migration",
      configure: (
        verify: ReturnType<typeof hermesRestoreDependencies>["verifyHermesRestoredStartup"],
      ) =>
        verify
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new Error("restored startup was replaced")),
      expectedOrder: ["restore", "verify", "migrate", "verify"],
      expectedSuccessNotes: 0,
    },
    {
      failure: "before registration",
      configure: (
        verify: ReturnType<typeof hermesRestoreDependencies>["verifyHermesRestoredStartup"],
      ) =>
        verify
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new Error("restored startup was replaced")),
      expectedOrder: ["restore", "verify", "migrate", "verify", "verify"],
      expectedSuccessNotes: 1,
    },
  ])(
    "rejects changed restored Hermes startup $failure",
    async ({ configure, expectedOrder, expectedSuccessNotes }) => {
      const { deps, order, verifyHermesRestoredStartup } = hermesRestoreDependencies();
      configure(verifyHermesRestoredStartup);
      await expect(
        finalizeCreatedSandbox(
          {
            ...hermesRestoreOptions(),
            preUpgradeBackup: true,
            restoreBackupPath: "/tmp/hermes-backup",
          },
          deps,
        ),
      ).rejects.toThrow("restored startup was replaced");
      expect(deps.register).not.toHaveBeenCalled();
      expect(order).toEqual(expectedOrder);
      expect(
        deps.note.mock.calls.filter(([line]) => line.includes("✓ State restored")),
      ).toHaveLength(expectedSuccessNotes);
    },
  );

  const migrationError = new Error("migration transport interrupted");
  it.each([
    {
      failure: "returned failure",
      migrate: async () => ({ status: 1, stdout: "", stderr: "migration collision" }),
      message: "migration collision",
      cause: expect.any(Error),
    },
    {
      failure: "thrown failure",
      migrate: async (): Promise<never> => {
        throw migrationError;
      },
      message: "migration transport interrupted",
      cause: migrationError,
    },
  ])(
    "preserves the original snapshot and migration cause after $failure",
    async ({ migrate, message, cause }) => {
      const { deps } = hermesRestoreDependencies();
      const operation = finalizeCreatedSandbox(
        {
          ...hermesRestoreOptions(),
          preUpgradeBackup: true,
          restoreBackupPath: "/tmp/hermes-backup",
        },
        {
          ...deps,
          migrateHermesLegacyDashboardState: migrate,
        },
      );
      await expect(operation).rejects.toMatchObject({
        name: "OnboardSnapshotRestoreIncompleteError",
        message: expect.stringContaining(message),
        cause,
      });
      await expect(operation).rejects.toThrow("nemoclaw onboard --resume");
      expect(deps.register).not.toHaveBeenCalled();
    },
  );
});
