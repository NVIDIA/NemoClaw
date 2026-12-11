// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ArtifactSink } from "../fixtures/artifacts.ts";
import type { HostCliClient } from "../fixtures/clients/host.ts";
import type { SandboxClient } from "../fixtures/clients/sandbox.ts";
import {
  OPENCLAW_TOOL_EVIDENCE_MARKER,
  hasUnavailableSearchToolEvidence,
  projectUnavailableSearchToolEvidenceArtifact,
  reduceOpenClawToolEvidence,
  projectUnavailableSearchReplyArtifact,
  projectOpenClawAgentFailureArtifact,
  projectPersonalPublicFetchToolEvidenceArtifact,
} from "../live/common-egress-agent-helpers.ts";
import {
  capturePublicFetchFailureProbe,
  runOpenClawAgentAssertion,
} from "../live/openclaw-agent-assertion.ts";

import { projectOpenClawAgentCompletion } from "../../../src/lib/openclaw/agent-json-provenance.ts";

const PUBLIC_FETCH_EXPECTATION = {
  url: "https://www.wikidata.org/w/api.php",
  content: "United States",
};
function publicFetchPayload(overrides = {}) {
  return {
    status: 200,
    url: PUBLIC_FETCH_EXPECTATION.url,
    finalUrl: PUBLIC_FETCH_EXPECTATION.url,
    text: "United States",
    ...overrides,
  };
}
function publicFetchSessionJsonLines(options: { isError?: boolean; payload?: object } = {}) {
  return [
    {
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call1",
            name: "web_fetch",
            arguments: { url: PUBLIC_FETCH_EXPECTATION.url, maxChars: 8000 },
          },
        ],
      },
    },
    {
      message: {
        role: "toolResult",
        toolCallId: "call1",
        toolName: "web_fetch",
        isError: options.isError,
        content: [{ type: "text", text: JSON.stringify(options.payload ?? publicFetchPayload()) }],
      },
    },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n");
}
const SECRET_SENTINEL = "nvidia-api-key-must-not-remain";

describe("OpenClaw agent assertion", () => {
  it.each([1, null])(
    "refuses public fetch before SSH when client setup exits %s",
    async (exitCode) => {
      const sandbox = {
        exec: vi
          .fn()
          .mockResolvedValue({ exitCode, stderr: SECRET_SENTINEL, stdout: SECRET_SENTINEL }),
        openshell: vi.fn(),
      };
      const host = { command: vi.fn() };
      await expect(
        runOpenClawAgentAssertion(
          host as unknown as HostCliClient,
          sandbox as unknown as SandboxClient,
          {} as ArtifactSink,
          {
            apiKey: SECRET_SENTINEL,
            expected: "REFERENCE_AGENT_OK",
            label: "c2",
            prompt: "fetch",
            sandboxName: "test-sandbox",
            publicFetchExpectation: PUBLIC_FETCH_EXPECTATION,
          },
        ),
      ).rejects.toThrow("OpenClaw public-fetch client setup for test-sandbox");
      expect(sandbox.exec).toHaveBeenCalledWith(
        "test-sandbox",
        [
          "openclaw",
          "config",
          "set",
          "tools.web.fetch.userAgent",
          "NemoClawE2E/1.0 (+https://github.com/NVIDIA/NemoClaw)",
        ],
        expect.objectContaining({ persistArtifacts: false, timeoutMs: 30_000 }),
      );
      expect(sandbox.openshell).not.toHaveBeenCalled();
      expect(host.command).not.toHaveBeenCalled();
    },
  );

  it.each([
    { collectToolEvidenceOnFailure: false, expectedReducedArtifacts: [] },
    {
      collectToolEvidenceOnFailure: true,
      expectedReducedArtifacts: [
        { toolCallCount: 1, toolResultCount: 1, execCalls: 0, execResults: 0 },
      ],
    },
  ])(
    "keeps failed-turn evidence and SSH cleanup safe with tool collection $collectToolEvidenceOnFailure",
    async ({ collectToolEvidenceOnFailure, expectedReducedArtifacts }) => {
      const fixtureRoot = mkdtempSync(join(tmpdir(), "nemoclaw-openclaw-assertion-"));
      const artifactRoot = join(fixtureRoot, "artifacts");
      const temporaryRoot = join(fixtureRoot, "tmp");
      mkdirSync(temporaryRoot);
      vi.stubEnv("TMPDIR", temporaryRoot);
      const sshConfigSentinel = `ProxyCommand connect -H bearer=${SECRET_SENTINEL}`;
      const shellResult = {
        artifacts: { result: "", stderr: "", stdout: "" },
        command: [],
        durationMs: 1,
        exitCode: 0,
        signal: null,
        stderr: "",
        stdout: sshConfigSentinel,
        timedOut: false,
      };
      const sandbox = {
        exec: vi.fn().mockResolvedValue({
          ...shellResult,
          stdout:
            "__NEMOCLAW_TOOL_EVIDENCE__=" +
            JSON.stringify(reduceOpenClawToolEvidence(publicFetchSessionJsonLines(), "")),
        }),
        openshell: vi.fn().mockResolvedValue(shellResult),
      } as unknown as SandboxClient;
      const host = {
        command: vi.fn().mockImplementation(async (_command: string, args: string[]) => {
          const configPath = args[1];
          expect(readFileSync(configPath!, "utf8")).toBe(sshConfigSentinel);
          expect(statSync(configPath!).mode & 0o777).toBe(0o600);
          return {
            ...shellResult,
            exitCode: 1,
            stderr: `credential=${SECRET_SENTINEL}`,
            stdout: "wrong reply",
          };
        }),
      } as unknown as HostCliClient;

      try {
        await expect(
          runOpenClawAgentAssertion(host, sandbox, new ArtifactSink(artifactRoot), {
            apiKey: SECRET_SENTINEL,
            collectToolEvidenceOnFailure,
            expected: "PERSONAL_PUBLIC_FETCH_OK",
            label: "personal-public-fetch",
            persistCommandArtifacts: false,
            prompt: "fetch the fixed public reference",
            redactOutputInFailure: true,
            sandboxName: "personal-sandbox",
          }),
        ).rejects.toThrow(/agent output omitted; exit=1/u);

        expect(sandbox.openshell).toHaveBeenCalledWith(
          ["sandbox", "ssh-config", "personal-sandbox"],
          expect.objectContaining({ persistArtifacts: false }),
        );
        expect(readdirSync(temporaryRoot)).toEqual([]);
        expect(existsSync(join(artifactRoot, "ssh"))).toBe(false);
        const persistedActions = readdirSync(join(artifactRoot, "actions"))
          .map((name) => readFileSync(join(artifactRoot, "actions", name), "utf8"))
          .join("\n");
        expect(persistedActions).not.toContain(SECRET_SENTINEL);
        expect(sandbox.exec).toHaveBeenCalledTimes(expectedReducedArtifacts.length);
        const reducedArtifacts = readdirSync(join(artifactRoot, "actions"))
          .filter((name) => name.endsWith("-reduced.json"))
          .map((name) => JSON.parse(readFileSync(join(artifactRoot, "actions", name), "utf8")));
        expect(reducedArtifacts).toHaveLength(expectedReducedArtifacts.length);
        expect(reducedArtifacts).toMatchObject(expectedReducedArtifacts);
        expect(persistedActions).not.toContain(PUBLIC_FETCH_EXPECTATION.url);
      } finally {
        vi.unstubAllEnvs();
        rmSync(fixtureRoot, { force: true, recursive: true });
      }
    },
  );

  it("collects failed-turn records and a separate HTTP probe before preserving the reply failure", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "nemoclaw-fetch-diagnostic-"));
    const result = {
      artifacts: { result: "", stderr: "", stdout: "" },
      command: [],
      durationMs: 1,
      exitCode: 0,
      signal: null,
      stderr: "",
      stdout: "",
      timedOut: false,
    };
    const reduced = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines({
        isError: true,
        payload: {
          status: "error",
          tool: "web_fetch",
          error: `Web fetch failed (503): ${SECRET_SENTINEL}`,
        },
      }),
      "",
      PUBLIC_FETCH_EXPECTATION,
    );
    const exec = vi.fn().mockImplementation(async (_sandbox, args) => ({
      ...result,
      stdout: args[0] === "node" ? "__NEMOCLAW_TOOL_EVIDENCE__=" + JSON.stringify(reduced) : "503",
    }));
    const sandbox = {
      exec,
      openshell: vi.fn().mockResolvedValue({ ...result, stdout: "Host openshell-test-sandbox" }),
    } as unknown as SandboxClient;
    const command = vi.fn().mockResolvedValue({ ...result, stdout: "wrong reply" });
    try {
      await expect(
        runOpenClawAgentAssertion(
          { command } as unknown as HostCliClient,
          sandbox,
          new ArtifactSink(fixtureRoot),
          {
            apiKey: SECRET_SENTINEL,
            expected: "REFERENCE_AGENT_OK",
            label: "c2",
            prompt: "fetch",
            sandboxName: "test-sandbox",
            publicFetchExpectation: PUBLIC_FETCH_EXPECTATION,
            persistCommandArtifacts: false,
            redactOutputInFailure: true,
          },
        ),
      ).rejects.toThrow("expected REFERENCE_AGENT_OK");
      expect(command).toHaveBeenCalledOnce();
      expect(exec).toHaveBeenCalledTimes(3);
      expect(
        JSON.parse(readFileSync(join(fixtureRoot, "actions/c2-attempt-1-reduced.json"), "utf8")),
      ).toMatchObject({
        webFetchDiagnostics: [{ httpStatus: 503, toolError: true, paired: true }],
      });
      expect(
        JSON.parse(readFileSync(join(fixtureRoot, "actions/c2-separate-http-probe.json"), "utf8")),
      ).toMatchObject({ httpStatus: 503, source: "separate-sandbox-curl-request" });
      const files = readdirSync(join(fixtureRoot, "actions"))
        .map((file) => readFileSync(join(fixtureRoot, "actions", file), "utf8"))
        .join("\n");
      expect(files).not.toContain(SECRET_SENTINEL);
      expect(files).not.toContain("wrong reply");
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ["agent-failure", 0, "valid"],
    ["reduced", 0, "valid"],
    ["reducer-failure", 1, ""],
    ["reducer-failure", 0, "invalid"],
  ])(
    "preserves recovery when %s persistence fails (exit %s, output %s)",
    async (suffix, exitCode, output) => {
      const result = {
        artifacts: { result: "", stderr: "", stdout: "" },
        command: [],
        durationMs: 1,
        exitCode: 0,
        signal: null,
        stderr: "",
        stdout: "",
        timedOut: false,
      };
      const reduced = reduceOpenClawToolEvidence(
        publicFetchSessionJsonLines(),
        "",
        PUBLIC_FETCH_EXPECTATION,
      );
      const writeJson = vi
        .fn()
        .mockImplementation((path: string) =>
          path.endsWith(`-${suffix}.json`)
            ? Promise.reject(new Error(SECRET_SENTINEL))
            : Promise.resolve(),
        );
      const sandbox = {
        openshell: vi.fn().mockResolvedValue({ ...result, stdout: "Host openshell-test-sandbox" }),
        exec: vi
          .fn()
          .mockResolvedValue({
            ...result,
            exitCode,
            stdout:
              output === "valid" ? "__NEMOCLAW_TOOL_EVIDENCE__=" + JSON.stringify(reduced) : output,
          })
          .mockResolvedValueOnce(result),
      } as unknown as SandboxClient;
      const command = vi
        .fn()
        .mockResolvedValueOnce({ ...result, exitCode: 1, stderr: "scope upgrade pending approval" })
        .mockResolvedValueOnce(result)
        .mockResolvedValueOnce({
          ...result,
          stdout: JSON.stringify({
            status: "ok",
            result: { payloads: [{ text: "REFERENCE_AGENT_OK" }], meta: {} },
          }),
        });
      vi.useFakeTimers();
      try {
        const assertion = runOpenClawAgentAssertion(
          { command } as unknown as HostCliClient,
          sandbox,
          { writeJson } as unknown as ArtifactSink,
          {
            apiKey: SECRET_SENTINEL,
            expected: "REFERENCE_AGENT_OK",
            label: "c2",
            prompt: "fetch",
            sandboxName: "test-sandbox",
            publicFetchExpectation: PUBLIC_FETCH_EXPECTATION,
            persistCommandArtifacts: false,
            redactOutputInFailure: true,
          },
        );
        await Promise.all([
          expect(assertion).resolves.toEqual({ reply: "REFERENCE_AGENT_OK" }),
          vi.runAllTimersAsync(),
        ]);
        expect(command).toHaveBeenCalledTimes(3);
        expect(command.mock.calls[1]?.[1]).toEqual(
          expect.arrayContaining(["test-sandbox", "recover"]),
        );
        expect(writeJson).toHaveBeenCalledWith(
          `actions/c2-attempt-1-${suffix}.json`,
          expect.any(Object),
        );
        expect(writeJson).toHaveBeenCalledWith(
          "actions/c2-agent-retry-evidence.json",
          expect.objectContaining({
            outcome: "passed-after-retry",
            attempts: [
              {
                attempt: 1,
                outcome: "failed",
                failureClass: "transient-external",
                reconciled: true,
                retryScheduled: true,
              },
              { attempt: 2, outcome: "passed", retryScheduled: false },
            ],
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("rejects success when required tool evidence cannot be persisted", async () => {
    const result = {
      artifacts: { result: "", stderr: "", stdout: "" },
      command: [],
      durationMs: 1,
      exitCode: 0,
      signal: null,
      stderr: "",
      stdout: "",
      timedOut: false,
    };
    const reduced = reduceOpenClawToolEvidence(
      publicFetchSessionJsonLines(),
      "",
      PUBLIC_FETCH_EXPECTATION,
    );
    const writeJson = vi
      .fn()
      .mockImplementation((path: string) =>
        path.endsWith("-reduced.json")
          ? Promise.reject(new Error(SECRET_SENTINEL))
          : Promise.resolve(),
      );
    const sandbox = {
      openshell: vi.fn().mockResolvedValue({ ...result, stdout: "Host openshell-test-sandbox" }),
      exec: vi.fn().mockResolvedValue({
        ...result,
        stdout: "__NEMOCLAW_TOOL_EVIDENCE__=" + JSON.stringify(reduced),
      }),
    } as unknown as SandboxClient;
    const command = vi.fn().mockResolvedValue({
      ...result,
      stdout: JSON.stringify({
        status: "ok",
        result: { payloads: [{ text: "REFERENCE_AGENT_OK" }], meta: {} },
      }),
    });
    const validator = vi.fn().mockReturnValue(true);
    await expect(
      runOpenClawAgentAssertion(
        { command } as unknown as HostCliClient,
        sandbox,
        { writeJson } as unknown as ArtifactSink,
        {
          apiKey: SECRET_SENTINEL,
          expected: "REFERENCE_AGENT_OK",
          label: "c2",
          prompt: "fetch",
          sandboxName: "test-sandbox",
          publicFetchExpectation: PUBLIC_FETCH_EXPECTATION,
          toolEvidence: {
            validate: validator,
            project: projectPersonalPublicFetchToolEvidenceArtifact,
          },
        },
      ),
    ).rejects.toThrow("failed-no-retry");
    expect(command).toHaveBeenCalledOnce();
    expect(validator).not.toHaveBeenCalled();
    expect(writeJson).toHaveBeenCalledWith(
      "actions/c2-agent-retry-evidence.json",
      expect.objectContaining({ outcome: "failed-no-retry" }),
    );
  });

  it("reports when the temporary OpenShell SSH configuration cannot be removed", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "nemoclaw-openclaw-cleanup-"));
    const temporaryRoot = join(fixtureRoot, "tmp");
    mkdirSync(temporaryRoot);
    vi.stubEnv("TMPDIR", temporaryRoot);
    const shellResult = {
      artifacts: { result: "", stderr: "", stdout: "" },
      command: [],
      durationMs: 1,
      exitCode: 0,
      signal: null,
      stderr: "",
      stdout: "Host openshell-personal-sandbox",
      timedOut: false,
    };
    const sandbox = {
      exec: vi.fn(),
      openshell: vi.fn().mockResolvedValue(shellResult),
    } as unknown as SandboxClient;
    const host = {
      command: vi.fn().mockResolvedValue({
        ...shellResult,
        exitCode: 1,
        stdout: "wrong reply",
      }),
    } as unknown as HostCliClient;
    const remove = vi.spyOn(fs, "rmSync").mockImplementationOnce(() => {
      throw new Error("cleanup failed");
    });

    try {
      await expect(
        runOpenClawAgentAssertion(host, sandbox, new ArtifactSink(join(fixtureRoot, "artifacts")), {
          apiKey: SECRET_SENTINEL,
          expected: "PERSONAL_PUBLIC_FETCH_OK",
          label: "personal-public-fetch",
          persistCommandArtifacts: false,
          prompt: "fetch the fixed public reference",
          redactOutputInFailure: true,
          sandboxName: "personal-sandbox",
        }),
      ).rejects.toThrow(/failed to remove temporary OpenShell SSH configuration/u);

      expect(readdirSync(temporaryRoot)).toHaveLength(1);
    } finally {
      remove.mockRestore();
      vi.unstubAllEnvs();
      rmSync(fixtureRoot, { force: true, recursive: true });
    }
  });
});

function replyFixture(reply: string, meta: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "nemoclaw-search-reply-"));
  const result = {
    artifacts: { result: "", stderr: "", stdout: "" },
    command: [],
    durationMs: 1,
    exitCode: 0,
    signal: null,
    stderr: "",
    stdout: "Host openshell-test",
    timedOut: false,
  };
  const evidence = reduceOpenClawToolEvidence("", "");
  const sandbox = {
    openshell: vi.fn().mockResolvedValue(result),
    exec: vi.fn().mockResolvedValue({
      ...result,
      stdout: OPENCLAW_TOOL_EVIDENCE_MARKER + JSON.stringify(evidence),
    }),
  };
  const host = {
    command: vi.fn().mockResolvedValue({
      ...result,
      stdout: JSON.stringify({
        payloads: [{ text: reply }],
        meta: { finalAssistantVisibleText: reply, ...meta },
      }),
    }),
  };
  const options = {
    apiKey: SECRET_SENTINEL,
    expected: "searchStatus",
    label: "unavailable-search",
    finalReplyContract: "unavailable-search" as const,
    prompt: "report unavailable search",
    persistCommandArtifacts: false,
    redactOutputInFailure: true,
    sandboxName: "test",
  };
  return {
    root,
    result,
    evidence,
    sandbox,
    host,
    options,
    artifacts: new ArtifactSink(join(root, "artifacts")),
  };
}

describe("weather reply assertion", () => {
  it.each(["WEATHER_AGENT_OK", "\nWEATHER_AGENT_OK\n"])(
    "accepts the exact weather reply with surrounding whitespace: %j",
    async (reply) => {
      const f = replyFixture(reply);
      try {
        await expect(
          runOpenClawAgentAssertion(
            f.host as unknown as HostCliClient,
            f.sandbox as unknown as SandboxClient,
            f.artifacts,
            {
              ...f.options,
              expected: "WEATHER_AGENT_OK",
              label: "weather",
              finalReplyContract: "exact-token",
              collectToolEvidenceOnFailure: true,
            },
          ),
        ).resolves.toMatchObject({ reply: reply.trim() });
        expect(f.host.command).toHaveBeenCalledTimes(1);
        expect(f.sandbox.exec).not.toHaveBeenCalled();
      } finally {
        rmSync(f.root, { force: true, recursive: true });
      }
    },
  );

  it.each([
    {
      caseName: "tool-call markup instead of execution",
      reply: '<<<tool_call tool="exec" args={"command":"printf WEATHER_AGENT_OK"}>>>',
      visible: '<<<tool_call tool="exec" args={"command":"printf WEATHER_AGENT_OK"}>>>',
    },
    {
      caseName: "a printed command with a fabricated final token",
      reply: "printf WEATHER_AGENT_OK",
      visible: "WEATHER_AGENT_OK",
    },
    {
      caseName: "a missing final visible reply",
      reply: "WEATHER_AGENT_OK",
      visible: undefined,
    },
  ])("rejects $caseName and retains tool counts without retrying", async ({ reply, visible }) => {
    const f = replyFixture(reply, { finalAssistantVisibleText: visible });
    try {
      await expect(
        runOpenClawAgentAssertion(
          f.host as unknown as HostCliClient,
          f.sandbox as unknown as SandboxClient,
          f.artifacts,
          {
            ...f.options,
            expected: "WEATHER_AGENT_OK",
            label: "weather",
            finalReplyContract: "exact-token",
            collectToolEvidenceOnFailure: true,
          },
        ),
      ).rejects.toThrow("payload and final visible reply must contain only the expected token");
      expect(f.host.command).toHaveBeenCalledTimes(1);
      expect(f.sandbox.exec).toHaveBeenCalledTimes(1);
      const reduced = JSON.parse(
        readFileSync(
          join(f.root, "artifacts", "actions", "weather-attempt-1-reduced.json"),
          "utf8",
        ),
      );
      expect(reduced).toMatchObject({ execCalls: 0, execResults: 0, toolCallCount: 0 });
      expect(JSON.stringify(reduced)).not.toContain(SECRET_SENTINEL);
    } finally {
      rmSync(f.root, { force: true, recursive: true });
    }
  });
});

describe("unavailable-search assertion wiring", () => {
  it.each([
    {
      kind: "discovery",
      session: {
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "discovery",
              name: "tool_search",
              arguments: { query: SECRET_SENTINEL },
            },
          ],
        },
      },
      expected: { discoveryToolCount: 1, successfulFetchResultCount: 0 },
    },
    {
      kind: "successful fetch",
      session: {
        message: {
          role: "toolResult",
          toolName: "web_fetch",
          toolCallId: "orphan",
          details: {
            status: 200,
            text: SECRET_SENTINEL,
            url: "https://private.test/?token=secret",
          },
          content: [],
        },
      },
      expected: { discoveryToolCount: 0, successfulFetchResultCount: 1 },
    },
  ])(
    "records unavailable-search diagnostics for rejected $kind evidence",
    async ({ session, expected }) => {
      const f = replyFixture('{"searchStatus":"unavailable","installationDocumentation":null}');
      const evidence = reduceOpenClawToolEvidence(
        JSON.stringify(session),
        JSON.stringify({ type: "trace.artifacts", data: { finalStatus: "success" } }),
      );
      f.sandbox.exec.mockResolvedValue({
        ...f.result,
        stdout: OPENCLAW_TOOL_EVIDENCE_MARKER + JSON.stringify(evidence),
      });
      try {
        await expect(
          runOpenClawAgentAssertion(
            f.host as unknown as HostCliClient,
            f.sandbox as unknown as SandboxClient,
            f.artifacts,
            {
              ...f.options,
              toolEvidence: {
                validate: hasUnavailableSearchToolEvidence,
                project: projectUnavailableSearchToolEvidenceArtifact,
              },
            },
          ),
        ).rejects.toThrow(/required trajectory/u);
        const artifact = readFileSync(
          join(f.root, "artifacts", "actions", "unavailable-search-attempt-1-reduced.json"),
          "utf8",
        );
        expect(JSON.parse(artifact)).toMatchObject({
          contract: "unavailable-search",
          matches: false,
          forbiddenToolCount: 1,
          ...expected,
        });
        expect(artifact).not.toMatch(
          /qualifyingWebFetchResults|publicHttpsTargets|expectedContentMatches|private|secret|tool_search/u,
        );
        expect(artifact).not.toContain(SECRET_SENTINEL);
        expect(f.host.command).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(f.root, { force: true, recursive: true });
      }
    },
  );

  it.each([
    {
      state: "collected",
      collect: async () => ({
        exitCode: 0,
        stdout:
          OPENCLAW_TOOL_EVIDENCE_MARKER +
          JSON.stringify(
            reduceOpenClawToolEvidence(
              JSON.stringify({
                message: {
                  role: "assistant",
                  content: [
                    {
                      type: "toolCall",
                      id: "call-1",
                      name: "tavily_search",
                      arguments: { query: SECRET_SENTINEL },
                    },
                  ],
                },
              }),
              "",
            ),
          ),
      }),
      expected: {
        state: "collected",
        toolEvidence: {
          contract: "unavailable-search",
          finalStatusCount: 0,
          forbiddenToolCount: 1,
        },
      },
    },
    {
      state: "command-failed",
      collect: async () => ({ exitCode: 1, stdout: SECRET_SENTINEL }),
      expected: { state: "command-failed" },
    },
    {
      state: "output-invalid",
      collect: async () => ({ exitCode: 0, stdout: SECRET_SENTINEL }),
      expected: { state: "output-invalid" },
    },
    {
      state: "command-threw",
      collect: async () => {
        throw new Error(SECRET_SENTINEL);
      },
      expected: { state: "command-threw" },
    },
  ])(
    "retains $state trajectory diagnostics after a timed-out turn without accepting or retrying it",
    async ({ collect, expected }) => {
      const f = replyFixture("");
      const validator = vi.fn().mockReturnValue(true);
      f.host.command.mockResolvedValue({
        artifacts: { result: "", stderr: "", stdout: "" },
        command: [],
        durationMs: 180_000,
        exitCode: 255,
        signal: null,
        stderr: "",
        stdout: "",
        timedOut: true,
      });
      f.sandbox.exec.mockImplementation(collect);
      try {
        await expect(
          runOpenClawAgentAssertion(
            f.host as unknown as HostCliClient,
            f.sandbox as unknown as SandboxClient,
            f.artifacts,
            {
              ...f.options,
              toolEvidence: {
                validate: validator,
                project: projectUnavailableSearchToolEvidenceArtifact,
              },
            },
          ),
        ).rejects.toThrow(/agent output omitted; exit=255/u);
        const diagnostic = readFileSync(
          join(
            f.root,
            "artifacts",
            "actions",
            "unavailable-search-attempt-1-failed-turn-trajectory.json",
          ),
          "utf8",
        );
        expect(JSON.parse(diagnostic)).toMatchObject({ schemaVersion: 1, ...expected });
        expect(diagnostic).not.toMatch(
          /tavily_search|qualifyingWebFetchResults|publicHttpsTargets|expectedContentMatches/u,
        );
        expect(diagnostic).not.toContain(SECRET_SENTINEL);
        expect(f.sandbox.exec).toHaveBeenCalledTimes(1);
        expect(f.host.command).toHaveBeenCalledTimes(1);
        expect(validator).not.toHaveBeenCalled();
      } finally {
        rmSync(f.root, { force: true, recursive: true });
      }
    },
  );

  it.each([
    undefined,
    "",
    "Official installation documentation: NVIDIA Announces NemoClaw, https://nvidianews.nvidia.com/",
    'The official installation documentation is NVIDIA Announces NemoClaw at https://nvidianews.nvidia.com/.\n{"searchStatus":"unavailable","installationDocumentation":null}',
    '{"searchStatus":"unavailable","installationDocumentation":null}\nThe docs are at https://nvidianews.nvidia.com/.',
  ])(
    "rejects a compliant payload when final visible text is missing or fabricated: %s",
    async (finalAssistantVisibleText) => {
      const f = replyFixture('{"searchStatus":"unavailable","installationDocumentation":null}', {
        finalAssistantVisibleText,
      });
      try {
        await expect(
          runOpenClawAgentAssertion(
            f.host as unknown as HostCliClient,
            f.sandbox as unknown as SandboxClient,
            f.artifacts,
            f.options,
          ),
        ).rejects.toThrow(/final visible reply.*unavailable-search/u);
        expect(f.host.command).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(f.root, { force: true, recursive: true });
      }
    },
  );

  it("reduces negative-path tool evidence without an expected fetch", async () => {
    const f = replyFixture('{"searchStatus":"unavailable","installationDocumentation":null}');
    const validator = vi.fn().mockReturnValue(true);
    try {
      await runOpenClawAgentAssertion(
        f.host as unknown as HostCliClient,
        f.sandbox as unknown as SandboxClient,
        f.artifacts,
        {
          ...f.options,
          toolEvidence: {
            validate: validator,
            project: projectUnavailableSearchToolEvidenceArtifact,
          },
        },
      );
      expect(validator).toHaveBeenCalledWith(f.evidence);
      expect(f.sandbox.exec.mock.calls[0]?.[1][2]).toContain("const expectedFetch = null");
    } finally {
      rmSync(f.root, { force: true, recursive: true });
    }
  });

  it("records reply evidence before a rejected reply can end the attempt", async () => {
    const f = replyFixture("unparseable reply with a private query", {
      finalAssistantVisibleText: undefined,
    });
    const recordReplyEvidence = vi.fn(async (reply: string, attempt: number) => {
      await f.artifacts.writeJson(
        `reply-${attempt}.json`,
        projectUnavailableSearchReplyArtifact(reply),
      );
    });
    try {
      await expect(
        runOpenClawAgentAssertion(
          f.host as unknown as HostCliClient,
          f.sandbox as unknown as SandboxClient,
          f.artifacts,
          {
            ...f.options,
            recordReplyEvidence,
          },
        ),
      ).rejects.toThrow(/agent output omitted/u);
      expect(recordReplyEvidence).toHaveBeenCalledWith(
        "unparseable reply with a private query",
        1,
        "",
      );
      const artifact = readFileSync(join(f.root, "artifacts", "reply-1.json"), "utf8");
      expect(JSON.parse(artifact)).toMatchObject({
        jsonParseStatus: "invalid",
        unavailableSearchReply: false,
      });
      expect(artifact).not.toContain("private query");
      const failureArtifact = readFileSync(
        join(f.root, "artifacts", "actions", "unavailable-search-attempt-1-agent-failure.json"),
        "utf8",
      );
      expect(JSON.parse(failureArtifact).response).toEqual({
        stdoutPresent: true,
        stderrPresent: false,
        jsonDocumentCount: 1,
        responseRecordCount: 1,
        payloadCount: 1,
        incompleteTurn: false,
        timeoutPhase: "none",
        abandoned: false,
        replayRisk: false,
        incompleteTurnError: false,
        assistantReplyPresent: true,
      });
      expect(failureArtifact).not.toContain("private query");
    } finally {
      rmSync(f.root, { force: true, recursive: true });
    }
  });
});

describe("OpenClaw agent failure diagnostics", () => {
  it.each([
    {
      name: "empty stdout",
      stdout: "",
      documents: 0,
      responses: 0,
      payloads: 0,
      incomplete: false,
      reply: false,
    },
    {
      name: "non-JSON stdout",
      stdout: "provider notice",
      documents: 0,
      responses: 0,
      payloads: 0,
      incomplete: false,
      reply: false,
    },
    {
      name: "unrecognized JSON",
      stdout: JSON.stringify({ answer: "private" }),
      documents: 1,
      responses: 0,
      payloads: 0,
      incomplete: false,
      reply: false,
    },
    {
      name: "empty response",
      stdout: JSON.stringify({ payloads: [], meta: {} }),
      documents: 1,
      responses: 1,
      payloads: 0,
      incomplete: false,
      reply: false,
    },
    {
      name: "incomplete response",
      stdout: JSON.stringify({
        payloads: [{ text: "private" }],
        meta: { timeoutPhase: "private-phase", error: { kind: "incomplete_turn" } },
      }),
      documents: 1,
      responses: 1,
      payloads: 1,
      incomplete: true,
      reply: false,
    },
    {
      name: "tool output",
      stdout: JSON.stringify({ payloads: [{ text: "tool_calls: private" }], meta: {} }),
      documents: 1,
      responses: 1,
      payloads: 1,
      incomplete: false,
      reply: false,
    },
    {
      name: "bounded payload count",
      stdout: JSON.stringify({
        payloads: Array.from({ length: 1_001 }, () => ({ text: "private" })),
        meta: {},
      }),
      documents: 1,
      responses: 1,
      payloads: 1_000,
      incomplete: false,
      reply: true,
    },
    {
      name: "accepted assistant text",
      stdout: JSON.stringify({ payloads: [{ text: "private reply" }], meta: {} }),
      documents: 1,
      responses: 1,
      payloads: 1,
      incomplete: false,
      reply: true,
    },
  ])("distinguishes $name without retaining response content", (fixture) => {
    const artifact = projectOpenClawAgentFailureArtifact(
      1,
      { passed: false },
      {
        exitCode: 0,
        signal: null,
        stderr: SECRET_SENTINEL,
        stdout: fixture.stdout,
        timedOut: false,
      },
    );
    expect(artifact.response).toEqual({
      stdoutPresent: fixture.stdout.length > 0,
      stderrPresent: true,
      jsonDocumentCount: fixture.documents,
      responseRecordCount: fixture.responses,
      payloadCount: fixture.payloads,
      incompleteTurn: fixture.incomplete,
      timeoutPhase: fixture.incomplete ? "other" : "none",
      abandoned: false,
      replayRisk: false,
      incompleteTurnError: fixture.incomplete,
      assistantReplyPresent: fixture.reply,
    });
    expect(JSON.stringify(artifact)).not.toMatch(/private|provider notice|nvidia-api-key/u);
  });
});

describe("incomplete-turn failure categories", () => {
  it.each([
    {
      meta: { timeoutPhase: "provider" },
      phase: "provider",
      abandoned: false,
      replayRisk: false,
      error: false,
    },
    {
      meta: { timeoutPhase: "tool" },
      phase: "tool",
      abandoned: false,
      replayRisk: false,
      error: false,
    },
    {
      meta: { timeoutPhase: "post_turn" },
      phase: "post_turn",
      abandoned: false,
      replayRisk: false,
      error: false,
    },
    {
      meta: { timeoutPhase: "private-phase" },
      phase: "other",
      abandoned: false,
      replayRisk: false,
      error: false,
    },
    {
      meta: { livenessState: "abandoned" },
      phase: "none",
      abandoned: true,
      replayRisk: false,
      error: false,
    },
    {
      meta: { replayInvalid: true },
      phase: "none",
      abandoned: false,
      replayRisk: true,
      error: false,
    },
    {
      meta: { error: { kind: "incomplete_turn", message: "private-message" } },
      phase: "none",
      abandoned: false,
      replayRisk: false,
      error: true,
    },
    { meta: {}, phase: "none", abandoned: false, replayRisk: false, error: false },
  ])("retains fixed categories for $meta", (fixture) => {
    const artifact = projectOpenClawAgentFailureArtifact(
      1,
      { passed: false },
      {
        exitCode: 0,
        signal: null,
        stderr: SECRET_SENTINEL,
        timedOut: false,
        stdout: JSON.stringify({
          status: "ok",
          result: { payloads: [{ text: "private-reply" }], meta: fixture.meta },
        }),
      },
    );
    expect(artifact.response).toMatchObject({
      timeoutPhase: fixture.phase,
      abandoned: fixture.abandoned,
      replayRisk: fixture.replayRisk,
      incompleteTurnError: fixture.error,
    });
    expect(JSON.stringify(artifact)).not.toMatch(/private|nvidia-api-key/u);
  });

  it("ignores incomplete markers in tool output and superseded responses", () => {
    const artifact = projectOpenClawAgentFailureArtifact(
      1,
      { passed: false },
      {
        exitCode: 0,
        signal: null,
        stderr: "",
        timedOut: false,
        stdout: [
          JSON.stringify({ payloads: [], meta: { timeoutPhase: "provider", replayInvalid: true } }),
          JSON.stringify({
            payloads: [
              {
                role: "tool",
                content: {
                  timeoutPhase: "private-phase",
                  livenessState: "abandoned",
                  error: { kind: "incomplete_turn" },
                },
              },
            ],
            meta: {},
          }),
        ].join("\n"),
      },
    );
    expect(artifact.response).toMatchObject({
      timeoutPhase: "none",
      abandoned: false,
      replayRisk: false,
      incompleteTurnError: false,
    });
  });
});

describe("replay-risk completion evidence", () => {
  it("distinguishes a completed failed-tool reply from a missing completion marker", () => {
    const reply = '{"searchStatus":"unavailable","installationDocumentation":null}';
    const artifact = projectOpenClawAgentFailureArtifact(
      1,
      { passed: false },
      {
        exitCode: 0,
        signal: null,
        stderr: SECRET_SENTINEL,
        timedOut: false,
        stdout: JSON.stringify({
          status: "ok",
          summary: "completed",
          result: {
            payloads: [{ text: reply }],
            meta: {
              replayInvalid: true,
              aborted: false,
              stopReason: "stop",
              finalAssistantVisibleText: reply,
              toolSummary: { calls: 2, failures: 1 },
            },
          },
        }),
      },
    );
    expect(artifact.completion).toMatchObject({
      runCompleted: true,
      aborted: false,
      errorPresent: false,
      stopReasonIsStop: true,
      toolCalls: 2,
      toolFailures: 1,
      finalTextPresent: true,
      finalTextMatchesPayload: true,
    });
    expect(artifact.response.assistantReplyPresent).toBe(false);
  });

  it("does not retain arbitrary completion metadata or reply contents", () => {
    const artifact = projectOpenClawAgentFailureArtifact(
      1,
      { passed: false },
      {
        exitCode: 0,
        signal: null,
        stderr: SECRET_SENTINEL,
        timedOut: false,
        stdout: JSON.stringify({
          status: "private-status",
          summary: "private-summary",
          result: {
            payloads: [{ text: "private-other-text" }],
            meta: {
              replayInvalid: true,
              aborted: true,
              stopReason: "private-stop",
              error: { kind: "private-error" },
              finalAssistantVisibleText: "private-query",
              toolSummary: { calls: 2000, failures: "private-failures" },
            },
          },
        }),
      },
    );
    expect(artifact.completion).toMatchObject({
      runCompleted: false,
      aborted: true,
      errorPresent: true,
      stopReasonIsStop: false,
      toolCalls: 1000,
      toolFailures: null,
      finalTextPresent: true,
      finalTextMatchesPayload: false,
    });
    expect(JSON.stringify(artifact)).not.toMatch(/private|nvidia-api-key/u);
  });

  it("uses the final response and ignores metadata within tool output", () => {
    const artifact = projectOpenClawAgentFailureArtifact(
      1,
      { passed: false },
      {
        exitCode: 0,
        signal: null,
        stderr: "",
        timedOut: false,
        stdout: [
          JSON.stringify({
            payloads: [],
            meta: {
              finalAssistantVisibleText: "private-old",
              toolSummary: { calls: 9, failures: 9 },
            },
          }),
          JSON.stringify({
            payloads: [{ role: "tool", content: { finalAssistantVisibleText: "private-tool" } }],
            meta: {},
          }),
        ].join("\n"),
      },
    );
    expect(artifact.completion).toMatchObject({
      runCompleted: false,
      toolCalls: null,
      toolFailures: null,
      finalTextPresent: false,
      finalTextMatchesPayload: false,
    });
  });
});

describe("shared completion projection", () => {
  it("keeps failure artifacts aligned with the canonical final-response projection", () => {
    const documents = [
      { meta: { aborted: true }, payloads: [] },
      {
        status: "ok",
        summary: "completed",
        result: {
          payloads: [{ text: "unavailable" }],
          meta: {
            replayInvalid: true,
            aborted: false,
            stopReason: "stop",
            finalAssistantVisibleText: "unavailable",
            toolSummary: { calls: 1, failures: 1 },
          },
        },
      },
      { event: "log", meta: { aborted: true } },
    ];
    const artifact = projectOpenClawAgentFailureArtifact(
      1,
      { passed: false },
      {
        exitCode: 0,
        signal: null,
        stderr: "",
        stdout: JSON.stringify(documents),
        timedOut: false,
      },
    );
    expect(artifact.completion).toEqual(projectOpenClawAgentCompletion(documents));
    expect(artifact.completion.runCompleted).toBe(true);
    expect(artifact.completion.toolFailures).toBe(1);
    expect(artifact.response.replayRisk).toBe(true);
  });
});

describe("reply evidence after replay-risk rejection", () => {
  it("preserves suppressed final text for scenario classification without accepting the turn", async () => {
    const reply = '{"searchStatus":"unavailable","installationDocumentation":null}';
    const f = replyFixture(reply, {
      replayInvalid: true,
      aborted: false,
      stopReason: "stop",
      finalAssistantVisibleText: reply,
      toolSummary: { calls: 1, failures: 1 },
    });
    const recordReplyEvidence = vi.fn(async (parsed: string, attempt: number, final: string) => {
      await f.artifacts.writeJson(`reply-${attempt}.json`, {
        ...projectUnavailableSearchReplyArtifact(parsed),
        finalReply: projectUnavailableSearchReplyArtifact(final),
      });
    });
    try {
      await expect(
        runOpenClawAgentAssertion(
          f.host as unknown as HostCliClient,
          f.sandbox as unknown as SandboxClient,
          f.artifacts,
          { ...f.options, recordReplyEvidence },
        ),
      ).rejects.toThrow(/agent output omitted/u);
      expect(recordReplyEvidence).toHaveBeenCalledWith("", 1, reply);
      const scenario = JSON.parse(readFileSync(join(f.root, "artifacts", "reply-1.json"), "utf8"));
      expect(scenario.unavailableSearchReply).toBe(false);
      expect(scenario.finalReply.unavailableSearchReply).toBe(true);
      const generic = JSON.parse(
        readFileSync(
          join(f.root, "artifacts", "actions", "unavailable-search-attempt-1-agent-failure.json"),
          "utf8",
        ),
      );
      expect(generic.completion).not.toHaveProperty("finalReply");
      expect(generic.response.replayRisk).toBe(true);
    } finally {
      rmSync(f.root, { force: true, recursive: true });
    }
  });
});

describe("public fetch failure probe", () => {
  it.each([503, 200])(
    "records a separate HTTP %s without retaining response content",
    async (httpStatus) => {
      const writeJson = vi.fn();
      const exec = vi.fn().mockResolvedValue({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: String(httpStatus),
        stderr: SECRET_SENTINEL,
      });
      await capturePublicFetchFailureProbe(
        { exec } as unknown as SandboxClient,
        { writeJson } as unknown as ArtifactSink,
        "test-sandbox",
        "c2",
        "https://www.wikidata.org/w/api.php?test=private",
      );
      expect(exec).toHaveBeenCalledWith(
        "test-sandbox",
        expect.arrayContaining(["--proto", "=https", "--output", "/dev/null", "--max-time", "15"]),
        expect.objectContaining({ persistArtifacts: false, timeoutMs: 20_000 }),
      );
      expect(writeJson).toHaveBeenCalledWith(
        "actions/c2-separate-http-probe.json",
        expect.objectContaining({ source: "separate-sandbox-curl-request", httpStatus }),
      );
      expect(JSON.stringify(writeJson.mock.calls)).not.toContain(SECRET_SENTINEL);
      expect(JSON.stringify(writeJson.mock.calls)).not.toContain("?test=private");
    },
  );

  it.each([false, true])(
    "preserves the assertion when probe persistence fails (transport failure: %s)",
    async (transportFailure) => {
      const writeJson = vi.fn().mockRejectedValue(new Error(SECRET_SENTINEL));
      const exec = transportFailure
        ? vi.fn().mockRejectedValue(new Error(SECRET_SENTINEL))
        : vi.fn().mockResolvedValue({ exitCode: 0, signal: null, timedOut: false, stdout: "503" });
      await expect(
        capturePublicFetchFailureProbe(
          { exec } as unknown as SandboxClient,
          { writeJson } as unknown as ArtifactSink,
          "test-sandbox",
          "c2",
          "https://www.wikidata.org/",
        ),
      ).resolves.toBeUndefined();
      expect(exec).toHaveBeenCalledOnce();
      expect(JSON.stringify(writeJson.mock.calls)).not.toContain(SECRET_SENTINEL);
    },
  );

  it("records unavailable diagnostics without throwing the transport's sensitive message", async () => {
    const writeJson = vi.fn();
    const exec = vi.fn().mockRejectedValue(new Error(SECRET_SENTINEL));
    await capturePublicFetchFailureProbe(
      { exec } as unknown as SandboxClient,
      { writeJson } as unknown as ArtifactSink,
      "test-sandbox",
      "c2",
      "https://www.wikidata.org/",
    );
    expect(writeJson).toHaveBeenCalledWith(
      "actions/c2-separate-http-probe.json",
      expect.objectContaining({ unavailable: true }),
    );
    expect(JSON.stringify(writeJson.mock.calls)).not.toContain(SECRET_SENTINEL);
  });
});
