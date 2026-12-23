// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createSdkOpenShellSandboxCommandExecutor } from "../openshell/sandbox-command-sdk";
import { captureSanitizedResolvedOpenshellAsync } from "../openshell/sanitized-capture";
import type { ObservedExportAgentTooling } from "../../domain/config/export-tooling-evidence";
import {
  AGENT_TOOLING_OUTPUT_MAX_BYTES,
  buildAgentToolingInspectCommand,
  emptyObservedAgentTooling,
  parseAgentToolingInspectOutput,
} from "./live-export-agent-tooling-scripts";

const INSPECT_TIMEOUT_SECONDS = 30;
const INSPECT_TIMEOUT_MS = INSPECT_TIMEOUT_SECONDS * 1_000;

type SupportedInspectAgent = "openclaw" | "hermes" | "langchain-deepagents-code";

function isSupportedInspectAgent(value: string | null | undefined): value is SupportedInspectAgent {
  return value === "openclaw" || value === "hermes" || value === "langchain-deepagents-code";
}

export interface LiveAgentToolingReadInput {
  readonly sandboxName: string;
  readonly gatewayName: string;
  readonly agent: string | null | undefined;
  readonly signal: AbortSignal;
  readonly deadlineMs?: number;
}

function remainingBudgetMs(signal: AbortSignal, deadlineMs: number): number {
  signal.throwIfAborted();
  const remainingMs = Math.min(INSPECT_TIMEOUT_MS, deadlineMs - Date.now());
  if (remainingMs <= 0) {
    throw new Error("The live agent tooling inspection timed out.");
  }
  return remainingMs;
}

function timeoutSecondsForBudget(budgetMs: number): number {
  return Math.min(INSPECT_TIMEOUT_SECONDS, Math.max(1, Math.ceil(budgetMs / 1_000)));
}

async function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(new Error("The live agent tooling CLI fallback timed out or was cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function runCliFallback(
  sandboxName: string,
  gatewayName: string,
  command: readonly string[],
  signal: AbortSignal,
  deadlineMs: number,
): Promise<string> {
  const timeoutMs = remainingBudgetMs(signal, deadlineMs);
  const args = [
    "sandbox",
    "exec",
    "--name",
    sandboxName,
    "-g",
    gatewayName,
    "--no-tty",
    "--timeout",
    String(timeoutSecondsForBudget(timeoutMs)),
    "--",
    ...command,
  ];
  const capturePromise = captureSanitizedResolvedOpenshellAsync(args, {
    ignoreError: true,
    includeStderr: true,
    includeStreams: true,
    outputLimitBytes: AGENT_TOOLING_OUTPUT_MAX_BYTES * 2,
    timeout: timeoutMs,
    signal,
  });
  void capturePromise.catch(() => {});
  const captured = await raceWithSignal(capturePromise, signal);
  if (signal.aborted || captured.signal || captured.error) {
    throw new Error("The live agent tooling CLI fallback timed out or was cancelled.");
  }
  if (captured.status !== 0) {
    throw new Error("The live agent tooling inspection command failed.");
  }
  return captured.stdout ?? captured.output;
}

export async function observeLiveAgentTooling(
  input: LiveAgentToolingReadInput,
): Promise<ObservedExportAgentTooling> {
  if (!isSupportedInspectAgent(input.agent)) {
    return emptyObservedAgentTooling();
  }
  const deadlineMs = input.deadlineMs ?? Date.now() + INSPECT_TIMEOUT_MS;
  const sdkTimeoutSeconds = timeoutSecondsForBudget(remainingBudgetMs(input.signal, deadlineMs));
  const command = buildAgentToolingInspectCommand(input.agent);
  const chunks: Buffer[] = [];
  let bufferedBytes = 0;
  const executor = createSdkOpenShellSandboxCommandExecutor({
    stdout: (data) => {
      bufferedBytes += data.length;
      if (bufferedBytes <= AGENT_TOOLING_OUTPUT_MAX_BYTES * 2) chunks.push(Buffer.from(data));
    },
    stderr: () => {},
  });
  const completion = await executor.runStreaming({
    sandboxName: input.sandboxName,
    target: { kind: "named", gatewayName: input.gatewayName },
    command,
    tty: false,
    timeoutSeconds: sdkTimeoutSeconds,
    signal: input.signal,
  });
  let stdout: string;
  try {
    if (completion.outcome.kind === "completed") {
      input.signal.throwIfAborted();
      if (completion.outcome.exitCode !== 0) {
        throw new Error("The live agent tooling inspection command exited nonzero.");
      }
      stdout = Buffer.concat(chunks).toString("utf8");
    } else if (completion.outcome.error.kind === "unavailable") {
      stdout = await runCliFallback(
        input.sandboxName,
        input.gatewayName,
        command,
        input.signal,
        deadlineMs,
      );
    } else {
      throw new Error("The live agent tooling inspection command could not be executed.");
    }
  } finally {
    completion.release();
  }
  return parseAgentToolingInspectOutput(input.agent, stdout);
}
