// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { CLI_NAME } from "../cli/branding";
import {
  createUpgradeTelemetry,
  finishTelemetryOperation,
  setTelemetryOutcome,
} from "./telemetry/upgrade";
import { B, D, G, R, YW } from "../cli/terminal-style";
import { GATEWAY_PORT } from "../core/ports";
import { getVersion } from "../core/version";
import { prompt as askPrompt } from "../credentials/store";
import {
  normalizeUpgradeSandboxesOptions,
  type UpgradeSandboxesOptions,
} from "../domain/lifecycle/options";
import {
  classifyOrphanedRegistrySandboxes,
  interruptedRebuildRemediation,
  orphanedRegistryRemediation,
  orphanedRegistrySummary,
} from "../domain/maintenance/orphan-detection";
import {
  classifyUpgradeableSandboxes,
  describeStaleUpgrade,
  shouldSkipUpgradeConfirmation,
  splitRebuildableSandboxes,
} from "../domain/maintenance/upgrade";
import { resolveGatewayName, resolveSandboxGatewayName } from "../onboard/gateway-binding";
import {
  captureNamedGatewaySandboxListReadOnly,
  captureSandboxListWithGatewayPreflightOrExit,
} from "../openshell-sandbox-list";
import * as sandboxVersion from "../sandbox/version";
import { diagnosticPreview, isValidName, NAME_ALLOWED_FORMAT } from "../sandbox-name-contract";
import * as registry from "../state/registry";
import { enforceRemovedImmutabilityMigrationBoundary } from "../state/migrations/removed-immutability";
import * as sandboxState from "../state/sandbox";
import { hasRetainedRebuildRecovery } from "./sandbox/rebuild-recreate-journal";

type RebuildModule = typeof import("./sandbox/rebuild");
type StopModule = typeof import("./sandbox/stop");

export const upgradeSandboxesDependencies = {
  getGatewayPort(): number {
    return GATEWAY_PORT;
  },
  async loadRebuildModule(): Promise<RebuildModule> {
    return import("./sandbox/rebuild");
  },
  async rebuildSandbox(
    ...args: Parameters<RebuildModule["rebuildSandbox"]>
  ): ReturnType<RebuildModule["rebuildSandbox"]> {
    const { rebuildSandbox } = await upgradeSandboxesDependencies.loadRebuildModule();
    return rebuildSandbox(...args);
  },
  async loadStopModule(): Promise<StopModule> {
    return import("./sandbox/stop");
  },
  async stopSandbox(
    ...args: Parameters<StopModule["stopSandbox"]>
  ): ReturnType<StopModule["stopSandbox"]> {
    const { stopSandbox } = await upgradeSandboxesDependencies.loadStopModule();
    return stopSandbox(...args);
  },
};

// ── Upgrade sandboxes (#1904) ────────────────────────────────────
// Detect sandboxes running stale agent versions and offer to rebuild them.

/**
 * Checks the sandbox agent version with a live probe when the sandbox is running.
 */
function checkAgentVersionForUpgrade(
  sandboxName: string,
  liveNames: Set<string>,
): Promise<sandboxVersion.VersionCheckResult> {
  return sandboxVersion.checkAgentVersion(
    sandboxName,
    liveNames.has(sandboxName) ? { forceProbe: true } : undefined,
  );
}

/**
 * Resolve the running NemoClaw build fingerprint used for image-drift
 * detection. Returns null when the version cannot be read so classification
 * falls back to agent-version-only (legacy) behavior (#5026).
 */
function resolveCurrentNemoclawVersion(): string | null {
  try {
    return getVersion();
  } catch {
    return null;
  }
}

// Rendering over domain/maintenance/orphan-detection.ts (#6520).
function printOrphanedRegistrySandboxes(orphans: registry.SandboxEntry[]): void {
  if (orphans.length === 0) return;
  console.log(`  ${YW}${orphanedRegistrySummary(orphans.map((sandbox) => sandbox.name))}${R}`);
  const resumable = orphans.filter((sandbox) => hasRetainedRebuildRecovery(sandbox.name));
  for (const sandbox of resumable) {
    console.log(`  ${D}${interruptedRebuildRemediation(CLI_NAME, sandbox.name)}${R}`);
  }
  const others = orphans.filter((sandbox) => !resumable.includes(sandbox)).map((s) => s.name);
  if (others.length > 0) {
    // Name the destroy targets when some orphans are resumable, so that advice
    // never reads as applying to a sandbox rebuild can still recreate.
    const scope = resumable.length > 0 ? others : undefined;
    console.log(`  ${D}${orphanedRegistryRemediation(CLI_NAME, scope)}${R}`);
  }
}

function printPinnedExternalImageSandboxes(sandboxes: registry.SandboxEntry[]): void {
  if (sandboxes.length === 0) return;
  console.log(`\n  ${B}Pinned external images:${R}`);
  for (const sandbox of sandboxes) {
    const reference =
      sandbox.workload?.kind === "external-image" ? sandbox.workload.reference : "unknown";
    console.log(
      `    ${sandbox.name}  ${reference}  (${D}publisher-managed; not automatically replaced${R})`,
    );
  }
}

type PreparedBackupRecovery = {
  sandbox: registry.SandboxEntry;
  manifest: sandboxState.RebuildManifest;
  allowLegacyManagedImageRecovery: boolean;
};

type RejectedBackupRecovery = {
  sandbox: registry.SandboxEntry;
  reason: string;
};

function prepareBackupRecovery(
  sandbox: registry.SandboxEntry,
  allowLegacyManagedImageRecovery: boolean,
): PreparedBackupRecovery | RejectedBackupRecovery {
  try {
    const latest = sandboxState.getLatestBackup(sandbox.name);
    if (!latest) {
      return { sandbox, reason: "no validated pre-upgrade backup was found" };
    }

    const validation = sandboxState.validateRebuildRecoveryManifest(
      sandbox.name,
      sandbox.agent,
      latest,
    );
    if (!validation.ok) {
      return { sandbox, reason: validation.reason };
    }
    const hasManagedImageEvidence = sandboxState.hasPositiveManagedImageEvidence(sandbox);
    if (!sandboxState.isManagedImageRecoveryAllowed(sandbox, allowLegacyManagedImageRecovery)) {
      return {
        sandbox,
        reason:
          "registry has no NemoClaw-managed image fingerprint (pre-fingerprint images require explicit managed-image confirmation; custom images are not auto-recreated)",
      };
    }
    return {
      sandbox,
      manifest: validation.manifest,
      allowLegacyManagedImageRecovery: !hasManagedImageEvidence,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { sandbox, reason: `backup recovery assessment failed: ${detail}` };
  }
}

function isPreparedBackupRecovery(
  candidate: PreparedBackupRecovery | RejectedBackupRecovery,
): candidate is PreparedBackupRecovery {
  return "manifest" in candidate;
}

function confirmedLegacyManagedRecoveryNames(): Set<string> {
  const raw = process.env.NEMOCLAW_CONFIRMED_LEGACY_MANAGED_SANDBOXES;
  if (!raw) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((name) => typeof name === "string")) {
      return new Set();
    }
    return new Set(parsed);
  } catch {
    return new Set();
  }
}

// Prepared recovery must target the sandbox's recorded gateway. Ready rows
// require staleness or an explicitly confirmed legacy OpenClaw probe failure.
// Current, intentionally stopped sandboxes remain healthy on the installer's
// second verification pass. Other non-Ready or absent rows can need recovery
// because the replacement gateway may expose incomplete legacy state.
// Invalid gateway bindings fail closed before a registry row can drive recreation.
function isPreparedRecoveryCandidate(
  sandbox: registry.SandboxEntry,
  liveNames: Set<string>,
  recoveryRequiredNames: Set<string>,
  observedStoppedNames: Set<string>,
  selectedGatewayName: string,
): boolean {
  if (liveNames.has(sandbox.name) && !recoveryRequiredNames.has(sandbox.name)) return false;
  if (
    sandbox.stopped === true &&
    observedStoppedNames.has(sandbox.name) &&
    !recoveryRequiredNames.has(sandbox.name)
  ) {
    return false;
  }
  try {
    return resolveSandboxGatewayName(sandbox) === selectedGatewayName;
  } catch {
    console.warn(
      `  Warning: sandbox ${JSON.stringify(sandbox.name)} has an invalid persisted gateway binding; skipping prepared-backup recovery.`,
    );
    return false;
  }
}

// A sandbox the gateway already observes in a non-Ready phase does not need
// further confirmation — its state is already known from the one listing. A
// sandbox that is merely absent might instead still be reconnecting to a
// just-recreated gateway, so absence is confirmed against a second, independent
// listing before it can drive a recreate: a sandbox that has become Ready by
// the second read is dropped rather than rebuilt from a possibly stale backup.
// A non-Ready phase on the second read remains eligible because prepared-backup
// restore intent explicitly targets sandboxes stuck in those phases.
// In the mutating path, a confirmation preflight or listing failure aborts the
// command. Continuing after target-gateway evidence becomes unavailable could
// mix stale and current state in one destructive recovery run. Check mode uses
// the non-mutating list path and reports an unreachable sandbox as unobserved.
async function confirmAbsentRecoveryCandidates(
  absentCandidates: registry.SandboxEntry[],
  selectedGatewayName: string,
  checkOnly = false,
): Promise<registry.SandboxEntry[]> {
  if (absentCandidates.length === 0) return absentCandidates;
  const context = {
    action: "confirming sandboxes absent from the selected gateway",
    command: `${CLI_NAME} upgrade-sandboxes`,
  };
  // #7279: a read-only check must never recover/select the gateway.
  const confirmation = checkOnly
    ? await captureNamedGatewaySandboxListReadOnly(context, selectedGatewayName)
    : await captureSandboxListWithGatewayPreflightOrExit(context, {
        gatewayName: selectedGatewayName,
      });
  const confirmedLiveNames = new Set(
    confirmation.sandboxes
      .filter((sandbox) => sandbox.readiness === "ready")
      .map((sandbox) => sandbox.name),
  );
  return absentCandidates.filter((sandbox) => !confirmedLiveNames.has(sandbox.name));
}

/**
 * Choose the gateway `upgrade-sandboxes --check` observes. A read-only check
 * must target where the registered sandboxes actually live, not the ambient
 * NEMOCLAW_GATEWAY_PORT default: onboarding under a non-default port records the
 * sandbox under e.g. `nemoclaw-18080`, and pinning to the default `nemoclaw`
 * both misreports it and (before #7279) started/selected the wrong gateway.
 * A single recorded gateway is the unambiguous target; with several distinct
 * ones (or none), keep the ambient default so multi-gateway behavior is
 * unchanged — the read-only query still avoids any mutation either way.
 */
function resolveCheckGatewayName(
  sandboxes: readonly registry.SandboxEntry[],
  fallbackGatewayName: string,
): string {
  const recorded = new Set<string>();
  for (const sandbox of sandboxes) {
    try {
      recorded.add(resolveSandboxGatewayName(sandbox));
    } catch {
      console.warn(
        `  Warning: sandbox ${JSON.stringify(sandbox.name)} has an invalid persisted gateway binding; excluding it from check-mode gateway resolution.`,
      );
    }
  }
  return recorded.size === 1 ? [...recorded][0] : fallbackGatewayName;
}

function printIncompatibleRegisteredSandboxNames(names: readonly string[]): void {
  console.error(
    `\n  ${YW}Registered sandbox names cannot be recreated by this NemoClaw version:${R}`,
  );
  for (const name of names) {
    console.error(`    ${diagnosticPreview(name)}`);
  }
  console.error(`\n  Registered sandbox names must use: ${NAME_ALLOWED_FORMAT}.`);
  console.error(
    `  For each listed sandbox, create a replacement with a valid name and transfer its state before rerunning \`${CLI_NAME} upgrade-sandboxes\`.`,
  );
}

export async function upgradeSandboxes(
  options: string[] | UpgradeSandboxesOptions = {},
): Promise<void> {
  const normalized = normalizeUpgradeSandboxesOptions(options);
  const checkOnly = normalized.check === true;
  const skipConfirm = shouldSkipUpgradeConfirmation(normalized);
  const sandboxes = registry
    .listSandboxes()
    .sandboxes.filter((sandbox) => registry.isPublishedSandboxRegistration(sandbox));
  const { recordTarget, recordUntargeted, recordCheckedTargets, verifyTarget, finish } =
    createUpgradeTelemetry(sandboxes, resolveSandboxGatewayName);

  if (sandboxes.length === 0) {
    console.log("  No sandboxes found in the registry.");
    setTelemetryOutcome(checkOnly ? "checked" : "no_change", "unchanged");
    return;
  }

  // OpenShell can no longer recreate legacy registry identities that fall
  // outside the canonical sandbox-name contract. Detect every such identity
  // before resolving or querying a gateway so check mode remains read-only and
  // the mutating path cannot cross the rebuild boundary with an invalid name.
  const incompatibleSandboxNames = sandboxes
    .map((sandbox) => sandbox.name)
    .filter((name) => !isValidName(name))
    .sort();
  if (incompatibleSandboxNames.length > 0) {
    printIncompatibleRegisteredSandboxNames(incompatibleSandboxNames);
    for (const name of incompatibleSandboxNames)
      recordTarget(name, checkOnly ? "checked" : "failed", "unavailable");
    setTelemetryOutcome(checkOnly ? "checked" : "failed", "unchanged");
    if (checkOnly) return;
    await finishTelemetryOperation(1);
    process.exit(1);
  }

  // Resolve the configured gateway once and pin every observation to it. The
  // initial list, the confirmation list, and persisted-binding eligibility must
  // share this source; OpenShell's mutable current selection may be a sibling
  // gateway where the same sandbox name has different state.
  const ambientGatewayName = resolveGatewayName(upgradeSandboxesDependencies.getGatewayPort());
  // #7279: `--check` is documented read-only. Target the gateway the registered
  // sandboxes actually record and query it without starting or selecting any
  // gateway; only the mutating auto path keeps the recovering preflight.
  const selectedGatewayName = checkOnly
    ? resolveCheckGatewayName(sandboxes, ambientGatewayName)
    : ambientGatewayName;
  const liveListContext = {
    action: "checking sandbox upgrade state",
    command: `${CLI_NAME} upgrade-sandboxes`,
  };
  const liveResult = checkOnly
    ? await captureNamedGatewaySandboxListReadOnly(liveListContext, selectedGatewayName)
    : await captureSandboxListWithGatewayPreflightOrExit(liveListContext, {
        gatewayName: selectedGatewayName,
      });
  const liveNames = new Set(
    liveResult.sandboxes
      .filter((sandbox) => sandbox.readiness === "ready")
      .map((sandbox) => sandbox.name),
  );
  // Sandboxes the selected gateway observes in a non-Ready phase. Absence from
  // the selected gateway and stale Ready/Running rows are handled by
  // isPreparedRecoveryCandidate, which recovers them only when they resolve to
  // the selected gateway.
  const nonReadyLiveNames = new Set(
    liveResult.sandboxes
      .filter((sandbox) => sandbox.phase !== null && sandbox.readiness !== "ready")
      .map((sandbox) => sandbox.name),
  );
  const observedStoppedNames = new Set(
    liveResult.sandboxes
      .filter((sandbox) => sandbox.phase === "Stopped")
      .map((sandbox) => sandbox.name),
  );

  // Classify sandboxes as stale, unknown, or current. Pass the running NemoClaw
  // build so a NemoClaw image/build change is detected even when the agent
  // version is unchanged (#5026).
  const currentNemoclawVersion = resolveCurrentNemoclawVersion();
  const externalImageSandboxes = sandboxes.filter(
    (sandbox) => sandbox.workload?.kind === "external-image",
  );
  const managedUpgradeSandboxes = sandboxes.filter(
    (sandbox) => sandbox.workload?.kind !== "external-image",
  );
  const versions = new Map<string, sandboxVersion.VersionCheckResult>();
  for (const sandbox of managedUpgradeSandboxes) {
    versions.set(sandbox.name, await checkAgentVersionForUpgrade(sandbox.name, liveNames));
  }
  const { stale, unknown } = classifyUpgradeableSandboxes(
    managedUpgradeSandboxes,
    liveNames,
    (name) => versions.get(name)!,
    { currentNemoclawVersion },
  );
  const staleNames = new Set(stale.map((sandbox) => sandbox.name));
  const unknownNames = new Set(unknown.map((sandbox) => sandbox.name));

  // Source boundary (#6114): a legacy OpenShell install can leave its already-
  // registered sandboxes in Provisioning/Error after the host upgrade, or the
  // replacement gateway can report a stale row as Ready even though its legacy
  // state is no longer inspectable. That state comes from the already-installed
  // legacy CLI/gateway and cannot be prevented at its source by this candidate.
  // install.sh exports this signal only after the current CLI completes a strict
  // backup, or after an operator asserts prepared upgrade state. Pre-fingerprint
  // OpenClaw/Hermes rows require a separate, exact-name confirmation that they
  // used a managed image; custom-image evidence still fails closed.
  // upgrade-sandboxes-recovery.test.ts and
  // install-preexisting-sandbox-recovery.test.ts guard the handoff. Remove this
  // bridge with onboard's matching consumer once prepared-backup installer recovery
  // is no longer supported.
  const recoverPreparedBackups = process.env.NEMOCLAW_RESTORE_LATEST_BACKUP_ON_RECREATE === "1";
  const confirmedLegacyManagedNames = recoverPreparedBackups
    ? confirmedLegacyManagedRecoveryNames()
    : new Set<string>();
  const registeredSandboxNames = new Set(sandboxes.map((sandbox) => sandbox.name));
  for (const name of confirmedLegacyManagedNames) {
    if (registeredSandboxNames.has(name)) continue;
    console.warn(
      `  Warning: confirmed legacy managed-image sandbox ${JSON.stringify(name)} is not registered; ignoring it.`,
    );
    confirmedLegacyManagedNames.delete(name);
  }
  let recoveryCandidates: registry.SandboxEntry[] = [];
  // Absent candidates the confirming second listing observed as Ready:
  // reconnected mid-run, so neither recovery candidates nor orphans.
  const becameReadyNames = new Set<string>();
  if (recoverPreparedBackups) {
    const recoveryRequiredNames = new Set(staleNames);
    // A legacy gateway can report Ready while the old agent is unreachable.
    // Missing provenance cannot establish image drift, so preserve the installer's
    // explicit recovery authorization when that legacy OpenClaw probe fails.
    for (const sandbox of managedUpgradeSandboxes) {
      if (
        liveNames.has(sandbox.name) &&
        versions.get(sandbox.name)?.unavailableReason === "probe-failed" &&
        confirmedLegacyManagedNames.has(sandbox.name) &&
        (sandbox.agent == null || sandbox.agent === "openclaw") &&
        !sandboxState.hasPositiveManagedImageEvidence(sandbox)
      ) {
        recoveryRequiredNames.add(sandbox.name);
      }
    }
    const recoveryLiveNames = new Set(
      [...recoveryRequiredNames].filter((name) => liveNames.has(name)),
    );
    const gatewayEligible = managedUpgradeSandboxes.filter((sandbox) =>
      isPreparedRecoveryCandidate(
        sandbox,
        liveNames,
        recoveryRequiredNames,
        observedStoppedNames,
        selectedGatewayName,
      ),
    );
    const recoveryLiveCandidates = gatewayEligible.filter((sandbox) =>
      recoveryLiveNames.has(sandbox.name),
    );
    const nonReadyCandidates = gatewayEligible.filter((sandbox) =>
      nonReadyLiveNames.has(sandbox.name),
    );
    const absentCandidates = gatewayEligible.filter(
      (sandbox) => !recoveryLiveNames.has(sandbox.name) && !nonReadyLiveNames.has(sandbox.name),
    );
    const confirmedAbsentCandidates = await confirmAbsentRecoveryCandidates(
      absentCandidates,
      selectedGatewayName,
      checkOnly,
    );
    const confirmedAbsentNames = new Set(confirmedAbsentCandidates.map((s) => s.name));
    for (const sandbox of absentCandidates) {
      if (!confirmedAbsentNames.has(sandbox.name)) becameReadyNames.add(sandbox.name);
    }
    recoveryCandidates = [
      ...recoveryLiveCandidates,
      ...nonReadyCandidates,
      ...confirmedAbsentCandidates,
    ];
  }
  // A failed post-rebuild stop can leave the replacement Ready while the
  // registry still records the requested stopped state. A failure after the
  // runtime stopped can also leave forward cleanup incomplete. In mutating
  // mode, repeat the idempotent stop for either observed phase. Check mode
  // reports only a live Ready mismatch and accepts an observed Stopped phase.
  const stoppedIntentReconciliations = sandboxes.filter(
    (sandbox) =>
      sandbox.stopped === true &&
      !staleNames.has(sandbox.name) &&
      !unknownNames.has(sandbox.name) &&
      (liveNames.has(sandbox.name) || (!checkOnly && observedStoppedNames.has(sandbox.name))),
  );
  const backupRecoveryAssessments = recoveryCandidates.map((sandbox) =>
    prepareBackupRecovery(
      sandbox,
      confirmedLegacyManagedNames.has(sandbox.name) &&
        (sandbox.agent == null || sandbox.agent === "openclaw" || sandbox.agent === "hermes"),
    ),
  );
  const preparedRecoveries = backupRecoveryAssessments.filter(isPreparedBackupRecovery);
  const rejectedRecoveries = backupRecoveryAssessments.filter(
    (candidate): candidate is RejectedBackupRecovery => !isPreparedBackupRecovery(candidate),
  );
  const assessedRecoveryNames = new Set(
    backupRecoveryAssessments.map((candidate) => candidate.sandbox.name),
  );

  // #6520: see domain/maintenance/orphan-detection.ts; recovered sandboxes
  // are excluded at print time.
  const unobservedOwnGatewaySandboxes = classifyOrphanedRegistrySandboxes(sandboxes, {
    observedNames: new Set([...liveNames, ...nonReadyLiveNames]),
    reconnectedNames: becameReadyNames,
    selectedGatewayName,
    resolveGatewayBinding: resolveSandboxGatewayName,
  });
  // An orphan's version is unknown because the sandbox is gone, not because a
  // probe is pending — listing it under "Unknown version" with start-and-rerun
  // guidance would contradict the orphan block's remediation. Stale orphans
  // stay in the stale list: their version drift is real information.
  const orphanNames = new Set(unobservedOwnGatewaySandboxes.map((sandbox) => sandbox.name));
  const unknownWithoutOrphans = unknown.filter((sandbox) => !orphanNames.has(sandbox.name));
  printPinnedExternalImageSandboxes(externalImageSandboxes);
  const reconciliationNames = new Set(stoppedIntentReconciliations.map((sandbox) => sandbox.name));
  recordUntargeted(
    [staleNames, unknownNames, orphanNames, assessedRecoveryNames, reconciliationNames],
    checkOnly,
  );

  if (
    stale.length === 0 &&
    unknownWithoutOrphans.length === 0 &&
    preparedRecoveries.length === 0 &&
    rejectedRecoveries.length === 0 &&
    stoppedIntentReconciliations.length === 0
  ) {
    if (unobservedOwnGatewaySandboxes.length > 0) {
      printOrphanedRegistrySandboxes(unobservedOwnGatewaySandboxes);
      // #10211: `--check` is read-only, so scripts gate on the exit code
      // rather than parsing output. An orphan is actionable — it needs
      // `upgrade-sandboxes` to reconcile — so it must not report the same
      // exit code as a clean run.
      for (const sandbox of unobservedOwnGatewaySandboxes)
        recordTarget(sandbox.name, checkOnly ? "checked" : "skipped", "unavailable");
      setTelemetryOutcome(checkOnly ? "checked" : "skipped", "unchanged");
      if (checkOnly) {
        await finishTelemetryOperation(1);
        process.exit(1);
      }
      return;
    }
    console.log(
      externalImageSandboxes.length > 0
        ? "  No automatically managed sandboxes require an upgrade."
        : "  All sandboxes are up to date.",
    );
    if (checkOnly)
      for (const sandbox of sandboxes) recordTarget(sandbox.name, "checked", "unchanged");
    setTelemetryOutcome(checkOnly ? "checked" : "no_change", "unchanged");
    return;
  }

  if (stale.length > 0) {
    console.log(`\n  ${B}Stale sandboxes:${R}`);
    for (const s of stale) {
      const status = s.running ? `${G}running${R}` : `${D}stopped${R}`;
      console.log(`    ${s.name}  ${describeStaleUpgrade(s)}  (${status})`);
    }
  }
  if (unknownWithoutOrphans.length > 0) {
    console.log(`\n  ${YW}Unknown version:${R}`);
    for (const s of unknownWithoutOrphans) {
      const status = s.running ? `${G}running${R}` : `${D}stopped${R}`;
      console.log(`    ${s.name}  v? → v${s.expected}  (${status})`);
    }
  }
  if (preparedRecoveries.length > 0) {
    console.log(`\n  ${B}Prepared backup recovery:${R}`);
    for (const recovery of preparedRecoveries) {
      console.log(
        `    ${recovery.sandbox.name}  ${D}${recovery.manifest.timestamp}${R}  (pre-upgrade backup)`,
      );
      console.log(
        `    ${YW}⚠ Recovery restores the complete native home/workspace archive rooted at ${JSON.stringify(recovery.manifest.nativeState!.root)}. OpenShell-owned credential stores and host-only secrets outside that root are not part of this backup.${R}`,
      );
    }
  }
  if (rejectedRecoveries.length > 0) {
    console.log(`\n  ${YW}Backup recovery blocked:${R}`);
    for (const recovery of rejectedRecoveries) {
      console.error(`    ${recovery.sandbox.name}  ${recovery.reason}`);
    }
  }
  if (stoppedIntentReconciliations.length > 0) {
    console.log(`\n  ${B}Stopped-state reconciliation:${R}`);
    for (const sandbox of stoppedIntentReconciliations) {
      const phase = liveNames.has(sandbox.name) ? "Ready" : "Stopped";
      console.log(`    ${sandbox.name}  ${D}${phase} with retained stopped intent${R}`);
    }
  }
  console.log("");

  if (checkOnly) {
    if (stale.length > 0) console.log(`  ${stale.length} sandbox(es) need upgrading.`);
    if (unknownWithoutOrphans.length > 0) {
      console.log(
        `  ${unknownWithoutOrphans.length} sandbox(es) could not be version-checked; start them and rerun, or rebuild manually.`,
      );
    }
    if (preparedRecoveries.length > 0) {
      console.log(
        `  ${preparedRecoveries.length} sandbox(es) have a validated pre-upgrade backup.`,
      );
    }
    if (rejectedRecoveries.length > 0) {
      console.log(`  ${rejectedRecoveries.length} sandbox(es) cannot be recovered automatically.`);
    }
    if (stoppedIntentReconciliations.length > 0) {
      console.log(
        `  ${stoppedIntentReconciliations.length} sandbox(es) need stopped-state reconciliation.`,
      );
    }
    // Check mode must agree with auto mode on the orphan diagnosis (#6520).
    printOrphanedRegistrySandboxes(unobservedOwnGatewaySandboxes);
    console.log(`  Run \`${CLI_NAME} upgrade-sandboxes\` to rebuild or reconcile them.`);
    // #10211: reached only when stale, unknown, a prepared recovery, or a
    // rejected recovery was found — never the "all up to date" case above.
    // `--check` is read-only, so scripts gate on the exit code.
    recordCheckedTargets(orphanNames);
    setTelemetryOutcome("checked", "unchanged");
    await finishTelemetryOperation(1);
    process.exit(1);
  }

  const { rebuildable, stopped } = splitRebuildableSandboxes(stale);
  const ordinaryRebuildable = rebuildable.filter(
    (sandbox) => !assessedRecoveryNames.has(sandbox.name),
  );
  const notObservedReadyOrNonReady = stopped.filter(
    (sandbox) => !assessedRecoveryNames.has(sandbox.name),
  );
  const unattemptedNames = new Set([
    ...notObservedReadyOrNonReady.map((sandbox) => sandbox.name),
    ...unknown
      .filter((sandbox) => !assessedRecoveryNames.has(sandbox.name))
      .map((sandbox) => sandbox.name),
    ...unobservedOwnGatewaySandboxes
      .filter((sandbox) => !assessedRecoveryNames.has(sandbox.name))
      .map((sandbox) => sandbox.name),
  ]);
  for (const name of unattemptedNames) recordTarget(name, "skipped", "unavailable");
  if (notObservedReadyOrNonReady.length > 0) {
    console.log(
      `  ${D}Skipping ${notObservedReadyOrNonReady.length} sandbox(es) not observed on the selected gateway — verify their recorded gateway or start them first.${R}`,
    );
  }
  if (
    ordinaryRebuildable.length === 0 &&
    preparedRecoveries.length === 0 &&
    rejectedRecoveries.length === 0 &&
    stoppedIntentReconciliations.length === 0
  ) {
    printOrphanedRegistrySandboxes(unobservedOwnGatewaySandboxes);
    console.log("  No running stale sandboxes to rebuild.");
    setTelemetryOutcome("skipped", "unchanged");
    return;
  }

  let rebuilt = 0;
  let stoppedReconciled = 0;
  let failed = rejectedRecoveries.length;
  let skipped = unattemptedNames.size;
  let unverified = 0;
  for (const recovery of rejectedRecoveries)
    recordTarget(recovery.sandbox.name, "failed", "unavailable");
  const recoveredNames = new Set<string>();
  const work = [
    ...ordinaryRebuildable.map((sandbox) => ({ sandbox, manifest: null })),
    ...preparedRecoveries.map((recovery) => ({
      sandbox: recovery.sandbox,
      manifest: recovery.manifest,
      ...(recovery.allowLegacyManagedImageRecovery
        ? { allowLegacyManagedImageRecovery: true as const }
        : {}),
    })),
  ];
  for (const item of work) {
    const { sandbox, manifest } = item;
    if (!skipConfirm) {
      const verb = manifest ? "Recover" : "Rebuild";
      const answer = await askPrompt(`  ${verb} '${sandbox.name}'? [y/N]: `);
      if (answer.trim().toLowerCase() !== "y" && answer.trim().toLowerCase() !== "yes") {
        console.log(`  Skipped '${sandbox.name}'.`);
        skipped++;
        recordTarget(sandbox.name, "skipped", "unchanged");
        continue;
      }
    }
    try {
      enforceRemovedImmutabilityMigrationBoundary(sandbox.name, { allowStateRecord: true });
      await upgradeSandboxesDependencies.rebuildSandbox(sandbox.name, ["--yes"], {
        throwOnError: true,
        recoveryManifest: manifest ?? undefined,
        ...("allowLegacyManagedImageRecovery" in item
          ? { allowLegacyManagedImageRecovery: true }
          : {}),
      });
      if (manifest && sandbox.stopped === true) {
        if (!registry.recordSandboxStopIntent(sandbox.name, true, registry.updateSandbox)) {
          throw new Error(
            `the rebuilt sandbox's pre-upgrade stopped-state intent could not be retained`,
          );
        }
        const stoppedResult = await upgradeSandboxesDependencies.stopSandbox(sandbox.name);
        if (stoppedResult.exitCode !== 0) {
          throw new Error(
            stoppedResult.message ??
              `the rebuilt sandbox could not be returned to its pre-upgrade stopped state`,
          );
        }
      }
      rebuilt++;
      recoveredNames.add(sandbox.name);
      unverified += Number(!verifyTarget(sandbox.name));
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const verb = manifest ? "recover" : "rebuild";
      console.error(`  ${YW}⚠${R} Failed to ${verb} '${sandbox.name}': ${errorMessage}`);
      failed++;
      recordTarget(sandbox.name, "failed", "unavailable");
    }
  }
  for (const sandbox of stoppedIntentReconciliations) {
    if (!skipConfirm) {
      const answer = await askPrompt(`  Return '${sandbox.name}' to its stopped state? [y/N]: `);
      if (answer.trim().toLowerCase() !== "y" && answer.trim().toLowerCase() !== "yes") {
        console.log(`  Skipped '${sandbox.name}'.`);
        skipped++;
        recordTarget(sandbox.name, "skipped", "unchanged");
        continue;
      }
    }
    try {
      const stoppedResult = await upgradeSandboxesDependencies.stopSandbox(sandbox.name);
      if (stoppedResult.exitCode !== 0) {
        throw new Error(
          stoppedResult.message ??
            `the sandbox could not be reconciled with its retained stopped-state intent`,
        );
      }
      stoppedReconciled++;
      recordTarget(sandbox.name, "completed", "applied");
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.error(
        `  ${YW}⚠${R} Failed to reconcile stopped state for '${sandbox.name}': ${errorMessage}`,
      );
      failed++;
      recordTarget(sandbox.name, "failed", "partial");
    }
  }

  console.log("");
  printOrphanedRegistrySandboxes(
    unobservedOwnGatewaySandboxes.filter((sandbox) => !recoveredNames.has(sandbox.name)),
  );
  if (rebuilt > 0) console.log(`  ${G}✓${R} ${rebuilt} sandbox(es) rebuilt.`);
  if (stoppedReconciled > 0) {
    console.log(`  ${G}✓${R} ${stoppedReconciled} sandbox(es) reconciled to stopped state.`);
  }
  if (failed > 0) console.log(`  ${YW}⚠${R} ${failed} sandbox(es) failed — see errors above.`);
  finish(failed, unverified, skipped, rebuilt + stoppedReconciled);
  if (failed > 0) {
    await finishTelemetryOperation(1);
    process.exit(1);
  }
}
