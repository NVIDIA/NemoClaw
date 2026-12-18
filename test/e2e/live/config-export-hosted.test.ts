// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from "node:crypto";

import { DEFAULT_CLOUD_MODEL } from "../../../src/lib/inference/config.ts";
import {
  NVIDIA_HOSTED_CREDENTIAL_ENV,
  NVIDIA_HOSTED_LOGICAL_PROVIDER,
  NVIDIA_HOSTED_NATIVE_ENDPOINT,
} from "../../../src/lib/inference/native-nvidia/contract.ts";
import { recordedNativeProviderAttachment } from "../../../src/lib/inference/native-provider/recorded-selection.ts";
import type { SandboxEntry } from "../../../src/lib/state/registry/types.ts";
import {
  OPENROUTER_SMOKE,
  openRouterSmokeEnvironment,
} from "../../../tools/e2e/hosted-provider-smoke.mts";
import { createV1ParseConsumer } from "../../support/v1-parse-consumer.ts";
import { buildAvailabilityProbeEnv } from "../fixtures/availability-env.ts";
import { expect, test, type E2ETargetFixtures } from "../fixtures/e2e-test.ts";
import { startFakeOpenAiCompatibleServer } from "../fixtures/fake-openai-compatible.ts";
import { requirePublicNvidiaSwitchKey } from "../fixtures/hosted-inference.ts";
import { readRegistrySandboxEntry } from "../fixtures/phases/state-validation.ts";
import { resolveVerifiedCloudflaredBinary } from "./cloudflared-prerequisite.ts";
import { startPublicMcpHttpsTunnel } from "./mcp-bridge-servers.ts";
import { verifyExport, type HostedExportSource } from "./config-export/evidence.ts";

type SandboxFixtures = Pick<
  E2ETargetFixtures,
  "artifacts" | "cleanup" | "host" | "runtimeProvider" | "sandbox"
>;
type Agent = "openclaw" | "hermes" | "langchain-deepagents-code";

const HARNESS = {
  openclaw: "nvidia.fabric.openclaw",
  hermes: "nvidia.fabric.hermes",
  "langchain-deepagents-code": "nvidia.fabric.langchain.deepagents",
} as const;

const GATEWAY = "nemoclaw";
const API = "openai-completions";
const SANDBOX_TIMEOUT_MS = 25 * 60_000;
const TIMEOUT_MS = 50 * 60_000;
const ENABLED = process.env.NEMOCLAW_E2E_CONFIG_EXPORT_HOSTED === "1";

function sourceEnv(): NodeJS.ProcessEnv {
  return { ...buildAvailabilityProbeEnv(), OPENSHELL_GATEWAY: GATEWAY };
}

async function onboard(
  { artifacts, cleanup, host, runtimeProvider }: SandboxFixtures,
  name: string,
  credential: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  await runtimeProvider.requireAvailable({
    artifactName: "config-export-runtime",
    scenarioLabel: "hosted config export",
  });
  artifacts.addRedactionValues([credential]);
  const commandEnv = sourceEnv();
  // The catalogue provides a disposable runner. Remove its gateway to retire provider credentials.
  cleanup.trackGateway(host, GATEWAY, { env: commandEnv, timeoutMs: 120_000 });
  cleanup.trackSandbox(host, name, { env: commandEnv, timeoutMs: 120_000 });
  const result = await host.nemoclaw(
    [
      "onboard",
      "--name",
      name,
      "--non-interactive",
      "--fresh",
      "--no-gpu",
      "--yes-i-accept-third-party-software",
    ],
    {
      env: {
        ...commandEnv,
        NEMOCLAW_SANDBOX_NAME: name,
        NEMOCLAW_WEB_SEARCH_PROVIDER: "none",
        ...env,
      },
      redactionValues: [credential],
      timeoutMs: SANDBOX_TIMEOUT_MS,
      artifactName: "config-export-onboard",
    },
  );
  expect(result.exitCode, "hosted onboarding failed; see the redacted onboarding artifact").toBe(0);
}

type Source = Omit<HostedExportSource, "harness" | "gatewayPort" | "api">;

function observeRecordedSource(agent: Agent, expected: Source) {
  const entry = readRegistrySandboxEntry(expected.sandboxName) as unknown as SandboxEntry;
  expect(entry).toMatchObject({
    agent,
    gatewayName: GATEWAY,
    openshellDriver: "docker",
    provider: expected.provider,
    endpointUrl: expected.endpoint,
    preferredInferenceApi: API,
    model: expected.model,
    credentialEnv: expected.credentialEnv,
  });
  expect(entry.gatewayPort).toBeGreaterThan(0);
  const source: HostedExportSource = {
    ...expected,
    harness: HARNESS[agent],
    gatewayPort: entry.gatewayPort!,
    api: API,
  };
  return { source, attachment: recordedNativeProviderAttachment(entry) };
}

async function observeAttachedSource(
  sandbox: SandboxFixtures["sandbox"],
  agent: Agent,
  expected: Source,
): Promise<HostedExportSource> {
  const { source, attachment } = observeRecordedSource(agent, expected);
  expect(attachment, "native route must have a recorded provider attachment").toBeDefined();
  const listed = await sandbox.openshell(
    ["sandbox", "provider", "list", "-g", GATEWAY, expected.sandboxName],
    { env: sourceEnv(), artifactName: "config-export-attachment", timeoutMs: 30_000 },
  );
  expect(listed.exitCode).toBe(0);
  expect(listed.stdout.split(/\s+/u)).toContain(attachment!.providerName);
  return source;
}

const HOSTED_PHASES = [
  "onboard the hosted source",
  "observe the source route",
  "validate the hosted export",
];

test.skipIf(!ENABLED)(
  "config-export-hosted-nvidia: native OpenClaw preserves the NVIDIA Endpoints route",
  { timeout: TIMEOUT_MS, meta: { e2ePhases: HOSTED_PHASES, e2eArtifactRootId: "nvidia-openclaw" } },
  async ({ artifacts, cleanup, host, runtimeProvider, sandbox, secrets, progress }) => {
    const credential = requirePublicNvidiaSwitchKey(secrets.optional("NVIDIA_API_KEY") ?? "");
    const sandboxName = "e2e-export-nvidia";
    const model = DEFAULT_CLOUD_MODEL;
    const maxTokens = 8192;
    progress.phase("onboard the hosted source");
    await onboard({ artifacts, cleanup, host, runtimeProvider, sandbox }, sandboxName, credential, {
      NEMOCLAW_AGENT: "openclaw",
      NEMOCLAW_PROVIDER: "build",
      NEMOCLAW_MODEL: model,
      NEMOCLAW_MAX_TOKENS: String(maxTokens),
      [NVIDIA_HOSTED_CREDENTIAL_ENV]: credential,
    });
    progress.phase("observe the source route");
    const source = await observeAttachedSource(sandbox, "openclaw", {
      sandboxName,
      topology: "sandbox-attached",
      endpoint: NVIDIA_HOSTED_NATIVE_ENDPOINT,
      provider: NVIDIA_HOSTED_LOGICAL_PROVIDER,
      model,
      credentialEnv: NVIDIA_HOSTED_CREDENTIAL_ENV,
      maxTokens,
    });
    progress.phase("validate the hosted export");
    const consumer = createV1ParseConsumer();
    cleanup.trackDisposable("release pinned v1 parser", consumer.dispose);
    await verifyExport(
      { artifacts, cleanup, host, secrets },
      { source, env: sourceEnv(), credential, consumer },
    );
  },
);

test.skipIf(!ENABLED).for(Object.keys(HARNESS) as Agent[])(
  "config-export-hosted-openrouter: %s preserves its native OpenRouter route",
  { timeout: TIMEOUT_MS, meta: { e2ePhases: HOSTED_PHASES } },
  async (agent, { artifacts, cleanup, host, runtimeProvider, sandbox, secrets, progress }) => {
    const selected = openRouterSmokeEnvironment(process.env);
    const credential = selected.OPENROUTER_API_KEY!;
    const model = selected.NEMOCLAW_OPENROUTER_MODEL!;
    const sandboxName = `e2e-export-${agent}`;
    progress.phase("onboard the hosted source");
    await onboard({ artifacts, cleanup, host, runtimeProvider, sandbox }, sandboxName, credential, {
      NEMOCLAW_AGENT: agent,
      NEMOCLAW_PROVIDER: OPENROUTER_SMOKE.provider,
      NEMOCLAW_MODEL: model,
      OPENROUTER_API_KEY: credential,
    });
    progress.phase("observe the source route");
    const source = await observeAttachedSource(sandbox, agent, {
      sandboxName,
      topology: "sandbox-attached",
      endpoint: OPENROUTER_SMOKE.endpoint,
      provider: "openrouter-api",
      model,
      credentialEnv: OPENROUTER_SMOKE.credential,
    });
    progress.phase("validate the hosted export");
    const consumer = createV1ParseConsumer();
    cleanup.trackDisposable("release pinned v1 parser", consumer.dispose);
    await verifyExport(
      { artifacts, cleanup, host, secrets },
      { source, env: sourceEnv(), credential, consumer },
    );
  },
);

async function sharedRoute(sandbox: SandboxFixtures["sandbox"], model: string): Promise<void> {
  const observed = await sandbox.openshell(["inference", "get", "-g", GATEWAY], {
    env: sourceEnv(),
    artifactName: `open-shell-route-${model}`,
    timeoutMs: 30_000,
  });
  expect(observed.exitCode).toBe(0);
  expect(observed.stdout).toMatch(/^\s*Provider:\s*compatible-endpoint\s*$/mu);
  expect(observed.stdout).toContain(`Model: ${model}`);
}

async function setSharedModel(sandbox: SandboxFixtures["sandbox"], model: string): Promise<void> {
  const result = await sandbox.openshell(
    ["inference", "set", "--provider", "compatible-endpoint", "--model", model, "-g", GATEWAY],
    { env: sourceEnv(), artifactName: `set-shared-model-${model}`, timeoutMs: 90_000 },
  );
  expect(result.exitCode).toBe(0);
  await sharedRoute(sandbox, model);
}

test.skipIf(!ENABLED)(
  "config-export-hosted-shared: external HTTPS remains external and a drifted route is refused",
  {
    timeout: TIMEOUT_MS,
    meta: {
      e2ePhases: [
        "publish the test HTTPS endpoint",
        ...HOSTED_PHASES,
        "refuse and restore the drifted route",
      ],
      e2eArtifactRootId: "shared-https",
    },
  },
  async ({ artifacts, cleanup, host, runtimeProvider, sandbox, secrets, progress }) => {
    const model = "e2e-export-model";
    const driftedModel = "e2e-drift-model";
    const credential = `e2e-${randomBytes(24).toString("hex")}`;
    const sandboxName = "e2e-export-shared";
    progress.phase("publish the test HTTPS endpoint");
    const fake = await startFakeOpenAiCompatibleServer({
      model,
      additionalModels: [driftedModel],
      apiKey: credential,
      host: "127.0.0.1",
      requireAuth: true,
      progress,
    });
    cleanup.trackDisposable("stop the test HTTPS origin", fake.close);
    const tunnel = await startPublicMcpHttpsTunnel({
      cloudflaredBin: await resolveVerifiedCloudflaredBinary(cleanup, host),
      cleanup,
      label: "shared export inference",
      progress,
      server: { port: Number(new URL(fake.baseUrl).port), close: fake.close },
      originProtocol: "http",
      readinessPath: "/v1/models",
      readinessStatus: 200,
    });
    const endpoint = `${tunnel.origin}/v1`;
    progress.phase("onboard the hosted source");
    await onboard({ artifacts, cleanup, host, runtimeProvider, sandbox }, sandboxName, credential, {
      NEMOCLAW_AGENT: "openclaw",
      NEMOCLAW_PROVIDER: "custom",
      NEMOCLAW_POLICY_TIER: "personal",
      NEMOCLAW_ENDPOINT_URL: endpoint,
      NEMOCLAW_PREFERRED_API: API,
      NEMOCLAW_MODEL: model,
      COMPATIBLE_API_KEY: credential,
    });
    progress.phase("observe the source route");
    const { source, attachment } = observeRecordedSource("openclaw", {
      sandboxName,
      topology: "shared-gateway",
      endpoint,
      provider: "compatible-endpoint",
      model,
      credentialEnv: "COMPATIBLE_API_KEY",
    });
    expect(attachment, "shared route must use the gateway selection").toBeUndefined();
    await sharedRoute(sandbox, model);
    progress.phase("validate the hosted export");
    const consumer = createV1ParseConsumer();
    cleanup.trackDisposable("release pinned v1 parser", consumer.dispose);
    const input = { source, env: sourceEnv(), credential, consumer };
    const fixtures = { artifacts, cleanup, host, secrets };
    await verifyExport(fixtures, input);
    progress.phase("refuse and restore the drifted route");
    try {
      await setSharedModel(sandbox, driftedModel);
      await verifyExport(fixtures, { ...input, driftedModel });
    } finally {
      await setSharedModel(sandbox, model);
    }
  },
);
