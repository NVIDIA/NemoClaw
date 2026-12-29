// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";

import {
  closeServer,
  listenServer as listenOnRandomPort,
  readRequestBody,
  writeJsonResponse,
} from "../fixtures/http-protocol.ts";
import type { StartedHttpServer } from "./mcp-bridge-servers.ts";

export interface RuntimeIdentityTokenRequest {
  readonly sequence: number;
  readonly receivedAt: string;
  readonly method: string;
  readonly path: string;
  readonly grantTypeOk: boolean;
  readonly clientIdOk: boolean;
  readonly refreshTokenOk: boolean;
  readonly clientSecretOk: boolean;
  readonly issuedVersion: number | null;
}

export interface RuntimeIdentityResourceRequest {
  readonly method: string;
  readonly path: string;
  readonly auth: "ok" | "missing" | "invalid";
  readonly accessTokenVersion: number | null;
}

export interface RuntimeIdentityOAuthServer extends StartedHttpServer {
  readonly certificate: Buffer;
  tokenRequests(): readonly RuntimeIdentityTokenRequest[];
  resourceRequests(): readonly RuntimeIdentityResourceRequest[];
  secretValues(): readonly string[];
}

function generateEphemeralTlsMaterial(): {
  dir: string;
  cert: Buffer;
  key: Buffer;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-runtime-identity-tls-"));
  const keyPath = path.join(dir, "server.key");
  const certPath = path.join(dir, "server.crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-sha256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=nemoclaw-runtime-identity-e2e",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { killSignal: "SIGKILL", stdio: "ignore", timeout: 15_000 },
  );
  return {
    dir,
    cert: fs.readFileSync(certPath),
    key: fs.readFileSync(keyPath),
  };
}

function classifyBearer(
  authorization: string | undefined,
  accessTokens: readonly string[],
  currentAccessToken: string | undefined,
): Pick<RuntimeIdentityResourceRequest, "accessTokenVersion" | "auth"> {
  const token =
    typeof authorization === "string" && authorization.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : undefined;
  const rawAccessTokenVersion = token
    ? accessTokens.findIndex((candidate) => candidate === token) + 1
    : null;
  return {
    auth: token === currentAccessToken ? "ok" : token ? "invalid" : "missing",
    accessTokenVersion:
      rawAccessTokenVersion && rawAccessTokenVersion > 0 ? rawAccessTokenVersion : null,
  };
}

/**
 * Standards-shaped OAuth refresh issuer plus protected resource.
 *
 * The public side is supplied by the existing trycloudflare.com tunnel helper,
 * so OpenShell performs a real DNS lookup, validates a public TLS chain, sends
 * the refresh-token form, persists the rotated refresh token, and later
 * substitutes the minted bearer token into a sandbox request.
 */
export async function startRuntimeIdentityOAuthServer(options: {
  clientId: string;
  clientSecret: string;
  initialRefreshToken: string;
  resourcePath?: string;
  tokenPath?: string;
}): Promise<RuntimeIdentityOAuthServer> {
  const tls = generateEphemeralTlsMaterial();
  const tokenRequests: RuntimeIdentityTokenRequest[] = [];
  const resourceRequests: RuntimeIdentityResourceRequest[] = [];
  const accessTokens = [
    "e2e-runtime-identity-access-token-v1",
    "e2e-runtime-identity-access-token-v2",
  ];
  const refreshTokens = [
    options.initialRefreshToken,
    "e2e-runtime-identity-rotated-refresh-token-v2",
    "e2e-runtime-identity-rotated-refresh-token-v3",
  ];
  let currentRefreshToken = refreshTokens[0];
  let currentAccessToken: string | undefined;
  let issueCount = 0;
  let tokenRequestSequence = 0;
  const resourcePath = options.resourcePath ?? "/resource";
  const tokenPath = options.tokenPath ?? "/oauth/token";

  const server = https.createServer({ cert: tls.cert, key: tls.key }, async (req, res) => {
    const requestPath = new URL(req.url ?? "/", "https://runtime-identity.local").pathname;

    // The public-tunnel readiness probe must not count as protected-resource
    // evidence and intentionally receives the same unauthenticated response a
    // real resource would return.
    if (req.method === "HEAD" && requestPath === resourcePath) {
      writeJsonResponse(res, 401, { error: "missing bearer credential" });
      return;
    }

    if (req.method === "POST" && requestPath === tokenPath) {
      // Capture arrival before reading the body so a slow request cannot appear
      // to start after a later blueprint operation. Never retain the raw form.
      const receivedAt = new Date().toISOString();
      const sequence = ++tokenRequestSequence;
      const body = new URLSearchParams(await readRequestBody(req));
      const grantTypeOk = body.get("grant_type") === "refresh_token";
      const clientIdOk = body.get("client_id") === options.clientId;
      const refreshTokenOk = body.get("refresh_token") === currentRefreshToken;
      const clientSecretOk = body.get("client_secret") === options.clientSecret;
      const accepted = grantTypeOk && clientIdOk && refreshTokenOk && clientSecretOk;
      const nextVersion = accepted && issueCount < accessTokens.length ? issueCount + 1 : null;
      tokenRequests.push({
        sequence,
        receivedAt,
        method: req.method,
        path: requestPath,
        grantTypeOk,
        clientIdOk,
        refreshTokenOk,
        clientSecretOk,
        issuedVersion: nextVersion,
      });
      if (nextVersion === null) {
        writeJsonResponse(res, 400, { error: "invalid_grant" });
        return;
      }

      currentAccessToken = accessTokens[issueCount];
      issueCount += 1;
      currentRefreshToken = refreshTokens[issueCount];
      writeJsonResponse(res, 200, {
        access_token: currentAccessToken,
        token_type: "Bearer",
        expires_in: 600,
        refresh_token: currentRefreshToken,
      });
      return;
    }

    if (req.method === "GET" && requestPath === resourcePath) {
      const { accessTokenVersion, auth } = classifyBearer(
        req.headers.authorization,
        accessTokens,
        currentAccessToken,
      );
      resourceRequests.push({
        method: req.method,
        path: requestPath,
        auth,
        accessTokenVersion,
      });
      if (auth !== "ok") {
        writeJsonResponse(res, 401, { error: "invalid bearer credential" });
        return;
      }
      writeJsonResponse(res, 200, {
        authenticated: true,
        access_token_version: accessTokenVersion,
      });
      return;
    }

    const { accessTokenVersion, auth } = classifyBearer(
      req.headers.authorization,
      accessTokens,
      currentAccessToken,
    );
    resourceRequests.push({
      method: req.method ?? "UNKNOWN",
      path: requestPath,
      auth,
      accessTokenVersion,
    });
    writeJsonResponse(res, 404, { error: "not found" });
  });

  const port = await listenOnRandomPort(server);
  return {
    port,
    certificate: tls.cert,
    originTls: { ca: tls.cert },
    tokenRequests: () => tokenRequests,
    resourceRequests: () => resourceRequests,
    secretValues: () => [options.clientId, options.clientSecret, ...accessTokens, ...refreshTokens],
    close: async () => {
      await closeServer(server);
      fs.rmSync(tls.dir, { recursive: true, force: true });
    },
  };
}
