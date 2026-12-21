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
  HERMES_TOOL_GATEWAY_PROFILE_ID,
  MCP_BRIDGE_PROVIDER_PROFILE_ID,
  defaultMcpBridgeProviderName,
  hermesToolGatewayProviderName,
  isHermesToolGatewayPreset,
  isMcpBridgeProviderCandidate,
  mcpBridgePolicyKey,
  mcpIntegrationSlug,
  type HermesToolGatewayPreset,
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

interface PolicyMcpBridgeSummary {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly providerName?: string;
  readonly hasDenyRules: boolean;
  readonly denyTools: readonly string[];
}

function parsePolicyEndpointSummary(
  endpoint: Record<string, unknown>,
): PolicyMcpBridgeSummary | null {
  if (endpoint.protocol !== "mcp" || typeof endpoint.host !== "string") return null;
  const port = typeof endpoint.port === "number" ? endpoint.port : 443;
  const path = typeof endpoint.path === "string" ? endpoint.path : "/";
  const binding = endpoint.credential_binding as { provider?: unknown } | undefined;
  const providerName = typeof binding?.provider === "string" ? binding.provider : undefined;
  const rawDeny = Array.isArray(endpoint.deny_rules) ? endpoint.deny_rules : [];
  const denyTools = rawDeny.flatMap((rule): string[] => {
    const record = rule as { method?: unknown; tool?: unknown } | null;
    return record?.method === "tools/call" && typeof record.tool === "string" ? [record.tool] : [];
  });
  return {
    host: endpoint.host.toLowerCase(),
    port,
    path,
    ...(providerName ? { providerName } : {}),
    hasDenyRules: rawDeny.length > 0,
    denyTools,
  };
}

function firstMcpEndpointSummary(endpoints: unknown): PolicyMcpBridgeSummary | null {
  if (!Array.isArray(endpoints)) return null;
  for (const candidate of endpoints) {
    if (!candidate || typeof candidate !== "object") continue;
    const summary = parsePolicyEndpointSummary(candidate as Record<string, unknown>);
    if (summary) return summary;
  }
  return null;
}

function readPolicyMcpBridges(
  policy: CanonicalExportPolicy | undefined,
): ReadonlyMap<string, PolicyMcpBridgeSummary> {
  const result = new Map<string, PolicyMcpBridgeSummary>();
  const networks = (
    policy as { network_policies?: Record<string, { endpoints?: unknown }> } | undefined
  )?.network_policies;
  for (const [key, rule] of Object.entries(networks ?? {})) {
    if (!key.startsWith("mcp_bridge_")) continue;
    const summary = firstMcpEndpointSummary(rule.endpoints);
    if (summary) result.set(key, summary);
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

function ruleCoversHostPort(endpoints: unknown, hostname: string, port: number): boolean {
  if (!Array.isArray(endpoints)) return false;
  return endpoints.some(
    (ep) =>
      Boolean(ep) &&
      typeof ep === "object" &&
      endpointCoversHostPort(ep as Record<string, unknown>, hostname, port),
  );
}

function policyCoversUrl(policy: CanonicalExportPolicy | undefined, rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const port = Number.parseInt(parsed.port || (parsed.protocol === "https:" ? "443" : "80"), 10);
  const hostname = parsed.hostname.toLowerCase();
  const networks = (
    policy as { network_policies?: Record<string, { endpoints?: unknown }> } | undefined
  )?.network_policies;
  for (const [name, rule] of Object.entries(networks ?? {})) {
    if (isOpenShellProviderRule(name)) continue;
    if (ruleCoversHostPort(rule.endpoints, hostname, port)) return true;
  }
  return false;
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

function checkCredentialPreconditions(
  server: ObservedRemoteMcpServer,
  credentialEnv: string,
): { readonly error?: ExportFinding; readonly omitReason?: string } | null {
  const managed = server.credentialOrigin === "openshell-placeholder";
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
  const safeHttps =
    server.url.toLowerCase().startsWith("https://") && isValidNemoClawInferenceEndpoint(server.url);
  if (safeHttps) return null;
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
      defaultMcpBridgeProviderName(context.snapshot.sandboxName, server.name);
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
  if (bridge && !matchesMcpBridgeUrl(parsedUrl, bridge)) {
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
  const customHeaders: Record<string, string> = { ...server.safeCustomHeaders };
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

function authorizeRemoteMcpPolicy(
  server: ObservedRemoteMcpServer,
  transport: "streamable-http" | "sse",
  context: RemoteMcpContext,
  bridge: PolicyMcpBridgeSummary | undefined,
): ServerVerificationOutcome | null {
  if (bridge?.hasDenyRules) {
    return {
      kind: "rejected",
      finding: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "unsupported",
        "Managed MCP server declares OpenShell tool-denial rules that v1 API integrations and harness-native MCP servers cannot enforce.",
      ),
    };
  }
  if (server.credentialOrigin === "openshell-placeholder" && !bridge) {
    return {
      kind: "rejected",
      finding: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "drifted",
        "Live OpenShell MCP policy rule is missing for the managed MCP server.",
      ),
    };
  }
  if (!bridge && !policyCoversUrl(context.policy, server.url)) {
    return omittedRemoteOutcome(
      server,
      transport,
      "host and port are not authorized by the source sandbox's network_policies; add an explicit policy rule or api integration on v1.",
    );
  }
  return null;
}

function verifyRemoteMcpServer(
  server: ObservedRemoteMcpServer,
  context: RemoteMcpContext,
): ServerVerificationOutcome {
  if (server.embeddedCredentials) {
    return {
      kind: "rejected",
      finding: finding(
        "spec.sandboxes[].agent.mcp.servers",
        "unsupported",
        "MCP server URLs with embedded credentials cannot be exported.",
      ),
    };
  }
  const bridgeKey = mcpBridgePolicyKey(server.name);
  const bridge = context.bridges.get(bridgeKey);
  if (bridge) context.matchedBridges.add(bridgeKey);
  const admission = admitRemoteMcpTransport(server, bridge);
  if (admission.outcome || !admission.transport) return admission.outcome!;
  const policyDenial = authorizeRemoteMcpPolicy(server, admission.transport, context, bridge);
  if (policyDenial) return policyDenial;
  const binding = buildCredentialBinding(server, context, bridge);
  if (binding.error) return { kind: "rejected", finding: binding.error };
  if (binding.omitReason)
    return omittedRemoteOutcome(server, admission.transport, binding.omitReason);
  return {
    kind: "verified",
    server: buildVerifiedRemoteServer(
      server,
      admission.transport,
      binding.credential,
      bridge ? bridgeKey : undefined,
    ),
  };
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
  return {
    kind: "verified",
    server: {
      kind: "stdio",
      name: server.name,
      sourceField: server.sourceField,
      command: server.command,
      args: [...server.args],
      env: { ...server.safeEnv },
      omittedEnvCount: server.secretEnvCount,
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

function verifyHermesGatewayProviderAttachment(
  snapshot: QualifiedExportSnapshot,
  gateways: readonly HermesToolGatewayPreset[],
  providersByName: ReadonlyMap<string, ObservedExportMcpProvider>,
): { readonly providerNames: string[]; readonly findings: ExportFinding[] } {
  const name = hermesToolGatewayProviderName(snapshot.sandboxName);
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
  if (live && live.type !== HERMES_TOOL_GATEWAY_PROFILE_ID) {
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
  for (const server of servers) {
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
            "Legacy and native MCP configurations conflict.",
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
