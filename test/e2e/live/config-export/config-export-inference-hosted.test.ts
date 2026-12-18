// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_CLOUD_MODEL } from "../../../../src/lib/inference/config.ts";
import {
  NVIDIA_HOSTED_CREDENTIAL_ENV,
  NVIDIA_HOSTED_LOGICAL_PROVIDER,
  NVIDIA_HOSTED_NATIVE_ENDPOINT,
} from "../../../../src/lib/inference/native-nvidia/contract.ts";
import {
  OPENROUTER_SMOKE,
  openRouterSmokeEnvironment,
} from "../../../../tools/e2e/hosted-provider-smoke.mts";
import { buildAvailabilityProbeEnv } from "../../fixtures/availability-env.ts";
import { expect, test, type E2ETargetFixtures } from "../../fixtures/e2e-test.ts";
import { startFakeOpenAiCompatibleServer } from "../../fixtures/fake-openai-compatible.ts";
import { requirePublicNvidiaSwitchKey } from "../../fixtures/hosted-inference.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
  readPrivateConfigExport,
} from "./config-export-v1-evidence.ts";
import { resolveVerifiedCloudflaredBinary } from "../cloudflared-prerequisite.ts";
import { startPublicMcpHttpsTunnel } from "../mcp-bridge-servers.ts";

const GATEWAY = "nemoclaw";
const API = "openai-completions";
const ENABLED = process.env.NEMOCLAW_E2E_CONFIG_EXPORT_INFERENCE_HOSTED === "1";
const HOSTED_PHASES = ["onboard the hosted source", "validate the hosted YAML"];
const HOSTED_TEST = { timeout: 50 * 60_000, meta: { e2ePhases: HOSTED_PHASES } };

type ExportFixtures = Pick<
  E2ETargetFixtures,
  "artifacts" | "cleanup" | "host" | "progress" | "runtimeProvider" | "secrets"
>;

interface HostedInference {
  agent: string;
  provider: string;
  providerRef: string;
  endpoint: string;
  model: string;
  credentialEnv: string;
  credential: string;
  maxTokens?: number;
}

async function checkHostedYaml(
  { artifacts, cleanup, host, progress, runtimeProvider, secrets }: ExportFixtures,
  {
    agent,
    provider,
    providerRef,
    endpoint,
    model,
    credentialEnv,
    credential,
    maxTokens,
  }: HostedInference,
): Promise<void> {
  const name = `e2e-export-${agent}`;
  const env = { ...buildAvailabilityProbeEnv(), OPENSHELL_GATEWAY: GATEWAY };
  const redactionValues = secrets.redactionValues([credential]);
  artifacts.addRedactionValues(redactionValues);

  progress.phase("onboard the hosted source");
  await runtimeProvider.requireAvailable({
    artifactName: "config-export-runtime",
    scenarioLabel: "hosted config export",
  });
  cleanup.trackGateway(host, GATEWAY, { env, timeoutMs: 120_000 });
  cleanup.trackSandbox(host, name, { env, timeoutMs: 120_000 });
  const onboard = await host.nemoclaw(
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
        ...env,
        NEMOCLAW_AGENT: agent,
        NEMOCLAW_PROVIDER: provider,
        NEMOCLAW_MODEL: model,
        NEMOCLAW_WEB_SEARCH_PROVIDER: "none",
        [credentialEnv]: credential,
        ...(provider === "custom"
          ? {
              NEMOCLAW_ENDPOINT_URL: endpoint,
              NEMOCLAW_POLICY_TIER: "personal",
              NEMOCLAW_PREFERRED_API: API,
            }
          : {}),
        ...(maxTokens === undefined ? {} : { NEMOCLAW_MAX_TOKENS: String(maxTokens) }),
      },
      redactionValues,
      timeoutMs: 25 * 60_000,
      artifactName: "config-export-onboard",
    },
  );
  assert.equal(onboard.exitCode, 0, "Hosted onboarding failed. See the onboarding artifact.");

  progress.phase("validate the hosted YAML");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hosted-export-"));
  const output = path.join(directory, "config-export.yaml");
  try {
    const result = await host.nemoclaw(["config", "export", name, "--output", output], {
      env,
      redactionValues,
      persistArtifacts: false,
      timeoutMs: 120_000,
    });
    assert.equal(result.exitCode, 0, "Hosted config export failed.");

    const raw = readPrivateConfigExport(output);
    let document: ReturnType<typeof parseConfigExport>;
    try {
      document = parseConfigExport(raw);
    } catch {
      throw new Error("Hosted config export produced invalid migration YAML.");
    }
    const { knownSecretsAbsent, internalTransportsAbsent } = inspectConfigExportArtifactSafety(
      raw,
      redactionValues,
      document,
    );
    assert.ok(
      knownSecretsAbsent && internalTransportsAbsent && artifacts.redact(raw) === raw,
      "Exported YAML contains sensitive material.",
    );

    expect(document.spec.inferenceProviders).toEqual({
      [providerRef]: { provider: "openai", api: API, endpoint, credential: { env: credentialEnv } },
    });
    expect(document.spec.sandboxes[name]?.agent.inference.routes).toMatchObject([
      {
        name: "primary",
        providerRef,
        overrides: { model, ...(maxTokens === undefined ? {} : { maxTokens }) },
      },
    ]);
    expect(document.spec.services ?? {}).toEqual({});
    await artifacts.writeText("config-export.yaml", raw);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test.skipIf(!ENABLED)(
  "config-export-inference-hosted-nvidia: exports NVIDIA Endpoints for OpenClaw (#15307)",
  HOSTED_TEST,
  async ({ artifacts, cleanup, host, progress, runtimeProvider, secrets }) => {
    await checkHostedYaml(
      { artifacts, cleanup, host, progress, runtimeProvider, secrets },
      {
        agent: "openclaw",
        provider: "build",
        providerRef: `hosted-${NVIDIA_HOSTED_LOGICAL_PROVIDER}`,
        endpoint: NVIDIA_HOSTED_NATIVE_ENDPOINT,
        model: DEFAULT_CLOUD_MODEL,
        credentialEnv: NVIDIA_HOSTED_CREDENTIAL_ENV,
        credential: requirePublicNvidiaSwitchKey(secrets.optional("NVIDIA_API_KEY") ?? ""),
        maxTokens: 8192,
      },
    );
  },
);

test.skipIf(!ENABLED).for(["openclaw", "hermes", "langchain-deepagents-code"])(
  "config-export-inference-hosted-openrouter: exports OpenRouter for %s (#15307)",
  HOSTED_TEST,
  async (agent, { artifacts, cleanup, host, progress, runtimeProvider, secrets }) => {
    const selected = openRouterSmokeEnvironment(process.env);
    await checkHostedYaml(
      { artifacts, cleanup, host, progress, runtimeProvider, secrets },
      {
        agent,
        provider: OPENROUTER_SMOKE.provider,
        providerRef: "hosted-openrouter-api",
        endpoint: OPENROUTER_SMOKE.endpoint,
        model: selected.NEMOCLAW_OPENROUTER_MODEL!,
        credentialEnv: OPENROUTER_SMOKE.credential,
        credential: selected.OPENROUTER_API_KEY!,
      },
    );
  },
);

test.skipIf(!ENABLED)(
  "config-export-inference-hosted-compatible-endpoint: exports an external OpenAI-compatible endpoint (#15307)",
  {
    ...HOSTED_TEST,
    meta: { e2ePhases: ["start the HTTPS endpoint", ...HOSTED_PHASES] },
  },
  async ({ artifacts, cleanup, host, progress, runtimeProvider, secrets }) => {
    const model = "e2e-export-model";
    const credential = `e2e-${randomBytes(24).toString("hex")}`;
    progress.phase("start the HTTPS endpoint");
    const cloudflaredBin = await resolveVerifiedCloudflaredBinary(cleanup, host);
    const fake = await startFakeOpenAiCompatibleServer({
      model,
      apiKey: credential,
      host: "127.0.0.1",
      requireAuth: true,
      progress,
    });
    cleanup.trackDisposable("stop the test HTTPS origin", fake.close);
    const tunnel = await startPublicMcpHttpsTunnel({
      cloudflaredBin,
      cleanup,
      label: "shared export inference",
      progress,
      server: { port: Number(new URL(fake.baseUrl).port), close: fake.close },
      originProtocol: "http",
      readinessPath: "/v1/models",
      readinessStatus: 200,
    });
    await checkHostedYaml(
      { artifacts, cleanup, host, progress, runtimeProvider, secrets },
      {
        agent: "openclaw",
        provider: "custom",
        providerRef: "hosted-compatible-endpoint",
        endpoint: `${tunnel.origin}/v1`,
        model,
        credentialEnv: "COMPATIBLE_API_KEY",
        credential,
      },
    );
  },
);
