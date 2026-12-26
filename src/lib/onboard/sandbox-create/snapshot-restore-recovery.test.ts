// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import { normalizePendingSandboxCreateIdentity } from "../../state/registry/pending-create-identity";
import { createSession } from "../../state/onboard-session";
import { beginSandboxRecreateTransaction } from "../sandbox-recreate-transaction";
import type { RebuildManifest } from "../../state/sandbox";
import {
  pendingSandboxCreateIdentityForBoundary,
  sandboxCreateBoundaryFromPendingIdentity,
} from "./identity-boundary";
import {
  assertOnboardSnapshotRestoreRetry,
  OnboardSnapshotRestoreIncompleteError,
  qualifyOnboardRestoreSnapshot,
} from "./identity-boundary";
import { runAsyncWithPostCreateRecovery, shouldInspectExistingSandbox } from "./orchestration";

const manifest: RebuildManifest = {
  version: 2,
  sandboxName: "hermes",
  timestamp: "2026-12-21T00:00:00.000Z",
  agentType: "hermes",
  agentVersion: "1",
  expectedVersion: "1",
  backupPath: "/private/backups/hermes/2026-12-21T00:00:00.000Z",
  blueprintDigest: null,
  nativeState: { root: "/sandbox", archive: "native-home.tar", sha256: "a".repeat(64) },
};
const boundary = {
  sandboxName: "hermes",
  gatewayName: "owned-gateway",
  gatewayPort: 8080,
  lifecycleGeneration: "generation-1",
  lifecycleLiveIdentityFingerprint: "b".repeat(64),
  createAttemptNonce: "c".repeat(62),
  route: "none" as const,
};

function snapshotDeps(value = manifest) {
  return {
    getLatestBackup: vi.fn(() => value),
    validateRebuildRecoveryManifest: vi.fn(() => ({ ok: true as const, manifest: value })),
  };
}

function restoreRetryInput() {
  const restoreSnapshot = qualifyOnboardRestoreSnapshot(
    "hermes",
    "hermes",
    manifest.backupPath,
    undefined,
    snapshotDeps(),
  );
  const checkpoint = { ...pendingSandboxCreateIdentityForBoundary(boundary), restoreSnapshot };
  const session = createSession({ sandboxName: "hermes" });
  const transaction = beginSandboxRecreateTransaction(session, {
    sandboxName: "hermes",
    gatewayName: boundary.gatewayName,
    gatewayPort: boundary.gatewayPort,
    sourceEntry: null,
    observation: { state: "missing", liveIdentityFingerprint: null },
    targetIntentFingerprint: "e".repeat(64),
    id: "snapshot-transaction",
    targetGeneration: boundary.lifecycleGeneration,
  });
  session.checkpoint = {
    ...session.checkpoint!,
    sandboxRecreate: {
      ...transaction,
      phase: "created",
      targetLiveIdentityFingerprint: checkpoint.sandboxIdentityFingerprint,
    },
  };
  return {
    sandboxName: "hermes",
    expectedSessionId: session.sessionId,
    expectedTransactionId: transaction.id,
    restoreSnapshot,
    checkpoint,
    session,
  };
}

describe("pending create native restore recovery", () => {
  it("admits the original failed session and exact created target", () => {
    const input = restoreRetryInput();
    input.session.status = "failed";
    expect(() => assertOnboardSnapshotRestoreRetry(input)).not.toThrow();
  });

  it.each([
    { label: "session owner", session: { sessionId: "replacement-session" } },
    { label: "retained recovery", session: { status: "recovery_required" as const } },
    { label: "nonresumable session", session: { resumable: false } },
    { label: "completed session", session: { status: "complete" as const } },
    { label: "transaction owner", transaction: { id: "other-transaction" } },
    { label: "target identity", transaction: { targetLiveIdentityFingerprint: "f".repeat(64) } },
    { label: "target generation", transaction: { targetGeneration: "other-generation" } },
    { label: "gateway", transaction: { gatewayName: "other-gateway" } },
    { label: "gateway port", transaction: { gatewayPort: 8099 } },
    { label: "lifecycle phase", transaction: { phase: "registry_committing" as const } },
    {
      label: "snapshot authority",
      checkpoint: {
        restoreSnapshot: { backupPath: manifest.backupPath, manifestSha256: "f".repeat(64) },
      },
    },
    { label: "checkpoint sandbox", checkpoint: { sandboxName: "other-sandbox" } },
  ])("blocks actual retry qualification after changed $label", (change) => {
    const input = restoreRetryInput();
    input.session = {
      ...input.session,
      ...change.session,
      checkpoint: {
        ...input.session.checkpoint!,
        sandboxRecreate: {
          ...input.session.checkpoint!.sandboxRecreate!,
          ...change.transaction,
        },
      },
    };
    input.checkpoint = { ...input.checkpoint, ...change.checkpoint };
    const targetMutation = vi.fn();
    expect(() => {
      assertOnboardSnapshotRestoreRetry(input);
      targetMutation();
    }).toThrow("matching pending-create recovery authority");
    expect(targetMutation).not.toHaveBeenCalled();
  });

  it("retains the original manifest through checkpoint serialization and final handoff", () => {
    const deps = snapshotDeps();
    const restoreSnapshot = qualifyOnboardRestoreSnapshot(
      "hermes",
      "hermes",
      manifest.backupPath,
      undefined,
      deps,
    );
    const checkpoint = normalizePendingSandboxCreateIdentity(
      JSON.parse(
        JSON.stringify({
          ...pendingSandboxCreateIdentityForBoundary(boundary),
          restoreSnapshot,
        }),
      ),
    )!;
    const resumed = pendingSandboxCreateIdentityForBoundary(
      sandboxCreateBoundaryFromPendingIdentity(checkpoint),
      checkpoint,
    );
    expect(resumed.restoreSnapshot).toEqual(restoreSnapshot);
    expect(
      qualifyOnboardRestoreSnapshot(
        "hermes",
        "hermes",
        resumed.restoreSnapshot!.backupPath,
        resumed.restoreSnapshot,
        deps,
      ),
    ).toEqual(restoreSnapshot);
    expect(deps.validateRebuildRecoveryManifest).toHaveBeenCalledWith("hermes", "hermes", manifest);
    expect(
      shouldInspectExistingSandbox({
        liveExists: true,
        portableLifecycle: false,
        resumingVerifiedCreate: true,
      }),
    ).toBe(false);
  });

  it.each([
    {
      label: "archive",
      patch: { nativeState: { ...manifest.nativeState!, sha256: "d".repeat(64) } },
    },
    { label: "timestamp", patch: { timestamp: "2026-12-22T00:00:00.000Z" } },
    { label: "sandbox", patch: { sandboxName: "other" } },
    { label: "agent", patch: { agentType: "openclaw" } },
  ])("refuses changed $label authority before a restore effect", ({ patch }) => {
    const authority = qualifyOnboardRestoreSnapshot(
      "hermes",
      "hermes",
      manifest.backupPath,
      undefined,
      snapshotDeps(),
    );
    const restore = vi.fn();
    expect(() => {
      qualifyOnboardRestoreSnapshot(
        "hermes",
        "hermes",
        manifest.backupPath,
        authority,
        snapshotDeps({ ...manifest, ...patch }),
      );
      restore();
    }).toThrow("snapshot changed");
    expect(restore).not.toHaveBeenCalled();
  });

  it("rejects a newer partial backup without replacing the original authority", () => {
    const authority = qualifyOnboardRestoreSnapshot(
      "hermes",
      "hermes",
      manifest.backupPath,
      undefined,
      snapshotDeps(),
    );
    const deps = snapshotDeps({ ...manifest, backupPath: "/private/backups/partial" });
    expect(() =>
      qualifyOnboardRestoreSnapshot("hermes", "hermes", authority.backupPath, authority, deps),
    ).toThrow("no longer the selected backup");
    expect(deps.validateRebuildRecoveryManifest).not.toHaveBeenCalled();
    expect(authority.backupPath).toBe(manifest.backupPath);
  });

  it("requires the existing manifest validator before pinning archive authority", () => {
    const deps = {
      getLatestBackup: () => manifest,
      validateRebuildRecoveryManifest: () => ({ ok: false as const, reason: "wrong sandbox root" }),
    };
    expect(() =>
      qualifyOnboardRestoreSnapshot("hermes", "hermes", manifest.backupPath, undefined, deps),
    ).toThrow("wrong sandbox root");
  });

  it.each([
    { backupPath: "relative", manifestSha256: "a".repeat(64) },
    { backupPath: "/private/backups/../other", manifestSha256: "a".repeat(64) },
    { backupPath: manifest.backupPath, manifestSha256: "invalid" },
    { backupPath: manifest.backupPath, manifestSha256: "a".repeat(64), unexpected: true },
  ])("refuses malformed persisted archive authority %#", (restoreSnapshot) => {
    expect(() =>
      normalizePendingSandboxCreateIdentity({
        ...pendingSandboxCreateIdentityForBoundary(boundary),
        restoreSnapshot,
      }),
    ).toThrow("snapshot authority is invalid");
  });

  it("does not create a blocking recovery record for a requalified snapshot failure", async () => {
    const failure = new OnboardSnapshotRestoreIncompleteError("hermes");
    const retained = vi.fn();
    const revalidate = vi.fn();
    await expect(
      runAsyncWithPostCreateRecovery(
        async () => {
          throw failure;
        },
        retained,
        revalidate,
      ),
    ).rejects.toBe(failure);
    expect(revalidate).toHaveBeenCalledOnce();
    expect(retained).not.toHaveBeenCalled();
  });

  it.each([
    {
      scenario: "missing authority",
      failure: new OnboardSnapshotRestoreIncompleteError("hermes"),
      revalidate: undefined,
      revalidationCalls: 0,
      message: "State restoration for 'hermes' is incomplete",
    },
    {
      scenario: "changed authority",
      failure: new OnboardSnapshotRestoreIncompleteError("hermes"),
      revalidate: (): never => {
        throw new Error("target changed");
      },
      revalidationCalls: 1,
      message: "target changed",
    },
    {
      scenario: "unrelated failure",
      failure: new Error("registry write failed"),
      revalidate: () => undefined,
      revalidationCalls: 0,
      message: "registry write failed",
    },
  ])(
    "keeps ordinary retained recovery for $scenario",
    async ({ failure, revalidate, revalidationCalls, message }) => {
      const retained = vi.fn();
      const checked = vi.fn(revalidate);
      await expect(
        runAsyncWithPostCreateRecovery(
          async () => {
            throw failure;
          },
          retained,
          revalidate && checked,
        ),
      ).rejects.toThrow(message);
      expect(retained).toHaveBeenCalledOnce();
      expect(checked).toHaveBeenCalledTimes(revalidationCalls);
    },
  );
});
