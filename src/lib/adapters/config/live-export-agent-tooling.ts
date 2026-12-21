// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createSdkOpenShellSandboxCommandExecutor } from "../openshell/sandbox-command-sdk";
import { captureSanitizedResolvedOpenshell } from "../openshell/sanitized-capture";
import type { ObservedExportAgentTooling } from "../../domain/config/export-tooling-evidence";
import {
  AGENT_TOOLING_OUTPUT_MAX_BYTES,
  buildAgentToolingInspectCommand,
  emptyObservedAgentTooling,
  parseAgentToolingInspectOutput,
} from "./live-export-agent-tooling-scripts";

const INSPECT_TIMEOUT_SECONDS = 30;

type SupportedInspectAgent = "openclaw" | "hermes" | "langchain-deepagents-code";

function isSupportedInspectAgent(value: string | null | undefined): value is SupportedInspectAgent {
  return value === "openclaw" || value === "hermes" || value === "langchain-deepagents-code";
}

export interface LiveAgentToolingReadInput {
  readonly sandboxName: string;
  readonly gatewayName: string;
  readonly agent: string | null | undefined;
  readonly signal: AbortSignal;
}

function runCliFallback(
  sandboxName: string,
  gatewayName: string,
  command: readonly string[],
): string {
  const args = [
    "sandbox",
    "exec",
    "--name",
    sandboxName,
    "-g",
    gatewayName,
    "--no-tty",
    "--timeout",
    String(INSPECT_TIMEOUT_SECONDS),
    "--",
    ...command,
  ];
  const captured = captureSanitizedResolvedOpenshell(args, {
    ignoreError: true,
    includeStderr: true,
    includeStreams: true,
    maxBuffer: AGENT_TOOLING_OUTPUT_MAX_BYTES * 2,
    timeout: INSPECT_TIMEOUT_SECONDS * 1_000,
  });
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
  input.signal.throwIfAborted();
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
    timeoutSeconds: INSPECT_TIMEOUT_SECONDS,
    signal: input.signal,
  });
  let stdout: string;
  try {
    if (completion.outcome.kind === "completed") {
      if (completion.outcome.exitCode !== 0) {
        throw new Error("The live agent tooling inspection command exited nonzero.");
      }
      stdout = Buffer.concat(chunks).toString("utf8");
    } else if (completion.outcome.error.kind === "unavailable") {
      stdout = runCliFallback(input.sandboxName, input.gatewayName, command);
    } else {
      throw new Error("The live agent tooling inspection command could not be executed.");
    }
  } finally {
    completion.release();
  }
  return parseAgentToolingInspectOutput(input.agent, stdout);
}
