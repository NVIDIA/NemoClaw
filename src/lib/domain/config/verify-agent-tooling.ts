// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import { isValidNemoClawBoundedText } from "../../config/model";
import {
  HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
  HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV,
  deriveHermesToolGatewayProviderName,
  type HermesToolGatewayPreset,
} from "../mcp-credential-target";
import {
  normalizedHermesToolGateways,
  type ExportFinding,
  type ExportSourceFailureCategory,
  type QualifiedExportSnapshot,
} from "./export-evidence";
import type {
  ObservedExportAgentTooling,
  ObservedExportMcpProvider,
  VerifiedExportAgentTooling,
} from "./export-tooling-evidence";

const SAFE_EXPORT_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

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
  const isDeepAgents = snapshot.registry?.agent === "langchain-deepagents-code";
  if (!isDeepAgents) {
    const skillFindings = validateEnabledSkills(observed.skills.enabledSkills);
    if (skillFindings.length > 0) {
      return { findings: [...findings, ...skillFindings], expectedExtraProviders };
    }
  }
  const candidate: VerifiedExportAgentTooling = {
    skills: isDeepAgents ? EMPTY_VERIFIED_SKILLS : projectObservedSkills(observed.skills),
    toolSettings: projectObservedToolSettings(observed.toolSettings),
  };
  return {
    findings,
    ...(hasNonEmptyTooling(candidate) ? { verified: candidate } : {}),
    expectedExtraProviders,
  };
}
