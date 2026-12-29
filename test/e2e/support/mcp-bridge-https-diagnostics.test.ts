// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import * as childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import net from "node:net";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  startFakeMcpHttpsServer,
  withCompatibleMockFailureDiagnostics,
  startPublicMcpHttpsTunnel,
  buildCloudflaredQuickTunnelArgs,
} from "../live/mcp-bridge-servers.ts";
import { startTestProgress } from "../fixtures/progress.ts";
import { shouldRetryMcpDiscoveryAfterRestart } from "../live/mcp-bridge-tool-discovery.ts";
import { createMcpFixtureTls } from "../fixtures/mcp-fixture-tls.ts";
import { CleanupRegistry } from "../fixtures/cleanup.ts";
import { startFakeHttpsCompatibleServer } from "../live/https-pin-compatible-server.ts";
import { startRuntimeIdentityOAuthServer } from "../live/runtime-identity-oauth-server.ts";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const { tls: fixtureTls, close: closeFixtureTls } = createMcpFixtureTls();
afterAll(closeFixtureTls);
it.each([
  {
    name: "HTTPS pin",
    path: "/v1/models",
    start: () => startFakeHttpsCompatibleServer({ apiKey: "fixture-key", model: "fixture-model" }),
  },
  {
    name: "runtime identity OAuth",
    path: "/resource",
    start: () =>
      startRuntimeIdentityOAuthServer({
        clientId: "fixture-client",
        clientSecret: "fixture-secret",
        initialRefreshToken: "fixture-refresh",
        resourcePath: "/resource",
      }),
  },
])("verifies $name origin TLS and rejects a wrong CA or hostname", async (scenario) => {
  const server = await scenario.start();
  const request = (tls: { ca?: Buffer; servername?: string }) =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = https.get(
        {
          hostname: "127.0.0.1",
          port: server.port,
          path: scenario.path,
          method: "HEAD",
          agent: false,
          ...tls,
        },
        (response) => {
          response.resume();
          response.once("end", () => resolve(response.statusCode));
        },
      );
      req.once("error", reject);
    });
  try {
    expect(server.originTls?.ca).toBeInstanceOf(Buffer);
    await expect(request(server.originTls!)).resolves.toBe(401);
    await expect(request({ ca: fixtureTls.cert })).rejects.toMatchObject({
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    await expect(
      request({ ...server.originTls, servername: "wrong.fixture.invalid" }),
    ).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  } finally {
    await server.close();
  }
});
describe("MCP HTTPS transport diagnostics", () => {
  it("bounds stalled diagnostic persistence so later owned cleanup still runs", async () => {
    let started!: () => void;
    let release!: () => void;
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = await startFakeMcpHttpsServer({
      secret: "diagnostic-secret",
      tls: fixtureTls,
      onCloseDiagnostics: () => {
        started();
        return pending;
      },
    });
    const cleanup = new CleanupRegistry();
    const later = vi.fn();
    cleanup.add("release follow-up test resource", later);
    cleanup.add("close HTTPS fixture", () => server.close());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const completion = cleanup.runAll();
    let reconnect: net.Socket | undefined;
    try {
      await writing;
      reconnect = net.connect(server.port, "127.0.0.1");
      const connection = await new Promise<string>((resolve) => {
        reconnect!.once("connect", () => resolve("connected"));
        reconnect!.once("error", (error: NodeJS.ErrnoException) => resolve(String(error.code)));
      });
      expect(connection).toBe("ECONNREFUSED");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(later).toHaveBeenCalledOnce();
      expect(await completion).toEqual({
        passed: ["release follow-up test resource"],
        failures: [
          {
            name: "close HTTPS fixture",
            message: expect.stringContaining("diagnostic persistence timed out"),
          },
        ],
      });
    } finally {
      release();
      reconnect?.destroy();
      await completion;
      vi.useRealTimers();
    }
  });

  it("records fixed TLS categories and closes before stalled or failed diagnostic persistence", async () => {
    const failure = new Error("artifact unavailable");
    let rejectWrite!: (error: Error) => void;
    const write = new Promise<void>((_resolve, reject) => {
      rejectWrite = reject;
    });
    // An earlier assertion can enter teardown before close() observes this promise.
    void write.catch(() => undefined);
    const persist = vi.fn(() => write);
    const server = await startFakeMcpHttpsServer({
      secret: "diagnostic-secret",
      tls: fixtureTls,
      onCloseDiagnostics: persist,
    });
    const client = net.connect(server.port, "127.0.0.1");
    let reconnect: net.Socket | undefined;
    let closing: Promise<unknown> | undefined;
    try {
      client.on("error", () => {});
      client.resume();
      const closed = new Promise<void>((resolve) => {
        client.once("close", () => resolve());
      });
      client.end("GET /injected-sensitive-marker HTTP/1.1\r\nHost: localhost\r\n\r\n");
      await closed;
      await expect.poll(() => server.diagnostics().tlsClientErrors.ERR_SSL_HTTP_REQUEST).toBe(1);
      expect(server.diagnostics()).toEqual({
        secureConnections: 0,
        requestHeaders: 0,
        requestBodiesComplete: 0,
        tlsClientErrors: {
          ERR_SSL_HTTP_REQUEST: 1,
          ERR_SSL_WRONG_VERSION_NUMBER: 0,
          ERR_SSL_UNEXPECTED_EOF_WHILE_READING: 0,
          ECONNRESET: 0,
          OTHER: 0,
        },
      });
      closing = server.close().then(
        () => null,
        (error: unknown) => error,
      );
      await expect.poll(() => persist.mock.calls.length).toBe(1);
      reconnect = net.connect(server.port, "127.0.0.1");
      const connection = await new Promise<string>((resolve) => {
        reconnect!.once("connect", () => resolve("connected"));
        reconnect!.once("error", (error: NodeJS.ErrnoException) => resolve(String(error.code)));
      });
      expect(connection).toBe("ECONNREFUSED");
      rejectWrite(failure);
      expect(await closing).toBe(failure);
      expect(persist).toHaveBeenCalledWith(server.diagnostics());
      await expect(server.close()).rejects.toMatchObject({
        errors: [expect.objectContaining({ code: "ERR_SERVER_NOT_RUNNING" }), failure],
      });
    } finally {
      rejectWrite(failure);
      client.destroy();
      reconnect?.destroy();
      await closing;
      persist.mockResolvedValue(undefined);
      await server.close().catch((error: NodeJS.ErrnoException) => {
        expect(error).toMatchObject({ code: "ERR_SERVER_NOT_RUNNING" });
      });
    }
  });

  it("records a slow POST arrival before its body completes", async () => {
    const secret = "slow-request-secret";
    const persist = vi.fn(async () => undefined);
    const server = await startFakeMcpHttpsServer({
      secret,
      tls: fixtureTls,
      onCloseDiagnostics: persist,
    });
    let closing: Promise<void> | undefined;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    const observationOffset = server.observations.length;
    let resolveResponse!: (status: number) => void;
    let rejectResponse!: (error: Error) => void;
    const responseStatus = new Promise<number>((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });
    const observedStatus = responseStatus.then(
      (status) => ({ ok: true, status }) as const,
      (error: unknown) => ({ error, ok: false }) as const,
    );
    const slowRequest = https.request(
      `https://127.0.0.1:${server.port}/mcp`,
      {
        method: "POST",
        ca: fixtureTls.cert,
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (response) => {
        response.resume();
        response.on("end", () => resolveResponse(response.statusCode ?? 0));
      },
    );
    slowRequest.on("error", rejectResponse);
    try {
      slowRequest.write(body.slice(0, 1));

      await expect.poll(() => server.observations.length).toBe(observationOffset + 1);
      const arrival = server.observations[observationOffset];
      expect(server.requests).toHaveLength(0);
      expect(server.diagnostics()).toMatchObject({
        secureConnections: 1,
        requestHeaders: 1,
        requestBodiesComplete: 0,
      });
      expect(arrival).toMatchObject({
        method: "POST",
        path: "/mcp",
        auth: `Bearer ${secret}`,
        body: "",
      });
      expect(
        shouldRetryMcpDiscoveryAfterRestart(server.observations.slice(observationOffset)),
      ).toBe(false);

      closing = server.close();
      slowRequest.end(body.slice(1));
      expect(await observedStatus).toEqual({ ok: true, status: 200 });
      await closing;
      expect(server.requests).toHaveLength(1);
      expect(server.observations[observationOffset]).toBe(arrival);
      expect(server.requests[0]).toBe(arrival);
      expect(arrival).toMatchObject({ body, rpcMethod: "initialize" });
      expect(server.diagnostics()).toMatchObject({
        secureConnections: 1,
        requestHeaders: 1,
        requestBodiesComplete: 1,
      });
      expect(persist).toHaveBeenCalledOnce();
      expect(persist).toHaveBeenCalledWith(server.diagnostics());
      const copied = server.diagnostics();
      copied.requestHeaders = 99;
      copied.tlsClientErrors.OTHER = 99;
      expect(server.diagnostics().requestHeaders).toBe(1);
      expect(server.diagnostics().tlsClientErrors.OTHER).toBe(0);
    } finally {
      slowRequest.destroy();
      await (closing ?? server.close());
    }
  });
});

it.each([
  [
    "openssl",
    (failure: Error) =>
      vi.mocked(childProcess.execFileSync).mockImplementationOnce(() => {
        throw failure;
      }),
  ],
  [
    "read",
    (failure: Error) =>
      vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => {
        throw failure;
      }),
  ],
] as const)("removes partial TLS material after %s failure", (_stage, inject) => {
  const failure = new Error("certificate creation failed");
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "tls-failure-test-"));
  const directory = path.join(parent, "certificate");
  const mkdir = vi.spyOn(fs, "mkdtempSync").mockImplementation(() => {
    fs.mkdirSync(directory);
    return directory;
  });
  const injected = inject(failure);
  try {
    expect(() => createMcpFixtureTls()).toThrow(failure);
    expect(fs.existsSync(directory)).toBe(false);
    expect(childProcess.execFileSync).toHaveBeenCalledWith(
      "openssl",
      expect.any(Array),
      expect.objectContaining({ timeout: 20_000, killSignal: "SIGKILL" }),
    );
  } finally {
    injected.mockRestore();
    mkdir.mockRestore();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

describe("compatible endpoint diagnostic failures", () => {
  it("preserves the approval error when the diagnostic snapshot throws", async () => {
    const failure = new Error("approval failed");
    const diagnostics = vi.fn(() => {
      throw new Error("snapshot failed");
    });
    const writeJson = vi.fn();
    const operation = vi.fn().mockRejectedValue(failure);
    await expect(
      withCompatibleMockFailureDiagnostics({ diagnostics }, { writeJson }, operation),
    ).rejects.toBe(failure);
    expect(operation).toHaveBeenCalledOnce();
    expect(diagnostics).toHaveBeenCalledOnce();
    expect(writeJson).not.toHaveBeenCalled();
  });

  it("bounds stalled persistence and preserves the approval error", async () => {
    vi.useFakeTimers();
    const failure = new Error("approval failed");
    const diagnostics = vi
      .fn()
      .mockReturnValue({ receivedCount: 0, retainedLimit: 64, requests: [] });
    let release!: (value: string) => void;
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    const writeJson = vi.fn().mockReturnValue(pending);
    const operation = vi.fn().mockRejectedValue(failure);
    const outcome = withCompatibleMockFailureDiagnostics(
      { diagnostics },
      { writeJson },
      operation,
    ).catch((error: unknown) => error);
    const settled = vi.fn();
    void outcome.then(settled);
    try {
      await vi.advanceTimersByTimeAsync(9_999);
      expect(writeJson).toHaveBeenCalledOnce();
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toBe(failure);
      expect(operation).toHaveBeenCalledOnce();
      expect(diagnostics).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release("evidence.json");
      vi.useRealTimers();
    }
  });
});

describe("cloudflared verified origin and rate denial", () => {
  it("verifies a private HTTPS origin with its own CA and certificate hostname", () => {
    const args = buildCloudflaredQuickTunnelArgs(43123, "https", {
      caCertPath: "/private/fixture/ca.crt",
      servername: "host.openshell.internal",
    });
    expect(args).toContain("https://127.0.0.1:43123");
    expect(args.slice(args.indexOf("--origin-ca-pool"), -2)).toEqual([
      "--origin-ca-pool",
      "/private/fixture/ca.crt",
      "--origin-server-name",
      "host.openshell.internal",
    ]);
    expect(args).not.toContain("--no-tls-verify");
    expect(buildCloudflaredQuickTunnelArgs(43123)).not.toContain("--no-tls-verify");
  });

  it("uses cloudflared despite legacy configuration and removes its private origin CA", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-cloudflared-ca-test-"));
    const cloudflared = path.join(directory, "cloudflared");
    const curl = path.join(directory, "curl");
    const receipt = path.join(directory, "receipt");
    const cleanup = new CleanupRegistry();
    const progress = startTestProgress("public tunnel", ["connect", "remove origin CA"], {
      logLine: () => {},
    });
    fs.writeFileSync(
      cloudflared,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const ca = args[args.indexOf('--origin-ca-pool') + 1];
if (args.includes('--no-tls-verify') || !args.includes('--origin-ca-pool')) process.exit(11);
if (args[args.indexOf('--origin-server-name') + 1] !== 'host.openshell.internal') process.exit(12);
if ((fs.statSync(ca).mode & 0o777) !== 0o600) process.exit(13);
if (fs.readFileSync(ca, 'utf8') !== 'fixture CA') process.exit(14);
fs.writeFileSync(${JSON.stringify(receipt)}, ca);
process.stderr.write('https://fixture-ca.trycloudflare.com\\n');
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(curl, "#!/bin/sh\nprintf 405 >&2\n", { mode: 0o755 });
    let caPath: string | undefined;
    try {
      vi.stubEnv("NEMOCLAW_E2E_PUBLIC_TUNNEL_CONFIG", path.join(directory, "unused.json"));
      await startPublicMcpHttpsTunnel({
        cloudflaredBin: cloudflared,
        curlBin: curl,
        cleanup,
        label: "origin CA fixture",
        progress,
        server: {
          port: 43123,
          close: async () => {},
          originTls: { ca: Buffer.from("fixture CA"), servername: "host.openshell.internal" },
        },
      });
      caPath = fs.readFileSync(receipt, "utf8");
      expect(fs.existsSync(caPath)).toBe(true);
    } finally {
      await cleanup.runAll();
      vi.unstubAllEnvs();
      progress.stop();
      fs.rmSync(directory, { recursive: true, force: true });
    }
    expect(caPath).toBeTypeOf("string");
    expect(fs.existsSync(caPath!)).toBe(false);
  });

  it.each(["registration", "readiness"])(
    "stops after an explicit %s HTTP 429 without another registration",
    async (phase) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-cloudflared-rate-"));
      const cloudflared = path.join(directory, "cloudflared");
      const curl = path.join(directory, "curl");
      const started = path.join(directory, "started");
      const progress = startTestProgress("public tunnel", ["connect", "verify no retry"], {
        logLine: () => {},
      });
      const output =
        phase === "registration"
          ? 'Error unmarshaling QuickTunnel response status_code="429 Too Many Requests"'
          : "https://fixture-rate.trycloudflare.com";
      fs.writeFileSync(
        cloudflared,
        `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(started)}, '1');
process.stderr.write(${JSON.stringify(`${output}\n`)});
setInterval(() => {}, 1000);
`,
        { mode: 0o755 },
      );
      fs.writeFileSync(curl, "#!/bin/sh\nprintf 429 >&2\n", { mode: 0o755 });
      try {
        await expect(
          startPublicMcpHttpsTunnel({
            cloudflaredBin: cloudflared,
            curlBin: curl,
            cleanup: { add: vi.fn() },
            label: "rate fixture",
            progress,
            server: { port: 43123, close: async () => {} },
          }),
        ).rejects.toThrow("stopped after explicit HTTP 429; no retry");
        expect(fs.readFileSync(started, "utf8")).toBe("1");
      } finally {
        progress.stop();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
