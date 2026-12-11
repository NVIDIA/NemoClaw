// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Pure parsing/classification helpers shared by the common-egress-agent live
// E2E target and its fast support tests. They own OpenClaw framing, disabled-search
// evidence, expected-token matching and provider-validation skip classification.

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

export interface OpenClawToolRecord {
  name: string;
}

export interface OpenClawToolEvidence {
  schemaVersion: 1;
  errors: string[];
  finalStatuses: string[];
  providerMentions: string[];
  toolCalls: OpenClawToolRecord[];
  toolExecutions: OpenClawToolRecord[];
  toolResults: OpenClawToolRecord[];
  webFetchResults: { httpSuccess: boolean }[];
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

interface AgentAssertionRetryOptions {
  attempts: number;
  delayMs: (attempt: number) => number;
  onEvidence: (evidence: RetryEvidence) => Promise<void> | void;
  run: (attempt: number) => Promise<AgentAssertionAttempt>;
  sleep?: (milliseconds: number) => Promise<void>;
}

export type OpenClawToolEvidenceArtifact = ReturnType<
  typeof projectUnavailableSearchToolEvidenceArtifact
>;

export interface OpenClawAgentAttemptEvidenceOptions {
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

/** Reduce session activity to the bounded no-tool evidence used by C1. */
export function reduceOpenClawToolEvidence(
  sessionJsonLines: string,
  trajectoryJsonLines: string,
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
    metadata: unknown,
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
    collection.push({ name });
    collectProviderMentions(value);
    collectProviderMentions(metadata);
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
  const trajectoryDocuments = parseJsonLines(trajectoryJsonLines, "trajectory");
  const projectedMessages: unknown[] = [];
  for (const document of trajectoryDocuments) {
    const root = asRecord(document);
    if (root?.type !== "model.completed") continue;
    const data = asRecord(root.data);
    if (!Array.isArray(data?.messagesSnapshot)) continue;
    projectedMessages.splice(0, projectedMessages.length, ...data.messagesSnapshot);
  }

  const sessionDocuments = parseJsonLines(sessionJsonLines, "session");
  const sessionToolNames = new Set<string>();
  for (const document of sessionDocuments) {
    const root = asRecord(document);
    const message = asRecord(root?.message ?? document);
    collectProviderMentions(message);
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const blockValue of message.content) {
      const block = asRecord(blockValue);
      if (block?.type !== "toolCall") continue;
      const name = normalizedName(block.name ?? block.toolName ?? block.tool_name);
      if (!name) continue;
      if (sessionToolNames.size < MAX_RECORDS || sessionToolNames.has(name)) {
        sessionToolNames.add(name);
      } else {
        addError("session tool name limit exceeded");
      }
    }
  }
  // Keep projected activity and session-only names so a snapshot cannot hide a call.
  const proofMessages = projectedMessages.length > 0 ? projectedMessages : sessionDocuments;
  const toolCalls: OpenClawToolRecord[] = [];
  const callsById = new Map<string, string>();
  for (const document of proofMessages) {
    const root = asRecord(document);
    const message = asRecord(root?.message ?? document);
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const blockValue of message.content) {
      const block = asRecord(blockValue);
      if (block?.type !== "toolCall") continue;
      recordTool(toolCalls, block, block.arguments ?? block.input ?? block.args);
      const id = normalizedId(block.id ?? block.toolCallId ?? block.tool_call_id);
      const name = normalizedName(block.name ?? block.toolName ?? block.tool_name);
      if (!name) continue;
      if (!id) {
        addError("tool call has no bounded id");
        continue;
      }
      if (callsById.size >= MAX_RECORDS) {
        addError("tool call id limit exceeded");
        continue;
      }
      if (callsById.has(id)) {
        addError("duplicate bounded tool call id");
        continue;
      }
      callsById.set(id, name);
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
  const toolResults: OpenClawToolRecord[] = [];
  const webFetchResults: { httpSuccess: boolean }[] = [];
  for (const document of proofMessages) {
    const root = asRecord(document);
    const message = asRecord(root?.message ?? document);
    if (message?.role !== "toolResult") continue;
    recordTool(toolResults, message, message.details);
    const id = normalizedId(message.toolCallId ?? message.tool_call_id);
    const name = normalizedName(message.toolName ?? message.tool_name ?? message.name);
    if (name !== "web_fetch" && (!id || callsById.get(id) !== "web_fetch")) continue;
    const payload = resultPayloadFrom(message);
    collectProviderMentions(payload);
    if (webFetchResults.length >= MAX_RECORDS) {
      addError("web fetch result limit exceeded");
      continue;
    }
    const status = payload?.status;
    webFetchResults.push({
      httpSuccess:
        typeof status === "number" && Number.isInteger(status) && status >= 200 && status < 300,
    });
  }
  const finalStatuses = new Set<string>();
  const toolExecutions: OpenClawToolRecord[] = [];
  for (const document of trajectoryDocuments) {
    const root = asRecord(document);
    if (root?.type !== "trace.artifacts") continue;
    const data = asRecord(root.data);
    if (typeof data?.finalStatus === "string" && data.finalStatus.trim()) {
      if (finalStatuses.size < MAX_RECORDS)
        finalStatuses.add(data.finalStatus.trim().toLowerCase().slice(0, 128));
      else addError("final status limit exceeded");
    }
    if (!Array.isArray(data?.toolMetas)) continue;
    for (const metaValue of data.toolMetas) {
      const meta = asRecord(metaValue);
      recordTool(toolExecutions, meta, meta?.meta ?? meta);
    }
  }
  return {
    schemaVersion: 1,
    errors,
    finalStatuses: [...finalStatuses].sort(),
    providerMentions: [...providerMentions].sort(),
    toolCalls,
    toolExecutions,
    toolResults,
    webFetchResults,
  };
}

export const OPENCLAW_TOOL_EVIDENCE_MARKER = "__NEMOCLAW_TOOL_EVIDENCE__=";

export function buildOpenClawToolEvidenceReducerScript(): string {
  return [
    '"use strict"',
    'const { DatabaseSync } = require("node:sqlite")',
    `const reduce = ${reduceOpenClawToolEvidence.toString()}`,
    "const [databasePath, sessionId] = process.argv.slice(1)",
    "const readErrors = []",
    "const database = new DatabaseSync(databasePath, { allowExtension: false, open: true, readOnly: true, timeout: 2000 })",
    'database.exec("PRAGMA query_only = ON; BEGIN")',
    'const readRows = (sql, label) => { try { return database.prepare(sql).all(sessionId).map((row) => String(row.eventJson)).join("\\n"); } catch (error) { readErrors.push(label + " read failed: " + String(error && error.code || "unknown")); return ""; } }',
    'const sessionJsonLines = readRows("SELECT event_json AS eventJson FROM transcript_events WHERE session_id = ? ORDER BY seq", "session")',
    'const trajectoryJsonLines = readRows("SELECT event_json AS eventJson FROM trajectory_runtime_events WHERE session_id = ? ORDER BY seq", "trajectory")',
    'database.exec("COMMIT")',
    "database.close()",
    "const evidence = reduce(sessionJsonLines, trajectoryJsonLines)",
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
  if (
    parsed.schemaVersion !== 1 ||
    !Array.isArray(parsed.errors) ||
    !Array.isArray(parsed.finalStatuses) ||
    !Array.isArray(parsed.providerMentions) ||
    !Array.isArray(parsed.toolCalls) ||
    !Array.isArray(parsed.toolExecutions) ||
    !Array.isArray(parsed.toolResults) ||
    !Array.isArray(parsed.webFetchResults)
  ) {
    throw new Error("OpenClaw reduced tool evidence has an invalid schema");
  }
  return parsed as OpenClawToolEvidence;
}

export async function validateOpenClawAgentAttemptEvidence(
  options: OpenClawAgentAttemptEvidenceOptions,
): Promise<OpenClawAgentAttemptEvidenceResult> {
  if (!options.classification.passed) {
    return { attempt: options.classification };
  }

  let toolEvidence: OpenClawToolEvidence | undefined;
  if (options.toolEvidenceValidator) {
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
      return {
        attempt: { passed: false, failureClass: "deterministic" },
        failure: error instanceof Error ? error.message : String(error),
      };
    }
    await options.recordToolEvidence(toolEvidence);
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
    !evidence.webFetchResults.some((result) => result.httpSuccess) &&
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
      evidence.webFetchResults.filter(({ httpSuccess }) => httpSuccess).length,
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

function compactAgentReply(value: string): string {
  return value.replace(/\s+/gu, "");
}

const AUTHENTICATION_AGENT_FAILURE_RE =
  /authentication failed|unauthorized|HTTP 401\b|\b401\b|invalid (?:credential|api[_ -]?key)/iu;
const AUTHORIZATION_AGENT_FAILURE_RE = /authorization failed|forbidden|HTTP 403\b|\b403\b/iu;
const POLICY_AGENT_FAILURE_RE =
  /SsrFBlockedError|Blocked hostname|denied by network policy|network policy denied|policy (?:update |validation )?failed/iu;
const MALFORMED_AGENT_FAILURE_RE = /malformed|invalid request/iu;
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
