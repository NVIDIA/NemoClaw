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

const ARCHIVED_MAX_TURNS = 37;
const FIXTURE_KEY_PREFIX = "nemoclaw-hermes-rebuild-fixture-";

// Inspect the public prefix without passing the random bearer secret into the replacement.
const REPLACEMENT_CONFIG_PROBE = `
import os, stat, sys
import yaml

LIMIT = 1024 * 1024

def read_checked(directory, name):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=directory), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > LIMIT:
            raise ValueError()
        data = stream.read(LIMIT + 1)
    if len(data) != info.st_size or len(data) > LIMIT or b"${FIXTURE_KEY_PREFIX}" in data:
        raise ValueError()
    return data

try:
    directory = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        config = yaml.safe_load(read_checked(directory, "config.yaml"))
        read_checked(directory, ".env")
    finally:
        os.close(directory)
    provider = "compatible-endpoint"
    custom, = [entry for entry in config["custom_providers"] if isinstance(entry, dict) and entry.get("name") == provider]
    reference = "\${COMPATIBLE_API_KEY}"
    restored_turn_limit = config["agent"]["max_turns"] == ${ARCHIVED_MAX_TURNS}
    slots = (config["model"], config["providers"][provider], custom)
    if not (restored_turn_limit and all(slot["api_key"] == reference for slot in slots)):
        raise ValueError()
except Exception:
    sys.exit("Unexpected Hermes replacement configuration")
`;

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
    contract: [
      "the replacement retains the archived Hermes setting and authenticates its first chat without a host credential",
    ],
  });
  const apiKey = `${FIXTURE_KEY_PREFIX}${randomUUID()}` as const;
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
    saveRequestsAndClose(
      endpoint,
      artifacts,
      "hermes-hosted-rebuild-requests.json",
      "post-history",
    ),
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
  apiKey: `${typeof FIXTURE_KEY_PREFIX}${string}`;
  model: string;
  redactionValues: string[];
  progress: Pick<TestProgress, "phase">;
  artifacts: InferenceSwitchRetryArtifactSink;
}): Promise<void> {
  const hostedUrl = new URL(endpointUrl);
  progress.phase("onboard and exercise the custom Hermes hosted route");
  const sandboxEnv = hermesSandboxEnv(sandboxName);
  for (const { args, ...options } of [
    {
      args: [
        "onboard",
        "--fresh",
        "--non-interactive",
        "--yes",
        "--yes-i-accept-third-party-software",
      ],
      artifactName: "hermes-custom-hosted-route",
      env: {
        ...sandboxEnv,
        COMPATIBLE_API_KEY: apiKey,
        NEMOCLAW_PROVIDER: "custom",
        NEMOCLAW_MODEL: model,
        NEMOCLAW_COMPAT_MODEL: model,
        NEMOCLAW_ENDPOINT_URL: endpointUrl,
        NEMOCLAW_PREFERRED_API: "openai-completions",
        NEMOCLAW_POLICY_TIER: "balanced",
      },
      timeoutMs: ONBOARD_FINAL_HANDOFF_COMMAND_TIMEOUT_MS,
    },
    {
      args: [
        sandboxName,
        "config",
        "set",
        "--key",
        "agent.max_turns",
        "--value",
        String(ARCHIVED_MAX_TURNS),
      ],
      artifactName: "hermes-custom-archive-setting",
      env: sandboxEnv,
      timeoutMs: 30_000,
    },
  ]) {
    const result = await host.command("node", [CLI_ENTRYPOINT, ...args], {
      ...options,
      redactionValues,
    });
    expectExitZero(result, options.artifactName);
  }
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
    env: sandboxEnv,
    redactionValues,
    timeoutMs: HERMES_HOSTED_REBUILD_COMMAND_TIMEOUT_MS,
  });
  expectExitZero(rebuilt, "rebuild Hermes custom route without a host credential");
  const replacementId = await runtimeProvider.resolveSandboxResourceHandle(sandboxName, {
    artifactName: "hermes-custom-after-rebuild-container",
    timeoutMs: 10_000,
  });
  assert.notEqual(replacementId, baselineId, "Hermes rebuild retained the baseline container");
  const replacementConfig = await sandbox.exec(
    sandboxName,
    ["/opt/hermes/.venv/bin/python3", "-IB", "-c", REPLACEMENT_CONFIG_PROBE, "/sandbox/.hermes"],
    {
      artifactName: "hermes-custom-replacement-credentials",
      env: sandboxEnv,
      redactionValues,
      timeoutMs: 30_000,
    },
  );
  expectExitZero(
    replacementConfig,
    "verify archived Hermes setting and hosted credential references",
  );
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
