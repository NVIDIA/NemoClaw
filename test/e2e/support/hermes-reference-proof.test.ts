// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  HERMES_REFERENCE_COMMAND,
  buildHermesReferenceProofScript,
  buildHermesReferenceRequest,
  parseHermesReferenceProof,
  reduceHermesReferenceProof,
} from "../live/hermes-reference-proof.ts";

const SESSION = "api-current";
const NONCE = "request-nonce-unique";
const TOKEN = "HERMES_REFERENCE_AGENT_OK";
const KEY = "private-test-key-must-stay-in-sandbox";
function history() {
  return {
    object: "list",
    session_id: SESSION,
    data: [
      { role: "user", content: `Run the check. Request proof ID: ${NONCE}` },
      {
        role: "assistant",
        tool_calls: [
          {
            id: "call-current",
            type: "function",
            function: {
              name: "terminal",
              arguments: JSON.stringify({ command: HERMES_REFERENCE_COMMAND }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call-current",
        tool_name: "terminal",
        content: JSON.stringify({ exit_code: 0, error: null, output: TOKEN + "\n" }),
      },
    ],
    pagination: { limit: 500, offset: 0, order: "oldest", returned: 3 },
  };
}
const reduce = (value: unknown) =>
  reduceHermesReferenceProof(value, SESSION, NONCE, HERMES_REFERENCE_COMMAND, TOKEN);

describe("Hermes reference tool proof", () => {
  it("requires a paired successful execution of the fixed command in the current session", () => {
    expect(reduce(history())).toEqual({
      schemaVersion: 1,
      sessionMatched: true,
      currentUserPresent: true,
      completePage: true,
      matchingTerminalCalls: 1,
      successfulTerminalResults: 1,
      matches: true,
      diagnostics: { toolCalls: 1, terminalCalls: 1, terminalCommandArguments: 1 },
    });
  });
  it.each([
    [
      "reply token alone",
      () => ({
        ...history(),
        data: [
          { role: "user", content: NONCE },
          { role: "assistant", content: TOKEN },
        ],
        pagination: { ...history().pagination, returned: 2 },
      }),
    ],
    ["another response session", () => ({ ...history(), session_id: "api-old" })],
    [
      "a previous request nonce",
      () => ({
        ...history(),
        data: [{ role: "user", content: "old-nonce" }, ...history().data.slice(1)],
      }),
    ],
    [
      "unpaired tool output",
      () => ({
        ...history(),
        data: [
          history().data[0],
          history().data[1],
          { ...history().data[2], tool_call_id: "other" },
        ],
      }),
    ],
    [
      "another terminal command",
      () => ({
        ...history(),
        data: [
          history().data[0],
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call-current",
                function: {
                  name: "terminal",
                  arguments: JSON.stringify({ command: `printf '${TOKEN}'` }),
                },
              },
            ],
          },
          history().data[2],
        ],
      }),
    ],
    [
      "another tool",
      () => ({
        ...history(),
        data: [
          history().data[0],
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call-current",
                function: {
                  name: "web_search",
                  arguments: JSON.stringify({ command: HERMES_REFERENCE_COMMAND }),
                },
              },
            ],
          },
          history().data[2],
        ],
      }),
    ],
    [
      "nonzero terminal exit",
      () => ({
        ...history(),
        data: [
          ...history().data.slice(0, 2),
          {
            ...history().data[2],
            content: JSON.stringify({ exit_code: 1, error: null, output: TOKEN }),
          },
        ],
      }),
    ],
    [
      "a terminal error",
      () => ({
        ...history(),
        data: [
          ...history().data.slice(0, 2),
          {
            ...history().data[2],
            content: JSON.stringify({ exit_code: 0, error: "failed", output: TOKEN }),
          },
        ],
      }),
    ],
    [
      "a background task",
      () => ({
        ...history(),
        data: [
          ...history().data.slice(0, 2),
          {
            ...history().data[2],
            content: JSON.stringify({
              exit_code: 0,
              error: null,
              output: TOKEN,
              status: "yielded_to_background",
            }),
          },
        ],
      }),
    ],
    [
      "missing fetched label",
      () => ({
        ...history(),
        data: [
          ...history().data.slice(0, 2),
          {
            ...history().data[2],
            content: JSON.stringify({
              exit_code: 0,
              error: null,
              output: "HERMES_REFERENCE_AGENT_BAD",
            }),
          },
        ],
      }),
    ],
    [
      "a truncated page",
      () => ({ ...history(), pagination: { ...history().pagination, offset: 1 } }),
    ],
    [
      "a later user turn",
      () => ({
        ...history(),
        data: [...history().data, { role: "user", content: "new request" }],
        pagination: { ...history().pagination, returned: 4 },
      }),
    ],
    [
      "duplicate tool results",
      () => ({
        ...history(),
        data: [...history().data, history().data[2]],
        pagination: { ...history().pagination, returned: 4 },
      }),
    ],
    [
      "duplicate call ids",
      () => ({
        ...history(),
        data: [history().data[0], history().data[1], history().data[1], history().data[2]],
        pagination: { ...history().pagination, returned: 4 },
      }),
    ],
  ] as const)("rejects %s", (_name, fixture) => {
    expect(reduce(fixture()).matches).toBe(false);
  });

  it("does not credit tool results preceding the current request", () => {
    const old = history();
    const value = {
      ...old,
      data: [...old.data, { role: "user", content: NONCE }],
      pagination: { ...old.pagination, returned: 4 },
    };
    value.data[0] = { role: "user", content: "previous request" };
    expect(reduce(value)).toMatchObject({
      currentUserPresent: true,
      matchingTerminalCalls: 0,
      matches: false,
    });
  });
  it("rejects forged or inconsistent projected success", () => {
    expect(parseHermesReferenceProof("not JSON")).toBeNull();
    expect(parseHermesReferenceProof(JSON.stringify({ choices: [] }))).toBeNull();
    expect(
      parseHermesReferenceProof(
        JSON.stringify({ nemoclawReferenceProof: { ...reduce(history()), completePage: false } }),
      ),
    ).toBeNull();
    expect(
      parseHermesReferenceProof(JSON.stringify({ nemoclawReferenceProof: reduce(history()) })),
    ).toEqual(reduce(history()));
  });
});

function serializedReader(options: { status?: number; header?: string; oversized?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nemoclaw-hermes-proof-"));
  try {
    const body = join(dir, "body");
    const headers = join(dir, "headers");
    writeFileSync(
      body,
      JSON.stringify({
        choices: [{ message: { content: TOKEN } }],
        nemoclawReferenceProof: { matches: true },
      }),
    );
    writeFileSync(
      headers,
      options.header ?? `HTTP/1.1 200 OK\r\nX-Hermes-Session-Id: ${SESSION}\r\n\r\n`,
    );
    // Execute the actual serialized reader against an in-process HTTP transport double.
    // This tests framing, credential handling and bounds without network or a live agent.
    const wrapper = String.raw`
const fs = require("node:fs"); const vm = require("node:vm"); const { EventEmitter } = require("node:events");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const transport = { get(options, callback) {
  if (options.hostname !== "127.0.0.1" || options.port !== 8642 || options.path !== "/api/sessions/api-current/messages?limit=500&offset=0&order=oldest" || options.headers.Authorization !== "Bearer " + input.key) throw new Error("transport scope mismatch");
  const request = new EventEmitter(); request.destroy = error => { request.emit("error", error); request.emit("close"); };
  queueMicrotask(() => {
    const response = new EventEmitter(); response.statusCode = input.status;
    response.resume = () => request.emit("close");
    response.destroy = () => { response.emit("error", new Error("closed")); request.emit("close"); };
    callback(response);
    if (response.statusCode === 200) { response.emit("data", Buffer.from(input.oversized ? "x".repeat(1048577) : JSON.stringify(input.history))); response.emit("end"); request.emit("close"); }
  });
  return request;
} };
vm.runInNewContext(input.script, { require: name => name === "node:http" ? transport : require(name),
 process: { argv: [process.execPath, input.body, input.headers], env: { API_SERVER_KEY: input.key }, stdout: process.stdout, exitCode: 0 },
 console, Buffer, setTimeout, clearTimeout });`;
    const result = spawnSync(process.execPath, ["-e", wrapper], {
      input: JSON.stringify({
        body,
        headers,
        script: buildHermesReferenceProofScript(NONCE, TOKEN),
        key: KEY,
        status: options.status ?? 200,
        history: history(),
        oversized: options.oversized === true,
      }),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(KEY);
    expect(result.stdout).not.toContain(HERMES_REFERENCE_COMMAND);
    expect(result.stdout).not.toContain(NONCE);
    return JSON.parse(result.stdout);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

describe("serialized Hermes history reader", () => {
  it("keeps session history and the API key inside the sandbox projection", () => {
    expect(serializedReader().nemoclawReferenceProof).toMatchObject({
      matches: true,
      successfulTerminalResults: 1,
    });
  });
  it.each([
    ["authorization rejection", { status: 403 }],
    ["oversized history", { oversized: true }],
    ["missing response session", { header: "HTTP/1.1 200 OK\r\n\r\n" }],
    ["unsafe response session", { header: "X-Hermes-Session-Id: ../private\r\n" }],
    [
      "duplicate response sessions",
      { header: `X-Hermes-Session-Id: ${SESSION}\r\nX-Hermes-Session-Id: ${SESSION}\r\n` },
    ],
  ] as const)("rejects %s without trusting a preexisting success field", (_name, options) => {
    expect(serializedReader(options).nemoclawReferenceProof.matches).toBe(false);
  });
});

describe("Hermes reference request cleanup", () => {
  it.each([
    ["failed curl", 7, "000"],
    ["provider unavailable", 0, "503"],
    ["missing session proof", 0, "200"],
  ] as const)("retires request files after %s", (_name, exitCode, status) => {
    const dir = mkdtempSync(join(tmpdir(), "nemoclaw-hermes-request-"));
    try {
      const bin = join(dir, "bin");
      const temporary = join(dir, "tmp");
      mkdirSync(bin);
      mkdirSync(temporary);
      const curl = join(bin, "curl");
      writeFileSync(
        curl,
        `#!/usr/bin/env node
const fs = require("node:fs"); const args = process.argv.slice(2);
fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ choices: [{ message: { content: "HERMES_REFERENCE_AGENT_OK" } }] }));
fs.writeFileSync(args[args.indexOf("-D") + 1], "HTTP/1.1 ${status} fixture\\r\\n\\r\\n");
process.stdout.write("${status}"); process.exitCode = ${exitCode};\n`,
      );
      chmodSync(curl, 0o755);
      const result = spawnSync(
        "/bin/sh",
        [
          "-c",
          buildHermesReferenceRequest({
            model: "fixture-model",
            prompt: "fixture prompt",
            nonce: NONCE,
            expected: TOKEN,
          }),
        ],
        {
          encoding: "utf8",
          timeout: 10_000,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            TMPDIR: temporary,
            API_SERVER_KEY: KEY,
          },
        },
      );
      expect(result.status, result.stderr).toBe(exitCode);
      expect(result.stdout).toContain(`__NEMOCLAW_HTTP_STATUS__=${status}`);
      expect(result.stdout).not.toContain(KEY);
      expect(readdirSync(temporary)).toEqual([]);
      const body = result.stdout.split("\n__NEMOCLAW_HTTP_STATUS__=")[0]!;
      expect(parseHermesReferenceProof(body)?.matches ?? false).toBe(false);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
