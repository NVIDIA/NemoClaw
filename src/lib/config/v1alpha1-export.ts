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

export type V1Alpha1ExportService = V1Alpha1OllamaProxyService | V1Alpha1VllmService;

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
  readonly integrationRefs?: readonly `${WebSearchProvider}-search`[];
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

export type V1Alpha1ExportInterfaces = Readonly<{
  dashboard?: Readonly<{ port: number }>;
  terminal?: Readonly<{ port: number }>;
}>;

/** Harness settings passed to the selected Fabric adapter. */
export type V1Alpha1ExportHarnessSettings = Readonly<{
  interfaces?: V1Alpha1ExportInterfaces;
  plugins?: Readonly<{
    external: Readonly<{
      paths: readonly string[];
      entries: Readonly<Partial<Record<WebSearchProvider, Readonly<{ enabled: true }>>>>;
    }>;
  }>;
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

export type V1Alpha1ExportSandbox = V1Alpha1ExportSandboxBase &
  Readonly<{
    harness: V1Alpha1ExportHarness;
    image: Readonly<{ ref: string }>;
    driverConfig?: Readonly<{ docker: Readonly<{ mounts: readonly V1Alpha1ExportVolumeMount[] }> }>;
    agent: Readonly<V1Alpha1ExportAgent>;
  }>;

/** An OpenShell allow rule: the method and path glob the key is sent with. */
export type V1Alpha1ExportApiRule = Readonly<{ allow: Readonly<{ method: string; path: string }> }>;

/** A key-authenticated HTTP API whose key OpenShell holds and sends only with the allowed requests. */
export type V1Alpha1ExportIntegration = Readonly<{
  kind: "api";
  endpoints: readonly string[];
  credential: Readonly<{ env: string }>;
  /** The variable the harness's search client reads; it holds a placeholder, never the key. */
  sandboxEnv: string;
  /** Omitted for bearer, v1's default. */
  authStyle?: "header";
  headerName?: string;
  rules: readonly V1Alpha1ExportApiRule[];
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
    integrations?: Readonly<Record<`${WebSearchProvider}-search`, V1Alpha1ExportIntegration>>;
    sandboxes: Readonly<Record<string, V1Alpha1ExportSandbox>>;
  }>;
}
