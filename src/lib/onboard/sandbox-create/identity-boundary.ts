// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import type { DockerSandboxIdentityObservation } from "../../adapters/docker/inspect";
import { normalizePendingSandboxCreateIdentity } from "../../state/registry-normalization";
import {
  normalizePendingCreateCleanupAuthority,
  pendingCreateCleanupAuthorityMatches,
} from "../../state/registry/pending-create-identity";
import type {
  PendingSandboxCreateIdentity,
  PendingSandboxRestoreSnapshot,
} from "../../state/registry/types";
import type { Session } from "../../state/onboard-session";
import * as sandboxState from "../../state/sandbox";
import { fullDockerContainerId } from "../docker-gpu-patch-clone";
import {
  inspectDockerSandboxNameLabeledContainers,
  OPENSHELL_MANAGED_BY_VALUE,
} from "../openshell-docker-sandbox-containers";
import { fingerprintSandboxRecreateValue } from "../sandbox-recreate-transaction";
import type { VerifiedSandboxCreateBoundary } from "../types";

export { captureNativeDockerRecoveryAuthority } from "../gateway/state-ownership";

/** Recover one exact Docker runtime from immutable legacy identity evidence. */
export function resolveLegacyCompatibilityFinalHandoffRuntime(input: {
  readonly checkpoint: PendingSandboxCreateIdentity;
  readonly observation?: DockerSandboxIdentityObservation;
}): string {
  const observation =
    input.observation ?? inspectDockerSandboxNameLabeledContainers(input.checkpoint.sandboxName);
  if (
    observation.status !== "observed" ||
    observation.malformedRows !== 0 ||
    observation.rows.length !== 1
  ) {
    throw new Error(
      "Legacy compatibility recovery could not prove one exact Docker replacement runtime.",
    );
  }
  const [row] = observation.rows;
  const runtimeId = fullDockerContainerId(row?.id);
  if (
    !runtimeId ||
    row?.managedBy !== OPENSHELL_MANAGED_BY_VALUE ||
    !row.sandboxId ||
    fingerprintSandboxRecreateValue(row.sandboxId) !== input.checkpoint.sandboxIdentityFingerprint
  ) {
    throw new Error(
      "Legacy compatibility recovery Docker identity does not match its durable sandbox checkpoint.",
    );
  }
  return runtimeId;
}

/** Flatten one create boundary into its bounded incomplete-create identity. */
export function pendingSandboxCreateIdentityForBoundary(
  boundary: VerifiedSandboxCreateBoundary,
  prior?: PendingSandboxCreateIdentity | null,
  initialCleanupAuthority?: PendingSandboxCreateIdentity["cleanupAuthority"],
): PendingSandboxCreateIdentity {
  const identity: PendingSandboxCreateIdentity = {
    schemaVersion: 1,
    state: "verified-create",
    gatewayName: boundary.gatewayName,
    gatewayPort: boundary.gatewayPort,
    ...(boundary.openshellGatewayStateDir
      ? { openshellGatewayStateDir: boundary.openshellGatewayStateDir }
      : {}),
    sandboxName: boundary.sandboxName,
    lifecycleGeneration: boundary.lifecycleGeneration,
    sandboxIdentityFingerprint: boundary.lifecycleLiveIdentityFingerprint,
    ...(boundary.createAttemptNonce ? { createAttemptNonce: boundary.createAttemptNonce } : {}),
    ...(boundary.managedBootstrapIdentity
      ? { managedBootstrapIdentity: boundary.managedBootstrapIdentity }
      : {}),
    route: boundary.route,
  };
  if (!prior)
    return {
      ...identity,
      ...(initialCleanupAuthority
        ? { cleanupAuthority: structuredClone(initialCleanupAuthority) }
        : {}),
    };
  const {
    managedBootstrapIdentity: priorManagedBootstrapIdentity,
    exactFinalHandoffCommitStarted,
    exactFinalHandoffRuntimeId,
    exactFinalHandoffAcknowledged,
    restoreSnapshot,
    cleanupAuthority,
    ...priorIdentity
  } = prior;
  const { managedBootstrapIdentity, ...identityBeforeManagedBootstrap } = identity;
  if (
    !isDeepStrictEqual(priorIdentity, identityBeforeManagedBootstrap) ||
    (priorManagedBootstrapIdentity !== undefined &&
      priorManagedBootstrapIdentity !== managedBootstrapIdentity)
  ) {
    throw new Error("Final-handoff receipt does not match the verified create boundary.");
  }
  return {
    ...identity,
    ...(exactFinalHandoffCommitStarted ? { exactFinalHandoffCommitStarted } : {}),
    ...(exactFinalHandoffRuntimeId ? { exactFinalHandoffRuntimeId } : {}),
    ...(exactFinalHandoffAcknowledged ? { exactFinalHandoffAcknowledged } : {}),
    ...(restoreSnapshot ? { restoreSnapshot } : {}),
    ...(cleanupAuthority ? { cleanupAuthority: structuredClone(cleanupAuthority) } : {}),
  };
}

/** A resumed create must use the selections captured before its first post-create effect. */
export function resolvePendingCreateCleanupAuthority(
  checkpoint: PendingSandboxCreateIdentity | null,
  selected: unknown,
): NonNullable<PendingSandboxCreateIdentity["cleanupAuthority"]> {
  const authority = normalizePendingCreateCleanupAuthority(selected);
  if (checkpoint && !pendingCreateCleanupAuthorityMatches(checkpoint, authority)) {
    throw new Error("Cannot resume sandbox creation after its cleanup selection changed.");
  }
  return authority;
}

/** Restore the process-local create boundary from one bounded identity. */
export function sandboxCreateBoundaryFromPendingIdentity(
  value: unknown,
): VerifiedSandboxCreateBoundary {
  const identity = normalizePendingSandboxCreateIdentity(value);
  if (!identity) throw new Error("Pending sandbox create identity is unavailable.");
  return {
    sandboxName: identity.sandboxName,
    gatewayName: identity.gatewayName,
    gatewayPort: identity.gatewayPort,
    ...(identity.openshellGatewayStateDir
      ? { openshellGatewayStateDir: identity.openshellGatewayStateDir }
      : {}),
    lifecycleGeneration: identity.lifecycleGeneration,
    lifecycleLiveIdentityFingerprint: identity.sandboxIdentityFingerprint,
    ...(identity.createAttemptNonce ? { createAttemptNonce: identity.createAttemptNonce } : {}),
    ...(identity.managedBootstrapIdentity
      ? { managedBootstrapIdentity: identity.managedBootstrapIdentity }
      : {}),
    route: identity.route,
  };
}

/** A qualified pending create still owns its original archive and can resume. */
export class OnboardSnapshotRestoreIncompleteError extends Error {
  constructor(sandboxName: string, cause?: unknown) {
    const detail = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
    super(
      `State restoration for '${sandboxName}' is incomplete.\n` +
        "The original snapshot and verified replacement were preserved.\n" +
        "Run 'nemoclaw onboard --resume' to retry that snapshot; do not back up the partial replacement." +
        (detail ? `\nRestore cause: ${detail}` : ""),
      { cause },
    );
    this.name = "OnboardSnapshotRestoreIncompleteError";
  }
}

type SnapshotDependencies = Pick<
  typeof sandboxState,
  "getLatestBackup" | "validateRebuildRecoveryManifest"
>;

/** Carry the selected native snapshot through create finalization and its retry. */
export function prepareOnboardSnapshotRestore(
  sandboxName: string,
  agentName: string,
  backupPath: string | null | undefined,
  expected?: PendingSandboxRestoreSnapshot,
): {
  readonly restoreSnapshot?: PendingSandboxRestoreSnapshot;
  readonly preserveSnapshotRestoreForResume?: (cause?: unknown) => never;
} {
  if (!backupPath) return {};
  return {
    restoreSnapshot: qualifyOnboardRestoreSnapshot(sandboxName, agentName, backupPath, expected),
    preserveSnapshotRestoreForResume: (cause): never => {
      throw new OnboardSnapshotRestoreIncompleteError(sandboxName, cause);
    },
  };
}

/** A failed restore can resume only while its existing create owner still matches. */
export function assertOnboardSnapshotRestoreRetry(input: {
  readonly sandboxName: string;
  readonly expectedSessionId: string | undefined;
  readonly expectedTransactionId: string | undefined;
  readonly restoreSnapshot: PendingSandboxRestoreSnapshot | undefined;
  readonly checkpoint: PendingSandboxCreateIdentity;
  readonly session: Session | null;
}): void {
  const { sandboxName, restoreSnapshot, checkpoint, session } = input;
  const transaction = session?.checkpoint?.sandboxRecreate;
  if (
    !restoreSnapshot ||
    !isDeepStrictEqual(checkpoint.restoreSnapshot, restoreSnapshot) ||
    checkpoint.sandboxName !== sandboxName ||
    !session ||
    session.sessionId !== input.expectedSessionId ||
    session.resumable === false ||
    (session.status !== "in_progress" && session.status !== "failed") ||
    !transaction ||
    transaction.id !== input.expectedTransactionId ||
    transaction.sandboxName !== sandboxName ||
    transaction.gatewayName !== checkpoint.gatewayName ||
    transaction.gatewayPort !== checkpoint.gatewayPort ||
    transaction.targetGeneration !== checkpoint.lifecycleGeneration ||
    transaction.targetLiveIdentityFingerprint !== checkpoint.sandboxIdentityFingerprint ||
    transaction.phase !== "created"
  ) {
    throw new Error(
      "The original snapshot no longer has matching pending-create recovery authority.",
    );
  }
}

/** Reuse the snapshot validator and pin the complete manifest before target effects. */
export function qualifyOnboardRestoreSnapshot(
  sandboxName: string,
  agentName: string,
  backupPath: string,
  expected?: PendingSandboxRestoreSnapshot,
  deps: SnapshotDependencies = sandboxState,
): PendingSandboxRestoreSnapshot {
  const latest = deps.getLatestBackup(sandboxName);
  if (!latest || latest.backupPath !== backupPath) {
    throw new Error("The original onboarding restore snapshot is no longer the selected backup.");
  }
  const validation = deps.validateRebuildRecoveryManifest(sandboxName, agentName, latest);
  if (!validation.ok) {
    throw new Error(
      `Cannot resume the original onboarding restore snapshot: ${validation.reason}.`,
    );
  }
  if (!validation.manifest.nativeState) {
    throw new Error("The original onboarding restore snapshot has no native archive authority.");
  }
  const authority = {
    backupPath: validation.manifest.backupPath,
    manifestSha256: fingerprintSandboxRecreateValue(validation.manifest),
  };
  if (
    expected &&
    (expected.backupPath !== authority.backupPath ||
      expected.manifestSha256 !== authority.manifestSha256)
  ) {
    throw new Error(
      "The original onboarding restore snapshot changed; the replacement was preserved.",
    );
  }
  return authority;
}
