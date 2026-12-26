// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { vi } from "vitest";
import type { SandboxEntry } from "../../state/registry";
import type {
  CreatedSandboxFinalizationDeps,
  CreatedSandboxFinalizationOptions,
} from "../created-sandbox-finalization";
import { OnboardSnapshotRestoreIncompleteError } from "../sandbox-create/identity-boundary";

export function preparedRestoreAuthority(sandboxName: string) {
  const prepared = { name: sandboxName } as SandboxEntry;
  return {
    prepareRegistration: () => prepared,
    revalidatePreparedRegistration: (target: SandboxEntry) => target,
  };
}

export function hermesRestoreOptions(): CreatedSandboxFinalizationOptions {
  return {
    sandboxName: "hermes",
    restoreBackupPath: "/tmp/original-hermes-backup",
    preUpgradeBackup: false,
    targetAgentType: "hermes",
    validateManagedDcode: false,
    provider: "compatible-endpoint",
    model: "demo",
    preferredInferenceApi: null,
  };
}

export function hermesRestoreDependencies() {
  const order: string[] = [];
  const verifyHermesRestoredStartup = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const deps = {
    ...preparedRestoreAuthority("hermes"),
    preserveSnapshotRestoreForResume: (cause?: unknown): never => {
      throw new OnboardSnapshotRestoreIncompleteError("hermes", cause);
    },
    restoreRecreatedSandboxState: vi.fn<
      CreatedSandboxFinalizationDeps["restoreRecreatedSandboxState"]
    >(async () => {
      order.push("restore");
      return {
        success: true,
        restoredDirs: ["."],
        failedDirs: [],
        restoredFiles: [],
        failedFiles: [],
        verifyHermesRestoredStartup: async () => {
          order.push("verify");
          await verifyHermesRestoredStartup();
        },
      };
    }),
    migrateHermesLegacyDashboardState: vi.fn(async () => {
      order.push("migrate");
      return { status: 0, stdout: "", stderr: "" };
    }),
    getDcodeSelectionDrift: vi.fn(),
    register: vi.fn(() => {
      order.push("register");
    }),
    note: vi.fn(),
    error: vi.fn(),
    exitProcess: (): never => {
      throw new Error("unexpected exit");
    },
  } satisfies CreatedSandboxFinalizationDeps;
  return { deps, order, verifyHermesRestoredStartup };
}
