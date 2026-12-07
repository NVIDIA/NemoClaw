// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { describe, expect, it, vi } from "vitest";

import { readHermesBuildSettings } from "../../../agents/hermes/config/build-env.ts";
import { buildHermesManagedPolicy } from "../../../agents/hermes/config/managed-policy.ts";
import { usesCustomNativeOnboarding } from "../../../src/lib/inference/native-provider/custom-setup.ts";
import { applyHermesManagedRoute } from "../../../src/lib/hermes-managed-route.ts";
import { ArtifactSink } from "../fixtures/artifacts.ts";
import type { HostCliClient } from "../fixtures/clients/host.ts";
import type { SandboxClient } from "../fixtures/clients/sandbox.ts";
import {
  saveRequestsAndClose,
  startFakeOpenAiCompatibleServer,
  type FakeOpenAiCompatibleRequest,
} from "../fixtures/fake-openai-compatible.ts";
import { evidenceDigest, MAX_FIXTURE_EVIDENCE_BYTES } from "../lib/fake-openai-evidence.mts";
import { startTestProgress } from "../fixtures/progress.ts";
import { RuntimeProviderPrerequisite } from "../fixtures/runtime-provider.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";
import { CLI_ENTRYPOINT as CLI } from "../fixtures/paths.ts";
import { ONBOARD_FINAL_HANDOFF_COMMAND_TIMEOUT_MS } from "../../../tools/e2e/onboard-timeout-contract.mts";
import { PROXY_FORBIDDEN_MARKERS, expectHermesEndpointTurn } from "../live/hermes-endpoint-turn.ts";
import { rebuildHermesCustomBaseline } from "../live/hermes-hosted-rebuild.ts";

const FIXTURE_KEY = "nemoclaw-hermes-rebuild-fixture-test";
const CUSTOM_SANDBOX = "e2e-hm-custom-test";

function result(
  exitCode = 0,
  stdout = JSON.stringify({
    model: "custom-model",
    choices: [{ message: { content: "PONG" } }],
  }),
): ShellProbeResult {
  return {
    command: [],
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    artifacts: { stdout: "", stderr: "", result: "" },
  };
}

const authenticatedRequest = {
  auth: "ok" as const,
  authorizationSent: true,
  method: "POST",
  path: "/v1/chat/completions",
  hostDigest: evidenceDigest("custom-fixture.example"),
  model: "custom-model",
  bodyBytes: 1,
  forbiddenMarkerMatches: 0,
};

function probePayload(script: string): string {
  return script.match(/ -d '([^']+)'$/u)![1]!;
}

function postHistoryRow(row: FakeOpenAiCompatibleRequest, index: number): string {
  const sequence = index + 1;
  return (
    JSON.stringify({ postArrival: sequence }) +
    "\n" +
    JSON.stringify({ ...row, postSequence: sequence }) +
    "\n"
  );
}

function harness(
  options: {
    endpointUrl?: string;
    configure?: ShellProbeResult;
    seed?: ShellProbeResult;
    baselineHost?: string;
    replacementId?: string;
    baseline?: ShellProbeResult;
    beforeBaselineChat?: FakeOpenAiCompatibleRequest[];
    rebuild?: ShellProbeResult;
    rebuildPosts?: FakeOpenAiCompatibleRequest[];
    requests?: FakeOpenAiCompatibleRequest[];
    post?: ShellProbeResult;
  } = {},
) {
  const requests: FakeOpenAiCompatibleRequest[] = [];
  const operations: string[] = [];
  const command = vi.fn<HostCliClient["command"]>(async (_binary, args = []) => {
    const operation = args.includes("onboard")
      ? "configure"
      : args.includes("rebuild")
        ? "rebuild"
        : "seed";
    operations.push(operation);
    requests.push(...(operation === "rebuild" ? (options.rebuildPosts ?? []) : []));
    return options[operation] ?? result();
  });
  const exec = vi.fn<SandboxClient["exec"]>().mockResolvedValue(result(0, ""));
  const execShell = vi
    .fn<SandboxClient["execShell"]>()
    .mockImplementationOnce(async (_name, script) => {
      operations.push("baseline");
      // The CLI route probe can authenticate without refreshing the running
      // entrypoint. Only onboarding starts this fixture with its custom key.
      const startup = command.mock.calls.find(([, args]) => args?.includes("onboard"));
      const startupHasCustomCredential =
        startup?.[1]?.includes("onboard") && startup[2]?.env?.COMPATIBLE_API_KEY === FIXTURE_KEY;

      requests.push(...(options.beforeBaselineChat ?? []), {
        ...authenticatedRequest,
        hermesTurnDigest: evidenceDigest(script.match(/hermes-turn-([a-f0-9]{32})/u)?.[1]),
        hostDigest:
          evidenceDigest(options.baselineHost?.toLowerCase()) ?? authenticatedRequest.hostDigest,
        auth: startupHasCustomCredential ? "ok" : "missing",
      });
      return startupHasCustomCredential
        ? (options.baseline ?? result())
        : result(
            0,
            JSON.stringify({
              model: "custom-model",
              choices: [
                {
                  message: { content: "HTTP 401: missing bearer <REDACTED>" },
                  finish_reason: "error",
                },
              ],
              hermes: { completed: false, failed: true, error_code: "agent_error" },
            }),
          );
    })
    .mockImplementationOnce(async (_name, script) => {
      operations.push("post");
      const hermesTurnDigest = evidenceDigest(script.match(/hermes-turn-([a-f0-9]{32})/u)?.[1]);
      requests.push(
        ...(options.requests ?? [authenticatedRequest]).map((row) => ({
          ...row,
          hermesTurnDigest,
        })),
      );
      return options.post ?? result();
    });
  const runtimeCommand = vi
    .fn<HostCliClient["command"]>()
    .mockResolvedValueOnce(result(0, "a".repeat(64)))
    .mockResolvedValueOnce(result(0, options.replacementId ?? "b".repeat(64)));
  const runtimeProvider = new RuntimeProviderPrerequisite({ command: runtimeCommand }, undefined, {
    NEMOCLAW_GATEWAY_RUNTIME: "docker",
  });
  const writeJson = vi.fn().mockResolvedValue("receipt.json");
  return {
    command,
    exec,
    runtimeCommand,
    execShell,
    operations,
    writeJson,
    run: (readRequests = (rows: FakeOpenAiCompatibleRequest[]) => rows) =>
      rebuildHermesCustomBaseline({
        sandboxName: CUSTOM_SANDBOX,
        host: { command },
        runtimeProvider,
        sandbox: { exec, execShell } as unknown as SandboxClient,
        endpointUrl: options.endpointUrl ?? "https://custom-fixture.example/v1",
        endpoint: {
          postArrivals: () => readRequests(requests).filter((row) => row.method === "POST"),
        },
        apiKey: FIXTURE_KEY,
        model: "custom-model",
        redactionValues: [FIXTURE_KEY],
        progress: { phase: vi.fn() },
        artifacts: { writeJson },
      }),
  };
}

describe("Hermes custom hosted rebuild evidence", () => {
  it("starts the custom credential with the entrypoint before an unassisted rebuild", async () => {
    vi.stubEnv("COMPATIBLE_API_KEY", "ambient-key-must-not-repair-restore");
    const inventory = {
      ...authenticatedRequest,
      method: "GET",
      path: "/v1/models",
      auth: "missing",
    };
    const h = harness({
      beforeBaselineChat: [inventory],
      rebuildPosts: [authenticatedRequest],
      requests: [inventory, authenticatedRequest],
    });
    await h.run();
    expect(h.operations).toEqual(["configure", "seed", "baseline", "rebuild", "post"]);
    const [binary, args, setup] = h.command.mock.calls[0]!;
    expect(binary).toBe("node");
    expect(args).toEqual([
      CLI,
      "onboard",
      "--fresh",
      "--non-interactive",
      "--yes",
      "--yes-i-accept-third-party-software",
    ]);
    expect(setup!.env).toMatchObject({
      COMPATIBLE_API_KEY: FIXTURE_KEY,
      NEMOCLAW_SANDBOX_NAME: CUSTOM_SANDBOX,
      NEMOCLAW_PROVIDER: "custom",
      NEMOCLAW_MODEL: "custom-model",
      NEMOCLAW_COMPAT_MODEL: "custom-model",
      NEMOCLAW_ENDPOINT_URL: "https://custom-fixture.example/v1",
      NEMOCLAW_PREFERRED_API: "openai-completions",
      NEMOCLAW_POLICY_TIER: "balanced",
    });
    const endpointUrl = setup!.env!.NEMOCLAW_ENDPOINT_URL!;
    expect(
      usesCustomNativeOnboarding(
        "compatible-endpoint",
        endpointUrl,
        CUSTOM_SANDBOX,
        null,
        setup!.env!.NEMOCLAW_POLICY_TIER,
      ),
    ).toBe(true);
    const config: Record<string, unknown> = {};
    applyHermesManagedRoute(config, {
      model: "custom-model",
      baseUrl: endpointUrl,
      upstreamProvider: "compatible-endpoint",
      inferenceApi: "openai-completions",
    });
    expect([
      config.model.api_key,
      config.providers["compatible-endpoint"].api_key,
      config.custom_providers[0]!.api_key,
    ]).toEqual(Array(3).fill("${COMPATIBLE_API_KEY}"));
    const [seedBinary, seedArgs, seedOptions] = h.command.mock.calls[1]!;
    expect([seedBinary, seedArgs]).toEqual([
      "node",
      [CLI, CUSTOM_SANDBOX, "config", "set", "--key", "agent.max_turns", "--value", "37"],
    ]);
    expect(seedOptions!.env).not.toHaveProperty("COMPATIBLE_API_KEY");
    expect(seedOptions!.timeoutMs).toBe(30_000);
    expect(h.command.mock.calls[2]!.slice(0, 2)).toEqual([
      "node",
      [CLI, CUSTOM_SANDBOX, "rebuild", "--yes"],
    ]);
    expect(h.command.mock.calls[2]![2]!.env).not.toHaveProperty("COMPATIBLE_API_KEY");
    expect(h.execShell.mock.calls.map(([name]) => name)).toEqual([CUSTOM_SANDBOX, CUSTOM_SANDBOX]);
    expect(h.execShell.mock.calls[0]![2]!.env).not.toHaveProperty("COMPATIBLE_API_KEY");
    expect(h.execShell.mock.calls[1]![2]!.env).not.toHaveProperty("COMPATIBLE_API_KEY");
    expect(h.writeJson.mock.calls.map(([name]) => name)).toEqual([
      "retry/hermes-custom-before-rebuild.json",
      "retry/hermes-custom-after-rebuild.json",
    ]);
    const [before, after] = h.runtimeCommand.mock.calls;
    expect([before, after].map((call) => call?.[1])).toEqual(
      Array(2).fill([
        "container",
        "ps",
        "--all",
        "--no-trunc",
        "--filter",
        `label=openshell.ai/sandbox-name=${CUSTOM_SANDBOX}`,
        "--format",
        "{{.ID}}",
      ]),
    );
    expect([before?.[2]?.artifactName, after?.[2]?.artifactName]).toEqual([
      "hermes-custom-before-rebuild-container",
      "hermes-custom-after-rebuild-container",
    ]);
    expect(h.runtimeCommand.mock.invocationCallOrder[0]).toBeLessThan(
      h.execShell.mock.invocationCallOrder[0]!,
    );
    expect(h.command.mock.invocationCallOrder[2]).toBeLessThan(
      h.runtimeCommand.mock.invocationCallOrder[1]!,
    );
    expect(h.runtimeCommand.mock.invocationCallOrder[1]).toBeLessThan(
      h.exec.mock.invocationCallOrder[0]!,
    );
    expect(h.exec.mock.invocationCallOrder[0]).toBeLessThan(
      h.execShell.mock.invocationCallOrder[1]!,
    );
    const [name, probe, inspection] = h.exec.mock.calls[0]!;
    expect(name).toBe(CUSTOM_SANDBOX);
    expect(probe.at(-1)).toBe("/sandbox/.hermes");
    expect(probe.join(" ")).not.toContain(FIXTURE_KEY);
    expect(inspection!.env).not.toHaveProperty("COMPATIBLE_API_KEY");
    expect(setup!.timeoutMs).toBe(ONBOARD_FINAL_HANDOFF_COMMAND_TIMEOUT_MS);
    expect(h.command.mock.calls[2]![2]!.timeoutMs).toBe(20 * 60_000);
    expect(h.execShell.mock.calls.map((call) => call[2]!.timeoutMs)).toEqual([150_000, 150_000]);
  });

  const freshHostedConfig = buildHermesManagedPolicy(
    readHermesBuildSettings({
      NEMOCLAW_MODEL: "custom-model",
      NEMOCLAW_INFERENCE_BASE_URL: "https://custom-fixture.example/v1",
      NEMOCLAW_UPSTREAM_PROVIDER: "compatible-endpoint",
      NEMOCLAW_INFERENCE_API: "openai-completions",
    }),
    {},
  ).config;
  const reference = "${COMPATIBLE_API_KEY}";
  const configWith = (model = reference, provider = reference, custom = reference) =>
    JSON.stringify({
      agent: { max_turns: 37 },
      model: { api_key: model },
      providers: { "compatible-endpoint": { api_key: provider } },
      custom_providers: [{ name: "compatible-endpoint", api_key: custom }],
    });

  it.skipIf(process.platform === "win32").for([
    {
      state: "archived setting and references",
      config: JSON.stringify({
        ...freshHostedConfig,
        agent: Object.assign({}, freshHostedConfig.agent, { max_turns: 37 }),
      }),
      env: "API_SERVER_KEY=synthetic",
      status: 0,
    },
    {
      state: "fresh onboarding configuration",
      config: JSON.stringify(freshHostedConfig),
      env: "API_SERVER_KEY=synthetic",
      status: 1,
    },
    {
      state: "plaintext in dotenv",
      config: configWith(),
      env: `OTHER=prefix-${FIXTURE_KEY}-suffix`,
      status: 1,
    },
    {
      state: "plaintext in YAML comment",
      config: configWith() + `\n# ${FIXTURE_KEY}`,
      env: "",
      status: 1,
    },
    {
      state: "fixture key prefix in dotenv",
      config: configWith(),
      env: "OTHER=nemoclaw-hermes-rebuild-fixture-",
      status: 1,
    },
    { state: "wrong model reference", config: configWith("missing"), env: "", status: 1 },
    { state: "raw model key", config: configWith(FIXTURE_KEY), env: "", status: 1 },
    {
      state: "wrong provider reference",
      config: configWith(reference, "missing"),
      env: "",
      status: 1,
    },
    {
      state: "wrong custom reference",
      config: configWith(reference, reference, "missing"),
      env: "",
      status: 1,
    },
    { state: "malformed YAML", config: "[private fixture data", env: "", status: 1 },
    {
      state: "oversized dotenv",
      config: configWith(),
      env: "x".repeat(1024 * 1024 + 1),
      status: 1,
    },
  ])(
    "checks replacement $state before the first turn without logging file contents",
    async ({ config, env, status }, { onTestFinished }) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-hosted-state-"));
      onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
      fs.writeFileSync(path.join(home, "config.yaml"), config);
      fs.writeFileSync(path.join(home, ".env"), env);
      const h = harness();
      const inspect = vi.fn((command: string[]) =>
        spawnSync("python3", [...command.slice(1, -1), home], {
          encoding: "utf8",
          timeout: 10_000,
        }),
      );
      h.exec.mockImplementationOnce(async (_name, command) => {
        const probe = inspect(command);
        return result(probe.status ?? 2, probe.stdout);
      });
      const passed = await h.run().then(
        () => true,
        () => false,
      );
      expect(inspect).toHaveBeenCalledOnce();
      const probe = inspect.mock.results[0]!.value;
      expect(probe.status).toBe(status);
      expect(probe.stdout).toBe("");
      expect(["", "Unexpected Hermes replacement configuration\n"]).toContain(probe.stderr);
      expect(passed).toBe(status === 0);
      expect(h.operations.includes("post")).toBe(status === 0);
    },
  );

  it("rejects a successful rebuild that keeps the authenticated baseline container", async () => {
    const h = harness({
      replacementId: "a".repeat(64),
      rebuildPosts: [authenticatedRequest],
      requests: [authenticatedRequest],
    });
    await expect(h.run()).rejects.toThrow("rebuild retained the baseline container");
    expect(h.operations).toEqual(["configure", "seed", "baseline", "rebuild"]);
    expect(h.execShell).toHaveBeenCalledTimes(1);
  });

  it("stops before rebuild when the first baseline POST is rejected even if the next returns PONG", async () => {
    const h = harness({ beforeBaselineChat: [{ ...authenticatedRequest, auth: "rejected" }] });
    await expect(h.run()).rejects.toThrow();
    expect(h.operations).toEqual(["configure", "seed", "baseline"]);
  });

  const markedPost = { ...authenticatedRequest, forbiddenMarkerMatches: 1 };
  it.each([
    {
      phase: "baseline probe",
      options: { beforeBaselineChat: [markedPost] },
      last: "baseline",
    },
    {
      phase: "replacement startup",
      options: { rebuildPosts: [markedPost] },
      last: "post",
    },
    {
      phase: "replacement probe",
      options: { rebuildPosts: [authenticatedRequest], requests: [markedPost] },
      last: "post",
    },
  ])("rejects a forbidden marker on an authenticated $phase POST", async ({ options, last }) => {
    const h = harness(options);
    await expect(h.run()).rejects.toThrow("hermes-custom-");
    expect(h.operations.at(-1)).toBe(last);
  });

  it("rejects a failed first POST during rebuild despite a successful replacement probe", async () => {
    const h = harness({
      rebuildPosts: [{ ...authenticatedRequest, auth: "missing", rejectedStatus: 401 }],
    });
    await expect(h.run()).rejects.toThrow("hermes-custom-after-rebuild");
    expect(h.operations).toEqual(["configure", "seed", "baseline", "rebuild", "post"]);
    expect(h.writeJson).toHaveBeenLastCalledWith(
      "retry/hermes-custom-after-rebuild.json",
      expect.objectContaining({
        outcome: "failed-no-retry",
        attempts: [
          { attempt: 1, outcome: "failed", failureClass: "deterministic", retryScheduled: false },
        ],
      }),
    );
  });

  it("rejects a second rebuild POST that fails before a successful replacement probe", async () => {
    const h = harness({
      rebuildPosts: [authenticatedRequest, { ...authenticatedRequest, rejectedStatus: 401 }],
    });
    await expect(h.run()).rejects.toThrow("hermes-custom-after-rebuild");
  });

  it("requires a fresh probe POST after an authenticated first POST during rebuild", async () => {
    const h = harness({ rebuildPosts: [authenticatedRequest], requests: [] });
    await expect(h.run()).rejects.toThrow("hermes-custom-after-rebuild");
    expect(h.operations).toEqual(["configure", "seed", "baseline", "rebuild", "post"]);
  });

  it.each([
    { fault: "missing", damage: (file: string) => fs.unlinkSync(file) },
    {
      fault: "oversized",
      damage: (file: string) => fs.truncateSync(file, MAX_FIXTURE_EVIDENCE_BYTES + 1),
    },
    { fault: "malformed", damage: (file: string) => fs.appendFileSync(file, "{") },
  ])("rejects $fault receipt history before the replacement turn", async ({ damage }) => {
    const progress = startTestProgress(
      "Hermes receipt history",
      ["serve compatible endpoint", "read request receipts"],
      { logLine: () => {} },
    );
    const fixture = await startFakeOpenAiCompatibleServer({ progress });
    const h = harness({ requests: [] });
    try {
      const readHistory = (rows: FakeOpenAiCompatibleRequest[]) => {
        fs.writeFileSync(fixture.requestsFile, rows.map(postHistoryRow).join(""));
        return [...fixture.requests()];
      };
      const readRequests = vi
        .fn(readHistory)
        .mockImplementationOnce(readHistory) // before the baseline turn
        .mockImplementationOnce(readHistory) // after its authenticated POST
        .mockImplementationOnce(() => {
          damage(fixture.requestsFile);
          return [...fixture.requests()];
        });
      await expect(h.run(readRequests)).rejects.toThrow("Cannot read fixture request history");
      expect(h.operations).toEqual(["configure", "seed", "baseline"]);
    } finally {
      await fixture.close();
      progress.stop();
    }
  });

  it("distinguishes an explicit hosted turn from an authenticated background POST", async () => {
    const progress = startTestProgress(
      "Hermes probe identity",
      ["serve endpoint", "read receipts"],
      {
        logLine: () => {},
      },
    );
    const fixture = await startFakeOpenAiCompatibleServer({
      progress,
      apiKey: "fixture-key",
      requireAuth: true,
      model: "custom-model",
      chatContent: "PONG",
    });
    try {
      const hostedUrl = new URL(fixture.baseUrl + "/chat/completions");
      const post = async (body: string) => {
        const response = await fetch(hostedUrl, {
          method: "POST",
          headers: { authorization: "Bearer fixture-key" },
          body,
        });
        expect(response.status).toBe(200);
        return result(0, await response.text());
      };
      const background = JSON.stringify({
        model: "custom-model",
        messages: [{ role: "user", content: "background startup" }],
      });
      let previousProbe = "";
      const execShell = vi
        .fn<SandboxClient["execShell"]>()
        .mockImplementationOnce(async (_sandbox, script) => {
          await post(background);
          previousProbe = probePayload(script);
          return post(previousProbe);
        })
        .mockImplementationOnce(async () => {
          // Background traffic can even replay the preceding turn's prompt.
          await post(previousProbe);
          // Model the explicit turn returning PONG on a different route.
          return result();
        });
      const turn = () =>
        expectHermesEndpointTurn({
          sandboxName: CUSTOM_SANDBOX,
          endpoint: fixture,
          sandbox: { execShell } as unknown as SandboxClient,
          hostedUrl,
          requireFirstChat: true,
          model: "custom-model",
          artifactName: "hosted-turn",
          redactionValues: [],
          onEvidence: vi.fn(),
        });
      await turn();
      await expect(turn()).rejects.toThrow("hosted-turn");
    } finally {
      await fixture.close();
      progress.stop();
    }
  });

  const archivedReference = "${COMPATIBLE_API_KEY}";
  it.each([
    { location: "header", headers: ["x-archived-reference", archivedReference], suffix: "" },
    {
      location: "repeated header",
      headers: ["user-agent", "fixture", "user-agent", archivedReference],
      suffix: "",
    },
    { location: "body", headers: [], suffix: "\n" + archivedReference },
  ])(
    "rejects an authenticated hosted turn with the archived reference in its $location",
    async ({ headers, suffix }) => {
      const progress = startTestProgress(
        "Hermes archived reference",
        ["serve endpoint", "read receipt"],
        {
          logLine: () => {},
        },
      );
      const fixture = await startFakeOpenAiCompatibleServer({
        progress,
        apiKey: "fixture-key",
        model: "custom-model",
        chatContent: "PONG",
        requireAuth: true,
        forbiddenMarkers: PROXY_FORBIDDEN_MARKERS,
      });
      try {
        const url = new URL(fixture.baseUrl + "/chat/completions");
        const execShell = vi.fn<SandboxClient["execShell"]>(async (_name, script) => {
          const payload = JSON.parse(probePayload(script));
          payload.messages[0].content += suffix;
          const request = http.request(url, {
            method: "POST",
            headers: [
              "Host",
              url.host,
              "Authorization",
              "Bearer fixture-key",
              "Content-Type",
              "application/json",
              ...headers,
            ],
          });
          const response = once(request, "response");
          request.end(JSON.stringify(payload));
          const [reply] = (await response) as [http.IncomingMessage];
          expect(reply.statusCode).toBe(200);
          return result(0, await text(reply));
        });
        await expect(
          expectHermesEndpointTurn({
            sandboxName: CUSTOM_SANDBOX,
            endpoint: fixture,
            sandbox: { execShell } as unknown as SandboxClient,
            hostedUrl: url,
            requireFirstChat: true,
            model: "custom-model",
            artifactName: "archived-reference",
            redactionValues: ["fixture-key"],
            onEvidence: vi.fn(),
          }),
        ).rejects.toThrow("archived-reference");
        expect(fixture.postArrivals()).toMatchObject([
          {
            method: "POST",
            path: "/v1/chat/completions",
            auth: "ok",
            model: "custom-model",
            authorizationSent: true,
            forbiddenMarkerMatches: 1,
          },
        ]);
      } finally {
        await fixture.close();
        progress.stop();
      }
    },
  );

  it("rejects a noncanonical wire path before a successful hosted POST", async () => {
    const progress = startTestProgress("Hermes chat path", ["serve endpoint", "read receipts"], {
      logLine: () => {},
    });
    const fixture = await startFakeOpenAiCompatibleServer({
      progress,
      apiKey: "fixture-key",
      requireAuth: true,
      model: "custom-model",
    });
    try {
      const url = new URL(fixture.baseUrl + "/chat/completions");
      const headers = { authorization: "Bearer fixture-key", "content-type": "application/json" };
      const execShell = vi.fn<SandboxClient["execShell"]>(async (_name, script) => {
        const body = probePayload(script);
        // Pass the wire target separately so the client does not normalize its path.
        const request = http.request(url, {
          method: "POST",
          path: "/v1/./chat/completions",
          headers,
        });
        const response = once(request, "response");
        request.end(body);
        const [reply] = await response;
        reply.resume();
        const canonical = await fetch(url, { method: "POST", headers, body });
        await canonical.text();
        return result();
      });
      await expect(
        expectHermesEndpointTurn({
          sandboxName: CUSTOM_SANDBOX,
          endpoint: fixture,
          sandbox: { execShell } as unknown as SandboxClient,
          hostedUrl: url,
          requireFirstChat: true,
          model: "custom-model",
          artifactName: "replacement",
          redactionValues: [],
          onEvidence: vi.fn(),
        }),
      ).rejects.toThrow();
      expect(fixture.postArrivals()).toMatchObject([
        { method: "POST", path: "(unsupported)", rejectedStatus: 404 },
        { method: "POST", path: "/v1/chat/completions", auth: "ok", model: "custom-model" },
      ]);
    } finally {
      await fixture.close();
      progress.stop();
    }
  });

  it("uses the first arrival when two hosted POSTs finish in reverse order", async () => {
    const progress = startTestProgress(
      "Hermes arrival order",
      ["serve endpoint", "read receipts"],
      { logLine: () => {} },
    );
    const fixture = await startFakeOpenAiCompatibleServer({
      progress,
      apiKey: "fixture-key",
      requireAuth: true,
      model: "custom-model",
      additionalModels: ["earlier-model"],
    });
    const url = new URL(fixture.baseUrl + "/chat/completions");
    const headers = { authorization: "Bearer fixture-key", "content-type": "application/json" };
    const first = http.request(url, {
      method: "POST",
      headers: { ...headers, expect: "100-continue" },
    });
    const response = once(first, "response");
    const execShell = vi.fn<SandboxClient["execShell"]>(async (_name, script) => {
      const continued = once(first, "continue");
      first.flushHeaders();
      await continued;
      const second = await fetch(url, {
        method: "POST",
        headers,
        body: probePayload(script),
      });
      await second.text();
      expect(second.status).toBe(200);
      return result();
    });
    try {
      // Return the visible PONG while the earlier request's body is still pending.
      const accepted = await expectHermesEndpointTurn({
        sandboxName: CUSTOM_SANDBOX,
        endpoint: fixture,
        sandbox: { execShell } as unknown as SandboxClient,
        hostedUrl: url,
        requireFirstChat: true,
        model: "custom-model",
        artifactName: "replacement",
        redactionValues: [],
        onEvidence: vi.fn(),
      }).then(
        () => true,
        () => false,
      );
      first.end(JSON.stringify({ model: "earlier-model" }));
      const [reply] = await response;
      reply.resume();
      expect(reply.statusCode).toBe(200);
      expect(
        fixture
          .requests()
          .filter((row) => row.method === "POST")
          .map((row) => row.model),
      ).toEqual(["custom-model", "earlier-model"]);
      expect(accepted).toBe(false);
      expect(fixture.postArrivals().map((row) => row?.model)).toEqual([
        "earlier-model",
        "custom-model",
      ]);
    } finally {
      first.destroy();
      await fixture.close();
      progress.stop();
    }
  });

  it("saves an unfinished earlier POST in the hosted teardown artifact", async ({
    onTestFinished,
  }) => {
    const progress = startTestProgress("hosted teardown", ["serve endpoint", "save receipts"], {
      logLine: () => {},
    });
    onTestFinished(() => progress.stop());
    const artifactRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-hosted-artifacts-"));
    onTestFinished(() => fs.rmSync(artifactRoot, { recursive: true, force: true }));
    const fixture = await startFakeOpenAiCompatibleServer({ progress });
    onTestFinished(() => fixture.close());
    const chat = { ...authenticatedRequest, hermesTurnDigest: evidenceDigest("replacement") };
    fs.writeFileSync(
      fixture.requestsFile,
      JSON.stringify({ postArrival: 1 }) + "\n" + postHistoryRow(chat, 1),
    );
    const artifacts = new ArtifactSink(artifactRoot);
    const filename = "hermes-hosted-rebuild-requests.json";
    await saveRequestsAndClose(fixture, artifacts, filename, "post-history");
    expect(fs.existsSync(fixture.requestsFile)).toBe(false);
    expect(JSON.parse(fs.readFileSync(artifacts.pathFor(filename), "utf8"))).toMatchObject({
      requests: [{ postSequence: 2, hermesTurnDigest: chat.hermesTurnDigest }],
      posts: [
        { postSequence: 1, status: "pending" },
        { postSequence: 2, status: "completed" },
      ],
    });
  });

  it("rejects a POST receipt missing only the forbidden-marker count", async () => {
    const progress = startTestProgress(
      "Hermes marker inspection",
      ["serve endpoint", "read receipts"],
      { logLine: () => {} },
    );
    const fixture = await startFakeOpenAiCompatibleServer({ progress });
    try {
      const response = await fetch(fixture.baseUrl + "/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "custom-model" }),
      });
      await response.text();
      expect(fixture.requests().at(-1)).toMatchObject({
        method: "POST",
        forbiddenMarkerMatches: 0,
      });
      const lines = fs.readFileSync(fixture.requestsFile, "utf8").trimEnd().split("\n");
      const receipt = JSON.parse(lines.pop()!);
      delete receipt.forbiddenMarkerMatches;
      fs.writeFileSync(fixture.requestsFile, [...lines, JSON.stringify(receipt), ""].join("\n"));
      expect(() => fixture.requests()).toThrow("Cannot read fixture request history");
    } finally {
      await fixture.close();
      progress.stop();
    }
  });

  it("rejects an invalid receipt before a successful replacement POST", async () => {
    const progress = startTestProgress(
      "Hermes receipt history",
      ["serve endpoint", "read receipts"],
      { logLine: () => {} },
    );
    const fixture = await startFakeOpenAiCompatibleServer({ progress });
    const h = harness();
    try {
      const read = vi
        .fn((rows: FakeOpenAiCompatibleRequest[]) => rows)
        .mockReturnValueOnce([])
        .mockImplementationOnce((rows) => rows)
        .mockImplementationOnce((rows) => rows) // before rebuild
        .mockImplementationOnce((rows) => rows) // before the explicit replacement probe
        .mockImplementationOnce((rows) => {
          fs.writeFileSync(
            fixture.requestsFile,
            postHistoryRow(rows[0]!, 0) + "{}\n" + postHistoryRow(rows[1]!, 1),
          );
          return [...fixture.requests()];
        });
      await expect(h.run(read)).rejects.toThrow("Cannot read fixture request history");
      expect(h.operations.at(-1)).toBe("post");
    } finally {
      await fixture.close();
      progress.stop();
    }
  });

  it.each(["requestsFile", "logFile"] as const)(
    "stops recording when %s reaches its byte limit",
    async (file) => {
      const progress = startTestProgress(
        "Hermes fixture capacity",
        ["seed request history", "check evidence limit"],
        { logLine: () => {} },
      );
      const fixture = await startFakeOpenAiCompatibleServer({ progress });
      try {
        const budget = MAX_FIXTURE_EVIDENCE_BYTES;
        const firstPost = postHistoryRow(authenticatedRequest, 0).trimEnd();
        fs.writeFileSync(fixture.requestsFile, firstPost + "\n");
        fs.writeFileSync(fixture[file], firstPost.padEnd(budget - 1, " ") + "\n");
        expect(fixture.requests()[0]).toMatchObject(authenticatedRequest);
        const sizes = () => [
          fs.statSync(fixture.requestsFile).size,
          fs.statSync(fixture.logFile).size,
        ];
        const inventory = () =>
          fetch(fixture.baseUrl + "/models").then((response) => response.text());
        await inventory();
        expect(() => fixture.requests()).toThrow();
        const exhausted = sizes();
        expect(Math.max(...exhausted)).toBeLessThanOrEqual(budget);
        expect(fs.readFileSync(fixture.requestsFile, "utf8").startsWith(firstPost)).toBe(true);
        await inventory();
        expect(sizes()).toEqual(exhausted);
        expect(() => fixture.requests()).toThrow();
      } finally {
        await fixture.close();
        progress.stop();
      }
    },
  );

  it.each([{ configure: result(1) }, { seed: result(1) }, { rebuild: result(1) }])(
    "rejects unsuccessful setup or replacement before a post-rebuild turn: %j",
    async (options) => {
      const h = harness(options);
      await expect(h.run()).rejects.toThrow();
      expect(h.operations).not.toContain("post");
    },
  );

  it.each<{ requests: FakeOpenAiCompatibleRequest[] }>([
    { requests: [] },
    { requests: [{ ...authenticatedRequest, auth: "rejected" }] },
    { requests: [{ ...authenticatedRequest, auth: "rejected" }, authenticatedRequest] },
    {
      requests: [
        { ...authenticatedRequest, hostDigest: evidenceDigest("host.openshell.internal:11434") },
        authenticatedRequest,
      ],
    },
    { requests: [{ ...authenticatedRequest, path: "/chat/completions" }, authenticatedRequest] },
    {
      requests: [
        { ...authenticatedRequest, path: "/v1/v1/chat/completions" },
        authenticatedRequest,
      ],
    },
    { requests: [{ ...authenticatedRequest, auth: "missing" }, authenticatedRequest] },
    { requests: [{ ...authenticatedRequest, authorizationSent: false }, authenticatedRequest] },
    { requests: [{ ...authenticatedRequest, model: "wrong-model" }, authenticatedRequest] },
    { requests: [{ ...authenticatedRequest, hostDigest: undefined }] },
    {
      requests: [
        { ...authenticatedRequest, hostDigest: evidenceDigest("custom-fixture.example:8443") },
      ],
    },
    { requests: [{ ...authenticatedRequest, model: "wrong-model" }] },
    { requests: [{ ...authenticatedRequest, path: "/v1/models", method: "GET" }] },
  ])(
    "rejects PONG unless the first fresh hosted chat authenticates for the selected model: %j",
    async ({ requests }) => {
      const h = harness({ requests });
      await expect(h.run()).rejects.toThrow();
      expect(h.operations).toEqual(["configure", "seed", "baseline", "rebuild", "post"]);
    },
  );

  it.each(["baseline", "replacement"] as const)(
    "rejects a valid local turn in place of the hosted %s turn",
    async (phase) => {
      const localHost = "host.openshell.internal:11434";
      const h = harness(
        phase === "baseline"
          ? { baselineHost: localHost }
          : { requests: [{ ...authenticatedRequest, hostDigest: evidenceDigest(localHost) }] },
      );
      await expect(h.run()).rejects.toThrow();
      expect(h.operations).toEqual(
        phase === "baseline"
          ? ["configure", "seed", "baseline"]
          : ["configure", "seed", "baseline", "rebuild", "post"],
      );
    },
  );

  it("accepts the hosted HTTPS authority with an explicit default port", async () => {
    const h = harness({ baselineHost: "CUSTOM-FIXTURE.EXAMPLE:443" });
    await expect(h.run()).resolves.toBeUndefined();
  });

  it.each([
    { message: { content: "", reasoning_content: "PONG" } },
    { message: { content: "No PONG available" } },
    { message: { content: "PONG" }, finish_reason: "error" },
    { message: { content: "PONG" }, hermes: { failed: true } },
    { message: { content: "PONG" }, hermes: { completed: false } },
  ])("rejects a replacement turn without a successful visible PONG: %j", async (reply) => {
    const { hermes, ...choice } = reply;
    const post = result(0, JSON.stringify({ model: "custom-model", choices: [choice], hermes }));
    await expect(harness({ post }).run()).rejects.toThrow("Hermes PONG probe");
  });

  it("stops before rebuild when the baseline PONG is only in the reasoning", async () => {
    const baseline = result(
      0,
      JSON.stringify({
        model: "custom-model",
        choices: [{ message: { reasoning: "PONG" } }],
      }),
    );
    const h = harness({ baseline });
    await expect(h.run()).rejects.toThrow("Hermes PONG probe");
    expect(h.operations).toEqual(["configure", "seed", "baseline"]);
  });

  it("does not retry a failed first replacement request", async () => {
    const h = harness({ post: { ...result(22), stderr: "__NEMOCLAW_HTTP_STATUS__=503\n" } });
    await expect(h.run()).rejects.toThrow();
    expect(h.execShell).toHaveBeenCalledTimes(2);
  });
});
