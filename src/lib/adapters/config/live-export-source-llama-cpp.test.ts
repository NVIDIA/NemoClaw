// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  raw,
  mockSupportedLiveSource,
  exportLiveSource,
} from "../../../../test/support/config-export-harness";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import YAML from "yaml";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import { V1_RELEASE_PINS as latestRelease } from "../../../../test/fixtures/v1-config-consumer/v0.1.2-image-pins";
import { MessagingSetupApplier } from "../../messaging/applier/setup-applier";
import { loadServingCatalog } from "../../inference/serving/catalog-loader";
import { servingProfileProvenance } from "../../inference/serving/profile-provenance";
import { resolveManagedStartupInferenceRoute } from "../../inference/gateway/route-contract";
import { observeManagedLlamaCppForExport } from "../../inference/llama-cpp/export-runtime";
import { LLAMA_CPP_CREDENTIAL_ENV } from "../../inference/llama-cpp/contract";
import {
  EXPORTED_LLAMA_CPP_PROFILE_ID,
  type ObservedManagedLlamaCppRuntime,
} from "../../domain/config/export-evidence";
import { llamaCppServing } from "../../domain/config/export-llama-cpp-test-fixture";
import { buildManagedStartupProfile } from "../../onboard/managed-startup/profile-builder";
import { getSandboxEntryInference } from "../../state/registry-entry-view";
import type { SandboxEntry } from "../../state/registry/types";
import { captureSanitizedResolvedOpenshell } from "../openshell/sanitized-capture";
import { lookupV1ImagePins } from "./v1-release-pins";
import {
  readFailureCanary,
  startupInput,
  entry,
  inventory,
} from "./live-export-source-test-fixture";

const latestV1Release = async () => latestRelease.release;
const SOURCE_CONTEXT_TOKENS = 262_144;
const PROVIDER_URL = "http://host.openshell.internal:8081/v1";

function mockManagedLlamaCppSource(
  options: {
    readonly runtimeOwner?: string;
    readonly observedReceiptSha256?: string;
    readonly serving?: Partial<ObservedManagedLlamaCppRuntime["serving"]>;
    readonly preset?: string;
  } = {},
) {
  const provenance = servingProfileProvenance(
    loadServingCatalog(),
    options.preset ?? EXPORTED_LLAMA_CPP_PROFILE_ID,
  );
  const fixture = llamaCppServing();
  const model = fixture.model.servedName;
  const inference = resolveManagedStartupInferenceRoute(
    "openclaw",
    "llama-cpp-local",
    model,
    "openai-completions",
  );
  const built = buildManagedStartupProfile({
    ...startupInput,
    inference: {
      routeProvider: inference.providerKey,
      upstreamProvider: "llama-cpp-local",
      model,
      routedBaseUrl: inference.inferenceBaseUrl,
      upstreamEndpointUrl: null,
      api: "openai-completions",
      primaryModelRef: inference.primaryModelRef,
      compatibility: inference.inferenceCompat ?? {},
    },
    webSearch: null,
    toolDisclosure: "progressive",
    // Onboarding records the context that the managed llama-server reports.
    environment: { NEMOCLAW_CONTEXT_WINDOW: String(SOURCE_CONTEXT_TOKENS) },
  });
  const receipt = JSON.stringify({ service: "llama-cpp", runtime: { runtimeId: "6".repeat(64) } });
  const receiptSha256 = createHash("sha256").update(receipt).digest("hex");
  const source: SandboxEntry = {
    ...entry,
    messaging: { schemaVersion: 1, plan: MessagingSetupApplier.emptyPlan(entry.name) },
    provider: "llama-cpp-local",
    model,
    endpointUrl: "https://inference.local/v1",
    credentialEnv: LLAMA_CPP_CREDENTIAL_ENV,
    servingProfileProvenance: provenance,
    hostLocalInferenceReceipt: receipt,
    hostLocalInferenceProvenance: {
      schemaVersion: 1,
      origin: "startup-selection",
      runtimeOwnerSandboxName: options.runtimeOwner ?? entry.name,
      transactionId: "9".repeat(64),
      receiptSha256,
    },
    toolDisclosure: "progressive",
    webSearchEnabled: false,
    webSearchProvider: null,
    workload: {
      ...entry.workload!,
      encodedProfile: built.encodedProfile,
      startupProfileSha256: built.startupProfileSha256,
    } as SandboxEntry["workload"],
  };
  const observed: ObservedManagedLlamaCppRuntime = {
    containerId: "6".repeat(64),
    receiptSha256: options.observedReceiptSha256 ?? receiptSha256,
    serving: {
      ...fixture,
      catalogDigest: provenance.catalogDigest,
      profile: { id: EXPORTED_LLAMA_CPP_PROFILE_ID, digest: provenance.preset.digest },
      recipe: { id: fixture.recipe.id, digest: provenance.recipe.digest },
      model: { ...fixture.model, id: provenance.model.id, revision: provenance.model.revision },
      runtime: { image: { ref: provenance.runtimeImage as typeof fixture.runtime.image.ref } },
      settings: { ...fixture.settings, contextTokens: SOURCE_CONTEXT_TOKENS },
      ...options.serving,
    },
  };
  mockSupportedLiveSource(3, 3, source);
  vi.mocked(observeManagedLlamaCppForExport).mockReturnValue(observed);
  vi.mocked(getSandboxEntryInference).mockReturnValue({
    kind: "configured",
    provider: "llama-cpp-local",
    model,
  });
  vi.mocked(captureSanitizedResolvedOpenshell).mockReturnValue({
    status: 0,
    output: `Gateway inference:\n  Provider: llama-cpp-local\n  Model: ${model}\n`,
  });
  const liveSandbox = inventory();
  Object.assign(liveSandbox.sandbox.spec, { providers: ["llama-cpp-local"] });
  raw.getSandbox.mockResolvedValue(liveSandbox);
  raw.getProvider.mockResolvedValue({
    provider: {
      metadata: {
        id: "provider-id",
        name: "llama-cpp-local",
        workspace: "default",
        resourceVersion: 8n,
      },
      type: "openai",
      credentials: { [LLAMA_CPP_CREDENTIAL_ENV]: readFailureCanary },
      config: { OPENAI_BASE_URL: PROVIDER_URL },
      profileWorkspace: "default",
    },
  });
  raw.getProviderProfile.mockImplementation(async () => {
    throw new Error(readFailureCanary);
  });
  return { source, observed };
}

async function exportWithPins(components: Record<string, unknown>, v1Release?: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ ...latestRelease, components })),
  );
  try {
    return await exportLiveSource({ v1Release, lookupV1ImagePins, latestV1Release });
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("managed llama.cpp export (#15307)", () => {
  it("exports the admitted profile as a v1 llamaCpp service with the release image", async () => {
    const { observed } = mockManagedLlamaCppSource();
    const { result, writeStdout, publish } = await exportWithPins(latestRelease.components);

    expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
    const yaml = writeStdout.mock.calls[0]![0];
    const document = asExportedConfig(YAML.parse(yaml));
    const { model, hardware } = observed.serving;
    expect(document.spec.services).toEqual({
      "llama-cpp": {
        kind: "llamaCpp",
        authentication: "bearer",
        hardware,
        container: { memoryLimitGiB: 48 },
        image: latestRelease.components["llama-cpp"].image,
        model: {
          repository: model.id,
          revision: model.revision,
          file: model.file,
          sha256: model.sha256.replace(/^sha256:/u, ""),
          sizeBytes: model.sizeBytes,
        },
        serving: {
          modelName: model.servedName,
          port: 8081,
          contextTokens: 131_072,
          batchTokens: 2048,
          microBatchTokens: 512,
          startupTimeoutSeconds: 1800,
        },
        memory: { gpuMemoryGiB: 24 },
      },
    });
    expect(document.spec.inferenceProviders).toEqual({
      "managed-llama-cpp": {
        provider: "openai",
        api: "openai-completions",
        serviceRef: "llama-cpp",
      },
    });
    expect(yaml).toContain(`# release tag="${latestRelease.release}"`);
    expect(yaml).toContain("services.llama-cpp.serving.contextTokens");
    expect(yaml).not.toContain(readFailureCanary);
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "default",
      v1Release: undefined,
      outcome: { ok: true },
      written: true,
    },
    {
      label: "explicit",
      v1Release: latestRelease.release,
      outcome: {
        ok: false,
        failure: {
          kind: "release-llama-cpp-image",
          release: latestRelease.release,
          category: "no-suitable-pin",
        },
      },
      written: false,
    },
  ])(
    "handles a missing llama.cpp image pin for the $label release",
    async ({ v1Release, outcome, written }) => {
      mockManagedLlamaCppSource();
      const { result, writeStdout } = await exportWithPins(
        { vllm: latestRelease.components.vllm },
        v1Release,
      );
      expect(result).toMatchObject(outcome);
      expect(writeStdout.mock.calls.length > 0).toBe(written);
      expect(writeStdout.mock.calls.flat().join("")).toMatch(
        written ? /# placeholder services\.llama-cpp\.image:/u : /^$/u,
      );
    },
  );

  it.each([
    {
      label: "a receipt the registry did not publish",
      options: { observedReceiptSha256: "0".repeat(64) },
    },
    {
      label: "a catalog digest that differs from the recorded profile",
      options: { serving: { catalogDigest: `sha256:${"f".repeat(64)}` } },
    },
    {
      label: "a different served model",
      options: {
        serving: { model: { ...llamaCppServing().model, servedName: "other-model" } },
      },
    },
  ])("refuses $label", async ({ options }) => {
    mockManagedLlamaCppSource(options);
    const { result, writeStdout } = await exportWithPins(latestRelease.components);
    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: "observation",
        findings: expect.arrayContaining([expect.objectContaining({ field: "spec.services" })]),
      },
    });
    expect(writeStdout).not.toHaveBeenCalled();
  });

  it.each([
    "llama-cpp.dgx-spark-gb10.single.nemotron-3-nano-30b-a3b",
    "llama-cpp.dgx-spark-gb10.single.muse-glimmer-30b",
    "llama-cpp.n1x-wsl-arm64.single.qwen3-6-35b-a3b",
  ])("refuses the unqualified profile %s without reading its runtime", async (preset) => {
    mockManagedLlamaCppSource({ preset });
    const { result, writeStdout } = await exportWithPins(latestRelease.components);
    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: "observation",
        findings: expect.arrayContaining([
          expect.objectContaining({
            field: "spec.services",
            category: "unsupported",
            diagnostic: expect.stringContaining(`"${preset}" has no verified v1 export mapping`),
          }),
        ]),
      },
    });
    expect(observeManagedLlamaCppForExport).not.toHaveBeenCalled();
    expect(writeStdout).not.toHaveBeenCalled();
  });

  it("refuses a clone that shares another sandbox's runtime without reading the runtime", async () => {
    mockManagedLlamaCppSource({ runtimeOwner: "other" });
    const { result, writeStdout } = await exportWithPins(latestRelease.components);
    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: "observation",
        findings: expect.arrayContaining([
          expect.objectContaining({
            field: "spec.services",
            category: "unsupported",
            diagnostic: expect.stringContaining("not one that shares it"),
          }),
        ]),
      },
    });
    expect(observeManagedLlamaCppForExport).not.toHaveBeenCalled();
    expect(writeStdout).not.toHaveBeenCalled();
  });

  it("refuses when the managed runtime cannot be verified", async () => {
    mockManagedLlamaCppSource();
    vi.mocked(observeManagedLlamaCppForExport).mockImplementation(() => {
      throw new Error("unverified");
    });
    const { result, writeStdout } = await exportWithPins(latestRelease.components);
    expect(result).toMatchObject({ ok: false, failure: { kind: "observation" } });
    expect(writeStdout).not.toHaveBeenCalled();
  });
});
