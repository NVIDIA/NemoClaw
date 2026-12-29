// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { testTimeoutOptions } from "../../helpers/timeouts.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CleanupRegistry } from "../fixtures/cleanup.ts";
import { createMcpFixtureTls } from "../fixtures/mcp-fixture-tls.ts";
import { startTestProgress } from "../fixtures/progress.ts";
import { startPublicMcpHttpsTunnel } from "../live/mcp-bridge-servers.ts";

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});
function configuration() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nc-public-tunnel-"));
  directories.push(root);
  const config = {
    host: "global.prd.ga.run.brev.nvidia.com",
    port: 27081,
    identityFile: path.join(root, "identity"),
    knownHostsFile: path.join(root, "known_hosts"),
    endpoints: [{ origin: "https://43200-owned.gobrev.dev", port: 43200 }],
  };
  for (const file of [config.identityFile, config.knownHostsFile])
    fs.writeFileSync(file, "fixture", { mode: 0o600 });
  const file = path.join(root, "config.json");
  fs.writeFileSync(file, JSON.stringify(config));
  return { config, file };
}

describe("public fixture tunnels", () => {
  it.each(["http", "https"] as const)(
    "uses cloudflared for a local %s fixture despite managed tunnel configuration",
    async (originProtocol) => {
      const { config, file } = configuration();
      const tls = createMcpFixtureTls();
      const root = path.dirname(file);
      fs.writeFileSync(
        path.join(root, "ssh"),
        `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(path.join(root, "ssh-was-used"))}, '1');
process.exit(92);
`,
        { mode: 0o755 },
      );
      fs.writeFileSync(path.join(root, "curl"), "#!/bin/sh\nprintf 405 >&2\n", { mode: 0o755 });
      const cloudflared = path.join(root, "cloudflared");
      fs.writeFileSync(
        cloudflared,
        `#!/usr/bin/env node
if (process.env.BREV_API_KEY) process.exit(91);
require('node:fs').writeFileSync(${JSON.stringify(path.join(root, "cloudflared-args"))}, JSON.stringify(process.argv.slice(2)));
process.stderr.write('https://fixture-selection.trycloudflare.com\\n');
setInterval(()=>{},1000);
`,
        { mode: 0o755 },
      );
      vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
      vi.stubEnv("NEMOCLAW_E2E_PUBLIC_TUNNEL_CONFIG", file);
      vi.stubEnv("BREV_API_KEY", "HOST_ONLY_API_SECRET");
      const lines: string[] = [];
      const progress = startTestProgress("managed fixture", ["prepare", "release"], {
        logLine: (line) => lines.push(line),
      });
      const cleanup = new CleanupRegistry();
      try {
        const tunnel = await startPublicMcpHttpsTunnel({
          cleanup,
          progress,
          cloudflaredBin: cloudflared,
          label: "inference fixture",
          server: { port: 43123, close: async () => {}, originTls: { ca: tls.tls.cert } },
          originProtocol,
        });
        expect(tunnel.origin).toBe("https://fixture-selection.trycloudflare.com");
        expect(tunnel.url).toBe("https://fixture-selection.trycloudflare.com/mcp");
        const args = JSON.parse(fs.readFileSync(path.join(root, "cloudflared-args"), "utf8"));
        expect(args[args.indexOf("--url") + 1]).toBe(`${originProtocol}://127.0.0.1:43123`);
        expect(args).not.toContain("--no-tls-verify");
        expect(fs.existsSync(path.join(root, "ssh-was-used"))).toBe(false);
        expect(lines.join("\n")).not.toContain("HOST_ONLY_API_SECRET");
        expect(lines.join("\n")).not.toContain(config.identityFile);
        expect(lines.join("\n")).not.toContain(config.endpoints[0].origin);
      } finally {
        expect((await cleanup.runAll()).failures).toEqual([]);
        progress.stop();
        tls.close();
      }
    },
  );
});

it(
  "rejects a cloudflared child that exits during the final successful readiness probe",
  testTimeoutOptions(15_000),
  async () => {
    const { file } = configuration();
    const root = path.dirname(file);
    fs.writeFileSync(
      path.join(root, "cloudflared"),
      `#!/usr/bin/env node
const fs = require('node:fs');const path = require('node:path');
fs.writeFileSync(path.join(__dirname,'cloudflared.pid'), String(process.pid));
process.stderr.write('https://fixture-exit.trycloudflare.com\\n');
process.on('SIGTERM',()=>process.exit(17));setInterval(()=>{},1000);
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(root, "curl"),
      `#!/usr/bin/env node
const fs = require('node:fs');const path = require('node:path');
const file=path.join(__dirname,'probes');const count=fs.existsSync(file)?Number(fs.readFileSync(file))+1:1;fs.writeFileSync(file,String(count));
(async()=>{if(count%3===0){const pid=Number(fs.readFileSync(path.join(__dirname,'cloudflared.pid')));process.kill(pid,'SIGTERM');
for(let i=0;i<100;i++){try{process.kill(pid,0);}catch{break;}await new Promise(resolve=>setTimeout(resolve,10));}}
process.stderr.write('405');})();
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
    vi.stubEnv("NEMOCLAW_E2E_PUBLIC_TUNNEL_CONFIG", file);
    const cleanup = new CleanupRegistry();
    const progress = startTestProgress("final readiness exit", ["prepare", "release"], {
      logLine: () => {},
    });
    try {
      await expect(
        startPublicMcpHttpsTunnel({
          cleanup,
          progress,
          label: "final readiness exit",
          server: { port: 1234, close: async () => {} },
          originProtocol: "http",
        }),
      ).rejects.toThrow("cloudflared exited before readiness");
      expect(Number(fs.readFileSync(path.join(root, "probes"), "utf8"))).toBe(9);
    } finally {
      expect((await cleanup.runAll()).failures).toEqual([]);
      progress.stop();
    }
  },
);
