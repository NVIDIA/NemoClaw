// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveAgentInferenceApi } from "../../../src/lib/inference/config.ts";
import type { HostCliClient } from "../fixtures/clients/host.ts";
import type { SandboxClient } from "../fixtures/clients/sandbox.ts";
import { compatibleAnthropicSwitchBinding } from "../fixtures/compatible-anthropic-switch.ts";
import {
  type FakeOpenAiCompatibleRequest,
  startFakeOpenAiCompatibleServer,
} from "../fixtures/fake-openai-compatible.ts";
import { startTestProgress } from "../fixtures/progress.ts";
import { hermesApiCommand } from "../fixtures/hermes-api-command.ts";
import { DEFAULT_HOSTED_INFERENCE_MODEL } from "../fixtures/hosted-inference.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";
import {
  API_KEY_SHAPE_PATTERN,
  NVIDIA_API_KEY_SHAPE_PATTERN,
  apiKeyShapeCommand,
  cleanupHermesSwitch,
  compatibleAnthropicMetadataArgs,
  expectAuthenticatedBaselineInventoryRequest,
  expectAuthenticatedProxyResolutionRequests,
  hasAuthenticatedProxyResolutionRequest,
  hermesGatewayPid,
  hostedInstallModel,
  parseHermesGatewayPid,
  inferenceLocalMaxTokens,
  installHermes,
  mockAnthropicSwitchEnabled,
  useLocalHermesInferenceBaseline,
  openshellGatewayName,
  parseInferenceRoute,
  prepareProxyResolutionRoute,
  PROXY_RESOLUTION_PROVIDER,
  PROXY_RESOLUTION_MODEL,
  runHermesInferenceSetWithRetry,
  runHermesCliPongWithRetry,
  runHermesPongWithRetry,
  SANDBOX_NAME,
  sandboxInferenceCommand,
} from "../live/hermes-inference-switch-helpers.ts";
import {
  PUBLIC_NVIDIA_SWITCH_ATTACHMENT_EVIDENCE,
  PUBLIC_NVIDIA_SWITCH_PROVIDER,
  readPublicNvidiaSwitchAttachmentEvidence,
} from "../live/public-nvidia-switch-provider.ts";

const phaseStart = { requests: 0, posts: 0 };

function completedProxyHistory(requests: FakeOpenAiCompatibleRequest[]) {
  return {
    requestHistory: () => ({
      requests,
      posts: requests.filter((request) => request.method === "POST"),
    }),
  };
}

describe("Hermes inference switch command shape", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["123", " 123\n"])("reads one PID from a successful gateway probe: %s", (stdout) => {
    expect(parseHermesGatewayPid({ exitCode: 0, stdout })).toBe("123");
  });

  it.each([
    { exitCode: 1, stdout: "123" },
    { exitCode: 0, stdout: "" },
    { exitCode: 0, stdout: "0" },
    { exitCode: 0, stdout: "python" },
    { exitCode: 0, stdout: "123 456" },
    { exitCode: 0, stdout: "123\n456" },
  ])("rejects a failed or ambiguous gateway PID probe: %j", (probe) => {
    expect(parseHermesGatewayPid(probe)).toBeUndefined();
  });

  it.each([
    {
      gatewayRows: "123 python /opt/hermes/hermes_cli/main.py gateway run\n",
      stdout: "123\n",
      pid: "123",
    },
    {
      gatewayRows: "123 hermes.real /usr/local/bin/hermes.real gateway run\n",
      stdout: "123\n",
      pid: "123",
    },
    {
      gatewayRows:
        "123 python3.13 /usr/local/bin/hermes.real gateway run\n456 hermes.real /usr/local/bin/hermes.real gateway run\n",
      stdout: "123\n456\n",
      pid: undefined,
    },
    { gatewayRows: "123 python /opt/hermes/hermes_cli/main.py chat\n", stdout: "", pid: undefined },
  ])(
    "validates every gateway process from the actual PID probe: %j",
    async ({ gatewayRows, stdout, pid }) => {
      const execShell = vi.fn(async (_name: string, script: string) => {
        const result = spawnSync("sh", ["-c", `ps() { cat; }\n${script}`], {
          encoding: "utf8",
          input:
            gatewayRows +
            "900 runuser runuser -u gateway -- /opt/hermes/bin/hermes gateway run\n" +
            "901 sh sh -c hermes gateway run\n" +
            "902 awk awk $0 ~ /hermes/ && $0 ~ /gateway run/ { print $1 }\n",
        });
        return {
          exitCode: result.status ?? 1,
          stdout: result.stdout,
          stderr: result.stderr,
        } as ShellProbeResult;
      });
      const result = await hermesGatewayPid({ execShell } as unknown as SandboxClient, "pid-proof");
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toBe(stdout);
      expect(parseHermesGatewayPid(result)).toBe(pid);
    },
  );

  async function nativeSwitchHelpers() {
    vi.stubEnv("NEMOCLAW_E2E_USE_HOSTED_INFERENCE", "0");
    vi.stubEnv("NEMOCLAW_MODEL", undefined);
    vi.resetModules();
    return import("../live/hermes-inference-switch-helpers.ts");
  }

  function matchesApiKeyShape(line: string, pattern: string = API_KEY_SHAPE_PATTERN): boolean {
    return (
      spawnSync("grep", ["-Eq", pattern], {
        encoding: "utf8",
        input: `${line}\n`,
      }).status === 0
    );
  }

  it("preserves the requested frontend for other Hermes upstreams (#6289)", () => {
    expect(resolveAgentInferenceApi("hermes", "nvidia-prod", "openai-completions")).toBe(
      "openai-completions",
    );
  });

  it("requires the durable receipt and live sandbox attachment for native NVIDIA (#12558)", async () => {
    const openshell = vi
      .fn()
      .mockResolvedValueOnce({
        exitCode: 0,
        stderr: "",
        stdout:
          "Name: nemoclaw-nvidia-prod-v1\nId: provider-revision-1\nType: nemoclaw-nvidia-inference-v1\nResource version: 1\nCredential keys: NVIDIA_INFERENCE_API_KEY\nConfig keys: <none>\n",
      } as ShellProbeResult)
      .mockResolvedValueOnce({
        exitCode: 0,
        stderr: "",
        stdout: "nemoclaw-nvidia-prod-v1\n",
      } as ShellProbeResult);
    const evidence = await readPublicNvidiaSwitchAttachmentEvidence({
      artifactName: "native-nvidia-provider-attachment",
      env: { OPENSHELL_GATEWAY: "nemoclaw" },
      logicalProvider: PUBLIC_NVIDIA_SWITCH_PROVIDER,
      receipt: {
        schemaVersion: 1,
        profileId: "nemoclaw-nvidia-inference-v1",
        providerName: "nemoclaw-nvidia-prod-v1",
        providerId: "provider-revision-1",
      },
      sandbox: { openshell } as unknown as SandboxClient,
      sandboxName: "e2e-hm-inf-switch",
    });
    expect(evidence).toBe(PUBLIC_NVIDIA_SWITCH_ATTACHMENT_EVIDENCE);
    expect(openshell).toHaveBeenCalledTimes(2);
  });

  it("probes native NVIDIA through its sandbox-attached provider route (#12558)", () => {
    const command = sandboxInferenceCommand('{"model":"nvidia/test"}');

    expect(command).toContain("https://integrate.api.nvidia.com/v1/chat/completions");
    expect(command).toContain('AUTH_HEADER="Authorization: Bearer ${NVIDIA_INFERENCE_API_KEY}"');
    expect(command).toContain(' -H "$AUTH_HEADER"');
    expect(command).not.toContain("nemoclaw-openshell-provider");
    expect(command).not.toContain("inference.local");
  });

  it.each([
    ["absent", undefined],
    [
      "mismatched",
      {
        schemaVersion: 1,
        profileId: "nemoclaw-nvidia-inference-v1",
        providerName: "another-provider",
        providerId: "provider-revision-1",
      },
    ],
  ])("reports an %s native NVIDIA attachment receipt (#12558)", async (_label, receipt) => {
    const openshell = vi
      .fn()
      .mockResolvedValueOnce({
        exitCode: 0,
        stderr: "",
        stdout:
          "Name: nemoclaw-nvidia-prod-v1\nId: provider-revision-1\nType: nemoclaw-nvidia-inference-v1\nResource version: 1\nCredential keys: NVIDIA_INFERENCE_API_KEY\nConfig keys: <none>\n",
      } as ShellProbeResult)
      .mockResolvedValueOnce({
        exitCode: 0,
        stderr: "",
        stdout: "nemoclaw-nvidia-prod-v1\n",
      } as ShellProbeResult);
    const evidence = await readPublicNvidiaSwitchAttachmentEvidence({
      artifactName: "native-nvidia-provider-attachment",
      env: { OPENSHELL_GATEWAY: "nemoclaw" },
      logicalProvider: PUBLIC_NVIDIA_SWITCH_PROVIDER,
      receipt,
      sandbox: { openshell } as unknown as SandboxClient,
      sandboxName: "e2e-hm-inf-switch",
    });
    expect(evidence).toContain(
      "provider-id=mismatch;attachment-inspection=0;attached=true;schema=missing;profile=missing;provider=missing",
    );
  });

  it.each([
    ["http://host.openshell.internal:18766", "http://host.openshell.internal:18766/v1"],
    ["https://inference-api.nvidia.com/team/", "https://inference-api.nvidia.com/team/v1"],
    ["https://inference-api.nvidia.com/team/v1", "https://inference-api.nvidia.com/team/v1"],
    [
      "https://bedrock-runtime.us-east-1.amazonaws.com",
      "https://bedrock-runtime.us-east-1.amazonaws.com",
    ],
  ])("passes the Hermes switch CLI endpoint for %s (#6289)", async (source, expected) => {
    vi.stubEnv("NEMOCLAW_SWITCH_PROVIDER", "compatible-anthropic-endpoint");
    vi.stubEnv("NEMOCLAW_SWITCH_INFERENCE_API", "anthropic-messages");
    vi.stubEnv("NEMOCLAW_SWITCH_MOCK_ANTHROPIC", "0");
    vi.stubEnv("NEMOCLAW_SWITCH_ENDPOINT_URL", source);
    const { prepareCompatibleAnthropicSwitchBinding } = await nativeSwitchHelpers();
    const command = vi.fn().mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "provider not found",
    });
    const binding = await prepareCompatibleAnthropicSwitchBinding(
      { command } as unknown as HostCliClient,
      { add: vi.fn() },
    );
    expect(compatibleAnthropicMetadataArgs(binding?.endpointUrl ?? null)).toEqual([
      "--endpoint-url",
      expected,
      "--credential-env",
      "COMPATIBLE_ANTHROPIC_API_KEY",
    ]);
  });

  it("uses direct single-line argv for the in-sandbox API-key probe", () => {
    const command = apiKeyShapeCommand("compatible-anthropic-endpoint");
    const nativeCommand = apiKeyShapeCommand(PUBLIC_NVIDIA_SWITCH_PROVIDER);

    expect(command).toEqual(["grep", "-Eq", API_KEY_SHAPE_PATTERN, "/sandbox/.hermes/config.yaml"]);
    expect(nativeCommand).toEqual([
      "grep",
      "-Eq",
      NVIDIA_API_KEY_SHAPE_PATTERN,
      "/sandbox/.hermes/config.yaml",
    ]);
    expect([...command, ...nativeCommand].every((argument) => !/[\r\n]/u.test(argument))).toBe(
      true,
    );
  });

  it("accepts only complete sk-prefixed YAML scalars", () => {
    expect(
      ["  api_key: sk-value", '  api_key: "sk-value"', "  api_key: 'sk-value'"].every((line) =>
        matchesApiKeyShape(line),
      ),
    ).toBe(true);
    expect(
      [
        "  api_key: not-sk-value",
        "  api_key: sk-value trailing",
        '  api_key: "sk-value',
        '  api_key: sk-value"',
      ].some((line) => matchesApiKeyShape(line)),
    ).toBe(false);
  });

  it("accepts only a provider-bound reference for a native NVIDIA switch", () => {
    const reference = "openshell:resolve:env:v1_NVIDIA_INFERENCE_API_KEY";
    expect(
      [`  api_key: ${reference}`, `  api_key: "${reference}"`, `  api_key: '${reference}'`].every(
        (line) => matchesApiKeyShape(line, NVIDIA_API_KEY_SHAPE_PATTERN),
      ),
    ).toBe(true);
    expect(
      [
        "  api_key: sk-OPENSHELL-PROXY-REWRITE",
        "  api_key: nvapi-raw-key",
        "  api_key: ${NVIDIA_INFERENCE_API_KEY}",
        "  api_key: openshell:resolve:env:NVIDIA_INFERENCE_API_KEY",
        `  api_key: ${reference} trailing`,
        `  api_key: "${reference}`,
        `  api_key: ${reference}"`,
      ].some((line) => matchesApiKeyShape(line, NVIDIA_API_KEY_SHAPE_PATTERN)),
    ).toBe(false);
  });

  it("keeps initial hosted onboarding independent from the switch target", () => {
    expect(hostedInstallModel({ NEMOCLAW_SWITCH_MODEL: "mock-anthropic-model" })).toBe(
      DEFAULT_HOSTED_INFERENCE_MODEL,
    );
    expect(
      hostedInstallModel({
        NEMOCLAW_MODEL: "initial-hosted-model",
        NEMOCLAW_SWITCH_MODEL: "target-switch-model",
      }),
    ).toBe("initial-hosted-model");
  });

  it("derives the native baseline model from the install environment", async () => {
    const { env } = await nativeSwitchHelpers();
    const installEnv = env("nvapi-public-fixture-key");
    expect(hostedInstallModel(installEnv)).toBe("nvidia/nemotron-3.5-super-vl-120b-a12b");
  });

  it("keeps the public proxy-resolution credential on the public NVIDIA endpoint", async () => {
    const { prepareProxyResolutionRoute } = await nativeSwitchHelpers();
    const command = vi.fn().mockResolvedValue({
      exitCode: 0,
      stderr: "",
      stdout: "Type: openai\nCredentials: NVIDIA_INFERENCE_API_KEY\nConfig: OPENAI_BASE_URL\n",
    });
    await prepareProxyResolutionRoute({
      apiKey: "nvapi-public-fixture-key",
      host: { command } as unknown as HostCliClient,
      mockBaseline: undefined,
      redactionValues: ["nvapi-public-fixture-key"],
    });
    expect(command.mock.calls[0]).toEqual([
      "openshell",
      expect.arrayContaining([
        "provider",
        "create",
        "--credential",
        "NVIDIA_INFERENCE_API_KEY",
        "OPENAI_BASE_URL=https://integrate.api.nvidia.com/v1",
      ]),
      expect.objectContaining({
        env: expect.objectContaining({ NVIDIA_INFERENCE_API_KEY: "nvapi-public-fixture-key" }),
        redactionValues: ["nvapi-public-fixture-key"],
      }),
    ]);
  });

  it("keeps proxy-resolution evidence on a dedicated OpenAI provider", async () => {
    const command = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 0, stderr: "", stdout: "created" })
      .mockResolvedValueOnce({ exitCode: 0, stderr: "", stdout: "route synced" });

    await prepareProxyResolutionRoute({
      apiKey: "hosted-key",
      host: { command } as unknown as HostCliClient,
      mockBaseline: undefined,
      redactionValues: ["hosted-key"],
    });

    expect(PROXY_RESOLUTION_PROVIDER).not.toBe("nvidia-prod");
    expect(command.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining([
        "--name",
        PROXY_RESOLUTION_PROVIDER,
        "--type",
        "openai",
        "--credential",
        "NVIDIA_INFERENCE_API_KEY",
      ]),
    );
    expect(command.mock.calls[1]?.[1]).toEqual(
      expect.arrayContaining(["--provider", PROXY_RESOLUTION_PROVIDER]),
    );
  });

  it("uses authenticated model inventory as baseline readiness evidence", () => {
    expect(() =>
      expectAuthenticatedBaselineInventoryRequest({
        requests: () => [
          {
            auth: "ok",
            authorizationSent: true,
            bodyBytes: 0,
            method: "GET",
            path: "/v1/models",
          },
        ],
      }),
    ).not.toThrow();

    expect(() =>
      expectAuthenticatedBaselineInventoryRequest({
        requests: () => [
          {
            auth: "ok",
            authorizationSent: true,
            bodyBytes: 0,
            method: "POST",
            path: "/v1/models",
          },
        ],
      }),
    ).toThrow();
  });

  it.each([
    { count: 0, accepted: true },
    { count: 1, accepted: false },
    { count: undefined, accepted: false },
  ])("requires a clean marker inspection on proxy chat receipts: $count", ({ count, accepted }) => {
    const model = "nvidia/nemotron";
    const baseline = completedProxyHistory([
      {
        auth: "ok",
        authorizationSent: true,
        bodyBytes: 64,
        forbiddenMarkerMatches: count,
        method: "POST",
        model,
        path: "/v1/chat/completions",
      },
    ]);
    expect(hasAuthenticatedProxyResolutionRequest(baseline, phaseStart, model)).toBe(accepted);
    const verify = () => expectAuthenticatedProxyResolutionRequests(baseline, phaseStart, model);
    const assertion = accepted ? expect(verify).not : expect(verify);
    assertion.toThrow();
  });

  it("waits for every proxy POST that arrived during route setup to finish inspection", async () => {
    const progress = startTestProgress("proxy resolution", ["serve endpoint", "inspect requests"], {
      logLine: () => {},
    });
    const apiKey = "fixture-key";
    const model = PROXY_RESOLUTION_MODEL;
    const fixture = await startFakeOpenAiCompatibleServer({
      progress,
      apiKey,
      model,
      requireAuth: true,
    });
    try {
      const url = new URL(fixture.baseUrl + "/chat/completions");
      const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
      const body = JSON.stringify({ model });
      const previous = await fetch(url, { method: "POST", body });
      await previous.text();
      expect(previous.status).toBe(401);
      const first = request(url, {
        method: "POST",
        headers: { ...headers, expect: "100-continue" },
      });
      const firstReply = once(first, "response");
      const ok = { exitCode: 0, stderr: "", stdout: "" };
      const command = vi
        .fn()
        .mockResolvedValue(ok)
        .mockImplementationOnce(async () => {
          const continued = once(first, "continue");
          first.flushHeaders();
          await continued;
          return ok;
        });
      let verify: () => void;
      try {
        const phase = await prepareProxyResolutionRoute({
          apiKey,
          host: { command } as unknown as HostCliClient,
          mockBaseline: fixture,
          redactionValues: [apiKey],
        });
        verify = () =>
          expectAuthenticatedProxyResolutionRequests(fixture, phase.requestOffset, phase.model);
        const later = await fetch(url, { method: "POST", headers, body });
        await later.text();
        expect(later.status).toBe(200);
        expect(fixture.postArrivals()).toMatchObject([
          { rejectedStatus: 401 },
          undefined,
          { auth: "ok", model },
        ]);
        expect(verify).toThrow();
        expect(
          hasAuthenticatedProxyResolutionRequest(fixture, phase.requestOffset, phase.model),
        ).toBe(false);
      } finally {
        first.end(body);
        const [response] = await firstReply;
        response.resume();
      }
      expect(verify).not.toThrow();
    } finally {
      await fixture.close();
      progress.stop();
    }
  });

  it.each([
    { method: "GET", path: "/models", forbiddenMarkerMatches: 1 },
    { method: "POST", path: "/responses", rejectedStatus: 401 },
    { method: "POST", path: "/v1/chat/completions", model: "stale-model" },
  ])("rejects earlier invalid proxy traffic despite a successful chat: %j", (invalid) => {
    const valid = {
      method: "POST",
      path: "/v1/chat/completions",
      bodyBytes: 64,
      auth: "ok",
      authorizationSent: true,
      model: "selected",
      forbiddenMarkerMatches: 0,
    };
    const baseline = completedProxyHistory([{ ...valid, ...invalid }, valid]);
    expect(hasAuthenticatedProxyResolutionRequest(baseline, phaseStart, valid.model)).toBe(false);
    expect(() =>
      expectAuthenticatedProxyResolutionRequests(baseline, phaseStart, valid.model),
    ).toThrow();
  });

  it("recognizes only the requested mock Anthropic switch", () => {
    const mockAnthropic = {
      NEMOCLAW_SWITCH_PROVIDER: "compatible-anthropic-endpoint",
      NEMOCLAW_SWITCH_INFERENCE_API: "anthropic-messages",
      NEMOCLAW_SWITCH_MOCK_ANTHROPIC: "1",
    };
    expect(mockAnthropicSwitchEnabled(mockAnthropic)).toBe(true);
    expect(
      mockAnthropicSwitchEnabled({
        ...mockAnthropic,
        NEMOCLAW_SWITCH_PROVIDER: "compatible-endpoint",
      }),
    ).toBe(false);
    expect(
      mockAnthropicSwitchEnabled({ ...mockAnthropic, NEMOCLAW_SWITCH_MOCK_ANTHROPIC: "0" }),
    ).toBe(false);
    expect(mockAnthropicSwitchEnabled({})).toBe(false);
  });

  it("uses an authenticated local baseline before native NVIDIA or mock Anthropic switches", () => {
    expect(useLocalHermesInferenceBaseline({ NEMOCLAW_SWITCH_PROVIDER: "nvidia-prod" })).toBe(true);
    expect(
      useLocalHermesInferenceBaseline({
        NEMOCLAW_SWITCH_PROVIDER: "compatible-anthropic-endpoint",
        NEMOCLAW_SWITCH_INFERENCE_API: "anthropic-messages",
        NEMOCLAW_SWITCH_MOCK_ANTHROPIC: "1",
      }),
    ).toBe(true);
    expect(
      useLocalHermesInferenceBaseline({ NEMOCLAW_SWITCH_PROVIDER: "compatible-endpoint" }),
    ).toBe(false);
  });

  it("does not retry a successful Hermes response from the wrong model", async () => {
    const probeResult = (stdout: string): ShellProbeResult =>
      ({ exitCode: 0, stdout, stderr: "" }) as ShellProbeResult;
    const run = vi
      .fn()
      .mockResolvedValueOnce(
        probeResult('{"model":"baseline-model","choices":[{"message":{"content":"PONG"}}]}'),
      )
      .mockResolvedValueOnce(
        probeResult('{"model":"target-model","content":[{"type":"text","text":"PONG"}]}'),
      );
    const delay = vi.fn().mockResolvedValue(undefined);

    await expect(
      runHermesPongWithRetry({ delay, expectedModel: "target-model", run }),
    ).rejects.toThrow("Hermes PONG probe did not return a successful response");
    expect(run.mock.calls).toEqual([[1]]);
    expect(delay).not.toHaveBeenCalled();
  });

  it("rejects a successful transport response without PONG", async () => {
    const run = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: '{"model":"target-model","choices":[{"message":{"content":"OTHER"}}]}',
      stderr: "",
    } as ShellProbeResult);

    await expect(runHermesPongWithRetry({ expectedModel: "target-model", run })).rejects.toThrow(
      "Hermes PONG probe did not return a successful response",
    );
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([
    [408, "end", 22],
    [429, "end", 22],
    [503, "end", 22],
    [200, "write", 28],
  ] as const)(
    "retries an HTTP %i failure while preserving its body",
    async (status, firstResponseMethod, expectedExitCode) => {
      const failureBody =
        '{"message":"Service is not ready","type":"Service Unavailable","code":503}';
      const successBody = '{"model":"target-model","choices":[{"message":{"content":"PONG"}}]}';
      const replies = [
        { status, body: failureBody, method: firstResponseMethod },
        { status: 200, body: successBody, method: "end" as const },
      ];
      let requests = 0;
      const server = createServer((request, response) => {
        request.resume();
        const reply = replies[requests++];
        response.writeHead(reply.status, { "Content-Type": "application/json" });
        response[reply.method](reply.body);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        assert(address && typeof address !== "string", "Missing probe server address");
        const command = hermesApiCommand('{"model":"target-model"}')
          .replace("http://localhost:8642", `http://127.0.0.1:${address.port}`)
          .replace("--max-time 120", "--max-time 0.5");
        const results: ShellProbeResult[] = [];
        const delay = vi.fn().mockResolvedValue(undefined);
        const run = vi.fn(async () => {
          let result: ShellProbeResult;
          try {
            const output = await promisify(execFile)("bash", ["-c", command], {
              env: {
                ...process.env,
                NVIDIA_INFERENCE_API_KEY: "openshell:resolve:env:v1_NVIDIA_INFERENCE_API_KEY",
                NO_PROXY: "127.0.0.1",
              },
            });
            result = { ...output, exitCode: 0 } as ShellProbeResult;
          } catch (error) {
            const failed = error as { stdout: string; stderr: string; code: number };
            result = {
              stdout: failed.stdout,
              stderr: failed.stderr,
              exitCode: failed.code,
            } as ShellProbeResult;
          }
          results.push(result);
          return result;
        });
        const result = await runHermesPongWithRetry({ expectedModel: "target-model", run, delay });
        expect(results[0].exitCode).toBe(expectedExitCode);
        expect(results[0].stdout).toBe(failureBody);
        expect(results[0].stderr).toContain(`__NEMOCLAW_HTTP_STATUS__=${status}`);
        expect(result.stdout).toBe(successBody);
        expect(requests).toBe(2);
        expect(delay.mock.calls).toEqual([[5_000]]);
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );

  it("fails after three transient HTTP failures and retains the last body", async () => {
    const run = vi.fn().mockResolvedValue({
      exitCode: 22,
      stdout: '{"code":503,"message":"Service is not ready"}',
      stderr: "__NEMOCLAW_HTTP_STATUS__=503\n",
    });
    const delay = vi.fn().mockResolvedValue(undefined);
    const onEvidence = vi.fn();
    await expect(
      runHermesPongWithRetry({ expectedModel: "target-model", run, delay, onEvidence }),
    ).rejects.toThrow("Service is not ready");
    expect(run.mock.calls).toEqual([[1], [2], [3]]);
    expect(delay.mock.calls).toEqual([[5_000], [5_000]]);
    expect(onEvidence).toHaveBeenCalledWith(expect.objectContaining({ outcome: "exhausted" }));
  });

  it.each([
    [22, "401", '{"message":"Unauthorized"}'],
    [22, "403", '{"message":"Forbidden"}'],
    [22, "400", '{"message":"ECONNRESET"}'],
    [22, "503", '{"message":"denied by network policy"}'],
    [22, "503", '{"message":"invalid JSON request"}'],
    [0, "200", '{"message":"Service is not ready","code":503}'],
    [0, "200", '{"model":"wrong-model","choices":[{"message":{"content":"PONG"}}]}'],
    [0, "302", '{"model":"target-model","choices":[{"message":{"content":"PONG"}}]}'],
    [60, "000", "TLS certificate verification failed"],
    [28, "401", "Operation timed out"],
    [28, "403", "Operation timed out"],
    [28, "400", "Operation timed out"],
    [28, "200", "Unauthorized; operation timed out"],
  ])(
    "does not retry terminal HTTP evidence (exit %i, status %s)",
    async (exitCode, status, stdout) => {
      const run = vi
        .fn()
        .mockResolvedValue({ exitCode, stdout, stderr: `__NEMOCLAW_HTTP_STATUS__=${status}\n` });
      const delay = vi.fn().mockResolvedValue(undefined);
      await expect(
        runHermesPongWithRetry({ expectedModel: "target-model", run, delay }),
      ).rejects.toThrow("Hermes PONG probe did not return a successful response");
      expect(run).toHaveBeenCalledOnce();
      expect(delay).not.toHaveBeenCalled();
    },
  );

  it("retries an explicit Hermes transport failure and retains aggregate evidence", async () => {
    const transient = {
      exitCode: 1,
      stdout: "",
      stderr: "request failed: ECONNRESET",
    } as ShellProbeResult;
    const passed = {
      exitCode: 0,
      stdout: '{"model":"target-model","choices":[{"message":{"content":"PONG"}}]}',
      stderr: "",
    } as ShellProbeResult;
    const run = vi.fn().mockResolvedValueOnce(transient).mockResolvedValueOnce(passed);
    const delay = vi.fn().mockResolvedValue(undefined);
    const onEvidence = vi.fn();

    await expect(
      runHermesPongWithRetry({
        delay,
        expectedModel: "target-model",
        onEvidence,
        run,
      }),
    ).resolves.toBe(passed);
    expect(run.mock.calls).toEqual([[1], [2]]);
    expect(delay).toHaveBeenCalledWith(5_000);
    expect(onEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotence: "read-only",
        operation: "hermes-inference-switch.pong",
        outcome: "passed-after-retry",
      }),
    );
  });

  it("reports the final Hermes probe diagnostic after bounded retry exhaustion", async () => {
    const first = {
      exitCode: 1,
      stdout: "",
      stderr: "request failed: ECONNRESET",
    } as ShellProbeResult;
    const final = {
      exitCode: 1,
      stdout: "",
      stderr: "request failed: rawError=503 final gateway unavailable",
    } as ShellProbeResult;
    const run = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(final);
    const onEvidence = vi.fn();

    await expect(
      runHermesPongWithRetry({
        attempts: 2,
        delay: async () => {},
        expectedModel: "target-model",
        onEvidence,
        run,
      }),
    ).rejects.toThrow("rawError=503 final gateway unavailable");
    expect(run.mock.calls).toEqual([[1], [2]]);
    expect(onEvidence).toHaveBeenCalledWith(expect.objectContaining({ outcome: "exhausted" }));
  });

  it("does not retry mixed Hermes authentication and transport evidence", async () => {
    const terminal = {
      exitCode: 1,
      stdout: "",
      stderr: "HTTP 401 authentication failed after ECONNRESET",
    } as ShellProbeResult;
    const run = vi.fn().mockResolvedValue(terminal);
    const delay = vi.fn().mockResolvedValue(undefined);

    await expect(
      runHermesPongWithRetry({ delay, expectedModel: "target-model", run }),
    ).rejects.toThrow("Hermes PONG probe did not return a successful response");
    expect(run).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
  });

  it.each([
    "HTTP 403 authorization failed after ECONNRESET",
    "denied by network policy after timeout",
    "invalid JSON request after timeout",
  ])("does not retry terminal Hermes probe evidence: %s", async (stderr) => {
    const terminal = { exitCode: 1, stdout: "", stderr } as ShellProbeResult;
    const run = vi.fn().mockResolvedValue(terminal);
    const delay = vi.fn().mockResolvedValue(undefined);

    await expect(
      runHermesPongWithRetry({ delay, expectedModel: "target-model", run }),
    ).rejects.toThrow("Hermes PONG probe did not return a successful response");
    expect(run).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
  });

  it("retries a Hermes CLI PONG until the selected route receives it", async () => {
    const requests: FakeOpenAiCompatibleRequest[] = [];
    const baseline = completedProxyHistory(requests);
    const result = { exitCode: 0, stderr: "", stdout: "PONG\n" } as ShellProbeResult;
    const selectedRequest = {
      auth: "ok",
      authorizationSent: true,
      bodyBytes: 64,
      forbiddenMarkerMatches: 0,
      method: "POST",
      model: "selected-model",
      path: "/v1/chat/completions",
    };
    // An earlier PONG can come from the previous route before the fixture sees a POST.
    const run = vi
      .fn(async (_attempt: number) => {
        requests.push(selectedRequest);
        return result;
      })
      .mockResolvedValueOnce(result);
    const delay = vi.fn().mockResolvedValue(undefined);
    const onEvidence = vi.fn().mockResolvedValue(undefined);

    await expect(
      runHermesCliPongWithRetry({
        accept: () =>
          hasAuthenticatedProxyResolutionRequest(baseline, phaseStart, "selected-model"),
        delay,
        onEvidence,
        run,
      }),
    ).resolves.toBe(result);
    expect(requests).toEqual([selectedRequest]);
    expect(run.mock.calls).toEqual([[1], [2]]);
    expect(delay).toHaveBeenCalledOnce();
    expect(delay).toHaveBeenCalledWith(5_000);
    expect(onEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "hermes-inference-switch.cli-pong",
        outcome: "passed-after-retry",
        attempts: [
          expect.objectContaining({
            attempt: 1,
            failureClass: "transient-external",
            retryScheduled: true,
          }),
          expect.objectContaining({ attempt: 2, outcome: "passed", retryScheduled: false }),
        ],
      }),
    );
  });

  it.each(
    (
      [
        ["authentication failed", "authentication"],
        ["invalid credential", "authentication"],
        ["invalid API key", "authentication"],
        ["authorization failed", "authorization"],
        ["denied by network policy", "policy-denial"],
        ["malformed request", "malformed-input"],
      ] as const
    ).flatMap(([message, failureClass]) => [
      ["accepted route", message, true, failureClass] as const,
      ["pending route", message, false, failureClass] as const,
    ]),
  )(
    "does not accept or retry a CLI PONG with %s and %s",
    async (_routeState, message, accepted, failureClass) => {
      const result = { exitCode: 0, stderr: message, stdout: "PONG\n" } as ShellProbeResult;
      const run = vi.fn().mockResolvedValue(result);
      const delay = vi.fn().mockResolvedValue(undefined);
      const onEvidence = vi.fn().mockResolvedValue(undefined);

      await expect(
        runHermesCliPongWithRetry({ accept: () => accepted, delay, onEvidence, run }),
      ).resolves.toBe(result);
      expect(run).toHaveBeenCalledOnce();
      expect(delay).not.toHaveBeenCalled();
      expect(onEvidence).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: "failed-no-retry",
          attempts: [expect.objectContaining({ failureClass, retryScheduled: false })],
        }),
      );
    },
  );

  it("parses exact provider and model values from an inference route", () => {
    expect(
      parseInferenceRoute(
        "Gateway inference:\n  Provider: nvidia-prod\n  Model: nvidia/nemotron-3-super-120b-a12b\n",
      ),
    ).toEqual({
      provider: "nvidia-prod",
      model: "nvidia/nemotron-3-super-120b-a12b",
    });
  });

  it("parses Provider and Model labels wrapped in OpenShell ANSI styling", () => {
    expect(
      parseInferenceRoute(
        "Gateway inference:\n  \u001b[2mProvider:\u001b[0m \u001b[36mcompatible-endpoint\u001b[0m\n  \u001b[2mModel:\u001b[0m \u001b[36mnvidia/nvidia/nemotron-3-super-120b-a12b\u001b[0m\n",
      ),
    ).toEqual({
      provider: "compatible-endpoint",
      model: "nvidia/nvidia/nemotron-3-super-120b-a12b",
    });
  });

  it("keeps the Anthropic direct probe within the frozen E2E token budget", () => {
    expect(inferenceLocalMaxTokens("anthropic-messages")).toBe(32);
    expect(inferenceLocalMaxTokens("openai-completions")).toBe(100);
  });

  it("discards failed onboarding state before an install attempt", async () => {
    const command = vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", stdout: "" });
    await installHermes({ command } as unknown as HostCliClient, "hosted-key");

    expect(command.mock.calls[0]?.[1]).toEqual([
      "install.sh",
      "--non-interactive",
      "--fresh",
      "--yes-i-accept-third-party-software",
    ]);
  });

  it("passes an authenticated local baseline only to the requested install", async () => {
    const command = vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", stdout: "" });
    const baselineEnv = {
      COMPATIBLE_API_KEY: "fixture-key",
      NEMOCLAW_ENDPOINT_URL: "http://127.0.0.1:34567/v1",
      NEMOCLAW_MODEL: "fixture-model",
      NEMOCLAW_PROVIDER: "custom",
    };

    await installHermes({ command } as unknown as HostCliClient, "fixture-key", baselineEnv);

    expect(command.mock.calls[0]?.[2]).toMatchObject({
      env: baselineEnv,
      redactionValues: ["fixture-key"],
    });
  });

  it("resets the sandbox and gateway before each isolated attempt", async () => {
    const command = vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", stdout: "" });
    const openshell = vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", stdout: "" });

    await cleanupHermesSwitch(
      { command } as unknown as HostCliClient,
      { openshell } as unknown as SandboxClient,
    );

    expect(command.mock.calls[0]?.[1]).toEqual([
      expect.stringContaining("nemoclaw.js"),
      SANDBOX_NAME,
      "destroy",
      "--yes",
      "--cleanup-gateway",
    ]);
    expect(openshell.mock.calls.map(([args]) => args)).toEqual([
      ["sandbox", "delete", SANDBOX_NAME],
    ]);
  });

  it("passes the configured OpenShell gateway to cleanup", async () => {
    vi.stubEnv("OPENSHELL_GATEWAY", "alternate-gateway");
    const command = vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", stdout: "" });
    const openshell = vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", stdout: "" });

    await cleanupHermesSwitch(
      { command } as unknown as HostCliClient,
      { openshell } as unknown as SandboxClient,
    );

    expect(openshellGatewayName()).toBe("alternate-gateway");
    expect(command.mock.calls[0]?.[2]).toMatchObject({
      env: { OPENSHELL_GATEWAY: "alternate-gateway" },
    });
  });

  it("keeps a transient route verification exhaustion failed", async () => {
    const command = vi.fn().mockResolvedValueOnce({
      exitCode: 1,
      stderr: "failed to verify inference endpoint: failed to connect",
      stdout: "",
    });
    const writeJson = vi.fn().mockResolvedValue("inference-switch-retry-evidence.json");
    const compatibleBinding = compatibleAnthropicSwitchBinding(
      "http://host.openshell.internal:18766/v1",
      { COMPATIBLE_ANTHROPIC_API_KEY: "switch-key" },
    );

    await expect(
      runHermesInferenceSetWithRetry(
        { command } as unknown as HostCliClient,
        ["hosted-key", compatibleBinding.credentialValue],
        compatibleAnthropicMetadataArgs(compatibleBinding.endpointUrl),
        {
          artifacts: { writeJson },
          attempts: 1,
          compatibleBinding,
          delay: async () => {},
        },
      ),
    ).resolves.toMatchObject({ exitCode: 1 });

    expect(command.mock.calls[0]?.[1]).not.toContain("--no-verify");
    expect(command).toHaveBeenCalledOnce();
    expect(command.mock.calls[0]?.[2]).toMatchObject({
      env: { COMPATIBLE_ANTHROPIC_API_KEY: "switch-key" },
      redactionValues: ["hosted-key", "switch-key"],
    });
    expect(command.mock.calls[0]?.[2]?.env).not.toHaveProperty("NVIDIA_INFERENCE_API_KEY");
    expect(writeJson).toHaveBeenCalledWith(
      "inference-switch-retry-evidence.json",
      expect.objectContaining({ outcome: "exhausted" }),
    );
  });

  it("retains recovered route verification evidence", async () => {
    const command = vi
      .fn()
      .mockResolvedValueOnce({
        exitCode: 1,
        stderr: "failed to verify inference endpoint: timeout",
        stdout: "",
      })
      .mockResolvedValueOnce({ exitCode: 0, stderr: "", stdout: "route synced" });
    const writeJson = vi.fn().mockResolvedValue("inference-switch-retry-evidence.json");

    await expect(
      runHermesInferenceSetWithRetry({ command } as unknown as HostCliClient, ["hosted-key"], [], {
        artifactNamePrefix: "hermes-inference-set-after-cli",
        artifacts: { writeJson },
        attempts: 2,
        delay: async () => {},
      }),
    ).resolves.toMatchObject({ exitCode: 0 });

    expect(command).toHaveBeenCalledTimes(2);
    expect(command.mock.calls[0]?.[2]?.artifactName).toBe("hermes-inference-set-after-cli-1");
    expect(command.mock.calls[1]?.[2]?.artifactName).toBe("hermes-inference-set-after-cli-2");
    expect(writeJson).toHaveBeenCalledWith(
      "inference-switch-retry-evidence.json",
      expect.objectContaining({ outcome: "passed-after-retry" }),
    );
  });

  it("passes the public NVIDIA credential only to the native provider switch", async () => {
    const command = vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", stdout: "route synced" });

    await runHermesInferenceSetWithRetry(
      { command } as unknown as HostCliClient,
      ["nvapi-hosted-key"],
      [],
      {
        attempts: 1,
        publicNvidiaApiKey: "nvapi-hosted-key",
      },
    );

    expect(command).toHaveBeenCalledOnce();
    expect(command.mock.calls[0]?.[2]).toMatchObject({
      env: { NVIDIA_INFERENCE_API_KEY: "nvapi-hosted-key" },
      redactionValues: ["nvapi-hosted-key"],
    });
  });
});
