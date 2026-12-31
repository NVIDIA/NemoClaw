// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

export const MCP_BRIDGE_PROVIDER_TYPE = "nemoclaw-mcp-v1";

/** A profile declares one credential name without deriving identity from its secret. */
export function mcpBridgeProviderType(credential: string): string {
  return `${MCP_BRIDGE_PROVIDER_TYPE}-${createHash("sha256").update(credential).digest("hex").slice(0, 32)}`;
}

export const HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE = "nemoclaw-hermes-tool-gateway-v1" as const;
export const HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV =
  "NEMOCLAW_HERMES_TOOL_GATEWAY_REFRESH_TOKEN" as const;

export const HERMES_TOOL_GATEWAY_PRESETS = [
  {
    name: "nous-web",
    label: "Web search/extract",
    description: "Firecrawl via Nous managed gateway",
    defaultSelected: true,
  },
  {
    name: "nous-image",
    label: "Image generation",
    description: "FAL queue via Nous managed gateway",
    defaultSelected: true,
  },
  {
    name: "nous-audio",
    label: "Audio TTS/STT",
    description: "OpenAI-compatible audio via Nous managed gateway",
    defaultSelected: true,
  },
  {
    name: "nous-browser",
    label: "Cloud browser",
    description: "Browser Use via Nous managed gateway",
    defaultSelected: true,
  },
  {
    name: "nous-code",
    label: "Managed code execution",
    description: "Modal via Nous managed gateway",
    defaultSelected: false,
  },
] as const;
export type HermesToolGatewayPresetDescriptor = (typeof HERMES_TOOL_GATEWAY_PRESETS)[number];
export type HermesToolGatewayPreset = HermesToolGatewayPresetDescriptor["name"];

export const HERMES_TOOL_GATEWAY_PRESET_IDS: readonly HermesToolGatewayPreset[] = Object.freeze(
  HERMES_TOOL_GATEWAY_PRESETS.map((preset) => preset.name),
);

export const HERMES_TOOL_GATEWAY_PRESET_NAMES: ReadonlySet<string> = new Set<string>(
  HERMES_TOOL_GATEWAY_PRESET_IDS,
);

export function isHermesToolGatewayPreset(value: unknown): value is HermesToolGatewayPreset {
  return typeof value === "string" && HERMES_TOOL_GATEWAY_PRESET_NAMES.has(value);
}

export function deriveHermesToolGatewayProviderName(sandboxName: string): string {
  return `${sandboxName}-hermes-tool-gateway`;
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
