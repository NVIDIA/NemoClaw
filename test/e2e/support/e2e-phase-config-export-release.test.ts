// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import { instance } from "./config-export-consumer-evidence-fixture.ts";
import { parseConfigExport } from "../live/config-export/config-export-validation.ts";
import {
  document,
  serialized,
  target,
  dependencies,
  successfulHost,
  refusalHost,
  fixture,
  captureFailure,
  cleanupFixtureDirectories,
} from "./config-export-phase-test-fixture.ts";

afterEach(cleanupFixtureDirectories);
describe("automatic config export release evidence", () => {
  it("validates a default-version export against newer independently observed release pins", async () => {
    const candidate = document();
    const imageRef = `ghcr.io/nvidia/nemoclaw/v1/openclaw@sha256:${"a".repeat(64)}`;
    Object.assign(candidate.spec.sandboxes.sandbox!.image, { ref: imageRef });
    const inputs = dependencies({ parsedDocument: candidate });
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
    const test = fixture({
      dependencies: inputs,
      host: successfulHost(`${header}${JSON.stringify(document())}`),
    });

    await captureFailure(test.phase.from(target("required"), instance()));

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
      const test = fixture({ dependencies: inputs });

      await captureFailure(test.phase.from(target("required"), instance()));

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
    ["openclaw", "brave"],
    ["openclaw", "tavily"],
    ["hermes", "tavily"],
  ] as const)("parses the source schema for %s %s API bindings", (agent, searchProvider) => {
    const candidate = document({ agent, searchProvider });
    expect(parseConfigExport(serialized(candidate))).toEqual(candidate);
  });
  it("keeps the Podman runtime refusal for a source with web search", async () => {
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
  });
});
