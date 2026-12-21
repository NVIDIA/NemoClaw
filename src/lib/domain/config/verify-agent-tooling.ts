// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import {
  isCredentialEnvironmentReferenceName,
  isValidNemoClawBoundedText,
  isValidNemoClawInferenceEndpoint,
} from "../../config/model";
import type {
  CanonicalExportPolicy,
  ExportFinding,
  ExportSourceFailureCategory,
  ObservedExportRegistry,
  QualifiedExportSnapshot,
} from "./export-evidence";
import { exportWebSearchBinding } from "./export-evidence";
import { isOpenShellProviderRule } from "./export-document";
import {
  HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
  HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV,
  apiIntegrationEndpointUrl,
  deriveHermesToolGatewayProviderName,
  deriveMcpBridgePolicyKey,
  deriveMcpBridgeProviderName,
  hasCredentialBearingMcpUrl,
  hasMcpHeaderTemplateSyntax,
  isAllowedMcpCredentialHeaderName,
  isHermesToolGatewayPreset,
  isMcpBridgeProviderCandidate,
  isProvenSafeMcpLiteralHeader,
  isProvenSafeMcpStdioEnv,
  isValidMcpServerName,
  type HermesToolGatewayPreset,
} from "../mcp-credential-target";
import {
  MCP_BRIDGE_PROVIDER_PROFILE_ID,
  mcpIntegrationSlug,
  type ObservedExportAgentTooling,
  type ObservedExportMcpProvider,
  type ObservedMcpServer,
  type ObservedRemoteMcpServer,
  type ObservedStdioMcpServer,
  type VerifiedExportAgentTooling,
  type VerifiedRemoteMcpServer,
  type VerifiedStdioMcpServer,
} from "./export-tooling-evidence";

function finding(
  field: string,
  category: ExportSourceFailureCategory,
  diagnostic: string,
): ExportFinding {
  return { field, category, diagnostic };
}

export function normalizedHermesToolGateways(entry: ObservedExportRegistry): {
  readonly gateways: readonly HermesToolGatewayPreset[];
  readonly findings: ExportFinding[];
} {
  const raw = entry.hermesToolGateways;
  if (!raw || raw.length === 0) return { gateways: [], findings: [] };
  if (entry.agent !== "hermes") {
    return {
      gateways: [],
      findings: [
        finding(
          "source.registry",
          "unsupported",
          "V1 export does not support stale agent-specific registry state.",
        ),
      ],
    };
  }
  if (!raw.every(isHermesToolGatewayPreset)) {
    return {
      gateways: [],
      findings: [
        finding(
          "spec.sandboxes[].agent.tools",
          "unsupported",
          "V1 export does not support enabled Hermes tool gateways.",
        ),
      ],
    };
  }
  return { gateways: [...new Set(raw)].sort(), findings: [] };
}

const HTTP_REST_METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);

interface ApiAllowRule {
  readonly allow: {
    readonly method: string;
    readonly path: string;
  };
}

interface PolicyMcpBridgeSummary {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly providerName?: string;
  readonly singleEndpoint: boolean;
  readonly representable: boolean;
  readonly apiRules?: readonly ApiAllowRule[];
}

const ALLOWED_BRIDGE_PROTOCOLS = new Set(["mcp", "rest", undefined]);

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeRulePath(rawPath: unknown, fallbackPath: string): string | null {
  if (rawPath === undefined) return fallbackPath;
  return typeof rawPath === "string" && rawPath.startsWith("/") ? rawPath : null;
}

function parseHttpAllowRule(rawRule: unknown, fallbackPath: string): ApiAllowRule | null {
  const allow = asObjectRecord(asObjectRecord(rawRule)?.allow);
  const method = typeof allow?.method === "string" ? allow.method.toUpperCase() : "";
  const path = allow ? normalizeRulePath(allow.path, fallbackPath) : null;
  if (!HTTP_REST_METHODS.has(method) || !path) return null;
  return { allow: { method, path } };
}

function parseExplicitRuleArray(
  rawRules: readonly unknown[],
  fallbackPath: string,
): readonly ApiAllowRule[] | null {
  if (rawRules.length === 0) return null;
  const parsed: ApiAllowRule[] = [];
  for (const rawRule of rawRules) {
    const rule = parseHttpAllowRule(rawRule, fallbackPath);
    if (!rule) return null;
    parsed.push(rule);
  }
  return parsed;
}

const REPRESENTABLE_BRIDGE_RULE_KEYS = new Set(["name", "endpoints", "binaries"]);
const REPRESENTABLE_BRIDGE_ENDPOINT_KEYS = new Set([
  "host",
  "port",
  "path",
  "protocol",
  "credential_binding",
  "provider_credentialed",
  "tls",
  "rules",
]);

function isRepresentableCredentialBinding(raw: unknown): boolean {
  if (raw === undefined) return true;
  const record = asObjectRecord(raw);
  return Boolean(record && Object.keys(record).every((key) => key === "provider"));
}

function isRepresentableBridgeEndpointSurface(endpoint: Record<string, unknown>): boolean {
  if (!Object.keys(endpoint).every((key) => REPRESENTABLE_BRIDGE_ENDPOINT_KEYS.has(key))) {
    return false;
  }
  if (endpoint.protocol !== undefined && endpoint.protocol !== "rest") return false;
  if (endpoint.tls !== undefined && endpoint.tls !== "terminate") return false;
  return isRepresentableCredentialBinding(endpoint.credential_binding);
}

function isUnrestrictedBinaryAllowlist(raw: unknown): boolean {
  if (!Array.isArray(raw) || raw.length === 0) return false;
  return raw.some((item) => {
    const record = asObjectRecord(item);
    return Boolean(record && Object.keys(record).length === 1 && record.path === "/**");
  });
}

function isRepresentableBridgeRuleContainer(rule: Record<string, unknown>): boolean {
  if (!Object.keys(rule).every((key) => REPRESENTABLE_BRIDGE_RULE_KEYS.has(key))) return false;
  return isUnrestrictedBinaryAllowlist(rule.binaries);
}

function parseRepresentableEndpointRules(
  endpoint: Record<string, unknown>,
  fallbackPath: string,
): { readonly representable: boolean; readonly apiRules?: readonly ApiAllowRule[] } {
  const hasDeny = Array.isArray(endpoint.deny_rules) && endpoint.deny_rules.length > 0;
  if (
    hasDeny ||
    endpoint.mcp !== undefined ||
    endpoint.protocol === "mcp" ||
    endpoint.allowed_ips !== undefined
  ) {
    return { representable: false };
  }
  if (!Array.isArray(endpoint.rules)) {
    const defaultRules =
      fallbackPath === "/"
        ? undefined
        : ["GET", "POST", "DELETE"].map((method) => ({ allow: { method, path: fallbackPath } }));
    return { representable: true, ...(defaultRules ? { apiRules: defaultRules } : {}) };
  }
  const parsed = parseExplicitRuleArray(endpoint.rules, fallbackPath);
  return parsed ? { representable: true, apiRules: parsed } : { representable: false };
}

function extractBindingProvider(endpoint: Record<string, unknown>): string | undefined {
  const provider = asObjectRecord(endpoint.credential_binding)?.provider;
  return typeof provider === "string" ? provider : undefined;
}

function parsePolicyEndpointSummary(
  endpoint: Record<string, unknown>,
): PolicyMcpBridgeSummary | null {
  if (!ALLOWED_BRIDGE_PROTOCOLS.has(endpoint.protocol as string | undefined)) return null;
  if (typeof endpoint.host !== "string") return null;
  const port = typeof endpoint.port === "number" ? endpoint.port : 443;
  const path = typeof endpoint.path === "string" ? endpoint.path : "/";
  const providerName = extractBindingProvider(endpoint);
  const rulesSummary = parseRepresentableEndpointRules(endpoint, path);
  return {
    host: endpoint.host.toLowerCase(),
    port,
    path,
    ...(providerName ? { providerName } : {}),
    singleEndpoint: true,
    representable: isRepresentableBridgeEndpointSurface(endpoint) && rulesSummary.representable,
    ...(rulesSummary.apiRules ? { apiRules: rulesSummary.apiRules } : {}),
  };
}

function invalidPolicyBridgeSummary(providerName?: string): PolicyMcpBridgeSummary {
  return {
    host: "",
    port: 0,
    path: "/",
    ...(providerName ? { providerName } : {}),
    singleEndpoint: false,
    representable: false,
  };
}

function summarizeMultiEndpointBridge(endpoints: readonly unknown[]): PolicyMcpBridgeSummary {
  const first = asObjectRecord(endpoints[0]);
  const parsedFirst = first ? parsePolicyEndpointSummary(first) : null;
  if (parsedFirst) return { ...parsedFirst, singleEndpoint: false };
  return invalidPolicyBridgeSummary(first ? extractBindingProvider(first) : undefined);
}

function summarizePolicyMcpBridge(rule: Record<string, unknown> | null): PolicyMcpBridgeSummary {
  const endpoints = rule?.endpoints;
  if (!rule || !Array.isArray(endpoints)) return invalidPolicyBridgeSummary();
  if (endpoints.length !== 1) return summarizeMultiEndpointBridge(endpoints);
  const single = asObjectRecord(endpoints[0]);
  const parsed = single ? parsePolicyEndpointSummary(single) : null;
  if (!parsed) return invalidPolicyBridgeSummary();
  return isRepresentableBridgeRuleContainer(rule) ? parsed : { ...parsed, representable: false };
}

function readPolicyMcpBridges(
  policy: CanonicalExportPolicy | undefined,
): ReadonlyMap<string, PolicyMcpBridgeSummary> {
  const result = new Map<string, PolicyMcpBridgeSummary>();
  const networks = (policy as { network_policies?: Record<string, unknown> } | undefined)
    ?.network_policies;
  for (const [key, rule] of Object.entries(networks ?? {})) {
    if (!key.startsWith("mcp_bridge_")) continue;
    result.set(key, summarizePolicyMcpBridge(asObjectRecord(rule)));
  }
  return result;
}

function hostMatchesPattern(hostname: string, pattern: string): boolean {
  const normalizedPattern = pattern.toLowerCase();
  if (normalizedPattern === hostname) return true;
  if (!normalizedPattern.startsWith("*.")) return false;
  const suffix = normalizedPattern.slice(1);
  return hostname.endsWith(suffix) && hostname.length > suffix.length;
}

function endpointCoversHostPort(
  endpoint: Record<string, unknown>,
  hostname: string,
  port: number,
): boolean {
  if (typeof endpoint.host !== "string" || !hostMatchesPattern(hostname, endpoint.host)) {
    return false;
  }
  if (typeof endpoint.port === "number") return endpoint.port === port;
  return Array.isArray(endpoint.ports) && endpoint.ports.includes(port);
}

type PolicyUrlAuthorization =
  | { readonly kind: "unauthorized" }
  | { readonly kind: "unrestricted" }
  | { readonly kind: "restricted"; readonly apiRules: readonly ApiAllowRule[] }
  | { readonly kind: "unrepresentable" };

function filterMatchingRuleEndpoints(
  endpoints: unknown,
  hostname: string,
  port: number,
): Array<Record<string, unknown>> {
  if (!Array.isArray(endpoints)) return [];
  return endpoints
    .map(asObjectRecord)
    .filter(
      (ep): ep is Record<string, unknown> =>
        ep !== null && endpointCoversHostPort(ep, hostname, port),
    );
}

function collectMatchingPolicyEndpoints(
  policy: CanonicalExportPolicy | undefined,
  hostname: string,
  port: number,
): Array<Record<string, unknown>> {
  const networks = (
    policy as { network_policies?: Record<string, { endpoints?: unknown }> } | undefined
  )?.network_policies;
  const matched: Array<Record<string, unknown>> = [];
  for (const [name, rule] of Object.entries(networks ?? {})) {
    if (isOpenShellProviderRule(name) || name.startsWith("mcp_bridge_")) continue;
    matched.push(...filterMatchingRuleEndpoints(rule.endpoints, hostname, port));
  }
  return matched;
}

function mergeUniqueApiRules(groups: ReadonlyArray<readonly ApiAllowRule[]>): ApiAllowRule[] {
  const seen = new Set<string>();
  const merged: ApiAllowRule[] = [];
  for (const group of groups) {
    for (const rule of group) {
      const key = `${rule.allow.method}:${rule.allow.path}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(rule);
      }
    }
  }
  return merged;
}

function defaultUrlPort(parsedUrl: URL): number {
  if (parsedUrl.port) return Number.parseInt(parsedUrl.port, 10);
  return parsedUrl.protocol === "https:" ? 443 : 80;
}

function inspectPolicyUrlAuthorization(
  policy: CanonicalExportPolicy | undefined,
  parsedUrl: URL,
): PolicyUrlAuthorization {
  const endpoints = collectMatchingPolicyEndpoints(
    policy,
    parsedUrl.hostname.toLowerCase(),
    defaultUrlPort(parsedUrl),
  );
  if (endpoints.length === 0) return { kind: "unauthorized" };
  const summaries = endpoints
    .map((ep) => parseRepresentableEndpointRules(ep, "/"))
    .filter((summary) => summary.representable);
  if (summaries.length === 0) return { kind: "unrepresentable" };
  if (summaries.some((summary) => summary.apiRules === undefined)) return { kind: "unrestricted" };
  const merged = mergeUniqueApiRules(summaries.map((summary) => summary.apiRules!));
  return merged.length > 0 ? { kind: "restricted", apiRules: merged } : { kind: "unrepresentable" };
}

const STREAMABLE_HTTP_ALIASES = new Set([
  "",
  "http",
  "streamable-http",
  "streamable_http",
  "streamablehttp",
]);

function normalizeRemoteTransport(raw: string): "streamable-http" | "sse" | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "sse") return "sse";
  return STREAMABLE_HTTP_ALIASES.has(lower) ? "streamable-http" : null;
}

function matchesMcpBridgeUrl(url: URL, bridge: PolicyMcpBridgeSummary): boolean {
  const port = Number.parseInt(url.port || (url.protocol === "https:" ? "443" : "80"), 10);
  const path = url.pathname || "/";
  return url.hostname.toLowerCase() === bridge.host && port === bridge.port && path === bridge.path;
}

function verifyManagedMcpProvider(
  snapshot: QualifiedExportSnapshot,
  providerName: string,
  expectedEnv: string,
  providersByName: ReadonlyMap<string, ObservedExportMcpProvider>,
): ExportFinding | null {
  if (!snapshot.sandbox.providerNames.includes(providerName)) {
    return finding(
      "spec.sandboxes[].agent.mcp.servers",
      "drifted",
      "Managed MCP server credential provider is not attached to the live sandbox.",
    );
  }
  const live = providersByName.get(providerName);
  if (!live) {
    return finding(
      "spec.sandboxes[].agent.mcp.servers",
      "missing-provenance",
      "Live OpenShell MCP provider metadata is required.",
    );
  }
  const valid =
    isValidNemoClawBoundedText(live.id) &&
    /^[1-9][0-9]*$/u.test(live.resourceVersion) &&
    isDeepStrictEqual(
      [live.gatewayName, live.workspace, live.type, live.credentialKeys, live.configKeys],
      [
        snapshot.gateway.name,
        snapshot.sandbox.workspace,
        MCP_BRIDGE_PROVIDER_PROFILE_ID,
        [expectedEnv],
        [],
      ],
    );
  return valid
    ? null
    : finding(
        "spec.sandboxes[].agent.mcp.servers",
        "drifted",
        "Live OpenShell MCP provider metadata does not match the agent MCP binding.",
      );
}

function allocateSandboxEnv(
  preferredEnv: string,
  serverName: string,
  claimedSandboxEnvs: Set<string>,
): string {
  if (!claimedSandboxEnvs.has(preferredEnv)) {
    claimedSandboxEnvs.add(preferredEnv);
    return preferredEnv;
  }
  const slug = serverName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 32);
  let candidate = `MCP_${slug || "SERVER"}_KEY`;
  let suffix = 2;
  while (claimedSandboxEnvs.has(candidate)) {
    candidate = `MCP_${slug || "SERVER"}_${String(suffix)}_KEY`;
    suffix += 1;
  }
  claimedSandboxEnvs.add(candidate);
  return candidate;
}

interface RemoteMcpContext {
  readonly snapshot: QualifiedExportSnapshot;
  readonly policy: CanonicalExportPolicy | undefined;
  readonly bridges: ReadonlyMap<string, PolicyMcpBridgeSummary>;
  readonly providersByName: ReadonlyMap<string, ObservedExportMcpProvider>;
  readonly takenIntegrationNames: Set<string>;
  readonly claimedSandboxEnvs: Set<string>;
  readonly matchedProviders: Set<string>;
  readonly matchedBridges: Set<string>;
}

type ServerVerificationOutcome =
  | { readonly kind: "verified"; readonly server: VerifiedRemoteMcpServer | VerifiedStdioMcpServer }
  | {
      readonly kind: "omitted";
      readonly omitted: VerifiedExportAgentTooling["mcp"]["omittedServers"][number];
    }
  | { readonly kind: "rejected"; readonly finding: ExportFinding };

function isSafeHttpsIntegrationUrl(rawUrl: string): boolean {
  if (!rawUrl.toLowerCase().startsWith("https://")) return false;
  try {
    return isValidNemoClawInferenceEndpoint(apiIntegrationEndpointUrl(rawUrl));
  } catch {
    return false;
  }
}

function checkCredentialHeaderPrecondition(
  server: ObservedRemoteMcpServer,
  managed: boolean,
): { readonly error?: ExportFinding; readonly omitReason?: string } | null {
  const headerName = server.headerName ?? "Authorization";
  const authStyle = server.authStyle ?? "bearer";
  if (isAllowedMcpCredentialHeaderName(headerName, authStyle)) return null;
  return managed
    ? {
        error: finding(
          "spec.sandboxes[].agent.mcp.servers",
          "unsupported",
          "Managed MCP server credential header name is not supported by v1 API integrations.",
        ),
      }
    : {
        omitReason:
          "credential header name is not supported by v1 API integrations; use Authorization or an allowed API-key header",
      };
}

function checkCredentialPreconditions(
  server: ObservedRemoteMcpServer,
  credentialEnv: string,
): { readonly error?: ExportFinding; readonly omitReason?: string } | null {
  const managed = server.credentialOrigin === "openshell-placeholder";
  const headerErr = checkCredentialHeaderPrecondition(server, managed);
  if (headerErr) return headerErr;
  if (!isCredentialEnvironmentReferenceName(credentialEnv)) {
    return managed
      ? {
          error: finding(
            "spec.sandboxes[].agent.mcp.servers",
            "unsupported",
            "The MCP credential environment identifier is invalid or reserved for internal use.",
          ),
        }
      : {
          omitReason:
            "credential environment reference must be an uppercase variable name without reserved prefixes; configure an api integration manually",
        };
  }
  if (isSafeHttpsIntegrationUrl(server.url)) return null;
  return managed
    ? {
        error: finding(
          "spec.sandboxes[].agent.mcp.servers",
          "unsupported",
          "V1alpha1 requires a safe HTTPS endpoint when an MCP server declares a credential.",
        ),
      }
    : {
        omitReason:
          "credential-authenticated MCP servers in v1 require an HTTPS endpoint with an api integration",
      };
}

function buildCredentialBinding(
  server: ObservedRemoteMcpServer,
  context: RemoteMcpContext,
  bridge: PolicyMcpBridgeSummary | undefined,
): {
  readonly credential?: VerifiedRemoteMcpServer["credential"];
  readonly error?: ExportFinding;
  readonly omitReason?: string;
} {
  if (!server.credentialEnv) return {};
  const precondition = checkCredentialPreconditions(server, server.credentialEnv);
  if (precondition) return precondition;
  if (server.credentialOrigin === "openshell-placeholder") {
    const providerName =
      bridge?.providerName ??
      deriveMcpBridgeProviderName(context.snapshot.sandboxName, server.name);
    const providerError = verifyManagedMcpProvider(
      context.snapshot,
      providerName,
      server.credentialEnv,
      context.providersByName,
    );
    if (providerError) return { error: providerError };
    context.matchedProviders.add(providerName);
  }
  const integrationName = mcpIntegrationSlug(server.name, context.takenIntegrationNames);
  context.takenIntegrationNames.add(integrationName);
  const sandboxEnv = allocateSandboxEnv(
    server.credentialEnv,
    server.name,
    context.claimedSandboxEnvs,
  );
  return {
    credential: {
      env: server.credentialEnv,
      integrationName,
      sandboxEnv,
      authStyle: server.authStyle ?? "bearer",
      headerName: server.headerName ?? "Authorization",
    },
  };
}

function omittedRemoteOutcome(
  server: ObservedRemoteMcpServer,
  transport: string,
  reason: string,
): ServerVerificationOutcome {
  return {
    kind: "omitted",
    omitted: {
      name: server.name,
      sourceField: server.sourceField,
      transport,
      endpoint: server.url,
      reason,
    },
  };
}

function parseRemoteServerUrl(
  server: ObservedRemoteMcpServer,
  bridge: PolicyMcpBridgeSummary | undefined,
): { readonly parsedUrl?: URL; readonly error?: ExportFinding } {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(server.url);
  } catch {
    return {
      error: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "unsupported",
        "MCP server URL is invalid.",
      ),
    };
  }
  if (bridge && bridge.singleEndpoint && !matchesMcpBridgeUrl(parsedUrl, bridge)) {
    return {
      error: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "drifted",
        "Agent MCP URL and live OpenShell MCP policy endpoint differ.",
      ),
    };
  }
  return { parsedUrl };
}

function composeRemoteHeaders(
  server: ObservedRemoteMcpServer,
  credential: VerifiedRemoteMcpServer["credential"],
): Record<string, string> {
  const customHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(server.safeCustomHeaders)) {
    if (isProvenSafeMcpLiteralHeader(key, value)) customHeaders[key] = value;
  }
  if (!credential) return customHeaders;
  customHeaders[credential.headerName] =
    credential.authStyle === "bearer"
      ? `Bearer \${${credential.sandboxEnv}}`
      : `\${${credential.sandboxEnv}}`;
  return customHeaders;
}

function admitRemoteMcpTransport(
  server: ObservedRemoteMcpServer,
  bridge: PolicyMcpBridgeSummary | undefined,
): {
  readonly transport?: "streamable-http" | "sse";
  readonly outcome?: ServerVerificationOutcome;
} {
  if (!server.enabled) {
    return {
      outcome: omittedRemoteOutcome(
        server,
        server.transport || "streamable-http",
        "disabled in the V0 agent configuration.",
      ),
    };
  }
  const { parsedUrl, error } = parseRemoteServerUrl(server, bridge);
  if (error || !parsedUrl) return { outcome: { kind: "rejected", finding: error! } };
  const transport = normalizeRemoteTransport(server.transport);
  const httpScheme = parsedUrl.protocol === "https:" || parsedUrl.protocol === "http:";
  if (!transport || !httpScheme) {
    return {
      outcome: omittedRemoteOutcome(
        server,
        server.transport || parsedUrl.protocol.replace(/:$/u, ""),
        "transport is not supported by Fabric's MCP schema (supported: stdio, sse, streamable-http).",
      ),
    };
  }
  return { transport };
}

function buildVerifiedRemoteServer(
  server: ObservedRemoteMcpServer,
  transport: "streamable-http" | "sse",
  credential: VerifiedRemoteMcpServer["credential"],
  migratedBridgePolicyKey: string | undefined,
): VerifiedRemoteMcpServer {
  return {
    kind: "remote",
    name: server.name,
    sourceField: server.sourceField,
    transport,
    url: server.url,
    ...(credential ? { credential } : {}),
    ...(migratedBridgePolicyKey ? { migratedBridgePolicyKey } : {}),
    customHeaders: composeRemoteHeaders(server, credential),
    networkGranted: true,
    omittedHeadersCount: server.literalSecretHeaderCount,
    oauthOmitted: server.oauthConfigured,
  };
}

function canEmitApiRulesOrigin(parsedUrl: URL): boolean {
  return parsedUrl.protocol === "https:" && parsedUrl.port === "";
}

function authorizeBridgePolicy(
  bridge: PolicyMcpBridgeSummary,
  parsedUrl: URL,
): { readonly error?: ExportFinding; readonly apiRules?: readonly ApiAllowRule[] } {
  if (!bridge.singleEndpoint) {
    return {
      error: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "unsupported",
        "Managed MCP server policy must declare a single representable endpoint for v1 cutover.",
      ),
    };
  }
  if (!bridge.representable) {
    return {
      error: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "unsupported",
        "Managed MCP server policy declares DNS pins, binary restrictions, enforcement mode, or OpenShell MCP controls that v1 API integrations cannot enforce.",
      ),
    };
  }
  if (bridge.apiRules && !canEmitApiRulesOrigin(parsedUrl)) {
    return {
      error: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "unsupported",
        "V1 API integration rules require a standard HTTPS host origin.",
      ),
    };
  }
  return { ...(bridge.apiRules ? { apiRules: bridge.apiRules } : {}) };
}

function authorizeGeneralRemotePolicy(
  server: ObservedRemoteMcpServer,
  transport: "streamable-http" | "sse",
  parsedUrl: URL,
  context: RemoteMcpContext,
): {
  readonly outcome?: ServerVerificationOutcome;
  readonly apiRules?: readonly ApiAllowRule[];
} {
  if (server.credentialOrigin === "openshell-placeholder") {
    return {
      outcome: {
        kind: "rejected",
        finding: finding(
          "spec.sandboxes[].agent.mcp.servers",
          "drifted",
          "Live OpenShell MCP policy rule is missing for the managed MCP server.",
        ),
      },
    };
  }
  const authz = inspectPolicyUrlAuthorization(context.policy, parsedUrl);
  if (authz.kind === "unauthorized") {
    return {
      outcome: omittedRemoteOutcome(
        server,
        transport,
        "host and port are not authorized by the source sandbox's network_policies; add an explicit policy rule or api integration on v1.",
      ),
    };
  }
  if (authz.kind === "unrepresentable") {
    return {
      outcome: server.credentialEnv
        ? {
            kind: "rejected",
            finding: finding(
              "spec.sandboxes[].agent.mcp.servers",
              "unsupported",
              "Source network policy restrictions on this credentialed MCP endpoint cannot be represented in v1.",
            ),
          }
        : omittedRemoteOutcome(
            server,
            transport,
            "source network_policies restrictions on this MCP endpoint require manual policy review on v1.",
          ),
    };
  }
  if (authz.kind === "restricted" && server.credentialEnv && !canEmitApiRulesOrigin(parsedUrl)) {
    return {
      outcome: omittedRemoteOutcome(
        server,
        transport,
        "v1 api integration rules require a standard HTTPS host origin without a custom port.",
      ),
    };
  }
  return authz.kind === "restricted" ? { apiRules: authz.apiRules } : {};
}

function attachCredentialApiRules(
  credential: VerifiedRemoteMcpServer["credential"],
  parsedUrl: URL,
  apiRules: readonly ApiAllowRule[] | undefined,
): VerifiedRemoteMcpServer["credential"] {
  if (!credential || !apiRules || apiRules.length === 0) return credential;
  return {
    ...credential,
    endpointOrigin: parsedUrl.origin,
    rules: apiRules,
  };
}

function resolveRemoteMcpPolicyRules(
  server: ObservedRemoteMcpServer,
  transport: "streamable-http" | "sse",
  parsedUrl: URL,
  context: RemoteMcpContext,
  bridge: PolicyMcpBridgeSummary | undefined,
): {
  readonly outcome?: ServerVerificationOutcome;
  readonly apiRules?: readonly ApiAllowRule[];
} {
  if (!bridge) return authorizeGeneralRemotePolicy(server, transport, parsedUrl, context);
  const bridgeAuthz = authorizeBridgePolicy(bridge, parsedUrl);
  if (bridgeAuthz.error) {
    return { outcome: { kind: "rejected", finding: bridgeAuthz.error } };
  }
  return { ...(bridgeAuthz.apiRules ? { apiRules: bridgeAuthz.apiRules } : {}) };
}

function finalizeRemoteCredential(
  server: ObservedRemoteMcpServer,
  transport: "streamable-http" | "sse",
  parsedUrl: URL,
  apiRules: readonly ApiAllowRule[] | undefined,
  context: RemoteMcpContext,
  bridge: PolicyMcpBridgeSummary | undefined,
): {
  readonly outcome?: ServerVerificationOutcome;
  readonly credential?: VerifiedRemoteMcpServer["credential"];
} {
  const binding = buildCredentialBinding(server, context, bridge);
  if (binding.error) return { outcome: { kind: "rejected", finding: binding.error } };
  if (binding.omitReason) {
    return { outcome: omittedRemoteOutcome(server, transport, binding.omitReason) };
  }
  if (bridge && !binding.credential) {
    return {
      outcome: {
        kind: "rejected",
        finding: finding(
          "spec.sandboxes[].agent.mcp.servers",
          "drifted",
          "OpenShell MCP bridge policy exists without a matching MCP credential binding.",
        ),
      },
    };
  }
  return { credential: attachCredentialApiRules(binding.credential, parsedUrl, apiRules) };
}

function hasUnapprovedLiteralHeaders(server: ObservedRemoteMcpServer): boolean {
  if (server.literalSecretHeaderCount > 0) return true;
  return Object.entries(server.safeCustomHeaders).some(
    ([key, value]) => !isProvenSafeMcpLiteralHeader(key, value),
  );
}

function rejectOrOmitRemoteHeaderIssue(
  server: ObservedRemoteMcpServer,
  bridge: PolicyMcpBridgeSummary | undefined,
  managedMessage: string,
  omittedMessage: string,
): ServerVerificationOutcome {
  if (bridge || server.credentialOrigin === "openshell-placeholder") {
    return {
      kind: "rejected",
      finding: finding("spec.sandboxes[].agent.mcp.servers", "unsupported", managedMessage),
    };
  }
  return omittedRemoteOutcome(
    server,
    normalizeRemoteTransport(server.transport) ?? (server.transport || "streamable-http"),
    omittedMessage,
  );
}

function checkRemoteHeaderSafety(
  server: ObservedRemoteMcpServer,
  bridge: PolicyMcpBridgeSummary | undefined,
): ServerVerificationOutcome | null {
  const hasTemplate =
    server.unverifiedTemplateHeader === true ||
    Object.values(server.safeCustomHeaders).some((value) => hasMcpHeaderTemplateSyntax(value));
  if (hasTemplate) {
    return rejectOrOmitRemoteHeaderIssue(
      server,
      bridge,
      "Managed MCP server headers contain multiple or unverified credential or environment templates.",
      "headers contain multiple or unverified environment-variable or credential templates.",
    );
  }
  if (hasUnapprovedLiteralHeaders(server)) {
    return rejectOrOmitRemoteHeaderIssue(
      server,
      bridge,
      "Managed MCP server declares literal or unapproved custom headers that cannot be exported safely.",
      "declares literal or unapproved custom headers; replace literal header values with an api integration and environment-variable placeholder.",
    );
  }
  return null;
}

function lookupMatchedMcpBridge(
  serverName: string,
  context: RemoteMcpContext,
): { readonly bridgeKey?: string; readonly bridge?: PolicyMcpBridgeSummary } {
  if (!isValidMcpServerName(serverName)) return {};
  const bridgeKey = deriveMcpBridgePolicyKey(serverName);
  const bridge = context.bridges.get(bridgeKey);
  if (!bridge) return {};
  context.matchedBridges.add(bridgeKey);
  return { bridgeKey, bridge };
}

function verifyRemoteMcpServer(
  server: ObservedRemoteMcpServer,
  context: RemoteMcpContext,
): ServerVerificationOutcome {
  if (server.embeddedCredentials || hasCredentialBearingMcpUrl(server.url)) {
    return {
      kind: "rejected",
      finding: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "unsupported",
        "MCP server URLs with embedded credentials cannot be exported.",
      ),
    };
  }
  const { bridgeKey, bridge } = lookupMatchedMcpBridge(server.name, context);
  const headerError = checkRemoteHeaderSafety(server, bridge);
  if (headerError) return headerError;
  const admission = admitRemoteMcpTransport(server, bridge);
  if (admission.outcome || !admission.transport) return admission.outcome!;
  const parsedUrl = new URL(server.url);
  const policyRules = resolveRemoteMcpPolicyRules(
    server,
    admission.transport,
    parsedUrl,
    context,
    bridge,
  );
  if (policyRules.outcome) return policyRules.outcome;
  const credResult = finalizeRemoteCredential(
    server,
    admission.transport,
    parsedUrl,
    policyRules.apiRules,
    context,
    bridge,
  );
  if (credResult.outcome) return credResult.outcome;
  return {
    kind: "verified",
    server: buildVerifiedRemoteServer(
      server,
      admission.transport,
      credResult.credential,
      credResult.credential ? bridgeKey : undefined,
    ),
  };
}

function filterSafeStdioEnv(rawEnv: Readonly<Record<string, string>>): {
  readonly env: Record<string, string>;
  readonly droppedCount: number;
} {
  const env: Record<string, string> = {};
  let droppedCount = 0;
  for (const [key, value] of Object.entries(rawEnv)) {
    if (isProvenSafeMcpStdioEnv(key, value)) env[key] = value;
    else droppedCount += 1;
  }
  return { env, droppedCount };
}

function verifyStdioMcpServer(server: ObservedStdioMcpServer): ServerVerificationOutcome {
  if (server.embeddedSecretArg) {
    return {
      kind: "rejected",
      finding: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "unsupported",
        "Local stdio MCP server arguments contain credential material.",
      ),
    };
  }
  if (!server.enabled) {
    return {
      kind: "omitted",
      omitted: {
        name: server.name,
        sourceField: server.sourceField,
        transport: "stdio",
        reason: "disabled in the V0 agent configuration.",
      },
    };
  }
  const envCheck = filterSafeStdioEnv(server.safeEnv);
  return {
    kind: "verified",
    server: {
      kind: "stdio",
      name: server.name,
      sourceField: server.sourceField,
      command: server.command,
      args: [...server.args],
      env: envCheck.env,
      omittedEnvCount: server.secretEnvCount + envCheck.droppedCount,
      requiredFiles: [...server.requiredFiles],
      missingFiles: [...server.missingFiles],
    },
  };
}

function hasNonEmptySkills(skills: VerifiedExportAgentTooling["skills"]): boolean {
  return (
    skills.enabledSkills.length > 0 ||
    skills.configuredFolders.length > 0 ||
    skills.unresolvedDirectories.length > 0 ||
    skills.disabledSkills.length > 0 ||
    skills.bundled !== undefined ||
    skills.unsupportedBundledReason !== undefined
  );
}

function hasNonEmptyToolSettings(settings: VerifiedExportAgentTooling["toolSettings"]): boolean {
  return (
    settings.enabledTools !== undefined ||
    settings.blockedTools.length > 0 ||
    settings.openclawCodeMode !== undefined ||
    settings.openclawNotifyOnExit !== undefined ||
    settings.memoryCoreDreaming !== undefined ||
    settings.hermesPluginControls !== undefined ||
    settings.omittedToolSettings.length > 0 ||
    settings.omittedPlugins.length > 0
  );
}

function hasNonEmptyTooling(tooling: VerifiedExportAgentTooling): boolean {
  return (
    hasNonEmptySkills(tooling.skills) ||
    tooling.mcp.servers.length > 0 ||
    tooling.mcp.omittedServers.length > 0 ||
    hasNonEmptyToolSettings(tooling.toolSettings)
  );
}

export interface AgentToolingVerification {
  readonly findings: ExportFinding[];
  readonly verified?: VerifiedExportAgentTooling;
  readonly expectedExtraProviders: readonly string[];
}

function matchesHermesGatewayProviderContract(
  snapshot: QualifiedExportSnapshot,
  live: ObservedExportMcpProvider,
): boolean {
  return (
    isValidNemoClawBoundedText(live.id) &&
    /^[1-9][0-9]*$/u.test(live.resourceVersion) &&
    isDeepStrictEqual(
      [live.gatewayName, live.workspace, live.type, live.credentialKeys, live.configKeys],
      [
        snapshot.gateway.name,
        snapshot.sandbox.workspace,
        HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
        [HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV],
        [],
      ],
    )
  );
}

function verifyHermesGatewayProviderAttachment(
  snapshot: QualifiedExportSnapshot,
  gateways: readonly HermesToolGatewayPreset[],
  providersByName: ReadonlyMap<string, ObservedExportMcpProvider>,
): { readonly providerNames: string[]; readonly findings: ExportFinding[] } {
  const name = deriveHermesToolGatewayProviderName(snapshot.sandboxName);
  const attached = snapshot.sandbox.providerNames.includes(name);
  if (!attached) return { providerNames: [], findings: [] };
  if (gateways.length === 0) {
    return {
      providerNames: [],
      findings: [
        finding(
          "source.sandbox.providers",
          "drifted",
          "Hermes tool-gateway provider is attached without enabled tool gateways.",
        ),
      ],
    };
  }
  const live = providersByName.get(name);
  if (!live) {
    return {
      providerNames: [],
      findings: [
        finding(
          "source.sandbox.providers",
          "missing-provenance",
          "Live Hermes tool-gateway provider metadata is required.",
        ),
      ],
    };
  }
  if (!matchesHermesGatewayProviderContract(snapshot, live)) {
    return {
      providerNames: [],
      findings: [
        finding(
          "source.sandbox.providers",
          "drifted",
          "Live Hermes tool-gateway provider does not match its profile contract.",
        ),
      ],
    };
  }
  return { providerNames: [name], findings: [] };
}

function checkOrphanedMcpState(
  snapshot: QualifiedExportSnapshot,
  bridges: ReadonlyMap<string, PolicyMcpBridgeSummary>,
  matchedBridges: ReadonlySet<string>,
  matchedProviders: ReadonlySet<string>,
): ExportFinding[] {
  const unmatchedBridge = [...bridges.keys()].some((key) => !matchedBridges.has(key));
  const candidateProviders = snapshot.sandbox.providerNames.filter((name) =>
    isMcpBridgeProviderCandidate(snapshot.sandboxName, name),
  );
  const unmatchedProvider = candidateProviders.some((name) => !matchedProviders.has(name));
  if (!unmatchedBridge && !unmatchedProvider) return [];
  return [
    finding(
      "spec.sandboxes[].agent.mcp.servers",
      "drifted",
      "Live OpenShell MCP provider or policy state does not match the agent MCP configuration.",
    ),
  ];
}

function createRemoteContext(
  snapshot: QualifiedExportSnapshot,
  policy: CanonicalExportPolicy | undefined,
  bridges: ReadonlyMap<string, PolicyMcpBridgeSummary>,
  providersByName: ReadonlyMap<string, ObservedExportMcpProvider>,
): RemoteMcpContext {
  const search = exportWebSearchBinding(snapshot.registry);
  const takenIntegrationNames = new Set<string>(search ? [`${search.provider}-search`] : []);
  const claimedSandboxEnvs = new Set<string>(search ? [search.credentialEnv] : []);
  return {
    snapshot,
    policy,
    bridges,
    providersByName,
    takenIntegrationNames,
    claimedSandboxEnvs,
    matchedProviders: new Set<string>(),
    matchedBridges: new Set<string>(),
  };
}

function projectObservedSkills(
  observed: ObservedExportAgentTooling["skills"],
): VerifiedExportAgentTooling["skills"] {
  return {
    enabledSkills: observed.enabledSkills.map((s) => ({
      name: s.name,
      path: s.path,
      files: [...s.files],
    })),
    configuredFolders: [...observed.configuredFolders],
    unresolvedDirectories: observed.unresolvedDirectories.map((d) => ({ ...d })),
    disabledSkills: observed.disabledSkills.map((d) => ({ ...d })),
    ...(observed.bundled
      ? {
          bundled: {
            ...(observed.bundled.enabled === undefined
              ? {}
              : { enabled: observed.bundled.enabled }),
            ...(observed.bundled.include ? { include: [...observed.bundled.include] } : {}),
            ...(observed.bundled.exclude ? { exclude: [...observed.bundled.exclude] } : {}),
          },
        }
      : {}),
    ...(observed.unsupportedBundledReason
      ? { unsupportedBundledReason: observed.unsupportedBundledReason }
      : {}),
  };
}

function projectObservedToolSettings(
  observed: ObservedExportAgentTooling["toolSettings"],
): VerifiedExportAgentTooling["toolSettings"] {
  return {
    ...(observed.enabledTools ? { enabledTools: [...observed.enabledTools] } : {}),
    blockedTools: [...observed.blockedTools],
    ...(observed.openclawCodeMode === undefined
      ? {}
      : { openclawCodeMode: observed.openclawCodeMode }),
    ...(observed.openclawNotifyOnExit === undefined
      ? {}
      : { openclawNotifyOnExit: observed.openclawNotifyOnExit }),
    ...(observed.memoryCoreDreaming === undefined
      ? {}
      : { memoryCoreDreaming: observed.memoryCoreDreaming }),
    ...(observed.hermesPluginControls
      ? { hermesPluginControls: { ...observed.hermesPluginControls } }
      : {}),
    omittedToolSettings: observed.omittedToolSettings.map((entry) => ({ ...entry })),
    omittedPlugins: observed.omittedPlugins.map((entry) => ({ ...entry })),
  };
}

function collectVerifiedMcpServers(
  servers: readonly ObservedMcpServer[],
  context: RemoteMcpContext,
): {
  readonly verifiedServers: Array<VerifiedRemoteMcpServer | VerifiedStdioMcpServer>;
  readonly omittedServers: Array<VerifiedExportAgentTooling["mcp"]["omittedServers"][number]>;
  readonly findings: ExportFinding[];
} {
  const verifiedServers: Array<VerifiedRemoteMcpServer | VerifiedStdioMcpServer> = [];
  const omittedServers: Array<VerifiedExportAgentTooling["mcp"]["omittedServers"][number]> = [];
  const findings: ExportFinding[] = [];
  const seenNames = new Set<string>();
  for (const server of servers) {
    if (seenNames.has(server.name)) {
      findings.push(
        finding(
          "spec.sandboxes[].agent.mcp.servers",
          "drifted",
          "Agent MCP configuration sources define duplicate server names.",
        ),
      );
      continue;
    }
    seenNames.add(server.name);
    const outcome =
      server.kind === "remote"
        ? verifyRemoteMcpServer(server, context)
        : verifyStdioMcpServer(server);
    if (outcome.kind === "rejected") findings.push(outcome.finding);
    else if (outcome.kind === "omitted") omittedServers.push(outcome.omitted);
    else verifiedServers.push(outcome.server);
  }
  return { verifiedServers, omittedServers, findings };
}

export function verifyAgentTooling(snapshot: QualifiedExportSnapshot): AgentToolingVerification {
  const policy = snapshot.policy.kind === "verified" ? snapshot.policy.canonical : undefined;
  const bridges = readPolicyMcpBridges(policy);
  const providersByName = new Map(
    (snapshot.mcpProviders ?? []).map((provider) => [provider.name, provider]),
  );
  const { gateways, findings: gatewayFindings } = normalizedHermesToolGateways(snapshot.registry);
  const hermesAttachment = verifyHermesGatewayProviderAttachment(
    snapshot,
    gateways,
    providersByName,
  );
  const context = createRemoteContext(snapshot, policy, bridges, providersByName);
  const observed = snapshot.agentTooling;
  const mcpOutcome = collectVerifiedMcpServers(observed?.mcpServers ?? [], context);
  const findings: ExportFinding[] = [
    ...gatewayFindings,
    ...hermesAttachment.findings,
    ...(observed?.legacyMcpConflict
      ? [
          finding(
            "spec.sandboxes[].agent.mcp.servers",
            "drifted",
            "Agent MCP configuration sources define duplicate server names.",
          ),
        ]
      : []),
    ...mcpOutcome.findings,
    ...checkOrphanedMcpState(snapshot, bridges, context.matchedBridges, context.matchedProviders),
  ];
  const expectedExtraProviders = [
    ...hermesAttachment.providerNames,
    ...[...context.matchedProviders].sort(),
  ];
  if (!observed || findings.length > 0) return { findings, expectedExtraProviders };
  const candidate: VerifiedExportAgentTooling = {
    skills: projectObservedSkills(observed.skills),
    mcp: { servers: mcpOutcome.verifiedServers, omittedServers: mcpOutcome.omittedServers },
    toolSettings: projectObservedToolSettings(observed.toolSettings),
  };
  return {
    findings,
    ...(hasNonEmptyTooling(candidate) ? { verified: candidate } : {}),
    expectedExtraProviders,
  };
}
