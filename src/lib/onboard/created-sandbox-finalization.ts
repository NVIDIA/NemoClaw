// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { retireUnselectedNativeLocalProviders } from "../inference/native-local/selection";

import {
  hermesDashboardStateMigrationRecoveryGuidance,
  migrateHermesLegacyDashboardState,
} from "../actions/sandbox/snapshot-hermes-gateway-hint";
import {
  abortUnregisteredOpenClawPostRestoreDoctor,
  beginUnregisteredOpenClawBackupQuiesce,
  finishUnregisteredOpenClawPostRestoreDoctor,
  prepareUnregisteredOpenClawPostRestoreDoctor,
  type OpenClawPostRestoreDoctorWindow,
} from "../actions/sandbox/runtime/openclaw-lifecycle";
import type { OpenShellSandboxBufferedCommandExecutor } from "../adapters/openshell/sandbox-command";
import * as buildContext from "../build-context";
import { resolveExternalDashboardUrl } from "../dashboard/url";
import { resolveSandboxImageTagFromCreateOutput } from "../domain/sandbox/image-tag";
import type { SandboxEntry, SandboxGpuProofResult } from "../state/registry";
import type { QualifiedSandboxInferenceRouteReservation } from "../state/registry/route-reservation";
import * as sandboxState from "../state/sandbox";
import {
  MANAGED_REBUILD_RESTORE_AUTHORITY_ERROR,
  type RecreatedSandboxRestoreOptions,
  type RestoreResult,
} from "../state/sandbox";
import { cliName } from "./branding";
import { retireUnselectedCreatedSandboxProviders } from "./sandbox-create/provider-retirement";
import { writeRestoredOpenclawInferenceRoute } from "./openclaw/initial-inference-route";
import { createDcodeSelectionDriftReader } from "./dcode-selection-drift";
import { restoreDefaultAfterRecreate } from "./default-preservation";
import * as dockerGpuLocalInference from "./docker-gpu-local-inference";
import type { HermesPortableConfiguredReceipt } from "./experimental/hermes-portable-receipt";
import type { HermesDashboardOnboardState } from "./hermes-dashboard";
import { warnIfLandlockUnsupported } from "./landlock-warning";
import * as managedWorkloadOnboard from "./managed-workload/onboard-orchestration";
import { printMessagingProviderMissing } from "./preflight-messages";
import {
  pendingSandboxCreateIdentityForBoundary,
  qualifyOnboardRestoreSnapshot,
} from "./sandbox-create/identity-boundary";
import { restoreSelectedOnboardSnapshot } from "./sandbox-create/snapshot-restore-recovery";
import type { PendingSandboxRestoreSnapshot } from "../state/registry/types";
import type { SandboxGpuCreateFlowResult } from "./sandbox-gpu-create-flow";
import type {
  CreatedSandboxLifecycle,
  CreatedSandboxLifecycleRegistration,
} from "./sandbox-recreate-transaction";
import {
  type CreatedSandboxRegistrationInput,
  creationFidelity,
  prepareCreatedSandboxRegistration,
  registerCreatedSandbox,
  registerPreparedCreatedSandbox,
  revalidatePreparedCreatedSandboxRegistration,
  selection,
} from "./sandbox-registration";
import type { SelectionDrift } from "./selection-drift";
import type { VerifiedSandboxCreateBoundary } from "./types";
import { applyOnboardVmDnsMonkeypatch } from "./vm-dns-monkeypatch";
import {
  OnboardRestoreSnapshotDriftError,
  preserveRestoredModelSelections,
} from "./session-bootstrap";

export type CreatedSandboxFinalizationOptions = {
  sandboxName: string;
  gatewayName?: string;
  restoreBackupPath: string | null;
  preUpgradeBackup: boolean;
  previousEntry?: SandboxEntry | null;
  targetAgentType: string;
  customImage?: boolean;
  reconcileOpenClawInference?: boolean;
  validateManagedDcode: boolean;
  provider: string;
  model: string;
  preferredInferenceApi: string | null;
  endpointUrl?: string | null;
  nativeProvider?: boolean;
  registeredInferenceProviderAttachment?: SandboxEntry["registeredInferenceProviderAttachment"];
};

export type CreatedSandboxFinalizationDeps = {
  revalidateSandboxIdentity?(operation: string): void;
  preserveSnapshotRestoreForResume?(cause?: unknown): never;
  writeRestoredOpenclawInferenceRoute?: typeof writeRestoredOpenclawInferenceRoute;
  restoreRecreatedSandboxState(
    sandboxName: string,
    backupPath: string,
    options: RecreatedSandboxRestoreOptions,
    resolveTarget?: () => SandboxEntry | Promise<SandboxEntry>,
  ): RestoreResult | Promise<RestoreResult>;
  migrateHermesLegacyDashboardState?(
    sandboxName: string,
  ): ReturnType<typeof migrateHermesLegacyDashboardState>;
  getDcodeSelectionDrift(
    sandboxName: string,
    provider: string,
    model: string,
    preferredInferenceApi: string | null,
    endpointUrl: string | null,
    nativeProvider: boolean,
  ): Promise<SelectionDrift>;
  prepareRegistration?(): SandboxEntry | Promise<SandboxEntry>;
  revalidatePreparedRegistration?(prepared: SandboxEntry): SandboxEntry | Promise<SandboxEntry>;
  register(prepared?: SandboxEntry): SandboxEntry | void | Promise<SandboxEntry | void>;
  note(message: string): void;
  error(message: string): void;
  exitProcess(code: number): never;
};

type WorkloadResolutionInput = Parameters<
  typeof managedWorkloadOnboard.resolveOnboardSandboxWorkloadReceipt
>[0];
type RegistrationSeed = Omit<
  CreatedSandboxRegistrationInput,
  | "imageTag"
  | "workload"
  | "hermesDashboardState"
  | "dashboardPort"
  | "dashboardExternalUrl"
  | "lifecycleGeneration"
  | "lifecycleLiveIdentityFingerprint"
  | "inferenceRouteReservation"
  | "verifiedCreate"
>;

export interface CreatedSandboxCompletionOptions {
  readonly onRegistered?: () => void;
  readonly finalization: CreatedSandboxFinalizationOptions;
  readonly registration: RegistrationSeed;
  readonly policy: {
    readonly initialPolicyPath: string;
    readonly compatibilityPolicyPath: string | null;
    readonly getVerifiedCreateBoundary: () => VerifiedSandboxCreateBoundary;
    readonly getVerifiedCreateRegistrationAuthority: () => NonNullable<
      CreatedSandboxRegistrationInput["verifiedCreate"]
    >;
  };
  readonly gpu: {
    readonly commandExecutor: OpenShellSandboxBufferedCommandExecutor;
    readonly config: Parameters<
      typeof dockerGpuLocalInference.verifyGpuSandboxLocalInferenceAndCommitAfterReady
    >[0];
    readonly provider: string;
    readonly dockerDriverGateway: boolean;
    readonly verifyDirectSandboxGpu: (sandboxName: string) => SandboxGpuProofResult;
    readonly resolveOpenShellGpuDiagnostics: () =>
      | NonNullable<
          Parameters<
            typeof dockerGpuLocalInference.verifyGpuSandboxLocalInferenceAndCommitAfterReady
          >[2]["openShellGpuDiagnostics"]
        >
      | undefined;
    readonly runCaptureOpenshell: NonNullable<
      Parameters<
        typeof dockerGpuLocalInference.verifyGpuSandboxLocalInferenceAndCommitAfterReady
      >[2]["runCaptureOpenshell"]
    >;
    readonly persistFinalHandoffAcknowledgement: (
      runtimePatch: SandboxGpuCreateFlowResult["runtimePatch"],
    ) => void;
    readonly persistFinalHandoffCommitStarted: (replacementRuntimeId: string | null) => void;
  };
  readonly dashboard: {
    readonly chatUiUrl: string;
    readonly initialHermesState: HermesDashboardOnboardState;
    readonly releasePort: () => Promise<void>;
    readonly getForwardPort: (chatUiUrl: string) => string;
    readonly resolveHermesState: (port: number) => HermesDashboardOnboardState;
  };
  readonly workload: Omit<
    WorkloadResolutionInput,
    "registryImageRef" | "firstCreateOutput" | "createOutput"
  >;
}

export interface CreatedSandboxCompletionDeps extends Omit<
  CreatedSandboxFinalizationDeps,
  "prepareRegistration" | "register" | "revalidatePreparedRegistration"
> {
  readonly retireNativeLocalProviders?: typeof retireUnselectedNativeLocalProviders;
  readonly prepareCreatedSandboxRegistration?: typeof prepareCreatedSandboxRegistration;
  readonly registerCreatedSandbox?: typeof registerCreatedSandbox;
  readonly registerPreparedCreatedSandbox?: typeof registerPreparedCreatedSandbox;
  readonly revalidatePreparedCreatedSandboxRegistration?: typeof revalidatePreparedCreatedSandboxRegistration;
}

export interface CreatedSandboxCompletionActions {
  complete(
    created: SandboxGpuCreateFlowResult | null,
    configuredReceipt: HermesPortableConfiguredReceipt | null,
    providerGpuDisposition: "disabled" | "created" | "hermes",
    manageDashboard: boolean,
    resolveLifecycleRegistrationFields: () => Pick<SandboxEntry, "lifecycleGeneration">,
    lifecycle:
      | CreatedSandboxLifecycle
      | ReturnType<typeof createHermesPortableCreatedSandboxLifecycle>,
    inferenceRouteReservation?: QualifiedSandboxInferenceRouteReservation,
  ): Promise<SandboxEntry | void>;
}

type OnboardCreatedSandboxRegistration = (
  created: SandboxGpuCreateFlowResult | null,
  configuredReceipt: HermesPortableConfiguredReceipt | null,
  configuredLiveIdentityFingerprint?: string,
  revalidateHermesAuthority?: () => string | Promise<string>,
  inferenceRouteReservation?: QualifiedSandboxInferenceRouteReservation,
) => Promise<SandboxEntry | void>;

/** Bind the post-create registration callback to its finalization authorities. */
export function createOnboardCreatedSandboxRegistration(input: {
  readonly completion: CreatedSandboxCompletionActions;
  readonly createdLifecycle: CreatedSandboxLifecycle;
  readonly cleanupBuildContext: () => void;
  readonly manageDashboard: boolean;
  readonly sandboxGpuEnabled: boolean;
}): OnboardCreatedSandboxRegistration {
  return async (
    created,
    configuredReceipt,
    configuredLiveIdentityFingerprint,
    revalidate,
    inferenceRouteReservation,
  ) => {
    if (!created && !configuredReceipt) {
      throw new Error("Sandbox registration requires create or Hermes receipt authority.");
    }
    if (!created) {
      throw new Error(
        "Hermes portable resume cannot publish sandbox authority without a verified create checkpoint from this process.",
      );
    }
    input.cleanupBuildContext();
    const providerGpuDisposition = !input.sandboxGpuEnabled
      ? "disabled"
      : configuredReceipt
        ? "hermes"
        : "created";
    const lifecycle = configuredReceipt
      ? createHermesPortableCreatedSandboxLifecycle(
          configuredReceipt,
          revalidate ??
            (() => {
              throw new Error(
                "Hermes portable registry publication has no revalidation authority.",
              );
            }),
        )
      : input.createdLifecycle;
    await input.completion.complete(
      created,
      configuredReceipt,
      providerGpuDisposition,
      input.manageDashboard,
      () =>
        configuredReceipt
          ? {
              lifecycleGeneration: configuredReceipt.lifecycleGeneration,
              lifecycleLiveIdentityFingerprint: configuredLiveIdentityFingerprint,
            }
          : created!.lifecycleRegistrationFields,
      lifecycle,
      inferenceRouteReservation,
    );
  };
}

/** Finish ordinary post-registration actions after portable onboarding has returned. */
export async function completeOrdinaryOnboardSandboxCreation(
  input: {
    readonly sandboxName: string;
    readonly sandboxWasLiveDefault: boolean;
    readonly gatewayPort: number;
    readonly runtimeFields: RegistrationSeed["runtimeFields"];
    readonly messagingProviders: readonly string[];
    readonly liveExists: boolean;
    readonly lifecycleLiveIdentityFingerprint?: string;
  },
  deps: {
    readonly setDefault: (sandboxName: string) => void;
    readonly runFile: (command: string, args: string[], options: { ignoreError: true }) => unknown;
    readonly scriptsDir: string;
    readonly gatewayName: string;
    readonly providerExistsInGateway: (providerName: string) => boolean | Promise<boolean>;
    readonly armCancelRollback: (sandboxName: string, sandboxIdentityFingerprint: string) => void;
    readonly markCancellationRecovery: (sandboxName: string) => unknown;
    readonly dockerInfoFormat: Parameters<typeof warnIfLandlockUnsupported>[0]["dockerInfoFormat"];
    readonly runCapture: Parameters<typeof warnIfLandlockUnsupported>[0]["runCapture"];
    readonly revalidateSandboxIdentity: (operation: string) => void;
    readonly applyVmDnsMonkeypatch?: typeof applyOnboardVmDnsMonkeypatch;
  },
): Promise<string> {
  deps.revalidateSandboxIdentity(`completing sandbox '${input.sandboxName}'`);
  restoreDefaultAfterRecreate(deps.setDefault, input.sandboxName, input.sandboxWasLiveDefault);
  deps.revalidateSandboxIdentity(`starting DNS setup for sandbox '${input.sandboxName}'`);
  if (input.runtimeFields.openshellDriver === "kubernetes") {
    console.log("  Setting up sandbox DNS proxy...");
    deps.runFile(
      "bash",
      [path.join(deps.scriptsDir, "setup-dns-proxy.sh"), deps.gatewayName, input.sandboxName],
      { ignoreError: true },
    );
    deps.revalidateSandboxIdentity(`applying DNS settings for sandbox '${input.sandboxName}'`);
  }
  (deps.applyVmDnsMonkeypatch ?? applyOnboardVmDnsMonkeypatch)(
    input.sandboxName,
    { ...input.runtimeFields, gatewayPort: input.gatewayPort },
    { revalidateSandboxIdentity: deps.revalidateSandboxIdentity },
  );
  for (const provider of input.messagingProviders) {
    if (!(await deps.providerExistsInGateway(provider))) printMessagingProviderMissing(provider);
  }
  deps.revalidateSandboxIdentity(`reporting sandbox '${input.sandboxName}' creation success`);
  console.log(`  ✓ Sandbox '${input.sandboxName}' created`);
  warnIfLandlockUnsupported(deps);
  if (!input.liveExists) {
    const lifecycleLiveIdentityFingerprint = input.lifecycleLiveIdentityFingerprint;
    if (
      !lifecycleLiveIdentityFingerprint ||
      !/^[0-9a-f]{64}$/u.test(lifecycleLiveIdentityFingerprint)
    ) {
      deps.markCancellationRecovery(input.sandboxName);
      for (const line of [
        "",
        `  Sandbox '${input.sandboxName}' was created on gateway '${deps.gatewayName}', but NemoClaw could not verify its durable identity.`,
        "  The sandbox registry entry and onboarding session were preserved for recovery.",
        "  Do not delete the sandbox by mutable sandbox name.",
        `  Run '${cliName()} ${input.sandboxName} destroy'. It can clear retained recovery only after OpenShell confirms the sandbox absent.`,
        "  Until recovery completes, use a different explicit sandbox name for new onboarding.",
      ]) {
        console.error(line);
      }
      throw new Error(`Sandbox '${input.sandboxName}' has no exact identity for cancel recovery.`);
    }
    deps.armCancelRollback(input.sandboxName, lifecycleLiveIdentityFingerprint);
  }
  return input.sandboxName;
}

/** Revalidate the configuring receipt at both registry-publication checks. */
export function createHermesPortableCreatedSandboxLifecycle(
  receipt: HermesPortableConfiguredReceipt,
  revalidate: () => string | Promise<string>,
) {
  const requireCurrent = async () => ({
    lifecycleGeneration: receipt.lifecycleGeneration,
    lifecycleLiveIdentityFingerprint: await revalidate(),
  });
  return {
    generation: receipt.lifecycleGeneration,
    recordExactIdentity: async (liveIdentityFingerprint: string) => {
      const current = await requireCurrent();
      if (current.lifecycleLiveIdentityFingerprint !== liveIdentityFingerprint) {
        throw new Error("Hermes portable created identity disagrees with receipt authority.");
      }
      return current;
    },
    capture: async (fields: Pick<SandboxEntry, "lifecycleGeneration">) => {
      if (fields.lifecycleGeneration !== receipt.lifecycleGeneration) {
        throw new Error("Hermes portable registry generation disagrees with receipt authority.");
      }
      return requireCurrent();
    },
    revalidate: async (registration: CreatedSandboxLifecycleRegistration) => {
      const current = await requireCurrent();
      if (
        registration.lifecycleGeneration !== current.lifecycleGeneration ||
        registration.lifecycleLiveIdentityFingerprint !== current.lifecycleLiveIdentityFingerprint
      ) {
        throw new Error("Hermes portable registry publication disagrees with receipt authority.");
      }
      return current;
    },
  };
}

/** Keep post-Ready action bodies with the finalization owner while onboarding retains decisions. */
export function createCreatedSandboxCompletionActions(
  options: CreatedSandboxCompletionOptions,
  deps: CreatedSandboxCompletionDeps,
): CreatedSandboxCompletionActions {
  let chatUiUrl = options.dashboard.chatUiUrl;
  let dashboardPort = 0;
  let dashboardExternalUrl: string | null = null;
  let hermesDashboardState = options.dashboard.initialHermesState;
  async function verifyCreatedProviderGpu(
    created: SandboxGpuCreateFlowResult,
    resolveInferenceRoute: () => dockerGpuLocalInference.GpuSandboxInferenceRoute,
  ): Promise<void> {
    await dockerGpuLocalInference.verifyGpuSandboxLocalInferenceAndCommitAfterReady(
      options.gpu.config,
      options.gpu.provider,
      {
        sandboxName: options.finalization.sandboxName,
        resolveInferenceRoute,
        dockerDriverGateway: options.gpu.dockerDriverGateway,
        selectedRoute: created.route,
        verifyDirectSandboxGpu: options.gpu.verifyDirectSandboxGpu,
        openShellGpuDiagnostics: options.gpu.resolveOpenShellGpuDiagnostics(),
        runCaptureOpenshell: options.gpu.runCaptureOpenshell,
        deps: { commandExecutor: options.gpu.commandExecutor },
        log: console.log,
      },
      created.runtimePatch,
      () =>
        deps.revalidateSandboxIdentity?.(
          `committing GPU capability for sandbox '${options.finalization.sandboxName}'`,
        ),
      options.gpu.persistFinalHandoffCommitStarted,
      () => options.gpu.persistFinalHandoffAcknowledgement(created.runtimePatch),
    );
  }
  async function recordHermesGpuProof(): Promise<void> {
    await dockerGpuLocalInference.verifyGpuSandboxAccessAfterReady(options.gpu.config, {
      sandboxName: options.finalization.sandboxName,
      dockerDriverGateway: options.gpu.dockerDriverGateway,
      selectedRoute: "native",
      verifyDirectSandboxGpu: options.gpu.verifyDirectSandboxGpu,
      selectedMode: () => null,
      openShellGpuDiagnostics: options.gpu.resolveOpenShellGpuDiagnostics(),
      runCaptureOpenshell: options.gpu.runCaptureOpenshell,
    });
  }
  async function finalizeDashboard(): Promise<void> {
    await options.dashboard.releasePort();
    deps.revalidateSandboxIdentity?.(
      `recording dashboard capability for sandbox '${options.finalization.sandboxName}'`,
    );
    dashboardPort = Number(options.dashboard.getForwardPort(chatUiUrl));
    if (!Number.isInteger(dashboardPort) || dashboardPort < 1 || dashboardPort > 65_535) {
      throw new Error(
        `Reserved dashboard port is invalid for sandbox '${options.finalization.sandboxName}'.`,
      );
    }
    process.env.CHAT_UI_URL = chatUiUrl;
    dashboardExternalUrl = resolveExternalDashboardUrl(chatUiUrl);
    hermesDashboardState = options.dashboard.resolveHermesState(dashboardPort);
    deps.revalidateSandboxIdentity?.(
      `recording Hermes dashboard capability for sandbox '${options.finalization.sandboxName}'`,
    );
  }
  return {
    complete: async (
      created,
      configuredReceipt,
      providerGpuDisposition,
      manageDashboard,
      resolveLifecycleRegistrationFields,
      lifecycle,
      inferenceRouteReservation,
    ) => {
      const verifiedLifecycle = await lifecycle.revalidate(
        await lifecycle.capture(resolveLifecycleRegistrationFields()),
      );
      const verifiedCreateBoundary = options.policy.getVerifiedCreateBoundary();
      assertVerifiedCreateBoundaryMatchesLifecycle(
        verifiedCreateBoundary,
        options.finalization.sandboxName,
        options.registration.gatewayName,
        options.registration.gatewayPort,
        verifiedLifecycle,
      );
      deps.revalidateSandboxIdentity?.(
        `finalizing verified policy for sandbox '${options.finalization.sandboxName}'`,
      );
      const verifiedRegistrationAuthority = () => {
        const verifiedCreate = options.policy.getVerifiedCreateRegistrationAuthority();
        assertVerifiedCreateMatchesCreateBoundary(verifiedCreateBoundary, verifiedCreate);
        if (
          inferenceRouteReservation &&
          !isDeepStrictEqual(inferenceRouteReservation, verifiedCreate.reservation)
        ) {
          throw new Error(
            "Sandbox registration inference route differs from its verified create reservation.",
          );
        }
        return verifiedCreate;
      };
      if (providerGpuDisposition === "created") {
        deps.revalidateSandboxIdentity?.(
          `committing GPU capability for sandbox '${options.finalization.sandboxName}'`,
        );
        await verifyCreatedProviderGpu(created!, () =>
          dockerGpuLocalInference.resolveGpuSandboxInferenceRoute(
            options.finalization.sandboxName,
            options.registration.gatewayName,
            options.finalization.targetAgentType,
            options.gpu.provider,
            verifiedRegistrationAuthority().reservation,
          ),
        );
      } else if (providerGpuDisposition === "hermes") {
        deps.revalidateSandboxIdentity?.(
          `recording GPU capability for sandbox '${options.finalization.sandboxName}'`,
        );
        await recordHermesGpuProof();
      }
      if (manageDashboard) {
        deps.revalidateSandboxIdentity?.(
          `configuring dashboard capability for sandbox '${options.finalization.sandboxName}'`,
        );
        await finalizeDashboard();
      }
      const resolved = managedWorkloadOnboard.resolveOnboardSandboxWorkloadReceipt({
        ...options.workload,
        registryImageRef: created?.registryImageRef ?? configuredReceipt?.container.imageId ?? null,
        firstCreateOutput: created?.origin === "created" ? created.firstCreateOutput : "",
        createOutput: created?.origin === "created" ? created.createResult.output : "",
      });
      const finalLifecycle = await lifecycle.revalidate(verifiedLifecycle);
      assertVerifiedCreateBoundaryMatchesLifecycle(
        verifiedCreateBoundary,
        options.finalization.sandboxName,
        options.registration.gatewayName,
        options.registration.gatewayPort,
        finalLifecycle,
      );
      deps.revalidateSandboxIdentity?.(
        `publishing sandbox '${options.finalization.sandboxName}' registry authority`,
      );
      const registrationInput = async (
        revalidateLifecycle: boolean,
      ): Promise<CreatedSandboxRegistrationInput> => {
        const currentLifecycle = revalidateLifecycle
          ? await lifecycle.revalidate(finalLifecycle)
          : finalLifecycle;
        assertVerifiedCreateBoundaryMatchesLifecycle(
          verifiedCreateBoundary,
          options.finalization.sandboxName,
          options.registration.gatewayName,
          options.registration.gatewayPort,
          currentLifecycle,
        );
        const verifiedCreate = verifiedRegistrationAuthority();
        const verifiedInferenceRouteReservation = verifiedCreate.reservation;
        return {
          ...options.registration,
          inferenceSelection: verifiedInferenceRouteReservation.authority.selection,
          runtimeFields: {
            ...options.registration.runtimeFields,
            sandboxGpuProof:
              options.gpu.config.sandboxGpuProof ??
              options.registration.runtimeFields.sandboxGpuProof,
            openshellVersion:
              configuredReceipt?.openshellExecutableAuthority.version ??
              options.registration.runtimeFields.openshellVersion,
          },
          hermesPortableLifecycle: configuredReceipt !== null,
          imageTag: resolved.resolvedImageTag,
          workload: resolved.workloadReceipt,
          hermesDashboardState,
          dashboardPort,
          dashboardExternalUrl,
          ...currentLifecycle,
          inferenceRouteReservation: verifiedInferenceRouteReservation,
          verifiedCreate,
        };
      };
      return finalizeCreatedSandbox(
        {
          ...options.finalization,
          gatewayName: options.registration.gatewayName,
        },
        {
          ...deps,
          prepareRegistration: async () =>
            (deps.prepareCreatedSandboxRegistration ?? prepareCreatedSandboxRegistration)(
              await registrationInput(true),
            ),
          revalidatePreparedRegistration: async (prepared) =>
            (
              deps.revalidatePreparedCreatedSandboxRegistration ??
              revalidatePreparedCreatedSandboxRegistration
            )(await registrationInput(true), prepared),
          register: async (prepared) => {
            const input = await registrationInput(prepared !== undefined);
            const registered = prepared
              ? (deps.registerPreparedCreatedSandbox ?? registerPreparedCreatedSandbox)(
                  input,
                  prepared,
                )
              : (deps.registerCreatedSandbox ?? registerCreatedSandbox)(input);
            options.onRegistered?.();
            // Reservation is too early: the former sandbox may still need its provider.
            // Retirement failure retains the committed selection and cleanup authority.
            await retireUnselectedCreatedSandboxProviders(
              {
                sandboxName: input.sandboxName,
                gatewayName: input.gatewayName,
                selected: registered.nativeLocalProviderAttachment,
              },
              deps.retireNativeLocalProviders,
            );
            return registered;
          },
        },
      );
    },
  };
}

function assertVerifiedCreateMatchesCreateBoundary(
  boundary: VerifiedSandboxCreateBoundary,
  verifiedCreate: NonNullable<CreatedSandboxRegistrationInput["verifiedCreate"]>,
): void {
  const {
    exactFinalHandoffCommitStarted: _commitStarted,
    exactFinalHandoffRuntimeId: _runtimeId,
    exactFinalHandoffAcknowledged: _acknowledged,
    restoreSnapshot: _restoreSnapshot,
    cleanupAuthority: _cleanupAuthority,
    ...identity
  } = verifiedCreate.checkpoint;
  if (!isDeepStrictEqual(identity, pendingSandboxCreateIdentityForBoundary(boundary))) {
    throw new Error("Pending sandbox create identity does not match the final create boundary.");
  }
}

function assertVerifiedCreateBoundaryMatchesLifecycle(
  boundary: VerifiedSandboxCreateBoundary,
  sandboxName: string,
  gatewayName: string,
  gatewayPort: number,
  lifecycle: CreatedSandboxLifecycleRegistration,
): void {
  if (
    boundary.sandboxName !== sandboxName ||
    boundary.gatewayName !== gatewayName ||
    boundary.gatewayPort !== gatewayPort ||
    boundary.lifecycleGeneration !== lifecycle.lifecycleGeneration ||
    boundary.lifecycleLiveIdentityFingerprint !== lifecycle.lifecycleLiveIdentityFingerprint
  ) {
    throw new Error("Verified sandbox create identity does not match the final lifecycle.");
  }
}

type OnboardCreateIntent = {
  readonly endpointSource?: RegistrationSeed["inferenceSelection"]["endpointSource"];
  readonly deferredN1xManagedVllmPreviewIntent?: RegistrationSeed["deferredN1xManagedVllmPreviewIntent"];
  readonly observabilityEnabled?: boolean;
} | null;
type OnboardResolvedCreateIntent = {
  readonly registeredInferenceProviderAttachment?: SandboxEntry["registeredInferenceProviderAttachment"];
  readonly nativeLocalProviderAttachment?: SandboxEntry["nativeLocalProviderAttachment"];
  readonly nativeHostedProviderAttachment?: SandboxEntry["nativeHostedProviderAttachment"];
  readonly nativeNvidiaProviderAttachment?: SandboxEntry["nativeNvidiaProviderAttachment"];
  readonly policy: {
    readonly options: object;
  };
  readonly hostMounts?: RegistrationSeed["hostMounts"];
};
type OnboardCreateContext = {
  readonly createIntent: OnboardCreateIntent;
  readonly resolvedCreateIntent: OnboardResolvedCreateIntent;
  readonly getRegisteredInferenceProviderAttachment?: () => SandboxEntry["registeredInferenceProviderAttachment"];
  readonly onRegistered?: () => void;
  readonly reconcileOpenClawInference?: boolean;
};
type OnboardAgentFlags = {
  readonly customOpenClawImage: boolean;
  readonly isManagedDcodeAgent: boolean;
  readonly externalImage?: boolean;
};
type OnboardInferenceSelection = {
  readonly provider: string;
  readonly model: string;
  readonly preferredInferenceApi: string | null;
  readonly endpointUrl: string | null;
};
type OnboardMessagingRegistration = {
  readonly plannedMessagingState: RegistrationSeed["plannedMessagingState"];
  readonly hermesToolGateways: string[];
};
type OnboardCreationFidelity = {
  readonly webSearchConfig: Parameters<typeof creationFidelity>[0];
  readonly hermesAuthMethod: Parameters<typeof creationFidelity>[2];
};
type OnboardSandboxRegistrationOptions = {
  readonly toolDisclosure: RegistrationSeed["toolDisclosure"];
  readonly dcodeAutoApprovalMode: RegistrationSeed["dcodeAutoApprovalMode"];
};
type OnboardGatewayBinding = {
  readonly gatewayName: string;
  readonly gatewayPort: number;
  readonly openshellGatewayStateDir?: string | null;
};
type OnboardPreparedPolicy = Pick<
  managedWorkloadOnboard.PreparedOnboardSandboxWorkloadLaunch,
  "initialSandboxPolicy" | "dashboardRemoteBindPrepared"
> & {
  readonly compatibilityPolicyPath: string | null;
  readonly getVerifiedCreateBoundary: () => VerifiedSandboxCreateBoundary;
  readonly getVerifiedCreateRegistrationAuthority: () => NonNullable<
    CreatedSandboxRegistrationInput["verifiedCreate"]
  >;
  readonly revalidateSandboxIdentity: (operation: string) => void;
  readonly persistFinalHandoffAcknowledgement: (
    runtimePatch: SandboxGpuCreateFlowResult["runtimePatch"],
  ) => void;
  readonly persistFinalHandoffCommitStarted: (replacementRuntimeId: string | null) => void;
  readonly restoreSnapshot?: PendingSandboxRestoreSnapshot;
  readonly preserveSnapshotRestoreForResume?: (cause?: unknown) => never;
};

/** Assemble the exact post-Ready owners without adding an onboarding decision. */
export function createOnboardCreatedSandboxCompletion(
  sandboxName: string,
  restoreBackupPath: string | null,
  pendingStateRestoreBackupPath: string | null,
  agent: RegistrationSeed["agent"],
  fromDockerfile: string | null,
  agentFlags: OnboardAgentFlags,
  inference: OnboardInferenceSelection,
  createContext: OnboardCreateContext,
  runtimeFields: RegistrationSeed["runtimeFields"],
  portableLifecycle: boolean,
  sandboxRegistrationOptions: OnboardSandboxRegistrationOptions,
  creation: OnboardCreationFidelity,
  messaging: OnboardMessagingRegistration,
  hermesApiPort: number | null,
  gateway: OnboardGatewayBinding,
  preparedPolicy: OnboardPreparedPolicy,
  prebuildImageRef: string | null,
  buildId: string,
  gpuConfig: CreatedSandboxCompletionOptions["gpu"]["config"],
  dockerDriverGateway: boolean,
  verifyDirectSandboxGpu: CreatedSandboxCompletionOptions["gpu"]["verifyDirectSandboxGpu"],
  runCaptureOpenshell: CreatedSandboxCompletionOptions["gpu"]["runCaptureOpenshell"],
  chatUiUrl: string,
  initialHermesDashboardState: HermesDashboardOnboardState,
  releaseDashboardPort: CreatedSandboxCompletionOptions["dashboard"]["releasePort"],
  getDashboardForwardPort: CreatedSandboxCompletionOptions["dashboard"]["getForwardPort"],
  resolveHermesDashboardState: CreatedSandboxCompletionOptions["dashboard"]["resolveHermesState"],
  workloadRuntime: WorkloadResolutionInput["runtime"],
  workload: WorkloadResolutionInput["workload"],
  note: (message: string) => void,
  commandExecutor: OpenShellSandboxBufferedCommandExecutor,
  resolveOpenShellGpuDiagnostics: CreatedSandboxCompletionOptions["gpu"]["resolveOpenShellGpuDiagnostics"],
  previousEntry?: SandboxEntry | null,
): CreatedSandboxCompletionActions {
  const { provider, model, preferredInferenceApi, endpointUrl } = inference;
  const { createIntent, resolvedCreateIntent } = createContext;
  const selectedRestoreManifest = restoreBackupPath
    ? sandboxState.getLatestBackup(sandboxName)
    : null;
  if (restoreBackupPath && selectedRestoreManifest?.backupPath !== restoreBackupPath) {
    throw new OnboardRestoreSnapshotDriftError(
      `Selected restore snapshot for '${sandboxName}' changed before sandbox creation. Retry the upgrade so it can bind current snapshot authority.`,
    );
  }
  return createCreatedSandboxCompletionActions(
    {
      onRegistered: createContext.onRegistered,
      finalization: {
        sandboxName,
        gatewayName: gateway.gatewayName,
        restoreBackupPath,
        preUpgradeBackup: pendingStateRestoreBackupPath !== null,
        previousEntry,
        targetAgentType: agent?.name ?? "openclaw",
        customImage: Boolean(fromDockerfile) || agentFlags.externalImage === true,
        reconcileOpenClawInference: createContext.reconcileOpenClawInference,
        validateManagedDcode: agentFlags.isManagedDcodeAgent,
        provider,
        model,
        preferredInferenceApi,
        endpointUrl: resolvedCreateIntent.nativeLocalProviderAttachment?.endpointUrl ?? endpointUrl,
        get registeredInferenceProviderAttachment() {
          return (
            createContext.getRegisteredInferenceProviderAttachment?.() ??
            resolvedCreateIntent.registeredInferenceProviderAttachment
          );
        },
        nativeProvider: Boolean(
          resolvedCreateIntent.registeredInferenceProviderAttachment ||
          resolvedCreateIntent.nativeLocalProviderAttachment ||
          resolvedCreateIntent.nativeHostedProviderAttachment ||
          resolvedCreateIntent.nativeNvidiaProviderAttachment,
        ),
      },
      registration: {
        sandboxName,
        get registeredInferenceProviderAttachment() {
          return (
            createContext.getRegisteredInferenceProviderAttachment?.() ??
            resolvedCreateIntent.registeredInferenceProviderAttachment
          );
        },
        inferenceSelection: selection(
          sandboxName,
          provider,
          model,
          preferredInferenceApi,
          createIntent?.endpointSource ?? null,
        ),
        ...(createIntent?.deferredN1xManagedVllmPreviewIntent
          ? { deferredN1xManagedVllmPreviewIntent: true as const }
          : {}),
        runtimeFields,
        agent,
        agentVersionKnown: !fromDockerfile && agentFlags.externalImage !== true,
        portableLifecycle,
        toolDisclosure: sandboxRegistrationOptions.toolDisclosure,
        observabilityEnabled: createIntent?.observabilityEnabled === true,
        ...(agentFlags.isManagedDcodeAgent
          ? {
              dcodeAutoApprovalMode: sandboxRegistrationOptions.dcodeAutoApprovalMode,
            }
          : {}),
        ...creationFidelity(
          creation.webSearchConfig,
          fromDockerfile,
          creation.hermesAuthMethod,
          preparedPolicy.dashboardRemoteBindPrepared,
        ),
        ...messaging,
        hermesApiPort,
        ...gateway,
        hostMounts: resolvedCreateIntent.hostMounts,
      },
      policy: {
        initialPolicyPath: preparedPolicy.initialSandboxPolicy.policyPath,
        compatibilityPolicyPath: preparedPolicy.compatibilityPolicyPath,
        getVerifiedCreateBoundary: preparedPolicy.getVerifiedCreateBoundary,
        getVerifiedCreateRegistrationAuthority:
          preparedPolicy.getVerifiedCreateRegistrationAuthority,
      },
      gpu: {
        commandExecutor,
        config: gpuConfig,
        provider,
        dockerDriverGateway,
        verifyDirectSandboxGpu,
        resolveOpenShellGpuDiagnostics,
        runCaptureOpenshell,
        persistFinalHandoffAcknowledgement: preparedPolicy.persistFinalHandoffAcknowledgement,
        persistFinalHandoffCommitStarted: preparedPolicy.persistFinalHandoffCommitStarted,
      },
      dashboard: {
        chatUiUrl,
        initialHermesState: initialHermesDashboardState,
        releasePort: releaseDashboardPort,
        getForwardPort: getDashboardForwardPort,
        resolveHermesState: resolveHermesDashboardState,
      },
      workload: {
        runtime: workloadRuntime,
        workload,
        prebuildImageRef,
        buildId,
        extractBuiltImageRef: buildContext.extractBuiltImageRef,
        resolveSandboxImageTagFromCreateOutput,
      },
    },
    {
      restoreRecreatedSandboxState: (name, backupPath, restoreOptions, resolveTarget) => {
        if (preparedPolicy.restoreSnapshot) {
          qualifyOnboardRestoreSnapshot(
            name,
            restoreOptions.targetAgentType ?? "openclaw",
            backupPath,
            preparedPolicy.restoreSnapshot,
          );
        }
        return restoreSelectedOnboardSnapshot(
          name,
          backupPath,
          restoreOptions,
          resolveTarget,
          undefined,
          preparedPolicy.restoreSnapshot,
        );
      },
      ...(preparedPolicy.preserveSnapshotRestoreForResume
        ? { preserveSnapshotRestoreForResume: preparedPolicy.preserveSnapshotRestoreForResume }
        : {}),
      getDcodeSelectionDrift: createDcodeSelectionDriftReader(
        commandExecutor,
        () => gateway.gatewayName,
      ),
      migrateHermesLegacyDashboardState: (name) =>
        migrateHermesLegacyDashboardState(name, undefined, {
          commandExecutor,
          gatewayName: gateway.gatewayName,
        }),
      note,
      error: console.error,
      exitProcess: (code) => process.exit(code),
      revalidateSandboxIdentity: preparedPolicy.revalidateSandboxIdentity,
    },
  );
}

/** Restore state and validate the live managed DCode route before registry publication. */
export async function finalizeCreatedSandbox(
  options: CreatedSandboxFinalizationOptions,
  deps: CreatedSandboxFinalizationDeps,
): Promise<SandboxEntry | void> {
  const reportUnregisteredSandboxRecovery = (): void => {
    deps.error(
      `  NemoClaw left unregistered sandbox '${options.sandboxName}' in place because OpenShell can delete it only by mutable name.`,
    );
    deps.error(
      `  Recovery remains blocked while this sandbox exists. Do not delete it by mutable name; run '${cliName()} ${options.sandboxName} destroy' to check for authoritative absence.`,
    );
  };
  let preparedRegistration: SandboxEntry | undefined;
  let openClawRestoreWindow: OpenClawPostRestoreDoctorWindow | null = null;
  let verifyHermesRestoredStartup: RestoreResult["verifyHermesRestoredStartup"];
  const abortOpenClawRestoreWindow = async (): Promise<boolean> => {
    if (!openClawRestoreWindow) return true;
    const aborted = await abortUnregisteredOpenClawPostRestoreDoctor(openClawRestoreWindow);
    if (!aborted.ok) {
      deps.error(
        `  OpenClaw offline restore cleanup did not converge (${aborted.stage}: ${aborted.detail}).`,
      );
    }
    openClawRestoreWindow = null;
    return aborted.ok;
  };
  const preserveFailedSnapshotRestore = async (cause?: unknown): Promise<void> => {
    const cleanupComplete = await abortOpenClawRestoreWindow();
    if (deps.preserveSnapshotRestoreForResume) {
      if (!cleanupComplete) {
        throw new Error(
          "Offline restore cleanup did not converge; snapshot resume authority was not released.",
        );
      }
      deps.preserveSnapshotRestoreForResume(cause);
    }
  };
  const verifyRestoredStartup = async (): Promise<void> => {
    try {
      await verifyHermesRestoredStartup?.();
    } catch (error) {
      await preserveFailedSnapshotRestore(error);
      throw error;
    }
  };
  if (options.restoreBackupPath) {
    deps.note(
      options.preUpgradeBackup
        ? "  Restoring workspace state from pre-upgrade backup..."
        : "  Restoring workspace state from pre-recreate backup...",
    );
    deps.revalidateSandboxIdentity?.(`restoring files for sandbox '${options.sandboxName}'`);
    if (!deps.prepareRegistration || !deps.revalidatePreparedRegistration) {
      deps.error(
        `  Managed rebuild restore has no prepared registration authority for sandbox '${options.sandboxName}'.`,
      );
      deps.error("  State was not restored and registry metadata was not updated.");
      reportUnregisteredSandboxRecovery();
      deps.error(`  Manual recovery: ${options.restoreBackupPath}`);
      return deps.exitProcess(1);
    }
    preparedRegistration = await deps.prepareRegistration();
    if (options.targetAgentType === "openclaw") {
      deps.revalidateSandboxIdentity?.(
        `entering offline state restore for sandbox '${options.sandboxName}'`,
      );
      const maintenanceWindow = await beginUnregisteredOpenClawBackupQuiesce(options.sandboxName);
      if (!maintenanceWindow.ok) {
        deps.error(
          `  OpenClaw state restore could not enter its gateway-down maintenance window (${maintenanceWindow.stage}: ${maintenanceWindow.detail}).`,
        );
        deps.error("  State was not restored and registry metadata was not updated.");
        reportUnregisteredSandboxRecovery();
        deps.error(`  Manual recovery: ${options.restoreBackupPath}`);
        return deps.exitProcess(1);
      }
      openClawRestoreWindow = maintenanceWindow.window;
    }
    const restoreOptions = {
      targetAgentType: options.targetAgentType,
      // A recorded provider or model change owns the generated Deep Agents config.
      ...(options.reconcileOpenClawInference &&
      !options.customImage &&
      options.targetAgentType === "langchain-deepagents-code"
        ? { keepReplacementDeepAgentsConfig: true as const }
        : {}),
    } satisfies RecreatedSandboxRestoreOptions;
    const resolveTarget = async () => {
      preparedRegistration = await deps.revalidatePreparedRegistration!(preparedRegistration!);
      return preparedRegistration;
    };
    let restore: RestoreResult;
    try {
      restore = await deps.restoreRecreatedSandboxState(
        options.sandboxName,
        options.restoreBackupPath,
        restoreOptions,
        resolveTarget,
      );
    } catch (error) {
      await preserveFailedSnapshotRestore(error);
      throw error;
    }
    deps.revalidateSandboxIdentity?.(
      `reporting restored state for sandbox '${options.sandboxName}'`,
    );
    if (restore.success) {
      if (options.targetAgentType === "hermes") {
        verifyHermesRestoredStartup = restore.verifyHermesRestoredStartup;
        await verifyRestoredStartup();
        deps.revalidateSandboxIdentity?.(
          `migrating restored Hermes dashboard state for sandbox '${options.sandboxName}'`,
        );
        const migrate = deps.migrateHermesLegacyDashboardState ?? migrateHermesLegacyDashboardState;
        let migration: Awaited<ReturnType<typeof migrateHermesLegacyDashboardState>> = null;
        let migrationError: unknown;
        try {
          migration = await migrate(options.sandboxName);
        } catch (error) {
          migrationError = error;
          deps.error(
            `  Hermes legacy dashboard-state migration transport failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        if (migration?.status !== 0) {
          deps.error(
            "  Restored state could not be published because Hermes legacy dashboard-state migration did not complete.",
          );
          deps.error("  Registry metadata was not updated.");
          const detail = migration?.stderr.trim();
          if (detail) deps.error(`  ${detail.slice(0, 500)}`);
          deps.error(`  ${hermesDashboardStateMigrationRecoveryGuidance(options.sandboxName)}`);
          await preserveFailedSnapshotRestore(
            migrationError ??
              new Error(
                `Hermes legacy dashboard-state migration failed${detail ? `: ${detail.slice(0, 500)}` : "."}`,
              ),
          );
          reportUnregisteredSandboxRecovery();
          deps.error(`  Keep the snapshot for manual recovery: ${options.restoreBackupPath}`);
          return deps.exitProcess(1);
        }
        await verifyRestoredStartup();
      }
      deps.note(
        `  ✓ State restored (${restore.restoredDirs.length} directories, ${restore.restoredFiles.length} files)`,
      );
    } else {
      if (restore.error === MANAGED_REBUILD_RESTORE_AUTHORITY_ERROR) {
        await preserveFailedSnapshotRestore(new Error(restore.error));
        deps.error(
          `  Managed rebuild restore is deferred for newly created sandbox '${options.sandboxName}' until its runtime authority can be bound before registry publication.`,
        );
        deps.error("  State was not restored and registry metadata was not updated.");
        reportUnregisteredSandboxRecovery();
        deps.error(`  Manual recovery: ${options.restoreBackupPath}`);
        return deps.exitProcess(1);
      }
      // Source-of-truth review:
      // - Invalid state: a fresh sandbox exists after an external workspace copy fails.
      // - Boundary: restore.success owns copy completeness; live validation owns route integrity.
      // - Source-fix constraint: rollback must span sandbox creation and external copies.
      // - Regression: the partial-workspace-restore test validates fresh config before registration.
      // - Removal: drop this fallback when restore failure can roll back sandbox creation atomically.
      deps.error(
        `  Warning: workspace state restore was incomplete for sandbox '${options.sandboxName}'.`,
      );
      if (restore.failedDirs.length > 0) {
        deps.error(`  Failed directories: ${restore.failedDirs.join(", ")}`);
      }
      if (restore.failedFiles.length > 0) {
        deps.error(`  Failed files: ${restore.failedFiles.join(", ")}`);
      }
      if (restore.error) deps.error(`  Restore reason: ${restore.error}`);
      deps.error(
        "  Workspace state restoration did not complete. Registry metadata was not updated.",
      );
      await preserveFailedSnapshotRestore(
        new Error(restore.error ?? "Workspace state restoration did not complete."),
      );
      reportUnregisteredSandboxRecovery();
      deps.error(`  Keep the snapshot for manual recovery: ${options.restoreBackupPath}`);
      return deps.exitProcess(1);
    }
    if (
      openClawRestoreWindow &&
      (options.reconcileOpenClawInference || options.registeredInferenceProviderAttachment) &&
      !options.customImage
    ) {
      try {
        preparedRegistration = await deps.revalidatePreparedRegistration!(preparedRegistration!);
        if (!options.gatewayName)
          throw new Error("OpenClaw restore reconciliation requires its selected gateway.");
        // Native config mutation rejects legacy schemas. Complete the pinned
        // migrations first while retaining the same gateway-down authority.
        const prepared = await prepareUnregisteredOpenClawPostRestoreDoctor(openClawRestoreWindow);
        if (!prepared.ok) {
          throw new Error(`OpenClaw restored state migration failed (${prepared.stage}).`);
        }
        openClawRestoreWindow = prepared.window;
        await (deps.writeRestoredOpenclawInferenceRoute ?? writeRestoredOpenclawInferenceRoute)(
          options.sandboxName,
          options.model,
          options.provider,
          options.preferredInferenceApi,
          options.gatewayName,
          deps.revalidateSandboxIdentity,
          {
            endpointUrl: options.endpointUrl,
            nativeProvider: options.nativeProvider ?? false,
            ...(options.registeredInferenceProviderAttachment
              ? {
                  registeredInferenceProviderAttachment:
                    options.registeredInferenceProviderAttachment,
                }
              : {}),
          },
        );
      } catch (error) {
        await preserveFailedSnapshotRestore(error);
        throw error;
      }
    }
    if (openClawRestoreWindow) {
      deps.revalidateSandboxIdentity?.(
        `releasing offline state restore for sandbox '${options.sandboxName}'`,
      );
      const resumed = await finishUnregisteredOpenClawPostRestoreDoctor(openClawRestoreWindow);
      if (!resumed.ok) {
        deps.error(
          `  Restored OpenClaw state, but the replacement gateway did not return healthy (${resumed.stage}: ${resumed.detail}).`,
        );
        deps.error("  Registry metadata was not updated.");
        await preserveFailedSnapshotRestore(
          new Error(`OpenClaw restored gateway did not return healthy (${resumed.stage}).`),
        );
        reportUnregisteredSandboxRecovery();
        deps.error(`  Manual recovery: ${options.restoreBackupPath}`);
        return deps.exitProcess(1);
      }
      openClawRestoreWindow = null;
    }
  }

  if (options.validateManagedDcode) {
    const finalSelection = await deps.getDcodeSelectionDrift(
      options.sandboxName,
      options.provider,
      options.model,
      options.preferredInferenceApi,
      options.endpointUrl ?? null,
      options.nativeProvider ?? false,
    );
    if (finalSelection.changed || finalSelection.unknown) {
      deps.error(
        `  DCode live model/provider validation failed for sandbox '${options.sandboxName}'. The sandbox still exists, but its live route is unverified and registry metadata was not updated.`,
      );
      deps.error(
        "  A NemoClaw rebuild is unsafe here because no verified registry metadata exists.",
      );
      reportUnregisteredSandboxRecovery();
      deps.error("  Then rerun the original `nemoclaw onboard` command.");
      if (options.restoreBackupPath) {
        deps.error(`  Manual recovery: ${options.restoreBackupPath}`);
      }
      return deps.exitProcess(1);
    }
  }

  deps.revalidateSandboxIdentity?.(`registering sandbox '${options.sandboxName}'`);
  if (preparedRegistration) {
    preparedRegistration = await deps.revalidatePreparedRegistration!(preparedRegistration);
  }
  await verifyRestoredStartup();
  const registration = await (preparedRegistration
    ? deps.register(preparedRegistration)
    : deps.register());
  if (options.restoreBackupPath && options.previousEntry && options.gatewayName) {
    await preserveRestoredModelSelections(
      options.sandboxName,
      options.gatewayName,
      options.previousEntry,
    );
  }
  return registration;
}
