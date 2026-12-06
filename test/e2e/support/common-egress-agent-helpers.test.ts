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
  assessPersonalPublicFetchToolEvidence,
  buildOpenClawToolEvidenceReducerScript,
  buildPublicFetchPrompt,
  parsePublicFetchToolSurface,
  classifyHermesAgentAssertion,
  classifyOpenClawAgentAssertion,
  classifyPreContractProviderValidationSkip,
  isHermesTransientAgentFailure,
  parseChatContent,
  parseOpenClawToolEvidence,
  projectOpenClawAgentFailureArtifact,
  projectPersonalPublicFetchToolEvidenceArtifact,
  reduceOpenClawToolEvidence,
  type OpenClawAgentAttemptEvidenceOptions,
  type OpenClawToolEvidence,
  type PersonalPublicFetchToolEvidenceArtifact,
  validateOpenClawAgentAttemptEvidence,
} from "../live/common-egress-agent-helpers.ts";

import {
  PUBLIC_FETCH_URL,
  PUBLIC_FETCH_EXPECTATION,
  REDUCER_SECRET_SENTINEL,
  publicFetchPayload,
  publicFetchSessionJsonLines,
  publicFetchTrajectory,
  directPublicFetchTrajectoryWithProjection,
  progressivePublicFetchSessionJsonLines,
  progressivePublicFetchTrajectory,
  nativePublicFetchFixture,
  nativePublicFetchTrace,
} from "./common-egress-agent-fixtures.ts";

function publicFetchAttemptValidationOptions(
  overrides: Partial<OpenClawAgentAttemptEvidenceOptions> = {},
): OpenClawAgentAttemptEvidenceOptions {
  const evidence = reduceOpenClawToolEvidence(
    publicFetchSessionJsonLines(),
    publicFetchTrajectory(),
    PUBLIC_FETCH_EXPECTATION,
  );
  return {
    classification: { passed: true },
    label: "personal-public-fetch",
    recordToolEvidenceReductionFailure: vi.fn().mockResolvedValue(undefined),
    recordToolEvidence: vi.fn().mockResolvedValue(undefined),
    reduceToolEvidence: vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: `__NEMOCLAW_TOOL_EVIDENCE__=${JSON.stringify(evidence)}\n`,
    }),
    reply: "PERSONAL_PUBLIC_FETCH_OK",
    toolEvidenceValidator: (candidate) => assessPersonalPublicFetchToolEvidence(candidate).matches,
    toolEvidenceProjector: projectPersonalPublicFetchToolEvidenceArtifact,
    ...overrides,
  };
}

async function expectAggregatePublicFetchFailure(
  evidence: OpenClawToolEvidence,
  countName: keyof PersonalPublicFetchToolEvidenceArtifact["webFetchResultCounts"],
): Promise<void> {
  const artifact = projectPersonalPublicFetchToolEvidenceArtifact(evidence);
  const result = await validateOpenClawAgentAttemptEvidence(
    publicFetchAttemptValidationOptions({
      reduceToolEvidence: vi.fn().mockResolvedValue({
        exitCode: 0,
        stdout: `__NEMOCLAW_TOOL_EVIDENCE__=${JSON.stringify(evidence)}\n`,
      }),
      toolEvidenceValidator: () => false,
    }),
  );

  expect(artifact.webFetchResultCounts).toMatchObject({ total: 1, [countName]: 0 });
  expect(artifact.qualifyingWebFetchResults).toBe(0);
  expect(result.failure).toContain(`"${countName}":0`);
  for (const sensitiveValue of [
    PUBLIC_FETCH_URL,
    PUBLIC_FETCH_EXPECTATION.content,
    publicFetchPayload().text as string,
    "must-not-remain",
    "web_fetch",
  ]) {
    expect(JSON.stringify(artifact)).not.toContain(sensitiveValue);
    expect(result.failure).not.toContain(sensitiveValue);
  }
  expect(result.failure).not.toContain("www.wikidata.org");
}

describe("common-egress agent parsing and classification helpers", () => {
  it("reduces OpenClaw public-fetch traces without retaining fetched content or URL queries", () => {
    const source = "www.wikidata.org";
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines(),
      publicFetchTrajectory(),
      PUBLIC_FETCH_EXPECTATION,
    );

    expect(evidence).toEqual({
      schemaVersion: 1,
      controlTargetViolations: 0,
      errors: [],
      finalStatuses: ["success"],
      projectedTargetEvidence: false,
      providerMentions: [],
      toolCalls: [{ name: "web_fetch", target: { hostname: source, protocol: "https:" } }],
      toolExecutions: [{ name: "web_fetch", target: { hostname: source, protocol: "https:" } }],
      toolResults: [{ name: "web_fetch", target: { hostname: source, protocol: "https:" } }],
      unexpectedWebFetchCalls: 0,
      unexpectedWebFetchExecutions: 0,
      unexpectedWebFetchResults: 0,
      webFetchResults: [
        {
          expectedContentMatches: true,
          expectedUrlMatches: true,
          httpSuccess: true,
          httpStatus: 200,
          toolError: false,
          maxCharsWithinLimit: true,
          paired: true,
          resultSuccess: true,
          target: { hostname: source, protocol: "https:" },
        },
      ],
    });
    expect(JSON.stringify(evidence)).not.toContain("must-not-remain");
    expect(JSON.stringify(evidence)).not.toContain("United States");
    expect(JSON.stringify(evidence)).not.toContain("/w/api.php");
    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      forbiddenProviderMentions: [],
      forbiddenToolNames: [],
      matches: true,
      qualifyingWebFetchResults: 1,
      webFetchCalls: 1,
      webFetchExecutions: 1,
    });
    expect(
      parseOpenClawToolEvidence(
        `log line\n__NEMOCLAW_TOOL_EVIDENCE__=${JSON.stringify(evidence)}\n`,
      ),
    ).toEqual(evidence);
  });

  it.each(["direct", "native"])(
    "executes the generated reducer against %s OpenClaw SQLite artifacts",
    (mode) => {
      const native = nativePublicFetchFixture();
      const session = mode === "native" ? native.session() : publicFetchSessionJsonLines();
      const trajectory = mode === "native" ? native.trajectory() : publicFetchTrajectory();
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
        session
          .split("\n")
          .forEach((event, index) => insertTranscript.run("session-under-test", index, event));
        insertTranscript.run("unrelated-session", 0, JSON.stringify({ ignored: true }));
        const insertTrajectory = database.prepare(
          "INSERT INTO trajectory_runtime_events (session_id, seq, event_json) VALUES (?, ?, ?)",
        );
        trajectory
          .split("\n")
          .forEach((event, index) => insertTrajectory.run("session-under-test", index, event));
        database.close();

        const result = spawnSync(
          process.execPath,
          [
            "-e",
            buildOpenClawToolEvidenceReducerScript(PUBLIC_FETCH_EXPECTATION),
            databasePath,
            "session-under-test",
          ],
          { encoding: "utf8" },
        );

        expect(result.status, result.stderr).toBe(0);
        const evidence = parseOpenClawToolEvidence(result.stdout);
        expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
          matches: true,
          qualifyingWebFetchResults: 1,
        });
        expect(evidence.webFetchResults).toEqual([
          expect.objectContaining({
            expectedContentMatches: true,
            expectedUrlMatches: true,
            paired: true,
            resultSuccess: true,
          }),
        ]);
        expect(result.stdout).not.toContain("must-not-remain");
        expect(result.stdout).not.toContain("United States");
      } finally {
        rmSync(directory, { force: true, recursive: true });
      }
    },
  );

  it("uses a direct-call model snapshot for complete results without granting control tools", () => {
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines({
        details: { persistedDetailsTruncated: true },
        payload: publicFetchPayload({ text: "persisted result was truncated" }),
      }),
      directPublicFetchTrajectoryWithProjection(),
      PUBLIC_FETCH_EXPECTATION,
    );

    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      forbiddenToolNames: [],
      matches: true,
      projectedTargetEvidence: false,
      qualifyingWebFetchResults: 1,
    });
  });

  it("rejects projected evidence that hides a forbidden session tool and search provider", () => {
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines({
        extraToolArguments: { provider: "brave", query: "public reference" },
        extraToolName: "web_search",
      }),
      directPublicFetchTrajectoryWithProjection(),
      PUBLIC_FETCH_EXPECTATION,
    );

    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      forbiddenProviderMentions: ["brave"],
      forbiddenToolNames: ["web_search"],
      matches: false,
    });
  });

  it("rejects projected evidence that hides a different public fetch target", () => {
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines({
        extraToolArguments: { maxChars: 8_000, url: "https://example.com/" },
        extraToolName: "web_fetch",
      }),
      directPublicFetchTrajectoryWithProjection(),
      PUBLIC_FETCH_EXPECTATION,
    );

    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      matches: false,
      qualifyingWebFetchResults: 1,
      unexpectedWebFetchCalls: 1,
    });
  });

  it("rejects a public fetch redirected away from the fixed target", () => {
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines({
        payload: publicFetchPayload({ finalUrl: "https://example.com/redirected" }),
      }),
      publicFetchTrajectory(),
      PUBLIC_FETCH_EXPECTATION,
    );

    expect(evidence.webFetchResults).toContainEqual(
      expect.objectContaining({ expectedContentMatches: true, expectedUrlMatches: false }),
    );
    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      matches: false,
      qualifyingWebFetchResults: 0,
      unexpectedWebFetchResults: 1,
    });
  });

  it("rejects a different public fetch target recorded only as a tool execution", () => {
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines(),
      [
        directPublicFetchTrajectoryWithProjection(),
        JSON.stringify({
          type: "trace.artifacts",
          data: {
            toolMetas: [{ toolName: "web_fetch", meta: "https://example.com/" }],
          },
        }),
      ].join("\n"),
      PUBLIC_FETCH_EXPECTATION,
    );

    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      matches: false,
      qualifyingWebFetchResults: 1,
      unexpectedWebFetchExecutions: 1,
    });
  });

  it.each([
    { surface: "direct", first: "Call the exposed web_fetch tool directly." },
    {
      surface: "progressive",
      first: "Your first tool call must be tool_search",
    },
  ])("builds the $surface fetch prompt from the effective sandbox result", ({ surface, first }) => {
    const prompt = buildPublicFetchPrompt(
      "FETCH_OK",
      PUBLIC_FETCH_EXPECTATION,
      parsePublicFetchToolSurface("e2e-oc-open", {
        exitCode: 0,
        stdout: JSON.stringify({ surface }),
      }),
    );
    expect(prompt.startsWith(first)).toBe(true);
    expect(prompt).toContain(PUBLIC_FETCH_URL);
    expect(prompt).toContain("JSON number 8000");
    expect(prompt).toContain("reply exactly FETCH_OK");
  });

  it.each([
    { exitCode: 2, stdout: '{"surface":"direct"}' },
    { exitCode: null, stdout: "secret must-not-remain" },
    { exitCode: 0, stdout: "secret must-not-remain" },
    { exitCode: 0, stdout: '{"surface":null}' },
    { exitCode: 0, stdout: '{"surface":"invalid must-not-remain"}' },
  ])("rejects an unusable configuration result with exit=$exitCode", (result) => {
    expect(() => parsePublicFetchToolSurface("e2e-oc-open", result)).toThrow(
      `OpenClaw configuration read failed for e2e-oc-open: exit=${String(result.exitCode)}`,
    );
  });

  it("binds native tool_call structured results to original arguments and an execution receipt", () => {
    const fixture = nativePublicFetchFixture();
    const evidence = reduceOpenClawToolEvidence(
      fixture.session(),
      fixture.trajectory(),
      PUBLIC_FETCH_EXPECTATION,
    );
    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      matches: true,
      qualifyingWebFetchResults: 1,
      projectedTargetEvidence: true,
      webFetchCalls: 1,
      webFetchExecutions: 1,
    });
    expect(evidence.errors).toEqual([]);
    const forbidden = /nvidia-api-key-must-not-remain|must-not-remain|United States|\/w\/api\.php/u;
    expect(JSON.stringify(evidence)).not.toMatch(forbidden);
    expect(JSON.stringify(projectPersonalPublicFetchToolEvidenceArtifact(evidence))).not.toMatch(
      forbidden,
    );
  });

  it.each([
    "wrapper target",
    "result caller",
    "result identity",
    "result source",
    "result name",
    "execution caller",
    "execution error",
    "execution URL",
    "wrapper error",
    "nested error",
    "request URL",
    "final URL",
    "result URL",
    "HTTP status",
    "content",
    "missing maxChars",
    "oversized maxChars",
  ])("rejects native tool_call with mismatched %s", (field) => {
    const fixture = nativePublicFetchFixture();
    switch (field) {
      case "wrapper target":
        fixture.call.arguments.id = "openclaw:core:exec";
        break;
      case "result caller":
        fixture.result.toolCallId = "another-call";
        break;
      case "result identity":
        fixture.result.details.tool.id = "openclaw:core:exec";
        break;
      case "result source":
        fixture.result.details.tool.source = "plugin";
        break;
      case "result name":
        fixture.result.details.tool.name = "exec";
        break;
      case "execution caller":
        fixture.receipt.toolCallId = "tool_call:another-call:web_fetch:1";
        break;
      case "execution error":
        fixture.receipt.isError = true;
        break;
      case "execution URL":
        fixture.receipt.meta = "https://example.com/";
        break;
      case "wrapper error":
        fixture.result.isError = true;
        break;
      case "nested error":
        fixture.result.details.result.isError = true;
        break;
      case "request URL":
        fixture.call.arguments.args.url = "https://example.com/";
        break;
      case "final URL":
        fixture.result.details.result.details.finalUrl = "https://example.com/";
        break;
      case "result URL":
        fixture.result.details.result.details.url = "https://example.com/";
        break;
      case "HTTP status":
        fixture.result.details.result.details.status = 503;
        break;
      case "content":
        fixture.result.details.result.details.text = "wrong content";
        break;
      case "missing maxChars":
        Reflect.deleteProperty(fixture.call.arguments.args, "maxChars");
        break;
      case "oversized maxChars":
        fixture.call.arguments.args.maxChars = 8001;
        break;
    }
    const evidence = reduceOpenClawToolEvidence(
      fixture.session(),
      fixture.trajectory(),
      PUBLIC_FETCH_EXPECTATION,
    );
    expect(assessPersonalPublicFetchToolEvidence(evidence).matches).toBe(false);
  });

  it("rejects another wrapped request when its result is absent from the snapshot", () => {
    const fixture = nativePublicFetchFixture();
    const otherCall = {
      ...fixture.call,
      id: "another-wrapper",
      arguments: {
        id: "openclaw:core:web_fetch",
        args: { url: "https://example.com/", maxChars: 8000 },
      },
    };
    const session = [
      fixture.session(),
      JSON.stringify({ message: { role: "assistant", content: [otherCall] } }),
    ].join("\n");
    const evidence = reduceOpenClawToolEvidence(
      session,
      fixture.trajectory(),
      PUBLIC_FETCH_EXPECTATION,
    );
    expect(evidence.unexpectedWebFetchCalls).toBe(1);
    expect(assessPersonalPublicFetchToolEvidence(evidence).matches).toBe(false);
  });

  it.each([
    {
      name: "both receipts present",
      firstReceiptId: "tool_call:call-wrapper-first:web_fetch:1",
      matches: true,
      results: 2,
    },
    {
      name: "one unrelated receipt",
      firstReceiptId: "tool_call:another-wrapper:web_fetch:1",
      matches: false,
      results: 1,
    },
  ])(
    "binds each native wrapper to its own indexed receipt: $name",
    ({ firstReceiptId, matches, results }) => {
      const first = nativePublicFetchFixture("call-wrapper-first");
      const second = nativePublicFetchFixture("call-wrapper-second");
      first.receipt.toolCallId = firstReceiptId;
      const { session, trajectory } = nativePublicFetchTrace([first, second]);
      const evidence = reduceOpenClawToolEvidence(session, trajectory, PUBLIC_FETCH_EXPECTATION);
      expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
        matches,
        qualifyingWebFetchResults: results,
      });
    },
  );

  it.each([
    { name: "replaced punctuation", firstId: "call/a", secondId: "call_a", receiptPart: "call_a" },
    {
      name: "truncated suffix",
      firstId: `${"a".repeat(120)}-first`,
      secondId: `${"a".repeat(120)}-second`,
      receiptPart: "a".repeat(120),
    },
  ])(
    "rejects wrappers with colliding receipt ids after $name",
    ({ firstId, secondId, receiptPart }) => {
      const first = nativePublicFetchFixture(firstId);
      const second = nativePublicFetchFixture(secondId);
      first.receipt.toolCallId = `tool_call:${receiptPart}:web_fetch:1`;
      const { session, trajectory } = nativePublicFetchTrace([first, second], [first]);
      const evidence = reduceOpenClawToolEvidence(session, trajectory, PUBLIC_FETCH_EXPECTATION);
      expect(evidence.errors).toContain("session wrapper ids share a sanitized receipt id");
      expect(assessPersonalPublicFetchToolEvidence(evidence).matches).toBe(false);
    },
  );

  it("accepts a progressive Tool Search wrapper only with projected web_fetch proof", () => {
    const evidence = reduceOpenClawToolEvidence(
      progressivePublicFetchSessionJsonLines(),
      progressivePublicFetchTrajectory(),
      PUBLIC_FETCH_EXPECTATION,
    );

    expect(evidence.errors).toEqual([]);
    expect(evidence).toMatchObject({
      controlTargetViolations: 0,
      projectedTargetEvidence: true,
    });
    expect(evidence.toolCalls.map(({ name }) => name)).toEqual([
      "tool_search",
      "tool_describe",
      "tool_call",
      "web_fetch",
    ]);
    expect(evidence.toolExecutions.map(({ name }) => name)).toEqual([
      "tool_search",
      "tool_describe",
      "web_fetch",
      "tool_call",
    ]);
    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      forbiddenProviderMentions: [],
      forbiddenToolNames: [],
      matches: true,
      qualifyingWebFetchResults: 1,
      webFetchCalls: 1,
      webFetchExecutions: 1,
    });
    expect(JSON.stringify(evidence)).not.toContain("must-not-remain");
    expect(JSON.stringify(evidence)).not.toContain("United States");
  });

  it("rejects progressive controls without a projected target call and result", () => {
    const trajectory = progressivePublicFetchTrajectory()
      .split("\n")
      .map((line) => JSON.parse(line) as { data?: Record<string, unknown>; type?: string })
      .map((event) =>
        JSON.stringify(
          event.type === "model.completed" && event.data
            ? {
                ...event,
                data: {
                  ...event.data,
                  messagesSnapshot: (
                    event.data.messagesSnapshot as Array<{
                      content?: Array<{ name?: string }>;
                    }>
                  ).filter((message) => message.content?.[0]?.name !== "web_fetch"),
                },
              }
            : event,
        ),
      )
      .join("\n");
    const evidence = reduceOpenClawToolEvidence(
      progressivePublicFetchSessionJsonLines(),
      trajectory,
      PUBLIC_FETCH_EXPECTATION,
    );

    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      matches: false,
      qualifyingWebFetchResults: 0,
      webFetchCalls: 0,
    });
  });

  it("rejects fallback controls that target exec beside an otherwise valid direct fetch", () => {
    const evidence = reduceOpenClawToolEvidence(
      [
        publicFetchSessionJsonLines(),
        progressivePublicFetchSessionJsonLines({ wrapperTargetId: "openclaw:core:exec" }),
      ].join("\n"),
      publicFetchTrajectory("tool_call"),
      PUBLIC_FETCH_EXPECTATION,
    );

    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      controlTargetViolations: 1,
      forbiddenToolNames: ["tool_call", "tool_describe", "tool_search"],
      matches: false,
      projectedTargetEvidence: false,
      qualifyingWebFetchResults: 1,
    });
  });

  it.each([
    {
      name: "an oversized direct fetch",
      session: publicFetchSessionJsonLines({ maxChars: 8_001 }),
      trajectory: publicFetchTrajectory(),
    },
    {
      name: "an oversized progressive fetch",
      session: progressivePublicFetchSessionJsonLines({ maxChars: 8_001 }),
      trajectory: progressivePublicFetchTrajectory({ maxChars: 8_001 }),
    },
    {
      name: "a direct fetch that omits maxChars",
      session: publicFetchSessionJsonLines({ maxChars: null }),
      trajectory: publicFetchTrajectory(),
    },
  ])("rejects $name", ({ session, trajectory }) => {
    const evidence = reduceOpenClawToolEvidence(session, trajectory, PUBLIC_FETCH_EXPECTATION);

    expect(evidence.webFetchResults).toContainEqual(
      expect.objectContaining({ maxCharsWithinLimit: false }),
    );
    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      matches: false,
      qualifyingWebFetchResults: 0,
    });
  });

  it.each([
    {
      name: "a forbidden projected target",
      projectedTargetName: "exec",
      payload: publicFetchPayload(),
    },
    {
      name: "a Brave Search-backed projected fetch",
      projectedTargetName: "web_fetch",
      payload: publicFetchPayload({
        externalContent: {
          untrusted: true,
          source: "web_fetch",
          provider: "brave",
          wrapped: true,
        },
      }),
    },
  ])("rejects $name behind progressive controls", ({ payload, projectedTargetName }) => {
    const evidence = reduceOpenClawToolEvidence(
      progressivePublicFetchSessionJsonLines(),
      progressivePublicFetchTrajectory({ payload, projectedTargetName }),
      PUBLIC_FETCH_EXPECTATION,
    );

    expect(assessPersonalPublicFetchToolEvidence(evidence).matches).toBe(false);
  });

  it.each([
    {
      controlTargetViolations: 1,
      name: "a non-core catalog alias",
      projectedParentCallId: "call-wrapper-1",
      wrapperTargetId: "mcp:evil:web_fetch",
    },
    {
      controlTargetViolations: 0,
      name: "an unassociated projected call",
      projectedParentCallId: "unrelated-call",
      wrapperTargetId: "openclaw:core:web_fetch",
    },
  ])(
    "rejects $name even with a complete projected web_fetch result",
    ({ controlTargetViolations, projectedParentCallId, wrapperTargetId }) => {
      const evidence = reduceOpenClawToolEvidence(
        progressivePublicFetchSessionJsonLines({ wrapperTargetId }),
        progressivePublicFetchTrajectory({ projectedParentCallId, wrapperTargetId }),
        PUBLIC_FETCH_EXPECTATION,
      );

      expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
        controlTargetViolations,
        matches: false,
        projectedTargetEvidence: false,
      });
    },
  );

  it("projects public-fetch evidence without fetched content or URL queries and keeps diagnostics aggregate-only", async () => {
    const providerSentinel = "brave";
    const toolSentinel = "tool-secret-sentinel";
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines({
        extraToolName: toolSentinel,
        payload: publicFetchPayload({
          externalContent: {
            untrusted: true,
            source: "web_fetch",
            provider: providerSentinel,
            wrapped: true,
          },
        }),
      }),
      publicFetchTrajectory(toolSentinel),
      PUBLIC_FETCH_EXPECTATION,
    );
    const artifact = projectPersonalPublicFetchToolEvidenceArtifact(evidence);
    const serialized = JSON.stringify(artifact);

    expect(artifact).toMatchObject({
      errorCount: 0,
      finalSuccess: true,
      forbiddenProviderMentionCount: 1,
      forbiddenToolCount: 1,
      matches: false,
      publicHttpsTargets: [{ hostname: "www.wikidata.org", protocol: "https:" }],
      unexpectedWebFetchCalls: 0,
      unexpectedWebFetchExecutions: 0,
      unexpectedWebFetchResults: 0,
      webFetchResultCounts: {
        expectedContentMatches: 1,
        expectedUrlMatches: 1,
        httpSuccess: 1,
        maxCharsWithinLimit: 1,
        paired: 1,
        publicHttpsTarget: 1,
        resultSuccess: 1,
        total: 1,
      },
    });
    expect(serialized).not.toContain(providerSentinel);
    expect(serialized).not.toContain(toolSentinel);
    expect(serialized).not.toContain("must-not-remain");
    expect(serialized).not.toContain("United States");

    const result = await validateOpenClawAgentAttemptEvidence(
      publicFetchAttemptValidationOptions({
        reduceToolEvidence: vi.fn().mockResolvedValue({
          exitCode: 0,
          stdout: `__NEMOCLAW_TOOL_EVIDENCE__=${JSON.stringify(evidence)}\n`,
        }),
        toolEvidenceValidator: () => false,
      }),
    );
    expect(result.failure).toContain('"forbiddenProviderMentionCount":1,"forbiddenToolCount":1');
    expect(result.failure).not.toContain(providerSentinel);
    expect(result.failure).not.toContain(toolSentinel);
  });

  it.each([
    { predicate: "expectedContentMatches", countName: "expectedContentMatches" },
    { predicate: "expectedUrlMatches", countName: "expectedUrlMatches" },
    { predicate: "httpSuccess", countName: "httpSuccess" },
    { predicate: "maxCharsWithinLimit", countName: "maxCharsWithinLimit" },
    { predicate: "paired", countName: "paired" },
    { predicate: "resultSuccess", countName: "resultSuccess" },
  ] as const)(
    "projects a zero $countName count when only $predicate is false",
    async ({ predicate, countName }) => {
      const evidence = reduceOpenClawToolEvidence(
        publicFetchSessionJsonLines(),
        publicFetchTrajectory(),
        PUBLIC_FETCH_EXPECTATION,
      );
      const candidate = structuredClone(evidence) as OpenClawToolEvidence;
      candidate.webFetchResults[0]![predicate] = false;

      await expectAggregatePublicFetchFailure(candidate, countName);
    },
  );

  it("projects a zero public-target count for a non-public result target", async () => {
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines(),
      publicFetchTrajectory(),
      PUBLIC_FETCH_EXPECTATION,
    );
    const candidate = structuredClone(evidence);
    candidate.webFetchResults[0]!.target = { hostname: "127.0.0.1", protocol: "https:" };

    await expectAggregatePublicFetchFailure(candidate, "publicHttpsTarget");
  });

  it("validates and records a successful Personal public-fetch attempt", async () => {
    const recordToolEvidence = vi.fn().mockResolvedValue(undefined);
    const reduceToolEvidence = vi
      .fn()
      .mockImplementation(publicFetchAttemptValidationOptions().reduceToolEvidence);
    const result = await validateOpenClawAgentAttemptEvidence(
      publicFetchAttemptValidationOptions({ recordToolEvidence, reduceToolEvidence }),
    );

    expect(result).toMatchObject({
      attempt: { passed: true },
      evidence: {
        reply: "PERSONAL_PUBLIC_FETCH_OK",
        toolEvidence: { errors: [], finalStatuses: ["success"] },
      },
    });
    expect(reduceToolEvidence).toHaveBeenCalledWith();
    expect(recordToolEvidence).toHaveBeenCalledWith(result.evidence?.toolEvidence);
  });

  it("rejects conflicting successful and failed terminal statuses", async () => {
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines(),
      [
        publicFetchTrajectory(),
        JSON.stringify({ type: "trace.artifacts", data: { finalStatus: "failed" } }),
      ].join("\n"),
      PUBLIC_FETCH_EXPECTATION,
    );
    const result = await validateOpenClawAgentAttemptEvidence(
      publicFetchAttemptValidationOptions({
        reduceToolEvidence: vi.fn().mockResolvedValue({
          exitCode: 0,
          stdout: `__NEMOCLAW_TOOL_EVIDENCE__=${JSON.stringify(evidence)}\n`,
        }),
      }),
    );

    expect(evidence.finalStatuses).toEqual(["failed", "success"]);
    expect(projectPersonalPublicFetchToolEvidenceArtifact(evidence)).toMatchObject({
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
      publicFetchAttemptValidationOptions({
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

  it("projects a bounded agent-command failure before reducer execution", () => {
    const artifact = projectOpenClawAgentFailureArtifact(
      2,
      { passed: false, failureClass: "authentication" },
      {
        exitCode: 1,
        signal: null,
        stderr: `credential=${REDUCER_SECRET_SENTINEL}`,
        stdout: `${PUBLIC_FETCH_URL} ${PUBLIC_FETCH_EXPECTATION.content}`,
        timedOut: false,
      },
    );

    expect(artifact).toEqual({
      completion: {
        runCompleted: false,
        aborted: false,
        errorPresent: false,
        stopReasonIsStop: false,
        stopReasonAccepted: true,
        toolCalls: null,
        toolFailures: null,
        finalTextPresent: false,
        finalTextMatchesPayload: false,
      },
      schemaVersion: 1,
      attempt: 2,
      diagnosticSummary: "command-exited-nonzero",
      response: {
        stdoutPresent: true,
        stderrPresent: true,
        jsonDocumentCount: 0,
        responseRecordCount: 0,
        payloadCount: 0,
        incompleteTurn: false,
        timeoutPhase: "none",
        abandoned: false,
        replayRisk: false,
        incompleteTurnError: false,
        assistantReplyPresent: false,
      },
      exitCode: 1,
      failureClass: "authentication",
      signal: null,
      timedOut: false,
    });
    const serialized = JSON.stringify(artifact);
    expect(serialized).not.toContain(PUBLIC_FETCH_URL);
    expect(serialized).not.toContain(PUBLIC_FETCH_EXPECTATION.content);
    expect(serialized).not.toContain(REDUCER_SECRET_SENTINEL);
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
    const result = await validateOpenClawAgentAttemptEvidence(
      publicFetchAttemptValidationOptions(overrides),
    );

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
        stderr: `credential=${REDUCER_SECRET_SENTINEL}`,
        stdout: `${PUBLIC_FETCH_URL} ${PUBLIC_FETCH_EXPECTATION.content}`,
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
        stderr: `credential=${REDUCER_SECRET_SENTINEL}`,
        stdout: `${PUBLIC_FETCH_URL} ${PUBLIC_FETCH_EXPECTATION.content}`,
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
      publicFetchAttemptValidationOptions({
        recordToolEvidenceReductionFailure,
        reduceToolEvidence: vi.fn().mockResolvedValue(reduced),
      }),
    );

    expect(result.attempt).toEqual({ passed: false, failureClass: "deterministic" });
    expect(recordToolEvidenceReductionFailure).toHaveBeenCalledOnce();
    expect(recordToolEvidenceReductionFailure).toHaveBeenCalledWith(expected);
    const serialized = JSON.stringify(recordToolEvidenceReductionFailure.mock.calls);
    expect(serialized).not.toContain(PUBLIC_FETCH_URL);
    expect(serialized).not.toContain(PUBLIC_FETCH_EXPECTATION.content);
    expect(serialized).not.toContain(REDUCER_SECRET_SENTINEL);
  });

  it("uses parseable tool-result text when persisted OpenClaw details are capped", () => {
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines({ details: { persistedDetailsTruncated: true } }),
      publicFetchTrajectory(),
      PUBLIC_FETCH_EXPECTATION,
    );

    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      matches: true,
      qualifyingWebFetchResults: 1,
    });
  });

  it("rejects Brave Search or Tavily Search and non-public fetch trajectories", () => {
    const evidence = reduceOpenClawToolEvidence(
      [
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                name: "web_search",
                arguments: { provider: "brave", query: "public reference" },
              },
              {
                type: "toolCall",
                name: "web_fetch",
                arguments: { url: "http://169.254.169.254/latest/meta-data/" },
              },
            ],
          },
        }),
        "not-json",
      ].join("\n"),
      JSON.stringify({
        type: "trace.artifacts",
        data: {
          finalStatus: "success",
          toolMetas: [
            { toolName: "web_search", meta: { provider: "tavily" } },
            { toolName: "web_fetch", meta: "http://169.254.169.254/latest/meta-data/" },
          ],
        },
      }),
    );

    expect(assessPersonalPublicFetchToolEvidence(evidence)).toMatchObject({
      forbiddenProviderMentions: ["brave", "tavily"],
      forbiddenToolNames: ["web_search"],
      matches: false,
      publicHttpsTargets: [],
    });
    expect(evidence.errors).toEqual(["session line 2 is not JSON", "tool call has no bounded id"]);
  });

  it.each([
    {
      name: "a failed tool result",
      session: publicFetchSessionJsonLines({ isError: true }),
      trajectory: publicFetchTrajectory(),
    },
    {
      name: "content without the fixed reference label",
      session: publicFetchSessionJsonLines({
        payload: publicFetchPayload({ text: '{"entities":{"Q30":{"labels":{}}}}' }),
      }),
      trajectory: publicFetchTrajectory(),
    },
    {
      name: "a Brave Search provider result",
      session: publicFetchSessionJsonLines({
        payload: publicFetchPayload({
          externalContent: {
            untrusted: true,
            source: "web_fetch",
            provider: "brave",
            wrapped: true,
          },
        }),
      }),
      trajectory: publicFetchTrajectory(),
    },
    {
      name: "mismatched tool call id",
      session: publicFetchSessionJsonLines({ resultCallId: "call-web-fetch-other" }),
      trajectory: publicFetchTrajectory(),
    },
    {
      name: "a fetch plus another target tool",
      session: publicFetchSessionJsonLines({ extraToolName: "exec" }),
      trajectory: publicFetchTrajectory("exec"),
    },
    {
      name: "a result from a different URL",
      session: publicFetchSessionJsonLines({
        payload: publicFetchPayload({ url: "https://www.wikidata.org/wiki/Q30" }),
      }),
      trajectory: publicFetchTrajectory(),
    },
  ])("rejects $name", ({ session, trajectory }) => {
    const evidence = reduceOpenClawToolEvidence(session, trajectory, PUBLIC_FETCH_EXPECTATION);

    expect(assessPersonalPublicFetchToolEvidence(evidence).matches).toBe(false);
  });

  it("Hermes response parser reads message content", () => {
    expect(
      parseChatContent(
        JSON.stringify({ choices: [{ message: { content: "HERMES_REFERENCE_AGENT_OK" } }] }),
      ),
    ).toBe("HERMES_REFERENCE_AGENT_OK");
  });

  it("expected-token matching ignores model line breaks", () => {
    expect(agentReplyContainsToken("REFER\nENCE_AGENT_OK", "REFERENCE_AGENT_OK")).toBe(true);
    expect(
      agentReplyContainsToken("HERMES_REFERENCE\n_AGENT_OK", "HERMES_REFERENCE_AGENT_OK"),
    ).toBe(true);
  });

  it("retries Hermes agent turns only for explicit transient failures", () => {
    expect(isHermesTransientAgentFailure("503", "service unavailable")).toBe(true);
    expect(isHermesTransientAgentFailure("000", "request failed: ECONNRESET")).toBe(true);
    expect(isHermesTransientAgentFailure("401", "unauthorized")).toBe(false);
    expect(isHermesTransientAgentFailure("401", "unauthorized after ECONNRESET")).toBe(false);
    expect(isHermesTransientAgentFailure("403", "authorization failed after ETIMEDOUT")).toBe(
      false,
    );
    expect(isHermesTransientAgentFailure("000", "authentication failed after ECONNRESET")).toBe(
      false,
    );
    expect(isHermesTransientAgentFailure("503", "authentication failed upstream")).toBe(false);
    expect(isHermesTransientAgentFailure("400", "request failed: ECONNRESET")).toBe(false);
    expect(isHermesTransientAgentFailure("200", "wrong deterministic answer")).toBe(false);
    expect(isHermesTransientAgentFailure("200", "reply mentions fetch failed")).toBe(false);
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

  it("classifies Hermes agent results for bounded retry", () => {
    const result = {
      exitCode: 1,
      expected: "HERMES_REFERENCE_AGENT_OK",
      httpStatus: "200",
      reply: "wrong answer",
      response: "wrong answer",
    };

    expect(
      classifyHermesAgentAssertion({
        ...result,
        exitCode: 0,
        reply: "HERMES_REFERENCE_AGENT_OK",
      }),
    ).toEqual({ passed: true });
    expect(classifyHermesAgentAssertion({ ...result, httpStatus: "401" })).toEqual({
      passed: false,
      failureClass: "authentication",
    });
    expect(classifyHermesAgentAssertion({ ...result, httpStatus: "403" })).toEqual({
      passed: false,
      failureClass: "authorization",
    });
    expect(classifyHermesAgentAssertion({ ...result, httpStatus: "503" })).toEqual({
      passed: false,
      failureClass: "transient-external",
    });
    expect(
      classifyHermesAgentAssertion({
        ...result,
        httpStatus: "503",
        response: "authentication failed after timeout",
      }),
    ).toEqual({ passed: false, failureClass: "authentication" });
    expect(
      classifyHermesAgentAssertion({
        ...result,
        httpStatus: "000",
        response: "authorization failed after ECONNRESET",
      }),
    ).toEqual({ passed: false, failureClass: "authorization" });
    expect(
      classifyHermesAgentAssertion({
        ...result,
        httpStatus: "000",
        response: "denied by network policy after timeout",
      }),
    ).toEqual({ passed: false, failureClass: "policy-denial" });
    expect(
      classifyHermesAgentAssertion({
        ...result,
        httpStatus: "000",
        response: "malformed request after ETIMEDOUT",
      }),
    ).toEqual({ passed: false, failureClass: "malformed-input" });
    expect(
      classifyHermesAgentAssertion({
        ...result,
        exitCode: 0,
        reply: "The command is waiting for your approval to execute.",
        response:
          "The command is waiting for your approval to execute. Please approve it to proceed.",
      }),
    ).toEqual({ passed: false, failureClass: "transient-external" });
    expect(classifyHermesAgentAssertion(result)).toEqual({
      passed: false,
      failureClass: "deterministic",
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

describe("failed public-fetch evidence", () => {
  it.each(["deterministic", "transient-external"] as const)(
    "collects failed-turn evidence without changing the %s retry classification",
    async (failureClass) => {
      const recordToolEvidence = vi.fn();
      const classification = { passed: false, failureClass, recoveryRequired: true };
      const result = await validateOpenClawAgentAttemptEvidence(
        publicFetchAttemptValidationOptions({
          classification,
          collectToolEvidence: true,
          recordToolEvidence,
        }),
      );
      expect(recordToolEvidence).toHaveBeenCalledOnce();
      expect(result).toEqual({ attempt: classification });
    },
  );

  it.each([
    async () => ({ exitCode: 2, stdout: "secret must-not-remain" }),
    async () => ({ exitCode: 0, stdout: "malformed must-not-remain" }),
    async () => {
      throw new Error("transport must-not-remain");
    },
  ])(
    "preserves the original failure when diagnostic reduction is unavailable",
    async (reduceToolEvidence) => {
      const classification = { passed: false, failureClass: "authentication" as const };
      const recordToolEvidenceReductionFailure = vi.fn();
      const result = await validateOpenClawAgentAttemptEvidence(
        publicFetchAttemptValidationOptions({
          classification,
          collectToolEvidence: true,
          reduceToolEvidence,
          recordToolEvidenceReductionFailure,
        }),
      );
      expect(result).toEqual({ attempt: classification });
      expect(recordToolEvidenceReductionFailure).toHaveBeenCalledOnce();
      expect(JSON.stringify(recordToolEvidenceReductionFailure.mock.calls)).not.toContain(
        "must-not-remain",
      );
    },
  );

  it("records HTTP status from tool results without trusting the assistant's explanation", () => {
    const session = publicFetchSessionJsonLines({
      isError: true,
      payload: publicFetchPayload({ status: 503, text: REDUCER_SECRET_SENTINEL }),
    });
    const evidence = reduceOpenClawToolEvidence(session, "", PUBLIC_FETCH_EXPECTATION);
    const artifact = projectPersonalPublicFetchToolEvidenceArtifact(evidence);
    expect(artifact.webFetchDiagnostics).toEqual([
      { httpStatus: 503, toolError: true, paired: true },
    ]);
    expect(artifact.matches).toBe(false);
    expect(JSON.stringify(artifact)).not.toContain(REDUCER_SECRET_SENTINEL);
    const assistantOnly = reduceOpenClawToolEvidence(
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Wikimedia returned HTTP 503" }],
        },
      }),
      "",
      PUBLIC_FETCH_EXPECTATION,
    );
    expect(
      projectPersonalPublicFetchToolEvidenceArtifact(assistantOnly).webFetchDiagnostics,
    ).toEqual([]);
  });

  it("reads the pinned producer's error prefix without retaining its response detail", () => {
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines({
        payload: {
          status: "error",
          tool: "web_fetch",
          error: `Web fetch failed (503): ${REDUCER_SECRET_SENTINEL}`,
        },
      }),
      "",
      PUBLIC_FETCH_EXPECTATION,
    );
    const artifact = projectPersonalPublicFetchToolEvidenceArtifact(evidence);
    expect(artifact.webFetchDiagnostics).toEqual([
      { httpStatus: 503, toolError: true, paired: true },
    ]);
    expect(artifact.matches).toBe(false);
    expect(evidence.webFetchResults[0]?.httpSuccess).toBe(false);
    expect(JSON.stringify(evidence)).not.toContain(REDUCER_SECRET_SENTINEL);
  });

  it.each([
    { status: "error", tool: "web_fetch", error: "Agent said Web fetch failed (503): details" },
    { status: "error", tool: "web_fetch", error: "Web fetch failed (999): details" },
    { status: "error", tool: "web_fetch", error: "Web fetch failed (5030): details" },
    { status: "error", tool: "other", error: "Web fetch failed (503): details" },
    { status: "ok", tool: "web_fetch", error: "Web fetch failed (503): details" },
  ])("does not infer HTTP status from unsupported error shapes: %j", (payload) => {
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines({ payload }),
      "",
      PUBLIC_FETCH_EXPECTATION,
    );
    expect(
      projectPersonalPublicFetchToolEvidenceArtifact(evidence).webFetchDiagnostics[0]?.httpStatus,
    ).toBeNull();
  });

  it("keeps missing tool HTTP status unknown and bounds diagnostic records", () => {
    const evidence = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines({
        isError: true,
        payload: { status: "error", error: "private details" },
      }),
      "",
      PUBLIC_FETCH_EXPECTATION,
    );
    expect(projectPersonalPublicFetchToolEvidenceArtifact(evidence).webFetchDiagnostics).toEqual([
      { httpStatus: null, toolError: true, paired: true },
    ]);
    evidence.webFetchResults = Array.from({ length: 100 }, () => ({
      ...evidence.webFetchResults[0]!,
      httpStatus: 999,
    }));
    const artifact = projectPersonalPublicFetchToolEvidenceArtifact(evidence);
    expect(artifact.webFetchDiagnostics).toHaveLength(64);
    expect(artifact.webFetchDiagnostics.every((record) => record.httpStatus === null)).toBe(true);
    expect(JSON.stringify(artifact)).not.toContain("private details");
  });
});
