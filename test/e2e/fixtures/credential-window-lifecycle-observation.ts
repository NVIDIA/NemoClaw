// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { connectManagedOpenShellSdk } from "../../../src/lib/adapters/openshell/sdk.ts";
import { readOpenShell } from "../../../src/lib/adapters/openshell/sdk-read.ts";
import type { ArtifactSink } from "./artifacts.ts";

const MAX_RECORDS = 512;
const MAX_BYTES = 524_288;
const REBUILD_TIMEOUT_MS = 25 * 60_000;
const PHASES = [
  "Unspecified",
  "Provisioning",
  "Ready",
  "Error",
  "Deleting",
  "Unknown",
  "Stopping",
  "Stopped",
  "Starting",
];
const REASONS = new Set([
  "BackendReady",
  "ContainerCreated",
  "ContainerExited",
  "ContainerRunning",
  "ContainerStopped",
  "ContainerStopping",
  "DependenciesReady",
  "DependenciesNotReady",
  "MainProcessExited",
  "SupervisorConnected",
  "SupervisorNotConnected",
  "Starting",
  "Stopping",
  "Stopped",
  "Ready",
]);
const LOG_MESSAGES = new Set([
  "Sandbox phase changed",
  "Sandbox failed to become ready",
  "Container exited",
  "supervisor session: accepted",
  "supervisor session: superseded previous session",
  "supervisor session: stream closed by supervisor",
  "supervisor session: ended",
  "supervisor session: ended (already superseded)",
  "supervisor session: failed to mark sandbox ready",
  "supervisor session: failed to mark sandbox disconnected",
  "supervisor session: expected transport close during teardown",
  "supervisor session: stream error",
  "supervisor session: outbound channel closed",
  "ignoring main-process exit report from stopped instance while sandbox is starting",
  "ignoring stale main-process exit report",
  "ignoring conflicting duplicate main-process exit report",
]);

type RecordValue = Record<string, unknown>;
type ReadOptions = { signal: AbortSignal };
export interface LifecycleReadClient {
  raw: {
    getSandbox(
      request: { name: string; workspace: string },
      options: ReadOptions,
    ): Promise<unknown>;
    watchSandbox(request: RecordValue, options: ReadOptions): AsyncIterable<unknown>;
  };
}
type ObservationOptions = {
  sandboxName: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  artifacts: Pick<ArtifactSink, "writeJson">;
};
type ObservationDeps = {
  connect: (options: ObservationOptions, signal: AbortSignal) => Promise<LifecycleReadClient>;
};

function object(value: unknown): RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
}

function identifier(value: unknown): string | null {
  return typeof value === "string" &&
    /^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.test(value)
    ? value
    : null;
}

function integer(value: unknown): number | null {
  const number =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^-?\d{1,10}$/u.test(value)
        ? Number(value)
        : NaN;
  return Number.isSafeInteger(number) ? number : null;
}

function reason(value: unknown): string | null {
  return typeof value === "string" && REASONS.has(value) ? value : null;
}

function phase(value: unknown): string | null {
  if (typeof value === "number") return PHASES[value] ?? null;
  return typeof value === "string" && PHASES.includes(value) ? value : null;
}

/** Never retain spec, environment, policy, labels, arbitrary messages, or RPC error text. */
export function projectLifecycleSandbox(value: unknown, sandboxName: string): RecordValue | null {
  const sandbox = object(value);
  const metadata = object(sandbox.metadata);
  const status = object(sandbox.status);
  if (metadata.name !== sandboxName || !identifier(metadata.id)) return null;
  const resourceVersion = String(metadata.resourceVersion ?? "");
  return {
    kind: "sandbox",
    id: identifier(metadata.id),
    phase: phase(status.phase),
    resourceVersion: /^\d{1,20}$/u.test(resourceVersion) ? resourceVersion : null,
    backendInstanceId: identifier(status.agentPod),
    mainProcessInstanceId: identifier(status.mainProcessInstanceId),
    exitCode: integer(status.exitCode),
    conditions: (Array.isArray(status.conditions) ? status.conditions : [])
      .slice(0, 16)
      .map((entry) => {
        const condition = object(entry);
        const type = condition.type;
        const state = condition.status;
        const transition = condition.lastTransitionTime;
        return {
          type:
            typeof type === "string" &&
            ["Ready", "Initialized", "ContainersReady", "PodScheduled"].includes(type)
              ? type
              : null,
          status:
            typeof state === "string" && ["True", "False", "Unknown"].includes(state)
              ? state
              : null,
          reason: reason(condition.reason),
          reasonOmitted: !!condition.reason && reason(condition.reason) === null,
          messageOmitted: !!condition.message,
          lastTransitionTime:
            typeof transition === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u.test(transition)
              ? transition
              : null,
        };
      }),
  };
}

export function projectLifecycleEvent(
  value: unknown,
  sandboxName: string,
  sandboxId: string,
): RecordValue | null {
  const payload = object(object(value).payload);
  if (payload.case === "sandbox") {
    const projected = projectLifecycleSandbox(payload.value, sandboxName);
    return projected?.id === sandboxId ? projected : null;
  }
  const entry = object(payload.value);
  if (payload.case === "warning") return { kind: "stream-warning", messageOmitted: true };
  if (payload.case === "event") {
    const selectedReason = reason(entry.reason);
    return selectedReason
      ? {
          kind: "platform-event",
          reason: selectedReason,
          timestampMs: String(entry.timestampMs ?? "").match(/^\d{1,20}$/u)?.[0] ?? null,
        }
      : null;
  }
  if (
    payload.case !== "log" ||
    entry.sandboxId !== sandboxId ||
    !LOG_MESSAGES.has(String(entry.message))
  )
    return null;
  const fields = object(entry.fields);
  return {
    kind: "log",
    event: entry.message,
    timestampMs: String(entry.timestampMs ?? "").match(/^\d{1,20}$/u)?.[0] ?? null,
    oldPhase: phase(fields.old_phase),
    newPhase: phase(fields.new_phase),
    sessionId: identifier(fields.session_id),
    instanceId: identifier(fields.instance_id),
    activeInstanceId: identifier(fields.active_instance_id),
    exitCode: integer(fields.exit_code),
    currentExitCode: integer(fields.current_exit_code),
    reportedExitCode: integer(fields.reported_exit_code),
    reason: reason(fields.reason),
  };
}

const DEFAULT_DEPS: ObservationDeps = {
  connect: async (options, signal) =>
    (await connectManagedOpenShellSdk(
      { kind: "named", gatewayName: options.env.OPENSHELL_GATEWAY ?? "nemoclaw" },
      { env: options.env, signal },
    )) as LifecycleReadClient,
};

/** Observe one existing rebuild; never delay its start, retry it, or change its result. */
export async function observeCredentialWindowRebuild<T>(
  options: ObservationOptions,
  operation: () => Promise<T>,
  deps: ObservationDeps = DEFAULT_DEPS,
): Promise<T> {
  const stop = new AbortController();
  const deadline = AbortSignal.timeout(REBUILD_TIMEOUT_MS);
  const signal = AbortSignal.any([stop.signal, options.signal, deadline]);
  const startedAtMs = Date.now();
  const request = {
    target: { kind: "named" as const, gatewayName: options.env.OPENSHELL_GATEWAY ?? "nemoclaw" },
    workspace: options.env.OPENSHELL_WORKSPACE ?? "default",
    signal,
  };
  const records: RecordValue[] = [];
  let bytes = 0;
  let outcome = "observing";
  let watchRequestedAtMs: number | null = null;
  const retain = (record: RecordValue | null) => {
    if (!record) return;
    const timed = { observedAtMs: Date.now(), ...record };
    const size = Buffer.byteLength(JSON.stringify(timed));
    if (records.length >= MAX_RECORDS || bytes + size > MAX_BYTES) {
      outcome = "capture-limit";
      stop.abort();
      return;
    }
    bytes += size;
    records.push(timed);
  };
  const observer = (async () => {
    try {
      const client = await readOpenShell(request, () => deps.connect(options, signal));
      signal.throwIfAborted();
      const initial = object(
        await readOpenShell(request, () =>
          client.raw.getSandbox(
            { name: options.sandboxName, workspace: options.env.OPENSHELL_WORKSPACE ?? "default" },
            { signal },
          ),
        ),
      );
      const snapshot = projectLifecycleSandbox(initial.sandbox, options.sandboxName);
      if (!snapshot || typeof snapshot.id !== "string") {
        outcome = "invalid-initial-snapshot";
        return;
      }
      retain(snapshot);
      watchRequestedAtMs = Date.now();
      const stream = client.raw
        .watchSandbox(
          {
            id: snapshot.id,
            followStatus: true,
            followLogs: true,
            followEvents: true,
            logTailLines: 200,
            eventTail: 0,
            stopOnTerminal: false,
            logSinceMs: BigInt(startedAtMs),
            logSources: [],
            logMinLevel: "INFO",
          },
          { signal },
        )
        [Symbol.asyncIterator]();
      while (!signal.aborted) {
        const next = await readOpenShell(request, () => stream.next());
        if (next.done) break;
        if (signal.aborted) break;
        retain(projectLifecycleEvent(next.value, options.sandboxName, snapshot.id));
      }
      if (outcome === "observing") outcome = signal.aborted ? "stopped" : "stream-ended";
    } catch {
      if (outcome === "observing") outcome = signal.aborted ? "stopped" : "observer-unavailable";
    }
  })();
  try {
    return await operation();
  } finally {
    stop.abort();
    await observer;
    await options.artifacts
      .writeJson("credential-window-rebuild-lifecycle.json", {
        version: 1,
        startedAtMs,
        watchRequestedAtMs,
        finishedAtMs: Date.now(),
        outcome,
        fixtureAborted: options.signal.aborted,
        deadlineExpired: deadline.aborted,
        maxRecords: MAX_RECORDS,
        maxBytes: MAX_BYTES,
        retainedBytes: bytes,
        records,
      })
      .catch(() => undefined);
  }
}
