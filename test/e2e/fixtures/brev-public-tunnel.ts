// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";

import type { CleanupRegistry } from "./cleanup.ts";
import { listenServer } from "./http-protocol.ts";

export interface BrevPublicTunnelConfig {
  host: string;
  port: number;
  identityFile: string;
  knownHostsFile: string;
  endpoints: Array<{ origin: string; port: number }>;
}

function validPort(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0 && Number(value) <= 65535;
}

export function parseBrevPublicTunnelConfig(text: string): BrevPublicTunnelConfig {
  const invalid = (): never => {
    throw new Error("invalid managed public fixture configuration");
  };
  let data: BrevPublicTunnelConfig;
  try {
    data = JSON.parse(text) as BrevPublicTunnelConfig;
  } catch {
    return invalid();
  }
  if (
    !data ||
    typeof data.host !== "string" ||
    !/^[a-z0-9.-]+\.brev\.nvidia\.com$/u.test(data.host) ||
    !validPort(data.port) ||
    ![data.identityFile, data.knownHostsFile].every(
      (value) => typeof value === "string" && path.isAbsolute(value) && !/[\r\n\0]/u.test(value),
    ) ||
    !Array.isArray(data.endpoints) ||
    data.endpoints.length < 1 ||
    data.endpoints.length > 3 ||
    data.endpoints.some(
      (endpoint) =>
        !endpoint ||
        typeof endpoint.origin !== "string" ||
        !/^https:\/\/[a-z0-9-]+\.gobrev\.dev$/u.test(endpoint.origin) ||
        !validPort(endpoint.port) ||
        endpoint.port < 1024,
    ) ||
    new Set(data.endpoints.map((endpoint) => endpoint.origin)).size !== data.endpoints.length ||
    new Set(data.endpoints.map((endpoint) => endpoint.port)).size !== data.endpoints.length
  )
    return invalid();
  return data;
}

type TunnelCleanup = Pick<CleanupRegistry, "add">;
export interface PublicFixtureTls {
  ca: Buffer;
  servername?: string;
}
const allocations = new WeakMap<TunnelCleanup, { config: string; used: number }>();

export async function prepareBrevPublicTunnel(options: {
  cleanup: TunnelCleanup;
  serverPort: number;
  originProtocol: "http" | "https";
  originTls?: PublicFixtureTls;
  configFile?: string;
}): Promise<{ origin: string; args: string[] } | undefined> {
  const configFile = options.configFile ?? process.env.NEMOCLAW_E2E_PUBLIC_TUNNEL_CONFIG;
  if (!configFile) return undefined;
  const serialized = fs.readFileSync(configFile, "utf8");
  const config = parseBrevPublicTunnelConfig(serialized);
  for (const file of [config.identityFile, config.knownHostsFile]) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
      throw new Error("managed fixture SSH files must be private regular files");
    }
  }
  if (
    options.originProtocol === "https" &&
    (!options.originTls ||
      !Buffer.isBuffer(options.originTls.ca) ||
      options.originTls.ca.length === 0)
  ) {
    throw new Error("managed HTTPS fixture requires its trusted origin certificate");
  }
  const allocation = allocations.get(options.cleanup) ?? { config: serialized, used: 0 };
  if (allocation.config !== serialized) {
    throw new Error("managed fixture configuration changed during the scenario");
  }
  const endpoint = config.endpoints[allocation.used];
  if (!endpoint) throw new Error("managed public fixture endpoints exhausted");
  allocation.used += 1;
  allocations.set(options.cleanup, allocation);

  // Brev terminates public TLS. This listener adapts its HTTP hop to the
  // existing loopback fixture, including fixtures with a self-signed certificate.
  const pending = new Set<http.ClientRequest>();
  const agent = options.originProtocol === "https" ? new https.Agent() : new http.Agent();
  const proxy = http.createServer((request, response) => {
    const transport = options.originProtocol === "https" ? https : http;
    const upstream = transport.request(
      {
        hostname: "127.0.0.1",
        port: options.serverPort,
        method: request.method,
        path: request.url,
        headers: request.headers,
        agent,
        ...(options.originProtocol === "https" ? { servername: "", ...options.originTls } : {}),
      },
      (reply) => {
        reply.once("error", () => response.destroy());
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(response);
      },
    );
    pending.add(upstream);
    upstream.once("close", () => pending.delete(upstream));
    upstream.once("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.once("aborted", () => upstream.destroy());
    response.once("close", () => upstream.destroy());
    request.pipe(upstream);
  });
  let closed: Promise<void> | undefined;
  options.cleanup.add("stop managed public fixture HTTP relay", () => {
    closed ??= new Promise<void>((resolve, reject) => {
      for (const upstream of pending) upstream.destroy();
      agent.destroy();
      proxy.closeAllConnections();
      proxy.close((error) => {
        if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING")
          reject(error);
        else resolve();
      });
    });
    return closed;
  });
  const proxyPort = await listenServer(proxy, 0, "127.0.0.1");
  return {
    origin: endpoint.origin,
    args: [
      "-F",
      "/dev/null",
      "-N",
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      `UserKnownHostsFile="${config.knownHostsFile.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
      "-o",
      "ServerAliveInterval=10",
      "-o",
      "ServerAliveCountMax=2",
      "-i",
      config.identityFile,
      "-p",
      String(config.port),
      "-R",
      `0.0.0.0:${endpoint.port}:127.0.0.1:${proxyPort}`,
      `nclaw-fixture@${config.host}`,
    ],
  };
}
