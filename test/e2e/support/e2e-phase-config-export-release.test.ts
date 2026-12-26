// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  instance,
  SECRET,
  ENCODED_SECRET,
  INTERNAL_TRANSPORT,
} from "./config-export-consumer-evidence-fixture.ts";
import { parseConfigExport } from "../live/config-export/config-export-validation.ts";
import {
  SEARCH_RELEASE_REFUSAL,
  PINNED_CONSUMER_EVIDENCE,
  searchReleaseFailure,
  document,
  serialized,
  searchConsumerEvidence,
  target,
  dependencies,
  successfulHost,
  refusalHost,
  fixture,
  captureFailure,
  cleanupFixtureDirectories,
} from "./config-export-phase-test-fixture.ts";

afterEach(cleanupFixtureDirectories);
describe("automatic config export released parser contract", () => {
  it("validates a default-version export against newer independently observed release pins", async () => {
    const candidate = document();
    const imageRef = `ghcr.io/nvidia/nemoclaw/v1/openclaw@sha256:${"a".repeat(64)}`;
    Object.assign(candidate.spec.sandboxes.sandbox!.image, { ref: imageRef });
    const consumer = structuredClone(PINNED_CONSUMER_EVIDENCE);
    consumer.sandboxes.sandbox!.imageRef = imageRef;
    const inputs = dependencies({ parsedDocument: candidate });
    inputs.validateWithPinnedV1 = () => consumer;
    inputs.releasePins = {
      latestStableRelease: vi.fn(async () => "v0.1.1"),
      releasePins: vi.fn(async () => ({
        release: "v0.1.1",
        agentImages: [{ adapters: ["nvidia.fabric.openclaw"], reference: imageRef }],
      })),
    };
    const host = successfulHost(`# release tag="v0.1.1"\n${JSON.stringify(candidate)}`);
    const test = fixture({ dependencies: inputs, host });

    const evidence = await test.phase.from(target("required"), instance());

    expect(host.nemoclaw.mock.calls[0]![0]).not.toContain("--version");
    expect(inputs.releasePins.releasePins).toHaveBeenCalledWith("v0.1.1");
    expect(evidence).toMatchObject({
      classification: "success",
      passed: true,
      expected: { imageRef },
      observed: { imageRef },
      consumer: { passed: true },
      cleanup: { succeeded: true },
    });
    expect(evidence).toHaveProperty("export");
  });
  it.each([
    ["missing", ""],
    ["stale", '# release tag="v0.0.9"\n'],
    ["duplicate", '# release tag="v0.1.0"\n# release tag="v0.1.0"\n'],
  ])("rejects a %s release header without publishing accepted output", async (_name, header) => {
    const inputs = dependencies();
    inputs.validateWithPinnedV1 = vi.fn();
    const test = fixture({
      dependencies: inputs,
      host: successfulHost(`${header}${JSON.stringify(document())}`),
    });

    await captureFailure(test.phase.from(target("required"), instance()));

    expect(inputs.validateWithPinnedV1).not.toHaveBeenCalled();
    expect(test.writes.at(-1)).toMatchObject({
      classification: "failure",
      failureStage: "verification",
      passed: false,
      cleanup: { succeeded: true },
    });
    expect(test.writes.at(-1)).not.toHaveProperty("export");
  });
  it.each(["latestStableRelease", "releasePins"] as const)(
    "propagates an asynchronous %s lookup failure without accepting the export",
    async (operation) => {
      const inputs = dependencies();
      inputs.releasePins![operation] = vi.fn(async () => {
        throw new Error("Release lookup unavailable (test infrastructure, not the export)");
      });
      inputs.validateWithPinnedV1 = vi.fn();
      const test = fixture({ dependencies: inputs });

      await captureFailure(test.phase.from(target("required"), instance()));

      expect(inputs.validateWithPinnedV1).not.toHaveBeenCalled();
      expect(test.writes.at(-1)).toMatchObject({
        classification: "failure",
        failureStage: "verification",
        passed: false,
        cleanup: { succeeded: true },
      });
      expect(test.writes.at(-1)).not.toHaveProperty("export");
    },
  );
  it.each([
    ["openclaw", "brave", "BRAVE_API_KEY"],
    ["openclaw", "tavily", "TAVILY_API_KEY"],
    ["hermes", "tavily", "TAVILY_API_KEY"],
  ] as const)(
    "verifies the pinned-release refusal for %s %s without claiming a parsed export",
    async (agent, provider, credentialReference) => {
      const inputs = dependencies({
        agent,
        searchProvider: provider,
        features: { webSearch: true },
        credentialRefs: ["NVIDIA_INFERENCE_API_KEY", credentialReference],
      });
      inputs.validateWithPinnedV1 = vi.fn();
      const host = refusalHost(searchReleaseFailure());
      const test = fixture({ dependencies: inputs, host });

      const evidence = await test.phase.from(target("required"), { ...instance(), agent });

      expect(host.nemoclaw).toHaveBeenCalledWith(
        expect.arrayContaining(["--version", "v0.1.0"]),
        expect.objectContaining({ persistArtifacts: false, timeoutMs: 120_000 }),
      );
      expect(inputs.validateWithPinnedV1).not.toHaveBeenCalled();
      expect(evidence).toMatchObject({
        expectation: "expected-refusal",
        classification: "expected-refusal",
        expectedRefusalCategory: "release-integration",
        observedRefusalCategory: "release-integration",
        passed: true,
        expected: { enabledFeatures: ["webSearch"] },
        command: { exitCode: 1, signal: null, timedOut: false, outputPublished: false },
        security: { knownSecretsAbsent: true, internalTransportsAbsent: true },
        cleanup: { registeredBeforeExport: true, succeeded: true },
        verifications: [expect.objectContaining({ id: "sourceRegistryUnchanged", passed: true })],
      });
      expect(evidence).not.toHaveProperty("export");
      expect(evidence).not.toHaveProperty("consumer");
    },
  );
  // The source schema remains checked offline, but a newer consumer does not qualify a release.
  it.each([
    ["openclaw", "brave"],
    ["openclaw", "tavily"],
    ["hermes", "tavily"],
  ] as const)("parses the source schema for %s %s API bindings", (agent, searchProvider) => {
    const candidate = document({ agent, searchProvider });
    expect(parseConfigExport(serialized(candidate))).toEqual(candidate);
  });
  it.each([
    ["wrong release", SEARCH_RELEASE_REFUSAL.replace("v0.1.0", "v0.1.1")],
    ["wrong field", SEARCH_RELEASE_REFUSAL.replace("source.webSearch", "source.workload")],
    ["wrong reason", SEARCH_RELEASE_REFUSAL.replace("kind: api rules", "image pin")],
    ["unrelated unsupported refusal", "Config export failed (unsupported)."],
  ])("rejects a search refusal with %s", async (_name, message) => {
    const test = fixture({
      dependencies: dependencies({ searchProvider: "tavily", features: { webSearch: true } }),
      host: refusalHost(searchReleaseFailure(message)),
    });
    await captureFailure(test.phase.from(target("required"), instance()));
    expect(test.writes.at(-1)).toMatchObject({ classification: "failure", failureStage: "export" });
    expect(test.writes.at(-1)).not.toHaveProperty("export");
  });
  it("rejects a matching search message outside the CLI JSON error envelope", async () => {
    const test = fixture({
      dependencies: dependencies({ searchProvider: "tavily", features: { webSearch: true } }),
      host: refusalHost(SEARCH_RELEASE_REFUSAL),
    });
    await captureFailure(test.phase.from(target("required"), instance()));
    expect(test.writes.at(-1)).toMatchObject({ classification: "failure", failureStage: "export" });
  });
  it.each([
    ["non-CLI exit", { exitCode: 2 }, "export"],
    ["signal", { signal: "SIGTERM" }, "transport"],
    ["timeout", { timedOut: true }, "transport"],
  ] as const)("rejects a matching search refusal with %s", async (_name, change, failureStage) => {
    const host = refusalHost(searchReleaseFailure());
    const response = await host.nemoclaw();
    host.nemoclaw.mockResolvedValue({ ...response, ...change } as typeof response);
    const test = fixture({
      dependencies: dependencies({ searchProvider: "tavily", features: { webSearch: true } }),
      host,
    });
    await captureFailure(test.phase.from(target("required"), instance()));
    expect(test.writes.at(-1)).toMatchObject({ classification: "failure", failureStage });
  });
  it("fails if a precisely refused search export changes the registry", async () => {
    const inputs = dependencies({ searchProvider: "tavily", features: { webSearch: true } });
    const registry = inputs.loadRegistry();
    inputs.loadRegistry = () => registry;
    const host = refusalHost(searchReleaseFailure());
    const response = await host.nemoclaw();
    host.nemoclaw.mockImplementation(async () => {
      registry.sandboxes.sandbox!.model = "changed-model";
      return response;
    });
    const test = fixture({ dependencies: inputs, host });
    await captureFailure(test.phase.from(target("required"), instance()));
    expect(test.writes.at(-1)).toMatchObject({
      classification: "failure",
      failureStage: "verification",
      verifications: [expect.objectContaining({ id: "sourceRegistryUnchanged", passed: false })],
    });
  });
  it.each([
    ["credential", SECRET],
    ["encoded credential", ENCODED_SECRET],
    ["internal transport", INTERNAL_TRANSPORT],
  ])("rejects %s material elsewhere in a matching search refusal", async (_name, sensitive) => {
    const test = fixture({
      dependencies: dependencies({ searchProvider: "tavily", features: { webSearch: true } }),
      host: refusalHost(
        JSON.stringify({ error: { message: SEARCH_RELEASE_REFUSAL, detail: sensitive } }),
      ),
      secret: SECRET,
    });
    await captureFailure(test.phase.from(target("required"), instance()));
    expect(test.writes.at(-1)).toMatchObject({
      classification: "failure",
      failureStage: "security",
    });
    expect(JSON.stringify(test.writes)).not.toContain(sensitive);
    expect(test.writes.at(-1)).not.toHaveProperty("export");
  });
  it("rejects live search state that disagrees with the scenario manifest", async () => {
    const test = fixture({
      dependencies: dependencies({ searchProvider: "tavily", features: { webSearch: false } }),
      host: refusalHost(searchReleaseFailure()),
    });
    await captureFailure(test.phase.from(target("required"), instance()));
    expect(test.writes.at(-1)).toMatchObject({
      classification: "failure",
      failureStage: "observation",
    });
    expect(test.host.nemoclaw).not.toHaveBeenCalled();
  });
  it("keeps the Podman runtime refusal ahead of the released search schema refusal", async () => {
    const inputs = dependencies({ searchProvider: "tavily", features: { webSearch: true } });
    const registry = inputs.loadRegistry();
    registry.sandboxes.sandbox!.openshellDriver = "podman";
    inputs.loadRegistry = () => registry;
    const host = refusalHost(
      JSON.stringify({
        error: {
          message:
            "Config export failed (unsupported).\nspec.sandboxes[].runtime.provider (unsupported): V1alpha1 export currently supports the Docker runtime; Podman compatibility is deferred.",
        },
      }),
    );
    const test = fixture({ dependencies: inputs, host });
    const evidence = await test.phase.from(target("required"), instance());
    expect(evidence).toMatchObject({
      classification: "expected-refusal",
      expectedRefusalCategory: "unsupported",
    });
    expect(evidence).not.toHaveProperty("consumer");
  });
  it("rejects search from the parsed consumer when the source has search disabled (#12138)", async () => {
    const inputs = dependencies({ features: { webSearch: false } });
    inputs.parseConfig = parseConfigExport;
    inputs.validateWithPinnedV1 = () =>
      searchConsumerEvidence("openclaw", {
        provider: "tavily",
        credentialReference: "TAVILY_API_KEY",
      });
    const test = fixture({ dependencies: inputs, host: successfulHost(serialized(document())) });
    await captureFailure(test.phase.from(target("required"), instance()));
    expect(test.writes.at(-1)).toMatchObject({
      failureStage: "verification",
      consumer: { passed: false },
    });
    expect(test.writes.at(-1)).not.toHaveProperty("export");
  });
  it.each([undefined, ["brave-search"], ["tavily-search"]] as const)(
    "rejects published search output with grant %j instead of the release refusal",
    async (integrationRefs) => {
      const candidate = document({ searchProvider: "tavily" });
      Object.assign(candidate.spec.sandboxes.sandbox!.agent, { integrationRefs });
      const inputs = dependencies({ searchProvider: "tavily", features: { webSearch: true } });
      inputs.parseConfig = parseConfigExport;
      inputs.validateWithPinnedV1 = vi.fn();
      const test = fixture({ dependencies: inputs, host: successfulHost(serialized(candidate)) });
      await captureFailure(test.phase.from(target("required"), instance()));
      expect(test.writes.at(-1)).toMatchObject({
        classification: "failure",
        failureStage: "export",
        command: { outputPublished: true },
      });
      expect(inputs.validateWithPinnedV1).not.toHaveBeenCalled();
      expect(test.writes.at(-1)).not.toHaveProperty("export");
    },
  );
});
