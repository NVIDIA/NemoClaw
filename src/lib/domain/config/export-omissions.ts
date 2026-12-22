// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { NemoClawConfigDocumentUid } from "../../config/model";
import type { VerifiedExportSource } from "./export-evidence";
import type {
  VerifiedExportAgentTooling,
  VerifiedRemoteMcpServer,
  VerifiedStdioMcpServer,
} from "./export-tooling-evidence";
import {
  IMAGE_POLICY_SECTIONS,
  isOpenShellProviderRule,
  migratedMcpPolicyKeys,
  OLLAMA_SERVICE_NAME,
  OPENCLAW_SEARCH_PLUGIN_MOUNT,
  openClawSearchPluginVolume,
  VLLM_SERVICE_NAME,
} from "./export-document";

/** A JSON value from the V0 source that is safe to repeat in the export report. */
export type ExportOmissionValue =
  | string
  | number
  | boolean
  | readonly ExportOmissionValue[]
  | { readonly [key: string]: ExportOmissionValue | undefined };

/** One source setting the v1 export leaves out or replaces because v1 has no equivalent. */
export interface ExportOmission {
  /** The v0 source setting, as named in the sandbox's configuration. */
  readonly field: string;
  readonly kind: "omitted" | "placeholder" | "changed" | "review";
  readonly message: string;
  /** The V0 value, when it is safe to repeat. Never a credential. */
  readonly value?: ExportOmissionValue;
  /** For `changed` entries: the V0 value and its exported spelling (`null` means omitted). */
  readonly before?: string;
  readonly after?: string | null;
}

const omitted = (field: string, why: string, value?: ExportOmission["value"]): ExportOmission => ({
  field,
  kind: "omitted",
  message: `${field} is not included in the exported YAML: ${why}`,
  ...(value === undefined ? {} : { value }),
});

function tuningOmissions(source: VerifiedExportSource): ExportOmission[] {
  const overrides = "overrides" in source.inference ? source.inference.overrides : undefined;
  // The Ollama review entry reports the Hermes context window that the daemon must serve.
  const daemonContext = source.agent === "hermes" && hasOllamaServing(source);
  const found = (["contextWindow", "reasoning", "reasoningEffort"] as const)
    .filter((key) => overrides?.[key] !== undefined)
    .filter((key) => !(daemonContext && key === "contextWindow"))
    .map((key) =>
      omitted(`inference.${key}`, "v1 route overrides do not accept it.", overrides?.[key]),
    );
  if (source.execution?.heartbeatEvery !== undefined) {
    found.push(
      omitted(
        "execution.heartbeatEvery",
        "v1 has no equivalent setting.",
        source.execution.heartbeatEvery,
      ),
    );
  }
  if (hasOllamaServing(source)) {
    found.push(...ollamaOmissions(source));
  }
  return found;
}

type VerifiedOllamaInference = Extract<
  VerifiedExportSource["inference"],
  { provider: "ollama-local" }
>;

function hasOllamaServing(
  source: VerifiedExportSource,
): source is VerifiedExportSource & { inference: VerifiedOllamaInference } {
  return "serving" in source.inference && source.inference.serving.backend === "ollama";
}

function ollamaOmissions(
  source: VerifiedExportSource & { inference: VerifiedOllamaInference },
): ExportOmission[] {
  const service = `services.${OLLAMA_SERVICE_NAME}`;
  const { daemon, proxy, model } = source.inference.serving;
  const contextWindow =
    source.agent === "hermes" ? source.inference.overrides?.contextWindow : undefined;
  const context =
    contextWindow === undefined
      ? ""
      : ` Hermes reads its context window from the daemon: keep it serving at least ${contextWindow} tokens, which Classic sets with OLLAMA_CONTEXT_LENGTH.`;
  return [
    {
      field: `${service}.upstream`,
      kind: "review",
      message:
        "v1 manages only the Ollama proxy. Keep the Ollama daemon running and the pinned model installed after you retire Classic. `nemoclaw uninstall --delete-models` deletes the model, and the v1 proxy then refuses every request." +
        context,
      value: {
        daemonPort: daemon.hostPort,
        model: model.servedName,
        digest: model.digest,
        ...(contextWindow === undefined ? {} : { contextWindow }),
      },
    },
    {
      field: `${service}.endpoint`,
      kind: "review",
      message:
        "The proxy port is the Classic Ollama auth proxy port. Choose a free port while Classic still runs on the destination host.",
      value: proxy.hostPort,
    },
  ];
}

function harnessOmissions(source: VerifiedExportSource): ExportOmission[] {
  const found: ExportOmission[] = [];
  if (source.proxy !== undefined) {
    found.push(
      omitted("proxy", "v1 has no sandbox proxy setting.", {
        host: source.proxy.host,
        port: source.proxy.port,
      }),
    );
  }
  if (source.observability !== undefined) {
    found.push(
      omitted(
        "observability",
        "no confirmed v1 equivalent (v1 has an opaque harness.telemetry section, but its mapping from v0 OTLP settings is unverified).",
        source.observability,
      ),
    );
  }
  if (source.agent === "langchain-deepagents-code" && source.tools?.disclosure === "progressive") {
    found.push(
      omitted(
        "tools.disclosure",
        "nvidia.fabric.langchain.deepagents has no tool-search setting in its Fabric adapter schema; v1 presents Deep Agents tools directly unless custom middleware is provided in a derived image.",
        source.tools.disclosure,
      ),
    );
  }
  if (source.tools?.enabledGateways && source.tools.enabledGateways.length > 0) {
    found.push(
      omitted(
        "tools.enabledGateways",
        "Agent Configs has no Nous tool-gateway broker. Configure equivalent api integrations, MCP servers, or plugins on the destination deployment.",
        source.tools.enabledGateways,
      ),
    );
  }
  return found;
}

function skillOmissions(skills: VerifiedExportAgentTooling["skills"]): ExportOmission[] {
  const found: ExportOmission[] = [];
  if (skills.enabledSkills.length > 0 || skills.configuredFolders.length > 0) {
    found.push({
      field: "skills.directories",
      kind: "review",
      message:
        "skills.directories references user-supplied skill files in the V0 sandbox that export does not copy. Mount a volume or build a derived v1 image providing these paths, or update agent.skills.directories to match the destination mount target.",
      value: {
        ...(skills.configuredFolders.length > 0 ? { folders: skills.configuredFolders } : {}),
        skills: skills.enabledSkills.map((entry) => ({
          name: entry.name,
          path: entry.path,
          files: entry.files,
        })),
      },
    });
  }
  for (const unresolved of skills.unresolvedDirectories) {
    found.push(
      omitted(
        unresolved.field,
        `${unresolved.reason}; mount a prepared directory at an absolute sandbox path and add it to agent.skills.directories.`,
        unresolved.path,
      ),
    );
  }
  for (const disabled of skills.disabledSkills) {
    found.push(
      omitted(
        disabled.field,
        "disabled skills are left out of agent.skills.directories.",
        disabled.name,
      ),
    );
  }
  if (skills.unsupportedBundledReason) {
    found.push(omitted("skills.bundled", skills.unsupportedBundledReason));
  }
  return found;
}

function remoteMcpServerMessage(server: VerifiedRemoteMcpServer): string {
  if (server.credential) {
    return `${server.sourceField} connects to an externally operated MCP service. Export the host variable referenced by spec.integrations.${server.credential.integrationName} and verify service reachability and adapter limits.`;
  }
  if (!server.networkGranted) {
    return `${server.sourceField} connects to an externally operated MCP service with no matching rule in network_policies. Ensure the service is running and add a network grant or explicit policy rule for its host and port.`;
  }
  return `${server.sourceField} connects to an externally operated MCP service. Ensure the service is running and reachable from the destination deployment.`;
}

function remoteMcpEntries(server: VerifiedRemoteMcpServer): ExportOmission[] {
  const found: ExportOmission[] = [
    {
      field: server.sourceField,
      kind: "review",
      message: remoteMcpServerMessage(server),
      value: {
        endpoint: server.url,
        networkGranted: server.networkGranted,
        transport: server.transport,
        ...(server.credential ? { integration: server.credential.integrationName } : {}),
      },
    },
  ];
  if (server.migratedBridgePolicyKey && server.credential) {
    found.push({
      field: `network_policies.${server.migratedBridgePolicyKey}`,
      kind: "changed",
      before: "mcp_bridge",
      after: `spec.integrations.${server.credential.integrationName}`,
      message: `network_policies.${server.migratedBridgePolicyKey}: V0 OpenShell MCP bridge policy and provider binding are migrated to spec.integrations.${server.credential.integrationName} so v1 keeps a single authorization authority.`,
    });
  }
  if (server.omittedHeadersCount > 0) {
    found.push(
      omitted(
        `${server.sourceField}.headers`,
        "literal authentication headers were left out; declare an api integration with a host environment reference and a custom_headers placeholder.",
        { omittedCount: server.omittedHeadersCount },
      ),
    );
  }
  if (server.oauthOmitted) {
    found.push(
      omitted(
        `${server.sourceField}.oauth`,
        "V0 MCP OAuth state is not portable; configure supported Fabric MCP authentication or an OpenShell OAuth-refresh provider on v1.",
      ),
    );
  }
  return found;
}

function stdioMcpEntries(server: VerifiedStdioMcpServer): ExportOmission[] {
  const found: ExportOmission[] = [
    {
      field: server.sourceField,
      kind: "review",
      message: `${server.sourceField} runs a local stdio MCP server. Package its executable, referenced files, and dependencies in a derived v1 image or mount them on a volume.`,
      value: {
        command: server.command,
        files: server.requiredFiles,
        ...(server.missingFiles.length > 0 ? { missingFiles: server.missingFiles } : {}),
      },
    },
  ];
  if (server.omittedEnvCount > 0) {
    found.push(
      omitted(
        `${server.sourceField}.env`,
        "sensitive stdio environment entries were left out; supply required runtime variables in the destination deployment.",
        { omittedCount: server.omittedEnvCount },
      ),
    );
  }
  return found;
}

function mcpOmissions(mcp: VerifiedExportAgentTooling["mcp"]): ExportOmission[] {
  const found: ExportOmission[] = [];
  for (const server of mcp.servers) {
    if (server.kind === "remote") found.push(...remoteMcpEntries(server));
    else found.push(...stdioMcpEntries(server));
  }
  for (const server of mcp.omittedServers) {
    found.push(
      omitted(server.sourceField, server.reason, {
        transport: server.transport,
        ...(server.endpoint ? { endpoint: server.endpoint } : {}),
      }),
    );
  }
  return found;
}

function toolAndPluginOmissions(
  toolSettings: VerifiedExportAgentTooling["toolSettings"],
): ExportOmission[] {
  const found: ExportOmission[] = [];
  for (const entry of toolSettings.omittedToolSettings) {
    found.push(omitted(entry.field, entry.reason));
  }
  for (const plugin of toolSettings.omittedPlugins) {
    found.push(
      omitted(plugin.sourceField, plugin.reason, {
        id: plugin.id,
        ...(plugin.path ? { path: plugin.path } : {}),
      }),
    );
  }
  return found;
}

function agentToolingOmissions(source: VerifiedExportSource): ExportOmission[] {
  if (!source.agentTooling) return [];
  return [
    ...skillOmissions(source.agentTooling.skills),
    ...mcpOmissions(source.agentTooling.mcp),
    ...toolAndPluginOmissions(source.agentTooling.toolSettings),
  ];
}

/** Which destination images the export took from the release's `version-pins.json`. */
export interface ExportImagePins {
  readonly agentImage: boolean;
  readonly ollamaProxyImage: boolean;
}

const NO_IMAGE_PINS: ExportImagePins = { agentImage: false, ollamaProxyImage: false };

function serviceImageOmission(backend: "ollama" | "vllm", pins: ExportImagePins): ExportOmission[] {
  if (backend === "vllm") {
    const field = `services.${VLLM_SERVICE_NAME}.image`;
    return [
      {
        field,
        kind: "placeholder",
        message: `${field} is a placeholder: v0 has no v1 vLLM service image. Replace it with a v1 service image digest.`,
      },
    ];
  }
  if (pins.ollamaProxyImage) return [];
  const field = `services.${OLLAMA_SERVICE_NAME}.image`;
  return [
    {
      field,
      kind: "placeholder",
      message: `${field} is a placeholder: automatic lookup found no Agent Configs ollama-proxy image pin. Replace it with the ollama-proxy image reference and digest from the release's version-pins.json.`,
    },
  ];
}

function fabricImageOmissions(
  source: VerifiedExportSource,
  pins: ExportImagePins,
): ExportOmission[] {
  const found: ExportOmission[] = [];
  if (source.agent !== "langchain-deepagents-code") {
    found.push(
      omitted(
        "interfaces",
        "no confirmed v1 equivalent: v0 interface ports and v1 interface ports are not known to mean the same thing.",
        source.interfaces,
      ),
    );
  }
  if ("serving" in source.inference) {
    found.push(...serviceImageOmission(source.inference.serving.backend, pins));
  }
  if (!pins.agentImage) {
    found.push({
      field: "image.ref",
      kind: "placeholder",
      message:
        "Automatic lookup found no Agent Configs image pin for image.ref. Replace the placeholder with the full image reference and digest for your adapter from the release's version-pins.json.",
    });
  }
  return found;
}

/**
 * OpenClaw search needs operator work that the YAML cannot do, and v1 cannot pin its provider.
 * Hermes needs neither: its image has the Tavily client, and Tavily comes first in its own order.
 */
function openClawSearchReview(
  source: VerifiedExportSource,
  documentUid: NemoClawConfigDocumentUid,
): ExportOmission[] {
  if (source.agent !== "openclaw" || source.webSearch === undefined) return [];
  const { provider } = source.webSearch;
  const label = provider === "brave" ? "Brave" : "Tavily";
  return [
    {
      field: "webSearch",
      kind: "review",
      message: `v1's OpenClaw image doesn't include the ${label} search plugin, so the export loads it from the ${openClawSearchPluginVolume(documentUid)} volume at ${OPENCLAW_SEARCH_PLUGIN_MOUNT}/${provider}. Before apply, create that volume with the sandbox-attachable labels for the workspace that plan reports, fill it with @openclaw/${provider}-plugin at the image's OpenClaw version, and check that the sandbox's filesystem policy allows reading ${OPENCLAW_SEARCH_PLUGIN_MOUNT}.`,
    },
    {
      field: "webSearch.provider",
      kind: "review",
      message: `v1 cannot pin the search provider: Fabric's OpenClaw adapter doesn't accept tools.web.search.provider, so OpenClaw searches with the first provider whose key it finds. Keep ${label} the agent's only search key${provider === "tavily" ? "; a Gemini, xAI, or MiniMax key would come first" : ""}.`,
    },
  ];
}

function endpointMarkers(source: VerifiedExportSource): {
  readonly tls: Set<unknown>;
  readonly hasCredentialBinding: boolean;
} {
  const dropped = migratedMcpPolicyKeys(source);
  const networks = (source.policy as { network_policies?: Record<string, { endpoints?: unknown }> })
    .network_policies;
  const tls = new Set<unknown>();
  let hasCredentialBinding = false;
  for (const [name, network] of Object.entries(networks ?? {})) {
    // Provider-composed and migrated MCP bridge entries are not exported, so their markers are not changed.
    if (isOpenShellProviderRule(name) || dropped.has(name)) continue;
    for (const endpoint of Array.isArray(network.endpoints) ? network.endpoints : []) {
      const record = endpoint as { tls?: unknown; credential_binding?: unknown };
      tls.add(record.tls);
      if (record.credential_binding !== undefined) hasCredentialBinding = true;
    }
  }
  return { tls, hasCredentialBinding };
}

function providerRuleOmissions(source: VerifiedExportSource): ExportOmission[] {
  const networks = (source.policy as { network_policies?: Record<string, unknown> })
    .network_policies;
  return Object.keys(networks ?? {})
    .filter(isOpenShellProviderRule)
    .map((name) =>
      omitted(
        `network_policies.${name}`,
        "OpenShell composed it from a provider attached to the source sandbox. OpenShell rejects that reserved prefix in a submitted policy and builds the entry again for each provider the destination attaches.",
      ),
    );
}

function imagePolicyOmissions(source: VerifiedExportSource): ExportOmission[] {
  const policy = source.policy as Record<string, ExportOmissionValue | undefined>;
  return IMAGE_POLICY_SECTIONS.filter((section) => policy[section] !== undefined).map((section) =>
    omitted(
      `network.policy.explicit.${section}`,
      "it describes the V0 image, and the v1 image has its own user and paths. v1 applies OpenShell defaults to sections an explicit policy omits.",
      policy[section],
    ),
  );
}

function binaryReview(source: VerifiedExportSource): ExportOmission[] {
  const dropped = migratedMcpPolicyKeys(source);
  const networks = (
    source.policy as {
      network_policies?: Record<string, { endpoints?: unknown; binaries?: unknown }>;
    }
  ).network_policies;
  const paths = new Set<string>();
  for (const [name, network] of Object.entries(networks ?? {})) {
    if (isOpenShellProviderRule(name) || dropped.has(name) || !Array.isArray(network.binaries)) {
      continue;
    }
    for (const binary of network.binaries) {
      const path = (binary as { path?: unknown }).path;
      if (typeof path === "string") paths.add(path);
    }
  }
  if (paths.size === 0) return [];
  const field = "network_policies[].binaries";
  return [
    {
      field,
      kind: "review",
      message: `${field} are executable paths in the V0 image. Check that each exists in the v1 image, or replace it.`,
      value: [...paths].sort(),
    },
  ];
}

function policyChanges(source: VerifiedExportSource): ExportOmission[] {
  const { tls, hasCredentialBinding } = endpointMarkers(source);
  const tlsField = "network_policies[].endpoints[].tls";
  return [
    ...(hasCredentialBinding
      ? [
          {
            field: "network_policies[].endpoints[].credential_binding",
            kind: "changed" as const,
            before: "provider",
            after: null,
            message:
              "network_policies[].endpoints[].credential_binding: V0 static MCP provider bindings are omitted from explicit policy because v1 binds endpoint credentials through spec.integrations.",
          },
        ]
      : []),
    ...(tls.has("passthrough")
      ? [
          {
            field: tlsField,
            kind: "changed" as const,
            before: "passthrough",
            after: "skip",
            message: `${tlsField}: passthrough is written as skip, the v1 name for a raw TLS tunnel.`,
          },
        ]
      : []),
    ...(tls.has("terminate")
      ? [
          {
            field: tlsField,
            kind: "changed" as const,
            before: "terminate",
            after: null,
            message: `${tlsField}: terminate is written by omitting tls, which is v1's automatic TLS termination.`,
          },
        ]
      : []),
  ];
}

/**
 * The single collection point for what the export does not carry over. The command prints one
 * warning per entry, and a structured report can read the same list. `changed` entries are
 * values the export rewrote to their v1 spelling.
 */
export function exportOmissions(
  source: VerifiedExportSource,
  documentUid: NemoClawConfigDocumentUid,
  pins: ExportImagePins = NO_IMAGE_PINS,
): readonly ExportOmission[] {
  return [
    ...harnessOmissions(source),
    ...agentToolingOmissions(source),
    ...tuningOmissions(source),
    ...fabricImageOmissions(source, pins),
    ...openClawSearchReview(source, documentUid),
    ...imagePolicyOmissions(source),
    ...providerRuleOmissions(source),
    ...binaryReview(source),
    ...policyChanges(source),
  ];
}
