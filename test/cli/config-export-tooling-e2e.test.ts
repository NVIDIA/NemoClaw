// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createLiveExportSnapshotReader: vi.fn(),
  lookupV1ImagePin: vi.fn(),
}));

vi.mock("../../src/lib/adapters/config/live-export-source", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/adapters/config/live-export-source")>()),
  createLiveExportSnapshotReader: mocks.createLiveExportSnapshotReader,
}));

vi.mock("../../src/lib/adapters/config/v1-release-pins", () => ({
  lookupV1ImagePin: mocks.lookupV1ImagePin,
  latestV1Release: async () => undefined,
  isV1ReleaseTag: () => true,
}));

import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "../e2e/live/config-export/config-export-validation.ts";
import { testTimeoutOptions } from "../helpers/timeouts.ts";
import {
  CLI_SKILL_SECRET_CANARY,
  runConfigExportCliRoundtrip,
} from "../support/config-export-tooling-cli-harness.ts";
import { createV1ParseConsumer, summarizeV1Parse } from "../support/v1-parse-consumer.ts";

const consumer = createV1ParseConsumer();
afterAll(consumer.dispose);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookupV1ImagePin.mockResolvedValue({ kind: "asset-unavailable" });
});

describe("nemoclaw config export CLI skills end-to-end (#15306)", () => {
  it.each(["openclaw", "hermes", "langchain-deepagents-code"] as const)(
    "exports real sandbox skills for %s without leaking SKILL.md body secrets",
    async (agent) => {
      const outcome = await runConfigExportCliRoundtrip(
        (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
        { agent },
      );
      expect(outcome.exitError).toBeNull();
      expect(outcome.outputExists).toBe(true);
      expect(outcome.outputMode).toBe(0o600);
      expect(outcome.publishedYaml).toContain("# nemoclaw-export-report: 1");
      expect(outcome.publishedYaml).toContain("# review skills.directories ");
      expect(outcome.publishedYaml).not.toContain(CLI_SKILL_SECRET_CANARY);
      expect(outcome.stderr).not.toContain(CLI_SKILL_SECRET_CANARY);
      const parsed = parseConfigExport(outcome.publishedYaml);
      const safety = inspectConfigExportArtifactSafety(
        outcome.publishedYaml,
        [CLI_SKILL_SECRET_CANARY],
        parsed,
      );
      expect(safety).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });
      expect(parsed.spec.sandboxes.alpha?.agent.skills?.directories).toHaveLength(1);
      expect(parsed.spec.sandboxes.alpha?.agent.skills?.duplicates).toBe("reject");
    },
  );

  it.runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1")(
    "parses CLI skills exports for all three agents with the pinned v1 SDK",
    testTimeoutOptions(15 * 60_000),
    async () => {
      const openclaw = await runConfigExportCliRoundtrip(
        (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
        { agent: "openclaw" },
      );
      const hermes = await runConfigExportCliRoundtrip(
        (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
        { agent: "hermes" },
      );
      const dcode = await runConfigExportCliRoundtrip(
        (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
        { agent: "langchain-deepagents-code" },
      );

      expect(
        summarizeV1Parse(consumer.parse(openclaw.publishedYaml)).sandboxes.alpha?.skillDirectories,
      ).toHaveLength(1);
      expect(
        summarizeV1Parse(consumer.parse(hermes.publishedYaml)).sandboxes.alpha?.skillDirectories,
      ).toHaveLength(1);
      expect(
        summarizeV1Parse(consumer.parse(dcode.publishedYaml)).sandboxes.alpha?.skillDirectories,
      ).toHaveLength(1);
    },
  );
});
