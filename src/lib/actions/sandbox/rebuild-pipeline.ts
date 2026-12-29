// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { OpenShellRuntimeSelection } from "../../adapters/openshell/runtime-selection";
import type { RebuildSandboxOptions } from "../../domain/lifecycle/options";
import { normalizeRebuildSandboxOptions } from "../../domain/lifecycle/options";
import { BRAVE_API_KEY_ENV, TAVILY_API_KEY_ENV } from "../../inference/web-search";
import { MESSAGING_SETUP_APPLIER_ENV_KEY } from "../../messaging/applier/types";
import { MESSAGING_CHANNEL_CONFIG_ENV_KEYS } from "../../messaging-channel-config";
import { hydrateCredentialEnv } from "../../onboard/credential-env";
import { DOCKER_GPU_PATCH_NETWORK_ENV } from "../../onboard/docker-gpu-patch";
import { HERMES_API_PORT_ENV } from "../../onboard/hermes-api-port";
import { withPortableOnboardRetirementBoundary } from "../../onboard/portable-retirement-authority";
import { cleanupTempDir } from "../../onboard/temp-files";
import { withMcpLifecycleLock } from "../../state/mcp-lifecycle-lock";
import {
  enforceRemovedImmutabilityMigrationBoundary,
  retireRemovedImmutabilityStateRecord,
} from "../../state/migrations/removed-immutability";
import * as onboardSession from "../../state/onboard-session";
import * as registry from "../../state/registry";
import {
  captureRebuildPolicyDocument,
  describeRebuildPolicyConflicts,
  bindRebuildSnapshotGpuAuthority,
  clearRebuildMcpHandoff,
  clearRebuildPolicyHandoff,
  readRebuildPolicyHandoff,
  readRebuildMcpHandoff,
  type RebuildBackupManifest,
  type RebuildBackupPhaseResult,
  releaseRebuildSourceOpenClawWindow,
  releaseRebuildSourceAfterRecoveryMarker,
  retireRebuildSourceOpenClawWindowForDelete,
  runRebuildBackupPhase,
  writeRebuildMcpHandoff,
  writeRebuildPolicyHandoff,
} from "./rebuild-backup-phase";
import { runRebuildDestroyPhase } from "./rebuild-destroy-phase";
import { REBUILD_HERMES_DASHBOARD_ENV_KEYS } from "./rebuild-durable-config";
import {
  delegateRebuildToOwningRegistry,
  withRebuildHostFence,
  disposeRebuildAgentBaseImagePreflight,
  removeStaleRebuildDockerOrphan,
  snapshotOpenShellEnv,
} from "./rebuild-flow-helpers";
import { observeMcpStateForRebuild } from "./rebuild-mcp-phase";
import { stageMessagingManifestPlanForRebuild } from "./rebuild-messaging-phase";
import {
  type HermesCronRestoreIdentity,
  HermesCronRestoreIncompleteError,
  printHermesCronRestoreRecoveryCommand,
  printIncompleteRebuildRestoreRecovery,
  recoverHermesCronRestore,
  runHermesCronRestoreTransaction,
  runRebuildPostRestorePhase,
  recordRebuildCompletion,
} from "./rebuild-post-restore-phase";
import {
  DeferredRebuildCliExit,
  printRebuildPreflightFailure,
  type RebuildBail,
} from "./rebuild/cli-exit";
import {
  assertSandboxRebuildCommandAvailable,
  revalidateManagedWorkloadRebuildBeforeDelete,
  revalidateRebuildRouteBeforeDelete,
  revalidateRebuildHostCredentialBeforeDelete,
} from "./rebuild-preflight-guards";
import {
  runHermesCronRestoreBackupPreflight,
  runRebuildPreflightPhase,
} from "./rebuild-preflight-phase";
import {
  disposePreparedBuildContext,
  verifyPreparedBuildContext,
} from "./rebuild-prepared-image-context";
import {
  type RebuildSandboxExecutionOptions,
  revalidatePreparedRecoveryBeforeDelete,
} from "./rebuild-prepared-recovery";
import {
  inspectRebuildGatewayProviderRegistration,
  verifyRebuildNativeLocalProviderBeforeDelete,
  verifyRebuildRegisteredProviderBeforeDelete,
  shouldVerifyRebuildGatewayProvider,
} from "./rebuild-provider-preflight";
import {
  clearRebuildRecoveryBackup,
  findRebuildRecoveryBackup,
  fingerprintRebuildRecreateTargetIntent,
  isRebuildRecoveryCleanupOnly,
  markRebuildRecoveryCleanupOnly,
  openRebuildRecreateJournal,
  assertRebuildRecoverySource,
  recordRebuildRecoveryBackup,
} from "./rebuild-recreate-journal";
import { runRebuildRecreatePhase } from "./rebuild-recreate-phase";
import { createRebuildRegistryRollback } from "./rebuild-registry-rollback";
import { runRebuildRestorePhase } from "./rebuild-restore-phase";

export { stageMessagingManifestPlanForRebuild };

function runBestEffortRebuildCleanup(cleanup: () => boolean | void, warning: string): boolean {
  try {
    if (cleanup() !== false) return true;
  } catch {
    // Retain the existing non-fatal cleanup behavior.
  }
  console.warn(warning);
  return false;
}

function rebuildFailureDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function completeRebuildSourceWindowCleanup(
  window: RebuildBackupPhaseResult["sourceOpenClawDoctorWindow"] | null,
  marker: Parameters<typeof clearRebuildRecoveryBackup>[0] | null,
  unwinding: boolean,
): Promise<{ complete: boolean; retainPolicyHandoff: boolean; failure?: unknown }> {
  if (!window) return { complete: true, retainPolicyHandoff: false };
  const released = await releaseRebuildSourceAfterRecoveryMarker(
    window,
    marker,
    releaseRebuildSourceOpenClawWindow,
  );
  if (released.ok) return { complete: true, retainPolicyHandoff: false };
  const error = released.error ?? new Error(released.detail);
  if (unwinding) {
    console.error(
      `  Warning: OpenClaw source maintenance cleanup failed: ${rebuildFailureDetail(error)}`,
    );
  }
  return {
    complete: false,
    // A failed release needs its policy and MCP evidence for manual reconciliation,
    // even when the old backup marker was retired before the source could reopen.
    retainPolicyHandoff: true,
    ...(unwinding ? {} : { failure: error }),
  };
}

/**
 * Rebuild a live sandbox while preserving registered agent state and policies.
 *
 * The facade scopes mutable process environment and serializes the typed phase
 * pipeline with the MCP lifecycle lock.
 */
export async function rebuildSandbox(
  sandboxName: string,
  options: string[] | RebuildSandboxOptions = {},
  opts: RebuildSandboxExecutionOptions = {},
): Promise<void> {
  const homeDir = process.env.HOME || os.homedir();
  const normalizedOptions = normalizeRebuildSandboxOptions(options);
  if (
    await delegateRebuildToOwningRegistry(
      { sandboxName, options: normalizedOptions, executionOptions: opts },
      homeDir,
      registry.REGISTRY_FILE,
    )
  ) {
    return;
  }
  assertSandboxRebuildCommandAvailable(sandboxName);
  const runRebuild = () =>
    withPortableOnboardRetirementBoundary(
      {
        homeDir,
        registryFile: registry.REGISTRY_FILE,
        sessionFile: onboardSession.SESSION_FILE,
        stateDir: path.dirname(onboardSession.SESSION_FILE),
      },
      () =>
        withMcpLifecycleLock(sandboxName, async () => {
          const removedImmutabilityMigration = enforceRemovedImmutabilityMigrationBoundary(
            sandboxName,
            {
              allowStateRecord: true,
            },
          );
          assertSandboxRebuildCommandAvailable(sandboxName);
          const restoreOpenShellEnv = snapshotOpenShellEnv();
          const scopedEnvKeys = [
            BRAVE_API_KEY_ENV,
            TAVILY_API_KEY_ENV,
            MESSAGING_SETUP_APPLIER_ENV_KEY,
            DOCKER_GPU_PATCH_NETWORK_ENV,
            "NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR",
            // Port selection publishes here; keep it from pinning the next rebuild (#13628).
            HERMES_API_PORT_ENV,
            ...REBUILD_HERMES_DASHBOARD_ENV_KEYS,
            ...MESSAGING_CHANNEL_CONFIG_ENV_KEYS,
          ];
          const savedEnv = scopedEnvKeys.map((key) => [key, process.env[key]] as const);
          try {
            await rebuildSandboxUnlocked(
              sandboxName,
              normalizedOptions,
              opts,
              removedImmutabilityMigration.stateRecord !== null,
            );
          } finally {
            restoreOpenShellEnv();
            for (const key of scopedEnvKeys) delete process.env[key];
            Object.assign(
              process.env,
              Object.fromEntries(
                savedEnv.filter((entry): entry is [string, string] => entry[1] !== undefined),
              ),
            );
          }
        }),
      { loadRegistry: registry.load, withLifecycleLock: withMcpLifecycleLock },
    );
  return withRebuildHostFence(homeDir, runRebuild, opts).catch((error: unknown) => {
    if (!(error instanceof DeferredRebuildCliExit)) throw error;
    return error.code === undefined
      ? error.exit(error.message)
      : error.exit(error.message, error.code);
  });
}

function deferRebuildCliExit(
  exitBail: RebuildBail,
  throwOnError: boolean | undefined,
): RebuildBail {
  if (throwOnError) return exitBail;
  return (message, code) => {
    throw new DeferredRebuildCliExit(message, code, exitBail);
  };
}

async function rebuildSandboxUnlocked(
  sandboxName: string,
  options: string[] | RebuildSandboxOptions,
  opts: RebuildSandboxExecutionOptions,
  retireRemovedImmutabilityState: boolean,
): Promise<void> {
  let executionOptions = opts;
  if (!executionOptions.recoveryManifest) {
    const transaction = onboardSession.loadRebuildSession(sandboxName)?.checkpoint?.sandboxRecreate;
    const registryEntry = registry.load().sandboxes[sandboxName];
    if (transaction?.sandboxName === sandboxName && registryEntry) {
      const retainedRecovery = findRebuildRecoveryBackup({
        sandboxName,
        agentName: registryEntry.agent,
        transactionId: transaction.id,
      });
      if (retainedRecovery) {
        executionOptions = {
          ...executionOptions,
          recoveryManifest: retainedRecovery,
        };
      }
    }
  }
  const normalized = normalizeRebuildSandboxOptions(options);
  const preflight = await runRebuildPreflightPhase(sandboxName, options, executionOptions);
  if (!preflight) return;
  const {
    sandboxEntry,
    rebuildAgent,
    versionCheck,
    targetConfig,
    recreateOptions: stagedRecreateOptions,
    messagingPlan,
    recheckMessagingConflicts,
    baseImagePreflight,
    liveState,
    recoveryManifest: validatedRecoveryManifest,
    dcodePreflight,
    preparedImage: initiallyPreparedImage,
    routePreflightReceipt,
    stoppedSource,
    releaseOnboardLock,
    log,
    bail: exitBail,
  } = preflight;
  const {
    resumeConfig,
    sessionSnapshot,
    sessionMatchesSandbox,
    durableConfig,
    hermesToolGateways,
    hasHermesToolGateways,
    credentialEnv,
    fromDockerfile,
  } = targetConfig;
  let recreateOptions = stagedRecreateOptions;
  const { staleRecovery } = liveState;
  let telemetryVerified = false;
  let telemetryMutated = false;
  let telemetryCleanupOnly = false;
  let telemetryCleanupComplete = true;
  let preparedImage = initiallyPreparedImage;
  let recoveryManifest = validatedRecoveryManifest;
  let rebuildPolicySourcePath: string | null = null;
  let rebuildPolicySourceIsEphemeral = false;
  let rebuildPolicyHandoffManifest: NonNullable<RebuildBackupManifest> | null = null;
  const preparedBackupRecovery = recoveryManifest !== null;
  const recoveryRecreate = staleRecovery || preparedBackupRecovery;
  // The CLI exit must occur after rebuild and facade cleanup have unwound.
  const bail = deferRebuildCliExit(exitBail, opts.throwOnError);
  // A stopped source has no live DCode route to probe. Keep the replacement,
  // registry, image, and gateway-schema checks, but use the same route-probe
  // exemption at every destructive-boundary revalidation that preflight used.
  const skipLiveDcodeRouteProbe = recoveryRecreate || stoppedSource != null;
  try {
    if (stoppedSource)
      log("Captured the identified stopped agent source without starting its container.");
    let recoveryRegistrySnapshot = preparedBackupRecovery
      ? JSON.parse(JSON.stringify(registry.load()))
      : liveState.staleRegistrySnapshot;
    const registryRollback = createRebuildRegistryRollback(
      {
        sandboxName,
        preparedBackupRecovery,
        staleRecovery,
        getRecoveryRegistrySnapshot: () => recoveryRegistrySnapshot,
        log,
      },
      {
        restoreSandboxEntry: registry.restoreSandboxEntry,
        restoreSandboxEntryIfMissing: registry.restoreSandboxEntryIfMissing,
      },
    );
    let retainPolicyHandoffForRecovery = false;
    let sourceOpenClawDoctorWindow: NonNullable<
      RebuildBackupPhaseResult["sourceOpenClawDoctorWindow"]
    > | null = null;
    let preDeleteRecoveryMarker: Parameters<typeof clearRebuildRecoveryBackup>[0] | null = null;
    let unwinding = false;

    try {
      const preDeleteRecovery = revalidatePreparedRecoveryBeforeDelete(
        sandboxName,
        sandboxEntry,
        recoveryManifest,
        recoveryRegistrySnapshot,
        executionOptions.allowLegacyManagedImageRecovery === true,
        bail,
      );
      recoveryManifest = preDeleteRecovery.manifest;
      recoveryRegistrySnapshot = preDeleteRecovery.registrySnapshot;
      const recoveryCleanupRequired = recoveryManifest
        ? isRebuildRecoveryCleanupOnly({
            sandboxName,
            agentName: rebuildAgent,
            backupManifest: recoveryManifest,
          }) ||
          recoveryManifest.rebuildPolicyHandoff?.retired === true ||
          recoveryManifest.rebuildMcpHandoff?.retired === true
        : false;
      const activeRecoverySession = onboardSession.loadSession();
      const activeRecoveryTransaction = activeRecoverySession?.checkpoint?.sandboxRecreate;
      // Older manifests and a crash immediately after marker creation can lack
      // the MCP handoff. Re-observe only while the journal remains pre-delete
      // and the journaled source identity is verified before MCP inspection.
      const canRecapturePreparedRecoveryMcp = Boolean(
        recoveryManifest &&
        recoveryManifest.rebuildMcpHandoff === undefined &&
        !staleRecovery &&
        (preparedBackupRecovery ||
          (activeRecoveryTransaction?.sandboxName === sandboxName &&
            (activeRecoveryTransaction.phase === "planned" ||
              activeRecoveryTransaction.phase === "deleting"))),
      );
      if (
        recoveryManifest &&
        !recoveryCleanupRequired &&
        recoveryManifest.rebuildMcpHandoff === undefined &&
        !canRecapturePreparedRecoveryMcp
      ) {
        return bail(
          "The retained rebuild MCP recovery observation is unavailable, so rebuild cannot safely resume. No sandbox deletion was attempted.",
        );
      }
      const retainedMcpHandoff = recoveryManifest ? readRebuildMcpHandoff(recoveryManifest) : null;
      if (
        recoveryManifest?.rebuildMcpHandoff &&
        recoveryManifest.rebuildMcpHandoff.retired !== true &&
        !retainedMcpHandoff
      ) {
        return bail("The retained rebuild MCP recovery handoff is invalid.");
      }
      if (canRecapturePreparedRecoveryMcp && activeRecoveryTransaction) {
        const target = {
          sandboxName,
          gatewayName: recreateOptions.targetGatewayName,
          gatewayPort: recreateOptions.targetGatewayPort,
        };
        assertRebuildRecoverySource(
          activeRecoveryTransaction,
          target,
          activeRecoverySession.sessionId,
          recreateOptions.runtimeSelection,
        );
      }
      const observedMcp =
        retainedMcpHandoff ??
        (stoppedSource
          ? await observeMcpStateForRebuild(
              sandboxEntry,
              recreateOptions.runtimeSelection,
              (recoveryManifest === null &&
                activeRecoveryTransaction?.sandboxName !== sandboxName) ||
                canRecapturePreparedRecoveryMcp,
              undefined,
              stoppedSource,
            )
          : await observeMcpStateForRebuild(
              sandboxEntry,
              recreateOptions.runtimeSelection,
              (recoveryManifest === null &&
                activeRecoveryTransaction?.sandboxName !== sandboxName) ||
                canRecapturePreparedRecoveryMcp,
            ));
      const mcpEntries = observedMcp.entries;
      const mcpRuntimeSelectionRequired = mcpEntries.length > 0;
      const mcpRuntimeSelection = mcpRuntimeSelectionRequired
        ? (observedMcp.runtimeSelection ?? recreateOptions.runtimeSelection)
        : undefined;
      if (mcpRuntimeSelectionRequired && !mcpRuntimeSelection) {
        bail("MCP rebuild preflight did not retain its recorded OpenShell runtime target.");
        return;
      }
      const openRecreateJournal = () => {
        const expectedGatewayAuthority = recreateOptions.rebuildGatewayAuthority;
        if (!expectedGatewayAuthority) {
          bail("Authoritative rebuild gateway readiness did not produce an authority handoff.");
          return null;
        }
        return openRebuildRecreateJournal({
          retainedBackupPath: recoveryManifest?.backupPath,
          target: {
            sandboxName,
            gatewayName: recreateOptions.targetGatewayName,
            gatewayPort: recreateOptions.targetGatewayPort,
          },
          expectedGatewayAuthority,
          agentName: rebuildAgent || "openclaw",
          targetIntentFingerprint: fingerprintRebuildRecreateTargetIntent(recreateOptions),
          ...(mcpRuntimeSelection ? { resolveRuntimeSelection: () => mcpRuntimeSelection } : {}),
          log,
          onAuthorityRefusal: (lines) => bail(lines.join("\n")),
        });
      };
      const clearRecoveryMarker = (
        transactionId: string,
        backupManifest: NonNullable<RebuildBackupManifest>,
      ): boolean => {
        try {
          clearRebuildRecoveryBackup({
            sandboxName,
            agentName: rebuildAgent,
            transactionId,
            backupManifest,
          });
          return true;
        } catch (error) {
          console.error("");
          console.error(
            `  The restored replacement's recovery marker could not be removed: ${rebuildFailureDetail(error)}`,
          );
          console.error(`  Backup is preserved at: ${backupManifest.backupPath}`);
          console.error(
            `  Retry \`nemoclaw ${sandboxName} rebuild --yes\`; the accepted replacement will not be restored again.`,
          );
          bail(
            "Recovered replacement cleanup is incomplete; the replacement journal was retained.",
          );
          return false;
        }
      };

      const reportIncompletePolicyHandoffCleanup = (
        backupManifest: NonNullable<RebuildBackupManifest>,
        detail: string,
      ): boolean => {
        console.error("");
        console.error(`  ${detail}`);
        console.error(`  Backup is preserved at: ${backupManifest.backupPath}`);
        console.error(
          `  Retry \`nemoclaw ${sandboxName} rebuild --yes\`; the accepted replacement will not be restored again.`,
        );
        bail("Recovered replacement cleanup is incomplete; the recovery marker was retained.");
        return false;
      };

      const completePolicyHandoffCleanup = (
        transactionId: string,
        backupManifest: NonNullable<RebuildBackupManifest>,
      ): boolean => {
        if (
          backupManifest.rebuildPolicyHandoff &&
          !clearRebuildPolicyHandoff(backupManifest, { retainRetirement: true })
        ) {
          return reportIncompletePolicyHandoffCleanup(
            backupManifest,
            "The rebuild policy handoff could not enter cleanup-only state.",
          );
        }
        if (
          backupManifest.rebuildMcpHandoff &&
          !clearRebuildMcpHandoff(backupManifest, { retainRetirement: true })
        ) {
          return reportIncompletePolicyHandoffCleanup(
            backupManifest,
            "The rebuild MCP recovery handoff could not enter cleanup-only state.",
          );
        }
        try {
          markRebuildRecoveryCleanupOnly({
            sandboxName,
            agentName: rebuildAgent,
            transactionId,
            backupManifest,
          });
        } catch (error) {
          return reportIncompletePolicyHandoffCleanup(
            backupManifest,
            `The rebuild policy cleanup record could not be updated: ${rebuildFailureDetail(error)}`,
          );
        }
        if (clearRebuildPolicyHandoff(backupManifest) && clearRebuildMcpHandoff(backupManifest))
          return true;
        return reportIncompletePolicyHandoffCleanup(
          backupManifest,
          "The retired rebuild recovery handoff artifact or metadata could not be removed.",
        );
      };

      // Policy-handoff retirement is durably recorded before the recovery
      // marker is removed. A missing handoff with a retained marker means the
      // handoff cleanup completed but marker cleanup did not. Resume only that
      // cleanup against the already accepted replacement.
      if (recoveryManifest && recoveryCleanupRequired) {
        const cleanupManifest = recoveryManifest;
        const cleanupJournal = openRecreateJournal();
        if (!cleanupJournal) return;
        if (!cleanupJournal.acceptedTarget) {
          return bail(
            "A retired rebuild policy handoff cannot be cleaned up until the journaled replacement is accepted.",
          );
        }
        if (!completePolicyHandoffCleanup(cleanupJournal.id, cleanupManifest)) return;
        if (!clearRecoveryMarker(cleanupJournal.id, cleanupManifest)) return;
        cleanupJournal.completeAcceptedTarget();
        retainPolicyHandoffForRecovery = false;
        console.log(`  Completed retained recovery cleanup for '${sandboxName}'.`);
        console.log(`  Backup is preserved at: ${cleanupManifest.backupPath}`);
        log(`Completed retained recovery cleanup ${cleanupJournal.id} for '${sandboxName}'`);
        telemetryVerified = true;
        telemetryCleanupOnly = true;
        return;
      }

      const backup = await runRebuildBackupPhase({
        ...(stoppedSource ? { stoppedNativeState: stoppedSource } : {}),
        sandboxName,
        gatewayName: recreateOptions.targetGatewayName,
        gatewayPort: recreateOptions.targetGatewayPort,
        // The requested observability bit is replacement intent, not a
        // preflight mutation of the old registry row. Use a copy only for
        // target policy normalization; replacement registration commits it.
        sandboxEntry: {
          ...sandboxEntry,
          observabilityEnabled: recreateOptions.observabilityEnabled,
        },
        staleRecovery,
        requestedDcodeAutoApprovalMode: durableConfig.dcodeAutoApprovalMode,
        preparedRecoveryManifest: recoveryManifest,
        ...(activeRecoveryTransaction?.sandboxName === sandboxName
          ? { recoveryTransactionId: activeRecoveryTransaction.id }
          : {}),
        messagingPlan,
        webSearchConfig: durableConfig.webSearchConfig,
        log,
        bail,
        ...(mcpRuntimeSelection ? { runtimeSelection: mcpRuntimeSelection } : {}),
      });
      if (!backup) return;
      sourceOpenClawDoctorWindow = backup.sourceOpenClawDoctorWindow ?? null;
      try {
        recreateOptions = bindRebuildSnapshotGpuAuthority(recreateOptions, backup.backupManifest);
      } catch (error) {
        return bail(
          `Captured sandbox GPU authority cannot be replayed safely: ${rebuildFailureDetail(error)}`,
        );
      }
      rebuildPolicySourcePath = backup.policySourcePath;
      rebuildPolicySourceIsEphemeral = backup.backupManifest === null;
      rebuildPolicyHandoffManifest = backup.backupManifest;
      const publishPolicyHandoff = (policyDocument: string): boolean => {
        if (!backup.backupManifest) {
          try {
            fs.writeFileSync(backup.policySourcePath, policyDocument, {
              mode: 0o600,
            });
            return true;
          } catch {
            return false;
          }
        }
        try {
          backup.backupManifest = writeRebuildPolicyHandoff(backup.backupManifest, policyDocument);
          rebuildPolicyHandoffManifest = backup.backupManifest;
          const handoff = backup.backupManifest.rebuildPolicyHandoff;
          if (!handoff) return false;
          backup.policySourcePath = path.join(backup.backupManifest.backupPath, handoff.file);
          rebuildPolicySourcePath = backup.policySourcePath;
          return true;
        } catch {
          return false;
        }
      };
      const capturePolicyHandoff = async (
        runtimeSelection?: OpenShellRuntimeSelection,
      ): Promise<boolean> => {
        return publishPolicyHandoff(
          await captureRebuildPolicyDocument(
            sandboxName,
            recreateOptions.targetGatewayName,
            runtimeSelection,
            rebuildAgent,
          ),
        );
      };

      // Validate the completed backup artifact produced above, not the mutable live
      // tree. This gate therefore follows backup creation and precedes every
      // destructive rebuild phase.
      const hermesCronRestorePreflight = runHermesCronRestoreBackupPreflight({
        rebuildAgent,
        backupManifest: backup.backupManifest,
        log,
        bail,
      });
      if (!hermesCronRestorePreflight) return;
      const hermesCronRestorePlan = hermesCronRestorePreflight.plan;

      // The post-delete create must consume the exact context that passed the
      // image preflight. Revalidate at the last safe point so mutation of the
      // retained copy cannot cross the destructive boundary.
      if (preparedImage && !verifyPreparedBuildContext(preparedImage)) {
        printRebuildPreflightFailure(
          "the retained replacement image context changed after preflight.",
          "Retry the rebuild so the replacement inputs can be staged again.",
          "Replacement sandbox image context changed before delete",
          bail,
        );
        return;
      }

      // DCode's retained replacement and live inference route must still match at
      // the last safe point. This check intentionally precedes MCP adapter scrub,
      // provider detach, NIM stop, and sandbox deletion in the destroy phase.
      if (
        !(await dcodePreflight.revalidateBeforeDelete(
          resumeConfig,
          durableConfig.toolDisclosure,
          durableConfig.dcodeAutoApprovalMode,
          skipLiveDcodeRouteProbe,
          recreateOptions.targetGatewayPort,
          recreateOptions.runtimeSelection,
          bail,
        ))
      ) {
        return;
      }

      const managedWorkloadMutationGuard = revalidateManagedWorkloadRebuildBeforeDelete(
        sandboxName,
        recreateOptions.managedWorkloadRebuild,
      );
      if (managedWorkloadMutationGuard) {
        bail(managedWorkloadMutationGuard.message);
        return;
      }

      const recreateJournal = openRecreateJournal();
      if (!recreateJournal) return;
      if (mcpRuntimeSelectionRequired && !recreateJournal.runtimeSelection) {
        bail("The rebuild journal did not retain its recorded OpenShell runtime target.");
        return;
      }
      recreateOptions.rebuildGatewayAuthority = recreateJournal.gatewayAuthority;
      const rebuildRecoveryIdentity = {
        sandboxName,
        agentName: rebuildAgent,
        transactionId: recreateJournal.id,
      };
      if (!recreateJournal.acceptedTarget && backup.backupManifest) {
        if (sourceOpenClawDoctorWindow) {
          preDeleteRecoveryMarker = {
            ...rebuildRecoveryIdentity,
            backupManifest: backup.backupManifest,
          };
        }
        recordRebuildRecoveryBackup({
          ...rebuildRecoveryIdentity,
          gatewayName: recreateOptions.targetGatewayName,
          gatewayPort: recreateOptions.targetGatewayPort,
          backupManifest: backup.backupManifest,
        });
      }

      // An earlier run of this rebuild already registered and proved the
      // replacement. Retire its journal and stop before the destroy phase so a
      // restart converges to that sandbox instead of deleting it.
      if (recreateJournal.acceptedTarget) {
        const recoveryBackup = findRebuildRecoveryBackup(rebuildRecoveryIdentity);
        if (!recoveryBackup) {
          console.error("");
          console.error(
            "  The accepted replacement still requires state restoration, but its transaction-bound backup is unavailable.",
          );
          return bail(
            "Replacement state restoration is incomplete; the replacement journal was retained.",
          );
        }
        if (
          (backup.backupManifest?.rebuildPolicyHandoff ||
            backup.backupManifest?.rebuildMcpHandoff) &&
          backup.backupManifest.backupPath !== recoveryBackup.backupPath &&
          (!clearRebuildPolicyHandoff(backup.backupManifest) ||
            !clearRebuildMcpHandoff(backup.backupManifest))
        ) {
          return bail(
            "The unused current-run rebuild policy handoff could not be retired during recovery.",
          );
        }
        rebuildPolicyHandoffManifest = recoveryBackup;
        retainPolicyHandoffForRecovery = true;
        if (!registry.recordSandboxStopIntent(sandboxName, false, registry.updateSandbox)) {
          return bail(
            `Sandbox '${sandboxName}' was recovered, but NemoClaw could not clear its intentional-stop record. Retry 'nemoclaw ${sandboxName} rebuild --yes' before another lifecycle command.`,
          );
        }
        telemetryMutated = true;
        const restored = await runRebuildRestorePhase({
          sandboxName,
          targetAgentType: rebuildAgent || "openclaw",
          backupManifest: recoveryBackup,
          ...(recreateJournal.runtimeSelection
            ? { runtimeSelection: recreateJournal.runtimeSelection }
            : {}),
          log,
        });
        const postRestoreVerification = await runRebuildPostRestorePhase({
          sandboxName,
          targetAgentName: rebuildAgent || "openclaw",
          messagingPlan,
          recheckMessagingConflicts,
          backupManifest: recoveryBackup,
          mcpEntries,
          ...(recreateJournal.runtimeSelection
            ? { mcpRuntimeSelection: recreateJournal.runtimeSelection }
            : {}),
          restoreSucceeded: restored.restoreSucceeded,
          openClawDoctorWindow: restored.openClawDoctorWindow,
          preparedBackupRecovery: true,
          versionCheck,
          log,
          bail,
        });
        if (!restored.restoreSucceeded) return;
        // The accepted replacement belongs to an earlier run. Keep its
        // persisted gate active until the backup and all post-restore state
        // have been applied and verified, then validate the restored cron tree
        // before reopening dispatch or retiring recovery records.
        if (rebuildAgent === "hermes") {
          try {
            const outcome = recoverHermesCronRestore(sandboxName);
            if (outcome === "unsupported") {
              console.error("");
              console.error(
                "  The accepted Hermes replacement does not provide cron restore recovery.",
              );
              console.error(`  Backup is preserved at: ${backup.backupManifest?.backupPath}`);
              return bail(
                "Hermes cron restore recovery is unavailable; the replacement journal was retained.",
              );
            }
            if (outcome === "operator-drain-preserved") {
              console.log(
                "  Hermes cron restore gate cleared; the independent operator drain remains active.",
              );
            }
            log(`Hermes cron restore recovery for accepted replacement: ${outcome}`);
          } catch (error) {
            if (error instanceof DeferredRebuildCliExit) throw error;
            console.error("");
            console.error(
              `  Hermes cron restore could not validate and release the accepted replacement: ${rebuildFailureDetail(error)}`,
            );
            console.error(`  Backup is preserved at: ${backup.backupManifest?.backupPath}`);
            printHermesCronRestoreRecoveryCommand(sandboxName);
            return bail(
              "Hermes cron restore recovery failed; the replacement journal was retained.",
            );
          }
        }
        if (retireRemovedImmutabilityState) {
          if (!postRestoreVerification?.mutableConfigPermissionsVerified) {
            return bail(
              "Removed Shields state was retained because the rebuilt sandbox's mutable config posture was not verified.",
            );
          }
          retireRemovedImmutabilityStateRecord(sandboxName, "mutable-rebuild");
        }
        if (!completePolicyHandoffCleanup(recreateJournal.id, recoveryBackup)) return;
        if (!clearRecoveryMarker(recreateJournal.id, recoveryBackup)) return;
        recreateJournal.completeAcceptedTarget();
        retainPolicyHandoffForRecovery = false;
        console.log(`  Recovered the accepted replacement for '${sandboxName}'.`);
        console.log(`  Backup is preserved at: ${recoveryBackup.backupPath}`);
        log(
          `Recovered and restored journaled replacement ${recreateJournal.id} for '${sandboxName}'`,
        );
        telemetryVerified = postRestoreVerification?.complete === true;
        return;
      }

      let preservedMcpPolicyHandoff = false;
      const sourceWindowForDelete = sourceOpenClawDoctorWindow;
      const retainRecoveryHandoffs = (): void => {
        telemetryMutated = true;
        retainPolicyHandoffForRecovery = true;
      };
      const mcpPreparation = await runRebuildDestroyPhase({
        ...(stoppedSource ? { stoppedNativeState: stoppedSource } : {}),
        sandboxName,
        sandboxEntry,
        recheckMessagingConflicts,
        staleRecovery,
        recreateJournal,
        backupManifest: backup.backupManifest,
        mcpEntries,
        force: normalized.force,
        ...(recreateJournal.runtimeSelection
          ? { runtimeSelection: recreateJournal.runtimeSelection }
          : {}),
        log,
        bail,
        validateAfterMcpPreparation: async (preparation) => {
          if (backup.backupManifest) {
            try {
              writeRebuildMcpHandoff(
                backup.backupManifest,
                preparation.entries,
                preparation.runtimeSelection ?? {
                  gatewayName: recreateOptions.targetGatewayName,
                  workspace: "default",
                },
              );
            } catch (error) {
              return {
                ok: false,
                message: `The source-derived MCP recovery handoff could not be retained: ${rebuildFailureDetail(error)}`,
              };
            }
          }
          if (preparation.policyHandoff !== undefined) {
            const conflict = describeRebuildPolicyConflicts(
              sandboxName,
              preparation.policyHandoff,
              rebuildAgent,
            );
            if (conflict) {
              return { ok: false, message: `${conflict} No sandbox resources were removed.` };
            }
            try {
              if (!publishPolicyHandoff(preparation.policyHandoff)) {
                throw new Error("publish failed");
              }
              preservedMcpPolicyHandoff = true;
            } catch {
              return {
                ok: false,
                message:
                  "The complete live OpenShell policy could not be retained after MCP teardown.",
              };
            }
          }
          const providerReconfigure = recreateOptions.rebuildProviderReconfigure;
          if (providerReconfigure && !hydrateCredentialEnv(providerReconfigure.credentialEnv)) {
            return {
              ok: false,
              message: `Provider credential ${providerReconfigure.credentialEnv} became unavailable before sandbox deletion.`,
            };
          }
          const providerRegistration = providerReconfigure
            ? await inspectRebuildGatewayProviderRegistration(
                providerReconfigure.provider,
                log,
                "Delete-edge",
                preparation.runtimeSelection,
              )
            : "missing";
          if (providerReconfigure && providerRegistration !== "missing") {
            return {
              ok: false,
              message:
                providerRegistration === "registered"
                  ? `Gateway provider '${providerReconfigure.provider}' changed during rebuild preflight. Retry the rebuild.`
                  : `Gateway provider '${providerReconfigure.provider}' could not be verified before sandbox deletion.`,
            };
          }
          return dcodePreflight.checkAtDeleteEdge(
            resumeConfig,
            durableConfig.toolDisclosure,
            durableConfig.dcodeAutoApprovalMode,
            skipLiveDcodeRouteProbe,
            recreateOptions.targetGatewayPort,
            preparation.runtimeSelection,
          );
        },
        validateAtDeleteEdge: async (runtimeSelection) => {
          stoppedSource?.assertCurrent();
          const hostCredential =
            !resumeConfig.registeredInferenceProviderAttachment && resumeConfig.credentialEnv
              ? hydrateCredentialEnv(resumeConfig.credentialEnv)
              : null;
          const hostCredentialCheck = await revalidateRebuildHostCredentialBeforeDelete(
            resumeConfig,
            hostCredential,
          );
          if (!hostCredentialCheck.ok) return hostCredentialCheck;
          const nativeAttachment =
            resumeConfig.nativeNvidiaProviderAttachment ??
            resumeConfig.nativeHostedProviderAttachment;
          if (
            !recreateOptions.rebuildProviderReconfigure &&
            resumeConfig.nativeLocalProviderAttachment === undefined &&
            resumeConfig.registeredInferenceProviderAttachment === undefined &&
            resumeConfig.provider &&
            (nativeAttachment || shouldVerifyRebuildGatewayProvider(resumeConfig.provider))
          ) {
            const registration = await inspectRebuildGatewayProviderRegistration(
              resumeConfig.provider,
              log,
              "Before deletion",
              runtimeSelection,
              undefined,
              resumeConfig.credentialEnv,
              nativeAttachment,
            );
            if (registration !== "registered") {
              return {
                ok: false,
                message:
                  registration === "credential_missing"
                    ? `Gateway provider '${resumeConfig.provider}' no longer exposes credential ${resumeConfig.credentialEnv} before sandbox deletion. Re-register the provider, then retry rebuild.`
                    : `Gateway provider '${resumeConfig.provider}' is ${registration} before sandbox deletion. Refresh its credential or restore gateway access, then retry rebuild.`,
              };
            }
          }
          const validation =
            revalidateManagedWorkloadRebuildBeforeDelete(
              sandboxName,
              recreateOptions.managedWorkloadRebuild,
            ) ?? revalidateRebuildRouteBeforeDelete(routePreflightReceipt);
          if (!validation.ok) return validation;
          const policyValidation = await (async () => {
            // Live MCP teardown temporarily removes credential-bound rules from
            // the source sandbox. Its preparation returned the complete
            // pre-teardown OpenShell document above and independently revalidates
            // the stripped source policy. Do not overwrite that handoff with the
            // temporary teardown state at the delete edge.
            if (preservedMcpPolicyHandoff) return validation;
            // A stale-recovery sandbox is already absent. Preflight admitted this
            // path only after digest-verifying the policy handoff bound to the
            // prepared recovery manifest, so there is no live policy to recapture.
            if (staleRecovery) return validation;
            // Prepared legacy recovery freezes source policy before the gateway upgrade.
            // Revalidate that handoff instead of recapturing unreadable live state.
            if (preparedBackupRecovery) {
              return backup.backupManifest && readRebuildPolicyHandoff(backup.backupManifest)
                ? validation
                : {
                    ok: false,
                    message:
                      "The prepared recovery policy handoff changed before sandbox deletion.",
                  };
            }
            try {
              return (await capturePolicyHandoff(runtimeSelection))
                ? validation
                : {
                    ok: false,
                    message:
                      "The current OpenShell policy became unavailable before sandbox deletion.",
                  };
            } catch (error) {
              return {
                ok: false,
                message: error instanceof Error ? error.message : String(error),
              };
            }
          })();
          if (
            policyValidation.ok &&
            resumeConfig.registeredInferenceProviderAttachment !== undefined &&
            !(await verifyRebuildRegisteredProviderBeforeDelete(
              sandboxName,
              recreateOptions.targetGatewayName,
              resumeConfig,
              runtimeSelection,
            ))
          ) {
            return {
              ok: false,
              message: "Registered provider binding changed before sandbox deletion.",
            };
          }
          if (!policyValidation.ok || resumeConfig.nativeLocalProviderAttachment === undefined)
            return policyValidation;
          if (
            !(await verifyRebuildNativeLocalProviderBeforeDelete(
              sandboxName,
              recreateOptions.targetGatewayName,
              resumeConfig,
              runtimeSelection,
            ))
          ) {
            return {
              ok: false,
              message: "Native local provider authority changed before sandbox deletion.",
            };
          }
          return (
            revalidateManagedWorkloadRebuildBeforeDelete(
              sandboxName,
              recreateOptions.managedWorkloadRebuild,
            ) ?? revalidateRebuildRouteBeforeDelete(routePreflightReceipt)
          );
        },
        prepareSourceForDelete: sourceWindowForDelete
          ? async () => {
              const retired =
                await retireRebuildSourceOpenClawWindowForDelete(sourceWindowForDelete);
              if (!retired.ok) {
                return {
                  ok: false,
                  message: `OpenClaw source maintenance window could not be retired before deletion (${retired.stage}: ${retired.detail}).`,
                };
              }
              sourceOpenClawDoctorWindow = null;
              return { ok: true };
            }
          : undefined,
        cleanupDockerOrphanAfterDelete: () =>
          removeStaleRebuildDockerOrphan(sandboxName, sandboxEntry.openshellDriver, log),
        onDeleted: retainRecoveryHandoffs,
        onDeleteStateAmbiguous: retainRecoveryHandoffs,
        onMcpRecoveryFailed: retainRecoveryHandoffs,
      });
      if (mcpPreparation) sourceOpenClawDoctorWindow = null;
      if (!mcpPreparation) return;
      registryRollback.recordRemoval(mcpPreparation.removalReceipt);

      const restoreDcodeGpuPatchNetwork = dcodePreflight.applyDockerGpuPatchNetwork();
      let recreated: boolean;
      try {
        recreated = await runRebuildRecreatePhase({
          sandboxName,
          sandboxEntry,
          sessionSnapshot,
          sessionMatchesSandbox,
          durableConfig,
          resumeConfig,
          recreateOptions,
          recreateJournal,
          fromDockerfile,
          rebuildAgent,
          messagingPlan,
          rebuildsHermesSandbox: rebuildAgent === "hermes",
          hermesToolGateways,
          hasHermesToolGateways,
          policySourcePath: backup.policySourcePath,
          credentialEnv,
          baseImagePreflight,
          recoveryRecreate,
          preparedBackupRecovery,
          registryRollback,
          backupManifest: backup.backupManifest,
          mcpEntries: mcpPreparation.entries,
          log,
          bail,
        });
      } finally {
        restoreDcodeGpuPatchNetwork();
      }
      if (!recreated) return;
      if (!registry.recordSandboxStopIntent(sandboxName, false, registry.updateSandbox)) {
        return bail(
          `Sandbox '${sandboxName}' was rebuilt, but NemoClaw could not clear its intentional-stop record. Run 'nemoclaw ${sandboxName} status' before another lifecycle command.`,
        );
      }

      const restore = () =>
        runRebuildRestorePhase({
          sandboxName,
          targetAgentType: rebuildAgent || "openclaw",
          backupManifest: backup.backupManifest,
          ...(mcpPreparation.runtimeSelection
            ? { runtimeSelection: mcpPreparation.runtimeSelection }
            : {}),
          log,
        });
      let hermesCronRestoreIdentity: HermesCronRestoreIdentity | undefined;
      const restored = hermesCronRestorePlan?.requiresDispatchGate
        ? await (async () => {
            try {
              const transaction = await runHermesCronRestoreTransaction(
                sandboxName,
                restore,
                (state, identity) => {
                  log(
                    `Hermes cron restore gate ${state}: pid=${String(identity.pid)}, startTime=${String(identity.start_time)}`,
                  );
                },
              );
              hermesCronRestoreIdentity = transaction.identity;
              return transaction.result;
            } catch (error) {
              if (error instanceof DeferredRebuildCliExit) throw error;
              console.error("");
              console.error(
                error instanceof HermesCronRestoreIncompleteError
                  ? "  Hermes cron dispatch remains drained because state restore was incomplete."
                  : `  Hermes cron restore could not validate and reactivate dispatch: ${rebuildFailureDetail(error)}`,
              );
              console.error(`  Backup is preserved at: ${backup.backupManifest?.backupPath}`);
              if (error instanceof HermesCronRestoreIncompleteError) {
                printIncompleteRebuildRestoreRecovery(sandboxName);
              } else {
                printHermesCronRestoreRecoveryCommand(sandboxName);
              }
              return bail("Hermes cron restore validation failed; dispatch was not re-enabled.");
            }
          })()
        : await restore();
      const postRestoreVerification = await runRebuildPostRestorePhase({
        sandboxName,
        targetAgentName: rebuildAgent || "openclaw",
        messagingPlan,
        recheckMessagingConflicts,
        backupManifest: backup.backupManifest,
        mcpEntries: mcpPreparation.entries,
        mcpRuntimeSelection: mcpPreparation.runtimeSelection,
        restoreSucceeded: restored.restoreSucceeded,
        openClawDoctorWindow: restored.openClawDoctorWindow,
        hermesCronRestoreIdentity,
        preparedBackupRecovery,
        versionCheck,
        log,
        bail,
      });
      if (retireRemovedImmutabilityState) {
        if (!postRestoreVerification?.mutableConfigPermissionsVerified) {
          return bail(
            "Removed Shields state was retained because the rebuilt sandbox's mutable config posture was not verified.",
          );
        }
        retireRemovedImmutabilityStateRecord(sandboxName, "mutable-rebuild");
      }
      if (backup.backupManifest) {
        if (!completePolicyHandoffCleanup(recreateJournal.id, backup.backupManifest)) return;
        if (!clearRecoveryMarker(recreateJournal.id, backup.backupManifest)) return;
      }
      retainPolicyHandoffForRecovery = false;
      telemetryVerified = postRestoreVerification?.complete === true;
    } catch (error) {
      unwinding = true;
      throw error;
    } finally {
      const sourceCleanup = await completeRebuildSourceWindowCleanup(
        sourceOpenClawDoctorWindow,
        preDeleteRecoveryMarker,
        unwinding,
      );
      sourceOpenClawDoctorWindow = null;
      telemetryCleanupComplete = sourceCleanup.complete && telemetryCleanupComplete;
      retainPolicyHandoffForRecovery =
        sourceCleanup.retainPolicyHandoff || retainPolicyHandoffForRecovery;
      const releaseFailed = sourceCleanup.failure !== undefined;
      const releaseFailure = sourceCleanup.failure;
      const handoffManifest = rebuildPolicyHandoffManifest;
      if (
        handoffManifest &&
        (handoffManifest.rebuildPolicyHandoff || handoffManifest.rebuildMcpHandoff) &&
        !retainPolicyHandoffForRecovery
      ) {
        telemetryCleanupComplete =
          runBestEffortRebuildCleanup(
            () =>
              clearRebuildPolicyHandoff(handoffManifest) && clearRebuildMcpHandoff(handoffManifest),
            "  Warning: bounded rebuild recovery handoff could not be removed.",
          ) && telemetryCleanupComplete;
      } else if (rebuildPolicySourcePath && rebuildPolicySourceIsEphemeral) {
        const retainedPolicySourcePath = rebuildPolicySourcePath;
        telemetryCleanupComplete =
          runBestEffortRebuildCleanup(
            () => cleanupTempDir(retainedPolicySourcePath, "nemoclaw-rebuild-policy"),
            `  Warning: temporary rebuild policy handoff could not be removed. Remove ${retainedPolicySourcePath} before retrying.`,
          ) && telemetryCleanupComplete;
      }
      if (releaseFailed) throw releaseFailure;
    }
  } finally {
    if (stoppedSource)
      telemetryCleanupComplete =
        runBestEffortRebuildCleanup(
          stoppedSource.dispose,
          `  Warning: private stopped-state capture files could not be fully removed. Remove ${JSON.stringify(stoppedSource.cleanupDirectory)} before retrying.`,
        ) && telemetryCleanupComplete;
    telemetryCleanupComplete =
      runBestEffortRebuildCleanup(
        dcodePreflight.cleanup,
        "  Warning: temporary DCode rebuild inputs could not be fully removed.",
      ) && telemetryCleanupComplete;
    telemetryCleanupComplete =
      runBestEffortRebuildCleanup(
        () => disposeRebuildAgentBaseImagePreflight(baseImagePreflight),
        "  Warning: temporary rebuild base-image handoff could not be removed.",
      ) && telemetryCleanupComplete;
    if (preparedImage) {
      const retainedPreparedImage = preparedImage;
      telemetryCleanupComplete =
        runBestEffortRebuildCleanup(
          () => disposePreparedBuildContext(retainedPreparedImage),
          "  Warning: temporary rebuild image inputs could not be fully removed.",
        ) && telemetryCleanupComplete;
    }
    await recordRebuildCompletion(
      sandboxName,
      telemetryVerified && telemetryCleanupComplete,
      telemetryCleanupOnly,
      sandboxEntry,
      telemetryMutated,
    );
    process.removeListener("exit", releaseOnboardLock);
    releaseOnboardLock();
  }
}
