// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { NEMOCLAW_CONFIG_KIND } from "./model";
import type { WebSearchProvider } from "../inference/web-search/provider";

export const V1ALPHA1_EXPORT_API_VERSION = "nemoclaw.nvidia.com/v1alpha1" as const;

const V1_SLUG_PATTERN = /^[a-z][a-z0-9-]{0,39}$/u;

export function isV1Alpha1ExportName(value: unknown): value is string {
  return typeof value === "string" && V1_SLUG_PATTERN.test(value);
}

interface V1Alpha1HostedInferenceProvider {
  readonly provider: "anthropic" | "openai";
  readonly api: "anthropic-messages" | "openai-completions" | "openai-responses";
  readonly endpoint: string;
  readonly credential?: Readonly<{ env: string }>;
  readonly serviceRef?: never;
}

interface V1Alpha1ServiceInferenceProvider {
  readonly provider: "openai";
  readonly api: "openai-completions";
  readonly serviceRef: string;
  readonly endpoint?: never;
  readonly credential?: never;
}

export interface V1Alpha1OllamaProxyService {
  readonly kind: "ollamaProxy";
  /** A digest-pinned placeholder: v0 has no v1 service image. */
  readonly image: string;
  readonly endpoint: string;
  readonly upstream: Readonly<{
    endpoint: string;
    model: Readonly<{ name: string; digest: string }>;
  }>;
}

export type V1Alpha1VllmHardware = Readonly<
  | { profile: "dgx-station" | "dgx-spark" | "rtx-spark" }
  | {
      architecture: "amd64";
      minComputeCapability: number;
      minGpuMemoryBytes: number;
      minDriverMajor: number;
    }
>;

// Authored-input limits at the pinned v1 consumer revision.
export const V1_VLLM_SERVING_MAX = {
  contextTokens: 65_536,
  maxSequences: 2,
  batchTokens: 4096,
  startupTimeoutSeconds: 3600,
} as const;

export interface V1Alpha1VllmService {
  readonly kind: "vllm";
  readonly authentication: "bearer";
  readonly hardware: V1Alpha1VllmHardware;
  readonly container: Readonly<{
    ipc: "host";
    sharedMemoryGiB?: number;
    gpuDevices?: readonly string[];
  }>;
  /** A digest-pinned placeholder: v0 has no v1 service image. */
  readonly image: string;
  readonly model: Readonly<{ repository: string; revision: string }>;
  readonly serving: Readonly<{
    modelName: string;
    mambaBackend?: "flashinfer";
    enforceEager: boolean;
    toolParser?: string;
    reasoningParser?: string;
    port: number;
    contextTokens: number;
    maxSequences?: number;
    batchTokens?: number;
    speculativeTokens: 0;
    startupTimeoutSeconds: number;
  }>;
  readonly memory?: Readonly<{ gpuMemoryUtilization: number }>;
}

// Authored-input limits of LlamaCppServing at the minimum supported v1 release.
export const V1_LLAMA_CPP_SERVING_MAX = {
  contextTokens: 131_072,
  batchTokens: 4096,
  microBatchTokens: 4096,
  startupTimeoutSeconds: 3600,
} as const;

export const V1_GIB_BYTES = 2 ** 30;

/**
 * The smallest `memory.gpuMemoryGiB` that v1 accepts for a GGUF: v1 requires the weights plus a
 * 2 GiB runtime reserve to fit the budget, and starts the service only when the GPU has that much
 * memory free.
 */
export function v1LlamaCppGpuBudgetGiB(ggufSizeBytes: number): number {
  return Math.ceil((ggufSizeBytes + 2 * V1_GIB_BYTES) / V1_GIB_BYTES);
}

/** `container.memoryLimitGiB` for a Classic container memory limit; v1 takes whole GiB. */
export function v1ContainerMemoryLimitGiB(memoryBytes: number): number {
  return Math.ceil(memoryBytes / V1_GIB_BYTES);
}

export interface V1Alpha1LlamaCppService {
  readonly kind: "llamaCpp";
  readonly authentication: "bearer";
  readonly hardware: Readonly<{
    architecture: "amd64";
    minComputeCapability: number;
    minGpuMemoryBytes: number;
    minDriverMajor: number;
  }>;
  readonly container: Readonly<{ memoryLimitGiB: number; gpuDevices?: readonly string[] }>;
  readonly image: string;
  readonly model: Readonly<{
    repository: string;
    revision: string;
    file: string;
    sha256: string;
    sizeBytes: number;
  }>;
  readonly serving: Readonly<{
    modelName: string;
    port: number;
    contextTokens: number;
    batchTokens: number;
    microBatchTokens: number;
    startupTimeoutSeconds: number;
  }>;
  readonly memory: Readonly<{ gpuMemoryGiB: number }>;
}

export type V1Alpha1ExportService =
  | V1Alpha1OllamaProxyService
  | V1Alpha1VllmService
  | V1Alpha1LlamaCppService;

export type V1Alpha1SkillDirectoryEntry =
  | Readonly<{ folder: string }>
  | Readonly<{ skill: string }>;

export interface V1Alpha1ExportSkills {
  readonly directories?: readonly V1Alpha1SkillDirectoryEntry[];
  readonly duplicates?: "reject";
  readonly bundled?: Readonly<{
    enabled?: boolean;
    include?: readonly string[];
    exclude?: readonly string[];
  }>;
}

export interface V1Alpha1ExportTools {
  readonly enabled?: readonly string[];
  readonly blocked?: readonly string[];
}

export interface V1Alpha1ExportAgent {
  readonly name: string;
  readonly inference: Readonly<{
    routes: readonly Readonly<{
      name: string;
      providerRef: string;
      overrides: Readonly<Record<string, unknown> & { model: string }>;
    }>[];
  }>;
  readonly auth?: Readonly<{ method: "api-key" }>;
  readonly integrationRefs?: readonly V1Alpha1ExportIntegrationName[];
  readonly tools?: Readonly<V1Alpha1ExportTools>;
  readonly skills?: V1Alpha1ExportSkills;
}

interface V1Alpha1ExportSandboxBase {
  readonly network: Readonly<{
    policy: Readonly<{ explicit: Readonly<Record<string, unknown>> }>;
  }>;
}

/** Fabric adapter IDs that current v1 selects through `harness.kind`. */
export type V1Alpha1FabricHarnessKind =
  | "nvidia.fabric.langchain.deepagents"
  | "nvidia.fabric.hermes"
  | "nvidia.fabric.openclaw";

/** A messaging channel whose key OpenShell holds, named after the channel. */
export type V1Alpha1ExportMessagingChannel = "telegram" | "discord" | "slack" | "teams";

/** A channel's integrations: one named after the channel, and one for Slack's app-level token. */
export type V1Alpha1ExportMessagingIntegration = V1Alpha1ExportMessagingChannel | "slack-app";

/** The integrations an export can write: a search provider's or a messaging channel's API. */
export type V1Alpha1ExportIntegrationName =
  | `${WebSearchProvider}-search`
  | V1Alpha1ExportMessagingIntegration;

/** OpenClaw's reference to a channel credential: the variable name, never the value. */
export type V1Alpha1ExportChannelSecretRef = Readonly<{
  source: "env";
  provider: "default";
  id: string;
}>;

/**
 * Native messaging settings, which the Fabric adapters pass to the harness unchanged: OpenClaw's
 * channels and bindings under `channel_config`, or Hermes's platforms and per-platform rules.
 */
export type V1Alpha1ExportMessagingSettings = Readonly<{
  channel_config?: Readonly<{
    channels: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    bindings: readonly Readonly<{ agentId: string; match: Readonly<{ channel: string }> }>[];
  }>;
  /** Teams keeps its settings under `extra`; the other platforms have a block of their own. */
  platforms?: Readonly<
    Record<string, Readonly<{ enabled: true; extra?: Readonly<Record<string, unknown>> }>>
  >;
  telegram?: Readonly<Record<string, unknown>>;
  discord?: Readonly<Record<string, unknown>>;
  slack?: Readonly<Record<string, unknown>>;
  /** OpenClaw's start deadline in seconds, raised for a channel plugin that loads slowly. */
  startup_timeout_seconds?: number;
}>;

export type V1Alpha1ExportInterfaces = Readonly<{
  dashboard?: Readonly<{ port: number }>;
  terminal?: Readonly<{ port: number }>;
}>;

/** An OpenClaw plugin the v1 image lacks, which the sandbox loads from a prepared volume. */
export type V1Alpha1ExportExternalPlugin = WebSearchProvider | "discord" | "slack" | "msteams";

/**
 * Harness settings passed to the selected Fabric adapter: the interfaces it serves, native tool
 * and plugin controls, and each harness's messaging channels.
 */
export type V1Alpha1ExportHarnessSettings = V1Alpha1ExportMessagingSettings &
  Readonly<{
    interfaces?: V1Alpha1ExportInterfaces;
    tools?: Readonly<Record<string, unknown>>;
    plugins?: Readonly<Record<string, unknown>>;
  }>;

interface V1Alpha1ExportHarness {
  readonly kind: V1Alpha1FabricHarnessKind;
  readonly runtime?: Readonly<{ timeout_seconds: number }>;
  readonly settings?: V1Alpha1ExportHarnessSettings;
}

/** A read-only Docker volume the sandbox mounts; the gateway must allow driver configuration. */
export type V1Alpha1ExportVolumeMount = Readonly<{
  type: "volume";
  source: string;
  target: string;
  read_only: true;
}>;

/**
 * A loopback port in the sandbox that the gateway serves at a URL it reports. A webhook's caller
 * signs its requests with a bearer token, which the listener checks, so the gateway passes it on.
 */
export type V1Alpha1ExportServiceExposure = Readonly<{
  targetPort: number;
  authorizationMode: "BEARER_PASSTHROUGH";
}>;

export type V1Alpha1ExportSandbox = V1Alpha1ExportSandboxBase &
  Readonly<{
    harness: V1Alpha1ExportHarness;
    image: Readonly<{ ref: string }>;
    driverConfig?: Readonly<{ docker: Readonly<{ mounts: readonly V1Alpha1ExportVolumeMount[] }> }>;
    serviceExposures?: Readonly<Record<string, V1Alpha1ExportServiceExposure>>;
    agent: Readonly<V1Alpha1ExportAgent>;
  }>;

/** An OpenShell allow rule: the method and path glob the key is sent with. */
export type V1Alpha1ExportApiRule = Readonly<{ allow: Readonly<{ method: string; path: string }> }>;

/** A key-authenticated HTTP API whose key OpenShell holds and sends only with the allowed requests. */
export type V1Alpha1ExportIntegration = Readonly<{
  kind: "api";
  endpoints: readonly string[];
  credential: Readonly<{ env: string }>;
  /** The variable the harness's client reads; it holds a placeholder, never the key. */
  sandboxEnv: string;
  /** Omitted for bearer, v1's default. `pathSubtree` sends the key in paths under `pathTemplate`. */
  authStyle?: "header" | "pathSubtree";
  headerName?: string;
  /** An absolute path with `{credential}` once, such as Telegram's `/bot{credential}`. */
  pathTemplate?: string;
  /** Omitted when an endpoint is a WebSocket: v1 then grants each endpoint's path subtree. */
  rules?: readonly V1Alpha1ExportApiRule[];
}>;

/** Producer-owned pre-release v1 shape emitted by v0. */
export interface V1Alpha1Export {
  readonly apiVersion: typeof V1ALPHA1_EXPORT_API_VERSION;
  readonly kind: typeof NEMOCLAW_CONFIG_KIND;
  readonly metadata: Readonly<{ name: string; uid: string }>;
  readonly spec: Readonly<{
    gateway: Readonly<{
      management: "managed";
      target: Readonly<{ docker: Readonly<{ port: number }> }>;
      config?: Readonly<{ "openshell.drivers.docker": Readonly<{ allow_driver_config: true }> }>;
    }>;
    services?: Readonly<Record<string, Readonly<V1Alpha1ExportService>>>;
    inferenceProviders: Readonly<
      Record<string, Readonly<V1Alpha1HostedInferenceProvider | V1Alpha1ServiceInferenceProvider>>
    >;
    integrations?: Readonly<
      Partial<Record<V1Alpha1ExportIntegrationName, V1Alpha1ExportIntegration>>
    >;
    sandboxes: Readonly<Record<string, V1Alpha1ExportSandbox>>;
  }>;
}
