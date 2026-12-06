#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { writeFileSync } from "node:fs";
import { createServer, METHODS, type IncomingMessage, type ServerResponse } from "node:http";

import { createEvidenceAppender, evidenceDigest } from "./fake-openai-evidence.mts";

type JsonObject = Record<string, unknown>;

const MAX_BODY_BYTES = 1024 * 1024;

const host = process.env.NEMOCLAW_FAKE_OPENAI_HOST || "127.0.0.1";
const port = Number(process.env.NEMOCLAW_FAKE_OPENAI_PORT || "0");
const portFile = process.env.NEMOCLAW_FAKE_OPENAI_PORT_FILE || "";
const logFile = process.env.NEMOCLAW_FAKE_OPENAI_LOG_FILE || "";
const requestsFile = process.env.NEMOCLAW_FAKE_OPENAI_REQUESTS_FILE || "";
const environmentFile = process.env.NEMOCLAW_FAKE_OPENAI_ENVIRONMENT_FILE || "";
const model = process.env.NEMOCLAW_FAKE_OPENAI_MODEL || "test-model";
function configuredNames(raw: string | undefined): string[] {
  try {
    const value = JSON.parse(raw || "[]");
    return Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}
const servedModels = [
  model,
  ...configuredNames(process.env.NEMOCLAW_FAKE_OPENAI_ADDITIONAL_MODELS),
];
const receiptModels = [
  ...servedModels,
  ...configuredNames(process.env.NEMOCLAW_FAKE_OPENAI_RECEIPT_MODELS),
];
// Optional runtime context window advertised on /v1/models, mirroring vLLM's
// max_model_len so onboarding can probe a real endpoint's context (#6177).
const maxModelLen = (() => {
  const raw = (process.env.NEMOCLAW_FAKE_OPENAI_MAX_MODEL_LEN || "").trim();
  return /^[1-9][0-9]*$/.test(raw) ? Number(raw) : null;
})();
const apiKey = process.env.NEMOCLAW_FAKE_OPENAI_API_KEY || "";
const requireAuth = process.env.NEMOCLAW_FAKE_OPENAI_REQUIRE_AUTH === "1";
const allowMissingAuth = process.env.NEMOCLAW_FAKE_OPENAI_ALLOW_MISSING_AUTH === "1";
// Opt-in auth enforcement on GET /v1/models specifically (real vLLM launched
// with --api-key gates it). Separate from requireAuth so existing tests, whose
// readiness probe hits /v1/models unauthenticated, keep working. See #6177.
const requireAuthModels = process.env.NEMOCLAW_FAKE_OPENAI_REQUIRE_AUTH_MODELS === "1";
const llamaCppFingerprint = process.env.NEMOCLAW_FAKE_OPENAI_LLAMA_CPP_FINGERPRINT === "1";
const chatContent = process.env.NEMOCLAW_FAKE_OPENAI_CHAT_CONTENT || "ok";
const responseText = process.env.NEMOCLAW_FAKE_OPENAI_RESPONSE_TEXT || chatContent;
const replyFromPrompt = process.env.NEMOCLAW_FAKE_OPENAI_REPLY_FROM_PROMPT === "1";
const requestCanaryMarker = process.env.NEMOCLAW_FAKE_OPENAI_REQUEST_CANARY_MARKER || "";
const toolCallOnCanary = (() => {
  try {
    const value = JSON.parse(process.env.NEMOCLAW_FAKE_OPENAI_TOOL_CALL_ON_CANARY || "null");
    return value && typeof value.name === "string" && typeof value.arguments === "string"
      ? value
      : null;
  } catch {
    return null;
  }
})();
const forbiddenMarkers = (() => {
  try {
    const parsed = JSON.parse(process.env.NEMOCLAW_FAKE_OPENAI_FORBIDDEN_MARKERS || "[]");
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string" && value.length > 0)
      : [];
  } catch {
    return [];
  }
})();

if (environmentFile) {
  writeFileSync(environmentFile, JSON.stringify(Object.keys(process.env).sort()));
}

const appendEvidence = createEvidenceAppender(requestsFile);

function log(message: string): void {
  appendEvidence(logFile, message);
}

function recordRequest(entry: JsonObject): void {
  if (!requestsFile) return;
  appendEvidence(requestsFile, JSON.stringify(entry));
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendChatSse(res: ServerResponse, content: string): void {
  const chunk = JSON.stringify({
    id: "chatcmpl-fake-openai-compatible",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
  });
  const doneChunk = JSON.stringify({
    id: "chatcmpl-fake-openai-compatible",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  });
  const body = `data: ${chunk}\n\ndata: ${doneChunk}\n\ndata: [DONE]\n\n`;
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendResponseSse(res: ServerResponse, text: string): void {
  const body = [
    "event: response.output_text.delta",
    `data: ${JSON.stringify({ delta: text })}`,
    "",
    "event: response.completed",
    "data: {}",
    "",
  ].join("\n");
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function isAuthOk(req: IncomingMessage): boolean {
  if (!requireAuth || (allowMissingAuth && req.headers.authorization === undefined)) return true;
  return req.headers.authorization === `Bearer ${apiKey}`;
}

const supportedPaths = [
  "/health",
  "/props",
  "/metrics",
  "/v1/models",
  "/models",
  "/v1/chat/completions",
  "/chat/completions",
  "/v1/responses",
  "/responses",
];

function requestPath(req: IncomingMessage): string {
  const target = req.url ?? "";
  // POST receipts attest to the exact request target. Discovery probes may carry a query.
  const path = req.method === "POST" ? target : target.split("?", 1)[0];
  return supportedPaths.find((allowed) => allowed === path) ?? "(unsupported)";
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Keep the socket open long enough to return 413 for an oversized stream.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

function parseJsonBody(raw: Buffer): JsonObject {
  if (raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw.toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function forbiddenMarkerMatches(req: IncomingMessage, raw: Buffer): number {
  // Normalized headers discard later values of some repeated fields.
  const headerValues = Object.values(req.headersDistinct).flat();
  const requestMaterial = [req.url ?? "", ...headerValues, raw.toString("utf8")].join("\n");
  return forbiddenMarkers.filter((marker) => requestMaterial.includes(marker)).length;
}

function requestCanaryPresent(req: IncomingMessage, raw: Buffer): boolean | undefined {
  if (!requestCanaryMarker) return undefined;
  const headerValues = Object.values(req.headers).flatMap((value) => value ?? []);
  const requestMaterial = [req.url ?? "", ...headerValues, raw.toString("utf8")].join("\n");
  return requestMaterial.includes(requestCanaryMarker);
}

function latestUserPrompt(payload: JsonObject): string | null {
  const entries = Array.isArray(payload.messages) ? payload.messages : [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry || typeof entry !== "object") continue;
    const message = entry as JsonObject;
    if (message.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (!Array.isArray(message.content)) return null;
    return message.content
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
  }
  return null;
}

function toolResultPresent(payload: JsonObject): boolean {
  const entries = Array.isArray(payload.messages) ? payload.messages : [];
  return entries.some(
    (entry) => entry && typeof entry === "object" && (entry as JsonObject).role === "tool",
  );
}

function requestedPromptReply(payload: JsonObject): string | null {
  if (!replyFromPrompt) return null;
  const embeddedReplies = new Set(
    [...JSON.stringify(payload).matchAll(/NEMOCLAW_E2E_FAKE_RESPONSE=([A-Z0-9_]{1,64})/gu)].map(
      (match) => match[1],
    ),
  );
  if (embeddedReplies.size === 1) return [...embeddedReplies][0] ?? null;
  const prompt = latestUserPrompt(payload);
  const launchMatch = prompt?.match(
    /^Join these four fragments with underscores and put only the result on its own line: NEMOCLAW, ([0-9A-F]{12}), (FIRST|SECOND), OK\. Do not use tools\.(?:\n\n[\s\S]+)?$/u,
  );
  if (launchMatch) return `NEMOCLAW_${launchMatch[1]}_${launchMatch[2]}_OK`;
  if (
    /^Remember this exact token: NEMOCLAW_5254_[0-9]+\. Reply with acknowledged\.(?:\n\n[\s\S]+)?$/u.test(
      prompt ?? "",
    )
  ) {
    return "acknowledged";
  }
  if (
    /^(?:What is seven multiplied by eight\?|Multiply seven by eight\.) Reply with only the integer\.(?:\n\n[\s\S]+)?$/u.test(
      prompt ?? "",
    )
  ) {
    return "56";
  }
  const profileMarker = prompt?.match(
    /^(N8011_[0-9a-z]{8,10}_PROFILE_(?:SEED|CONTINUE))(?:\n\n[\s\S]+)?$/u,
  );
  if (profileMarker) return profileMarker[1];
  return null;
}

function requestedCanaryToolCall(payload: JsonObject, raw: Buffer): JsonObject | null {
  if (!toolCallOnCanary || !raw.toString("utf8").includes(requestCanaryMarker)) return null;
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  if (
    messages.some(
      (entry) => entry && typeof entry === "object" && (entry as JsonObject).role === "tool",
    )
  )
    return null;
  return {
    index: 0,
    id: "call_nemoclaw_managed_subagent",
    type: "function",
    function: { name: toolCallOnCanary.name, arguments: toolCallOnCanary.arguments },
  };
}

let postArrivals = 0;
const server = createServer(async (req, res) => {
  const postSequence = req.method === "POST" ? ++postArrivals : undefined;
  if (postSequence !== undefined) recordRequest({ postArrival: postSequence });
  const path = requestPath(req);
  const method = METHODS.find((allowed) => allowed === req.method);
  const hostDigest = evidenceDigest(req.headers.host?.toLowerCase());

  if (
    llamaCppFingerprint &&
    req.method === "GET" &&
    ["/health", "/props", "/metrics"].includes(path)
  ) {
    const authorized = isAuthOk(req);
    recordRequest({
      method: "GET",
      path,
      bodyBytes: 0,
      auth: authorized ? "ok" : "missing",
      authorizationSent: Boolean(req.headers.authorization),
    });
    if (!authorized) {
      sendJson(res, 401, { error: { message: "missing bearer credential" } });
    } else if (path === "/health") {
      sendJson(res, 200, { status: "ok" });
    } else if (path === "/props") {
      sendJson(res, 200, {
        model_path: "/models/fake.gguf",
        model_alias:
          new URL(req.url || "/props", "http://fake-openai-compatible.local").searchParams.get(
            "model",
          ) || model,
        total_slots: 1,
        default_generation_settings: { params: {} },
      });
    } else {
      sendJson(res, 501, { error: { type: "not_supported_error" } });
    }
    return;
  }

  if ((method === "GET" || method === "HEAD") && ["/v1/models", "/models"].includes(path)) {
    const modelsAuthOk = !requireAuthModels || req.headers.authorization === `Bearer ${apiKey}`;
    log(`${method} ${path} auth=${modelsAuthOk ? "ok" : "missing"}`);
    recordRequest({
      method,
      path,
      hostDigest,
      bodyBytes: 0,
      auth: modelsAuthOk ? "ok" : "missing",
      // Presence only (never the token) so callers can prove a probe sent its
      // credential without leaking it into the requests log (#6177).
      authorizationSent: Boolean(req.headers.authorization),
      forbiddenMarkerMatches: forbiddenMarkerMatches(req, Buffer.alloc(0)),
      requestCanaryPresent: requestCanaryPresent(req, Buffer.alloc(0)),
    });
    if (!modelsAuthOk) {
      sendJson(res, 401, { error: { message: "missing bearer credential" } });
      return;
    }
    const entries = servedModels.map((servedModel) => {
      const modelEntry: JsonObject = { id: servedModel, object: "model" };
      if (llamaCppFingerprint) {
        modelEntry.owned_by = "llamacpp";
        modelEntry.meta = {
          n_vocab: 32000,
          n_ctx: maxModelLen ?? 8192,
          n_ctx_train: 8192,
          n_embd: 4096,
        };
      }
      if (maxModelLen !== null) modelEntry.max_model_len = maxModelLen;
      return modelEntry;
    });
    sendJson(res, 200, { object: "list", data: entries });
    return;
  }

  const chat = ["/v1/chat/completions", "/chat/completions"].includes(path);
  const supported =
    req.method === "POST" && (chat || ["/v1/responses", "/responses"].includes(path));
  const authorized = isAuthOk(req);
  const receipt = {
    method,
    postSequence,
    path: supported ? path : "(unsupported)",
    hostDigest,
    auth: authorized ? "ok" : "missing",
    authorizationSent: Boolean(req.headers.authorization),
  };
  function reject(status: number, message: string): void {
    // Keep denied attempts in the first-POST evidence without reading their payload.
    recordRequest({
      ...receipt,
      bodyBytes: 0,
      rejectedStatus: status,
      forbiddenMarkerMatches: forbiddenMarkerMatches(req, Buffer.alloc(0)),
    });
    if (res.destroyed) return;
    res.setHeader("Connection", "close");
    sendJson(res, status, { error: { message } });
  }
  if (!supported) return reject(404, "not found");
  if (!authorized) return reject(401, "missing bearer credential");

  let raw: Buffer | null;
  try {
    raw = await readBody(req);
  } catch {
    return reject(400, "incomplete request body");
  }
  if (raw === null) return reject(413, "payload too large");
  const payload = parseJsonBody(raw);
  const requestedModel = receiptModels.find((expected) => expected === payload.model);
  recordRequest({
    ...receipt,
    bodyBytes: raw.length,
    model: requestedModel,
    stream: Boolean(payload.stream),
    forbiddenMarkerMatches: forbiddenMarkerMatches(req, raw),
    hermesTurnDigest: chat
      ? evidenceDigest(latestUserPrompt(payload)?.match(/\bhermes-turn-([a-f0-9]{32})\b/u)?.[1])
      : undefined,
    requestCanaryPresent: requestCanaryPresent(req, raw),
    toolResultPresent: toolResultPresent(payload),
  });

  if (chat) {
    log(
      `POST ${path} auth=ok model=${requestedModel ?? "(unconfigured)"} stream=${Boolean(payload.stream)}`,
    );
    const content = requestedPromptReply(payload) ?? chatContent;
    const toolCall = requestedCanaryToolCall(payload, raw);
    if (toolCall && payload.stream) {
      const chunk = JSON.stringify({
        id: "chatcmpl-fake-openai-compatible",
        object: "chat.completion.chunk",
        created: 0,
        model,
        choices: [
          { index: 0, delta: { role: "assistant", tool_calls: [toolCall] }, finish_reason: null },
        ],
      });
      const done = JSON.stringify({
        id: "chatcmpl-fake-openai-compatible",
        object: "chat.completion.chunk",
        created: 0,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      });
      const body = `data: ${chunk}\n\ndata: ${done}\n\ndata: [DONE]\n\n`;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Content-Length": Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    if (payload.stream) {
      sendChatSse(res, content);
      return;
    }
    sendJson(res, 200, {
      id: "chatcmpl-fake-openai-compatible",
      object: "chat.completion",
      created: 0,
      model,
      choices: [
        {
          index: 0,
          message: toolCall
            ? { role: "assistant", content: null, tool_calls: [toolCall] }
            : { role: "assistant", content },
          finish_reason: toolCall ? "tool_calls" : "stop",
        },
      ],
    });
    return;
  }

  log(`POST ${path} auth=ok stream=${Boolean(payload.stream)}`);
  const content = requestedPromptReply(payload) ?? responseText;
  if (payload.stream) {
    sendResponseSse(res, content);
    return;
  }
  sendJson(res, 200, {
    id: "resp-fake-openai-compatible",
    object: "response",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: content }],
      },
    ],
  });
});

server.listen(port, host, () => {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("fake OpenAI-compatible server did not bind to a TCP port");
  }
  if (portFile) writeFileSync(portFile, String(address.port));
  log(`READY host=${host} port=${address.port} model=${model}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}
