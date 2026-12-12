// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  agentReplyContainsToken,
  buildOpenClawToolEvidenceReducerScript,
  classifyOpenClawAgentAssertion,
  classifyPreContractProviderValidationSkip,
  hasUnavailableSearchToolEvidence,
  parseOpenClawToolEvidence,
  projectUnavailableSearchToolEvidenceArtifact,
  reduceOpenClawToolEvidence,
  validateOpenClawAgentAttemptEvidence,
  type OpenClawAgentAttemptEvidenceOptions,
} from "../live/common-egress-agent-helpers.ts";

const SECRET_SENTINEL = "private-evidence-must-not-remain";
const PRIVATE_URL = "https://private.test/?token=must-not-remain";
const SUCCESS_TRAJECTORY = JSON.stringify({
  type: "trace.artifacts",
  data: { finalStatus: "success" },
});
const ACTIVITY_TRAJECTORY = JSON.stringify({
  type: "trace.artifacts",
  data: { finalStatus: "success", toolMetas: [{ name: "read" }] },
});
const ACTIVITY_SESSION = [
  {
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: SECRET_SENTINEL } },
      ],
    },
  },
  {
    message: {
      role: "toolResult",
      toolName: "read",
      toolCallId: "call-1",
      content: [{ type: "text", text: SECRET_SENTINEL }],
    },
  },
]
  .map((row) => JSON.stringify(row))
  .join("\n");

function assertionOptions(
  overrides: Partial<OpenClawAgentAttemptEvidenceOptions> = {},
): OpenClawAgentAttemptEvidenceOptions {
  const evidence = reduceOpenClawToolEvidence("", SUCCESS_TRAJECTORY);
  return {
    classification: { passed: true },
    label: "unavailable-search",
    recordToolEvidenceReductionFailure: vi.fn().mockResolvedValue(undefined),
    recordToolEvidence: vi.fn().mockResolvedValue(undefined),
    reduceToolEvidence: vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: `__NEMOCLAW_TOOL_EVIDENCE__=${JSON.stringify(evidence)}\n`,
    }),
    reply: "SEARCH_UNAVAILABLE",
    toolEvidenceValidator: hasUnavailableSearchToolEvidence,
    toolEvidenceProjector: projectUnavailableSearchToolEvidenceArtifact,
    ...overrides,
  };
}

describe("common-egress agent parsing and classification helpers", () => {
  it("executes the generated reducer script against OpenClaw SQLite session artifacts", () => {
    const directory = mkdtempSync(join(tmpdir(), "nemoclaw-openclaw-reducer-"));
    try {
      const databasePath = join(directory, "openclaw-agent.sqlite");
      const database = new DatabaseSync(databasePath);
      database.exec(`
        CREATE TABLE transcript_events (
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          event_json TEXT NOT NULL,
          PRIMARY KEY (session_id, seq)
        ) STRICT;
        CREATE TABLE trajectory_runtime_events (
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          event_json TEXT NOT NULL,
          PRIMARY KEY (session_id, seq)
        ) STRICT;
      `);
      const insertTranscript = database.prepare(
        "INSERT INTO transcript_events (session_id, seq, event_json) VALUES (?, ?, ?)",
      );
      const [assistantEvent, toolResultEvent] = ACTIVITY_SESSION.split("\n");
      insertTranscript.run("session-under-test", 0, assistantEvent);
      insertTranscript.run("session-under-test", 1, toolResultEvent);
      insertTranscript.run("unrelated-session", 0, JSON.stringify({ ignored: true }));
      database
        .prepare(
          "INSERT INTO trajectory_runtime_events (session_id, seq, event_json) VALUES (?, ?, ?)",
        )
        .run("session-under-test", 0, ACTIVITY_TRAJECTORY);
      database.close();

      const result = spawnSync(
        process.execPath,
        ["-e", buildOpenClawToolEvidenceReducerScript(), databasePath, "session-under-test"],
        { encoding: "utf8" },
      );

      expect(result.status, result.stderr).toBe(0);
      const evidence = parseOpenClawToolEvidence(result.stdout);
      expect(evidence).toMatchObject({
        errors: [],
        finalStatuses: ["success"],
        toolCalls: [{ name: "read" }],
        toolExecutions: [{ name: "read" }],
        toolResults: [{ name: "read" }],
        webFetchResults: [],
      });
      expect(hasUnavailableSearchToolEvidence(evidence)).toBe(false);
      expect(result.stdout).not.toContain(SECRET_SENTINEL);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("validates and records a successful unavailable-search attempt", async () => {
    const recordToolEvidence = vi.fn().mockResolvedValue(undefined);
    const reduceToolEvidence = vi.fn().mockImplementation(assertionOptions().reduceToolEvidence);
    const result = await validateOpenClawAgentAttemptEvidence(
      assertionOptions({ recordToolEvidence, reduceToolEvidence }),
    );

    expect(result).toMatchObject({
      attempt: { passed: true },
      evidence: {
        reply: "SEARCH_UNAVAILABLE",
        toolEvidence: { errors: [], finalStatuses: ["success"] },
      },
    });
    expect(reduceToolEvidence).toHaveBeenCalledWith();
    expect(recordToolEvidence).toHaveBeenCalledWith(result.evidence?.toolEvidence);
  });

  it("rejects conflicting successful and failed terminal statuses", async () => {
    const evidence = reduceOpenClawToolEvidence(
      "",
      [
        SUCCESS_TRAJECTORY,
        JSON.stringify({ type: "trace.artifacts", data: { finalStatus: "failed" } }),
      ].join("\n"),
    );
    const result = await validateOpenClawAgentAttemptEvidence(
      assertionOptions({
        reduceToolEvidence: vi.fn().mockResolvedValue({
          exitCode: 0,
          stdout: `__NEMOCLAW_TOOL_EVIDENCE__=${JSON.stringify(evidence)}\n`,
        }),
      }),
    );

    expect(evidence.finalStatuses).toEqual(["failed", "success"]);
    expect(projectUnavailableSearchToolEvidenceArtifact(evidence)).toMatchObject({
      finalStatusCount: 2,
      finalSuccess: false,
      matches: false,
    });
    expect(result).toMatchObject({
      attempt: { passed: false, failureClass: "deterministic" },
      failure: expect.stringContaining('"finalSuccess":false'),
    });
  });

  it("preserves a failed OpenClaw classification before evidence collection", async () => {
    const reduceToolEvidence = vi.fn();
    const result = await validateOpenClawAgentAttemptEvidence(
      assertionOptions({
        classification: {
          passed: false,
          failureClass: "transient-external",
          recoveryRequired: true,
        },
        reduceToolEvidence,
      }),
    );

    expect(result).toEqual({
      attempt: {
        passed: false,
        failureClass: "transient-external",
        recoveryRequired: true,
      },
    });
    expect(reduceToolEvidence).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "a reducer command failure",
      overrides: {
        reduceToolEvidence: vi.fn().mockResolvedValue({ exitCode: 2, stdout: "" }),
      },
      failure: /reduced tool evidence exited with 2/u,
    },
    {
      name: "malformed reduced evidence",
      overrides: {
        reduceToolEvidence: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "no marker" }),
      },
      failure: /reduced tool evidence marker is missing/u,
    },
    {
      name: "a trajectory mismatch",
      overrides: { toolEvidenceValidator: () => false },
      failure: /did not match the required trajectory/u,
    },
  ])("rejects $name deterministically", async ({ overrides, failure }) => {
    const result = await validateOpenClawAgentAttemptEvidence(assertionOptions(overrides));

    expect(result.attempt).toEqual({ passed: false, failureClass: "deterministic" });
    expect(result.failure).toMatch(failure);
    expect(result.evidence).toBeUndefined();
  });

  it.each([
    {
      name: "a reducer command failure",
      reduced: {
        exitCode: 2,
        signal: "SIGTERM" as const,
        stderr: `credential=${SECRET_SENTINEL}`,
        stdout: `${PRIVATE_URL} ${SECRET_SENTINEL}`,
        timedOut: true,
      },
      expected: {
        schemaVersion: 1,
        failureClass: "command-failed",
        exitCode: 2,
        signal: "SIGTERM",
        timedOut: true,
      },
    },
    {
      name: "malformed reducer output",
      reduced: {
        exitCode: 0,
        signal: null,
        stderr: `credential=${SECRET_SENTINEL}`,
        stdout: `${PRIVATE_URL} ${SECRET_SENTINEL}`,
        timedOut: false,
      },
      expected: {
        schemaVersion: 1,
        failureClass: "output-invalid",
        exitCode: 0,
        signal: null,
        timedOut: false,
      },
    },
  ])("records bounded diagnostics for $name", async ({ reduced, expected }) => {
    const recordToolEvidenceReductionFailure = vi.fn().mockResolvedValue(undefined);
    const result = await validateOpenClawAgentAttemptEvidence(
      assertionOptions({
        recordToolEvidenceReductionFailure,
        reduceToolEvidence: vi.fn().mockResolvedValue(reduced),
      }),
    );

    expect(result.attempt).toEqual({ passed: false, failureClass: "deterministic" });
    expect(recordToolEvidenceReductionFailure).toHaveBeenCalledOnce();
    expect(recordToolEvidenceReductionFailure).toHaveBeenCalledWith(expected);
    const serialized = JSON.stringify(recordToolEvidenceReductionFailure.mock.calls);
    expect(serialized).not.toContain(PRIVATE_URL);
    expect(serialized).not.toContain(SECRET_SENTINEL);
    expect(serialized).not.toContain(SECRET_SENTINEL);
  });

  it("expected-token matching ignores model line breaks", () => {
    expect(agentReplyContainsToken("WEATHER_AG\nENT_OK", "WEATHER_AGENT_OK")).toBe(true);
  });

  it("classifies OpenClaw agent results for bounded retry", () => {
    const result = {
      exitCode: 1,
      expected: "REFERENCE_AGENT_OK",
      reply: "wrong answer",
      response: "wrong answer",
    };

    expect(
      classifyOpenClawAgentAssertion({ ...result, exitCode: 0, reply: "REFERENCE_AGENT_OK" }),
    ).toEqual({ passed: true });
    expect(classifyOpenClawAgentAssertion({ ...result, response: "Blocked hostname" })).toEqual({
      passed: false,
      failureClass: "policy-denial",
    });
    expect(classifyOpenClawAgentAssertion({ ...result, response: "HTTP 401" })).toEqual({
      passed: false,
      failureClass: "authentication",
    });
    expect(classifyOpenClawAgentAssertion({ ...result, response: "HTTP 403" })).toEqual({
      passed: false,
      failureClass: "authorization",
    });
    expect(
      classifyOpenClawAgentAssertion({
        ...result,
        response: "authentication failed after timeout",
      }),
    ).toEqual({ passed: false, failureClass: "authentication" });
    expect(
      classifyOpenClawAgentAssertion({
        ...result,
        response: "authorization failed after ECONNRESET",
      }),
    ).toEqual({ passed: false, failureClass: "authorization" });
    expect(
      classifyOpenClawAgentAssertion({
        ...result,
        response: "denied by network policy after timeout",
      }),
    ).toEqual({ passed: false, failureClass: "policy-denial" });
    expect(
      classifyOpenClawAgentAssertion({ ...result, response: "malformed request after ETIMEDOUT" }),
    ).toEqual({ passed: false, failureClass: "malformed-input" });
    expect(
      classifyOpenClawAgentAssertion({ ...result, response: "request failed: ECONNRESET" }),
    ).toEqual({
      passed: false,
      failureClass: "transient-external",
      recoveryRequired: false,
    });
    expect(
      classifyOpenClawAgentAssertion({
        ...result,
        exitCode: 0,
        response: "wrong product reply mentioning fetch failed and ETIMEDOUT",
      }),
    ).toEqual({
      passed: false,
      failureClass: "deterministic",
      recoveryRequired: false,
    });
    expect(
      classifyOpenClawAgentAssertion({ ...result, response: "scope upgrade pending approval" }),
    ).toEqual({
      passed: false,
      failureClass: "transient-external",
      recoveryRequired: true,
    });
    expect(classifyOpenClawAgentAssertion(result)).toEqual({
      passed: false,
      failureClass: "deterministic",
      recoveryRequired: false,
    });
  });

  it("classifies pre-contract provider validation skips", () => {
    expect(
      classifyPreContractProviderValidationSkip({
        stdout: "",
        stderr:
          "NVIDIA Endpoints endpoint validation failed.\nChat Completions API validation returned HTTP 429",
      }),
    ).toMatchObject({
      http429ProviderValidationFailure: true,
      matches: true,
    });

    const originalGithubActions = process.env.GITHUB_ACTIONS;
    const restoreGithubActions = () => {
      delete process.env.GITHUB_ACTIONS;
      Object.assign(
        process.env,
        originalGithubActions === undefined ? {} : { GITHUB_ACTIONS: originalGithubActions },
      );
    };
    try {
      process.env.GITHUB_ACTIONS = "true";
      expect(
        classifyPreContractProviderValidationSkip({
          stdout: "",
          stderr:
            "NVIDIA Endpoints endpoint validation failed.\nValidation details were omitted to avoid exposing credentials.",
        }),
      ).toMatchObject({
        matches: true,
        sanitizedEndpointValidationFailure: true,
      });
    } finally {
      restoreGithubActions();
    }

    expect(
      classifyPreContractProviderValidationSkip({
        stdout: "",
        stderr:
          "NVIDIA Endpoints endpoint validation failed.\ninvalid NVIDIA_INFERENCE_API_KEY credential",
      }),
    ).toMatchObject({ matches: false });
    expect(
      classifyPreContractProviderValidationSkip({
        stdout: "",
        stderr: "endpoint validation failed: authentication failed after HTTP 429 rate limit",
      }),
    ).toMatchObject({
      http429ProviderValidationFailure: false,
      matches: false,
      transientProviderValidationFailure: false,
    });
    expect(
      classifyPreContractProviderValidationSkip({
        stdout: "",
        stderr: "endpoint validation failed: denied by network policy after timeout",
      }),
    ).toMatchObject({ matches: false, transientProviderValidationFailure: false });
    expect(
      classifyPreContractProviderValidationSkip({
        stdout: "",
        stderr: "endpoint validation failed: invalid JSON request after HTTP 429 timeout",
      }),
    ).toMatchObject({
      http429ProviderValidationFailure: false,
      matches: false,
      transientProviderValidationFailure: false,
    });
  });
});
