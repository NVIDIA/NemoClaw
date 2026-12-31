// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { shellQuote } from "../../../src/lib/core/shell-quote.ts";

export interface HermesReferenceProof {
  schemaVersion: 1;
  sessionMatched: boolean;
  currentUserPresent: boolean;
  completePage: boolean;
  matchingTerminalCalls: number;
  successfulTerminalResults: number;
  matches: boolean;
  diagnostics?: {
    toolCalls: number;
    terminalCalls: number;
    terminalCommandArguments: number;
  };
}

export const HERMES_REFERENCE_COMMAND = String.raw`set -o pipefail
curl --fail --silent --show-error --max-time 20 --url 'https://www.wikidata.org/w/api.php?action=wbgetentities&ids=Q30&props=labels&languages=en&format=json' |
  jq -er 'if .success == 1 and .entities.Q30.labels.en.value == "United States" then "HERMES_REFERENCE_AGENT_OK" else error("unexpected public reference") end'`;

/** Serialized into the sandbox; raw session messages never enter host artifacts. */
export function reduceHermesReferenceProof(
  value: unknown,
  sessionId: string,
  nonce: string,
  expectedCommand: string,
  expectedToken: string,
): HermesReferenceProof {
  const record = (input: unknown): Record<string, unknown> | null =>
    input !== null && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : null;
  const jsonRecord = (input: unknown): Record<string, unknown> | null => {
    if (typeof input !== "string") return record(input);
    try {
      return record(JSON.parse(input));
    } catch {
      return null;
    }
  };
  const root = record(value);
  const messages = Array.isArray(root?.data) ? root.data.map(record) : [];
  const pagination = record(root?.pagination);
  const proof: HermesReferenceProof = {
    schemaVersion: 1,
    sessionMatched: sessionId.length > 0 && root?.session_id === sessionId,
    currentUserPresent: false,
    completePage:
      root?.object === "list" &&
      Array.isArray(root?.data) &&
      messages.length > 0 &&
      messages.length < 500 &&
      messages.every((message) => message !== null) &&
      pagination?.offset === 0 &&
      pagination.limit === 500 &&
      pagination.order === "oldest" &&
      pagination.returned === messages.length,
    matchingTerminalCalls: 0,
    successfulTerminalResults: 0,
    matches: false,
  };
  const userIndexes = messages.flatMap((message, index) =>
    message?.role === "user" &&
    typeof message.content === "string" &&
    nonce.length > 0 &&
    message.content.includes(nonce)
      ? [index]
      : [],
  );
  proof.currentUserPresent = userIndexes.length === 1;
  if (
    !proof.sessionMatched ||
    !proof.completePage ||
    !proof.currentUserPresent ||
    !expectedCommand.trim() ||
    !expectedToken
  )
    return proof;
  const turn = messages.slice(userIndexes[0]! + 1);
  if (turn.some((message) => message?.role === "user")) return proof;
  // Counts distinguish missing tool execution from command drift without retaining session text.
  const diagnostics = { toolCalls: 0, terminalCalls: 0, terminalCommandArguments: 0 };
  proof.diagnostics = diagnostics;
  const calls = new Set<string>();
  const allCallIds = new Set<string>();
  let duplicateCall = false;
  for (const message of turn) {
    if (message?.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
    for (const input of message.tool_calls) {
      const call = record(input);
      if (typeof call?.id === "string") {
        if (allCallIds.has(call.id)) duplicateCall = true;
        allCallIds.add(call.id);
      }
      const fn = record(call?.function);
      const args = jsonRecord(fn?.arguments);
      diagnostics.toolCalls++;
      if (fn?.name === "terminal") {
        diagnostics.terminalCalls++;
        if (typeof args?.command === "string") diagnostics.terminalCommandArguments++;
      }
      if (
        fn?.name !== "terminal" ||
        typeof call?.id !== "string" ||
        !call.id ||
        typeof args?.command !== "string" ||
        args.command.trim() !== expectedCommand.trim()
      )
        continue;
      if (calls.has(call.id)) duplicateCall = true;
      calls.add(call.id);
    }
  }
  proof.matchingTerminalCalls = calls.size;
  const results = new Set<string>();
  const allResultIds = new Set<string>();
  let duplicateResult = false;
  for (const message of turn) {
    if (
      message?.role !== "tool" ||
      typeof message.tool_call_id !== "string" ||
      !calls.has(message.tool_call_id)
    )
      continue;
    if (allResultIds.has(message.tool_call_id)) duplicateResult = true;
    allResultIds.add(message.tool_call_id);
    const result = jsonRecord(message.content);
    if (
      (message.tool_name === undefined ||
        message.tool_name === null ||
        message.tool_name === "terminal") &&
      result?.exit_code === 0 &&
      result.error === null &&
      (result.status === undefined || result.status === "completed") &&
      typeof result.output === "string" &&
      result.output.trim() === expectedToken
    ) {
      results.add(message.tool_call_id);
    }
  }
  proof.successfulTerminalResults = results.size;
  proof.matches = !duplicateCall && !duplicateResult && calls.size === 1 && results.size === 1;
  return proof;
}

export function parseHermesReferenceProof(body: string): HermesReferenceProof | null {
  try {
    const value = JSON.parse(body)?.nemoclawReferenceProof as
      | Partial<HermesReferenceProof>
      | undefined;
    if (
      !value ||
      value.schemaVersion !== 1 ||
      typeof value.sessionMatched !== "boolean" ||
      typeof value.currentUserPresent !== "boolean" ||
      typeof value.completePage !== "boolean" ||
      typeof value.matches !== "boolean" ||
      !Number.isInteger(value.matchingTerminalCalls) ||
      !Number.isInteger(value.successfulTerminalResults) ||
      value.matchingTerminalCalls! < 0 ||
      value.matchingTerminalCalls! > 500 ||
      value.successfulTerminalResults! < 0 ||
      value.successfulTerminalResults! > 500
    )
      return null;
    if (
      value.matches &&
      !(
        value.sessionMatched &&
        value.currentUserPresent &&
        value.completePage &&
        value.matchingTerminalCalls === 1 &&
        value.successfulTerminalResults === 1
      )
    )
      return null;
    return value as HermesReferenceProof;
  } catch {
    return null;
  }
}

/** The only extra request is authenticated loopback history, bounded within the existing turn deadline. */
export function buildHermesReferenceProofScript(nonce: string, expectedToken: string): string {
  return [
    'const fs = require("node:fs"); const http = require("node:http");',
    `const reduce = ${reduceHermesReferenceProof.toString()};`,
    `const nonce = ${JSON.stringify(nonce)};`,
    `const command = ${JSON.stringify(HERMES_REFERENCE_COMMAND)};`,
    `const token = ${JSON.stringify(expectedToken)};`,
    String.raw`
(async () => {
  const [bodyPath, headerPath] = process.argv.slice(1);
  const raw = fs.readFileSync(bodyPath, "utf8");
  let body;
  try { body = JSON.parse(raw); } catch { process.stdout.write(raw); return; }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    process.stdout.write(raw); return;
  }
  let proof = reduce(null, "", nonce, command, token);
  try {
    if (fs.statSync(headerPath).size > 65536) throw new Error("header bounds");
    const ids = fs.readFileSync(headerPath, "utf8").split(/\r?\n/)
      .filter(line => /^x-hermes-session-id:/i.test(line)).map(line => line.slice(line.indexOf(":") + 1).trim());
    if (ids.length !== 1 || !/^[A-Za-z0-9_-]{1,128}$/.test(ids[0])) throw new Error("session identity");
    const sessionId = ids[0];
    const history = await new Promise((resolve, reject) => {
      const key = process.env.API_SERVER_KEY;
      const request = http.get({ hostname: "127.0.0.1", port: 8642,
        path: "/api/sessions/" + encodeURIComponent(sessionId) + "/messages?limit=500&offset=0&order=oldest",
        headers: key ? { Authorization: "Bearer " + key } : {},
      }, response => {
        if (response.statusCode !== 200) { response.resume(); reject(new Error("history status")); return; }
        const chunks = []; let bytes = 0;
        response.on("data", chunk => {
          bytes += chunk.length;
          if (bytes > 1048576) { response.destroy(); reject(new Error("history bounds")); }
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new Error("history JSON")); }
        });
      });
      const deadline = setTimeout(() => request.destroy(new Error("history deadline")), 8000);
      request.on("close", () => clearTimeout(deadline));
      request.on("error", reject);
    });
    proof = reduce(history, sessionId, nonce, command, token);
  } catch {
    // Missing, truncated or unavailable history cannot qualify a successful fetch.
  }
  body.nemoclawReferenceProof = proof;
  process.stdout.write(JSON.stringify(body));
})().catch(() => { console.error("Hermes reference proof unavailable"); process.exitCode = 1; });`,
  ].join("\n");
}

export function buildHermesReferenceRequest(args: {
  model: string;
  prompt: string;
  nonce: string;
  expected: string;
}): string {
  const payload = JSON.stringify({
    model: args.model,
    messages: [{ role: "user", content: `${args.prompt}\nRequest proof ID: ${args.nonce}` }],
    max_tokens: 300,
  });
  return [
    "set -a",
    "[ ! -f /sandbox/.hermes/.env ] || . /sandbox/.hermes/.env",
    "set +a",
    "tmp=$(mktemp -d) || exit 1",
    'trap \'rm -f "$tmp/body" "$tmp/headers"; rmdir "$tmp"\' EXIT HUP INT TERM',
    `if [ -n "\${API_SERVER_KEY:-}" ]; then code=$(curl -sS -D "$tmp/headers" -o "$tmp/body" -w '%{http_code}' --max-time 120 http://localhost:8642/v1/chat/completions -H 'Content-Type: application/json' -H "Authorization: Bearer \${API_SERVER_KEY}" -d ${shellQuote(
      payload,
    )}); else code=$(curl -sS -D "$tmp/headers" -o "$tmp/body" -w '%{http_code}' --max-time 120 http://localhost:8642/v1/chat/completions -H 'Content-Type: application/json' -d ${shellQuote(
      payload,
    )}); fi`,
    "rc=$?",
    `if [ "$rc" -eq 0 ] && [ "$code" = "200" ]; then node -e ${shellQuote(buildHermesReferenceProofScript(args.nonce, args.expected))} "$tmp/body" "$tmp/headers"; else cat "$tmp/body"; fi`,
    `printf '\\n__NEMOCLAW_HTTP_STATUS__=%s\\n' "\${code:-000}"`,
    'exit "$rc"',
  ].join("; ");
}
