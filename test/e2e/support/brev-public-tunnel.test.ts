// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { REPO_ROOT } from "../fixtures/paths.ts";
import { testTimeoutOptions } from "../../helpers/timeouts.ts";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { text as readStreamText } from "node:stream/consumers";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  parseBrevPublicTunnelConfig,
  prepareBrevPublicTunnel,
} from "../fixtures/brev-public-tunnel.ts";
import { CleanupRegistry } from "../fixtures/cleanup.ts";
import { listenServer } from "../fixtures/http-protocol.ts";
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

async function expectResponsePrefix(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  expected: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        let received = Buffer.alloc(0);
        while (received.length < Buffer.byteLength(expected)) {
          const chunk = await reader.read();
          expect(chunk.done).toBe(false);
          received = Buffer.concat([received, chunk.value!]);
        }
        expect(received.toString()).toBe(expected);
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("relay buffered the response prefix")), 2_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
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
      fs.writeFileSync(path.join(root, "curl"), "#!/bin/sh\nprintf 405\n", { mode: 0o755 });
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
  it.each([
    { host: "-oProxyCommand=arbitrary" },
    { host: "host.brev.nvidia.com.attacker.test" },
    { port: 0 },
    { identityFile: "relative-key" },
    { endpoints: [] },
    { endpoints: [{ origin: "http://43200-owned.gobrev.dev", port: 43200 }] },
    { endpoints: [{ origin: "https://u:p@43200-owned.gobrev.dev", port: 43200 }] },
    { endpoints: [{ origin: "https://43200-owned.gobrev.dev/mcp", port: 43200 }] },
    { endpoints: [{ origin: "https://43200-owned.gobrev.dev.attacker.test", port: 43200 }] },
    { endpoints: [{ origin: "https://43200-owned.gobrev.dev", port: 22 }] },
  ])("rejects untrusted public fixture configuration %j", (override) => {
    const { config } = configuration();
    expect(() => parseBrevPublicTunnelConfig(JSON.stringify({ ...config, ...override }))).toThrow(
      "invalid managed public fixture configuration",
    );
  });

  it.each([
    { origin: "https://43200-owned.gobrev.dev", port: 43201 },
    { origin: "https://other.gobrev.dev", port: 43200 },
  ])("rejects duplicate endpoint hostnames or forwarding ports %j", (other) => {
    const { config } = configuration();
    expect(() =>
      parseBrevPublicTunnelConfig(
        JSON.stringify({ ...config, endpoints: [...config.endpoints, other] }),
      ),
    ).toThrow();
  });

  it("rejects malformed configuration without echoing its contents", () => {
    expect(() => parseBrevPublicTunnelConfig("PRIVATE_CREDENTIAL")).toThrow(
      "invalid managed public fixture configuration",
    );
    expect(() => parseBrevPublicTunnelConfig("null")).toThrow(
      "invalid managed public fixture configuration",
    );
  });

  it.each(["http", "https"] as const)(
    "preserves authentication, methods, paths and streaming over a local %s origin",
    async (originProtocol) => {
      const { config, file } = configuration();
      const tls = createMcpFixtureTls();
      const seen: unknown[] = [];
      let finish: (() => void) | undefined;
      const handle = (request: http.IncomingMessage, response: http.ServerResponse) => {
        let body = "";
        request.on("data", (chunk) => {
          body += String(chunk);
        });
        request.on("end", () => {
          seen.push({
            method: request.method,
            path: request.url,
            auth: request.headers.authorization,
            body,
          });
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write("data: first\n\n");
          finish = () => response.end("data: second\n\n");
        });
      };
      const origin =
        originProtocol === "https"
          ? https.createServer(tls.tls, handle)
          : http.createServer(handle);
      const port = await listenServer(origin, 0, "127.0.0.1");
      const cleanup = new CleanupRegistry();
      try {
        const tunnel = await prepareBrevPublicTunnel({
          cleanup,
          configFile: file,
          serverPort: port,
          originProtocol,
          originTls: { ca: tls.tls.cert },
        });
        expect(tunnel?.origin).toBe(config.endpoints[0].origin);
        expect(tunnel?.args).toEqual(
          expect.arrayContaining([
            "StrictHostKeyChecking=yes",
            "IdentitiesOnly=yes",
            "ExitOnForwardFailure=yes",
            `UserKnownHostsFile="${config.knownHostsFile}"`,
          ]),
        );
        const forwarding = tunnel?.args[tunnel.args.indexOf("-R") + 1];
        const localPort = forwarding?.split(":").at(-1);
        const response = await fetch(`http://127.0.0.1:${localPort}/mcp?session=one`, {
          method: "POST",
          headers: {
            authorization: "Bearer synthetic-fixture-secret",
            host: "43200-owned.gobrev.dev",
          },
          body: "rpc-body",
        });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        try {
          await expectResponsePrefix(reader, "data: first\n\n");
          finish!();
          reader.releaseLock();
          expect(await readStreamText(response.body!)).toBe("data: second\n\n");
        } finally {
          reader.releaseLock();
        }
        expect(seen).toEqual([
          {
            method: "POST",
            path: "/mcp?session=one",
            auth: "Bearer synthetic-fixture-secret",
            body: "rpc-body",
          },
        ]);
        await expect(
          prepareBrevPublicTunnel({
            cleanup,
            configFile: file,
            serverPort: port,
            originProtocol,
            originTls: { ca: tls.tls.cert },
          }),
        ).rejects.toThrow("endpoints exhausted");
      } finally {
        expect((await cleanup.runAll()).failures).toEqual([]);
        await new Promise<void>((resolve) => origin.close(() => resolve()));
        tls.close();
      }
    },
  );

  it("rejects shared or symlinked SSH keys before starting a relay", async () => {
    const { config, file } = configuration();
    fs.chmodSync(config.identityFile, 0o644);
    await expect(
      prepareBrevPublicTunnel({
        cleanup: new CleanupRegistry(),
        configFile: file,
        serverPort: 1234,
        originProtocol: "http",
      }),
    ).rejects.toThrow("private regular files");
    fs.chmodSync(config.identityFile, 0o600);
    fs.unlinkSync(config.knownHostsFile);
    fs.symlinkSync(config.identityFile, config.knownHostsFile);
    await expect(
      prepareBrevPublicTunnel({
        cleanup: new CleanupRegistry(),
        configFile: file,
        serverPort: 1234,
        originProtocol: "http",
      }),
    ).rejects.toThrow("private regular files");
  });

  it("refuses an HTTPS origin without its fixture certificate authority", async () => {
    const { file } = configuration();
    const cleanup = new CleanupRegistry();
    await expect(
      prepareBrevPublicTunnel({
        cleanup,
        configFile: file,
        serverPort: 1234,
        originProtocol: "https",
      }),
    ).rejects.toThrow("trusted origin certificate");
    expect((await cleanup.runAll()).passed).toEqual([]);
  });

  it("rejects an HTTPS origin signed by a different fixture authority", async () => {
    const { file } = configuration();
    const actual = createMcpFixtureTls();
    const wrong = createMcpFixtureTls();
    const received = vi.fn((_request: http.IncomingMessage, response: http.ServerResponse) =>
      response.end("must not be reached"),
    );
    const origin = https.createServer(actual.tls, received);
    const port = await listenServer(origin, 0, "127.0.0.1");
    const cleanup = new CleanupRegistry();
    try {
      const tunnel = await prepareBrevPublicTunnel({
        cleanup,
        configFile: file,
        serverPort: port,
        originProtocol: "https",
        originTls: { ca: wrong.tls.cert },
      });
      const localPort = tunnel!.args[tunnel!.args.indexOf("-R") + 1].split(":").at(-1);
      const response = await fetch(`http://127.0.0.1:${localPort}/mcp`);
      expect(response.status).toBe(502);
      await response.text();
      expect(received).not.toHaveBeenCalled();
    } finally {
      expect((await cleanup.runAll()).failures).toEqual([]);
      await new Promise<void>((resolve) => origin.close(() => resolve()));
      actual.close();
      wrong.close();
    }
  });

  it("closes an interrupted upstream response without an unhandled stream error", async () => {
    const { file } = configuration();
    let interrupt: (() => void) | undefined;
    const origin = http.createServer((_request, response) => {
      response.writeHead(200);
      response.write("partial response");
      interrupt = () => response.destroy();
    });
    const port = await listenServer(origin, 0, "127.0.0.1");
    const cleanup = new CleanupRegistry();
    try {
      const tunnel = await prepareBrevPublicTunnel({
        cleanup,
        configFile: file,
        serverPort: port,
        originProtocol: "http",
      });
      const localPort = tunnel!.args[tunnel!.args.indexOf("-R") + 1].split(":").at(-1);
      const response = await fetch(`http://127.0.0.1:${localPort}/mcp`);
      const reader = response.body!.getReader();
      await expectResponsePrefix(reader, "partial response");
      interrupt!();
      await expect(reader.read()).rejects.toThrow();
    } finally {
      expect((await cleanup.runAll()).failures).toEqual([]);
      await new Promise<void>((resolve) => origin.close(() => resolve()));
    }
  });
});

it.each(["http", "https"] as const)(
  "keeps a %s origin off the process-wide environment proxy",
  async (protocol) => {
    const { file } = configuration();
    let proxyRequests = 0;
    const ambient = http.createServer((_request, response) => {
      proxyRequests += 1;
      response.writeHead(503).end();
    });
    const proxyPort = await listenServer(ambient, 0, "127.0.0.1");
    const script = `
import http from 'node:http';
import https from 'node:https';
import {prepareBrevPublicTunnel} from './test/e2e/fixtures/brev-public-tunnel.ts';
import {CleanupRegistry} from './test/e2e/fixtures/cleanup.ts';
import {listenServer} from './test/e2e/fixtures/http-protocol.ts';
import {createMcpFixtureTls} from './test/e2e/fixtures/mcp-fixture-tls.ts';
const tls = createMcpFixtureTls();
const handler = (request,response) => response.writeHead(request.headers.authorization === 'synthetic-origin' ? 200 : 401).end('origin accepted');
const protocol = process.env.ORIGIN_PROTOCOL;
const origin = protocol === 'https' ? https.createServer(tls.tls,handler) : http.createServer(handler);
const port = await listenServer(origin,0,'127.0.0.1');
const cleanup = new CleanupRegistry();
try {
 const tunnel = await prepareBrevPublicTunnel({cleanup,serverPort:port,originProtocol:protocol,originTls:{ca:tls.tls.cert},configFile:process.env.FIXTURE_CONFIG_FILE});
 const target = Number(tunnel.args[tunnel.args.indexOf('-R')+1].split(':').at(-1));
 const agent = new http.Agent();
 try {
  await new Promise((resolve,reject) => {
   const request = http.get({host:'127.0.0.1',port:target,path:'/mcp',headers:{authorization:'synthetic-origin'},agent},response => {
    let body='';response.on('data',chunk=>body+=chunk);response.on('end',()=>response.statusCode===200 && body==='origin accepted' ? resolve() : reject(new Error('origin forwarding failed')));
   });request.on('error',reject);
  });
 } finally {agent.destroy();}
 process.stdout.write('origin forwarding passed');
} finally {
 const result = await cleanup.runAll();
 await new Promise(resolve=>origin.close(resolve));tls.close();
 if(result.failures.length) throw new Error('relay cleanup failed');
}
`;
    try {
      const result = await promisify(execFile)(
        process.execPath,
        ["--input-type=module", "--eval", script],
        {
          cwd: REPO_ROOT,
          timeout: 5_000,
          env: {
            ...process.env,
            NODE_USE_ENV_PROXY: "1",
            HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
            HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
            NO_PROXY: "",
            http_proxy: "",
            https_proxy: "",
            no_proxy: "",
            FIXTURE_CONFIG_FILE: file,
            ORIGIN_PROTOCOL: protocol,
          },
        },
      );
      expect(result.stdout).toBe("origin forwarding passed");
      expect(proxyRequests).toBe(0);
    } finally {
      ambient.closeAllConnections();
      await new Promise<void>((resolve) => ambient.close(() => resolve()));
    }
  },
);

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
process.stdout.write('405');})();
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
