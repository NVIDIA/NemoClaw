// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { NATIVE_LOCAL_CREDENTIAL_ENV } from "../../inference/native-local/agent-config";
import { OLLAMA_LOCAL_CREDENTIAL_ENV } from "../../inference/ollama/contract";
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
  NemoClawOpenClawDashboardConfigSchema,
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

function isMatchingNativeLocalReceipt(
  entry: ObservedExportRegistry,
  receipt: NonNullable<ReturnType<typeof normalizeNativeLocalProviderAttachment>>,
): boolean {
  return (
    ["ollama-local", "vllm-local", "compatible-endpoint"].includes(receipt.provider) &&
    (receipt.agent === undefined || receipt.agent === entry.agent) &&
    receipt.provider === entry.provider &&
    receipt.sandboxName === entry.name &&
    receipt.gatewayName === entry.gatewayName &&
    hasNativeLocalExportCredential(entry, receipt.credentialEnv)
  );
}

export function exportNativeInferenceReceipt(entry: ObservedExportRegistry) {
  if (entry.nativeLocalProviderAttachment !== undefined) {
    const receipt = normalizeNativeLocalProviderAttachment(entry.nativeLocalProviderAttachment);
    return receipt && isMatchingNativeLocalReceipt(entry, receipt) ? receipt : null;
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

export interface ObservedManagedVllmRuntime {
  readonly serving: import("../../config/model").NemoClawManagedVllmServing;
  readonly containerId: string;
  readonly imageId: string;
  readonly networkId: string;
  readonly startedAt: string;
}

export interface ObservedExportInference {
  readonly topology: "hosted" | "managed" | "local" | "unknown";
  readonly provider: string;
  readonly model: string;
  readonly api: string;
  /** Registry endpoint. It is not sufficient without independent live evidence. */
  readonly endpoint: string;
  readonly endpointEvidence: ObservedExportEndpointEvidence | null;
  readonly credentialEnv: string | null;
  readonly managedServing?: ObservedManagedVllmRuntime;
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
    (value) => isValidNemoClawBoundedText(value) && value !== "vllm-local",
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
      serving: NemoClawManagedVllmServingSchema,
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

const ExportTerminalInterfaceSchema = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    port: Type.Optional(TcpPortSchema),
  },
  { additionalProperties: false },
);

const ExportOpenClawDashboardConfigSchema = Type.Object(
  {
    ...NemoClawOpenClawDashboardConfigSchema.properties,
    enabled: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false, minProperties: 1 },
);

const ExportOpenClawInterfacesSchema = Type.Object(
  {
    ...NemoClawOpenClawInterfacesSchema.properties,
    dashboard: ExportOpenClawDashboardConfigSchema,
  },
  { additionalProperties: false },
);

const ExportHermesInterfacesSchema = Type.Object(
  {
    ...NemoClawHermesInterfacesSchema.properties,
    terminal: Type.Optional(ExportTerminalInterfaceSchema),
  },
  { additionalProperties: false, minProperties: 1 },
);

const ExportPiInterfacesSchema = Type.Object(
  {
    terminal: Type.Optional(ExportTerminalInterfaceSchema),
  },
  { additionalProperties: false },
);

/** Representable values only; provenance and policy qualification remain separate. */
const exportSourceFields = {
  sandboxName: Type.Refine(SandboxNameSchema, isValidNemoClawSandboxName),
  execution: Type.Optional(NemoClawAgentExecutionSchema),
  tools: Type.Optional(NemoClawAgentToolDisclosureSchema),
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
};

function hasOpenClawOnlyFields(value: {
  readonly execution?: unknown;
  readonly tools?: unknown;
  readonly observability?: unknown;
}): boolean {
  return (
    value.execution !== undefined || value.tools !== undefined || value.observability !== undefined
  );
}

function isRepresentableExportSource(value: {
  readonly agent: "openclaw" | "hermes" | "pi" | "langchain-deepagents-code";
  readonly execution?: unknown;
  readonly tools?: unknown;
  readonly observability?: unknown;
  readonly auth?: unknown;
  readonly webSearch?: { readonly provider: string };
  readonly interfaces?: unknown;
}): boolean {
  if (value.agent === "openclaw") return true;
  if (hasOpenClawOnlyFields(value)) return false;
  if (value.agent === "hermes") {
    return value.webSearch === undefined || value.webSearch.provider === "tavily";
  }
  const hasNoAuthOrSearch = value.auth === undefined && value.webSearch === undefined;
  return value.agent === "pi"
    ? hasNoAuthOrSearch
    : hasNoAuthOrSearch && value.interfaces === undefined;
}

export const ExportSourceValuesSchema = Type.Refine(
  Type.Union([
    Type.Object({
      ...exportSourceFields,
      agent: Type.Literal("openclaw"),
      interfaces: Type.Optional(ExportOpenClawInterfacesSchema),
    }),
    Type.Object({
      ...exportSourceFields,
      agent: Type.Literal("hermes"),
      interfaces: Type.Optional(ExportHermesInterfacesSchema),
    }),
    Type.Object({
      ...exportSourceFields,
      agent: Type.Literal("pi"),
      interfaces: Type.Optional(ExportPiInterfacesSchema),
    }),
    Type.Object({
      ...exportSourceFields,
      agent: Type.Literal("langchain-deepagents-code"),
      interfaces: Type.Optional(Type.Never()),
    }),
  ]),
  isRepresentableExportSource,
);

type ExportSourceValues = DeepReadonly<TypeBoxModule.Type.Static<typeof ExportSourceValuesSchema>>;
export type VerifiedExportGateway = ExportSourceValues["gateway"];
export type VerifiedExportInference = ExportSourceValues["inference"];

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
