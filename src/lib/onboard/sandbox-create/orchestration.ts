// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  attachRegisteredInferenceProvider,
  detachRegisteredInferenceProvider,
  registeredInferenceProviderRevision,
} from "./provider-publication";

import { isDeepStrictEqual } from "node:util";
import fs from "node:fs";

import { createHermesCredentialEnvReconciliationRuntime } from "../../actions/sandbox/runtime/hermes-lifecycle";
import type { SandboxCreateOrchestrationRuntime } from "../../onboard";
import { HERMES_PORTABLE_OPENSHELL_VERSION } from "../../adapters/openshell/resolve-shared";
import {
  createCliOpenShellSandboxLifecycleFromRunner,
  createCliOpenShellSandboxObserverFromRunner,
} from "../../adapters/openshell/sandbox-lifecycle-cli";
import type { PlannedOpenShellSandboxCreateRequest } from "../sandbox-create-plan-materialization";
import {
  NEMOCLAW_CREATE_ATTEMPT_LABEL,
  resolveCreatedOpenShellSandboxId,
} from "../../adapters/openshell/sandbox-identity";
import type { AgentDefinition } from "../../agent/defs";
import type { WebSearchConfig } from "../../inference/web-search";
import {
  getMessagingPolicyKeysByChannel,
  listMessagingPolicyPresetMetadata,
} from "../../messaging/channels/metadata";
import { loadMessagingChannelPolicyPreset } from "../../messaging/channels/policy";
import { normalizeWechatIlinkBaseUrl } from "../../messaging/channels/wechat/ilink-base-url";
import type { SandboxMessagingPlan } from "../../messaging/manifest";
import type { MessagingChannelConfig } from "../../messaging-channel-config";
import {
  isDcodeAgent,
  OBSERVABILITY_OTLP_LOCAL_POLICY_PRESET,
} from "../observability-policy-presets";
import { RESTRICTED_TIER_NAME } from "../policy-tier-suppression";
import type { BackupResult } from "../../state/sandbox";
import type { RetainedSandboxRecoveryContext, Session } from "../../state/onboard-session";
import type { SandboxEntry } from "../../state/registry";
import type {
  PendingSandboxCreateIdentity,
  QualifiedPendingSandboxCreateReservation,
} from "../../state/registry";
import type { HermesAuthMethod } from "../hermes-auth";
import type { ToolDisclosure } from "../../tool-disclosure";
import {
  getMessagingChannelConfigFromPlan,
  getStoredMessagingChannelConfig,
} from "../messaging-config";
import type { PreparedSandboxBuildContext } from "../build-context-stage";
import type { DcodeSelectionDriftReader } from "../dcode-selection-drift";
import {
  assertProviderlessInterceptorEnvironment,
  enforceRemovedImmutabilityMigrationBoundary,
} from "../entry-options";
import { removeManagedAgentStateVolumes } from "../managed-workload/agent-state-volumes";
import {
  createOnboardRecreateGatewayAuthorityRevalidator,
  shouldReconcileRestoredSelection,
  type OwnedSandboxRecreateRuntime,
} from "../onboard-recreate-journal";
import { managedImageRuntimeIdentity } from "../managed-image/agents";
import type {
  completeProviderManagedStartup,
  ProviderManagedStartupTransaction,
} from "../managed-startup/provider-root-apply";
import {
  managedStartupStateRoots,
  type ManagedStartupStateRoot,
} from "../managed-startup/state-roots";
import type { SandboxGpuConfig } from "../sandbox-gpu-mode";
import { cliName } from "../branding";
import type {
  CreatedSandboxLifecycle,
  CreatedSandboxLifecycleRegistration,
} from "../sandbox-recreate-transaction";
import type { PortableOnboardRuntimeContext } from "../session-bootstrap";
import type {
  InferenceRouteReservationAuthority,
  SandboxCreateIntent,
  VerifiedSandboxCreateEffectsContext,
  VerifiedSandboxCreateBoundary,
} from "../types";
import * as sandboxCreatePlanMaterialization from "../sandbox-create-plan-materialization";
import {
  captureNativeDockerRecoveryAuthority,
  resolvePendingCreateCleanupAuthority,
  pendingSandboxCreateIdentityForBoundary,
  resolveLegacyCompatibilityFinalHandoffRuntime,
  sandboxCreateBoundaryFromPendingIdentity,
  assertOnboardSnapshotRestoreRetry,
  OnboardSnapshotRestoreIncompleteError,
  prepareOnboardSnapshotRestore,
  qualifyOnboardRestoreSnapshot,
} from "./identity-boundary";
import {
  prepareSandboxCreateProviderAdapter,
  publishAttachedProvidersBeforeDockerSandboxCreation,
  usesNativeNvidiaProvider,
  usesNativeHostedProvider,
  requiresNativeHostedBasePolicy,
  validateAttachedNativeProfileBeforeSandboxCreation,
  validateAttachedOwnedProfilesBeforeSandboxCreation,
  validateAttachedHermesToolGatewayProfileBeforeSandboxCreation,
  verifyNativeHostedAttachmentAfterCreate,
  validateAttachedMessagingProvidersBeforeSandboxCreation,
  verifyNativeLocalAttachmentAfterCreate,
  verifyNativeNvidiaAttachmentAfterCreate,
  validateAttachedSwitchyardProvidersBeforeSandboxCreation,
  verifySwitchyardAttachmentAfterCreate,
  runWithVerifiedSwitchyardAttachments,
} from "./provider-publication";
import {
  materializeRebuildPolicyHandoff,
  parseRebuildPolicyProviderNames,
  readValidatedRebuildPolicySource,
} from "./rebuild-policy-handoff";

function recordedOpenShellGatewayStateDir(
  resolveStateDir: () => string,
  checkpoint: PendingSandboxCreateIdentity | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const configured = env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR?.trim() ? resolveStateDir() : null;
  const recorded = checkpoint?.openshellGatewayStateDir;
  if (recorded && configured && recorded !== configured) {
    throw new Error("Custom OpenShell gateway state directory changed since sandbox creation.");
  }
  // Legacy checkpoints cannot prove which custom directory was used at creation.
  return checkpoint ? (recorded ?? null) : configured;
}

function cancelRecoveryIdentity(
  liveExists: boolean,
  requireVerifiedCreateBoundary: () => VerifiedSandboxCreateBoundary,
): { readonly lifecycleLiveIdentityFingerprint?: string } {
  if (liveExists) return {};
  return {
    lifecycleLiveIdentityFingerprint:
      requireVerifiedCreateBoundary().lifecycleLiveIdentityFingerprint,
  };
}

/** Persist the disclosure adopted from a compatible external image before create can resume. */
export function persistExternalImageToolDisclosure(
  toolDisclosure: ToolDisclosure,
  updateSession: (mutator: (session: Session) => Session | void) => Session,
): ToolDisclosure {
  updateSession((session) => {
    session.toolDisclosure = toolDisclosure;
    return session;
  });
  return toolDisclosure;
}

export async function confirmExternalImageSelection(input: {
  readonly sandboxName: string;
  readonly requestedReference: string | null;
  readonly existingState: string;
  readonly existingWorkload: SandboxEntry["workload"];
  readonly recreate: boolean;
  readonly nonInteractive: boolean;
  readonly matches: (reference: string, receipt: SandboxEntry["workload"]) => boolean;
  readonly prompt: (
    message: string,
    detail: string | null,
    defaultValue: boolean,
  ) => Promise<boolean>;
  readonly error: (message: string) => void;
  readonly exitProcess: (code: number) => never;
}): Promise<boolean> {
  const reference = input.requestedReference;
  const drift = reference !== null && !input.matches(reference, input.existingWorkload);
  if (!drift || input.existingState !== "ready" || input.recreate) return drift;

  const recordedReference =
    input.existingWorkload?.kind === "external-image"
      ? input.existingWorkload.reference
      : "a different workload source";
  input.error(
    `  Sandbox '${input.sandboxName}' uses ${recordedReference}, not the requested external image ${reference}.`,
  );
  if (input.nonInteractive) {
    input.error(
      "  Aborting: pass --recreate-sandbox (or set NEMOCLAW_RECREATE_SANDBOX=1) to replace it.",
    );
    input.exitProcess(1);
  }
  if (
    !(await input.prompt(
      `  Delete and recreate '${input.sandboxName}' with the requested external image?`,
      null,
      false,
    ))
  ) {
    input.error("  Aborted. Existing sandbox left unchanged.");
    input.exitProcess(1);
  }
  return drift;
}

/** Finalize provider arguments from the exact policy that creation consumes. */
type ManagedBootstrapRuntimePatch = Readonly<{
  allowsNotReadyLifecycleRevalidation?(): boolean;
}>;

export function bindRebuildPolicyProvidersToCreateRequest(
  request: PlannedOpenShellSandboxCreateRequest,
  policy: Pick<import("../initial-policy").InitialSandboxPolicy, "credentialBindingProviders">,
): PlannedOpenShellSandboxCreateRequest {
  const providers = new Set(request.providers ?? []);
  for (const provider of policy.credentialBindingProviders ?? []) providers.add(provider);
  return Object.freeze({
    ...request,
    ...(providers.size > 0 ? { providers: Object.freeze([...providers]) } : {}),
  });
}

function selectRebuildCreateRequestPlan(input: {
  readonly request: PlannedOpenShellSandboxCreateRequest | null;
  readonly rebuildPolicySourcePath: string | null | undefined;
  readonly policy: import("../initial-policy").InitialSandboxPolicy;
}): PlannedOpenShellSandboxCreateRequest | null {
  if (!input.request || !input.rebuildPolicySourcePath) return input.request;
  return bindRebuildPolicyProvidersToCreateRequest(
    Object.freeze({ ...input.request, policyPath: input.policy.policyPath }),
    input.policy,
  );
}

/** Bind runtime fields to the semantic ordinary create request handed to the create flow. */
export function finalizeOrdinaryCreateRequest(input: {
  readonly plan: PlannedOpenShellSandboxCreateRequest | null;
  readonly gatewayName: string;
  readonly startupCommand: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly workingDirectory?: string;
  readonly compatibilityPolicyPath: string | null;
  readonly compatibility: boolean;
  readonly rebuildPolicySourcePath: string | null | undefined;
}) {
  if (!input.plan) {
    throw new Error("Ordinary sandbox creation is missing its typed create request.");
  }
  return sandboxCreatePlanMaterialization.finalizeOpenShellSandboxCreateRequest({
    plan: input.plan,
    gatewayName: input.gatewayName,
    startupCommand: input.startupCommand,
    environment: input.environment,
    ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
    ...(input.compatibility
      ? {
          compatibilityPolicyPath: input.rebuildPolicySourcePath
            ? (input.plan.policyPath ?? null)
            : input.compatibilityPolicyPath,
        }
      : {}),
  });
}

/**
 * Keep a recreated managed OpenClaw replacement held in backup quiesce until
 * its authoritative post-create consumer promotes and releases the gate:
 * - rebuildPolicySourcePath: set only by rebuild-recreate-phase.ts (which
 *   clears NEMOCLAW_RESTORE_LATEST_BACKUP_ON_RECREATE so restoreBackupPath is
 *   null inside inner onboard); outer rebuild-pipeline.ts unconditionally runs
 *   runRebuildRestorePhase and runRebuildPostRestorePhase for OpenClaw even
 *   when backupManifest is null.
 * - restoreBackupPath: standalone onboard recreate/restore; finalizeCreatedSandbox
 *   enters backup quiesce, restores state, and runs post-restore Doctor.
 */
export function shouldHoldOpenClawInBackupQuiesceBeforeRelease(input: {
  readonly agent: string;
  readonly rebuildPolicySourcePath?: string | null;
  readonly restoreBackupPath?: string | null;
}): boolean {
  return (
    input.agent === "openclaw" &&
    (Boolean(input.rebuildPolicySourcePath) || Boolean(input.restoreBackupPath))
  );
}

/** Execute the verified managed-startup completion handoff with OpenClaw quiesce wiring. */
export function completeManagedStartupForVerifiedCreate(
  input: {
    readonly runtimeProvider: Parameters<
      typeof completeProviderManagedStartup
    >[0]["runtimeProvider"];
    readonly sandboxName: string;
    readonly sandboxId: string;
    readonly bootstrapIdentity: string;
    readonly request: Parameters<typeof completeProviderManagedStartup>[0]["request"];
    readonly rebuildPolicySourcePath?: string | null;
    readonly restoreBackupPath?: string | null;
    readonly expectedContainerId?: string | null;
  },
  callbacks: Parameters<typeof completeProviderManagedStartup>[1],
  runtime: {
    readonly completeProviderManagedStartup: typeof completeProviderManagedStartup;
  } & NonNullable<Parameters<typeof completeProviderManagedStartup>[2]>,
): ProviderManagedStartupTransaction | null {
  return runtime.completeProviderManagedStartup(
    {
      runtimeProvider: input.runtimeProvider,
      sandboxName: input.sandboxName,
      sandboxId: input.sandboxId,
      bootstrapIdentity: input.bootstrapIdentity,
      request: input.request,
      ...(shouldHoldOpenClawInBackupQuiesceBeforeRelease({
        agent: input.request.agent,
        rebuildPolicySourcePath: input.rebuildPolicySourcePath,
        restoreBackupPath: input.restoreBackupPath,
      })
        ? { holdOpenClawInBackupQuiesce: true as const }
        : {}),
      ...(input.expectedContainerId ? { expectedContainerId: input.expectedContainerId } : {}),
    },
    callbacks,
    runtime,
  );
}

export function beginRecreateDeleteAfterPolicyPreflight<T>(input: {
  readonly capturePolicySource: () => unknown;
  readonly beginDelete: () => T;
}): T {
  input.capturePolicySource();
  return input.beginDelete();
}

export function resolveRebuildPolicyProviderAuthority(input: {
  readonly createProviders?: readonly string[];
  readonly messagingPlan:
    | Pick<SandboxMessagingPlan, "credentialBindings" | "disabledChannels">
    | null
    | undefined;
  readonly policyDocument?: string | null;
  readonly policyProviders?: readonly string[];
}): string[] {
  const providers = new Set(input.createProviders ?? []);
  for (const provider of input.createProviders ?? []) providers.add(provider);
  const disabledChannels = new Set(input.messagingPlan?.disabledChannels ?? []);
  for (const binding of input.messagingPlan?.credentialBindings ?? []) {
    if (disabledChannels.has(binding.channelId)) continue;
    providers.add(binding.providerName);
  }
  for (const provider of input.policyProviders ??
    (input.policyDocument ? parseRebuildPolicyProviderNames(input.policyDocument) : []))
    providers.add(provider);
  return [...providers];
}

function asMessagingAgentId(
  agent: string | null | undefined,
): SandboxMessagingPlan["agent"] | null {
  return agent === "openclaw" || agent === "hermes" ? agent : null;
}

export function resolveRebuildMessagingPolicyDeltas(
  plan:
    | Pick<SandboxMessagingPlan, "agent" | "disabledChannels" | "networkPolicy">
    | null
    | undefined,
  fallback?: {
    readonly agent?: SandboxMessagingPlan["agent"] | null;
    readonly messagingConfig?: MessagingChannelConfig | null;
  },
): {
  readonly requiredNetworkPolicyKeys: readonly string[];
  readonly requiredNetworkPolicyPresetNames: readonly string[];
  readonly removedNetworkPolicyKeys: readonly string[];
} {
  if (!plan) {
    const wechatIlinkOrigin = normalizeWechatIlinkBaseUrl(
      fallback?.messagingConfig?.WECHAT_BASE_URL,
    );
    if (!wechatIlinkOrigin) {
      return {
        requiredNetworkPolicyKeys: [],
        requiredNetworkPolicyPresetNames: [],
        removedNetworkPolicyKeys: [],
      };
    }
    const fallbackAgent = fallback?.agent;
    const wechatPolicy = fallbackAgent
      ? listMessagingPolicyPresetMetadata({ agent: fallbackAgent }).find(
          ({ channelId }) => channelId === "wechat",
        )
      : undefined;
    if (!fallbackAgent || !wechatPolicy) {
      throw new Error(
        "Cannot prepare a legacy WeChat rebuild policy without manifest metadata for the effective agent.",
      );
    }
    return {
      requiredNetworkPolicyKeys:
        wechatPolicy.agentPolicyKeys[fallbackAgent] ?? wechatPolicy.policyKeys,
      requiredNetworkPolicyPresetNames: [wechatPolicy.presetName],
      removedNetworkPolicyKeys: [],
    };
  }
  const disabledChannels = new Set(plan.disabledChannels);
  const policyKeysByChannel = getMessagingPolicyKeysByChannel({
    agent: plan.agent,
  });
  return {
    requiredNetworkPolicyKeys: [
      ...new Set(
        plan.networkPolicy.entries
          .filter((entry) => !disabledChannels.has(entry.channelId))
          .flatMap((entry) => entry.policyKeys),
      ),
    ],
    requiredNetworkPolicyPresetNames: [
      ...new Set(
        plan.networkPolicy.entries
          .filter((entry) => !disabledChannels.has(entry.channelId))
          .map((entry) => entry.presetName),
      ),
    ],
    removedNetworkPolicyKeys: [
      ...new Set(
        plan.disabledChannels.flatMap((channelId) => policyKeysByChannel[channelId] ?? []),
      ),
    ],
  };
}

export function resolveRebuildObservabilityPolicyDelta(input: {
  readonly agent: string | null | undefined;
  readonly enabled: boolean | null | undefined;
  readonly explicitlyRequested: boolean | null | undefined;
  readonly tierName: string | null | undefined;
}): {
  readonly requiredNetworkPolicyKeys: readonly string[];
  readonly removedNetworkPolicyKeys: readonly string[];
} {
  if (!isDcodeAgent(input.agent) || input.explicitlyRequested !== true) {
    return { requiredNetworkPolicyKeys: [], removedNetworkPolicyKeys: [] };
  }
  const required = input.enabled === true && input.tierName !== RESTRICTED_TIER_NAME;
  return required
    ? {
        requiredNetworkPolicyKeys: [OBSERVABILITY_OTLP_LOCAL_POLICY_PRESET],
        removedNetworkPolicyKeys: [],
      }
    : {
        requiredNetworkPolicyKeys: [],
        removedNetworkPolicyKeys: [OBSERVABILITY_OTLP_LOCAL_POLICY_PRESET],
      };
}

/** Preserve OpenShell's live policy plus bounded requirements for this explicit create. */
export function selectRebuildCreatePolicy(
  policySourcePath: string,
  generatedPolicy: import("../initial-policy").InitialSandboxPolicy,
  requiredNetworkPolicyKeys: readonly string[],
  removedNetworkPolicyKeys: readonly string[],
  requiredNetworkPolicyPresetNames: readonly string[],
  agentName: string | null | undefined,
  messagingConfig: MessagingChannelConfig | null | undefined,
  sandboxName: string,
  authorizedCredentialBindingProviders: readonly string[],
  policySource?: string,
  inferenceProvider: string | null = null,
  nativeHostedProviderAttachment?: SandboxEntry["nativeHostedProviderAttachment"],
): import("../initial-policy").InitialSandboxPolicy {
  const requiredNetworkPolicySources = requiredNetworkPolicyPresetNames.map((presetName) => {
    const source = loadMessagingChannelPolicyPreset(presetName, {
      agent: agentName,
      sandboxName,
      messagingConfig,
    });
    if (!source) {
      throw new Error(
        `Cannot prepare rebuild policy handoff: required messaging policy preset '${presetName}' is unavailable.`,
      );
    }
    return source;
  });
  return materializeRebuildPolicyHandoff({
    sandboxName,
    agentName,
    livePolicyPath: policySourcePath,
    ...(policySource === undefined ? {} : { livePolicySource: policySource }),
    replacementPolicy: generatedPolicy,
    inferenceProvider,
    nativeHostedProviderAttachment,
    requiredNetworkPolicyKeys: [
      ...requiredNetworkPolicyKeys,
      ...(usesNativeNvidiaProvider(inferenceProvider) ? ["native_nvidia_inference"] : []),
      ...(requiresNativeHostedBasePolicy(
        inferenceProvider,
        nativeHostedProviderAttachment,
        agentName,
      )
        ? ["native_hosted_inference"]
        : []),
    ],
    removedNetworkPolicyKeys: [
      ...removedNetworkPolicyKeys,
      ...(inferenceProvider !== null && !usesNativeNvidiaProvider(inferenceProvider)
        ? ["native_nvidia_inference"]
        : []),
      ...(inferenceProvider !== null && !usesNativeHostedProvider(inferenceProvider)
        ? ["native_hosted_inference"]
        : []),
    ],
    requiredNetworkPolicySources,
    authorizedCredentialBindingProviders,
  });
}

export function createOnboardCreatedSandboxRegistrationWithManagedLifecycle(input: {
  readonly sandboxName: string;
  readonly allowManagedBootstrapNotReady: () => boolean;
  readonly allowNotReadyWithMatchingIdentity?: () => boolean;
  readonly sandboxGpuEnabled: boolean;
  readonly createdLifecycle: CreatedSandboxLifecycle;
  readonly getRecordedRegistration: () => CreatedSandboxLifecycleRegistration;
  readonly createRegistration: SandboxCreateOrchestrationRuntime["createOnboardCreatedSandboxRegistration"];
  readonly registration: Omit<
    Parameters<SandboxCreateOrchestrationRuntime["createOnboardCreatedSandboxRegistration"]>[0],
    "createdLifecycle"
  >;
}) {
  const allowNotReadyWithMatchingIdentity = () =>
    input.allowManagedBootstrapNotReady() || input.allowNotReadyWithMatchingIdentity?.() === true;
  const capture = (fields: Pick<SandboxEntry, "lifecycleGeneration">) => {
    if (input.sandboxGpuEnabled || !allowNotReadyWithMatchingIdentity()) {
      return input.createdLifecycle.capture(fields);
    }
    const { lifecycleGeneration } = fields;
    const recordedRegistration = input.getRecordedRegistration();
    if (lifecycleGeneration !== recordedRegistration.lifecycleGeneration) {
      throw new Error(
        `Cannot register sandbox '${input.sandboxName}': lifecycle setup did not preserve its generation.`,
      );
    }
    return recordedRegistration;
  };
  const createdLifecycle = {
    ...input.createdLifecycle,
    capture,
    revalidate: (registration: CreatedSandboxLifecycleRegistration) =>
      input.createdLifecycle.revalidate(registration, {
        allowNotReadyWithMatchingIdentity: allowNotReadyWithMatchingIdentity(),
      }),
  };
  return input.createRegistration({ ...input.registration, createdLifecycle });
}

/** Persist final-handoff authority before registry publication can observe it. */
export function persistExactFinalHandoffAcknowledgement(input: {
  readonly runtimePatch: ManagedBootstrapRuntimePatch | null;
  readonly checkpoint: PendingSandboxCreateIdentity;
  readonly persist: (
    acknowledged: PendingSandboxCreateIdentity,
    expected: PendingSandboxCreateIdentity,
  ) => void;
}): PendingSandboxCreateIdentity {
  if (
    input.checkpoint.exactFinalHandoffAcknowledged === true ||
    input.runtimePatch?.allowsNotReadyLifecycleRevalidation?.() !== true
  ) {
    return input.checkpoint;
  }
  return persistAcknowledgedFinalHandoff(input.checkpoint, input.persist);
}

function persistAcknowledgedFinalHandoff(
  checkpoint: PendingSandboxCreateIdentity,
  persist: (
    acknowledged: PendingSandboxCreateIdentity,
    expected: PendingSandboxCreateIdentity,
  ) => void,
): PendingSandboxCreateIdentity {
  const acknowledged: PendingSandboxCreateIdentity = {
    ...checkpoint,
    exactFinalHandoffCommitStarted: true,
    exactFinalHandoffAcknowledged: true,
  };
  persist(acknowledged, checkpoint);
  return acknowledged;
}

export function persistRecoveredFinalHandoffAcknowledgement(input: {
  readonly checkpoint: PendingSandboxCreateIdentity;
  readonly persist: (
    acknowledged: PendingSandboxCreateIdentity,
    expected: PendingSandboxCreateIdentity,
  ) => void;
}): PendingSandboxCreateIdentity {
  if (input.checkpoint.exactFinalHandoffAcknowledged === true) return input.checkpoint;
  if (input.checkpoint.exactFinalHandoffCommitStarted !== true) {
    throw new Error("Cannot acknowledge a final handoff before its durable commit fence.");
  }
  return persistAcknowledgedFinalHandoff(input.checkpoint, input.persist);
}

/** Persist the replacement commit fence before the handoff becomes irreversible. */
export function persistExactFinalHandoffCommitStarted(input: {
  readonly checkpoint: PendingSandboxCreateIdentity;
  readonly replacementRuntimeId: string | null;
  readonly persist: (
    started: PendingSandboxCreateIdentity,
    expected: PendingSandboxCreateIdentity,
  ) => void;
}): PendingSandboxCreateIdentity {
  if (input.replacementRuntimeId !== null && !/^[a-f0-9]{64}$/u.test(input.replacementRuntimeId)) {
    throw new Error("Cannot persist a final handoff with an invalid replacement runtime ID.");
  }
  if (input.checkpoint.route === "compatibility" && input.replacementRuntimeId === null) {
    throw new Error(
      "Cannot begin a compatibility final handoff without an exact replacement runtime ID.",
    );
  }
  if (input.checkpoint.exactFinalHandoffCommitStarted === true) {
    if (
      input.replacementRuntimeId !== null &&
      input.checkpoint.exactFinalHandoffRuntimeId !== input.replacementRuntimeId
    ) {
      throw new Error("Final handoff replacement runtime authority changed after commit started.");
    }
    return input.checkpoint;
  }
  const started: PendingSandboxCreateIdentity = {
    ...input.checkpoint,
    exactFinalHandoffCommitStarted: true,
    ...(input.replacementRuntimeId
      ? { exactFinalHandoffRuntimeId: input.replacementRuntimeId }
      : {}),
  };
  input.persist(started, input.checkpoint);
  return started;
}

/** Bind the create flow's handoff callbacks to one durable registry checkpoint. */
export function createFinalHandoffCheckpointPersistence(input: {
  readonly getCheckpoint: () => PendingSandboxCreateIdentity;
  readonly setCheckpoint: (checkpoint: PendingSandboxCreateIdentity) => void;
  readonly persist: (
    checkpoint: PendingSandboxCreateIdentity,
    expected: PendingSandboxCreateIdentity,
  ) => void;
}) {
  const update = (
    transition: (checkpoint: PendingSandboxCreateIdentity) => PendingSandboxCreateIdentity,
  ): void => input.setCheckpoint(transition(input.getCheckpoint()));
  return {
    persistFinalHandoffAcknowledgement(runtimePatch: ManagedBootstrapRuntimePatch | null): void {
      update((checkpoint) =>
        persistExactFinalHandoffAcknowledgement({
          runtimePatch,
          checkpoint,
          persist: input.persist,
        }),
      );
    },
    persistFinalHandoffCommitStarted(replacementRuntimeId: string | null): void {
      update((checkpoint) =>
        persistExactFinalHandoffCommitStarted({
          checkpoint,
          replacementRuntimeId,
          persist: input.persist,
        }),
      );
    },
    persistResumedFinalHandoffAcknowledgement(): void {
      update((checkpoint) =>
        persistRecoveredFinalHandoffAcknowledgement({
          checkpoint,
          persist: input.persist,
        }),
      );
    },
  };
}

/** Require an acknowledged handoff before a not-Ready sandbox can be published. */
export function allowsNotReadyCreatedSandboxRevalidation(input: {
  readonly managedBootstrapCreateFinished: boolean;
  readonly createRoute: PendingSandboxCreateIdentity["route"] | null;
  readonly currentCheckpoint: PendingSandboxCreateIdentity | null;
  readonly acceptedCheckpoint: PendingSandboxCreateIdentity | null;
}): boolean {
  const checkpoint = input.currentCheckpoint ?? input.acceptedCheckpoint;
  if (
    checkpoint?.exactFinalHandoffCommitStarted === true ||
    input.createRoute === "compatibility"
  ) {
    return checkpoint?.exactFinalHandoffAcknowledged === true;
  }
  return input.managedBootstrapCreateFinished;
}

export function allowsNotReadyCreatedSandboxReconciliation(input: {
  readonly managedBootstrapCreateActive: boolean;
  readonly managedBootstrapCreateFinished: boolean;
  readonly createRoute: PendingSandboxCreateIdentity["route"] | null;
  readonly currentCheckpoint: PendingSandboxCreateIdentity | null;
  readonly acceptedCheckpoint: PendingSandboxCreateIdentity | null;
}): boolean {
  const checkpoint = input.currentCheckpoint ?? input.acceptedCheckpoint;
  // Compatibility applies one exact, reversible initial runtime cutover after
  // OpenShell publishes the nonce-owned sandbox but before that replacement
  // can settle Ready. Reconciliation stays bound to the captured fingerprint;
  // final registration uses allowsNotReadyCreatedSandboxRevalidation and still
  // requires the durable handoff acknowledgement.
  if (input.createRoute === "compatibility") return true;
  if (checkpoint?.exactFinalHandoffCommitStarted === true) return true;
  return input.managedBootstrapCreateActive || input.managedBootstrapCreateFinished;
}

/**
 * Keep the initial compatibility cutover bound to the nonce-selected sandbox.
 *
 * OpenShell may report the just-created runtime Error before the compatibility
 * envelope is installed. That lifecycle state is the reason for the cutover,
 * not authority to select a different sandbox. During this one reversible
 * window, revalidate the exact create-attempt identity instead of requiring a
 * Ready/NotReady lifecycle state. Final publication remains behind the durable
 * handoff acknowledgement and the ordinary lifecycle revalidation above.
 */
export function revalidateCreatedSandboxIdentityDuringCreate(input: {
  readonly expectedIdentity: string;
  readonly compatibilityReconciliation: {
    readonly resolveSandboxId: () => string;
  } | null;
  readonly fingerprintSandboxId: (sandboxId: string) => string;
  readonly revalidateLifecycle: () => void;
}): void {
  if (!input.compatibilityReconciliation) {
    input.revalidateLifecycle();
    return;
  }
  const observedIdentity = input.fingerprintSandboxId(
    input.compatibilityReconciliation.resolveSandboxId(),
  );
  if (observedIdentity !== input.expectedIdentity) {
    throw new Error(
      "OpenShell create-attempt identity changed during initial compatibility reconciliation.",
    );
  }
}

/** Upgrade legacy compatibility recovery only from exact Docker runtime authority. */
export function prepareResumedFinalHandoffCheckpoint(input: {
  readonly checkpoint: PendingSandboxCreateIdentity;
  readonly revalidateLegacyCompatibilityIdentity: () => void;
  readonly resolveLegacyCompatibilityRuntimeId: () => string;
  readonly persistFinalHandoffCommitStarted: (replacementRuntimeId: string) => void;
  readonly getCheckpoint: () => PendingSandboxCreateIdentity;
}): PendingSandboxCreateIdentity {
  if (
    input.checkpoint.route === "compatibility" &&
    input.checkpoint.exactFinalHandoffCommitStarted !== true
  ) {
    input.revalidateLegacyCompatibilityIdentity();
    input.persistFinalHandoffCommitStarted(input.resolveLegacyCompatibilityRuntimeId());
  }
  return input.getCheckpoint();
}

/** Preserve the legacy exception only when no durable final handoff began. */
export function allowsManagedBootstrapNotReady(
  managedBootstrapActive: boolean,
  route: PendingSandboxCreateIdentity["route"],
  checkpoint: PendingSandboxCreateIdentity | null,
): boolean {
  return (
    managedBootstrapActive &&
    route !== "compatibility" &&
    checkpoint?.exactFinalHandoffCommitStarted !== true
  );
}

/** Persist one create-attempt recovery message through the onboard session owner. */
export function persistRetainedSandboxRecoveryMessage(
  input: {
    readonly sandboxName: string;
    readonly message: string;
    readonly sandboxIdentityFingerprint?: string;
    readonly recoveryContext: RetainedSandboxRecoveryContext;
  },
  markRetainedSandboxRecovery: (
    sandboxName: string,
    message: string,
    sandboxIdentityFingerprint: string | undefined,
    context: RetainedSandboxRecoveryContext,
  ) => unknown | null,
): boolean {
  return Boolean(
    markRetainedSandboxRecovery(
      input.sandboxName,
      input.message,
      input.sandboxIdentityFingerprint,
      input.recoveryContext,
    ),
  );
}

export class RetainedSandboxRecoveryPersistenceError extends Error {
  constructor(
    readonly stage: "registry publication" | "onboarding finalization",
    options?: ErrorOptions,
  ) {
    super(`NemoClaw could not save the retained sandbox recovery record after ${stage}.`, options);
    this.name = "RetainedSandboxRecoveryPersistenceError";
  }
}

export interface PostCreateRecoveryRetryOwner {
  record(recordRecovery: () => void): void;
}

export function installPostCreateRecoveryRetryOwner(
  options: {
    readonly log?: (message: string) => void;
    readonly registerExitHandler?: (handler: () => void) => void;
  } = {},
): PostCreateRecoveryRetryOwner {
  let pending: (() => void) | null = null;
  const log = options.log ?? ((message: string) => console.error(message));
  const attemptPending = (propagateFailure: boolean): void => {
    if (pending === null) return;
    const attempt = pending;
    try {
      attempt();
      if (pending === attempt) pending = null;
    } catch (error) {
      if (propagateFailure) throw error;
      log(
        "  NemoClaw still could not save the retained sandbox recovery record. Preserve the registry entry and terminal output; do not delete the sandbox by mutable name.",
      );
    }
  };
  const owner: PostCreateRecoveryRetryOwner = {
    record(recordRecovery): void {
      attemptPending(true);
      pending = recordRecovery;
      attemptPending(true);
    },
  };
  const register =
    options.registerExitHandler ??
    ((handler: () => void) => {
      process.on("exit", handler);
    });
  register(() => attemptPending(false));
  return owner;
}

function persistRetainedSandboxRecoveryWithRetry(
  retryOwner: PostCreateRecoveryRetryOwner | undefined,
  persist: () => boolean,
): boolean {
  let persisted = false;
  const attempt = (): void => {
    persisted = persist();
    if (!persisted) {
      throw new Error("NemoClaw could not save the retained sandbox recovery record.");
    }
  };
  if (retryOwner) retryOwner.record(attempt);
  else attempt();
  return persisted;
}

export function persistPostCreateRecovery(input: {
  readonly stage: "registry publication" | "onboarding finalization";
  readonly sandboxName: string;
  readonly gatewayName: string;
  readonly lifecycleGeneration: string;
  readonly exactIdentity?: string;
  readonly recoveryContext: RetainedSandboxRecoveryContext;
  readonly markRetainedSandboxRecovery: (
    sandboxName: string,
    message: string,
    sandboxIdentityFingerprint: string | undefined,
    context: RetainedSandboxRecoveryContext,
  ) => unknown | null;
}): void {
  const message =
    `Create-attempt label: ${NEMOCLAW_CREATE_ATTEMPT_LABEL}=${input.recoveryContext.createAttemptNonce}. ` +
    `Sandbox '${input.sandboxName}' was retained after ${input.stage} failed. ` +
    `Gateway '${input.gatewayName}'. Lifecycle generation '${input.lifecycleGeneration}'. ` +
    `Do not delete the sandbox by mutable name. Run '${cliName()} ${input.sandboxName} destroy'; it can clear retained recovery only after OpenShell confirms absence.`;
  console.error(`  ${message}`);
  let persisted = false;
  try {
    persisted = persistRetainedSandboxRecoveryMessage(
      {
        sandboxName: input.sandboxName,
        message,
        ...(input.exactIdentity ? { sandboxIdentityFingerprint: input.exactIdentity } : {}),
        recoveryContext: input.recoveryContext,
      },
      input.markRetainedSandboxRecovery,
    );
  } catch (cause) {
    throw new RetainedSandboxRecoveryPersistenceError(input.stage, { cause });
  }
  if (!persisted) {
    throw new RetainedSandboxRecoveryPersistenceError(input.stage);
  }
}

function throwPostCreateFailure(error: unknown, recordRecovery: () => void): never {
  try {
    recordRecovery();
  } catch (recoveryError) {
    throw new AggregateError(
      [error, recoveryError],
      "The sandbox operation failed, and its retained recovery record could not be persisted.",
    );
  }
  throw error;
}

export async function runAsyncWithPostCreateRecovery<Result>(
  operation: () => Promise<Result>,
  recordRecovery: () => void,
  revalidateSnapshotRestoreRetry?: () => void,
): Promise<Result> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof OnboardSnapshotRestoreIncompleteError && revalidateSnapshotRestoreRetry) {
      try {
        revalidateSnapshotRestoreRetry();
      } catch (revalidationError) {
        return throwPostCreateFailure(revalidationError, recordRecovery);
      }
      throw error;
    }
    return throwPostCreateFailure(error, recordRecovery);
  }
}

export function runWithPostCreateRecovery<Result>(
  operation: () => Result,
  recordRecovery: () => void,
): Result {
  try {
    return operation();
  } catch (error) {
    return throwPostCreateFailure(error, recordRecovery);
  }
}

/** Require the generic deferred-effect gate for explicit APF creation. */
export function assertApfCreateIntent(
  createIntent: Pick<
    SandboxCreateIntent,
    "apfInterceptorRequested" | "deferSandboxEffectsUntilIdentityVerification"
  > | null,
): void {
  if (
    createIntent?.apfInterceptorRequested === true &&
    createIntent.deferSandboxEffectsUntilIdentityVerification !== true
  ) {
    throw new Error("APF interceptor create intent is missing deferred-effect authority.");
  }
}

function validateProviderlessApfCreateInput(
  input: {
    readonly createIntent: SandboxCreateIntent | null;
    readonly agent: AgentDefinition | null;
    readonly model: string;
    readonly provider: string;
    readonly preferredInferenceApi: string | null;
    readonly webSearchConfig: WebSearchConfig | null;
    readonly enabledChannels: string[] | null;
    readonly hermesToolGateways: readonly string[];
  },
  assertAgent: (agent: AgentDefinition | null, resolvedAgentName?: string | null) => void,
): string[] | null {
  if (input.createIntent?.apfInterceptorRequested !== true) return input.enabledChannels;
  const resolved = input.createIntent.resolved;
  assertAgent(input.agent, resolved?.policy.options.agentName);
  const hasProviderIntent =
    input.webSearchConfig !== null ||
    input.createIntent.reuseRegisteredCredentials === true ||
    [
      input.provider,
      input.model,
      input.preferredInferenceApi,
      input.createIntent.endpointUrl,
      resolved?.inferenceProvider,
    ].some((value) => Boolean(value?.trim())) ||
    [
      input.enabledChannels,
      input.hermesToolGateways,
      input.createIntent.extraProviders,
      resolved?.activeMessagingChannels,
      resolved?.messagingProviderRequests,
      resolved?.reusableMessagingProviders,
      resolved?.extraProviders,
      resolved?.staleExtraProviders,
      resolved?.hermesToolGateways,
      resolved?.extraPlaceholderKeys,
    ].some((values) => (values?.length ?? 0) > 0);
  // Providerless input has no messaging intent; do not discover stored channel credentials.
  if (!hasProviderIntent) return [];
  throw new Error(
    "Interceptor onboarding supports providerless sandbox creation only. No sandbox or provider was created.",
  );
}

type SandboxRecreateReasonInput = {
  sandboxName: string;
  recreateForAgentDrift: boolean;
  existingAgentName: string | null | undefined;
  requestedAgentName: string | null | undefined;
  needsProviderMigration: boolean;
  actionableSelectionDrift: boolean;
  sandboxGpuDrift: boolean;
  hermesToolGatewayDrift: boolean;
  hermesDashboardDrift: boolean;
  observabilityDrift: boolean;
  dcodeAutoApprovalDrift: boolean;
  toolDisclosureMigrationNote: string | null | undefined;
  credentialRotationChanged: boolean;
  existingSandboxState: string;
};

type RecreatedSourceStateVolumeCleanupInput = {
  readonly sandboxName: string;
  readonly sourceEntry: SandboxEntry | null;
  readonly targetStateRoots: readonly ManagedStartupStateRoot[];
};

type RecreatedSourceStateVolumeCleanupDeps = {
  readonly normalizeRuntimeProviderIdentity: (driverName: string | null | undefined) => string;
  readonly removeManagedAgentStateVolumes: typeof removeManagedAgentStateVolumes;
  readonly note: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly redact: (message: string) => string;
};

type RecreatedSourceStateVolumeFinalizationInput = RecreatedSourceStateVolumeCleanupInput & {
  readonly sourceConfirmedAbsent: boolean;
};

type RecreatedSourceStateVolumeFinalizationDeps = RecreatedSourceStateVolumeCleanupDeps & {
  readonly removeSourceRegistryEntry: (entry: SandboxEntry, sandboxName: string) => void;
};

export function cleanupRecreatedSourceStateVolumes(
  input: RecreatedSourceStateVolumeCleanupInput,
  deps: RecreatedSourceStateVolumeCleanupDeps,
): void {
  if (!input.sourceEntry) return;

  const results = deps.removeManagedAgentStateVolumes({
    agentName: input.sourceEntry.agent,
    runtimeProviderId: deps.normalizeRuntimeProviderIdentity(input.sourceEntry.openshellDriver),
    sandboxName: input.sandboxName,
    workloadKind: input.sourceEntry.workload?.kind ?? "",
    retainedRoots: input.targetStateRoots,
  });
  for (const cleanup of results) {
    if (cleanup.status === "failed") {
      throw new Error(
        `OpenShell confirmed that sandbox '${input.sandboxName}' is absent, but the runtime could not remove its managed state volume '${cleanup.volumeName}': ${deps.redact(cleanup.detail)}. NemoClaw preserved the sandbox registry entry so a subsequent recreation can retry the volume removal.`,
      );
    }
    if (cleanup.status === "not-owned") {
      deps.warn(
        `  Left managed state volume '${cleanup.volumeName}' untouched because ${cleanup.detail}.`,
      );
    } else if (cleanup.status === "removed") {
      deps.note(`  Removed managed state volume for '${input.sandboxName}'.`);
    }
  }
}

export function finalizeRecreatedSourceStateVolumes(
  input: RecreatedSourceStateVolumeFinalizationInput,
  deps: RecreatedSourceStateVolumeFinalizationDeps,
): void {
  if (!input.sourceConfirmedAbsent || !input.sourceEntry) return;

  cleanupRecreatedSourceStateVolumes(input, deps);
  deps.removeSourceRegistryEntry(input.sourceEntry, input.sandboxName);
}

export async function readManagedDcodeCreateSelectionDrift(
  input: {
    sandboxName: string;
    provider: string;
    model: string;
    preferredInferenceApi: string | null;
    createIntent: Pick<SandboxCreateIntent, "endpointUrl"> | null;
    nativeLocalProviderAttachment?: { endpointUrl: string };
    nativeProvider: boolean;
  },
  readDcodeSelectionDrift: DcodeSelectionDriftReader,
) {
  return await readDcodeSelectionDrift(
    input.sandboxName,
    input.provider,
    input.model,
    input.preferredInferenceApi,
    input.nativeLocalProviderAttachment?.endpointUrl ?? input.createIntent?.endpointUrl ?? null,
    input.nativeProvider,
  );
}

function reportSandboxRecreateReason(
  input: SandboxRecreateReasonInput,
  deps: {
    formatSandboxAgentName(agentName: string | null | undefined): string;
    note(message: string): void;
  },
): void {
  const { sandboxName } = input;
  if (input.recreateForAgentDrift) {
    deps.note(
      `  Sandbox '${sandboxName}' exists as ${deps.formatSandboxAgentName(input.existingAgentName)} — recreating as ${deps.formatSandboxAgentName(input.requestedAgentName)}.`,
    );
  } else if (input.needsProviderMigration) {
    console.log(`  Sandbox '${sandboxName}' exists but messaging providers are not attached.`);
    console.log("  Recreating to ensure credentials flow through the provider pipeline.");
  } else if (input.actionableSelectionDrift) {
    deps.note(
      `  Sandbox '${sandboxName}' exists — recreating because its live model/provider selection is stale or unreadable.`,
    );
  } else if (input.sandboxGpuDrift) {
    deps.note(`  Sandbox '${sandboxName}' exists — recreating to apply sandbox GPU settings.`);
  } else if (input.hermesToolGatewayDrift) {
    deps.note(
      `  Sandbox '${sandboxName}' exists — recreating to apply Hermes managed-tool changes.`,
    );
  } else if (input.hermesDashboardDrift) {
    deps.note(`  Sandbox '${sandboxName}' exists — recreating to apply Hermes dashboard settings.`);
  } else if (input.observabilityDrift) {
    deps.note(`  Sandbox '${sandboxName}' exists — recreating to apply observability settings.`);
  } else if (input.dcodeAutoApprovalDrift) {
    deps.note(
      `  Sandbox '${sandboxName}' exists — recreating to apply DCode auto-approval settings.`,
    );
  } else if (input.toolDisclosureMigrationNote) {
    deps.note(input.toolDisclosureMigrationNote);
  } else if (input.credentialRotationChanged) {
    // Message already printed above during backup.
  } else if (input.existingSandboxState === "ready") {
    deps.note(`  Sandbox '${sandboxName}' exists and is ready — recreating by explicit request.`);
  } else {
    deps.note(`  Sandbox '${sandboxName}' exists but is not ready — recreating it.`);
  }
}

export async function completeHermesPortableSandboxRegistration(input: {
  readonly sandboxName: string;
  readonly completeRegistration: () => Promise<unknown>;
  readonly readRegistry: (sandboxName: string) => SandboxEntry | null;
}): Promise<SandboxEntry> {
  await input.completeRegistration();
  const registered = input.readRegistry(input.sandboxName);
  if (!registered) {
    throw new Error("Hermes portable sandbox registration returned no authority.");
  }
  return registered;
}

type CreatedHermesCredentialEnvReconciliationDeps = {
  readonly reconcileCredentialEnv: (
    plan: SandboxMessagingPlan,
    revalidateSandboxIdentity: (operation: string) => void,
  ) => {
    readonly changed: boolean;
  };
  readonly restartGateway: (
    sandboxName: string,
    revalidateSandboxIdentity: (operation: string) => void,
  ) => Promise<{
    readonly status: number;
    readonly stdout: string;
    readonly stderr: string;
  } | null>;
  readonly revalidateSandboxIdentity: (operation: string) => void;
};

/**
 * Reconcile credentials rendered by an older managed Hermes image before
 * onboarding reports success. A changed env file is not effective until the
 * native Hermes gateway restarts and passes its health probe.
 */
export async function reconcileCreatedHermesCredentialEnvironment(
  input: {
    readonly sandboxName: string;
    readonly plan: SandboxMessagingPlan | null;
  },
  deps: CreatedHermesCredentialEnvReconciliationDeps,
  recordRecovery: () => void,
): Promise<void> {
  return runAsyncWithPostCreateRecovery(async () => {
    if (input.plan?.agent !== "hermes") return;

    deps.revalidateSandboxIdentity(
      `reconciling Hermes messaging credentials for sandbox '${input.sandboxName}'`,
    );
    const reconciliation = deps.reconcileCredentialEnv(input.plan, deps.revalidateSandboxIdentity);
    deps.revalidateSandboxIdentity(
      `confirming Hermes messaging credential reconciliation for sandbox '${input.sandboxName}'`,
    );
    if (!reconciliation.changed) return;

    const restart = await deps.restartGateway(input.sandboxName, deps.revalidateSandboxIdentity);
    if (!restart || restart.status !== 0) {
      throw new Error(
        `Hermes messaging credential reconciliation changed the gateway environment for sandbox '${input.sandboxName}', but the native Hermes restart failed.`,
      );
    }
    deps.revalidateSandboxIdentity(
      `completing Hermes messaging credential reconciliation for sandbox '${input.sandboxName}'`,
    );
  }, recordRecovery);
}

export async function finalizeCreatedSandboxBeforeHermesCredentialReconciliation<T>(
  completeRegistration: () => Promise<T>,
  reconcileCredentialEnvironment: () => Promise<void>,
): Promise<T> {
  const registration = await completeRegistration();
  await reconcileCredentialEnvironment();
  return registration;
}

export async function activateManagedStartupCorporateCaTrustBeforeIdentityRevalidation(input: {
  readonly corporateCaB64: string | null;
  readonly sandboxName: string;
  readonly boundary: Pick<
    VerifiedSandboxCreateBoundary,
    "gatewayName" | "lifecycleLiveIdentityFingerprint"
  >;
  readonly refreshCorporateCaTrust: (request: {
    readonly sandboxName: string;
    readonly sandboxIdentityFingerprint: string;
    readonly target: { readonly kind: "named"; readonly gatewayName: string };
  }) => Promise<void>;
  readonly revalidateSandboxIdentity: (operation: string) => void;
}): Promise<void> {
  if (input.corporateCaB64 !== null) {
    await input.refreshCorporateCaTrust({
      sandboxName: input.sandboxName,
      sandboxIdentityFingerprint: input.boundary.lifecycleLiveIdentityFingerprint,
      target: { kind: "named", gatewayName: input.boundary.gatewayName },
    });
  }
  input.revalidateSandboxIdentity(
    `confirming managed startup profile for sandbox '${input.sandboxName}'`,
  );
}

export async function activateManagedStartupCorporateCaTrustAfterSandboxCreate<T>(input: {
  readonly create: Promise<T>;
  readonly corporateCaB64: string | null;
  readonly sandboxName: string;
  readonly requireVerifiedCreateBoundary: () => VerifiedSandboxCreateBoundary;
  readonly refreshCorporateCaTrust: (request: {
    readonly sandboxName: string;
    readonly sandboxIdentityFingerprint: string;
    readonly target: { readonly kind: "named"; readonly gatewayName: string };
  }) => Promise<void>;
  readonly revalidateSandboxIdentity: (
    boundary: VerifiedSandboxCreateBoundary,
    operation: string,
  ) => void;
  readonly recordRecovery: () => void;
  readonly noteActivation?: () => void;
}): Promise<T> {
  // OpenShell treats a lifecycle stop during its create-readiness transaction
  // as cancellation and removes the pending sandbox. Do not mutate lifecycle
  // state until the create RPC has returned and the sandbox is durable.
  const created = await input.create;
  if (!input.corporateCaB64) return created;
  await runAsyncWithPostCreateRecovery(async () => {
    input.noteActivation?.();
    const boundary = input.requireVerifiedCreateBoundary();
    await activateManagedStartupCorporateCaTrustBeforeIdentityRevalidation({
      corporateCaB64: input.corporateCaB64,
      sandboxName: input.sandboxName,
      boundary,
      refreshCorporateCaTrust: input.refreshCorporateCaTrust,
      revalidateSandboxIdentity: (operation) =>
        input.revalidateSandboxIdentity(boundary, operation),
    });
  }, input.recordRecovery);
  return created;
}

/**
 * Keep every effect after an unverified create behind one exact-identity gate.
 *
 * The create callback owns the create transaction. It must await the supplied gate
 * immediately after OpenShell returns the exact created identity and before provider,
 * credential, service, runtime, registry, or completion effects.
 */
export async function runSandboxCreateWithIdentityVerification<
  Created,
  Evidence,
  Result = Created,
>(input: {
  readonly sandboxName: string;
  readonly revalidate: (sandboxIsLive: boolean, operation: string) => void;
  readonly create: (
    verifyCreatedSandbox: (
      created: Created,
      beforeEffects?: () => unknown | Promise<unknown>,
      afterEffects?: () => void | Promise<void>,
    ) => Promise<string>,
  ) => Promise<Result>;
  readonly captureCreatedSandboxIdentity: (created: Created) => string;
  readonly captureCreatedSandboxCreateAttemptNonce?: (created: Created) => string | undefined;
  readonly persistCreatedSandboxIdentity: (created: Created, exactIdentity: string) => void;
  readonly revalidateCreatedSandboxIdentity: (expectedIdentity: string, operation: string) => void;
  readonly captureVerifiedCreateBoundary: (created: Created, exactIdentity: string) => Evidence;
  readonly persistCreateIdentity: (
    created: Created,
    exactIdentity: string,
    evidence: Evidence,
  ) => void;
  readonly revalidateVerifiedCreateIdentity: (
    created: Created,
    exactIdentity: string,
    evidence: Evidence,
    operation: string,
  ) => void;
  readonly runVerifiedCreateEffects?: (
    created: Created,
    exactIdentity: string,
    evidence: Evidence,
    beforeEffectsResult?: unknown,
  ) => Promise<void>;
  readonly persistRetainedSandboxRecovery?: (
    message: string,
    exactIdentity: string | null,
    evidence: Evidence | null,
    created: Created | null,
  ) => boolean;
  readonly retainedSandboxRecoveryRetryOwner?: PostCreateRecoveryRetryOwner;
  readonly cleanupTemporarySources: () => void;
}): Promise<Result> {
  input.revalidate(false, `creating sandbox '${input.sandboxName}'`);
  let exactIdentity: string | null = null;
  let createAttemptNonce: string | null = null;
  let verifiedCreateEvidence: Evidence | null = null;
  let observedCreatedSandbox: Created | null = null;
  let cleanupAttempted = false;
  let recoveryAttempted = false;
  const cleanupTemporarySources = (): unknown[] => {
    if (cleanupAttempted) return [];
    cleanupAttempted = true;
    try {
      input.cleanupTemporarySources();
      return [];
    } catch (error) {
      return [error];
    }
  };
  const refuseAfterCreate = (validationError: unknown): never => {
    recoveryAttempted = true;
    const identityGuidance = exactIdentity
      ? `Durable sandbox identity fingerprint: ${exactIdentity}. Use it only to compare the surviving sandbox with the failed create.`
      : "OpenShell did not return a durable sandbox identity fingerprint for comparison.";
    const createAttemptGuidance = createAttemptNonce
      ? `Create-attempt label: ${NEMOCLAW_CREATE_ATTEMPT_LABEL}=${createAttemptNonce}. `
      : "";
    const recoveryGuidance =
      createAttemptGuidance +
      `NemoClaw left sandbox '${input.sandboxName}' in place after post-create verification or finalization failed. ` +
      `${identityGuidance} NemoClaw did not run OpenShell's mutable-name deletion command because the name may now identify a replacement sandbox. ` +
      `Do not delete the sandbox by mutable sandbox name. Run '${cliName()} ${input.sandboxName} destroy'. ` +
      "If OpenShell reports the sandbox present or cannot determine presence, destroy removes nothing and preserves the recovery record. Inspection is diagnostic only and does not authorize deletion.";
    const compensationErrors: unknown[] = [];
    if (input.persistRetainedSandboxRecovery) {
      try {
        persistRetainedSandboxRecoveryWithRetry(input.retainedSandboxRecoveryRetryOwner, () =>
          input.persistRetainedSandboxRecovery!(
            recoveryGuidance,
            exactIdentity,
            verifiedCreateEvidence,
            observedCreatedSandbox,
          ),
        );
      } catch (error) {
        compensationErrors.push(error);
      }
    }
    compensationErrors.push(...cleanupTemporarySources());
    compensationErrors.push(new Error(recoveryGuidance));
    throw new AggregateError(
      [validationError, ...compensationErrors],
      `Sandbox post-create verification or finalization failed; automatic sandbox cleanup was not safe. ${recoveryGuidance}`,
    );
  };
  const verifyCreatedSandbox = async (
    created: Created,
    beforeEffects?: () => unknown | Promise<unknown>,
    afterEffects?: () => void | Promise<void>,
  ): Promise<string> => {
    observedCreatedSandbox = created;
    try {
      const capturedCreateAttemptNonce = input.captureCreatedSandboxCreateAttemptNonce?.(created);
      if (
        capturedCreateAttemptNonce !== undefined &&
        !/^[0-9a-f]{62}$/u.test(capturedCreateAttemptNonce)
      ) {
        throw new Error(
          `OpenShell did not return one exact create-attempt label for sandbox '${input.sandboxName}'.`,
        );
      }
      createAttemptNonce = capturedCreateAttemptNonce ?? null;
      const capturedIdentity = input.captureCreatedSandboxIdentity(created);
      if (!/^[0-9a-f]{64}$/u.test(capturedIdentity)) {
        throw new Error(
          `OpenShell did not return one exact durable identity for sandbox '${input.sandboxName}'.`,
        );
      }
      exactIdentity = capturedIdentity;
      input.persistCreatedSandboxIdentity(created, capturedIdentity);
      input.revalidateCreatedSandboxIdentity(
        capturedIdentity,
        `verifying created sandbox '${input.sandboxName}'`,
      );
      const evidence = input.captureVerifiedCreateBoundary(created, capturedIdentity);
      input.revalidateCreatedSandboxIdentity(
        capturedIdentity,
        `recording pending create identity for sandbox '${input.sandboxName}'`,
      );
      verifiedCreateEvidence = evidence;
      input.persistCreateIdentity(created, capturedIdentity, evidence);
      input.revalidateVerifiedCreateIdentity(
        created,
        capturedIdentity,
        evidence,
        `continuing onboarding for sandbox '${input.sandboxName}'`,
      );
      const beforeEffectsResult = await beforeEffects?.();
      await input.runVerifiedCreateEffects?.(
        created,
        capturedIdentity,
        evidence,
        beforeEffectsResult,
      );
      await afterEffects?.();
      input.revalidateCreatedSandboxIdentity(
        capturedIdentity,
        `confirming verified effects for sandbox '${input.sandboxName}'`,
      );
      return capturedIdentity;
    } catch (validationError) {
      return refuseAfterCreate(validationError);
    }
  };
  let result: Result;
  try {
    result = await input.create(verifyCreatedSandbox);
  } catch (error) {
    if (exactIdentity !== null && !recoveryAttempted) return refuseAfterCreate(error);
    const cleanupErrors = cleanupTemporarySources();
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        "Sandbox creation failed, and temporary source cleanup did not complete.",
      );
    }
    throw error;
  }
  const verifiedIdentity = exactIdentity;
  if (verifiedIdentity === null) {
    return refuseAfterCreate(
      new Error(
        `Sandbox '${input.sandboxName}' creation returned before its exact post-create verification boundary ran.`,
      ),
    );
  }
  try {
    input.revalidateCreatedSandboxIdentity(
      verifiedIdentity,
      `completing sandbox creation for '${input.sandboxName}'`,
    );
  } catch (validationError) {
    return refuseAfterCreate(validationError);
  }
  return result;
}

export function hasManagedMcpRebuildHandoff(
  createIntent: SandboxCreateIntent | null | undefined,
): boolean {
  const handoff = createIntent?.recreateJournalTargetIntentFingerprint;
  return Boolean(handoff && createIntent?.recreateTransaction?.targetIntentFingerprint === handoff);
}

async function validatePortableManagedWorkloadSelection(input: {
  readonly portableLifecycle: boolean;
  readonly selectionNeedsValidation: boolean;
  readonly prepareWorkload: () => Promise<unknown>;
}): Promise<void> {
  if (!input.portableLifecycle || !input.selectionNeedsValidation) return;
  await input.prepareWorkload();
}

function transactionBoundHermesPortableInferenceProvider(
  portableLifecycle: boolean,
  inferenceProvider: string | null,
): string | null {
  if (!portableLifecycle || inferenceProvider !== "ollama-local") return null;
  return inferenceProvider;
}

type ProviderPreparationInput = Parameters<
  typeof validateAttachedMessagingProvidersBeforeSandboxCreation
>[0];
type ProviderPreparationDeps = Parameters<
  typeof validateAttachedMessagingProvidersBeforeSandboxCreation
>[1];

type ProviderEffectBoundary = {
  readonly registeredInferenceProviderAttachment: SandboxEntry["registeredInferenceProviderAttachment"];
  readonly markRegistrationPublished: () => void;
  readonly withRegisteredAttachmentRollback: <T>(operation: () => Promise<T>) => Promise<T>;
  readonly validateBeforeCreate: () => Promise<void>;
  readonly publishBeforeCreate: () => Promise<void>;
  readonly runAfterVerifiedCreate:
    | ((context: VerifiedSandboxCreateEffectsContext) => Promise<void>)
    | undefined;
};

export function createProviderEffectBoundary(input: {
  readonly deferred: boolean;
  readonly resumingVerifiedCreate?: boolean;
  readonly sandboxName: string;
  readonly gatewayName: string;
  readonly expectedRegisteredInferenceProviderAttachment?: SandboxEntry["registeredInferenceProviderAttachment"];
  readonly expectedNativeLocalProviderAttachment?: SandboxEntry["nativeLocalProviderAttachment"];
  readonly expectedNativeNvidiaProviderAttachment?: SandboxEntry["nativeNvidiaProviderAttachment"];
  readonly expectedNativeHostedProviderAttachment?: SandboxEntry["nativeHostedProviderAttachment"];
  readonly preparationInput: ProviderPreparationInput;
  readonly preparationDeps: ProviderPreparationDeps;
  readonly runVerifiedSandboxCreateEffects: import("../types").VerifiedSandboxCreateEffects | null;
  readonly activateDeferredProviderEffects:
    | ((revalidateSandboxIdentity: (operation: string) => void) => Promise<readonly string[]>)
    | null;
  readonly revalidateSandboxIdentityBeforeCreate: () => void;
}): ProviderEffectBoundary {
  const adapter = prepareSandboxCreateProviderAdapter(
    {
      hermesSwitchyard: input.preparationInput.hermesSwitchyard,
      registeredInferenceProviderAttachment: input.expectedRegisteredInferenceProviderAttachment,
      nativeLocalProviderAttachment: input.expectedNativeLocalProviderAttachment,
      nativeNvidiaProviderAttachment: input.expectedNativeNvidiaProviderAttachment,
      nativeHostedProviderAttachment: input.expectedNativeHostedProviderAttachment,
    },
    input.preparationDeps,
  );
  const deps = { ...input.preparationDeps, providerAdapter: adapter };
  let registeredAttachment = input.expectedRegisteredInferenceProviderAttachment;
  let rollbackRegisteredAttachment: (() => Promise<void>) | undefined;
  const attachmentLifecycle = {
    markRegistrationPublished: () => {
      rollbackRegisteredAttachment = undefined;
    },
    withRegisteredAttachmentRollback: async <T>(operation: () => Promise<T>): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        try {
          await rollbackRegisteredAttachment?.();
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            "Sandbox creation failed and registered provider attachment cleanup was not confirmed.",
          );
        }
        throw error;
      }
    },
  };
  let verifiedOwnedProfileIds: readonly string[] = [];
  let verifiedHermesToolGatewayProfileId: string | null = null;
  const validateRegistered = async () => {
    const expected = input.expectedRegisteredInferenceProviderAttachment;
    if (!expected) return;
    if (
      expected.sandboxName !== input.sandboxName ||
      expected.gatewayName !== input.gatewayName ||
      expected.providerName !== input.preparationInput.inferenceProvider
    )
      throw new Error("Registered provider binding does not match sandbox creation.");
    await registeredInferenceProviderRevision({ adapter, expected });
  };
  const validate = async () => {
    await validateRegistered();
    await validateAttachedSwitchyardProvidersBeforeSandboxCreation(input.preparationInput, deps);
    await validateAttachedMessagingProvidersBeforeSandboxCreation(input.preparationInput, deps);
    if (!input.deferred && !input.resumingVerifiedCreate) {
      verifiedOwnedProfileIds = await validateAttachedOwnedProfilesBeforeSandboxCreation(
        input.preparationInput,
        deps,
      );
      await validateAttachedNativeProfileBeforeSandboxCreation(
        input.preparationInput,
        deps,
        input.expectedNativeNvidiaProviderAttachment,
        input.expectedNativeHostedProviderAttachment,
      );
      verifiedHermesToolGatewayProfileId =
        await validateAttachedHermesToolGatewayProfileBeforeSandboxCreation(
          input.preparationInput,
          deps,
        );
    }
  };
  const publish = async () =>
    publishAttachedProvidersBeforeDockerSandboxCreation(
      {
        ...input.preparationInput,
        registeredInferenceProviderName:
          input.expectedRegisteredInferenceProviderAttachment?.providerName,
      },
      deps,
    );
  const verifiedDirectCreateProfileIds = () => {
    const attachedNames = new Set([
      ...(input.preparationInput.directCreateProviderNames ?? [
        input.preparationInput.inferenceProvider,
        ...input.preparationInput.messagingProviders,
        ...input.preparationInput.extraProviders,
      ]),
    ]);
    return [
      ...verifiedOwnedProfileIds,
      ...(input.expectedNativeNvidiaProviderAttachment &&
      attachedNames.has(input.expectedNativeNvidiaProviderAttachment.providerName)
        ? [input.expectedNativeNvidiaProviderAttachment.profileId]
        : []),
      ...(input.expectedNativeHostedProviderAttachment &&
      attachedNames.has(input.expectedNativeHostedProviderAttachment.providerName)
        ? [input.expectedNativeHostedProviderAttachment.profileId]
        : []),
      ...(verifiedHermesToolGatewayProfileId ? [verifiedHermesToolGatewayProfileId] : []),
    ];
  };
  const attachAndVerifyNativeInferenceProvider = async (
    context: VerifiedSandboxCreateEffectsContext,
  ) => {
    if (input.expectedRegisteredInferenceProviderAttachment) {
      context.revalidateSandboxIdentity("restoring registered inference attachment");
      await validateRegistered();
      const receipt = await attachRegisteredInferenceProvider({
        adapter,
        expected: input.expectedRegisteredInferenceProviderAttachment,
        revalidateSandboxIdentity: context.revalidateSandboxIdentity,
      });
      registeredAttachment = receipt.attachment;
      if (receipt.changed) {
        rollbackRegisteredAttachment = async () => {
          context.revalidateSandboxIdentity(
            "removing newly attached registered inference provider",
          );
          await detachRegisteredInferenceProvider({
            adapter,
            expected: receipt.attachment,
            revalidateSandboxIdentity: context.revalidateSandboxIdentity,
          });
          rollbackRegisteredAttachment = undefined;
        };
      }
      context.revalidateSandboxIdentity("verifying restored registered inference attachment");
    }
    const switchyard = input.preparationInput.hermesSwitchyard;
    if (switchyard) {
      context.revalidateSandboxIdentity("verify Switchyard provider attachments");
      await verifySwitchyardAttachmentAfterCreate(input.sandboxName, input.preparationInput, deps);
      return;
    }
    if (input.expectedNativeLocalProviderAttachment) {
      context.revalidateSandboxIdentity(
        `attaching native local provider for sandbox '${input.sandboxName}'`,
      );
      await verifyNativeLocalAttachmentAfterCreate({
        sandboxName: input.sandboxName,
        gatewayName: input.gatewayName,
        expected: input.expectedNativeLocalProviderAttachment,
        deps,
      });
      return;
    }
    if (
      !usesNativeNvidiaProvider(input.preparationInput.inferenceProvider) &&
      !usesNativeHostedProvider(input.preparationInput.inferenceProvider)
    )
      return;
    context.revalidateSandboxIdentity(
      `attaching and verifying native ${usesNativeNvidiaProvider(input.preparationInput.inferenceProvider) ? "NVIDIA" : "inference"} provider for sandbox '${input.sandboxName}'`,
    );
    await verifyNativeNvidiaAttachmentAfterCreate({
      sandboxName: input.sandboxName,
      gatewayName: input.gatewayName,
      inferenceProvider: input.preparationInput.inferenceProvider,
      expected: input.expectedNativeNvidiaProviderAttachment,
      deps,
    });
    await verifyNativeHostedAttachmentAfterCreate({
      sandboxName: input.sandboxName,
      gatewayName: input.gatewayName,
      inferenceProvider: input.preparationInput.inferenceProvider,
      expected: input.expectedNativeHostedProviderAttachment,
      deps,
    });
  };
  if (!input.deferred) {
    return {
      ...attachmentLifecycle,
      get registeredInferenceProviderAttachment() {
        return registeredAttachment;
      },
      validateBeforeCreate: validate,
      publishBeforeCreate: async () => {
        input.revalidateSandboxIdentityBeforeCreate();
        await publish();
      },
      runAfterVerifiedCreate: async (context) => {
        await attachAndVerifyNativeInferenceProvider(context);
        const profileIds = verifiedDirectCreateProfileIds();
        if (!input.resumingVerifiedCreate && profileIds.length > 0) {
          adapter.warnIfVerifiedProfilesChangedAfterSandboxCreate?.(
            { target: { kind: "named", gatewayName: input.gatewayName } },
            profileIds,
          );
        }
      },
    };
  }
  return {
    ...attachmentLifecycle,
    get registeredInferenceProviderAttachment() {
      return registeredAttachment;
    },
    validateBeforeCreate: validateRegistered,
    publishBeforeCreate: async () => undefined,
    runAfterVerifiedCreate: async (context) => {
      context.revalidateSandboxIdentity(
        `starting deferred provider effects for sandbox '${input.sandboxName}'`,
      );
      await input.runVerifiedSandboxCreateEffects?.(context);
      context.revalidateSandboxIdentity(
        `activating deferred providers for sandbox '${input.sandboxName}'`,
      );
      const providerNames =
        (await input.activateDeferredProviderEffects?.(context.revalidateSandboxIdentity)) ?? [];
      await validate();
      context.revalidateSandboxIdentity(
        `publishing deferred providers for sandbox '${input.sandboxName}'`,
      );
      await publish();
      await attachAndVerifyNativeInferenceProvider(context);
      context.revalidateSandboxIdentity(
        `attaching deferred providers to sandbox '${input.sandboxName}'`,
      );
      if (providerNames.length === 0) return;
      throw new Error(
        `OpenShell cannot attach providers to the immutable identity of sandbox '${input.sandboxName}'. ` +
          `NemoClaw retained the incomplete sandbox on gateway '${input.gatewayName}'. ` +
          `Do not delete it by mutable sandbox name. Run '${cliName()} ${input.sandboxName} destroy'. ` +
          `The command preserves a present or unknown sandbox and can reconcile verified residual resources and the recovery record only after OpenShell confirms absence.`,
      );
    },
  };
}

export async function runAuthorityBoundProviderCleanup(input: {
  readonly sandboxName: string;
  readonly runProviderPreDeleteCleanup: SandboxCreateOrchestrationRuntime["runSandboxProviderPreDeleteCleanup"];
  readonly runOpenshell: SandboxCreateOrchestrationRuntime["runOpenshell"];
  readonly redact: SandboxCreateOrchestrationRuntime["redact"];
  readonly revalidateSandboxIdentity: (operation: string) => void;
}): Promise<void> {
  const { revalidateSandboxIdentity } = input;
  revalidateSandboxIdentity(`cleaning up providers for sandbox '${input.sandboxName}'`);
  await input.runProviderPreDeleteCleanup(input.sandboxName, {
    runOpenshell: input.runOpenshell,
    redact: input.redact,
    revalidateSandboxIdentity,
  });
}

export function readSandboxRecreateRegistryEntry(input: {
  readonly sandboxName: string;
  readonly recreateTransaction: boolean;
  readonly existingEntry: SandboxEntry | null;
  readonly readRegistry: (sandboxName: string) => SandboxEntry | null;
}): SandboxEntry | null {
  if (!input.recreateTransaction) return input.existingEntry;
  return input.readRegistry(input.sandboxName);
}

function pendingVerifiedCreateCheckpointForSession(input: {
  readonly sandboxName: string;
  readonly gatewayName: string;
  readonly liveExists: boolean;
  readonly entry: SandboxEntry | null;
  readonly session: Session | null;
  readonly request: SandboxCreateIntent["recreateTransaction"];
}): PendingSandboxCreateIdentity | null {
  const checkpoint = input.entry?.pendingCreateIdentity;
  if (
    !checkpoint ||
    input.entry?.pendingRouteReservation !== true ||
    !input.liveExists ||
    !input.session ||
    !input.request ||
    input.entry.reservationSessionId !== input.session.sessionId
  ) {
    return null;
  }
  const transaction = input.session.checkpoint?.sandboxRecreate;
  if (
    !transaction ||
    transaction.id !== input.request.id ||
    transaction.sandboxName !== input.sandboxName ||
    transaction.gatewayName !== input.gatewayName ||
    transaction.targetIntentFingerprint !== input.request.targetIntentFingerprint ||
    transaction.targetGeneration !== input.request.targetGeneration ||
    transaction.phase !== "created" ||
    transaction.targetLiveIdentityFingerprint !== checkpoint.sandboxIdentityFingerprint ||
    transaction.targetGeneration !== checkpoint.lifecycleGeneration ||
    checkpoint.sandboxName !== input.sandboxName ||
    checkpoint.gatewayName !== input.gatewayName ||
    input.entry.gatewayName !== checkpoint.gatewayName ||
    input.entry.gatewayPort !== checkpoint.gatewayPort ||
    input.entry.lifecycleGeneration !== checkpoint.lifecycleGeneration ||
    input.entry.lifecycleLiveIdentityFingerprint !== checkpoint.sandboxIdentityFingerprint
  ) {
    throw new Error(
      `Cannot resume sandbox '${input.sandboxName}' because its verified create checkpoint and lifecycle journal disagree.`,
    );
  }
  return checkpoint;
}

function readAcceptedPendingVerifiedCreate(input: {
  readonly acceptedTarget: boolean;
  readonly openingCheckpoint: PendingSandboxCreateIdentity | null;
  readonly sandboxName: string;
  readonly readEntry: () => SandboxEntry | null;
}): PendingSandboxCreateIdentity | null {
  const entry = input.acceptedTarget ? input.readEntry() : null;
  const checkpoint =
    entry?.pendingRouteReservation === true ? (entry.pendingCreateIdentity ?? null) : null;
  if (input.openingCheckpoint && !isDeepStrictEqual(checkpoint, input.openingCheckpoint)) {
    throw new Error(
      `Cannot resume sandbox '${input.sandboxName}' because its verified create checkpoint changed during recovery.`,
    );
  }
  return checkpoint;
}

function runForNewSandboxCreate(resuming: boolean, operation: () => void): void {
  if (!resuming) operation();
}

async function runForNewSandboxCreateAsync(
  resuming: boolean,
  operation: () => Promise<void>,
): Promise<void> {
  if (!resuming) await operation();
}

export async function runSandboxCreateWithProviderEffects<T>(input: {
  readonly resumingVerifiedCreate: boolean;
  readonly providerEffectBoundary: Pick<
    ProviderEffectBoundary,
    "publishBeforeCreate" | "runAfterVerifiedCreate"
  >;
  readonly create: (
    runAfterVerifiedCreate: ProviderEffectBoundary["runAfterVerifiedCreate"],
  ) => Promise<T>;
}): Promise<T> {
  await runForNewSandboxCreateAsync(input.resumingVerifiedCreate, () =>
    input.providerEffectBoundary.publishBeforeCreate(),
  );
  return input.create(input.providerEffectBoundary.runAfterVerifiedCreate);
}

function assertCreateLifecycleJournal(input: {
  readonly portableLifecycle: boolean;
  readonly runtimeGeneration: string | null;
  readonly createdGeneration: string;
  readonly sandboxName: string;
}): void {
  if (!input.portableLifecycle && input.runtimeGeneration !== input.createdGeneration) {
    throw new Error(
      `Cannot create sandbox '${input.sandboxName}' without an active lifecycle journal.`,
    );
  }
}

/** Inspect provider attachments only for a live sandbox outside portable or verified resume flows. */
export function shouldInspectExistingSandbox(input: {
  readonly liveExists: boolean;
  readonly portableLifecycle: boolean;
  readonly resumingVerifiedCreate: boolean;
}): boolean {
  return input.liveExists && !input.portableLifecycle && !input.resumingVerifiedCreate;
}

type PortableAgentReceiptGenerationObservation =
  | { readonly kind: "absent" | "openclaw" }
  | {
      readonly kind: "hermes";
      readonly gatewayName: string;
      readonly lifecycleGeneration: string;
    };

function readHermesPortableLifecycleGeneration(input: {
  readonly enabled: boolean;
  readonly sandboxName: string;
  readonly gatewayName: string;
  readonly inspect: (sandboxName: string) => PortableAgentReceiptGenerationObservation;
}): string | undefined {
  if (!input.enabled) return undefined;
  const receipt = input.inspect(input.sandboxName);
  return receipt.kind === "hermes" && receipt.gatewayName === input.gatewayName
    ? receipt.lifecycleGeneration
    : undefined;
}

function selectRecreateGatewayAuthority(
  requested: boolean,
  target: { sandboxName: string; gatewayName: string; gatewayPort: number },
) {
  return requested ? createOnboardRecreateGatewayAuthorityRevalidator(target) : undefined;
}

async function deleteJournaledRecreateSource(input: {
  readonly runtime: Pick<
    import("../sandbox-recreate-transaction").SandboxRecreateRuntime,
    "beginDelete" | "journaledGatewayName"
  >;
  readonly sandboxName: string;
  readonly gatewayName: string;
  readonly runOpenshell: SandboxCreateOrchestrationRuntime["runOpenshell"];
}): Promise<void> {
  if (input.runtime.beginDelete() !== "source") return;
  const gatewayName = input.runtime.journaledGatewayName ?? input.gatewayName;
  const result = await createCliOpenShellSandboxLifecycleFromRunner(
    input.runOpenshell,
  ).deleteSandbox({
    sandboxName: input.sandboxName,
    target: { kind: "named", gatewayName },
  });
  if (
    result.kind === "failed" &&
    result.error.kind === "command" &&
    result.error.reason === "invalid_request"
  ) {
    throw new Error(result.error.message);
  }
}

function directCreateHermesToolGatewayProfile(input: {
  readonly enabled: boolean;
  readonly sandboxName: string;
  readonly providerNames: readonly string[];
  readonly getBroker: () => {
    getHermesToolGatewayProviderName(sandboxName: string): string;
  };
}): { readonly hermesToolGateway?: ProviderPreparationInput["hermesToolGateway"] } {
  if (!input.enabled) return {};
  const providerName = input.getBroker().getHermesToolGatewayProviderName(input.sandboxName);
  return input.providerNames.includes(providerName) ? { hermesToolGateway: { providerName } } : {};
}

/**
 * Return the create-or-reuse step for one onboard run. The post-create retry
 * owner is installed once here and serves every call of the returned step.
 */
export function createSandboxWithBaseImageResolution(runtime: SandboxCreateOrchestrationRuntime) {
  const postCreateRecoveryRetryOwner = installPostCreateRecoveryRetryOwner();
  return async function createSandboxWithBaseImageResolution(
    baseImageResolutionContext: import("../base-image-resolution-flow").BaseImageResolutionContext,
    portableRuntimeContext: PortableOnboardRuntimeContext | null,
    computePlan: import("../compute/plan").OpenShellComputePlan,
    managedWorkloadRebuild: import("../workload/rebuild").ManagedWorkloadRebuildHandoff | null,
    tempManagedRuntime: boolean,
    tempManagedRuntimeCatalog: string | null,
    dashboardPortReservationScope: import("../dashboard-port").DashboardPortReservationScope,
    hermesApiPortReservationScope: import("../../agent/onboard").HermesApiPortReservationScope,
    gpu: ReturnType<typeof import("../../inference/nim").detectGpu>,
    model: string,
    provider: string,
    preferredInferenceApi: string | null = null,
    sandboxNameOverride: string | null = null,
    webSearchConfig: WebSearchConfig | null = null,
    enabledChannels: string[] | null = null,
    fromDockerfile: string | null = null,
    agent: AgentDefinition | null = null,
    controlUiPort: number | null = null,
    sandboxGpuConfig: SandboxGpuConfig | null = null,
    resourceProfile: import("../../resources-cmd").ResourceProfile | null = null,
    hermesToolGateways: string[] = [],
    hermesAuthMethod: HermesAuthMethod | null = null,
    inferenceRouteReservationAuthority: InferenceRouteReservationAuthority | null = null,
    createIntent: import("../types").SandboxCreateIntent | null = null,
    runVerifiedSandboxCreateEffects: import("../types").VerifiedSandboxCreateEffects | null = null,
    preparedBuildContext: PreparedSandboxBuildContext | null = null,
    allowRemovedImmutabilityStateRecord = false,
    fromImage: string | null = null,
    requestedExternalToolDisclosure: ToolDisclosure | null = null,
    switchyardRoutingConfigured = false,
  ) {
    const portableRuntimeAuthority = portableRuntimeContext?.authority ?? null;
    const {
      DASHBOARD_PORT,
      GATEWAY_NAME,
      GATEWAY_PORT,
      ROOT,
      SCRIPTS,
      agentDefs,
      agentOnboard,
      applyExtraProviderReconciliation,
      assessHost,
      baseImageResolutionFlow,
      cliDisplayName,
      completeOrdinaryOnboardSandboxCreation,
      confirmRecreateForSelectionDrift,
      createOnboardCreatedSandboxCompletion,
      createOnboardCreatedSandboxRegistration,
      createSandboxRecreateProtection,
      dashboardRuntime,
      dcodeAutoApprovalFlow,
      detectMessagingCredentialRotation,
      openShellGpuDiagnostics,
      ensureAgentFixedForward,
      ensureDashboardForward,
      filterEnabledChannelsByAgent,
      forwardObserver,
      formatSandboxAgentName,
      formatSandboxBuildEstimateNote,
      getDashboardForwardPort,
      readDcodeSelectionDrift,
      sandboxCommandExecutor,
      getDefaultSandboxNameForAgent,
      getDockerDriverGatewayStateDir,
      getHermesToolGatewayBroker,
      getRequestedSandboxAgentName,
      getSandboxAgentDrift,
      getSandboxRecreateObservation,
      getSandboxReuseState,
      getSandboxRuntimeRegistryFields,
      getSelectionDrift,
      hasSandboxGpuDrift,
      inferenceConfig,
      inspectSandboxForCreate,
      isLinuxDockerDriverGatewayEnabled,
      isNonInteractive,
      isRecreateSandbox,
      isWsl,
      managedWorkloadOnboard,
      messagingChannelSetup,
      normalizeHermesAuthMethod,
      normalizeHermesToolGatewaySelections,
      note,
      observabilityPolicy,
      onboardHermesDashboard,
      onboardSession,
      onboardSessionBootstrap,
      openshellArgv,
      path,
      planRegisteredExtraProviders,
      preparedDcodeRebuild,
      promptValidatedSandboxName,
      promptYesNoOrDefault,
      providerExistsInGateway,
      recreateJournal,
      registry,
      requiresSelectionRecreate,
      reserveCreateSandboxDashboardPort,
      resolveSandboxGpuConfig,
      runCaptureOpenshell,
      runOpenshell,
      runSandboxProviderPreDeleteCleanup,
      sandboxAgent,
      sandboxBuildPatchConfig,
      sandboxCancelRollback,
      sandboxCreateIntentResolver,
      sandboxGpuCreateFlow,
      sandboxLifecycle,
      sandboxMutationLock,
      sandboxRecreateTransaction,
      sandboxRegistryMetadata,
      sandboxReuse,
      shouldSkipPreRecreateBackup,
      sleepSeconds,
      step,
      stringSetsEqual,
      toolDisclosureFlow,
      applyMessagingProviders,
      usesManagedDcodeIdentity,
      validateName,
      verifyDirectSandboxGpu,
      waitForSandboxRecreateDeleteAbsence,
      wasSandboxDefault,
      updateReusedSandboxMetadata,
      getSandboxInferenceConfig,
      redact,
      openshellShellCommand,
      discloseInitialSandboxPolicy,
      compactText,
      runFile,
      dockerInfoFormat,
      runCapture,
    } = runtime;

    assertApfCreateIntent(createIntent);
    enabledChannels = validateProviderlessApfCreateInput(
      {
        createIntent,
        agent,
        model,
        provider,
        preferredInferenceApi,
        webSearchConfig,
        enabledChannels,
        hermesToolGateways,
      },
      sandboxAgent.assertProviderlessSandboxAgent,
    );
    assertProviderlessInterceptorEnvironment(
      createIntent?.apfInterceptorRequested === true,
      process.env,
    );
    step(6, 8, "Creating sandbox");
    const sandboxName = validateName(
      sandboxNameOverride ?? (await promptValidatedSandboxName(agent)),
      "sandbox name",
    );
    enforceRemovedImmutabilityMigrationBoundary(sandboxName, {
      allowStateRecord: allowRemovedImmutabilityStateRecord,
    });
    preparedDcodeRebuild.assertPreparedDcodeTarget(preparedBuildContext, agent, fromDockerfile);
    const effectiveAgent = sandboxAgent.getEffectiveSandboxAgent(agent);
    const requestedAgentName = getRequestedSandboxAgentName(effectiveAgent);
    const legacyDockerfilePath =
      effectiveAgent.dockerfilePath ??
      effectiveAgent.legacyPaths?.dockerfile ??
      path.join(ROOT, "Dockerfile");
    enabledChannels = filterEnabledChannelsByAgent(enabledChannels, agent);
    const effectiveSandboxGpuConfig =
      sandboxGpuConfig ?? resolveSandboxGpuConfig(gpu, { flag: null, device: null });
    const agentCreateInput = sandboxGpuCreateFlow.resolveAgentCreateInput(
      agent,
      isLinuxDockerDriverGatewayEnabled(),
    );
    const preparedCreateIntent = await sandboxCreateIntentResolver.resolvePortableLifecycle(
      {
        sandboxName,
        inferenceProvider: provider,
        enabledChannels,
        webSearchConfig,
        agent,
        sandboxGpuConfig: effectiveSandboxGpuConfig,
        resourceProfile,
        hermesToolGateways,
        ...(createIntent?.reuseRegisteredCredentials ? { reuseRegisteredCredentials: true } : {}),
        ...(createIntent?.policyTier !== undefined ? { policyTier: createIntent.policyTier } : {}),
      },
      {
        hermesPortable: agentCreateInput.hermesPortableLifecycle,
        requestedExtraProviders: createIntent?.extraProviders,
        resolvedIntent: createIntent?.resolved,
        planOrdinaryExtraProviders: () =>
          planRegisteredExtraProviders(GATEWAY_NAME, {
            runOpenshell,
            webSearchProvider: webSearchConfig?.provider ?? null,
          }),
      },
    );
    const resolvedCreateIntent = preparedCreateIntent.intent;
    sandboxReuse.bindHermesSwitchyardCreateEnvironment(
      resolvedCreateIntent.hermesSwitchyard,
      process.env,
    );
    const messagingCapabilities = preparedCreateIntent.messagingCapabilities;
    const manageDashboard = sandboxGpuCreateFlow.shouldManageHermesPortableDashboard(
      dashboardRuntime.shouldManageDashboardForAgent(agent),
      agent,
    );
    const isManagedDcodeAgent = usesManagedDcodeIdentity(agent?.name, fromDockerfile);
    const observeLoopbackForwardPorts = forwardObserver(sandboxName, "loopback");
    let effectivePort = 0,
      chatUiUrl = "",
      hermesApiPortReservationInput = {
        agentName: agent?.name,
        sandboxName,
        env: process.env,
        getSandbox: registry.getSandbox,
        observeForwardPorts: observeLoopbackForwardPorts,
        warn: (message: string) => console.warn(message),
      };
    if (manageDashboard) {
      const dashboardSelection = await reserveCreateSandboxDashboardPort({
        sandboxName,
        controlUiPort,
        chatUiUrlEnv: process.env.CHAT_UI_URL,
        persistedPort: registry.getSandbox(sandboxName)?.dashboardPort ?? null,
        agentForwardPort: dashboardRuntime.getAgentPrimaryForwardPort(agent, DASHBOARD_PORT),
        defaultPort: DASHBOARD_PORT,
        observeForwardPorts: forwardObserver(sandboxName),
        warn: (message: string) => console.warn(message),
      });
      ({ effectivePort, chatUiUrl } = dashboardSelection);
      dashboardPortReservationScope.current = dashboardSelection.reservation;
      dashboardPortReservationScope.deferOwnedForwardPort(effectivePort);
    }
    const hermesDashboardForwarding = onboardHermesDashboard.createHermesDashboardOnboardForwarding(
      {
        agentName: agent?.name,
        env: process.env,
        ensureForward: ensureAgentFixedForward,
        note,
        runOpenshell,
        getApiForwardPort: () => getDashboardForwardPort(chatUiUrl),
      },
    );
    const hermesDashboardState = hermesDashboardForwarding.resolveStateForPort(effectivePort);
    const { messagingTokenDefs, hasMessagingTokens } = messagingCapabilities;

    if (fromDockerfile && fromImage) {
      throw new Error("A custom Dockerfile and a user-supplied image cannot both be selected.");
    }
    const desiredToolDisclosure = fromImage
      ? requestedExternalToolDisclosure
      : (createIntent?.toolDisclosure ?? null);

    const toolDisclosurePlan = agentCreateInput.hermesPortableLifecycle
      ? toolDisclosureFlow.prepareHermesPortableToolDisclosure(createIntent?.toolDisclosure ?? null)
      : toolDisclosureFlow.prepareSandboxToolDisclosure(
          sandboxName,
          preparedBuildContext?.rebuildTarget?.fromDockerfile
            ? preparedBuildContext.stagedDockerfile
            : fromDockerfile,
          isRecreateSandbox(createIntent?.recreate),
          inspectSandboxForCreate,
          desiredToolDisclosure,
        );
    const {
      existingEntry,
      liveExists,
      toolDisclosureMigrationNeeded,
      toolDisclosureMigrationNote,
    } = toolDisclosurePlan;
    let { effectiveToolDisclosure } = toolDisclosurePlan;
    const observabilityDrift = observabilityPolicy.hasRegisteredDcodeObservabilityDrift(
      liveExists,
      isManagedDcodeAgent,
      existingEntry,
      createIntent?.observabilityEnabled,
    );
    const dcodeAutoApprovalPlan = dcodeAutoApprovalFlow.prepareDcodeAutoApprovalCreatePlan(
      {
        sandboxName,
        liveExists,
        managedDcodeAgent: isManagedDcodeAgent,
        registryEntry: existingEntry,
        requestedMode: createIntent?.dcodeAutoApprovalMode,
      },
      { error: console.error, exitProcess: (code) => process.exit(code) },
    );
    const envMessagingState =
      messagingChannelSetup.MessagingHostStateApplier.readPlanStateFromEnv();
    const plannedMessagingState =
      envMessagingState?.plan.sandboxName === sandboxName ? envMessagingState : undefined;
    let managedWorkloadRuntime: ReturnType<
      typeof managedWorkloadOnboard.createManagedWorkloadOnboardRuntime
    > | null = null;
    const requireManagedWorkloadRuntime = () => {
      if (managedWorkloadRuntime) return managedWorkloadRuntime;
      const externalImageSelection = fromImage
        ? managedWorkloadOnboard.prepareExternalImageForOnboard({
            computePlan,
            reference: fromImage,
            agentName: requestedAgentName,
            requestedToolDisclosure: requestedExternalToolDisclosure,
          })
        : null;
      if (externalImageSelection) {
        effectiveToolDisclosure = persistExternalImageToolDisclosure(
          externalImageSelection.toolDisclosure,
          onboardSession.updateSession,
        );
      }
      managedWorkloadRuntime = managedWorkloadOnboard.createManagedWorkloadOnboardRuntime(
        {
          computePlan,
          managedWorkloadRebuild,
          tempManagedRuntime,
          stockManagedRuntime: managedWorkloadOnboard.shouldActivateStockManagedRuntime({
            portableLifecycle: sandboxGpuCreateFlow.resolvePortableLifecycleMode(agent),
            hermesPortableLifecycle: agentCreateInput.hermesPortableLifecycle,
            agentName: requestedAgentName,
          }),
          tempManagedRuntimeCatalog,
          agentName: requestedAgentName,
          legacyDockerfilePath,
          customDockerfilePath:
            fromDockerfile ?? (preparedBuildContext ? preparedBuildContext.stagedDockerfile : null),
          preparedExternalImage: externalImageSelection?.workload ?? null,
          rootDir: ROOT,
          model,
          provider,
          preferredInferenceApi,
          endpointUrl: createIntent?.endpointUrl ?? null,
          localNimSelected: createIntent?.localNimSelected === true,
          registeredInferenceProviderAttachment:
            resolvedCreateIntent.registeredInferenceProviderAttachment,
          nativeLocalProviderAttachment: resolvedCreateIntent.nativeLocalProviderAttachment,
          nativeProvider: Boolean(
            resolvedCreateIntent.registeredInferenceProviderAttachment ||
            resolvedCreateIntent.nativeLocalProviderAttachment ||
            resolvedCreateIntent.nativeHostedProviderAttachment ||
            resolvedCreateIntent.nativeNvidiaProviderAttachment,
          ),
          startupProfile: {
            chatUiUrl,
            effectiveDashboardPort: effectivePort,
            manageDashboard,
            dashboardBindAddress: process.env.NEMOCLAW_DASHBOARD_BIND,
            wslExposure: requestedAgentName === "openclaw" && isWsl(),
            hermesDashboardState,
            webSearch: webSearchConfig,
            toolDisclosure: effectiveToolDisclosure,
            hermesToolGateways,
            messagingPlan: plannedMessagingState?.plan ?? null,
            dcodeAutoApprovalMode: dcodeAutoApprovalPlan.mode,
            observabilityEnabled: createIntent?.observabilityEnabled === true,
            environment: process.env,
          },
          note,
          fallbackBuildEstimate: () =>
            process.env.NEMOCLAW_IGNORE_RUNTIME_RESOURCES === "1"
              ? null
              : formatSandboxBuildEstimateNote(assessHost()),
        },
        {
          resolveAgentInferenceApi: inferenceConfig.resolveAgentInferenceApi,
          getSandboxInferenceConfig,
        },
      );
      return managedWorkloadRuntime;
    };
    const ensurePreparedSandboxWorkload = () => {
      const runtime = requireManagedWorkloadRuntime();
      return agentCreateInput.hermesPortableLifecycle
        ? managedWorkloadOnboard.prepareHermesPortableSandboxWorkloadForLifecycle(
            runtime,
            legacyDockerfilePath,
          )
        : managedWorkloadOnboard.prepareSandboxWorkloadForPortableLifecycle(
            runtime,
            sandboxGpuCreateFlow.resolvePortableLifecycleMode(agent),
            switchyardRoutingConfigured,
          );
    };
    const prepareManagedStateVolumeLifecycle = (
      workload: Awaited<ReturnType<typeof ensurePreparedSandboxWorkload>>,
    ) => {
      const managedStateRoots =
        workload.source.kind === "managed-image"
          ? managedStartupStateRoots({
              agent: workload.source.contract.agent,
              sandboxName,
              agentIdentity: managedImageRuntimeIdentity(workload.source.contract.agent),
            })
          : [];
      return managedWorkloadOnboard.createManagedStateVolumeOnboardLifecycle({
        roots: managedStateRoots,
        runtimeProvider: requireManagedWorkloadRuntime().runtimeProvider,
        workspace: process.env.OPENSHELL_WORKSPACE || "default",
      });
    };
    const finalizeRecreatedSourceVolumes = (
      sourceConfirmedAbsent: boolean,
      sourceEntry: SandboxEntry | null,
      targetStateRoots: readonly ManagedStartupStateRoot[],
    ) =>
      finalizeRecreatedSourceStateVolumes(
        {
          sandboxName,
          sourceConfirmedAbsent,
          sourceEntry,
          targetStateRoots,
        },
        {
          normalizeRuntimeProviderIdentity: managedWorkloadOnboard.normalizeRuntimeProviderIdentity,
          removeManagedAgentStateVolumes: (context) =>
            removeManagedAgentStateVolumes(context, {
              runtimeProvider: requireManagedWorkloadRuntime().runtimeProvider ?? undefined,
            }),
          removeSourceRegistryEntry: sandboxLifecycle.removeSandboxUnlessSessionReservation,
          note,
          warn: (message) => console.warn(message),
          redact,
        },
      );
    await validatePortableManagedWorkloadSelection({
      portableLifecycle: agentCreateInput.portableLifecycle,
      selectionNeedsValidation: tempManagedRuntime || managedWorkloadRebuild !== null,
      prepareWorkload: ensurePreparedSandboxWorkload,
    });
    const apfInterceptorRequested = createIntent?.apfInterceptorRequested === true;
    let capturedRebuildPolicySource:
      | { readonly document: string; readonly providers: readonly string[] }
      | null
      | undefined;
    const captureRebuildPolicySource = () => {
      if (capturedRebuildPolicySource !== undefined) return capturedRebuildPolicySource;
      if (!createIntent?.rebuildPolicySourcePath) {
        capturedRebuildPolicySource = null;
        return capturedRebuildPolicySource;
      }
      capturedRebuildPolicySource = readValidatedRebuildPolicySource(
        createIntent.rebuildPolicySourcePath,
      );
      return capturedRebuildPolicySource;
    };
    let verifiedCreateBoundary: VerifiedSandboxCreateBoundary | null = null;
    let pendingCreateIdentity: PendingSandboxCreateIdentity | null = null;
    let admittedCreateReservation: QualifiedPendingSandboxCreateReservation | null = null;
    let createEffectsFinalized = false;
    const createCheckpointSession = onboardSession.loadSession();
    const effectiveMessagingConfig =
      getMessagingChannelConfigFromPlan(plannedMessagingState?.plan) ??
      getStoredMessagingChannelConfig(sandboxName, createCheckpointSession);
    const effectiveMessagingAgent = plannedMessagingState?.plan?.agent ?? effectiveAgent.name;
    const openingPendingCreateIdentity = pendingVerifiedCreateCheckpointForSession({
      sandboxName,
      gatewayName: GATEWAY_NAME,
      liveExists,
      entry: existingEntry,
      session: createCheckpointSession,
      request: createIntent?.recreateTransaction,
    });
    const revalidateSandboxIdentity = (sandboxIsLive: boolean, operation: string): void => {
      if (sandboxIsLive && !createEffectsFinalized && verifiedCreateBoundary) {
        revalidateVerifiedCreateIdentity(requireVerifiedCreateBoundary(), operation);
      }
    };
    const recreateRegistryEntry = readSandboxRecreateRegistryEntry({
      sandboxName,
      recreateTransaction: Boolean(createIntent?.recreateTransaction),
      existingEntry,
      readRegistry: registry.getSandbox,
    });
    const recreateGatewayAuthority = selectRecreateGatewayAuthority(
      Boolean(createIntent?.recreateTransaction),
      { sandboxName, gatewayName: GATEWAY_NAME, gatewayPort: GATEWAY_PORT },
    );
    let recreateRuntime:
      | import("../sandbox-recreate-transaction").SandboxRecreateRuntime
      | OwnedSandboxRecreateRuntime = sandboxRecreateTransaction.createSandboxRecreateRuntime(
      onboardSession,
      createIntent?.recreateTransaction,
      sandboxName,
      GATEWAY_NAME,
      recreateRegistryEntry,
      getSandboxRecreateObservation,
      note,
      () => registry.getSandbox(sandboxName),
      recreateGatewayAuthority?.revalidate,
    );
    const acceptedTargetPendingIdentity = readAcceptedPendingVerifiedCreate({
      acceptedTarget: recreateRuntime.acceptedTarget,
      openingCheckpoint: openingPendingCreateIdentity,
      sandboxName,
      readEntry: () => registry.getSandbox(sandboxName),
    });
    const resumingVerifiedCreate = acceptedTargetPendingIdentity !== null;
    const getCreatedSandboxRuntimeFields = () =>
      agentCreateInput.hermesPortableLifecycle
        ? sandboxRegistryMetadata.getHermesPortableSandboxRuntimeRegistryFields(
            effectiveSandboxGpuConfig,
            HERMES_PORTABLE_OPENSHELL_VERSION,
          )
        : getSandboxRuntimeRegistryFields(effectiveSandboxGpuConfig);
    const createCleanupAuthority = resolvePendingCreateCleanupAuthority(
      acceptedTargetPendingIdentity,
      {
        openshellDriver: getCreatedSandboxRuntimeFields().openshellDriver,
        agent: requestedAgentName,
        hostMounts: resolvedCreateIntent.hostMounts ?? [],
      },
    );
    const resumedRestoreSnapshot = prepareOnboardSnapshotRestore(
      sandboxName,
      requestedAgentName,
      acceptedTargetPendingIdentity?.restoreSnapshot?.backupPath,
      acceptedTargetPendingIdentity?.restoreSnapshot,
    ).restoreSnapshot;
    const openshellGatewayStateDir = recordedOpenShellGatewayStateDir(
      getDockerDriverGatewayStateDir,
      acceptedTargetPendingIdentity,
    );
    const restoreReusedSandboxDashboard = async (selectionVerified: boolean): Promise<void> => {
      ({ chatUiUrl } = await sandboxReuse.restoreReusedSandboxDashboardState({
        sandboxName,
        chatUiUrl,
        env: process.env,
        agent,
        model,
        provider,
        selectionVerified,
        sandboxGpuConfig: effectiveSandboxGpuConfig,
        gatewayName: GATEWAY_NAME,
        gatewayPort: GATEWAY_PORT,
        manageDashboard,
        ensureDashboardForward,
        hermesDashboardForwarding,
        updateReusedSandboxMetadata,
        releaseDashboardPort: dashboardPortReservationScope.release,
        revalidateSandboxIdentity: (operation) => revalidateSandboxIdentity(true, operation),
        cliName: cliName(),
      }));
    };
    if (recreateRuntime.acceptedTarget && !resumingVerifiedCreate) {
      await restoreReusedSandboxDashboard(true);
      return sandboxName;
    }
    // #4614: capture default AFTER prune so a stale registry row isn't read as a live sandbox.
    const sandboxWasLiveDefault =
      liveExists && wasSandboxDefault(registry.getDefault(), sandboxName);

    let pendingStateRestore: BackupResult | null = null;
    let notReadyRecreateInProgress = false;
    const customOpenClawImage =
      Boolean(fromDockerfile || fromImage) && getRequestedSandboxAgentName(agent) === "openclaw";
    const recreateProtection = createSandboxRecreateProtection({
      sandboxName,
      sandboxEntry: existingEntry,
      getSandbox: registry.getSandbox,
      note,
    });
    const backupSourceObservation = () => getSandboxRecreateObservation(sandboxName, GATEWAY_NAME);
    const abortFailedRecreateBackup = (
      expectedEntry: SandboxEntry | null,
      source: ReturnType<typeof backupSourceObservation>,
    ): never => {
      let sourceUnchanged = false;
      try {
        const current = backupSourceObservation();
        sourceUnchanged =
          expectedEntry !== null &&
          expectedEntry.pendingRouteReservation !== true &&
          isDeepStrictEqual(registry.getSandbox(sandboxName), expectedEntry) &&
          source.state === "ready" &&
          current.state === "ready" &&
          Boolean(source.liveIdentityFingerprint) &&
          current.liveIdentityFingerprint === source.liveIdentityFingerprint;
        if (sourceUnchanged) {
          if ("abandon" in recreateRuntime) recreateRuntime.abandon();
          else if (createIntent?.recreateTransaction) {
            onboardSession.updateSession((session) => {
              sandboxRecreateTransaction.abandonSandboxRecreateTransaction(
                session,
                createIntent.recreateTransaction!.id,
              );
              return session;
            });
          }
        }
      } catch {
        sourceUnchanged = false;
      }
      if (sourceUnchanged) {
        console.error(`  Existing sandbox '${sandboxName}' remains registered and available.`);
        console.error(
          `  If the failure names a credential-bearing file, run '${cliName()} ${sandboxName} connect' to remove or relocate its sensitive content, then retry onboarding.`,
        );
      } else {
        console.error(
          `  Sandbox '${sandboxName}' changed during backup failure; its recreate journal needs recovery before another onboarding attempt.`,
        );
      }
      console.error(
        "  Set NEMOCLAW_RECREATE_WITHOUT_BACKUP=1 only if losing workspace state is acceptable.",
      );
      process.exit(1);
    };
    let reconcileOpenClawInference = false;
    const openRecreateJournal = (): OwnedSandboxRecreateRuntime =>
      recreateJournal.openOnboardRecreateJournal({
        ...(reconcileOpenClawInference ? { reconcileOpenClawInference: true as const } : {}),
        target: {
          sandboxName,
          gatewayName: GATEWAY_NAME,
          gatewayPort: GATEWAY_PORT,
        },
        agentName: getRequestedSandboxAgentName(agent) || "openclaw",
        note,
        observe: (probeTarget) =>
          getSandboxRecreateObservation(probeTarget.sandboxName, probeTarget.gatewayName),
        intent: {
          agent: getRequestedSandboxAgentName(agent) || null,
          fromDockerfile: fromDockerfile ?? null,
          fromImage,
          provider: provider ?? null,
          model: model ?? null,
          preferredInferenceApi: preferredInferenceApi ?? null,
          sandboxGpuConfig: effectiveSandboxGpuConfig ?? null,
          gatewayName: GATEWAY_NAME,
          gatewayPort: GATEWAY_PORT,
          toolDisclosure: effectiveToolDisclosure,
          dcodeAutoApprovalMode: createIntent?.dcodeAutoApprovalMode ?? null,
          observabilityEnabled: createIntent?.observabilityEnabled === true,
          ...sandboxReuse.hermesSwitchyardRoutingCreateIntentFields(
            getRequestedSandboxAgentName(agent),
            process.env,
          ),
        },
      });
    let pendingStateRestoreBackupPath: string | null = resumedRestoreSnapshot?.backupPath ?? null,
      preparedSandboxWorkload!: Awaited<ReturnType<typeof ensurePreparedSandboxWorkload>>,
      managedStateVolumeLifecycle!: ReturnType<typeof prepareManagedStateVolumeLifecycle>;
    if (fromImage && !liveExists && existingEntry) {
      requireManagedWorkloadRuntime();
    }
    if (!liveExists && existingEntry)
      ({ runtime: recreateRuntime, backupPath: pendingStateRestoreBackupPath } =
        recreateProtection.selectJournalBoundPreUpgradeBackup({
          runtime: recreateRuntime,
          openJournal: createIntent?.recreateTransaction ? null : openRecreateJournal,
          gatewayName: GATEWAY_NAME,
          gatewayPort: GATEWAY_PORT,
          readRegistryEntry: () => registry.getSandbox(sandboxName),
          observe: () => getSandboxRecreateObservation(sandboxName, GATEWAY_NAME),
        }));

    if (
      shouldInspectExistingSandbox({
        liveExists,
        portableLifecycle: agentCreateInput.hermesPortableLifecycle,
        resumingVerifiedCreate,
      })
    ) {
      const existingSandboxState = getSandboxReuseState(sandboxName);
      sandboxReuse.assertHermesSwitchyardRoutingReusable({
        agentName: getRequestedSandboxAgentName(agent),
        entry: registry.getSandbox(sandboxName),
        env: process.env,
        recreate: isRecreateSandbox(createIntent?.recreate),
        sandboxState: existingSandboxState,
        reservationSessionId: inferenceRouteReservationAuthority?.sessionId,
      });
      const agentDrift = getSandboxAgentDrift(sandboxName, requestedAgentName);
      let recreateForAgentDrift = agentDrift.changed && isRecreateSandbox(createIntent?.recreate);

      if (agentDrift.changed && !isRecreateSandbox(createIntent?.recreate)) {
        console.log(
          `  Sandbox '${sandboxName}' already exists as ${formatSandboxAgentName(agentDrift.existingAgentName)}.`,
        );
        console.log(
          `  ${cliDisplayName()} is onboarding ${formatSandboxAgentName(agentDrift.requestedAgentName)} for this sandbox name.`,
        );
        console.log(
          "  Side-by-side agents are supported, but each sandbox name has one agent type.",
        );
        if (isNonInteractive()) {
          console.error(
            `  Aborting: choose a different name or set NEMOCLAW_RECREATE_SANDBOX=1 to recreate '${sandboxName}'.`,
          );
          console.error(
            `  Example: ${cliName()} onboard --name ${getDefaultSandboxNameForAgent(agent)}`,
          );
          process.exit(1);
        }
        if (
          await promptYesNoOrDefault(
            `  Delete and recreate '${sandboxName}' as ${formatSandboxAgentName(agentDrift.requestedAgentName)}?`,
            null,
            false,
          )
        ) {
          recreateForAgentDrift = true;
        } else {
          console.error("  Aborted. Existing sandbox left unchanged.");
          console.error(
            `  Re-run with a different name, for example: ${cliName()} onboard --name ${getDefaultSandboxNameForAgent(agent)}`,
          );
          process.exit(1);
        }
      }

      // Check whether messaging providers are missing from the gateway. Only
      // force recreation when at least one required provider doesn't exist yet —
      // this avoids destroying sandboxes already created with provider attachments.
      const providerExistence = await Promise.all(
        messagingTokenDefs.map(async ({ name, token }) => ({
          token,
          exists: token ? await providerExistsInGateway(name) : true,
        })),
      );
      const needsProviderMigration =
        hasMessagingTokens && providerExistence.some(({ token, exists }) => token && !exists);
      const existingSandboxEntry = registry.getSandbox(sandboxName);
      const selectionDrift = isManagedDcodeAgent
        ? await readManagedDcodeCreateSelectionDrift(
            {
              sandboxName,
              provider,
              model,
              preferredInferenceApi,
              createIntent,
              nativeLocalProviderAttachment: resolvedCreateIntent.nativeLocalProviderAttachment,
              nativeProvider: Boolean(
                existingSandboxEntry?.registeredInferenceProviderAttachment ||
                existingSandboxEntry?.nativeLocalProviderAttachment ||
                existingSandboxEntry?.nativeHostedProviderAttachment ||
                existingSandboxEntry?.nativeNvidiaProviderAttachment,
              ),
            },
            readDcodeSelectionDrift,
          )
        : getSelectionDrift(sandboxName, provider, model, { runOpenshell });
      const actionableSelectionDrift = requiresSelectionRecreate(
        selectionDrift,
        isManagedDcodeAgent,
      );
      const sandboxGpuDrift = hasSandboxGpuDrift(sandboxName, effectiveSandboxGpuConfig);
      const externalImageDrift = await confirmExternalImageSelection({
        sandboxName,
        requestedReference: fromImage,
        existingState: existingSandboxState,
        existingWorkload: existingSandboxEntry?.workload,
        recreate: isRecreateSandbox(createIntent?.recreate),
        nonInteractive: isNonInteractive(),
        matches: managedWorkloadOnboard.externalImageWorkloadMatches,
        prompt: promptYesNoOrDefault,
        error: console.error,
        exitProcess: process.exit,
      });
      const recordedHermesToolGateways = normalizeHermesToolGatewaySelections(
        existingSandboxEntry?.hermesToolGateways,
      );
      const hermesToolGatewayDrift = !stringSetsEqual(
        recordedHermesToolGateways,
        hermesToolGateways,
      );
      const hermesDashboardDrift = onboardHermesDashboard.hasHermesDashboardDrift({
        agentName: agent?.name,
        existing: existingSandboxEntry,
        state: hermesDashboardState,
      });

      // Detect whether any messaging credential has been rotated since the
      // sandbox was created. Provider credentials are resolved once at sandbox
      // startup, so a rotated token requires a rebuild to take effect.
      const credentialRotation = hasMessagingTokens
        ? detectMessagingCredentialRotation(sandboxName, messagingTokenDefs)
        : { changed: false, changedProviders: [] };

      if (
        !isRecreateSandbox(createIntent?.recreate) &&
        !recreateForAgentDrift &&
        !needsProviderMigration &&
        !sandboxGpuDrift &&
        !credentialRotation.changed &&
        !hermesToolGatewayDrift &&
        !hermesDashboardDrift &&
        !externalImageDrift &&
        !toolDisclosureMigrationNeeded &&
        !observabilityDrift &&
        !dcodeAutoApprovalPlan.hasDrift
      ) {
        // Guard against reusing a CPU-only sandbox when GPU passthrough is enabled.
        // Placed before the non-interactive / interactive split so all reuse
        // paths are covered (interactive prompt, non-interactive ready, unknown drift).
        // Note: legacy registries had gpuEnabled always true (bug fixed in this PR),
        // so gpuEnabled=true on a legacy entry doesn't guarantee GPU support.
        // The gateway Docker-inspect check (above) catches legacy CPU-only gateways
        // before we reach this point, so a legacy sandbox behind a verified GPU
        // gateway is safe to reuse — the sandbox will be recreated if needed.
        if (effectiveSandboxGpuConfig.sandboxGpuEnabled) {
          const entry = registry.getSandbox(sandboxName);
          if (entry && !entry.gpuEnabled) {
            console.error(
              `  Sandbox '${sandboxName}' exists but was created without GPU passthrough.`,
            );
            console.error(
              "  Pass --recreate-sandbox to recreate with GPU, or destroy and re-onboard:",
            );
            console.error(`    nemoclaw onboard --recreate-sandbox`);
            process.exit(1);
          }
        }

        if (isNonInteractive()) {
          if (existingSandboxState === "ready") {
            if (actionableSelectionDrift) {
              note("  [non-interactive] Recreating sandbox due to provider/model drift.");
            } else {
              revalidateSandboxIdentity(true, `reusing sandbox '${sandboxName}'`);
              // Apply messaging providers even on reuse so credential changes take
              // effect without requiring a full sandbox recreation.
              await applyMessagingProviders(messagingTokenDefs, {
                revalidateSandboxIdentity: (operation) =>
                  revalidateSandboxIdentity(true, operation),
              });
              if (selectionDrift.unknown) {
                note(
                  "  [non-interactive] Existing provider/model selection is unreadable; reusing sandbox.",
                );
                note(
                  "  [non-interactive] Set NEMOCLAW_RECREATE_SANDBOX=1 (or --recreate-sandbox) to force recreation.",
                );
              } else {
                note(
                  `  [non-interactive] Sandbox '${sandboxName}' exists and is ready — reusing it`,
                );
                note(
                  "  Pass --recreate-sandbox or set NEMOCLAW_RECREATE_SANDBOX=1 to force recreation.",
                );
              }
              await restoreReusedSandboxDashboard(!selectionDrift.unknown);
              return sandboxName;
            }
          } else {
            notReadyRecreateInProgress = true;
            const outcome = recreateProtection.resolveNotReadyOutcome();
            if (outcome.kind === "blocked") {
              for (const hint of outcome.hints) console.error(hint);
              process.exit(1);
            }
            pendingStateRestoreBackupPath = outcome.restoreBackupPath;
          }
        } else if (existingSandboxState === "ready") {
          if (actionableSelectionDrift) {
            const confirmed = await confirmRecreateForSelectionDrift(
              sandboxName,
              selectionDrift,
              selectionDrift.requestedProvider ?? provider,
              selectionDrift.requestedModel ?? model,
            );
            if (!confirmed) {
              console.error("  Aborted. Existing sandbox left unchanged.");
              process.exit(1);
            }
          } else {
            console.log(`  Sandbox '${sandboxName}' already exists.`);
            console.log("  Choosing 'n' will delete the existing sandbox and create a new one.");
            if (await promptYesNoOrDefault("  Reuse existing sandbox?", null, true)) {
              revalidateSandboxIdentity(true, `reusing sandbox '${sandboxName}'`);
              await applyMessagingProviders(messagingTokenDefs, {
                revalidateSandboxIdentity: (operation) =>
                  revalidateSandboxIdentity(true, operation),
              });
              await restoreReusedSandboxDashboard(!selectionDrift.unknown);
              return sandboxName;
            }
          }
        } else {
          console.log(`  Sandbox '${sandboxName}' exists but is not ready.`);
          console.log("  Selecting 'n' will abort onboarding.");
          if (!(await promptYesNoOrDefault("  Delete it and create a new one?", null, true))) {
            console.log("  Aborting onboarding.");
            process.exit(1);
          }
        }
      }

      if (credentialRotation.changed && existingSandboxState === "ready") {
        const rotatedNames = credentialRotation.changedProviders.join(", ");
        console.log(`  Messaging credential(s) rotated: ${rotatedNames}`);
        console.log("  Rebuilding sandbox to propagate new credentials to the L7 proxy...");
        if (!shouldSkipPreRecreateBackup(process.env)) {
          const expectedEntry = registry.getSandbox(sandboxName);
          const source = backupSourceObservation();
          const result = recreateProtection.backup();
          if (!result.ok) {
            abortFailedRecreateBackup(expectedEntry, source);
          }
          pendingStateRestore = result.backup;
        }
      }
      reportSandboxRecreateReason(
        {
          sandboxName,
          recreateForAgentDrift,
          existingAgentName: agentDrift.existingAgentName,
          requestedAgentName: agentDrift.requestedAgentName,
          needsProviderMigration,
          actionableSelectionDrift,
          sandboxGpuDrift,
          hermesToolGatewayDrift,
          hermesDashboardDrift,
          observabilityDrift,
          dcodeAutoApprovalDrift: dcodeAutoApprovalPlan.hasDrift,
          toolDisclosureMigrationNote,
          credentialRotationChanged: credentialRotation.changed,
          existingSandboxState,
        },
        { formatSandboxAgentName, note },
      );
      if (externalImageDrift) {
        note("  Recreating sandbox because the requested external image digest changed.");
      }
      // Resolve and validate immutable workload authority before opening a recreate journal or
      // mutating a live sandbox.
      preparedSandboxWorkload = await ensurePreparedSandboxWorkload();
      await hermesApiPortReservationScope.selectAndReserve(hermesApiPortReservationInput);
      reconcileOpenClawInference = shouldReconcileRestoredSelection(
        getRequestedSandboxAgentName(agent),
        Boolean(fromDockerfile || fromImage),
        isRecreateSandbox(false),
        selectionDrift,
      );
      if (!createIntent?.recreateTransaction) recreateRuntime = openRecreateJournal();
      if (recreateRuntime.acceptedTarget) {
        if ("complete" in recreateRuntime) recreateRuntime.complete();
        await restoreReusedSandboxDashboard(true);
        return sandboxName;
      }
      const previousEntry: SandboxEntry | null = registry.getSandbox(sandboxName);
      baseImageResolutionFlow.captureBaseResolution(
        baseImageResolutionContext,
        previousEntry?.imageTag,
        previousEntry?.openshellDriver,
      );
      const noRestorePending =
        pendingStateRestore === null && pendingStateRestoreBackupPath === null;
      if (
        noRestorePending &&
        !notReadyRecreateInProgress &&
        !shouldSkipPreRecreateBackup(process.env)
      ) {
        note("  Backing up workspace state before recreating sandbox...");
        const expectedEntry = registry.getSandbox(sandboxName);
        const source = backupSourceObservation();
        const result = recreateProtection.backup();
        if (!result.ok) {
          abortFailedRecreateBackup(expectedEntry, source);
        }
        pendingStateRestore = result.backup;
      }

      recreateProtection.preflightDeepAgentsConfigPreservation(
        pendingStateRestore?.manifest?.backupPath ?? pendingStateRestoreBackupPath,
        {
          agentName: getRequestedSandboxAgentName(agent),
          customImage: Boolean(fromDockerfile || fromImage),
          freshSelection: createIntent?.recreateTransaction?.freshSelection === true,
          selectionChanged: reconcileOpenClawInference,
          recordedSelection:
            onboardSession.loadSession()?.checkpoint?.sandboxRecreate
              ?.reconcileOpenClawInference === true,
        },
      );

      // Parse and freeze the rebuild policy while the source sandbox is still
      // intact. A malformed or raced policy must not fail after deletion.
      managedStateVolumeLifecycle = prepareManagedStateVolumeLifecycle(preparedSandboxWorkload);
      note(`  Deleting and recreating sandbox '${sandboxName}'...`);

      revalidateSandboxIdentity(true, `recreating sandbox '${sandboxName}'`);
      if (
        beginRecreateDeleteAfterPolicyPreflight({
          capturePolicySource: captureRebuildPolicySource,
          beginDelete: () =>
            recreateRuntime.beginDelete(reconcileOpenClawInference ? true : undefined),
        }) === "source"
      ) {
        await runAuthorityBoundProviderCleanup({
          sandboxName,
          revalidateSandboxIdentity: (operation) => revalidateSandboxIdentity(true, operation),
          runProviderPreDeleteCleanup: runSandboxProviderPreDeleteCleanup,
          runOpenshell,
          redact,
        });
        revalidateSandboxIdentity(true, `deleting sandbox '${sandboxName}'`);
        await deleteJournaledRecreateSource({
          runtime: recreateRuntime,
          sandboxName,
          gatewayName: GATEWAY_NAME,
          runOpenshell,
        });
        if (
          !waitForSandboxRecreateDeleteAbsence(
            sandboxName,
            recreateRuntime.journaledGatewayName ?? GATEWAY_NAME,
            note,
          )
        )
          throw new Error(
            `Cannot continue sandbox '${sandboxName}' recreation: OpenShell did not confirm explicit source absence after delete.`,
          );
      }
      recreateRuntime.confirmDeleted();
      // Keep the source route published through every pre-delete check. A failure
      // before confirmed deletion must leave the live source route untouched.
      await createIntent?.reservePublishedRouteAfterBackup?.();
      finalizeRecreatedSourceVolumes(true, previousEntry, managedStateVolumeLifecycle.roots);
      await Promise.all([
        dashboardPortReservationScope.rebindAfterOwnedForwardDelete(),
        hermesApiPortReservationScope.rebindAfterOwnedForwardDelete(hermesApiPortReservationInput),
      ]);
    }
    if (resumingVerifiedCreate) {
      await hermesApiPortReservationScope.selectAndReserve(hermesApiPortReservationInput);
      preparedSandboxWorkload = await ensurePreparedSandboxWorkload();
      managedStateVolumeLifecycle = prepareManagedStateVolumeLifecycle(preparedSandboxWorkload);
    } else if (!liveExists || agentCreateInput.hermesPortableLifecycle) {
      await hermesApiPortReservationScope.selectAndReserve(hermesApiPortReservationInput);
      preparedSandboxWorkload = await ensurePreparedSandboxWorkload();
      managedStateVolumeLifecycle = prepareManagedStateVolumeLifecycle(preparedSandboxWorkload);
      finalizeRecreatedSourceVolumes(!liveExists, existingEntry, managedStateVolumeLifecycle.roots);
    }
    if (!liveExists && existingEntry) {
      await createIntent?.reservePublishedRouteAfterBackup?.();
    }
    runForNewSandboxCreate(resumingVerifiedCreate, () => {
      revalidateSandboxIdentity(false, `creating sandbox '${sandboxName}'`);
      sandboxCreatePlanMaterialization.applyOrdinaryExtraProviderReconciliation(
        agentCreateInput.hermesPortableLifecycle,
        () => {
          revalidateSandboxIdentity(false, `updating providers for sandbox '${sandboxName}'`);
          applyExtraProviderReconciliation({
            extraProviders: resolvedCreateIntent.extraProviders,
            staleExtraProviders: resolvedCreateIntent.staleExtraProviders ?? [],
          });
        },
      );
    });
    const preparedOnboardLaunch =
      await managedWorkloadOnboard.prepareSelectedOnboardSandboxWorkloadLaunch(
        agentCreateInput.hermesPortableLifecycle,
        () =>
          managedWorkloadOnboard.prepareHermesPortableOnboardSandboxLaunch({
            intent: resolvedCreateIntent,
            fromRef:
              preparedSandboxWorkload.source.kind === "legacy-dockerfile"
                ? preparedSandboxWorkload.source.dockerfilePath
                : "",
            launchInput: {
              agent,
              observabilityEnabled: false,
              chatUiUrl: "",
              sandboxName,
              env: process.env,
              extraPlaceholderKeys: resolvedCreateIntent.extraPlaceholderKeys,
              getDashboardForwardPort,
              hermesDashboardState: { enabled: false, config: null },
              hermesApiPort: null,
              manageDashboard: false,
              openshellShellCommand,
              openshellArgv,
            },
            gpuConfig: effectiveSandboxGpuConfig,
          }),
        () =>
          managedWorkloadOnboard.prepareOnboardSandboxWorkloadLaunch({
            runtime: requireManagedWorkloadRuntime(),
            workload: preparedSandboxWorkload,
            legacy: {
              preparedBuildContext,
              agent,
              fromDockerfile,
              createAgentSandbox: (selectedAgent) =>
                baseImageResolutionFlow.createAgentSandboxWithResolution(
                  baseImageResolutionContext,
                  selectedAgent,
                  agentOnboard.createAgentSandbox,
                ),
              resolvePatchInput: () => ({
                preparedBuildContext,
                agent,
                fromDockerfile,
                model,
                chatUiUrl,
                provider,
                endpointUrl:
                  resolvedCreateIntent.nativeLocalProviderAttachment?.endpointUrl ??
                  createIntent?.endpointUrl ??
                  null,
                nativeProvider: Boolean(
                  resolvedCreateIntent.registeredInferenceProviderAttachment ||
                  resolvedCreateIntent.nativeLocalProviderAttachment ||
                  resolvedCreateIntent.nativeHostedProviderAttachment ||
                  resolvedCreateIntent.nativeNvidiaProviderAttachment,
                ),
                compatibleEndpointReasoning: createIntent?.compatibleEndpointReasoning,
                preferredInferenceApi,
                webSearchConfig,
                toolDisclosure: effectiveToolDisclosure,
                ...(isManagedDcodeAgent
                  ? { dcodeAutoApprovalMode: dcodeAutoApprovalPlan.mode }
                  : {}),
                hermesToolGateways,
                sandboxGpuConfig: effectiveSandboxGpuConfig,
                ...baseImageResolutionFlow.getBaseImageResolutionPatchOptions(
                  baseImageResolutionContext,
                ),
                gatewayPort: GATEWAY_PORT,
              }),
            },
            plan: {
              intent: resolvedCreateIntent,
              portableLifecycle: agentCreateInput.portableLifecycle,
              policylessCreate: apfInterceptorRequested,
              deferSandboxEffectsUntilIdentityVerification:
                createIntent?.deferSandboxEffectsUntilIdentityVerification === true,
              skipProviderEffects: resumingVerifiedCreate,
              rebindMessagingTokenDefs: async () => {
                revalidateSandboxIdentity(
                  false,
                  `registering credentials for sandbox '${sandboxName}'`,
                );
                return (
                  await sandboxCreateIntentResolver.rebind(
                    {
                      sandboxName,
                      enabledChannels,
                      webSearchConfig,
                      agent,
                      ...(createIntent?.reuseRegisteredCredentials
                        ? { reuseRegisteredCredentials: true }
                        : {}),
                    },
                    resolvedCreateIntent,
                  )
                ).messagingTokenDefs;
              },
              upsertMessagingProviders: (tokenDefs, options) =>
                applyMessagingProviders(tokenDefs, {
                  ...options,
                  revalidateSandboxIdentity: (operation) =>
                    (
                      options.revalidateSandboxIdentity ??
                      ((targetOperation) => revalidateSandboxIdentity(false, targetOperation))
                    )(operation),
                }),
              getHermesToolGatewayProviderName: (targetSandbox) =>
                getHermesToolGatewayBroker().getHermesToolGatewayProviderName(targetSandbox),
              discloseInitialSandboxPolicy,
            },
            launchInput: {
              agent,
              observabilityEnabled: createIntent?.observabilityEnabled === true,
              chatUiUrl,
              sandboxName,
              env: process.env,
              extraPlaceholderKeys: resolvedCreateIntent.extraPlaceholderKeys,
              getDashboardForwardPort,
              hermesDashboardState: agentCreateInput.hermesPortableLifecycle
                ? { enabled: false, config: null }
                : hermesDashboardState,
              hermesApiPort: hermesApiPortReservationScope.effectivePort,
              manageDashboard,
              managedBootstrapIdentity:
                acceptedTargetPendingIdentity?.managedBootstrapIdentity ?? null,
              openshellShellCommand,
              openshellArgv,
            },
            plannedMessagingPlan: plannedMessagingState?.plan ?? null,
            messagingConfig: effectiveMessagingConfig,
            gpu: {
              provider,
              config: effectiveSandboxGpuConfig,
              dockerDriverGateway: agentCreateInput.dockerDriverGateway,
              gatewayPort: GATEWAY_PORT,
            },
            dependencies: {
              materializeSandboxCreatePlan: (input) =>
                managedStateVolumeLifecycle.materializeSandboxCreatePlan(
                  input,
                  sandboxCreatePlanMaterialization.materializeSandboxCreatePlan,
                ),
              prepareSandboxBuildPatchConfig:
                sandboxBuildPatchConfig.prepareSandboxBuildPatchConfig,
            },
          }),
      );
    const {
      initialSandboxPolicy: materializedInitialSandboxPolicy,
      messagingProviders,
      gpuRoutePlan,
      compatibilityPolicyPath,
      activateDeferredProviderEffects,
      initialGpuRoute,
      sandboxReadyTimeoutSecs,
      buildId,
      dashboardRemoteBindPrepared,
      legacyBuildContext,
      createRequestPlan: materializedCreateRequestPlan,
      launch: {
        intendedSandboxStartupCommand,
        managedBootstrapIdentity,
        managedStartupRootApplyRequest,
        prebuild,
        sandboxEnv,
        sandboxStartupCommand,
      },
    } = preparedOnboardLaunch;
    const rebuildMessagingPolicyDeltas = resolveRebuildMessagingPolicyDeltas(
      plannedMessagingState?.plan,
      {
        agent: asMessagingAgentId(effectiveMessagingAgent),
        messagingConfig: effectiveMessagingConfig,
      },
    );
    const rebuildObservabilityPolicyDelta = resolveRebuildObservabilityPolicyDelta({
      agent: agent?.name,
      enabled: createIntent?.observabilityEnabled,
      explicitlyRequested: createIntent?.observabilityRequestedExplicitly,
      tierName: createIntent?.policyTier,
    });
    const rebuildPolicySource = captureRebuildPolicySource();
    const rebuildPolicyDocument =
      rebuildPolicySource?.document ??
      materializedInitialSandboxPolicy.sourceBytes?.toString("utf8") ??
      fs.readFileSync(materializedInitialSandboxPolicy.policyPath, "utf8");
    const rebuildPolicyProviderAuthority = resolveRebuildPolicyProviderAuthority({
      createProviders: materializedCreateRequestPlan.providers,
      messagingPlan: plannedMessagingState?.plan,
      ...(rebuildPolicySource
        ? { policyProviders: rebuildPolicySource.providers }
        : { policyDocument: rebuildPolicyDocument }),
    });
    const initialSandboxPolicy = createIntent?.rebuildPolicySourcePath
      ? selectRebuildCreatePolicy(
          createIntent.rebuildPolicySourcePath,
          materializedInitialSandboxPolicy,
          [
            ...rebuildMessagingPolicyDeltas.requiredNetworkPolicyKeys,
            ...rebuildObservabilityPolicyDelta.requiredNetworkPolicyKeys,
          ],
          [
            ...rebuildMessagingPolicyDeltas.removedNetworkPolicyKeys,
            ...rebuildObservabilityPolicyDelta.removedNetworkPolicyKeys,
          ],
          rebuildMessagingPolicyDeltas.requiredNetworkPolicyPresetNames,
          effectiveMessagingAgent,
          effectiveMessagingConfig,
          sandboxName,
          rebuildPolicyProviderAuthority,
          rebuildPolicySource?.document,
          resolvedCreateIntent.inferenceProvider,
          resolvedCreateIntent.nativeHostedProviderAttachment,
        )
      : materializedInitialSandboxPolicy;
    const createRequestPlan = selectRebuildCreateRequestPlan({
      request: materializedCreateRequestPlan,
      rebuildPolicySourcePath: createIntent?.rebuildPolicySourcePath,
      policy: initialSandboxPolicy,
    });
    const restoreBackupPath =
      pendingStateRestore?.manifest?.backupPath ?? pendingStateRestoreBackupPath;
    const snapshotRestore = prepareOnboardSnapshotRestore(
      sandboxName,
      requestedAgentName,
      restoreBackupPath,
      resumedRestoreSnapshot,
    );
    const { restoreSnapshot } = snapshotRestore;
    const restoreTransactionId = onboardSession.loadSession()?.checkpoint?.sandboxRecreate?.id;
    onboardSessionBootstrap.verifyReadOnlyHostMountSources(resolvedCreateIntent.hostMounts);
    runForNewSandboxCreate(agentCreateInput.hermesPortableLifecycle || resumingVerifiedCreate, () =>
      recreateRuntime.advance("creating"),
    );
    const recoveredHermesLifecycleGeneration = readHermesPortableLifecycleGeneration({
      enabled: agentCreateInput.hermesPortableLifecycle,
      sandboxName,
      gatewayName: GATEWAY_NAME,
      inspect: sandboxGpuCreateFlow.inspectPortableAgentReceiptDisposition,
    });
    const createdSandboxLifecycle = sandboxRecreateTransaction.createCreatedSandboxLifecycle(
      recreateRuntime,
      { sandboxName, gatewayName: GATEWAY_NAME },
      getSandboxRecreateObservation,
      recoveredHermesLifecycleGeneration,
    );
    const hermesPortableAuthority = agentCreateInput.hermesPortableLifecycle
      ? (() => {
          if (!agent || agent.name !== "hermes" || !portableRuntimeAuthority) {
            throw new Error(
              "Hermes portable onboarding is missing exact agent or runtime authority.",
            );
          }
          return { agent, runtimeAuthority: portableRuntimeAuthority };
        })()
      : null;
    const hermesGpuAuthority = hermesPortableAuthority
      ? sandboxGpuCreateFlow.createHermesPortableGpuProofAuthority({
          sandboxName,
          gatewayName: GATEWAY_NAME,
          sourceEnv: sandboxEnv,
          lifecycleGeneration: createdSandboxLifecycle.generation,
          runtimeAuthority: hermesPortableAuthority.runtimeAuthority,
          runOpenshell,
          compactText,
          redact,
        })
      : null;
    const createFlowEnvironment = hermesGpuAuthority?.env ?? sandboxEnv;
    const createGpuVerifier = hermesGpuAuthority?.verify ?? verifyDirectSandboxGpu;
    let managedBootstrapCreateFinished = false;
    let managedStartupProtocol: ProviderManagedStartupTransaction["protocol"] | null = null;
    let managedBootstrapCreateRoute: PendingSandboxCreateIdentity["route"] | null = null;
    let activeCompatibilityCreateAuthority: { readonly createAttemptNonce: string } | null = null;
    const allowNotReadyAfterFinalHandoff = (): boolean =>
      allowsNotReadyCreatedSandboxRevalidation({
        managedBootstrapCreateFinished,
        createRoute: managedBootstrapCreateRoute,
        currentCheckpoint: pendingCreateIdentity,
        acceptedCheckpoint: acceptedTargetPendingIdentity,
      });
    const allowNotReadyDuringCreate = (): boolean =>
      allowsNotReadyCreatedSandboxReconciliation({
        managedBootstrapCreateActive: managedStartupRootApplyRequest !== null,
        managedBootstrapCreateFinished,
        createRoute: managedBootstrapCreateRoute,
        currentCheckpoint: pendingCreateIdentity,
        acceptedCheckpoint: acceptedTargetPendingIdentity,
      });
    const revalidateCreatedSandboxIdentity = (
      expectedIdentity: string,
      _operation: string,
    ): void => {
      const compatibilityAuthority = activeCompatibilityCreateAuthority;
      revalidateCreatedSandboxIdentityDuringCreate({
        expectedIdentity,
        fingerprintSandboxId: sandboxRecreateTransaction.fingerprintSandboxRecreateValue,
        compatibilityReconciliation: compatibilityAuthority
          ? {
              resolveSandboxId: () =>
                resolveCreatedOpenShellSandboxId({
                  sandboxName,
                  gatewayName: GATEWAY_NAME,
                  createAttemptNonce: compatibilityAuthority.createAttemptNonce,
                  runCaptureOpenshell,
                }),
            }
          : null,
        revalidateLifecycle: () =>
          sandboxRecreateTransaction.revalidateCreatedSandboxLifecycleRegistration(
            { sandboxName, gatewayName: GATEWAY_NAME },
            {
              lifecycleGeneration: createdSandboxLifecycle.generation,
              lifecycleLiveIdentityFingerprint: expectedIdentity,
            },
            getSandboxRecreateObservation,
            { allowNotReadyWithMatchingIdentity: allowNotReadyDuringCreate() },
          ),
      });
    };
    const requireVerifiedCreateBoundary = (): NonNullable<typeof verifiedCreateBoundary> => {
      if (!verifiedCreateBoundary) {
        throw new Error("Sandbox creation has no verified post-create requirements boundary.");
      }
      return verifiedCreateBoundary;
    };
    const requirePendingCreateIdentity = (): PendingSandboxCreateIdentity => {
      if (!pendingCreateIdentity) {
        throw new Error("Sandbox creation has no pending create identity.");
      }
      return pendingCreateIdentity;
    };
    const requireCreateReservation = (): QualifiedPendingSandboxCreateReservation => {
      if (!admittedCreateReservation) {
        throw new Error("Sandbox creation has no exact inference route reservation.");
      }
      return admittedCreateReservation;
    };
    const {
      persistFinalHandoffAcknowledgement,
      persistFinalHandoffCommitStarted,
      persistResumedFinalHandoffAcknowledgement,
    } = createFinalHandoffCheckpointPersistence({
      getCheckpoint: requirePendingCreateIdentity,
      setCheckpoint: (checkpoint) => {
        pendingCreateIdentity = checkpoint;
      },
      persist: (checkpoint, expected) => {
        registry.recordPendingSandboxCreateIdentity(requireCreateReservation(), checkpoint, {
          expected,
        });
      },
    });
    let durableCreatedSandboxIdentity:
      | import("../sandbox-recreate-transaction").CreatedSandboxLifecycleRegistration
      | null = null;
    const persistCreatedSandboxIdentity = (exactIdentity: string): void => {
      durableCreatedSandboxIdentity = agentCreateInput.hermesPortableLifecycle
        ? {
            lifecycleGeneration: createdSandboxLifecycle.generation,
            lifecycleLiveIdentityFingerprint: exactIdentity,
          }
        : createdSandboxLifecycle.recordExactIdentity(exactIdentity);
    };
    const requireDurableCreatedSandboxIdentity = (
      exactIdentity: string,
    ): import("../sandbox-recreate-transaction").CreatedSandboxLifecycleRegistration => {
      const expected = durableCreatedSandboxIdentity;
      if (
        !expected ||
        expected.lifecycleGeneration !== createdSandboxLifecycle.generation ||
        expected.lifecycleLiveIdentityFingerprint !== exactIdentity
      ) {
        throw new Error("Sandbox creation has no matching durable created identity journal.");
      }
      const stored = agentCreateInput.hermesPortableLifecycle
        ? expected
        : createdSandboxLifecycle.recordExactIdentity(exactIdentity);
      if (
        stored.lifecycleGeneration !== expected.lifecycleGeneration ||
        stored.lifecycleLiveIdentityFingerprint !== expected.lifecycleLiveIdentityFingerprint
      ) {
        throw new Error("Sandbox created identity journal changed before registry publication.");
      }
      return stored;
    };
    const admitCreateReservation = (): QualifiedPendingSandboxCreateReservation => {
      if (!inferenceRouteReservationAuthority?.sessionId) {
        throw new Error("Sandbox creation requires current inference route reservation authority.");
      }
      return registry.qualifyPendingSandboxCreateReservation(
        {
          sandboxName,
          gatewayName: GATEWAY_NAME,
          sessionId: inferenceRouteReservationAuthority.sessionId,
          selection: inferenceRouteReservationAuthority.selection,
        },
        registry.getSandbox(sandboxName),
      );
    };
    const resumeVerifiedCreateInput = (() => {
      const checkpoint = acceptedTargetPendingIdentity;
      if (!checkpoint) return null;
      if (agentCreateInput.hermesPortableLifecycle) {
        throw new Error("Hermes portable onboarding cannot resume an ordinary verified create.");
      }
      const boundary = sandboxCreateBoundaryFromPendingIdentity(checkpoint);
      admittedCreateReservation = admitCreateReservation();
      registry.requireCurrentPendingSandboxCreateIdentity(admittedCreateReservation, checkpoint);
      pendingCreateIdentity = checkpoint;
      verifiedCreateBoundary = boundary;
      managedBootstrapCreateRoute = checkpoint.route;
      durableCreatedSandboxIdentity = createdSandboxLifecycle.recordExactIdentity(
        checkpoint.sandboxIdentityFingerprint,
      );
      const resumedCheckpoint = prepareResumedFinalHandoffCheckpoint({
        checkpoint,
        revalidateLegacyCompatibilityIdentity: () =>
          sandboxRecreateTransaction.revalidateCreatedSandboxLifecycleRegistration(
            { sandboxName, gatewayName: GATEWAY_NAME },
            {
              lifecycleGeneration: createdSandboxLifecycle.generation,
              lifecycleLiveIdentityFingerprint: checkpoint.sandboxIdentityFingerprint,
            },
            getSandboxRecreateObservation,
            { allowNotReadyWithMatchingIdentity: true },
          ),
        resolveLegacyCompatibilityRuntimeId: () =>
          resolveLegacyCompatibilityFinalHandoffRuntime({
            checkpoint,
          }),
        persistFinalHandoffCommitStarted,
        getCheckpoint: requirePendingCreateIdentity,
      });
      revalidateCreatedSandboxIdentity(
        resumedCheckpoint.sandboxIdentityFingerprint,
        `resuming sandbox creation for '${sandboxName}'`,
      );
      registry.requireCurrentPendingSandboxCreateIdentity(
        admittedCreateReservation,
        resumedCheckpoint,
      );
      return {
        route: resumedCheckpoint.route,
        liveIdentityFingerprint: resumedCheckpoint.sandboxIdentityFingerprint,
        ...(resumedCheckpoint.exactFinalHandoffCommitStarted
          ? { finalHandoffCommitStarted: true as const }
          : {}),
        ...(resumedCheckpoint.exactFinalHandoffRuntimeId
          ? {
              finalHandoffRuntimeId: resumedCheckpoint.exactFinalHandoffRuntimeId,
            }
          : {}),
        ...(resumedCheckpoint.createAttemptNonce
          ? { createAttemptNonce: resumedCheckpoint.createAttemptNonce }
          : {}),
      };
    })();
    const revalidateVerifiedCreateIdentity = (
      boundary: VerifiedSandboxCreateBoundary,
      operation: string,
    ): SandboxEntry => {
      registry.requireCurrentPendingSandboxCreateIdentity(
        requireCreateReservation(),
        requirePendingCreateIdentity(),
      );
      revalidateCreatedSandboxIdentity(boundary.lifecycleLiveIdentityFingerprint, operation);
      return registry.requireCurrentPendingSandboxCreateIdentity(
        requireCreateReservation(),
        requirePendingCreateIdentity(),
      );
    };
    const revalidateSnapshotRestoreRetry = (): void => {
      const checkpoint = requirePendingCreateIdentity();
      const session = onboardSession.loadSession();
      assertOnboardSnapshotRestoreRetry({
        sandboxName,
        expectedSessionId: createCheckpointSession?.sessionId,
        expectedTransactionId: restoreTransactionId,
        restoreSnapshot,
        checkpoint,
        session,
      });
      qualifyOnboardRestoreSnapshot(
        sandboxName,
        requestedAgentName,
        restoreSnapshot!.backupPath,
        restoreSnapshot,
      );
      revalidateVerifiedCreateIdentity(
        requireVerifiedCreateBoundary(),
        `preserving original snapshot recovery for sandbox '${sandboxName}'`,
      );
    };
    const createAuthorities = new Map<
      string,
      ReturnType<typeof captureNativeDockerRecoveryAuthority>
    >();
    const retainedSandboxRecoveryContext = (
      boundary: VerifiedSandboxCreateBoundary | null,
      createAttemptNonceOverride: string | null = null,
    ): RetainedSandboxRecoveryContext => {
      const createAttemptNonce = boundary?.createAttemptNonce ?? createAttemptNonceOverride;
      if (!createAttemptNonce) {
        throw new Error("Retained sandbox recovery requires exact create-attempt authority.");
      }
      return {
        gatewayName: GATEWAY_NAME,
        gatewayPort: GATEWAY_PORT,
        lifecycleGeneration: createdSandboxLifecycle.generation,
        createAttemptNonce,
        ...(createAuthorities.get(createAttemptNonce)
          ? { createAuthority: createAuthorities.get(createAttemptNonce)! }
          : {}),
      };
    };
    const recordPostCreateRecovery = (
      stage: "registry publication" | "onboarding finalization",
    ): void => {
      const boundary = requireVerifiedCreateBoundary();
      postCreateRecoveryRetryOwner.record(() =>
        persistPostCreateRecovery({
          stage,
          sandboxName,
          gatewayName: GATEWAY_NAME,
          lifecycleGeneration: createdSandboxLifecycle.generation,
          exactIdentity: boundary.lifecycleLiveIdentityFingerprint,
          recoveryContext: retainedSandboxRecoveryContext(boundary),
          markRetainedSandboxRecovery: onboardSession.markRetainedSandboxRecovery,
        }),
      );
    };
    const persistCreateFlowRecovery = (
      message: string,
      exactIdentity: string | null = null,
      createAttemptNonce: string | null = null,
    ): boolean =>
      persistRetainedSandboxRecoveryWithRetry(postCreateRecoveryRetryOwner, () =>
        persistRetainedSandboxRecoveryMessage(
          {
            sandboxName,
            message,
            ...(exactIdentity ? { sandboxIdentityFingerprint: exactIdentity } : {}),
            recoveryContext: retainedSandboxRecoveryContext(
              verifiedCreateBoundary,
              createAttemptNonce,
            ),
          },
          onboardSession.markRetainedSandboxRecovery,
        ),
      );
    let selectedOpenShellGpuDiagnostics = openShellGpuDiagnostics;
    const runCreateFlow = async (
      createRequest: import("../../adapters/openshell/sandbox-lifecycle").CreateOpenShellSandboxRequest,
      hermesPortableReadyCapture?: import("../sandbox-gpu-create-flow").HermesPortableReadyCapture,
      hermesPortableReadyRunner?: import("../sandbox-gpu-create-flow").HermesPortableReadyRunner,
      createSandbox?: import("../../adapters/openshell/sandbox-lifecycle").OpenShellSandboxLifecycle["createSandbox"],
      effectivePolicySourcePath?: string,
      runDeferredProviderEffects?: (context: VerifiedSandboxCreateEffectsContext) => Promise<void>,
    ) => {
      const createFlowOpenShellGpuDiagnostics = hermesPortableReadyRunner
        ? sandboxGpuCreateFlow.createHermesPortableGpuDiagnostics(
            sandboxName,
            GATEWAY_NAME,
            hermesPortableReadyRunner,
          )
        : openShellGpuDiagnostics;
      assertCreateLifecycleJournal({
        portableLifecycle: agentCreateInput.hermesPortableLifecycle,
        runtimeGeneration: recreateRuntime.targetGeneration ?? null,
        createdGeneration: createdSandboxLifecycle.generation,
        sandboxName,
      });
      if (Boolean(effectivePolicySourcePath) !== Boolean(hermesPortableAuthority)) {
        throw new Error("Hermes portable create policy source is incomplete.");
      }
      admittedCreateReservation = admitCreateReservation();
      return runSandboxCreateWithIdentityVerification<
        import("../sandbox-gpu-create-flow").CreatedSandboxIdentity,
        VerifiedSandboxCreateBoundary,
        import("../sandbox-gpu-create-flow").SandboxGpuCreateFlowResult
      >({
        sandboxName,
        revalidate: (sandboxIsLive, operation) =>
          revalidateSandboxIdentity(resumeVerifiedCreateInput ? true : sandboxIsLive, operation),
        captureCreatedSandboxIdentity: (
          identity: import("../sandbox-gpu-create-flow").CreatedSandboxIdentity,
        ) => identity.liveIdentityFingerprint,
        captureCreatedSandboxCreateAttemptNonce: (
          identity: import("../sandbox-gpu-create-flow").CreatedSandboxIdentity,
        ) => identity.createAttemptNonce,
        persistCreatedSandboxIdentity: (_identity, exactIdentity) =>
          persistCreatedSandboxIdentity(exactIdentity),
        revalidateCreatedSandboxIdentity,
        captureVerifiedCreateBoundary: (
          identity: import("../sandbox-gpu-create-flow").CreatedSandboxIdentity,
        ) => {
          if (effectivePolicySourcePath && identity.route === "compatibility") {
            throw new Error("Hermes portable create selected an unsupported GPU route.");
          }
          return {
            sandboxName,
            gatewayName: GATEWAY_NAME,
            gatewayPort: GATEWAY_PORT,
            ...(openshellGatewayStateDir ? { openshellGatewayStateDir } : {}),
            lifecycleGeneration: createdSandboxLifecycle.generation,
            lifecycleLiveIdentityFingerprint: identity.liveIdentityFingerprint,
            createAttemptNonce: identity.createAttemptNonce,
            ...(managedBootstrapIdentity ? { managedBootstrapIdentity } : {}),
            route: identity.route,
          };
        },
        persistCreateIdentity: (_identity, _exactIdentity, boundary) => {
          requireDurableCreatedSandboxIdentity(boundary.lifecycleLiveIdentityFingerprint);
          const checkpoint = {
            ...pendingSandboxCreateIdentityForBoundary(
              boundary,
              pendingCreateIdentity,
              createCleanupAuthority,
            ),
            ...(restoreSnapshot ? { restoreSnapshot } : {}),
          };
          registry.recordPendingSandboxCreateIdentity(requireCreateReservation(), checkpoint, {
            ...(pendingCreateIdentity ? { expected: pendingCreateIdentity } : {}),
          });
          pendingCreateIdentity = checkpoint;
          verifiedCreateBoundary = boundary;
        },
        revalidateVerifiedCreateIdentity: (_identity, _exactIdentity, boundary, operation) => {
          revalidateVerifiedCreateIdentity(boundary, operation);
        },
        persistRetainedSandboxRecovery: (message, exactIdentity, boundary, created) =>
          persistRetainedSandboxRecoveryMessage(
            {
              sandboxName,
              message,
              ...(exactIdentity ? { sandboxIdentityFingerprint: exactIdentity } : {}),
              recoveryContext: retainedSandboxRecoveryContext(
                boundary,
                created?.createAttemptNonce ?? null,
              ),
            },
            onboardSession.markRetainedSandboxRecovery,
          ),
        retainedSandboxRecoveryRetryOwner: postCreateRecoveryRetryOwner,
        cleanupTemporarySources: cleanupSandboxCreateSources,
        runVerifiedCreateEffects:
          managedStartupRootApplyRequest || runDeferredProviderEffects
            ? async (identity, _exactIdentity, boundary, beforeEffectsResult) => {
                const context: VerifiedSandboxCreateEffectsContext = {
                  ...boundary,
                  revalidateSandboxIdentity: (operation) =>
                    revalidateVerifiedCreateIdentity(boundary, operation),
                };
                if (managedStartupRootApplyRequest) {
                  const expectedContainerId =
                    identity.route === "compatibility" ? String(beforeEffectsResult ?? "") : null;
                  if (
                    identity.route === "compatibility" &&
                    beforeEffectsResult !== undefined &&
                    !/^[a-f0-9]{64}$/u.test(expectedContainerId ?? "")
                  ) {
                    throw new Error(
                      "Compatibility startup has no exact replacement runtime authority.",
                    );
                  }
                  context.revalidateSandboxIdentity(
                    `applying managed startup profile for sandbox '${sandboxName}'`,
                  );
                  if (!managedBootstrapIdentity) {
                    throw new Error("Managed startup launch has no exact bootstrap identity.");
                  }
                  const workloadRuntime = requireManagedWorkloadRuntime();
                  if (!workloadRuntime.runtimeProvider) {
                    throw new Error("Managed startup launch has no selected runtime provider.");
                  }
                  const managedStartupRuntimeProvider = workloadRuntime.runtimeProvider;
                  console.log("  Applying managed startup profile to the verified sandbox...");
                  let managedStartupTransaction: ProviderManagedStartupTransaction | null;
                  const progress: { phase: "apply" | "commit" | "release" } = { phase: "apply" };
                  try {
                    managedStartupTransaction = await runWithVerifiedSwitchyardAttachments(
                      sandboxName,
                      providerPreparationInput,
                      providerPreparationDeps,
                      context.revalidateSandboxIdentity,
                      () =>
                        completeManagedStartupForVerifiedCreate(
                          {
                            runtimeProvider: managedStartupRuntimeProvider,
                            sandboxName,
                            sandboxId: identity.sandboxId,
                            bootstrapIdentity: managedBootstrapIdentity,
                            request: managedStartupRootApplyRequest,
                            rebuildPolicySourcePath: createIntent?.rebuildPolicySourcePath,
                            restoreBackupPath,
                            expectedContainerId,
                          },
                          {
                            onApplied(transaction) {
                              managedStartupProtocol = transaction?.protocol ?? "identity-bound";
                              console.log("  ✓ Applied the managed startup profile");
                            },
                            onPhase(phase) {
                              progress.phase = phase;
                              if (phase === "commit")
                                console.log("  Committing managed startup shared state...");
                              if (phase === "release")
                                console.log("  ✓ Committed managed startup shared state");
                            },
                          },
                          managedWorkloadOnboard,
                        ),
                    );
                  } catch (error) {
                    const prefix = {
                      apply: "Managed startup root apply failed",
                      commit: "Managed startup shared-state commit failed",
                      release: "Managed startup hold release failed after commit",
                    }[progress.phase];
                    const fallback = {
                      apply: "unknown root apply failure",
                      commit: "startup supervisor was not ready",
                      release: "unknown release failure",
                    }[progress.phase];
                    console.error(
                      `  ${prefix}: ${error instanceof Error ? error.message : fallback}`,
                    );
                    throw error;
                  }
                  if (managedStartupTransaction)
                    console.log("  ✓ Released the managed startup hold");
                  managedBootstrapCreateFinished = true;
                  context.revalidateSandboxIdentity(
                    `confirming managed startup profile for sandbox '${sandboxName}'`,
                  );
                  console.log("  ✓ Revalidated the managed startup sandbox identity");
                }
                if (runDeferredProviderEffects) await runDeferredProviderEffects(context);
              }
            : undefined,
        create: async (verifyCreatedSandbox) => {
          const created = await sandboxGpuCreateFlow.runSandboxGpuCreateFlow(
            {
              sandboxName,
              ...(resumeVerifiedCreateInput
                ? { resumeVerifiedCreate: resumeVerifiedCreateInput }
                : {}),
              ...(apfInterceptorRequested
                ? {
                    requirePolicylessCreate: true as const,
                  }
                : {}),
              beforeCreateAttempt: (nonce) => {
                const reservation = requireCreateReservation();
                createAuthorities.set(
                  nonce,
                  captureNativeDockerRecoveryAuthority(
                    GATEWAY_NAME,
                    GATEWAY_PORT,
                    reservation.authority.sessionId,
                  ),
                );
              },
              persistRetainedSandboxRecovery: (
                message,
                sandboxIdentityFingerprint,
                createAttemptNonce,
              ) =>
                persistCreateFlowRecovery(
                  message,
                  sandboxIdentityFingerprint ?? null,
                  createAttemptNonce ?? null,
                ),
              provider,
              sandboxGpuConfig: effectiveSandboxGpuConfig,
              gpuRoutePlan,
              initialGpuRoute,
              compatibilityPolicyPath,
              gatewayName: GATEWAY_NAME,
              gatewayPort: GATEWAY_PORT,
              sandboxReadyTimeoutSecs,
              createRequest,
              sandboxEnv: createFlowEnvironment,
              sandboxStartupCommand,
              lifecycleGeneration: createdSandboxLifecycle.generation,
              portableRuntimeAuthority,
              prebuild,
              restoreBackupPath,
              terminalAgent: agentDefs.isTerminalAgent(agent),
              managedImage: preparedSandboxWorkload.source.kind === "managed-image",
              externalImage: preparedSandboxWorkload.source.kind === "external-image",
              verifyCreatedSandboxBeforeEffects: async (identity, beforeEffects, afterEffects) => {
                managedBootstrapCreateFinished = false;
                managedStartupProtocol = null;
                managedBootstrapCreateRoute = identity.route;
                const createAttemptNonce = identity.createAttemptNonce;
                if (
                  identity.route === "compatibility" &&
                  resumeVerifiedCreateInput?.finalHandoffCommitStarted !== true
                ) {
                  if (!createAttemptNonce) {
                    throw new Error(
                      "Compatibility reconciliation has no exact create-attempt authority.",
                    );
                  }
                  activeCompatibilityCreateAuthority = { createAttemptNonce };
                } else {
                  activeCompatibilityCreateAuthority = null;
                }
                try {
                  await verifyCreatedSandbox(identity, beforeEffects, afterEffects);
                } finally {
                  activeCompatibilityCreateAuthority = null;
                }
              },
              revalidateVerifiedSandboxBeforeEffect: (operation) =>
                revalidateVerifiedCreateIdentity(requireVerifiedCreateBoundary(), operation),
              persistFinalHandoffCommitStarted,
              persistResumedFinalHandoffAcknowledgement,
              ...agentCreateInput,
            },
            {
              commandExecutor: sandboxCommandExecutor,
              openShellGpuDiagnostics: createFlowOpenShellGpuDiagnostics,
              runOpenshell: hermesPortableReadyRunner ?? runOpenshell,
              runCaptureOpenshell: hermesPortableReadyCapture ?? runCaptureOpenshell,
              sandboxObserver: createCliOpenShellSandboxObserverFromRunner(
                hermesPortableReadyRunner ?? runOpenshell,
              ),
              sleep: sleepSeconds,
              openshellArgv,
              ...(createSandbox ? { createSandbox } : {}),
              verifyDirectSandboxGpu: createGpuVerifier,
            },
          );
          selectedOpenShellGpuDiagnostics = createFlowOpenShellGpuDiagnostics;
          persistFinalHandoffAcknowledgement(created.runtimePatch);
          return created;
        },
      });
    };

    const cleanupBuildContext =
      sandboxGpuCreateFlow.createSandboxBuildContextCleanup(legacyBuildContext);
    const cleanupInitialCreateSource = sandboxGpuCreateFlow.createSandboxCreateSourceCleanup(
      initialSandboxPolicy,
      agentCreateInput.hermesPortableLifecycle,
    );
    const cleanupSandboxCreateSources = (): void => {
      const cleanupErrors: Error[] = [];
      try {
        if (!cleanupInitialCreateSource()) {
          cleanupErrors.push(
            new Error("The temporary sandbox create policy could not be removed."),
          );
        }
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
      try {
        if (!cleanupBuildContext()) {
          cleanupErrors.push(
            new Error("The temporary sandbox build context could not be removed."),
          );
        }
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError(cleanupErrors, "Temporary sandbox create sources remain.");
      }
    };
    const sandboxRuntimeFields = getCreatedSandboxRuntimeFields();
    const createdSandboxCompletion = createOnboardCreatedSandboxCompletion(
      sandboxName,
      restoreBackupPath,
      pendingStateRestoreBackupPath,
      agent,
      fromDockerfile,
      { customOpenClawImage, isManagedDcodeAgent, externalImage: Boolean(fromImage) },
      {
        provider,
        model,
        preferredInferenceApi,
        endpointUrl: createIntent?.endpointUrl ?? null,
      },
      {
        createIntent,
        resolvedCreateIntent,
        getRegisteredInferenceProviderAttachment: () =>
          providerEffectBoundary.registeredInferenceProviderAttachment,
        onRegistered: () => providerEffectBoundary.markRegistrationPublished(),
        reconcileOpenClawInference:
          onboardSession.loadSession()?.checkpoint?.sandboxRecreate?.reconcileOpenClawInference ===
          true,
      },
      sandboxRuntimeFields,
      agentCreateInput.portableLifecycle,
      {
        toolDisclosure: effectiveToolDisclosure,
        dcodeAutoApprovalMode: dcodeAutoApprovalPlan.mode,
      },
      {
        webSearchConfig,
        hermesAuthMethod: normalizeHermesAuthMethod(hermesAuthMethod),
      },
      { plannedMessagingState, hermesToolGateways },
      hermesApiPortReservationScope.effectivePort,
      {
        gatewayName: GATEWAY_NAME,
        gatewayPort: GATEWAY_PORT,
        openshellGatewayStateDir,
      },
      {
        initialSandboxPolicy,
        compatibilityPolicyPath,
        getVerifiedCreateBoundary: requireVerifiedCreateBoundary,
        getVerifiedCreateRegistrationAuthority: () => ({
          reservation: requireCreateReservation(),
          checkpoint: requirePendingCreateIdentity(),
        }),
        revalidateSandboxIdentity: (operation) => {
          revalidateVerifiedCreateIdentity(requireVerifiedCreateBoundary(), operation);
        },
        persistFinalHandoffAcknowledgement,
        persistFinalHandoffCommitStarted,
        dashboardRemoteBindPrepared,
        ...snapshotRestore,
      },
      prebuild.imageRef,
      buildId,
      effectiveSandboxGpuConfig,
      agentCreateInput.dockerDriverGateway,
      createGpuVerifier,
      runCaptureOpenshell,
      chatUiUrl,
      hermesDashboardState,
      dashboardPortReservationScope.release,
      getDashboardForwardPort,
      hermesDashboardForwarding.resolveStateForPort,
      requireManagedWorkloadRuntime(),
      preparedSandboxWorkload,
      note,
      sandboxCommandExecutor,
      () => selectedOpenShellGpuDiagnostics,
      existingEntry,
    );
    // Managed bootstrap can invalidate OpenShell's cached Ready state after it
    // replaces the container. Registry publication stays bound to the durable
    // sandbox identity recorded before that replacement.
    const completeCreatedSandboxRegistration =
      createOnboardCreatedSandboxRegistrationWithManagedLifecycle({
        sandboxName,
        allowManagedBootstrapNotReady: () =>
          allowsManagedBootstrapNotReady(
            managedStartupRootApplyRequest !== null,
            requireVerifiedCreateBoundary().route,
            pendingCreateIdentity,
          ),
        allowNotReadyWithMatchingIdentity: allowNotReadyAfterFinalHandoff,
        sandboxGpuEnabled: effectiveSandboxGpuConfig.sandboxGpuEnabled,
        createdLifecycle: createdSandboxLifecycle,
        getRecordedRegistration: () =>
          requireDurableCreatedSandboxIdentity(
            requireVerifiedCreateBoundary().lifecycleLiveIdentityFingerprint,
          ),
        createRegistration: createOnboardCreatedSandboxRegistration,
        registration: {
          completion: createdSandboxCompletion,
          cleanupBuildContext,
          manageDashboard,
          sandboxGpuEnabled: effectiveSandboxGpuConfig.sandboxGpuEnabled,
        },
      });

    const directCreateProviderNames = createRequestPlan?.providers ?? [];
    const providerPreparationInput = {
      openshellDriver: sandboxRuntimeFields.openshellDriver,
      inferenceProvider: resolvedCreateIntent.inferenceProvider,
      transactionBoundInferenceProvider: transactionBoundHermesPortableInferenceProvider(
        hermesPortableAuthority !== null,
        resolvedCreateIntent.inferenceProvider,
      ),
      messagingProviders,
      messagingProviderRequests: resolvedCreateIntent.messagingProviderRequests,
      extraProviders: resolvedCreateIntent.extraProviders,
      directCreateProviderNames,
      hermesSwitchyard: resolvedCreateIntent.hermesSwitchyard,
      gatewayName: GATEWAY_NAME,
      ...directCreateHermesToolGatewayProfile({
        enabled: resolvedCreateIntent.hermesToolGateways.length > 0,
        sandboxName,
        providerNames: directCreateProviderNames,
        getBroker: getHermesToolGatewayBroker,
      }),
    };
    const providerPreparationDeps = {
      runOpenshell,
      cleanupCreateSources: cleanupSandboxCreateSources,
    };
    const providerEffectBoundary = createProviderEffectBoundary({
      deferred: createIntent?.deferSandboxEffectsUntilIdentityVerification === true,
      resumingVerifiedCreate: Boolean(resumeVerifiedCreateInput),
      sandboxName,
      gatewayName: GATEWAY_NAME,
      expectedRegisteredInferenceProviderAttachment:
        resolvedCreateIntent.registeredInferenceProviderAttachment,
      expectedNativeLocalProviderAttachment: resolvedCreateIntent.nativeLocalProviderAttachment,
      expectedNativeNvidiaProviderAttachment: resolvedCreateIntent.nativeNvidiaProviderAttachment,
      expectedNativeHostedProviderAttachment: resolvedCreateIntent.nativeHostedProviderAttachment,
      preparationInput: providerPreparationInput,
      preparationDeps: providerPreparationDeps,
      runVerifiedSandboxCreateEffects,
      activateDeferredProviderEffects,
      revalidateSandboxIdentityBeforeCreate: () =>
        revalidateSandboxIdentity(
          false,
          `publishing providers before creating sandbox gateway '${GATEWAY_NAME}'`,
        ),
    });
    await providerEffectBoundary.validateBeforeCreate();

    await providerEffectBoundary.withRegisteredAttachmentRollback(async () => {
      if (hermesPortableAuthority) {
        if (!portableRuntimeContext?.environmentScope) {
          throw new Error("Hermes portable onboarding is missing runtime environment authority.");
        }
        if (managedStartupRootApplyRequest || !["none", "native-only"].includes(gpuRoutePlan)) {
          throw new Error(
            "Hermes portable onboarding cannot use managed startup root application or Docker GPU compatibility.",
          );
        }
        if (!inferenceRouteReservationAuthority?.sessionId) {
          throw new Error(
            "Hermes portable onboarding is missing current inference route reservation authority.",
          );
        }
        const inferenceRouteReservation = {
          sessionId: inferenceRouteReservationAuthority.sessionId,
          selection: inferenceRouteReservationAuthority.selection,
        };
        await sandboxGpuCreateFlow.runHermesPortableOnboardingFromOnboard<
          import("../sandbox-gpu-create-flow").SandboxGpuCreateFlowResult
        >({
          sandboxName,
          gatewayName: GATEWAY_NAME,
          lifecycleGeneration: createdSandboxLifecycle.generation,
          portableRuntime: portableRuntimeContext,
          createRequest: finalizeOrdinaryCreateRequest({
            plan: createRequestPlan,
            gatewayName: GATEWAY_NAME,
            startupCommand: sandboxStartupCommand,
            environment: createFlowEnvironment,
            compatibilityPolicyPath,
            compatibility: false,
            rebuildPolicySourcePath: createIntent?.rebuildPolicySourcePath,
          }),
          createPolicyPath: initialSandboxPolicy.policyPath,
          startup: {
            agent: hermesPortableAuthority.agent,
            sandboxName,
            startupArgv: intendedSandboxStartupCommand,
          },
          inferenceRouteReservation,
          withLifecycleLock: sandboxGpuCreateFlow.bindHermesPortableOnboardingLifecycleLock(
            sandboxMutationLock.withMcpLifecycleLock,
          ),
          childEnv: sandboxEnv,
          openshellArgv,
          createSandbox: (
            attemptRequest,
            readyCapture,
            readyRunner,
            lifecycleCreateSandbox,
            effectivePolicySourcePath,
          ) =>
            runSandboxCreateWithProviderEffects({
              resumingVerifiedCreate: Boolean(resumeVerifiedCreateInput),
              providerEffectBoundary,
              create: (runAfterVerifiedCreate) =>
                runCreateFlow(
                  attemptRequest,
                  readyCapture,
                  readyRunner,
                  lifecycleCreateSandbox,
                  effectivePolicySourcePath,
                  runAfterVerifiedCreate,
                ),
            }),
          readRegistry: () => registry.getSandbox(sandboxName),
          revalidatePendingCreateRegistry: () =>
            revalidateVerifiedCreateIdentity(
              requireVerifiedCreateBoundary(),
              `requalify verified create checkpoint for sandbox '${sandboxName}'`,
            ),
          compareAndSetRegistryGatewayPort: registry.compareAndSetSandboxGatewayPort,
          registerSandbox: async (
            created,
            receipt,
            liveIdentityFingerprint,
            revalidate,
            routeReservation,
          ) =>
            completeHermesPortableSandboxRegistration({
              sandboxName,
              completeRegistration: () =>
                completeCreatedSandboxRegistration(
                  created,
                  receipt,
                  liveIdentityFingerprint,
                  revalidate,
                  routeReservation,
                ),
              readRegistry: registry.getSandbox,
            }),
          sourceRoot: ROOT,
          buildContextSettings: {
            nativeEndpointUrl: resolvedCreateIntent.nativeLocalProviderAttachment?.endpointUrl,
            model,
            provider,
            preferredInferenceApi,
            toolDisclosure: effectiveToolDisclosure,
          },
          cleanupTemporaryPolicy: cleanupInitialCreateSource,
          createPolicySourceBytes: initialSandboxPolicy.sourceBytes,
        });
        cleanupBuildContext();
      } else {
        const routedCreateRequest = finalizeOrdinaryCreateRequest({
          plan: createRequestPlan,
          gatewayName: GATEWAY_NAME,
          startupCommand: sandboxStartupCommand,
          environment: createFlowEnvironment,
          compatibilityPolicyPath,
          compatibility: initialGpuRoute === "compatibility",
          rebuildPolicySourcePath: createIntent?.rebuildPolicySourcePath,
        });
        try {
          const created = await activateManagedStartupCorporateCaTrustAfterSandboxCreate({
            create: runSandboxCreateWithProviderEffects({
              resumingVerifiedCreate: Boolean(resumeVerifiedCreateInput),
              providerEffectBoundary,
              create: (runAfterVerifiedCreate) =>
                runCreateFlow(
                  routedCreateRequest,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  runAfterVerifiedCreate,
                ),
            }),
            corporateCaB64: managedStartupRootApplyRequest?.corporateCaB64 ?? null,
            sandboxName,
            requireVerifiedCreateBoundary,
            refreshCorporateCaTrust: (request) =>
              managedWorkloadOnboard.refreshManagedStartupCorporateCaTrust(request),
            revalidateSandboxIdentity: (boundary, operation) => {
              revalidateVerifiedCreateIdentity(boundary, operation);
            },
            recordRecovery: () => recordPostCreateRecovery("onboarding finalization"),
            noteActivation: () =>
              console.log("  Activating corporate CA trust in the OpenShell supervisor..."),
          });
          await finalizeCreatedSandboxBeforeHermesCredentialReconciliation(
            async () => {
              const registration = await runAsyncWithPostCreateRecovery(
                () => completeCreatedSandboxRegistration(created, null),
                () => recordPostCreateRecovery("registry publication"),
                revalidateSnapshotRestoreRetry,
              );
              if (
                managedStartupProtocol &&
                !registry.updateSandbox(sandboxName, { managedStartupProtocol })
              ) {
                throw new Error(
                  `Sandbox '${sandboxName}' registered without its managed startup protocol.`,
                );
              }
              createEffectsFinalized = true;
              return registration;
            },
            () =>
              reconcileCreatedHermesCredentialEnvironment(
                {
                  sandboxName,
                  plan: plannedMessagingState?.plan ?? null,
                },
                createHermesCredentialEnvReconciliationRuntime(
                  (args, options) => runOpenshell([...args], options),
                  (operation) => revalidateSandboxIdentity(true, operation),
                ),
                () => recordPostCreateRecovery("onboarding finalization"),
              ),
          );
        } finally {
          cleanupInitialCreateSource();
        }
      }
    });
    return runAsyncWithPostCreateRecovery(
      async () => {
        managedStateVolumeLifecycle.commit();
        if ("complete" in recreateRuntime) recreateRuntime.complete();
        if (agentCreateInput.hermesPortableLifecycle) return sandboxName;
        return await completeOrdinaryOnboardSandboxCreation(
          {
            sandboxName,
            sandboxWasLiveDefault,
            gatewayPort: GATEWAY_PORT,
            runtimeFields: sandboxRuntimeFields,
            messagingProviders,
            liveExists,
            ...cancelRecoveryIdentity(liveExists, requireVerifiedCreateBoundary),
          },
          {
            setDefault: registry.setDefault,
            runFile,
            scriptsDir: SCRIPTS,
            gatewayName: GATEWAY_NAME,
            providerExistsInGateway,
            armCancelRollback: (name, identity) =>
              sandboxCancelRollback.arm(
                name,
                identity,
                retainedSandboxRecoveryContext(requireVerifiedCreateBoundary()),
              ),
            markCancellationRecovery: (name) =>
              onboardSession.markCancellationRecovery(
                name,
                undefined,
                retainedSandboxRecoveryContext(requireVerifiedCreateBoundary()),
              ),
            dockerInfoFormat,
            runCapture,
            revalidateSandboxIdentity: (operation) => revalidateSandboxIdentity(true, operation),
          },
        );
      },
      () => recordPostCreateRecovery("onboarding finalization"),
    );
  };
}
