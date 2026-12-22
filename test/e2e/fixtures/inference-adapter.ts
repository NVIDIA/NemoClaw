// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from "node:crypto";
import {
  nativeLocalCredentialReference,
  NATIVE_LOCAL_AUTH_HEADER_SCRIPT,
} from "../../../src/lib/inference/native-local/agent-config.ts";
import { DEFAULT_CLOUD_MODEL } from "../../../src/lib/inference/config.ts";
import { nativeHostedAuthHeaderScript } from "../../../src/lib/inference/native-provider/contract.ts";
import {
  NATIVE_NVIDIA_AUTH_HEADER_SCRIPT,
  NVIDIA_HOSTED_LOGICAL_PROVIDER,
  NVIDIA_HOSTED_NATIVE_ENDPOINT,
} from "../../../src/lib/inference/native-nvidia/contract.ts";

import type { ArtifactSink } from "./artifacts.ts";
import { buildAvailabilityProbeEnv } from "./availability-env.ts";
import { type ProviderClient, trustedProviderEndpoint } from "./clients/provider.ts";
import {
  type FakeOpenAiCompatibleRequest,
  type FakeOpenAiCompatibleServer,
  startFakeOpenAiCompatibleServer,
} from "./fake-openai-compatible.ts";
import {
  DEFAULT_HOSTED_INFERENCE_MODEL,
  HOSTED_INFERENCE_CREDENTIAL_ENV,
  HOSTED_INFERENCE_PROVIDER,
  HOSTED_INFERENCE_PROVIDER_NAME,
  HOSTED_INFERENCE_SECRET,
  type HostedInferenceSecrets,
  requireHostedInferenceConfig,
} from "./hosted-inference.ts";
import type { TestProgress, TestProgressCapability } from "./progress.ts";

/**
 * Gives E2E suites one inference contract across three execution modes.
 * `mock` exposes an authenticated local compatible endpoint and stages only
 * `COMPATIBLE_API_KEY`; `internal-nvidia` stages the internal NVIDIA endpoint
 * as compatible inference and rejects endpoint overrides outside its static
 * allowlist; `public-nvidia` reads the public `NVIDIA_API_KEY` credential and
 * stages it only under the runtime's `NVIDIA_INFERENCE_API_KEY` input. Every
 * mode registers its credential for artifact redaction and removes credentials
 * owned by the other modes.
 *
 * Tests normally consume the `inference` fixture from `e2e-test.ts`, pass
 * `inference.env()` to install/onboard commands, use its model and provider
 * fields in assertions, and rely on fixture cleanup. When migrating
 * `bootstrap-install-smoke`, `issue-4434-tui-unreachable-inference`,
 * `model-router-provider-routed-inference`, or `agent-turn-latency`, replace
 * bespoke inference env/probes with that lifecycle, preserve the suite-specific
 * sandbox assertions, scope `inference_mode` to the consuming workflow job,
 * and add the suite's fast-test mapping to `test/e2e/mock-parity.json`.
 */
export const E2E_INFERENCE_MODE_VALUES = ["mock", "internal-nvidia", "public-nvidia"] as const;
export type E2EInferenceMode = (typeof E2E_INFERENCE_MODE_VALUES)[number];

/** Non-secret marker used to prove fixture content reached the local mock inference boundary. */
export const E2E_MOCK_REQUEST_CANARY = "NEMOCLAW_E2E_REQUEST_CANARY_K9X2";

export interface E2EInferenceAdapter {
  readonly mode: E2EInferenceMode;
  readonly model: string;
  readonly provider: string;
  readonly providerName: string;
  readonly endpointUrl: string;
  readonly expectedRouteProvider: string;
  readonly contractLabel: string;
  env(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  redactionValues(): string[];
  /** Privacy-safe mock request metadata; unavailable when inference is hosted. */
  requestSummaries(): readonly FakeOpenAiCompatibleRequest[] | undefined;
  probeModels(artifactName: string): Promise<unknown>;
  directChat(
    prompt: string,
    options?: { artifactName?: string; maxTokens?: number },
  ): Promise<unknown>;
  close(): Promise<void>;
}

export interface E2EInferenceAdapterOptions {
  readonly artifacts: ArtifactSink;
  readonly env?: NodeJS.ProcessEnv;
  readonly provider: Pick<ProviderClient, "requestJson">;
  readonly progress: Pick<TestProgress, "activity" | "event" | "onOutput"> & TestProgressCapability;
  readonly secrets: HostedInferenceSecrets;
}

const DEFAULT_MOCK_MODEL = "nvidia/nvidia/nemotron-3-ultra";
const DEFAULT_PUBLIC_NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";
const DEFAULT_PUBLIC_NVIDIA_MODEL = DEFAULT_CLOUD_MODEL;
const PUBLIC_NVIDIA_SECRET = "NVIDIA_API_KEY";
const DIRECT_CHAT_TIMEOUT_MS = 120_000;
const INTERNAL_NVIDIA_ALLOWED_HOSTS = ["inference-api.nvidia.com", "openrouter.ai"] as const;
const MODEL_PROBE_TIMEOUT_MS = 30_000;
const PUBLIC_NVIDIA_ALLOWED_HOSTS = ["integrate.api.nvidia.com"] as const;
const SANDBOX_HOST_ALIAS = "host.openshell.internal";

export function normalizeMode(env: NodeJS.ProcessEnv): E2EInferenceMode {
  const raw = env.NEMOCLAW_E2E_INFERENCE_MODE?.trim().toLowerCase();
  if (!raw) return "mock";
  if (raw === "mock" || raw === "internal-nvidia" || raw === "public-nvidia") return raw;
  throw new Error(
    `NEMOCLAW_E2E_INFERENCE_MODE must be one of: mock, internal-nvidia, public-nvidia; got ${env.NEMOCLAW_E2E_INFERENCE_MODE}`,
  );
}

export function requirePublicNvidiaInferenceKey(value: string): string {
  if (!value.startsWith("nvapi-")) {
    throw new Error(`${PUBLIC_NVIDIA_SECRET} must start with nvapi- for public NVIDIA mode`);
  }
  return value;
}

function joinEndpoint(baseUrl: string, suffix: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${suffix.replace(/^\/+/, "")}`;
}

function endpointForHost(endpointUrl: string): string {
  const url = new URL(endpointUrl);
  url.hostname = "127.0.0.1";
  return url.toString().replace(/\/$/, "");
}

function chatPayload(model: string, prompt: string, maxTokens = 256): string {
  return JSON.stringify({
    model,
    messages: [{ role: "user", content: prompt }],
    max_tokens: maxTokens,
  });
}

interface ProviderRequestOptions {
  readonly allowedHosts: readonly string[];
  readonly apiKey: string;
  readonly artifactName: string;
  readonly body?: string;
  readonly curlMaxTimeSeconds: number;
  readonly endpointUrl: string;
  readonly path: string;
  readonly redactionValues: string[];
  readonly timeoutMs: number;
}

async function requestViaProvider(
  providerClient: Pick<ProviderClient, "requestJson">,
  options: ProviderRequestOptions,
): Promise<unknown> {
  const headers = [`Authorization: Bearer ${options.apiKey}`];
  if (options.body) headers.unshift("Content-Type: application/json");
  const response = await providerClient.requestJson(
    trustedProviderEndpoint(joinEndpoint(options.endpointUrl, options.path), {
      allowedHosts: options.allowedHosts,
    }),
    {
      artifactName: options.artifactName,
      body: options.body,
      curlMaxTimeSeconds: options.curlMaxTimeSeconds,
      headers,
      env: buildAvailabilityProbeEnv(),
      redactionValues: options.redactionValues,
      timeoutMs: options.timeoutMs,
    },
  );
  return response.json;
}

async function responseJsonOrThrow(response: Response, label: string): Promise<unknown> {
  if (!response.ok) {
    throw new Error(`${label} failed with HTTP ${response.status} ${response.statusText}`.trim());
  }
  return (await response.json()) as unknown;
}

interface OpenAiCompatibleInferenceAdapterOptions {
  readonly mode: "mock" | "internal-nvidia";
  readonly model: string;
  readonly endpointUrl: string;
  readonly requestEndpointUrl: string;
  readonly apiKey: string;
  readonly preferredApi: string;
  readonly providerClient?: Pick<ProviderClient, "requestJson">;
  readonly artifacts: ArtifactSink;
  readonly fake?: FakeOpenAiCompatibleServer;
}

class OpenAiCompatibleInferenceAdapter implements E2EInferenceAdapter {
  readonly provider = HOSTED_INFERENCE_PROVIDER;
  readonly providerName = HOSTED_INFERENCE_PROVIDER_NAME;
  readonly expectedRouteProvider = HOSTED_INFERENCE_PROVIDER_NAME;
  readonly contractLabel: string;

  readonly mode: "mock" | "internal-nvidia";
  readonly model: string;
  readonly endpointUrl: string;
  private readonly requestEndpointUrl: string;
  private readonly apiKey: string;
  private readonly preferredApi: string;
  private readonly providerClient: Pick<ProviderClient, "requestJson"> | undefined;
  private readonly artifacts: ArtifactSink;
  private readonly fake: FakeOpenAiCompatibleServer | undefined;

  constructor(options: OpenAiCompatibleInferenceAdapterOptions) {
    this.mode = options.mode;
    this.model = options.model;
    this.endpointUrl = options.endpointUrl;
    this.requestEndpointUrl = options.requestEndpointUrl;
    this.apiKey = options.apiKey;
    this.preferredApi = options.preferredApi;
    this.providerClient = options.providerClient;
    this.artifacts = options.artifacts;
    this.fake = options.fake;
    this.artifacts.addRedactionValues([options.apiKey]);
    this.contractLabel =
      options.mode === "mock"
        ? "fake OpenAI-compatible endpoint is staged as the compatible endpoint credential"
        : "NVIDIA_INFERENCE_API_KEY is staged as the compatible endpoint credential";
  }

  env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const sanitizedExtra = { ...extra };
    delete sanitizedExtra[PUBLIC_NVIDIA_SECRET];
    delete sanitizedExtra[HOSTED_INFERENCE_SECRET];
    delete sanitizedExtra.NEMOCLAW_E2E_USE_HOSTED_INFERENCE;
    return {
      ...sanitizedExtra,
      NEMOCLAW_E2E_INFERENCE_MODE: this.mode,
      ...(this.mode === "internal-nvidia" ? { NEMOCLAW_E2E_USE_HOSTED_INFERENCE: "1" } : {}),
      NEMOCLAW_PROVIDER: this.provider,
      NEMOCLAW_ENDPOINT_URL: this.endpointUrl,
      NEMOCLAW_MODEL: this.model,
      NEMOCLAW_COMPAT_MODEL: this.model,
      NEMOCLAW_PREFERRED_API: this.preferredApi,
      [HOSTED_INFERENCE_CREDENTIAL_ENV]: this.apiKey,
    };
  }

  redactionValues(): string[] {
    return [this.apiKey];
  }

  requestSummaries(): readonly FakeOpenAiCompatibleRequest[] | undefined {
    return this.fake?.requests();
  }

  async probeModels(artifactName: string): Promise<unknown> {
    if (this.providerClient) {
      return requestViaProvider(this.providerClient, {
        allowedHosts: INTERNAL_NVIDIA_ALLOWED_HOSTS,
        apiKey: this.apiKey,
        artifactName,
        curlMaxTimeSeconds: 15,
        endpointUrl: this.requestEndpointUrl,
        path: "models",
        redactionValues: this.redactionValues(),
        timeoutMs: MODEL_PROBE_TIMEOUT_MS,
      });
    }
    const response = await fetch(joinEndpoint(this.requestEndpointUrl, "models"), {
      signal: AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS),
    });
    const json = await responseJsonOrThrow(response, "model probe");
    // The mock reply is asserted by the caller. Keep a success marker in the
    // artifact without copying network-controlled response content to disk.
    await this.artifacts.writeJson(`${artifactName}.json`, {
      mode: "mock",
      probe: "models",
      responseReceived: true,
    });
    return json;
  }

  async directChat(
    prompt: string,
    options: { artifactName?: string; maxTokens?: number } = {},
  ): Promise<unknown> {
    const body = chatPayload(this.model, prompt, options.maxTokens);
    if (this.providerClient) {
      return requestViaProvider(this.providerClient, {
        allowedHosts: INTERNAL_NVIDIA_ALLOWED_HOSTS,
        apiKey: this.apiKey,
        artifactName: options.artifactName ?? "direct-compatible-chat",
        body,
        curlMaxTimeSeconds: 90,
        endpointUrl: this.requestEndpointUrl,
        path: "chat/completions",
        redactionValues: this.redactionValues(),
        timeoutMs: DIRECT_CHAT_TIMEOUT_MS,
      });
    }
    const response = await fetch(joinEndpoint(this.requestEndpointUrl, "chat/completions"), {
      body,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(DIRECT_CHAT_TIMEOUT_MS),
    });
    const json = await responseJsonOrThrow(response, "direct chat");
    await this.artifacts.writeJson(`${options.artifactName ?? "direct-compatible-chat"}.json`, {
      mode: "mock",
      probe: "direct-chat",
      responseReceived: true,
    });
    return json;
  }

  async close(): Promise<void> {
    if (!this.fake) return;
    try {
      await this.artifacts.writeJson("e2e-inference-adapter-requests.json", this.fake.requests());
    } finally {
      await this.fake.close();
    }
  }
}

class PublicNvidiaInferenceAdapter implements E2EInferenceAdapter {
  readonly mode = "public-nvidia";
  readonly provider = "cloud";
  readonly providerName = "nvidia";
  readonly endpointUrl = DEFAULT_PUBLIC_NVIDIA_BASE_URL;
  readonly expectedRouteProvider = "nvidia-prod";
  readonly contractLabel = "public NVIDIA Endpoints provider keeps nvapi validation centralized";

  readonly model: string;
  private readonly apiKey: string;
  private readonly providerClient: Pick<ProviderClient, "requestJson">;

  constructor(options: {
    readonly apiKey: string;
    readonly artifacts: ArtifactSink;
    readonly model: string;
    readonly providerClient: Pick<ProviderClient, "requestJson">;
  }) {
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.providerClient = options.providerClient;
    options.artifacts.addRedactionValues([options.apiKey]);
  }

  env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const sanitizedExtra = { ...extra };
    delete sanitizedExtra[PUBLIC_NVIDIA_SECRET];
    delete sanitizedExtra[HOSTED_INFERENCE_CREDENTIAL_ENV];
    delete sanitizedExtra.NEMOCLAW_E2E_USE_HOSTED_INFERENCE;
    return {
      ...sanitizedExtra,
      NEMOCLAW_E2E_INFERENCE_MODE: this.mode,
      NEMOCLAW_PROVIDER: this.provider,
      NEMOCLAW_MODEL: this.model,
      [HOSTED_INFERENCE_SECRET]: this.apiKey,
    };
  }

  redactionValues(): string[] {
    return [this.apiKey];
  }

  requestSummaries(): undefined {
    return undefined;
  }

  async probeModels(artifactName: string): Promise<unknown> {
    return requestViaProvider(this.providerClient, {
      allowedHosts: PUBLIC_NVIDIA_ALLOWED_HOSTS,
      apiKey: this.apiKey,
      artifactName,
      curlMaxTimeSeconds: 15,
      endpointUrl: this.endpointUrl,
      path: "models",
      redactionValues: this.redactionValues(),
      timeoutMs: MODEL_PROBE_TIMEOUT_MS,
    });
  }

  async directChat(
    prompt: string,
    options: { artifactName?: string; maxTokens?: number } = {},
  ): Promise<unknown> {
    return requestViaProvider(this.providerClient, {
      allowedHosts: PUBLIC_NVIDIA_ALLOWED_HOSTS,
      apiKey: this.apiKey,
      artifactName: options.artifactName ?? "direct-nvidia-chat",
      body: chatPayload(this.model, prompt, options.maxTokens),
      curlMaxTimeSeconds: 90,
      endpointUrl: this.endpointUrl,
      path: "chat/completions",
      redactionValues: this.redactionValues(),
      timeoutMs: DIRECT_CHAT_TIMEOUT_MS,
    });
  }

  async close(): Promise<void> {}
}

export async function createE2EInferenceAdapter(
  options: E2EInferenceAdapterOptions,
): Promise<E2EInferenceAdapter> {
  const env = options.env ?? process.env;
  const mode = normalizeMode(env);
  if (mode === "mock") {
    const model = env.NEMOCLAW_MODEL || env.NEMOCLAW_COMPAT_MODEL || DEFAULT_MOCK_MODEL;
    const apiKey = `mock-${randomBytes(32).toString("hex")}`;
    const fake = await startFakeOpenAiCompatibleServer({
      apiKey,
      chatContent: "PONG",
      // The fake stores only presence metadata, never request bodies or the canary value.
      requestCanaryMarker: E2E_MOCK_REQUEST_CANARY,
      // A Docker network namespace cannot reach host loopback through the host
      // alias, so listen on the bridge-facing interfaces. The workflow uses an
      // ephemeral ubuntu-latest VM, an OS-assigned port, and a per-run credential.
      host: "0.0.0.0",
      replyFromPrompt: true,
      model,
      publicHost: SANDBOX_HOST_ALIAS,
      progress: options.progress,
      requireAuth: true,
      responseText: "PONG",
    });
    try {
      await options.artifacts.writeJson("e2e-inference-adapter.json", {
        mode,
        model,
        endpointUrl: fake.baseUrl,
        expectedRouteProvider: HOSTED_INFERENCE_PROVIDER_NAME,
        publicHost: SANDBOX_HOST_ALIAS,
      });
      return new OpenAiCompatibleInferenceAdapter({
        mode,
        model,
        endpointUrl: fake.baseUrl,
        requestEndpointUrl: endpointForHost(fake.baseUrl),
        apiKey,
        preferredApi: "openai-completions",
        artifacts: options.artifacts,
        fake,
      });
    } catch (error) {
      await fake.close();
      throw error;
    }
  }
  if (mode === "internal-nvidia") {
    const hosted = requireHostedInferenceConfig(options.secrets, env);
    trustedProviderEndpoint(hosted.endpointUrl, { allowedHosts: INTERNAL_NVIDIA_ALLOWED_HOSTS });
    return new OpenAiCompatibleInferenceAdapter({
      mode,
      model: hosted.model,
      endpointUrl: hosted.endpointUrl,
      requestEndpointUrl: hosted.endpointUrl,
      apiKey: hosted.apiKey,
      preferredApi: hosted.env.NEMOCLAW_PREFERRED_API || "openai-completions",
      providerClient: options.provider,
      artifacts: options.artifacts,
    });
  }
  const apiKey = requirePublicNvidiaInferenceKey(options.secrets.required(PUBLIC_NVIDIA_SECRET));
  const model = env.NEMOCLAW_MODEL || DEFAULT_PUBLIC_NVIDIA_MODEL;
  return new PublicNvidiaInferenceAdapter({
    apiKey,
    artifacts: options.artifacts,
    model,
    providerClient: options.provider,
  });
}

export { DEFAULT_HOSTED_INFERENCE_MODEL as DEFAULT_INTERNAL_NVIDIA_MODEL };

/** Build the in-sandbox chat request without exposing a host credential. */
export function buildSandboxInferenceChatCommand(
  requestBody: string,
  logicalProvider: string,
  endpointUrl?: string,
  maxTimeSeconds: 60 | 90 = 90,
): [string, ...string[]] {
  const nativeCustom = logicalProvider === "compatible-endpoint" && endpointUrl;
  if (logicalProvider === NVIDIA_HOSTED_LOGICAL_PROVIDER || nativeCustom) {
    const auth = nativeCustom
      ? nativeLocalCredentialReference(logicalProvider, endpointUrl, "openclaw")
        ? NATIVE_LOCAL_AUTH_HEADER_SCRIPT
        : nativeHostedAuthHeaderScript({
            credentialEnv: "COMPATIBLE_API_KEY",
            api: "openai-completions",
          })
      : NATIVE_NVIDIA_AUTH_HEADER_SCRIPT;
    return [
      "bash",
      "-c",
      `${auth}; exec curl -fsS --max-time ${maxTimeSeconds} "$1" -H 'Content-Type: application/json' -H "$AUTH_HEADER" --data-raw "$2"`,
      "full-e2e-native-inference",
      `${(nativeCustom ? endpointUrl : NVIDIA_HOSTED_NATIVE_ENDPOINT).replace(/\/+$/u, "")}/chat/completions`,
      requestBody,
    ];
  }
  return [
    "curl",
    "-fsS",
    "--max-time",
    String(maxTimeSeconds),
    "https://inference.local/v1/chat/completions",
    "-H",
    "Content-Type: application/json",
    "--data-raw",
    requestBody,
  ];
}
