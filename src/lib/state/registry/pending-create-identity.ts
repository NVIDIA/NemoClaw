// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hasUnsafeHostMountTerminalText } from "./host-mount";
import { normalizeRuntimeProviderIdentity } from "../../onboard/runtime-provider/contract";
import type { PendingSandboxCreateIdentity, SandboxEntry, SandboxHostMount } from "./types";

const SHA256_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const KEYS = new Set([
  "gatewayName",
  "gatewayPort",
  "openshellGatewayStateDir",
  "lifecycleGeneration",
  "createAttemptNonce",
  "managedBootstrapIdentity",
  "exactFinalHandoffCommitStarted",
  "exactFinalHandoffRuntimeId",
  "exactFinalHandoffAcknowledged",
  "route",
  "sandboxIdentityFingerprint",
  "sandboxName",
  "schemaVersion",
  "state",
  "restoreSnapshot",
  "cleanupAuthority",
]);
const LEGACY_POLICY_KEYS = new Set([
  "observedPolicyAuthority",
  "policyAuthority",
  "policyCreationReceipt",
  "policyHash",
  "policyVersion",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize the bounded identity checkpoint for one incomplete create. */
export function normalizePendingSandboxCreateIdentity(
  value: unknown,
): PendingSandboxCreateIdentity | undefined {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !KEYS.has(key) && !LEGACY_POLICY_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    value.state !== "verified-create" ||
    typeof value.gatewayName !== "string" ||
    value.gatewayName.length === 0 ||
    !Number.isSafeInteger(value.gatewayPort) ||
    Number(value.gatewayPort) < 1 ||
    Number(value.gatewayPort) > 65_535 ||
    (value.openshellGatewayStateDir !== undefined &&
      (typeof value.openshellGatewayStateDir !== "string" ||
        !path.isAbsolute(value.openshellGatewayStateDir) ||
        path.resolve(value.openshellGatewayStateDir) !== value.openshellGatewayStateDir)) ||
    typeof value.sandboxName !== "string" ||
    value.sandboxName.length === 0 ||
    typeof value.lifecycleGeneration !== "string" ||
    value.lifecycleGeneration.length === 0 ||
    typeof value.sandboxIdentityFingerprint !== "string" ||
    !SHA256_DIGEST_PATTERN.test(value.sandboxIdentityFingerprint) ||
    (value.createAttemptNonce !== undefined &&
      (typeof value.createAttemptNonce !== "string" ||
        !/^[0-9a-f]{62}$/u.test(value.createAttemptNonce))) ||
    (value.managedBootstrapIdentity !== undefined &&
      (typeof value.managedBootstrapIdentity !== "string" ||
        !SHA256_DIGEST_PATTERN.test(value.managedBootstrapIdentity))) ||
    (value.exactFinalHandoffAcknowledged !== undefined &&
      value.exactFinalHandoffAcknowledged !== true) ||
    (value.exactFinalHandoffCommitStarted !== undefined &&
      value.exactFinalHandoffCommitStarted !== true) ||
    (value.exactFinalHandoffRuntimeId !== undefined &&
      (typeof value.exactFinalHandoffRuntimeId !== "string" ||
        !SHA256_DIGEST_PATTERN.test(value.exactFinalHandoffRuntimeId))) ||
    (value.exactFinalHandoffRuntimeId !== undefined &&
      value.exactFinalHandoffCommitStarted !== true) ||
    (value.route === "compatibility" &&
      value.exactFinalHandoffCommitStarted === true &&
      value.exactFinalHandoffRuntimeId === undefined) ||
    (value.exactFinalHandoffAcknowledged === true &&
      value.exactFinalHandoffCommitStarted !== true) ||
    (value.route !== "none" && value.route !== "native" && value.route !== "compatibility")
  ) {
    throw new Error(
      "Sandbox registry contains an invalid pending sandbox create verification; repair the registry before continuing",
    );
  }
  return {
    schemaVersion: 1,
    state: "verified-create",
    gatewayName: value.gatewayName,
    gatewayPort: Number(value.gatewayPort),
    ...(typeof value.openshellGatewayStateDir === "string"
      ? { openshellGatewayStateDir: value.openshellGatewayStateDir }
      : {}),
    sandboxName: value.sandboxName,
    lifecycleGeneration: value.lifecycleGeneration,
    sandboxIdentityFingerprint: value.sandboxIdentityFingerprint,
    ...(value.createAttemptNonce ? { createAttemptNonce: value.createAttemptNonce } : {}),
    ...(typeof value.managedBootstrapIdentity === "string"
      ? { managedBootstrapIdentity: value.managedBootstrapIdentity }
      : {}),
    route: value.route,
    ...(value.cleanupAuthority === undefined
      ? {}
      : { cleanupAuthority: normalizePendingCreateCleanupAuthority(value.cleanupAuthority) }),
    ...(value.restoreSnapshot === undefined
      ? {}
      : { restoreSnapshot: normalizeRestoreSnapshot(value.restoreSnapshot) }),
    ...(value.exactFinalHandoffCommitStarted === true
      ? { exactFinalHandoffCommitStarted: true as const }
      : {}),
    ...(typeof value.exactFinalHandoffRuntimeId === "string"
      ? { exactFinalHandoffRuntimeId: value.exactFinalHandoffRuntimeId }
      : {}),
    ...(value.exactFinalHandoffAcknowledged === true
      ? { exactFinalHandoffAcknowledged: true as const }
      : {}),
  };
}

/** Decode captured mount identities without re-statting paths during recovery or destroy. */
export function normalizePendingCreateCleanupAuthority(
  value: unknown,
): NonNullable<PendingSandboxCreateIdentity["cleanupAuthority"]> {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 3 ||
    typeof value.openshellDriver !== "string" ||
    !/^[a-z][a-z0-9-]{0,62}$/u.test(value.openshellDriver) ||
    typeof value.agent !== "string" ||
    !/^[a-z][a-z0-9-]{0,127}$/u.test(value.agent) ||
    !Array.isArray(value.hostMounts)
  ) {
    throw new Error("Pending sandbox create cleanup authority is invalid.");
  }
  const sources = new Set<string>();
  const targets = new Set<string>();
  const hostMounts: SandboxHostMount[] = value.hostMounts.map((mount: unknown) => {
    if (
      !isRecord(mount) ||
      Object.keys(mount).length !== 4 ||
      typeof mount.source !== "string" ||
      hasUnsafeHostMountTerminalText(mount.source) ||
      !path.isAbsolute(mount.source) ||
      path.resolve(mount.source) !== mount.source ||
      typeof mount.target !== "string" ||
      hasUnsafeHostMountTerminalText(mount.target) ||
      !mount.target.startsWith("/sandbox/") ||
      path.posix.normalize(mount.target) !== mount.target ||
      mount.readOnly !== true ||
      !isRecord(mount.sourceIdentity) ||
      Object.keys(mount.sourceIdentity).length !== 2 ||
      typeof mount.sourceIdentity.device !== "string" ||
      !/^(0|[1-9][0-9]*)$/u.test(mount.sourceIdentity.device) ||
      typeof mount.sourceIdentity.inode !== "string" ||
      !/^(0|[1-9][0-9]*)$/u.test(mount.sourceIdentity.inode) ||
      sources.has(mount.source) ||
      targets.has(mount.target)
    ) {
      throw new Error("Pending sandbox create host mount authority is invalid.");
    }
    sources.add(mount.source);
    targets.add(mount.target);
    return {
      source: mount.source,
      target: mount.target,
      readOnly: true,
      sourceIdentity: { device: mount.sourceIdentity.device, inode: mount.sourceIdentity.inode },
    };
  });
  return { openshellDriver: value.openshellDriver, agent: value.agent, hostMounts };
}

/** The only overlay allowed between route admission and final registration. */
export function withVerifiedCreateCheckpoint(
  entry: SandboxEntry,
  checkpoint: PendingSandboxCreateIdentity,
): SandboxEntry {
  if (
    checkpoint.cleanupAuthority &&
    entry.openshellDriver != null &&
    normalizeRuntimeProviderIdentity(entry.openshellDriver) !==
      checkpoint.cleanupAuthority.openshellDriver
  ) {
    throw new Error(
      "Cannot replace the reserved runtime provider with verified create cleanup authority",
    );
  }
  return {
    ...entry,
    gatewayPort: checkpoint.gatewayPort,
    lifecycleGeneration: checkpoint.lifecycleGeneration,
    lifecycleLiveIdentityFingerprint: checkpoint.sandboxIdentityFingerprint,
    ...(checkpoint.cleanupAuthority ? structuredClone(checkpoint.cleanupAuthority) : {}),
    pendingCreateIdentity: checkpoint,
  };
}

/** Legacy checkpoints lack this claim; never synthesize it from ambient defaults. */
export function pendingCreateCleanupAuthorityMatches(
  checkpoint: PendingSandboxCreateIdentity,
  selection: Pick<SandboxEntry, "openshellDriver" | "agent" | "hostMounts">,
): boolean {
  return (
    checkpoint.cleanupAuthority === undefined ||
    isDeepStrictEqual(checkpoint.cleanupAuthority, {
      openshellDriver: selection.openshellDriver,
      agent: selection.agent,
      hostMounts: selection.hostMounts ?? [],
    })
  );
}

function normalizeRestoreSnapshot(value: unknown) {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 2 ||
    typeof value.backupPath !== "string" ||
    !path.isAbsolute(value.backupPath) ||
    path.resolve(value.backupPath) !== value.backupPath ||
    typeof value.manifestSha256 !== "string" ||
    !SHA256_DIGEST_PATTERN.test(value.manifestSha256)
  ) {
    throw new Error("Pending sandbox restore snapshot authority is invalid.");
  }
  return { backupPath: value.backupPath, manifestSha256: value.manifestSha256 };
}
