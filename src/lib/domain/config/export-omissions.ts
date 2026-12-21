// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { NemoClawConfigDocumentUid } from "../../config/model";
import type { VerifiedExportSource } from "./export-evidence";
import { V1_VLLM_SERVING_MAX } from "../../config/v1alpha1-export";
import {
  IMAGE_POLICY_SECTIONS,
  isOpenShellProviderRule,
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
  const found = (["contextWindow", "reasoning", "reasoningEffort"] as const)
    .filter((key) => overrides?.[key] !== undefined)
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
  if (source.tools !== undefined) {
    found.push(
      omitted("tools.disclosure", "v1 has no equivalent setting.", source.tools.disclosure),
    );
  }
  return found;
}

function fabricImageOmissions(
  source: VerifiedExportSource,
  hasAgentImage: boolean,
  hasVllmImage: boolean,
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
  if (
    "serving" in source.inference &&
    (source.inference.serving.backend === "ollama" || !hasVllmImage)
  ) {
    const backend = source.inference.serving.backend;
    const field = `services.${backend === "ollama" ? OLLAMA_SERVICE_NAME : VLLM_SERVICE_NAME}.image`;
    found.push({
      field,
      kind: "placeholder",
      message:
        backend === "vllm"
          ? `${field} is a placeholder: automatic lookup found no published vLLM image pin. Replace it with the full reference from the release's version-pins.json.`
          : `${field} is a placeholder: v0 has no v1 Ollama proxy service image. Replace it with a v1 service image digest.`,
    });
  }
  if (!hasAgentImage) {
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

function endpointTls(source: VerifiedExportSource): Set<unknown> {
  const networks = (source.policy as { network_policies?: Record<string, { endpoints?: unknown }> })
    .network_policies;
  const found = new Set<unknown>();
  for (const [name, network] of Object.entries(networks ?? {})) {
    // Provider-composed entries are not exported, so their TLS spelling is not changed.
    if (isOpenShellProviderRule(name)) continue;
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

function binaryReview(source: VerifiedExportSource): ExportOmission[] {
  const networks = (source.policy as { network_policies?: Record<string, { binaries?: unknown }> })
    .network_policies;
  const paths = new Set<string>();
  for (const [name, network] of Object.entries(networks ?? {})) {
    if (isOpenShellProviderRule(name) || !Array.isArray(network.binaries)) continue;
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
  const tls = endpointTls(source);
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

/**
 * The single collection point for what the export does not carry over. The command prints one
 * warning per entry, and a structured report can read the same list. `changed` entries are
 * values the export rewrote to their v1 spelling.
 */
export function exportOmissions(
  source: VerifiedExportSource,
  documentUid: NemoClawConfigDocumentUid,
  hasAgentImage = false,
  hasVllmImage = false,
): readonly ExportOmission[] {
  return [
    ...harnessOmissions(source),
    ...tuningOmissions(source),
    ...fabricImageOmissions(source, hasAgentImage, hasVllmImage),
    ...openClawSearchReview(source, documentUid),
    ...imagePolicyOmissions(source),
    ...providerRuleOmissions(source),
    ...binaryReview(source),
    ...policyChanges(source),
  ];
}
