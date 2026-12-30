// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type * as TypeBoxValueModule from "typebox/value" with { "resolution-mode": "import" };
import { isDeepStrictEqual } from "node:util";
import { cloneAndDeepFreeze } from "../../core/immutable";
import { resolveManagedStartupInferenceRoute } from "../../inference/gateway/route-contract";
import { normalizeInferenceSelection } from "../../inference/selection";
import { recordedNativeProviderAttachment } from "../../inference/native-provider/recorded-selection";
import {
  hostedNativeProvider,
  isCustomHostedProvider,
} from "../../inference/native-provider/hosted";
import { fixedNativeProviderForAttachment } from "../../inference/native-provider/fixed";
import { BUILD_ENDPOINT_URL } from "../../inference/provider-models";
import { NVIDIA_HOSTED_NATIVE_ENDPOINT } from "../../inference/native-nvidia/contract";
import type { ManagedStartupProfile } from "../../onboard/managed-startup/profile";
import type { MessagingCompilerWorkflow, SandboxMessagingPlan } from "../../messaging/manifest";
import {
  buildManagedStartupProfile,
  type ManagedStartupProfileBuilderInput,
} from "../../onboard/managed-startup/profile-builder";
import { readManagedWorkloadAuthority } from "../../onboard/workload/authority";
import type { AgentToolingVerification } from "./verify-agent-tooling";
import { sortCanonicalMappings } from "../../config/canonical-mapping";
import {
  isCredentialEnvironmentReferenceName,
  isImmutableImageReference,
  isValidNemoClawBoundedText,
  isValidNemoClawInferenceEndpoint,
  isValidNemoClawLocalResourceName,
  isValidNemoClawPort,
  isValidNemoClawRuntimeProvider,
  isValidNemoClawSandboxName,
  isSupportedInferenceApi,
  NemoClawOllamaServingSchema,
  NemoClawAgentToolsConfigSchema,
  NemoClawOpenClawObservabilitySchema,
  NemoClawInferenceTuningSchema,
  NemoClawAgentExecutionSchema,
} from "../../config/model";
import { fingerprintOpenShellSandboxId } from "../sandbox/openshell-identity";
import { HERMES_PROVIDER_NAME } from "../../onboard/inference-providers/hermes-provider-identity";
import { OLLAMA_LOCAL_CREDENTIAL_ENV } from "../../inference/ollama/contract";
import { MIN_HERMES_OLLAMA_CONTEXT_WINDOW } from "../../inference/ollama-runtime-context";
import {
  EXPORTED_LLAMA_CPP_PROFILE_ID,
  ExportSourceValuesSchema,
  MANAGED_LLAMA_CPP_ROUTE,
  ManagedLlamaCppExportServingSchema,
  ManagedVllmExportServingSchema,
  exportHostMountDeclarations,
  exportWebSearchBinding,
  exportNativeInferenceReceipt,
  normalizedHermesToolGateways,
} from "./export-evidence";
import {
  builtMessagingPlan,
  hasMessagingChannels,
  messagingHydrationEnvironment,
  messagingProviderNames,
  readMessagingPlan,
  settledBuiltPlan,
  verifiedMessagingChannels,
} from "./export-messaging";
import { policyRepresentationFindings } from "./export-policy-representation";
import { inspectAgentInterfaces } from "./verify-agent-interfaces";
import type {
  CanonicalExportPolicy,
  ExportFinding,
  ExportSourceFailureCategory,
  ExportSourceVerificationResult,
  NonEmptyExportFindings,
  ManagedLlamaCppExportServing,
  ManagedVllmExportServing,
  ObservedExportRegistry,
  QualifiedExportSnapshot,
  VerifiedExportSource,
} from "./export-evidence";

const { Check } = require("typebox/value") as typeof TypeBoxValueModule;
const DEFAULT_DASHBOARD_URL = "http://127.0.0.1:18789";
const HERMES_API_KEY_ENDPOINT = "https://inference-api.nousresearch.com/v1";
const EMPTY_MESSAGING_WORKFLOWS = {
  onboard: true,
  "add-channel": true,
  "remove-channel": true,
  "start-channel": true,
  "stop-channel": true,
  rebuild: true,
} satisfies Record<MessagingCompilerWorkflow, true>;

type SupportedExportAgent = "hermes" | "langchain-deepagents-code" | "openclaw";
type ManagedStartupInferenceRoute = ReturnType<typeof resolveManagedStartupInferenceRoute>;
interface ExportAgentProfileProjection {
  readonly compatibility: Readonly<Record<string, unknown>> | null;
  readonly dashboard: ManagedStartupProfileBuilderInput["dashboard"];
  readonly primaryModelRef: string | null;
}

const EXPORT_AGENT_PROFILE_PROJECTIONS: Record<
  SupportedExportAgent,
  (route: ManagedStartupInferenceRoute) => ExportAgentProfileProjection
> = {
  openclaw: (route) => ({
    primaryModelRef: route.primaryModelRef,
    compatibility: route.inferenceCompat ?? {},
    dashboard: {
      agent: "openclaw",
      mode: "loopback",
      url: DEFAULT_DASHBOARD_URL,
      port: 18_789,
      bindAddress: "127.0.0.1",
      wslExposure: false,
    },
  }),
  hermes: (_route) => ({
    primaryModelRef: null,
    compatibility: null,
    dashboard: {
      agent: "hermes",
      mode: "disabled",
      url: DEFAULT_DASHBOARD_URL,
      browserUrl: DEFAULT_DASHBOARD_URL,
      publicPort: null,
      internalPort: null,
      tuiEnabled: false,
    },
  }),
  "langchain-deepagents-code": (_route) => ({
    primaryModelRef: null,
    compatibility: null,
    dashboard: { agent: "langchain-deepagents-code", mode: "disabled" },
  }),
};

function isSupportedExportAgent(value: unknown): value is SupportedExportAgent {
  return (
    typeof value === "string" && ["hermes", "langchain-deepagents-code", "openclaw"].includes(value)
  );
}

type VerifiedExportSourceData = Pick<
  VerifiedExportSource,
  | "agent"
  | "agentTooling"
  | "execution"
  | "auth"
  | "gateway"
  | "inference"
  | "interfaces"
  | "observability"
  | "policy"
  | "proxy"
  | "runtime"
  | "sandboxName"
  | "tools"
  | "webSearch"
>;

function verifiedExportSource(data: VerifiedExportSourceData): VerifiedExportSource {
  return cloneAndDeepFreeze(data) as VerifiedExportSource;
}

function finding(
  field: string,
  category: ExportSourceFailureCategory,
  diagnostic: string,
): ExportFinding {
  return { field, category, diagnostic };
}

function nonEmpty(findings: ExportFinding[]): NonEmptyExportFindings {
  const [first, ...rest] = findings;
  if (!first) throw new Error("An export rejection must contain a finding.");
  return [first, ...rest];
}

function hasEqualJsonStructure(left: unknown, right: unknown): boolean {
  return (
    JSON.stringify(sortCanonicalMappings(left)) === JSON.stringify(sortCanonicalMappings(right))
  );
}

function hasEntries(value: unknown): boolean {
  return Array.isArray(value)
    ? value.length > 0
    : value !== undefined && value !== null && value !== false;
}

/**
 * True when the persisted messaging state cannot be verified. A plan with channels must be the
 * compact plan for this sandbox and agent; the export then writes or reports each channel.
 */
export function hasUnverifiableMessaging(entry: ObservedExportRegistry): boolean {
  if (!hasEntries(entry.messaging)) return false;
  if (hasMessagingChannels(entry)) return readMessagingPlan(entry) === null;
  const plan = entry.messaging?.plan;
  if (
    !plan ||
    typeof plan.workflow !== "string" ||
    !Object.hasOwn(EMPTY_MESSAGING_WORKFLOWS, plan.workflow)
  )
    return true;
  const emptyDerivedFields = {
    credentialBindings: [],
    networkPolicy: { presets: [], entries: [] },
    agentRender: [],
    buildSteps: [],
    stateUpdates: [],
    healthChecks: [],
    ...(plan.runtimeSetup !== undefined
      ? { runtimeSetup: { nodePreloads: [], envAliases: [], secretScans: [] } }
      : {}),
  };
  // Compact persistence omits derived fields. Preserve raw fields so orphaned effects still reject export.
  return !isDeepStrictEqual(
    { ...entry.messaging, plan: { ...emptyDerivedFields, ...plan } },
    {
      schemaVersion: 1,
      plan: {
        schemaVersion: 1,
        sandboxName: entry.name,
        agent: entry.agent,
        workflow: plan.workflow,
        channels: [],
        disabledChannels: [],
        ...emptyDerivedFields,
      },
    },
  );
}

function classifyHermesExcludedCapabilities(entry: ObservedExportRegistry): ExportFinding[] {
  const excluded: Array<[string, unknown, string]> = [
    [
      "spec.sandboxes[].harness.interfaces.dashboard",
      entry.agent !== "hermes" &&
        [
          entry.hermesApiPort,
          entry.hermesDashboardEnabled,
          entry.hermesDashboardPort,
          entry.hermesDashboardInternalPort,
          entry.hermesDashboardTui,
        ].some(hasEntries),
      "a non-default Hermes dashboard",
    ],
    ["spec.sandboxes[].agent.auth", entry.hermesInferenceProvider, "Hermes clone inference"],
  ];
  const present = excluded.filter(([, value]) => hasEntries(value));
  if (entry.agent !== "hermes") {
    return present.length > 0 ||
      hasEntries(entry.hermesAuthMethod) ||
      hasEntries(entry.hermesToolGateways)
      ? [
          finding(
            "source.registry",
            "unsupported",
            "V1 export does not support stale agent-specific registry state.",
          ),
        ]
      : [];
  }
  const findings = [
    ...normalizedHermesToolGateways(entry).findings,
    ...present.map(([field, , capability]) =>
      finding(field, "unsupported", "V1 export does not support " + capability + "."),
    ),
  ];
  if (entry.hermesAuthMethod === "oauth")
    findings.push(
      finding(
        "spec.sandboxes[].agent.auth",
        "unsupported",
        "V1 export does not support Hermes OAuth authentication.",
      ),
    );
  return findings;
}

function staleDeepAgentsRegistryFinding(entry: ObservedExportRegistry): ExportFinding[] {
  if (entry.dcodeAutoApprovalMode === undefined) return [];
  return [
    finding(
      "source.registry",
      "unsupported",
      "V1alpha1 export does not support stale agent-specific registry state.",
    ),
  ];
}

function deepAgentsApprovalFinding(entry: ObservedExportRegistry): ExportFinding[] {
  if (entry.dcodeAutoApprovalMode === "disabled") return [];
  return [
    finding(
      "source.registry.dcodeAutoApprovalMode",
      entry.dcodeAutoApprovalMode === undefined ? "missing-provenance" : "unsupported",
      "Deep Agents export requires automatic approval to be explicitly disabled.",
    ),
  ];
}

function deepAgentsObservabilityFinding(entry: ObservedExportRegistry): ExportFinding[] {
  if (entry.observabilityEnabled === false) return [];
  return [
    finding(
      "source.registry.observabilityEnabled",
      entry.observabilityEnabled === undefined ? "missing-provenance" : "unsupported",
      "Deep Agents export requires observability to be explicitly disabled.",
    ),
  ];
}

function deepAgentsInferenceFinding(entry: ObservedExportRegistry): ExportFinding[] {
  const findings: ExportFinding[] = [];
  if (entry.preferredInferenceApi !== "openai-completions")
    findings.push(
      finding(
        "spec.inferenceProviders[].api",
        entry.preferredInferenceApi === undefined || entry.preferredInferenceApi === null
          ? "missing-provenance"
          : "unsupported",
        "Deep Agents export requires hosted OpenAI-completions inference.",
      ),
    );
  if (!entry.credentialEnv)
    findings.push(
      finding(
        "spec.inferenceProviders[].credential.env",
        "missing-provenance",
        "Deep Agents export requires a retained credential environment reference.",
      ),
    );
  return findings;
}

function classifyDeepAgentsBaseline(entry: ObservedExportRegistry): ExportFinding[] {
  if (entry.agent !== "langchain-deepagents-code") return staleDeepAgentsRegistryFinding(entry);
  return [
    ...deepAgentsApprovalFinding(entry),
    ...deepAgentsObservabilityFinding(entry),
    ...deepAgentsInferenceFinding(entry),
    ...(entry.webSearchEnabled !== false || entry.webSearchProvider !== null
      ? [
          finding(
            "source.webSearch",
            entry.webSearchEnabled === undefined || entry.webSearchProvider === undefined
              ? "missing-provenance"
              : "unsupported",
            "Deep Agents export requires web search to be explicitly disabled.",
          ),
        ]
      : []),
  ];
}

function validateHermesAuthentication(snapshot: QualifiedExportSnapshot): ExportFinding[] {
  const { registry, inference } = snapshot;
  if (registry.agent !== "hermes") return [];
  const hasNousBinding =
    inference.provider === HERMES_PROVIDER_NAME || inference.credentialEnv === "NOUS_API_KEY";
  if (!registry.hermesAuthMethod) {
    return hasNousBinding
      ? [
          finding(
            "spec.sandboxes[].agent.auth",
            "missing-provenance",
            "Explicit retained Hermes API-key authentication provenance is required.",
          ),
        ]
      : [];
  }
  if (registry.hermesAuthMethod !== "api_key") return [];
  if (
    !isDeepStrictEqual(
      [
        inference.topology,
        inference.provider,
        inference.api,
        inference.endpoint,
        inference.credentialEnv,
      ],
      [
        "hosted",
        HERMES_PROVIDER_NAME,
        "openai-completions",
        HERMES_API_KEY_ENDPOINT,
        nativeExportReceipt(registry) ? "OPENAI_API_KEY" : "NOUS_API_KEY",
      ],
    )
  ) {
    return [
      finding(
        "spec.sandboxes[].agent.auth",
        "drifted",
        "Retained Hermes authentication and the verified live inference binding differ.",
      ),
    ];
  }
  return [];
}

function classifyExcludedCapabilities(entry: ObservedExportRegistry): ExportFinding[] {
  const excluded: Array<[string, unknown, string]> = [
    [
      "spec.sandboxes[].runtime.customImage",
      entry.fromDockerfile,
      "custom images and build contexts",
    ],
    [
      "spec.sandboxes[].runtime.gpu",
      entry.sandboxGpuEnabled || entry.sandboxGpuDevice,
      "direct sandbox GPU",
    ],
    ["spec.sandboxes[].observability", entry.observabilityEnabled, "observability"],
    [
      "source.webSearch",
      !exportWebSearchBinding(entry) && (entry.webSearchEnabled || entry.webSearchProvider),
      "web search",
    ],
    [
      "spec.sandboxes[].harness.interfaces.dashboard",
      entry.agent !== "openclaw" && entry.dashboardRemoteBindPrepared,
      "remote dashboard exposure",
    ],
  ];
  const findings = excluded
    .filter(([, value]) => hasEntries(value))
    .map(([field, , capability]) =>
      finding(field, "unsupported", "V1 export does not support " + capability + "."),
    );
  return [
    ...findings,
    ...(hasUnverifiableMessaging(entry)
      ? [
          finding(
            "source.messaging",
            "unsupported",
            "The persisted messaging plan cannot be verified for this sandbox.",
          ),
        ]
      : []),
    ...classifyHermesExcludedCapabilities(entry),
    ...classifyDeepAgentsBaseline(entry),
  ];
}

function classifyRegistryProvenance(entry: ObservedExportRegistry): ExportFinding[] {
  const findings: ExportFinding[] = [];
  if (
    entry.toolDisclosure !== undefined &&
    !Check(NemoClawAgentToolsConfigSchema, { disclosure: entry.toolDisclosure })
  )
    findings.push(
      finding(
        "spec.sandboxes[].agent.tools.disclosure",
        "unsupported",
        "The persisted tool disclosure is not a supported mode.",
      ),
    );
  if (!entry.lifecycleGeneration || !entry.lifecycleLiveIdentityFingerprint)
    findings.push(
      finding(
        "source.lifecycle",
        "missing-provenance",
        "Lifecycle generation and live identity provenance are required.",
      ),
    );
  if (typeof entry.gatewayPort !== "number" || !entry.gatewayName)
    findings.push(
      finding(
        "spec.gateway",
        "missing-provenance",
        "A persisted gateway name and port are required.",
      ),
    );
  if (!entry.openshellDriver)
    findings.push(
      finding(
        "spec.sandboxes[].runtime.provider",
        "missing-provenance",
        "The persisted OpenShell runtime driver is required.",
      ),
    );
  else if (!isValidNemoClawRuntimeProvider(entry.openshellDriver))
    findings.push(
      finding(
        "spec.sandboxes[].runtime.provider",
        "unsupported",
        "The persisted OpenShell runtime driver is not a supported provider identity.",
      ),
    );
  return findings;
}

function classifyWorkload(entry: ObservedExportRegistry): ExportFinding[] {
  if (!entry.workload) {
    return [
      finding(
        "spec.sandboxes[].runtime.image",
        "missing-provenance",
        "A managed immutable workload receipt is required.",
      ),
    ];
  }
  if (entry.workload.kind !== "managed-image") {
    return [
      finding(
        "spec.sandboxes[].runtime.image",
        "unsupported",
        "V1 export requires a managed immutable release image.",
      ),
    ];
  }
  const findings: ExportFinding[] = [];
  if (!isImmutableImageReference(entry.workload.reference))
    findings.push(
      finding(
        "spec.sandboxes[].runtime.image",
        "ambiguous",
        "The managed workload reference is not pinned to an immutable digest.",
      ),
    );
  if (!entry.workload.platform)
    findings.push(
      finding(
        "source.workload.platform",
        "missing-provenance",
        "The immutable workload platform is required.",
      ),
    );
  if (entry.workload.credentialProxyReplayRequired)
    findings.push(
      finding(
        "spec.sandboxes[].runtime.proxy",
        "unsupported",
        "V1 export does not support host proxy credential replay.",
      ),
    );
  return findings;
}

/** Report every v1-excluded capability represented by the registry row. */
export function classifyExportRegistry(entry: ObservedExportRegistry): ExportFinding[] {
  const findings = classifyExcludedCapabilities(entry);
  if (!isSupportedExportAgent(entry.agent))
    findings.push(
      finding(
        "spec.sandboxes[].harness.kind",
        "unsupported",
        "V1alpha1 export requires OpenClaw, Hermes, or Deep Agents.",
      ),
    );
  if (entry.pendingRouteReservation === true)
    findings.push(
      finding(
        "source.registry",
        "ambiguous",
        "The registry row is a pending route reservation, not a published sandbox.",
      ),
    );
  findings.push(...classifyRegistryProvenance(entry), ...classifyWorkload(entry));
  if (exportHostMountDeclarations(entry) === null)
    findings.push(
      finding(
        "spec.sandboxes[].mounts",
        "unsupported",
        "Retained host mounts are not valid read-only declarations. Repair the local state first.",
      ),
    );
  if (isManagedLlamaCppEntry(entry)) {
    findings.push(...classifyManagedLlamaCppProfile(entry));
  } else if (
    entry.hostLocalInferenceReceipt ||
    entry.hostLocalInferenceProvenance ||
    entry.nimContainer
  ) {
    findings.push(
      finding(
        "spec.inferenceProviders",
        "unsupported",
        "This local inference topology is not represented by v1 export.",
      ),
    );
  }
  return findings;
}

/** A managed llama.cpp route that Classic onboarding published with its runtime receipt. */
function isManagedLlamaCppEntry(entry: ObservedExportRegistry): boolean {
  return (
    entry.provider === MANAGED_LLAMA_CPP_ROUTE.provider &&
    entry.servingProfileProvenance?.recipe.backend === "install-llama-cpp" &&
    typeof entry.hostLocalInferenceReceipt === "string" &&
    entry.hostLocalInferenceProvenance !== undefined &&
    entry.nimContainer == null
  );
}

function classifyManagedLlamaCppProfile(entry: ObservedExportRegistry): ExportFinding[] {
  const profile = entry.servingProfileProvenance?.preset.id;
  if (profile !== EXPORTED_LLAMA_CPP_PROFILE_ID) {
    return [
      finding(
        "spec.services",
        "unsupported",
        `Managed llama.cpp profile ${JSON.stringify(profile)} has no verified v1 export mapping. ` +
          `Export supports only ${EXPORTED_LLAMA_CPP_PROFILE_ID}. ` +
          "Write the v1 llamaCpp service by hand from the Agent Configs managed models guide.",
      ),
    ];
  }
  if (entry.hostLocalInferenceProvenance?.runtimeOwnerSandboxName !== entry.name) {
    return [
      finding(
        "spec.services",
        "unsupported",
        "V1 export requires the sandbox that owns the managed llama.cpp runtime, not one that shares it.",
      ),
    ];
  }
  return [];
}

function registeredToolDisclosure(
  entry: ObservedExportRegistry,
): ManagedStartupProfileBuilderInput["toolDisclosure"] {
  return entry.toolDisclosure ?? "progressive";
}

function registeredHermesToolGateways(entry: ObservedExportRegistry): string[] {
  return entry.agent === "hermes" ? [...normalizedHermesToolGateways(entry).gateways] : [];
}

function deepAgentsUpstreamEndpoint(
  agent: SupportedExportAgent,
  selected: ReturnType<typeof normalizeInferenceSelection>,
): string | null {
  return agent === "langchain-deepagents-code" ? selected.endpointUrl : null;
}

function deepAgentsApprovalMode(
  agent: SupportedExportAgent,
): ManagedStartupProfileBuilderInput["dcodeAutoApprovalMode"] {
  return agent === "langchain-deepagents-code" ? "disabled" : null;
}

function deepAgentsObservability(
  agent: SupportedExportAgent,
): ManagedStartupProfileBuilderInput["observabilityEnabled"] {
  return agent === "langchain-deepagents-code" ? false : null;
}

function exportUsesNativeInference(entry: ObservedExportRegistry): boolean {
  return (
    (!hostedNativeProvider(entry.provider) && !isCustomHostedProvider(entry.provider)) ||
    Boolean(nativeExportReceipt(entry))
  );
}

function exportRouteEndpoint(entry: ObservedExportRegistry): string | undefined {
  return (
    entry.nativeLocalProviderAttachment?.endpointUrl ??
    receiptEndpointUrl(nativeExportReceipt(entry))
  );
}

type ManagedExportServing = ManagedVllmExportServing | ManagedLlamaCppExportServing;

function expectedManagedStartupProfile(
  entry: ObservedExportRegistry,
  messagingPlan: SandboxMessagingPlan | null,
  serving?: ManagedExportServing,
): ManagedStartupProfile {
  if (!isSupportedExportAgent(entry.agent)) {
    throw new Error("The agent is unsupported.");
  }
  const agent = entry.agent;
  const selected = normalizeInferenceSelection(entry);
  if (
    !selected.provider ||
    !selected.model ||
    !selected.preferredInferenceApi ||
    !isSupportedInferenceApi(selected.preferredInferenceApi)
  ) {
    throw new Error("The inference selection is incomplete.");
  }
  const inference = resolveManagedStartupInferenceRoute(
    agent,
    selected.provider,
    selected.model,
    selected.preferredInferenceApi,
    exportUsesNativeInference(entry) || entry.nativeLocalProviderAttachment !== undefined,
    exportRouteEndpoint(entry),
  );
  const projection = EXPORT_AGENT_PROFILE_PROJECTIONS[agent](inference);
  const search = exportWebSearchBinding(entry);
  return buildManagedStartupProfile({
    agent,
    inference: {
      routeProvider: inference.providerKey,
      upstreamProvider: selected.provider,
      model: selected.model,
      routedBaseUrl: inference.inferenceBaseUrl,
      upstreamEndpointUrl: deepAgentsUpstreamEndpoint(agent, selected),
      api: selected.preferredInferenceApi,
      primaryModelRef: projection.primaryModelRef,
      compatibility: projection.compatibility,
    },
    dashboard: projection.dashboard,
    webSearch: search ? { fetchEnabled: true, provider: search.provider } : null,
    toolDisclosure: registeredToolDisclosure(entry),
    hermesToolGateways: registeredHermesToolGateways(entry),
    messagingPlan,
    dcodeAutoApprovalMode: deepAgentsApprovalMode(agent),
    observabilityEnabled: deepAgentsObservability(agent),
    environment: serving
      ? {
          NEMOCLAW_CONTEXT_WINDOW: String(serving.settings.contextTokens),
        }
      : {},
    corporateCa: null,
  }).profile;
}

function exportedObservability(
  profile: ManagedStartupProfile,
): VerifiedExportSource["observability"] {
  if (profile.agentConfig.agent !== "openclaw" || !profile.agentConfig.otel.enabled)
    return undefined;
  const { enabled, endpointUrl, serviceName, sampleRate } = profile.agentConfig.otel;
  const value = { otlp: { enabled, endpoint: endpointUrl, serviceName, sampleRate } };
  return Check(NemoClawOpenClawObservabilitySchema, value) ? value : undefined;
}

/** Pass the observed v0 tuning and execution values through; the exporter decides what v1 keeps. */
function projectAgentSettings(profile: ManagedStartupProfile) {
  if (profile.agentConfig.agent === "hermes" && profile.tuning.contextWindow !== null) {
    return { overrides: { contextWindow: profile.tuning.contextWindow } };
  }
  if (profile.agentConfig.agent !== "openclaw") {
    return {};
  }
  const execution: { timeoutSeconds: number; heartbeatEvery?: string } = {
    timeoutSeconds: profile.agentConfig.agentTimeoutSeconds,
  };
  if (profile.agentConfig.heartbeatEvery !== null) {
    execution.heartbeatEvery = profile.agentConfig.heartbeatEvery;
  }
  return { overrides: { ...profile.tuning }, execution };
}

function classifyReasoningAgreement(
  entry: ObservedExportRegistry,
  profile: ManagedStartupProfile,
): ExportFinding[] {
  if (entry.agent !== "openclaw" || profile.agentConfig.agent !== "openclaw") return [];
  const reasoning = entry.compatibleEndpointReasoning;
  const effort = entry.compatibleEndpointReasoningEffort;
  const hasOverrides = [reasoning, effort].some((value) => value !== undefined && value !== null);
  if (entry.provider !== "compatible-endpoint" && !hasOverrides) return [];
  if (
    entry.provider === "compatible-endpoint" &&
    isDeepStrictEqual(
      [reasoning ?? "false", effort ?? "default"],
      [String(profile.tuning.reasoning), profile.tuning.reasoningEffort],
    )
  )
    return [];
  return [
    finding(
      "spec.sandboxes[].agent.inference.routes[].overrides",
      "drifted",
      "Registered reasoning overrides and the managed startup profile differ.",
    ),
  ];
}

function classifyToolDisclosureAgreement(
  entry: ObservedExportRegistry,
  profile: ManagedStartupProfile,
  expected: ManagedStartupProfile,
): ExportFinding[] {
  const findings: ExportFinding[] = [];
  if (profile.tools.disclosure !== expected.tools.disclosure) {
    findings.push(
      finding(
        "spec.sandboxes[].agent.tools.disclosure",
        entry.toolDisclosure === undefined ? "missing-provenance" : "drifted",
        "The retained tool disclosure and the registry selection do not agree.",
      ),
    );
  }
  if (!isDeepStrictEqual(profile.tools.enabledGateways, expected.tools.enabledGateways)) {
    findings.push(
      finding(
        "spec.sandboxes[].agent.tools",
        !entry.hermesToolGateways?.length ? "missing-provenance" : "drifted",
        "Registered Hermes tool gateways and the managed startup profile differ.",
      ),
    );
  }
  return findings;
}

/**
 * Classic Ollama onboarding records the daemon context it raised to Hermes's minimum.
 * Accept that recorded window; any other Hermes tuning remains outside the supported profile.
 */
function hermesOllamaContextProfile(
  profile: ManagedStartupProfile,
  expected: ManagedStartupProfile,
): ManagedStartupProfile {
  const { contextWindow } = profile.tuning;
  if (
    contextWindow === null ||
    contextWindow < MIN_HERMES_OLLAMA_CONTEXT_WINDOW ||
    expected.inference?.upstreamProvider !== "ollama-local"
  ) {
    return expected;
  }
  return { ...expected, tuning: { ...expected.tuning, contextWindow } };
}

function supportedAgentSettingsProfile(
  profile: ManagedStartupProfile,
  expected: ManagedStartupProfile,
): ManagedStartupProfile | null {
  const agent = profile.agentConfig.agent;
  if (
    agent === expected.agentConfig.agent &&
    (agent === "hermes" || agent === "langchain-deepagents-code")
  ) {
    return agent === "hermes" ? hermesOllamaContextProfile(profile, expected) : expected;
  }
  const settings = projectAgentSettings(profile);
  if (
    !Check(NemoClawInferenceTuningSchema, profile.tuning) ||
    (settings.execution !== undefined &&
      !Check(NemoClawAgentExecutionSchema, settings.execution)) ||
    profile.agentConfig.agent !== "openclaw" ||
    expected.agentConfig.agent !== "openclaw"
  )
    return null;
  return {
    ...expected,
    tuning: {
      contextWindow: profile.tuning.contextWindow,
      maxTokens: profile.tuning.maxTokens,
      reasoning: profile.tuning.reasoning,
      reasoningEffort: profile.tuning.reasoningEffort,
    },
    agentConfig: {
      ...expected.agentConfig,
      agentTimeoutSeconds: profile.agentConfig.agentTimeoutSeconds,
      heartbeatEvery: profile.agentConfig.heartbeatEvery,
    },
  };
}

function supportedHostProfile(
  profile: ManagedStartupProfile,
  expected: ManagedStartupProfile,
): ManagedStartupProfile {
  return {
    ...expected,
    proxy: {
      ...expected.proxy,
      managedHost: profile.proxy.managedHost,
      managedPort: profile.proxy.managedPort,
    },
  };
}

/**
 * A verified plan that differs from the built one is a channel change the sandbox has not been
 * rebuilt with. Only the profile's messaging section depends on the plan, so `built` sets that
 * section aside for the remaining drift checks once a finding names it.
 */
function classifyMessagingAgreement(
  profile: ManagedStartupProfile,
  expected: ManagedStartupProfile,
): { findings: ExportFinding[]; built: ManagedStartupProfile } {
  const agrees = hasEqualJsonStructure(profile.messaging, expected.messaging);
  if (agrees) return { findings: [], built: profile };
  return {
    findings: [
      finding(
        "source.messaging",
        "drifted",
        "The registered messaging plan differs from the plan the sandbox was built with. " +
          "Rebuild the sandbox to apply its channel changes, then export again.",
      ),
    ],
    built: { ...profile, messaging: expected.messaging },
  };
}

function classifyProfileEquality(
  profile: ManagedStartupProfile,
  expected: ManagedStartupProfile,
): ExportFinding[] {
  const { findings, built } = classifyMessagingAgreement(profile, expected);
  const unsupportedInputs =
    profile.agent === "openclaw" && profile.inference?.inputModalities?.includes("image") === true;
  if (unsupportedInputs) {
    findings.push(
      finding(
        "source.workload.startupProfile.inference.inputModalities",
        "unsupported",
        "V1 config export cannot preserve OpenClaw image input. " +
          "To export a text-only configuration, onboard a new sandbox with NEMOCLAW_INFERENCE_INPUTS=text. " +
          "Keep this sandbox to retain image input.",
      ),
    );
  }
  // V1 cannot express image input; keep drift checks for every other route field.
  const inference =
    unsupportedInputs && profile.inference && expected.inference
      ? { ...profile.inference, inputModalities: expected.inference.inputModalities }
      : profile.inference;
  if (!hasEqualJsonStructure(inference, expected.inference)) {
    findings.push(
      finding(
        "spec.inferenceProviders",
        "drifted",
        "The managed startup profile and the registered inference selection differ.",
      ),
    );
  }
  if (!hasEqualJsonStructure({ ...built, inference: expected.inference }, expected)) {
    findings.push(
      finding(
        "source.workload.startupProfile",
        "unsupported",
        "The managed startup profile is not the canonical profile supported by v1 export.",
      ),
    );
  }
  return findings;
}

function supportedObservabilityProfile(
  profile: ManagedStartupProfile,
  expected: ManagedStartupProfile,
): ManagedStartupProfile {
  const observability = exportedObservability(profile);
  if (!observability || expected.agentConfig.agent !== "openclaw") return expected;
  const { endpoint: endpointUrl, ...telemetry } = observability.otlp;
  return {
    ...expected,
    agentConfig: { ...expected.agentConfig, otel: { ...telemetry, endpointUrl } },
  };
}

function expectedProfileWithObservedHostSettings(
  entry: ObservedExportRegistry,
  profile: ManagedStartupProfile,
  serving: ManagedExportServing | undefined,
): ManagedStartupProfile | null {
  try {
    let expected = supportedHostProfile(
      profile,
      expectedManagedStartupProfile(entry, builtMessagingPlan(entry, profile), serving),
    );
    const servingPreset = profile.inference?.servingPreset;
    if (
      expected.inference &&
      (servingPreset === undefined ||
        servingPreset === null ||
        servingPreset === serving?.profile.id)
    ) {
      expected = { ...expected, inference: { ...expected.inference, servingPreset } };
    }
    // Managed workload authority validates the CA bundle and digest before this comparison.
    // V1 omits the source host's CA trust; all other profile fields remain checked.
    return { ...expected, corporateCa: profile.corporateCa };
  } catch {
    return null;
  }
}

function classifyManagedStartupProfile(
  entry: ObservedExportRegistry,
  built: ManagedStartupProfile,
  serving: ManagedExportServing | undefined,
): ExportFinding[] {
  // Compare the messaging plan as the registry holds it after the build retired removed channels.
  const profile = { ...built, messaging: { ...built.messaging, plan: settledBuiltPlan(built) } };
  let expected = expectedProfileWithObservedHostSettings(entry, profile, serving);
  if (!expected) {
    return [
      finding(
        "source.workload.startupProfile",
        "missing-provenance",
        "The managed startup profile cannot be matched to the registered inference selection.",
      ),
    ];
  }
  expected = supportedObservabilityProfile(profile, expected);
  const interfaces = inspectAgentInterfaces(entry, profile);
  if (interfaces.dashboard) expected = { ...expected, dashboard: interfaces.dashboard };
  const findings = [
    ...interfaces.findings,
    ...classifyReasoningAgreement(entry, profile),
    ...classifyToolDisclosureAgreement(entry, profile, expected),
  ];
  const supported = supportedAgentSettingsProfile(profile, expected);
  if (!supported || (serving && profile.tuning.contextWindow !== serving.settings.contextTokens)) {
    return [
      ...findings,
      finding(
        "source.workload.startupProfile",
        "unsupported",
        "The managed agent settings cannot be represented by v1 export.",
      ),
    ];
  }
  return [...findings, ...classifyProfileEquality(profile, supported)];
}

function nativeLocalEndpointEvidenceMatches(snapshot: QualifiedExportSnapshot): boolean {
  const { inference } = snapshot;
  const evidence = inference.endpointEvidence;
  if (!evidence || evidence.source.kind !== "managed-profile") return false;
  const receipt = exportNativeInferenceReceipt(snapshot.registry);
  return (
    receipt != null &&
    "endpointUrl" in receipt &&
    ["ollama-local", "vllm-local", "compatible-endpoint"].includes(receipt.provider) &&
    isDeepStrictEqual(
      [
        evidence.source.profileId,
        evidence.provider.managedProfile?.id,
        evidence.provider.name,
        evidence.provider.id,
        inference.provider,
        inference.api,
        inference.endpoint,
        evidence.endpoint,
        snapshot.registry.name,
        snapshot.gateway.name,
      ],
      [
        receipt.profileId,
        receipt.profileId,
        receipt.providerName,
        receipt.providerId,
        receipt.provider,
        "openai-completions",
        receipt.endpointUrl,
        receipt.endpointUrl,
        receipt.sandboxName,
        receipt.gatewayName,
      ],
    )
  );
}

function nativeExportReceipt(entry: QualifiedExportSnapshot["registry"]) {
  if (entry.nativeLocalProviderAttachment !== undefined) return exportNativeInferenceReceipt(entry);
  try {
    return recordedNativeProviderAttachment(entry);
  } catch {
    return undefined;
  }
}

function receiptEndpointUrl(receipt: ReturnType<typeof nativeExportReceipt>): string | undefined {
  return receipt && "endpointUrl" in receipt && typeof receipt.endpointUrl === "string"
    ? receipt.endpointUrl
    : undefined;
}

function expectedManagedEndpointRoute(
  snapshot: QualifiedExportSnapshot,
  receipt: NonNullable<ReturnType<typeof recordedNativeProviderAttachment>>,
) {
  const definition = fixedNativeProviderForAttachment(receipt);
  const identity = [
    receipt.profileId,
    receipt.providerName,
    receipt.providerId,
    definition.logicalProvider,
  ];
  if (receipt.custom) {
    return [
      ...identity,
      receipt.custom.api,
      receipt.custom.endpointUrl,
      receipt.endpointUrl,
      receipt.custom.credentialEnv,
    ];
  }
  const hosted = hostedNativeProvider(snapshot.registry.provider, receipt.endpointUrl);
  const endpoint = hosted?.endpoint ?? NVIDIA_HOSTED_NATIVE_ENDPOINT;
  const api =
    hosted?.logicalProvider === "openai-api" && snapshot.inference.api === "openai-responses"
      ? "openai-responses"
      : (hosted?.api ?? "openai-completions");
  return [...identity, api, endpoint, endpoint, definition.credentialEnv];
}

function managedEndpointEvidenceMatchesRoute(
  snapshot: QualifiedExportSnapshot,
  evidence: NonNullable<QualifiedExportSnapshot["inference"]["endpointEvidence"]> & {
    source: { kind: "managed-profile"; profileId: string };
  },
): boolean {
  const { inference } = snapshot;
  const receipt = nativeExportReceipt(snapshot.registry);
  if (!receipt || "provider" in receipt) return false;
  return isDeepStrictEqual(
    [
      evidence.source.profileId,
      evidence.provider.name,
      evidence.provider.id,
      inference.provider,
      inference.api,
      inference.endpoint,
      evidence.endpoint,
      inference.credentialEnv,
    ],
    expectedManagedEndpointRoute(snapshot, receipt),
  );
}

function endpointEvidenceMatchesRoute(snapshot: QualifiedExportSnapshot): boolean {
  const { inference } = snapshot;
  const evidence = inference.endpointEvidence;
  if (!evidence) return false;
  if (snapshot.registry.nativeLocalProviderAttachment !== undefined)
    return nativeLocalEndpointEvidenceMatches(snapshot);
  if (evidence.source.kind === "managed-profile")
    return managedEndpointEvidenceMatchesRoute(snapshot, { ...evidence, source: evidence.source });
  if (evidence.source.kind === "builtin-profile") {
    return (
      inference.credentialEnv !== null &&
      isDeepStrictEqual(
        [evidence.source.profileId, inference.provider, inference.api, evidence.endpoint],
        ["nvidia", "nvidia-prod", "openai-completions", BUILD_ENDPOINT_URL],
      )
    );
  }
  let expectedConfigKey: string | null = null;
  if (inference.api === "anthropic-messages") expectedConfigKey = "ANTHROPIC_BASE_URL";
  else if (["openai-completions", "openai-responses"].includes(inference.api))
    expectedConfigKey = "OPENAI_BASE_URL";
  return (
    evidence.source.kind === "provider-config" &&
    expectedConfigKey !== null &&
    evidence.source.key === expectedConfigKey
  );
}

function validateSandboxIdentity(
  requestedSandboxName: string,
  snapshot: QualifiedExportSnapshot,
): ExportFinding[] {
  const { registry: entry, sandbox } = snapshot;
  const findings: ExportFinding[] = [];
  if (snapshot.sandboxName !== requestedSandboxName || entry.name !== requestedSandboxName) {
    findings.push(
      finding(
        "source.sandbox.name",
        "live-verification-failed",
        "The observed source identity does not match the requested sandbox.",
      ),
    );
  }
  if (
    !isValidNemoClawSandboxName(requestedSandboxName) ||
    !isValidNemoClawSandboxName(snapshot.sandboxName) ||
    !isValidNemoClawSandboxName(entry.name)
  ) {
    findings.push(
      finding(
        "spec.sandboxes[].name",
        "unsupported",
        "The sandbox name cannot be represented by v1.",
      ),
    );
  }
  const expectedFingerprint = fingerprintOpenShellSandboxId(sandbox.sandboxId);
  if (!expectedFingerprint || expectedFingerprint !== sandbox.fingerprint)
    findings.push(
      finding(
        "source.sandbox.identity",
        "live-verification-failed",
        "Live sandbox identity could not be verified.",
      ),
    );
  if (
    entry.lifecycleLiveIdentityFingerprint &&
    entry.lifecycleLiveIdentityFingerprint !== sandbox.fingerprint
  )
    findings.push(
      finding(
        "source.lifecycle.fingerprint",
        "drifted",
        "Registry and live sandbox identities differ.",
      ),
    );
  return findings;
}

function sandboxProviderAttachmentsMatch(
  snapshot: QualifiedExportSnapshot,
  expectedExtraProviders: readonly string[],
): boolean {
  const { registry: entry, sandbox, inference } = snapshot;
  const nativeReceipt = nativeExportReceipt(entry);
  if (nativeReceipt === null) return false;
  const inferenceAttachment = nativeReceipt?.providerName ?? inference.provider;
  const additionalProviders = [...sandbox.providerNames]
    .filter((name) => name !== inferenceAttachment)
    .sort();
  const webSearch = exportWebSearchBinding(entry);
  const messagingPlan = readMessagingPlan(entry);
  const expectedAdditionalProviders = [
    ...(webSearch ? [webSearch.name] : []),
    ...(messagingPlan ? messagingProviderNames(messagingPlan) : []),
    ...expectedExtraProviders,
  ];
  return (
    !(nativeReceipt && !sandbox.providerNames.includes(nativeReceipt.providerName)) &&
    isDeepStrictEqual([...additionalProviders].sort(), expectedAdditionalProviders.sort()) &&
    new Set(sandbox.providerNames).size === sandbox.providerNames.length
  );
}

function validateSandboxConfiguration(
  snapshot: QualifiedExportSnapshot,
  expectedExtraProviders: readonly string[],
): ExportFinding[] {
  const { registry: entry, sandbox } = snapshot;
  const findings: ExportFinding[] = [];
  if (sandbox.workspace !== "default")
    findings.push(
      finding(
        "source.sandbox.workspace",
        "unsupported",
        "V1 export requires the default workspace.",
      ),
    );
  if (entry.openshellDriver !== "docker")
    findings.push(
      finding(
        "spec.sandboxes[].runtime.provider",
        "unsupported",
        "V1alpha1 export currently supports the Docker runtime; Podman compatibility is deferred.",
      ),
    );
  if (entry.workload?.kind === "managed-image" && sandbox.imageRef !== entry.workload.reference)
    findings.push(
      finding(
        "spec.sandboxes[].runtime.image",
        "drifted",
        "Registry and live sandbox images differ.",
      ),
    );
  if (!sandboxProviderAttachmentsMatch(snapshot, expectedExtraProviders))
    findings.push(
      finding(
        "source.sandbox.providers",
        "unsupported",
        "The sandbox provider attachments do not match its supported configuration.",
      ),
    );
  return findings;
}

function validSearchProfile(
  provider: NonNullable<QualifiedExportSnapshot["webSearchProvider"]>,
  profileId: string,
): boolean {
  const { profile, profileWorkspace } = provider;
  if (!profile || profile.id !== profileId || !isValidNemoClawBoundedText(profile.resourceVersion))
    return false;
  if (profile.source === "builtin") {
    return isDeepStrictEqual(
      [profileWorkspace, profile.scope, profile.resourceVersion],
      ["", "", "0"],
    );
  }
  return (
    profile.source === "user" &&
    /^[1-9][0-9]*$/u.test(profile.resourceVersion) &&
    (isDeepStrictEqual([profileWorkspace, profile.scope], ["", "platform"]) ||
      isDeepStrictEqual([profileWorkspace, profile.scope], [provider.workspace, "workspace"]))
  );
}

function validateWebSearchProvider(snapshot: QualifiedExportSnapshot): ExportFinding[] {
  const { registry, webSearchProvider: provider, sandbox, gateway } = snapshot;
  const search = exportWebSearchBinding(registry);
  if (!search) {
    return provider === undefined
      ? []
      : [finding("source.webSearch", "ambiguous", "Unexpected web-search provider evidence.")];
  }
  const label = search.provider === "brave" ? "Brave" : "Tavily";
  if (!provider) {
    return [
      finding(
        "source.webSearch",
        "missing-provenance",
        `Live ${label} provider evidence is required.`,
      ),
    ];
  }
  if (
    !validSearchProfile(provider, search.profileId) ||
    !isValidNemoClawBoundedText(provider.id) ||
    !isValidNemoClawBoundedText(provider.resourceVersion) ||
    !/^[1-9][0-9]*$/u.test(provider.resourceVersion) ||
    !isDeepStrictEqual(
      [
        provider.gatewayName,
        provider.workspace,
        provider.name,
        provider.type,
        provider.credentialKeys,
        provider.configKeys,
      ],
      [gateway.name, sandbox.workspace, search.name, search.profileId, [search.credentialEnv], []],
    )
  ) {
    return [
      finding(
        "source.webSearch",
        "drifted",
        `The live ${label} provider does not match its managed binding.`,
      ),
    ];
  }
  return [];
}

function validateGateway(snapshot: QualifiedExportSnapshot): ExportFinding[] {
  const { registry: entry, gateway } = snapshot;
  const findings: ExportFinding[] = [];
  if (gateway.management !== "nemoclaw" || !gateway.stateRootOwned)
    findings.push(
      finding(
        "spec.gateway.management",
        "drifted",
        "Gateway lifecycle or state-root ownership is not NemoClaw-managed.",
      ),
    );
  if (entry.gatewayName !== gateway.name || entry.gatewayPort !== gateway.port)
    findings.push(finding("spec.gateway", "drifted", "Registry and live gateway bindings differ."));
  if (
    !isValidNemoClawLocalResourceName(gateway.name) ||
    !isValidNemoClawPort(gateway.port) ||
    gateway.port < 1024
  ) {
    findings.push(
      finding(
        "spec.gateway",
        "unsupported",
        "The gateway name or port cannot be represented by v1.",
      ),
    );
  }
  return findings;
}

function validateInferenceSelection(snapshot: QualifiedExportSnapshot): ExportFinding[] {
  const { registry: entry, inference } = snapshot;
  const findings: ExportFinding[] = [];
  if (
    inference.topology !== "hosted" &&
    inference.topology !== "managed" &&
    !(inference.topology === "local" && inference.provider === "ollama-local")
  )
    findings.push(
      finding(
        "spec.inferenceProviders",
        "unsupported",
        "This local inference topology is not represented by v1alpha1 export.",
      ),
    );

  if (
    inference.topology !== "managed" &&
    (entry.servingProfileProvenance || inference.managedServing)
  )
    findings.push(
      finding(
        "spec.inferenceProviders[].serving",
        "unsupported",
        "Recorded managed serving requires complete live managed runtime evidence.",
      ),
    );
  const selected = normalizeInferenceSelection(entry);
  if (
    !isDeepStrictEqual(
      [
        selected.provider,
        selected.model,
        selected.preferredInferenceApi,
        selected.endpointUrl,
        selected.credentialEnv,
      ],
      [
        inference.provider,
        inference.model,
        inference.api,
        inference.endpoint,
        inference.credentialEnv,
      ],
    )
  )
    findings.push(
      finding(
        "spec.inferenceProviders",
        "drifted",
        "Registry and live inference route identities differ.",
      ),
    );
  return findings;
}

function matchesRecordedVllm(
  serving: ManagedVllmExportServing,
  recorded: ObservedExportRegistry["servingProfileProvenance"],
): boolean {
  if (recorded === undefined) return true;
  return isDeepStrictEqual(
    [
      serving.catalogDigest,
      serving.profile,
      serving.recipe,
      serving.model.id,
      serving.model.revision,
      serving.runtime.image.ref,
    ],
    [
      recorded.catalogDigest,
      { id: recorded.preset.id, digest: recorded.preset.digest },
      { id: recorded.recipe.id, digest: recorded.recipe.digest },
      recorded.model.id,
      recorded.model.revision,
      recorded.runtimeImage,
    ],
  );
}

function validateManagedVllmRepresentation(snapshot: QualifiedExportSnapshot): ExportFinding[] {
  const { inference } = snapshot;
  const serving = inference.managedServing?.serving;
  const recorded = snapshot.registry.servingProfileProvenance;
  if (
    inference.provider !== "vllm-local" ||
    inference.api !== "openai-completions" ||
    inference.credentialEnv !== null ||
    !serving ||
    !Check(ManagedVllmExportServingSchema, serving) ||
    !matchesRecordedVllm(serving, recorded) ||
    inference.model !== serving.model.servedName ||
    inference.endpoint !== `http://host.openshell.internal:${String(serving.hostPort)}/v1`
  ) {
    return [
      finding(
        "spec.services",
        "missing-provenance",
        "Managed vLLM export requires a verified serving deployment that matches the registered route.",
      ),
    ];
  }
  return [];
}

function matchesRecordedLlamaCpp(
  serving: ManagedLlamaCppExportServing,
  recorded: ObservedExportRegistry["servingProfileProvenance"],
): boolean {
  return (
    recorded !== undefined &&
    isDeepStrictEqual(
      [
        serving.catalogDigest,
        serving.profile,
        serving.recipe,
        serving.model.id,
        serving.model.revision,
        serving.runtime.image.ref,
      ],
      [
        recorded.catalogDigest,
        { id: recorded.preset.id, digest: recorded.preset.digest },
        { id: recorded.recipe.id, digest: recorded.recipe.digest },
        recorded.model.id,
        recorded.model.revision,
        recorded.runtimeImage,
      ],
    )
  );
}

function llamaCppProviderEndpoint(serving: ManagedLlamaCppExportServing): string {
  return `http://host.openshell.internal:${String(serving.hostPort)}/v1`;
}

function managedLlamaCppServing(
  snapshot: QualifiedExportSnapshot,
): ManagedLlamaCppExportServing | undefined {
  const serving = snapshot.inference.managedServing?.serving;
  return serving?.backend === "llamaCpp" && Check(ManagedLlamaCppExportServingSchema, serving)
    ? serving
    : undefined;
}

function validateManagedLlamaCppRepresentation(snapshot: QualifiedExportSnapshot): ExportFinding[] {
  const { inference, registry } = snapshot;
  const observed = inference.managedServing;
  const serving = managedLlamaCppServing(snapshot);
  const routeMatches =
    serving !== undefined &&
    isDeepStrictEqual(
      [
        inference.provider,
        inference.api,
        inference.credentialEnv,
        inference.endpoint,
        inference.model,
      ],
      [
        MANAGED_LLAMA_CPP_ROUTE.provider,
        "openai-completions",
        MANAGED_LLAMA_CPP_ROUTE.credentialEnv,
        MANAGED_LLAMA_CPP_ROUTE.endpoint,
        serving.model.servedName,
      ],
    );
  const receiptMatches =
    observed !== undefined &&
    "receiptSha256" in observed &&
    observed.receiptSha256 === registry.hostLocalInferenceProvenance?.receiptSha256;
  if (
    !serving ||
    !routeMatches ||
    !receiptMatches ||
    !matchesRecordedLlamaCpp(serving, registry.servingProfileProvenance)
  ) {
    return [
      finding(
        "spec.services",
        "missing-provenance",
        "Managed llama.cpp export requires the verified runtime that serves the registered route.",
      ),
    ];
  }
  return [];
}

function validateOllamaRepresentation(snapshot: QualifiedExportSnapshot): ExportFinding[] {
  const { inference } = snapshot;
  const serving = inference.ollamaServing?.serving;
  const validServing = serving === undefined ? false : Check(NemoClawOllamaServingSchema, serving);
  const representationMatches = isDeepStrictEqual(
    [
      inference.topology,
      inference.provider,
      inference.api,
      [null, OLLAMA_LOCAL_CREDENTIAL_ENV].includes(inference.credentialEnv),
      validServing,
      inference.model,
      inference.endpoint,
      serving?.model.servedName,
      serving?.daemon.hostPort === serving?.proxy.hostPort,
    ],
    [
      "local",
      "ollama-local",
      "openai-completions",
      true,
      true,
      serving?.model.servedName,
      `http://host.openshell.internal:${String(serving?.proxy.hostPort)}/v1`,
      serving?.model.servedName,
      false,
    ],
  );
  if (!representationMatches) {
    return [
      finding(
        "spec.services[].upstream",
        "drifted",
        "The attached Ollama daemon, managed proxy, model, or sandbox route could not be verified.",
      ),
    ];
  }
  return [];
}

function validateHostedInferenceRepresentation(snapshot: QualifiedExportSnapshot): ExportFinding[] {
  const { inference } = snapshot;
  const findings: ExportFinding[] = [];
  if (
    [inference.provider, inference.model, inference.api, inference.endpoint].some((value) => !value)
  )
    findings.push(
      finding(
        "spec.inferenceProviders",
        "missing-provenance",
        "Hosted provider, model, API, and endpoint provenance are required.",
      ),
    );
  if (
    [inference.provider, inference.model].some(
      (value) => value && !isValidNemoClawBoundedText(value),
    ) ||
    (inference.api && !isSupportedInferenceApi(inference.api))
  )
    findings.push(
      finding(
        "spec.inferenceProviders",
        "unsupported",
        "The inference provider, model, or API cannot be represented by v1.",
      ),
    );
  if (inference.endpoint && !isValidNemoClawInferenceEndpoint(inference.endpoint))
    findings.push(
      finding(
        "spec.inferenceProviders[].endpoint",
        "unsupported",
        "The inference endpoint is not safe for export.",
      ),
    );
  return findings;
}

function validateInferenceRepresentation(snapshot: QualifiedExportSnapshot): ExportFinding[] {
  const { inference } = snapshot;
  if (inference.provider === "gemini-api")
    return [
      finding(
        "spec.inferenceProviders[].provider",
        "unsupported",
        "Gemini config export is unavailable because V1 cannot consume this provider. Continue using the existing sandbox.",
      ),
    ];
  if (inference.provider === "ollama-local" || inference.ollamaServing)
    return validateOllamaRepresentation(snapshot);
  if (inference.topology === "managed") {
    return inference.provider === MANAGED_LLAMA_CPP_ROUTE.provider
      ? validateManagedLlamaCppRepresentation(snapshot)
      : validateManagedVllmRepresentation(snapshot);
  }
  return validateHostedInferenceRepresentation(snapshot);
}

function expectedEndpointProviderName(snapshot: QualifiedExportSnapshot): string {
  return nativeExportReceipt(snapshot.registry)?.providerName ?? snapshot.inference.provider;
}

function endpointEvidenceMatchesExportEndpoint(snapshot: QualifiedExportSnapshot): boolean {
  const { inference } = snapshot;
  // Managed profiles can transform the selected endpoint. Both endpoints must
  // still match their independently verified receipt fields.
  if (inference.endpointEvidence?.source.kind === "managed-profile")
    return endpointEvidenceMatchesRoute(snapshot);
  // Managed llama.cpp publishes inference.local to the sandbox and the runtime address to OpenShell.
  const llamaCpp = inference.topology === "managed" ? managedLlamaCppServing(snapshot) : undefined;
  if (llamaCpp) {
    return (
      inference.endpoint === MANAGED_LLAMA_CPP_ROUTE.endpoint &&
      inference.endpointEvidence?.endpoint === llamaCppProviderEndpoint(llamaCpp)
    );
  }
  return inference.endpointEvidence?.endpoint === inference.endpoint;
}

function validateEndpointEvidence(snapshot: QualifiedExportSnapshot): ExportFinding[] {
  const { inference, sandbox, gateway } = snapshot;
  const evidence = inference.endpointEvidence;
  if (!evidence) {
    return [
      finding(
        "source.inference.endpoint",
        "missing-provenance",
        "Independent live inference endpoint evidence is required.",
      ),
    ];
  }
  const findings: ExportFinding[] = [];

  if (
    inference.topology !== "managed" &&
    inference.provider !== "ollama-local" &&
    !isValidNemoClawInferenceEndpoint(evidence.endpoint)
  )
    findings.push(
      finding(
        "source.inference.endpoint",
        "unsupported",
        "The live inference endpoint evidence is invalid or unsafe.",
      ),
    );
  if (!endpointEvidenceMatchesExportEndpoint(snapshot))
    findings.push(
      finding(
        "spec.inferenceProviders[].endpoint",
        "drifted",
        "Registry and live inference endpoints differ.",
      ),
    );
  if (
    !evidence.provider.id ||
    !evidence.provider.resourceVersion ||
    !endpointEvidenceMatchesRoute(snapshot) ||
    !isDeepStrictEqual(
      [evidence.provider.workspace, evidence.provider.gatewayName, evidence.provider.name],
      [sandbox.workspace, gateway.name, expectedEndpointProviderName(snapshot)],
    )
  )
    findings.push(
      finding(
        "source.inference.endpoint",
        "drifted",
        "The live endpoint evidence is not bound to the observed provider route.",
      ),
    );
  return findings;
}

function validateCredentialReference(snapshot: QualifiedExportSnapshot): ExportFinding[] {
  const { inference } = snapshot;
  if (inference.topology === "managed" || inference.provider === "ollama-local") return [];
  const findings: ExportFinding[] = [];
  if (
    inference.credentialEnv !== null &&
    !isCredentialEnvironmentReferenceName(inference.credentialEnv)
  )
    findings.push(
      finding(
        "spec.inferenceProviders[].credential.env",
        "unsupported",
        "The credential environment identifier is invalid or reserved for internal use.",
      ),
    );
  if (inference.credentialEnv !== null && inference.endpoint?.toLowerCase().startsWith("http:"))
    findings.push(
      finding(
        "spec.inferenceProviders[].credential",
        "unsupported",
        "V1alpha1 requires HTTPS when an inference provider declares a credential.",
      ),
    );
  return findings;
}

function validatePolicyIdentity(snapshot: QualifiedExportSnapshot): ExportFinding[] {
  const { configuration, sandbox, policy } = snapshot;
  const findings: ExportFinding[] = [];
  if (
    configuration.sandboxId !== sandbox.sandboxId ||
    configuration.workspace !== sandbox.workspace ||
    configuration.revision !== sandbox.policyVersion
  ) {
    findings.push(
      finding(
        "source.sandbox.configuration",
        "drifted",
        "Configuration is not bound to the observed sandbox and applied revision.",
      ),
    );
  }
  if (policy.sandboxId !== sandbox.sandboxId)
    findings.push(
      finding(
        "spec.sandboxes[].network.policy",
        "drifted",
        "Effective policy is not bound to the verified live sandbox identity.",
      ),
    );
  if (String(sandbox.policyVersion) !== policy.revision)
    findings.push(
      finding(
        "spec.sandboxes[].network.policy",
        "drifted",
        "The effective policy revision does not match the live sandbox.",
      ),
    );
  return findings;
}

function validateAgreement(
  requestedSandboxName: string,
  snapshot: QualifiedExportSnapshot,
  expectedExtraProviders: readonly string[],
): ExportFinding[] {
  return [
    ...classifyExportRegistry(snapshot.registry),
    ...validateSandboxIdentity(requestedSandboxName, snapshot),
    ...validateSandboxConfiguration(snapshot, expectedExtraProviders),
    ...validateWebSearchProvider(snapshot),
    ...validateGateway(snapshot),
    ...validateInferenceSelection(snapshot),
    ...validateInferenceRepresentation(snapshot),
    ...validateEndpointEvidence(snapshot),
    ...validateCredentialReference(snapshot),
    ...validateHermesAuthentication(snapshot),
    ...validatePolicyIdentity(snapshot),
  ];
}

function inspectWorkload(entry: ObservedExportRegistry, serving: ManagedExportServing | undefined) {
  let authority: NonNullable<ReturnType<typeof readManagedWorkloadAuthority>> | null = null;
  const findings: ExportFinding[] = [];
  if (entry.workload?.kind === "managed-image") {
    try {
      authority = readManagedWorkloadAuthority(entry);
      if (authority) {
        if (
          authority.profile.agentConfig.agent === "openclaw" &&
          authority.profile.agentConfig.extraAgents.agents.length > 0
        ) {
          findings.push(
            finding(
              "spec.sandboxes[].agent",
              "unsupported",
              "V1alpha1 export does not support an OpenClaw sandbox with secondary agents.",
            ),
          );
        } else {
          findings.push(...classifyManagedStartupProfile(entry, authority.profile, serving));
        }
      }
    } catch {
      findings.push(
        finding(
          "source.workload",
          "missing-provenance",
          "The managed workload authority could not be verified.",
        ),
      );
    }
  }
  return { authority, findings };
}

function projectVerifiedInference(
  snapshot: QualifiedExportSnapshot,
  selected: ReturnType<typeof normalizeInferenceSelection>,
  settings: ReturnType<typeof projectAgentSettings>,
) {
  const common = {
    ...(settings.overrides ? { overrides: settings.overrides } : {}),
    provider: selected.provider,
    model: selected.model,
    api: selected.preferredInferenceApi,
  };
  if (snapshot.inference.provider === "ollama-local") {
    return { ...common, serving: snapshot.inference.ollamaServing?.serving };
  }
  return snapshot.inference.topology === "managed"
    ? { ...common, serving: snapshot.inference.managedServing?.serving }
    : {
        ...common,
        endpoint: selected.endpointUrl,
        ...(selected.credentialEnv === null ? {} : { credentialEnv: selected.credentialEnv }),
      };
}

function projectVerifiedExecution(settings: ReturnType<typeof projectAgentSettings>) {
  return settings.execution ? { execution: settings.execution } : {};
}

function projectVerifiedWebSearch(entry: ObservedExportRegistry) {
  const search = exportWebSearchBinding(entry);
  if (!search) return {};
  return {
    webSearch: {
      provider: search.provider,
      agentRefs: ["primary"],
      credential: { env: search.credentialEnv },
    },
  };
}

function projectVerifiedMessaging(
  entry: ObservedExportRegistry,
  authority: NonNullable<ReturnType<typeof readManagedWorkloadAuthority>> | null,
) {
  if (!authority) return {};
  const plan = readMessagingPlan(entry, messagingHydrationEnvironment(authority.profile));
  return plan ? { messaging: { channels: verifiedMessagingChannels(plan) } } : {};
}

function projectVerifiedTools(
  _entry: ObservedExportRegistry,
  authority: NonNullable<ReturnType<typeof readManagedWorkloadAuthority>> | null,
) {
  if (authority === null) return {};
  const enabledGateways = authority.profile.tools.enabledGateways;
  return {
    tools: {
      disclosure: authority.profile.tools.disclosure,
      ...(enabledGateways.length > 0 ? { enabledGateways } : {}),
    },
  };
}

function projectVerifiedHostMounts(entry: ObservedExportRegistry) {
  const hostMounts = exportHostMountDeclarations(entry);
  return hostMounts && hostMounts.length > 0 ? { hostMounts } : {};
}

function verifiedHermesAuth(entry: ObservedExportRegistry) {
  return entry.agent === "hermes" && entry.hermesAuthMethod === "api_key"
    ? { auth: { method: "api-key" as const } }
    : {};
}

function projectHostSettings(
  entry: ObservedExportRegistry,
  authority: NonNullable<ReturnType<typeof readManagedWorkloadAuthority>> | null,
) {
  if (!authority) return {};
  const interfaces = inspectAgentInterfaces(entry, authority.profile).interfaces;
  const proxy = authority.profile.proxy;
  return {
    ...(interfaces ? { interfaces } : {}),
    ...(!hasEqualJsonStructure(proxy, expectedManagedStartupProfile(entry, null).proxy)
      ? { proxy: { host: proxy.managedHost, port: proxy.managedPort } }
      : {}),
  };
}

function completeVerifiedSource(
  requestedSandboxName: string,
  snapshot: QualifiedExportSnapshot,
  authority: NonNullable<ReturnType<typeof readManagedWorkloadAuthority>> | null,
  policy: CanonicalExportPolicy,
  agentTooling: VerifiedExportSource["agentTooling"],
): ExportSourceVerificationResult {
  const entry = snapshot.registry;
  const observability = authority ? exportedObservability(authority.profile) : undefined;
  const selected = normalizeInferenceSelection(entry);
  const settings = authority ? projectAgentSettings(authority.profile) : {};
  const values = {
    ...(observability ? { observability } : {}),
    ...(agentTooling ? { agentTooling } : {}),
    sandboxName: requestedSandboxName,
    agent: entry.agent,
    ...projectVerifiedExecution(settings),
    ...projectVerifiedWebSearch(entry),
    ...projectVerifiedMessaging(entry, authority),
    ...verifiedHermesAuth(entry),
    runtime: { provider: entry.openshellDriver, imageRef: authority?.receipt.reference },
    gateway: { name: snapshot.gateway.name, port: snapshot.gateway.port },
    ...projectVerifiedTools(entry, authority),
    ...projectHostSettings(entry, authority),
    ...projectVerifiedHostMounts(entry),
    inference: projectVerifiedInference(snapshot, selected, settings),
  };
  if (!Check(ExportSourceValuesSchema, values)) {
    return {
      kind: "rejected",
      findings: [
        finding("source", "missing-provenance", "Required verified source fields are incomplete."),
      ],
    };
  }
  const source = verifiedExportSource({ ...values, policy });
  return {
    kind: "verified",
    source,
    ...(authority?.corporateCa ? { corporateCaOmitted: true as const } : {}),
  };
}

/** `tooling` is `verifyAgentTooling(snapshot)`; the caller runs it. */
export function verifyExportSource(
  requestedSandboxName: string,
  snapshot: QualifiedExportSnapshot,
  tooling: AgentToolingVerification,
): ExportSourceVerificationResult {
  const entry = snapshot.registry;
  const findings = validateAgreement(
    requestedSandboxName,
    snapshot,
    tooling.expectedExtraProviders,
  );
  const { authority, findings: workloadFindings } = inspectWorkload(
    entry,
    snapshot.inference.managedServing?.serving,
  );
  findings.push(...workloadFindings);
  for (const toolingFinding of tooling.findings) {
    const duplicate = findings.some(
      (existing) =>
        existing.field === toolingFinding.field &&
        existing.category === toolingFinding.category &&
        existing.diagnostic === toolingFinding.diagnostic,
    );
    if (!duplicate) findings.push(toolingFinding);
  }
  const policy = snapshot.policy.kind === "verified" ? snapshot.policy.canonical : undefined;
  if (snapshot.policy.kind === "not-representable") {
    findings.push(
      finding(
        "spec.sandboxes[].network.policy",
        "policy-not-representable",
        "Verified effective policy is malformed, unknown, or cannot be represented losslessly.",
      ),
    );
  }
  if (policy) findings.push(...policyRepresentationFindings(policy, entry));
  if (findings.length > 0 || !policy) return { kind: "rejected", findings: nonEmpty(findings) };

  return completeVerifiedSource(
    requestedSandboxName,
    snapshot,
    authority,
    policy,
    tooling.verified,
  );
}
