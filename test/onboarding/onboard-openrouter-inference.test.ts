// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { candidateQualificationEnvironment } from "../../src/lib/agent/candidate-test-fixture.js";
import type { SetupInference, SetupInferenceDeps } from "../../src/lib/onboard/setup-inference.js";
import {
  createOnboardProcessWorkspace,
  minimalSpawnEnv,
} from "../helpers/onboard-child-process-harness.js";
import { execTimeout, testTimeout } from "../helpers/timeouts.js";
import {
  createDirectSetupInferenceHarnessFactory,
  withProcessEnv,
  runProductionSetupInferenceCredentialBoundary,
} from "../support/setup-inference-test-harness.js";

const onboard = require("../../src/lib/onboard") as {
  createSetupInference: (overrides?: Partial<SetupInferenceDeps>) => SetupInference;
};
const openrouterRuntimeOnboard =
  require("../../src/lib/onboard/openrouter-runtime") as typeof import("../../src/lib/onboard/openrouter-runtime.js");

const createDirectSetupInferenceHarness = createDirectSetupInferenceHarnessFactory(
  onboard.createSetupInference,
);

describe("OpenRouter non-interactive model selection", () => {
  it.each([
    {
      scenario: "Deep Agents' declared default when the model is omitted",
      agent: "langchain-deepagents-code",
      env: {},
      expectedModel: "nvidia/nemotron-3-ultra-550b-a55b",
    },
    {
      scenario: "OpenClaw's shared default when the model is omitted",
      agent: "openclaw",
      env: {},
      expectedModel: "nvidia/nemotron-3.5-super-vl",
    },
    {
      scenario: "Hermes' shared default when the model is omitted",
      agent: "hermes",
      env: {},
      expectedModel: "nvidia/nemotron-3.5-super-vl",
    },
    {
      scenario: "Pi's declared default when the model is omitted",
      agent: "pi",
      env: {},
      expectedModel: "nvidia/nemotron-3-super-120b-a12b",
    },
    {
      scenario: "NemoCUA's declared default when the model is omitted",
      agent: "nemocua",
      env: { NEMOCLAW_CUA_ENABLED: "1" },
      expectedModel: "nvidia/nemotron-3-super-120b-a12b",
    },
    {
      scenario: "an explicit Deep Agents model",
      agent: "langchain-deepagents-code",
      env: { NEMOCLAW_MODEL: "example/explicit-model" },
      expectedModel: "example/explicit-model",
    },
    {
      scenario: "a legacy explicit Deep Agents model",
      agent: "langchain-deepagents-code",
      env: { NEMOCLAW_PROVIDER_MODEL: "example/legacy-model" },
      expectedModel: "example/legacy-model",
    },
    {
      scenario: "the preferred model override ahead of its legacy fallback",
      agent: "langchain-deepagents-code",
      env: {
        NEMOCLAW_MODEL: "example/explicit-model",
        NEMOCLAW_PROVIDER_MODEL: "example/legacy-model",
      },
      expectedModel: "example/explicit-model",
    },
    {
      scenario: "a same-gateway model constraint ahead of the Deep Agents default",
      agent: "langchain-deepagents-code",
      env: { TEST_CONSTRAINED_MODEL: "example/locked-model" },
      expectedModel: "example/locked-model",
    },
    {
      scenario: "a recovered model ahead of the Deep Agents default",
      agent: "langchain-deepagents-code",
      env: { NEMOCLAW_PROVIDER: "", TEST_RECOVERED_MODEL: "example/recovered-model" },
      expectedModel: "example/recovered-model",
    },
    {
      scenario: "rejection of an explicit unavailable model without substituting the default",
      agent: "langchain-deepagents-code",
      env: { NEMOCLAW_MODEL: "nvidia/nemotron-3.5-super-vl", TEST_REJECT_MODEL: "1" },
      expectedModel: "nvidia/nemotron-3.5-super-vl",
    },
  ])("preserves $scenario", { timeout: testTimeout(30_000) }, ({ agent, env, expectedModel }) => {
    const workspace = createOnboardProcessWorkspace("onboard-openrouter-default-");
    onTestFinished(workspace.remove);
    const qualification = agent === "pi" ? candidateQualificationEnvironment() : null;
    onTestFinished(() => qualification?.cleanup());
    const script = `
        const assert = require("node:assert/strict");
        const path = require("node:path");
        const load = (name) => require(path.join(process.cwd(), "src/lib", name));
        if (${JSON.stringify(qualification?.receiptDigest ?? null)}) {
          load("agent/candidate-authority.ts").acceptedCandidateReceiptDigests = () =>
            [${JSON.stringify(qualification?.receiptDigest ?? null)}];
        }
        const unexpected = () => { throw new Error("Unexpected external command"); };
        Object.assign(load("runner.ts"), { run: unexpected, runCapture: unexpected, runCaptureAsync: unexpected });
        load("onboard/provider-host-state.ts").detectInferenceProviderHostState = () => ({
          hasOllama: false, ollamaRunning: false, ollamaHost: null, isWindowsHostOllama: false,
          isWsl: false, hasWindowsOllama: false, windowsHostOllamaReachable: false,
          windowsHostOllamaDockerRequirement: { supported: false },
          vllmRunning: false, vllmEntries: [], ollamaInstallMenu: {}, gpuNimCapable: false,
        });
        const probedModels = [];
        const rejectModel = process.env.TEST_REJECT_MODEL === "1";
        let teardownCalls = 0;
        load("onboard/gateway-destroy.ts").teardownOrphanManagedGatewayOnAbort = async () => {
          teardownCalls++;
          return true;
        };
        load("inference/onboard-probes.ts").probeOpenAiLikeEndpointOptimized = async (url, model) => {
          assert.equal(url, "https://openrouter.ai/api/v1");
          probedModels.push(model);
          if (rejectModel) return { ok: false, failures: [{ name: "Chat Completions", httpStatus: 404 }] };
          return { ok: true, api: "openai-completions" };
        };
        const { setupNim } = load("onboard.ts");
        const agent = load("agent/defs.ts").loadAgent(${JSON.stringify(agent)});
        const constraint = process.env.TEST_CONSTRAINED_MODEL;
        const guard = constraint ? () => ({ requiredModel: constraint, requiredEndpointUrl: null,
          requiredInferenceApi: null }) : undefined;
        const recoveredModel = process.env.TEST_RECOVERED_MODEL;
        const handoff = recoveredModel ? load("onboard/rebuild-route-handoff.ts").createRebuildRouteHandoff(
          "default-model-test", { provider: "openrouter-api", model: recoveredModel,
            endpointUrl: "https://openrouter.ai/api/v1", preferredInferenceApi: "openai-completions", source: "registry" }) : null;
        setupNim(null, "default-model-test", agent, !!recoveredModel, handoff, "nemoclaw", guard).then((result) => {
          assert.equal(rejectModel, false, "an unavailable model unexpectedly passed validation");
          assert.equal(result.model, ${JSON.stringify(expectedModel)});
          assert.equal(result.provider, "openrouter-api");
          assert.equal(teardownCalls, 0);
        }, (error) => {
          assert.equal(rejectModel, true);
          assert.ok(error instanceof load("onboard/session-bootstrap.ts").OnboardDeferredExitError);
          assert.equal(process.exitCode, 1);
          assert.equal(teardownCalls, 1);
        }).then(() => {
          assert.deepEqual(probedModels, [${JSON.stringify(expectedModel)}]);
          console.log("provider model outcome verified");
        });
      `;
    const result = workspace.runNodeSource(script, {
      timeout: execTimeout(20_000),
      env: minimalSpawnEnv(workspace.homeDir, {
        NODE_OPTIONS: process.env.NODE_OPTIONS,
        NEMOCLAW_NON_INTERACTIVE: "1",
        NEMOCLAW_PROVIDER: "openrouter",
        OPENROUTER_API_KEY: "sk-or-TEST-NOT-A-REAL-VALUE",
        ...qualification?.env,
        ...env,
      }),
    });
    expect(result.status, result.output).toBe("TEST_REJECT_MODEL" in env ? 1 : 0);
    expect(result.output).toContain("provider model outcome verified");
  });
});

describe("OpenRouter onboarding inference setup", () => {
  it("creates native OpenRouter access without starting the host header adapter (#12589)", () => {
    const { commands, credentialEvidence } = runProductionSetupInferenceCredentialBoundary({
      credentialEnv: "OPENROUTER_API_KEY",
      credentialValue: "sk-or-TEST-NOT-A-REAL-VALUE",
      endpointUrl: "https://openrouter.ai/api/v1",
      model: "moonshotai/kimi-k2.6",
      provider: "openrouter-api",
    });
    assert.match(
      credentialEvidence.providerCommand.argv.join(" "),
      /--type nemoclaw-openrouter-inference-v1/,
    );
    assert.deepEqual(credentialEvidence.secretBearingCommands, ["provider create"]);
    assert.deepEqual(credentialEvidence.argvContainingSecret, []);
    assert.ok(commands.every(({ argv }) => !(argv[0] === "inference" && argv[1] === "set")));
    assert.ok(commands.every(({ argv }) => !argv.join(" ").includes("11437")));
  });

  it("waits for host smoke verification before reporting OpenRouter success", async () => {
    let finishSmoke: (() => void) | undefined;
    const smokePending = new Promise<void>((resolve) => {
      finishSmoke = resolve;
    });
    const log = vi.fn();

    const setup = openrouterRuntimeOnboard.setupOpenRouterRuntimeInference({
      sandboxName: null,
      provider: "openrouter-api",
      model: "test-model",
      credentialEnv: "OPENROUTER_API_KEY",
      credentialValue: "sk-or-test",
      isNonInteractive: () => true,
      gatewayName: "nemoclaw",
      inferenceRouteMutator: {
        setInferenceRoute: vi.fn(async () => ({ ok: true as const })),
      },
      upsertProvider: async () => ({ ok: true }),
      verifyInferenceRoute: vi.fn(),
      verifyOnboardInferenceSmoke: vi.fn(() => smokePending),
      ensureAdapter: vi.fn(async () => ({
        baseUrl: "http://host.openshell.internal:11437/v1",
        localBaseUrl: "http://127.0.0.1:11437/v1",
        credentialEnv: "OPENROUTER_API_KEY",
        logPath: "/tmp/openrouter-runtime-adapter.log",
      })),
      exitProcess: ((code: number) => {
        throw new Error(`unexpected exit ${code}`);
      }) as never,
      error: vi.fn(),
      log,
    });

    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Inference route set"));
    finishSmoke?.();
    await setup;
    expect(log).toHaveBeenCalledWith("  ✓ Inference route set: openrouter-api / test-model");
  });

  it("stops without retry or success publication after an ambiguous OpenRouter route update", async () => {
    const setInferenceRoute = vi.fn(async () => ({
      ok: false as const,
      ambiguous: true,
      error: {
        kind: "command" as const,
        reason: "indeterminate" as const,
        exitCode: null,
        message: "route result unknown",
      },
    }));
    const verifyInferenceRoute = vi.fn();
    const verifyOnboardInferenceSmoke = vi.fn();
    const updateSandbox = vi.fn();
    const error = vi.fn();
    const log = vi.fn();

    await expect(
      openrouterRuntimeOnboard.setupOpenRouterRuntimeInference({
        sandboxName: "alpha",
        provider: "openrouter-api",
        model: "test-model",
        credentialEnv: "OPENROUTER_API_KEY",
        credentialValue: "sk-or-test",
        isNonInteractive: () => true,
        gatewayName: "nemoclaw",
        inferenceRouteMutator: { setInferenceRoute },
        upsertProvider: async () => ({ ok: true }),
        verifyInferenceRoute,
        verifyOnboardInferenceSmoke,
        ensureAdapter: vi.fn(async () => ({
          baseUrl: "http://host.openshell.internal:11437/v1",
          localBaseUrl: "http://127.0.0.1:11437/v1",
          credentialEnv: "OPENROUTER_API_KEY",
          logPath: "/tmp/openrouter-runtime-adapter.log",
        })),
        updateSandbox,
        exitProcess: ((code: number) => {
          throw new Error(`EXIT_CALLED:${code}`);
        }) as never,
        error,
        log,
      }),
    ).rejects.toThrow("EXIT_CALLED:1");

    expect(setInferenceRoute).toHaveBeenCalledOnce();
    expect(verifyInferenceRoute).not.toHaveBeenCalled();
    expect(verifyOnboardInferenceSmoke).not.toHaveBeenCalled();
    expect(updateSandbox).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      "  The route update result is unknown. Inspect gateway 'nemoclaw' before retrying onboarding.",
    );
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Inference route set"));
  });

  it("reuses owned native OpenRouter credentials without starting a host adapter (#12589)", async () => {
    await withProcessEnv({ OPENROUTER_API_KEY: undefined }, async () => {
      const receipt = {
        schemaVersion: 1,
        profileId: "nemoclaw-openrouter-inference-v1",
        providerName: "nemoclaw-openrouter-api-v1",
        providerId: "owned-openrouter",
      } as const;
      const mutateProvider = vi.fn(async () => {
        throw new Error("Credential reuse must not rewrite the provider");
      });
      const setupOpenRouterRuntimeInference = vi.fn();
      const providerAdapter = {
        importProviderProfile: vi.fn(async () => ({ ok: true as const })),
        ensureProviderPolicyComposition: vi.fn(async () => ({
          ok: true as const,
          value: undefined,
        })),
        getProvider: vi.fn(async () => ({
          ok: true as const,
          value: {
            name: receipt.providerName,
            type: receipt.profileId,
            credentialKeys: ["OPENROUTER_API_KEY"],
            configKeys: [],
            revision: { id: receipt.providerId, resourceVersion: 1 },
          },
        })),
        createProvider: mutateProvider,
        updateProvider: mutateProvider,
      } as unknown as NonNullable<SetupInferenceDeps["providerAdapter"]>;
      const harness = createDirectSetupInferenceHarness({
        overrides: {
          isNonInteractive: () => true,
          providerAdapter,
          getNativeHostedProviderAuthority: () => receipt,
          setNativeHostedProviderAuthority: vi.fn(),
          openrouterRuntimeOnboard: { setupOpenRouterRuntimeInference },
        },
      });
      await harness.setupInference(
        "test-box",
        "moonshotai/kimi-k2.6",
        "openrouter-api",
        "https://openrouter.ai/api/v1",
        "OPENROUTER_API_KEY",
        null,
        [],
        { reuseGatewayCredentialWithoutLocalKey: true, skipHostInferenceSmoke: true },
      );
      expect(mutateProvider).not.toHaveBeenCalled();
      expect(setupOpenRouterRuntimeInference).not.toHaveBeenCalled();
      expect(providerAdapter.getProvider).toHaveBeenCalledWith({
        target: { kind: "named", gatewayName: "nemoclaw" },
        providerName: receipt.providerName,
      });
      expect(harness.commands).toEqual([]);
      expect(harness.updateSandbox).toHaveBeenCalledWith(
        "test-box",
        expect.objectContaining({
          nativeHostedProviderAttachment: receipt,
          endpointUrl: "https://openrouter.ai/api/v1",
        }),
      );
      expect(harness.errors).toEqual([]);
    });
  });
});
