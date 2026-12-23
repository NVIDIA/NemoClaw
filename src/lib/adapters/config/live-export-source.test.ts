// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  raw,
  mockSupportedLiveSource,
  exportLiveSource,
  expectExportRefusal,
} from "../../../../test/support/config-export-harness";
import fs from "node:fs";
import {
  HOSTED_NATIVE_PROVIDERS,
  type HostedProviderDefinition,
} from "../../inference/native-provider/hosted";
import { nativeProviderLifecycle } from "../../inference/native-provider";
import { BEDROCK_RUNTIME_ADAPTER_OPENAI_BASE_URL } from "../../inference/bedrock-runtime";
import {
  customNativeProvider,
  boundCustomNativeProfile,
} from "../../inference/native-provider/custom";
import { parseCheckedInProviderProfileContract } from "../openshell/provider-profile";
import { resolveManagedStartupInferenceRoute } from "../../inference/gateway/route-contract";
import { getSandboxEntryInference } from "../../state/registry-entry-view";
import { createHash } from "node:crypto";
import { assert, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import {
  managedBraveProfile,
  managedTavilyProfile,
} from "../../../../test/fixtures/openshell-provider-profile";
import { runConfigExport } from "../../actions/config/export";
import {
  parseNemoClawConfigDocumentName,
  parseNemoClawConfigDocumentUid,
} from "../../config/model";
import { asExportedConfig } from "../../../../test/support/config-export-document";

import { resolveGatewayStateDirForPort } from "../../onboard/gateway/state-dir";
import { buildManagedStartupProfile } from "../../onboard/managed-startup/profile-builder";
import { encodeManagedStartupProfile } from "../../onboard/managed-startup/profile";
import { load as loadRegistry } from "../../state/registry/persistence";
import type { SandboxEntry } from "../../state/registry/types";
import { observeStableExportSource } from "../../actions/config/observe-export-source";
import { captureSanitizedResolvedOpenshell } from "../openshell/sanitized-capture";
import { createLiveExportSnapshotReader } from "./live-export-source";
import {
  endpoint,
  readFailureCanary,
  imageRef,
  startupInput,
  startup,
  entry,
  inventory,
  legacySharedNvidiaProvider,
  provider,
  configuration,
  nativeNvidiaEntry,
  nativeNvidiaProvider,
  nativeNvidiaProfile,
  telemetryEntry,
  dashboardSource,
  braveProvider,
} from "./live-export-source-test-fixture";

function mockSearchLiveSource(
  searchProvider: "brave" | "tavily",
  agent: "openclaw" | "hermes" = "openclaw",
) {
  const runtimeImage =
    agent === "hermes" ? imageRef.replace("openclaw-sandbox", "hermes-sandbox") : imageRef;
  const built = buildManagedStartupProfile({
    ...startupInput,
    agent,
    ...(agent === "hermes"
      ? ({
          inference: { ...startupInput.inference, primaryModelRef: null, compatibility: null },
          dashboard: {
            agent: "hermes",
            mode: "disabled",
            url: "http://127.0.0.1:18789",
            browserUrl: "http://127.0.0.1:18789",
            publicPort: null,
            internalPort: null,
            tuiEnabled: false,
          },
        } as const)
      : {}),
    webSearch: { fetchEnabled: true, provider: searchProvider },
  });
  mockSupportedLiveSource(3, 3, {
    ...entry,
    agent,
    imageTag: runtimeImage,
    ...(agent === "hermes" ? { hermesApiPort: 8642 } : {}),
    webSearchEnabled: true,
    webSearchProvider: searchProvider,
    workload: {
      ...(entry.workload as Extract<
        NonNullable<SandboxEntry["workload"]>,
        { kind: "managed-image" }
      >),
      reference: runtimeImage,
      encodedProfile: built.encodedProfile,
      startupProfileSha256: built.startupProfileSha256,
    },
  });
  const base = braveProvider();
  const profile = searchProvider === "brave" ? managedBraveProfile() : managedTavilyProfile(agent);
  const providerName = `alpha-${searchProvider}-search`;
  const search = {
    ...base,
    provider: {
      ...base.provider,
      metadata: { ...base.provider.metadata, name: providerName },
      type: profile.id,
      credentials: Object.defineProperty(
        {},
        searchProvider === "brave" ? "BRAVE_API_KEY" : "TAVILY_API_KEY",
        {
          enumerable: true,
          get: base.readCredential,
        },
      ),
    },
  };
  raw.getProviderProfile.mockResolvedValue({ profile });
  raw.getProvider.mockImplementation(async ({ name }: { name: string }) =>
    name === providerName ? { provider: search.provider } : provider(),
  );
  raw.getSandbox.mockResolvedValue({
    sandbox: {
      ...inventory().sandbox,
      spec: { template: { image: runtimeImage }, providers: [providerName] },
    },
  });
  return search;
}

function mockBraveLiveSource() {
  return mockSearchLiveSource("brave");
}

function mockNativeNvidiaSource(profileWorkspace = "default") {
  mockSupportedLiveSource(3, 3, nativeNvidiaEntry());
  raw.getProvider.mockResolvedValue({ provider: { ...nativeNvidiaProvider(), profileWorkspace } });
  raw.getProviderProfile.mockResolvedValue({
    profile: {
      ...nativeNvidiaProfile(),
      ...(profileWorkspace === "" ? { scope: "platform" } : {}),
    },
  });
  raw.getSandbox.mockResolvedValue({
    sandbox: {
      ...inventory().sandbox,
      spec: {
        ...inventory().sandbox.spec,
        providers: ["nemoclaw-nvidia-prod-v1"],
      },
    },
  });
}

function mockNativeHostedSource(definition: HostedProviderDefinition) {
  const route = resolveManagedStartupInferenceRoute(
    "openclaw",
    definition.logicalProvider,
    "model-a",
    definition.api,
    true,
    definition.endpointUrl,
  );
  const startup = buildManagedStartupProfile({
    ...startupInput,
    inference: {
      ...startupInput.inference,
      routeProvider: route.providerKey,
      upstreamProvider: definition.logicalProvider,
      routedBaseUrl: route.inferenceBaseUrl,
      upstreamEndpointUrl: null,
      api: definition.api,
      primaryModelRef: route.primaryModelRef,
      compatibility: route.inferenceCompat ?? {},
    },
  });
  const native = {
    ...entry,
    provider: definition.logicalProvider,
    endpointUrl: definition.custom?.endpointUrl ?? definition.endpoint,
    credentialEnv: definition.custom?.credentialEnv ?? definition.credentialEnv,
    preferredInferenceApi: definition.api,
    nativeHostedProviderAttachment: {
      schemaVersion: 1 as const,
      profileId: definition.profileId,
      providerName: definition.providerName,
      providerId: "native-provider-id",
      ...(definition.custom
        ? {
            endpointUrl: definition.endpointUrl,
            allowedIps: definition.allowedIps,
            custom: definition.custom,
          }
        : {}),
    },
    workload: {
      ...entry.workload,
      encodedProfile: startup.encodedProfile,
      startupProfileSha256: startup.startupProfileSha256,
    },
  };
  mockSupportedLiveSource(3, 3, native);
  vi.mocked(getSandboxEntryInference).mockReturnValue({
    kind: "configured",
    provider: definition.logicalProvider,
    model: "model-a",
  });
  const readCredential = vi.fn(() => {
    throw new Error("Credential value must not be read");
  });
  raw.getProvider.mockResolvedValue({
    provider: {
      ...nativeNvidiaProvider(),
      metadata: { ...nativeNvidiaProvider().metadata, name: definition.providerName },
      type: definition.profileId,
      credentials: Object.defineProperty({}, definition.credentialEnv, {
        enumerable: true,
        get: readCredential,
      }),
    },
  });
  const profilePath = nativeProviderLifecycle(definition).nativeProviderProfilePath();
  const contract = parseCheckedInProviderProfileContract(
    definition.custom
      ? boundCustomNativeProfile(definition, profilePath)
      : fs.readFileSync(profilePath, "utf8"),
  )!;
  const credential = contract.boundary.credentials[0];
  const endpoint = contract.boundary.endpoints[0] as {
    host: string;
    port: number;
    allowed_ips?: string[];
    tls?: string;
    rules: { allow: { method: string; path: string } }[];
  };
  const base = managedBraveProfile();
  raw.getProviderProfile.mockResolvedValue({
    profile: {
      ...base,
      id: definition.profileId,
      inferenceCapable: true,
      credentials: [
        {
          ...base.credentials[0],
          envVars: credential.env_vars,
          authStyle: credential.auth_style,
          headerName: credential.header_name,
        },
      ],
      endpoints: [
        {
          ...base.endpoints[0],
          host: endpoint.host,
          port: endpoint.port,
          allowedIps: endpoint.allowed_ips ?? [],
          tls: endpoint.tls ?? "",
          access: "",
          rules: endpoint.rules.map((rule) => ({
            allow: {
              ...rule.allow,
              command: "",
              query: {},
              operationType: "",
              operationName: "",
              fields: [],
              params: {},
            },
          })),
        },
      ],
      binaries: contract.boundary.binaries.map((path) => ({ path })),
    },
  });
  raw.getSandbox.mockResolvedValue({
    sandbox: {
      ...inventory().sandbox,
      spec: { ...inventory().sandbox.spec, providers: [definition.providerName] },
    },
  });
  return { readCredential, native };
}

describe("live export snapshot reader", () => {
  it.each(["openclaw", "hermes"] as const)(
    "exports %s Tavily from verified SDK reads without reading credential values (#12138)",
    async (agent) => {
      const search = mockSearchLiveSource("tavily", agent);
      const { result, writeStdout, publish } = await exportLiveSource();
      expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
      const yaml = writeStdout.mock.calls[0]![0];
      const document = asExportedConfig(YAML.parse(yaml));
      const sandbox = document.spec.sandboxes.alpha!;
      expect(sandbox.harness.kind).toBe(`nvidia.fabric.${agent}`);
      expect(document.spec.integrations).toEqual({
        "tavily-search": expect.objectContaining({
          kind: "api",
          endpoints: ["https://api.tavily.com"],
          credential: { env: "TAVILY_API_KEY" },
          sandboxEnv: "TAVILY_API_KEY",
        }),
      });
      expect(sandbox.agent.integrationRefs).toEqual(["tavily-search"]);
      expect(raw.getProvider.mock.calls.map(([request]) => request.name)).toEqual([
        "nvidia-prod",
        "alpha-tavily-search",
        "nvidia-prod",
        "alpha-tavily-search",
      ]);
      expect(raw.getProviderProfile).toHaveBeenCalledWith(
        { id: agent === "hermes" ? "tavily-hermes-v1" : "tavily", workspace: "default" },
        { signal: expect.any(AbortSignal) },
      );
      expect(search.readCredential).not.toHaveBeenCalled();
      expect(yaml).not.toContain(readFailureCanary);
      expect(publish).not.toHaveBeenCalled();
    },
  );

  describe.each(["openclaw", "hermes"] as const)("%s Tavily export refusal", (agent) => {
    it.each([
      [
        "provider evidence is missing",
        () =>
          raw.getProvider.mockImplementation(async ({ name }: { name: string }) =>
            name === "alpha-tavily-search"
              ? Promise.reject(Object.assign(new Error(readFailureCanary), { code: 5 }))
              : provider(),
          ),
      ],
      [
        "the sandbox attaches a different provider",
        () =>
          raw.getSandbox.mockResolvedValue({
            sandbox: {
              ...inventory().sandbox,
              spec: {
                template: {
                  image:
                    agent === "hermes"
                      ? imageRef.replace("openclaw-sandbox", "hermes-sandbox")
                      : imageRef,
                },
                providers: ["other-tavily-search"],
              },
            },
          }),
      ],
      [
        "the profile executable differs",
        () =>
          raw.getProviderProfile.mockResolvedValue({
            profile: { ...managedTavilyProfile(agent), binaries: [{ path: "/usr/bin/python" }] },
          }),
      ],
      [
        "the profile adds a read-write access preset",
        () => {
          const profile = managedTavilyProfile(agent);
          raw.getProviderProfile.mockResolvedValue({
            profile: {
              ...profile,
              endpoints: [{ ...profile.endpoints[0], access: "read-write" }],
            },
          });
        },
      ],
      [
        "the profile allows uninspected credentials",
        () => {
          const profile = managedTavilyProfile(agent);
          raw.getProviderProfile.mockResolvedValue({
            profile: {
              ...profile,
              endpoints: [{ ...profile.endpoints[0], allowUninspectedCredentials: true }],
            },
          });
        },
      ],
      [
        "the profile never stabilizes",
        () => {
          let version = 4n;
          raw.getProviderProfile.mockImplementation(async () => ({
            profile: {
              ...managedTavilyProfile(agent),
              resourceVersion: version++,
            },
          }));
        },
      ],
    ] as const)("does not publish when %s (#12138)", async (_label, arrange) => {
      const search = mockSearchLiveSource("tavily", agent);
      arrange();
      const exported = await exportLiveSource();
      expect(exported.result).toMatchObject({ ok: false, failure: { kind: "observation" } });
      expect(exported.writeStdout).not.toHaveBeenCalled();
      expect(exported.publish).not.toHaveBeenCalled();
      expect(search.readCredential).not.toHaveBeenCalled();
      expect(JSON.stringify(exported.result)).not.toContain(readFailureCanary);
    });
  });

  it("exports Brave through SDK metadata without reading its credential value (#10904)", async () => {
    const search = mockBraveLiveSource();
    const { result, writeStdout, publish } = await exportLiveSource();
    expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
    const yaml = writeStdout.mock.calls[0]![0];
    const document = asExportedConfig(YAML.parse(yaml));
    expect(document.spec.integrations?.["brave-search"]).toMatchObject({
      kind: "api",
      endpoints: ["https://api.search.brave.com"],
      credential: { env: "BRAVE_API_KEY" },
      sandboxEnv: "BRAVE_API_KEY",
    });
    expect(Object.keys(document.spec.inferenceProviders)).toHaveLength(1);
    expect(search.readCredential).not.toHaveBeenCalled();
    expect(yaml).not.toContain(readFailureCanary);
    expect(raw.getProvider.mock.calls.map(([request]) => request.name)).toEqual([
      "nvidia-prod",
      "alpha-brave-search",
      "nvidia-prod",
      "alpha-brave-search",
    ]);
    expect(raw.getProviderProfile).toHaveBeenCalledTimes(2);
    expect(raw.getProviderProfile).toHaveBeenCalledWith(
      { id: "brave", workspace: "default" },
      { signal: expect.any(AbortSignal) },
    );
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    { type: "generic" },
    { profileWorkspace: undefined },
    { profileWorkspace: "foreign" },
    { credentials: { OTHER_API_KEY: readFailureCanary } },
    { config: { BASE_URL: readFailureCanary } },
  ])("rejects unsupported Brave provider metadata without output %j (#10904)", async (change) => {
    const search = mockBraveLiveSource();
    raw.getProvider.mockImplementation(async ({ name }: { name: string }) =>
      name === "alpha-brave-search" ? { provider: { ...search.provider, ...change } } : provider(),
    );
    const { result, writeStdout, publish } = await exportLiveSource();
    expect(result).toMatchObject({ ok: false });
    expect(writeStdout).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(search.readCredential).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(readFailureCanary);
  });

  it("sanitizes a failed Brave metadata read before publication (#10904)", async () => {
    mockBraveLiveSource();
    raw.getProvider
      .mockResolvedValueOnce(provider())
      .mockRejectedValueOnce(new Error(readFailureCanary));
    const { result, writeStdout, publish } = await exportLiveSource();
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain(readFailureCanary);
    expect(writeStdout).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    { source: "interceptor/foreign" },
    { source: "user", scope: "platform" },
    { resourceVersion: 0n },
    { endpoints: [] },
    { binaries: [] },
    { credentials: [] },
  ])("rejects a shadowed or changed Brave profile %# (#10904)", async (change) => {
    const search = mockBraveLiveSource();
    raw.getProviderProfile.mockResolvedValue({ profile: { ...managedBraveProfile(), ...change } });
    const { result, writeStdout, publish } = await exportLiveSource();
    expect(result).toMatchObject({ ok: false });
    expect(writeStdout).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(search.readCredential).not.toHaveBeenCalled();
  });

  it("sanitizes a failed Brave profile read before publication (#10904)", async () => {
    const search = mockBraveLiveSource();
    raw.getProviderProfile.mockRejectedValue(new Error(readFailureCanary));
    const { result, writeStdout, publish } = await exportLiveSource();
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain(readFailureCanary);
    expect(writeStdout).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(search.readCredential).not.toHaveBeenCalled();
  });

  it("rejects a changing managed Brave profile revision without output (#10904)", async () => {
    const search = mockBraveLiveSource();
    let revision = 10n;
    raw.getProviderProfile.mockImplementation(async () => ({
      profile: { ...managedBraveProfile(), resourceVersion: revision++ },
    }));
    const { result, writeStdout, publish } = await exportLiveSource();
    expect(result).toMatchObject({
      ok: false,
      failure: { findings: [expect.objectContaining({ category: "unstable-source" })] },
    });
    expect(writeStdout).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(search.readCredential).not.toHaveBeenCalled();
  });

  it.each(["id", "resourceVersion"])(
    "rejects changing Brave provider %s without output (#10904)",
    async (field) => {
      const search = mockBraveLiveSource();
      let revision = 10;
      raw.getProvider.mockImplementation(async ({ name }: { name: string }) =>
        name === "alpha-brave-search"
          ? {
              provider: {
                ...search.provider,
                metadata: {
                  ...search.provider.metadata,
                  [field]: field === "id" ? `provider-${revision++}` : BigInt(revision++),
                },
              },
            }
          : provider(),
      );
      const { result, writeStdout, publish } = await exportLiveSource();
      expect(result).toMatchObject({
        ok: false,
        failure: { findings: [expect.objectContaining({ category: "unstable-source" })] },
      });
      expect(writeStdout).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(search.readCredential).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      stage: "registry",
      fail: () =>
        vi.mocked(loadRegistry).mockImplementationOnce(() => {
          throw new Error(readFailureCanary);
        }),
    },
    {
      stage: "gateway-binding",
      fail: () =>
        vi.mocked(resolveGatewayStateDirForPort).mockImplementationOnce(() => {
          throw new Error(readFailureCanary);
        }),
    },
    {
      stage: "sandbox-inventory",
      fail: () =>
        raw.getSandbox.mockImplementationOnce(() => {
          throw new Error(readFailureCanary);
        }),
    },
    {
      stage: "sandbox-identity",
      fail: () =>
        raw.getSandbox.mockResolvedValueOnce({
          sandbox: {
            ...inventory().sandbox,
            metadata: { ...inventory().sandbox.metadata, id: "invalid id" },
          },
        }),
    },
    {
      stage: "inference-route",
      fail: () =>
        vi.mocked(captureSanitizedResolvedOpenshell).mockImplementationOnce(() => {
          throw new Error(readFailureCanary);
        }),
    },
    {
      stage: "provider-metadata",
      fail: () =>
        raw.getProvider.mockImplementationOnce(() => {
          throw new Error(readFailureCanary);
        }),
    },
    {
      stage: "effective-policy",
      fail: () =>
        raw.getSandboxConfig.mockImplementationOnce(() => {
          throw new Error(readFailureCanary);
        }),
    },
  ] as const)("tags a sanitized $stage read failure", async ({ stage, fail }) => {
    mockSupportedLiveSource();
    fail();

    const result = await createLiveExportSnapshotReader().read("alpha");

    expect(result).toEqual({ kind: "read-failed", stage });
    expect(JSON.stringify(result)).not.toContain(readFailureCanary);
  });

  it("does not fall back to the selected gateway after an inference read failure", async () => {
    mockSupportedLiveSource();
    vi.mocked(captureSanitizedResolvedOpenshell).mockReturnValue({
      status: 1,
      output: "unreachable",
    });
    await expect(createLiveExportSnapshotReader().read("alpha")).resolves.toEqual({
      kind: "read-failed",
      stage: "inference-route",
    });
    expect(captureSanitizedResolvedOpenshell).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureSanitizedResolvedOpenshell).mock.calls[0]?.[0]).toContain("nemoclaw");
    expect(raw.getProvider).not.toHaveBeenCalled();
  });

  it("retains direct tool selection through the live reader and stable verifier", async () => {
    const profile = {
      ...startup.profile,
      tools: { ...startup.profile.tools, disclosure: "direct" as const },
    };
    const encodedProfile = encodeManagedStartupProfile(profile);
    mockSupportedLiveSource(3, 3, {
      ...entry,
      toolDisclosure: "direct",
      workload: {
        ...entry.workload,
        encodedProfile,
        startupProfileSha256: createHash("sha256").update(encodedProfile, "utf8").digest("hex"),
      },
    });
    const result = await observeStableExportSource("alpha", createLiveExportSnapshotReader());
    expect(result).toMatchObject({ ok: true, source: { tools: { disclosure: "direct" } } });
    expect(raw.getSandbox).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result)).not.toContain(readFailureCanary);
  });

  it("returns a complete non-secret raw snapshot", async () => {
    vi.stubEnv("NVIDIA_INFERENCE_API_KEY", readFailureCanary);
    mockSupportedLiveSource();
    const result = await createLiveExportSnapshotReader().read("alpha");

    expect(result).toMatchObject({
      kind: "observed",
      sandbox: { resourceVersion: "7", policyVersion: 3 },
      inference: {
        topology: "hosted",
        credentialEnv: "NVIDIA_INFERENCE_API_KEY",
        provider: "nvidia-prod",
        model: "model-a",
        endpointEvidence: {
          endpoint,
          provider: {
            id: "provider-id",
            resourceVersion: "8",
            workspace: "default",
          },
          source: { kind: "provider-config", key: "OPENAI_BASE_URL" },
        },
      },
    });
    expect(result).not.toHaveProperty("registry.createdAt");
    expect(result).not.toHaveProperty("inference.credential");
    expect(captureSanitizedResolvedOpenshell).toHaveBeenCalledExactlyOnceWith(
      ["inference", "get", "-g", "nemoclaw"],
      expect.objectContaining({
        ignoreError: true,
        maxBuffer: 1024 * 1024,
        timeout: 30_000,
      }),
    );
    expect(JSON.stringify(result)).not.toContain(readFailureCanary);
  });

  it("preserves live revision fields for structural stability checks", async () => {
    mockSupportedLiveSource();
    const reader = createLiveExportSnapshotReader();
    const first = await reader.read("alpha");
    raw.getSandbox.mockResolvedValue(inventory(8, 4));
    raw.getSandboxConfig.mockResolvedValue(configuration(4));

    const second = await reader.read("alpha");

    expect(first).toMatchObject({
      kind: "observed",
      sandbox: { resourceVersion: "7", policyVersion: 3 },
      policy: { revision: "3" },
    });
    expect(second).toMatchObject({
      kind: "observed",
      sandbox: { resourceVersion: "8", policyVersion: 4 },
      policy: { revision: "4" },
    });
  });

  it("sanitizes credential-bearing policy failures", async () => {
    mockSupportedLiveSource();
    const canary = "credential-canary-value";
    raw.getSandboxConfig.mockResolvedValue({
      ...configuration(),
      policy: { ...configuration().policy, env: { TOKEN: canary } },
    });

    const result = await createLiveExportSnapshotReader().read("alpha");

    expect(result).toEqual({ kind: "read-failed", stage: "effective-policy" });
    expect(JSON.stringify(result)).not.toContain(canary);
  });

  it("maps inconsistent provider metadata to a controlled read failure", async () => {
    mockSupportedLiveSource();
    raw.getProvider.mockResolvedValue({
      provider: {
        ...provider().provider,
        credentials: { OTHER_API_KEY: readFailureCanary },
      },
    });

    await expect(createLiveExportSnapshotReader().read("alpha")).resolves.toEqual({
      kind: "read-failed",
      stage: "provider-metadata",
    });
  });

  it.each([0, 3])(
    "preserves global policy revision agreement for revision %i",
    async (globalPolicyVersion) => {
      mockSupportedLiveSource();
      raw.getSandboxConfig.mockResolvedValue({
        ...configuration(),
        policySource: 2,
        globalPolicyVersion,
      });
      const result = await createLiveExportSnapshotReader().read("alpha");
      expect(result).toMatchObject({
        kind: "observed",
        policy: { revision: "3" },
        configuration: { policySource: "global", globalPolicyVersion },
      });
    },
  );

  it("rejects a global policy revision that differs from the sandbox revision", async () => {
    mockSupportedLiveSource();
    raw.getSandboxConfig.mockResolvedValue({
      ...configuration(),
      policySource: 2,
      globalPolicyVersion: 4,
    });
    await expect(createLiveExportSnapshotReader().read("alpha")).resolves.toEqual({
      kind: "read-failed",
      stage: "effective-policy",
    });
  });

  it("maps route and policy revision drift to controlled read failures", async () => {
    mockSupportedLiveSource(4, 3);
    await expect(createLiveExportSnapshotReader().read("alpha")).resolves.toEqual({
      kind: "read-failed",
      stage: "effective-policy",
    });

    mockSupportedLiveSource();
    vi.mocked(captureSanitizedResolvedOpenshell).mockReturnValue({
      status: 0,
      output: "Gateway inference:\n  Provider: nvidia-prod\n  Model: model-b\n",
    });
    await expect(createLiveExportSnapshotReader().read("alpha")).resolves.toEqual({
      kind: "read-failed",
      stage: "inference-route",
    });
  });

  it.each(["", "default"])(
    "exports canonical YAML for native NVIDIA binding %j (#11154)",
    async (profileWorkspace) => {
      mockNativeNvidiaSource(profileWorkspace);
      vi.mocked(captureSanitizedResolvedOpenshell).mockReturnValue({
        status: 1,
        output: "No inference route is configured.",
      });
      const writeStdout = vi.fn(async (_yaml: string) => {});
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
            parseNemoClawConfigDocumentUid("123e4567-e89b-42d3-a456-426614174001"),
          writeStdout,
          publish,
        },
      );
      expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
      const yaml = writeStdout.mock.calls[0]![0];
      const document = asExportedConfig(YAML.parse(yaml));
      expect(document.spec.inferenceProviders).toEqual({
        "hosted-nvidia-prod": {
          provider: "openai",
          api: "openai-completions",
          endpoint,
          credential: { env: "NVIDIA_INFERENCE_API_KEY" },
        },
      });
      expect(document.spec.sandboxes.alpha.harness.kind).toBe("nvidia.fabric.openclaw");
      expect(yaml).not.toContain(readFailureCanary);
      expect(raw.getProviderProfile).toHaveBeenCalledTimes(2);
      expect(raw.getProviderProfile).toHaveBeenCalledWith(
        { id: "nemoclaw-nvidia-inference-v1", workspace: profileWorkspace },
        { signal: expect.any(AbortSignal) },
      );
      expect(captureSanitizedResolvedOpenshell).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it.each([
    ...HOSTED_NATIVE_PROVIDERS.filter((definition) => definition.logicalProvider !== "gemini-api"),
    ...[
      ["compatible-endpoint", "openai-completions", "https://custom.example/team/v1"],
      ["compatible-endpoint", "openai-responses", "https://custom.example/team/v1"],
      ["compatible-anthropic-endpoint", "anthropic-messages", "https://custom.example/team"],
      ["compatible-anthropic-endpoint", "openai-completions", "https://custom.example/team"],
      ["compatible-anthropic-endpoint", "openai-responses", "https://custom.example/team"],
    ].map(([provider, api, endpointUrl]) =>
      customNativeProvider({
        provider,
        api,
        endpointUrl,
        credentialEnv: "TEAM_KEY",
        allowedIps: ["8.8.8.8"],
      }),
    ),
    customNativeProvider({
      provider: "compatible-anthropic-endpoint",
      api: "openai-completions",
      endpointUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
      credentialEnv: "TEAM_KEY",
      allowedIps: [],
      adapterEndpointUrl: BEDROCK_RUNTIME_ADAPTER_OPENAI_BASE_URL,
    }),
  ])(
    "exports native $label without reading shared routing or secret values",
    async (definition: HostedProviderDefinition) => {
      const { readCredential } = mockNativeHostedSource(definition);
      const { result, writeStdout } = await exportLiveSource();
      expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
      const yaml = writeStdout.mock.calls[0]![0];
      const document = asExportedConfig(YAML.parse(yaml));
      expect(Object.values(document.spec.inferenceProviders)[0]).toMatchObject({
        endpoint: definition.custom?.endpointUrl ?? definition.endpoint,
        api: definition.api,
        credential: { env: definition.custom?.credentialEnv ?? definition.credentialEnv },
      });
      expect(readCredential).not.toHaveBeenCalled();
      expect(captureSanitizedResolvedOpenshell).not.toHaveBeenCalled();
      expect(yaml).not.toContain(readFailureCanary);
    },
  );

  it.each(["selected", "runtime", "both"] as const)(
    "rejects custom native export when the %s endpoint changes",
    async (changed) => {
      const definition = customNativeProvider({
        provider: "compatible-anthropic-endpoint",
        api: "openai-completions",
        endpointUrl: "https://custom.example/team",
        credentialEnv: "TEAM_KEY",
        allowedIps: ["8.8.8.8"],
      });
      mockNativeHostedSource(definition);
      const observed = await createLiveExportSnapshotReader().read("alpha");
      assert(observed.kind === "observed" && observed.inference.endpointEvidence);
      const { endpointEvidence: evidence, ...inference } = observed.inference;
      const result = await observeStableExportSource("alpha", {
        read: async () => ({
          ...observed,
          inference: {
            ...inference,
            endpoint: changed === "runtime" ? inference.endpoint : "https://drift.example/v1",
            endpointEvidence: {
              ...evidence,
              endpoint: changed === "selected" ? evidence.endpoint : "https://drift.example/v1",
            },
          },
        }),
      });
      expect(result).toMatchObject({ ok: false });
    },
  );

  it("rejects native hosted export when the sandbox attaches an unrelated provider", async () => {
    mockNativeHostedSource(HOSTED_NATIVE_PROVIDERS[0]);
    raw.getSandbox.mockResolvedValue({
      sandbox: {
        ...inventory().sandbox,
        spec: { ...inventory().sandbox.spec, providers: ["unrelated"] },
      },
    });
    const exported = await exportLiveSource();
    expect(exported.result.ok).toBe(false);
    expect(exported.writeStdout).not.toHaveBeenCalled();
  });

  it.each([
    {
      failure: "replaced provider",
      id: "replacement",
      type: HOSTED_NATIVE_PROVIDERS[0].profileId,
      credentials: { OPENAI_API_KEY: readFailureCanary },
    },
    {
      failure: "wrong profile",
      id: "native-provider-id",
      type: "unrelated-profile",
      credentials: { OPENAI_API_KEY: readFailureCanary },
    },
    {
      failure: "extra credential",
      id: "native-provider-id",
      type: HOSTED_NATIVE_PROVIDERS[0].profileId,
      credentials: { OPENAI_API_KEY: readFailureCanary, FOREIGN_KEY: readFailureCanary },
    },
  ])("rejects native hosted export with $failure", async ({ id, type, credentials }) => {
    const definition = HOSTED_NATIVE_PROVIDERS[0];
    mockNativeHostedSource(definition);
    raw.getProvider.mockResolvedValue({
      provider: {
        ...nativeNvidiaProvider(),
        metadata: { ...nativeNvidiaProvider().metadata, name: definition.providerName, id },
        type,
        credentials,
      },
    });
    const exported = await exportLiveSource();
    expect(exported.result.ok).toBe(false);
    expect(exported.writeStdout).not.toHaveBeenCalled();
  });

  it("retains the legacy shared-route NVIDIA export without a native receipt", async () => {
    mockSupportedLiveSource();
    raw.getProvider.mockResolvedValue({ provider: legacySharedNvidiaProvider() });
    raw.getProviderProfile.mockResolvedValue({
      profile: {
        id: "nvidia",
        source: "builtin",
        scope: "",
        resourceVersion: 0n,
        inferenceCapable: true,
        endpoints: [{ host: "integrate.api.nvidia.com", port: 443 }],
      },
    });

    const { result, writeStdout } = await exportLiveSource();

    expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
    expect(writeStdout.mock.calls[0]?.[0]).not.toContain(readFailureCanary);
    expect(captureSanitizedResolvedOpenshell).toHaveBeenCalled();
  });

  it("exports native NVIDIA when an unrelated shared route exists (#12558)", async () => {
    mockNativeNvidiaSource();
    vi.mocked(captureSanitizedResolvedOpenshell).mockReturnValue({
      status: 0,
      output: "Gateway inference:\n  Provider: unrelated\n  Model: unrelated-model\n",
    });

    const { result, writeStdout } = await exportLiveSource();

    expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
    expect(writeStdout.mock.calls[0]?.[0]).not.toContain(readFailureCanary);
    expect(captureSanitizedResolvedOpenshell).not.toHaveBeenCalled();
  });

  it.each([
    { label: "endpoint override", providerChange: { config: { NVIDIA_BASE_URL: endpoint } } },
    {
      label: "credential mismatch",
      providerChange: { credentials: { OTHER_API_KEY: readFailureCanary } },
    },
    { label: "missing credentials", providerChange: { credentials: {} } },
    { label: "foreign profile binding", providerChange: { profileWorkspace: "foreign" } },
    {
      label: "receipt identity mismatch",
      providerChange: {
        metadata: { ...nativeNvidiaProvider().metadata, id: "replacement-provider-id" },
      },
    },
  ])("rejects native NVIDIA $label without publishing YAML", async ({ providerChange }) => {
    mockNativeNvidiaSource();
    raw.getProvider.mockResolvedValue({
      provider: { ...nativeNvidiaProvider(), profileWorkspace: "default", ...providerChange },
    });
    const writeStdout = vi.fn();
    const publish = vi.fn();
    const result = await runConfigExport(
      {
        sandboxName: "alpha",
        documentName: parseNemoClawConfigDocumentName("alpha"),
        target: { kind: "stdout" },
      },
      {
        observe: (name) => observeStableExportSource(name, createLiveExportSnapshotReader()),
        createDocumentUid: vi.fn(),
        writeStdout,
        publish,
      },
    );
    expect(result).toMatchObject({ ok: false, failure: { kind: "observation" } });
    expect(writeStdout).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(readFailureCanary);
  });

  it.each([{ providers: [] }, { providers: ["unrelated-provider"] }])(
    "rejects native NVIDIA without its exact sandbox attachment %j",
    async ({ providers }) => {
      mockNativeNvidiaSource();
      raw.getSandbox.mockResolvedValue({
        sandbox: {
          ...inventory().sandbox,
          spec: { ...inventory().sandbox.spec, providers },
        },
      });

      const { result, writeStdout, publish } = await exportLiveSource();

      expect(result).toMatchObject({ ok: false, failure: { kind: "observation" } });
      expect(writeStdout).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: "identity", change: { id: "replacement-profile" } },
    { label: "scope", change: { scope: "platform" } },
    { label: "source", change: { source: "builtin" } },
    { label: "credential boundary", change: { credentials: [] } },
    { label: "endpoint boundary", change: { endpoints: [] } },
    { label: "binary boundary", change: { binaries: [] } },
  ])("rejects native NVIDIA managed profile $label drift", async ({ change }) => {
    mockNativeNvidiaSource();
    raw.getProviderProfile.mockResolvedValue({
      profile: { ...nativeNvidiaProfile(), ...change },
    });

    const { result, writeStdout, publish } = await exportLiveSource();

    expect(result).toMatchObject({ ok: false, failure: { kind: "observation" } });
    expect(writeStdout).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("rejects NVIDIA endpoint drift between the registry and managed profile", async () => {
    mockNativeNvidiaSource();
    vi.mocked(loadRegistry).mockReturnValue({
      sandboxes: {
        alpha: { ...nativeNvidiaEntry(), endpointUrl: "https://different.example/v1" },
      },
      defaultSandbox: null,
    });
    const result = await observeStableExportSource("alpha", createLiveExportSnapshotReader());
    expect(result).toMatchObject({
      ok: false,
      findings: expect.arrayContaining([
        expect.objectContaining({
          field: "spec.inferenceProviders[].endpoint",
          category: "drifted",
        }),
      ]),
    });
  });

  it("rejects a native NVIDIA provider that changes during both observations", async () => {
    mockNativeNvidiaSource();
    let revision = 0;
    raw.getProvider.mockImplementation(async () => ({
      provider: {
        ...nativeNvidiaProvider(),
        metadata: { ...nativeNvidiaProvider().metadata, resourceVersion: BigInt(++revision) },
      },
    }));
    const result = await observeStableExportSource("alpha", createLiveExportSnapshotReader());
    expect(result).toMatchObject({
      ok: false,
      attempts: 2,
      findings: [expect.objectContaining({ category: "unstable-source" })],
    });
    expect(raw.getProviderProfile).toHaveBeenCalledTimes(4);
  });

  it.each([
    { sampleRate: 0, serviceName: "s", collectorAllowed: true },
    { sampleRate: 0.5, serviceName: "research-assistant", collectorAllowed: true },
    { sampleRate: 1, serviceName: "s".repeat(256), collectorAllowed: true },
    { sampleRate: 0.5, serviceName: "research assistant", collectorAllowed: false },
  ])(
    "exports retained OTLP settings at sample $sampleRate without changing policy",
    async ({ sampleRate, serviceName, collectorAllowed }) => {
      vi.stubEnv("NEMOCLAW_OPENCLAW_OTEL", "0");
      vi.stubEnv(
        "NEMOCLAW_OPENCLAW_OTEL_ENDPOINT",
        "https://ignored.example/credential-canary-value",
      );
      vi.stubEnv("NEMOCLAW_OPENCLAW_OTEL_SERVICE_NAME", "ignored-service");
      vi.stubEnv("NEMOCLAW_OPENCLAW_OTEL_SAMPLE_RATE", "0.9");
      mockSupportedLiveSource(3, 3, telemetryEntry({ sampleRate, serviceName }));
      const effective = configuration();
      const policy = {
        ...effective.policy,
        network_policies: {
          ...effective.policy.network_policies,
          ...(collectorAllowed
            ? {
                collector: {
                  name: "collector",
                  endpoints: [
                    {
                      host: "host.openshell.internal",
                      port: 4318,
                      protocol: "rest",
                      enforcement: "enforce",
                      allowed_ips: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
                      rules: [{ allow: { method: "POST", path: "/v1/traces" } }],
                    },
                  ],
                  binaries: [{ path: "/usr/local/bin/node" }],
                },
              }
            : {}),
        },
      };
      raw.getSandboxConfig.mockResolvedValue({ ...effective, policy });
      const writeStdout = vi.fn(async (_yaml: string) => {});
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
            parseNemoClawConfigDocumentUid("123e4567-e89b-42d3-a456-426614174001"),
          writeStdout,
          publish,
        },
      );

      expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
      const yaml = writeStdout.mock.calls[0]?.[0] ?? "";
      const document = asExportedConfig(YAML.parse(yaml));
      // v1 has no confirmed OTLP equivalent, so OTLP is left out while dashboard.port exports.
      expect(document.spec.sandboxes.alpha?.harness).toEqual({
        kind: "nvidia.fabric.openclaw",
        runtime: { timeout_seconds: 600 },
        settings: { interfaces: { dashboard: { port: 18789 } } },
      });
      // The report header names the omitted OTLP settings; the document must not carry them.
      expect(JSON.stringify(document)).not.toContain("otlp");
      expect(document.spec.sandboxes.alpha?.network.policy.explicit).not.toHaveProperty("process");
      expect(yaml).not.toContain(readFailureCanary);
      expect(yaml).not.toContain("NEMOCLAW_OPENCLAW_OTEL");
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: "credential-bearing endpoint",
      telemetry: {
        endpointUrl: "http://user:credential-canary-value@host.openshell.internal:4318",
      },
    },
    {
      label: "collector query",
      telemetry: {
        endpointUrl: "http://host.openshell.internal:4318?token=credential-canary-value",
      },
    },
    {
      label: "remote collector",
      telemetry: { endpointUrl: "https://collector.example/v1/traces" },
    },
    { label: "invalid service", telemetry: { serviceName: "service\n" } },
    { label: "Unicode service", telemetry: { serviceName: "équipe" } },
    { label: "oversized service", telemetry: { serviceName: "s".repeat(257) } },
    { label: "out-of-range sample", telemetry: { sampleRate: 1.1 } },
    { label: "disabled nondefault settings", telemetry: { enabled: false } },
    { label: "invalid agent timeout", settings: { agentTimeoutSeconds: 1000000001 } },
    { label: "conflicting agent", registry: { agent: "hermes" } },
    { label: "DCode observability marker", registry: { observabilityEnabled: true } },
    {
      label: "stale workload",
      registry: {
        workload: { ...telemetryEntry().workload, startupProfileSha256: "c".repeat(64) },
      },
    },
    { label: "missing workload", registry: { workload: undefined } },
  ])("rejects telemetry $label before any output", async ({ telemetry, settings, registry }) => {
    mockSupportedLiveSource(3, 3, { ...telemetryEntry(telemetry, settings), ...registry });
    const writeStdout = vi.fn();
    const publish = vi.fn();

    const result = await runConfigExport(
      {
        sandboxName: "alpha",
        documentName: parseNemoClawConfigDocumentName("alpha"),
        target: { kind: "file", outputPath: "/tmp/alpha.yaml", force: false },
      },
      {
        observe: (name) => observeStableExportSource(name, createLiveExportSnapshotReader()),
        createDocumentUid: vi.fn(),
        writeStdout,
        publish,
      },
    );

    expect(result).toMatchObject({ ok: false, failure: { kind: "observation" } });
    expect(writeStdout).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(readFailureCanary);
  });

  it("does not publish telemetry that changes during both observation pairs", async () => {
    mockSupportedLiveSource();
    let reads = 0;
    vi.mocked(loadRegistry).mockImplementation(() => ({
      sandboxes: { alpha: telemetryEntry({ sampleRate: reads++ % 2 === 0 ? 0.5 : 1 }) },
      defaultSandbox: null,
    }));
    const writeStdout = vi.fn();
    const publish = vi.fn();
    const result = await runConfigExport(
      {
        sandboxName: "alpha",
        documentName: parseNemoClawConfigDocumentName("alpha"),
        target: { kind: "stdout" },
      },
      {
        observe: (name) => observeStableExportSource(name, createLiveExportSnapshotReader()),
        createDocumentUid: vi.fn(),
        writeStdout,
        publish,
      },
    );

    expect(result).toMatchObject({
      ok: false,
      failure: { kind: "observation", attempts: 2, findings: [{ category: "unstable-source" }] },
    });
    expect(writeStdout).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("exports a stable SDK endpoint with verified policy and workload evidence", async () => {
    mockSupportedLiveSource();
    const result = await observeStableExportSource("alpha", createLiveExportSnapshotReader());
    expect(result).toMatchObject({
      ok: true,
      attempts: 1,
      source: {
        inference: { endpoint },
        runtime: { imageRef },
        sandboxName: "alpha",
      },
    });
    expect(raw.getProvider).toHaveBeenCalledTimes(2);
    expect(raw.getSandboxConfig).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result)).not.toContain(readFailureCanary);
  });

  it("refuses an observed agent roster before publishing singular v1alpha1 output (#12131)", async () => {
    const built = buildManagedStartupProfile({
      ...startupInput,
      environment: {
        NEMOCLAW_EXTRA_AGENTS_JSON: JSON.stringify([
          { id: "researcher", tools: { allow: ["read"] } },
          { id: "reviewer", tools: { allow: ["read"] } },
        ]),
      },
    });
    mockSupportedLiveSource(3, 3, {
      ...entry,
      workload: {
        ...entry.workload,
        encodedProfile: built.encodedProfile,
        startupProfileSha256: built.startupProfileSha256,
      },
    });
    const { result, writeStdout } = await exportLiveSource();
    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: "observation",
        findings: expect.arrayContaining([
          expect.objectContaining({ field: "spec.sandboxes[].agent", category: "unsupported" }),
        ]),
      },
    });
    expect(writeStdout).not.toHaveBeenCalled();
    expect(raw.getSandboxConfig).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      label: "endpoint",
      change: () =>
        raw.getProvider.mockResolvedValue({
          provider: {
            ...provider().provider,
            config: { OPENAI_BASE_URL: "https://different.example/v1" },
          },
        }),
      category: "drifted",
    },
    {
      label: "image",
      change: () =>
        raw.getSandbox.mockResolvedValue({
          sandbox: {
            ...inventory().sandbox,
            spec: { template: { image: imageRef.replace("aaaa", "bbbb") }, providers: [] },
          },
        }),
      category: "drifted",
    },
    {
      label: "provider attachments",
      change: () =>
        raw.getSandbox.mockResolvedValue({
          sandbox: {
            ...inventory().sandbox,
            spec: { template: { image: imageRef }, providers: ["extra"] },
          },
        }),
      category: "unsupported",
    },
  ])("rejects live $label drift", async ({ change, category }) => {
    mockSupportedLiveSource();
    change();
    const result = await observeStableExportSource("alpha", createLiveExportSnapshotReader());
    expect(result).toMatchObject({
      ok: false,
      findings: expect.arrayContaining([expect.objectContaining({ category })]),
    });
  });

  it("detects repeated provider revision changes", async () => {
    mockSupportedLiveSource();
    let revision = 20n;
    raw.getProvider.mockImplementation(async () => ({
      provider: {
        ...provider().provider,
        metadata: { ...provider().provider.metadata, resourceVersion: revision++ },
      },
    }));
    const result = await observeStableExportSource("alpha", createLiveExportSnapshotReader());
    expect(result).toMatchObject({
      ok: false,
      attempts: 2,
      findings: [expect.objectContaining({ category: "unstable-source" })],
    });
  });

  it.each(["configRevision", "providerEnvRevision"])(
    "detects repeated %s changes",
    async (field) => {
      mockSupportedLiveSource();
      let revision = 20n;
      raw.getSandboxConfig.mockImplementation(async () => ({
        ...configuration(),
        [field]: revision++,
      }));
      const result = await observeStableExportSource("alpha", createLiveExportSnapshotReader());
      expect(result).toMatchObject({
        ok: false,
        attempts: 2,
        findings: [expect.objectContaining({ category: "unstable-source" })],
      });
    },
  );

  it("does not expose concrete reader exceptions", async () => {
    const canary = "credential-canary-value";
    vi.mocked(loadRegistry).mockImplementation(() => {
      throw new Error(canary);
    });

    const result = await createLiveExportSnapshotReader().read("alpha");

    expect(result).toEqual({ kind: "read-failed", stage: "registry" });
    expect(JSON.stringify(result)).not.toContain(canary);
  });
});
describe("dashboard export observation", () => {
  it("projects registered dashboard and direct tools through complete live observation (#10904)", async () => {
    const sourceEntry = dashboardSource();
    mockSupportedLiveSource(3, 3, sourceEntry);
    const reader = createLiveExportSnapshotReader();
    const observed = await reader.read("alpha");
    expect(observed).toMatchObject({
      kind: "observed",
      registry: {
        dashboardPort: 19000,
        dashboardRemoteBindPrepared: true,
        toolDisclosure: "direct",
      },
    });
    const writeStdout = vi.fn(async (_yaml: string) => {});
    const result = await runConfigExport(
      {
        sandboxName: "alpha",
        documentName: parseNemoClawConfigDocumentName("alpha"),
        target: { kind: "stdout" },
      },
      {
        observe: (name) => observeStableExportSource(name, reader),
        createDocumentUid: () =>
          parseNemoClawConfigDocumentUid("123e4567-e89b-42d3-a456-426614174001"),
        writeStdout,
        publish: vi.fn(),
      },
    );
    expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
    expect(JSON.stringify(result)).not.toContain(readFailureCanary);
    const yaml = writeStdout.mock.calls[0]?.[0] ?? "";
    expect(yaml).not.toContain(readFailureCanary);
    const document = asExportedConfig(YAML.parse(yaml));
    // Tool disclosure is reported, while loopback dashboard.port carries over to v1.
    expect(document.spec.sandboxes.alpha?.harness).toEqual({
      kind: "nvidia.fabric.openclaw",
      runtime: { timeout_seconds: 600 },
      settings: { interfaces: { dashboard: { port: 19000 } } },
    });
    expect(document.spec.sandboxes.alpha!.agent).not.toHaveProperty("tools");
  });

  it("refuses dashboard registry changes without publishing (#10904)", async () => {
    mockSupportedLiveSource();
    let reads = 0;
    vi.mocked(loadRegistry).mockImplementation(() => ({
      sandboxes: { alpha: { ...entry, dashboardPort: reads++ % 2 === 0 ? 18789 : 19000 } },
      defaultSandbox: null,
    }));
    const exported = await exportLiveSource();
    expectExportRefusal(exported, { category: "unstable-source" });
  });
});

describe("Hermes interface export observation", () => {
  it("reads only retained interface fields and includes allocation changes in stability (#11433)", async () => {
    mockSupportedLiveSource();
    const first = {
      ...entry,
      hermesApiPort: 8643,
      hermesDashboardEnabled: true,
      hermesDashboardPort: 19000,
      hermesDashboardInternalPort: 19120,
      hermesDashboardTui: true,
    };
    vi.mocked(loadRegistry).mockReturnValue({ sandboxes: { alpha: first }, defaultSandbox: null });
    const reader = createLiveExportSnapshotReader();
    expect(await reader.read("alpha")).toMatchObject({
      kind: "observed",
      registry: {
        hermesApiPort: 8643,
        hermesDashboardEnabled: true,
        hermesDashboardPort: 19000,
        hermesDashboardInternalPort: 19120,
        hermesDashboardTui: true,
      },
    });
    let reads = 0;
    vi.mocked(loadRegistry).mockImplementation(() => ({
      sandboxes: { alpha: { ...first, hermesApiPort: reads++ % 2 === 0 ? 8643 : 8644 } },
      defaultSandbox: null,
    }));
    expect(await observeStableExportSource("alpha", reader)).toMatchObject({
      ok: false,
      findings: [expect.objectContaining({ category: "unstable-source" })],
    });
    expect(reads).toBe(4);
  });
});
