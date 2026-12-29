// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  connectManagedOpenShellSdk,
  gatewayPort,
  OpenShellSdkPreflightUnavailableError,
  type OpenShellSdkConnectionDeps,
} from "./sdk";
import { isValidName } from "../../sandbox-name-contract";
import { wrapSandboxCommandWithDeadline } from "./sandbox-command-deadline";
import type {
  OpenShellSandboxCommandCompletion,
  OpenShellSandboxCommandError,
  OpenShellSandboxCommandOutcome,
  OpenShellSandboxCommandRequest,
} from "./sandbox-command";
import type { OpenShellGatewayTarget } from "./sandbox-observer";

type SdkExecEvent =
  | Readonly<{ stream: "stdout" | "stderr"; data: Buffer }>
  | Readonly<{ type: "exit"; exitCode: number }>;

type SdkSandboxClient = Readonly<{
  execStream(
    name: string,
    command: string[],
    options?: Readonly<{
      noLoginShell?: boolean;
      signal?: AbortSignal;
      timeoutSecs?: number;
      workdir?: string;
    }>,
  ): AsyncIterable<SdkExecEvent>;
}>;

type SdkClient = Readonly<{
  sandbox: SdkSandboxClient;
  close?: () => void | Promise<void>;
}>;

export type SdkOpenShellSandboxCommandExecutorDeps = Readonly<{
  closeTimeoutMs?: number;
  connect?: (target: OpenShellGatewayTarget, signal?: AbortSignal) => Promise<SdkClient>;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  loadSdk?: OpenShellSdkConnectionDeps["loadSdk"];
  onCleanupTimeout?: (message: string) => void;
  stderr?: (data: Buffer) => void;
  stdout?: (data: Buffer) => void;
}>;

function abortCommandError(): Error {
  return Object.assign(new Error("OpenShell SDK command was cancelled."), { code: "ABORT_ERR" });
}

async function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw abortCommandError();
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortCommandError());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function classifySdkErrorKind(
  error: unknown,
  code: string,
  message: string,
): OpenShellSandboxCommandError["kind"] {
  if (
    error instanceof OpenShellSdkPreflightUnavailableError ||
    /Cannot find (?:module|package) ['"]@nvidia\/openshell-sdk['"]/u.test(message)
  ) {
    return "unavailable";
  }
  if (code === "ABORT_ERR" || (error instanceof Error && error.name === "AbortError")) {
    return "cancelled";
  }
  if (/timeout|deadline/iu.test(`${code} ${message}`)) return "timeout";
  return "invocation";
}

function commandFailure(error: unknown): OpenShellSandboxCommandOutcome {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "";
  const kind = classifySdkErrorKind(error, code, message);
  return { kind: "failed", error: { kind, message } };
}

function assertRequestName(name: string, label: string): void {
  if (!isValidName(name)) throw new Error(`Invalid OpenShell ${label} name`);
}

async function consumeExecStream(
  stream: AsyncIterable<SdkExecEvent>,
  signal: AbortSignal | undefined,
  stdout: (data: Buffer) => void,
  stderr: (data: Buffer) => void,
): Promise<number> {
  const iterator = stream[Symbol.asyncIterator]();
  let exitCode: number | undefined;
  try {
    while (true) {
      const step = await raceWithSignal(iterator.next(), signal);
      if (step.done) break;
      const event = step.value;
      if ("type" in event) exitCode = event.exitCode;
      else if (event.stream === "stdout") stdout(event.data);
      else stderr(event.data);
    }
  } finally {
    if (signal?.aborted) {
      void Promise.resolve(iterator.return?.()).catch(() => {});
    }
  }
  if (exitCode === undefined) {
    throw new Error("OpenShell SDK exec stream ended without an exit event");
  }
  return exitCode;
}

const DEFAULT_CLIENT_CLOSE_TIMEOUT_MS = 1_000;

async function closeSdkClient(
  client: SdkClient | undefined,
  timeoutMs: number,
  onCleanupTimeout?: (message: string) => void,
): Promise<void> {
  if (!client?.close) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closePromise = Promise.resolve()
    .then(() => client.close?.())
    .catch(() => {});
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      onCleanupTimeout?.(`OpenShell SDK client close timed out after ${String(timeoutMs)}ms.`);
      resolve();
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([closePromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function connectWithCancellation(
  connect: (target: OpenShellGatewayTarget, signal?: AbortSignal) => Promise<SdkClient>,
  target: OpenShellGatewayTarget,
  signal: AbortSignal | undefined,
  closeTimeoutMs: number,
  onCleanupTimeout?: (message: string) => void,
): Promise<SdkClient> {
  if (signal?.aborted) throw abortCommandError();
  const controller = new AbortController();
  let cancelled = false;
  const onAbort = () => {
    cancelled = true;
    controller.abort();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const connectPromise = connect(target, controller.signal);
  void connectPromise.then(
    async (lateClient) => {
      if (cancelled) await closeSdkClient(lateClient, closeTimeoutMs, onCleanupTimeout);
    },
    () => {},
  );
  try {
    const client = await raceWithSignal(connectPromise, controller.signal);
    if (cancelled || signal?.aborted) {
      await closeSdkClient(client, closeTimeoutMs, onCleanupTimeout);
      throw abortCommandError();
    }
    return client;
  } catch (error) {
    cancelled = true;
    controller.abort();
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** SDK-backed streaming executor used by non-interactive sandbox actions. */
export function createSdkOpenShellSandboxCommandExecutor(
  deps: SdkOpenShellSandboxCommandExecutorDeps = {},
): Readonly<{
  runStreaming(request: OpenShellSandboxCommandRequest): Promise<OpenShellSandboxCommandCompletion>;
}> {
  const closeTimeoutMs = deps.closeTimeoutMs ?? DEFAULT_CLIENT_CLOSE_TIMEOUT_MS;
  const connect =
    deps.connect ??
    (async (target, signal) =>
      (await connectManagedOpenShellSdk(target, {
        ...deps,
        ...(signal ? { signal } : {}),
      })) as SdkClient);
  const stdout = deps.stdout ?? ((data: Buffer) => process.stdout.write(data));
  const stderr = deps.stderr ?? ((data: Buffer) => process.stderr.write(data));

  return {
    runStreaming: async (request): Promise<OpenShellSandboxCommandCompletion> => {
      assertRequestName(request.sandboxName, "sandbox");
      gatewayPort(request.target);
      if (request.tty === true || request.stdin === true) {
        return {
          outcome: {
            kind: "failed",
            error: {
              kind: "invocation",
              message:
                "OpenShell SDK non-interactive execution does not accept TTY or inherited stdin",
            },
          },
          release: () => {},
        };
      }

      let client: SdkClient | undefined;
      try {
        client = await connectWithCancellation(
          connect,
          request.target,
          request.signal,
          closeTimeoutMs,
          deps.onCleanupTimeout,
        );
        const stream = client.sandbox.execStream(
          request.sandboxName,
          wrapSandboxCommandWithDeadline(request.command, request.timeoutSeconds),
          {
            noLoginShell: true,
            ...(request.signal ? { signal: request.signal } : {}),
            ...(request.timeoutSeconds !== undefined
              ? { timeoutSecs: request.timeoutSeconds }
              : {}),
            ...(request.workdir ? { workdir: request.workdir } : {}),
          },
        );
        const exitCode = await consumeExecStream(stream, request.signal, stdout, stderr);
        return { outcome: { kind: "completed", exitCode }, release: () => {} };
      } catch (error) {
        return { outcome: commandFailure(error), release: () => {} };
      } finally {
        await closeSdkClient(client, closeTimeoutMs, deps.onCleanupTimeout);
      }
    },
  };
}
