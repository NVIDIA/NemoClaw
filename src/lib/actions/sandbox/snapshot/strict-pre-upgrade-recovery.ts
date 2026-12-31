// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { captureRecordedSandboxBasePolicy, describeRebuildPolicyConflicts } from "../../../policy";
import type { SandboxEntry } from "../../../state/registry/types";
import * as sandboxState from "../../../state/sandbox";
import { observeMcpStateForRebuild } from "../rebuild-mcp-phase";

function failClosedRetentionResult(
  result: sandboxState.BackupResult,
  retentionError: string,
): sandboxState.BackupResult {
  let manifest = result.manifest;
  let invalidationError: string | null = null;
  if (manifest) {
    try {
      manifest = sandboxState.markRebuildBackupIncomplete(manifest);
    } catch (markError) {
      invalidationError = markError instanceof Error ? markError.message : String(markError);
    }
  }
  const failClosedError = invalidationError
    ? `${retentionError}. The retained backup could not be marked incomplete: ${invalidationError}`
    : retentionError;
  return {
    ...result,
    success: false,
    ...(manifest ? { manifest } : {}),
    error: result.error ? `${result.error}. ${failClosedError}` : failClosedError,
  };
}

function failedRetentionResult(
  result: sandboxState.BackupResult,
  observation: string,
  error: unknown,
): sandboxState.BackupResult {
  const detail = error instanceof Error ? error.message : String(error);
  return failClosedRetentionResult(
    result,
    `Strict pre-upgrade recovery retention could not complete the ${observation}: ${detail}`,
  );
}

function expiredRetentionResult(
  result: sandboxState.BackupResult,
  observation: string,
): sandboxState.BackupResult {
  const deadlineError = `Strict pre-upgrade recovery retention did not complete the ${observation} before the backup deadline`;
  return failClosedRetentionResult(result, deadlineError);
}

type ObservationOutcome<T> =
  | { kind: "value"; value: T }
  | { kind: "error"; error: unknown }
  | { kind: "timeout" };

/** Remaining budget for one retention observation, or null when the caller
 * supplied no transaction deadline and keeps the previous contract. */
function remainingRetentionBudgetMs(
  deadlineMs: number | undefined,
  now: () => number,
): number | null {
  return deadlineMs === undefined ? null : Math.floor(deadlineMs - now());
}

/** Run one deadline-aware observation and wait for its child work to settle. */
async function observeWithinBudget<T>(
  observe: (deadlineMs?: number) => Promise<T>,
  budgetMs: number | null,
  deadlineMs: number | undefined,
  now: () => number,
): Promise<ObservationOutcome<T>> {
  if (budgetMs !== null && budgetMs <= 0) return { kind: "timeout" };
  try {
    const value = await observe(deadlineMs);
    return deadlineMs !== undefined && remainingRetentionBudgetMs(deadlineMs, now)! <= 0
      ? { kind: "timeout" }
      : { kind: "value", value };
  } catch (error) {
    return deadlineMs !== undefined && remainingRetentionBudgetMs(deadlineMs, now)! <= 0
      ? { kind: "timeout" }
      : { kind: "error", error };
  }
}

/** Complete a strict pre-upgrade snapshot with the recovery authority that
 * becomes unavailable when the historical gateway is retired.
 *
 * `deadlineMs` bounds the live observations this retention needs. Both are
 * gateway round trips with no timeout of their own, and they run inside the
 * stopped-sandbox backup transaction while the container is still up, so an
 * unbounded wait here delays returning that container to its recorded
 * stopped state (#11936). */
export async function retainStrictPreUpgradeRecoveryState(
  sandbox: SandboxEntry,
  result: sandboxState.BackupResult,
  runtimeSelection: Parameters<typeof sandboxState.writeRebuildMcpHandoff>[2],
  deadlineMs?: number,
  now: () => number = Date.now,
): Promise<sandboxState.BackupResult> {
  // The caller owns incomplete-snapshot removal after it has restored a
  // temporarily started sandbox to Stopped. Recursive filesystem cleanup must
  // not consume the lifecycle stop reserve while the container is still up.
  if (!result.success) return result;
  if (!result.manifest) {
    throw new Error(
      `Strict pre-upgrade backup for '${sandbox.name}' completed without a published manifest`,
    );
  }
  const policyOutcome = await observeWithinBudget(
    (observationDeadlineMs) =>
      observationDeadlineMs === undefined
        ? captureRecordedSandboxBasePolicy(
            sandbox.name,
            "capture the live policy for pre-upgrade recovery",
          )
        : captureRecordedSandboxBasePolicy(
            sandbox.name,
            "capture the live policy for pre-upgrade recovery",
            undefined,
            observationDeadlineMs,
            now,
          ),
    remainingRetentionBudgetMs(deadlineMs, now),
    deadlineMs,
    now,
  );
  if (policyOutcome.kind === "error") {
    return failedRetentionResult(result, "policy capture", policyOutcome.error);
  }
  if (policyOutcome.kind === "timeout") {
    return expiredRetentionResult(result, "policy capture");
  }
  // Refuse before the gateway upgrade when the policy cannot recreate the
  // sandbox under the current OpenShell (#14323); nothing has changed yet.
  const policyConflict = describeRebuildPolicyConflicts(
    sandbox.name,
    policyOutcome.value,
    sandbox.agent,
  );
  if (policyConflict) return failClosedRetentionResult(result, policyConflict);
  const mcpOutcome = await observeWithinBudget(
    (observationDeadlineMs) =>
      observationDeadlineMs === undefined
        ? observeMcpStateForRebuild(sandbox, runtimeSelection, true)
        : observeMcpStateForRebuild(sandbox, runtimeSelection, true, {
            deadlineMs: observationDeadlineMs,
            now,
          }),
    remainingRetentionBudgetMs(deadlineMs, now),
    deadlineMs,
    now,
  );
  if (mcpOutcome.kind === "error") {
    return failedRetentionResult(result, "MCP observation", mcpOutcome.error);
  }
  if (mcpOutcome.kind === "timeout") {
    return expiredRetentionResult(result, "MCP observation");
  }
  const mcpObservation = mcpOutcome.value;
  try {
    result.manifest = sandboxState.writeRebuildPolicyHandoff(result.manifest, policyOutcome.value);
    result.manifest = sandboxState.writeRebuildMcpHandoff(
      result.manifest,
      mcpObservation.entries,
      mcpObservation.runtimeSelection ?? runtimeSelection,
    );
    result.manifest = sandboxState.markRebuildBackupComplete(result.manifest);
  } catch (error) {
    return failedRetentionResult(result, "recovery handoff publication", error);
  }
  return result;
}
