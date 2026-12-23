// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

const VALID_MCP_SERVER_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const MCP_PROVIDER_SUFFIX_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const MCP_PROVIDER_HASH_HEX_RE = /^[0-9a-f]{16}$/u;
const MCP_PROVIDER_MAX_LEN = 63;
const MCP_PROVIDER_HASH_HEX_LEN = 16;
const MCP_PROVIDER_HASH_PREFIX_MAX_LEN = MCP_PROVIDER_MAX_LEN - (MCP_PROVIDER_HASH_HEX_LEN + 1);

export const ENDPOINTLESS_CREDENTIAL_PROVIDER_PROFILE_ID = "nemoclaw-mcp-v1" as const; // gitleaks:allow
export const MCP_BRIDGE_PROVIDER_PROFILE_ID = ENDPOINTLESS_CREDENTIAL_PROVIDER_PROFILE_ID;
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

export const MCP_EXPORT_CLASSIFIER_SPEC = Object.freeze({
  bearerCredentialHeaderName: "authorization",
  credentialHeaderNames: Object.freeze([
    "authorization",
    "api-key",
    "x-api-key",
    "x-auth-token",
    "x-access-token",
    "x-mcp-api-key",
    "x-subscription-key",
    "x-subscription-token",
  ]),
  safeLiteralHeaderNames: Object.freeze([
    "accept",
    "accept-encoding",
    "accept-language",
    "cache-control",
    "content-type",
    "mcp-protocol-version",
    "user-agent",
    "x-client",
    "x-client-name",
    "x-client-version",
    "x-trace",
  ]),
  safeStdioEnvNames: Object.freeze([
    "CI",
    "COLORTERM",
    "DEBUG",
    "HOST",
    "LANG",
    "LC_ALL",
    "LOG_FORMAT",
    "LOG_LEVEL",
    "MODE",
    "NO_COLOR",
    "NODE_ENV",
    "PORT",
    "PYTHONUNBUFFERED",
    "RUST_LOG",
    "SAFE_MODE",
    "TERM",
    "TZ",
  ]),
  safeQueryKeys: Object.freeze([
    "channel",
    "env",
    "format",
    "lang",
    "locale",
    "mode",
    "namespace",
    "org",
    "project",
    "region",
    "role",
    "schema",
    "scope",
    "tenant",
    "tier",
    "toolset",
    "transport",
    "v",
    "version",
    "workspace",
  ]),
  patterns: Object.freeze({
    credentialKeySuffixI:
      "(?:^|[_.-])(?:api[_-]?key|access[_-]?key|client[_-]?key|secret[_-]?key|auth[_-]?key|key|token|secret|password|passwd|pass|passphrase|credential|auth|authorization|bearer|cookie|private[_-]?key|sig|signature|jwt)s?",
    publicKeySuffixI: "(?:^|[_.-])public[_-]?keys?",
    secretValuePrefix:
      "(?:nvapi-|nvcf-|ghp_|github_pat_|sk-|xox[bpas]-|xapp-|AKIA|ASIA|hf_|glpat_|gsk_|pypi-|tvly-|lsv2_|eyJ[A-Za-z0-9_-]+\\.|Bearer\\s+[A-Za-z0-9_.+/=-]{8,})",
    openshellResolveTokenLower: "openshell:resolve:env:",
    templateSyntaxSearchI: "\\$\\{|\\$[A-Za-z_]|openshell:resolve:env:",
    openshellHeaderPlaceholderFullI:
      "(Bearer\\s+)?openshell:resolve:env:(?:(?:v\\d{1,20}|s[a-f0-9]{64})_)?([A-Za-z_][A-Za-z0-9_]{0,127})",
    envTemplateHeaderPlaceholderFullI: "(Bearer\\s+)?\\$\\{([A-Za-z_][A-Za-z0-9_]{0,127})\\}",
    safeLiteralHeaderValueFull: "[A-Za-z0-9._/+;, -]{1,64}",
    opaqueHeaderTokenFull: "[A-Za-z0-9_.+/=-]{20,}",
    safeStdioEnvValueFull: "[A-Za-z0-9._/:-]{1,32}",
    opaqueShortTokenFull: "[A-Za-z0-9_.-]{16,}",
    safeQueryValueFull: "[A-Za-z0-9._-]{1,32}",
    safeStdioArgPathFull: "/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+",
    safeStdioArgFlagFull: "--?[A-Za-z][A-Za-z0-9_-]{0,31}",
    safeStdioCommandNameFull: "[A-Za-z][A-Za-z0-9._-]{0,63}",
    safeStdioArgLiteralFullI:
      "(?:true|false|yes|no|on|off|stdio|http|sse|json|text|readonly|read-only|debug|info|warn|error|serve|run|start|mcp|server|[0-9]{1,5})",
  }),
});

const ALLOWED_MCP_CREDENTIAL_HEADER_NAMES: ReadonlySet<string> = new Set(
  MCP_EXPORT_CLASSIFIER_SPEC.credentialHeaderNames,
);

export function isAllowedMcpCredentialHeaderName(
  headerName: string,
  authStyle: "bearer" | "header" = "header",
): boolean {
  const lower = headerName.toLowerCase();
  if (!ALLOWED_MCP_CREDENTIAL_HEADER_NAMES.has(lower)) return false;
  return authStyle === "bearer"
    ? lower === MCP_EXPORT_CLASSIFIER_SPEC.bearerCredentialHeaderName
    : true;
}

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
  if (providerName.length > MCP_PROVIDER_MAX_LEN) return false;
  const prefix = mcpBridgeProviderPrefix(sandboxName);
  if (providerName.startsWith(prefix)) {
    const rest = providerName.slice(prefix.length);
    return rest.length > 0 && !rest.includes("--") && MCP_PROVIDER_SUFFIX_RE.test(rest);
  }
  if (prefix.length <= MCP_PROVIDER_HASH_PREFIX_MAX_LEN) return false;
  const truncatedPrefix = `${prefix.slice(0, MCP_PROVIDER_HASH_PREFIX_MAX_LEN).replace(/-+$/gu, "")}-`;
  if (!providerName.startsWith(truncatedPrefix)) return false;
  return MCP_PROVIDER_HASH_HEX_RE.test(providerName.slice(truncatedPrefix.length));
}

const SAFE_MCP_LITERAL_HEADER_NAMES: ReadonlySet<string> = new Set(
  MCP_EXPORT_CLASSIFIER_SPEC.safeLiteralHeaderNames,
);
const SAFE_MCP_LITERAL_HEADER_VAL_RE = new RegExp(
  `^(?:${MCP_EXPORT_CLASSIFIER_SPEC.patterns.safeLiteralHeaderValueFull})$`,
  "u",
);
const OPAQUE_TOKEN_VAL_RE = new RegExp(
  `^(?:${MCP_EXPORT_CLASSIFIER_SPEC.patterns.opaqueHeaderTokenFull})$`,
  "u",
);
const MCP_TEMPLATE_OR_PLACEHOLDER_RE = new RegExp(
  MCP_EXPORT_CLASSIFIER_SPEC.patterns.templateSyntaxSearchI,
  "iu",
);
const MCP_SECRET_VALUE_PREFIX_RE = new RegExp(
  MCP_EXPORT_CLASSIFIER_SPEC.patterns.secretValuePrefix,
  "u",
);
const MCP_CREDENTIAL_KEY_RE = new RegExp(
  `${MCP_EXPORT_CLASSIFIER_SPEC.patterns.credentialKeySuffixI}$`,
  "iu",
);
const MCP_PUBLIC_KEY_RE = new RegExp(
  `${MCP_EXPORT_CLASSIFIER_SPEC.patterns.publicKeySuffixI}$`,
  "iu",
);

export function isSensitiveMcpFieldKey(key: string): boolean {
  if (/[\r\n]/u.test(key)) return false;
  return !MCP_PUBLIC_KEY_RE.test(key) && MCP_CREDENTIAL_KEY_RE.test(key);
}

export function isSensitiveMcpFieldValue(value: string): boolean {
  return (
    MCP_SECRET_VALUE_PREFIX_RE.test(value) ||
    value.toLowerCase().includes(MCP_EXPORT_CLASSIFIER_SPEC.patterns.openshellResolveTokenLower)
  );
}

export function hasMcpHeaderTemplateSyntax(value: string): boolean {
  return MCP_TEMPLATE_OR_PLACEHOLDER_RE.test(value);
}

export function isProvenSafeMcpLiteralHeader(key: string, value: string): boolean {
  if (!SAFE_MCP_LITERAL_HEADER_NAMES.has(key.toLowerCase())) return false;
  if (isSensitiveMcpFieldValue(value) || hasMcpHeaderTemplateSyntax(value)) return false;
  return SAFE_MCP_LITERAL_HEADER_VAL_RE.test(value) && !OPAQUE_TOKEN_VAL_RE.test(value);
}

const SAFE_MCP_STDIO_ENV_NAMES: ReadonlySet<string> = new Set(
  MCP_EXPORT_CLASSIFIER_SPEC.safeStdioEnvNames,
);
const SAFE_MCP_STDIO_ENV_VAL_RE = new RegExp(
  `^(?:${MCP_EXPORT_CLASSIFIER_SPEC.patterns.safeStdioEnvValueFull})$`,
  "u",
);
const OPAQUE_STDIO_ENV_VAL_RE = new RegExp(
  `^(?:${MCP_EXPORT_CLASSIFIER_SPEC.patterns.opaqueShortTokenFull})$`,
  "u",
);

export function isProvenSafeMcpStdioEnv(key: string, value: string): boolean {
  if (!SAFE_MCP_STDIO_ENV_NAMES.has(key)) return false;
  if (isSensitiveMcpFieldValue(value) || hasMcpHeaderTemplateSyntax(value)) return false;
  return SAFE_MCP_STDIO_ENV_VAL_RE.test(value) && !OPAQUE_STDIO_ENV_VAL_RE.test(value);
}

const SAFE_MCP_STDIO_ARG_PATH_RE = new RegExp(
  `^(?:${MCP_EXPORT_CLASSIFIER_SPEC.patterns.safeStdioArgPathFull})$`,
  "u",
);
const SAFE_MCP_STDIO_ARG_FLAG_RE = new RegExp(
  `^(?:${MCP_EXPORT_CLASSIFIER_SPEC.patterns.safeStdioArgFlagFull})$`,
  "u",
);
const SAFE_MCP_STDIO_CMD_NAME_RE = new RegExp(
  `^(?:${MCP_EXPORT_CLASSIFIER_SPEC.patterns.safeStdioCommandNameFull})$`,
  "u",
);
const SAFE_MCP_STDIO_ARG_LITERAL_RE = new RegExp(
  `^(?:${MCP_EXPORT_CLASSIFIER_SPEC.patterns.safeStdioArgLiteralFullI})$`,
  "iu",
);

function isProvenSafeStdioPathArg(value: string): boolean {
  if (value.length > 256 || !SAFE_MCP_STDIO_ARG_PATH_RE.test(value)) return false;
  const segments = value.slice(1).split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) return false;
  const base = segments.at(-1) ?? "";
  return !isSensitiveMcpFieldKey(base);
}

export function isProvenSafeMcpStdioCommand(command: string): boolean {
  if (command.length === 0 || command.length > 256) return false;
  if (isSensitiveMcpFieldValue(command) || hasMcpHeaderTemplateSyntax(command)) return false;
  if (isProvenSafeStdioPathArg(command)) return true;
  return SAFE_MCP_STDIO_CMD_NAME_RE.test(command) && !isSensitiveMcpFieldKey(command);
}

export function isProvenSafeMcpStdioArg(arg: string): boolean {
  if (arg.length === 0 || arg.length > 256) return false;
  if (isSensitiveMcpFieldValue(arg) || hasMcpHeaderTemplateSyntax(arg)) return false;
  if (isProvenSafeStdioPathArg(arg)) return true;
  if (SAFE_MCP_STDIO_ARG_FLAG_RE.test(arg)) {
    return !isSensitiveMcpFieldKey(arg.replace(/^-+/u, ""));
  }
  const eqIndex = arg.indexOf("=");
  if (eqIndex > 0) {
    const flag = arg.slice(0, eqIndex);
    const val = arg.slice(eqIndex + 1);
    return (
      SAFE_MCP_STDIO_ARG_FLAG_RE.test(flag) &&
      !isSensitiveMcpFieldKey(flag.replace(/^-+/u, "")) &&
      (isProvenSafeStdioPathArg(val) || SAFE_MCP_STDIO_ARG_LITERAL_RE.test(val))
    );
  }
  return SAFE_MCP_STDIO_ARG_LITERAL_RE.test(arg);
}

const SAFE_MCP_QUERY_KEYS: ReadonlySet<string> = new Set(MCP_EXPORT_CLASSIFIER_SPEC.safeQueryKeys);
const SAFE_MCP_QUERY_STRICT_VAL_RE = new RegExp(
  `^(?:${MCP_EXPORT_CLASSIFIER_SPEC.patterns.safeQueryValueFull})$`,
  "u",
);

export function isProvenSafeMcpQueryEntry(key: string, value: string): boolean {
  if (!SAFE_MCP_QUERY_KEYS.has(key.toLowerCase())) return false;
  if (isSensitiveMcpFieldValue(value) || hasMcpHeaderTemplateSyntax(value)) return false;
  return SAFE_MCP_QUERY_STRICT_VAL_RE.test(value) && !OPAQUE_STDIO_ENV_VAL_RE.test(value);
}

export function hasCredentialBearingMcpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password || parsed.hash) return true;
    return [...parsed.searchParams.entries()].some(
      ([key, value]) => !isProvenSafeMcpQueryEntry(key, value),
    );
  } catch {
    return false;
  }
}

export function apiIntegrationEndpointUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const beforeQuery = rawUrl.split(/[?#]/u)[0] ?? rawUrl;
  const path = parsed.pathname === "/" && !beforeQuery.endsWith("/") ? "" : parsed.pathname;
  return `${parsed.protocol}//${parsed.host}${path}`;
}

export type DerivedMcpResourceIdentity = Readonly<{
  server: string;
  policyName: string;
  providerName?: string;
}>;

export type DerivedMcpResourceCollision = Readonly<{
  entry: DerivedMcpResourceIdentity;
  conflict: DerivedMcpResourceIdentity;
}>;

/** Find distinct MCP server definitions that collide after OpenShell resource-name normalization. */
export function findDerivedMcpResourceCollision(
  entries: readonly DerivedMcpResourceIdentity[],
): DerivedMcpResourceCollision | null {
  for (const [index, entry] of entries.entries()) {
    const conflict = entries
      .slice(0, index)
      .find(
        (candidate) =>
          candidate.server !== entry.server &&
          (candidate.policyName === entry.policyName ||
            (candidate.providerName !== undefined &&
              entry.providerName !== undefined &&
              candidate.providerName === entry.providerName)),
      );
    if (conflict) return { entry, conflict };
  }
  return null;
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
