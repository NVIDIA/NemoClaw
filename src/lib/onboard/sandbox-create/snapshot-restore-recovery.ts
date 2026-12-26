// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { restoreRecreatedSandboxStateWithManagedAuthority } from "../../actions/sandbox/snapshot/restore-authority";
import type { SandboxEntry, PendingSandboxRestoreSnapshot } from "../../state/registry/types";
import * as sandboxState from "../../state/sandbox";
import type { RecreatedSandboxRestoreOptions, RestoreResult } from "../../state/sandbox";
import { fingerprintSandboxRecreateValue } from "../sandbox-recreate-transaction";
import { qualifyOnboardRestoreSnapshot } from "./identity-boundary";

type CurrentRestoreSnapshotDependencies = {
  getLatestBackup: typeof sandboxState.getLatestBackup;
  restoreManaged: typeof restoreRecreatedSandboxStateWithManagedAuthority;
  restore: typeof sandboxState.restoreRecreatedSandboxState;
};

const currentRestoreSnapshotDependencies: CurrentRestoreSnapshotDependencies = {
  getLatestBackup: (...args) => sandboxState.getLatestBackup(...args),
  restoreManaged: (...args) => restoreRecreatedSandboxStateWithManagedAuthority(...args),
  restore: (...args) => sandboxState.restoreRecreatedSandboxState(...args),
};

/** Re-read latest snapshot authority at the state-restoration boundary. */
export async function restoreSelectedOnboardSnapshot(
  sandboxName: string,
  backupPath: string,
  restoreOptions: RecreatedSandboxRestoreOptions,
  resolveTarget?: () => SandboxEntry | Promise<SandboxEntry>,
  dependencies: CurrentRestoreSnapshotDependencies = currentRestoreSnapshotDependencies,
  expectedSnapshot?: PendingSandboxRestoreSnapshot,
): Promise<RestoreResult> {
  const latest = dependencies.getLatestBackup(sandboxName);
  if (
    latest?.backupPath !== backupPath ||
    (expectedSnapshot &&
      (expectedSnapshot.backupPath !== backupPath ||
        expectedSnapshot.manifestSha256 !== fingerprintSandboxRecreateValue(latest)))
  ) {
    return {
      success: false,
      restoredDirs: [],
      failedDirs: [],
      restoredFiles: [],
      failedFiles: [],
      error: `Selected restore snapshot for '${sandboxName}' changed before state restoration. Retry the upgrade so it can bind current snapshot authority.`,
    };
  }
  let options = restoreOptions;
  if (expectedSnapshot) {
    const authority = sandboxState.captureSnapshotRestoreAuthority(backupPath, latest);
    if (!authority) {
      throw new Error("Original onboarding snapshot content changed before restore.");
    }
    options = {
      ...restoreOptions,
      authority,
      validateBeforeMutation: async () => {
        qualifyOnboardRestoreSnapshot(
          sandboxName,
          restoreOptions.targetAgentType,
          backupPath,
          expectedSnapshot,
        );
        await restoreOptions.validateBeforeMutation?.();
      },
    };
  }
  return resolveTarget
    ? dependencies.restoreManaged(sandboxName, latest, options, {
        getSandbox: (requestedName) => (requestedName === sandboxName ? resolveTarget() : null),
      })
    : dependencies.restore(sandboxName, backupPath, options);
}
