// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import { isValidNemoClawBoundedText } from "../../config/model";
import {
  HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
  HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV,
  deriveHermesToolGatewayProviderName,
  isHermesToolGatewayPreset,
  type HermesToolGatewayPreset,
} from "../mcp-credential-target";
import type {
  ExportFinding,
  ExportSourceFailureCategory,
  ObservedExportRegistry,
  QualifiedExportSnapshot,
} from "./export-evidence";
import type {
  ObservedExportAgentTooling,
  ObservedExportMcpProvider,
  VerifiedExportAgentTooling,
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
  return hasNonEmptySkills(tooling.skills) || hasNonEmptyToolSettings(tooling.toolSettings);
}

export interface AgentToolingVerification {
  readonly verified?: VerifiedExportAgentTooling;
  readonly findings: readonly ExportFinding[];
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
      .sort((a, b) => a.path.localeCompare(b.path)),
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
  if (!observed || findings.length > 0) return { findings, expectedExtraProviders };
  const candidate: VerifiedExportAgentTooling = {
    skills: projectObservedSkills(observed.skills),
    toolSettings: projectObservedToolSettings(observed.toolSettings),
  };
  return {
    findings,
    ...(hasNonEmptyTooling(candidate) ? { verified: candidate } : {}),
    expectedExtraProviders,
  };
}
