// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { rejectRetiredModelRouterSession } from "../../inference/provider-key/contract";
import path from "node:path";

import type { RebuildSandboxOptions } from "../../domain/lifecycle/options";
import {
  hasLegacySharedLocalInferenceRoute,
  hasLegacySharedCustomInferenceRoute,
  isPersistedPiSharedLocalInferenceRoute,
} from "../../inference/selection";
import type { SandboxMessagingPlan } from "../../messaging";
import { hydrateCredentialEnv } from "../../onboard/credential-env";
import { getInstalledOpenshellVersion } from "../../onboard/openshell-version";
import { resolveOpenClawMcpToolsListTimeout } from "../../onboard/docker-startup-command-env";
import { DCODE_AUTO_APPROVAL_FEATURE } from "../../onboard/dcode-auto-approval";
import { managedSandboxFeatureIssue } from "../../onboard/managed-sandbox-feature";
import {
  type HermesCronRestorePlan,
  validateHermesCronRestoreBackup,
} from "../../state/rebuild/hermes-cron-restore-backup";
import {
  inspectNativeSandboxState,
  readRebuildMcpHandoff,
  readRebuildPolicyHandoff,
  type RebuildManifest,
} from "../../state/sandbox";
import {
  preflightRebuildCredentials,
  type RebuildBail,
  type RebuildLog,
} from "./rebuild-credential-preflight";
import type { PreparedRebuildImage } from "./rebuild-custom-image-preflight";
import {
  createDcodeRebuildOrchestrator,
  type DcodeRebuildOrchestrator,
  isDcodeRebuildAgent,
} from "./rebuild-dcode-orchestrator";
import {
  disposeRebuildAgentBaseImagePreflight,
  type RebuildAgentBaseImagePreflight,
  type RebuildLiveState,
  type RebuildSandboxEntry,
  resolveRebuildLiveState,
  prepareRebuildStoppedAgentState,
  restoreRecordedRebuildGatewayStateDir,
  resolveSandboxGatewayName,
} from "./rebuild-flow-helpers";
import type { RebuildRecreateOnboardOpts } from "./rebuild-gpu-opt-out";
import {
  confirmRebuildIntent,
  countActiveSandboxSessionsForRebuild,
  createRebuildCommandContext,
  getRebuildAgentDisplayName,
  type RebuildVersionCheck,
} from "./rebuild-preflight-confirmation";
import { printRebuildPreflightFailure } from "./rebuild-preflight-error";
import {
  acquireRebuildOnboardLock,
  assertRebuildEntryUnchanged,
  blockRebuildOnRetainedSandboxRecovery,
  checkRebuildGatewaySchemaPreflight,
  expectedRebuildEntryAfterVersionCheck,
  getRebuildSandboxEntryOrBail,
  isSingleAgentRebuildSupported,
  type RebuildRoutePreflightReceipt,
  runRebuildGatewayIntentPreflight,
} from "./rebuild-preflight-guards";
import {
  pinRebuildTargetGatewayForReadiness,
  prepareRebuildTargetPreflights,
  type RebuildPreparedTarget,
} from "./rebuild-preflight-target-phase";
import { disposePreparedBuildContext } from "./rebuild-prepared-image-context";
import {
  type RebuildSandboxExecutionOptions,
  validatePreparedRecoveryManifest,
} from "./rebuild-prepared-recovery";
import { checkRebuildGatewayCredentialReuseOrBail } from "./rebuild-provider-preflight";
import type { RebuildTargetConfig } from "./rebuild-target-preflight";

export interface RebuildPreflightPhaseResult {
  stoppedSource?: NonNullable<Awaited<ReturnType<typeof prepareRebuildStoppedAgentState>>>;
  sandboxEntry: RebuildSandboxEntry;
  rebuildAgent: string | null;
  versionCheck: RebuildVersionCheck;
  targetConfig: RebuildTargetConfig;
  recreateOptions: RebuildRecreateOnboardOpts;
  messagingPlan: SandboxMessagingPlan | null;
  recheckMessagingConflicts: RebuildPreparedTarget["recheckMessagingConflicts"];
  baseImagePreflight: RebuildAgentBaseImagePreflight;
  liveState: RebuildLiveState;
  recoveryManifest: RebuildManifest | null;
  dcodePreflight: DcodeRebuildOrchestrator;
  preparedImage: PreparedRebuildImage | null;
  routePreflightReceipt: RebuildRoutePreflightReceipt;
  releaseOnboardLock: () => void;
  log: RebuildLog;
  bail: RebuildBail;
}

interface HermesCronRestoreBackupPreflightInput {
  rebuildAgent: string | null;
  backupManifest: RebuildManifest | null;
  log: RebuildLog;
  bail: RebuildBail;
}

export function runHermesCronRestoreBackupPreflight({
  rebuildAgent,
  backupManifest,
  log,
  bail,
}: HermesCronRestoreBackupPreflightInput): {
  plan: HermesCronRestorePlan | null;
} | null {
  if (rebuildAgent !== "hermes" || !backupManifest?.nativeState) {
    return { plan: null };
  }
  const backupPath = backupManifest.backupPath;
  try {
    const plan = inspectNativeSandboxState(
      backupPath,
      (nativeRoot) => validateHermesCronRestoreBackup(path.join(nativeRoot, ".hermes")),
      ".hermes",
    );
    log(
      `Hermes cron restore preflight: activeJobs=${String(plan.activeJobs)}, scriptJobs=${String(plan.scriptJobs)}, gate=${String(plan.requiresDispatchGate)}`,
    );
    return { plan };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    printRebuildPreflightFailure(
      `the Hermes cron backup failed script-reference validation: ${detail}`,
      `Repair or disable the affected job before rebuilding. Backup: ${backupPath}`,
      "Hermes cron restore preflight failed.",
      bail,
    );
    return null;
  }
}

/** Stop before backup or deletion when a shared route cannot be recreated. */
export function blockRebuildOnLegacySharedRoute(
  sandboxName: string,
  sandboxEntry: RebuildSandboxEntry,
  bail: RebuildBail,
): boolean {
  const local = hasLegacySharedLocalInferenceRoute(sandboxEntry);
  const custom = hasLegacySharedCustomInferenceRoute(sandboxEntry);
  const legacyNvidia = sandboxEntry.provider === "nvidia-nim";
  if (!local && !custom && !legacyNvidia) return false;
  if (
    (local ? isPersistedPiSharedLocalInferenceRoute(sandboxEntry) : custom || legacyNvidia) &&
    /^0\.0\.\d+$/.test(getInstalledOpenshellVersion() ?? "")
  )
    return false;
  const route = local ? "local" : legacyNvidia ? "NVIDIA" : "custom";
  printRebuildPreflightFailure(
    `sandbox '${sandboxName}' uses a legacy shared ${route} inference route without a native provider attachment.`,
    "Back up the sandbox, then re-onboard it with --fresh --name <name> --recreate-sandbox.",
    `Legacy shared ${route} inference cannot be rebuilt safely`,
    bail,
  );
  return true;
}

/**
 * Validate and pin the complete recreate contract while the old sandbox remains
 * intact. The returned onboard lock stays held across every destructive phase.
 * Boundary coverage: rebuild-flow-*.test.ts exercises the fail-closed
 * preflights, confirmation, stale recovery, credential/image/GPU checks, and
 * registry drift.
 */
export async function runRebuildPreflightPhase(
  sandboxName: string,
  options: string[] | RebuildSandboxOptions = {},
  opts: RebuildSandboxExecutionOptions = {},
): Promise<RebuildPreflightPhaseResult | null> {
  const {
    log,
    bail,
    requestedToolDisclosure,
    requestedDcodeAutoApprovalMode,
    requestedObservabilityEnabled,
    skipConfirm,
  } = createRebuildCommandContext(options, opts);
  const sandboxEntry = getRebuildSandboxEntryOrBail(sandboxName, bail);
  if (!sandboxEntry) return null;
  rejectRetiredModelRouterSession(sandboxEntry);
  if (blockRebuildOnLegacySharedRoute(sandboxName, sandboxEntry, bail)) return null;
  restoreRecordedRebuildGatewayStateDir(sandboxEntry);
  if (blockRebuildOnRetainedSandboxRecovery(sandboxEntry, bail)) return null;
  const confirmedEntrySnapshot = JSON.stringify(sandboxEntry);
  const allowLegacyManagedImageRecovery =
    opts.recoveryManifest !== undefined && opts.allowLegacyManagedImageRecovery === true;
  const recoveryManifest = validatePreparedRecoveryManifest(
    sandboxName,
    sandboxEntry,
    opts.recoveryManifest,
    allowLegacyManagedImageRecovery,
    bail,
  );
  if (!isSingleAgentRebuildSupported(sandboxEntry, bail)) return null;

  const rebuildAgent = sandboxEntry.agent || null;
  if (rebuildAgent === null || rebuildAgent === "openclaw") {
    try {
      resolveOpenClawMcpToolsListTimeout(process.env);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      printRebuildPreflightFailure(
        "the OpenClaw tools/list timeout is invalid.",
        detail,
        detail,
        bail,
      );
      return null;
    }
  }
  const dcodeAutoApprovalIssue = managedSandboxFeatureIssue(DCODE_AUTO_APPROVAL_FEATURE, {
    agent: rebuildAgent,
    requested: requestedDcodeAutoApprovalMode,
    registryValue: sandboxEntry.dcodeAutoApprovalMode,
  });
  if (dcodeAutoApprovalIssue === "unsupported-request") {
    printRebuildPreflightFailure(
      "the DCode auto-approval override is supported only for managed LangChain Deep Agents Code sandboxes.",
      "Remove --dcode-auto-approval or select a managed Deep Agents Code sandbox.",
      "Unsupported rebuild DCode auto-approval override",
      bail,
    );
    return null;
  }
  if (dcodeAutoApprovalIssue === "recorded-state-on-unsupported-agent") {
    printRebuildPreflightFailure(
      "recorded DCode auto-approval is enabled for a sandbox whose agent does not support it.",
      "Pass --dcode-auto-approval disabled to clear the incompatible state during rebuild.",
      "Recorded DCode auto-approval state is incompatible with the sandbox agent",
      bail,
    );
    return null;
  }
  if (requestedObservabilityEnabled !== undefined && !isDcodeRebuildAgent(rebuildAgent)) {
    printRebuildPreflightFailure(
      "the observability override is supported only for managed LangChain Deep Agents Code sandboxes.",
      "Remove --observability/--no-observability or select a managed Deep Agents Code sandbox.",
      "Unsupported rebuild observability override",
      bail,
    );
    return null;
  }
  const agentName = getRebuildAgentDisplayName(sandboxName);
  const mcpRuntimeSelection = recoveryManifest
    ? (readRebuildMcpHandoff(recoveryManifest)?.runtimeSelection ?? undefined)
    : undefined;
  if (mcpRuntimeSelection) {
    pinRebuildTargetGatewayForReadiness(sandboxName, sandboxEntry, log, mcpRuntimeSelection);
  }
  const activeSessionCount = countActiveSandboxSessionsForRebuild(
    sandboxName,
    resolveSandboxGatewayName(sandboxEntry),
  );
  const versionCheck = await runRebuildGatewayIntentPreflight({
    checkGatewaySchema: async () =>
      isDcodeRebuildAgent(rebuildAgent) ||
      (await checkRebuildGatewaySchemaPreflight(
        sandboxName,
        sandboxEntry,
        bail,
        mcpRuntimeSelection,
      )),
    confirmIntent: () =>
      confirmRebuildIntent(
        sandboxName,
        agentName,
        skipConfirm,
        activeSessionCount,
        bail,
        requestedDcodeAutoApprovalMode,
      ),
  });
  if (!versionCheck) return null;
  const expectedSandboxEntry = expectedRebuildEntryAfterVersionCheck(
    sandboxEntry,
    confirmedEntrySnapshot,
    versionCheck,
  );
  const dcodePreflight = createDcodeRebuildOrchestrator({
    sandboxName,
    entry: expectedSandboxEntry,
    rebuildAgent,
    managedWorkloadRebuild: expectedSandboxEntry.workload?.kind === "managed-image",
    log,
    bail,
    deps: {
      checkGatewaySchema: (name, scopedBail, runtimeSelection) =>
        checkRebuildGatewaySchemaPreflight(
          name,
          expectedSandboxEntry,
          scopedBail,
          runtimeSelection,
        ),
      preflightCredentials: (_name, entry, scopedLog, scopedBail) =>
        preflightRebuildCredentials(entry, scopedLog, scopedBail),
      // Non-DCode rebuilds stay on the existing typed base-image preflight.
      // The orchestrator only calls this dependency when its DCode scope is disabled.
      ensureAgentBaseImage: () => true,
    },
  });
  let retainDcodePreflight = false;
  let preparedImage: PreparedRebuildImage | null = null;
  let retainPreparedImage = false;
  let baseImagePreflight: RebuildAgentBaseImagePreflight | null = null;
  let retainBaseImagePreflight = false;
  let stoppedSource: Awaited<ReturnType<typeof prepareRebuildStoppedAgentState>> = null;
  let retainStoppedSource = false;
  try {
    const releaseOnboardLock = acquireRebuildOnboardLock(sandboxName, bail);
    if (!releaseOnboardLock) return null;
    let retainOnboardLock = false;
    try {
      assertRebuildEntryUnchanged(sandboxName, JSON.stringify(expectedSandboxEntry), bail);
      // Refuse an absent source before checking replacement provider bindings.
      // Prepared recovery retains its existing validation and cleanup ordering.
      const resolveLiveState = () =>
        resolveRebuildLiveState(sandboxName, expectedSandboxEntry, log, bail, {
          authoritativeRecoveryPolicyAvailable:
            recoveryManifest !== null && readRebuildPolicyHandoff(recoveryManifest) !== null,
        });
      if (recoveryManifest === null && !(await resolveLiveState())) return null;
      const preparedTarget = await prepareRebuildTargetPreflights({
        sandboxName,
        sandboxEntry: expectedSandboxEntry,
        rebuildAgent,
        // Reaching this point means either --yes was supplied or confirmation
        // succeeded, matching the previous `skipConfirm || confirmed` contract.
        autoYes: true,
        requestedToolDisclosure,
        requestedDcodeAutoApprovalMode,
        requestedObservabilityEnabled,
        allowLegacyManagedImageRecovery,
        mcpRuntimeSelection,
        // A validated prepared backup is the only path allowed to reconstruct
        // a missing gateway provider and route during recreate. The exact
        // endpoint, credential, image, and registry checks still run before
        // deletion; ordinary rebuilds continue to require the live bindings.
        preparedBackupRecovery: recoveryManifest !== null,
        log,
        bail,
      });
      if (!preparedTarget) return null;
      baseImagePreflight = preparedTarget.baseImagePreflight;
      preparedImage = preparedTarget.preparedImage;

      // Keep the final observation after target preparation: the source can change.
      const liveState = await resolveLiveState();
      if (!liveState) return null;
      stoppedSource = await prepareRebuildStoppedAgentState(
        expectedSandboxEntry,
        liveState,
        recoveryManifest !== null,
        (name) => (name === sandboxName ? getRebuildSandboxEntryOrBail(name, bail) : null),
      );
      stoppedSource?.assertCurrent();
      if (isDcodeRebuildAgent(rebuildAgent)) {
        const recoveryRecreate = liveState.staleRecovery || recoveryManifest !== null;
        const imageReady = await dcodePreflight.prepareImage(
          preparedTarget.targetConfig.resumeConfig,
          preparedTarget.targetConfig.durableConfig.webSearchConfig,
          preparedTarget.targetConfig.durableConfig.toolDisclosure,
          preparedTarget.targetConfig.durableConfig.dcodeAutoApprovalMode,
          recoveryRecreate || stoppedSource !== null,
          preparedTarget.recreateOptions.targetGatewayPort,
          {
            resolutionHint: preparedTarget.recreateOptions.baseImageResolutionHint,
          },
          preparedTarget.recreateOptions.runtimeSelection,
        );
        if (!imageReady) return null;
        stoppedSource?.assertCurrent();
        if (!preparedTarget.recreateOptions.managedWorkloadRebuild) {
          if (!dcodePreflight.preparedReplacement) return null;
          preparedTarget.recreateOptions.preparedDcodeRebuild = dcodePreflight.preparedReplacement;
        }
      }
      // Keep credential-reuse validation after DCode's live-route/image proofs,
      // but before backup or any destructive rebuild work begins.
      const { resumeConfig } = preparedTarget.targetConfig;
      const hostCredentialAvailable = Boolean(
        resumeConfig.credentialEnv && hydrateCredentialEnv(resumeConfig.credentialEnv),
      );
      if (
        !(await checkRebuildGatewayCredentialReuseOrBail(
          sandboxName,
          resumeConfig,
          hostCredentialAvailable,
          log,
          bail,
        ))
      ) {
        return null;
      }
      retainOnboardLock = true;
      retainDcodePreflight = true;
      retainPreparedImage = true;
      retainBaseImagePreflight = true;
      retainStoppedSource = true;
      return {
        ...(stoppedSource ? { stoppedSource } : {}),
        sandboxEntry: expectedSandboxEntry,
        rebuildAgent,
        versionCheck,
        ...preparedTarget,
        liveState,
        recoveryManifest,
        dcodePreflight,
        releaseOnboardLock,
        log,
        bail,
      };
    } finally {
      if (!retainOnboardLock) {
        process.removeListener("exit", releaseOnboardLock);
        releaseOnboardLock();
      }
    }
  } finally {
    if (stoppedSource && !retainStoppedSource) {
      try {
        stoppedSource.dispose();
      } catch {
        console.warn(
          `  Warning: private stopped-state capture files could not be fully removed. Remove ${JSON.stringify(stoppedSource.cleanupDirectory)} before retrying.`,
        );
      }
    }
    if (!retainDcodePreflight) dcodePreflight.cleanup();
    if (!retainPreparedImage && preparedImage) disposePreparedBuildContext(preparedImage);
    if (
      !retainBaseImagePreflight &&
      baseImagePreflight &&
      !disposeRebuildAgentBaseImagePreflight(baseImagePreflight)
    ) {
      console.warn("  Warning: temporary rebuild base-image handoff could not be removed.");
    }
  }
}
