// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { NATIVE_LOCAL_CREDENTIAL_ENV } from "../../inference/native-local/agent-config";
import { OLLAMA_LOCAL_CREDENTIAL_ENV } from "../../inference/ollama/contract";
import {
  LLAMA_CPP_CREDENTIAL_ENV,
  LLAMA_CPP_MANAGED_ROUTE_URL,
  LLAMA_CPP_PROVIDER_NAME,
} from "../../inference/llama-cpp/contract";
import { normalizeNativeLocalProviderAttachment } from "../../inference/native-local/profile";
import type * as TypeBoxModule from "typebox" with { "resolution-mode": "import" };
import {
  BoundedTextSchema,
  NemoClawManagedVllmServingSchema,
  NemoClawOllamaServingSchema,
  CredentialEnvironmentReferenceNameSchema,
  ImmutableImageReferenceSchema,
  InferenceEndpointSchema,
  LocalResourceNameSchema,
  NemoClawInferenceApiSchema,
  NemoClawOpenClawInterfacesSchema,
  NemoClawHermesInterfacesSchema,
  NemoClawAgentToolDisclosureSchema,
  NemoClawInferenceTuningSchema,
  NemoClawAgentExecutionSchema,
  NemoClawBraveSearchConfigSchema,
  NemoClawOpenClawObservabilitySchema,
  NemoClawManagedProxyConfigSchema,
  RuntimeProviderSchema,
  SandboxNameSchema,
  TcpPortSchema,
  isCredentialEnvironmentReferenceName,
  isValidNemoClawBoundedText,
  isValidNemoClawInferenceEndpoint,
  isValidNemoClawSandboxName,
} from "../../config/model";
import type { SandboxConfiguration } from "../sandbox/configuration";
import type { SandboxEntry } from "../../state/registry/types";
import type { ObservedOllamaProxy } from "../../inference/ollama/proxy-observation";
import { webSearchEnvFor } from "../../inference/web-search";
import { webSearchProviderProfileId } from "../../inference/web-search/provider-profile";
import {
  HERMES_TOOL_GATEWAY_PRESET_IDS,
  isHermesToolGatewayPreset,
  type HermesToolGatewayPreset,
} from "../mcp-credential-target";
import {
  VerifiedExportAgentToolingSchema,
  type ObservedExportAgentTooling,
  type ObservedExportMcpProvider,
} from "./export-tooling-evidence";
import { retainedReadOnlyHostMountDeclarations } from "../../state/registry/host-mount";

export {
  type ObservedExportAgentTooling,
  type ObservedExportMcpProvider,
} from "./export-tooling-evidence";

const { Type } = require("typebox") as typeof TypeBoxModule;

type Primitive = bigint | boolean | null | number | string | symbol | undefined;
type DeepReadonly<Value> = Value extends Primitive
  ? Value
  : Value extends readonly (infer Item)[]
    ? readonly DeepReadonly<Item>[]
    : Value extends object
      ? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> }
      : Value;

export const EXPORT_REGISTRY_EVIDENCE_KEYS = [
  "agent",
  "compatibleEndpointReasoning",
  "compatibleEndpointReasoningEffort",
  "credentialEnv",
  "dashboardPort",
  "dashboardRemoteBindPrepared",
  "dcodeAutoApprovalMode",
  "endpointUrl",
  "fromDockerfile",
  "gatewayName",
  "gatewayPort",
  "hermesApiPort",
  "hermesAuthMethod",
  "hermesDashboardEnabled",
  "hermesDashboardInternalPort",
  "hermesDashboardPort",
  "hermesDashboardTui",
  "hermesInferenceProvider",
  "hermesToolGateways",
  "hostLocalInferenceProvenance",
  "hostLocalInferenceReceipt",
  "hostMounts",
  "imageTag",
  "lifecycleGeneration",
  "lifecycleLiveIdentityFingerprint",
  "messaging",
  "model",
  "name",
  "nativeNvidiaProviderAttachment",
  "nativeLocalProviderAttachment",
  "nativeHostedProviderAttachment",
  "nimContainer",
  "observabilityEnabled",
  "openshellDriver",
  "pendingRouteReservation",
  "preferredInferenceApi",
  "provider",
  "sandboxGpuDevice",
  "sandboxGpuEnabled",
  "servingProfileProvenance",
  "toolDisclosure",
  "webSearchEnabled",
  "webSearchProvider",
  "workload",
] as const satisfies readonly (keyof SandboxEntry)[];

type ObservedExportRegistryKey = (typeof EXPORT_REGISTRY_EVIDENCE_KEYS)[number];

export type ObservedExportRegistry = DeepReadonly<Pick<SandboxEntry, ObservedExportRegistryKey>>;

function hasNativeLocalExportCredential(
  entry: ObservedExportRegistry,
  receiptCredential: string,
): boolean {
  return (
    receiptCredential === NATIVE_LOCAL_CREDENTIAL_ENV &&
    (entry.credentialEnv == null ||
      (entry.provider === "compatible-endpoint" &&
        (entry.credentialEnv === "COMPATIBLE_API_KEY" ||
          entry.credentialEnv === OLLAMA_LOCAL_CREDENTIAL_ENV)) ||
      (entry.provider === "ollama-local" && entry.credentialEnv === OLLAMA_LOCAL_CREDENTIAL_ENV))
  );
}

export function exportNativeInferenceReceipt(entry: ObservedExportRegistry) {
  if (entry.nativeLocalProviderAttachment !== undefined) {
    const receipt = normalizeNativeLocalProviderAttachment(entry.nativeLocalProviderAttachment);
    if (
      !receipt ||
      !["ollama-local", "vllm-local", "compatible-endpoint"].includes(receipt.provider) ||
      receipt.provider !== entry.provider ||
      receipt.sandboxName !== entry.name ||
      receipt.gatewayName !== entry.gatewayName ||
      !hasNativeLocalExportCredential(entry, receipt.credentialEnv)
    )
      return null;
    return receipt;
  }
  return entry.provider?.trim() === "nvidia-prod"
    ? entry.nativeNvidiaProviderAttachment
    : undefined;
}

export function exportWebSearchBinding(
  entry: Pick<ObservedExportRegistry, "name" | "agent" | "webSearchEnabled" | "webSearchProvider">,
) {
  const provider = entry.webSearchProvider;
  if (
    entry.webSearchEnabled !== true ||
    (provider !== "brave" && provider !== "tavily") ||
    (entry.agent !== "openclaw" && entry.agent !== "hermes") ||
    (entry.agent === "hermes" && provider !== "tavily")
  )
    return undefined;
  return {
    provider,
    name: `${entry.name}-${provider}-search`,
    profileId: webSearchProviderProfileId(provider, entry.agent),
    credentialEnv: webSearchEnvFor(provider),
  } as const;
}

/** The retained read-only host mounts, an empty list without any, or `null` when one is invalid. */
export function exportHostMountDeclarations(entry: Pick<ObservedExportRegistry, "hostMounts">) {
  return retainedReadOnlyHostMountDeclarations(entry.hostMounts);
}

declare const CANONICAL_EXPORT_POLICY: unique symbol;
export type CanonicalExportPolicy = Readonly<Record<string, unknown>> & {
  readonly [CANONICAL_EXPORT_POLICY]: true;
};

export interface ObservedExportGateway {
  readonly name: string;
  readonly port: number;
  readonly management: "nemoclaw" | "external" | "unknown";
  readonly stateRootOwned: boolean;
}

export interface ObservedExportEndpointEvidence {
  readonly provider: {
    readonly gatewayName: string;
    readonly workspace: string;
    readonly name: string;
    readonly id: string;
    readonly resourceVersion: string;
    readonly profileWorkspace?: string;
    /** null means the OpenAI profile was read at its binding and confirmed absent. */
    readonly managedProfile?: {
      readonly id: string;
      readonly source: "builtin" | "user";
      readonly scope: "" | "platform" | "workspace";
      readonly resourceVersion: string;
    } | null;
  };
  readonly endpoint: string;
  readonly source:
    | {
        readonly kind: "provider-config";
        readonly key: "OPENAI_BASE_URL" | "ANTHROPIC_BASE_URL";
      }
    | { readonly kind: "builtin-profile"; readonly profileId: "nvidia" }
    | {
        readonly kind: "managed-profile";
        readonly profileId: string;
      };
}

export interface ObservedExportWebSearchProvider {
  readonly gatewayName: string;
  readonly workspace: string;
  readonly name: string;
  readonly id: string;
  readonly resourceVersion: string;
  readonly type: string;
  readonly credentialKeys: readonly string[];
  readonly configKeys: readonly string[];
  readonly profileWorkspace?: string;
  readonly profile?: {
    readonly id: string;
    readonly source: string;
    readonly scope: string;
    readonly resourceVersion: string;
  };
}

const VllmServingIdentitySchema = Type.Object(
  {
    id: Type.String({ pattern: "^[a-z][a-z0-9.-]{0,199}$" }),
    digest: NemoClawManagedVllmServingSchema.properties.catalogDigest,
  },
  { additionalProperties: false },
);
const VllmParserSchema = Type.String({ pattern: "^[a-z0-9_]+$", maxLength: 80 });

/** Receipt-bound source fields. The ordinary Classic configuration schema is independent. */
export const ManagedVllmExportServingSchema = Type.Object(
  {
    ...NemoClawManagedVllmServingSchema.properties,
    profile: VllmServingIdentitySchema,
    recipe: VllmServingIdentitySchema,
    model: Type.Object(
      {
        id: Type.String({
          pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]*/[a-zA-Z0-9][a-zA-Z0-9._-]*$",
          maxLength: 200,
        }),
        revision: NemoClawManagedVllmServingSchema.properties.model.properties.revision,
        servedName: Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$" }),
      },
      { additionalProperties: false },
    ),
    hardware: Type.Union([
      Type.Object(
        { profile: Type.Enum(["dgx-station", "dgx-spark", "rtx-spark"]) },
        { additionalProperties: false },
      ),
      Type.Object(
        {
          architecture: Type.Literal("amd64"),
          minComputeCapability: Type.Integer({ minimum: 10, maximum: 999 }),
          minGpuMemoryBytes: Type.Integer({ minimum: 4 * 2 ** 30, maximum: 4 * 2 ** 40 }),
          minDriverMajor: Type.Integer({ minimum: 1, maximum: 9999 }),
        },
        { additionalProperties: false },
      ),
    ]),
    container: Type.Object(
      {
        ipc: Type.Literal("host"),
        sharedMemoryGiB: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
        gpuDevices: Type.Optional(
          Type.Array(Type.String({ pattern: "^(0|[1-9][0-9]{0,2})$" }), {
            minItems: 1,
            maxItems: 1,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    settings: Type.Object(
      {
        contextTokens: Type.Integer({ minimum: 8192 }),
        maxSequences: Type.Optional(Type.Integer({ minimum: 1 })),
        batchTokens: Type.Optional(Type.Integer({ minimum: 512 })),
        startupTimeoutSeconds: Type.Integer({ minimum: 60 }),
        speculativeTokens: Type.Integer({ minimum: 0 }),
        mambaBackend: Type.Optional(Type.Literal("flashinfer")),
        toolParser: Type.Optional(VllmParserSchema),
        reasoningParser: Type.Optional(VllmParserSchema),
        enforceEager: Type.Boolean(),
        gpuMemoryUtilization: Type.Number({ minimum: 0.05, maximum: 0.95 }),
      },
      { additionalProperties: false },
    ),
    unmappedArguments: Type.Array(Type.String({ pattern: "^--[a-z][a-z0-9-]{0,79}$" }), {
      maxItems: 128,
    }),
    mediaLimits: Type.Optional(
      Type.Record(Type.String({ pattern: "^[a-z]{1,20}$" }), Type.Integer({ minimum: 0 }), {
        additionalProperties: false,
      }),
    ),
  },
  { additionalProperties: false },
);
export type ManagedVllmExportServing = TypeBoxModule.Type.Static<
  typeof ManagedVllmExportServingSchema
>;

export interface ObservedManagedVllmRuntime {
  readonly serving: ManagedVllmExportServing;
  readonly containerId: string;
  readonly imageId: string;
  readonly networkId: string;
  readonly startedAt: string;
}

/**
 * The managed llama.cpp profile with verified export evidence (#15307). Other Classic llama.cpp
 * presets and recipes have no v1 qualification yet, and export refuses them.
 */
export const EXPORTED_LLAMA_CPP_PROFILE_ID =
  "llama-cpp.linux-amd64-nvidia.single.nemotron-3-nano-30b-a3b" as const;
export const EXPORTED_LLAMA_CPP_RECIPE_ID =
  "llama-cpp.nemotron-3-nano-30b-a3b.spark-single.v1" as const;

/** The route a managed llama.cpp sandbox records: provider, credential, and sandbox endpoint. */
export const MANAGED_LLAMA_CPP_ROUTE = {
  provider: LLAMA_CPP_PROVIDER_NAME,
  credentialEnv: LLAMA_CPP_CREDENTIAL_ENV,
  endpoint: LLAMA_CPP_MANAGED_ROUTE_URL,
} as const;

const LlamaCppDigestSchema = NemoClawManagedVllmServingSchema.properties.catalogDigest;

/** Receipt-bound managed llama.cpp source fields, read from the catalog and the live runtime. */
export const ManagedLlamaCppExportServingSchema = Type.Object(
  {
    backend: Type.Literal("llamaCpp"),
    catalogDigest: LlamaCppDigestSchema,
    profile: Type.Object(
      { id: Type.Literal(EXPORTED_LLAMA_CPP_PROFILE_ID), digest: LlamaCppDigestSchema },
      { additionalProperties: false },
    ),
    recipe: Type.Object(
      { id: Type.Literal(EXPORTED_LLAMA_CPP_RECIPE_ID), digest: LlamaCppDigestSchema },
      { additionalProperties: false },
    ),
    model: Type.Object(
      {
        id: Type.String({
          pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]*/[a-zA-Z0-9][a-zA-Z0-9._-]*$",
          maxLength: 200,
        }),
        revision: Type.String({ pattern: "^[a-f0-9]{40}$" }),
        servedName: Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$" }),
        file: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\\.gguf$" }),
        sha256: LlamaCppDigestSchema,
        sizeBytes: Type.Integer({ minimum: 1 }),
      },
      { additionalProperties: false },
    ),
    runtime: NemoClawManagedVllmServingSchema.properties.runtime,
    hostPort: NemoClawManagedVllmServingSchema.properties.hostPort,
    hardware: Type.Object(
      {
        architecture: Type.Literal("amd64"),
        minComputeCapability: Type.Integer({ minimum: 10, maximum: 999 }),
        minGpuMemoryBytes: Type.Integer({ minimum: 4 * 2 ** 30, maximum: 4 * 2 ** 40 }),
        minDriverMajor: Type.Integer({ minimum: 1, maximum: 9999 }),
      },
      { additionalProperties: false },
    ),
    /** The GPU index the runtime uses, present only on a host with several GPUs. */
    gpuDevices: Type.Optional(
      Type.Array(Type.String({ pattern: "^(0|[1-9][0-9]{0,2})$" }), { minItems: 1, maxItems: 1 }),
    ),
    settings: Type.Object(
      {
        contextTokens: Type.Integer({ minimum: 8192 }),
        batchTokens: Type.Integer({ minimum: 1 }),
        microBatchTokens: Type.Integer({ minimum: 1 }),
        startupTimeoutSeconds: Type.Integer({ minimum: 60 }),
      },
      { additionalProperties: false },
    ),
    resources: Type.Object(
      {
        memoryBytes: Type.Integer({ minimum: 1 }),
        writableStorageBytes: Type.Integer({ minimum: 1 }),
        pidsLimit: Type.Integer({ minimum: 1 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type ManagedLlamaCppExportServing = TypeBoxModule.Type.Static<
  typeof ManagedLlamaCppExportServingSchema
>;

export interface ObservedManagedLlamaCppRuntime {
  readonly serving: ManagedLlamaCppExportServing;
  /** The exact container; both export snapshots must name the same one. */
  readonly containerId: string;
  /** SHA-256 of the runtime receipt that the owner's private state publishes. */
  readonly receiptSha256: string;
}

/** Live evidence for a managed model service that the export maps to a v1 service. */
export type ObservedManagedServingRuntime =
  | ObservedManagedVllmRuntime
  | ObservedManagedLlamaCppRuntime;

export interface ObservedExportInference {
  readonly topology: "hosted" | "managed" | "local" | "unknown";
  readonly provider: string;
  readonly model: string;
  readonly api: string;
  /** Registry endpoint. It is not sufficient without independent live evidence. */
  readonly endpoint: string;
  readonly endpointEvidence: ObservedExportEndpointEvidence | null;
  readonly credentialEnv: string | null;
  readonly managedServing?: ObservedManagedServingRuntime;
  readonly ollamaServing?: ObservedOllamaProxy;
}

export interface ObservedExportPolicy {
  readonly sandboxId: string;
  readonly revision: string;
  readonly document: string;
}

export interface ObservedExportSandboxIdentity {
  readonly sandboxId: string;
  readonly fingerprint: string;
  readonly resourceVersion: string;
  readonly workspace: string;
  readonly imageRef: string;
  readonly providerNames: readonly string[];
  readonly policyVersion: number;
}

export type ExportSnapshotReadStage =
  | "registry"
  | "gateway-binding"
  | "sandbox-inventory"
  | "sandbox-identity"
  | "inference-route"
  | "provider-metadata"
  | "web-search-provider"
  | "mcp-providers"
  | "agent-tooling"
  | "managed-serving"
  | "ollama-serving"
  | "effective-policy";

/** One complete, untrusted read from all export evidence owners. */
export type RawExportSnapshot =
  | Readonly<{ kind: "read-failed"; stage: ExportSnapshotReadStage }>
  | Readonly<{
      kind: "not-found";
      sandboxName: string;
    }>
  | Readonly<{
      kind: "observed";
      sandboxName: string;
      registry: ObservedExportRegistry;
      sandbox: ObservedExportSandboxIdentity;
      gateway: ObservedExportGateway;
      inference: ObservedExportInference;
      webSearchProvider?: ObservedExportWebSearchProvider;
      mcpProviders?: readonly ObservedExportMcpProvider[];
      agentTooling?: ObservedExportAgentTooling;
      policy: ObservedExportPolicy;
      configuration: SandboxConfiguration;
    }>;

export type ObservedExportSnapshot = Extract<RawExportSnapshot, { kind: "observed" }>;

export type QualifiedExportPolicy = Readonly<
  Pick<ObservedExportPolicy, "revision" | "sandboxId"> &
    ({ kind: "verified"; canonical: CanonicalExportPolicy } | { kind: "not-representable" })
>;

/** One stable observation with its exact policy document qualified at the action boundary. */
export type QualifiedExportSnapshot = Readonly<
  Omit<ObservedExportSnapshot, "policy"> & { policy: QualifiedExportPolicy }
>;

export type ExportSourceFailureCategory =
  | "not-found"
  | "unsupported"
  | "missing-provenance"
  | "ambiguous"
  | "drifted"
  | "unstable-source"
  | "live-verification-failed"
  | "policy-not-representable";

export interface ExportFinding {
  readonly field: string;
  readonly category: ExportSourceFailureCategory;
  readonly diagnostic: string;
}

export type NonEmptyExportFindings = readonly [ExportFinding, ...ExportFinding[]];

// Runtime refinements preserve semantic checks that are not part of JSON Schema.
const HostedExportInferenceSchema = Type.Object({
  overrides: Type.Optional(NemoClawInferenceTuningSchema),
  provider: Type.Refine(
    BoundedTextSchema,
    (value) =>
      isValidNemoClawBoundedText(value) && value !== "vllm-local" && value !== "llama-cpp-local",
  ),
  model: Type.Refine(BoundedTextSchema, isValidNemoClawBoundedText),
  api: NemoClawInferenceApiSchema,
  endpoint: Type.Refine(InferenceEndpointSchema, isValidNemoClawInferenceEndpoint),
  credentialEnv: Type.Optional(
    Type.Refine(CredentialEnvironmentReferenceNameSchema, isCredentialEnvironmentReferenceName),
  ),
});

const ExportInferenceSchema = Type.Union([
  HostedExportInferenceSchema,
  Type.Object(
    {
      provider: Type.Literal("ollama-local"),
      model: Type.Refine(BoundedTextSchema, isValidNemoClawBoundedText),
      api: Type.Literal("openai-completions"),
      serving: NemoClawOllamaServingSchema,
      overrides: Type.Optional(NemoClawInferenceTuningSchema),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      provider: Type.Literal("vllm-local"),
      model: Type.Refine(BoundedTextSchema, isValidNemoClawBoundedText),
      api: Type.Literal("openai-completions"),
      serving: ManagedVllmExportServingSchema,
      overrides: Type.Optional(NemoClawInferenceTuningSchema),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      provider: Type.Literal("llama-cpp-local"),
      model: Type.Refine(BoundedTextSchema, isValidNemoClawBoundedText),
      api: Type.Literal("openai-completions"),
      serving: ManagedLlamaCppExportServingSchema,
      overrides: Type.Optional(NemoClawInferenceTuningSchema),
    },
    { additionalProperties: false },
  ),
]);

const ExportWebSearchSchema = Type.Object(
  {
    ...NemoClawBraveSearchConfigSchema.properties,
    provider: Type.Union([Type.Literal("brave"), Type.Literal("tavily")]),
  },
  { additionalProperties: false },
);

const ExportAgentToolsSchema = Type.Object(
  {
    ...NemoClawAgentToolDisclosureSchema.properties,
    enabledGateways: Type.Optional(
      Type.Array(Type.Union(HERMES_TOOL_GATEWAY_PRESET_IDS.map((preset) => Type.Literal(preset))), {
        minItems: 1,
        maxItems: HERMES_TOOL_GATEWAY_PRESET_IDS.length,
        uniqueItems: true,
      }),
    ),
  },
  { additionalProperties: false },
);

/** A retained read-only host mount. The YAML leaves it out, and only the export report repeats it. */
const ExportHostMountSchema = Type.Object(
  {
    source: Type.String({ pattern: "^/" }),
    target: Type.String({ pattern: "^/sandbox/" }),
    readOnly: Type.Literal(true),
  },
  { additionalProperties: false },
);

/**
 * One channel of the verified messaging plan: what the sandbox build wrote for the agent, the
 * names of its credential variables, and no credential value or hash.
 */
const ExportMessagingChannelSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    /** False when the channel is stopped in the source sandbox. */
    active: Type.Boolean(),
    /** Non-secret inputs by manifest input ID. */
    inputs: Type.Record(Type.String(), Type.String()),
    credentialEnvs: Type.Array(
      Type.Refine(CredentialEnvironmentReferenceNameSchema, isCredentialEnvironmentReferenceName),
    ),
    /** Network policy entries that the channel's preset adds. */
    policyKeys: Type.Array(Type.String({ minLength: 1 })),
    /** JSON fragments written into the agent's native configuration file. */
    render: Type.Array(
      Type.Object(
        { path: Type.String({ minLength: 1 }), value: Type.Unknown() },
        { additionalProperties: false },
      ),
    ),
    /** Lines written into the agent's environment file. */
    envLines: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

const ExportMessagingSchema = Type.Object(
  { channels: Type.Array(ExportMessagingChannelSchema, { minItems: 1 }) },
  { additionalProperties: false },
);

/** Representable values only; provenance and policy qualification remain separate. */
const exportSourceFields = {
  sandboxName: Type.Refine(SandboxNameSchema, isValidNemoClawSandboxName),
  execution: Type.Optional(NemoClawAgentExecutionSchema),
  tools: Type.Optional(ExportAgentToolsSchema),
  agentTooling: Type.Optional(VerifiedExportAgentToolingSchema),
  auth: Type.Optional(Type.Object({ method: Type.Literal("api-key") })),
  runtime: Type.Object({
    provider: RuntimeProviderSchema,
    imageRef: ImmutableImageReferenceSchema,
  }),
  gateway: Type.Object({ name: LocalResourceNameSchema, port: TcpPortSchema }),
  proxy: Type.Optional(NemoClawManagedProxyConfigSchema),
  inference: ExportInferenceSchema,
  observability: Type.Optional(NemoClawOpenClawObservabilitySchema),
  webSearch: Type.Optional(ExportWebSearchSchema),
  hostMounts: Type.Optional(Type.Array(ExportHostMountSchema, { minItems: 1 })),
  messaging: Type.Optional(ExportMessagingSchema),
};

function isValidDeepAgentsSourceValues(value: {
  readonly auth?: unknown;
  readonly webSearch?: unknown;
  readonly messaging?: unknown;
  readonly interfaces?: unknown;
  readonly tools?: { readonly enabledGateways?: unknown };
}): boolean {
  return (
    value.auth === undefined &&
    value.webSearch === undefined &&
    value.messaging === undefined &&
    value.interfaces === undefined &&
    value.tools?.enabledGateways === undefined
  );
}

function isValidExportSourceValues(value: {
  readonly agent: "openclaw" | "hermes" | "langchain-deepagents-code";
  readonly execution?: unknown;
  readonly observability?: unknown;
  readonly auth?: unknown;
  readonly messaging?: unknown;
  readonly interfaces?: unknown;
  readonly webSearch?: { readonly provider: "brave" | "tavily" };
  readonly tools?: { readonly enabledGateways?: unknown };
}): boolean {
  if (value.agent === "openclaw") return value.tools?.enabledGateways === undefined;
  if (value.execution !== undefined || value.observability !== undefined) return false;
  if (value.agent === "hermes") {
    return value.webSearch === undefined || value.webSearch.provider === "tavily";
  }
  return isValidDeepAgentsSourceValues(value);
}

export const ExportSourceValuesSchema = Type.Refine(
  Type.Union([
    Type.Object({
      ...exportSourceFields,
      agent: Type.Literal("openclaw"),
      interfaces: Type.Optional(NemoClawOpenClawInterfacesSchema),
    }),
    Type.Object({
      ...exportSourceFields,
      agent: Type.Literal("hermes"),
      interfaces: Type.Optional(NemoClawHermesInterfacesSchema),
    }),
    Type.Object({
      ...exportSourceFields,
      agent: Type.Literal("langchain-deepagents-code"),
      interfaces: Type.Optional(Type.Never()),
    }),
  ]),
  isValidExportSourceValues,
);

type ExportSourceValues = DeepReadonly<TypeBoxModule.Type.Static<typeof ExportSourceValuesSchema>>;
export type VerifiedExportGateway = ExportSourceValues["gateway"];
export type VerifiedExportInference = ExportSourceValues["inference"];
export type VerifiedExportHostMount = NonNullable<ExportSourceValues["hostMounts"]>[number];
export type VerifiedExportMessagingChannel = NonNullable<
  ExportSourceValues["messaging"]
>["channels"][number];

declare const VERIFIED_EXPORT_SOURCE: unique symbol;

/** Source values that passed all v1 export eligibility and provenance checks. */
export type VerifiedExportSource = ExportSourceValues & {
  readonly [VERIFIED_EXPORT_SOURCE]: true;
  readonly policy: CanonicalExportPolicy;
};

export type ExportSourceVerificationResult =
  | Readonly<{
      kind: "verified";
      source: VerifiedExportSource;
      corporateCaOmitted?: true;
    }>
  | Readonly<{ kind: "rejected"; findings: NonEmptyExportFindings }>;

/** The only observation port. Each call reads one complete source snapshot. */
export interface ExportSnapshotReader {
  read(sandboxName: string): Promise<RawExportSnapshot>;
}

export function normalizedHermesToolGateways(entry: ObservedExportRegistry | undefined): {
  readonly gateways: readonly HermesToolGatewayPreset[];
  readonly findings: ExportFinding[];
} {
  const raw = entry?.hermesToolGateways;
  if (!entry || !raw || raw.length === 0) return { gateways: [], findings: [] };
  if (entry.agent !== "hermes") {
    return {
      gateways: [],
      findings: [
        {
          field: "source.registry",
          category: "unsupported",
          diagnostic: "V1 export does not support stale agent-specific registry state.",
        },
      ],
    };
  }
  if (!raw.every(isHermesToolGatewayPreset)) {
    return {
      gateways: [],
      findings: [
        {
          field: "spec.sandboxes[].agent.tools",
          category: "unsupported",
          diagnostic: "V1 export does not support enabled Hermes tool gateways.",
        },
      ],
    };
  }
  return { gateways: [...new Set(raw)].sort(), findings: [] };
}
