// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import {
  isCredentialEnvironmentReferenceName,
  isValidNemoClawBoundedText,
  isValidNemoClawInferenceEndpoint,
} from "../../config/model";
import {
  exportWebSearchBinding,
  normalizedHermesToolGateways,
  type CanonicalExportPolicy,
  type ExportFinding,
  type ExportSourceFailureCategory,
  type QualifiedExportSnapshot,
} from "./export-evidence";
import { isOpenShellProviderRule } from "./export-document";
import {
  HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
  HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV,
  apiIntegrationEndpointUrl,
  deriveHermesToolGatewayProviderName,
  deriveMcpBridgePolicyKey,
  deriveMcpBridgePolicyName,
  deriveMcpBridgeProviderName,
  findDerivedMcpResourceCollision,
  hasCredentialBearingMcpUrl,
  hasMcpHeaderTemplateSyntax,
  isAllowedMcpCredentialHeaderName,
  isMcpBridgeProviderCandidate,
  isProvenSafeMcpLiteralHeader,
  isProvenSafeMcpStdioArg,
  isProvenSafeMcpStdioCommand,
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

const SAFE_EXPORT_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function finding(
  field: string,
  category: ExportSourceFailureCategory,
  diagnostic: string,
): ExportFinding {
  return { field, category, diagnostic };
}

interface PolicyMcpBridgeSummary {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly providerName?: string;
  readonly singleEndpoint: boolean;
  readonly representable: boolean;
}

const ALLOWED_BRIDGE_PROTOCOLS = new Set(["mcp", "rest", undefined]);

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const REPRESENTABLE_BRIDGE_RULE_KEYS = new Set(["name", "endpoints", "binaries"]);
const REPRESENTABLE_BRIDGE_ENDPOINT_KEYS = new Set([
  "host",
  "port",
  "path",
  "protocol",
  "access",
  "credential_binding",
  "provider_credentialed",
  "tls",
]);

function normalizeSubtreePath(rawPath: string): string {
  if (rawPath === "/**" || rawPath === "/") return "/";
  return (rawPath.endsWith("/**") ? rawPath.slice(0, -3) : rawPath).replace(/\/+$/gu, "") || "/";
}

/**
 * Return the normalized subtree base (`"/"` or `"/mcp"`) only when the OpenShell policy endpoint
 * grants a full path subtree (`undefined`, `"/**"`, or `"${base}/**"`). Exact paths such as `"/"`
 * or `"/mcp"` without `"/**"` return `null` so export never widens an exact path into a v1
 * `Rules::Subtree` (`"${pathname}/**"`) API integration.
 */
function parseSubtreeGrantBasePath(rawEndpointPath: unknown): string | null {
  if (rawEndpointPath === undefined || rawEndpointPath === "/**") return "/";
  if (typeof rawEndpointPath !== "string" || !rawEndpointPath.endsWith("/**")) return null;
  return rawEndpointPath.slice(0, -3).replace(/\/+$/gu, "") || "/";
}

function isRepresentableCredentialBinding(raw: unknown): boolean {
  if (raw === undefined) return true;
  const record = asObjectRecord(raw);
  return Boolean(record && Object.keys(record).every((key) => key === "provider"));
}

function isRepresentableBridgeEndpointSurface(endpoint: Record<string, unknown>): boolean {
  if (!Object.keys(endpoint).every((key) => REPRESENTABLE_BRIDGE_ENDPOINT_KEYS.has(key))) {
    return false;
  }
  if (parseSubtreeGrantBasePath(endpoint.path) === null) return false;
  if (endpoint.protocol !== undefined && endpoint.protocol !== "rest") return false;
  if (endpoint.access !== undefined && endpoint.access !== "full") return false;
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
  const path = typeof endpoint.path === "string" ? endpoint.path : "/**";
  const providerName = extractBindingProvider(endpoint);
  return {
    host: endpoint.host.toLowerCase(),
    port,
    path,
    ...(providerName ? { providerName } : {}),
    singleEndpoint: true,
    representable: isRepresentableBridgeEndpointSurface(endpoint),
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

type PolicyUrlAuthorization = "unauthorized" | "authorized" | "unrepresentable";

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

function defaultUrlPort(parsedUrl: URL): number {
  if (parsedUrl.port) return Number.parseInt(parsedUrl.port, 10);
  return parsedUrl.protocol === "https:" ? 443 : 80;
}

function isCompatibleGeneralHttpEndpoint(endpoint: Record<string, unknown>): boolean {
  const hasDeny = Array.isArray(endpoint.deny_rules) && endpoint.deny_rules.length > 0;
  if (hasDeny || endpoint.mcp !== undefined || endpoint.allowed_ips !== undefined) return false;
  return endpoint.protocol === undefined || endpoint.protocol === "rest";
}

function coversSubtreePath(rawEndpointPath: unknown, targetPath: string): boolean {
  const base = parseSubtreeGrantBasePath(rawEndpointPath);
  if (base === null) return false;
  const normalizedTarget = targetPath.replace(/\/+$/gu, "") || "/";
  return base === "/" || normalizedTarget === base || normalizedTarget.startsWith(`${base}/`);
}

function isUnrestrictedSubtreePolicyEndpoint(
  endpoint: Record<string, unknown>,
  targetPath: string,
): boolean {
  if (!isCompatibleGeneralHttpEndpoint(endpoint)) return false;
  if (endpoint.rules !== undefined) return false;
  if (endpoint.access !== undefined && endpoint.access !== "full") return false;
  return coversSubtreePath(endpoint.path, targetPath);
}

function inspectPolicyUrlAuthorization(
  policy: CanonicalExportPolicy | undefined,
  parsedUrl: URL,
  requiresSubtreeApi: boolean,
): PolicyUrlAuthorization {
  const endpoints = collectMatchingPolicyEndpoints(
    policy,
    parsedUrl.hostname.toLowerCase(),
    defaultUrlPort(parsedUrl),
  );
  if (endpoints.length === 0) return "unauthorized";
  const compatible = endpoints.filter(isCompatibleGeneralHttpEndpoint);
  if (compatible.length === 0) return "unrepresentable";
  if (!requiresSubtreeApi) return "authorized";
  const targetPath = parsedUrl.pathname || "/";
  return compatible.some((ep) => isUnrestrictedSubtreePolicyEndpoint(ep, targetPath))
    ? "authorized"
    : "unrepresentable";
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
  const port = Number.parseInt(url.port || (url.protocol === "https:" ? 443 : 80).toString(), 10);
  const path = url.pathname.replace(/\/+$/gu, "") || "/";
  return (
    url.hostname.toLowerCase() === bridge.host &&
    port === bridge.port &&
    path === normalizeSubtreePath(bridge.path)
  );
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
    const label = isValidMcpServerName(server.name) ? ` (${server.sourceField})` : "";
    return {
      error: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "unsupported",
        `MCP server URL is invalid${label}.`,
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

function authorizeBridgePolicy(bridge: PolicyMcpBridgeSummary): ExportFinding | undefined {
  if (!bridge.singleEndpoint) {
    return finding(
      "spec.sandboxes[].agent.mcp.servers",
      "unsupported",
      "Managed MCP server policy must declare a single representable endpoint for v1 cutover.",
    );
  }
  if (!bridge.representable) {
    return finding(
      "spec.sandboxes[].agent.mcp.servers",
      "unsupported",
      "Managed MCP server policy declares DNS pins, binary restrictions, enforcement mode, HTTP method/path rules, or OpenShell MCP controls that published v1 releases cannot enforce on kind: api integrations.",
    );
  }
  return undefined;
}

function authorizeGeneralRemotePolicy(
  server: ObservedRemoteMcpServer,
  transport: "streamable-http" | "sse",
  parsedUrl: URL,
  context: RemoteMcpContext,
): ServerVerificationOutcome | undefined {
  if (server.credentialOrigin === "openshell-placeholder") {
    return {
      kind: "rejected",
      finding: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "drifted",
        "Live OpenShell MCP policy rule is missing for the managed MCP server.",
      ),
    };
  }
  const authz = inspectPolicyUrlAuthorization(
    context.policy,
    parsedUrl,
    Boolean(server.credentialEnv),
  );
  if (authz === "unauthorized") {
    return omittedRemoteOutcome(
      server,
      transport,
      "host and port are not authorized by the source sandbox's network_policies; add an explicit policy rule or api integration on v1.",
    );
  }
  if (authz === "unrepresentable") {
    return server.credentialEnv
      ? {
          kind: "rejected",
          finding: finding(
            "spec.sandboxes[].agent.mcp.servers",
            "unsupported",
            "Source network policy restrictions on this credentialed MCP endpoint cannot be represented in published v1 releases.",
          ),
        }
      : omittedRemoteOutcome(
          server,
          transport,
          "source network_policies restrictions on this MCP endpoint require manual policy review on v1.",
        );
  }
  return undefined;
}

function resolveRemoteMcpPolicyRules(
  server: ObservedRemoteMcpServer,
  transport: "streamable-http" | "sse",
  parsedUrl: URL,
  context: RemoteMcpContext,
  bridge: PolicyMcpBridgeSummary | undefined,
): ServerVerificationOutcome | undefined {
  if (!bridge) return authorizeGeneralRemotePolicy(server, transport, parsedUrl, context);
  const bridgeError = authorizeBridgePolicy(bridge);
  return bridgeError ? { kind: "rejected", finding: bridgeError } : undefined;
}

function finalizeRemoteCredential(
  server: ObservedRemoteMcpServer,
  transport: "streamable-http" | "sse",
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
  return { credential: binding.credential };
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
  const policyOutcome = resolveRemoteMcpPolicyRules(
    server,
    admission.transport,
    parsedUrl,
    context,
    bridge,
  );
  if (policyOutcome) return policyOutcome;
  const credResult = finalizeRemoteCredential(server, admission.transport, context, bridge);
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
  const command = server.command.trim();
  if (
    server.embeddedSecretArg ||
    server.args.some((arg) => !isProvenSafeMcpStdioArg(arg)) ||
    (command.length > 0 && !isProvenSafeMcpStdioCommand(command))
  ) {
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
  if (!command) {
    return {
      kind: "rejected",
      finding: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "unsupported",
        "Local stdio MCP server must declare a non-empty command.",
      ),
    };
  }
  const envCheck = filterSafeStdioEnv(server.safeEnv);
  return {
    kind: "verified",
    server: {
      kind: "stdio",
      name: server.name,
      sourceField: server.sourceField,
      command,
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
    settings.openclawToolSearch !== undefined ||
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
  const attached = snapshot.sandbox?.providerNames.includes(name) ?? false;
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
  const candidateProviders = (snapshot.sandbox?.providerNames ?? []).filter((name) =>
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
  const search = snapshot.registry ? exportWebSearchBinding(snapshot.registry) : null;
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

function hasDuplicateValidSkillName(
  skills: ObservedExportAgentTooling["skills"]["enabledSkills"],
): boolean {
  const seenNames = new Set<string>();
  for (const entry of skills) {
    if (!SAFE_EXPORT_SKILL_NAME_RE.test(entry.name)) continue;
    if (seenNames.has(entry.name)) return true;
    seenNames.add(entry.name);
  }
  return false;
}

function validateEnabledSkills(
  skills: ObservedExportAgentTooling["skills"]["enabledSkills"],
): ExportFinding[] {
  const findings: ExportFinding[] = [];
  if (skills.some((entry) => !SAFE_EXPORT_SKILL_NAME_RE.test(entry.name))) {
    findings.push({
      field: "spec.sandboxes[].agent.skills",
      category: "unsupported",
      diagnostic:
        "Enabled skill names must be single safe directory identifiers (letters, digits, '.', '_', or '-') to export into a shared skills folder.",
    });
  }
  if (hasDuplicateValidSkillName(skills)) {
    findings.push({
      field: "spec.sandboxes[].agent.skills",
      category: "ambiguous",
      diagnostic:
        "Multiple enabled skills share the same name; rename or disable duplicates before exporting.",
    });
  }
  return findings;
}

function projectObservedSkills(
  observed: ObservedExportAgentTooling["skills"],
): VerifiedExportAgentTooling["skills"] {
  return {
    enabledSkills: observed.enabledSkills
      .map((entry) => ({
        name: entry.name,
        path: entry.path,
        files: [...entry.files].sort(),
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)),
    configuredFolders: [...new Set(observed.configuredFolders)].sort(),
    unresolvedDirectories: [...observed.unresolvedDirectories].sort((a, b) =>
      `${a.field}:${a.path}`.localeCompare(`${b.field}:${b.path}`),
    ),
    disabledSkills: [...observed.disabledSkills].sort((a, b) =>
      `${a.field}:${a.name}`.localeCompare(`${b.field}:${b.name}`),
    ),
    ...(observed.bundled
      ? {
          bundled: {
            ...(observed.bundled.enabled === undefined
              ? {}
              : { enabled: observed.bundled.enabled }),
            ...(observed.bundled.include ? { include: [...observed.bundled.include].sort() } : {}),
            ...(observed.bundled.exclude ? { exclude: [...observed.bundled.exclude].sort() } : {}),
          },
        }
      : {}),
    ...(observed.unsupportedBundledReason
      ? { unsupportedBundledReason: observed.unsupportedBundledReason }
      : {}),
  };
}

const EMPTY_VERIFIED_SKILLS: VerifiedExportAgentTooling["skills"] = {
  enabledSkills: [],
  configuredFolders: [],
  unresolvedDirectories: [],
  disabledSkills: [],
};

function projectObservedToolSettings(
  observed: ObservedExportAgentTooling["toolSettings"],
): VerifiedExportAgentTooling["toolSettings"] {
  return {
    ...(observed.enabledTools ? { enabledTools: [...observed.enabledTools] } : {}),
    blockedTools: [...observed.blockedTools],
    ...(observed.openclawToolSearch === undefined
      ? {}
      : { openclawToolSearch: observed.openclawToolSearch }),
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

function normalizedMcpServerCollisionFindings(
  sandboxName: string,
  observed: QualifiedExportSnapshot["agentTooling"],
): ExportFinding[] {
  const findings: ExportFinding[] = [];
  if (observed?.legacyMcpConflict) {
    findings.push(
      finding(
        "spec.sandboxes[].agent.mcp.servers",
        "drifted",
        "Agent MCP configuration sources define duplicate server names.",
      ),
    );
  }
  const collision = findDerivedMcpResourceCollision(
    (observed?.mcpServers ?? [])
      .filter((server) => isValidMcpServerName(server.name))
      .map((server) => ({
        server: server.name,
        policyName: deriveMcpBridgePolicyName(server.name),
        providerName: deriveMcpBridgeProviderName(sandboxName, server.name),
      })),
  );
  if (collision) {
    findings.push(
      finding(
        "spec.sandboxes[].agent.mcp.servers",
        "drifted",
        "MCP server names collide after OpenShell resource-name normalization.",
      ),
    );
  }
  return findings;
}

function verifyObservedSkills(
  snapshot: QualifiedExportSnapshot,
  observed: ObservedExportAgentTooling,
):
  | Readonly<{ ok: true; skills: VerifiedExportAgentTooling["skills"] }>
  | Readonly<{ ok: false; findings: ExportFinding[] }> {
  if (snapshot.registry?.agent === "langchain-deepagents-code") {
    return { ok: true, skills: EMPTY_VERIFIED_SKILLS };
  }
  const findings = validateEnabledSkills(observed.skills.enabledSkills);
  return findings.length > 0
    ? { ok: false, findings }
    : { ok: true, skills: projectObservedSkills(observed.skills) };
}

export function verifyAgentTooling(snapshot: QualifiedExportSnapshot): AgentToolingVerification {
  const policy = snapshot.policy?.kind === "verified" ? snapshot.policy.canonical : undefined;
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
    ...normalizedMcpServerCollisionFindings(snapshot.sandboxName, observed),
    ...mcpOutcome.findings,
    ...checkOrphanedMcpState(snapshot, bridges, context.matchedBridges, context.matchedProviders),
  ];
  const expectedExtraProviders = [
    ...hermesAttachment.providerNames,
    ...[...context.matchedProviders].sort(),
  ];
  if (!observed || findings.length > 0) return { findings, expectedExtraProviders };
  const verifiedSkills = verifyObservedSkills(snapshot, observed);
  if (!verifiedSkills.ok) {
    return { findings: verifiedSkills.findings, expectedExtraProviders };
  }
  const candidate: VerifiedExportAgentTooling = {
    skills: verifiedSkills.skills,
    mcp: { servers: mcpOutcome.verifiedServers, omittedServers: mcpOutcome.omittedServers },
    toolSettings: projectObservedToolSettings(observed.toolSettings),
  };
  return {
    findings,
    ...(hasNonEmptyTooling(candidate) ? { verified: candidate } : {}),
    expectedExtraProviders,
  };
}
