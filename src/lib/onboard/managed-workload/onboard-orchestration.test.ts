// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { createHermesStateVolumeDockerHarness } from "../__test-helpers__/hermes-state-volume";
import type { PreparedSandboxBuildContext } from "../build-context-stage";
import {
  managedStartupStateRoots,
  managedStartupWorkspaceRoot,
} from "../managed-startup/state-roots";

describe("managed workspace-root declarations", () => {
  it("preserves the DCode sticky root-owned login-profile boundary generically", () => {
    expect(
      managedStartupWorkspaceRoot({
        agent: "langchain-deepagents-code",
        agentIdentity: { uid: 999, gid: 999 },
      }),
    ).toEqual({ uid: 0, gid: 999, mode: 0o1775 });
    expect(
      managedStartupWorkspaceRoot({
        agent: "openclaw",
        agentIdentity: { uid: 998, gid: 998 },
      }),
    ).toEqual({ uid: 998, gid: 998, mode: 0o755 });
  });
});

const preparationState = vi.hoisted(() => ({
  prepared: undefined as unknown,
  useUnavailableCatalog: false,
}));
const prepareSandboxWorkloadSource = vi.hoisted(() => vi.fn());
const INSTALLED_REVISION = vi.hoisted(() => "d".repeat(40));
const prebuildResult = vi.hoisted(() => ({
  value: null as null | {
    createArgs: string[];
    sourceReference: string;
    imageRef: string;
    imageId: string;
  },
}));
const prebuildInput = vi.hoisted(() => vi.fn());
const releaseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-release-root-"));
fs.writeFileSync(path.join(releaseRoot, ".version"), "0.0.0\n");

vi.mock("../workload/preparation", async (importOriginal) => {
  const original = await importOriginal<typeof import("../workload/preparation")>();
  const { ManagedImageCatalogUnavailableError } = await import("../managed-image/catalog");
  prepareSandboxWorkloadSource.mockImplementation((input) =>
    preparationState.useUnavailableCatalog
      ? original.prepareSandboxWorkloadSource(input, {
          resolveCatalog: async () => {
            throw new ManagedImageCatalogUnavailableError("registry offline");
          },
        })
      : Promise.resolve(preparationState.prepared),
  );
  return { ...original, prepareSandboxWorkloadSource };
});

vi.mock("../../core/version", () => ({
  getBuildIdentity: () => ({ nemoclawVersion: "0.0.0", sourceRevision: INSTALLED_REVISION }),
  getVersion: () => "v0.0.0",
}));

vi.mock("../sandbox-prebuild", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sandbox-prebuild")>();
  return {
    ...actual,
    prebuildSandboxImageIfEligible: (
      input: Parameters<typeof actual.prebuildSandboxImageIfEligible>[0],
    ) => {
      prebuildInput(input);
      return prebuildResult.value
        ? Promise.resolve(prebuildResult.value)
        : actual.prebuildSandboxImageIfEligible(input);
    },
  };
});

import { mapManagedStartupProfileToAgentEnvironment } from "../managed-startup/agent-environment";
import { buildManagedStartupOnboardProfile } from "../managed-startup/onboard-profile";
import {
  createManagedStateVolumeOnboardLifecycle,
  createManagedWorkloadOnboardRuntime,
  externalImageWorkloadMatches,
  prepareHermesPortableOnboardSandboxLaunch,
  prepareHermesPortableSandboxWorkloadForLifecycle,
  prepareOnboardSandboxWorkloadLaunch,
  prepareSandboxWorkloadForPortableLifecycle,
  resolveOnboardSandboxWorkloadReceipt,
  shouldActivateStockManagedRuntime,
  shouldUseManagedOpenclawStartup,
} from "./onboard-orchestration";

afterEach(() => {
  vi.unstubAllEnvs();
  prebuildResult.value = null;
});

function createFreshOnboardingRuntime(
  environment: Readonly<Record<string, string>>,
  options: {
    readonly stockManagedRuntime?: boolean;
    readonly tempManagedRuntime?: boolean;
    readonly tempManagedRuntimeCatalog?: string | null;
    readonly unavailableCatalog?: boolean;
  } = {},
) {
  const prepared = {
    source: {
      kind: "legacy-dockerfile",
      dockerfilePath: "agents/openclaw/Dockerfile",
      reason: "contract-unavailable",
    },
    release: "v0.0.0",
    fallbackDiagnostic: null,
  };
  preparationState.prepared = prepared;
  preparationState.useUnavailableCatalog = options.unavailableCatalog ?? false;
  prepareSandboxWorkloadSource.mockClear();

  const runtime = createManagedWorkloadOnboardRuntime(
    {
      computePlan: { driverName: "docker" },
      managedWorkloadRebuild: null,
      tempManagedRuntime: options.tempManagedRuntime ?? false,
      stockManagedRuntime: options.stockManagedRuntime ?? false,
      tempManagedRuntimeCatalog: options.tempManagedRuntimeCatalog ?? null,
      agentName: "openclaw",
      legacyDockerfilePath: "agents/openclaw/Dockerfile",
      customDockerfilePath: null,
      rootDir: releaseRoot,
      model: "model",
      provider: "provider",
      preferredInferenceApi: null,
      endpointUrl: null,
      startupProfile: { environment },
      note: vi.fn(),
      fallbackBuildEstimate: () => null,
    } as unknown as Parameters<typeof createManagedWorkloadOnboardRuntime>[0],
    {
      resolveAgentInferenceApi: vi.fn(),
      getSandboxInferenceConfig: vi.fn(),
    },
  );

  return { prepared, runtime };
}

async function expectUnsupportedHermesPortableSources(
  runtime: Parameters<typeof prepareHermesPortableSandboxWorkloadForLifecycle>[0],
  prepared: {
    source: {
      kind: "legacy-dockerfile";
      dockerfilePath: string;
      reason: "runtime-unsupported";
    };
    release: string;
    fallbackDiagnostic: null;
  },
  expectedDockerfilePath: string,
): Promise<void> {
  await Promise.all(
    [
      { ...prepared.source, reason: "custom-dockerfile" as const },
      { ...prepared.source, dockerfilePath: "/workspace/replacement/Dockerfile" },
    ].map((source) =>
      expect(
        prepareHermesPortableSandboxWorkloadForLifecycle(
          { ...runtime, ensurePreparedWorkload: vi.fn(async () => ({ ...prepared, source })) },
          expectedDockerfilePath,
        ),
      ).rejects.toThrow("requires the shipped Hermes Dockerfile source"),
    ),
  );
}

describe("managed workload onboard orchestration", () => {
  it.each([
    [true, "identity-bound", true],
    [true, "legacy-unbound", false],
    [false, "identity-bound", false],
  ] as const)(
    "selects managed OpenClaw finalization default=%s protocol=%s",
    (defaultOpenclawSelected, managedStartupProtocol, expected) => {
      expect(
        shouldUseManagedOpenclawStartup(defaultOpenclawSelected, {
          managedStartupProtocol,
          workload: {
            schemaVersion: 1,
            kind: "managed-image",
          } as never,
        }),
      ).toBe(expected);
    },
  );

  afterAll(() => {
    fs.rmSync(releaseRoot, { force: true, recursive: true });
  });

  it("activates stock managed images only for shipped agents outside Portable", () => {
    expect(
      shouldActivateStockManagedRuntime({
        portableLifecycle: false,
        hermesPortableLifecycle: false,
        agentName: "openclaw",
      }),
    ).toBe(true);
    expect(
      shouldActivateStockManagedRuntime({
        portableLifecycle: false,
        hermesPortableLifecycle: false,
        agentName: "hermes",
      }),
    ).toBe(true);
    expect(
      shouldActivateStockManagedRuntime({
        portableLifecycle: false,
        hermesPortableLifecycle: false,
        agentName: "langchain-deepagents-code",
      }),
    ).toBe(true);
    expect(
      shouldActivateStockManagedRuntime({
        portableLifecycle: true,
        hermesPortableLifecycle: false,
        agentName: "openclaw",
      }),
    ).toBe(false);
    expect(
      shouldActivateStockManagedRuntime({
        portableLifecycle: false,
        hermesPortableLifecycle: false,
        agentName: "nemocua",
      }),
    ).toBe(false);
    expect(
      shouldActivateStockManagedRuntime({
        portableLifecycle: false,
        hermesPortableLifecycle: false,
        agentName: "pi",
      }),
    ).toBe(false);
  });

  it("does not activate stock managed images for Hermes Portable (#9634)", () => {
    expect(
      shouldActivateStockManagedRuntime({
        portableLifecycle: false,
        hermesPortableLifecycle: true,
        agentName: "hermes",
      }),
    ).toBe(false);
  });

  it("keeps the Hermes browser URL separate from its loopback managed forward", () => {
    const runtime = createManagedWorkloadOnboardRuntime(
      {
        computePlan: { driverName: "docker" },
        managedWorkloadRebuild: null,
        tempManagedRuntime: false,
        stockManagedRuntime: true,
        tempManagedRuntimeCatalog: null,
        agentName: "hermes",
        legacyDockerfilePath: "agents/hermes/Dockerfile",
        customDockerfilePath: null,
        rootDir: releaseRoot,
        model: "moonshotai/kimi-k2.6",
        provider: "nvidia",
        preferredInferenceApi: null,
        endpointUrl: null,
        startupProfile: {
          chatUiUrl: "https://hermes.example.test:19189",
          effectiveDashboardPort: 19_189,
          manageDashboard: true,
          dashboardBindAddress: undefined,
          wslExposure: false,
          hermesDashboardState: {
            config: {
              enabled: true,
              port: 19_189,
              internalPort: 29_189,
              tuiEnabled: false,
            },
            enabled: true,
          },
          webSearch: null,
          toolDisclosure: "progressive",
          hermesToolGateways: [],
          messagingPlan: null,
          dcodeAutoApprovalMode: "disabled",
          observabilityEnabled: false,
          environment: {},
        },
        note: vi.fn(),
        fallbackBuildEstimate: () => null,
      } as unknown as Parameters<typeof createManagedWorkloadOnboardRuntime>[0],
      {
        resolveAgentInferenceApi: vi.fn(() => "openai-completions"),
        getSandboxInferenceConfig: vi.fn(() => ({
          providerKey: "inference",
          inferenceBaseUrl: "https://inference.local/v1",
          inferenceApi: "openai-completions",
          primaryModelRef: "inference/moonshotai/kimi-k2.6",
          inferenceCompat: {},
        })),
      },
    );

    const built = runtime.ensurePreparedProfile({
      source: { kind: "managed-image" },
    } as never);

    expect(built?.profile.dashboard).toEqual({
      agent: "hermes",
      mode: "loopback-forwarded",
      url: "http://127.0.0.1:19189",
      browserUrl: "https://hermes.example.test:19189",
      publicPort: 19_189,
      internalPort: 29_189,
      tuiEnabled: false,
    });
    expect(
      mapManagedStartupProfileToAgentEnvironment(built!.profile).runtimeEnvironment.CHAT_UI_URL,
    ).toBe("https://hermes.example.test:19189");
  });

  it("uses the Dockerfile when the stock managed-image catalog is unavailable", async () => {
    const { runtime } = createFreshOnboardingRuntime(
      {},
      { stockManagedRuntime: true, unavailableCatalog: true },
    );

    await expect(runtime.ensurePreparedWorkload()).resolves.toMatchObject({
      source: { kind: "legacy-dockerfile" },
    });
  });

  it("transfers the onboarding environment to override rejection before catalog fallback (#11138)", async () => {
    const environment = { NEMOCLAW_SANDBOX_BASE_IMAGE_REF: "credential-bearing-value" };
    const { runtime } = createFreshOnboardingRuntime(environment, {
      stockManagedRuntime: true,
      unavailableCatalog: true,
    });

    await expect(runtime.ensurePreparedWorkload()).rejects.toThrow(
      "'NEMOCLAW_SANDBOX_BASE_IMAGE_REF' is set",
    );
    expect(prepareSandboxWorkloadSource).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ environment }),
    );
  });

  it("rejects an unavailable catalog for explicit temporary managed-image onboarding", async () => {
    const { runtime } = createFreshOnboardingRuntime(
      {},
      { stockManagedRuntime: true, tempManagedRuntime: true, unavailableCatalog: true },
    );

    await expect(runtime.ensurePreparedWorkload()).rejects.toThrow("registry offline");
  });

  it("treats an explicit temporary catalog as strict managed-image selection", async () => {
    const { prepared, runtime } = createFreshOnboardingRuntime(
      {},
      { tempManagedRuntimeCatalog: "/tmp/pi-candidate-catalog.json" },
    );

    await expect(runtime.ensurePreparedWorkload()).resolves.toBe(prepared);
    expect(prepareSandboxWorkloadSource).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        catalogPath: "/tmp/pi-candidate-catalog.json",
        runtime: expect.objectContaining({
          driverName: "docker",
          managedImages: expect.objectContaining({
            exactDigestReferences: true,
          }),
        }),
      }),
    );
  });

  it("selects only the shipped Hermes Dockerfile fallback without profile or prebuild work", async () => {
    const expectedDockerfilePath = "/workspace/agents/hermes/Dockerfile";
    const ensurePreparedProfile = vi.fn(() => null);
    const prepared = {
      source: {
        kind: "legacy-dockerfile" as const,
        dockerfilePath: expectedDockerfilePath,
        reason: "runtime-unsupported" as const,
      },
      release: "v0.0.0",
      fallbackDiagnostic: null,
    };
    const runtime = {
      runtimeProvider: null,
      ensurePreparedWorkload: vi.fn(async () => prepared),
      ensurePreparedProfile,
    };

    await expect(
      prepareHermesPortableSandboxWorkloadForLifecycle(runtime, expectedDockerfilePath),
    ).resolves.toBe(prepared);
    expect(ensurePreparedProfile).not.toHaveBeenCalled();

    await expectUnsupportedHermesPortableSources(runtime, prepared, expectedDockerfilePath);
  });

  it("allows an external image for ordinary Docker onboarding (#11932)", async () => {
    const workload = {
      source: {
        kind: "external-image",
        reference: `registry.example.test/openclaw@sha256:${"a".repeat(64)}`,
      },
      release: null,
      fallbackDiagnostic: null,
    } as never;
    const ensurePreparedProfile = vi.fn(() => null);
    const runtime = {
      runtimeProvider: null,
      ensurePreparedWorkload: vi.fn(async () => workload),
      ensurePreparedProfile,
    } as never;

    await expect(prepareSandboxWorkloadForPortableLifecycle(runtime, false)).resolves.toBe(
      workload,
    );
    expect(ensurePreparedProfile).toHaveBeenCalledExactlyOnceWith(workload);
  });

  it("rejects a legacy workload after Switchyard routing selects the managed image (#13862)", async () => {
    const workload = {
      source: {
        kind: "legacy-dockerfile",
        dockerfilePath: "/workspace/agents/hermes/Dockerfile",
        reason: "runtime-unsupported",
      },
      release: "v0.0.0",
      fallbackDiagnostic: null,
    } as never;
    const ensurePreparedProfile = vi.fn();
    const runtime = {
      runtimeProvider: null,
      ensurePreparedWorkload: vi.fn(async () => workload),
      ensurePreparedProfile,
    } as never;

    await expect(prepareSandboxWorkloadForPortableLifecycle(runtime, false, true)).rejects.toThrow(
      "Hermes Switchyard routing requires the managed Hermes image.",
    );
    expect(ensurePreparedProfile).not.toHaveBeenCalled();
  });

  it("rejects an external image for Portable onboarding (#11932)", async () => {
    const workload = {
      source: {
        kind: "external-image",
        reference: `registry.example.test/openclaw@sha256:${"a".repeat(64)}`,
      },
      release: null,
      fallbackDiagnostic: null,
    } as never;
    const ensurePreparedProfile = vi.fn();
    const runtime = {
      runtimeProvider: null,
      ensurePreparedWorkload: vi.fn(async () => workload),
      ensurePreparedProfile,
    } as never;

    await expect(prepareSandboxWorkloadForPortableLifecycle(runtime, true)).rejects.toThrow(
      "Portable OpenClaw onboarding cannot use a user-supplied Docker image because that path requires Docker lifecycle operations.",
    );
    expect(ensurePreparedProfile).not.toHaveBeenCalled();
  });

  it("keeps a portable image contract inert before lifecycle activation (#11079)", async () => {
    const workload = {
      source: { kind: "portable-image" },
      release: null,
      fallbackDiagnostic: null,
    } as never;
    const ensurePreparedProfile = vi.fn();
    const runtime = {
      runtimeProvider: null,
      ensurePreparedWorkload: vi.fn(async () => workload),
      ensurePreparedProfile,
    } as never;

    await expect(
      prepareHermesPortableSandboxWorkloadForLifecycle(
        runtime,
        "/workspace/agents/hermes/Dockerfile",
      ),
    ).rejects.toThrow("Portable image workload activation is not enabled");
    await expect(prepareSandboxWorkloadForPortableLifecycle(runtime, false)).rejects.toThrow(
      "Portable image workload activation is not enabled",
    );
    await expect(prepareOnboardSandboxWorkloadLaunch({ workload } as never)).rejects.toThrow(
      "Portable image workload activation is not enabled",
    );
    expect(() =>
      resolveOnboardSandboxWorkloadReceipt({
        workload,
        registryImageRef: "qualified@example.invalid",
      } as never),
    ).toThrow("Portable image workload activation is not enabled");
    expect(ensurePreparedProfile).not.toHaveBeenCalled();
  });

  it.each(["openclaw", "hermes"] as const)(
    "refuses legacy %s state before returning the recreation lifecycle",
    (agent) => {
      const roots = managedStartupStateRoots({
        agent,
        sandboxName: "alpha",
        agentIdentity: { uid: 1000, gid: 1000 },
      });
      const root = roots[0]!;
      const docker = createHermesStateVolumeDockerHarness({
        name: root.resourceIdentity,
        labels: { ...root.ownershipLabels },
      });
      const before = JSON.stringify(docker.volume);
      expect(() =>
        createManagedStateVolumeOnboardLifecycle(
          {
            roots,
            workspace: "default",
            runtimeProvider: {
              workload: { managedStateMountDriverId: "docker" },
              containerEngine: { supported: true },
            } as never,
          },
          { runContainerEngine: docker.runDocker as never },
        ),
      ).toThrow("lacks OpenShell attachment approval");
      expect(JSON.stringify(docker.volume)).toBe(before);
      expect(docker.calls.every((args) => args[0] === "inspect")).toBe(true);
    },
  );

  it("preserves prepared named state when exit cleanup runs before registration", () => {
    const docker = createHermesStateVolumeDockerHarness();
    let exitCleanup: (() => void) | null = null;

    const lifecycle = createManagedStateVolumeOnboardLifecycle(
      {
        roots: managedStartupStateRoots({
          agent: "hermes",
          sandboxName: "alpha",
          agentIdentity: { uid: 1000, gid: 1000 },
        }),
        runtimeProvider: {
          identity: { id: "docker" },
          workload: { managedStateMountDriverId: "docker" },
          containerEngine: {
            supported: true,
            identities: [
              { operation: "sandbox-lifecycle", engineId: "docker", displayName: "Docker" },
            ],
          },
        } as never,
        workspace: "default",
      },
      {
        runContainerEngine: docker.runDocker as never,
        registerExitCleanup: (cleanup) => {
          exitCleanup = cleanup;
          return vi.fn();
        },
      },
    );

    lifecycle.materializeSandboxCreatePlan({} as never, (input) => {
      expect(input.managedStateMounts).toEqual([
        expect.objectContaining({ target: "/sandbox/.hermes" }),
      ]);
      expect(input.managedStateMountDriverId).toBe("docker");
      return {} as never;
    });
    exitCleanup!();

    expect(docker.volume?.name).toBe("nemoclaw-hermes-state-v1-alpha");
    expect(docker.calls.some((args) => args[0] === "rm")).toBe(false);
  });

  it("keeps deferred Hermes Portable launch on a semantic create request", () => {
    vi.stubEnv("NEMOCLAW_EXPERIMENTAL_PROFILE", "portable");
    const preparedLaunch = prepareHermesPortableOnboardSandboxLaunch({
      intent: {
        sandboxName: "portable-hermes",
        inferenceProvider: null,
        activeMessagingChannels: [],
        messagingProviderRequests: [],
        reusableMessagingProviders: [],
        extraProviders: [],
        staleExtraProviders: [],
        hermesToolGateways: [],
        policy: {
          basePolicyPath: "nemoclaw-blueprint/policies/openclaw-sandbox.yaml",
          activeMessagingChannels: [],
          options: {
            directGpu: false,
            additionalPresets: [],
            agentName: "hermes",
            policyTier: null,
          },
        },
        gpuCreateArgs: [],
        resourceCreateArgs: [],
        gpuRoutePlan: "none",
        sandboxGpuLogMessage: null,
        disabledChannelNames: [],
        extraPlaceholderKeys: [],
      },
      fromRef: "ghcr.io/nvidia/nemoclaw/hermes:test",
      launchInput: {
        agent: null,
        chatUiUrl: "",
        sandboxName: "portable-hermes",
        extraPlaceholderKeys: [],
        getDashboardForwardPort: () => "0",
        hermesDashboardState: { enabled: false, config: null },
        manageDashboard: false,
        openshellShellCommand: (args) => args.join(" "),
        openshellArgv: (args) => ["openshell", ...args],
      },
      gpuConfig: {
        mode: "0",
        hostGpuDetected: false,
        hostGpuPlatform: null,
        sandboxGpuEnabled: false,
        sandboxGpuDevice: null,
        errors: [],
      },
    });

    expect(preparedLaunch.createRequestPlan).toMatchObject({
      sandboxName: "portable-hermes",
      source: { reference: "ghcr.io/nvidia/nemoclaw/hermes:test" },
    });
    expect(preparedLaunch.launch).toMatchObject({
      prebuild: {
        sourceReference: "ghcr.io/nvidia/nemoclaw/hermes:test",
        imageRef: null,
        imageId: null,
      },
    });
  });

  it.each([
    ["openclaw", undefined, false, false, "http://127.0.0.1:18789", false],
    ["openclaw", "0.0.0.0", false, false, "http://127.0.0.1:18789", true],
    ["openclaw", undefined, true, false, "http://127.0.0.1:18789", false],
    ["openclaw", "0.0.0.0", true, false, "http://127.0.0.1:18789", true],
    ["openclaw", undefined, false, false, "https://dashboard.example.com:18789", false],
    ["hermes", undefined, false, true, "http://127.0.0.1:18789", false],
    ["hermes", "0.0.0.0", false, true, "http://127.0.0.1:18789", true],
    ["hermes", "0.0.0.0", false, false, "http://127.0.0.1:18789", false],
  ] as const)(
    "records %s remote preparation for bind=%s wsl=%s dashboard=%s url=%s",
    async (agentName, dashboardBindAddress, wslExposure, enabled, chatUiUrl, expected) => {
      const hermesDashboardState = {
        enabled,
        config: enabled
          ? { enabled: true, port: 18_789, internalPort: 28_789, tuiEnabled: false }
          : null,
      };
      const profile = buildManagedStartupOnboardProfile({
        agentName,
        inference: {
          routeProvider: "openai",
          upstreamProvider: "openai-api",
          model: "gpt-5.4",
          routedBaseUrl: "https://inference.local/v1",
          upstreamEndpointUrl: null,
          api: "openai-responses",
          primaryModelRef: agentName === "openclaw" ? "openai/gpt-5.4" : null,
          compatibility: agentName === "openclaw" ? {} : null,
        },
        chatUiUrl,
        effectiveDashboardPort: 18_789,
        manageDashboard: true,
        dashboardBindAddress,
        wslExposure,
        hermesDashboardState,
        webSearch: null,
        toolDisclosure: "progressive",
        hermesToolGateways: [],
        messagingPlan: null,
        dcodeAutoApprovalMode: "disabled",
        observabilityEnabled: false,
        environment: {},
        corporateCa: null,
      });
      const preparedLaunch = await prepareOnboardSandboxWorkloadLaunch({
        runtime: {
          runtimeProvider: {
            gateway: { prepareHostRuntime: () => ({}) },
          },
          ensurePreparedWorkload: vi.fn(),
          ensurePreparedProfile: () => profile,
        },
        workload: {
          source: { kind: "managed-image", reference: "managed@example.invalid" },
        },
        legacy: {},
        plan: {
          intent: { sandboxGpuLogMessage: null },
          rebindMessagingTokenDefs: async () => [],
          upsertMessagingProviders: vi.fn(() => []),
          getHermesToolGatewayProviderName: vi.fn(() => "unused"),
          discloseInitialSandboxPolicy: vi.fn(),
        },
        launchInput: {
          agent: null,
          chatUiUrl,
          sandboxName: "managed-openclaw",
          env: { NEMOCLAW_DASHBOARD_BIND: dashboardBindAddress },
          extraPlaceholderKeys: [],
          getDashboardForwardPort: () => "18789",
          hermesDashboardState,
          manageDashboard: true,
          openshellShellCommand: (args: string[]) => args.join(" "),
        },
        plannedMessagingPlan: null,
        gpu: {
          provider: "openai",
          config: {
            mode: "0",
            hostGpuDetected: false,
            hostGpuPlatform: null,
            sandboxGpuEnabled: false,
            sandboxGpuDevice: null,
            errors: [],
          },
          dockerDriverGateway: false,
          gatewayPort: 8080,
        },
        dependencies: {
          materializeSandboxCreatePlan: vi.fn(async () => ({
            activeMessagingChannels: [],
            compatibilityPolicyPath: null,
            createArgs: null,
            createRequest: {
              sandboxName: "managed-openclaw",
              source: { reference: "managed@example.invalid" },
              policyPath: "/tmp/nemoclaw-policy.yaml",
            },
            gpuRoutePlan: "none",
            initialSandboxPolicy: {
              appliedPresets: [],
              policyPath: "/tmp/nemoclaw-policy.yaml",
            },
            messagingProviders: [],
            sandboxGpuLogMessage: null,
            activateDeferredProviderEffects: null,
          })),
          prepareSandboxBuildPatchConfig: vi.fn(),
        },
      } as never);

      expect(preparedLaunch.dashboardRemoteBindPrepared).toBe(expected);
      expect(preparedLaunch.createRequestPlan).not.toBeNull();
      expect(preparedLaunch.launch).not.toHaveProperty("createCommand");
      expect(preparedLaunch.launch).not.toHaveProperty("createArgv");
      expect(preparedLaunch.launch.prebuild).not.toHaveProperty("createArgs");
    },
  );

  it("launches an external image by exact digest without a build", async () => {
    const reference = `ghcr.io/example/openclaw@sha256:${"a".repeat(64)}`;
    const prepareSandboxBuildPatchConfig = vi.fn();
    const preparedLaunch = await prepareOnboardSandboxWorkloadLaunch({
      runtime: {
        runtimeProvider: null,
        ensurePreparedWorkload: vi.fn(),
        ensurePreparedProfile: vi.fn(),
      },
      workload: {
        source: {
          kind: "external-image",
          reference,
          platform: "linux/amd64",
          runtimeImageContentId: `sha256:${"b".repeat(64)}`,
          toolDisclosure: "progressive",
        },
        release: null,
        fallbackDiagnostic: null,
      },
      legacy: {},
      plan: {
        intent: { sandboxGpuLogMessage: null },
        rebindMessagingTokenDefs: async () => [],
        upsertMessagingProviders: vi.fn(() => []),
        getHermesToolGatewayProviderName: vi.fn(() => "unused"),
        discloseInitialSandboxPolicy: vi.fn(),
      },
      launchInput: {
        agent: null,
        chatUiUrl: "http://127.0.0.1:18789",
        sandboxName: "external-openclaw",
        env: {},
        extraPlaceholderKeys: [],
        getDashboardForwardPort: () => "18789",
        hermesDashboardState: { enabled: false, config: null },
        manageDashboard: true,
        openshellShellCommand: (args: string[]) => args.join(" "),
      },
      plannedMessagingPlan: null,
      gpu: {
        provider: "openai",
        config: {
          mode: "0",
          hostGpuDetected: false,
          hostGpuPlatform: null,
          sandboxGpuEnabled: false,
          sandboxGpuDevice: null,
          errors: [],
        },
        dockerDriverGateway: false,
        gatewayPort: 8080,
      },
      dependencies: {
        materializeSandboxCreatePlan: vi.fn(async () => ({
          activeMessagingChannels: [],
          compatibilityPolicyPath: null,
          createRequest: {
            sandboxName: "external-openclaw",
            source: { reference },
            policyPath: "/tmp/nemoclaw-policy.yaml",
          },
          gpuRoutePlan: "none",
          initialSandboxPolicy: {
            appliedPresets: [],
            policyPath: "/tmp/nemoclaw-policy.yaml",
          },
          messagingProviders: [],
          sandboxGpuLogMessage: null,
          activateDeferredProviderEffects: null,
        })),
        prepareSandboxBuildPatchConfig,
      },
    } as never);

    expect(preparedLaunch.createRequestPlan.source.reference).toBe(reference);
    expect(preparedLaunch.launch.prebuild).toEqual({ imageRef: null, imageId: null });
    expect(prepareSandboxBuildPatchConfig).not.toHaveBeenCalled();
  });

  it("persists the requested and local immutable identities in an external image receipt", () => {
    const reference = `ghcr.io/example/hermes@sha256:${"a".repeat(64)}`;
    const runtimeImageContentId = `sha256:${"b".repeat(64)}` as const;
    expect(
      resolveOnboardSandboxWorkloadReceipt({
        runtime: { ensurePreparedProfile: vi.fn() },
        workload: {
          source: {
            kind: "external-image",
            reference,
            platform: "linux/amd64",
            runtimeImageContentId,
            toolDisclosure: "direct",
          },
        },
        registryImageRef: null,
        prebuildImageRef: null,
        firstCreateOutput: "",
        createOutput: "",
        buildId: "unused",
        extractBuiltImageRef: vi.fn(),
        resolveSandboxImageTagFromCreateOutput: vi.fn(),
      } as never),
    ).toEqual({
      resolvedImageTag: reference,
      workloadReceipt: {
        schemaVersion: 1,
        kind: "external-image",
        reference,
        platform: "linux/amd64",
        runtimeImageContentId,
        shared: true,
      },
    });
  });

  it("managed receipts retain shared ownership and catalog provenance", () => {
    const reference = `ghcr.io/nvidia/nemoclaw-openclaw@sha256:${"a".repeat(64)}`;
    const source = { release: "v0.0.100", revision: "b".repeat(40), cohort: "ghrun-123-1" };
    const { workloadReceipt } = resolveOnboardSandboxWorkloadReceipt({
      runtime: {
        ensurePreparedProfile: () => ({
          encodedProfile: "fixture-profile",
          startupProfileSha256: "c".repeat(64),
          credentialProxyReplayRequired: false,
        }),
      },
      workload: {
        source: {
          kind: "managed-image",
          reference,
          contract: {
            platform: "linux/amd64",
            source,
            capabilityContractVersion: 1,
            startupProfileContractVersion: 1,
          },
        },
      },
      registryImageRef: null,
      prebuildImageRef: null,
      firstCreateOutput: "",
      createOutput: "",
      buildId: "unused",
      extractBuiltImageRef: vi.fn(),
      resolveSandboxImageTagFromCreateOutput: vi.fn(),
    } as never);
    expect(workloadReceipt).toMatchObject({
      kind: "managed-image",
      reference,
      shared: true,
      release: source.release,
      sourceRevision: source.revision,
      sourceCohort: source.cohort,
    });
  });

  it("requires the registered external-image receipt to match the requested digest", () => {
    const first = `ghcr.io/example/openclaw@sha256:${"a".repeat(64)}`;
    const second = `ghcr.io/example/openclaw@sha256:${"b".repeat(64)}`;
    const receipt = {
      schemaVersion: 1,
      kind: "external-image",
      reference: first,
      platform: "linux/amd64",
      runtimeImageContentId: `sha256:${"c".repeat(64)}`,
      shared: true,
    } as const;

    expect(externalImageWorkloadMatches(first, receipt)).toBe(true);
    expect(externalImageWorkloadMatches(second, receipt)).toBe(false);
    expect(
      externalImageWorkloadMatches(first, { ...receipt, runtimeImageContentId: "invalid" }),
    ).toBe(false);
  });

  it("retains the live qualification catalog revision during fresh onboarding (#9385)", async () => {
    const catalogRevision = "a".repeat(40);
    const { prepared, runtime } = createFreshOnboardingRuntime(
      {
        GITHUB_ACTIONS: "true",
        E2E_MANAGED_IMAGE_REVISION: catalogRevision,
      },
      { stockManagedRuntime: true },
    );

    await expect(runtime.ensurePreparedWorkload()).resolves.toBe(prepared);
    expect(prepareSandboxWorkloadSource).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ catalogRevision }),
    );
  });

  it("does not apply the stock cohort revision outside stock onboarding", async () => {
    const { prepared, runtime } = createFreshOnboardingRuntime({
      GITHUB_ACTIONS: "true",
      E2E_MANAGED_IMAGE_REVISION: "a".repeat(40),
    });

    await expect(runtime.ensurePreparedWorkload()).resolves.toBe(prepared);
    expect(prepareSandboxWorkloadSource).toHaveBeenCalledOnce();
    expect(prepareSandboxWorkloadSource.mock.calls[0]?.[0]).not.toHaveProperty("catalogRevision");
  });

  it("binds fresh onboarding to the exact PR catalog (#9464)", async () => {
    const catalogRevision = "b".repeat(40);
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-live-e2e-catalog-"));
    const catalogPath = path.join(fixtureRoot, "catalog.json");
    fs.writeFileSync(catalogPath, "{}\n", { mode: 0o600 });
    try {
      const { prepared, runtime } = createFreshOnboardingRuntime({
        GITHUB_ACTIONS: "true",
        NEMOCLAW_RUN_LIVE_E2E: "1",
        NEMOCLAW_E2E_EXPECTED_SHA: catalogRevision,
        NEMOCLAW_E2E_MANAGED_IMAGE_CATALOG: catalogPath,
      });

      await expect(runtime.ensurePreparedWorkload()).resolves.toBe(prepared);
      expect(prepareSandboxWorkloadSource).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          catalogPath,
          expectedCatalogRevision: catalogRevision,
        }),
      );
    } finally {
      fs.rmSync(fixtureRoot, { force: true, recursive: true });
    }
  });

  it("retains reused managed-image publication identity for live PR onboarding", async () => {
    const candidateRevision = "b".repeat(40);
    const publicationRevision = "a".repeat(40);
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-live-e2e-catalog-"));
    const catalogPath = path.join(fixtureRoot, "catalog.json");
    fs.writeFileSync(catalogPath, "{}\n", { mode: 0o600 });
    try {
      const { prepared, runtime } = createFreshOnboardingRuntime({
        GITHUB_ACTIONS: "true",
        NEMOCLAW_RUN_LIVE_E2E: "1",
        NEMOCLAW_E2E_EXPECTED_SHA: candidateRevision,
        NEMOCLAW_E2E_MANAGED_IMAGE_CATALOG: catalogPath,
        NEMOCLAW_E2E_MANAGED_IMAGE_REVISION: publicationRevision,
      });

      await expect(runtime.ensurePreparedWorkload()).resolves.toBe(prepared);
      expect(prepareSandboxWorkloadSource).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          catalogPath,
          expectedCatalogRevision: publicationRevision,
        }),
      );
    } finally {
      fs.rmSync(fixtureRoot, { force: true, recursive: true });
    }
  });

  it("omits the qualification catalog revision outside GitHub Actions (#9385)", async () => {
    const { prepared, runtime } = createFreshOnboardingRuntime({
      E2E_MANAGED_IMAGE_REVISION: "a".repeat(40),
    });

    await expect(runtime.ensurePreparedWorkload()).resolves.toBe(prepared);
    expect(prepareSandboxWorkloadSource).toHaveBeenCalledOnce();
    expect(prepareSandboxWorkloadSource.mock.calls[0]?.[0]).not.toHaveProperty("catalogRevision");
  });

  it("retains an exact installed revision outside GitHub Actions", async () => {
    const { prepared, runtime } = createFreshOnboardingRuntime({
      NEMOCLAW_INSTALL_REF: INSTALLED_REVISION,
    });

    await expect(runtime.ensurePreparedWorkload()).resolves.toBe(prepared);
    expect(prepareSandboxWorkloadSource).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ catalogRevision: INSTALLED_REVISION }),
    );
  });

  const stagedContext = {
    buildCtx: path.join(releaseRoot, "staged"),
    stagedDockerfile: path.join(releaseRoot, "staged", "Dockerfile"),
  };
  const dcodeDockerfile = path.join(process.cwd(), "agents/langchain-deepagents-code/Dockerfile");
  const hermesDockerfile = path.join(process.cwd(), "agents/hermes/Dockerfile");
  const preparedHermesContext: PreparedSandboxBuildContext = {
    ...stagedContext,
    origin: "generated",
    buildId: "prepared-hermes-build",
    cleanupBuildCtx: () => true,
    verifyBuildCtx: () => true,
    rebuildTarget: { agentName: "hermes", fromDockerfile: hermesDockerfile },
  };

  it.each([
    {
      behavior: "stages a fresh LangChain Deep Agents Code build before resolving patch metadata",
      agentName: "langchain-deepagents-code",
      fromDockerfile: dcodeDockerfile,
      preparedBuildContext: null,
      expectedFromDockerfile: null,
      expectedStageCalls: 1,
      providerId: null,
      prebuild: null,
      assertLaunch: (launch: ReturnType<typeof prepareOnboardSandboxWorkloadLaunch>) =>
        expect(launch).rejects.toThrow("requires a local Docker or Podman gateway"),
    },
    {
      behavior: "passes the original Dockerfile to patch resolution for a prepared Hermes rebuild",
      agentName: "hermes",
      fromDockerfile: hermesDockerfile,
      preparedBuildContext: preparedHermesContext,
      expectedFromDockerfile: hermesDockerfile,
      expectedStageCalls: 0,
      providerId: null,
      prebuild: null,
      assertLaunch: (launch: ReturnType<typeof prepareOnboardSandboxWorkloadLaunch>) =>
        expect(launch).rejects.toThrow("requires a local Docker or Podman gateway"),
    },
    {
      behavior: "keeps Portable OpenClaw on the typed create launch",
      agentName: "openclaw",
      fromDockerfile: path.join(process.cwd(), "Dockerfile"),
      preparedBuildContext: null,
      expectedFromDockerfile: null,
      expectedStageCalls: 1,
      portableLifecycle: true,
      providerId: "docker",
      prebuild: {
        createArgs: [],
        sourceReference: "127.0.0.1:5000/nemoclaw-sandbox-local:openclaw-image-build",
        imageRef: "127.0.0.1:5000/nemoclaw-sandbox-local:openclaw-image-build",
        imageId: `sha256:${"a".repeat(64)}`,
      },
      assertLaunch: async (launch: ReturnType<typeof prepareOnboardSandboxWorkloadLaunch>) => {
        const prepared = await launch;
        expect(prebuildInput).toHaveBeenLastCalledWith(
          expect.objectContaining({ gatewayDriver: "podman", dockerDriverGateway: true }),
        );
        expect(prepared.createRequestPlan.source.reference).toBe(
          "127.0.0.1:5000/nemoclaw-sandbox-local:openclaw-image-build",
        );
      },
    },
    {
      behavior: "uses a provider-bound Podman engine for a supplied generated source",
      agentName: "openclaw",
      fromDockerfile: path.join(process.cwd(), "Dockerfile"),
      preparedBuildContext: null,
      expectedFromDockerfile: null,
      expectedStageCalls: 1,
      providerId: "podman",
      prebuild: {
        createArgs: [],
        sourceReference: "nemoclaw-sandbox-local:openclaw-image-build",
        imageRef: "nemoclaw-sandbox-local:openclaw-image-build",
        imageId: `sha256:${"a".repeat(64)}`,
      },
      assertLaunch: async (launch: ReturnType<typeof prepareOnboardSandboxWorkloadLaunch>) => {
        const prepared = await launch;
        expect(prebuildInput).toHaveBeenLastCalledWith(
          expect.objectContaining({ gatewayDriver: "podman", dockerDriverGateway: true }),
        );
        expect(prepared.createRequestPlan.source.reference).toBe(
          "nemoclaw-sandbox-local:openclaw-image-build",
        );
      },
    },
    {
      behavior: "passes the built generated image to the typed create request",
      agentName: "langchain-deepagents-code",
      fromDockerfile: dcodeDockerfile,
      preparedBuildContext: null,
      expectedFromDockerfile: null,
      expectedStageCalls: 1,
      providerId: "docker",
      prebuild: {
        createArgs: [],
        sourceReference: "nemoclaw-sandbox-local:dcode-image-build",
        imageRef: "nemoclaw-sandbox-local:dcode-image-build",
        imageId: `sha256:${"a".repeat(64)}`,
      },
      assertLaunch: async (launch: ReturnType<typeof prepareOnboardSandboxWorkloadLaunch>) => {
        const prepared = await launch;
        expect(prepared.createRequestPlan.source.reference).toBe(
          "nemoclaw-sandbox-local:dcode-image-build",
        );
        expect(prepared.launch.prebuild.imageRef).toBe("nemoclaw-sandbox-local:dcode-image-build");
      },
    },
  ])("$behavior", async (testCase) => {
    const { agentName, fromDockerfile, preparedBuildContext } = testCase;
    prebuildResult.value = testCase.prebuild;
    vi.stubEnv(
      "NEMOCLAW_EXPERIMENTAL_PROFILE",
      testCase.portableLifecycle === true ? "portable" : "default",
    );
    vi.stubEnv("NEMOCLAW_SANDBOX_PREBUILD", "1");
    const resolutionMetadata = { key: "published-agent-base" };
    const createAgentSandbox = vi.fn(() => ({
      ...stagedContext,
      baseImageResolutionMetadata: resolutionMetadata,
    }));
    const resolvePatchInput = vi.fn(() => {
      expect(createAgentSandbox).toHaveBeenCalledTimes(testCase.expectedStageCalls);
      return {
        fromDockerfile,
        preparedBuildContext,
        preResolvedBaseImageMetadata: resolutionMetadata,
      } as never;
    });
    const resolveSandboxBuildPatch = vi.fn(async (input: Record<string, unknown>) => {
      expect(input.fromDockerfile).toBe(testCase.expectedFromDockerfile);
      expect(input.preparedBuildContext).toBe(preparedBuildContext);
      expect(input.preResolvedBaseImageMetadata).toBe(resolutionMetadata);
      expect(input.stagedDockerfile).toBe(stagedContext.stagedDockerfile);
      return { buildId: "image-build", dashboardRemoteBindPrepared: false };
    });
    const materializeSandboxCreatePlan = vi.fn(
      (_input: { readonly portableLifecycle?: boolean }) => ({
        activeMessagingChannels: [],
        compatibilityPolicyPath: null,
        createRequest: {
          sandboxName: "dcode",
          source: { reference: stagedContext.stagedDockerfile },
          policyPath: "/tmp/nemoclaw-policy.yaml",
        },
        gpuRoutePlan: "none",
        initialSandboxPolicy: {
          appliedPresets: [],
          policyPath: "/tmp/nemoclaw-policy.yaml",
        },
        messagingProviders: [],
        sandboxGpuLogMessage: null,
      }),
    );

    const preparedLaunch = prepareOnboardSandboxWorkloadLaunch({
      runtime: {
        runtimeProvider: testCase.providerId ? { identity: { id: testCase.providerId } } : null,
        ensurePreparedWorkload: vi.fn(),
        ensurePreparedProfile: vi.fn(),
      },
      workload: {
        source: {
          kind: "legacy-dockerfile",
          dockerfilePath: fromDockerfile,
          reason: "runtime-unsupported",
        },
        release: "v0.0.0",
        fallbackDiagnostic: null,
      },
      legacy: {
        preparedBuildContext,
        agent: { name: agentName, displayName: agentName, dockerfilePath: fromDockerfile },
        fromDockerfile,
        createAgentSandbox,
        resolvePatchInput,
      },
      plan: {
        intent: {},
        portableLifecycle: testCase.portableLifecycle === true,
        rebindMessagingTokenDefs: async () => [],
        upsertMessagingProviders: vi.fn(() => []),
        getHermesToolGatewayProviderName: vi.fn(() => "unused"),
        discloseInitialSandboxPolicy: vi.fn(),
      },
      launchInput: {
        agent: null,
        chatUiUrl: "http://127.0.0.1:18789",
        sandboxName: "dcode",
        env: { NEMOCLAW_SANDBOX_PREBUILD: "1" },
        extraPlaceholderKeys: [],
        getDashboardForwardPort: () => "0",
        hermesDashboardState: {},
        manageDashboard: false,
        openshellShellCommand: () => "openshell sandbox create",
        openshellArgv: (args: string[]) => ["openshell", ...args],
      },
      plannedMessagingPlan: null,
      gpu: {
        provider: "compatible-endpoint",
        config: {
          mode: "0",
          hostGpuDetected: false,
          hostGpuPlatform: null,
          sandboxGpuEnabled: false,
          sandboxGpuDevice: null,
          errors: [],
        },
        dockerDriverGateway: testCase.providerId === "docker",
        gatewayPort: 8080,
      },
      dependencies: {
        materializeSandboxCreatePlan,
        prepareSandboxBuildPatchConfig: vi.fn(() => ({
          messagingChannelConfig: null,
        })),
        resolveSandboxBuildPatch,
      },
    } as unknown as Parameters<typeof prepareOnboardSandboxWorkloadLaunch>[0]);
    await testCase.assertLaunch(preparedLaunch);

    expect(resolvePatchInput).toHaveBeenCalledOnce();
    expect(resolveSandboxBuildPatch).toHaveBeenCalledOnce();
    expect(materializeSandboxCreatePlan).toHaveBeenCalledWith(
      expect.objectContaining({ portableLifecycle: testCase.portableLifecycle === true }),
    );
    expect(materializeSandboxCreatePlan).toHaveBeenCalledOnce();
  });
});
