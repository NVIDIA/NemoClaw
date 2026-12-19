// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { connectManagedOpenShellSdk } from "../../../src/lib/adapters/openshell/sdk.ts";
import { readOpenShell } from "../../../src/lib/adapters/openshell/sdk-read.ts";
import os from "node:os";
import {
  GATEWAY_PORT,
  resolveGatewayLogPathForPort,
} from "../../../src/lib/onboard/gateway/state-dir.ts";
import { startCredentialWindowGatewayObservation } from "./credential-window-gateway-observation.ts";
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
  "BackendResourceMissing",
  "ComputeResourceMissing",
  "ContainerCreated",
  "ContainerDead",
  "ContainerExited",
  "ContainerPaused",
  "ContainerRestarting",
  "ContainerRunning",
  "ContainerStopped",
  "ContainerStopping",
  "DependenciesReady",
  "DependenciesNotReady",
  "Deleting",
  "MainProcessExited",
  "SupervisorConnected",
  "SupervisorNotConnected",
  "Starting",
  "StartFailed",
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
  sandboxId: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  artifacts: Pick<ArtifactSink, "writeJson">;
};
type ObservationDeps = {
  connect: (options: ObservationOptions, signal: AbortSignal) => Promise<LifecycleReadClient>;
  startGateway?: (
    options: ObservationOptions,
  ) => ReturnType<typeof startCredentialWindowGatewayObservation>;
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

const GATEWAY_EVENT_FIELDS: Record<string, string[]> = {
  "supervisor session: accepted": ["session_id", "instance_id"],
  "supervisor session: superseded previous session": ["session_id"],
  "supervisor session: stream closed by supervisor": ["session_id"],
  "supervisor session: ended": ["session_id"],
  "supervisor session: ended (already superseded)": ["session_id"],
  "supervisor session: failed to mark sandbox ready": ["session_id"],
  "supervisor session: failed to mark sandbox disconnected": ["session_id"],
  "supervisor session: expected transport close during teardown": ["session_id"],
  "supervisor session: stream error": ["session_id"],
  "supervisor session: outbound channel closed": ["session_id"],
  "Sandbox phase changed": ["old_phase", "new_phase"],
  "Sandbox failed to become ready": ["reason"],
  "ignoring main-process exit report from stopped instance while sandbox is starting": [
    "instance_id",
  ],
  "ignoring stale main-process exit report": ["instance_id", "active_instance_id"],
  "ignoring conflicting duplicate main-process exit report": [
    "instance_id",
    "current_exit_code",
    "reported_exit_code",
  ],
};
const GATEWAY_MESSAGES = Object.keys(GATEWAY_EVENT_FIELDS).sort((a, b) => b.length - a.length);

/** Pinned tracing text has event fields after its fixed message; span and error fields are excluded. */
export function projectLifecycleGatewayLine(
  line: string,
  sandboxName: string,
  sandboxId: string,
): RecordValue | null {
  // Only SGR is removed; other control sequences cannot change the parser boundary.
  const clean = line.replace(/\u001b\[[0-9;]*m/gu, "");
  const prefix = clean.match(
    /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+(?:INFO|WARN|ERROR)\s+.*?\b(openshell_server::(?:compute|supervisor_session)):\s+/u,
  );
  if (!prefix) return null;
  const body = clean.slice(prefix[0].length);
  const message = GATEWAY_MESSAGES.find(
    (candidate) => body === candidate || body.startsWith(`${candidate} `),
  );
  if (!message) return null;
  const module = message.startsWith("supervisor session:") ? "supervisor_session" : "compute";
  if (prefix[2] !== `openshell_server::${module}`) return null;
  const allowed = new Set(["sandbox_id", ...GATEWAY_EVENT_FIELDS[message]!]);
  const fields: RecordValue = {};
  let remaining = body.slice(message.length);
  while (remaining) {
    const field = remaining.match(/^\s+([a-z_][a-z0-9_.]*)=("(?:\\.|[^"\\])*"|[^\s]+)/u);
    if (!field) break;
    const key = field[1]!;
    if (key === "error" || key === "message") break;
    const token = field[2]!;
    const value = token.startsWith('"') ? token.slice(1, -1) : token;
    if (key === "sandbox_name") {
      if (value !== sandboxName) return null;
    } else if (!allowed.has(key)) {
      break;
    } else if (!(key in fields)) {
      fields[key] = value;
    }
    remaining = remaining.slice(field[0].length);
  }
  if (fields.sandbox_id !== sandboxId || !identifier(fields.sandbox_id)) return null;
  const projected = projectLifecycleEvent(
    { payload: { case: "log", value: { sandboxId, message, fields } } },
    sandboxName,
    sandboxId,
  );
  return { ...projected, kind: "gateway-log", timestamp: prefix[1] };
}

const DEFAULT_DEPS: ObservationDeps = {
  connect: async (options, signal) =>
    (await connectManagedOpenShellSdk(
      { kind: "named", gatewayName: options.env.OPENSHELL_GATEWAY ?? "nemoclaw" },
      { env: options.env, signal },
    )) as LifecycleReadClient,
  startGateway: (options) =>
    startCredentialWindowGatewayObservation(
      resolveGatewayLogPathForPort({
        configured: options.env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR,
        home: options.env.HOME || os.homedir(),
        port: GATEWAY_PORT,
      }),
    ),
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
  let client: LifecycleReadClient | undefined;
  let bytes = 0;
  let outcome = "observing";
  let watchRequestedAtMs: number | null = null;
  let gateway: ReturnType<typeof startCredentialWindowGatewayObservation> | undefined;
  try {
    gateway = deps.startGateway?.(options);
  } catch {
    // An unavailable diagnostic must not prevent the existing rebuild.
  }
  const retain = (record: RecordValue | null) => {
    if (!record) return true;
    const timed = { observedAtMs: Date.now(), ...record };
    const size = Buffer.byteLength(JSON.stringify(timed));
    if (records.length >= MAX_RECORDS || bytes + size > MAX_BYTES) {
      outcome = "capture-limit";
      stop.abort();
      return false;
    }
    bytes += size;
    records.push(timed);
    return true;
  };
  const observer = (async () => {
    try {
      client = await readOpenShell(request, () => deps.connect(options, signal));
      signal.throwIfAborted();
      const initial = object(
        await readOpenShell(request, () =>
          client!.raw.getSandbox(
            { name: options.sandboxName, workspace: options.env.OPENSHELL_WORKSPACE ?? "default" },
            { signal },
          ),
        ),
      );
      const snapshot = projectLifecycleSandbox(initial.sandbox, options.sandboxName);
      if (!snapshot || snapshot.id !== options.sandboxId) {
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
    let finalSnapshot = "reader-unavailable";
    if (client) {
      const finalSignal = AbortSignal.any([options.signal, AbortSignal.timeout(2000)]);
      try {
        const response = object(
          await readOpenShell({ ...request, signal: finalSignal }, () =>
            client!.raw.getSandbox(
              {
                name: options.sandboxName,
                workspace: options.env.OPENSHELL_WORKSPACE ?? "default",
              },
              { signal: finalSignal },
            ),
          ),
        );
        const snapshot = projectLifecycleSandbox(response.sandbox, options.sandboxName);
        finalSnapshot = !snapshot
          ? "source-unavailable"
          : snapshot.id !== options.sandboxId
            ? "source-identity-changed"
            : "retained";
        if (finalSnapshot === "retained" && !retain({ ...snapshot, observation: "final" }))
          finalSnapshot = "capture-limit";
      } catch {
        finalSnapshot = "read-unavailable";
      }
    }
    const gatewayLog = gateway?.finish(
      identifier(options.sandboxId)
        ? (line) => projectLifecycleGatewayLine(line, options.sandboxName, options.sandboxId)
        : null,
      retain,
    ) ?? { outcome: "unavailable" };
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
        finalSnapshot,
        gatewayLog,
        records,
      })
      .catch(() => undefined);
  }
}
