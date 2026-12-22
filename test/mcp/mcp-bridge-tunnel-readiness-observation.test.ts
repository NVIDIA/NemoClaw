// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { startTestProgress } from "../e2e/fixtures/progress.ts";
import { startPublicMcpHttpsTunnel } from "../e2e/live/mcp-bridge-servers.ts";

const assigned = "secret-endpoint.z1.trycloudflare.com";
const heading =
  "| Your quick Tunnel has been created! Visit it at (it may take some time to be reachable): |";
const banner = [heading, `| https://${assigned} |`]
  .map((line) => `2026-12-22T19:00:00Z INF ${line}`)
  .join("\n");

const scenarios: {
  name: string;
  output: string;
  stdout?: string;
  unresolved: string;
  bannerMatch: string;
  hostKind: string;
  resolutionTarget: string;
}[] = [
  {
    name: "assigned tunnel resolution",
    output: banner,
    unresolved: assigned,
    bannerMatch: "equal",
    hostKind: "zoned",
    resolutionTarget: "selected-host",
  },
  {
    name: "a different selected URL",
    output: `https://api.trycloudflare.com\n${banner}`,
    unresolved: "api.trycloudflare.com",
    bannerMatch: "different",
    hostKind: "api",
    resolutionTarget: "selected-host",
  },
  {
    name: "unrecognized banner and another unresolved host",
    output: `https://${assigned}`,
    unresolved: "private-proxy.invalid",
    bannerMatch: "unobserved",
    hostKind: "zoned",
    resolutionTarget: "other-host",
  },
  {
    name: "an embedded heading",
    output: `untrusted text ${heading}\n| https://${assigned} |`,
    unresolved: assigned,
    bannerMatch: "unobserved",
    hostKind: "zoned",
    resolutionTarget: "selected-host",
  },
  {
    name: "an embedded URL frame",
    output: `${heading}\nuntrusted text | https://${assigned} | suffix`,
    unresolved: assigned,
    bannerMatch: "unobserved",
    hostKind: "zoned",
    resolutionTarget: "selected-host",
  },
  {
    name: "a URL row on another stream",
    output: heading,
    stdout: `| https://${assigned} |`,
    unresolved: assigned,
    bannerMatch: "unobserved",
    hostKind: "zoned",
    resolutionTarget: "selected-host",
  },
  {
    name: "a malformed punycode label accepted by tunnel discovery",
    output: "https://xn--.trycloudflare.com",
    unresolved: "xn--.trycloudflare.com",
    bannerMatch: "unobserved",
    hostKind: "flat",
    resolutionTarget: "selected-host",
  },
];

it.each(scenarios)(
  "records fixed readiness categories for $name without disclosing hosts or credentials",
  async (scenario) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-tunnel-resolution-"));
    const cloudflared = path.join(directory, "cloudflared");
    const curl = path.join(directory, "curl");
    const pidFile = path.join(directory, "pid");
    const attempts = path.join(directory, "attempts");
    const lines: string[] = [];
    const progress = startTestProgress(
      "tunnel readiness observation",
      ["start fixture", "inspect readiness failure"],
      {
        logLine: (line) => lines.push(line),
      },
    );
    const cleanup = { add: vi.fn() };
    vi.stubEnv("HTTP_PROXY", undefined);
    vi.stubEnv("ALL_PROXY", undefined);
    vi.stubEnv("NO_PROXY", undefined);
    vi.stubEnv("http_proxy", undefined);
    vi.stubEnv("https_proxy", undefined);
    vi.stubEnv("all_proxy", undefined);
    vi.stubEnv("no_proxy", undefined);
    vi.stubEnv("HTTPS_PROXY", "https://private:proxy-secret@private-proxy.invalid");
    fs.writeFileSync(
      cloudflared,
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
fs.appendFileSync(${JSON.stringify(attempts)}, "1");
const output = ${JSON.stringify(`${scenario.output}\n`)};
void (async () => {
  for (let offset = 0; offset < output.length; offset += 17) {
    process.stderr.write(output.slice(offset, offset + 17));
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  process.stdout.write(${JSON.stringify(scenario.stdout ? `${scenario.stdout}\n` : "")});
})();
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      curl,
      `#!/usr/bin/env node
const fs = require("node:fs");
process.stderr.write(${JSON.stringify(`curl: (6) Could not resolve host: ${scenario.unresolved}\nproxy-secret must not escape\n`)});
process.kill(Number(fs.readFileSync(${JSON.stringify(pidFile)}, "utf8")), "SIGTERM");
process.exitCode = 6;
`,
      { mode: 0o755 },
    );
    try {
      const failure = await startPublicMcpHttpsTunnel({
        cloudflaredBin: cloudflared,
        curlBin: curl,
        cleanup,
        label: "resolution fixture",
        progress,
        server: { port: 43123, close: async () => {} },
      }).then(
        () => "unexpected success",
        (error: Error) => error.message,
      );
      expect(failure).toContain("failed after 3 attempts");
      expect(failure).toContain("curl exit=6");
      expect(failure).toContain(
        `originStream=${scenario.stdout ? "stdout" : "stderr"}, assignedBanner=${scenario.bannerMatch}`,
      );
      expect(failure).toContain(
        `hostKind=${scenario.hostKind}, resolutionTarget=${scenario.resolutionTarget}, proxyKeys=HTTPS_PROXY`,
      );
      expect(fs.readFileSync(attempts, "utf8")).toBe("111");
      expect(cleanup.add).not.toHaveBeenCalled();
      expect(() => process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0)).toThrow();
      const privateDetails =
        /secret-endpoint\.z1\.trycloudflare\.com|api\.trycloudflare\.com|xn--\.trycloudflare\.com|private-proxy\.invalid|proxy-secret/u;
      expect(failure).not.toMatch(privateDetails);
      expect(lines.join("\n")).not.toMatch(privateDetails);
    } finally {
      vi.unstubAllEnvs();
      progress.stop();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);
