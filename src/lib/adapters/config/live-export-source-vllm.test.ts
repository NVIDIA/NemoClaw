// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  raw,
  mockSupportedLiveSource,
  exportLiveSource,
  expectExportRefusal,
} from "../../../../test/support/config-export-harness";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import YAML from "yaml";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import { runConfigExport } from "../../actions/config/export";
import { V1_RELEASE_PINS as latestRelease } from "../../../../test/fixtures/v1-config-consumer/v0.1.2-image-pins";
import { MessagingSetupApplier } from "../../messaging/applier/setup-applier";
import {
  parseNemoClawConfigDocumentName,
  EXPORTED_VLLM_PROFILE_ID,
  type ImmutableImageReference,
  parseNemoClawConfigDocumentUid,
} from "../../config/model";
import { observeManagedVllmForExport } from "../../inference/serving/vllm-export-runtime";
import { loadServingCatalog } from "../../inference/serving/catalog-loader";
import { servingProfileProvenance } from "../../inference/serving/profile-provenance";
import { applyVllmRuntimeContextWindow } from "../../inference/vllm-runtime-context";
import { resolveManagedStartupInferenceRoute } from "../../inference/gateway/route-contract";
import {
  UnsupportedExportSourceError,
  type ObservedManagedVllmRuntime,
} from "../../domain/config/export-evidence";
import { buildManagedStartupProfile } from "../../onboard/managed-startup/profile-builder";
import type { ManagedStartupProfileBuilderInput } from "../../onboard/managed-startup/profile-builder";
import { getSandboxEntryInference } from "../../state/registry-entry-view";
import { load as loadRegistry } from "../../state/registry/persistence";
import type { SandboxEntry } from "../../state/registry/types";
import { observeStableExportSource } from "../../actions/config/observe-export-source";
import { dockerContainerInspectFormat, inspectDockerSandboxIdentities } from "../docker/inspect";
import { captureSanitizedResolvedOpenshell } from "../openshell/sanitized-capture";
import { createLiveExportSnapshotReader } from "./live-export-source";
import { lookupV1ImagePins } from "./v1-release-pins";
import {
  braveProvider,
  readFailureCanary,
  startupInput,
  entry,
  inventory,
} from "./live-export-source-test-fixture";
import { hermesImageRef, hermesProfileInput } from "../../domain/config/export-source-test-fixture";
import { managedBraveProfile } from "../../../../test/fixtures/openshell-provider-profile";

vi.mock("../docker/inspect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../docker/inspect")>()),
  dockerContainerInspectFormat: vi.fn(),
  inspectDockerSandboxIdentities: vi.fn(),
}));

const latestV1Release = async () => latestRelease.release;

const STATION_PRESET = "vllm.dgx-station-gb300.single.nemotron-3.5-super-vl-120b-a12b-nvfp4";

function mockManagedVllmSource(
  environmentOverrides: NodeJS.ProcessEnv = {},
  webSearch: ManagedStartupProfileBuilderInput["webSearch"] = null,
  toolDisclosure: ManagedStartupProfileBuilderInput["toolDisclosure"] = "progressive",
  station = false,
  agent: "openclaw" | "hermes" = "openclaw",
) {
  const hermes = agent === "hermes";
  const sandboxImageRef = hermes ? hermesImageRef : entry.imageTag;
  const catalog = loadServingCatalog();
  const provenance = servingProfileProvenance(
    catalog,
    station ? STATION_PRESET : EXPORTED_VLLM_PROFILE_ID,
  );
  const recipe = catalog.recipes.find(({ metadata }) => metadata.id === provenance.recipe.id)!;
  const model = recipe.spec.model.servedName!;
  const runtimeImage = provenance.runtimeImage as ImmutableImageReference;
  const inference = resolveManagedStartupInferenceRoute(
    agent,
    "vllm-local",
    model,
    "openai-completions",
  );
  const environment: NodeJS.ProcessEnv = {};
  const contextTokens = station ? 49152 : 65536;
  // This is the onboarding projection of the managed server's /v1/models response.
  applyVllmRuntimeContextWindow({ data: [{ id: model, max_model_len: contextTokens }] }, model, {
    env: environment,
    logger: { log: vi.fn(), warn: vi.fn() },
  });
  Object.assign(environment, environmentOverrides);
  const built = buildManagedStartupProfile({
    ...startupInput,
    agent,
    dashboard: hermes ? hermesProfileInput().dashboard : startupInput.dashboard,
    inference: {
      routeProvider: inference.providerKey,
      upstreamProvider: "vllm-local",
      model,
      routedBaseUrl: inference.inferenceBaseUrl,
      upstreamEndpointUrl: null,
      api: "openai-completions",
      primaryModelRef: hermes ? null : inference.primaryModelRef,
      compatibility: hermes ? null : (inference.inferenceCompat ?? {}),
    },
    webSearch,
    toolDisclosure,
    environment,
  });
  const source: SandboxEntry = {
    ...entry,
    agent,
    imageTag: sandboxImageRef,
    ...(hermes ? { hermesApiPort: 8642 } : {}),
    messaging: { schemaVersion: 1, plan: MessagingSetupApplier.emptyPlan(entry.name, agent) },
    provider: "vllm-local",
    model,
    endpointUrl: "http://host.openshell.internal:18000/v1",
    credentialEnv: null,
    servingProfileProvenance: provenance,
    toolDisclosure,
    webSearchEnabled: webSearch !== null,
    webSearchProvider: webSearch?.provider ?? null,
    workload: {
      ...entry.workload!,
      reference: sandboxImageRef,
      encodedProfile: built.encodedProfile,
      startupProfileSha256: built.startupProfileSha256,
    } as SandboxEntry["workload"],
  };
  const observed: ObservedManagedVllmRuntime = {
    containerId: "a".repeat(64),
    imageId: `sha256:${"b".repeat(64)}`,
    networkId: "c".repeat(64),
    startedAt: "2026-09-10T12:00:00Z",
    serving: {
      backend: "vllm",
      authentication: "bearer",
      catalogDigest: provenance.catalogDigest,
      profile: { id: provenance.preset.id, digest: provenance.preset.digest },
      recipe: { id: provenance.recipe.id, digest: provenance.recipe.digest },
      model: { ...provenance.model, servedName: model },
      runtime: { image: { ref: runtimeImage } },
      hostPort: 18000,
      hardware: station
        ? { platform: "station", architecture: "arm64" }
        : {
            platform: "linux",
            architecture: "amd64",
            gpuName: "NVIDIA RTX PRO 6000 Blackwell Server Edition",
            minGpuMemoryBytes: 96_000_000_000,
          },
      container: { ipc: "host", sharedMemoryGiB: 32, ...(station ? { gpuDevices: ["0"] } : {}) },
      settings: {
        contextTokens,
        maxSequences: 1,
        batchTokens: station ? 8192 : 4096,
        startupTimeoutSeconds: station ? 3600 : 1800,
        speculativeTokens: station ? 3 : 0,
        mambaBackend: "flashinfer",
        enforceEager: false,
        toolParser: station ? "hermes" : "qwen3_coder",
        reasoningParser: "nemotron_v3",
        gpuMemoryUtilization: station ? 0.85 : 0.75,
      },
      modelBytes: station ? 75_063_319_581 : 21_561_882_284,
      unmappedArguments: station
        ? ["--limit-mm-per-prompt", "--chat-template", "--allowed-media-domains"]
        : [],
      ...(station ? { mediaLimits: { image: 8, video: 0 } } : {}),
    },
  };
  mockSupportedLiveSource(3, 3, source);
  vi.mocked(observeManagedVllmForExport).mockReturnValue(observed);
  vi.mocked(getSandboxEntryInference).mockReturnValue({
    kind: "configured",
    provider: "vllm-local",
    model,
  });
  vi.mocked(captureSanitizedResolvedOpenshell).mockReturnValue({
    status: 0,
    output: `Gateway inference:\n  Provider: vllm-local\n  Model: ${model}\n`,
  });
  const liveSandbox = inventory();
  Object.assign(liveSandbox.sandbox.spec, {
    providers: ["vllm-local"],
    template: { image: sandboxImageRef },
  });
  raw.getSandbox.mockResolvedValue(liveSandbox);
  const credentials = { NEMOCLAW_VLLM_LOCAL_TOKEN: readFailureCanary };
  const localProvider = {
    metadata: {
      id: "provider-id",
      name: "vllm-local",
      workspace: "default",
      resourceVersion: 8n,
    },
    type: "openai",
    credentials,
    config: { OPENAI_BASE_URL: source.endpointUrl },
    // `openshell provider create` binds the selected workspace explicitly.
    profileWorkspace: "default",
  };
  raw.getProvider.mockResolvedValue({
    provider: localProvider,
  });
  raw.getProviderProfile.mockImplementation(async () => {
    throw new Error(readFailureCanary);
  });
  return { source, observed, localProvider };
}

describe("managed vLLM export pipeline", () => {
  it.each([
    { count: 1, names: ["researcher"] },
    { count: 2, names: ["researcher", "reviewer"] },
    { count: 128, names: Array.from({ length: 128 }, (_, index) => `reader-${index}`) },
  ])(
    "refuses all $count fixed-profile secondaries that current v1 cannot represent (#11859, #12012)",
    async ({ names }) => {
      mockManagedVllmSource({
        NEMOCLAW_EXTRA_AGENTS_JSON: JSON.stringify(
          names.map((id) => ({ id, tools: { allow: ["read"] } })),
        ),
      });
      const output = vi.fn(async (_value: string) => {});
      const publish = vi.fn();
      const result = await runConfigExport(
        {
          sandboxName: "alpha",
          documentName: parseNemoClawConfigDocumentName("alpha"),
          target: { kind: "stdout" },
        },
        {
          observe: (name) => observeStableExportSource(name, createLiveExportSnapshotReader()),
          createDocumentUid: () =>
            parseNemoClawConfigDocumentUid("123e4567-e89b-42d3-a456-426614174000"),
          publish,
          writeStdout: output,
        },
      );
      expect(result).toMatchObject({
        ok: false,
        failure: {
          kind: "observation",
          findings: [
            expect.objectContaining({
              field: "spec.sandboxes[].agent",
              category: "unsupported",
              diagnostic:
                "V1alpha1 export does not support an OpenClaw sandbox with secondary agents.",
            }),
          ],
        },
      });
      expect(output).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it("exports direct tools, managed vLLM, Brave and retained OTLP with qualified profile bindings", async () => {
    mockManagedVllmSource(
      {
        NEMOCLAW_OPENCLAW_OTEL: "1",
        NEMOCLAW_OPENCLAW_OTEL_ENDPOINT: "http://host.openshell.internal:4318",
        NEMOCLAW_OPENCLAW_OTEL_SERVICE_NAME: "research-assistant",
        NEMOCLAW_OPENCLAW_OTEL_SAMPLE_RATE: "0.5",
      },
      { fetchEnabled: true, provider: "brave" },
      "direct",
    );
    const search = braveProvider();
    const readManagedProvider = raw.getProvider.getMockImplementation()!;
    const readManagedProfile = raw.getProviderProfile.getMockImplementation()!;
    raw.getProvider.mockImplementation(async (request: { name: string }) =>
      request.name === "alpha-brave-search"
        ? { provider: search.provider }
        : readManagedProvider(request),
    );
    raw.getProviderProfile.mockImplementation(async (request: { id: string }) =>
      request.id === "brave" ? { profile: managedBraveProfile() } : readManagedProfile(request),
    );
    const liveSandbox = inventory();
    Object.assign(liveSandbox.sandbox.spec, { providers: ["vllm-local", "alpha-brave-search"] });
    raw.getSandbox.mockResolvedValue(liveSandbox);
    const { result, writeStdout, publish } = await exportLiveSource();
    expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
    const document = asExportedConfig(YAML.parse(writeStdout.mock.calls[0]![0]));
    expect(document.spec.services?.vllm).toMatchObject({
      kind: "vllm",
      image: `REPLACE-ME@sha256:${"0".repeat(64)}`,
      serving: { speculativeTokens: 0 },
    });
    expect(writeStdout.mock.calls[0]![0]).toContain("\n# placeholder services.vllm.image: ");
    expect(document.spec.integrations).toEqual({
      "brave-search": expect.objectContaining({
        kind: "api",
        endpoints: ["https://api.search.brave.com"],
        credential: { env: "BRAVE_API_KEY" },
      }),
    });
    // OTLP settings and tool disclosure have no confirmed v1 equivalent, so they are not exported.
    expect(document.spec.sandboxes.alpha!.harness).not.toHaveProperty("observability");
    expect(document.spec.sandboxes.alpha!.agent).not.toHaveProperty("tools");
    expect(document.spec.sandboxes.alpha!.agent).toMatchObject({
      integrationRefs: ["brave-search"],
    });
    expect(search.readCredential).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    { hardware: "ARM64 Station", station: true, pins: latestRelease, v1Release: undefined },
    {
      hardware: "AMD64 Docker",
      station: false,
      pins: latestRelease,
      v1Release: latestRelease.release,
    },
  ])(
    "exports the selected release's vLLM image on $hardware",
    async ({ station, pins, v1Release }) => {
      mockManagedVllmSource({}, null, "progressive", station);
      const fetchPins = vi.fn(async () => Response.json(pins));
      vi.stubGlobal("fetch", fetchPins);
      try {
        const { result, writeStdout } = await exportLiveSource({
          v1Release,
          lookupV1ImagePins,
          latestV1Release,
        });
        expect(result).toMatchObject({ ok: true });
        const yaml = writeStdout.mock.calls[0]![0];
        const document = asExportedConfig(YAML.parse(yaml));
        expect(document.spec.services?.vllm).toMatchObject({ image: pins.components.vllm.image });
        expect(document.spec.sandboxes.alpha?.image.ref).toBe(
          pins.agentImages.find(({ adapters }) => adapters.includes("nvidia.fabric.openclaw"))
            ?.reference,
        );
        expect(yaml).toContain(`# release tag="${pins.release}"`);
        expect(yaml).not.toContain("# placeholder services.vllm.image");
        expect(fetchPins).toHaveBeenCalledExactlyOnceWith(
          `https://github.com/NVIDIA/NemoClaw/releases/download/${pins.release}/version-pins.json`,
          expect.objectContaining({ credentials: "omit" }),
        );
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    {
      label: "default",
      v1Release: undefined,
      outcome: { ok: true },
      writes: [[expect.stringContaining("# placeholder services.vllm.image:")]],
    },
    {
      label: "explicit",
      v1Release: latestRelease.release,
      outcome: {
        ok: false,
        failure: {
          kind: "release-vllm-image",
          release: latestRelease.release,
          category: "no-suitable-pin",
        },
      },
      writes: [],
    },
  ])(
    "handles a missing vLLM image pin for the $label release",
    async ({ v1Release, outcome, writes }) => {
      mockManagedVllmSource();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ ...latestRelease, components: {} })),
      );
      try {
        const { result, writeStdout } = await exportLiveSource({
          v1Release,
          lookupV1ImagePins,
          latestV1Release,
        });
        expect(result).toMatchObject(outcome);
        expect(writeStdout.mock.calls).toEqual(writes);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("lets v1 create the key of a model that Classic runs without one (#15307)", async () => {
    const { source, observed } = mockManagedVllmSource({}, null, "progressive", true);
    // Classic records a serving profile only when the user selects one.
    delete source.servingProfileProvenance;
    vi.mocked(observeManagedVllmForExport).mockReturnValue({
      ...observed,
      serving: { ...observed.serving, authentication: "none" },
    });
    const { result, writeStdout } = await exportLiveSource();
    expect(result).toMatchObject({ ok: true });
    const yaml = writeStdout.mock.calls[0]![0];
    expect(asExportedConfig(YAML.parse(yaml)).spec.services?.vllm).toMatchObject({
      authentication: "bearer",
      hardware: { profile: "dgx-station" },
    });
    expect(yaml).toContain('# changed services.vllm.authentication before="none" after="bearer":');
    expect(yaml).not.toContain(readFailureCanary);
  });

  it("exports the vLLM deployment and default sandbox GPU of a Hermes sandbox (#15307)", async () => {
    const { source } = mockManagedVllmSource({}, null, "progressive", false, "hermes");
    // Onboarding turns the sandbox GPU on by default when the host has an NVIDIA GPU.
    Object.assign(source, { sandboxGpuEnabled: true, sandboxGpuDevice: null });
    const { result, writeStdout } = await exportLiveSource();
    expect(result).toMatchObject({ ok: true });
    const { spec } = asExportedConfig(YAML.parse(writeStdout.mock.calls[0]![0]));
    expect(spec.services?.vllm).toMatchObject({ kind: "vllm", authentication: "bearer" });
    expect(spec.sandboxes.alpha).toMatchObject({
      gpus: 1,
      harness: { kind: "nvidia.fabric.hermes" },
    });
  });

  it("exports the same YAML when Classic built the Station sandbox image locally (#15307)", async () => {
    const context = { NEMOCLAW_CONTEXT_WINDOW: "262144" };
    const { source } = mockManagedVllmSource(context, null, "progressive", true, "hermes");
    const published = await exportLiveSource();
    const reference = "nemoclaw-sandbox-local:alpha-1798604054365";
    const { sandbox } = inventory();
    Object.assign(source, {
      imageTag: reference,
      workload: { schemaVersion: 1, kind: "legacy-dockerfile", reference, shared: false },
    });
    Object.assign(sandbox.spec, { providers: ["vllm-local"], template: { image: reference } });
    raw.getSandbox.mockResolvedValue({ sandbox });
    vi.mocked(inspectDockerSandboxIdentities).mockReturnValue({
      status: "observed",
      rows: [
        {
          id: "d".repeat(64),
          managedBy: "openshell",
          workspace: "default",
          sandboxId: sandbox.metadata.id,
        },
      ],
      malformedRows: 0,
    });
    vi.mocked(dockerContainerInspectFormat).mockReturnValue('"NEMOCLAW_CONTEXT_WINDOW=262144"\n');
    const local = await exportLiveSource();
    expect(local.result).toMatchObject({ ok: true });
    const spec = (exported: typeof local) =>
      asExportedConfig(YAML.parse(exported.writeStdout.mock.calls[0]![0])).spec;
    expect(spec(local)).toEqual(spec(published));
    expect(spec(local).services?.vllm).toMatchObject({ hardware: { profile: "dgx-station" } });
    expect(local.writeStdout.mock.calls[0]![0]).not.toContain(reference);
  });

  it.each([
    ["openclaw", "131072"],
    ["hermes", undefined],
  ] as const)(
    "takes the context from the vLLM server when a rebuilt %s sandbox recorded %s (#15307)",
    async (agent, contextWindow) => {
      // A rebuild from a locally built image does not record the server's context again.
      const recorded = { NEMOCLAW_CONTEXT_WINDOW: contextWindow };
      mockManagedVllmSource(recorded, null, "progressive", false, agent);
      const { result, writeStdout } = await exportLiveSource();
      expect(result).toMatchObject({ ok: true });
      const { spec } = asExportedConfig(YAML.parse(writeStdout.mock.calls[0]![0]));
      expect(spec.services?.vllm).toMatchObject({ serving: { contextTokens: 65536 } });
    },
  );

  it("exports receipt-bound ARM64 vLLM settings and reports changed serving options", async () => {
    const { source } = mockManagedVllmSource({}, null, "progressive", true);
    const { result, writeStdout } = await exportLiveSource();
    expect(result).toMatchObject({ ok: true });
    const yaml = writeStdout.mock.calls[0]![0];
    const document = asExportedConfig(YAML.parse(yaml));
    expect(document.spec.services?.vllm).toMatchObject({
      kind: "vllm",
      hardware: { profile: "dgx-station", minGpuMemoryBytes: 85 * 2 ** 30 },
      memory: { gpuMemoryUtilization: 0.85 },
      container: { gpuDevices: ["0"] },
      model: {
        repository: source.servingProfileProvenance?.model.id,
        revision: source.servingProfileProvenance?.model.revision,
      },
      serving: {
        modelName: source.model,
        port: 18000,
        contextTokens: 49152,
        batchTokens: 4096,
        speculativeTokens: 0,
        toolParser: "hermes",
      },
    });
    expect(document.spec.inferenceProviders["managed-vllm"]).toMatchObject({ serviceRef: "vllm" });
    expect(yaml).toContain(
      '# changed services.vllm.serving.batchTokens before="8192" after="4096":',
    );
    expect(yaml).toContain(
      '# changed services.vllm.serving.speculativeTokens before="3" after="0":',
    );
    expect(yaml).toContain("# omitted services.vllm.serving.--chat-template:");
    expect(yaml).toContain(
      '# omitted services.vllm.serving.--limit-mm-per-prompt value={"image":8,"video":0}:',
    );
    expect(yaml).not.toContain(readFailureCanary);
  });

  it.each([
    {
      label: "execution",
      environment: { NEMOCLAW_AGENT_TIMEOUT: "900", NEMOCLAW_AGENT_HEARTBEAT_EVERY: "5m" },
      timeoutSeconds: 900,
      maxTokens: 4096,
    },
    {
      label: "tuning with execution",
      environment: {
        NEMOCLAW_AGENT_TIMEOUT: "900",
        NEMOCLAW_AGENT_HEARTBEAT_EVERY: "5m",
        NEMOCLAW_MAX_TOKENS: "8192",
        NEMOCLAW_REASONING: "true",
        NEMOCLAW_REASONING_EFFORT: "high",
      },
      timeoutSeconds: 900,
      maxTokens: 8192,
    },
    { label: "defaults", environment: {}, timeoutSeconds: 600, maxTokens: 4096 },
    {
      label: "explicit defaults and disabled heartbeat",
      environment: {
        NEMOCLAW_AGENT_TIMEOUT: "600",
        NEMOCLAW_AGENT_HEARTBEAT_EVERY: "0m",
        NEMOCLAW_REASONING: "false",
        NEMOCLAW_REASONING_EFFORT: "default",
      },
      timeoutSeconds: 600,
      maxTokens: 4096,
    },
    {
      label: "tuning with reasoning disabled",
      environment: { NEMOCLAW_MAX_TOKENS: "8192", NEMOCLAW_REASONING: "false" },
      timeoutSeconds: 600,
      maxTokens: 8192,
    },
  ])(
    "exports retained $label with the fixed managed deployment (#11855, #11856)",
    async ({ environment, timeoutSeconds, maxTokens }) => {
      mockManagedVllmSource(environment);
      vi.stubEnv("NEMOCLAW_AGENT_TIMEOUT", "1200");
      vi.stubEnv("NEMOCLAW_AGENT_HEARTBEAT_EVERY", "1h");
      vi.stubEnv("NEMOCLAW_MAX_TOKENS", "42");
      vi.stubEnv("NEMOCLAW_REASONING", "true");
      const { result, writeStdout, publish } = await exportLiveSource();
      expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
      const document = asExportedConfig(YAML.parse(writeStdout.mock.calls[0]![0]));
      // v1 keeps the timeout and maxTokens; heartbeat, reasoning and context window are reported.
      expect(document.spec.sandboxes.alpha!.harness.runtime).toEqual({
        timeout_seconds: timeoutSeconds,
      });
      expect(document.spec.sandboxes.alpha!.agent.inference.routes[0]!.overrides).toEqual({
        model: "nvidia-nemotron-3.5-lightning-30b-a3b-nvfp4",
        maxTokens,
      });
      expect(document.spec.services?.vllm).toMatchObject({
        kind: "vllm",
        image: `REPLACE-ME@sha256:${"0".repeat(64)}`,
      });
      expect(raw.getProviderProfile).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it("qualifies the fixed vLLM runtime when the registry omits profile provenance", async () => {
    const fixture = mockManagedVllmSource();
    const source: SandboxEntry = { ...fixture.source };
    delete source.servingProfileProvenance;
    vi.mocked(loadRegistry).mockReturnValue({
      sandboxes: { alpha: source },
      defaultSandbox: null,
    });

    await expect(createLiveExportSnapshotReader().read("alpha")).resolves.toMatchObject({
      kind: "observed",
      inference: {
        provider: "vllm-local",
        credentialEnv: null,
        endpointEvidence: {
          provider: { name: "vllm-local", workspace: "default" },
          source: { kind: "provider-config", key: "OPENAI_BASE_URL" },
        },
      },
    });
    expect(observeManagedVllmForExport).toHaveBeenCalledWith(undefined);
    expect(raw.getProviderProfile).not.toHaveBeenCalled();
  });

  it.each([
    ["agentConfig", { agentTimeoutSeconds: 0 }],
    ["agentConfig", { agentTimeoutSeconds: 1.5 }],
    ["agentConfig", { heartbeatEvery: "5m\n" }],
    ["agentConfig", { heartbeatEvery: "1".repeat(256) + "m" }],
    ["agentConfig", { minimalBootstrap: true }],
    ["tuning", { maxTokens: 0 }],
    ["tuning", { maxTokens: 1_000_000_001 }],
    ["tuning", { reasoning: null }],
    ["tuning", { reasoningEffort: "credential-canary-value" }],
    ["tuning", { unexpected: "credential-canary-value" }],
    ["inference", { model: "another-model" }],
  ] as const)(
    "refuses invalid or conflicting retained %s settings %j (#11855, #11856)",
    async (field, change) => {
      const f = mockManagedVllmSource({
        NEMOCLAW_AGENT_TIMEOUT: "900",
        NEMOCLAW_MAX_TOKENS: "8192",
      });
      const workload = f.source.workload as typeof entry.workload;
      expect(workload.kind).toBe("managed-image");
      const profile = JSON.parse(
        Buffer.from(workload.encodedProfile, "base64url").toString("utf8"),
      ) as Record<string, Record<string, unknown>>;
      Object.assign(profile[field]!, change);
      const encodedProfile = Buffer.from(JSON.stringify(profile)).toString("base64url");
      vi.mocked(loadRegistry).mockReturnValue({
        sandboxes: {
          alpha: {
            ...f.source,
            workload: {
              ...workload,
              encodedProfile,
              startupProfileSha256: createHash("sha256").update(encodedProfile).digest("hex"),
            },
          },
        },
        defaultSandbox: null,
      });
      const exported = await exportLiveSource();
      expect(exported.result).toMatchObject({ ok: false, failure: { kind: "observation" } });
      expect(exported.writeStdout).not.toHaveBeenCalled();
      expect(exported.publish).not.toHaveBeenCalled();
      expect(JSON.stringify(exported.result)).not.toContain(readFailureCanary);
    },
  );

  it.each([
    { workload: undefined },
    { lifecycleLiveIdentityFingerprint: "f".repeat(64) },
    { compatibleEndpointReasoning: "false" },
    { model: "another-model" },
  ] as const)(
    "refuses incomplete or conflicting deployment evidence %j (#11855, #11856)",
    async (change) => {
      const f = mockManagedVllmSource({
        NEMOCLAW_AGENT_TIMEOUT: "900",
        NEMOCLAW_MAX_TOKENS: "8192",
        NEMOCLAW_REASONING: "true",
      });
      vi.mocked(loadRegistry).mockReturnValue({
        sandboxes: { alpha: { ...f.source, ...change } },
        defaultSandbox: null,
      });
      const exported = await exportLiveSource();
      expect(exported.result).toMatchObject({ ok: false, failure: { kind: "observation" } });
      expect(exported.writeStdout).not.toHaveBeenCalled();
      expect(exported.publish).not.toHaveBeenCalled();
    },
  );

  it("detects managed container restart between complete snapshots", async () => {
    const f = mockManagedVllmSource({ NEMOCLAW_AGENT_TIMEOUT: "900", NEMOCLAW_MAX_TOKENS: "8192" });
    let revision = 0;
    vi.mocked(observeManagedVllmForExport).mockImplementation(() => ({
      ...f.observed,
      startedAt: String(revision++),
    }));
    expectExportRefusal(await exportLiveSource(), { category: "unstable-source" });
  });

  it("rejects a cross-workspace OpenAI profile binding without reading the profile", async () => {
    const { localProvider } = mockManagedVllmSource();
    Object.assign(localProvider, { profileWorkspace: "other-workspace" });
    raw.getProviderProfile.mockResolvedValue({
      profile: {
        id: "openai",
        source: "user",
        scope: "workspace",
        resourceVersion: 4n,
        credentials: [],
        endpoints: [{ host: "unexpected.example", port: 443 }],
        binaries: [],
        inferenceCapable: true,
      },
    });
    expect(await createLiveExportSnapshotReader().read("alpha")).toEqual({
      kind: "read-failed",
      stage: "provider-metadata",
    });
    expect(raw.getProviderProfile).not.toHaveBeenCalled();
  });

  it("refuses endpoint drift from the verified managed runtime", async () => {
    const { source, localProvider } = mockManagedVllmSource();
    const endpointUrl = "http://host.openshell.internal:18001/v1";
    vi.mocked(loadRegistry).mockReturnValue({
      sandboxes: { alpha: { ...source, endpointUrl } },
      defaultSandbox: null,
    });
    Object.assign(localProvider.config, { OPENAI_BASE_URL: endpointUrl });

    expectExportRefusal(await exportLiveSource(), { category: "missing-provenance" });
  });

  it("detects direct provider revision changes", async () => {
    const { localProvider } = mockManagedVllmSource();
    let revision = 8n;
    raw.getProvider.mockImplementation(async () => ({
      provider: {
        ...localProvider,
        metadata: { ...localProvider.metadata, resourceVersion: revision++ },
      },
    }));
    expect(
      await observeStableExportSource("alpha", createLiveExportSnapshotReader()),
    ).toMatchObject({
      ok: false,
      attempts: 2,
      findings: [expect.objectContaining({ category: "unstable-source" })],
    });
    expect(raw.getProviderProfile).not.toHaveBeenCalled();
  });

  it("refuses a GPU that v1 has no hardware profile for", async () => {
    const f = mockManagedVllmSource();
    const { serving } = f.observed;
    vi.mocked(observeManagedVllmForExport).mockReturnValue({
      ...f.observed,
      serving: { ...serving, hardware: { ...serving.hardware, gpuName: "NVIDIA B200" } },
    });
    const exported = await exportLiveSource();
    expect(exported.result).toMatchObject({
      ok: false,
      failure: {
        findings: [
          {
            category: "unsupported",
            diagnostic: "v1 has no hardware profile for this GPU: NVIDIA B200.",
          },
        ],
      },
    });
    expect(exported.writeStdout).not.toHaveBeenCalled();
  });

  it("shows why v1 cannot run the vLLM deployment", async () => {
    mockManagedVllmSource();
    vi.mocked(observeManagedVllmForExport).mockImplementation(() => {
      throw new UnsupportedExportSourceError("This vLLM model runs across two machines.");
    });
    const exported = await exportLiveSource();
    expect(exported.result).toMatchObject({
      ok: false,
      failure: {
        findings: [
          { category: "unsupported", diagnostic: "This vLLM model runs across two machines." },
        ],
      },
    });
    expect(exported.writeStdout).not.toHaveBeenCalled();
  });

  it("contains runtime failures before provider metadata or publication", async () => {
    mockManagedVllmSource();
    vi.mocked(observeManagedVllmForExport).mockImplementation(() => {
      throw new Error(readFailureCanary);
    });
    expect(await createLiveExportSnapshotReader().read("alpha")).toEqual({
      kind: "read-failed",
      stage: "managed-serving",
    });
    expect(raw.getProvider).not.toHaveBeenCalled();
  });
});
