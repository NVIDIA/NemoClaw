// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  HERMES_HOSTED_REBUILD_COMMAND_TIMEOUT_MS,
  ONBOARD_FINAL_HANDOFF_COMMAND_TIMEOUT_MS,
} from "../../../tools/e2e/onboard-timeout-contract.mts";
import type { HostCliClient } from "../fixtures/clients/host.ts";
import { assertExitZero as expectExitZero } from "../fixtures/clients/index.ts";
import type { SandboxClient } from "../fixtures/clients/sandbox.ts";
import type { E2ETargetFixtures } from "../fixtures/e2e-test.ts";
import {
  type FakeOpenAiCompatibleServer,
  saveRequestsAndClose,
  startFakeOpenAiCompatibleServer,
} from "../fixtures/fake-openai-compatible.ts";
import type { InferenceSwitchRetryArtifactSink } from "../fixtures/inference-switch-retry.ts";
import { CLI_ENTRYPOINT } from "../fixtures/paths.ts";
import type { TestProgress } from "../fixtures/progress.ts";
import {
  expectHermesEndpointTurn,
  hermesSandboxEnv,
  PROXY_FORBIDDEN_MARKERS,
} from "./hermes-endpoint-turn.ts";
import {
  cleanupSandbox,
  inferenceSandboxName,
  requireLivePrerequisites,
} from "./inference-routing-helpers.ts";
import { startPublicMcpHttpsTunnel } from "./mcp-bridge-servers.ts";

export async function exerciseHermesHostedRebuild({
  artifacts,
  cleanup,
  host,
  progress,
  runtimeProvider,
  sandbox,
}: Pick<
  E2ETargetFixtures,
  "artifacts" | "cleanup" | "host" | "progress" | "runtimeProvider" | "sandbox"
>): Promise<void> {
  progress.phase("prepare the hosted Hermes endpoint");
  await requireLivePrerequisites(host, runtimeProvider);
  const sandboxName = inferenceSandboxName("e2e-hm-custom");
  cleanup.add(`remove the custom Hermes sandbox ${sandboxName}`, () =>
    cleanupSandbox(host, sandbox, sandboxName, { strict: true }),
  );
  await cleanupSandbox(host, sandbox, sandboxName);
  await artifacts.target.declare({
    id: "hermes-custom-hosted-rebuild",
    sandboxName,
    contract: ["the first replacement chat authenticates without a host credential"],
  });
  const apiKey = randomUUID();
  const model = "hermes-hosted-rebuild-model";
  const endpoint = await startFakeOpenAiCompatibleServer({
    apiKey,
    model,
    chatContent: "PONG",
    forbiddenMarkers: PROXY_FORBIDDEN_MARKERS,
    progress,
    requireAuth: true,
    requireAuthModels: true,
  });
  cleanup.add("save hosted Hermes requests and close the endpoint", () =>
    saveRequestsAndClose(endpoint, artifacts, "hermes-hosted-rebuild-requests.json"),
  );
  const tunnel = await startPublicMcpHttpsTunnel({
    cleanup,
    cloudflaredBin: "/usr/bin/cloudflared",
    label: "Hermes custom hosted rebuild",
    progress,
    server: { port: Number(new URL(endpoint.baseUrl).port), close: () => endpoint.close() },
    originProtocol: "http",
    readinessPath: "/v1/models",
    readinessStatus: 401,
  });
  await rebuildHermesCustomBaseline({
    sandboxName,
    host,
    runtimeProvider,
    sandbox,
    endpointUrl: `${tunnel.origin}/v1`,
    endpoint,
    apiKey,
    model,
    redactionValues: [apiKey],
    progress,
    artifacts,
  });
}

/** Prove the archived hosted reference authenticates the first replacement turn. */
export async function rebuildHermesCustomBaseline({
  endpointUrl,
  sandboxName,
  host,
  runtimeProvider,
  sandbox,
  endpoint,
  apiKey,
  model,
  redactionValues,
  progress,
  artifacts,
}: {
  host: Pick<HostCliClient, "command">;
  runtimeProvider: Pick<E2ETargetFixtures["runtimeProvider"], "resolveSandboxResourceHandle">;
  sandbox: SandboxClient;
  endpointUrl: string;
  sandboxName: string;
  endpoint: Pick<FakeOpenAiCompatibleServer, "postArrivals">;
  apiKey: string;
  model: string;
  redactionValues: string[];
  progress: Pick<TestProgress, "phase">;
  artifacts: InferenceSwitchRetryArtifactSink;
}): Promise<void> {
  const hostedUrl = new URL(endpointUrl);
  progress.phase("onboard and exercise the custom Hermes hosted route");
  const configured = await host.command(
    "node",
    [
      CLI_ENTRYPOINT,
      "onboard",
      "--fresh",
      "--non-interactive",
      "--yes",
      "--yes-i-accept-third-party-software",
    ],
    {
      artifactName: "hermes-custom-hosted-route",
      env: {
        ...hermesSandboxEnv(sandboxName),
        COMPATIBLE_API_KEY: apiKey,
        NEMOCLAW_PROVIDER: "custom",
        NEMOCLAW_MODEL: model,
        NEMOCLAW_COMPAT_MODEL: model,
        NEMOCLAW_ENDPOINT_URL: endpointUrl,
        NEMOCLAW_PREFERRED_API: "openai-completions",
        NEMOCLAW_POLICY_TIER: "balanced",
      },
      redactionValues,
      timeoutMs: ONBOARD_FINAL_HANDOFF_COMMAND_TIMEOUT_MS,
    },
  );
  expectExitZero(configured, "onboard the custom hosted route before rebuild");
  const baselineId = await runtimeProvider.resolveSandboxResourceHandle(sandboxName, {
    artifactName: "hermes-custom-before-rebuild-container",
    timeoutMs: 10_000,
  });
  await expectHermesEndpointTurn({
    sandbox,
    sandboxName,
    endpoint,
    hostedUrl,
    model,
    redactionValues,
    requireFirstChat: true,
    artifactName: "hermes-custom-before-rebuild",
    onEvidence: async (evidence) => {
      await artifacts.writeJson("retry/hermes-custom-before-rebuild.json", evidence);
    },
  });
  progress.phase("rebuild the custom Hermes route without a host credential");
  const rebuildPostOffset = endpoint.postArrivals().length;
  const rebuilt = await host.command("node", [CLI_ENTRYPOINT, sandboxName, "rebuild", "--yes"], {
    artifactName: "hermes-custom-baseline-rebuild",
    env: hermesSandboxEnv(sandboxName),
    redactionValues,
    timeoutMs: HERMES_HOSTED_REBUILD_COMMAND_TIMEOUT_MS,
  });
  expectExitZero(rebuilt, "rebuild Hermes custom route without a host credential");
  const replacementId = await runtimeProvider.resolveSandboxResourceHandle(sandboxName, {
    artifactName: "hermes-custom-after-rebuild-container",
    timeoutMs: 10_000,
  });
  assert.notEqual(replacementId, baselineId, "Hermes rebuild retained the baseline container");
  await expectHermesEndpointTurn({
    sandbox,
    sandboxName,
    endpoint,
    hostedUrl,
    model,
    redactionValues,
    requireFirstChat: true,
    rebuildPostOffset,
    artifactName: "hermes-custom-after-rebuild",
    onEvidence: async (evidence) => {
      await artifacts.writeJson("retry/hermes-custom-after-rebuild.json", evidence);
    },
  });
}
