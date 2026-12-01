// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { openSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { ReadStream } from "node:tty";

import type { ArtifactSink } from "../fixtures/artifacts.ts";
import type { TestProgress } from "../fixtures/progress.ts";
import type { CommandExitResult } from "../fixtures/clients/command.ts";
import { resultText } from "../fixtures/clients/command.ts";

const DOCKER_NOT_FOUND_PATTERN = /no such (?:object|container)/iu;
const SANDBOX_NOT_FOUND_PATTERN =
  /(?:\bsandbox(?:\s+['"][^'"]+['"])?\s+(?:not found|does not exist)\b|\bno such sandbox\b)/iu;
const SANDBOX_ID_PATTERN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

export type SandboxInspection =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly id: string };

export async function confirmSparkOwnerAction(prompt: string, expected: string): Promise<void> {
  let cause: unknown;
  try {
    const descriptor = openSync("/dev/tty", "r+");
    const terminal = new ReadStream(descriptor);
    try {
      const lines = createInterface({
        input: terminal,
        terminal: false,
        signal: AbortSignal.timeout(180_000),
      });
      try {
        const reply = lines[Symbol.asyncIterator]().next();
        writeSync(descriptor, `${prompt}\nType ${expected} to confirm: `);
        if ((await reply).value === expected) return;
      } finally {
        lines.close();
      }
    } finally {
      terminal.destroy();
    }
  } catch (error) {
    cause = error;
  }
  throw new Error(`Spark owner confirmation unavailable, declined or timed out: ${prompt}`, {
    cause,
  });
}

export async function cleanupCapturedSparkResource(
  resource: string,
  capturedId: string | null,
  inspection: SandboxInspection,
  remove: (capturedId: string, currentId: string) => Promise<void>,
): Promise<void> {
  if (inspection.kind === "absent") return;
  if (!capturedId) {
    throw new Error(
      `Cannot establish ownership of ${resource} after onboarding; leaving it for reconciliation.`,
    );
  }
  await remove(capturedId, inspection.id);
}

export function inspectDockerContainerIdentity(result: CommandExitResult): SandboxInspection {
  return classifyDockerContainerInspection(result) === "absent"
    ? { kind: "absent" }
    : { kind: "present", id: result.stdout.trim() };
}

export function assertLocalDockerEnvironment(env: NodeJS.ProcessEnv): void {
  const host = String(env.DOCKER_HOST ?? "").trim();
  const context = String(env.DOCKER_CONTEXT ?? "").trim();
  if (host && !host.startsWith("unix://")) {
    throw new Error(
      `DGX Spark qualification requires a local Docker socket; got DOCKER_HOST=${host}`,
    );
  }
  if (context && context !== "default") {
    throw new Error(
      `DGX Spark qualification requires the default local Docker context; got DOCKER_CONTEXT=${context}`,
    );
  }
}

export function classifyDockerContainerInspection(result: CommandExitResult): "absent" | "present" {
  if (result.exitCode === 0) return "present";
  if (DOCKER_NOT_FOUND_PATTERN.test(`${result.stdout}\n${result.stderr}`)) return "absent";
  throw new Error(`Docker container inspection failed: ${resultText(result)}`);
}

export function listedSandboxNames(result: CommandExitResult): Set<string> {
  if (result.exitCode !== 0) {
    throw new Error(`OpenShell sandbox listing failed: ${resultText(result)}`);
  }
  return new Set(
    result.stdout
      .split(/\r?\n/u)
      .map((name) => name.trim())
      .filter(Boolean),
  );
}

export function inspectSandboxIdentity(
  result: CommandExitResult,
  expectedName: string,
): SandboxInspection {
  if (result.exitCode !== 0) {
    if (SANDBOX_NOT_FOUND_PATTERN.test(`${result.stdout}\n${result.stderr}`)) {
      return { kind: "absent" };
    }
    throw new Error(`OpenShell sandbox inspection failed: ${resultText(result)}`);
  }

  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    throw new Error("OpenShell sandbox inspection returned invalid JSON.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("OpenShell sandbox inspection returned an invalid record.");
  }
  const record = value as Record<string, unknown>;
  if (
    record.name !== expectedName ||
    typeof record.id !== "string" ||
    !SANDBOX_ID_PATTERN.test(record.id)
  ) {
    throw new Error("OpenShell sandbox inspection did not match the expected identity.");
  }
  return { kind: "present", id: record.id };
}

export async function recordSparkObservationErrors(
  observations: readonly PromiseSettledResult<unknown>[],
  artifacts: Pick<ArtifactSink, "writeJson">,
  progress: Pick<TestProgress, "event">,
): Promise<void> {
  const operations = [
    "inspect container",
    "inspect sandbox",
    "collect container logs",
    "collect sandbox details",
  ];
  const failures = observations.flatMap((observation, index) =>
    observation.status === "rejected"
      ? [{ operation: operations[index], error: String(observation.reason).slice(0, 2048) }]
      : [],
  );
  if (failures.length) {
    await artifacts
      .writeJson("spark-resource-observation-errors.json", failures)
      .catch(() => progress.event("Spark resource observation error artifact unavailable"));
  }
}
