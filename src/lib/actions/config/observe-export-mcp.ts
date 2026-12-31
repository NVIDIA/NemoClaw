// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import YAML from "yaml";
import { isV1Alpha1ExportName } from "../../config/v1alpha1-export";
import {
  V1_CONFIGURING_MCP_SERVERS_URL,
  type ObservedExportMcpBridge,
  type ObservedExportMcpState,
  type ObservedOmittedMcpServer,
} from "../../domain/config/export-tooling-evidence";
import type { SandboxEntry } from "../../state/registry/types";
import type { McpSourceEntry } from "../sandbox/mcp-bridge-contracts";
import {
  MCP_BRIDGE_ALLOWED_METHODS,
  buildMcpBridgePolicyKey,
} from "../sandbox/mcp-bridge-policy-render";
import { getMcpProviderInspectionRuntimeSelection } from "../sandbox/mcp-bridge-provider";
import {
  inspectAgentMcpSources,
  joinMcpEntriesToOpenShell,
  type McpSourceObservationDeadline,
} from "../sandbox/mcp-bridge-source";
import { buildMcpBridgeProviderName } from "../sandbox/mcp-bridge-validation";

export interface LiveExportMcpObserveInput {
  readonly entry: Readonly<SandboxEntry>;
  readonly gatewayName: string;
  readonly policyDocument: string;
  readonly providerNames: readonly string[];
  readonly deadlineMs: number;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeIntegrationSlug(server: string): string {
  if (isV1Alpha1ExportName(server)) return server;
  return (server as string).toLowerCase().replace(/_/gu, "-");
}

function parsePolicyNetworks(policyDocument: string): Record<string, unknown> {
  try {
    const parsed = YAML.parse(policyDocument);
    return isObjectRecord(parsed) && isObjectRecord(parsed.network_policies)
      ? parsed.network_policies
      : {};
  } catch {
    return {};
  }
}

function findMcpPolicyEndpoint(
  networks: Record<string, unknown>,
  policyKey: string,
): Record<string, unknown> | null {
  const rule = networks[policyKey];
  if (!isObjectRecord(rule) || !Array.isArray(rule.endpoints)) return null;
  return (
    rule.endpoints.find(
      (ep): ep is Record<string, unknown> => isObjectRecord(ep) && ep.protocol === "mcp",
    ) ?? null
  );
}

function extractAllowedMethods(endpoint: Record<string, unknown> | null): readonly string[] {
  if (!endpoint || !Array.isArray(endpoint.rules) || endpoint.rules.length === 0) {
    return [...MCP_BRIDGE_ALLOWED_METHODS];
  }
  const methods: string[] = [];
  for (const rule of endpoint.rules) {
    if (!isObjectRecord(rule) || !isObjectRecord(rule.allow)) return [];
    const allowKeys = Object.keys(rule.allow);
    if (
      allowKeys.length !== 1 ||
      allowKeys[0] !== "method" ||
      typeof rule.allow.method !== "string"
    ) {
      return [];
    }
    methods.push(rule.allow.method);
  }
  return methods;
}

function nativeSourceField(agent: string | null | undefined, server: string): string {
  return agent === "hermes" ? `mcp_servers.${server}` : `mcp.servers.${server}`;
}

function legacySourceField(agent: string | null | undefined, server: string): string {
  return agent === "langchain-deepagents-code"
    ? `.nemoclaw-mcp.json.${server}`
    : `mcporter.mcpServers.${server}`;
}

function isManagedBridgeEntry(
  joined: McpSourceEntry,
  mcpEndpoint: Record<string, unknown> | null,
  attachedProviders: ReadonlySet<string>,
  expectedProviderName: string,
): boolean {
  return (
    joined.env.length === 1 ||
    mcpEndpoint !== null ||
    Boolean(joined.providerName) ||
    attachedProviders.has(expectedProviderName)
  );
}

function optionalBridgeMetadata(
  entry: McpSourceEntry,
): Pick<ObservedExportMcpBridge, "providerId" | "trustedPrivateHost" | "policyConflict"> {
  return {
    ...(entry.providerId ? { providerId: entry.providerId } : {}),
    ...(entry.trustedPrivateHost ? { trustedPrivateHost: entry.trustedPrivateHost } : {}),
    ...(entry.policyConflict ? { policyConflict: entry.policyConflict } : {}),
  };
}

function buildObservedBridge(
  server: string,
  entry: McpSourceEntry,
  providerName: string,
  policyKey: string,
  mcpEndpoint: Record<string, unknown> | null,
): ObservedExportMcpBridge {
  const mcpSection = isObjectRecord(mcpEndpoint?.mcp) ? mcpEndpoint.mcp : null;
  const hasAllowedIps =
    Array.isArray(mcpEndpoint?.allowed_ips) && mcpEndpoint.allowed_ips.length > 0;
  return {
    server,
    integrationName: normalizeIntegrationSlug(server),
    url: entry.url,
    credentialEnv: entry.env[0] ?? "",
    providerName,
    policyKey,
    allowedMethods: extractAllowedMethods(mcpEndpoint),
    hasAllowedIps,
    hasMaxBodyBytes: typeof mcpSection?.max_body_bytes === "number",
    denyTools: [...(entry.denyTools ?? [])],
    ...optionalBridgeMetadata(entry),
  };
}

function buildLegacyOmissions(
  agent: string | null | undefined,
  legacyEntries: Readonly<Record<string, McpSourceEntry>>,
): ObservedOmittedMcpServer[] {
  return Object.keys(legacyEntries)
    .sort()
    .map((server) => ({
      server,
      sourceField: legacySourceField(agent, server),
      reason: `legacy MCP entry is not carried over; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`,
    }));
}

interface JoinedMcpAccumulator {
  readonly bridges: ObservedExportMcpBridge[];
  readonly omitted: ObservedOmittedMcpServer[];
  readonly omittedProviderNames: string[];
  readonly omittedPolicyKeys: string[];
}

function classifyJoinedEntry(
  input: LiveExportMcpObserveInput,
  networks: Record<string, unknown>,
  attachedProviders: ReadonlySet<string>,
  server: string,
  entry: McpSourceEntry,
  acc: JoinedMcpAccumulator,
): void {
  const policyKey = buildMcpBridgePolicyKey(server);
  const providerName = entry.providerName ?? buildMcpBridgeProviderName(input.entry.name, server);
  const mcpEndpoint = findMcpPolicyEndpoint(networks, policyKey);

  if (input.entry.agent === "langchain-deepagents-code") {
    acc.omitted.push({
      server,
      sourceField: `.mcp.json.${server}`,
      reason: `Deep Agents MCP export is omitted; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`,
    });
    if (attachedProviders.has(providerName)) acc.omittedProviderNames.push(providerName);
    if (policyKey in networks) acc.omittedPolicyKeys.push(policyKey);
    return;
  }

  if (!isManagedBridgeEntry(entry, mcpEndpoint, attachedProviders, providerName)) {
    acc.omitted.push({
      server,
      sourceField: nativeSourceField(input.entry.agent, server),
      reason: `not managed by \`nemoclaw <sandbox> mcp add\`; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`,
    });
    return;
  }

  acc.bridges.push(buildObservedBridge(server, entry, providerName, policyKey, mcpEndpoint));
}

function collectJoinedMcpState(
  input: LiveExportMcpObserveInput,
  joined: Readonly<Record<string, McpSourceEntry>>,
  legacyOmissions: ObservedOmittedMcpServer[],
): ObservedExportMcpState {
  const networks = parsePolicyNetworks(input.policyDocument);
  const attachedProviders = new Set(input.providerNames);
  const acc: JoinedMcpAccumulator = {
    bridges: [],
    omitted: [...legacyOmissions],
    omittedProviderNames: [],
    omittedPolicyKeys: [],
  };

  for (const server of Object.keys(joined).sort()) {
    classifyJoinedEntry(input, networks, attachedProviders, server, joined[server]!, acc);
  }

  return {
    bridges: acc.bridges,
    omitted: acc.omitted,
    ...(acc.omittedProviderNames.length > 0
      ? { omittedProviderNames: acc.omittedProviderNames }
      : {}),
    ...(acc.omittedPolicyKeys.length > 0 ? { omittedPolicyKeys: acc.omittedPolicyKeys } : {}),
  };
}

/**
 * Observe sandbox MCP configuration by reusing `inspectAgentMcpSources` and
 * `joinMcpEntriesToOpenShell` from `mcp-bridge-source.ts`.
 */
export async function observeLiveExportMcp(
  input: LiveExportMcpObserveInput,
): Promise<ObservedExportMcpState | undefined> {
  const deadline: McpSourceObservationDeadline = { deadlineMs: input.deadlineMs };
  const sandbox: SandboxEntry = { ...input.entry };
  const runtimeSelection = getMcpProviderInspectionRuntimeSelection(sandbox, {
    observationOnly: true,
  });
  const sources = await inspectAgentMcpSources(sandbox, runtimeSelection, deadline);
  const hasNative = Object.keys(sources.native).length > 0;
  const hasLegacy = Object.keys(sources.legacy).length > 0;
  if (!hasNative && !hasLegacy) return undefined;

  const joined = hasNative
    ? await joinMcpEntriesToOpenShell(
        sandbox,
        sources.native,
        runtimeSelection,
        "inspect MCP servers for config export",
        deadline,
      )
    : {};
  return collectJoinedMcpState(
    input,
    joined,
    buildLegacyOmissions(input.entry.agent, sources.legacy),
  );
}
