// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

export const TAVILY_TEST_KEY = "tavily-integration-synthetic-key";
const RESULT = {
  title: "NVIDIA fixture result",
  url: "https://example.test/nvidia",
  content: "Synthetic Tavily result",
};

// curl is synchronous in production. A worker keeps the local backend responsive
// while the real credential probe runs in this thread.
const BACKEND = String.raw`
const { createServer } = require("node:http");
const { parentPort, workerData } = require("node:worker_threads");
const requests = [];
const server = createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const url = new URL(request.url, "http://127.0.0.1");
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {}
    const authenticated = request.headers.authorization === "Bearer " + workerData.key;
    requests.push({
      method: request.method,
      path: url.pathname,
      query: typeof body.query === "string" ? body.query : null,
      authenticated,
    });
    const status = !authenticated ? 401
      : request.method !== "POST" || url.pathname !== "/search" ? 404
      : !body.query ? 400
      : 200;
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(status === 200
      ? { query: body.query, results: [workerData.result] }
      : { detail: { error: "Synthetic Tavily failure" } }));
  });
});
server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
parentPort.on("message", () => parentPort.postMessage(requests));
`;

/**
 * Start a loopback Tavily backend and a curl wrapper that routes only the canonical Tavily search
 * URL to it. Other curl requests pass through to the system curl.
 */
export async function startTavilyBackend(options: { messageTimeoutMs?: number } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-tavily-integration-"));
  const worker = new Worker(BACKEND, {
    eval: true,
    workerData: { key: TAVILY_TEST_KEY, result: RESULT },
  });
  const close = async () => {
    await worker.terminate();
    fs.rmSync(directory, { recursive: true, force: true });
  };
  const messageTimeoutMs = options.messageTimeoutMs ?? 5_000;
  const receive = async (label: string) => {
    try {
      return await once(worker, "message", { signal: AbortSignal.timeout(messageTimeoutMs) });
    } catch (cause) {
      await close();
      throw new Error(`Tavily mock backend did not report ${label} within ${messageTimeoutMs}ms`, {
        cause,
      });
    }
  };
  try {
    const [port] = await receive("startup port");
    fs.writeFileSync(
      path.join(directory, "curl"),
      `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const canonical = "https://api.tavily.com/search";
if (args.some(arg => arg.includes("api.tavily.com"))) {
  if (args.filter(arg => arg === canonical).length !== 1 ||
      args.some(arg => /^https?:/.test(arg) && arg !== canonical)) process.exit(90);
}
const result = spawnSync("/usr/bin/curl", args.map(arg => arg === canonical
  ? "http://127.0.0.1:${port}/search" : arg), {
  stdio: "inherit", timeout: 20000,
  env: { ...process.env, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
});
process.exit(result.status ?? 91);
`,
      { mode: 0o700 },
    );
    return {
      directory,
      env: { PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}` },
      requests: async () => {
        const received = receive("request report");
        worker.postMessage("requests");
        const [requests] = await received;
        return requests;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

// Onboarding's optional post-create Tavily probes run inside the sandbox: a curl command for
// OpenClaw and a Python request for Hermes. Refuse both without sending the request, so the
// synthetic key never reaches the real service. Every other OpenShell command stays real.
export function writeTavilyEgressPreload(directory: string, openshell: string): string {
  const preload = path.join(directory, "tavily-egress.cjs");
  fs.writeFileSync(
    preload,
    `const childProcess = require("node:child_process");
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const spawn = childProcess.spawn;
childProcess.spawn = function (binary, args, options) {
  const command = Array.isArray(args) ? args.slice(args.indexOf("--") + 1) : [];
  if (binary === ${JSON.stringify(openshell)} && Array.isArray(args) &&
    args[0] === "sandbox" && args[1] === "exec" &&
    command.some((arg) => typeof arg === "string" && arg.includes("https://api.tavily.com/search"))) {
    fs.appendFileSync(${JSON.stringify(path.join(directory, "tavily-egress-blocked"))}, "blocked\\n");
    return spawn.call(this, process.execPath, ["-e", "process.exit(69)"], options);
  }
  return spawn.apply(this, arguments);
};
syncBuiltinESMExports();
`,
    { mode: 0o600 },
  );
  return preload;
}
