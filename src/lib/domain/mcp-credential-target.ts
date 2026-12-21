// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

const VALID_MCP_SERVER_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const MCP_PROVIDER_SUFFIX_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const MCP_PROVIDER_MAX_LEN = 63;
const MCP_PROVIDER_HASH_HEX_LEN = 16;

export const HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE = "nemoclaw-hermes-tool-gateway-v1" as const;
export const HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV =
  "NEMOCLAW_HERMES_TOOL_GATEWAY_REFRESH_TOKEN" as const;

export function deriveHermesToolGatewayProviderName(sandboxName: string): string {
  return `${sandboxName}-hermes-tool-gateway`;
}

export function isValidMcpServerName(name: string): boolean {
  return VALID_MCP_SERVER_NAME_RE.test(name);
}

export function deriveMcpBridgePolicyName(server: string): string {
  return `mcp-bridge-${server.toLowerCase().replace(/_/gu, "-")}`;
}

export function deriveMcpBridgePolicyKey(server: string): string {
  return deriveMcpBridgePolicyName(server).replace(/-/gu, "_");
}

function mcpBridgeProviderPrefix(sandboxName: string): string {
  return `${sandboxName}-mcp-`;
}

export function deriveMcpBridgeProviderName(
  sandboxName: string,
  server: string,
  instanceId?: string,
): string {
  const prefix = mcpBridgeProviderPrefix(sandboxName);
  const serverSlug = server
    .toLowerCase()
    .replace(/_/gu, "-")
    .replace(/[^a-z0-9-]/gu, "-");
  const rawBase = `${prefix}${server}${instanceId ? `-${instanceId}` : ""}`;
  const base = `${prefix}${serverSlug}${instanceId ? `-${instanceId}` : ""}`
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
  if (base.length <= MCP_PROVIDER_MAX_LEN && base === rawBase) return base;
  const hash = createHash("sha256")
    .update(`${sandboxName}:${server}:${instanceId ?? "stable"}`)
    .digest("hex")
    .slice(0, MCP_PROVIDER_HASH_HEX_LEN);
  const suffix = `-${hash}`;
  return `${base.slice(0, MCP_PROVIDER_MAX_LEN - suffix.length).replace(/-+$/gu, "")}${suffix}`;
}

export function isMcpBridgeProviderCandidate(sandboxName: string, providerName: string): boolean {
  const prefix = mcpBridgeProviderPrefix(sandboxName);
  if (!providerName.startsWith(prefix) || providerName.length > MCP_PROVIDER_MAX_LEN) {
    return false;
  }
  const rest = providerName.slice(prefix.length);
  return rest.length > 0 && !rest.includes("--") && MCP_PROVIDER_SUFFIX_RE.test(rest);
}

export type McpCredentialTarget = {
  server: string;
  url: string;
  providerName?: string;
};

export type AmbiguousMcpCredentialTarget = {
  entry: McpCredentialTarget;
  conflict: McpCredentialTarget;
};

function credentialPolicyEndpointKey(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return JSON.stringify([url.hostname, port, url.pathname || "/"]);
  } catch {
    // Invalid legacy values still retain the previous exact-string comparison.
    return rawUrl;
  }
}

/** Find credential-bound definitions that cannot be distinguished by endpoint. */
export function findAmbiguousMcpCredentialTarget(
  entries: readonly McpCredentialTarget[],
): AmbiguousMcpCredentialTarget | null {
  for (const [index, entry] of entries.entries()) {
    const endpointKey = credentialPolicyEndpointKey(entry.url);
    const conflict = entries
      .slice(0, index)
      .find(
        (candidate) =>
          candidate.server !== entry.server &&
          credentialPolicyEndpointKey(candidate.url) === endpointKey &&
          candidate.providerName !== undefined &&
          entry.providerName !== undefined &&
          candidate.providerName !== entry.providerName,
      );
    if (conflict) return { entry, conflict };
  }
  return null;
}
