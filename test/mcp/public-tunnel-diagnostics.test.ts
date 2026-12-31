// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";

import { expect, it, vi } from "vitest";

import { createMcpFixtureTls } from "../e2e/fixtures/mcp-fixture-tls.ts";
import { startTestProgress } from "../e2e/fixtures/progress.ts";
import { createPublicTunnelProbeDiagnostics } from "../e2e/fixtures/public-tunnel-probe-diagnostics.ts";
import {
  buildPublicTunnelProbeArgs,
  startPublicMcpHttpsTunnel,
} from "../e2e/live/mcp-bridge-servers";

it("separates real curl headers and status over Node subprocess pipes", async () => {
  const fixture = createMcpFixtureTls();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-curl-probe-"));
  const certificate = path.join(directory, "ca.pem");
  fs.writeFileSync(certificate, fixture.tls.cert);
  const server = https.createServer(fixture.tls, (_request, response) => {
    response.writeHead(405, {
      server: "envoy",
      "content-type": "text/html",
      "set-cookie": "session=PRIVATE_COOKIE",
    });
    response.end();
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string", "fixture did not bind TCP");
    const child = spawn(
      "curl",
      [
        ...buildPublicTunnelProbeArgs(`https://127.0.0.1:${address.port}/mcp`),
        "--cacert",
        certificate,
      ],
      { env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] },
    );
    const diagnostics = createPublicTunnelProbeDiagnostics();
    let status = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => diagnostics.inspect(chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (status += chunk));
    const [code] = await once(child, "close");
    expect(code, status).toBe(0);
    expect(status).toBe("405");
    expect(diagnostics.categories()).toEqual(["envoy-response", "html-response"]);
    expect(JSON.stringify(diagnostics.categories())).not.toContain("PRIVATE_COOKIE");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fixture.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it("classifies split response headers without retaining credentials or private values", () => {
  const diagnostic = createPublicTunnelProbeDiagnostics();
  diagnostic.inspect("HTTP/2 403\r\nServer: cloud");
  diagnostic.inspect("flare\r\nCF-Mitigated: chal");
  diagnostic.inspect("lenge\r\nContent-Type: text/html; charset=utf-8\r\n");
  diagnostic.inspect(
    "Set-Cookie: session=PRIVATE_COOKIE\r\nLocation: https://private.invalid/PRIVATE_TOKEN\r\n",
  );
  diagnostic.inspect("Proxy-Authenticate: Basic realm=PRIVATE_PROXY\r\n\r\n");
  expect(diagnostic.categories()).toEqual([
    "cloudflare-challenge",
    "cloudflare-response",
    "html-response",
  ]);
  expect(JSON.stringify(diagnostic.categories())).not.toContain("PRIVATE");
});

it("does not classify a diagnostic phrase embedded in a header value", () => {
  const diagnostic = createPublicTunnelProbeDiagnostics();
  diagnostic.inspect("Set-Cookie: server: cloudflare\r\nX-Error: cf-mitigated: challenge\r\n");
  expect(diagnostic.categories()).toEqual([]);
});

it("discards an oversized header while continuing to classify later complete headers", () => {
  const diagnostic = createPublicTunnelProbeDiagnostics();
  diagnostic.inspect("Set-Cookie: " + "x".repeat(4096) + "server: cloudflare");
  diagnostic.inspect("\r\nServer: envoy\r\n");
  expect(diagnostic.categories()).toEqual(["envoy-response"]);
});

function progressProbe() {
  const lines: string[] = [];
  const progress = startTestProgress("tunnel diagnostics", ["start tunnel", "verify tunnel"], {
    logLine: (line) => lines.push(line),
  });
  return { lines, progress };
}

it("keeps URL-discovery failure when cleanup publishes a late URL", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-tunnel-late-url-"));
  const cloudflared = path.join(directory, "cloudflared");
  const expire = path.join(directory, "expire");
  fs.writeFileSync(
    cloudflared,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      `const marker = ${JSON.stringify(path.join(directory, "started"))};`,
      "if (fs.existsSync(marker)) process.exit(1);",
      'fs.writeFileSync(marker, "");',
      'process.on("SIGTERM", () => {',
      '  process.stderr.write("https://late-output.trycloudflare.com\\nfailed to parse quick Tunnel ID\\n", () => process.exit(0));',
      "});",
      `fs.writeFileSync(${JSON.stringify(expire)}, "");`,
      "setInterval(() => {}, 1_000);",
    ].join("\n"),
    { mode: 0o755 },
  );
  const observation = progressProbe();
  const clock = vi.spyOn(Date, "now");
  try {
    const pending = startPublicMcpHttpsTunnel({
      cloudflaredBin: cloudflared,
      cleanup: { add: vi.fn() },
      label: "late URL fixture",
      progress: observation.progress,
      server: { port: 43123, close: async () => {} },
    });
    await vi.waitFor(() => expect(fs.existsSync(expire)).toBe(true), { timeout: 5_000 });
    clock.mockReturnValue(Date.now() + 60_000);
    await expect(pending).rejects.toThrow(
      "attempt 1 failed (phase=url-discovery, code=null, signal=null, categories=registration-id-invalid)",
    );
    expect(observation.lines.join("\n")).toContain("quick tunnel 1 failed: phase=url-discovery");
    expect(observation.lines.join("\n")).not.toContain("late-output.trycloudflare.com");
  } finally {
    clock.mockRestore();
    observation.progress.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function startReadinessExitFixture(
  recover: boolean,
  response: { status: number; diagnostics: string } = { status: 502, diagnostics: "" },
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-tunnel-exit-"));
  const executable = path.join(directory, "fixture");
  const countFile = path.join(directory, "count");
  fs.writeFileSync(
    executable,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      `const countFile = ${JSON.stringify(countFile)};`,
      `const pidFile = ${JSON.stringify(path.join(directory, "pid"))};`,
      'if (process.argv[2] === "tunnel") {',
      '  const count = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0;',
      "  fs.writeFileSync(countFile, String(count + 1));",
      "  fs.writeFileSync(pidFile, String(process.pid));",
      '  process.on("SIGTERM", () => process.exit(1));',
      '  process.stderr.write("https://readiness-exit.trycloudflare.com\\n");',
      "  setInterval(() => {}, 1_000);",
      "} else {",
      '  process.stdout.write("HTTP/2 502\\r\\nServer: cloudflare\\r\\nSet-Cookie: PRIVATE_COOKIE\\r\\n\\r\\n");',
      `  const fail = !${recover} || Number(fs.readFileSync(countFile, "utf8")) === 1;`,
      `  process.stdout.write(${JSON.stringify(response.diagnostics)});`,
      `  process.stderr.write(fail ? ${JSON.stringify(String(response.status))} : "405", () => {`,
      '    if (fail) process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGTERM");',
      "  });",
      "}",
    ].join("\n"),
    { mode: 0o755 },
  );
  const observation = progressProbe();
  let cleanup: (() => void | Promise<void>) | undefined;
  const pending = startPublicMcpHttpsTunnel({
    cloudflaredBin: executable,
    curlBin: executable,
    cleanup: {
      add: (_name, run) => {
        cleanup = run;
      },
    },
    label: "readiness exit fixture",
    progress: observation.progress,
    server: { port: 43123, close: async () => {} },
  });
  return {
    pending,
    events: () => observation.lines.join("\n"),
    attempts: () => fs.readFileSync(countFile, "utf8"),
    close: async () => {
      await cleanup?.();
      observation.progress.stop();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

it("retains the failed readiness probe and exit status after retry exhaustion", async () => {
  const fixture = startReadinessExitFixture(false);
  try {
    await expect(fixture.pending).rejects.toThrow(/code=1, signal=null.*HTTP 502/);
    expect(fixture.events()).toContain("cloudflared exited before readiness (code=1, signal=null)");
    expect(fixture.events()).toContain("public HEAD /mcp returned HTTP 502");
    expect(fixture.events()).toContain("response=cloudflare-response");
    expect(fixture.events()).not.toContain("PRIVATE_COOKIE");
    expect(fixture.events()).not.toContain("readiness-exit.trycloudflare.com");
    expect(fixture.attempts()).toBe("3");
  } finally {
    await fixture.close();
  }
});

it("retains the failed readiness probe and exit status after recovery", async () => {
  const fixture = startReadinessExitFixture(true);
  try {
    await expect(fixture.pending).resolves.toMatchObject({
      origin: "https://readiness-exit.trycloudflare.com",
    });
    expect(fixture.events()).toContain("cloudflared exited before readiness (code=1, signal=null)");
    expect(fixture.events()).toContain("public HEAD /mcp returned HTTP 502");
    expect(fixture.events()).not.toContain("readiness-exit.trycloudflare.com");
    expect(fixture.attempts()).toBe("2");
  } finally {
    await fixture.close();
  }
});

it.each([403, 405])(
  "classifies a Cloudflare challenge at HTTP %i without exposing headers",
  async (status) => {
    const fixture = startReadinessExitFixture(false, {
      status,
      diagnostics: "cf-mitigated: challenge\nSet-Cookie: PRIVATE_COOKIE\n",
    });
    try {
      const failure = await fixture.pending.catch((error: Error) => error.message);
      expect(failure).toContain(`HTTP ${status} (Cloudflare challenge)`);
      expect(fixture.events()).toContain("Cloudflare challenge");
      expect(String(failure) + fixture.events()).not.toContain("PRIVATE_COOKIE");
    } finally {
      await fixture.close();
    }
  },
);

it("bounds readiness diagnostics and omits arbitrary header values", async () => {
  const fixture = startReadinessExitFixture(false, {
    status: 405,
    diagnostics: "cf-mitigated: " + "PRIVATE_VALUE".repeat(100),
  });
  try {
    const failure = await fixture.pending.catch((error: Error) => error.message);
    expect(failure).toContain("returned an invalid status");
    expect(String(failure) + fixture.events()).not.toContain("PRIVATE_VALUE");
  } finally {
    await fixture.close();
  }
});
