// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from "node:crypto";
import { HERMES_ENDPOINT_TURN_COMMAND_TIMEOUT_MS } from "../../../tools/e2e/onboard-timeout-contract.mts";
import {
  runBoundedRetry,
  type RetryEvidence,
  type RetryFailureClass,
} from "../../../tools/e2e/retry-evidence.mts";
import { buildAvailabilityProbeEnv } from "../fixtures/availability-env.ts";
import { shellQuote } from "../fixtures/clients/command.ts";
import { resultText } from "../fixtures/clients/index.ts";
import { type SandboxClient, trustedSandboxShellScript } from "../fixtures/clients/sandbox.ts";
import { expect } from "../fixtures/e2e-test.ts";
import type {
  FakeOpenAiCompatibleRequest,
  FakeOpenAiCompatibleServer,
} from "../fixtures/fake-openai-compatible.ts";
import { inferenceResponseModel } from "../fixtures/inference-switch-retry.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";
import { evidenceDigest } from "../lib/fake-openai-evidence.mts";
import { acceptedSwitchResponseModels } from "./public-nvidia-switch-provider.ts";

export const PROXY_FORBIDDEN_MARKERS = [
  "${COMPATIBLE_API_KEY}",
  "openshell:resolve:env:",
  "sk-OPENSHELL-PROXY-REWRITE",
] as const;

export function openshellGatewayName(runtimeEnv: NodeJS.ProcessEnv = process.env): string {
  return runtimeEnv.OPENSHELL_GATEWAY ?? "nemoclaw";
}

export function hermesSandboxEnv(sandboxName: string): NodeJS.ProcessEnv {
  return {
    ...buildAvailabilityProbeEnv(),
    NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
    NEMOCLAW_AGENT: "hermes",
    NEMOCLAW_NON_INTERACTIVE: "1",
    NEMOCLAW_RECREATE_SANDBOX: "1",
    NEMOCLAW_SANDBOX_NAME: sandboxName,
    OPENSHELL_GATEWAY: openshellGatewayName(),
  };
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

export function hermesProbeFailureClass(result: ShellProbeResult): RetryFailureClass {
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

export interface HermesProbeRetryOptions {
  attempts?: number;
  delay?: (milliseconds: number) => Promise<void>;
  onEvidence?: (evidence: RetryEvidence) => Promise<void> | void;
}

export async function runHermesPongWithRetry<TResult extends ShellProbeResult>(
  options: HermesProbeRetryOptions & {
    expectedModel: string;
    requireVisiblePong?: boolean;
    run: (attempt: number) => Promise<TResult>;
    verifyResponse?: (result: TResult) => void;
  },
): Promise<TResult> {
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
      if (passed && options.verifyResponse) {
        try {
          options.verifyResponse(result);
        } catch (error) {
          return { passed: false, result, verificationError: error };
        }
      }
      return { passed, result };
    },
    sleep: options.delay,
    classify: (value, error) => {
      if (error !== undefined || !value || "verificationError" in value) {
        return { outcome: "failed", failureClass: "deterministic" };
      }
      if (value.passed) return { outcome: "passed" };
      return { outcome: "failed", failureClass: hermesProbeFailureClass(value.result) };
    },
  });
  if (execution.outcome === "failed") {
    const diagnostic = execution.value && resultText(execution.value.result).trim();
    throw (
      execution.value?.verificationError ??
      new Error(
        `Hermes PONG probe did not return a successful response from the selected model.${diagnostic ? `\n${diagnostic}` : ""}`,
      )
    );
  }
  if (execution.value) return execution.value.result;
  throw new Error("Hermes live probe completed without an attempt result.");
}

/** Real Hermes gateway requests must reach the authenticated configured endpoint. */
export async function expectHermesEndpointTurn(
  options: {
    sandbox: SandboxClient;
    endpoint: Pick<FakeOpenAiCompatibleServer, "postArrivals">;
    sandboxName: string;
    model: string;
    artifactName: string;
    redactionValues: string[];
    onEvidence: NonNullable<HermesProbeRetryOptions["onEvidence"]>;
  } & (
    | {
        requireFirstChat: true;
        rebuildPostOffset?: number;
        hostedUrl: URL;
      }
    | {
        requireFirstChat?: false;
        hostedUrl?: undefined;
      }
  ),
): Promise<void> {
  await runHermesPongWithRetry({
    expectedModel: options.model,
    requireVisiblePong: options.requireFirstChat,
    attempts: options.requireFirstChat ? 1 : undefined,
    onEvidence: options.onEvidence,
    run: async (attempt) => {
      const offset = options.endpoint.postArrivals().length;
      const turnId = randomBytes(16).toString("hex");
      const payload = JSON.stringify({
        model: options.model,
        messages: [
          { role: "user", content: `hermes-turn-${turnId}\nReply with exactly one word: PONG` },
        ],
        max_tokens: 100,
      });
      const result = await options.sandbox.execShell(
        options.sandboxName,
        trustedSandboxShellScript(hermesApiCommand(payload)),
        {
          artifactName: `${options.artifactName}-${attempt}`,
          env: hermesSandboxEnv(options.sandboxName),
          redactionValues: options.redactionValues,
          timeoutMs: HERMES_ENDPOINT_TURN_COMMAND_TIMEOUT_MS,
        },
      );
      return { ...result, offset, turnId };
    },
    verifyResponse: ({ offset, turnId }) => {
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

      const arrivals = options.endpoint.postArrivals();
      const turnDigest = evidenceDigest(turnId);
      const probe = arrivals.findIndex(
        (request, index) =>
          index >= offset && request?.hermesTurnDigest === turnDigest && matches(request),
      );
      let reachedEndpoint = probe >= 0;
      if (options.requireFirstChat && reachedEndpoint) {
        // Count startup traffic from the beginning of the rebuild through the marked turn.
        const start = options.rebuildPostOffset ?? offset;
        reachedEndpoint = start <= offset && arrivals.slice(start, probe + 1).every(matches);
      }
      expect(reachedEndpoint, options.artifactName).toBe(true);
    },
  });
}

export function hermesApiCommand(payload: string): string {
  return `set -a; [ ! -f /sandbox/.hermes/.env ] || . /sandbox/.hermes/.env; set +a; curl -sS --fail-with-body --write-out '%{stderr}\\n__NEMOCLAW_HTTP_STATUS__=%{http_code}\\n' --max-time 120 http://localhost:8642/v1/chat/completions -H 'Content-Type: application/json' -H "Authorization: Bearer \${API_SERVER_KEY:-}" -d ${shellQuote(payload)}`;
}
