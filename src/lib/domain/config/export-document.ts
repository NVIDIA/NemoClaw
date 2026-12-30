// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import type { NemoClawConfigDocumentName, NemoClawConfigDocumentUid } from "../../config/model";
import type {
  V1Alpha1Export,
  V1Alpha1ExportAgent,
  V1Alpha1ExportIntegration,
  V1Alpha1ExportIntegrationName,
  V1Alpha1ExportSandbox,
  V1Alpha1ExportSkills,
  V1Alpha1ExportTools,
  V1Alpha1ExportVolumeMount,
  V1Alpha1FabricHarnessKind,
} from "../../config/v1alpha1-export";
import type { WebSearchProvider } from "../../inference/web-search/provider";
import type { VerifiedExportSource } from "./export-evidence";
import {
  V1_LLAMA_CPP_SERVING_MAX,
  V1_VLLM_SERVING_MAX,
  v1ContainerMemoryLimitGiB,
  v1LlamaCppGpuBudgetGiB,
} from "../../config/v1alpha1-export";
import { mapExportInterfaces } from "./export-interfaces";
import type { MessagingExport } from "./export-messaging-document";
import { isProviderBoundEndpoint, type PolicyEndpoint } from "./export-messaging-mapping";

/** A parseable stand-in when the export needs a destination image digest. */
export const V1_IMAGE_REF_PLACEHOLDER = `REPLACE-ME@sha256:${"0".repeat(64)}`;
/**
 * OpenShell names the network policy it composes from an attached provider with this prefix
 * (`PROVIDER_RULE_NAME_PREFIX` in openshell-policy), rejects it in a submitted policy, and builds
 * it again for each provider the destination attaches. `openshell policy get --base` drops the
 * same keys. The SDK has no base-policy read, so the export drops them from the effective policy.
 */
export const OPENSHELL_PROVIDER_RULE_PREFIX = "_provider_";

export function isOpenShellProviderRule(name: string): boolean {
  return name.startsWith(OPENSHELL_PROVIDER_RULE_PREFIX);
}

/**
 * OpenShell marks an endpoint `advisor_proposed` when an approved policy-advisor proposal adds it
 * or merges into an authored endpoint for the same host and port. OpenShell lets such an endpoint
 * reach only public addresses, while an authored exact host may also reach private ones. v1 has
 * no marker for that limit, so the export stops instead of writing these endpoints.
 */
export function isAdvisorProposedEndpoint(endpoint: unknown): boolean {
  return (
    typeof endpoint === "object" &&
    endpoint !== null &&
    (endpoint as { advisor_proposed?: unknown }).advisor_proposed === true
  );
}

/** Explicit-policy sections that describe the source image rather than its network access. */
export const IMAGE_POLICY_SECTIONS = ["filesystem_policy", "process", "landlock"] as const;

export const OLLAMA_SERVICE_NAME = "ollama-auth";
export const VLLM_SERVICE_NAME = "vllm";
export const LLAMA_CPP_SERVICE_NAME = "llama-cpp";

type VerifiedServingBackend = Extract<
  VerifiedExportSource["inference"],
  { serving: unknown }
>["serving"]["backend"];

const SERVICE_NAME: Readonly<Record<VerifiedServingBackend, string>> = {
  ollama: OLLAMA_SERVICE_NAME,
  vllm: VLLM_SERVICE_NAME,
  llamaCpp: LLAMA_CPP_SERVICE_NAME,
};

const PROVIDER_NAME: Readonly<Record<VerifiedServingBackend, string>> = {
  ollama: "local",
  vllm: "managed-vllm",
  llamaCpp: "managed-llama-cpp",
};

function targetBridgeAddress(documentUid: NemoClawConfigDocumentUid): string {
  const subnet = createHash("sha256").update(documentUid).digest()[0]!;
  return `172.30.${subnet}.1`;
}

function providerLocalName(provider: string): string {
  const normalized = provider
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gu, "");
  return `hosted-${normalized || "provider"}`.slice(0, 40).replace(/[^a-z0-9]+$/gu, "");
}

function exportedProviderName(inference: VerifiedExportSource["inference"]): string {
  if ("serving" in inference) return PROVIDER_NAME[inference.serving.backend];
  return providerLocalName(inference.provider);
}

function bareSha256Digest(digest: string): string {
  const match = /^sha256:([a-f0-9]{64})$/u.exec(digest);
  if (!match) throw new Error("Verified model digest is invalid.");
  return match[1];
}

function inferenceProvider(
  source: VerifiedExportSource,
): V1Alpha1Export["spec"]["inferenceProviders"][string] {
  if ("serving" in source.inference) {
    return {
      provider: "openai",
      api: "openai-completions",
      serviceRef: SERVICE_NAME[source.inference.serving.backend],
    };
  }
  const driver: "anthropic" | "openai" =
    source.inference.api === "anthropic-messages" ? "anthropic" : "openai";
  const provider = {
    provider: driver,
    api: source.inference.api,
    endpoint: source.inference.endpoint,
  };
  return source.inference.credentialEnv === undefined
    ? provider
    : { ...provider, credential: { env: source.inference.credentialEnv } };
}

function ollamaService(
  source: VerifiedExportSource,
  bridgeAddress: string,
  image: string,
): NonNullable<V1Alpha1Export["spec"]["services"]>[string] {
  if (!("serving" in source.inference) || source.inference.serving.backend !== "ollama") {
    throw new Error("Only verified attached Ollama inference can create an Ollama proxy service.");
  }
  const { daemon, proxy, model } = source.inference.serving;
  return {
    kind: "ollamaProxy",
    image,
    endpoint: `http://${bridgeAddress}:${proxy.hostPort}/v1`,
    upstream: {
      endpoint: `http://127.0.0.1:${daemon.hostPort}/v1`,
      model: { name: model.servedName, digest: bareSha256Digest(model.digest) },
    },
  };
}

function vllmService(
  source: VerifiedExportSource,
  imageRef: string | undefined,
): NonNullable<V1Alpha1Export["spec"]["services"]>[string] {
  if (!("serving" in source.inference) || source.inference.serving.backend !== "vllm") {
    throw new Error("Only verified managed vLLM inference can create a vLLM service.");
  }
  const { model, hostPort, hardware, container, settings } = source.inference.serving;
  return {
    kind: "vllm",
    authentication: "bearer",
    hardware,
    container,
    image: imageRef ?? V1_IMAGE_REF_PLACEHOLDER,
    model: { repository: model.id, revision: model.revision },
    serving: {
      modelName: model.servedName,
      mambaBackend: settings.mambaBackend,
      enforceEager: settings.enforceEager,
      toolParser: settings.toolParser,
      reasoningParser: settings.reasoningParser,
      port: hostPort,
      contextTokens: Math.min(settings.contextTokens, V1_VLLM_SERVING_MAX.contextTokens),
      ...(settings.maxSequences === undefined
        ? {}
        : { maxSequences: Math.min(settings.maxSequences, V1_VLLM_SERVING_MAX.maxSequences) }),
      ...(settings.batchTokens === undefined
        ? {}
        : { batchTokens: Math.min(settings.batchTokens, V1_VLLM_SERVING_MAX.batchTokens) }),
      speculativeTokens: 0,
      startupTimeoutSeconds: Math.min(
        settings.startupTimeoutSeconds,
        V1_VLLM_SERVING_MAX.startupTimeoutSeconds,
      ),
    },
    ...("minGpuMemoryBytes" in hardware
      ? { memory: { gpuMemoryUtilization: settings.gpuMemoryUtilization } }
      : {}),
  };
}

function llamaCppService(
  source: VerifiedExportSource,
  imageRef: string | undefined,
): NonNullable<V1Alpha1Export["spec"]["services"]>[string] {
  if (!("serving" in source.inference) || source.inference.serving.backend !== "llamaCpp") {
    throw new Error("Only verified managed llama.cpp inference can create a llama.cpp service.");
  }
  const { model, hostPort, hardware, gpuDevices, settings, resources } = source.inference.serving;
  return {
    kind: "llamaCpp",
    authentication: "bearer",
    hardware,
    container: {
      memoryLimitGiB: v1ContainerMemoryLimitGiB(resources.memoryBytes),
      ...(gpuDevices ? { gpuDevices } : {}),
    },
    image: imageRef ?? V1_IMAGE_REF_PLACEHOLDER,
    model: {
      repository: model.id,
      revision: model.revision,
      file: model.file,
      sha256: bareSha256Digest(model.sha256),
      sizeBytes: model.sizeBytes,
    },
    serving: {
      modelName: model.servedName,
      port: hostPort,
      contextTokens: Math.min(settings.contextTokens, V1_LLAMA_CPP_SERVING_MAX.contextTokens),
      batchTokens: Math.min(settings.batchTokens, V1_LLAMA_CPP_SERVING_MAX.batchTokens),
      microBatchTokens: Math.min(
        settings.microBatchTokens,
        V1_LLAMA_CPP_SERVING_MAX.microBatchTokens,
      ),
      startupTimeoutSeconds: Math.min(
        settings.startupTimeoutSeconds,
        V1_LLAMA_CPP_SERVING_MAX.startupTimeoutSeconds,
      ),
    },
    memory: { gpuMemoryGiB: v1LlamaCppGpuBudgetGiB(model.sizeBytes) },
  };
}

function exportServices(
  source: VerifiedExportSource,
  bridgeAddress: string,
  identity: ExportConfigBuildIdentity,
): V1Alpha1Export["spec"]["services"] | undefined {
  if (!("serving" in source.inference)) return undefined;
  const { backend } = source.inference.serving;
  if (backend === "ollama") {
    return {
      [OLLAMA_SERVICE_NAME]: ollamaService(
        source,
        bridgeAddress,
        identity.ollamaProxyImageRef ?? V1_IMAGE_REF_PLACEHOLDER,
      ),
    };
  }
  if (backend === "llamaCpp") {
    return { [LLAMA_CPP_SERVICE_NAME]: llamaCppService(source, identity.llamaCppImageRef) };
  }
  return { [VLLM_SERVICE_NAME]: vllmService(source, identity.vllmImageRef) };
}

const FABRIC_HARNESS_KIND: Readonly<
  Record<VerifiedExportSource["agent"], V1Alpha1FabricHarnessKind>
> = {
  openclaw: "nvidia.fabric.openclaw",
  hermes: "nvidia.fabric.hermes",
  "langchain-deepagents-code": "nvidia.fabric.langchain.deepagents",
};

/**
 * OpenShell's REST `read-write` access preset (`AccessPreset::methods` in openshell-policy-schema).
 * v0's Brave profile grants it on every path of its endpoint.
 */
const READ_WRITE_METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH"] as const;

/**
 * The v1 search API for each v0 web-search provider profile in
 * `nemoclaw-blueprint/provider-profiles`, with the profile's endpoint, key placement, and allowed
 * requests. v1 sends an `api` key with every method on every path when `rules` is omitted, so
 * Brave's read-write grant is written as rules. `sandboxEnv` is the variable that OpenClaw's
 * plugin, or Hermes's Tavily client, reads.
 */
export const SEARCH_API_DEFINITIONS = {
  brave: {
    kind: "api",
    endpoints: ["https://api.search.brave.com"],
    sandboxEnv: "BRAVE_API_KEY",
    authStyle: "header",
    headerName: "X-Subscription-Token",
    rules: READ_WRITE_METHODS.map((method) => ({ allow: { method, path: "/**" } })),
  },
  tavily: {
    kind: "api",
    endpoints: ["https://api.tavily.com"],
    sandboxEnv: "TAVILY_API_KEY",
    rules: [
      { allow: { method: "POST", path: "/search" } },
      { allow: { method: "POST", path: "/extract" } },
    ],
  },
} as const satisfies Record<WebSearchProvider, Omit<V1Alpha1ExportIntegration, "credential">>;

/**
 * v0 OpenClaw images bundle the Brave and Tavily plugins and the Discord, Slack, and Teams
 * plugins; v1's OpenClaw image has none of them. The export loads each plugin it needs from one
 * volume that the operator prepares before apply, with a folder for each plugin. OpenShell admits
 * a volume for one workspace, and v1 names each deployment's workspace from `metadata.uid`, so the
 * volume name includes that UID.
 */
export function openClawPluginVolume(documentUid: NemoClawConfigDocumentUid): string {
  return `openclaw-plugins-${documentUid}`;
}
export const OPENCLAW_PLUGIN_MOUNT = "/sandbox/plugins";

/** The IDs of the plugins an OpenClaw sandbox loads from the volume: search first, then channels. */
function externalPlugins(source: VerifiedExportSource, messaging: MessagingExport): string[] {
  const search =
    source.agent === "openclaw" && source.webSearch !== undefined
      ? [source.webSearch.provider]
      : [];
  return [...search, ...messaging.plugins.map(({ id }) => id)];
}

/**
 * OpenClaw activates search and channel plugins only through the plugins it loads; Hermes needs
 * no setting.
 */
function pluginSettings(
  source: VerifiedExportSource,
  messaging: MessagingExport,
): V1Alpha1ExportSandbox["harness"]["settings"] {
  const plugins = externalPlugins(source, messaging);
  if (plugins.length === 0) return undefined;
  return {
    plugins: {
      external: {
        paths: plugins.map((id) => `${OPENCLAW_PLUGIN_MOUNT}/${id}`),
        entries: Object.fromEntries(plugins.map((id) => [id, { enabled: true }])),
      },
    },
  };
}

/** The read-only volume that holds the plugins the sandbox loads. */
function pluginMounts(
  source: VerifiedExportSource,
  messaging: MessagingExport,
  documentUid: NemoClawConfigDocumentUid,
): V1Alpha1ExportVolumeMount[] {
  if (externalPlugins(source, messaging).length === 0) return [];
  return [
    {
      type: "volume",
      source: openClawPluginVolume(documentUid),
      target: OPENCLAW_PLUGIN_MOUNT,
      read_only: true,
    },
  ];
}

export function exportFabricAdapter(
  agent: VerifiedExportSource["agent"],
): V1Alpha1FabricHarnessKind {
  return FABRIC_HARNESS_KIND[agent];
}

function openclawToolsSettings(source: VerifiedExportSource): Record<string, unknown> | undefined {
  const toolSettings = source.agentTooling?.toolSettings;
  const tools: Record<string, unknown> = {};
  if (toolSettings?.openclawToolSearch !== undefined) {
    tools.toolSearch = toolSettings.openclawToolSearch;
  } else if (source.tools !== undefined) {
    tools.toolSearch = source.tools.disclosure === "progressive";
  }
  if (toolSettings?.openclawCodeMode !== undefined) tools.codeMode = toolSettings.openclawCodeMode;
  if (toolSettings?.openclawNotifyOnExit !== undefined) {
    tools.exec = { notifyOnExit: toolSettings.openclawNotifyOnExit };
  }
  return Object.keys(tools).length > 0 ? tools : undefined;
}

function openclawHarnessSettings(
  source: VerifiedExportSource,
  messaging: MessagingExport,
): Record<string, unknown> | undefined {
  const tools = openclawToolsSettings(source);
  const dreaming = source.agentTooling?.toolSettings.memoryCoreDreaming;
  const externalPluginsBlock = pluginSettings(source, messaging)?.plugins;
  const plugins: Record<string, unknown> = {
    ...(externalPluginsBlock ?? {}),
    ...(dreaming === undefined
      ? {}
      : {
          bundled: {
            entries: {
              "memory-core": { config: { dreaming: { enabled: dreaming } } },
            },
          },
        }),
  };
  const settings: Record<string, unknown> = {};
  if (tools) settings.tools = tools;
  if (Object.keys(plugins).length > 0) settings.plugins = plugins;
  return Object.keys(settings).length > 0 ? settings : undefined;
}

function hermesHarnessSettings(source: VerifiedExportSource): Record<string, unknown> | undefined {
  const settings: Record<string, unknown> = {};
  if (source.tools !== undefined) {
    settings.tools = { tool_search: { enabled: source.tools.disclosure === "progressive" } };
  }
  const controls = source.agentTooling?.toolSettings.hermesPluginControls;
  if (controls && Object.keys(controls).length > 0) {
    settings.plugins = { ...controls };
  }
  return Object.keys(settings).length > 0 ? settings : undefined;
}

function exportHarnessSettings(
  source: VerifiedExportSource,
  messaging: MessagingExport,
): Record<string, unknown> | undefined {
  if (source.agent === "openclaw") return openclawHarnessSettings(source, messaging);
  if (source.agent === "hermes") return hermesHarnessSettings(source);
  return undefined;
}

function exportHarness(
  source: VerifiedExportSource,
  messaging: MessagingExport,
): V1Alpha1ExportSandbox["harness"] {
  const toolingSettings = exportHarnessSettings(source, messaging);
  const { interfaces } = mapExportInterfaces(source);
  const settings =
    toolingSettings || interfaces || messaging.settings
      ? { ...toolingSettings, ...(interfaces ? { interfaces } : {}), ...messaging.settings }
      : undefined;
  return {
    kind: exportFabricAdapter(source.agent),
    ...(source.execution?.timeoutSeconds === undefined
      ? {}
      : { runtime: { timeout_seconds: source.execution.timeoutSeconds } }),
    ...(settings ? { settings } : {}),
  };
}

/** v1 route overrides accept only `maxTokens` of v0's tuning keys. */
function routeOverrides(source: VerifiedExportSource) {
  const maxTokens =
    "overrides" in source.inference
      ? (source.inference.overrides as { maxTokens?: number } | undefined)?.maxTokens
      : undefined;
  return {
    model: source.inference.model,
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}

/** Mount target for the host-exported skills folder in v1 sandboxes. */
export const EXPORTED_SKILLS_MOUNT_TARGET = "/sandbox/skills" as const;

function exportedSkillBundled(
  source: VerifiedExportSource,
): V1Alpha1ExportSkills["bundled"] | undefined {
  const bundled = source.agentTooling?.skills.bundled;
  return source.agent === "hermes" ? (bundled ?? { enabled: true }) : bundled;
}

function exportAgentSkills(source: VerifiedExportSource): V1Alpha1ExportSkills | undefined {
  if (source.agent === "langchain-deepagents-code") return undefined;
  const hasEnabledSkills = (source.agentTooling?.skills.enabledSkills.length ?? 0) > 0;
  const bundled = exportedSkillBundled(source);
  if (!hasEnabledSkills && !bundled) return undefined;
  return {
    ...(hasEnabledSkills
      ? {
          directories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
          duplicates: "reject" as const,
        }
      : {}),
    ...(bundled ? { bundled } : {}),
  };
}

function exportAgentTools(source: VerifiedExportSource): V1Alpha1ExportTools | undefined {
  const settings = source.agentTooling?.toolSettings;
  if (!settings) return undefined;
  const hasEnabled = settings.enabledTools !== undefined;
  const hasBlocked = settings.blockedTools.length > 0;
  if (!hasEnabled && !hasBlocked) return undefined;
  return {
    ...(hasEnabled ? { enabled: settings.enabledTools } : {}),
    ...(hasBlocked ? { blocked: settings.blockedTools } : {}),
  };
}

function exportAgent(
  source: VerifiedExportSource,
  providerName: string,
  integrations: V1Alpha1Export["spec"]["integrations"],
): V1Alpha1ExportAgent {
  const tools = exportAgentTools(source);
  const skills = exportAgentSkills(source);
  return {
    name: "primary",
    ...(integrations === undefined
      ? {}
      : { integrationRefs: Object.keys(integrations) as V1Alpha1ExportIntegrationName[] }),
    ...(source.auth !== undefined ? { auth: { method: source.auth.method } } : {}),
    ...(tools ? { tools } : {}),
    ...(skills ? { skills } : {}),
    inference: {
      routes: [{ name: "primary", providerRef: providerName, overrides: routeOverrides(source) }],
    },
  };
}

function targetEndpoint(endpoint: Record<string, unknown>): void {
  delete endpoint.provider_credentialed;
  delete endpoint.advisor_proposed;
  // v1 names a raw TLS tunnel `skip`; OpenShell called the same behavior `passthrough`.
  if (endpoint.tls === "passthrough") endpoint.tls = "skip";
  // Omitting `tls` is v1's automatic TLS detection and termination, which `terminate` named.
  if (endpoint.tls === "terminate") delete endpoint.tls;
}

type PolicyNetwork = { endpoints?: Record<string, unknown>[] };

/** What OpenShell tells the endpoints of one entry apart by. */
function endpointPlace({ host, port, path }: Record<string, unknown>): string {
  return JSON.stringify([host, port, path]);
}

/**
 * The entry's endpoints that bind no source provider, then the replacements. OpenShell rejects
 * two endpoints of one entry for the same host, port, and path when their settings differ, so a
 * replacement is left out when the entry keeps an endpoint for the same three.
 */
function unboundEndpoints(
  network: PolicyNetwork,
  replacements: readonly PolicyEndpoint[],
): Record<string, unknown>[] {
  const kept = (network.endpoints ?? []).filter((endpoint) => !isProviderBoundEndpoint(endpoint));
  const places = new Set(kept.map(endpointPlace));
  const added = structuredClone(replacements) as Record<string, unknown>[];
  return [...kept, ...added.filter((endpoint) => !places.has(endpointPlace(endpoint)))];
}

/**
 * One exported policy entry. An exported channel's integration replaces the endpoints that bind
 * a provider of the source sandbox. With `replacements`, the entry loses those endpoints, keeps
 * its others, and takes the replacements.
 */
function exportedNetwork(
  network: PolicyNetwork,
  replacements?: readonly PolicyEndpoint[],
): PolicyNetwork {
  const endpoints = replacements ? unboundEndpoints(network, replacements) : network.endpoints;
  endpoints?.forEach(targetEndpoint);
  return endpoints ? { ...network, endpoints } : network;
}

/**
 * Project an OpenShell sandbox policy to the explicit v1 policy the export writes. Live checks
 * reuse it so their expected policy cannot drift from the export. The input is not changed.
 */
export function exportedExplicitPolicy(
  sourcePolicy: unknown,
  leftOut: ReadonlySet<string> = new Set(),
  unbound: ReadonlyMap<string, readonly PolicyEndpoint[]> = new Map(),
): Record<string, unknown> {
  const policy = structuredClone(sourcePolicy) as Record<string, unknown>;
  const composed = policy.network_policies as Record<string, PolicyNetwork> | undefined;
  if (composed) {
    policy.network_policies = Object.fromEntries(
      Object.entries(composed)
        .filter(([name]) => !isOpenShellProviderRule(name) && !leftOut.has(name))
        .map(([name, network]) => [name, exportedNetwork(network, unbound.get(name))]),
    );
  }
  // These sections describe the V0 image (its run_as identity and writable paths). The v1 image
  // differs, so they have no exact equivalent; the export report lists each one.
  for (const section of IMAGE_POLICY_SECTIONS) delete policy[section];
  return policy;
}

function exportSandbox(
  source: VerifiedExportSource,
  providerName: string,
  agentImageRef: string,
  documentUid: NemoClawConfigDocumentUid,
  messaging: MessagingExport,
  integrations: V1Alpha1Export["spec"]["integrations"],
): V1Alpha1ExportSandbox {
  const mounts = pluginMounts(source, messaging, documentUid);
  return {
    network: {
      policy: {
        explicit: exportedExplicitPolicy(
          source.policy,
          messaging.droppedPolicies,
          messaging.unboundPolicies,
        ),
      },
    },
    image: { ref: agentImageRef },
    ...(mounts.length > 0 ? { driverConfig: { docker: { mounts } } } : {}),
    ...(Object.keys(messaging.serviceExposures).length > 0
      ? { serviceExposures: messaging.serviceExposures }
      : {}),
    harness: exportHarness(source, messaging),
    agent: exportAgent(source, providerName, integrations),
  };
}

function searchIntegration(source: VerifiedExportSource): V1Alpha1Export["spec"]["integrations"] {
  if (source.webSearch === undefined) return undefined;
  const { provider, credential } = source.webSearch;
  const integration: V1Alpha1ExportIntegration = {
    ...SEARCH_API_DEFINITIONS[provider],
    credential,
  };
  return { [`${provider}-search`]: integration };
}

function exportIntegrations(
  source: VerifiedExportSource,
  messaging: MessagingExport,
): V1Alpha1Export["spec"]["integrations"] {
  const integrations = { ...searchIntegration(source), ...messaging.integrations };
  return Object.keys(integrations).length > 0 ? integrations : undefined;
}

export interface ExportConfigBuildIdentity {
  readonly documentName: NemoClawConfigDocumentName;
  readonly documentUid: NemoClawConfigDocumentUid;
  readonly agentImageRef?: string;
  readonly ollamaProxyImageRef?: string;
  readonly vllmImageRef?: string;
  readonly llamaCppImageRef?: string;
}

/**
 * Map one verified export source to an unbound aggregate document. `messaging` is the source's
 * channel mapping, which the caller computes once for the document and the report.
 */
export function buildExportConfig(
  source: VerifiedExportSource,
  identity: ExportConfigBuildIdentity,
  messaging: MessagingExport,
): V1Alpha1Export {
  const providerName = exportedProviderName(source.inference);
  const services = exportServices(source, targetBridgeAddress(identity.documentUid), identity);
  const integrations = exportIntegrations(source, messaging);
  const sandbox = exportSandbox(
    source,
    providerName,
    identity.agentImageRef ?? V1_IMAGE_REF_PLACEHOLDER,
    identity.documentUid,
    messaging,
    integrations,
  );
  const candidate = {
    apiVersion: "nemoclaw.nvidia.com/v1alpha1",
    kind: "NemoClawConfig",
    metadata: { name: identity.documentName, uid: identity.documentUid },
    spec: {
      gateway: {
        management: "managed",
        target: { docker: { port: source.gateway.port } },
        ...(sandbox.driverConfig
          ? { config: { "openshell.drivers.docker": { allow_driver_config: true } } }
          : {}),
      },
      ...(services ? { services } : {}),
      inferenceProviders: { [providerName]: inferenceProvider(source) },
      ...(integrations ? { integrations } : {}),
      sandboxes: { [source.sandboxName]: sandbox },
    },
  } satisfies V1Alpha1Export;
  return candidate;
}
