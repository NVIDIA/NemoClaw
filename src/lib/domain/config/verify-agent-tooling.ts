// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import { isValidNemoClawBoundedText } from "../../config/model";
import { isV1Alpha1ExportName } from "../../config/v1alpha1-export";
import {
  HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
  HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV,
  deriveHermesToolGatewayProviderName,
  type HermesToolGatewayPreset,
} from "../mcp-credential-target";
import {
  exportWebSearchBinding,
  normalizedHermesToolGateways,
  type CanonicalExportPolicy,
  type ExportFinding,
  type ExportSourceFailureCategory,
  type QualifiedExportSnapshot,
} from "./export-evidence";
import { messagingChannelIds } from "./export-messaging";
import {
  V1_CONFIGURING_MCP_SERVERS_URL,
  type ObservedExportAgentTooling,
  type ObservedExportMcpBridge,
  type ObservedExportMcpProvider,
  type VerifiedExportAgentTooling,
} from "./export-tooling-evidence";

const SAFE_EXPORT_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const MCP_BRIDGE_PROVIDER_PROFILE_TYPE = "nemoclaw-mcp-v1" as const;

function finding(
  field: string,
  category: ExportSourceFailureCategory,
  diagnostic: string,
): ExportFinding {
  return { field, category, diagnostic };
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

function hasNonEmptyMcp(mcp: VerifiedExportAgentTooling["mcp"]): boolean {
  return Boolean(
    mcp && (mcp.servers.length > 0 || mcp.omitted.length > 0 || mcp.droppedPolicyKeys.length > 0),
  );
}

function hasNonEmptyTooling(tooling: VerifiedExportAgentTooling): boolean {
  return (
    hasNonEmptySkills(tooling.skills) ||
    hasNonEmptyToolSettings(tooling.toolSettings) ||
    hasNonEmptyMcp(tooling.mcp)
  );
}

export interface AgentToolingVerification {
  readonly verified?: VerifiedExportAgentTooling;
  readonly findings: readonly ExportFinding[];
  readonly expectedExtraProviders: readonly string[];
  readonly droppedPolicyKeys?: readonly string[];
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
  skills: ObservedExportAgentTooling["skills"],
): VerifiedExportAgentTooling["skills"] {
  return {
    enabledSkills: skills.enabledSkills
      .map((entry) => ({
        name: entry.name,
        path: entry.path,
        files: [...entry.files].sort(),
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)),
    configuredFolders: [...new Set(skills.configuredFolders)].sort(),
    unresolvedDirectories: [...skills.unresolvedDirectories].sort((a, b) =>
      `${a.field}:${a.path}`.localeCompare(`${b.field}:${b.path}`),
    ),
    disabledSkills: [...skills.disabledSkills].sort((a, b) =>
      `${a.field}:${a.name}`.localeCompare(`${b.field}:${b.name}`),
    ),
    ...(skills.bundled
      ? {
          bundled: {
            ...(skills.bundled.enabled !== undefined ? { enabled: skills.bundled.enabled } : {}),
            ...(skills.bundled.include ? { include: [...skills.bundled.include].sort() } : {}),
            ...(skills.bundled.exclude ? { exclude: [...skills.bundled.exclude].sort() } : {}),
          },
        }
      : {}),
    ...(skills.unsupportedBundledReason
      ? { unsupportedBundledReason: skills.unsupportedBundledReason }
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function activeReservedIntegrationNames(snapshot: QualifiedExportSnapshot): Set<string> {
  const names = new Set<string>();
  const search = exportWebSearchBinding(snapshot.registry);
  if (search) names.add(`${search.provider}-search`);
  for (const channel of messagingChannelIds(snapshot.registry)) {
    names.add(channel);
    if (channel === "slack") names.add("slack-app");
  }
  return names;
}

function isValidV1McpEndpointUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
  const written = rawUrl.split(/[?#]/u)[0] ?? rawUrl;
  const hasControlByte = [...rawUrl].some(
    (ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f,
  );
  return !(
    /[*?{}]/u.test(parsed.hostname) ||
    /[*?[\];|]/u.test(parsed.pathname) ||
    parsed.pathname.includes("//") ||
    written.includes("^") ||
    hasControlByte
  );
}

function matchesMcpBridgeProviderContract(
  snapshot: QualifiedExportSnapshot,
  bridge: ObservedExportMcpBridge,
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
        MCP_BRIDGE_PROVIDER_PROFILE_TYPE,
        [bridge.credentialEnv],
        [],
      ],
    )
  );
}

function policyMatchesMcpBridge(
  policy: CanonicalExportPolicy | undefined,
  bridge: ObservedExportMcpBridge,
): boolean {
  const networks = policy?.network_policies;
  if (!isRecord(networks)) return false;
  const entry = networks[bridge.policyKey];
  if (!isRecord(entry) || !Array.isArray(entry.endpoints)) return false;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(bridge.url);
  } catch {
    return false;
  }
  const expectedPort = parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : 443;
  const expectedPath = parsedUrl.pathname || "/";
  return entry.endpoints.some(
    (endpoint) =>
      isRecord(endpoint) &&
      endpoint.protocol === "mcp" &&
      typeof endpoint.host === "string" &&
      endpoint.host.toLowerCase() === parsedUrl.hostname.toLowerCase() &&
      endpoint.port === expectedPort &&
      endpoint.path === expectedPath &&
      isRecord(endpoint.credential_binding) &&
      endpoint.credential_binding.provider === bridge.providerName,
  );
}

function policyHasNetworkRule(policy: CanonicalExportPolicy | undefined, key: string): boolean {
  return Boolean(isRecord(policy?.network_policies) && key in policy.network_policies);
}

function mcpSourceField(agent: string | null | undefined, server: string): string {
  return agent === "hermes" ? `mcp_servers.${server}` : `mcp.servers.${server}`;
}

type VerifiedMcpState = NonNullable<VerifiedExportAgentTooling["mcp"]>;
type VerifiedMcpServer = VerifiedMcpState["servers"][number];
type VerifiedOmittedMcp = VerifiedMcpState["omitted"][number];

interface McpVerificationContext {
  readonly snapshot: QualifiedExportSnapshot;
  readonly policy: CanonicalExportPolicy | undefined;
  readonly providersByName: ReadonlyMap<string, ObservedExportMcpProvider>;
  readonly attachedProviders: ReadonlySet<string>;
  readonly usedIntegrations: Set<string>;
  readonly isDeepAgents: boolean;
}

interface McpVerificationAccumulator {
  readonly findings: ExportFinding[];
  readonly expectedExtraProviders: string[];
  readonly droppedPolicyKeys: Set<string>;
  readonly servers: VerifiedMcpServer[];
  readonly omitted: VerifiedOmittedMcp[];
  readonly seenServers: Set<string>;
}

function omittedBridgeReason(
  bridge: ObservedExportMcpBridge,
  isDeepAgents: boolean,
): string | null {
  if (isDeepAgents) {
    return `Deep Agents MCP export is omitted; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`;
  }
  if (bridge.denyTools.length > 0) {
    return `uses --deny-tool; v1 mcp.rules can only allow methods or tools, so dropping the deny list would widen access; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`;
  }
  if (bridge.trustedPrivateHost) {
    return `uses --trusted-private-host; v1 does not carry trusted private host pinning; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`;
  }
  return null;
}

function validateBridgeProvider(
  ctx: McpVerificationContext,
  bridge: ObservedExportMcpBridge,
): ExportFinding | null {
  if (!ctx.attachedProviders.has(bridge.providerName)) {
    return finding(
      "source.sandbox.providers",
      "drifted",
      `Managed MCP server '${bridge.server}' requires attached OpenShell provider '${bridge.providerName}'.`,
    );
  }
  const liveProvider = ctx.providersByName.get(bridge.providerName);
  if (!liveProvider) {
    return finding(
      "source.sandbox.providers",
      "missing-provenance",
      `Live OpenShell provider metadata for managed MCP server '${bridge.server}' is required.`,
    );
  }
  if (!matchesMcpBridgeProviderContract(ctx.snapshot, bridge, liveProvider)) {
    return finding(
      "source.sandbox.providers",
      "drifted",
      `Live OpenShell provider '${bridge.providerName}' does not match managed MCP server '${bridge.server}'.`,
    );
  }
  return null;
}

function validateBridgeContract(
  ctx: McpVerificationContext,
  bridge: ObservedExportMcpBridge,
): ExportFinding | null {
  if (bridge.policyConflict) {
    return finding("spec.sandboxes[].agent.mcp.servers", "drifted", bridge.policyConflict);
  }
  const providerFinding = validateBridgeProvider(ctx, bridge);
  if (providerFinding) return providerFinding;
  if (ctx.policy && !policyMatchesMcpBridge(ctx.policy, bridge)) {
    return finding(
      "spec.sandboxes[].agent.mcp.servers",
      "drifted",
      `Live policy rule '${bridge.policyKey}' does not match managed MCP server '${bridge.server}'.`,
    );
  }
  if (!isValidV1McpEndpointUrl(bridge.url) || bridge.allowedMethods.length === 0) {
    return finding(
      "spec.sandboxes[].agent.mcp.servers",
      "unsupported",
      `Managed MCP server '${bridge.server}' cannot be represented as a v1 mcp.rules API integration.`,
    );
  }
  if (!isV1Alpha1ExportName(bridge.integrationName)) {
    return finding(
      "spec.integrations",
      "unsupported",
      `Managed MCP server '${bridge.server}' cannot be mapped to a valid v1 integration name.`,
    );
  }
  if (ctx.usedIntegrations.has(bridge.integrationName)) {
    return finding(
      "spec.integrations",
      "ambiguous",
      `Managed MCP server '${bridge.server}' collides with existing v1 integration '${bridge.integrationName}'.`,
    );
  }
  return null;
}

function processObservedBridge(
  ctx: McpVerificationContext,
  acc: McpVerificationAccumulator,
  bridge: ObservedExportMcpBridge,
): void {
  acc.seenServers.add(bridge.server);
  const omitReason = omittedBridgeReason(bridge, ctx.isDeepAgents);
  if (omitReason !== null) {
    acc.omitted.push({
      server: bridge.server,
      sourceField: mcpSourceField(ctx.snapshot.registry?.agent, bridge.server),
      reason: omitReason,
    });
    if (ctx.attachedProviders.has(bridge.providerName)) {
      acc.expectedExtraProviders.push(bridge.providerName);
    }
    if (policyHasNetworkRule(ctx.policy, bridge.policyKey)) {
      acc.droppedPolicyKeys.add(bridge.policyKey);
    }
    return;
  }
  const bridgeFinding = validateBridgeContract(ctx, bridge);
  if (bridgeFinding) {
    acc.findings.push(bridgeFinding);
    return;
  }
  ctx.usedIntegrations.add(bridge.integrationName);
  acc.expectedExtraProviders.push(bridge.providerName);
  acc.droppedPolicyKeys.add(bridge.policyKey);
  acc.servers.push({
    server: bridge.server,
    integrationName: bridge.integrationName,
    url: bridge.url,
    credentialEnv: bridge.credentialEnv,
    policyKey: bridge.policyKey,
    allowedMethods: [...bridge.allowedMethods],
    hasAllowedIps: bridge.hasAllowedIps,
    hasMaxBodyBytes: bridge.hasMaxBodyBytes,
  });
}

function collectOmittedResources(
  ctx: McpVerificationContext,
  acc: McpVerificationAccumulator,
  observed: ObservedExportAgentTooling,
): void {
  for (const providerName of observed.mcp?.omittedProviderNames ?? []) {
    if (ctx.attachedProviders.has(providerName)) acc.expectedExtraProviders.push(providerName);
  }
  for (const policyKey of observed.mcp?.omittedPolicyKeys ?? []) {
    if (policyHasNetworkRule(ctx.policy, policyKey)) acc.droppedPolicyKeys.add(policyKey);
  }
}

function collectRemainingOmittedMcp(
  ctx: McpVerificationContext,
  acc: McpVerificationAccumulator,
  observed: ObservedExportAgentTooling,
): void {
  for (const item of observed.mcp?.omitted ?? []) {
    acc.seenServers.add(item.server);
    acc.omitted.push({ ...item });
  }
  for (const configured of observed.configuredMcpServers ?? []) {
    if (acc.seenServers.has(configured.server)) continue;
    acc.seenServers.add(configured.server);
    acc.omitted.push({
      server: configured.server,
      sourceField: configured.sourceField,
      reason: `not managed by \`nemoclaw <sandbox> mcp add\`; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`,
    });
  }
  collectOmittedResources(ctx, acc, observed);
}

function verifyObservedMcp(
  snapshot: QualifiedExportSnapshot,
  observed: ObservedExportAgentTooling,
  providersByName: ReadonlyMap<string, ObservedExportMcpProvider>,
  isDeepAgents: boolean,
): {
  readonly mcp?: VerifiedMcpState;
  readonly findings: ExportFinding[];
  readonly expectedExtraProviders: string[];
  readonly droppedPolicyKeys: string[];
} {
  const ctx: McpVerificationContext = {
    snapshot,
    policy: snapshot.policy.kind === "verified" ? snapshot.policy.canonical : undefined,
    providersByName,
    attachedProviders: new Set(snapshot.sandbox?.providerNames ?? []),
    usedIntegrations: activeReservedIntegrationNames(snapshot),
    isDeepAgents,
  };
  const acc: McpVerificationAccumulator = {
    findings: [],
    expectedExtraProviders: [],
    droppedPolicyKeys: new Set<string>(),
    servers: [],
    omitted: [],
    seenServers: new Set<string>(),
  };
  const sortedBridges = [...(observed.mcp?.bridges ?? [])].sort((a, b) =>
    a.server.localeCompare(b.server),
  );
  for (const bridge of sortedBridges) processObservedBridge(ctx, acc, bridge);
  collectRemainingOmittedMcp(ctx, acc, observed);
  acc.omitted.sort(
    (a, b) => a.sourceField.localeCompare(b.sourceField) || a.server.localeCompare(b.server),
  );
  const droppedPolicyKeys = [...acc.droppedPolicyKeys].sort();
  const hasMcp = acc.servers.length > 0 || acc.omitted.length > 0 || droppedPolicyKeys.length > 0;
  return {
    ...(hasMcp ? { mcp: { servers: acc.servers, omitted: acc.omitted, droppedPolicyKeys } } : {}),
    findings: acc.findings,
    expectedExtraProviders: [...new Set(acc.expectedExtraProviders)],
    droppedPolicyKeys,
  };
}

function finalizeToolingVerification(
  observed: ObservedExportAgentTooling,
  isDeepAgents: boolean,
  findings: ExportFinding[],
  expectedExtraProviders: string[],
  mcp: VerifiedMcpState | undefined,
  droppedPolicyKeys: readonly string[],
): AgentToolingVerification {
  const candidate: VerifiedExportAgentTooling = {
    skills: isDeepAgents ? EMPTY_VERIFIED_SKILLS : projectObservedSkills(observed.skills),
    toolSettings: projectObservedToolSettings(observed.toolSettings),
    ...(mcp ? { mcp } : {}),
  };
  return {
    findings,
    ...(findings.length === 0 && hasNonEmptyTooling(candidate) ? { verified: candidate } : {}),
    expectedExtraProviders: [...new Set(expectedExtraProviders)],
    droppedPolicyKeys,
  };
}

export function verifyAgentTooling(snapshot: QualifiedExportSnapshot): AgentToolingVerification {
  const providersByName = new Map(
    (snapshot.mcpProviders ?? []).map((provider) => [provider.name, provider]),
  );
  const { gateways, findings: gatewayFindings } = normalizedHermesToolGateways(snapshot.registry);
  const hermesAttachment = verifyHermesGatewayProviderAttachment(
    snapshot,
    gateways,
    providersByName,
  );
  const findings: ExportFinding[] = [...gatewayFindings, ...hermesAttachment.findings];
  const expectedExtraProviders = [...hermesAttachment.providerNames];
  const observed = snapshot.agentTooling;
  if (!observed || findings.length > 0) {
    return { findings, expectedExtraProviders, droppedPolicyKeys: [] };
  }
  const isDeepAgents = snapshot.registry?.agent === "langchain-deepagents-code";
  const skillFindings = isDeepAgents ? [] : validateEnabledSkills(observed.skills.enabledSkills);
  if (skillFindings.length > 0) {
    return {
      findings: [...findings, ...skillFindings],
      expectedExtraProviders,
      droppedPolicyKeys: [],
    };
  }
  const mcpResult = verifyObservedMcp(snapshot, observed, providersByName, isDeepAgents);
  return finalizeToolingVerification(
    observed,
    isDeepAgents,
    [...findings, ...mcpResult.findings],
    [...expectedExtraProviders, ...mcpResult.expectedExtraProviders],
    mcpResult.mcp,
    mcpResult.droppedPolicyKeys,
  );
}
