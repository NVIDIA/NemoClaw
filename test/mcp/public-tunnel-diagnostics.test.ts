// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, it, vi } from "vitest";

import { startTestProgress } from "../e2e/fixtures/progress.ts";
import { startPublicMcpHttpsTunnel } from "../e2e/live/mcp-bridge-servers";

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
      `  const fail = !${recover} || Number(fs.readFileSync(countFile, "utf8")) === 1;`,
      `  process.stderr.write(${JSON.stringify(response.diagnostics)});`,
      `  process.stdout.write(fail ? ${JSON.stringify(String(response.status))} : "405", () => {`,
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
      diagnostics: "NEMOCLAW_CF_MITIGATED=challenge\nSet-Cookie: PRIVATE_COOKIE\n",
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
    diagnostics: "NEMOCLAW_CF_MITIGATED=" + "PRIVATE_VALUE".repeat(100),
  });
  try {
    const failure = await fixture.pending.catch((error: Error) => error.message);
    expect(failure).toContain("returned an invalid status");
    expect(String(failure) + fixture.events()).not.toContain("PRIVATE_VALUE");
  } finally {
    await fixture.close();
  }
});
