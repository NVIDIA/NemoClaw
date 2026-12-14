// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, expect, it, vi } from "vitest";

import {
  hasPolicyTransition,
  retryDeepAgentsPolicyTransition,
} from "../live/mcp-bridge-reliability.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";
import { type RetryEvidence, validateRetryEvidence } from "../../../tools/e2e/retry-evidence.mts";

const START = Date.parse("2026-12-13T00:00:00Z");
const TARGET = "https://fixture.example/mcp";
const TOKEN = "MCP_AUTH_REWRITE_OK::synthetic";
const MISSING = "mock protocol error: search_tools was not visible before progressive discovery;";
const EVENT = `[${(START + 500) / 1000}] [sandbox] [OCSF ] [ocsf] NET:OPEN [MED] DENIED unknown(0) -> fixture.example:443 [policy:- engine:-] [reason:L7 tunnel closed before inspection because policy changed: policy generation is stale [captured_generation:1 current_generation:2]]`;
const result = (overrides: Partial<ShellProbeResult> = {}): ShellProbeResult => ({
  command: [],
  startedAt: new Date(START).toISOString(),
  finishedAt: new Date(START + 1000).toISOString(),
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: MISSING,
  stderr: "private-command-output",
  artifacts: { stdout: "initial.stdout", stderr: "initial.stderr", result: "initial.json" },
  ...overrides,
});
const setup = () => ({
  agent: "langchain-deepagents-code",
  initialResult: result(),
  resultToken: TOKEN,
  targetUrl: TARGET,
  host: {
    openshellCommandPath: "/reviewed/openshell",
    command: vi.fn(async () => result({ stdout: EVENT })),
  },
  sandboxName: "e2e-mcp-dcode",
  deadline: 300_000,
  now: () => 10_000,
  noToolCall: vi.fn(() => true),
  retry: vi.fn(async () => result({ stdout: TOKEN })),
  observe: vi.fn(async () => true),
  writeEvidence: vi.fn(async (_evidence: RetryEvidence) => {}),
});

afterEach(() => vi.resetAllMocks());

it.each([
  ["matched connection", EVENT, TARGET, result(), true],
  [
    "connection without process attribution",
    EVENT.replace("unknown(0) -> ", "").replace("[policy:- engine:-] ", ""),
    TARGET,
    result(),
    true,
  ],
  [
    "earlier connection",
    EVENT.replace(String((START + 500) / 1000), String((START - 1) / 1000)),
    TARGET,
    result(),
    false,
  ],
  [
    "later connection",
    EVENT.replace(String((START + 500) / 1000), String((START + 1001) / 1000)),
    TARGET,
    result(),
    false,
  ],
  [
    "other endpoint",
    EVENT.replace("fixture.example:443", "other.example:443"),
    TARGET,
    result(),
    false,
  ],
  [
    "other port",
    EVENT.replace("fixture.example:443", "fixture.example:8443"),
    TARGET,
    result(),
    false,
  ],
  [
    "ordinary policy denial",
    EVENT.replace(
      "L7 tunnel closed before inspection because policy changed",
      "network connections not allowed by policy",
    ),
    TARGET,
    result(),
    false,
  ],
  ["HTTP method denial", EVENT.replace("NET:OPEN", "HTTP:HEAD"), TARGET, result(), false],
  ["missing command time", EVENT, TARGET, result({ startedAt: undefined }), false],
  ["invalid target", EVENT, "not a URL", result(), false],
  ["plaintext target", EVENT, "http://fixture.example/mcp", result(), false],
  ["unstructured text", "policy changed", TARGET, result(), false],
] as const)(
  "requires correlated policy evidence for %s",
  (_name, log, target, command, expected) => {
    expect(hasPolicyTransition(log, target, command)).toBe(expected);
  },
);

it("repeats discovery once after proving no tool ran and retains the failed attempt", async () => {
  const options = setup();
  const actual = await retryDeepAgentsPolicyTransition(options);
  expect(actual.stdout).toBe(TOKEN);
  expect(options.retry).toHaveBeenCalledExactlyOnceWith(2);
  expect(options.observe).toHaveBeenCalledExactlyOnceWith(options.initialResult, 290_000);
  const evidence = options.writeEvidence.mock.calls[0]![0];
  expect(validateRetryEvidence(evidence)).toMatchObject({
    outcome: "passed-after-retry",
    maxAttempts: 2,
    attempts: [
      {
        outcome: "failed",
        failureClass: "transient-external",
        reconciled: true,
        retryScheduled: true,
      },
      { outcome: "passed", retryScheduled: false },
    ],
  });
  expect(JSON.stringify(evidence)).not.toContain("private-command-output");
  expect(JSON.stringify(evidence)).not.toContain(MISSING);
});

it.each([
  ["other agent", { agent: "openclaw" }],
  ["success", { initialResult: result({ stdout: TOKEN }) }],
  ["unknown model failure", { initialResult: result({ stdout: "unknown failure" }) }],
  ["process failure", { initialResult: result({ exitCode: 1 }) }],
  ["signal", { initialResult: result({ signal: "SIGTERM" }) }],
  ["command timeout", { initialResult: result({ timedOut: true }) }],
  ["tool already ran", { noToolCall: () => false }],
  ["expired deadline", { now: () => 300_000 }],
  ["missing receipt sink", { writeEvidence: undefined }],
  ["missing target", { targetUrl: undefined }],
] as const)("does not replay %s", async (_name, override) => {
  const options = { ...setup(), ...override };
  expect(await retryDeepAgentsPolicyTransition(options)).toBe(options.initialResult);
  expect(options.retry).not.toHaveBeenCalled();
  expect(options.observe).not.toHaveBeenCalled();
});

it("keeps an ordinary policy denial failed", async () => {
  const options = setup();
  options.observe.mockResolvedValue(false);
  expect(await retryDeepAgentsPolicyTransition(options)).toBe(options.initialResult);
  expect(options.retry).not.toHaveBeenCalled();
  expect(options.writeEvidence).toHaveBeenCalledWith(
    expect.objectContaining({ outcome: "failed-no-retry" }),
  );
});

it("rechecks side effects after reading policy evidence", async () => {
  const options = setup();
  options.observe.mockImplementation(async () => {
    options.noToolCall.mockReturnValue(false);
    return true;
  });
  expect(await retryDeepAgentsPolicyTransition(options)).toBe(options.initialResult);
  expect(options.retry).not.toHaveBeenCalled();
  expect(options.writeEvidence).toHaveBeenCalledWith(
    expect.objectContaining({
      attempts: [expect.objectContaining({ reconciled: false, retryScheduled: false })],
    }),
  );
});

it("keeps evidence collection inside the original deadline", async () => {
  const options = setup();
  let at = 299_000;
  options.now = () => at;
  options.observe.mockImplementation(async () => {
    at = 300_000;
    return true;
  });
  expect(await retryDeepAgentsPolicyTransition(options)).toBe(options.initialResult);
  expect(options.observe).toHaveBeenCalledWith(options.initialResult, 1000);
  expect(options.retry).not.toHaveBeenCalled();
});

it("stops after the second confirmed transition", async () => {
  const options = setup();
  options.retry.mockResolvedValue(result());
  expect((await retryDeepAgentsPolicyTransition(options)).stdout).toBe(MISSING);
  expect(options.retry).toHaveBeenCalledTimes(1);
  expect(options.writeEvidence).toHaveBeenCalledWith(
    expect.objectContaining({
      outcome: "exhausted",
      attempts: [
        expect.objectContaining({ retryScheduled: true }),
        expect.objectContaining({ retryScheduled: false }),
      ],
    }),
  );
});

it("bounds the real CLI log reader and retains only retry metadata", async () => {
  const { observe: _observe, ...options } = setup();
  expect((await retryDeepAgentsPolicyTransition(options)).stdout).toBe(TOKEN);
  expect(options.host.command).toHaveBeenCalledWith(
    "/reviewed/openshell",
    ["logs", "e2e-mcp-dcode", "-n", "4000", "--since", "5m", "--source", "sandbox"],
    expect.objectContaining({
      timeoutMs: 10000,
      killGraceMs: 0,
      captureLimitBytes: 4 * 1024 * 1024,
      persistArtifacts: false,
      env: expect.any(Object),
    }),
  );
  expect(JSON.stringify(options.writeEvidence.mock.calls)).not.toContain(EVENT);
});

it.each([
  ["unavailable", { exitCode: 1, stdout: EVENT }],
  ["timed out", { timedOut: true, stdout: EVENT }],
  ["terminated", { signal: "SIGKILL", stdout: EVENT }],
  ["truncated", { stdout: `[shell-probe omitted 1 earlier bytes]\n${EVENT}` }],
] as const)("does not infer a transition from %s policy logs", async (_name, logResult) => {
  const { observe: _observe, ...options } = setup();
  options.host.command.mockResolvedValue(result(logResult));
  expect(await retryDeepAgentsPolicyTransition(options)).toBe(options.initialResult);
  expect(options.retry).not.toHaveBeenCalled();
});
