// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_CLOUD_MODEL,
  resolveAgentInferenceApi,
} from "../../../src/lib/inference/config.ts";
import { NVIDIA_HOSTED_NATIVE_ENDPOINT } from "../../../src/lib/inference/native-nvidia/index.ts";
import { NATIVE_NVIDIA_AUTH_HEADER_SCRIPT } from "../../../src/lib/inference/native-nvidia/contract.ts";
import { execTimeout } from "../../helpers/timeouts.ts";
import { buildAvailabilityProbeEnv } from "../fixtures/availability-env.ts";
import { withDiscordEnrollmentFixture } from "../fixtures/discord-enrollment-env.ts";
import { hermesNvidiaRecoveryProbe } from "../fixtures/hermes-nvidia-recovery.ts";
import type { HostCliClient } from "../fixtures/clients/host.ts";
import { assertExitZero as expectExitZero, resultText } from "../fixtures/clients/index.ts";
import {
  type SandboxClient,
  trustedSandboxShellScript,
  validateSandboxName,
} from "../fixtures/clients/sandbox.ts";
import {
  type CompatibleAnthropicSwitchBinding,
  compatibleAnthropicMockEndpointUrl,
  compatibleAnthropicSwitchBinding,
  compatibleAnthropicSwitchEnv,
  requireCompatibleAnthropicProviderAbsent,
} from "../fixtures/compatible-anthropic-switch.ts";
import { expect } from "../fixtures/e2e-test.ts";
import { evidenceDigest } from "../lib/fake-openai-evidence.mts";
import type {
  FakeOpenAiCompatibleRequest,
  FakeOpenAiCompatibleServer,
} from "../fixtures/fake-openai-compatible.ts";
import {
  DEFAULT_HOSTED_INFERENCE_BASE_URL,
  DEFAULT_HOSTED_INFERENCE_MODEL,
} from "../fixtures/hosted-inference.ts";
import {
  closeServer,
  writeJsonResponse as jsonResponse,
  writeSseEvents,
} from "../fixtures/http-protocol.ts";
import {
  inferenceResponseModel,
  inferenceSetAttemptCount,
  type InferenceSwitchRetryArtifactSink,
  runInferenceSetWithRetry,
  writeInferenceSwitchRetryEvidence,
} from "../fixtures/inference-switch-retry.ts";
import { CLI_ENTRYPOINT, REPO_ROOT } from "../fixtures/paths.ts";
import {
  runBoundedRetry,
  type RetryEvidence,
  type RetryFailureClass,
} from "../../../tools/e2e/retry-evidence.mts";
import type { TestProgress } from "../fixtures/progress.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";
import { stripAnsi } from "./json-envelope.ts";
import { isTransientProviderValidationFailure } from "./network-policy-transient-provider.ts";
import {
  acceptedSwitchResponseModels,
  PUBLIC_NVIDIA_SWITCH_MODEL,
  PUBLIC_NVIDIA_SWITCH_PROVIDER,
} from "./public-nvidia-switch-provider.ts";

export { REPO_ROOT };

export const CLI = CLI_ENTRYPOINT;
export const SANDBOX_NAME = process.env.NEMOCLAW_SANDBOX_NAME ?? "e2e-hm-inf-switch";
validateSandboxName(SANDBOX_NAME);
const USE_COMPATIBLE_HOSTED = process.env.NEMOCLAW_E2E_USE_HOSTED_INFERENCE === "1";
export const SWITCH_PROVIDER =
  process.env.NEMOCLAW_SWITCH_PROVIDER ?? PUBLIC_NVIDIA_SWITCH_PROVIDER;
export const SWITCH_MODEL = process.env.NEMOCLAW_SWITCH_MODEL ?? PUBLIC_NVIDIA_SWITCH_MODEL;
export const SWITCH_API = process.env.NEMOCLAW_SWITCH_INFERENCE_API ?? "openai-completions";
export const RUNTIME_SWITCH_API =
  resolveAgentInferenceApi("hermes", SWITCH_PROVIDER, SWITCH_API) ?? SWITCH_API;
const SWITCH_MOCK_PORT = Number.parseInt(process.env.NEMOCLAW_SWITCH_MOCK_PORT ?? "0", 10);
const INSTALL_ATTEMPTS = process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true" ? 3 : 1;
export const PROXY_RESOLUTION_PROVIDER = "hermes-proxy-resolution-e2e";
export const PROXY_RESOLUTION_MODEL = "nvidia/nemotron-proxy-resolution-e2e";
export const PROXY_FORBIDDEN_MARKERS = [
  "openshell:resolve:env:",
  "sk-OPENSHELL-PROXY-REWRITE",
] as const;

interface MockCompatibleAnthropicProvider {
  endpointUrl: string;
  close(): Promise<void>;
}

export function compatibleAnthropicMetadataArgs(endpointUrl: string | null): string[] {
  return endpointUrl
    ? ["--endpoint-url", endpointUrl, "--credential-env", "COMPATIBLE_ANTHROPIC_API_KEY"]
    : [];
}

export function openAiSurfaceEndpointUrl(endpointUrl: string): string {
  const trimmed = endpointUrl.replace(/\/+$/u, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

export function mockAnthropicSwitchEnabled(runtimeEnv: NodeJS.ProcessEnv = process.env): boolean {
  return (
    (runtimeEnv.NEMOCLAW_SWITCH_PROVIDER ?? SWITCH_PROVIDER) === "compatible-anthropic-endpoint" &&
    (runtimeEnv.NEMOCLAW_SWITCH_INFERENCE_API ?? SWITCH_API) === "anthropic-messages" &&
    runtimeEnv.NEMOCLAW_SWITCH_MOCK_ANTHROPIC === "1"
  );
}

export function useLocalHermesInferenceBaseline(
  runtimeEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    (runtimeEnv.NEMOCLAW_SWITCH_PROVIDER ?? SWITCH_PROVIDER) === PUBLIC_NVIDIA_SWITCH_PROVIDER ||
    mockAnthropicSwitchEnabled(runtimeEnv)
  );
}

export function expectAuthenticatedBaselineInventoryRequest(
  baseline: Pick<FakeOpenAiCompatibleServer, "requests"> | undefined,
): void {
  if (!baseline) return;
  expect(baseline.requests()).toContainEqual(
    expect.objectContaining({
      auth: "ok",
      authorizationSent: true,
      method: "GET",
      path: "/v1/models",
    }),
  );
}

type ProxyResolutionOffset = { requests: number; posts: number };

type ProxyResolutionFixture = Pick<FakeOpenAiCompatibleServer, "requestHistory">;

function proxyResolutionPhase(baseline: ProxyResolutionFixture, offset: ProxyResolutionOffset) {
  const history = baseline.requestHistory();
  const posts = history.posts.slice(offset.posts);
  const markedNonPosts = history.requests
    .slice(offset.requests)
    .filter((request) => request.method !== "POST" && (request.forbiddenMarkerMatches ?? 0) > 0);
  const invalidPosts = posts.filter(
    (request) =>
      request?.method !== "POST" ||
      !["/v1/chat/completions", "/chat/completions"].includes(request.path) ||
      request.rejectedStatus !== undefined ||
      request.forbiddenMarkerMatches !== 0,
  );
  return { posts, invalid: [...markedNonPosts, ...invalidPosts] };
}

export function hasAuthenticatedProxyResolutionRequest(
  baseline: ProxyResolutionFixture | undefined,
  offset: ProxyResolutionOffset,
  expectedModel: string,
): boolean {
  if (!baseline) return true;
  const { posts, invalid } = proxyResolutionPhase(baseline, offset);
  return (
    invalid.length === 0 &&
    posts.length > 0 &&
    posts.every(
      (request) =>
        request?.auth === "ok" &&
        request.authorizationSent === true &&
        request.model === expectedModel,
    )
  );
}

export function expectAuthenticatedProxyResolutionRequests(
  baseline: ProxyResolutionFixture | undefined,
  offset: ProxyResolutionOffset,
  expectedModel: string,
): void {
  if (!baseline) return;
  const { posts, invalid } = proxyResolutionPhase(baseline, offset);
  expect(invalid, "Pending, rejected, misrouted or marker-bearing proxy traffic").toEqual([]);
  expect(posts.length, "Proxy chat POSTs since route setup").toBeGreaterThan(0);
  for (const request of posts) {
    expect(request).toMatchObject({
      auth: "ok",
      authorizationSent: true,
      model: expectedModel,
    });
  }
}

export function hostedInstallModel(runtimeEnv: NodeJS.ProcessEnv = process.env): string {
  return (
    runtimeEnv.NEMOCLAW_MODEL ?? runtimeEnv.NEMOCLAW_COMPAT_MODEL ?? DEFAULT_HOSTED_INFERENCE_MODEL
  );
}

export function openshellGatewayName(runtimeEnv: NodeJS.ProcessEnv = process.env): string {
  return runtimeEnv.OPENSHELL_GATEWAY ?? "nemoclaw";
}

export function env(apiKey?: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    ...buildAvailabilityProbeEnv(),
    NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
    NEMOCLAW_AGENT: "hermes",
    NEMOCLAW_NON_INTERACTIVE: "1",
    NEMOCLAW_RECREATE_SANDBOX: "1",
    NEMOCLAW_SANDBOX_NAME: SANDBOX_NAME,
    OPENSHELL_GATEWAY: openshellGatewayName(),
  };
  apiKey &&
    Object.assign(out, {
      NVIDIA_INFERENCE_API_KEY: apiKey,
      NEMOCLAW_PROVIDER: "build",
      NEMOCLAW_MODEL: process.env.NEMOCLAW_MODEL ?? DEFAULT_CLOUD_MODEL,
    });
  USE_COMPATIBLE_HOSTED &&
    apiKey &&
    Object.assign(out, {
      COMPATIBLE_API_KEY: apiKey,
      NEMOCLAW_MODEL: hostedInstallModel(),
      NEMOCLAW_COMPAT_MODEL: hostedInstallModel(),
      NEMOCLAW_ENDPOINT_URL:
        process.env.NEMOCLAW_ENDPOINT_URL ?? "https://inference-api.nvidia.com/v1",
      NEMOCLAW_PREFERRED_API: process.env.NEMOCLAW_PREFERRED_API ?? "openai-completions",
      NEMOCLAW_PROVIDER: "custom",
    });
  return { ...out, ...extra };
}

export async function expectOpenAiProvider(
  host: HostCliClient,
  providerName: string,
  credentialEnv: string,
): Promise<void> {
  const provider = await host.command(
    "openshell",
    ["provider", "get", "-g", "nemoclaw", providerName],
    {
      artifactName: `${providerName}-openai-provider-metadata`,
      env: env(),
      timeoutMs: 30_000,
    },
  );
  const output = resultText(provider);
  expect(provider.exitCode, output).toBe(0);
  const plain = stripAnsi(output);
  expect(plain).toMatch(/^\s*Type:\s*openai\s*$/imu);
  expect(plain).toContain(credentialEnv);
  expect(plain).toContain("OPENAI_BASE_URL");
}

export async function prepareProxyResolutionRoute({
  apiKey,
  host,
  mockBaseline,
  redactionValues,
}: {
  apiKey: string;
  host: HostCliClient;
  mockBaseline: FakeOpenAiCompatibleServer | undefined;
  redactionValues: string[];
}): Promise<{ model: string; requestOffset: ProxyResolutionOffset }> {
  const endpoint =
    mockBaseline?.baseUrl ??
    (USE_COMPATIBLE_HOSTED
      ? (process.env.NEMOCLAW_ENDPOINT_URL ?? DEFAULT_HOSTED_INFERENCE_BASE_URL)
      : NVIDIA_HOSTED_NATIVE_ENDPOINT);
  const model = mockBaseline ? PROXY_RESOLUTION_MODEL : SWITCH_MODEL;
  const history = mockBaseline?.requestHistory();
  const requestOffset = {
    requests: history?.requests.length ?? 0,
    posts: history?.posts.length ?? 0,
  };

  const registered = await host.command(
    "openshell",
    [
      "provider",
      "create",
      "-g",
      "nemoclaw",
      "--name",
      PROXY_RESOLUTION_PROVIDER,
      "--type",
      "openai",
      "--credential",
      "NVIDIA_INFERENCE_API_KEY",
      "--config",
      `OPENAI_BASE_URL=${endpoint}`,
    ],
    {
      artifactName: "register-proxy-resolution-provider",
      env: env(undefined, { NVIDIA_INFERENCE_API_KEY: apiKey }),
      redactionValues,
      timeoutMs: 120_000,
    },
  );
  expect(registered.exitCode, resultText(registered)).toBe(0);

  const setRoute = await host.command(
    "node",
    [
      CLI,
      "inference",
      "set",
      "--provider",
      PROXY_RESOLUTION_PROVIDER,
      "--model",
      model,
      "--no-verify",
    ],
    {
      artifactName: "set-proxy-resolution-route",
      env: env(),
      redactionValues,
      timeoutMs: 180_000,
    },
  );
  expect(setRoute.exitCode, resultText(setRoute)).toBe(0);
  return { model, requestOffset };
}

export async function preCleanBestEffort(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch {}
}

export function parseHermesModelBlock(text: string): Record<string, string> {
  const model: Record<string, string> = {};
  let inModel = false;
  for (const line of text.split(/\r?\n/u)) {
    const entersModel = /^model:\s*$/u.test(line);
    entersModel && (inModel = true);
    if (entersModel) continue;
    if (inModel && /^[A-Za-z0-9_-]+:/u.test(line)) break;
    const match = inModel ? line.match(/^\s+([A-Za-z0-9_-]+):\s*(.*?)\s*$/u) : null;
    match && (model[match[1]] = match[2].replace(/^['"]|['"]$/gu, ""));
  }
  return model;
}

export function parseInferenceRoute(text: string): { provider: string; model: string } {
  const plain = stripAnsi(text);
  const provider = plain.match(/^\s*Provider:\s*(.*?)\s*$/mu)?.[1]?.trim() ?? "";
  const model = plain.match(/^\s*Model:\s*(.*?)\s*$/mu)?.[1]?.trim() ?? "";
  return { provider, model };
}

export function chatContent(raw: string): string {
  const parsed = JSON.parse(raw) as {
    choices?: Array<{ message?: Record<string, unknown> }>;
    content?: Array<{ text?: unknown }>;
  };
  const anthropicText = parsed.content?.find((part) => typeof part.text === "string")?.text;
  const message = parsed.choices?.[0]?.message ?? {};
  const values = [anthropicText, message.content, message.reasoning_content, message.reasoning];
  return (
    values
      .find((value): value is string => typeof value === "string" && value.trim().length > 0)
      ?.trim() ?? ""
  );
}

function hasHermesPong(raw: string, requireVisiblePong = false): boolean {
  if (!requireVisiblePong) return /PONG/iu.test(chatContent(raw));

  const response = JSON.parse(raw) as {
    choices?: Array<{ message?: { content?: unknown }; finish_reason?: string }>;
    hermes?: { completed?: boolean; failed?: boolean };
  };
  const choice = response.choices?.[0];
  const content = choice?.message?.content;
  return (
    typeof content === "string" &&
    content.trim() === "PONG" &&
    choice?.finish_reason !== "error" &&
    response.hermes?.failed !== true &&
    response.hermes?.completed !== false
  );
}

const TERMINAL_HERMES_PROBE_RE =
  /authentication failed|authorization failed|unauthorized|forbidden|HTTP 40[13]\b|\b40[13]\b|denied by network policy|network policy denied|policy (?:update |validation )?failed|malformed|invalid (?:credential|api[_ -]?key|request|json)/iu;
const TRANSIENT_HERMES_PROBE_RE =
  /ECONNREFUSED|EAI_AGAIN|ECONNRESET|ETIMEDOUT|timed? out|gateway unavailable|network connection error|DNS error|fetch failed|inference service unavailable|rawError=503/iu;

function hermesProbeHttpStatus(result: ShellProbeResult): string | undefined {
  return result.stderr.match(/(?:^|\n)__NEMOCLAW_HTTP_STATUS__=(\d{3})\s*$/u)?.[1];
}

function hermesProbeFailureClass(result: ShellProbeResult): RetryFailureClass {
  const output = resultText(result);
  if (
    /authentication failed|unauthorized|HTTP 401\b|\b401\b|invalid (?:credential|api[_ -]?key)/iu.test(
      output,
    )
  ) {
    return "authentication";
  }
  if (/authorization failed|forbidden|HTTP 403\b|\b403\b/iu.test(output)) {
    return "authorization";
  }
  if (
    /denied by network policy|network policy denied|policy (?:update |validation )?failed/iu.test(
      output,
    )
  ) {
    return "policy-denial";
  }
  if (/malformed|invalid (?:request|json)/iu.test(output)) return "malformed-input";
  // curl writes the final status to stderr separately from the untrusted response body.
  const httpStatus = hermesProbeHttpStatus(result);
  if (result.exitCode === 22 && httpStatus && /^(408|429|5[0-9]{2})$/u.test(httpStatus)) {
    return "transient-external";
  }
  if (
    result.exitCode !== 0 &&
    (!httpStatus || httpStatus === "000" || (httpStatus === "200" && result.exitCode === 28)) &&
    !TERMINAL_HERMES_PROBE_RE.test(output) &&
    TRANSIENT_HERMES_PROBE_RE.test(output)
  ) {
    return "transient-external";
  }
  return "deterministic";
}

interface HermesProbeRetryOptions {
  attempts?: number;
  delay?: (milliseconds: number) => Promise<void>;
  onEvidence?: (evidence: RetryEvidence) => Promise<void> | void;
}

export async function runHermesPongWithRetry(
  options: HermesProbeRetryOptions & {
    expectedModel: string;
    requireVisiblePong?: boolean;
    run: (attempt: number) => Promise<ShellProbeResult>;
  },
): Promise<ShellProbeResult> {
  const execution = await runBoundedRetry({
    operation: "hermes-inference-switch.pong",
    owner: "inference-provider",
    idempotence: "read-only",
    maxAttempts: options.attempts ?? 3,
    delayMs: 5_000,
    onEvidence: options.onEvidence,
    run: async (attempt) => {
      const result = await options.run(attempt);
      let passed = false;
      const httpStatus = hermesProbeHttpStatus(result);
      if (result.exitCode === 0 && (!httpStatus || httpStatus === "200")) {
        try {
          passed =
            acceptedSwitchResponseModels(options.expectedModel).includes(
              inferenceResponseModel(result.stdout),
            ) && hasHermesPong(result.stdout, options.requireVisiblePong);
        } catch {}
      }
      return { passed, result };
    },
    sleep: options.delay,
    classify: (value, error) => {
      if (error !== undefined || !value) {
        return { outcome: "failed", failureClass: "deterministic" };
      }
      if (value.passed) return { outcome: "passed" };
      return { outcome: "failed", failureClass: hermesProbeFailureClass(value.result) };
    },
  });
  if (execution.outcome === "failed") {
    const diagnostic = execution.value && resultText(execution.value.result).trim();
    throw new Error(
      `Hermes PONG probe did not return a successful response from the selected model.${diagnostic ? `\n${diagnostic}` : ""}`,
    );
  }
  if (execution.value) return execution.value.result;
  throw new Error("Hermes live probe completed without an attempt result.");
}

/** Real Hermes gateway requests must reach the authenticated configured endpoint. */
export async function expectHermesEndpointTurn(
  options: {
    sandbox: SandboxClient;
    model: string;
    artifactName: string;
    redactionValues: string[];
    onEvidence: NonNullable<HermesProbeRetryOptions["onEvidence"]>;
  } & (
    | {
        requireFirstChat: true;
        rebuildPostOffset?: number;
        hostedUrl: URL;
        endpoint: Pick<FakeOpenAiCompatibleServer, "postArrivals">;
      }
    | {
        requireFirstChat?: false;
        hostedUrl?: undefined;
        endpoint: Pick<FakeOpenAiCompatibleServer, "requests">;
      }
  ),
): Promise<void> {
  const offset = options.requireFirstChat
    ? options.endpoint.postArrivals().length
    : options.endpoint.requests().length;
  const turnId = options.requireFirstChat ? randomBytes(16).toString("hex") : undefined;
  const instruction = "Reply with exactly one word: PONG";
  const payload = JSON.stringify({
    model: options.model,
    messages: [
      { role: "user", content: turnId ? `hermes-turn-${turnId}\n${instruction}` : instruction },
    ],
    max_tokens: 100,
  });
  await runHermesPongWithRetry({
    expectedModel: options.model,
    requireVisiblePong: options.requireFirstChat,
    attempts: options.requireFirstChat ? 1 : undefined,
    onEvidence: options.onEvidence,
    run: (attempt) =>
      options.sandbox.execShell(
        SANDBOX_NAME,
        trustedSandboxShellScript(hermesApiCommand(payload)),
        {
          artifactName: `${options.artifactName}-${attempt}`,
          env: env(),
          redactionValues: options.redactionValues,
          timeoutMs: 150_000,
        },
      ),
  });
  const hosted = options.hostedUrl;
  const matches = (request: FakeOpenAiCompatibleRequest | undefined) =>
    request !== undefined &&
    request.method === "POST" &&
    request.path === "/v1/chat/completions" &&
    request.rejectedStatus === undefined &&
    request.auth === "ok" &&
    request.model === options.model &&
    (!hosted ||
      (request.authorizationSent === true &&
        request.forbiddenMarkerMatches === 0 &&
        (request.hostDigest === evidenceDigest(hosted.host) ||
          (!hosted.port && request.hostDigest === evidenceDigest(`${hosted.hostname}:443`)))));

  let reachedEndpoint: boolean;
  if (options.requireFirstChat) {
    const arrivals = options.endpoint.postArrivals();
    const fresh = arrivals.slice(offset);
    const turnDigest = evidenceDigest(turnId);
    const probe = fresh.findIndex((request) => request?.hermesTurnDigest === turnDigest);
    // Startup may overlap the probe. Every arrival through the probe's receipt must qualify.
    reachedEndpoint =
      (options.rebuildPostOffset === undefined || matches(arrivals[options.rebuildPostOffset])) &&
      probe >= 0 &&
      fresh.slice(0, probe + 1).every(matches);
  } else {
    reachedEndpoint = options.endpoint.requests().slice(offset).some(matches);
  }
  expect(reachedEndpoint, options.artifactName).toBe(true);
}

export async function runHermesCliPongWithRetry(
  options: HermesProbeRetryOptions & {
    accept?: (result: ShellProbeResult, attempt: number) => boolean;
    run: (attempt: number) => Promise<ShellProbeResult>;
  },
): Promise<ShellProbeResult> {
  const execution = await runBoundedRetry({
    operation: "hermes-inference-switch.cli-pong",
    owner: "inference-provider",
    idempotence: "read-only",
    maxAttempts: options.attempts ?? 3,
    delayMs: 5_000,
    onEvidence: options.onEvidence,
    run: async (attempt) => {
      const result = await options.run(attempt);
      const pong = result.exitCode === 0 && /\bPONG\b/iu.test(result.stdout);
      const selectedRouteAccepted = pong && (options.accept?.(result, attempt) ?? true);
      return {
        passed: selectedRouteAccepted,
        result,
        selectedRoutePending: pong && !selectedRouteAccepted,
      };
    },
    sleep: options.delay,
    classify: (value, error) => {
      if (error !== undefined || !value) {
        return { outcome: "failed", failureClass: "deterministic" };
      }
      const failureClass = hermesProbeFailureClass(value.result);
      if (failureClass !== "deterministic") return { outcome: "failed", failureClass };
      if (value.passed) return { outcome: "passed" };
      if (value.selectedRoutePending) {
        return { outcome: "failed", failureClass: "transient-external" };
      }
      return { outcome: "failed", failureClass };
    },
  });
  if (execution.value) return execution.value.result;
  throw new Error("Hermes CLI probe completed without an attempt result.");
}

export async function cleanupHermesSwitch(
  host: HostCliClient,
  sandbox: SandboxClient,
): Promise<void> {
  await preCleanBestEffort(() =>
    host.command("node", [CLI, SANDBOX_NAME, "destroy", "--yes", "--cleanup-gateway"], {
      artifactName: "cleanup-nemoclaw-destroy",
      env: env(),
      timeoutMs: 120_000,
    }),
  );
  await preCleanBestEffort(() =>
    sandbox.openshell(["sandbox", "delete", SANDBOX_NAME], {
      artifactName: "cleanup-openshell-delete",
      env: env(),
      timeoutMs: 60_000,
    }),
  );
}

function sseResponse(res: http.ServerResponse, events: Array<[string, unknown]>): void {
  writeSseEvents(res, events);
}

function openAiSseResponse(res: http.ServerResponse, chunks: unknown[]): void {
  writeSseEvents(
    res,
    chunks.map((chunk) => [undefined, chunk] as const),
    true,
  );
}

async function startMockAnthropicProvider(): Promise<MockCompatibleAnthropicProvider> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://mock.local");
    if (req.method === "GET" && url.pathname === "/health")
      return jsonResponse(res, 200, { ok: true });
    if (
      req.method === "GET" &&
      ["/v1/models", "/v1/models/mock-anthropic-model"].includes(url.pathname)
    ) {
      return jsonResponse(res, 200, { data: [{ id: "mock-anthropic-model" }] });
    }
    const isAnthropicMessages = url.pathname === "/v1/messages";
    const isOpenAiChatCompletions = url.pathname === "/v1/chat/completions";
    if (req.method !== "POST" || (!isAnthropicMessages && !isOpenAiChatCompletions)) {
      return jsonResponse(res, 404, { error: "not found", path: url.pathname });
    }
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const payload = JSON.parse(raw || "{}") as { model?: unknown; stream?: unknown };
      const model = typeof payload.model === "string" ? payload.model : "mock-anthropic-model";
      if (isOpenAiChatCompletions) {
        if (payload.stream === true) {
          return openAiSseResponse(res, [
            {
              id: "chatcmpl_mock",
              object: "chat.completion.chunk",
              created: 0,
              model,
              choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
            },
            {
              id: "chatcmpl_mock",
              object: "chat.completion.chunk",
              created: 0,
              model,
              choices: [{ index: 0, delta: { content: "PONG" }, finish_reason: null }],
            },
            {
              id: "chatcmpl_mock",
              object: "chat.completion.chunk",
              created: 0,
              model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            },
          ]);
        }
        return jsonResponse(res, 200, {
          id: "chatcmpl_mock",
          object: "chat.completion",
          created: 0,
          model,
          choices: [
            { index: 0, message: { role: "assistant", content: "PONG" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      }
      if (payload.stream === true) {
        return sseResponse(res, [
          [
            "message_start",
            {
              type: "message_start",
              message: {
                id: "msg_mock",
                type: "message",
                role: "assistant",
                model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 0 },
              },
            },
          ],
          [
            "content_block_start",
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          ],
          [
            "content_block_delta",
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "PONG" } },
          ],
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          [
            "message_delta",
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: { output_tokens: 1 },
            },
          ],
          ["message_stop", { type: "message_stop" }],
        ]);
      }
      return jsonResponse(res, 200, {
        id: "msg_mock",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: "PONG" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(SWITCH_MOCK_PORT, "0.0.0.0", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await closeServer(server);
    throw new Error("mock Anthropic provider did not expose a TCP port");
  }
  return {
    endpointUrl: compatibleAnthropicMockEndpointUrl((address as AddressInfo).port),
    close: () => closeServer(server),
  };
}

export async function prepareCompatibleAnthropicSwitchBinding(
  host: HostCliClient,
  cleanup: { add(name: string, run: () => Promise<void> | void): void },
): Promise<CompatibleAnthropicSwitchBinding | null> {
  if (SWITCH_PROVIDER !== "compatible-anthropic-endpoint" || SWITCH_API !== "anthropic-messages")
    return null;
  const mock = mockAnthropicSwitchEnabled() ? await startMockAnthropicProvider() : undefined;
  mock && cleanup.add("close compatible Anthropic switch mock", () => mock.close());
  const binding = compatibleAnthropicSwitchBinding(
    process.env.NEMOCLAW_SWITCH_ENDPOINT_URL ?? mock?.endpointUrl ?? "",
  );
  await requireCompatibleAnthropicProviderAbsent(host, {
    artifactName: "compatible-anthropic-provider-absent-before-switch",
    env: env(),
  });
  return { ...binding, endpointUrl: openAiSurfaceEndpointUrl(binding.endpointUrl) };
}

export async function installHermes(
  host: HostCliClient,
  apiKey: string,
  installEnv: NodeJS.ProcessEnv = {},
): Promise<ShellProbeResult> {
  let install: ShellProbeResult | undefined;
  for (let attempt = 1; attempt <= INSTALL_ATTEMPTS; attempt += 1) {
    install = await host.command(
      "bash",
      ["install.sh", "--non-interactive", "--fresh", "--yes-i-accept-third-party-software"],
      {
        artifactName: attempt === 1 ? "install-hermes" : `install-hermes-attempt-${attempt}`,
        cwd: REPO_ROOT,
        env: env(apiKey, installEnv),
        redactionValues: [apiKey],
        timeoutMs: execTimeout(25 * 60_000),
      },
    );
    const retry =
      install.exitCode !== 0 &&
      isTransientProviderValidationFailure(install) &&
      attempt < INSTALL_ATTEMPTS;
    install.exitCode === 0 && (attempt = INSTALL_ATTEMPTS + 1);
    retry && (await new Promise((resolve) => setTimeout(resolve, 10_000 * attempt)));
    !retry && install.exitCode !== 0 && (attempt = INSTALL_ATTEMPTS + 1);
  }
  if (!install) throw new Error("install command did not run");
  return install;
}

export async function runHermesInferenceSetWithRetry(
  host: HostCliClient,
  redactionValues: string[],
  compatibleMetadataArgs: string[],
  options: {
    attempts?: number;
    artifactNamePrefix?: string;
    artifacts?: InferenceSwitchRetryArtifactSink;
    compatibleBinding?: CompatibleAnthropicSwitchBinding | null;
    delay?: (milliseconds: number) => Promise<void>;
    publicNvidiaApiKey?: string | null;
  } = {},
): Promise<ShellProbeResult> {
  const args = [
    CLI,
    "inference",
    "set",
    "--provider",
    SWITCH_PROVIDER,
    "--model",
    SWITCH_MODEL,
    ...compatibleMetadataArgs,
  ];
  const evidenceArtifacts = options.artifacts;
  return runInferenceSetWithRetry({
    attempts:
      options.attempts ?? inferenceSetAttemptCount(process.env.NEMOCLAW_SWITCH_SET_ATTEMPTS),
    delay: options.delay,
    onEvidence: evidenceArtifacts
      ? (evidence) => writeInferenceSwitchRetryEvidence(evidenceArtifacts, evidence)
      : undefined,
    run: (attempt) =>
      host.command("node", args, {
        artifactName: `${options.artifactNamePrefix ?? "hermes-inference-set"}-${attempt}`,
        env: env(undefined, {
          ...compatibleAnthropicSwitchEnv(options.compatibleBinding ?? null),
          ...(options.publicNvidiaApiKey
            ? { NVIDIA_INFERENCE_API_KEY: options.publicNvidiaApiKey }
            : {}),
        }),
        redactionValues,
        timeoutMs: 180_000,
      }),
  });
}

export async function hermesGatewayPid(
  sandbox: SandboxClient,
  artifactName: string,
): Promise<ShellProbeResult> {
  return await sandbox.execShell(
    SANDBOX_NAME,
    trustedSandboxShellScript(
      "ps -eo pid=,comm=,args= | awk '$2 ~ /^(hermes([.]real)?|python[0-9.]*)$/ && $0 ~ /[h]ermes/ && $0 ~ /gateway[ ]run/ { print $1 }'",
    ),
    { artifactName, env: env(), timeoutMs: 30_000 },
  );
}

export async function envHash(
  sandbox: SandboxClient,
  artifactName: string,
): Promise<ShellProbeResult> {
  return await sandbox.exec(SANDBOX_NAME, ["sha256sum", "/sandbox/.hermes/.env"], {
    artifactName,
    env: env(),
    timeoutMs: 30_000,
  });
}

export function parseHermesGatewayPid(
  result: Pick<ShellProbeResult, "exitCode" | "stdout">,
): string | undefined {
  const pid = result.stdout.trim();
  return result.exitCode === 0 && /^[1-9][0-9]*$/u.test(pid) ? pid : undefined;
}

export function expectedBaseUrl(): string {
  if (SWITCH_PROVIDER === PUBLIC_NVIDIA_SWITCH_PROVIDER) return NVIDIA_HOSTED_NATIVE_ENDPOINT;
  return RUNTIME_SWITCH_API === "anthropic-messages"
    ? "https://inference.local"
    : "https://inference.local/v1";
}

export function inferenceLocalMaxTokens(api: string = RUNTIME_SWITCH_API): number {
  return api === "anthropic-messages" ? 32 : 100;
}

export function expectedApiMode(): string | undefined {
  return new Map<string, string>([
    ["anthropic-messages", "anthropic_messages"],
    ["openai-responses", "codex_responses"],
  ]).get(RUNTIME_SWITCH_API);
}

// This live lane runs on ubuntu-latest and intentionally uses GNU grep's
// POSIX ERE character classes; support tests pin the accepted scalar shapes.
export const API_KEY_SHAPE_PATTERN = `^[[:space:]]*api_key:[[:space:]]*("sk-[^"[:space:]]+"|'sk-[^'[:space:]]+'|sk-[^"'[:space:]]+)[[:space:]]*$`;
const NVIDIA_REFERENCE =
  "openshell:resolve:env:(v[0-9]{1,20}|s[a-f0-9]{64})_NVIDIA_INFERENCE_API_KEY";
export const NVIDIA_API_KEY_SHAPE_PATTERN = `^[[:space:]]*api_key:[[:space:]]*("${NVIDIA_REFERENCE}"|'${NVIDIA_REFERENCE}'|${NVIDIA_REFERENCE})[[:space:]]*$`;

export function apiKeyShapeCommand(provider: string = SWITCH_PROVIDER): string[] {
  const pattern =
    provider === PUBLIC_NVIDIA_SWITCH_PROVIDER
      ? NVIDIA_API_KEY_SHAPE_PATTERN
      : API_KEY_SHAPE_PATTERN;
  return ["grep", "-Eq", pattern, "/sandbox/.hermes/config.yaml"];
}

export async function apiKeyShape(sandbox: SandboxClient): Promise<ShellProbeResult> {
  return await sandbox.exec(SANDBOX_NAME, apiKeyShapeCommand(), {
    artifactName: "hermes-config-api-key-shape",
    env: env(),
    timeoutMs: 30_000,
  });
}

export async function hashCheck(
  sandbox: SandboxClient,
  file: string,
  artifact: string,
): Promise<ShellProbeResult> {
  return await sandbox.execShell(
    SANDBOX_NAME,
    trustedSandboxShellScript(`sha256sum -c ${file} --status && echo OK`),
    { artifactName: `hermes-${artifact}-hash-check`, env: env(), timeoutMs: 30_000 },
  );
}

export async function strictHashPerms(sandbox: SandboxClient): Promise<ShellProbeResult> {
  return await sandbox.execShell(
    SANDBOX_NAME,
    trustedSandboxShellScript("stat -c '%u %a' /etc/nemoclaw/hermes.config-hash"),
    { artifactName: "hermes-strict-hash-perms", env: env(), timeoutMs: 30_000 },
  );
}

export function maybeAssertEnvHashStable(
  before: ShellProbeResult,
  after: ShellProbeResult,
  assertStable: (a: string, b: string) => void,
): void {
  const beforeHash = before.stdout.split(/\s+/u)[0] ?? "";
  const afterHash = after.stdout.split(/\s+/u)[0] ?? "";
  beforeHash && assertStable(afterHash, beforeHash);
}

export function registryState(): { registry: Record<string, any>; session: Record<string, any> } {
  return {
    registry: JSON.parse(
      fs.readFileSync(path.join(os.homedir(), ".nemoclaw", "sandboxes.json"), "utf8"),
    ),
    session: JSON.parse(
      fs.readFileSync(path.join(os.homedir(), ".nemoclaw", "onboard-session.json"), "utf8"),
    ),
  };
}

function quotePayload(payload: string): string {
  return payload.replace(/'/gu, `'\\''`);
}

export function sandboxInferenceCommand(payload: string): string {
  if (SWITCH_PROVIDER === PUBLIC_NVIDIA_SWITCH_PROVIDER) {
    // The upstream URL is the managed route for an attached OpenShell
    // provider. OpenShell authorizes this profile-scoped request and replaces
    // the placeholder without exposing the provider credential to the sandbox.
    return `${NATIVE_NVIDIA_AUTH_HEADER_SCRIPT}; curl -sS --fail-with-body --write-out '%{stderr}\\n__NEMOCLAW_HTTP_STATUS__=%{http_code}\\n' --max-time 90 ${NVIDIA_HOSTED_NATIVE_ENDPOINT}/chat/completions -H 'Content-Type: application/json' -H "$AUTH_HEADER" -d '${quotePayload(payload)}'`;
  }
  return RUNTIME_SWITCH_API === "anthropic-messages"
    ? `curl -sS --fail-with-body --write-out '%{stderr}\\n__NEMOCLAW_HTTP_STATUS__=%{http_code}\\n' --max-time 90 https://inference.local/v1/messages -H 'Content-Type: application/json' -H 'anthropic-version: 2023-06-01' -d '${quotePayload(payload)}'`
    : `curl -sS --fail-with-body --write-out '%{stderr}\\n__NEMOCLAW_HTTP_STATUS__=%{http_code}\\n' --max-time 90 https://inference.local/v1/chat/completions -H 'Content-Type: application/json' -d '${quotePayload(payload)}'`;
}

export function hermesApiCommand(payload: string): string {
  return `set -a; [ ! -f /sandbox/.hermes/.env ] || . /sandbox/.hermes/.env; set +a; curl -sS --fail-with-body --write-out '%{stderr}\\n__NEMOCLAW_HTTP_STATUS__=%{http_code}\\n' --max-time 120 http://localhost:8642/v1/chat/completions -H 'Content-Type: application/json' -H "Authorization: Bearer \${API_SERVER_KEY:-}" -d '${quotePayload(payload)}'`;
}

/** Prove the archived hosted reference authenticates the first replacement turn. */
export async function rebuildHermesCustomBaseline({
  endpointUrl,
  host,
  sandbox,
  endpoint,
  apiKey,
  model,
  redactionValues,
  progress,
  artifacts,
}: {
  host: Pick<HostCliClient, "command">;
  sandbox: SandboxClient;
  endpointUrl: string;
  endpoint: Pick<FakeOpenAiCompatibleServer, "baseUrl" | "postArrivals">;
  apiKey: string;
  model: string;
  redactionValues: string[];
  progress: Pick<TestProgress, "phase">;
  artifacts: InferenceSwitchRetryArtifactSink;
}): Promise<void> {
  const hostedUrl = new URL(endpointUrl);
  progress.phase("onboard and exercise the custom Hermes hosted route");
  // Match the archive regression: start with a custom hosted route. Child
  // gateway restarts after inference set retain the entrypoint's old provider
  // environment, so switching the preceding NVIDIA sandbox tests another path.
  const destroyed = await host.command("node", [CLI, SANDBOX_NAME, "destroy", "--yes"], {
    artifactName: "hermes-custom-previous-sandbox-destroy",
    env: env(),
    redactionValues,
    timeoutMs: 30_000,
  });
  expectExitZero(destroyed, "remove the preceding NVIDIA sandbox before custom onboarding");
  const configured = await host.command(
    "node",
    [
      CLI,
      "onboard",
      "--fresh",
      "--non-interactive",
      "--yes",
      "--yes-i-accept-third-party-software",
    ],
    {
      artifactName: "hermes-custom-hosted-route",
      env: env(undefined, {
        COMPATIBLE_API_KEY: apiKey,
        NEMOCLAW_PROVIDER: "custom",
        NEMOCLAW_MODEL: model,
        NEMOCLAW_COMPAT_MODEL: model,
        NEMOCLAW_ENDPOINT_URL: endpointUrl,
        NEMOCLAW_PREFERRED_API: "openai-completions",
        NEMOCLAW_POLICY_TIER: "balanced",
      }),
      redactionValues,
      timeoutMs: 150_000,
    },
  );
  expectExitZero(configured, "onboard the custom hosted route before rebuild");
  await expectHermesEndpointTurn({
    sandbox,
    endpoint,
    hostedUrl,
    model,
    redactionValues,
    requireFirstChat: true,
    artifactName: "hermes-custom-before-rebuild",
    onEvidence: async (evidence) => {
      await artifacts.writeJson("retry/hermes-custom-before-rebuild.json", evidence);
    },
  });
  progress.phase("rebuild the custom Hermes route without a host credential");
  const rebuildPostOffset = endpoint.postArrivals().length;
  const rebuilt = await host.command("node", [CLI, SANDBOX_NAME, "rebuild", "--yes"], {
    artifactName: "hermes-custom-baseline-rebuild",
    env: env(),
    redactionValues,
    timeoutMs: 5 * 60_000,
  });
  expectExitZero(rebuilt, "rebuild Hermes custom route without a host credential");
  await expectHermesEndpointTurn({
    sandbox,
    endpoint,
    hostedUrl,
    model,
    redactionValues,
    requireFirstChat: true,
    rebuildPostOffset,
    artifactName: "hermes-custom-after-rebuild",
    onEvidence: async (evidence) => {
      await artifacts.writeJson("retry/hermes-custom-after-rebuild.json", evidence);
    },
  });
}

/** Prove that a native NVIDIA rebuild retains Discord settings and agent inference. */
export async function runHermesNvidiaDiscordRebuild({
  host,
  sandbox,
  progress,
  publicApiKey,
  redactionValues,
}: {
  host: Pick<HostCliClient, "command">;
  sandbox: Pick<SandboxClient, "exec">;
  progress: Pick<TestProgress, "phase">;
  publicApiKey: string | null;
  redactionValues: string[];
}): Promise<void> {
  switch (publicApiKey) {
    case null:
      break;
    default: {
      progress.phase("verify NVIDIA inference after Discord state rebuild");
      const enrollmentEnv = withDiscordEnrollmentFixture(
        env(undefined, {
          NVIDIA_INFERENCE_API_KEY: publicApiKey,
          DISCORD_BOT_TOKEN: "test-fake-discord-token-hermes-e2e",
          DISCORD_SERVER_ID: "1491590992753590594",
          DISCORD_USER_ID: "1005536447329222676",
          DISCORD_REQUIRE_MENTION: "1",
        }),
      );
      const enrolled = await host.command(
        "node",
        [CLI, SANDBOX_NAME, "channels", "add", "discord"],
        {
          artifactName: "hermes-nvidia-enroll-discord",
          env: enrollmentEnv,
          redactionValues,
          timeoutMs: 180_000,
        },
      );
      expectExitZero(enrolled, "enroll Discord before native NVIDIA rebuild");
      // Keep healthy preservation separate from recovery of already-stripped state.
      for (const damaged of [false, true]) {
        const prefix = damaged ? "hermes-nvidia-damaged" : "hermes-nvidia-discord";
        let expectedFingerprint: string | undefined;
        if (damaged) {
          const seeded = await sandbox.exec(SANDBOX_NAME, hermesNvidiaRecoveryProbe("seed"), {
            artifactName: `${prefix}-input`,
            env: env(),
            redactionValues,
            timeoutMs: 30_000,
          });
          expectExitZero(seeded, "seed and read back exactly three stripped NVIDIA fields");
          expectedFingerprint = JSON.parse(seeded.stdout).configFingerprint;
        }
        const rebuilt = await host.command("node", [CLI, SANDBOX_NAME, "rebuild", "--yes"], {
          artifactName: `${prefix}-rebuild`,
          env: withDiscordEnrollmentFixture(env(), enrollmentEnv.DISCORD_BOT_TOKEN),
          redactionValues,
          timeoutMs: 15 * 60_000,
        });
        expectExitZero(rebuilt, "rebuild Hermes with enrolled Discord");
        const discordState = await sandbox.exec(
          SANDBOX_NAME,
          [
            "/opt/hermes/.venv/bin/python3",
            "-c",
            `import json, os, shlex
from pathlib import Path
import yaml
home = Path(os.environ.get("HERMES_HOME", "/sandbox/.hermes"))
config = yaml.safe_load((home / "config.yaml").read_text())
values = dict(item.split("=", 1) for item in shlex.split((home / ".env").read_text(), comments=True))
print(json.dumps({
    "enabled": config.get("platforms", {}).get("discord", {}).get("enabled"),
    "requireMention": config.get("discord", {}).get("require_mention"),
    "guildIds": values.get("NEMOCLAW_DISCORD_GUILD_IDS"),
    "allowedUsers": values.get("DISCORD_ALLOWED_USERS"),
}))`,
          ],
          {
            artifactName: `${prefix}-post-rebuild-state`,
            env: env(),
            redactionValues,
            timeoutMs: 30_000,
          },
        );
        expectExitZero(discordState, "read Discord settings after rebuild");
        expect(JSON.parse(discordState.stdout)).toEqual({
          enabled: true,
          requireMention: true,
          guildIds: "1491590992753590594",
          allowedUsers: "1005536447329222676",
        });
        const status = await host.command("node", [CLI, SANDBOX_NAME, "status", "--json"], {
          artifactName: `${prefix}-post-rebuild-status`,
          env: env(),
          redactionValues,
          timeoutMs: 6 * 60_000,
        });
        expectExitZero(status, "check Hermes NVIDIA status after rebuild");
        expect(JSON.parse(status.stdout), resultText(status)).toMatchObject({
          provider: "nvidia-prod",
          inferenceHealth: { ok: true, probed: true },
        });
        if (damaged) {
          const recovered = await sandbox.exec(SANDBOX_NAME, hermesNvidiaRecoveryProbe("verify"), {
            artifactName: `${prefix}-recovered-state`,
            env: env(),
            redactionValues,
            timeoutMs: 30_000,
          });
          expectExitZero(recovered, "verify recovered NVIDIA references and retained user state");
          expect(JSON.parse(recovered.stdout).configFingerprint).toBe(expectedFingerprint);
        }
        const inference = await sandbox.exec(
          SANDBOX_NAME,
          ["hermes", "-z", "Reply with exactly PROBE_OK"],
          {
            artifactName: `${prefix}-post-rebuild-inference`,
            env: env(),
            redactionValues,
            timeoutMs: 180_000,
          },
        );
        expect(
          inference.exitCode === 0 && /\bPROBE_OK\b/u.test(resultText(inference)),
          resultText(inference),
        ).toBe(true);
      }
    }
  }
}
