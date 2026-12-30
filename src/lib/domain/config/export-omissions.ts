// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { NemoClawConfigDocumentUid } from "../../config/model";
import type { VerifiedExportSource } from "./export-evidence";
import {
  V1_GIB_BYTES,
  V1_LLAMA_CPP_SERVING_MAX,
  V1_VLLM_SERVING_MAX,
  v1ContainerMemoryLimitGiB,
  v1LlamaCppGpuBudgetGiB,
} from "../../config/v1alpha1-export";
import type { VerifiedExportAgentTooling } from "./export-tooling-evidence";
import type { MessagingExport } from "./export-messaging-document";
import {
  EXPORTED_SKILLS_MOUNT_TARGET,
  exportedExplicitPolicy,
  IMAGE_POLICY_SECTIONS,
  isOpenShellProviderRule,
  LLAMA_CPP_SERVICE_NAME,
  OLLAMA_SERVICE_NAME,
  OPENCLAW_PLUGIN_MOUNT,
  openClawPluginVolume,
  VLLM_SERVICE_NAME,
} from "./export-document";
import { mapExportInterfaces } from "./export-interfaces";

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
  if ("serving" in source.inference && source.inference.serving.backend === "vllm") {
    found.push(...vllmOmissions(source.inference.serving));
  }
  if ("serving" in source.inference && source.inference.serving.backend === "llamaCpp") {
    found.push(...llamaCppOmissions(source.inference.serving));
  }
  if (hasOllamaServing(source)) {
    found.push(...ollamaOmissions(source));
  }
  return found;
}

type VerifiedLlamaCppServing = Extract<
  VerifiedExportSource["inference"],
  { provider: "llama-cpp-local" }
>["serving"];

function llamaCppOmissions(serving: VerifiedLlamaCppServing): ExportOmission[] {
  const service = `services.${LLAMA_CPP_SERVICE_NAME}`;
  const found: ExportOmission[] = [];
  for (const name of Object.keys(
    V1_LLAMA_CPP_SERVING_MAX,
  ) as (keyof typeof V1_LLAMA_CPP_SERVING_MAX)[]) {
    const value = serving.settings[name];
    const limit = V1_LLAMA_CPP_SERVING_MAX[name];
    if (value > limit) {
      found.push({
        field: `${service}.serving.${name}`,
        kind: "changed",
        before: String(value),
        after: String(limit),
        message: `The v1 export caps ${name} at ${limit}.`,
      });
    }
  }
  found.push({
    field: `${service}.hardware`,
    kind: "review",
    message:
      "Classic sets no minimum GPU compute capability or memory for this profile, so the export took them from GPU 0, which the Classic runtime uses. Lower them if the destination GPU is smaller and you have checked that it serves this model and context.",
    value: serving.hardware,
  });
  if (serving.gpuDevices) {
    found.push({
      field: `${service}.container.gpuDevices`,
      kind: "review",
      message: "Verify the GPU index on the destination host.",
      value: serving.gpuDevices,
    });
  }
  const { memoryBytes, writableStorageBytes, pidsLimit } = serving.resources;
  const memoryLimitGiB = v1ContainerMemoryLimitGiB(memoryBytes);
  if (memoryLimitGiB * V1_GIB_BYTES !== memoryBytes) {
    found.push({
      field: `${service}.container.memoryLimitGiB`,
      kind: "changed",
      before: String(memoryBytes),
      after: String(memoryLimitGiB),
      message: "v1 sets the container memory limit in whole GiB, so the export rounds it up.",
    });
  }
  found.push(
    {
      field: `${service}.memory.gpuMemoryGiB`,
      kind: "review",
      message:
        "Classic sets no GPU memory budget. The export uses the smallest one that v1 accepts for this GGUF: its size plus v1's 2 GiB runtime reserve. v1 starts the service only when the GPU has this much memory free, so stop the Classic runtime first on the same host, and when the host has hostReserveGiB (32 GiB by default) plus 20 GiB of memory available. Raise the budget if the context needs more on the destination GPU.",
      value: v1LlamaCppGpuBudgetGiB(serving.model.sizeBytes),
    },
    omitted(
      `${service}.resources`,
      "v1 has no writable-storage or PID limit for a llama.cpp service.",
      { writableStorageBytes, pidsLimit },
    ),
  );
  return found;
}

type VerifiedVllmServing = Extract<
  Extract<VerifiedExportSource["inference"], { provider: "vllm-local" }>["serving"],
  { backend: "vllm" }
>;

function vllmOmissions(serving: VerifiedVllmServing): ExportOmission[] {
  const { settings, hardware, unmappedArguments, mediaLimits } = serving;
  const service = `services.${VLLM_SERVICE_NAME}`;
  const found: ExportOmission[] = [];
  if (settings.speculativeTokens > 0) {
    found.push({
      field: `${service}.serving.speculativeTokens`,
      kind: "changed",
      before: String(settings.speculativeTokens),
      after: "0",
      message:
        "The v1 export turns off MTP. Enabling MTP requires a compatible v1 recipe and runtime image.",
    });
  }
  for (const name of Object.keys(V1_VLLM_SERVING_MAX) as (keyof typeof V1_VLLM_SERVING_MAX)[]) {
    const value = settings[name];
    const limit = V1_VLLM_SERVING_MAX[name];
    if (value !== undefined && value > limit) {
      found.push({
        field: `${service}.serving.${name}`,
        kind: "changed",
        before: String(value),
        after: String(limit),
        message: `The v1 export caps ${name} at ${limit}.`,
      });
    }
  }
  if (!("minGpuMemoryBytes" in hardware)) {
    found.push(
      omitted(
        `${service}.memory.gpuMemoryUtilization`,
        "v1 uses its hardware profile memory policy.",
        settings.gpuMemoryUtilization,
      ),
    );
  }
  if (serving.container.gpuDevices) {
    found.push({
      field: `${service}.container.gpuDevices`,
      kind: "review",
      message: "Verify the GPU index on the destination host.",
      value: serving.container.gpuDevices,
    });
  }
  for (const flag of unmappedArguments) {
    found.push(
      omitted(
        `${service}.serving.${flag}`,
        "v1 has no equivalent setting in this service form.",
        flag === "--limit-mm-per-prompt" ? mediaLimits : undefined,
      ),
    );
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

function hostMountOmissions(source: VerifiedExportSource): ExportOmission[] {
  if (source.hostMounts === undefined) return [];
  return [
    omitted(
      "hostMounts",
      "by default, OpenShell mounts only approved volumes or PVCs into a v1 sandbox, not host directories. Ask the platform operator for storage that holds these files, mounted read-only at each target.",
      source.hostMounts,
    ),
  ];
}

/** Which destination images the export took from the release's `version-pins.json`. */
export interface ExportImagePins {
  readonly agentImage: boolean;
  readonly ollamaProxyImage: boolean;
  readonly vllmImage: boolean;
  readonly llamaCppImage: boolean;
}

const NO_IMAGE_PINS: ExportImagePins = {
  agentImage: false,
  ollamaProxyImage: false,
  vllmImage: false,
  llamaCppImage: false,
};

function serviceImageOmission(
  backend: "ollama" | "vllm" | "llamaCpp",
  pins: ExportImagePins,
): ExportOmission[] {
  if (backend === "llamaCpp") {
    if (pins.llamaCppImage) return [];
    const field = `services.${LLAMA_CPP_SERVICE_NAME}.image`;
    return [
      {
        field,
        kind: "placeholder",
        message: `${field} is a placeholder: automatic lookup found no published llama.cpp image pin. Replace it with the full reference from the release's version-pins.json.`,
      },
    ];
  }
  if (backend === "vllm") {
    if (pins.vllmImage) return [];
    const field = `services.${VLLM_SERVICE_NAME}.image`;
    return [
      {
        field,
        kind: "placeholder",
        message: `${field} is a placeholder: automatic lookup found no published vLLM image pin. Replace it with the full reference from the release's version-pins.json.`,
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
  const found: ExportOmission[] = [...mapExportInterfaces(source).omissions];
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
      message: `v1's OpenClaw image doesn't include the ${label} search plugin, so the export loads it from the ${openClawPluginVolume(documentUid)} volume at ${OPENCLAW_PLUGIN_MOUNT}/${provider}. Before apply, create that volume with the sandbox-attachable labels for the workspace that plan reports, put @openclaw/${provider}-plugin at the image's OpenClaw version in the volume's ${provider} folder, and check that the sandbox's filesystem policy allows reading ${OPENCLAW_PLUGIN_MOUNT}.`,
    },
    {
      field: "webSearch.provider",
      kind: "review",
      message: `v1 cannot pin the search provider: Fabric's OpenClaw adapter doesn't accept tools.web.search.provider, so OpenClaw searches with the first provider whose key it finds. Keep ${label} the agent's only search key${provider === "tavily" ? "; a Gemini, xAI, or MiniMax key would come first" : ""}.`,
    },
  ];
}

/** How the operator prepares an OpenClaw channel plugin that v1's image lacks. */
function channelPluginReview(
  plugin: MessagingExport["plugins"][number],
  documentUid: NemoClawConfigDocumentUid,
): ExportOmission {
  const field = `messaging.channels.${plugin.channel}.plugin`;
  return {
    field,
    kind: "review",
    message: `${field}: v1's OpenClaw image doesn't include the ${plugin.id} channel plugin, so the export loads it from the ${openClawPluginVolume(documentUid)} volume at ${OPENCLAW_PLUGIN_MOUNT}/${plugin.id}. Before apply, create that volume with the sandbox-attachable labels for the workspace that plan reports, put ${plugin.package} at the image's OpenClaw version in the volume's ${plugin.id} folder, and check that the sandbox's filesystem policy allows reading ${OPENCLAW_PLUGIN_MOUNT}.${plugin.preparation ? ` ${plugin.preparation}` : ""}`,
  };
}

/** Entries the export leaves out: provider-composed ones and those of messaging channels. */
function isLeftOutPolicy(name: string, channelPolicies: ReadonlySet<string>): boolean {
  return isOpenShellProviderRule(name) || channelPolicies.has(name);
}

function endpointTls(source: VerifiedExportSource, channelPolicies: ReadonlySet<string>) {
  const networks = (source.policy as { network_policies?: Record<string, { endpoints?: unknown }> })
    .network_policies;
  const found = new Set<unknown>();
  for (const [name, network] of Object.entries(networks ?? {})) {
    // Entries the export leaves out keep their TLS spelling, so no change is reported for them.
    if (isLeftOutPolicy(name, channelPolicies)) continue;
    for (const endpoint of Array.isArray(network.endpoints) ? network.endpoints : []) {
      found.add((endpoint as { tls?: unknown }).tls);
    }
  }
  return found;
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

function binaryReview(
  source: VerifiedExportSource,
  channelPolicies: ReadonlySet<string>,
): ExportOmission[] {
  // The exported entries. Provider-composed entries and the channel entries that the export
  // drops whole are not written.
  const networks = exportedExplicitPolicy(source.policy, channelPolicies).network_policies as
    | Record<string, { binaries?: unknown }>
    | undefined;
  const paths = new Set<string>();
  for (const network of Object.values(networks ?? {})) {
    if (!Array.isArray(network.binaries)) continue;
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

function policyChanges(
  source: VerifiedExportSource,
  channelPolicies: ReadonlySet<string>,
): ExportOmission[] {
  const tls = endpointTls(source, channelPolicies);
  const field = "network_policies[].endpoints[].tls";
  return [
    ...(tls.has("passthrough")
      ? [
          {
            field,
            kind: "changed" as const,
            before: "passthrough",
            after: "skip",
            message: `${field}: passthrough is written as skip, the v1 name for a raw TLS tunnel.`,
          },
        ]
      : []),
    ...(tls.has("terminate")
      ? [
          {
            field,
            kind: "changed" as const,
            before: "terminate",
            after: null,
            message: `${field}: terminate is written by omitting tls, which is v1's automatic TLS termination.`,
          },
        ]
      : []),
  ];
}

export const V1_MIGRATION_WORKSPACE_FILES_URL =
  "https://github.com/NVIDIA/NemoClaw/blob/v1/docs/get-started/migration.md#carrying-workspace-files-forward";

function skillOmissions(
  skills: VerifiedExportAgentTooling["skills"],
  exportedSkillsDir?: string,
): ExportOmission[] {
  const found: ExportOmission[] = [];
  if (skills.enabledSkills.length > 0) {
    const folderLabel = exportedSkillsDir ?? "<skills-dir>";
    found.push({
      field: "skills.directories",
      kind: "review",
      message: `Review the exported skills folder (${folderLabel}) and place it on a volume mounted at ${EXPORTED_SKILLS_MOUNT_TARGET} before applying this configuration; see ${V1_MIGRATION_WORKSPACE_FILES_URL}.`,
      value: {
        mountTarget: EXPORTED_SKILLS_MOUNT_TARGET,
        ...(exportedSkillsDir ? { skillsDir: exportedSkillsDir } : {}),
        count: skills.enabledSkills.length,
      },
    });
  }
  for (const unresolved of skills.unresolvedDirectories) {
    found.push(
      omitted(
        unresolved.field,
        `${unresolved.reason}; copy the skill into the exported skills folder mounted at ${EXPORTED_SKILLS_MOUNT_TARGET}.`,
        unresolved.path,
      ),
    );
  }
  for (const disabled of skills.disabledSkills) {
    found.push(
      omitted(
        disabled.field,
        "disabled skills are left out of the exported skills folder.",
        disabled.name,
      ),
    );
  }
  if (skills.unsupportedBundledReason) {
    found.push(omitted("skills.bundled", skills.unsupportedBundledReason));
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

function agentToolingOmissions(
  source: VerifiedExportSource,
  exportedSkillsDir?: string,
): ExportOmission[] {
  if (!source.agentTooling) return [];
  return [
    ...(source.agent === "langchain-deepagents-code"
      ? []
      : skillOmissions(source.agentTooling.skills, exportedSkillsDir)),
    ...toolAndPluginOmissions(source.agentTooling.toolSettings),
  ];
}

/**
 * The single collection point for what the export does not carry over. The command prints one
 * warning per entry, and a structured report can read the same list. `changed` entries are
 * values the export rewrote to their v1 spelling. `messaging` is the source's channel mapping,
 * which the caller computes once for the document and the report.
 */
export function exportOmissions(
  source: VerifiedExportSource,
  documentUid: NemoClawConfigDocumentUid,
  messaging: MessagingExport,
  pins: ExportImagePins = NO_IMAGE_PINS,
  exportedSkillsDir?: string,
): readonly ExportOmission[] {
  return [
    ...harnessOmissions(source),
    ...agentToolingOmissions(source, exportedSkillsDir),
    ...hostMountOmissions(source),
    ...tuningOmissions(source),
    ...fabricImageOmissions(source, pins),
    ...openClawSearchReview(source, documentUid),
    ...messaging.notes,
    ...messaging.plugins.map((plugin) => channelPluginReview(plugin, documentUid)),
    ...imagePolicyOmissions(source),
    ...providerRuleOmissions(source),
    ...binaryReview(source, messaging.droppedPolicies),
    ...policyChanges(source, messaging.droppedPolicies),
  ];
}
