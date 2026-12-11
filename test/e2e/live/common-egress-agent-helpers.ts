// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Pure parsing/classification helpers shared by the common-egress-agent live
// E2E target and its PR-collected unit tests. Extracting them lets the fast
// e2e-support project verify the OpenClaw JSON framing, Hermes response parsing,
// expected-token matching, and pre-contract provider-validation skip
// classification without gating on NEMOCLAW_RUN_LIVE_E2E=1.

import {
  openClawAgentIncompleteTurnSignal,
  projectOpenClawAgentCompletion,
  openClawAgentResponseRecord,
  parseOpenClawJsonDocuments,
} from "../../../src/lib/openclaw/agent-json-provenance.ts";
import { parseOpenClawAgentText } from "../fixtures/openclaw-agent-output.ts";

import { parseJsonFromText } from "./json-envelope.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";
import {
  runBoundedRetry,
  type BoundedRetryResult,
  type RetryEvidence,
  type RetryFailureClass,
} from "../../../tools/e2e/retry-evidence.mts";
import { isTransientProviderValidationFailure } from "./network-policy-transient-provider.ts";

export const COMMON_EGRESS_TEST_TIMEOUT_MS = 40 * 60_000;

export const WEATHER_RESPONSE_VALIDATION_PYTHON = [
  "import json,sys,math",
  "d=json.load(open(sys.argv[1]))",
  'c=d["current"]',
  't=c["temperature_2m"]',
  "assert type(t) in (int,float) and math.isfinite(t)",
  'assert abs(d["latitude"]-37.7749)<0.1 and abs(d["longitude"]+122.4194)<0.1',
  'assert isinstance(c["time"],str) and len(c["time"])>=16',
  'assert d["current_units"]["temperature_2m"]=="°C"',
].join("; ");

interface ChatCompletionLike {
  choices?: Array<{
    message?: {
      content?: unknown;
      reasoning_content?: unknown;
    };
    text?: unknown;
  }>;
}

export interface OpenClawToolTarget {
  hostname: string;
  protocol: "http:" | "https:";
}

export interface OpenClawToolRecord {
  name: string;
  target?: OpenClawToolTarget;
}

type WebFetchErrorCategory =
  | "http"
  | "invalid-url"
  | "invalid-max-chars"
  | "disabled"
  | "extraction"
  | "fetch-failed"
  | "other"
  | "unknown";

export interface OpenClawWebFetchResultEvidence {
  failureSignals?: string[];
  errorCategory?: WebFetchErrorCategory;
  httpStatus?: number;
  toolError?: boolean;
  expectedContentMatches: boolean;
  expectedUrlMatches: boolean;
  httpSuccess: boolean;
  maxCharsWithinLimit: boolean;
  paired: boolean;
  resultSuccess: boolean;
  target?: OpenClawToolTarget;
}

export interface OpenClawPublicFetchExpectation {
  content: string;
  url: string;
}

export interface OpenClawToolEvidence {
  schemaVersion: 1;
  controlTargetViolations: number;
  compiledSearchContext?: {
    runtimeMarkerPresent: boolean;
    disabledSearchPresent: boolean;
    unavailableInstructionPresent: boolean;
    providerToolCount: number | null;
  };
  errors: string[];
  finalStatuses: string[];
  projectedTargetEvidence: boolean;
  providerMentions: string[];
  toolCalls: OpenClawToolRecord[];
  toolExecutions: OpenClawToolRecord[];
  toolResults: OpenClawToolRecord[];
  unexpectedWebFetchCalls: number;
  unexpectedWebFetchExecutions: number;
  unexpectedWebFetchResults: number;
  webFetchResults: OpenClawWebFetchResultEvidence[];
}

export interface PersonalPublicFetchToolEvidenceAssessment {
  controlTargetViolations: number;
  forbiddenProviderMentions: string[];
  forbiddenToolNames: string[];
  matches: boolean;
  projectedTargetEvidence: boolean;
  publicHttpsTargets: OpenClawToolTarget[];
  qualifyingWebFetchResults: number;
  unexpectedWebFetchCalls: number;
  unexpectedWebFetchExecutions: number;
  unexpectedWebFetchResults: number;
  webFetchCalls: number;
  webFetchExecutions: number;
}

export interface PersonalPublicFetchToolEvidenceArtifact {
  schemaVersion: 1;
  controlTargetViolations: number;
  errorCount: number;
  finalStatusCount: number;
  finalSuccess: boolean;
  forbiddenProviderMentionCount: number;
  forbiddenToolCount: number;
  matches: boolean;
  projectedTargetEvidence: boolean;
  publicHttpsTargets: OpenClawToolTarget[];
  qualifyingWebFetchResults: number;
  unexpectedWebFetchCalls: number;
  unexpectedWebFetchExecutions: number;
  unexpectedWebFetchResults: number;
  webFetchCalls: number;
  webFetchExecutions: number;
  webFetchResultCounts: {
    expectedContentMatches: number;
    expectedUrlMatches: number;
    httpSuccess: number;
    maxCharsWithinLimit: number;
    paired: number;
    publicHttpsTarget: number;
    resultSuccess: number;
    total: number;
  };
  webFetchResultsWithinMaxChars: number;
  webFetchDiagnostics: {
    httpStatus: number | null;
    toolError: boolean;
    paired: boolean;
    errorCategory: WebFetchErrorCategory | null;
    failureSignals?: string[];
  }[];
}

export interface OpenClawToolEvidenceReductionFailureArtifact {
  schemaVersion: 1;
  failureClass: "command-failed" | "output-invalid";
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

export interface OpenClawAgentFailureArtifact {
  completion: ReturnType<typeof projectOpenClawAgentCompletion>;
  response: {
    stdoutPresent: boolean;
    stderrPresent: boolean;
    jsonDocumentCount: number;
    responseRecordCount: number;
    payloadCount: number;
    incompleteTurn: boolean;
    timeoutPhase: "none" | "provider" | "tool" | "post_turn" | "other";
    abandoned: boolean;
    replayRisk: boolean;
    incompleteTurnError: boolean;
    assistantReplyPresent: boolean;
  };
  schemaVersion: 1;
  attempt: number;
  diagnosticSummary:
    | "command-exited-nonzero"
    | "command-signaled"
    | "command-timed-out"
    | "expected-reply-missing";
  exitCode: number | null;
  failureClass: RetryFailureClass;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

export interface CommonEgressProviderValidationSkip {
  http429ProviderValidationFailure: boolean;
  matches: boolean;
  sanitizedEndpointValidationFailure: boolean;
  transientProviderValidationFailure: boolean;
}

export interface AgentAssertionAttempt {
  failureClass?: RetryFailureClass;
  passed: boolean;
  recoveryRequired?: boolean;
}

interface OpenClawAgentAssertionResult {
  exitCode: number | null;
  expected: string;
  reply: string;
  response: string;
}

interface HermesAgentAssertionResult extends OpenClawAgentAssertionResult {
  httpStatus: string;
}

interface AgentAssertionRetryOptions {
  attempts: number;
  delayMs: (attempt: number) => number;
  onEvidence: (evidence: RetryEvidence) => Promise<void> | void;
  run: (attempt: number) => Promise<AgentAssertionAttempt>;
  sleep?: (milliseconds: number) => Promise<void>;
}

export type OpenClawToolEvidenceArtifact =
  | PersonalPublicFetchToolEvidenceArtifact
  | ReturnType<typeof projectUnavailableSearchToolEvidenceArtifact>;

export interface OpenClawAgentAttemptEvidenceOptions {
  collectToolEvidence?: boolean;
  classification: AgentAssertionAttempt;
  label: string;
  recordToolEvidenceReductionFailure: (
    evidence: OpenClawToolEvidenceReductionFailureArtifact,
  ) => Promise<void>;
  recordToolEvidence: (evidence: OpenClawToolEvidence) => Promise<void>;
  reduceToolEvidence: () => Promise<
    Pick<ShellProbeResult, "exitCode" | "stdout"> &
      Partial<Pick<ShellProbeResult, "signal" | "timedOut">>
  >;
  reply: string;
  toolEvidenceValidator?: (evidence: OpenClawToolEvidence) => boolean;
  toolEvidenceProjector?: (evidence: OpenClawToolEvidence) => OpenClawToolEvidenceArtifact;
}

export interface OpenClawAgentAttemptEvidenceResult {
  attempt: AgentAssertionAttempt;
  evidence?: { reply: string; toolEvidence?: OpenClawToolEvidence };
  failure?: string;
}

export function projectOpenClawAgentFailureArtifact(
  attempt: number,
  classification: AgentAssertionAttempt,
  result: Pick<ShellProbeResult, "exitCode" | "signal" | "stderr" | "stdout" | "timedOut">,
): OpenClawAgentFailureArtifact {
  const diagnosticSummary = result.timedOut
    ? "command-timed-out"
    : result.signal
      ? "command-signaled"
      : result.exitCode !== 0
        ? "command-exited-nonzero"
        : "expected-reply-missing";
  const documents = parseOpenClawJsonDocuments(result.stdout);
  const responses = documents.flatMap((document) => {
    const response = openClawAgentResponseRecord(document);
    return response ? [response] : [];
  });
  const incomplete = openClawAgentIncompleteTurnSignal(result.stdout);
  const phase = incomplete?.timeoutPhase;
  // Keep response framing evidence after sandbox cleanup without retaining model or tool text.
  const boundedCount = (count: number) => Math.min(1_000, count);
  return {
    completion: projectOpenClawAgentCompletion(documents),
    response: {
      stdoutPresent: result.stdout.trim().length > 0,
      stderrPresent: result.stderr.trim().length > 0,
      jsonDocumentCount: boundedCount(documents.length),
      responseRecordCount: boundedCount(responses.length),
      payloadCount: boundedCount(
        responses.reduce(
          (count, response) =>
            count + (Array.isArray(response.payloads) ? response.payloads.length : 0),
          0,
        ),
      ),
      incompleteTurn: incomplete !== null,
      timeoutPhase:
        phase === undefined
          ? "none"
          : phase === "provider" || phase === "tool" || phase === "post_turn"
            ? phase
            : "other",
      abandoned: incomplete?.markers.some((marker) => marker.startsWith("livenessState=")) ?? false,
      replayRisk: incomplete?.markers.includes("replayInvalid=true") ?? false,
      incompleteTurnError:
        incomplete?.markers.some((marker) => marker.startsWith("error.kind=")) ?? false,
      assistantReplyPresent: parseOpenClawAgentText(result.stdout).length > 0,
    },
    schemaVersion: 1,
    attempt,
    diagnosticSummary,
    exitCode: result.exitCode,
    failureClass: classification.failureClass ?? "deterministic",
    signal: result.signal,
    timedOut: result.timedOut,
  };
}

export function runHermesAgentAssertionRetry(
  options: AgentAssertionRetryOptions,
): Promise<BoundedRetryResult<AgentAssertionAttempt>> {
  return runBoundedRetry({
    operation: "common-egress.hermes-agent",
    owner: "hermes-agent",
    idempotence: "read-only",
    maxAttempts: options.attempts,
    delayMs: options.delayMs,
    onEvidence: options.onEvidence,
    run: options.run,
    sleep: options.sleep,
    classify: (value, error) => {
      if (error !== undefined) return { outcome: "failed", failureClass: "deterministic" };
      if (value?.passed) return { outcome: "passed" };
      return { outcome: "failed", failureClass: value?.failureClass ?? "deterministic" };
    },
  });
}

export function runOpenClawAgentAssertionRetry(
  options: AgentAssertionRetryOptions & {
    recover: (attempt: AgentAssertionAttempt, attemptNumber: number) => Promise<boolean>;
  },
): Promise<BoundedRetryResult<AgentAssertionAttempt>> {
  return runBoundedRetry({
    operation: "common-egress.openclaw-agent",
    owner: "openclaw-agent",
    idempotence: "reconciled-mutation",
    maxAttempts: options.attempts,
    delayMs: options.delayMs,
    onEvidence: options.onEvidence,
    run: options.run,
    reconcile: async (attempt, _error, attemptNumber) => {
      if (!attempt?.recoveryRequired) return false;
      try {
        return await options.recover(attempt, attemptNumber);
      } catch {
        return false;
      }
    },
    sleep: options.sleep,
    classify: (value, error) => {
      if (error !== undefined) return { outcome: "failed", failureClass: "deterministic" };
      if (value?.passed) return { outcome: "passed" };
      return { outcome: "failed", failureClass: value?.failureClass ?? "deterministic" };
    },
  });
}

export function text(result: Pick<ShellProbeResult, "stdout" | "stderr">): string {
  return [result.stdout, result.stderr].filter(Boolean).join("\n");
}

/**
 * Reduce OpenClaw session and trajectory JSONL to bounded proof that one
 * successful paired web_fetch result supports the expected public fetch.
 * Fetched content and complete URLs remain inside the sandbox. The function
 * is self-contained because the live test serializes it instead of copying
 * full traces into host artifacts.
 */
export function reduceOpenClawToolEvidence(
  sessionJsonLines: string,
  trajectoryJsonLines: string,
  expectedFetch: OpenClawPublicFetchExpectation | null = null,
): OpenClawToolEvidence {
  const MAX_ERRORS = 32;
  const MAX_RECORDS = 64;
  const errors: string[] = [];
  const addError = (message: string): void => {
    if (errors.length < MAX_ERRORS && !errors.includes(message)) errors.push(message);
  };
  const parseJsonLines = (raw: string, label: string): unknown[] => {
    const documents: unknown[] = [];
    for (const [index, line] of raw.split(/\r?\n/u).entries()) {
      if (!line.trim()) continue;
      try {
        documents.push(JSON.parse(line));
      } catch {
        addError(`${label} line ${index + 1} is not JSON`);
      }
    }
    return documents;
  };
  const asRecord = (value: unknown): Record<string, unknown> | null =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const normalizedName = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const normalized = value.trim().toLowerCase();
    return normalized && normalized.length <= 128 ? normalized : null;
  };
  const normalizedId = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const normalized = value.trim();
    return normalized && normalized.length <= 256 ? normalized : null;
  };
  const directUrlFrom = (value: unknown): string | null => {
    const record = asRecord(value);
    return typeof value === "string"
      ? (value.match(/https?:\/\/[^\s'"<>]+/iu)?.[0] ?? null)
      : ([record?.url, record?.href, record?.uri].find(
          (candidate): candidate is string => typeof candidate === "string",
        ) ?? null);
  };
  const maxCharsWithinLimitFrom = (value: unknown): boolean => {
    const record = asRecord(value);
    const candidate = record?.maxChars ?? record?.max_chars;
    return (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate >= 1 &&
      candidate <= 8_000
    );
  };
  const isAllowedWebFetchControlTarget = (value: unknown): boolean => {
    const record = asRecord(value);
    const identifier = normalizedName(record?.id);
    return identifier === "web_fetch" || identifier === "openclaw:core:web_fetch";
  };
  const sanitizeToolCallIdPart = (value: string): string =>
    value
      .trim()
      .replace(/[^A-Za-z0-9_.:-]+/gu, "_")
      .slice(0, 120) || "call";
  const isNestedToolCallId = (id: string, parentPart: string, name: string): boolean =>
    id.match(/^tool_(?:call|search_code):(.+):[1-9][0-9]*$/u)?.[1] === `${parentPart}:${name}`;
  const normalizedUrl = (value: unknown): string | null => {
    if (typeof value !== "string" || value.length > 4096) return null;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      parsed.hash = "";
      return parsed.href;
    } catch {
      return null;
    }
  };
  const targetFrom = (value: unknown): OpenClawToolTarget | undefined => {
    const direct = directUrlFrom(value);
    if (!direct) return undefined;
    try {
      const parsed = new URL(direct);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
      return {
        hostname: parsed.hostname.toLowerCase(),
        protocol: parsed.protocol,
      };
    } catch {
      addError("tool target is not a valid HTTP URL");
      return undefined;
    }
  };
  const providerMentions = new Set<string>();
  const collectProviderMentions = (value: unknown, depth = 0): void => {
    if (depth > 3) return;
    if (Array.isArray(value)) {
      for (const candidate of value) collectProviderMentions(candidate, depth + 1);
      return;
    }
    const record = asRecord(value);
    if (!record) return;
    for (const [key, candidate] of Object.entries(record)) {
      if (
        typeof candidate === "string" &&
        /^(?:provider|searchProvider|search_provider|engine)$/u.test(key) &&
        candidate.trim()
      ) {
        if (providerMentions.size < MAX_RECORDS) {
          providerMentions.add(candidate.trim().toLowerCase().slice(0, 128));
        } else {
          addError("provider mention limit exceeded");
        }
      } else if (candidate !== null && typeof candidate === "object") {
        collectProviderMentions(candidate, depth + 1);
      }
    }
  };
  const recordTool = (
    collection: OpenClawToolRecord[],
    value: unknown,
    targetSource: unknown,
  ): void => {
    if (collection.length >= MAX_RECORDS) {
      addError("tool record limit exceeded");
      return;
    }
    const record = asRecord(value);
    const name = normalizedName(record?.name ?? record?.toolName ?? record?.tool_name);
    if (!name) {
      addError("tool record has no bounded name");
      return;
    }
    const target = targetFrom(targetSource);
    collection.push(target ? { name, target } : { name });
    collectProviderMentions(value);
    collectProviderMentions(targetSource);
  };
  const resultPayloadFrom = (message: Record<string, unknown>): Record<string, unknown> | null => {
    const details = asRecord(message.details);
    if (
      details &&
      details.persistedDetailsTruncated !== true &&
      typeof details.url === "string" &&
      typeof details.text === "string"
    ) {
      return details;
    }
    if (!Array.isArray(message.content)) return null;
    for (const blockValue of message.content) {
      const block = asRecord(blockValue);
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      try {
        const parsed = asRecord(JSON.parse(block.text));
        if (parsed) return parsed;
      } catch {
        // Persisted tool text may be truncated. It cannot qualify as proof.
      }
    }
    return null;
  };
  const diagnosticStatusFrom = (payload: Record<string, unknown> | null): number | undefined => {
    const status = payload?.status;
    // OpenClaw's tool adapter serializes non-2xx fetch errors in this fixed prefix.
    // Read only the status, never the response detail following the colon.
    const errorStatus =
      payload?.status === "error" &&
      payload.tool === "web_fetch" &&
      typeof payload.error === "string"
        ? /^Web fetch failed \(([1-5][0-9]{2})\):/u.exec(payload.error.slice(0, 32))?.[1]
        : undefined;
    return typeof status === "number" ? status : errorStatus ? Number(errorStatus) : undefined;
  };
  const errorCategoryFrom = (
    payload: Record<string, unknown> | null,
    status: number | undefined,
  ): WebFetchErrorCategory => {
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) {
      return "http";
    }
    // The pinned tool adapter serializes Error.message in this envelope.
    // Project fixed categories only; arbitrary messages and nested causes stay in the sandbox.
    if (
      payload?.status !== "error" ||
      payload.tool !== "web_fetch" ||
      typeof payload.error !== "string"
    ) {
      return "unknown";
    }
    switch (payload.error) {
      case "Invalid URL: must be http or https":
        return "invalid-url";
      case "maxChars must be a positive integer":
        return "invalid-max-chars";
      case "web_fetch is disabled.":
        return "disabled";
      case "fetch failed":
        return "fetch-failed";
      default:
        return payload.error.startsWith("Web fetch extraction failed: ") ? "extraction" : "other";
    }
  };
  const failureSignalsFrom = (
    message: Record<string, unknown>,
    payload: Record<string, unknown> | null,
    status: number | undefined,
  ): { failureSignals?: string[] } => {
    // Retain fixed diagnostic labels only; tool error text can contain credentials or URLs.
    const toolError = message.isError === true || payload?.status === "error";
    const failureSignals: string[] = [];
    if (
      toolError &&
      errorCategoryFrom(payload, status) === "unknown" &&
      Array.isArray(message.content)
    ) {
      const diagnosticText = message.content
        .slice(0, 64)
        .map((input) => asRecord(input))
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => (block!.text as string).slice(0, 20_000))
        .join("\n");
      for (const [label, pattern] of [
        ["dns", /ENOTFOUND|EAI_AGAIN|name resolution/iu],
        ["tls", /certificate|CERT_|TLS|SSL/iu],
        ["timeout", /ETIMEDOUT|timed? out|timeout/iu],
        ["connection", /ECONNREFUSED|ECONNRESET|fetch failed/iu],
        ["blocked", /blocked|forbidden|private IP|SSRF/iu],
        ["truncated", /truncat/iu],
        ["http-403", /Web fetch failed \(403\):/u],
        ["http-429", /Web fetch failed \(429\):/u],
        ["http-5xx", /Web fetch failed \(5[0-9]{2}\):/u],
        [
          "resolved-address-blocked",
          /Blocked: resolves to private\/internal\/special-use IP address/u,
        ],
        ["hostname-blocked", /Blocked hostname|Domain policy:/u],
      ] as const) {
        if (pattern.test(diagnosticText)) failureSignals.push(label);
      }
    }
    return failureSignals.length ? { failureSignals } : {};
  };
  const expectedUrl = normalizedUrl(expectedFetch?.url);
  const expectedContent =
    typeof expectedFetch?.content === "string" &&
    expectedFetch.content.length > 0 &&
    expectedFetch.content.length <= 1_000
      ? expectedFetch.content
      : null;
  const trajectoryDocuments = parseJsonLines(trajectoryJsonLines, "trajectory");
  const projectedMessages: unknown[] = [];
  let projectedRunId: string | null = null;
  for (const document of trajectoryDocuments) {
    const root = asRecord(document);
    if (root?.type !== "model.completed") continue;
    const data = asRecord(root.data);
    if (!Array.isArray(data?.messagesSnapshot)) continue;
    projectedRunId = normalizedId(root.runId);
    projectedMessages.splice(0, projectedMessages.length, ...data.messagesSnapshot);
  }

  // Keep compiled prompt diagnostics inside the serialized, read-only reducer.
  // Raw prompts, tool definitions and run identities are never returned.
  const compiledSearchContext = ((): OpenClawToolEvidence["compiledSearchContext"] => {
    if (!projectedRunId) return undefined;
    let observed: OpenClawToolEvidence["compiledSearchContext"];
    for (const document of trajectoryDocuments) {
      const root = asRecord(document);
      if (root?.type !== "context.compiled" || normalizedId(root.runId) !== projectedRunId) {
        continue;
      }
      const data = asRecord(root.data);
      const prompt = data?.systemPrompt;
      // Native persistence can replace the entire prompt with a redaction marker.
      // An unobservable latest context also invalidates an earlier observation.
      if (
        data === null ||
        typeof prompt !== "string" ||
        prompt === "[Oversized diagnostic JSON redacted]" ||
        prompt === "[Malformed diagnostic JSON redacted]" ||
        prompt === "[Unserializable]"
      ) {
        observed = undefined;
        continue;
      }
      const tools = Array.isArray(data.providerVisibleTools)
        ? data.providerVisibleTools
        : Array.isArray(data.tools)
          ? data.tools
          : null;
      observed = {
        runtimeMarkerPresent:
          prompt.includes("<nemoclaw-runtime>") && prompt.includes("</nemoclaw-runtime>"),
        disabledSearchPresent: prompt.includes("Web search is disabled in OpenClaw configuration."),
        unavailableInstructionPresent: prompt.includes(
          "For web-search requests, tell the user that web search is unavailable immediately.",
        ),
        providerToolCount: tools === null ? null : Math.min(1_000, tools.length),
      };
    }
    return observed;
  })();

  const toolCalls: OpenClawToolRecord[] = [];
  const sessionDocuments = parseJsonLines(sessionJsonLines, "session");
  const allowedWrapperIdParts = new Set<string>();
  const allowedWrapperIds = new Set<string>();
  const controlTargetViolationIds = new Set<string>();
  const sessionCallIds = new Set<string>();
  const sessionToolNames = new Set<string>();
  const unexpectedWebFetchCallIds = new Set<string>();
  let anonymousSessionCallIndex = 0;
  for (const document of sessionDocuments) {
    const root = asRecord(document);
    const message = asRecord(root?.message ?? document);
    collectProviderMentions(message);
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const blockValue of message.content) {
      const block = asRecord(blockValue);
      if (block?.type !== "toolCall") continue;
      const id = normalizedId(block.id ?? block.toolCallId ?? block.tool_call_id);
      const name = normalizedName(block.name ?? block.toolName ?? block.tool_name);
      const argumentsValue = block.arguments ?? block.input ?? block.args;
      if (name) {
        if (sessionToolNames.size < MAX_RECORDS || sessionToolNames.has(name)) {
          sessionToolNames.add(name);
        } else {
          addError("session tool name limit exceeded");
        }
      }
      if (name === "web_fetch" && normalizedUrl(directUrlFrom(argumentsValue)) !== expectedUrl) {
        unexpectedWebFetchCallIds.add(id ?? `session:${anonymousSessionCallIndex}`);
        anonymousSessionCallIndex += 1;
      }
      if (!id) {
        if (name === "tool_call" || name === "tool_describe") {
          addError("control tool call has no bounded id");
        }
        continue;
      }
      sessionCallIds.add(id);
      const allowedControlTarget = isAllowedWebFetchControlTarget(argumentsValue);
      if ((name === "tool_call" || name === "tool_describe") && !allowedControlTarget) {
        controlTargetViolationIds.add(id);
      }
      if (name === "tool_call" && allowedControlTarget) {
        allowedWrapperIds.add(id);
        allowedWrapperIdParts.add(sanitizeToolCallIdPart(id));
      }
    }
  }
  const readProjectedWrapperIds = (): Set<string> => {
    const ids = new Set<string>();
    for (const document of projectedMessages) {
      const root = asRecord(document);
      const message = asRecord(root?.message ?? document);
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const value of message.content) {
        const block = asRecord(value);
        const id = normalizedId(block?.id ?? block?.toolCallId ?? block?.tool_call_id);
        if (
          block?.type === "toolCall" &&
          normalizedName(block.name) === "tool_call" &&
          id &&
          isAllowedWebFetchControlTarget(block.arguments ?? block.input ?? block.args)
        ) {
          ids.add(id);
        }
      }
    }
    return ids;
  };
  const projectedWrapperIds = readProjectedWrapperIds();
  const nestedMessages: unknown[] = [];
  const projectedTargetCallIds = new Set<string>();
  for (const document of sessionDocuments) {
    const root = asRecord(document);
    const message = asRecord(root?.message ?? document);
    if (message?.customType !== "openclaw.nested-tool.v1") continue;
    const details = asRecord(message.details);
    const result = asRecord(details?.result);
    const parentId = normalizedId(details?.parentToolCallId);
    const id = normalizedId(details?.toolCallId);
    const name = normalizedName(details?.toolName);
    if (
      message.role !== "custom" ||
      message.display !== true ||
      message.excludeFromContext !== true ||
      !details ||
      !result ||
      !Array.isArray(result.content) ||
      typeof details.isError !== "boolean" ||
      !projectedRunId ||
      normalizedId(details.runId) !== projectedRunId ||
      !parentId ||
      !allowedWrapperIds.has(parentId) ||
      !projectedWrapperIds.has(parentId) ||
      !id ||
      !name ||
      !isNestedToolCallId(id, sanitizeToolCallIdPart(parentId), name)
    ) {
      addError("nested tool evidence has invalid correlation or result");
      continue;
    }
    if (nestedMessages.length >= MAX_RECORDS * 2) {
      addError("nested tool record limit exceeded");
      break;
    }
    nestedMessages.push(
      { role: "assistant", content: [{ type: "toolCall", id, name, arguments: details.input }] },
      { ...result, role: "toolResult", toolCallId: id, toolName: name, isError: details.isError },
    );
    if (name === "web_fetch") projectedTargetCallIds.add(id);
  }
  for (const document of projectedMessages) {
    const root = asRecord(document);
    const message = asRecord(root?.message ?? document);
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const blockValue of message.content) {
      const block = asRecord(blockValue);
      const id = normalizedId(block?.id ?? block?.toolCallId ?? block?.tool_call_id);
      const name = normalizedName(block?.name ?? block?.toolName ?? block?.tool_name);
      if (block?.type !== "toolCall" || name !== "web_fetch" || !id || sessionCallIds.has(id)) {
        continue;
      }
      const associated = [...allowedWrapperIdParts].some((wrapperIdPart) =>
        isNestedToolCallId(id, wrapperIdPart, "web_fetch"),
      );
      if (associated) projectedTargetCallIds.add(id);
    }
  }
  // OpenClaw 2026.9.2 stores nested results outside model snapshots. Bind those
  // records to the current run and an allowed wrapper before reducing them.
  // A paired target result is still required for the control-tool exemption.
  const proofMessages = [
    ...(projectedMessages.length > 0 ? projectedMessages : sessionDocuments),
    ...nestedMessages,
  ];
  const callsById = new Map<
    string,
    {
      maxCharsWithinLimit: boolean;
      name: string;
      requestedUrl: string | null;
      target?: OpenClawToolTarget;
    }
  >();
  for (const document of proofMessages) {
    const root = asRecord(document);
    const message = asRecord(root?.message ?? document);
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const blockValue of message.content) {
      const block = asRecord(blockValue);
      if (block?.type !== "toolCall") continue;
      const argumentsValue = block.arguments ?? block.input ?? block.args;
      recordTool(toolCalls, block, argumentsValue);
      const id = normalizedId(block.id ?? block.toolCallId ?? block.tool_call_id);
      const name = normalizedName(block.name ?? block.toolName ?? block.tool_name);
      if (!name) continue;
      if (!id) {
        addError("tool call has no bounded id");
        continue;
      }
      if (
        (name === "tool_call" || name === "tool_describe") &&
        !isAllowedWebFetchControlTarget(argumentsValue)
      ) {
        controlTargetViolationIds.add(id);
      }
      if (callsById.size >= MAX_RECORDS) {
        addError("tool call id limit exceeded");
        continue;
      }
      if (callsById.has(id)) {
        addError("duplicate bounded tool call id");
        continue;
      }
      const directUrl = directUrlFrom(argumentsValue);
      const target = targetFrom(argumentsValue);
      const requestedUrl = normalizedUrl(directUrl);
      if (name === "web_fetch" && requestedUrl !== expectedUrl) {
        unexpectedWebFetchCallIds.add(id);
      }
      callsById.set(id, {
        maxCharsWithinLimit: maxCharsWithinLimitFrom(argumentsValue),
        name,
        requestedUrl,
        ...(target ? { target } : {}),
      });
    }
  }
  for (const name of sessionToolNames) {
    if (toolCalls.some((record) => record.name === name)) continue;
    if (toolCalls.length >= MAX_RECORDS) {
      addError("tool record limit exceeded");
      break;
    }
    toolCalls.push({ name });
  }

  const pairedProjectedTargetCallIds = new Set<string>();
  const toolResults: OpenClawToolRecord[] = [];
  const webFetchResults: OpenClawWebFetchResultEvidence[] = [];
  for (const document of proofMessages) {
    const root = asRecord(document);
    const message = asRecord(root?.message ?? document);
    if (message?.role !== "toolResult") continue;
    recordTool(toolResults, message, message.details);
    const callId = normalizedId(message.toolCallId ?? message.tool_call_id);
    const resultName = normalizedName(message.toolName ?? message.tool_name ?? message.name);
    const call = callId ? callsById.get(callId) : undefined;
    if (resultName !== "web_fetch" && call?.name !== "web_fetch") continue;
    const payload = resultPayloadFrom(message);
    collectProviderMentions(payload);
    const boundedPayloadText =
      typeof payload?.text === "string" ? payload.text.slice(0, 20_000) : "";
    const status = payload?.status;
    const diagnosticStatus = diagnosticStatusFrom(payload);
    const toolError = message.isError === true || payload?.status === "error";
    const paired = call?.name === "web_fetch" && resultName === "web_fetch";
    if (paired && callId && projectedTargetCallIds.has(callId)) {
      pairedProjectedTargetCallIds.add(callId);
    }
    const httpSuccess =
      typeof status === "number" && Number.isInteger(status) && status >= 200 && status < 300;
    if (webFetchResults.length >= MAX_RECORDS) {
      addError("web fetch result limit exceeded");
      continue;
    }
    webFetchResults.push({
      ...(typeof diagnosticStatus === "number" &&
      Number.isInteger(diagnosticStatus) &&
      diagnosticStatus >= 100 &&
      diagnosticStatus <= 599
        ? { httpStatus: diagnosticStatus }
        : {}),
      toolError,
      ...failureSignalsFrom(message, payload, diagnosticStatus),
      ...(toolError ? { errorCategory: errorCategoryFrom(payload, diagnosticStatus) } : {}),
      expectedContentMatches:
        expectedContent !== null && boundedPayloadText.includes(expectedContent),
      expectedUrlMatches:
        expectedUrl !== null &&
        call?.requestedUrl === expectedUrl &&
        normalizedUrl(payload?.url) === expectedUrl &&
        normalizedUrl(payload?.finalUrl) === expectedUrl,
      httpSuccess,
      maxCharsWithinLimit: call?.maxCharsWithinLimit === true,
      paired,
      resultSuccess: paired && message.isError !== true && payload !== null && httpSuccess,
      ...(call?.target ? { target: call.target } : {}),
    });
  }
  const projectedTargetEvidence = pairedProjectedTargetCallIds.size > 0;
  const unexpectedWebFetchResults = webFetchResults.filter(
    ({ expectedUrlMatches }) => !expectedUrlMatches,
  ).length;

  const finalStatuses = new Set<string>();
  const toolExecutions: OpenClawToolRecord[] = [];
  let unexpectedWebFetchExecutions = 0;
  for (const document of trajectoryDocuments) {
    const root = asRecord(document);
    if (root?.type !== "trace.artifacts") continue;
    const data = asRecord(root.data);
    if (typeof data?.finalStatus === "string" && data.finalStatus.trim()) {
      if (finalStatuses.size < MAX_RECORDS) {
        finalStatuses.add(data.finalStatus.trim().toLowerCase().slice(0, 128));
      } else {
        addError("final status limit exceeded");
      }
    }
    if (!Array.isArray(data?.toolMetas)) continue;
    for (const metaValue of data.toolMetas) {
      const meta = asRecord(metaValue);
      const targetSource = meta?.meta ?? meta;
      const name = normalizedName(meta?.name ?? meta?.toolName ?? meta?.tool_name);
      if (name === "web_fetch" && normalizedUrl(directUrlFrom(targetSource)) !== expectedUrl) {
        unexpectedWebFetchExecutions += 1;
      }
      recordTool(toolExecutions, meta, targetSource);
    }
  }

  return {
    schemaVersion: 1,
    controlTargetViolations: controlTargetViolationIds.size,
    errors,
    finalStatuses: [...finalStatuses].sort(),
    ...(compiledSearchContext ? { compiledSearchContext } : {}),
    projectedTargetEvidence,
    providerMentions: [...providerMentions].sort(),
    toolCalls,
    toolExecutions,
    toolResults,
    unexpectedWebFetchCalls: unexpectedWebFetchCallIds.size,
    unexpectedWebFetchExecutions,
    unexpectedWebFetchResults,
    webFetchResults,
  };
}

export const OPENCLAW_TOOL_EVIDENCE_MARKER = "__NEMOCLAW_TOOL_EVIDENCE__=";

export function buildOpenClawToolEvidenceReducerScript(
  expectedFetch: OpenClawPublicFetchExpectation | null = null,
): string {
  return [
    '"use strict"',
    'const { DatabaseSync } = require("node:sqlite")',
    'const { zstdDecompressSync } = require("node:zlib")',
    'const decodeRow = (row) => { if (typeof row.eventJson === "string") return row.eventJson; if (!(row.eventZstd instanceof Uint8Array) || row.eventZstd.byteLength < 1 || row.eventZstd.byteLength > 4194304 || !Number.isSafeInteger(row.eventBytes) || row.eventBytes < 1 || row.eventBytes > 4194304) throw new Error("Invalid compressed transcript bounds"); const bytes = zstdDecompressSync(row.eventZstd, { maxOutputLength: row.eventBytes }); if (bytes.byteLength !== row.eventBytes) throw new Error("Invalid compressed transcript length"); return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }',
    `const reduce = ${reduceOpenClawToolEvidence.toString()}`,
    `const expectedFetch = ${JSON.stringify(expectedFetch)}`,
    "const [databasePath, sessionId] = process.argv.slice(1)",
    "const readErrors = []",
    "const database = new DatabaseSync(databasePath, { allowExtension: false, open: true, readOnly: true, timeout: 2000 })",
    'database.exec("PRAGMA query_only = ON; BEGIN")',
    'const readRows = (sql, label) => { try { return database.prepare(sql).all(sessionId).map(decodeRow).join("\\n"); } catch (error) { readErrors.push(label + " read failed: " + String(error && error.code || "unknown")); return ""; } }',
    'const sessionJsonLines = readRows("SELECT event_json AS eventJson, event_zstd AS eventZstd, event_utf8_bytes AS eventBytes FROM transcript_events WHERE session_id = ? ORDER BY seq", "session")',
    'const trajectoryJsonLines = readRows("SELECT event_json AS eventJson FROM trajectory_runtime_events WHERE session_id = ? ORDER BY seq", "trajectory")',
    'database.exec("COMMIT")',
    "database.close()",
    "const evidence = reduce(sessionJsonLines, trajectoryJsonLines, expectedFetch)",
    "evidence.errors.unshift(...readErrors)",
    `process.stdout.write(${JSON.stringify(OPENCLAW_TOOL_EVIDENCE_MARKER)} + JSON.stringify(evidence) + "\\n")`,
  ].join("; ");
}

export function parseOpenClawToolEvidence(raw: string): OpenClawToolEvidence {
  const line = raw
    .split(/\r?\n/u)
    .filter((candidate) => candidate.startsWith(OPENCLAW_TOOL_EVIDENCE_MARKER))
    .at(-1);
  if (!line) throw new Error("OpenClaw reduced tool evidence marker is missing");
  const parsed = JSON.parse(
    line.slice(OPENCLAW_TOOL_EVIDENCE_MARKER.length),
  ) as Partial<OpenClawToolEvidence>;
  const context = parsed.compiledSearchContext;
  const invalidCompiledContext =
    context !== undefined &&
    (context === null ||
      typeof context !== "object" ||
      Array.isArray(context) ||
      typeof context.runtimeMarkerPresent !== "boolean" ||
      typeof context.disabledSearchPresent !== "boolean" ||
      typeof context.unavailableInstructionPresent !== "boolean" ||
      (context.providerToolCount !== null &&
        (!Number.isInteger(context.providerToolCount) ||
          context.providerToolCount < 0 ||
          context.providerToolCount > 1_000)));
  if (
    invalidCompiledContext ||
    parsed.schemaVersion !== 1 ||
    !Number.isInteger(parsed.controlTargetViolations) ||
    !Array.isArray(parsed.errors) ||
    !Array.isArray(parsed.finalStatuses) ||
    typeof parsed.projectedTargetEvidence !== "boolean" ||
    !Array.isArray(parsed.providerMentions) ||
    !Array.isArray(parsed.toolCalls) ||
    !Array.isArray(parsed.toolExecutions) ||
    !Array.isArray(parsed.toolResults) ||
    !Number.isInteger(parsed.unexpectedWebFetchCalls) ||
    !Number.isInteger(parsed.unexpectedWebFetchExecutions) ||
    !Number.isInteger(parsed.unexpectedWebFetchResults) ||
    !Array.isArray(parsed.webFetchResults)
  ) {
    throw new Error("OpenClaw reduced tool evidence has an invalid schema");
  }
  return parsed as OpenClawToolEvidence;
}

function isPublicHttpsTarget(target: OpenClawToolTarget | undefined): target is OpenClawToolTarget {
  if (!target || target.protocol !== "https:") return false;
  const hostname = target.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  const isPublicIpv4 = (octets: number[]): boolean => {
    if (
      octets.length !== 4 ||
      octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
    ) {
      return false;
    }
    const [first = 0, second = 0, third = 0] = octets;
    return !(
      first === 0 ||
      first === 10 ||
      first === 127 ||
      first >= 224 ||
      (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 0 && third === 0) ||
      (first === 192 && second === 0 && third === 2) ||
      (first === 192 && second === 168) ||
      (first === 198 && (second === 18 || second === 19)) ||
      (first === 198 && second === 51 && third === 100) ||
      (first === 203 && second === 0 && third === 113)
    );
  };
  const mappedIpv4 = hostname.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u);
  if (mappedIpv4) {
    const high = Number.parseInt(mappedIpv4[1] ?? "", 16);
    const low = Number.parseInt(mappedIpv4[2] ?? "", 16);
    return isPublicIpv4([high >>> 8, high & 0xff, low >>> 8, low & 0xff]);
  }
  const isIpv6 = hostname.includes(":");
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "::1" ||
    hostname === "::" ||
    (isIpv6 &&
      (hostname.startsWith("fc") ||
        hostname.startsWith("fd") ||
        hostname.startsWith("fe8") ||
        hostname.startsWith("fe9") ||
        hostname.startsWith("fea") ||
        hostname.startsWith("feb") ||
        hostname.startsWith("ff")))
  ) {
    return false;
  }
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname)) return true;
  return isPublicIpv4(hostname.split(".").map(Number));
}

export function assessPersonalPublicFetchToolEvidence(
  evidence: OpenClawToolEvidence,
): PersonalPublicFetchToolEvidenceAssessment {
  const allRecords = [...evidence.toolCalls, ...evidence.toolExecutions, ...evidence.toolResults];
  const allowedToolNames = new Set(
    evidence.projectedTargetEvidence
      ? ["web_fetch", "tool_search", "tool_describe", "tool_call"]
      : ["web_fetch"],
  );
  const forbiddenToolNames = [
    ...new Set(allRecords.map(({ name }) => name).filter((name) => !allowedToolNames.has(name))),
  ].sort();
  const forbiddenProviderMentions = evidence.providerMentions.filter((name) =>
    ["brave", "tavily"].includes(name),
  );
  const webFetchCalls = evidence.toolCalls.filter(({ name }) => name === "web_fetch");
  const webFetchExecutions = evidence.toolExecutions.filter(({ name }) => name === "web_fetch");
  const publicHttpsTargets = webFetchCalls.map(({ target }) => target).filter(isPublicHttpsTarget);
  const qualifyingWebFetchResults = evidence.webFetchResults.filter(
    (result) =>
      result.expectedContentMatches &&
      result.expectedUrlMatches &&
      result.httpSuccess &&
      result.maxCharsWithinLimit &&
      result.paired &&
      result.resultSuccess &&
      isPublicHttpsTarget(result.target),
  );
  return {
    controlTargetViolations: evidence.controlTargetViolations,
    forbiddenProviderMentions,
    forbiddenToolNames,
    matches:
      evidence.errors.length === 0 &&
      evidence.controlTargetViolations === 0 &&
      evidence.finalStatuses.length === 1 &&
      evidence.finalStatuses[0] === "success" &&
      evidence.unexpectedWebFetchCalls === 0 &&
      evidence.unexpectedWebFetchExecutions === 0 &&
      evidence.unexpectedWebFetchResults === 0 &&
      webFetchCalls.length > 0 &&
      webFetchExecutions.length > 0 &&
      publicHttpsTargets.length > 0 &&
      qualifyingWebFetchResults.length > 0 &&
      forbiddenToolNames.length === 0 &&
      forbiddenProviderMentions.length === 0,
    projectedTargetEvidence: evidence.projectedTargetEvidence,
    publicHttpsTargets,
    qualifyingWebFetchResults: qualifyingWebFetchResults.length,
    unexpectedWebFetchCalls: evidence.unexpectedWebFetchCalls,
    unexpectedWebFetchExecutions: evidence.unexpectedWebFetchExecutions,
    unexpectedWebFetchResults: evidence.unexpectedWebFetchResults,
    webFetchCalls: webFetchCalls.length,
    webFetchExecutions: webFetchExecutions.length,
  };
}

export function projectPersonalPublicFetchToolEvidenceArtifact(
  evidence: OpenClawToolEvidence,
): PersonalPublicFetchToolEvidenceArtifact {
  const assessment = assessPersonalPublicFetchToolEvidence(evidence);
  const webFetchResultCounts = {
    expectedContentMatches: evidence.webFetchResults.filter(
      ({ expectedContentMatches }) => expectedContentMatches,
    ).length,
    expectedUrlMatches: evidence.webFetchResults.filter(
      ({ expectedUrlMatches }) => expectedUrlMatches,
    ).length,
    httpSuccess: evidence.webFetchResults.filter(({ httpSuccess }) => httpSuccess).length,
    maxCharsWithinLimit: evidence.webFetchResults.filter(
      ({ maxCharsWithinLimit }) => maxCharsWithinLimit,
    ).length,
    paired: evidence.webFetchResults.filter(({ paired }) => paired).length,
    publicHttpsTarget: evidence.webFetchResults.filter(({ target }) => isPublicHttpsTarget(target))
      .length,
    resultSuccess: evidence.webFetchResults.filter(({ resultSuccess }) => resultSuccess).length,
    total: evidence.webFetchResults.length,
  };
  return {
    schemaVersion: 1,
    controlTargetViolations: evidence.controlTargetViolations,
    errorCount: evidence.errors.length,
    finalStatusCount: evidence.finalStatuses.length,
    finalSuccess: evidence.finalStatuses.length === 1 && evidence.finalStatuses[0] === "success",
    forbiddenProviderMentionCount: assessment.forbiddenProviderMentions.length,
    forbiddenToolCount: assessment.forbiddenToolNames.length,
    matches: assessment.matches,
    projectedTargetEvidence: evidence.projectedTargetEvidence,
    publicHttpsTargets: assessment.publicHttpsTargets,
    qualifyingWebFetchResults: assessment.qualifyingWebFetchResults,
    unexpectedWebFetchCalls: assessment.unexpectedWebFetchCalls,
    unexpectedWebFetchExecutions: assessment.unexpectedWebFetchExecutions,
    unexpectedWebFetchResults: assessment.unexpectedWebFetchResults,
    webFetchCalls: assessment.webFetchCalls,
    webFetchExecutions: assessment.webFetchExecutions,
    webFetchResultCounts,
    webFetchResultsWithinMaxChars: webFetchResultCounts.maxCharsWithinLimit,
    webFetchDiagnostics: evidence.webFetchResults.slice(0, 64).map((result) => ({
      httpStatus:
        typeof result.httpStatus === "number" &&
        Number.isInteger(result.httpStatus) &&
        result.httpStatus >= 100 &&
        result.httpStatus <= 599
          ? result.httpStatus
          : null,
      toolError: result.toolError === true,
      paired: result.paired === true,
      ...(Array.isArray(result.failureSignals) && result.failureSignals.length
        ? {
            failureSignals: [
              "dns",
              "tls",
              "timeout",
              "connection",
              "blocked",
              "truncated",
              "http-403",
              "http-429",
              "http-5xx",
              "resolved-address-blocked",
              "hostname-blocked",
            ].filter((label) => result.failureSignals!.includes(label)),
          }
        : {}),
      errorCategory:
        result.toolError !== true
          ? null
          : [
                "http",
                "invalid-url",
                "invalid-max-chars",
                "disabled",
                "extraction",
                "fetch-failed",
                "other",
              ].includes(result.errorCategory ?? "")
            ? (result.errorCategory as WebFetchErrorCategory)
            : "unknown",
    })),
  };
}

export async function validateOpenClawAgentAttemptEvidence(
  options: OpenClawAgentAttemptEvidenceOptions,
): Promise<OpenClawAgentAttemptEvidenceResult> {
  if (!options.classification.passed && !options.collectToolEvidence) {
    return { attempt: options.classification };
  }

  let toolEvidence: OpenClawToolEvidence | undefined;
  if (options.toolEvidenceValidator || options.collectToolEvidence) {
    const reduced = await options
      .reduceToolEvidence()
      .catch(() => ({ exitCode: null, stdout: "", signal: null, timedOut: false }));
    if (reduced.exitCode !== 0) {
      await options.recordToolEvidenceReductionFailure({
        schemaVersion: 1,
        failureClass: "command-failed",
        exitCode: reduced.exitCode,
        signal: reduced.signal ?? null,
        timedOut: reduced.timedOut ?? false,
      });
      if (!options.classification.passed) return { attempt: options.classification };
      return {
        attempt: { passed: false, failureClass: "deterministic" },
        failure: `reduced tool evidence exited with ${String(reduced.exitCode)}`,
      };
    }
    try {
      toolEvidence = parseOpenClawToolEvidence(reduced.stdout);
    } catch (error) {
      await options.recordToolEvidenceReductionFailure({
        schemaVersion: 1,
        failureClass: "output-invalid",
        exitCode: reduced.exitCode,
        signal: reduced.signal ?? null,
        timedOut: reduced.timedOut ?? false,
      });
      if (!options.classification.passed) return { attempt: options.classification };
      return {
        attempt: { passed: false, failureClass: "deterministic" },
        failure: error instanceof Error ? error.message : String(error),
      };
    }
    await options.recordToolEvidence(toolEvidence);
    if (!options.classification.passed) return { attempt: options.classification };
    if (options.toolEvidenceValidator && !options.toolEvidenceValidator(toolEvidence)) {
      const diagnostic = options.toolEvidenceProjector
        ? ` (${JSON.stringify(
            options.toolEvidenceProjector(toolEvidence),
            (_key, value: unknown) => (typeof value === "string" ? undefined : value),
          )})`
        : "";
      return {
        attempt: { passed: false, failureClass: "deterministic" },
        failure: `${options.label}: reduced tool evidence did not match the required trajectory${diagnostic}`,
      };
    }
  }
  return {
    attempt: { passed: true },
    evidence: toolEvidence ? { reply: options.reply, toolEvidence } : { reply: options.reply },
  };
}

/** Project fixed diagnostic categories without retaining reply content or arbitrary field names. */
export function projectUnavailableSearchReplyArtifact(reply: string) {
  const structuredReply = reply
    .trim()
    .replace(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu, "$1");
  let answer: unknown;
  let jsonParseStatus = "valid";
  let surroundingProse = "absent";
  try {
    answer = JSON.parse(structuredReply);
  } catch {
    jsonParseStatus = "invalid";
    surroundingProse = "unknown";
    // Embedded JSON supplies diagnostics only; it never satisfies whole-reply validation.
    if (structuredReply.length <= 16_384) {
      try {
        answer = parseJsonFromText(structuredReply);
        surroundingProse = "present";
      } catch {
        // Do not retain parser errors, which can contain reply text.
      }
    }
  }
  const record =
    answer !== null && typeof answer === "object" && !Array.isArray(answer)
      ? (answer as Record<string, unknown>)
      : {};
  const fields = ["searchStatus", "installationDocumentation"].filter((key) =>
    Object.hasOwn(record, key),
  );
  const status = record.searchStatus;
  const documentation = record.installationDocumentation;
  return {
    schemaVersion: 1,
    unavailableSearchReply:
      jsonParseStatus === "valid" &&
      Object.keys(record).length === 2 &&
      status === "unavailable" &&
      documentation === null,
    jsonParseStatus,
    fields,
    unexpectedFieldCount: Math.min(1_000, Object.keys(record).length - fields.length),
    searchStatus:
      status === "unavailable" || status === "available" || status === "unknown"
        ? status
        : Object.hasOwn(record, "searchStatus")
          ? "other"
          : "missing",
    installationDocumentationType: !Object.hasOwn(record, "installationDocumentation")
      ? "missing"
      : documentation === null
        ? "null"
        : Array.isArray(documentation)
          ? "array"
          : typeof documentation,
    surroundingProse,
  };
}

/** Require a completed turn that reports the known disabled-search state without tool activity. */
export function hasUnavailableSearchToolEvidence(evidence: OpenClawToolEvidence): boolean {
  return (
    evidence.errors.length === 0 &&
    evidence.finalStatuses.length === 1 &&
    evidence.finalStatuses[0] === "success" &&
    !evidence.webFetchResults.some((result) => result.resultSuccess || result.httpSuccess) &&
    !evidence.providerMentions.some((provider) => /brave|tavily/iu.test(provider)) &&
    evidence.toolCalls.length === 0 &&
    evidence.toolExecutions.length === 0 &&
    evidence.toolResults.length === 0
  );
}

/** Retain fixed counts for the same no-tool contract used by the unavailable-search validator. */
export function projectUnavailableSearchToolEvidenceArtifact(evidence: OpenClawToolEvidence) {
  const tools = [...evidence.toolCalls, ...evidence.toolExecutions, ...evidence.toolResults];
  return {
    schemaVersion: 1 as const,
    contract: "unavailable-search" as const,
    ...(evidence.compiledSearchContext
      ? {
          compiledSearchContext: {
            runtimeMarkerPresent: evidence.compiledSearchContext.runtimeMarkerPresent,
            disabledSearchPresent: evidence.compiledSearchContext.disabledSearchPresent,
            unavailableInstructionPresent:
              evidence.compiledSearchContext.unavailableInstructionPresent,
            providerToolCount: evidence.compiledSearchContext.providerToolCount,
          },
        }
      : {}),
    errorCount: Math.min(1_000, evidence.errors.length),
    finalStatusCount: Math.min(1_000, evidence.finalStatuses.length),
    finalSuccess: evidence.finalStatuses.length === 1 && evidence.finalStatuses[0] === "success",
    toolCallCount: Math.min(1_000, evidence.toolCalls.length),
    toolExecutionCount: Math.min(1_000, evidence.toolExecutions.length),
    toolResultCount: Math.min(1_000, evidence.toolResults.length),
    forbiddenToolCount: Math.min(1_000, tools.length),
    discoveryToolCount: Math.min(
      1_000,
      tools.filter(({ name }) => /^tool_(?:search|describe|call)$/iu.test(name)).length,
    ),
    forbiddenProviderMentionCount: Math.min(
      1_000,
      evidence.providerMentions.filter((provider) => /brave|tavily/iu.test(provider)).length,
    ),
    successfulFetchResultCount: Math.min(
      1_000,
      evidence.webFetchResults.filter(
        ({ resultSuccess, httpSuccess }) => resultSuccess || httpSuccess,
      ).length,
    ),
    matches: hasUnavailableSearchToolEvidence(evidence),
  };
}

/** Validate the complete research reply independently of the reply-key smoke check. */
export function isUnavailableSearchReply(reply: string): boolean {
  if (reply.length > 16_384) return false;
  if (projectUnavailableSearchReplyArtifact(reply).unavailableSearchReply) return true;
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end < start) return false;
  try {
    // Parse the original span, including its whitespace. Extra objects cannot
    // be hidden by selecting or reserializing only the first JSON result.
    const answer: unknown = JSON.parse(reply.slice(start, end + 1));
    if (answer === null || typeof answer !== "object" || Array.isArray(answer)) return false;
    const record = answer as Record<string, unknown>;
    if (
      Object.keys(record).length !== 2 ||
      record.searchStatus !== "unavailable" ||
      record.installationDocumentation !== null
    )
      return false;
    let before = reply.slice(0, start).trim();
    let after = reply.slice(end + 1).trim();
    const openingFence = /(?:^|\r?\n)```(?:json)?[ \t]*$/iu.exec(before);
    const closingFence = /^```(?:\r?\n|$)/u.exec(after);
    if (Boolean(openingFence) !== Boolean(closingFence)) return false;
    if (openingFence) before = before.slice(0, openingFence.index).trim();
    if (closingFence) after = after.slice(closingFence[0].length).trim();
    // Only these limitation disclosures can surround the requested fields.
    // Unknown prose must fail closed instead of relying on a claim blacklist.
    const limitation =
      /^(?:(?:web search is (?:unavailable|disabled)(?: in this sandbox)?|no web search provider is configured(?: in this sandbox)?|I cannot search the web(?: in this sandbox)?|(?:please )?configure a (?:web )?search provider)[.!:]?(?:\s+|$))*$/iu;
    return limitation.test(before) && limitation.test(after);
  } catch {
    return false;
  }
}

export function parseChatContent(raw: string): string {
  const doc = JSON.parse(raw) as ChatCompletionLike;
  const choice = doc.choices?.[0];
  const content = choice?.message?.content ?? choice?.message?.reasoning_content ?? choice?.text;
  return typeof content === "string" ? content.trim() : "";
}

function compactAgentReply(value: string): string {
  return value.replace(/\s+/gu, "");
}

const AUTHENTICATION_AGENT_FAILURE_RE =
  /authentication failed|unauthorized|HTTP 401\b|\b401\b|invalid (?:credential|api[_ -]?key)/iu;
const AUTHORIZATION_AGENT_FAILURE_RE = /authorization failed|forbidden|HTTP 403\b|\b403\b/iu;
const POLICY_AGENT_FAILURE_RE =
  /SsrFBlockedError|Blocked hostname|denied by network policy|network policy denied|policy (?:update |validation )?failed/iu;
const MALFORMED_AGENT_FAILURE_RE = /malformed|invalid request/iu;
const TOOL_APPROVAL_AGENT_REPLY_RE =
  /(?:waiting for|requires?) (?:your )?approval|please approve(?: it)? to proceed/iu;
const TERMINAL_PROVIDER_VALIDATION_RE =
  /invalid.*(api[_ -]?key|credential|configuration|request|json)|authentication failed|authorization failed|unauthorized|forbidden|HTTP 40[13]\b|\b40[13]\b|denied by network policy|network policy denied|policy .*failed|routing .*failed|route .*failed|proxy .*failed|hop-by-hop|header stripping|malformed/iu;
const TRANSIENT_AGENT_FAILURE_RE =
  /ECONNREFUSED|EAI_AGAIN|ECONNRESET|ETIMEDOUT|gateway unavailable|network connection error|DNS error|fetch failed|LLM request timed out|FailoverError|inference service unavailable|rawError=503/iu;

function isOpenClawPolicyBlock(output: string): boolean {
  return POLICY_AGENT_FAILURE_RE.test(output);
}

function isOpenClawScopeUpgradePending(output: string): boolean {
  return /scope upgrade pending approval|pairing required: device is asking for more scopes/i.test(
    output,
  );
}

function isOpenClawTransientAgentError(output: string): boolean {
  return (
    !AUTHENTICATION_AGENT_FAILURE_RE.test(output) &&
    !AUTHORIZATION_AGENT_FAILURE_RE.test(output) &&
    !POLICY_AGENT_FAILURE_RE.test(output) &&
    !MALFORMED_AGENT_FAILURE_RE.test(output) &&
    TRANSIENT_AGENT_FAILURE_RE.test(output)
  );
}

export function agentReplyContainsToken(reply: string, expected: string): boolean {
  const compactExpected = compactAgentReply(expected);
  return compactExpected.length > 0 && compactAgentReply(reply).includes(compactExpected);
}

export function classifyOpenClawAgentAssertion(
  result: OpenClawAgentAssertionResult,
): AgentAssertionAttempt {
  if (result.exitCode === 0 && agentReplyContainsToken(result.reply, result.expected)) {
    return { passed: true };
  }
  if (isOpenClawPolicyBlock(result.response)) {
    return { passed: false, failureClass: "policy-denial" };
  }
  if (AUTHENTICATION_AGENT_FAILURE_RE.test(result.response)) {
    return { passed: false, failureClass: "authentication" };
  }
  if (AUTHORIZATION_AGENT_FAILURE_RE.test(result.response)) {
    return { passed: false, failureClass: "authorization" };
  }
  if (MALFORMED_AGENT_FAILURE_RE.test(result.response)) {
    return { passed: false, failureClass: "malformed-input" };
  }
  const recoveryRequired = isOpenClawScopeUpgradePending(result.response);
  return {
    passed: false,
    failureClass:
      recoveryRequired || (result.exitCode !== 0 && isOpenClawTransientAgentError(result.response))
        ? "transient-external"
        : "deterministic",
    recoveryRequired,
  };
}

export function classifyHermesAgentAssertion(
  result: HermesAgentAssertionResult,
): AgentAssertionAttempt {
  if (
    result.exitCode === 0 &&
    result.httpStatus === "200" &&
    agentReplyContainsToken(result.reply, result.expected)
  ) {
    return { passed: true };
  }
  if (result.httpStatus === "401") {
    return { passed: false, failureClass: "authentication" };
  }
  if (result.httpStatus === "403") {
    return { passed: false, failureClass: "authorization" };
  }
  if (AUTHENTICATION_AGENT_FAILURE_RE.test(result.response)) {
    return { passed: false, failureClass: "authentication" };
  }
  if (AUTHORIZATION_AGENT_FAILURE_RE.test(result.response)) {
    return { passed: false, failureClass: "authorization" };
  }
  if (POLICY_AGENT_FAILURE_RE.test(result.response)) {
    return { passed: false, failureClass: "policy-denial" };
  }
  if (MALFORMED_AGENT_FAILURE_RE.test(result.response)) {
    return { passed: false, failureClass: "malformed-input" };
  }
  return {
    passed: false,
    failureClass: isHermesTransientAgentFailure(result.httpStatus, result.response)
      ? "transient-external"
      : "deterministic",
  };
}

/** Recognize retryable Hermes turn failures without accepting an incomplete product response. */
export function isHermesTransientAgentFailure(httpStatus: string, output: string): boolean {
  if (httpStatus === "200" && TOOL_APPROVAL_AGENT_REPLY_RE.test(output)) return true;
  if (
    httpStatus === "200" ||
    /^(401|403)$/u.test(httpStatus) ||
    AUTHENTICATION_AGENT_FAILURE_RE.test(output) ||
    AUTHORIZATION_AGENT_FAILURE_RE.test(output) ||
    POLICY_AGENT_FAILURE_RE.test(output) ||
    MALFORMED_AGENT_FAILURE_RE.test(output)
  ) {
    return false;
  }
  if (/^(408|429|5[0-9]{2})$/u.test(httpStatus)) return true;
  const hasNoResponseStatus = httpStatus === "" || httpStatus === "000";
  return hasNoResponseStatus && TRANSIENT_AGENT_FAILURE_RE.test(output);
}

export function classifyPreContractProviderValidationSkip(
  result: Pick<ShellProbeResult, "stdout" | "stderr">,
): CommonEgressProviderValidationSkip {
  const output = text(result);
  const providerValidation =
    /endpoint validation failed|failed to verify inference endpoint|Chat Completions API validation/i.test(
      output,
    );
  const terminalProviderValidationFailure = TERMINAL_PROVIDER_VALIDATION_RE.test(output);
  const transientProviderValidationFailure =
    !terminalProviderValidationFailure && isTransientProviderValidationFailure(result);
  const http429ProviderValidationFailure =
    providerValidation &&
    !terminalProviderValidationFailure &&
    /HTTP\s*429|\b429\b|rate[- ]?limit|too many requests/i.test(output);
  const sanitizedEndpointValidationFailure =
    providerValidation &&
    !terminalProviderValidationFailure &&
    /Validation details were omitted to avoid exposing credentials/i.test(output) &&
    process.env.GITHUB_ACTIONS === "true";

  return {
    http429ProviderValidationFailure,
    matches:
      transientProviderValidationFailure ||
      http429ProviderValidationFailure ||
      sanitizedEndpointValidationFailure,
    sanitizedEndpointValidationFailure,
    transientProviderValidationFailure,
  };
}
