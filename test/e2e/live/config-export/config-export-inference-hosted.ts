// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Classic `nemoclaw config export` checks for hosted inference routes (#15307).
 *
 * The caller onboards a managed-image OpenClaw or Hermes sandbox on a hosted provider and states
 * the route it selected. This helper exports that sandbox, parses the unedited YAML with the export
 * contract and the pinned v1 parser, and checks that the route still names the selected provider,
 * endpoint, model, and credential reference without a managed service or credential value.
 */

import { DEFAULT_CLOUD_MODEL } from "../../../../src/lib/inference/config.ts";
import {
  NVIDIA_HOSTED_CREDENTIAL_ENV,
  NVIDIA_HOSTED_NATIVE_ENDPOINT,
} from "../../../../src/lib/inference/native-nvidia/contract.ts";
import { OPENROUTER_SMOKE } from "../../../../tools/e2e/hosted-provider-smoke.mts";
import {
  createV1ParseConsumer,
  summarizeV1Parse,
  type V1ParseSummary,
} from "../../../support/v1-parse-consumer.ts";
import type { ArtifactSink } from "../../fixtures/artifacts.ts";
import { buildAvailabilityProbeEnv } from "../../fixtures/availability-env.ts";
import type { HostCliClient } from "../../fixtures/clients/host.ts";
import type { SandboxClient } from "../../fixtures/clients/sandbox.ts";
import type { CleanupRegistry } from "../../fixtures/cleanup.ts";
import { expectedExportImageRef } from "../../fixtures/config-export-image-evidence.ts";
import { expect } from "../../fixtures/e2e-test.ts";
import type { TestProgress } from "../../fixtures/progress.ts";
import type { RuntimeProviderPrerequisite } from "../../fixtures/runtime-provider.ts";
import {
  cleanupSandbox,
  expectOnboardSuccess,
  inferenceSandboxName,
  onboardSandbox,
  requireLivePrerequisites,
} from "../inference-routing-helpers.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "./config-export-validation.ts";

const EXPORT_REPORT_HEADER = "# nemoclaw-export-report: 1\n";
const EXPORT_CAPTURE_LIMIT_BYTES = 1024 * 1024;
const EXPORT_TIMEOUT_MS = 120_000;

export type HostedExportHarness = "nvidia.fabric.openclaw" | "nvidia.fabric.hermes";

/** The hosted route the caller onboarded, stated as the v1 export must carry it. */
export interface HostedInferenceExportExpectation {
  readonly sandboxName: string;
  readonly harnessKind: HostedExportHarness;
  readonly providerName: string;
  readonly endpoint: string;
  readonly model: string;
  readonly credentialEnv: string;
}

/** Native OpenRouter (`NEMOCLAW_PROVIDER=openrouter`), recorded as `openrouter-api`. */
export function openRouterExportExpectation(
  sandboxName: string,
  harnessKind: HostedExportHarness,
  model: string,
): HostedInferenceExportExpectation {
  return {
    sandboxName,
    harnessKind,
    providerName: "hosted-openrouter-api",
    endpoint: OPENROUTER_SMOKE.endpoint,
    model,
    credentialEnv: OPENROUTER_SMOKE.credential,
  };
}

/** Native NVIDIA Endpoints (`NEMOCLAW_PROVIDER=build`), recorded as `nvidia-prod`. */
export function nvidiaEndpointsExportExpectation(
  sandboxName: string,
  harnessKind: HostedExportHarness,
  model: string,
): HostedInferenceExportExpectation {
  return {
    sandboxName,
    harnessKind,
    providerName: "hosted-nvidia-prod",
    endpoint: NVIDIA_HOSTED_NATIVE_ENDPOINT,
    model,
    credentialEnv: NVIDIA_HOSTED_CREDENTIAL_ENV,
  };
}

/** Each field is one outcome the export must meet; all must be true. */
interface HostedInferenceExportEvidence {
  readonly reportHeaderPresent: boolean;
  readonly knownSecretsAbsent: boolean;
  readonly internalTransportsAbsent: boolean;
  readonly sandboxNameMatches: boolean;
  readonly harnessMatches: boolean;
  readonly singleRouteSelectsProvider: boolean;
  readonly modelMatches: boolean;
  readonly providerIsHostedOpenAiCompletions: boolean;
  readonly endpointMatches: boolean;
  readonly credentialReferenceMatches: boolean;
  readonly noManagedService: boolean;
  readonly pinnedV1SandboxMatches: boolean;
}

const PASSING_HOSTED_INFERENCE_EXPORT_EVIDENCE: HostedInferenceExportEvidence = {
  reportHeaderPresent: true,
  knownSecretsAbsent: true,
  internalTransportsAbsent: true,
  sandboxNameMatches: true,
  harnessMatches: true,
  singleRouteSelectsProvider: true,
  modelMatches: true,
  providerIsHostedOpenAiCompletions: true,
  endpointMatches: true,
  credentialReferenceMatches: true,
  noManagedService: true,
  pinnedV1SandboxMatches: true,
};

/**
 * Compare one export with the selected hosted route. The export contract parse throws when the
 * document does not match the complete v1alpha1 export shape.
 */
function evaluateHostedInferenceExport(
  raw: string,
  expected: HostedInferenceExportExpectation,
  secretValues: readonly string[],
  pinnedV1: { readonly summary: V1ParseSummary; readonly imageRef: string },
): HostedInferenceExportEvidence {
  const safety = inspectConfigExportArtifactSafety(raw, secretValues);
  const document = parseConfigExport(raw);
  const sandboxNames = Object.keys(document.spec.sandboxes);
  const sandbox = document.spec.sandboxes[expected.sandboxName];
  const routes = sandbox?.agent.inference.routes ?? [];
  const route = routes.length === 1 ? routes[0] : undefined;
  const provider = document.spec.inferenceProviders[expected.providerName] as
    | Record<string, unknown>
    | undefined;
  const credential = provider?.credential as { env?: unknown } | undefined;
  const services = (document.spec as { services?: Record<string, unknown> }).services ?? {};
  const pinnedSandbox = pinnedV1.summary.sandboxes[expected.sandboxName];
  return {
    reportHeaderPresent: raw.startsWith(EXPORT_REPORT_HEADER),
    knownSecretsAbsent: safety.knownSecretsAbsent,
    internalTransportsAbsent: safety.internalTransportsAbsent,
    sandboxNameMatches: sandboxNames.length === 1 && sandbox !== undefined,
    harnessMatches: sandbox?.harness.kind === expected.harnessKind,
    singleRouteSelectsProvider:
      route?.name === "primary" &&
      route.providerRef === expected.providerName &&
      Object.keys(document.spec.inferenceProviders).length === 1,
    modelMatches: route?.overrides?.model === expected.model,
    providerIsHostedOpenAiCompletions:
      provider?.provider === "openai" && provider.api === "openai-completions",
    endpointMatches: provider?.endpoint === expected.endpoint,
    credentialReferenceMatches: credential?.env === expected.credentialEnv,
    noManagedService:
      provider !== undefined && !("serviceRef" in provider) && Object.keys(services).length === 0,
    pinnedV1SandboxMatches:
      Object.keys(pinnedV1.summary.sandboxes).length === 1 &&
      pinnedSandbox?.harnessKind === expected.harnessKind &&
      pinnedSandbox.imageRef === pinnedV1.imageRef,
  };
}

/**
 * Run the installed Classic CLI export for a live hosted sandbox and require every outcome in
 * {@link HostedInferenceExportEvidence}. Writes the evidence and, when it passes, the YAML.
 */
export async function assertHostedInferenceExport(options: {
  readonly host: HostCliClient;
  readonly artifacts: ArtifactSink;
  readonly expected: HostedInferenceExportExpectation;
  readonly secretValues: readonly string[];
  readonly artifactName: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const { host, artifacts, expected, secretValues, artifactName } = options;
  const exported = await host.nemoclaw(
    ["config", "export", expected.sandboxName, "--output", "-"],
    {
      artifactName: `${artifactName}-command`,
      env: options.env ?? buildAvailabilityProbeEnv(),
      redactionValues: [...secretValues],
      captureLimitBytes: EXPORT_CAPTURE_LIMIT_BYTES,
      timeoutMs: EXPORT_TIMEOUT_MS,
      // The raw YAML is written below only after the secret checks pass.
      persistArtifacts: false,
    },
  );
  expect(
    exported.exitCode,
    `${artifactName}: config export failed: ${artifacts.redact(exported.stderr).slice(0, 2_048)}`,
  ).toBe(0);
  const raw = exported.stdout;
  const imageRef = await expectedExportImageRef(raw, expected.harnessKind);
  const consumer = createV1ParseConsumer();
  let summary: V1ParseSummary;
  try {
    summary = summarizeV1Parse(consumer.parse(raw));
  } finally {
    consumer.dispose();
  }
  const evidence = evaluateHostedInferenceExport(raw, expected, secretValues, {
    summary,
    imageRef,
  });
  await artifacts.writeJson(`${artifactName}-evidence.json`, { expected, evidence });
  expect(evidence, `${artifactName}: see ${artifactName}-evidence.json`).toEqual(
    PASSING_HOSTED_INFERENCE_EXPORT_EVIDENCE,
  );
  expect(artifacts.redact(raw) === raw, "export contains secret-shaped material").toBe(true);
  await artifacts.writeText(`${artifactName}.yaml`, raw);
}

interface FreshHostedExportOnboard {
  readonly agent: "openclaw" | "hermes";
  readonly apiKey: string;
  readonly artifacts: ArtifactSink;
  readonly cleanup: CleanupRegistry;
  readonly host: HostCliClient;
  readonly progress: TestProgress;
  readonly runtimeProvider: RuntimeProviderPrerequisite;
  readonly sandbox: SandboxClient;
}

/**
 * Onboard a fresh managed-image sandbox on one hosted route, with no rebuild or later change, so
 * the export starts from the profile onboarding wrote. OpenClaw image input and web search stay off
 * because v1 export refuses OpenClaw image input and these checks cover only the inference route.
 */
async function onboardFreshHostedExportSandbox(
  options: FreshHostedExportOnboard,
  route: {
    readonly label: string;
    readonly sandboxPrefix: string;
    readonly provider: string;
    readonly credentialEnv: string;
    readonly model: string;
  },
): Promise<string> {
  const { agent, apiKey, artifacts, cleanup, host, progress, runtimeProvider, sandbox } = options;
  const sandboxName = inferenceSandboxName(
    `${route.sandboxPrefix}-${agent === "openclaw" ? "oc" : "hm"}`,
  );
  await requireLivePrerequisites(host, runtimeProvider);
  cleanup.add(`best-effort ${route.label} export cleanup for ${sandboxName}`, () =>
    cleanupSandbox(host, sandbox, sandboxName),
  );
  await cleanupSandbox(host, sandbox, sandboxName);
  const onboard = await onboardSandbox(
    artifacts,
    sandboxName,
    {
      NEMOCLAW_AGENT: agent,
      NEMOCLAW_PROVIDER: route.provider,
      NEMOCLAW_MODEL: route.model,
      // Hermes onboarding rejects this setting; only OpenClaw can select image input.
      ...(agent === "openclaw" ? { NEMOCLAW_INFERENCE_INPUTS: "text" } : {}),
      NEMOCLAW_WEB_SEARCH_PROVIDER: "none",
      [route.credentialEnv]: apiKey,
    },
    [apiKey],
    `${route.sandboxPrefix}-${agent}-onboard`,
    progress,
  );
  expectOnboardSuccess(onboard, `${agent} ${route.label} onboard`);
  cleanup.add(`strict ${route.label} export cleanup for ${sandboxName}`, () =>
    cleanupSandbox(host, sandbox, sandboxName, { strict: true }),
  );
  return sandboxName;
}

/**
 * Onboard a fresh sandbox on native NVIDIA Endpoints and return the route its export must carry.
 * The key only lets onboarding verify the route; the export check reads the credential env name.
 */
export async function onboardNativeNvidiaEndpointsSandbox(
  options: FreshHostedExportOnboard,
): Promise<HostedInferenceExportExpectation> {
  const sandboxName = await onboardFreshHostedExportSandbox(options, {
    label: "NVIDIA Endpoints",
    sandboxPrefix: "e2e-nvexp",
    provider: "build",
    credentialEnv: NVIDIA_HOSTED_CREDENTIAL_ENV,
    model: DEFAULT_CLOUD_MODEL,
  });
  return nvidiaEndpointsExportExpectation(
    sandboxName,
    `nvidia.fabric.${options.agent}`,
    DEFAULT_CLOUD_MODEL,
  );
}

/**
 * Onboard a fresh sandbox on native OpenRouter and return the route its export must carry. It
 * exports before any rebuild, unlike TC-INF-07 and TC-INF-07H, which keep the rebuild checks.
 */
export async function onboardOpenRouterExportSandbox(
  options: FreshHostedExportOnboard & { readonly model: string },
): Promise<HostedInferenceExportExpectation> {
  const sandboxName = await onboardFreshHostedExportSandbox(options, {
    label: "OpenRouter",
    sandboxPrefix: "e2e-orexp",
    provider: OPENROUTER_SMOKE.provider,
    credentialEnv: OPENROUTER_SMOKE.credential,
    model: options.model,
  });
  return openRouterExportExpectation(sandboxName, `nvidia.fabric.${options.agent}`, options.model);
}
