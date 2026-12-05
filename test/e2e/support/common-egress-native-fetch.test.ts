// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  assessPersonalPublicFetchToolEvidence,
  buildOpenClawToolEvidenceReducerScript,
  parseOpenClawToolEvidence,
  projectPersonalPublicFetchToolEvidenceArtifact,
  reduceOpenClawToolEvidence,
  type OpenClawToolEvidence,
} from "../live/common-egress-agent-helpers.ts";

const PUBLIC_FETCH_URL =
  "https://www.wikidata.org/w/api.php?action=wbgetentities&ids=Q30&props=labels&languages=en&format=json&test=must-not-remain";
const PUBLIC_FETCH_EXPECTATION = { content: "United States", url: PUBLIC_FETCH_URL };
const REDUCER_SECRET_SENTINEL = "nvidia-api-key-must-not-remain";

function publicFetchPayload(): Record<string, unknown> {
  return {
    url: PUBLIC_FETCH_URL,
    finalUrl: PUBLIC_FETCH_URL,
    status: 200,
    text: '{"entities":{"Q30":{"labels":{"en":{"value":"United States"}}}}}',
  };
}

function nativePublicFetchFixture() {
  const call = {
    type: "toolCall",
    id: "call-wrapper-1",
    name: "tool_call",
    arguments: { id: "openclaw:core:web_fetch", args: { url: PUBLIC_FETCH_URL, maxChars: 8000 } },
  };
  const result = {
    role: "toolResult",
    toolCallId: call.id,
    toolName: "tool_call",
    isError: false,
    content: [{ type: "text", text: REDUCER_SECRET_SENTINEL }],
    details: {
      tool: {
        id: "openclaw:core:web_fetch",
        source: "openclaw",
        sourceName: "core",
        name: "web_fetch",
      },
      result: { isError: false, details: publicFetchPayload(), content: [] },
    },
  };
  const receipt = {
    toolName: "web_fetch",
    toolCallId: `tool_call:${call.id}:web_fetch:1`,
    meta: PUBLIC_FETCH_URL,
    isError: false,
  };
  const fixture = {
    call,
    result,
    receipt,
    session: () => JSON.stringify({ message: { role: "assistant", content: [call] } }),
    trajectory: () =>
      [
        {
          type: "model.completed",
          data: {
            messagesSnapshot: [
              {
                role: "assistant",
                content: [
                  {
                    ...call,
                    arguments: { truncated: true, reason: "trajectory-depth-limit", limitDepth: 6 },
                  },
                ],
              },
              result,
            ],
          },
        },
        {
          type: "trace.artifacts",
          data: {
            finalStatus: "success",
            toolMetas: [receipt, { toolName: "tool_call", toolCallId: call.id, isError: false }],
          },
        },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n"),
    evidence: (): OpenClawToolEvidence =>
      reduceOpenClawToolEvidence(fixture.session(), fixture.trajectory(), PUBLIC_FETCH_EXPECTATION),
  };
  return fixture;
}

describe("native OpenClaw public-fetch evidence", () => {
  it("binds native tool_call structured results to original arguments and an execution receipt", () => {
    const evidence = nativePublicFetchFixture().evidence();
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
    expect(assessPersonalPublicFetchToolEvidence(fixture.evidence()).matches).toBe(false);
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

  it("executes the generated reducer against native OpenClaw SQLite artifacts", () => {
    const native = nativePublicFetchFixture();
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
      const session = native.session();
      session
        .split("\n")
        .forEach((event, index) => insertTranscript.run("session-under-test", index, event));
      insertTranscript.run("unrelated-session", 0, JSON.stringify({ ignored: true }));
      const insertTrajectory = database.prepare(
        "INSERT INTO trajectory_runtime_events (session_id, seq, event_json) VALUES (?, ?, ?)",
      );
      const trajectory = native.trajectory();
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
      expect(parseOpenClawToolEvidence(result.stdout)).toMatchObject({
        errors: [],
        finalStatuses: ["success"],
        toolCalls: expect.arrayContaining([
          expect.objectContaining({
            name: "web_fetch",
            target: { hostname: "www.wikidata.org", protocol: "https:" },
          }),
        ]),
        toolExecutions: expect.arrayContaining([
          expect.objectContaining({
            name: "web_fetch",
            target: { hostname: "www.wikidata.org", protocol: "https:" },
          }),
        ]),
        toolResults: expect.arrayContaining([
          expect.objectContaining({
            name: "web_fetch",
            target: { hostname: "www.wikidata.org", protocol: "https:" },
          }),
        ]),
        webFetchResults: [
          expect.objectContaining({
            expectedContentMatches: true,
            expectedUrlMatches: true,
            paired: true,
            resultSuccess: true,
          }),
        ],
      });
      expect(result.stdout).not.toContain("must-not-remain");
      expect(result.stdout).not.toContain("United States");
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
});
