// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type * as TypeBoxModule from "typebox" with { "resolution-mode": "import" };
import type * as TypeBoxValueModule from "typebox/value" with { "resolution-mode": "import" };
import YAML from "yaml";
import {
  V1ALPHA1_EXPORT_API_VERSION,
  type V1Alpha1Export,
} from "../../../../src/lib/config/v1alpha1-export.ts";
import { unsafeEndpointUrlViolation } from "../../../../src/lib/core/endpoint-url-safety.ts";
import {
  exportedExplicitPolicy,
  V1_IMAGE_REF_PLACEHOLDER,
} from "../../../../src/lib/domain/config/export-document.ts";
import type { SandboxEntry } from "../../../../src/lib/state/registry/types.ts";
import {
  CONFIG_EXPORT_COMMAND_TIMEOUT_MS,
  CONFIG_EXPORT_POLICY_TIMEOUT_MS,
} from "../../../../tools/e2e/onboard-timeout-contract.mts";
import { type LoadedManifest, loadManifest } from "../../registry/manifests.ts";
import type {
  ConfigExportExpectation,
  ConfigExportRefusalCategory,
  TargetDefinition,
} from "../../registry/types.ts";
import type { ArtifactSink } from "../../fixtures/artifacts.ts";
import { buildAvailabilityProbeEnv } from "../../fixtures/availability-env.ts";
import {
  expectedExportImageRef,
  type ReleasePinSource,
} from "../../fixtures/config-export-image-evidence.ts";
import type { CleanupRegistry } from "../../fixtures/cleanup.ts";
import { resultText } from "../../fixtures/clients/command.ts";
import type { HostCliClient } from "../../fixtures/clients/host.ts";
import {
  HOSTED_INFERENCE_CREDENTIAL_ENV,
  HOSTED_INFERENCE_PROVIDER_NAME,
  HOSTED_INFERENCE_SECRET,
} from "../../fixtures/hosted-inference.ts";
import { CLI_DIST_ENTRYPOINT, REPO_ROOT } from "../../fixtures/paths.ts";
import type { SecretStore } from "../../fixtures/secrets.ts";
import type { ShellProbeResult } from "../../fixtures/shell-probe.ts";
import type { E2eHostMount, NemoClawInstance } from "../../fixtures/phases/onboarding.ts";

const { Type } = require("typebox") as typeof TypeBoxModule;
const { Check } = require("typebox/value") as typeof TypeBoxValueModule;

export const CONFIG_EXPORT_EVIDENCE_CONTRACT = "nemoclaw.config-export-evidence/v1" as const;
const EVIDENCE_FILE = "config-export-evidence.v1.json";
const EXPORT_FILE = "config-export.yaml";
const CONFIG_EXPORT_CAPTURE_LIMIT_BYTES = 64 * 1024;
const CONFIG_EXPORT_FILE_LIMIT_BYTES = 1024 * 1024;
const MAX_DIAGNOSTIC_LENGTH = 2_048;
const INTERNAL_TRANSPORT_PATTERN = /NEMOCLAW_[A-Z0-9_]+|openshell:resolve:env:/u;
const INTERNAL_TRANSPORT_MARKERS = ["NEMOCLAW_", "openshell:resolve:env"] as const;
const V1ALPHA1_NAME_PATTERN = "^[a-z][a-z0-9-]{0,39}$";
const V1ALPHA1_UUID_PATTERN =
  "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const V1ALPHA1_IMAGE_PATTERN = "^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$";
// The exporter takes this image from the release's ollama-proxy pin, or leaves the placeholder.
const OLLAMA_PROXY_IMAGE_PATTERN =
  "^ghcr\\.io/nvidia/nemoclaw/v1/ollama-proxy@sha256:[a-f0-9]{64}$";

const NonEmptyStringSchema = Type.String({ minLength: 1 });
const LocalNameSchema = Type.String({ pattern: V1ALPHA1_NAME_PATTERN });
const UnknownRecordSchema = Type.Record(Type.String(), Type.Unknown());
const CredentialSchema = Type.Object(
  { env: NonEmptyStringSchema },
  { additionalProperties: false },
);
const ExportRouteSchema = Type.Object(
  {
    name: LocalNameSchema,
    providerRef: LocalNameSchema,
    overrides: Type.Object(
      { model: NonEmptyStringSchema, maxTokens: Type.Optional(Type.Integer({ minimum: 1 })) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
const ExportToolsSchema = Type.Object(
  {
    enabled: Type.Optional(Type.Array(NonEmptyStringSchema)),
    blocked: Type.Optional(Type.Array(NonEmptyStringSchema, { minItems: 1 })),
  },
  { additionalProperties: false, minProperties: 1 },
);
const ExportSkillDirectoryEntrySchema = Type.Union([
  Type.Object({ folder: NonEmptyStringSchema }, { additionalProperties: false }),
  Type.Object({ skill: NonEmptyStringSchema }, { additionalProperties: false }),
]);
const ExportSkillsSchema = Type.Object(
  {
    directories: Type.Optional(Type.Array(ExportSkillDirectoryEntrySchema, { minItems: 1 })),
    duplicates: Type.Optional(Type.Literal("reject")),
    bundled: Type.Optional(
      Type.Object(
        {
          enabled: Type.Optional(Type.Boolean()),
          include: Type.Optional(Type.Array(NonEmptyStringSchema)),
          exclude: Type.Optional(Type.Array(NonEmptyStringSchema)),
        },
        { additionalProperties: false, minProperties: 1 },
      ),
    ),
  },
  { additionalProperties: false, minProperties: 1 },
);
const ExportStdioMcpServerSchema = Type.Object(
  {
    transport: Type.Literal("stdio"),
    url: NonEmptyStringSchema,
    args: Type.Optional(Type.Array(Type.String(), { minItems: 1 })),
    env: Type.Optional(Type.Record(NonEmptyStringSchema, Type.String(), { minProperties: 1 })),
    exposure: Type.Literal("harness_native"),
  },
  { additionalProperties: false },
);
const ExportRemoteMcpServerSchema = Type.Object(
  {
    transport: Type.Union([Type.Literal("streamable-http"), Type.Literal("sse")]),
    url: NonEmptyStringSchema,
    exposure: Type.Literal("harness_native"),
    custom_headers: Type.Optional(
      Type.Record(NonEmptyStringSchema, Type.String(), { minProperties: 1 }),
    ),
  },
  { additionalProperties: false },
);
const ExportMcpSchema = Type.Object(
  {
    servers: Type.Record(
      NonEmptyStringSchema,
      Type.Union([ExportStdioMcpServerSchema, ExportRemoteMcpServerSchema]),
      { minProperties: 1 },
    ),
  },
  { additionalProperties: false },
);
const ExportAgentSchema = Type.Object(
  {
    name: LocalNameSchema,
    inference: Type.Object(
      { routes: Type.Array(ExportRouteSchema, { minItems: 1 }) },
      { additionalProperties: false },
    ),
    auth: Type.Optional(
      Type.Object({ method: Type.Literal("api-key") }, { additionalProperties: false }),
    ),
    integrationRefs: Type.Optional(Type.Array(LocalNameSchema, { minItems: 1, uniqueItems: true })),
    tools: Type.Optional(ExportToolsSchema),
    skills: Type.Optional(ExportSkillsSchema),
    mcp: Type.Optional(ExportMcpSchema),
  },
  { additionalProperties: false },
);
// An OpenClaw search export loads exactly one search plugin from the mounted plugin volume.
const OpenClawExternalSearchPluginSchema = Type.Union(
  (["brave", "tavily"] as const).map((provider) =>
    Type.Object(
      {
        paths: Type.Tuple([Type.Literal(`/sandbox/plugins/${provider}`)]),
        entries: Type.Object(
          {
            [provider]: Type.Object(
              { enabled: Type.Literal(true) },
              { additionalProperties: false },
            ),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  ),
);
const OpenClawBundledMemoryCorePluginSchema = Type.Object(
  {
    entries: Type.Object(
      {
        "memory-core": Type.Object(
          {
            config: Type.Object(
              {
                dreaming: Type.Object({ enabled: Type.Boolean() }, { additionalProperties: false }),
              },
              { additionalProperties: false },
            ),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
const OpenClawInterfacesSchema = Type.Object(
  {
    dashboard: Type.Object(
      { port: Type.Integer({ minimum: 1024, maximum: 65_425 }) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
const HermesInterfacesSchema = Type.Object(
  {
    terminal: Type.Object(
      { port: Type.Integer({ minimum: 1024, maximum: 65_535 }) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
const OpenClawHarnessSettingsSchema = Type.Object(
  {
    channel_config: Type.Optional(UnknownRecordSchema),
    interfaces: Type.Optional(OpenClawInterfacesSchema),
    // Set with the Teams plugin, which makes OpenClaw slow to start.
    startup_timeout_seconds: Type.Optional(Type.Literal(75)),
    tools: Type.Optional(
      Type.Object(
        {
          toolSearch: Type.Optional(Type.Boolean()),
          codeMode: Type.Optional(Type.Boolean()),
          exec: Type.Optional(
            Type.Object({ notifyOnExit: Type.Boolean() }, { additionalProperties: false }),
          ),
        },
        { additionalProperties: false, minProperties: 1 },
      ),
    ),
    plugins: Type.Optional(
      Type.Object(
        {
          bundled: Type.Optional(OpenClawBundledMemoryCorePluginSchema),
          external: Type.Optional(
            Type.Union([OpenClawExternalSearchPluginSchema, UnknownRecordSchema]),
          ),
        },
        { additionalProperties: false, minProperties: 1 },
      ),
    ),
  },
  { additionalProperties: false, minProperties: 1 },
);
const HermesHarnessSettingsSchema = Type.Object(
  {
    interfaces: Type.Optional(HermesInterfacesSchema),
    platforms: Type.Optional(UnknownRecordSchema),
    telegram: Type.Optional(UnknownRecordSchema),
    discord: Type.Optional(UnknownRecordSchema),
    slack: Type.Optional(UnknownRecordSchema),
    tools: Type.Optional(
      Type.Object(
        {
          tool_search: Type.Object({ enabled: Type.Boolean() }, { additionalProperties: false }),
        },
        { additionalProperties: false },
      ),
    ),
    plugins: Type.Optional(Type.Record(NonEmptyStringSchema, Type.Unknown(), { minProperties: 1 })),
  },
  { additionalProperties: false, minProperties: 1 },
);
const ExportHarnessRuntimeSchema = Type.Optional(
  Type.Object({ timeout_seconds: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
);
const ExportSandboxFields = {
  image: Type.Object(
    { ref: Type.String({ pattern: V1ALPHA1_IMAGE_PATTERN }) },
    { additionalProperties: false },
  ),
  driverConfig: Type.Optional(
    Type.Object(
      {
        docker: Type.Object(
          {
            // One read-only volume holds the search plugin and the channel plugins.
            mounts: Type.Tuple([
              Type.Object(
                {
                  type: Type.Literal("volume"),
                  source: Type.String({
                    pattern: `^openclaw-plugins-${V1ALPHA1_UUID_PATTERN.slice(1)}`,
                  }),
                  target: Type.Literal("/sandbox/plugins"),
                  read_only: Type.Literal(true),
                },
                { additionalProperties: false },
              ),
            ]),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  ),
  // The Teams webhook: the sandbox port that the gateway serves, with the caller's bearer token.
  serviceExposures: Type.Optional(
    Type.Object(
      {
        teams: Type.Object(
          {
            targetPort: Type.Integer({ minimum: 1, maximum: 65535 }),
            authorizationMode: Type.Literal("BEARER_PASSTHROUGH"),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  ),
  network: Type.Object(
    { policy: Type.Object({ explicit: UnknownRecordSchema }, { additionalProperties: false }) },
    { additionalProperties: false },
  ),
};
const ApiRuleSchema = Type.Object(
  {
    allow: Type.Object(
      { method: NonEmptyStringSchema, path: NonEmptyStringSchema },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
const BraveSearchApiSchema = Type.Object(
  {
    kind: Type.Literal("api"),
    endpoints: Type.Tuple([Type.Literal("https://api.search.brave.com")]),
    credential: CredentialSchema,
    sandboxEnv: Type.Literal("BRAVE_API_KEY"),
    authStyle: Type.Literal("header"),
    headerName: Type.Literal("X-Subscription-Token"),
    rules: Type.Array(ApiRuleSchema, { minItems: 1 }),
  },
  { additionalProperties: false },
);
const TavilySearchApiSchema = Type.Object(
  {
    kind: Type.Literal("api"),
    endpoints: Type.Tuple([Type.Literal("https://api.tavily.com")]),
    credential: CredentialSchema,
    sandboxEnv: Type.Literal("TAVILY_API_KEY"),
    rules: Type.Array(ApiRuleSchema, { minItems: 1 }),
  },
  { additionalProperties: false },
);
// A channel's API: Telegram sends its token in the request path, Discord in a header and in its
// gateway's WebSocket messages, which takes no request rules.
const MessagingApiSchema = Type.Object(
  {
    kind: Type.Literal("api"),
    endpoints: Type.Array(NonEmptyStringSchema, { minItems: 1, maxItems: 2 }),
    credential: CredentialSchema,
    sandboxEnv: NonEmptyStringSchema,
    authStyle: Type.Union([Type.Literal("header"), Type.Literal("pathSubtree")]),
    headerName: Type.Optional(NonEmptyStringSchema),
    pathTemplate: Type.Optional(NonEmptyStringSchema),
    rules: Type.Optional(Type.Array(ApiRuleSchema, { minItems: 1 })),
  },
  { additionalProperties: false },
);
// Slack's app token takes v1's default style, so it names none. v1 takes request rules only
// for one endpoint, and this integration names the Socket Mode request and its two hosts.
const SocketModeApiSchema = Type.Object(
  {
    kind: Type.Literal("api"),
    endpoints: Type.Array(NonEmptyStringSchema, { minItems: 1, maxItems: 3 }),
    credential: CredentialSchema,
    sandboxEnv: NonEmptyStringSchema,
  },
  { additionalProperties: false },
);
// Slack's bot token and Teams's client secret take the default style too. Each integration
// names the one host that takes the secret, so it keeps the source's request rules.
const OneHostApiSchema = Type.Object(
  {
    kind: Type.Literal("api"),
    endpoints: Type.Array(NonEmptyStringSchema, { minItems: 1, maxItems: 1 }),
    credential: CredentialSchema,
    sandboxEnv: NonEmptyStringSchema,
    rules: Type.Array(ApiRuleSchema, { minItems: 1 }),
  },
  { additionalProperties: false },
);
const ExportApiIntegrationSchema = Type.Object(
  {
    kind: Type.Literal("api"),
    endpoints: Type.Array(NonEmptyStringSchema, { minItems: 1 }),
    credential: CredentialSchema,
    sandboxEnv: Type.Optional(NonEmptyStringSchema),
    authStyle: Type.Optional(
      Type.Union([Type.Literal("bearer"), Type.Literal("header"), Type.Literal("pathSubtree")]),
    ),
    headerName: Type.Optional(NonEmptyStringSchema),
    pathTemplate: Type.Optional(NonEmptyStringSchema),
    rules: Type.Optional(Type.Array(ApiRuleSchema, { minItems: 1 })),
  },
  { additionalProperties: false },
);
const ExportIntegrationsSchema = Type.Refine(
  Type.Record(
    LocalNameSchema,
    Type.Union([
      BraveSearchApiSchema,
      TavilySearchApiSchema,
      MessagingApiSchema,
      SocketModeApiSchema,
      OneHostApiSchema,
      ExportApiIntegrationSchema,
    ]),
    { minProperties: 1 },
  ),
  (value) => {
    if ("brave-search" in value && "tavily-search" in value) return false;
    return Object.entries(value).every(([name, entry]) => {
      if (name === "brave-search") return Check(BraveSearchApiSchema, entry);
      if (name === "tavily-search") return Check(TavilySearchApiSchema, entry);
      if (name === "telegram" || name === "discord") return Check(MessagingApiSchema, entry);
      if (name === "slack" || name === "teams") return Check(OneHostApiSchema, entry);
      if (name === "slack-app") return Check(SocketModeApiSchema, entry);
      return (
        entry.endpoints[0] !== "https://api.search.brave.com" &&
        entry.endpoints[0] !== "https://api.tavily.com" &&
        (!("authStyle" in entry) ||
          entry.authStyle !== "header" ||
          ("headerName" in entry && entry.headerName !== undefined))
      );
    });
  },
);
const ExportHarnessSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("nvidia.fabric.openclaw"),
      runtime: ExportHarnessRuntimeSchema,
      settings: Type.Optional(OpenClawHarnessSettingsSchema),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("nvidia.fabric.hermes"),
      runtime: ExportHarnessRuntimeSchema,
      settings: Type.Optional(HermesHarnessSettingsSchema),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("nvidia.fabric.langchain.deepagents"),
      runtime: ExportHarnessRuntimeSchema,
    },
    { additionalProperties: false },
  ),
]);
const ExportSandboxSchema = Type.Object(
  {
    ...ExportSandboxFields,
    harness: ExportHarnessSchema,
    agent: ExportAgentSchema,
  },
  { additionalProperties: false },
);
const HostedInferenceProviderSchema = Type.Object(
  {
    provider: Type.Union([Type.Literal("anthropic"), Type.Literal("openai")]),
    api: Type.Union([
      Type.Literal("anthropic-messages"),
      Type.Literal("openai-completions"),
      Type.Literal("openai-responses"),
    ]),
    endpoint: NonEmptyStringSchema,
    credential: Type.Optional(CredentialSchema),
  },
  { additionalProperties: false },
);
const ServiceInferenceProviderSchema = Type.Object(
  {
    provider: Type.Literal("openai"),
    api: Type.Literal("openai-completions"),
    serviceRef: LocalNameSchema,
  },
  { additionalProperties: false },
);
const OllamaProxyServiceSchema = Type.Object(
  {
    kind: Type.Literal("ollamaProxy"),
    image: Type.Union([
      Type.Literal(V1_IMAGE_REF_PLACEHOLDER),
      Type.String({ pattern: OLLAMA_PROXY_IMAGE_PATTERN }),
    ]),
    endpoint: NonEmptyStringSchema,
    upstream: Type.Object(
      {
        endpoint: NonEmptyStringSchema,
        model: Type.Object(
          {
            name: NonEmptyStringSchema,
            digest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
const VllmServiceSchema = Type.Object(
  {
    kind: Type.Literal("vllm"),
    authentication: Type.Literal("bearer"),
    hardware: Type.Object(
      {
        architecture: Type.Literal("amd64"),
        minComputeCapability: Type.Literal(90),
        minGpuMemoryBytes: Type.Literal(96_000_000_000),
        minDriverMajor: Type.Literal(580),
      },
      { additionalProperties: false },
    ),
    container: Type.Object(
      { ipc: Type.Literal("host"), sharedMemoryGiB: Type.Literal(32) },
      { additionalProperties: false },
    ),
    image: Type.Literal(V1_IMAGE_REF_PLACEHOLDER),
    model: Type.Object(
      {
        repository: Type.Literal("nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4"),
        revision: Type.Literal("0dcd680e5585c791728c83342b311d0a0026dbeb"),
      },
      { additionalProperties: false },
    ),
    serving: Type.Object(
      {
        modelName: Type.Literal("nvidia-nemotron-3.5-lightning-30b-a3b-nvfp4"),
        mambaBackend: Type.Literal("flashinfer"),
        enforceEager: Type.Literal(false),
        toolParser: Type.Literal("qwen3_coder"),
        reasoningParser: Type.Literal("nemotron_v3"),
        port: Type.Integer({ minimum: 1, maximum: 65_535 }),
        contextTokens: Type.Literal(65_536),
        maxSequences: Type.Literal(1),
        batchTokens: Type.Literal(4096),
        startupTimeoutSeconds: Type.Literal(1800),
      },
      { additionalProperties: false },
    ),
    memory: Type.Object(
      { gpuMemoryUtilization: Type.Literal(0.75) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
const ConfigExportDocumentSchema = Type.Object(
  {
    apiVersion: Type.Literal(V1ALPHA1_EXPORT_API_VERSION),
    kind: Type.Literal("NemoClawConfig"),
    metadata: Type.Object(
      {
        name: LocalNameSchema,
        uid: Type.String({ pattern: V1ALPHA1_UUID_PATTERN }),
      },
      { additionalProperties: false },
    ),
    spec: Type.Object(
      {
        gateway: Type.Object(
          {
            management: Type.Literal("managed"),
            target: Type.Object(
              {
                docker: Type.Object(
                  { port: Type.Integer({ minimum: 1024, maximum: 65_535 }) },
                  { additionalProperties: false },
                ),
              },
              { additionalProperties: false },
            ),
            config: Type.Optional(
              Type.Object(
                {
                  "openshell.drivers.docker": Type.Object(
                    { allow_driver_config: Type.Literal(true) },
                    { additionalProperties: false },
                  ),
                },
                { additionalProperties: false },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        services: Type.Optional(
          Type.Record(LocalNameSchema, Type.Union([OllamaProxyServiceSchema, VllmServiceSchema])),
        ),
        inferenceProviders: Type.Record(
          LocalNameSchema,
          Type.Union([HostedInferenceProviderSchema, ServiceInferenceProviderSchema]),
          { minProperties: 1 },
        ),
        integrations: Type.Optional(ExportIntegrationsSchema),
        sandboxes: Type.Record(LocalNameSchema, ExportSandboxSchema, {
          minProperties: 1,
          maxProperties: 1,
        }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type ConfigExportClassification =
  | "success"
  | "expected-refusal"
  | "no-usable-sandbox"
  | "failure";

export type ConfigExportFailureStage =
  | "transport"
  | "export"
  | "security"
  | "observation"
  | "verification"
  | "cleanup";

export interface ConfigExportProducer {
  sourceRevision: string;
  cliVersion: string;
  cliArtifactSha256: string;
}

export interface ConfigExportSemantics {
  sandboxName: string | null;
  agent: string | null;
  runtimeProvider: string | null;
  gatewayPort: number | null;
  dashboardInterfacePort: number | null;
  imageRef: string | null;
  inferenceProviderName: string | null;
  inferenceProvider: string | null;
  inferenceApi: string | null;
  inferenceEndpoint: string | null;
  model: string | null;
  credentialReference: string | null;
  routeName: string | null;
  routeProviderReference: string | null;
  policySha256: string | null;
  enabledFeatures: string[];
}

export interface ConfigExportVerification {
  id: string;
  passed: boolean;
  expected: unknown;
  actual: unknown;
}

export interface ConfigExportCommandOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  outputPublished: boolean;
}

export interface ConfigExportEvidenceEnvelope {
  contract: typeof CONFIG_EXPORT_EVIDENCE_CONTRACT;
  scenarioId: string;
  expectation: ConfigExportExpectation;
  classification: ConfigExportClassification;
  passed: boolean;
  producer: ConfigExportProducer;
  expectedRefusalCategory?: ConfigExportRefusalCategory;
  observedRefusalCategory?: string;
  expected?: ConfigExportSemantics;
  observed?: ConfigExportSemantics;
  verifications: ConfigExportVerification[];
  command?: ConfigExportCommandOutcome;
  export?: {
    bytes: string;
    byteLength: number;
    sha256: string;
  };
  security: {
    knownSecretsAbsent: boolean | null;
    internalTransportsAbsent: boolean | null;
  };
  cleanup: {
    registeredBeforeExport: boolean;
    succeeded: boolean;
    diagnostic?: string;
  };
  elapsedMs: number;
  failureStage?: ConfigExportFailureStage;
  diagnostic?: string;
}

export type ConfigExportRegistryEntry = Pick<
  SandboxEntry,
  | "name"
  | "agent"
  | "dashboardPort"
  | "openshellDriver"
  | "gatewayName"
  | "gatewayPort"
  | "provider"
  | "preferredInferenceApi"
  | "endpointUrl"
  | "model"
  | "credentialEnv"
  | "dcodeAutoApprovalMode"
  | "hermesApiPort"
  | "hermesDashboardEnabled"
  | "hermesDashboardPort"
  | "hermesDashboardInternalPort"
  | "hermesDashboardTui"
  | "workload"
  | "observabilityEnabled"
  | "toolDisclosure"
  | "webSearchEnabled"
  | "webSearchProvider"
>;

export interface ConfigExportRegistry {
  sandboxes: Record<string, ConfigExportRegistryEntry>;
}

export type ConfigExportDocument = V1Alpha1Export;

/**
 * What a v1 deployment needs to find each secret: the integrations that each sandbox's agent
 * uses, and the variable that each integration reads its credential from.
 */
export interface PublishedIntegrationFields {
  integrationRefs: Record<string, string[]>;
  credentialEnv: Record<string, string>;
}

/** Read each sandbox's integration references and each integration's credential variable. */
export function publishedIntegrationFields(
  document: ConfigExportDocument,
): PublishedIntegrationFields {
  return {
    integrationRefs: Object.fromEntries(
      Object.entries(document.spec.sandboxes).map(([name, sandbox]) => [
        name,
        [...(sandbox.agent.integrationRefs ?? [])],
      ]),
    ),
    credentialEnv: Object.fromEntries(
      Object.entries(document.spec.integrations ?? {}).map(([name, integration]) => [
        name,
        integration.credential.env,
      ]),
    ),
  };
}

export interface ConfigExportValidationDependencies {
  closeFile(file: number): void;
  inspectFile(filePath: string): {
    device: number;
    inode: number;
    isFile: boolean;
    linkCount: number;
    size: number;
  };
  inspectOpenFile(file: number): {
    device: number;
    inode: number;
    isFile: boolean;
    linkCount: number;
    size: number;
  };
  loadManifest(filePath: string): LoadedManifest;
  loadRegistry(): ConfigExportRegistry;
  makeTempDirectory(prefix: string): string;
  now(): number;
  openFileNoFollow(filePath: string): number;
  parseConfig(raw: string): ConfigExportDocument;
  producer(): ConfigExportProducer;
  readOpenFile(file: number, limitBytes: number): string;
  removeDirectory(directory: string): void;
  /** Replaces the GitHub release lookup, for unit tests. */
  releasePins?: ReleasePinSource;
}

const DEFAULT_DEPENDENCIES: ConfigExportValidationDependencies = {
  closeFile: fs.closeSync,
  inspectFile: (filePath) => {
    const stat = fs.lstatSync(filePath);
    return {
      device: stat.dev,
      inode: stat.ino,
      isFile: stat.isFile(),
      linkCount: stat.nlink,
      size: stat.size,
    };
  },
  inspectOpenFile: (file) => {
    const stat = fs.fstatSync(file);
    return {
      device: stat.dev,
      inode: stat.ino,
      isFile: stat.isFile(),
      linkCount: stat.nlink,
      size: stat.size,
    };
  },
  loadManifest,
  loadRegistry: readRegistry,
  makeTempDirectory: (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix)),
  now: Date.now,
  openFileNoFollow: (filePath) =>
    fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW),
  parseConfig: parseConfigExport,
  producer: readProducer,
  readOpenFile: (file, limitBytes) => {
    const buffer = Buffer.alloc(limitBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = fs.readSync(file, buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString("utf8");
  },
  removeDirectory: (directory) => fs.rmSync(directory, { force: true, recursive: true }),
};

function requiredRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`exported configuration field '${field}' must be an object`);
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`exported configuration field '${field}' must be a non-empty string`);
  }
  return value;
}

export function parseConfigExport(raw: string): ConfigExportDocument {
  const document: unknown = YAML.parse(raw);
  if (!Check(ConfigExportDocumentSchema, document)) {
    throw new Error("exported configuration must match the complete v1alpha1 export contract");
  }
  return document as ConfigExportDocument;
}

function readRegistry(): ConfigExportRegistry {
  const registryPath = path.join(process.env.HOME ?? os.homedir(), ".nemoclaw", "sandboxes.json");
  const root = requiredRecord(JSON.parse(fs.readFileSync(registryPath, "utf8")), "registry");
  const sandboxes = requiredRecord(root.sandboxes, "registry.sandboxes");
  return { sandboxes: sandboxes as Record<string, ConfigExportRegistryEntry> };
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function exportedHarnessKind(agent: string | null | undefined): string | null {
  if (agent === "langchain-deepagents-code") return "nvidia.fabric.langchain.deepagents";
  return agent ? `nvidia.fabric.${agent}` : null;
}

function exportedProviderName(provider: string | null | undefined): string | null {
  if (!provider) return null;
  const normalized = provider
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gu, "");
  return `hosted-${normalized || "provider"}`.slice(0, 40).replace(/[^a-z0-9]+$/gu, "");
}

/** The integration fields that the source's web search setting calls for. */
function expectedIntegrationFields(entry: ConfigExportRegistryEntry): PublishedIntegrationFields {
  const searchProvider = entry.webSearchEnabled === true ? entry.webSearchProvider : null;
  if (
    entry.webSearchEnabled === true &&
    searchProvider !== "brave" &&
    searchProvider !== "tavily"
  ) {
    throw new Error("the live web-search provider is missing or unsupported");
  }
  const integration = searchProvider ? `${searchProvider}-search` : null;
  return {
    integrationRefs: { [entry.name]: integration ? [integration] : [] },
    credentialEnv: integration
      ? { [integration]: searchProvider === "brave" ? "BRAVE_API_KEY" : "TAVILY_API_KEY" }
      : {},
  };
}

function readProducer(): ConfigExportProducer {
  const buildIdentity = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "dist", "build-identity.json"), "utf8"),
  ) as { nemoclawVersion?: unknown; sourceRevision?: unknown };
  if (
    typeof buildIdentity.sourceRevision !== "string" ||
    !/^[0-9a-f]{40,64}$/u.test(buildIdentity.sourceRevision)
  ) {
    throw new Error("config export evidence requires an exact source revision");
  }
  if (
    typeof buildIdentity.nemoclawVersion !== "string" ||
    buildIdentity.nemoclawVersion.trim() === ""
  ) {
    throw new Error("config export evidence requires an exact CLI version");
  }
  return {
    sourceRevision: buildIdentity.sourceRevision,
    cliVersion: buildIdentity.nemoclawVersion,
    cliArtifactSha256: sha256(fs.readFileSync(CLI_DIST_ENTRYPOINT)),
  };
}

function enabledManifestFeatures(manifest: LoadedManifest): string[] {
  // OpenClaw observability is not exported: v1 has no equivalent, and the command warns instead.
  return Object.entries(manifest.document.spec.onboarding.features ?? {})
    .filter(([name, value]) => name === "webSearch" && value === true)
    .map(([name]) => name)
    .sort();
}

/** Brave and Tavily search APIs, which the export writes as `kind: api` integrations. */
function isSearchEndpoint(endpoint: string | undefined): boolean {
  return endpoint === "https://api.search.brave.com" || endpoint === "https://api.tavily.com";
}

function observedFeatures(
  document: ConfigExportDocument,
  sandbox: V1Alpha1Export["spec"]["sandboxes"][string] | undefined,
): string[] {
  const features: string[] = [];
  if (
    sandbox?.agent.integrationRefs?.some((name) => {
      const integration = document.spec.integrations?.[name];
      return integration?.kind === "api" && isSearchEndpoint(integration.endpoints[0]);
    })
  ) {
    features.push("webSearch");
  }
  return features.sort();
}

async function readEffectivePolicyDocument(
  host: HostCliClient,
  secrets: SecretStore,
  gatewayName: string,
  sandboxName: string,
): Promise<string> {
  const { createCliOpenShellSandboxPolicyReader, namedOpenShellGateway } =
    await import("../../../../src/lib/adapters/openshell/sandbox-policy-cli.ts");
  const reader = createCliOpenShellSandboxPolicyReader({
    capture: async (args, options) => {
      const result = await host.command(host.openshellCommandPath, args, {
        artifactName: "config-export-effective-policy",
        env: buildAvailabilityProbeEnv(),
        captureLimitBytes: options.outputLimitBytes,
        persistArtifacts: false,
        redactionValues: secrets.redactionValues(),
        timeoutMs: options.timeout,
      });
      if (
        Buffer.byteLength(result.stdout, "utf8") > options.outputLimitBytes ||
        /^\[shell-probe omitted \d+ earlier bytes;/u.test(result.stdout)
      ) {
        throw new Error("the effective sandbox policy exceeds the observation limit");
      }
      return {
        status: result.exitCode,
        output: `${result.stderr}\n${result.stdout}`.trim(),
        stdout: result.stdout,
        stderr: result.stderr,
        ...(result.timedOut
          ? {
              error: Object.assign(new Error("OpenShell policy read timed out"), {
                code: "ETIMEDOUT",
              }),
            }
          : {}),
      };
    },
    defaultTimeoutMs: CONFIG_EXPORT_POLICY_TIMEOUT_MS,
  });
  const policy = await reader.readSandboxPolicy({
    target: namedOpenShellGateway(gatewayName),
    sandboxName,
    scope: "base",
  });
  if (!policy.ok) {
    throw new Error("the effective sandbox policy could not be read");
  }
  return policy.value.document;
}

function semanticsFromDocument(document: ConfigExportDocument): ConfigExportSemantics {
  const [sandboxName, sandbox] = Object.entries(document.spec.sandboxes)[0] ?? [];
  const agent = sandbox?.agent;
  const route = agent?.inference.routes[0];
  const providerName = route?.providerRef;
  const provider = providerName ? document.spec.inferenceProviders[providerName] : undefined;
  return {
    sandboxName: sandboxName ?? null,
    agent: sandbox?.harness.kind ?? null,
    runtimeProvider: Object.keys(document.spec.gateway.target)[0] ?? null,
    gatewayPort: document.spec.gateway.target.docker.port,
    dashboardInterfacePort:
      sandbox?.harness.kind === "nvidia.fabric.openclaw"
        ? (sandbox.harness.settings?.interfaces?.dashboard?.port ?? null)
        : null,
    imageRef: sandbox?.image?.ref ?? null,
    inferenceProviderName: provider ? (providerName ?? null) : null,
    inferenceProvider: provider?.provider ?? null,
    inferenceApi: provider?.api ?? null,
    inferenceEndpoint: provider && "endpoint" in provider ? (provider.endpoint ?? null) : null,
    model: route?.overrides?.model ?? null,
    credentialReference:
      provider && "credential" in provider ? (provider.credential?.env ?? null) : null,
    routeName: route?.name ?? null,
    routeProviderReference: route?.providerRef ?? null,
    policySha256: sandbox ? sha256(canonicalJson(sandbox.network.policy.explicit)) : null,
    enabledFeatures: observedFeatures(document, sandbox),
  };
}

async function expectedSemantics(
  target: TargetDefinition,
  instance: NemoClawInstance,
  host: HostCliClient,
  secrets: SecretStore,
  dependencies: ConfigExportValidationDependencies,
): Promise<ConfigExportSemantics> {
  const manifest = dependencies.loadManifest(path.join(REPO_ROOT, target.manifestPath));
  const entry = dependencies.loadRegistry().sandboxes[instance.sandboxName];
  if (!entry) throw new Error("the live sandbox is missing from the NemoClaw registry");
  if (
    entry.name !== instance.sandboxName ||
    entry.agent !== manifest.document.spec.onboarding.agent
  ) {
    throw new Error("the live sandbox identity does not match the target manifest");
  }
  if (entry.workload?.kind !== "managed-image") {
    throw new Error("automatic config export validation requires an immutable managed image");
  }
  requiredString(entry.workload.reference, "registry workload reference");
  if (!entry.gatewayName) throw new Error("the live sandbox is missing its gateway binding");
  if (unsafeEndpointUrlViolation(entry.endpointUrl)) {
    throw new Error("the live inference endpoint is unsafe");
  }
  const policyDocument = await readEffectivePolicyDocument(
    host,
    secrets,
    entry.gatewayName,
    instance.sandboxName,
  );
  const credentialReference = entry.credentialEnv ?? null;
  const usesHostedAdapter =
    process.env.NEMOCLAW_E2E_USE_HOSTED_INFERENCE === "1" &&
    manifest.document.spec.onboarding.provider === "nvidia" &&
    entry.provider === HOSTED_INFERENCE_PROVIDER_NAME;
  const declaredCredentialReferences = (manifest.document.spec.state?.credentialRefs ?? []).map(
    (reference) =>
      usesHostedAdapter && reference === HOSTED_INFERENCE_SECRET
        ? HOSTED_INFERENCE_CREDENTIAL_ENV
        : reference,
  );
  if (credentialReference && !declaredCredentialReferences.includes(credentialReference)) {
    throw new Error("the live credential reference is not declared by the target manifest");
  }
  if (entry.agent === "langchain-deepagents-code") {
    if (
      entry.dcodeAutoApprovalMode !== "disabled" ||
      entry.observabilityEnabled !== false ||
      entry.webSearchEnabled === true ||
      (entry.webSearchProvider !== undefined && entry.webSearchProvider !== null) ||
      (entry.toolDisclosure !== undefined && entry.toolDisclosure !== "progressive")
    ) {
      throw new Error("the live Deep Agents sandbox is not at the exportable disabled baseline");
    }
  }
  const expectedPolicy = exportedExplicitPolicy(
    requiredRecord(YAML.parse(policyDocument), "base policy"),
  );
  const openClawDashboardPort = entry.agent === "openclaw" ? (entry.dashboardPort ?? 18_789) : null;
  return {
    sandboxName: instance.sandboxName,
    agent: exportedHarnessKind(manifest.document.spec.onboarding.agent),
    runtimeProvider: entry.openshellDriver ?? null,
    gatewayPort: entry.gatewayPort ?? null,
    dashboardInterfacePort:
      openClawDashboardPort !== null &&
      openClawDashboardPort >= 1024 &&
      openClawDashboardPort <= 65_425
        ? openClawDashboardPort
        : null,
    imageRef: V1_IMAGE_REF_PLACEHOLDER,
    inferenceProviderName: exportedProviderName(entry.provider),
    inferenceProvider:
      entry.preferredInferenceApi === "anthropic-messages" ? "anthropic" : "openai",
    inferenceApi: entry.preferredInferenceApi ?? null,
    inferenceEndpoint: entry.endpointUrl ?? null,
    model: entry.model ?? null,
    credentialReference,
    routeName: "primary",
    routeProviderReference: null,
    policySha256: sha256(canonicalJson(expectedPolicy)),
    enabledFeatures:
      entry.agent === "langchain-deepagents-code" ? [] : enabledManifestFeatures(manifest),
  };
}

function compareSemantics(
  expected: ConfigExportSemantics,
  observed: ConfigExportSemantics,
): ConfigExportVerification[] {
  const scalarFields = [
    "sandboxName",
    "agent",
    "runtimeProvider",
    "gatewayPort",
    "dashboardInterfacePort",
    "imageRef",
    "inferenceProviderName",
    "inferenceProvider",
    "inferenceApi",
    "inferenceEndpoint",
    "model",
    "credentialReference",
    "routeName",
    "policySha256",
    "enabledFeatures",
  ] as const;
  const checks: ConfigExportVerification[] = scalarFields.map((field) => ({
    id: field,
    passed: isDeepStrictEqual(observed[field], expected[field]),
    expected: expected[field],
    actual: observed[field],
  }));
  checks.push({
    id: "routeProviderReference",
    passed:
      observed.routeProviderReference !== null &&
      observed.routeProviderReference === observed.inferenceProviderName,
    expected: "the selected provider name",
    actual: observed.routeProviderReference,
  });
  return checks;
}

function boundedDiagnostic(secretStore: SecretStore, value: unknown): string {
  const raw = value instanceof Error ? value.message : String(value);
  if (
    containsKnownSecretText(raw, secretStore.redactionValues()) ||
    containsInternalTransportText(raw)
  ) {
    return "[REDACTED]";
  }
  return secretStore.redact(raw).slice(0, MAX_DIAGNOSTIC_LENGTH);
}

/** Both callers use --json; match only the current runtime-specific refusal. */
export function isPodmanConfigExportRefusal(
  result: Pick<ShellProbeResult, "exitCode" | "signal" | "timedOut" | "stdout" | "stderr">,
  outputExists: boolean,
): boolean {
  try {
    const output = JSON.parse(resultText(result)) as { error?: { message?: unknown } };
    // oclif JSON mode exits 1; error.oclif.exit records the underlying error code.
    return (
      result.exitCode === 1 &&
      result.signal === null &&
      !result.timedOut &&
      !outputExists &&
      output?.error?.message ===
        "Config export failed (unsupported).\nspec.sandboxes[].runtime.provider (unsupported): V1alpha1 export currently supports the Docker runtime; Podman compatibility is deferred."
    );
  } catch {
    return false;
  }
}

function refusalCategory(output: string): string | undefined {
  return /Config export failed \(([a-z-]+)\)/u.exec(output)?.[1];
}

function decodedScalarsMatch(
  value: unknown,
  matches: (value: string) => boolean,
  visited = new WeakSet<object>(),
): boolean {
  if (typeof value === "string") return matches(value);
  if (value instanceof Uint8Array) return matches(Buffer.from(value).toString("utf8"));
  if (value === null || typeof value !== "object" || visited.has(value)) return false;
  visited.add(value);
  if (Array.isArray(value)) {
    return value.some((entry) => decodedScalarsMatch(entry, matches, visited));
  }
  return Object.entries(value).some(
    ([key, entry]) => matches(key) || decodedScalarsMatch(entry, matches, visited),
  );
}

function encodedSensitiveValues(values: readonly string[]): string[] {
  const encoded = new Set<string>();
  for (const value of values) {
    if (value.length === 0) continue;
    const base64 = Buffer.from(value, "utf8").toString("base64");
    encoded.add(base64);
    encoded.add(base64.replace(/=+$/u, ""));
    const base64url = base64.replace(/\+/gu, "-").replace(/\//gu, "_");
    encoded.add(base64url);
    encoded.add(base64url.replace(/=+$/u, ""));
  }
  return [...encoded];
}

function decodePercentEncodedText(raw: string): string {
  let decoded = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = decoded.replace(/(?:%[0-9a-f]{2})+/giu, (encoded) => {
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded;
      }
    });
    if (next === decoded) return decoded;
    decoded = next;
  }
  return decoded;
}

function normalizedSecretScanText(raw: string): string {
  const decodedEscapes = decodePercentEncodedText(raw)
    .replace(/\\x([0-9a-f]{2})/giu, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/\\u([0-9a-f]{4})/giu, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/\\U([0-9a-f]{8})/gu, (_match, hex: string) => {
      const codePoint = Number.parseInt(hex, 16);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : "";
    })
    .replace(/\\[nrt]/gu, "");
  return decodedEscapes.replace(/[\s#'"`>|\\]/gu, "");
}

function containsSensitiveText(raw: string, values: readonly string[]): boolean {
  const normalizedRaw = normalizedSecretScanText(raw);
  return [...values, ...encodedSensitiveValues(values)].some(
    (value) => value.length > 0 && normalizedRaw.includes(normalizedSecretScanText(value)),
  );
}

function containsKnownSecretText(raw: string, secretValues: readonly string[]): boolean {
  return containsSensitiveText(raw, secretValues);
}

function containsInternalTransportText(raw: string): boolean {
  return containsSensitiveText(raw, INTERNAL_TRANSPORT_MARKERS);
}

export interface ConfigExportArtifactSafety {
  readonly internalTransportsAbsent: boolean;
  readonly knownSecretsAbsent: boolean;
}

/** Inspect raw and decoded YAML before it crosses the retained-artifact boundary. */
export function inspectConfigExportArtifactSafety(
  raw: string,
  secretValues: readonly string[],
  decoded: unknown = YAML.parse(raw),
): ConfigExportArtifactSafety {
  const encodedSecrets = encodedSensitiveValues(secretValues);
  return {
    knownSecretsAbsent:
      !containsKnownSecretText(raw, secretValues) &&
      !decodedScalarsMatch(decoded, (value) =>
        [...secretValues, ...encodedSecrets].some(
          (secret) => secret.length > 0 && value.includes(secret),
        ),
      ),
    internalTransportsAbsent:
      !containsInternalTransportText(raw) &&
      !decodedScalarsMatch(decoded, (value) => INTERNAL_TRANSPORT_PATTERN.test(value)),
  };
}

/**
 * A sandbox with a read-only host mount exports. Its report names the mount's target and read-only
 * intent on one line, and neither the YAML nor the report repeats the mounted file's contents (#15309).
 * A sandbox without a mount gets no check.
 */
export function hostMountVerifications(
  raw: string,
  decoded: unknown,
  mount: E2eHostMount | undefined,
): ConfigExportVerification[] {
  return mount ? [hostMountReportVerification(raw, decoded, mount)] : [];
}

function hostMountReportVerification(
  raw: string,
  decoded: unknown,
  mount: E2eHostMount,
): ConfigExportVerification {
  const reportLine = `# omitted hostMounts value=${JSON.stringify([
    { source: mount.source, target: mount.target, readOnly: true },
  ])}: `;
  const reportLines = raw.split("\n").filter((line) => line.startsWith("# omitted hostMounts "));
  const actual = {
    reportLines: reportLines.length,
    reportNamesMount: reportLines.length === 1 && reportLines[0]!.startsWith(reportLine),
    contentsAbsent: inspectConfigExportArtifactSafety(raw, [mount.sentinel], decoded)
      .knownSecretsAbsent,
    documentOmitsMount: !decodedScalarsMatch(
      decoded,
      (value) => value.includes(mount.source) || value.includes(mount.target),
    ),
  };
  return {
    id: "hostMountReported",
    passed: actual.reportNamesMount && actual.contentsAbsent && actual.documentOmitsMount,
    expected: { reportLine, contentsAbsent: true, documentOmitsMount: true },
    actual,
  };
}

export class ConfigExportValidationPhaseFixture {
  constructor(
    private readonly host: HostCliClient,
    private readonly secrets: SecretStore,
    private readonly cleanup: CleanupRegistry,
    private readonly artifacts: ArtifactSink,
    private readonly dependencies: ConfigExportValidationDependencies = DEFAULT_DEPENDENCIES,
  ) {}

  private outputEntryExists(filePath: string): boolean {
    try {
      this.dependencies.inspectFile(filePath);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
      throw error;
    }
  }

  async from(
    target: TargetDefinition,
    instance: NemoClawInstance,
  ): Promise<ConfigExportEvidenceEnvelope> {
    const startedAt = this.dependencies.now();
    const producer = this.dependencies.producer();
    let expectation = target.configExport.expectation;
    let expectedRefusalCategory =
      target.configExport.expectation === "expected-refusal"
        ? target.configExport.failureCategory
        : undefined;
    let podmanRefusal = false;
    if (expectation === "no-usable-sandbox") {
      if (!instance.expectedFailure) {
        throw new Error(
          `target '${target.id}' declared no-usable-sandbox but onboarding did not record its expected failure`,
        );
      }
      const evidence: ConfigExportEvidenceEnvelope = {
        contract: CONFIG_EXPORT_EVIDENCE_CONTRACT,
        scenarioId: target.id,
        expectation,
        classification: "no-usable-sandbox",
        passed: true,
        producer,
        verifications: [],
        security: { knownSecretsAbsent: null, internalTransportsAbsent: null },
        cleanup: { registeredBeforeExport: false, succeeded: true },
        elapsedMs: this.dependencies.now() - startedAt,
      };
      await this.artifacts.writeJson(EVIDENCE_FILE, evidence);
      return evidence;
    }

    const directory = this.dependencies.makeTempDirectory("nemoclaw-config-export-");
    const outputPath = path.join(directory, "config.yaml");
    let removed = false;
    this.cleanup.trackDisposable("remove private automatic config export files", () => {
      if (!removed) this.dependencies.removeDirectory(directory);
      removed = true;
    });

    let expected: ConfigExportSemantics | undefined;
    let observed: ConfigExportSemantics | undefined;
    let raw: string | undefined;
    let verifications: ConfigExportVerification[] = [];
    let classification: ConfigExportClassification;
    let diagnostic: string | undefined;
    let knownSecretsAbsent: boolean | null = null;
    let internalTransportsAbsent: boolean | null = null;
    let failureStage: ConfigExportFailureStage =
      expectation === "required" ? "observation" : "transport";
    let observedRefusalCategory: string | undefined;
    let command: ConfigExportCommandOutcome | undefined;
    let expectedIntegrations: PublishedIntegrationFields | undefined;
    let registryBeforeExport: ConfigExportRegistry["sandboxes"] | undefined;

    try {
      if (expectation === "required") {
        expected = await expectedSemantics(
          target,
          instance,
          this.host,
          this.secrets,
          this.dependencies,
        );
        const registry = this.dependencies.loadRegistry();
        const sourceEntry = registry.sandboxes[instance.sandboxName];
        if (!sourceEntry) {
          throw new Error("the live sandbox disappeared before config export");
        }
        expectedIntegrations = expectedIntegrationFields(sourceEntry);
        registryBeforeExport = structuredClone(registry.sandboxes);
        podmanRefusal = expected.runtimeProvider === "podman";
        if (podmanRefusal) {
          expectation = "expected-refusal";
          expectedRefusalCategory = "unsupported";
        }
      }
      failureStage = "transport";
      const result = await this.host.nemoclaw(
        ["config", "export", instance.sandboxName, "--output", outputPath, "--json"],
        {
          artifactName: "config-export-automatic",
          env: buildAvailabilityProbeEnv(),
          captureLimitBytes: CONFIG_EXPORT_CAPTURE_LIMIT_BYTES,
          persistArtifacts: false,
          redactionValues: this.secrets.redactionValues(),
          timeoutMs: CONFIG_EXPORT_COMMAND_TIMEOUT_MS,
        },
      );
      const outputExists = this.outputEntryExists(outputPath);
      command = {
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        outputPublished: outputExists,
      };
      failureStage =
        result.timedOut || result.signal !== null || result.exitCode === null
          ? "transport"
          : "export";
      if (result.timedOut || result.signal !== null || result.exitCode === null) {
        throw new Error("config export command did not complete");
      }
      if (expectation === "expected-refusal") {
        observedRefusalCategory = refusalCategory(resultText(result)) ?? "unclassified";
        if (result.exitCode === 0 || outputExists) {
          throw new Error("config export unexpectedly succeeded or published a file");
        }
        if (observedRefusalCategory !== expectedRefusalCategory) {
          throw new Error(
            `config export refused with '${observedRefusalCategory ?? "unclassified"}', expected '${expectedRefusalCategory}'`,
          );
        }
        if (podmanRefusal && !isPodmanConfigExportRefusal(result, outputExists)) {
          throw new Error("config export did not report the expected Podman refusal");
        }
        classification = "expected-refusal";
        diagnostic = boundedDiagnostic(this.secrets, resultText(result));
      } else {
        if (result.exitCode !== 0 || !outputExists) {
          throw new Error(`config export failed: ${resultText(result)}`);
        }
        const outputFile = this.dependencies.openFileNoFollow(outputPath);
        try {
          const output = this.dependencies.inspectOpenFile(outputFile);
          if (!output.isFile) {
            throw new Error("config export output is not a regular file");
          }
          if (output.linkCount !== 1) {
            throw new Error("config export output must have exactly one hard link");
          }
          if (output.size > CONFIG_EXPORT_FILE_LIMIT_BYTES) {
            throw new Error(
              `config export output exceeds the ${CONFIG_EXPORT_FILE_LIMIT_BYTES}-byte limit`,
            );
          }
          raw = this.dependencies.readOpenFile(outputFile, CONFIG_EXPORT_FILE_LIMIT_BYTES);
          if (Buffer.byteLength(raw, "utf8") > CONFIG_EXPORT_FILE_LIMIT_BYTES) {
            throw new Error(
              `config export output exceeds the ${CONFIG_EXPORT_FILE_LIMIT_BYTES}-byte limit`,
            );
          }
          const published = this.dependencies.inspectFile(outputPath);
          if (
            !published.isFile ||
            published.linkCount !== 1 ||
            published.device !== output.device ||
            published.inode !== output.inode
          ) {
            throw new Error("config export output changed while it was being read");
          }
        } finally {
          this.dependencies.closeFile(outputFile);
        }
        failureStage = "security";
        const secretValues = this.secrets.redactionValues();
        failureStage = "verification";
        const decoded = YAML.parse(raw) as unknown;
        failureStage = "security";
        ({ knownSecretsAbsent, internalTransportsAbsent } = inspectConfigExportArtifactSafety(
          raw,
          secretValues,
          decoded,
        ));
        if (!knownSecretsAbsent) throw new Error("config export exposed a known fixture secret");
        if (!internalTransportsAbsent) {
          throw new Error("config export exposed an internal credential transport");
        }
        if (this.artifacts.redact(raw) !== raw) {
          throw new Error("config export contains secret-shaped material");
        }
        failureStage = "verification";
        const document = this.dependencies.parseConfig(raw);
        observed = semanticsFromDocument(document);
        failureStage = "verification";
        if (!expected || !expectedIntegrations) {
          throw new Error("config export expectations were not captured");
        }
        const expectedImageRef = await expectedExportImageRef(
          raw,
          expected.agent ?? "",
          this.dependencies.releasePins,
        );
        expected = { ...expected, imageRef: expectedImageRef };
        verifications = compareSemantics(expected, observed);
        const publishedIntegrations = publishedIntegrationFields(document);
        verifications.push({
          id: "publishedIntegrations",
          passed: isDeepStrictEqual(publishedIntegrations, expectedIntegrations),
          expected: expectedIntegrations,
          actual: publishedIntegrations,
        });
        verifications.push(...hostMountVerifications(raw, decoded, instance.hostMount));
        const registryAfterExport = this.dependencies.loadRegistry().sandboxes;
        verifications.push({
          id: "sourceRegistryUnchanged",
          passed: isDeepStrictEqual(registryAfterExport, registryBeforeExport),
          expected: registryBeforeExport,
          actual: registryAfterExport,
        });
        const failed = verifications.filter((verification) => !verification.passed);
        if (failed.length > 0) {
          throw new Error(
            `config export omitted or changed expected semantics: ${failed.map((entry) => entry.id).join(", ")}`,
          );
        }
        classification = "success";
      }
    } catch (error) {
      diagnostic = boundedDiagnostic(this.secrets, error);
      classification = "failure";
    }

    let cleanupSucceeded = false;
    let cleanupDiagnostic: string | undefined;
    try {
      this.dependencies.removeDirectory(directory);
      removed = true;
      cleanupSucceeded = true;
    } catch (error) {
      cleanupDiagnostic = boundedDiagnostic(this.secrets, error);
      if (classification !== "failure") {
        diagnostic = cleanupDiagnostic;
        failureStage = "cleanup";
      }
      classification = "failure";
    }

    const passed = classification === "success" || classification === "expected-refusal";
    const publishedRaw = passed && cleanupSucceeded && raw ? raw : undefined;
    const evidence: ConfigExportEvidenceEnvelope = {
      contract: CONFIG_EXPORT_EVIDENCE_CONTRACT,
      scenarioId: target.id,
      expectation,
      classification,
      passed: passed && cleanupSucceeded,
      producer,
      ...(expectedRefusalCategory ? { expectedRefusalCategory } : {}),
      ...(observedRefusalCategory ? { observedRefusalCategory } : {}),
      ...(expected ? { expected } : {}),
      ...(observed ? { observed } : {}),
      verifications,
      ...(command ? { command } : {}),
      ...(publishedRaw
        ? {
            export: {
              bytes: publishedRaw,
              byteLength: Buffer.byteLength(publishedRaw, "utf8"),
              sha256: sha256(publishedRaw),
            },
          }
        : {}),
      security: { knownSecretsAbsent, internalTransportsAbsent },
      cleanup: {
        registeredBeforeExport: true,
        succeeded: cleanupSucceeded,
        ...(cleanupDiagnostic ? { diagnostic: cleanupDiagnostic } : {}),
      },
      elapsedMs: this.dependencies.now() - startedAt,
      ...(classification === "failure" ? { failureStage } : {}),
      ...(diagnostic ? { diagnostic } : {}),
    };
    await this.artifacts.writeJson(EVIDENCE_FILE, evidence);
    if (evidence.classification === "success" && evidence.export) {
      await this.artifacts.writeText(EXPORT_FILE, evidence.export.bytes);
    }
    if (!evidence.passed) {
      throw new Error(
        `automatic config export validation failed for '${target.id}': ${diagnostic ?? "unknown failure"}`,
      );
    }
    return evidence;
  }
}
