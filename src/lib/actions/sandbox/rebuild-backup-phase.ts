// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  isPolicyObservationError,
  PolicyObservationError,
} from "../../adapters/openshell/policy-state";
import type { OpenShellRuntimeSelection } from "../../adapters/openshell/runtime-selection";
import { formatOpenShellPolicyRecoveryAction } from "../../gateway-start-guidance";
import type { WebSearchConfig } from "../../inference/web-search";
import type { SandboxMessagingPlan } from "../../messaging";
import { resolveDockerSnapshotRecreateGpuDevice } from "../../onboard/runtime-provider/snapshot";
import { secureTempFile } from "../../onboard/temp-files";
import { readRebuildPolicyHandoff, writeRebuildPolicyHandoff } from "../../state/sandbox";
import {
  captureRecordedSandboxBasePolicy,
  listPresets,
  loadPresetForAgent,
  mergePresetNamesIntoPolicy,
  parsePresetPolicyKeys,
  resolveAgentBaselinePolicy,
} from "../../policy";
import { isSandboxPolicyCredentialFree } from "../../policy/sandbox-policy-validation";
import { migrateConflictingRebuildPolicy } from "../../policy/rebuild-policy-migration";
import type { RebuildBail, RebuildLog } from "./rebuild-credential-preflight";
import { backupSandboxStateForRebuild, type RebuildSandboxEntry } from "./rebuild-flow-helpers";
import type { RebuildRecreateOnboardOpts } from "./rebuild-gpu-opt-out";
import {
  clearRebuildRecoveryBackup,
  RebuildRecoveryMarkerSyncError,
  recordRebuildRecoveryBackup,
} from "./rebuild-recreate-journal";
import { redactBoundedRebuildTerminalDiagnostic } from "./rebuild-preflight-confirmation";
import {
  abortOpenClawPostRestoreDoctor,
  beginOpenClawBackupQuiesce,
  finishOpenClawBackupQuiesce,
  retireOpenClawPostRestoreDoctorForDelete,
  type OpenClawPostRestoreDoctorWindow,
} from "./runtime/openclaw-lifecycle";
import type { PreparedStoppedNativeState } from "../../state/state-directory-restore";

export {
  clearRebuildMcpHandoff,
  clearRebuildPolicyHandoff,
  readRebuildPolicyHandoff,
  readRebuildMcpHandoff,
  writeRebuildMcpHandoff,
  writeRebuildPolicyHandoff,
} from "../../state/sandbox";

export type RebuildBackupManifest = Exclude<
  Awaited<ReturnType<typeof backupSandboxStateForRebuild>>,
  undefined
>;

/** Bind replacement creation to the provider-observed GPU selected by the source runtime. */
export function bindRebuildSnapshotGpuAuthority(
  options: RebuildRecreateOnboardOpts,
  manifest: RebuildBackupManifest,
): RebuildRecreateOnboardOpts {
  const sandboxGpuDevice = manifest?.runtimeSnapshot
    ? resolveDockerSnapshotRecreateGpuDevice(manifest.runtimeSnapshot)
    : null;
  if (!sandboxGpuDevice) return options;
  if (options.noGpu === true || options.sandboxGpu === "disable") {
    throw new Error("Captured GPU runtime authority conflicts with the recorded GPU opt-out.");
  }
  return { ...options, sandboxGpu: "enable", sandboxGpuDevice };
}

export interface RebuildBackupPhaseInput {
  sandboxName: string;
  gatewayName: string;
  gatewayPort: number;
  sandboxEntry: RebuildSandboxEntry;
  staleRecovery: boolean;
  preparedRecoveryManifest: RebuildBackupManifest;
  recoveryTransactionId?: string;
  messagingPlan: SandboxMessagingPlan | null;
  webSearchConfig: WebSearchConfig | null;
  log: RebuildLog;
  bail: RebuildBail;
  runtimeSelection?: OpenShellRuntimeSelection;
  stoppedNativeState?: PreparedStoppedNativeState;
  requestedDcodeAutoApprovalMode?: RebuildSandboxEntry["dcodeAutoApprovalMode"];
}

export interface RebuildBackupPhaseResult {
  backupManifest: RebuildBackupManifest;
  policySourcePath: string;
  sourceOpenClawDoctorWindow?: OpenClawPostRestoreDoctorWindow;
}

export async function releaseRebuildSourceOpenClawWindow(window: OpenClawPostRestoreDoctorWindow) {
  let finished: Awaited<ReturnType<typeof finishOpenClawBackupQuiesce>>;
  try {
    finished = await finishOpenClawBackupQuiesce(window);
  } catch (error) {
    finished = {
      ok: false,
      stage: "release",
      detail: redactBoundedRebuildTerminalDiagnostic(error),
    };
  }
  if (!finished.ok) {
    let aborted: Awaited<ReturnType<typeof abortOpenClawPostRestoreDoctor>>;
    try {
      aborted = await abortOpenClawPostRestoreDoctor(window);
    } catch (error) {
      aborted = {
        ok: false,
        stage: "abort",
        detail: redactBoundedRebuildTerminalDiagnostic(error),
      };
    }
    const state = aborted.ok
      ? "The retained sandbox was stopped."
      : `Stopping or maintenance reconciliation was not fully verified (${aborted.detail}).`;
    const gateway = window.runtimeSelection
      ? `gateway '${window.runtimeSelection.gatewayName}'`
      : "the recorded gateway";
    console.error(
      `  Warning: OpenClaw source maintenance cleanup did not return retained sandbox '${window.sandboxName}' healthy (${finished.stage}: ${finished.detail}). ${state} Preserve this sandbox and its backup. Inspect its status and logs on ${gateway} before attempting recovery. Do not delete it or start another replacement.`,
    );
  }
  return finished;
}

/** A retained source may write again only after its old backup stops being recovery authority. */
export async function releaseRebuildSourceAfterRecoveryMarker(
  window: OpenClawPostRestoreDoctorWindow,
  marker: Parameters<typeof clearRebuildRecoveryBackup>[0] | null,
  release: typeof releaseRebuildSourceOpenClawWindow,
): Promise<{ ok: boolean; markerInvalidated: boolean; detail?: string; error?: unknown }> {
  if (marker) {
    try {
      clearRebuildRecoveryBackup(marker);
    } catch (error) {
      const markerRemoved = error instanceof RebuildRecoveryMarkerSyncError;
      console.error(
        markerRemoved
          ? `  Warning: source maintenance cleanup failed after the marker was removed; its directory could not be synchronized: ${redactBoundedRebuildTerminalDiagnostic(error)}`
          : `  Warning: the retained backup recovery marker could not be invalidated before source release: ${redactBoundedRebuildTerminalDiagnostic(error)}`,
      );
      try {
        const stopped = await abortOpenClawPostRestoreDoctor(window);
        console.error(
          stopped.ok
            ? "  The retained source remains stopped; preserve its backup and recovery files."
            : `  The retained source stop could not be verified (${stopped.stage}: ${stopped.detail}). Preserve its backup and recovery files.`,
        );
      } catch (abortError) {
        console.error(
          `  The retained source stop could not be verified (${redactBoundedRebuildTerminalDiagnostic(abortError)}). Preserve its backup and recovery files.`,
        );
      }
      return {
        ok: false,
        markerInvalidated: markerRemoved,
        detail: markerRemoved
          ? "Rebuild recovery marker was removed without confirmed directory synchronization; the source was not reopened."
          : "Rebuild recovery marker remained active; the source was not reopened.",
      };
    }
  }
  try {
    const released = await release(window);
    return released.ok
      ? { ok: true, markerInvalidated: true }
      : {
          ok: false,
          markerInvalidated: true,
          detail: "OpenClaw source maintenance cleanup did not complete.",
        };
  } catch (error) {
    return {
      ok: false,
      markerInvalidated: true,
      error,
    };
  }
}

export function retireRebuildSourceOpenClawWindowForDelete(
  window: OpenClawPostRestoreDoctorWindow,
) {
  return retireOpenClawPostRestoreDoctorForDelete(window);
}

export async function captureRebuildPolicyDocument(
  sandboxName: string,
  gatewayName: string,
  runtimeSelection?: OpenShellRuntimeSelection,
  agentName?: string | null,
): Promise<string> {
  let policy: string;
  try {
    policy = await captureRecordedSandboxBasePolicy(
      sandboxName,
      "capture the live policy before sandbox replacement",
      runtimeSelection,
    );
  } catch (error) {
    if (!isPolicyObservationError(error)) throw error;
    const retryCommand = `nemoclaw ${sandboxName} rebuild`;
    const recovery = error.policyReadError
      ? formatOpenShellPolicyRecoveryAction(error.policyReadError, retryCommand, gatewayName)
      : `Inspect \`openshell status\`, correct the policy-read failure, then retry \`${retryCommand}\`.`;
    throw new PolicyObservationError(
      [
        `Cannot read the current OpenShell policy before rebuilding sandbox '${sandboxName}' through recorded gateway '${gatewayName}'.`,
        error.message,
        recovery,
      ].join(" "),
      {
        cause: error,
        ...(error.policyReadError === undefined ? {} : { policyReadError: error.policyReadError }),
      },
    );
  }
  if (!isSandboxPolicyCredentialFree(policy)) {
    throw new Error(
      `Cannot prepare a rebuild policy handoff for sandbox '${sandboxName}' because its live OpenShell policy contains a literal credential value. Replace literal credentials with supported OpenShell credential bindings or resolver placeholders, then retry the rebuild.`,
    );
  }
  return prepareRebuildPolicyForCurrentOpenShell(sandboxName, policy, agentName).policy;
}

/**
 * A policy composed by an older release can route one host with conflicting
 * TLS settings, which current OpenShell refuses at create (#14323). Rebuild
 * those rules from current presets before the old sandbox is deleted. Applies
 * to freshly captured policies and to handoffs retained by a pre-upgrade backup.
 */
export function prepareRebuildPolicyForCurrentOpenShell(
  sandboxName: string,
  policy: string,
  agentName?: string | null,
): { policy: string; migrated: boolean } {
  const migration = migrateConflictingRebuildPolicy(sandboxName, policy, agentName, {
    listPresets,
    loadPresetForAgent,
    mergePresetNamesIntoPolicy,
    parsePresetPolicyKeys,
    resolveAgentBaselinePolicy,
  });
  if (migration.migrated) {
    console.log(
      `  Updated network policy for '${sandboxName}' to the current preset definitions: ${migration.refreshedPresets.join(", ") || "baseline only"}.`,
    );
    if (migration.keptCustomPolicies.length > 0) {
      console.log(
        `  Kept custom network policy entries: ${migration.keptCustomPolicies.join(", ")}.`,
      );
    }
  }
  return { policy: migration.policy, migrated: migration.migrated };
}

function writeRebuildPolicySource(policy: string, policySourcePath?: string): string {
  const resolvedPolicySourcePath =
    policySourcePath ?? secureTempFile("nemoclaw-rebuild-policy", ".yaml");
  fs.writeFileSync(resolvedPolicySourcePath, policy, { mode: 0o600 });
  return resolvedPolicySourcePath;
}

export async function runRebuildBackupPhase(
  input: RebuildBackupPhaseInput,
  backupStateForRebuild: typeof backupSandboxStateForRebuild = backupSandboxStateForRebuild,
): Promise<RebuildBackupPhaseResult | null> {
  const preparedRecoveryManifest = input.preparedRecoveryManifest;
  const preparedRetainedPolicy = preparedRecoveryManifest
    ? readRebuildPolicyHandoff(preparedRecoveryManifest)
    : null;
  const capturedPolicy =
    input.staleRecovery || preparedRetainedPolicy
      ? null
      : await captureRebuildPolicyDocument(
          input.sandboxName,
          input.gatewayName,
          input.runtimeSelection,
          input.sandboxEntry.agent,
        );
  let sourceBackupWindow: OpenClawPostRestoreDoctorWindow | null = null;
  input.stoppedNativeState?.assertCurrent();
  if (
    !preparedRecoveryManifest &&
    !input.stoppedNativeState &&
    !input.staleRecovery &&
    (input.sandboxEntry.agent ?? "openclaw") === "openclaw"
  ) {
    input.log("Entering verified OpenClaw gateway-quiesce window before state backup");
    const begun = await beginOpenClawBackupQuiesce(input.sandboxName, input.runtimeSelection);
    if (!begun.ok) {
      return input.bail(
        `OpenClaw state backup could not enter its gateway-down maintenance window (${begun.stage}: ${begun.detail}).`,
      );
    }
    sourceBackupWindow = begun.window;
  }
  let transferSourceWindow = false;
  try {
    let backupManifest: RebuildBackupManifest | undefined =
      preparedRecoveryManifest ??
      (await backupStateForRebuild(
        input.sandboxName,
        input.sandboxEntry,
        input.staleRecovery,
        input.log,
        input.bail,
        input.stoppedNativeState,
        input.requestedDcodeAutoApprovalMode,
      ));
    if (backupManifest === undefined) return null;
    const retainedPolicy = backupManifest ? readRebuildPolicyHandoff(backupManifest) : null;
    if (input.staleRecovery && !retainedPolicy) {
      return input.bail(
        "The live OpenShell policy and its verified rebuild handoff are unavailable. Rebuild will not reconstruct policy from NemoClaw state.",
      );
    }
    const retainedHandoff = backupManifest?.rebuildPolicyHandoff;
    if (
      retainedPolicy &&
      backupManifest &&
      retainedHandoff &&
      !isSandboxPolicyCredentialFree(retainedPolicy)
    ) {
      const retainedHandoffPath = path.join(backupManifest.backupPath, retainedHandoff.file);
      const recoveryTransactionId = input.recoveryTransactionId ?? randomUUID();
      try {
        recordRebuildRecoveryBackup({
          sandboxName: input.sandboxName,
          agentName: backupManifest.agentType,
          transactionId: recoveryTransactionId,
          gatewayName: input.gatewayName,
          gatewayPort: input.gatewayPort,
          backupManifest,
        });
      } catch (error) {
        return input.bail(
          `Cannot bind the retained credential-bearing policy handoff to a bounded recovery transaction: ${error instanceof Error ? error.message : String(error)} Recovery remains at '${backupManifest.backupPath}'.`,
        );
      }
      return input.bail(
        `The retained rebuild policy handoff for sandbox '${input.sandboxName}' contains a literal credential value and cannot restore the deleted sandbox. Recovery:\n` +
          `  1. Recover any required data from the backup before deletion. Keep the backup and policy handoff until that recovery is complete.\n` +
          `  2. Restore access to recorded gateway '${input.gatewayName}', select it with \`openshell gateway select ${input.gatewayName}\`, and confirm \`openshell status\` is healthy.\n` +
          `  3. Only then run \`nemoclaw ${input.sandboxName} destroy --yes\` and confirm OpenShell reports the sandbox deleted. Do not use \`--force\` for this recovery. If deletion is unconfirmed, preserve the recovery state and restore gateway access before retrying cleanup.\n` +
          "  4. Create a fresh sandbox under a new name by replacing `<new-sandbox>` in `nemoclaw onboard --name <new-sandbox>`. Do not retry rebuild with the unsafe handoff.\n" +
          `  5. After required data is recovered and old-sandbox deletion is confirmed, retire only this failed transaction with \`nemoclaw ${input.sandboxName} rebuild --retire-recovery ${recoveryTransactionId} --yes\`. This removes the credential-bearing policy handoff at '${retainedHandoffPath}' while retaining the remaining backup.`,
      );
    }
    if (retainedPolicy && backupManifest && retainedHandoff) {
      let handoffFile = retainedHandoff.file;
      try {
        const prepared = prepareRebuildPolicyForCurrentOpenShell(
          input.sandboxName,
          retainedPolicy,
          input.sandboxEntry.agent,
        );
        if (prepared.migrated) {
          backupManifest = writeRebuildPolicyHandoff(backupManifest, prepared.policy);
          const updated = backupManifest.rebuildPolicyHandoff;
          if (!updated) throw new Error("rebuild policy handoff was not published");
          handoffFile = updated.file;
        }
      } catch (error) {
        return input.bail(
          `The retained rebuild policy for sandbox '${input.sandboxName}' cannot be used with the current OpenShell: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      transferSourceWindow = true;
      return {
        backupManifest,
        policySourcePath: fs.realpathSync(path.join(backupManifest.backupPath, handoffFile)),
        ...(sourceBackupWindow ? { sourceOpenClawDoctorWindow: sourceBackupWindow } : {}),
      };
    }
    const policy =
      capturedPolicy ??
      (await captureRebuildPolicyDocument(
        input.sandboxName,
        input.gatewayName,
        input.runtimeSelection,
        input.sandboxEntry.agent,
      ));
    if (backupManifest && !retainedPolicy) {
      try {
        backupManifest = writeRebuildPolicyHandoff(backupManifest, policy);
        const handoff = backupManifest.rebuildPolicyHandoff;
        if (!handoff) throw new Error("rebuild policy handoff was not published");
        transferSourceWindow = true;
        return {
          backupManifest,
          policySourcePath: fs.realpathSync(path.join(backupManifest.backupPath, handoff.file)),
          ...(sourceBackupWindow ? { sourceOpenClawDoctorWindow: sourceBackupWindow } : {}),
        };
      } catch (error) {
        return input.bail(
          `The current OpenShell policy could not be retained for rebuild recovery: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    transferSourceWindow = true;
    return {
      backupManifest,
      policySourcePath: writeRebuildPolicySource(policy),
      ...(sourceBackupWindow ? { sourceOpenClawDoctorWindow: sourceBackupWindow } : {}),
    };
  } finally {
    if (sourceBackupWindow && !transferSourceWindow) {
      await releaseRebuildSourceOpenClawWindow(sourceBackupWindow);
    }
  }
}
