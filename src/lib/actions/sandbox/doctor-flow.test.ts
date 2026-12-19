// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { testTimeoutOptions } from "../../../../test/helpers/timeouts";
import { registeredInferenceFixture } from "../../../../test/helpers/registered-inference";

type RunSandboxDoctor = (typeof import("./doctor"))["runSandboxDoctor"];
type PortableAgentReceiptDisposition = ReturnType<
  (typeof import("../../onboard/experimental/portable-agent-lifecycle"))["inspectPortableAgentReceiptDisposition"]
>;
type WithMcpLifecycleLock =
  (typeof import("../../state/mcp-lifecycle-lock-acquisition"))["withMcpLifecycleLock"];

function hermesPortableDisposition(phase: "pending" | "configuring" | "active") {
  return {
    kind: "hermes" as const,
    phase,
    gatewayName: "nemoclaw-19080",
    lifecycleGeneration: "generation-1",
    liveIdentityFingerprint: phase === "pending" ? null : "fingerprint-1",
  };
}

type DoctorHarnessOptions = {
  portableDisposition?:
    | PortableAgentReceiptDisposition
    | Error
    | (() => PortableAgentReceiptDisposition | Error);
  registryEntry?: "present" | "missing";
  registryAgent?: "openclaw" | "hermes";
  registryOverrides?: Record<string, unknown>;
  withMcpLifecycleLock?: WithMcpLifecycleLock;
  portableReadiness?: "ready" | "unavailable" | "authority-unavailable";
};

const requireDist = createRequire(import.meta.url);
const doctorModulePath = "./doctor.js";

function createDoctorHarness(
  provider = "ollama-local",
  options: DoctorHarnessOptions = {},
): {
  buildToolScopeChecksSpy: MockInstance;
  captureOpenShellSpy: MockInstance;
  captureHostCommandSpy: MockInstance;
  configuredMessagingChannelsSpy: MockInstance;
  executeSandboxCommandForVerificationSpy: MockInstance;
  getSandboxSpy: MockInstance;
  getNamedGatewayLifecycleStateSpy: MockInstance;
  healthProbeSpy: MockInstance;
  ollamaInventoryProbeSpy: MockInstance;
  loadAgentSpy: MockInstance;
  probeSandboxInferenceGatewayHealthSpy: MockInstance;
  probeSandboxNativeNvidiaModelsHealthSpy: MockInstance;
  verifyNativeNvidiaStatusAttachmentSpy: MockInstance;
  logSpy: MockInstance;
  recoverNamedGatewayRuntimeSpy: MockInstance;
  resolveOpenShellSpy: MockInstance;
  resolveSandboxGatewayNameSpy: MockInstance;
  runSandboxDoctor: RunSandboxDoctor;
  withMcpLifecycleLockSpy: MockInstance;
  assertHermesPortableAgentLifecycleAuthoritySpy: MockInstance;
} {
  delete require.cache[requireDist.resolve(doctorModulePath)];

  const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  const resolve = requireDist("../../adapters/openshell/resolve.js");
  const runtime = requireDist("../../adapters/openshell/runtime.js");
  const agentDefs = requireDist("../../agent/defs.js");
  const agentRuntime = requireDist("../../agent/runtime.js");
  const gatewayRuntime = requireDist("../../gateway-runtime-action.js");
  const health = requireDist("../../inference/health.js");
  const dockerDriverPlatform = requireDist("../../onboard/docker-driver-platform.js");
  const gatewayBinding = requireDist("../../onboard/gateway-binding.js");
  const sandboxVerificationExec = requireDist("../../onboard/sandbox-verification-exec.js");
  const sandboxVersion = requireDist("../../sandbox/version.js");
  const registry = requireDist("../../state/registry.js");
  const statusCommandDeps = requireDist("../../status-command-deps.js");
  const tunnelServices = requireDist("../../tunnel/services.js");
  const doctorHostCommand = requireDist("./doctor-host-command.js");
  const doctorToolScope = requireDist("./doctor-tool-scope.js");
  const inferenceRouteHealth = requireDist("./inference-route-health.js");
  const portableAgentLifecycle = requireDist(
    "../../onboard/experimental/portable-agent-lifecycle.js",
  );
  const doctorSystemChecks = requireDist("./doctor-system-checks.js");

  const qualifyPortableAgentLifecycleAuthority =
    portableAgentLifecycle.qualifyPortableAgentLifecycleAuthority;
  const portableReadinessImplementations = {
    "authority-unavailable": async () => {
      throw new portableAgentLifecycle.HermesPortableLifecycleAuthorityError(
        "receipt-registry-disagreement",
        "untrusted authority diagnostic",
      );
    },
    ready: async () => undefined,
    unavailable: async () => {
      throw new Error("untrusted runtime diagnostic");
    },
  };
  const assertHermesPortableAgentLifecycleAuthoritySpy = vi
    .spyOn(portableAgentLifecycle, "assertHermesPortableAgentLifecycleAuthority")
    .mockImplementation(portableReadinessImplementations[options.portableReadiness ?? "ready"]);
  vi.spyOn(doctorSystemChecks, "inspectSandboxDoctorPortableAuthority").mockImplementation(((
    sandboxName: string,
  ) => {
    const disposition =
      typeof options.portableDisposition === "function"
        ? options.portableDisposition()
        : options.portableDisposition;
    switch (disposition instanceof Error) {
      case true:
        throw disposition;
      default: {
        try {
          return qualifyPortableAgentLifecycleAuthority(sandboxName, {
            inspectReceiptDisposition: () => disposition ?? { kind: "absent" },
            readRegistry: () =>
              options.registryEntry === "missing" ? null : (registryEntry as never),
          });
        } catch (error) {
          switch (error instanceof portableAgentLifecycle.HermesPortableLifecycleAuthorityError) {
            case true:
              return { kind: "hermes-authority-unavailable" as const };
            default:
              throw error;
          }
        }
      }
    }
  }) as never);
  const withMcpLifecycleLockSpy = vi
    .spyOn(doctorSystemChecks, "withSandboxDoctorLifecycleLock")
    .mockImplementation(
      (options.withMcpLifecycleLock ??
        (async (_sandboxName: string, operation: () => unknown) => await operation())) as never,
    );

  const registryEntry = {
    name: "alpha",
    agent: options.registryAgent ?? "openclaw",
    model: "registry-model",
    provider,
    openshellDriver: "docker",
    openshellVersion: "0.0.72",
    nemoclawVersion: "0.0.83",
    fromDockerfile: null,
    dashboardPort: 18789,
    imageTag: "nemoclaw-openclaw:test",
    gatewayName: "nemoclaw-19080",
    gatewayPort: 19080,
    lifecycleGeneration: "generation-1",
    lifecycleLiveIdentityFingerprint: "fingerprint-1",
    messaging: undefined,
    ...options.registryOverrides,
  };
  const getSandboxSpy = vi
    .spyOn(registry, "getSandbox")
    .mockReturnValue(options.registryEntry === "missing" ? null : registryEntry);
  const configuredMessagingChannelsSpy = vi
    .spyOn(registry, "getConfiguredMessagingChannelsFromEntry")
    .mockReturnValue([]);
  vi.spyOn(registry, "getDisabledMessagingChannelsFromEntry").mockReturnValue([]);
  const resolveOpenShellSpy = vi
    .spyOn(resolve, "resolveOpenshell")
    .mockReturnValue("/usr/bin/openshell");
  const resolveSandboxGatewayNameSpy = vi
    .spyOn(gatewayBinding, "resolveSandboxGatewayName")
    .mockReturnValue("nemoclaw-19080");
  vi.spyOn(gatewayBinding, "resolveGatewayName").mockReturnValue("nemoclaw-19080");
  vi.spyOn(dockerDriverPlatform, "isLinuxDockerDriverGatewayEnabled").mockReturnValue(true);
  const recoverNamedGatewayRuntimeSpy = vi
    .spyOn(gatewayRuntime, "recoverNamedGatewayRuntime")
    .mockResolvedValue({
      before: {
        state: "healthy_named",
        diagnostic: "Status: Connected",
        recoveryBlocked: false,
        unavailable: false,
      },
      after: {
        state: "healthy_named",
        diagnostic: "Status: Connected",
        recoveryBlocked: false,
        unavailable: false,
      },
      recovered: false,
    });
  const getNamedGatewayLifecycleStateSpy = vi
    .spyOn(gatewayRuntime, "getNamedGatewayLifecycleState")
    .mockResolvedValue({
      state: "healthy_named",
      activeGateway: "nemoclaw-19080",
      diagnostic: "Status: Connected",
      recoveryBlocked: false,
      unavailable: false,
    });
  const captureOpenShellSpy = vi
    .spyOn(runtime, "captureOpenshell")
    .mockImplementation((args: unknown) => {
      const argv = Array.isArray(args) ? args : [];
      if (argv[0] === "sandbox" && argv[1] === "list") {
        return { status: 0, output: "alpha Ready" };
      }
      if (argv[0] === "inference" && argv[1] === "get") {
        return { status: 0, output: `Provider: ${provider}\nModel: live-model\n` };
      }
      return { status: 0, output: "" };
    });
  const captureHostCommandSpy = vi
    .spyOn(doctorHostCommand, "captureHostCommand")
    .mockImplementation((command: unknown) => {
      if (command === "docker") return { status: 0, stdout: "25.0.0\n", stderr: "" };
      if (command === "curl") {
        return { status: 0, stdout: JSON.stringify({ models: [{ name: "m" }] }), stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    });
  const healthProbeSpy = vi.spyOn(health, "probeProviderHealth").mockReturnValue({
    ok: true,
    probed: true,
    providerLabel: "Ollama",
    endpoint: "http://127.0.0.1:11434/v1/chat/completions",
    detail: "healthy",
  });
  const ollamaInventoryProbeSpy = vi.spyOn(health, "probeOllamaHostInventory").mockReturnValue({
    endpoint: "http://127.0.0.1:11434/api/tags",
    inventory: ["m"],
  });
  const probeSandboxInferenceGatewayHealthSpy = vi
    .spyOn(inferenceRouteHealth, "probeSandboxInferenceGatewayHealth")
    .mockResolvedValue({
      ok: false,
      endpoint: "https://inference.local/v1/models",
      httpStatus: 0,
      detail: "Inference gateway unreachable inside the sandbox.",
    });
  const probeSandboxNativeNvidiaModelsHealthSpy = vi
    .spyOn(inferenceRouteHealth, "probeSandboxNativeNvidiaModelsHealth")
    .mockResolvedValue({
      ok: true,
      endpoint: "https://integrate.api.nvidia.com/v1/models",
      httpStatus: 200,
      detail: "native NVIDIA models route reachable",
    });
  const verifyNativeNvidiaStatusAttachmentSpy = vi
    .spyOn(inferenceRouteHealth, "verifyNativeNvidiaStatusAttachment")
    .mockResolvedValue(undefined);
  const loadAgentSpy = vi.spyOn(agentDefs, "loadAgent").mockReturnValue({
    name: "openclaw",
    configPaths: { dir: "/sandbox/.openclaw", configFile: "openclaw.json", format: "json" },
  });
  vi.spyOn(agentRuntime, "getSessionAgent").mockReturnValue({ name: "openclaw" });
  vi.spyOn(agentRuntime, "getAgentDisplayName").mockReturnValue("OpenClaw");
  vi.spyOn(sandboxVersion, "checkAgentVersion").mockResolvedValue({
    sandboxVersion: "0.1.0",
    expectedVersion: "0.2.0",
    isStale: true,
  });
  vi.spyOn(statusCommandDeps, "buildStatusCommandDeps").mockReturnValue({});
  vi.spyOn(tunnelServices, "migrateLegacyCloudflaredState").mockImplementation(() => undefined);
  vi.spyOn(tunnelServices, "readCloudflaredState").mockReturnValue({ kind: "running", pid: 1234 });
  const executeSandboxCommandForVerificationSpy = vi
    .spyOn(sandboxVerificationExec, "executeSandboxCommandForVerification")
    .mockReturnValue({
      status: 0,
      stdout: "ok",
      stderr: "",
    });
  const buildToolScopeChecksSpy = vi
    .spyOn(doctorToolScope, "buildToolScopeChecks")
    .mockReturnValue([
      {
        group: "Sandbox",
        label: "Tool scope approvals",
        status: "ok",
        detail: "no pending approvals",
      },
    ]);

  logSpy.mockClear();
  const runSandboxDoctor = requireDist(doctorModulePath).runSandboxDoctor;
  const existsSync = fs.existsSync.bind(fs);
  const cliBuildPath = [process.cwd(), "dist", "nemoclaw.js"].join(path.sep);
  vi.spyOn(fs, "existsSync").mockImplementation((candidate) =>
    typeof candidate === "string" && path.resolve(candidate) === cliBuildPath
      ? true
      : existsSync(candidate),
  );

  return {
    buildToolScopeChecksSpy,
    captureOpenShellSpy,
    captureHostCommandSpy,
    configuredMessagingChannelsSpy,
    executeSandboxCommandForVerificationSpy,
    getSandboxSpy,
    getNamedGatewayLifecycleStateSpy,
    healthProbeSpy,
    ollamaInventoryProbeSpy,
    loadAgentSpy,
    probeSandboxInferenceGatewayHealthSpy,
    probeSandboxNativeNvidiaModelsHealthSpy,
    verifyNativeNvidiaStatusAttachmentSpy,
    logSpy,
    recoverNamedGatewayRuntimeSpy,
    resolveOpenShellSpy,
    resolveSandboxGatewayNameSpy,
    runSandboxDoctor,
    withMcpLifecycleLockSpy,
    assertHermesPortableAgentLifecycleAuthoritySpy,
  };
}

describe("runSandboxDoctor flow", () => {
  let exitSpy: MockInstance;

  beforeEach(() => {
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number | string | null) => {
      throw new Error(`process.exit(${code ?? 0})`);
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete require.cache[requireDist.resolve(doctorModulePath)];
  });

  const museProfile = (presetId: string) => ({
    schemaVersion: 1,
    catalogDigest: `sha256:${"a".repeat(64)}`,
    preset: {
      id: presetId,
      digest: `sha256:${"b".repeat(64)}`,
      supportState: "experimental",
      displayName: "Muse",
    },
    recipe: { id: "muse-recipe", digest: `sha256:${"c".repeat(64)}`, backend: "vllm" },
    model: { id: "Inferact/Muse-Glimmer-30B-NVFP4-W4A4", revision: "revision" },
    runtimeImage: null,
    estimatedImageDownloadBytes: null,
    estimatedModelDownloadBytes: null,
  });
  const sparkMuseProfile = "vllm.dgx-spark-gb10.single.muse-glimmer-30b-nvfp4-w4a4";
  const museEntry = {
    model: "muse-glimmer",
    toolDisclosure: "direct",
    servingProfileProvenance: museProfile(sparkMuseProfile),
  };

  it.each([sparkMuseProfile, "vllm.linux-amd64-nvidia.single.muse-glimmer-30b-nvfp4-w4a4"])(
    "warns about recorded direct disclosure for %s (#14065)",
    async (presetId) => {
      const harness = createDoctorHarness("vllm-local", {
        registryOverrides: { ...museEntry, servingProfileProvenance: museProfile(presetId) },
      });

      const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

      expect(report?.checks).toContainEqual({
        group: "Inference",
        label: "Muse tool disclosure",
        status: "warn",
        detail: expect.stringContaining(
          "Recorded direct tool disclosure can leave too little response budget",
        ),
        hint: expect.stringContaining("nemoclaw alpha rebuild --tool-disclosure progressive"),
      });
    },
  );

  it.each([undefined, null, ""])(
    "warns for a legacy OpenClaw entry with recorded agent %s (#14065)",
    async (agent) => {
      const harness = createDoctorHarness("vllm-local", {
        registryOverrides: { ...museEntry, agent },
      });

      const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

      expect(report?.checks).toContainEqual(
        expect.objectContaining({ label: "Muse tool disclosure", status: "warn" }),
      );
    },
  );

  it.each([
    ["progressive disclosure", { toolDisclosure: "progressive" }],
    ["unknown disclosure", { toolDisclosure: undefined }],
    ["another agent", { agent: "hermes" }],
    ["another provider", { provider: "ollama-local" }],
    ["another model", { model: "another-model" }],
    ["unknown profile", { servingProfileProvenance: undefined }],
    ["another profile", { servingProfileProvenance: museProfile("another-profile") }],
    [
      "another backend",
      {
        servingProfileProvenance: {
          ...museProfile(sparkMuseProfile),
          recipe: { ...museProfile(sparkMuseProfile).recipe, backend: "install-llama-cpp" },
        },
      },
    ],
  ])("omits the Muse warning for %s (#14065)", async (_case, overrides) => {
    const harness = createDoctorHarness("vllm-local", {
      registryOverrides: { ...museEntry, ...overrides },
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(report?.checks).not.toContainEqual(
      expect.objectContaining({ label: "Muse tool disclosure" }),
    );
  });

  it("keeps the Muse workaround explicit under doctor --fix (#14065)", async () => {
    const harness = createDoctorHarness("vllm-local", { registryOverrides: museEntry });
    const registry = requireDist("../../state/registry.js");
    const register = vi.spyOn(registry, "registerSandbox");
    const remove = vi.spyOn(registry, "removeSandbox");

    await expect(harness.runSandboxDoctor("alpha", ["--fix"])).rejects.toThrow("process.exit(1)");

    const output = harness.logSpy.mock.calls.flat().join("\n");
    expect(output).toContain("nemoclaw alpha rebuild --tool-disclosure progressive");
    expect(output).toContain(
      "This recreates the sandbox. Then test a fresh chat. The generation failure remains unresolved.",
    );
    expect(harness.getSandboxSpy.mock.results[0]?.value.toolDisclosure).toBe("direct");
    expect(register).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(
      harness.executeSandboxCommandForVerificationSpy.mock.calls.flat().join(" "),
    ).not.toContain("rebuild");
  });

  it.each(["pending", "configuring", "active"] as const)(
    "reports Hermes portable receipt phase %s without Docker or OpenClaw doctor work (#9203)",
    testTimeoutOptions(30_000),
    async (phase) => {
      const harness = createDoctorHarness("ollama-local", {
        portableDisposition: hermesPortableDisposition(phase),
        registryEntry: phase === "pending" ? "missing" : "present",
        registryAgent: "hermes",
      });

      const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

      expect(report).toMatchObject({
        sandbox: "alpha",
        status: phase === "active" ? "ok" : "warn",
        checks: [
          {
            label: "Portable lifecycle",
            detail: `agent=Hermes; phase=${phase}`,
          },
          ...(phase === "active"
            ? [
                {
                  label: "Hermes gateway",
                  status: "ok",
                  detail: "receipt-qualified gateway readiness is confirmed",
                },
              ]
            : []),
        ],
      });
      expect(harness.captureOpenShellSpy).not.toHaveBeenCalled();
      expect(harness.captureHostCommandSpy).not.toHaveBeenCalled();
      expect(harness.recoverNamedGatewayRuntimeSpy).not.toHaveBeenCalled();
      expect(harness.executeSandboxCommandForVerificationSpy).not.toHaveBeenCalled();
      expect(harness.withMcpLifecycleLockSpy).toHaveBeenCalledWith("alpha", expect.any(Function));
      expect(harness.assertHermesPortableAgentLifecycleAuthoritySpy).toHaveBeenCalledTimes(
        phase === "active" ? 1 : 0,
      );
    },
  );

  it("fails active Hermes portable doctor when authenticated health is unavailable (#11892)", async () => {
    const harness = createDoctorHarness("ollama-local", {
      portableDisposition: hermesPortableDisposition("active"),
      registryAgent: "hermes",
      portableReadiness: "unavailable",
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(report).toMatchObject({
      sandbox: "alpha",
      status: "fail",
      failed: 1,
      checks: [
        { label: "Portable lifecycle", status: "ok" },
        {
          label: "Hermes gateway",
          status: "fail",
          detail: "receipt-qualified gateway readiness could not be confirmed",
          hint: "run nemoclaw alpha recover, then retry this command",
        },
      ],
    });
    expect(JSON.stringify(report)).not.toContain("untrusted runtime diagnostic");
    expect(harness.captureHostCommandSpy).not.toHaveBeenCalled();
    expect(harness.recoverNamedGatewayRuntimeSpy).not.toHaveBeenCalled();
  });

  it("preserves authority failures discovered during Hermes readiness (#11892)", async () => {
    const harness = createDoctorHarness("ollama-local", {
      portableDisposition: hermesPortableDisposition("active"),
      registryAgent: "hermes",
      portableReadiness: "authority-unavailable",
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(report).toMatchObject({
      status: "fail",
      checks: [
        {
          label: "Portable lifecycle authority",
          status: "fail",
          hint: expect.stringContaining("preserve the registry and lifecycle receipt files"),
        },
      ],
    });
    expect(JSON.stringify(report)).not.toContain("untrusted authority diagnostic");
    expect(JSON.stringify(report)).not.toContain("recover");
    expect(harness.assertHermesPortableAgentLifecycleAuthoritySpy).toHaveBeenCalledOnce();
    expect(harness.recoverNamedGatewayRuntimeSpy).not.toHaveBeenCalled();
  });

  it("renders plain Hermes portable doctor output without recovery (#9203)", async () => {
    const harness = createDoctorHarness("ollama-local", {
      portableDisposition: hermesPortableDisposition("active"),
      registryAgent: "hermes",
    });

    await expect(harness.runSandboxDoctor("alpha")).resolves.toBeUndefined();

    expect(harness.logSpy.mock.calls.flat().join("\n")).toContain(
      "Portable lifecycle: agent=Hermes; phase=active",
    );
    expect(harness.captureHostCommandSpy).not.toHaveBeenCalled();
    expect(harness.recoverNamedGatewayRuntimeSpy).not.toHaveBeenCalled();
  });

  it("releases the lifecycle lock before a failing doctor report exits (#9203)", async () => {
    const events: string[] = [];
    const harness = createDoctorHarness("ollama-local", {
      withMcpLifecycleLock: async (_sandboxName, operation) => {
        events.push("lock-enter");
        try {
          return await operation();
        } finally {
          events.push("lock-exit");
        }
      },
    });
    exitSpy.mockImplementationOnce(((code?: number) => {
      events.push(`exit-${String(code)}`);
      throw new Error(`process.exit(${String(code)})`);
    }) as never);

    await expect(harness.runSandboxDoctor("alpha")).rejects.toThrow("process.exit(1)");
    expect(events).toEqual(["lock-enter", "lock-exit", "exit-1"]);
  });

  it("rejects malformed portable receipt authority before doctor probes (#9203)", async () => {
    const harness = createDoctorHarness("ollama-local", {
      portableDisposition: new Error("invalid portable lifecycle receipt"),
    });

    await expect(
      harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true }),
    ).rejects.toThrow("invalid portable lifecycle receipt");
    expect(harness.captureOpenShellSpy).not.toHaveBeenCalled();
    expect(harness.captureHostCommandSpy).not.toHaveBeenCalled();
  });

  it.each([
    { field: "gatewayName", value: "other-gateway" },
    { field: "lifecycleGeneration", value: "other-generation" },
    { field: "lifecycleLiveIdentityFingerprint", value: "other-fingerprint" },
  ] as const)("reports Hermes portable registry disagreement in $field (#11892)", async (drift) => {
    const harness = createDoctorHarness("ollama-local", {
      portableDisposition: hermesPortableDisposition("active"),
      registryAgent: "hermes",
      registryOverrides: { [drift.field]: drift.value },
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(report).toMatchObject({
      sandbox: "alpha",
      status: "fail",
      checks: [
        {
          label: "Portable lifecycle authority",
          status: "fail",
          hint: expect.stringContaining("preserve the registry and lifecycle receipt files"),
        },
      ],
    });
    expect(harness.captureOpenShellSpy).not.toHaveBeenCalled();
    expect(harness.captureHostCommandSpy).not.toHaveBeenCalled();
  });

  it("reports an active Hermes receipt with no registry row (#11892)", async () => {
    const harness = createDoctorHarness("ollama-local", {
      portableDisposition: hermesPortableDisposition("active"),
      registryEntry: "missing",
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(report).toMatchObject({
      sandbox: "alpha",
      status: "fail",
      checks: [
        {
          label: "Portable lifecycle authority",
          status: "fail",
          detail: "Hermes portable receipt and registry authority could not be qualified",
          hint: expect.stringContaining("do not edit or recreate either file"),
        },
      ],
    });
    expect(harness.captureOpenShellSpy).not.toHaveBeenCalled();
    expect(harness.captureHostCommandSpy).not.toHaveBeenCalled();
    expect(harness.assertHermesPortableAgentLifecycleAuthoritySpy).not.toHaveBeenCalled();
  });

  it("preserves schema-4 OpenClaw doctor behavior under the lifecycle fence (#9203)", async () => {
    const harness = createDoctorHarness("ollama-local", {
      portableDisposition: { kind: "openclaw" },
    });

    await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(harness.captureOpenShellSpy).toHaveBeenCalled();
    expect(harness.captureHostCommandSpy).toHaveBeenCalled();
    expect(harness.withMcpLifecycleLockSpy).toHaveBeenCalledWith("alpha", expect.any(Function));
  });

  it("classifies publication while waiting for the doctor lifecycle fence (#9203)", async () => {
    let disposition: PortableAgentReceiptDisposition = { kind: "absent" };
    const harness = createDoctorHarness("ollama-local", {
      portableDisposition: () => disposition,
      registryAgent: "hermes",
      withMcpLifecycleLock: async (_sandboxName, operation) => {
        disposition = hermesPortableDisposition("active");
        return await operation();
      },
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(report?.checks).toEqual([
      expect.objectContaining({ detail: "agent=Hermes; phase=active" }),
      expect.objectContaining({
        detail: "receipt-qualified gateway readiness is confirmed",
      }),
    ]);
    expect(harness.captureOpenShellSpy).not.toHaveBeenCalled();
    expect(harness.captureHostCommandSpy).not.toHaveBeenCalled();
  });

  it(
    "builds a JSON report with host, gateway, sandbox, inference, messaging, and local-service checks",
    testTimeoutOptions(30_000),
    async () => {
      const harness = createDoctorHarness();

      const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

      expect(report).toMatchObject({
        schemaVersion: 1,
        sandbox: "alpha",
        status: "fail",
      });
      expect(report?.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ group: "Host", label: "Docker daemon", status: "ok" }),
          // #10223: the documented check line for a resolved gateway binding.
          expect.objectContaining({
            group: "Gateway",
            label: "Registered gateway binding",
            status: "ok",
            detail: "resolved to 'nemoclaw-19080'",
          }),
          expect.objectContaining({ group: "Gateway", label: "OpenShell status", status: "ok" }),
          expect.objectContaining({ group: "Sandbox", label: "Live sandbox", status: "ok" }),
          expect.objectContaining({
            group: "Inference",
            label: "Provider health (upstream)",
            status: "ok",
          }),
          expect.objectContaining({
            group: "Inference",
            label: "Inference route (gateway)",
            status: "fail",
          }),
          expect.objectContaining({
            group: "Sandbox",
            label: "Lifecycle registration",
            status: "ok",
          }),
          expect.objectContaining({ group: "Messaging", label: "Channels", status: "info" }),
          expect.objectContaining({ group: "Local services", label: "Ollama", status: "ok" }),
          expect.objectContaining({
            group: "Local services",
            label: "cloudflared",
            status: "ok",
          }),
        ]),
      );
      expect(exitSpy).not.toHaveBeenCalled();
      expect(harness.ollamaInventoryProbeSpy).toHaveBeenCalledOnce();
      expect(harness.logSpy).not.toHaveBeenCalled();
    },
  );

  it("does not report a registered gateway binding for an unregistered sandbox name (#10230)", async () => {
    const harness = createDoctorHarness("ollama-local", { registryEntry: "missing" });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    // resolveDoctorGatewayName falls back to the ambient default gateway for
    // an unregistered sandbox name, so the Gateway section still runs — but
    // it must not claim a registered binding that does not exist.
    expect(
      report?.checks.some(
        (check) => check.group === "Gateway" && check.label === "Registered gateway binding",
      ),
    ).toBe(false);
    expect(report?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ group: "Gateway", label: "OpenShell status", status: "ok" }),
      ]),
    );
  });

  it("fails the JSON host check for an unknown durable runtime provider", async () => {
    const harness = createDoctorHarness();
    harness.getSandboxSpy.mockReturnValue({
      name: "alpha",
      agent: "openclaw",
      model: "registry-model",
      provider: "ollama-local",
      openshellDriver: "unknown-runtime",
      openshellVersion: "0.0.72",
      nemoclawVersion: "0.0.83",
      fromDockerfile: null,
      dashboardPort: 18789,
      imageTag: "nemoclaw-openclaw:test",
      gatewayName: "nemoclaw-19080",
      gatewayPort: 19080,
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(report?.checks).toContainEqual({
      group: "Host",
      label: "Runtime provider",
      status: "fail",
      detail: "Runtime provider 'unknown-runtime' is not registered for this operation.",
      hint: "restore a supported durable runtime provider identity before retrying",
    });
  });

  it.each([
    ["high", "high"],
    [null, "endpoint-default"],
  ] as const)(
    "reports effective reasoning effort in doctor JSON (%s) (#7659)",
    async (stored, expected) => {
      const harness = createDoctorHarness("compatible-endpoint");
      harness.getSandboxSpy.mockReturnValue({
        name: "alpha",
        agent: "openclaw",
        model: "registry-model",
        provider: "compatible-endpoint",
        preferredInferenceApi: "openai-completions",
        compatibleEndpointReasoningEffort: stored,
        openshellDriver: "docker",
        openshellVersion: "0.0.72",
        nemoclawVersion: "0.0.83",
        fromDockerfile: null,
        dashboardPort: 18789,
        imageTag: "nemoclaw-openclaw:test",
        gatewayName: "nemoclaw-19080",
        gatewayPort: 19080,
      });

      const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

      expect(report?.checks).toContainEqual({
        group: "Inference",
        label: "Reasoning effort",
        status: "info",
        detail: expected,
      });
    },
  );

  it.each(["openclaw", "hermes"] as const)(
    "pins %s health to the recorded gateway and leaves serving-process health unchecked (#7003)",
    async (agent) => {
      const harness = createDoctorHarness();
      harness.loadAgentSpy.mockReturnValue({
        name: agent,
        runtime: { kind: "gateway" },
        configPaths: {
          dir: "/sandbox/.agent",
          configFile: "config.json",
          format: "json",
        },
      });
      harness.getSandboxSpy.mockReturnValue({
        name: "alpha",
        agent,
        model: "registry-model",
        provider: "ollama-local",
        openshellDriver: "docker",
        openshellVersion: "0.0.72",
        nemoclawVersion: "0.0.83",
        fromDockerfile: null,
        dashboardPort: 18789,
        imageTag: "nemoclaw-openclaw:test",
        gatewayName: "nemoclaw-19080",
        gatewayPort: 19080,
      });

      const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

      expect(harness.loadAgentSpy).toHaveBeenCalledWith(agent);
      expect(harness.probeSandboxInferenceGatewayHealthSpy).toHaveBeenCalledWith("alpha", {
        gatewayName: "nemoclaw-19080",
      });
      expect(harness.probeSandboxInferenceGatewayHealthSpy).toHaveBeenCalledOnce();
      expect(report?.checks).toContainEqual(
        expect.objectContaining({
          group: "Inference",
          label: "Serving process",
          status: "info",
          detail: "not checked — serving-process probing is not implemented",
        }),
      );
    },
  );

  it("keeps a registered provider on its recorded native route during doctor", async () => {
    const { binding } = registeredInferenceFixture(true);
    const expected = { ...binding, gatewayName: "nemoclaw-19080" };
    const harness = createDoctorHarness("native-extra", {
      registryOverrides: {
        registeredInferenceProviderAttachment: expected,
        endpointUrl: expected.endpointUrl,
        preferredInferenceApi: expected.inferenceApi,
        credentialEnv: expected.credentialEnv,
      },
    });
    const verify = vi
      .spyOn(requireDist("./inference-route-health.js"), "verifyRegisteredStatusAttachment")
      .mockResolvedValue(undefined);
    const probe = vi
      .spyOn(requireDist("./inference-invocation-probe.js"), "probeSandboxInferenceInvocation")
      .mockResolvedValue({ ok: true });
    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });
    expect(harness.captureOpenShellSpy).not.toHaveBeenCalledWith(
      expect.arrayContaining(["inference", "get"]),
      expect.anything(),
    );
    expect(harness.probeSandboxInferenceGatewayHealthSpy).not.toHaveBeenCalled();
    expect(verify).toHaveBeenCalledExactlyOnceWith({
      sandboxName: "alpha",
      gatewayName: expected.gatewayName,
      expected,
    });
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({
        nativeProvider: true,
        provider: "native-extra",
        registeredInferenceProviderAttachment: expected,
      }),
      {},
      95_000,
    );
    expect(report?.checks).toContainEqual(
      expect.objectContaining({
        label: "Inference route (registered native)",
        status: "ok",
      }),
    );
  });

  it("uses hosted attachment authority and never reads the shared gateway route", async () => {
    const receipt = {
      schemaVersion: 1,
      profileId: "nemoclaw-openai-inference-v1",
      providerName: "nemoclaw-openai-api-v1",
      providerId: "owned-id",
    };
    const harness = createDoctorHarness("openai-api", {
      registryOverrides: { nativeHostedProviderAttachment: receipt },
    });
    const health = requireDist("./inference-route-health.js");
    const invocation = requireDist("./inference-invocation-probe.js");
    const verify = vi
      .spyOn(health, "verifyNativeHostedStatusAttachment")
      .mockResolvedValue(undefined);
    const probe = vi
      .spyOn(invocation, "probeSandboxInferenceInvocation")
      .mockResolvedValue({ ok: true });
    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });
    expect(harness.captureOpenShellSpy).not.toHaveBeenCalledWith(
      expect.arrayContaining(["inference", "get"]),
      expect.anything(),
    );
    expect(harness.probeSandboxInferenceGatewayHealthSpy).not.toHaveBeenCalled();
    expect(verify).toHaveBeenCalledWith({
      sandboxName: "alpha",
      gatewayName: "nemoclaw-19080",
      expected: receipt,
    });
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({ nativeProvider: true, provider: "openai-api" }),
      {},
      95_000,
    );
    expect(report?.checks).toContainEqual(
      expect.objectContaining({ label: "Inference route (native hosted)", status: "ok" }),
    );
  });

  it("uses the recorded native NVIDIA attachment instead of an unrelated shared route", async () => {
    const receipt = {
      schemaVersion: 1,
      profileId: "nemoclaw-nvidia-inference-v1",
      providerName: "nemoclaw-nvidia-prod-v1",
      providerId: "11111111-2222-4333-8444-555555555555",
    };
    const harness = createDoctorHarness("nvidia-prod", {
      registryOverrides: { nativeNvidiaProviderAttachment: receipt },
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(harness.captureOpenShellSpy).not.toHaveBeenCalledWith(
      expect.arrayContaining(["inference", "get"]),
      expect.anything(),
    );
    expect(harness.probeSandboxInferenceGatewayHealthSpy).not.toHaveBeenCalled();
    expect(harness.verifyNativeNvidiaStatusAttachmentSpy).toHaveBeenCalledWith({
      gatewayName: "nemoclaw-19080",
      sandboxName: "alpha",
      expected: receipt,
    });
    expect(harness.probeSandboxNativeNvidiaModelsHealthSpy).toHaveBeenCalledWith("alpha", {
      gatewayName: "nemoclaw-19080",
      agentName: "openclaw",
    });
    expect(report?.checks).toContainEqual(
      expect.objectContaining({
        label: "Inference route (native NVIDIA)",
        status: "ok",
      }),
    );
  });

  it("rejects mutating --fix when JSON output was requested", async () => {
    const harness = createDoctorHarness();

    await expect(harness.runSandboxDoctor("alpha", ["--json", "--fix"])).rejects.toThrow(
      "process.exit(1)",
    );

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(harness.getSandboxSpy).not.toHaveBeenCalled();
    expect(harness.captureHostCommandSpy).not.toHaveBeenCalled();
  });

  it("does not run live or tool-scope probes when OpenShell is unavailable", async () => {
    const harness = createDoctorHarness();
    harness.resolveOpenShellSpy.mockReturnValue(null);

    await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(harness.recoverNamedGatewayRuntimeSpy).not.toHaveBeenCalled();
    expect(harness.captureOpenShellSpy).not.toHaveBeenCalled();
    expect(harness.buildToolScopeChecksSpy).not.toHaveBeenCalled();
    expect(harness.probeSandboxInferenceGatewayHealthSpy).not.toHaveBeenCalled();
  });

  it("does not run live or tool-scope probes when the named gateway is disconnected", async () => {
    const harness = createDoctorHarness();
    harness.configuredMessagingChannelsSpy.mockReturnValue(["telegram"]);
    harness.getNamedGatewayLifecycleStateSpy.mockResolvedValue({
      state: "missing_named",
      activeGateway: null,
      diagnostic: "Status: Disconnected",
      recoveryBlocked: false,
      unavailable: false,
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(harness.captureOpenShellSpy).not.toHaveBeenCalled();
    expect(harness.buildToolScopeChecksSpy).not.toHaveBeenCalled();
    expect(harness.probeSandboxInferenceGatewayHealthSpy).not.toHaveBeenCalled();
    expect(harness.executeSandboxCommandForVerificationSpy).not.toHaveBeenCalled();
    expect(report?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          group: "Inference",
          label: "Inference route (gateway)",
          status: "info",
          detail: "skipped because the sandbox is not reachable through its named gateway",
        }),
        expect.objectContaining({
          group: "Messaging",
          label: "Runtime channel registry",
          status: "info",
          detail: "skipped because the sandbox is not reachable through its named gateway",
        }),
      ]),
    );
  });

  it("reports incomplete lifecycle registration even when runtime health is otherwise readable", async () => {
    const harness = createDoctorHarness();
    harness.getSandboxSpy.mockReturnValue({
      name: "alpha",
      agent: "openclaw",
      model: "registry-model",
      provider: "ollama-local",
      gatewayName: "nemoclaw-19080",
      gatewayPort: 19080,
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(report?.checks).toContainEqual(
      expect.objectContaining({
        group: "Sandbox",
        label: "Lifecycle registration",
        status: "warn",
        detail: expect.stringContaining("openshellDriver"),
        hint: expect.stringContaining("re-register or re-onboard"),
      }),
    );
  });

  it("reports null image metadata in JSON lifecycle diagnostics", async () => {
    const harness = createDoctorHarness();
    harness.getSandboxSpy.mockReturnValue({
      name: "alpha",
      agent: "openclaw",
      model: "registry-model",
      provider: "ollama-local",
      openshellDriver: "docker",
      openshellVersion: "0.0.72",
      nemoclawVersion: "0.0.83",
      fromDockerfile: null,
      dashboardPort: 18789,
      imageTag: null,
      gatewayName: "nemoclaw-19080",
      gatewayPort: 19080,
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(report?.checks).toContainEqual(
      expect.objectContaining({
        group: "Sandbox",
        label: "Lifecycle registration",
        status: "warn",
        detail: expect.stringContaining("invalid imageTag"),
      }),
    );
    expect(
      report?.checks.find(
        (check) => check.group === "Sandbox" && check.label === "Lifecycle registration",
      )?.detail,
    ).toContain("affected: rebuild, recovery, upgrade");
  });

  it("reports an invalid stored gateway binding without running live probes", async () => {
    const harness = createDoctorHarness();
    harness.getSandboxSpy.mockReturnValue({
      name: "alpha",
      agent: "openclaw",
      model: "registry-model",
      provider: "ollama-local",
      openshellDriver: "docker",
      openshellVersion: "0.0.72",
      nemoclawVersion: "0.0.83",
      fromDockerfile: null,
      dashboardPort: 18789,
      imageTag: "nemoclaw-openclaw:test",
      gatewayName: "nemoclaw-100000",
      gatewayPort: 100_000,
    });
    harness.resolveSandboxGatewayNameSpy.mockImplementation(() => {
      throw new Error("Invalid persisted sandbox gateway binding");
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(report?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          group: "Gateway",
          label: "Registered gateway binding",
          status: "fail",
        }),
        expect.objectContaining({
          group: "Sandbox",
          label: "Lifecycle registration",
          status: "warn",
          detail: expect.stringContaining("invalid gatewayPort"),
        }),
      ]),
    );
    expect(harness.getNamedGatewayLifecycleStateSpy).not.toHaveBeenCalled();
    expect(harness.recoverNamedGatewayRuntimeSpy).not.toHaveBeenCalled();
    expect(harness.captureOpenShellSpy).not.toHaveBeenCalled();
  });

  it("keeps JSON gateway diagnostics read-only", async () => {
    const harness = createDoctorHarness();

    await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(harness.getNamedGatewayLifecycleStateSpy).toHaveBeenCalledWith("nemoclaw-19080");
    expect(harness.recoverNamedGatewayRuntimeSpy).not.toHaveBeenCalled();
  });

  it("runs live probes only after plain doctor recovers the named gateway", async () => {
    const harness = createDoctorHarness();
    harness.configuredMessagingChannelsSpy.mockReturnValue(["telegram"]);
    harness.recoverNamedGatewayRuntimeSpy.mockResolvedValue({
      before: {
        state: "missing_named",
        diagnostic: "Status: Disconnected",
        recoveryBlocked: false,
        unavailable: false,
      },
      after: {
        state: "healthy_named",
        diagnostic: "Status: Connected",
        recoveryBlocked: false,
        unavailable: false,
      },
      recovered: true,
    });
    harness.probeSandboxInferenceGatewayHealthSpy.mockResolvedValue({
      ok: true,
      endpoint: "http://127.0.0.1:19000/v1/chat/completions",
      httpStatus: 200,
      detail: "healthy",
    });

    await harness.runSandboxDoctor("alpha");

    expect(harness.recoverNamedGatewayRuntimeSpy).toHaveBeenCalledWith({
      gatewayName: "nemoclaw-19080",
    });
    expect(harness.captureOpenShellSpy).toHaveBeenCalledWith(
      ["sandbox", "list", "-g", "nemoclaw-19080"],
      expect.any(Object),
    );
    expect(harness.captureOpenShellSpy).toHaveBeenCalledWith(
      ["inference", "get", "-g", "nemoclaw-19080"],
      expect.any(Object),
    );
    expect(harness.probeSandboxInferenceGatewayHealthSpy).toHaveBeenCalledWith("alpha", {
      gatewayName: "nemoclaw-19080",
    });
    expect(harness.executeSandboxCommandForVerificationSpy).toHaveBeenCalled();
    expect(harness.buildToolScopeChecksSpy).toHaveBeenCalledWith(
      "alpha",
      "nemoclaw",
      false,
      expect.any(Object),
    );
    expect(harness.recoverNamedGatewayRuntimeSpy.mock.invocationCallOrder[0]).toBeLessThan(
      harness.captureOpenShellSpy.mock.invocationCallOrder[0],
    );
  });

  it("does not enable tool-scope repairs for plain or JSON diagnostics", async () => {
    const harness = createDoctorHarness();
    const inferenceRouteHealth = requireDist("./inference-route-health.js");
    vi.mocked(inferenceRouteHealth.probeSandboxInferenceGatewayHealth).mockResolvedValue({
      ok: true,
      endpoint: "http://127.0.0.1:19000/v1/chat/completions",
      httpStatus: 200,
      detail: "healthy",
    });

    await harness.runSandboxDoctor("alpha");
    await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(harness.buildToolScopeChecksSpy).toHaveBeenCalledTimes(2);
    expect(harness.buildToolScopeChecksSpy.mock.calls.map((call) => call[2])).toEqual([
      false,
      false,
    ]);
  });

  it("skips gateway-specific and OpenClaw checks for terminal agents", async () => {
    const harness = createDoctorHarness();
    harness.getSandboxSpy.mockReturnValue({
      name: "alpha",
      agent: "langchain-deepagents-code",
      model: "registry-model",
      provider: "ollama-local",
      openshellDriver: "docker",
      gatewayName: "nemoclaw-19080",
      gatewayPort: 19080,
    });
    harness.loadAgentSpy.mockReturnValue({
      name: "langchain-deepagents-code",
      runtime: { kind: "terminal", interactive_command: "deepagents" },
      configPaths: {
        dir: "/sandbox/.deepagents",
        configFile: "config.json",
        format: "json",
      },
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(harness.buildToolScopeChecksSpy).not.toHaveBeenCalled();
    expect(report?.checks).not.toContainEqual(
      expect.objectContaining({ group: "Inference", label: "Serving process" }),
    );
    expect(report?.checks).not.toContainEqual(
      expect.objectContaining({
        group: "Sandbox",
        label: "Lifecycle registration",
        detail: expect.stringContaining("dashboardPort"),
      }),
    );
  });

  it("appends the local gateway result without mutating provider health", async () => {
    const harness = createDoctorHarness();
    const providerHealth = {
      ok: true,
      probed: true,
      providerLabel: "Ollama",
      endpoint: "http://127.0.0.1:11434/v1/chat/completions",
      detail: "healthy",
    };
    harness.healthProbeSpy.mockReturnValue(providerHealth);

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(providerHealth).not.toHaveProperty("subprobes");
    expect(report?.checks).toContainEqual(
      expect.objectContaining({
        group: "Inference",
        label: "Inference route (gateway)",
      }),
    );
  });

  it("reports agent definition failures instead of hiding the runtime channel check", async () => {
    const harness = createDoctorHarness();
    harness.configuredMessagingChannelsSpy.mockReturnValue(["telegram"]);
    harness.loadAgentSpy.mockImplementation(() => {
      throw new Error("agent definition is invalid");
    });

    const report = await harness.runSandboxDoctor("alpha", ["--json"], { quietJson: true });

    expect(report?.checks).toContainEqual(
      expect.objectContaining({
        group: "Messaging",
        label: "Runtime channel registry",
        status: "warn",
        detail: "unable to resolve agent config paths: agent definition is invalid",
      }),
    );
  });
});
