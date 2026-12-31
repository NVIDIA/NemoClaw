// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  createSdkOpenShellSandboxStateLifecycle,
  type MutateOpenShellSandboxRequest,
  type OpenShellSandboxStateLifecycle,
} from "../../adapters/openshell/sandbox-lifecycle-sdk";

import type {
  RuntimeProviderBundle,
  RuntimeProviderCommandCapture,
  RuntimeProviderPrivilegedSandboxControl,
} from "../runtime-provider/contract";
import type { SandboxEntry } from "../../state/registry/types";
import { DirectSandboxContainerNotFoundError } from "../runtime-provider/privileged-sandbox-control-errors";
import { waitUntil } from "../readiness-wait";
import {
  MANAGED_STARTUP_RUNTIME_EXECUTABLE,
  MANAGED_STARTUP_OWNER_RESULT_MAX_BYTES,
} from "./image-runtime";
import { MANAGED_STARTUP_SHARED_CAPTURE_MAX_BYTES } from "./shared-state-transaction";
import { managedImageRuntimeIdentity } from "../managed-image/agents";
import { managedStartupWorkspaceRoot } from "./state-roots";
import {
  type ManagedStartupRootApplyRequest,
  selectManagedStartupApplicationRuntimeEnvironment,
  serializeManagedStartupRootApplyRequest,
} from "./root-apply";

import {
  OPENCLAW_OWNER_LEASE_EXECUTION_TIMEOUT_MS,
  buildOpenClawBackupQuiesceMarkerStager,
  buildOpenClawOwnerLeaseObserver,
} from "./openclaw-owner-lease";

const FULL_CONTAINER_ID_RE = /^[a-f0-9]{64}$/u;
const IMMUTABLE_IMAGE_ID_RE = /^(?:sha256:)?[a-f0-9]{64}$/u;
const ROOT_APPLY_TIMEOUT_MS = 300_000;
// The managed-startup handoff owns this read-only wait because OpenShell can
// publish its verified sandbox identity just before the engine exposes the
// matching container row. Retry only the exact missing-container signal. An
// ambiguous, stopped, or changed identity still fails immediately, and the
// terminal error records the actual observation count and elapsed time.
const CREATED_CONTAINER_DISCOVERY_ATTEMPTS = 21;
const CREATED_CONTAINER_DISCOVERY_BUDGET_MS = 5_000;
const CREATED_CONTAINER_DISCOVERY_INTERVAL_MS = 250;
const MANAGED_STARTUP_HOLD_RELEASE_ATTEMPTS = 3;
const FIXED_ROOT_ENV = [
  "HOME=/root",
  "LANG=C.UTF-8",
  "LC_ALL=C.UTF-8",
  "NEMOCLAW_MANAGED_IMAGE_CAPABILITY_UNION=1",
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
] as const;

export interface ProviderManagedStartupTransaction {
  readonly agent: ManagedStartupRootApplyRequest["agent"];
  readonly bootstrapIdentity: string;
  readonly containerId: string;
  readonly image: string;
  readonly protocol: "identity-bound" | "legacy-unbound";
  /** In-memory recovery input; private captured files never enter the transaction. */
  readonly delegatedProfile?: string;
  readonly providerId: "docker" | "podman";
}

type ProviderManagedStartupRuntime = Readonly<{
  bundle: RuntimeProviderBundle;
  control: RuntimeProviderPrivilegedSandboxControl;
  sandbox: SandboxEntry;
  transaction: ProviderManagedStartupTransaction;
}>;

export interface ProviderManagedStartupRootApplyTiming {
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => void;
}

function requireRuntimeProvider(bundle: RuntimeProviderBundle): {
  readonly control: RuntimeProviderPrivilegedSandboxControl;
  readonly capture: (args: readonly string[], timeoutMs?: number) => RuntimeProviderCommandCapture;
} {
  if (
    (bundle.identity.id !== "docker" && bundle.identity.id !== "podman") ||
    bundle.lifecycle.supported !== true ||
    bundle.containerEngine.supported !== true ||
    !bundle.containerEngine.identities.some(({ operation }) => operation === "sandbox-lifecycle")
  ) {
    throw new Error("Managed startup requires a qualified local container runtime provider.");
  }
  return {
    control: bundle.lifecycle.privilegedSandboxControl,
    capture: (args, timeoutMs) =>
      bundle.containerEngine.supported === true
        ? bundle.containerEngine.capture("sandbox-lifecycle", args, timeoutMs)
        : { status: 1, stdout: "", stderr: "runtime provider became unavailable" },
  };
}

function commandDetail(result: {
  readonly stdout?: string | Buffer | null;
  readonly stderr?: string | Buffer | null;
  readonly error?: Error | null;
}): string {
  return `${String(result.stderr ?? "")} ${String(result.stdout ?? "")} ${String(
    result.error?.message ?? "",
  )}`
    .trim()
    .slice(-1200);
}

function resolveCreatedContainerTarget(
  runtime: ReturnType<typeof requireRuntimeProvider>,
  input: {
    readonly sandbox: SandboxEntry;
    readonly sandboxName: string;
  },
  timing: ProviderManagedStartupRootApplyTiming,
) {
  const now = timing.now ?? Date.now;
  const startedAt = now();
  const deadlineMs = startedAt + CREATED_CONTAINER_DISCOVERY_BUDGET_MS;
  let missing: DirectSandboxContainerNotFoundError | undefined;
  let observations = 0;
  let target: ReturnType<RuntimeProviderPrivilegedSandboxControl["resolveTarget"]> | undefined;
  waitUntil(
    () => {
      observations += 1;
      try {
        target = runtime.control.resolveTarget({
          registeredSandboxNames: [input.sandboxName],
          sandbox: input.sandbox,
          sandboxName: input.sandboxName,
          timeoutMs: Math.max(1, Math.floor(deadlineMs - now())),
        });
        return true;
      } catch (error) {
        if (!(error instanceof DirectSandboxContainerNotFoundError)) throw error;
        missing = error;
        return false;
      }
    },
    {
      deadlineMs,
      initialIntervalMs: CREATED_CONTAINER_DISCOVERY_INTERVAL_MS,
      maxAttempts: CREATED_CONTAINER_DISCOVERY_ATTEMPTS,
      maxIntervalMs: CREATED_CONTAINER_DISCOVERY_INTERVAL_MS,
      now,
      ...(timing.sleep ? { sleep: timing.sleep } : {}),
    },
  );
  if (target) return target;
  const elapsedMs = Math.max(0, Math.ceil(now() - startedAt));
  throw new DirectSandboxContainerNotFoundError(
    `${missing?.message ?? "The direct OpenShell sandbox container was not found."} ` +
      `The exact container remained absent after ${observations} observations over ${elapsedMs}ms ` +
      `(budget ${CREATED_CONTAINER_DISCOVERY_BUDGET_MS}ms).`,
    { cause: missing },
  );
}

function inspectExactCreatedRuntime(
  input: {
    readonly bundle: RuntimeProviderBundle;
    readonly sandboxName: string;
    readonly sandboxId: string;
    readonly expectedContainerId?: string;
  },
  timing: ProviderManagedStartupRootApplyTiming = {},
): ProviderManagedStartupRuntime {
  const runtime = requireRuntimeProvider(input.bundle);
  const sandbox: SandboxEntry = {
    name: input.sandboxName,
    openshellDriver: input.bundle.identity.id,
  };
  const target = input.expectedContainerId
    ? { resourceHandle: input.expectedContainerId }
    : resolveCreatedContainerTarget(runtime, { sandbox, sandboxName: input.sandboxName }, timing);
  const inspected = runtime.capture(
    ["inspect", "--type", "container", target.resourceHandle],
    30_000,
  );
  if (inspected.status !== 0 || inspected.error) {
    throw new Error("Could not inspect the exact managed-startup container.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(inspected.stdout);
  } catch {
    throw new Error("Container runtime returned malformed managed-startup inspect output.");
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new Error("Container runtime did not resolve exactly one managed-startup container.");
  }
  const row = parsed[0] as {
    Id?: unknown;
    Image?: unknown;
    Config?: { Labels?: Record<string, string> };
    State?: { Running?: boolean; Paused?: boolean; Restarting?: boolean; Dead?: boolean };
  };
  const containerId = (typeof row.Id === "string" ? row.Id : "")
    .toLowerCase()
    .replace(/^sha256:/u, "");
  const image = (typeof row.Image === "string" ? row.Image : "").toLowerCase();
  const providerId = input.bundle.identity.id as "docker" | "podman";
  const labels = row.Config?.Labels ?? {};
  const managed =
    input.bundle.identity.id === "docker"
      ? labels["openshell.ai/managed-by"] === "openshell"
      : labels["openshell.managed"] === "true";
  const predicates = {
    "container-id-format": FULL_CONTAINER_ID_RE.test(containerId),
    "container-id-match": containerId === target.resourceHandle.replace(/^sha256:/u, ""),
    "image-id-format": IMMUTABLE_IMAGE_ID_RE.test(image),
    "managed-label": managed,
    "sandbox-name": labels["openshell.ai/sandbox-name"] === input.sandboxName,
    "sandbox-id": labels["openshell.ai/sandbox-id"] === input.sandboxId,
    "sandbox-workspace": labels["openshell.ai/sandbox-workspace"] === "default",
    running: row.State?.Running === true,
    unpaused: row.State?.Paused !== true,
    "not-restarting": row.State?.Restarting !== true,
    "not-dead": row.State?.Dead !== true,
  };
  const failed = Object.entries(predicates)
    .filter(([, passed]) => !passed)
    .map(([name]) => name);
  if (failed.length > 0) {
    throw new Error(
      "OpenShell sandbox identity did not select one exact managed-startup container. " +
        `Failed predicates: ${failed.join(", ")}.`,
    );
  }
  return {
    bundle: input.bundle,
    control: runtime.control,
    sandbox,
    transaction: {
      agent: "openclaw",
      bootstrapIdentity: "",
      containerId,
      image,
      protocol: "identity-bound",
      providerId,
    },
  };
}

function executeExact(
  runtime: ProviderManagedStartupRuntime,
  command: readonly string[],
  options: {
    readonly input?: Buffer;
    readonly timeoutMs: number;
    readonly maxOutputBytes?: number;
  },
) {
  return runtime.control.execute({
    registeredSandboxNames: [runtime.sandbox.name],
    sandbox: runtime.sandbox,
    sandboxName: runtime.sandbox.name,
    command,
    ...(options.input ? { input: options.input } : {}),
    expectedResourceHandle: runtime.transaction.containerId,
    sanitizeEnvironment: false,
    timeoutMs: options.timeoutMs,
    ...(options.maxOutputBytes ? { maxOutputBytes: options.maxOutputBytes } : {}),
  });
}

function delegatedCommand(
  runtime: ProviderManagedStartupRuntime,
  action: string,
  environment: readonly string[] = [],
  replay = false,
): readonly string[] {
  return [
    "/usr/bin/env",
    "-i",
    ...FIXED_ROOT_ENV,
    ...environment,
    "/usr/local/bin/node",
    MANAGED_STARTUP_RUNTIME_EXECUTABLE,
    action,
    "--agent",
    runtime.transaction.agent,
    "--bootstrap-identity",
    runtime.transaction.bootstrapIdentity,
    ...(replay ? ["--replay"] : []),
  ];
}

function executeOwner(
  runtime: ProviderManagedStartupRuntime,
  command: readonly string[],
  input: Buffer,
  maxOutputBytes: number,
) {
  if (!runtime.control.executeAsSandboxUser)
    throw new Error("Managed startup provider cannot execute as the native state owner.");
  const identity = managedImageRuntimeIdentity(runtime.transaction.agent);
  return runtime.control.executeAsSandboxUser({
    registeredSandboxNames: [runtime.sandbox.name],
    sandbox: runtime.sandbox,
    sandboxName: runtime.sandbox.name,
    command,
    input,
    sandboxUser: `${identity.uid}:${identity.gid}`,
    expectedResourceHandle: runtime.transaction.containerId,
    sanitizeEnvironment: false,
    timeoutMs: ROOT_APPLY_TIMEOUT_MS,
    maxOutputBytes,
  });
}

function requirePrivateResult(
  result: ReturnType<typeof executeExact>,
  maxOutputBytes: number,
): string {
  // These outputs can contain private configuration. Never include command details in errors.
  if (result.status !== 0 || result.error || result.signal || result.stdout.length > maxOutputBytes)
    throw new Error("Private managed-startup operation did not complete.");
  return String(result.stdout);
}

function usesDelegatedStartup(runtime: ProviderManagedStartupRuntime): boolean {
  const probe = executeExact(
    runtime,
    [
      "/usr/bin/env",
      "-i",
      ...FIXED_ROOT_ENV,
      "/usr/local/bin/node",
      MANAGED_STARTUP_RUNTIME_EXECUTABLE,
      "--startup-protocol",
    ],
    { timeoutMs: 30_000 },
  );
  if (probe.error || probe.signal) throw new Error("Managed startup protocol inspection failed.");
  if (probe.status === 0 && String(probe.stdout).trim() === "delegated-owner-v1") return true;
  if (probe.status !== 0 && String(probe.stderr).includes("usage: managed-startup-image-runtime"))
    return false;
  throw new Error("Managed startup image returned an unknown protocol.");
}

function applyDelegatedStartup(
  runtime: ProviderManagedStartupRuntime,
  request: ManagedStartupRootApplyRequest,
  environment: readonly string[],
): ProviderManagedStartupTransaction {
  const transaction = { ...runtime.transaction, delegatedProfile: request.encodedProfile };
  runtime = { ...runtime, transaction };
  let phase = "transaction preparation";
  try {
    if (!runtime.control.executeAsSandboxUser) throw new Error("Native execution unavailable.");
    const serialized = serializeManagedStartupRootApplyRequest(request);
    const input = Buffer.from(serialized, "utf8");
    const status = requirePrivateResult(
      executeExact(runtime, delegatedCommand(runtime, "--prepare-delegated-transaction-stdin"), {
        input,
        timeoutMs: 30_000,
      }),
      1024,
    ).trim();
    if (status === "none") {
      phase = "native state capture";
      const capturedState = requirePrivateResult(
        executeOwner(
          runtime,
          delegatedCommand(runtime, "--capture-shared-state-stdin"),
          input,
          MANAGED_STARTUP_SHARED_CAPTURE_MAX_BYTES,
        ),
        MANAGED_STARTUP_SHARED_CAPTURE_MAX_BYTES,
      );
      phase = "protected snapshot admission";
      const admitted = requirePrivateResult(
        executeExact(
          runtime,
          delegatedCommand(runtime, "--begin-shared-state-from-capture-stdin"),
          {
            input: Buffer.from(
              JSON.stringify({ encodedProfile: request.encodedProfile, capturedState }),
            ),
            timeoutMs: 30_000,
          },
        ),
        1024,
      ).trim();
      if (admitted !== "created" && admitted !== "pending")
        throw new Error("Invalid snapshot status.");
    } else if (status !== "pending" && status !== "committed")
      throw new Error("Invalid transaction status.");
    phase = "root preparation";
    const prepared = requirePrivateResult(
      executeExact(
        runtime,
        delegatedCommand(runtime, "--prepare-delegated-startup-stdin", environment),
        {
          input,
          timeoutMs: ROOT_APPLY_TIMEOUT_MS,
        },
      ),
      1024,
    ).trim();
    if (prepared !== "prepared" && prepared !== "already-committed")
      throw new Error("Invalid preparation status.");
    phase = "native generation and validation";
    const ownerResult = requirePrivateResult(
      executeOwner(
        runtime,
        delegatedCommand(
          runtime,
          "--apply-owner-startup-stdin",
          environment,
          prepared === "already-committed",
        ),
        input,
        MANAGED_STARTUP_OWNER_RESULT_MAX_BYTES,
      ),
      MANAGED_STARTUP_OWNER_RESULT_MAX_BYTES,
    );
    phase = "root completion";
    requirePrivateResult(
      executeExact(
        runtime,
        delegatedCommand(runtime, "--finish-delegated-startup-stdin", environment),
        {
          input: Buffer.from(JSON.stringify({ request: serialized, ownerResult })),
          timeoutMs: ROOT_APPLY_TIMEOUT_MS,
        },
      ),
      1024 * 1024,
    );
    return transaction;
  } catch {
    const error = new Error(
      `Managed startup ${phase} failed; the exact sandbox is retained for recovery.`,
    );
    (
      error as Error & { managedStartupTransaction: ProviderManagedStartupTransaction }
    ).managedStartupTransaction = transaction;
    throw error;
  }
}

function rollbackSharedState(runtime: ProviderManagedStartupRuntime) {
  const encodedProfile = runtime.transaction.delegatedProfile;
  if (encodedProfile === undefined)
    return executeExact(runtime, sharedStateTransactionCommand("rollback", runtime.transaction), {
      timeoutMs: 30_000,
    });
  try {
    const capturedState = requirePrivateResult(
      executeExact(
        runtime,
        delegatedCommand(runtime, "--export-shared-restoration-profile-stdin"),
        {
          input: Buffer.from(encodedProfile),
          timeoutMs: 30_000,
          maxOutputBytes: MANAGED_STARTUP_SHARED_CAPTURE_MAX_BYTES,
        },
      ),
      MANAGED_STARTUP_SHARED_CAPTURE_MAX_BYTES,
    );
    if (capturedState.trim() !== "absent") {
      const observed = requirePrivateResult(
        executeOwner(
          runtime,
          delegatedCommand(runtime, "--restore-shared-state-stdin"),
          Buffer.from(JSON.stringify({ encodedProfile, capturedState })),
          MANAGED_STARTUP_SHARED_CAPTURE_MAX_BYTES,
        ),
        MANAGED_STARTUP_SHARED_CAPTURE_MAX_BYTES,
      );
      const finished = requirePrivateResult(
        executeExact(runtime, delegatedCommand(runtime, "--finish-shared-restoration-stdin"), {
          input: Buffer.from(JSON.stringify({ encodedProfile, capturedState: observed })),
          timeoutMs: 30_000,
        }),
        1024,
      ).trim();
      if (finished !== "restored") throw new Error("Restoration was not verified.");
    }
    return { status: 0, stdout: "", stderr: "", error: undefined };
  } catch {
    throw new Error(
      "Private managed-startup restoration failed; the exact sandbox and recovery receipt are retained.",
    );
  }
}

function inspectExactTransactionRuntime(input: {
  readonly runtimeProvider: RuntimeProviderBundle;
  readonly sandboxName: string;
  readonly sandboxId: string;
  readonly transaction: ProviderManagedStartupTransaction;
}): ProviderManagedStartupRuntime {
  const pinned = inspectExactCreatedRuntime({
    bundle: input.runtimeProvider,
    sandboxName: input.sandboxName,
    sandboxId: input.sandboxId,
    expectedContainerId: input.transaction.containerId,
  });
  if (
    pinned.transaction.containerId !== input.transaction.containerId ||
    pinned.transaction.image !== input.transaction.image ||
    pinned.transaction.providerId !== input.transaction.providerId
  ) {
    throw new Error("Managed-startup runtime identity changed before transaction finalization.");
  }
  return { ...pinned, transaction: input.transaction };
}

function sharedStateTransactionCommand(
  action: "commit" | "rollback",
  transaction: ProviderManagedStartupTransaction,
): readonly string[] {
  return [
    "/usr/bin/env",
    "-i",
    ...FIXED_ROOT_ENV,
    "/usr/local/bin/node",
    MANAGED_STARTUP_RUNTIME_EXECUTABLE,
    `--${action}-shared-state-transaction`,
    "--agent",
    transaction.agent,
    ...(transaction.protocol === "identity-bound"
      ? ["--bootstrap-identity", transaction.bootstrapIdentity]
      : []),
  ];
}

function rootApplyCommand(
  agent: ManagedStartupRootApplyRequest["agent"],
  applicationRuntimeEnvironment: readonly string[],
  bootstrapIdentity?: string,
): readonly string[] {
  return [
    "/usr/bin/env",
    "-i",
    ...FIXED_ROOT_ENV,
    ...applicationRuntimeEnvironment,
    "/usr/local/bin/node",
    MANAGED_STARTUP_RUNTIME_EXECUTABLE,
    "--apply-root-stdin",
    "--agent",
    agent,
    ...(bootstrapIdentity ? ["--bootstrap-identity", bootstrapIdentity] : []),
  ];
}

function isLegacyUnboundRuntimeUsage(detail: string): boolean {
  return (
    detail.includes("usage: managed-startup-image-runtime") &&
    !detail.includes("--release-startup-hold")
  );
}

function sharedStateStatusCommand(
  request: ManagedStartupRootApplyRequest,
  transaction: ProviderManagedStartupTransaction,
): readonly string[] {
  return [
    "/usr/bin/env",
    "-i",
    ...FIXED_ROOT_ENV,
    "/usr/local/bin/node",
    MANAGED_STARTUP_RUNTIME_EXECUTABLE,
    "--shared-state-transaction-status",
    "--agent",
    transaction.agent,
    "--profile-fingerprint",
    request.profileFingerprint,
    "--bootstrap-identity",
    transaction.bootstrapIdentity,
  ];
}

export function applyProviderManagedStartupRootRequest(
  input: {
    readonly runtimeProvider: RuntimeProviderBundle;
    readonly sandboxName: string;
    readonly sandboxId: string;
    readonly bootstrapIdentity: string;
    readonly request: ManagedStartupRootApplyRequest;
    readonly expectedContainerId?: string;
    readonly environment?: NodeJS.ProcessEnv;
  },
  timing: ProviderManagedStartupRootApplyTiming = {},
): ProviderManagedStartupTransaction | null {
  if (!/^[a-f0-9]{64}$/u.test(input.bootstrapIdentity)) {
    throw new Error("Managed startup requires one exact bootstrap identity.");
  }
  const pinned = inspectExactCreatedRuntime(
    {
      bundle: input.runtimeProvider,
      sandboxName: input.sandboxName,
      sandboxId: input.sandboxId,
      ...(input.expectedContainerId ? { expectedContainerId: input.expectedContainerId } : {}),
    },
    timing,
  );
  const runtime: ProviderManagedStartupRuntime = {
    ...pinned,
    transaction: {
      ...pinned.transaction,
      agent: input.request.agent,
      bootstrapIdentity: input.bootstrapIdentity,
      protocol: "identity-bound",
    },
  };
  const applicationRuntimeEnvironment = Object.entries(
    selectManagedStartupApplicationRuntimeEnvironment(input.environment ?? process.env),
  ).map(([name, value]) => `${name}=${value}`);
  const delegated = usesDelegatedStartup(runtime);
  if (!runtime.control.prepareManagedStartupWorkspace) {
    throw new Error("Runtime provider cannot prepare the managed startup workspace.");
  }
  runtime.control.prepareManagedStartupWorkspace({
    sandbox: runtime.sandbox,
    sandboxName: input.sandboxName,
    registeredSandboxNames: [input.sandboxName],
    expectedResourceHandle: runtime.transaction.containerId,
    timeoutMs: 30_000,
    workspace: managedStartupWorkspaceRoot({
      agent: input.request.agent,
      agentIdentity: managedImageRuntimeIdentity(input.request.agent),
    }),
  });
  if (delegated)
    return applyDelegatedStartup(runtime, input.request, applicationRuntimeEnvironment);
  const command = rootApplyCommand(
    input.request.agent,
    applicationRuntimeEnvironment,
    input.bootstrapIdentity,
  );
  let lastFailure = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = executeExact(runtime, command, {
      input: Buffer.from(serializeManagedStartupRootApplyRequest(input.request), "utf8"),
      timeoutMs: ROOT_APPLY_TIMEOUT_MS,
    });
    if (result.status === 0) {
      const status = executeExact(
        runtime,
        sharedStateStatusCommand(input.request, runtime.transaction),
        {
          timeoutMs: 30_000,
        },
      );
      const phase = String(status.stdout).trim();
      if (status.status === 0 && (phase === "pending" || phase === "committed")) {
        if (phase === "pending" && input.request.agent === "openclaw") {
          let leaseObserver: string;
          try {
            leaseObserver = buildOpenClawOwnerLeaseObserver();
          } catch {
            lastFailure = "Packaged OpenClaw state reader is unavailable";
            break;
          }
          const lease = executeExact(
            runtime,
            ["/usr/bin/env", "-i", ...FIXED_ROOT_ENV, "python3", "-I", "-"],
            {
              input: Buffer.from(leaseObserver, "utf8"),
              timeoutMs: OPENCLAW_OWNER_LEASE_EXECUTION_TIMEOUT_MS,
            },
          );
          if (lease.status !== 0 || lease.error) {
            lastFailure = "OpenClaw owner lease did not settle before managed startup";
            break;
          }
        }
        return runtime.transaction;
      }
      if (status.status === 0 && phase === "absent") return null;
      lastFailure =
        commandDetail(status) || `unexpected transaction status ${JSON.stringify(phase)}`;
      break;
    }
    lastFailure = commandDetail(result);
    if (isLegacyUnboundRuntimeUsage(lastFailure)) {
      const legacyTransaction: ProviderManagedStartupTransaction = {
        ...runtime.transaction,
        protocol: "legacy-unbound",
      };
      const legacyRuntime = { ...runtime, transaction: legacyTransaction };
      const legacyResult = executeExact(
        legacyRuntime,
        rootApplyCommand(input.request.agent, applicationRuntimeEnvironment),
        {
          input: Buffer.from(serializeManagedStartupRootApplyRequest(input.request), "utf8"),
          timeoutMs: ROOT_APPLY_TIMEOUT_MS,
        },
      );
      if (legacyResult.status === 0) return legacyTransaction;
      lastFailure = commandDetail(legacyResult);
      break;
    }
  }
  const error = new Error(
    `Managed startup root application failed in exact ${runtime.transaction.providerId} container ${runtime.transaction.containerId.slice(0, 12)}${
      lastFailure ? `: ${lastFailure}` : ""
    }`,
  );
  (
    error as Error & { managedStartupTransaction?: ProviderManagedStartupTransaction }
  ).managedStartupTransaction = runtime.transaction;
  throw error;
}

export function finalizeProviderManagedStartupSharedState(input: {
  readonly runtimeProvider: RuntimeProviderBundle;
  readonly sandboxName: string;
  readonly sandboxId: string;
  readonly transaction: ProviderManagedStartupTransaction | null;
  readonly supervisorReady: boolean;
}) {
  if (!input.transaction) {
    return { supervisorReady: input.supervisorReady, failure: null };
  }
  const runtime = inspectExactTransactionRuntime({ ...input, transaction: input.transaction });
  if (input.supervisorReady) {
    let commit = executeExact(runtime, sharedStateTransactionCommand("commit", input.transaction), {
      timeoutMs: 30_000,
    });
    if (commit.status !== 0 && commit.error) {
      commit = executeExact(runtime, sharedStateTransactionCommand("commit", input.transaction), {
        timeoutMs: 30_000,
      });
    }
    if (commit.status === 0) return { supervisorReady: true, failure: null };
    const failure = new Error(
      `OpenShell supervisor reconnected, but managed shared-state commit failed: ${commandDetail(commit)}`,
    );
    if (commit.error) {
      throw new Error(
        `${failure.message}. Commit completion is ambiguous; the exact sandbox is retained for recovery.`,
      );
    }
    const rollback = rollbackSharedState(runtime);
    if (rollback.status !== 0 || rollback.error) {
      throw new Error(
        `Managed-startup shared-state commit failed and exact in-sandbox rollback did not complete: ${commandDetail(rollback)}`,
      );
    }
    return { supervisorReady: false, failure };
  }
  const rollback = rollbackSharedState(runtime);
  if (rollback.status !== 0 || rollback.error) {
    throw new Error(`Exact in-sandbox managed-startup rollback failed: ${commandDetail(rollback)}`);
  }
  return { supervisorReady: false, failure: null };
}

/** Retry the exact-container hold release before entering retained recovery. */
export function releaseManagedStartupHoldWithRetry(release: () => void): void {
  let failure: unknown;
  for (let attempt = 0; attempt < MANAGED_STARTUP_HOLD_RELEASE_ATTEMPTS; attempt += 1) {
    try {
      release();
      return;
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

export function stageOpenClawManagedStartupBackupQuiesce(input: {
  readonly runtimeProvider: RuntimeProviderBundle;
  readonly sandboxName: string;
  readonly sandboxId: string;
  readonly transaction: ProviderManagedStartupTransaction;
}): void {
  if (input.transaction.agent !== "openclaw" || input.transaction.protocol !== "identity-bound") {
    return;
  }
  const runtime = inspectExactTransactionRuntime(input);
  const script = Buffer.from(buildOpenClawBackupQuiesceMarkerStager(), "utf8");
  const command = ["/usr/bin/env", "-i", ...FIXED_ROOT_ENV, "python3", "-I", "-"];
  const result =
    input.transaction.delegatedProfile !== undefined
      ? executeOwner(runtime, command, script, 4096)
      : executeExact(runtime, command, { input: script, timeoutMs: 30_000 });
  if (result.status !== 0 || result.error || result.signal) {
    throw new Error(
      `OpenClaw backup-quiesce staging failed in exact ${input.transaction.providerId} container ${input.transaction.containerId.slice(0, 12)}${
        commandDetail(result) ? `: ${commandDetail(result)}` : ""
      }`,
    );
  }
}

/** Complete one exact-container profile application, commit, and hold release. */
export function completeProviderManagedStartup(
  input: Parameters<typeof applyProviderManagedStartupRootRequest>[0] & {
    /** Hold a recreated OpenClaw runtime in backup quiesce before releasing the startup hold. */
    readonly holdOpenClawInBackupQuiesce?: boolean;
  },
  options: {
    readonly onPhase?: (phase: "apply" | "commit" | "release") => void;
    /** Preserve recovery protocol metadata before a later commit or release can fail. */
    readonly onApplied?: (transaction: ProviderManagedStartupTransaction | null) => void;
  } = {},
  operations: {
    readonly applyProviderManagedStartupRootRequest: typeof applyProviderManagedStartupRootRequest;
    readonly finalizeProviderManagedStartupSharedState: typeof finalizeProviderManagedStartupSharedState;
    readonly stageOpenClawManagedStartupBackupQuiesce?: typeof stageOpenClawManagedStartupBackupQuiesce;
    readonly releaseProviderManagedStartupHold: typeof releaseProviderManagedStartupHold;
  } = {
    applyProviderManagedStartupRootRequest,
    finalizeProviderManagedStartupSharedState,
    stageOpenClawManagedStartupBackupQuiesce,
    releaseProviderManagedStartupHold,
  },
): ProviderManagedStartupTransaction | null {
  options.onPhase?.("apply");
  const transaction = operations.applyProviderManagedStartupRootRequest(input);
  options.onApplied?.(transaction);
  if (!transaction) return null;
  const owner = {
    runtimeProvider: input.runtimeProvider,
    sandboxName: input.sandboxName,
    sandboxId: input.sandboxId,
    transaction,
  };
  options.onPhase?.("commit");
  const sharedState = operations.finalizeProviderManagedStartupSharedState({
    ...owner,
    supervisorReady: true,
  });
  if (!sharedState.supervisorReady || sharedState.failure) {
    throw sharedState.failure ?? new Error("Managed startup shared-state commit failed.");
  }
  options.onPhase?.("release");
  if (
    input.holdOpenClawInBackupQuiesce === true &&
    transaction.agent === "openclaw" &&
    transaction.protocol === "identity-bound"
  ) {
    (
      operations.stageOpenClawManagedStartupBackupQuiesce ??
      stageOpenClawManagedStartupBackupQuiesce
    )(owner);
  }
  releaseManagedStartupHoldWithRetry(() =>
    operations.releaseProviderManagedStartupHold({
      ...owner,
      profileFingerprint: input.request.profileFingerprint,
    }),
  );
  return transaction;
}

export function releaseProviderManagedStartupHold(input: {
  readonly runtimeProvider: RuntimeProviderBundle;
  readonly sandboxName: string;
  readonly sandboxId: string;
  readonly transaction: ProviderManagedStartupTransaction;
  readonly profileFingerprint: string;
}): void {
  if (!/^[a-f0-9]{64}$/u.test(input.profileFingerprint)) {
    throw new Error("Managed startup release requires one exact profile fingerprint.");
  }
  if (input.transaction.protocol === "legacy-unbound") return;
  const runtime = inspectExactTransactionRuntime({
    runtimeProvider: input.runtimeProvider,
    sandboxName: input.sandboxName,
    sandboxId: input.sandboxId,
    transaction: input.transaction,
  });
  const result = executeExact(
    runtime,
    [
      "/usr/bin/env",
      "-i",
      ...FIXED_ROOT_ENV,
      "/usr/local/bin/node",
      MANAGED_STARTUP_RUNTIME_EXECUTABLE,
      "--release-startup-hold",
      "--agent",
      input.transaction.agent,
      "--profile-fingerprint",
      input.profileFingerprint,
      "--bootstrap-identity",
      input.transaction.bootstrapIdentity,
    ],
    { timeoutMs: 30_000 },
  );
  if (result.status !== 0 || result.error) {
    throw new Error(
      `Managed startup hold release failed in exact ${input.transaction.providerId} container ${input.transaction.containerId.slice(0, 12)}${
        commandDetail(result) ? `: ${commandDetail(result)}` : ""
      }`,
    );
  }
}

/** Reload the supervisor's upstream TLS roots after the root apply installs a CA. */
export async function refreshManagedStartupCorporateCaTrust(
  request: MutateOpenShellSandboxRequest,
  lifecycle: OpenShellSandboxStateLifecycle = createSdkOpenShellSandboxStateLifecycle(),
): Promise<void> {
  // OpenShell snapshots its TLS roots before the held managed workload receives
  // its profile. Native stop/start retains that exact container and its CA files.
  for (const action of ["stop", "start"] as const) {
    const result = await lifecycle[`${action}Sandbox`](request);
    if (result.kind === "failed") {
      throw new Error(
        `Could not ${action} sandbox '${request.sandboxName}' to activate corporate CA trust: ${result.error.message}`,
      );
    }
  }
}
