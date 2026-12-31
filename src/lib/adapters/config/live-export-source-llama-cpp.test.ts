// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  raw,
  mockSupportedLiveSource,
  exportLiveSource,
} from "../../../../test/support/config-export-harness";
import { describe, expect, it, vi } from "vitest";

import YAML from "yaml";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import { MessagingSetupApplier } from "../../messaging/applier/setup-applier";
import { observeManagedLlamaCppForExport } from "../../inference/llama-cpp/export-runtime";
import { LLAMA_CPP_CREDENTIAL_ENV } from "../../inference/llama-cpp/contract";
import { isLlamaCppServingRecipe } from "../../inference/serving/adapter-registry";
import {
  loadManagedInferenceCatalog,
  loadServingCatalog,
} from "../../inference/serving/catalog-loader";
import { servingProfileProvenance } from "../../inference/serving/profile-provenance";
import { resolveManagedStartupInferenceRoute } from "../../inference/gateway/route-contract";
import type { ObservedManagedLlamaCppRuntime } from "../../domain/config/export-evidence";
import {
  mapLlamaCppService,
  type LlamaCppServiceExport,
} from "../../domain/config/export-llama-cpp-service";
import { buildManagedStartupProfile } from "../../onboard/managed-startup/profile-builder";
import { getSandboxEntryInference } from "../../state/registry-entry-view";
import type { SandboxEntry } from "../../state/registry/types";
import { captureSanitizedResolvedOpenshell } from "../openshell/sanitized-capture";
import {
  readFailureCanary,
  startupInput,
  entry,
  inventory,
} from "./live-export-source-test-fixture";

const PRESET = "llama-cpp.linux-amd64-nvidia.single.nemotron-3-nano-30b-a3b";
const AGENT_IMAGE = `ghcr.io/nvidia/nemoclaw/v1/openclaw@sha256:${"c".repeat(64)}`;
const LLAMA_CPP_IMAGE = `ghcr.io/nvidia/nemoclaw/v1/llama-cpp@sha256:${"e".repeat(64)}`;

/** A Classic OpenClaw sandbox that uses managed llama.cpp, with the server the export reads. */
function mockManagedLlamaCppSource(serverModel?: string) {
  const provenance = servingProfileProvenance(loadServingCatalog(), PRESET);
  const recipe = loadManagedInferenceCatalog()
    .recipes.filter(isLlamaCppServingRecipe)
    .find(({ metadata }) => metadata.id === provenance.recipe.id)!;
  const model = recipe.spec.model.servedName;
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
    environment: { NEMOCLAW_CONTEXT_WINDOW: String(recipe.spec.serve.contextSize) },
  });
  const source: SandboxEntry = {
    ...entry,
    messaging: { schemaVersion: 1, plan: MessagingSetupApplier.emptyPlan(entry.name) },
    provider: "llama-cpp-local",
    model,
    // The sandbox reaches the model through OpenShell; the gateway provider names the server.
    endpointUrl: "https://inference.local/v1",
    credentialEnv: LLAMA_CPP_CREDENTIAL_ENV,
    servingProfileProvenance: provenance,
    hostLocalInferenceReceipt: JSON.stringify({ service: "llama-cpp" }),
    hostLocalInferenceProvenance: {
      schemaVersion: 1,
      origin: "startup-selection",
      runtimeOwnerSandboxName: entry.name,
      transactionId: "9".repeat(64),
      receiptSha256: "8".repeat(64),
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
  const mapped = mapLlamaCppService({
    recipe: {
      ...recipe,
      spec: {
        ...recipe.spec,
        model: { ...recipe.spec.model, servedName: serverModel ?? model },
      },
    },
    platform: "linux",
    wsl: false,
    architecture: "amd64",
    hostMemoryBytes: 2 ** 37,
    gpuNames: ["NVIDIA RTX PRO 6000 Blackwell Server Edition"],
    port: 8081,
  }) as LlamaCppServiceExport;
  const observed: ObservedManagedLlamaCppRuntime = {
    containerId: "a".repeat(64),
    startedAt: "2026-12-01T00:00:00Z",
    ...mapped,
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
      config: { OPENAI_BASE_URL: "http://host.openshell.internal:8081/v1" },
      profileWorkspace: "default",
    },
  });
  raw.getProviderProfile.mockImplementation(async () => {
    throw new Error(readFailureCanary);
  });
  return { observed };
}

const release = (llamaCppReference?: string) => ({
  latestV1Release: async () => "v0.1.2",
  lookupV1ImagePin: async () => ({
    kind: "pinned" as const,
    reference: AGENT_IMAGE,
    ...(llamaCppReference ? { llamaCppReference } : {}),
  }),
});

describe("managed llama.cpp export pipeline (#15307)", () => {
  it("exports the server as a v1 llamaCpp service with the release image", async () => {
    const { observed } = mockManagedLlamaCppSource();
    const { result, writeStdout, publish } = await exportLiveSource(release(LLAMA_CPP_IMAGE));

    expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
    const yaml = writeStdout.mock.calls[0]![0];
    const { spec } = asExportedConfig(YAML.parse(yaml));
    expect(spec.services).toEqual({ "llama-cpp": { ...observed.service, image: LLAMA_CPP_IMAGE } });
    expect(spec.inferenceProviders).toEqual({
      "managed-llama-cpp": {
        provider: "openai",
        api: "openai-completions",
        serviceRef: "llama-cpp",
      },
    });
    expect(spec.sandboxes.alpha!.agent.inference.routes[0]).toMatchObject({
      providerRef: "managed-llama-cpp",
    });
    expect(yaml).toContain("services.llama-cpp.serving.contextTokens");
    expect(yaml).toContain("services.llama-cpp.memory.gpuMemoryGiB");
    expect(yaml).not.toContain(readFailureCanary);
    expect(publish).not.toHaveBeenCalled();
  });

  it("writes the image placeholder when the release has no llama-cpp pin", async () => {
    mockManagedLlamaCppSource();
    const { result, writeStdout } = await exportLiveSource(release());
    expect(result).toMatchObject({ ok: true });
    const yaml = writeStdout.mock.calls[0]![0];
    expect(asExportedConfig(YAML.parse(yaml)).spec.services?.["llama-cpp"]).toMatchObject({
      image: `REPLACE-ME@sha256:${"0".repeat(64)}`,
    });
    expect(yaml).toContain("# placeholder services.llama-cpp.image");
  });

  it("stops with the reason that the server cannot move to v1", async () => {
    mockManagedLlamaCppSource();
    const unsupported = "v1 has no hardware profile for this GPU: NVIDIA RTX A6000.";
    vi.mocked(observeManagedLlamaCppForExport).mockReturnValue({ unsupported });
    const { result, writeStdout } = await exportLiveSource(release(LLAMA_CPP_IMAGE));
    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: "observation",
        findings: [{ field: "spec.services", category: "unsupported", diagnostic: unsupported }],
      },
    });
    expect(writeStdout).not.toHaveBeenCalled();
  });

  it("refuses a server whose model differs from the sandbox's route", async () => {
    mockManagedLlamaCppSource("another-model");
    const { result, writeStdout } = await exportLiveSource(release(LLAMA_CPP_IMAGE));
    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: "observation",
        findings: expect.arrayContaining([
          expect.objectContaining({ field: "spec.services", category: "missing-provenance" }),
        ]),
      },
    });
    expect(writeStdout).not.toHaveBeenCalled();
  });
});
