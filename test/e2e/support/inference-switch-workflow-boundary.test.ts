// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";

import {
  catalogueTarget,
  catalogueTargetsForChangedFiles,
  E2E_TARGET_CATALOGUE,
  validateE2eTargetCatalogue,
} from "../../../tools/e2e/target-catalogue.mts";
import { buildE2eWorkflowPlan } from "../../../tools/e2e/workflow-plan.mts";
import { readFreeStandingJobsInventory } from "../../../tools/e2e/workflow-boundary.mts";
import { DEFAULT_CLOUD_MODEL } from "../../../src/lib/inference/config.ts";
import type { FakeOpenAiCompatibleRequest } from "../fixtures/fake-openai-compatible.ts";
import { evidenceDigest } from "../lib/fake-openai-evidence.mts";
import { PUBLIC_NVIDIA_SWITCH_MODEL } from "../live/public-nvidia-switch-provider.ts";

// Parse the shared workflow inventory during collection so each test measures selection.
readFreeStandingJobsInventory();

async function loadNativeBaselineScenario() {
  const register = vi.fn();
  const startFixture = vi.fn();
  const stop = new Error("both native-local probes reached");
  const route = {
    exitCode: 0,
    stdout: "Provider: compatible-endpoint\nModel: hermes-inference-switch-baseline-model",
    stderr: "",
  };
  vi.resetModules();
  vi.doMock("../fixtures/e2e-test.ts", () => ({ expect, test: register }));
  vi.doMock("../fixtures/fake-openai-compatible.ts", async (original) => ({
    ...(await original<typeof import("../fixtures/fake-openai-compatible.ts")>()),
    startFakeOpenAiCompatibleServer: startFixture,
  }));
  vi.doMock("../live/hermes-inference-switch-helpers.ts", async (original) => ({
    ...(await original<typeof import("../live/hermes-inference-switch-helpers.ts")>()),
    cleanupHermesSwitch: vi.fn(),
    useLocalHermesInferenceBaseline: () => true,
    installHermes: () => route,
    expectAuthenticatedBaselineInventoryRequest: vi.fn(),
    registryState: () => {
      throw stop;
    },
    SWITCH_PROVIDER: "nvidia-prod",
  }));
  try {
    await import("../live/hermes-inference-switch.test.ts");
    return { scenario: register.mock.calls[0]![2], startFixture, stop, route };
  } finally {
    vi.doUnmock("../fixtures/e2e-test.ts");
    vi.doUnmock("../fixtures/fake-openai-compatible.ts");
    vi.doUnmock("../live/hermes-inference-switch-helpers.ts");
    vi.resetModules();
  }
}

// Load the live registration once, outside the time budget for each transport check.
const { scenario: nativeScenario, startFixture, stop, route } = await loadNativeBaselineScenario();

async function runNativeBaselineProbes() {
  const trackDisposable = vi.fn();
  const arrivals: FakeOpenAiCompatibleRequest[] = [];
  const fixture = {
    requests: vi.fn(() => arrivals),
    postArrivals: () => arrivals,
    close: vi.fn().mockResolvedValue(undefined),
  };
  const artifacts = { target: { declare: vi.fn() }, writeJson: vi.fn() };
  const refused = { exitCode: 7, stdout: "", stderr: "ECONNREFUSED" };
  const completedTurn = async (_name: string, script: string) => {
    const body = JSON.parse(script.match(/ -d '([^']+)'$/u)![1]!);
    const marker = body.messages.at(-1).content.match(/hermes-turn-([a-f0-9]{32})/u)?.[1];
    arrivals.push({
      method: "POST",
      path: "/v1/chat/completions",
      auth: "ok",
      model: body.model,
      bodyBytes: 1,
      hermesTurnDigest: evidenceDigest(marker),
    });
    return {
      exitCode: 0,
      stdout: JSON.stringify({ model: body.model, choices: [{ message: { content: "PONG" } }] }),
      stderr: "",
    };
  };
  const execShell = vi
    .fn(completedTurn)
    .mockResolvedValueOnce(refused)
    .mockImplementationOnce(completedTurn)
    .mockResolvedValueOnce(refused)
    .mockImplementationOnce(completedTurn);
  startFixture.mockReturnValueOnce(fixture);
  try {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    vi.setTimerTickMode("nextTimerAsync");
    await expect(
      nativeScenario({
        artifacts,
        cleanup: { trackGateway: vi.fn(), trackSandbox: vi.fn(), trackDisposable },
        host: { command: () => route, recordSandboxContainerDiscoveryOnFailure: vi.fn() },
        sandbox: { execShell },
        progress: { phase: vi.fn() },
        runtimeProvider: { requireAvailable: vi.fn() },
        secrets: { required: () => "nvapi-fixture" },
      }),
    ).rejects.toBe(stop);
    const cleanup = trackDisposable.mock.calls.find(
      ([name]) => name === "close Hermes inference switch baseline fixture",
    )![1];
    return { cleanup, fixture, artifacts };
  } finally {
    vi.useRealTimers();
  }
}

describe("inference-switch catalogue boundary", () => {
  it("keeps bounded retries for both native-local NVIDIA probes", async () => {
    const { artifacts } = await runNativeBaselineProbes();
    const recovered = expect.objectContaining({
      maxAttempts: 3,
      outcome: "passed-after-retry",
      attempts: [
        { attempt: 1, outcome: "failed", failureClass: "transient-external", retryScheduled: true },
        { attempt: 2, outcome: "passed", retryScheduled: false },
      ],
    });
    expect(artifacts.writeJson.mock.calls).toEqual([
      ["retry/hermes-native-local-startup.json", recovered],
      ["retry/hermes-native-local-after-model-switch.json", recovered],
    ]);
  });

  it.each(["read", "write"] as const)(
    "closes the Hermes baseline fixture after an evidence %s failure",
    async (fault) => {
      const { artifacts, fixture, cleanup } = await runNativeBaselineProbes();
      const failure = new Error("receipt failure");
      const injectFault = {
        read: () =>
          fixture.requests.mockImplementation(() => {
            throw failure;
          }),
        write: () => artifacts.writeJson.mockRejectedValue(failure),
      };
      injectFault[fault]();
      await expect(cleanup()).rejects.toBe(failure);
      expect(fixture.close).toHaveBeenCalledOnce();
    },
  );

  it.each(["hermes-inference-switch", "hermes-compatible-anthropic-inference-switch"] as const)(
    "ends %s at its last executed phase",
    async (targetId) => {
      const register = vi.fn();
      vi.resetModules();
      vi.stubEnv(
        "NEMOCLAW_SWITCH_PROVIDER",
        catalogueTarget(targetId).environment.NEMOCLAW_SWITCH_PROVIDER,
      );
      vi.doMock("../fixtures/e2e-test.ts", () => ({ expect, test: register }));
      try {
        await import("../live/hermes-inference-switch.test.ts");
        expect(register.mock.calls[0]![1].meta.e2ePhases.at(-1)).toBe(
          "prove split provider/model credential resolution",
        );
      } finally {
        vi.doUnmock("../fixtures/e2e-test.ts");
        vi.unstubAllEnvs();
        vi.resetModules();
      }
    },
  );

  it.each([
    "src/lib/state/sandbox.ts",
    "src/lib/hermes-managed-route.ts",
    "test/e2e/live/hermes-hosted-rebuild.ts",
    "test/e2e/live/hermes-endpoint-turn.ts",
    "test/e2e/lib/fake-openai-compatible-api.mts",
    "test/e2e/lib/fake-openai-evidence.mts",
    "src/lib/hermes-archive-route.ts",
    "src/lib/security/credential-filter.ts",
    "src/lib/inference/native-provider/recorded-attachment.ts",
    "src/lib/inference/native-provider/custom.ts",
  ])("selects the hosted Hermes rebuild owner when %s changes (#14300)", (changedFile) => {
    expect(catalogueTargetsForChangedFiles([changedFile]).map((target) => target.id)).toContain(
      "inference-routing",
    );
    const plan = buildE2eWorkflowPlan(
      {},
      {
        changedFiles: [changedFile],
        gatewayRuntimes: ["docker", "podman"],
      },
    );
    expect(
      Object.values(plan.catalogueMatrices)
        .flat()
        .filter((row) => row.id === "inference-routing")
        .map((row) => ({ executionId: row.execution_id, cloudflared: row.cloudflared }))
        .sort((left, right) => left.executionId.localeCompare(right.executionId)),
    ).toEqual([
      { executionId: "inference-routing-default-docker", cloudflared: true },
      { executionId: "inference-routing-default-podman", cloudflared: true },
    ]);
  });

  it.each(["test/e2e/live/hermes-endpoint-turn.ts", "test/e2e/fixtures/hermes-api-command.ts"])(
    "selects hosted routing and native switch targets when %s changes",
    (changedFile) => {
      const plan = buildE2eWorkflowPlan(
        {},
        {
          changedFiles: [changedFile],
          gatewayRuntimes: ["docker", "podman"],
        },
      );
      expect(
        Object.values(plan.catalogueMatrices)
          .flat()
          .map((row) => row.execution_id),
      ).toEqual(
        expect.arrayContaining([
          "hermes-inference-switch-native-nvidia-docker",
          "hermes-inference-switch-native-nvidia-podman",
          "inference-routing-default-docker",
          "inference-routing-default-podman",
        ]),
      );
    },
  );

  it("selects native-local enforcement coverage when IPv6 evidence changes (#13544)", () => {
    expect(
      catalogueTargetsForChangedFiles(["test/e2e/fixtures/native-local-ipv6-evidence.ts"]).map(
        (target) => target.id,
      ),
    ).toContain("inference-routing-openclaw-native");
    expect(
      catalogueTarget("inference-routing-openclaw-native").environmentOrInferenceEndpoint,
    ).toContain("Ubuntu");
    expect(
      catalogueTarget("inference-routing-openclaw-native").environmentOrInferenceEndpoint,
    ).toContain("skips WSL-only TC-INF-19");
  });

  it.each([
    "src/lib/inference/native-provider/contract.ts",
    "src/lib/inference/native-provider/custom-setup.ts",
    "src/lib/inference/native-provider/custom.ts",
    "src/lib/inference/native-provider/hosted.ts",
    "src/lib/onboard/setup-inference.ts",
    "src/lib/actions/inference-set/native.ts",
    "src/lib/actions/inference-set.ts",
    "test/e2e/live/openclaw-inference-switch-helpers.ts",
    "test/e2e/live/openclaw-inference-switch.test.ts",
  ])("selects native Anthropic switch coverage when %s changes (#13195)", (changedFile) => {
    const targetId = "openclaw-compatible-anthropic-inference-switch";
    expect(catalogueTargetsForChangedFiles([changedFile]).map((target) => target.id)).toContain(
      targetId,
    );
    const plan = buildE2eWorkflowPlan(
      {},
      { changedFiles: [changedFile], gatewayRuntimes: ["docker", "podman"] },
    );
    expect(
      plan.catalogueMatrices.standard
        .filter((row) => row.id === targetId)
        .map((row) => row.execution_id)
        .sort(),
    ).toEqual([
      "openclaw-compatible-anthropic-inference-switch-anthropic-docker",
      "openclaw-compatible-anthropic-inference-switch-anthropic-podman",
    ]);
  });

  it("omits native Anthropic switch coverage for unrelated changes (#13195)", () => {
    const changedFiles = ["src/lib/cli/public-display-defaults.ts"];
    const targetId = "openclaw-compatible-anthropic-inference-switch";
    expect(catalogueTargetsForChangedFiles(changedFiles).map((target) => target.id)).not.toContain(
      targetId,
    );
    const plan = buildE2eWorkflowPlan({}, { changedFiles, gatewayRuntimes: ["docker", "podman"] });
    expect(
      Object.values(plan.catalogueMatrices)
        .flat()
        .map((row) => row.id),
    ).not.toContain(targetId);
  });

  it.each([{ scenario: "OpenClaw" }, { scenario: "Hermes" }])(
    "keeps both agents on their reviewed provider-switch contracts [$scenario]",
    ({ scenario }) => {
      expect(() => validateE2eTargetCatalogue(E2E_TARGET_CATALOGUE)).not.toThrow();
      const openclaw = catalogueTarget("openclaw-inference-switch");
      expect(openclaw).toMatchObject({
        profile: "nvidia-api",
        testFile: "test/e2e/live/openclaw-inference-switch.test.ts",
        environment: {
          NEMOCLAW_AGENT: "openclaw",
          NEMOCLAW_E2E_SHARD: "native-nvidia",
          NEMOCLAW_SWITCH_PROVIDER: "nvidia-prod",
          NEMOCLAW_SWITCH_MODEL: "nvidia/nemotron-3.5-super-vl-120b-a12b",
          NEMOCLAW_SWITCH_INFERENCE_API: "openai-completions",
        },
      });
      expect(openclaw.environment).not.toHaveProperty("NEMOCLAW_SWITCH_MOCK_ANTHROPIC");

      const hermes = catalogueTarget("hermes-inference-switch");
      expect(hermes.cloudflared ?? false).toBe(false);
      expect(hermes).toMatchObject({
        profile: "nvidia-api",
        timeoutMinutes: 85,
        testFile: "test/e2e/live/hermes-inference-switch.test.ts",
        hostPreparation: "hermes-swap",
        runnerComparison: true,
        shard: "native-nvidia",
        environment: {
          NEMOCLAW_TEST_TIMEOUT: String(75 * 60_000),
          NEMOCLAW_AGENT: "hermes",
          NEMOCLAW_SWITCH_PROVIDER: "nvidia-prod",
          NEMOCLAW_SWITCH_MODEL: "nvidia/nemotron-3.5-super-vl-120b-a12b",
          NEMOCLAW_SWITCH_INFERENCE_API: "openai-completions",
        },
      });
      expect(hermes.environment).not.toHaveProperty("NEMOCLAW_SWITCH_MOCK_ANTHROPIC");
      const target = ({ OpenClaw: openclaw, Hermes: hermes } as const)[scenario]!;
      expect(target.environment).not.toHaveProperty("NEMOCLAW_E2E_USE_HOSTED_INFERENCE");
    },
  );

  it("assigns Discord rebuild evidence to the native NVIDIA switch target (#13633)", () => {
    const discord = catalogueTarget("hermes-discord");
    const rebuild = catalogueTarget("hermes-inference-switch");
    expect(discord.displayName).toBe(
      "Messaging: Hermes isolates Discord credentials and verifies transport",
    );
    expect(rebuild.displayName).toBe(
      "Inference: Hermes switches to NVIDIA and preserves Discord across rebuild",
    );
    expect(rebuild.testFile).toBe("test/e2e/live/hermes-inference-switch.test.ts");
  });

  it("selects the public Super VL model for both native NVIDIA switch targets", () => {
    const superVl = "nvidia/nemotron-3.5-super-vl-120b-a12b";
    expect([DEFAULT_CLOUD_MODEL, PUBLIC_NVIDIA_SWITCH_MODEL]).toEqual([superVl, superVl]);
    // runCatalogueTarget assigns these values over the job environment, so they
    // take precedence over the helper fallback and must match it.
    expect([
      catalogueTarget("openclaw-inference-switch").environment.NEMOCLAW_SWITCH_MODEL,
      catalogueTarget("hermes-inference-switch").environment.NEMOCLAW_SWITCH_MODEL,
    ]).toEqual([superVl, superVl]);
  });

  it("selects native Anthropic through the existing trusted selector (#13195)", () => {
    expect(catalogueTarget("openclaw-compatible-anthropic-inference-switch")).toMatchObject({
      targetId: "openclaw-inference-switch",
      profile: "standard",
      testFile: "test/e2e/live/openclaw-inference-switch.test.ts",
      shard: "anthropic",
      environment: {
        NEMOCLAW_SWITCH_NATIVE_CUSTOM: "1",
        NEMOCLAW_SWITCH_INFERENCE_API: "anthropic-messages",
      },
    });
  });

  it("keeps canonical compatible Anthropic switch targets for both agents", () => {
    expect(catalogueTarget("openclaw-compatible-anthropic-inference-switch")).toMatchObject({
      targetId: "openclaw-inference-switch",
      profile: "standard",
      testFile: "test/e2e/live/openclaw-inference-switch.test.ts",
      runnerKey: "",
      shard: "anthropic",
      environment: {
        NEMOCLAW_AGENT: "openclaw",
        NEMOCLAW_E2E_SHARD: "anthropic",
        NEMOCLAW_SWITCH_PROVIDER: "compatible-anthropic-endpoint",
        NEMOCLAW_SWITCH_MODEL: "mock-anthropic-model",
        NEMOCLAW_SWITCH_INFERENCE_API: "anthropic-messages",
        NEMOCLAW_SWITCH_MOCK_ANTHROPIC: "1",
      },
    });
    expect(catalogueTarget("hermes-compatible-anthropic-inference-switch")).toMatchObject({
      targetId: "hermes-inference-switch",
      profile: "standard",
      testFile: "test/e2e/live/hermes-inference-switch.test.ts",
      runnerKey: "hermes-inference-switch",
      hostPreparation: "hermes-swap",
      runnerComparison: true,
      shard: "anthropic",
      environment: {
        NEMOCLAW_AGENT: "hermes",
        NEMOCLAW_SWITCH_PROVIDER: "compatible-anthropic-endpoint",
        NEMOCLAW_SWITCH_MODEL: "mock-anthropic-model",
        NEMOCLAW_SWITCH_INFERENCE_API: "anthropic-messages",
        NEMOCLAW_SWITCH_MOCK_ANTHROPIC: "1",
      },
    });
  });
});
