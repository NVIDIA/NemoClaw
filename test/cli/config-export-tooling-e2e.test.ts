// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createLiveExportSnapshotReader: vi.fn(),
  downloadFromSandbox: vi.fn(),
  lookupV1ImagePins: vi.fn(),
}));

vi.mock("../../src/lib/adapters/config/live-export-source", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/adapters/config/live-export-source")>()),
  createLiveExportSnapshotReader: mocks.createLiveExportSnapshotReader,
}));

vi.mock("../../src/lib/actions/sandbox/download", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/actions/sandbox/download")>()),
  downloadFromSandbox: mocks.downloadFromSandbox,
}));

vi.mock("../../src/lib/adapters/config/v1-release-pins", () => ({
  lookupV1ImagePins: mocks.lookupV1ImagePins,
  latestV1Release: async () => undefined,
  isV1ReleaseTag: () => true,
}));

import { EXPORTED_SKILLS_MOUNT_TARGET } from "../../src/lib/domain/config/export-document.ts";
import { V1_MIGRATION_WORKSPACE_FILES_URL } from "../../src/lib/domain/config/export-omissions.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "../e2e/live/config-export/config-export-validation.ts";
import {
  CLI_SKILL_SECRET_CANARY,
  runConfigExportCliRoundtrip,
} from "../support/config-export-tooling-cli-harness.ts";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookupV1ImagePins.mockResolvedValue({
    agent: { kind: "asset-unavailable" },
    vllm: { kind: "asset-unavailable" },
    llamaCpp: { kind: "asset-unavailable" },
  });
});

describe("nemoclaw config export CLI skills end-to-end (#15306)", () => {
  it.each([
    {
      agent: "openclaw" as const,
      expectedFiles: ["triage-helper/SKILL.md", "triage-helper/scripts/run.sh"],
      expectedBundled: { include: ["github"] },
    },
    {
      agent: "hermes" as const,
      expectedFiles: ["ops-notes/SKILL.md"],
      expectedBundled: { enabled: true },
    },
  ])(
    "exports real sandbox skills for $agent to <skills-dir>/<name>/ and writes /sandbox/skills in YAML",
    async ({ agent, expectedFiles, expectedBundled }) => {
      const outcome = await runConfigExportCliRoundtrip(
        (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
        (download) => mocks.downloadFromSandbox.mockImplementation(download),
        { agent },
      );
      expect(outcome.exitError).toBeNull();
      expect(outcome.outputExists).toBe(true);
      expect(outcome.outputMode).toBe(0o600);
      expect(outcome.skillsDirExists).toBe(true);
      expect(outcome.exportedSkillFiles).toEqual(expectedFiles);
      expect(outcome.publishedYaml).toContain("# nemoclaw-export-report: 1");
      expect(outcome.publishedYaml).toContain("# review skills.directories ");
      expect(outcome.publishedYaml).toContain(V1_MIGRATION_WORKSPACE_FILES_URL);
      expect(outcome.publishedYaml).not.toContain(CLI_SKILL_SECRET_CANARY);
      expect(outcome.stderr).not.toContain(CLI_SKILL_SECRET_CANARY);
      const parsed = parseConfigExport(outcome.publishedYaml);
      const safety = inspectConfigExportArtifactSafety(
        outcome.publishedYaml,
        [CLI_SKILL_SECRET_CANARY],
        parsed,
      );
      expect(safety).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });
      expect(parsed.spec.sandboxes.alpha?.agent.skills).toEqual({
        directories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
        duplicates: "reject",
        bundled: expectedBundled,
      });
    },
  );

  it.each(["openclaw", "hermes"] as const)(
    "refuses duplicate enabled skill names for %s without writing YAML or skills directory",
    async (agent) => {
      const outcome = await runConfigExportCliRoundtrip(
        (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
        (download) => mocks.downloadFromSandbox.mockImplementation(download),
        { agent, scenario: "duplicate-skill-name" },
      );
      expect(outcome.exitError).not.toBeNull();
      expect(outcome.outputExists).toBe(false);
      expect(outcome.skillsDirExists).toBe(false);
      expect(outcome.exitError?.message).toContain("spec.sandboxes[].agent.skills (ambiguous):");
    },
  );

  it("writes skills into an explicit --skills-dir path", async () => {
    const outcome = await runConfigExportCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      (download) => mocks.downloadFromSandbox.mockImplementation(download),
      { agent: "openclaw", customSkillsDirName: "custom-exported-skills" },
    );
    expect(outcome.exitError).toBeNull();
    expect(outcome.skillsDirExists).toBe(true);
    expect(outcome.exportedSkillFiles).toEqual([
      "triage-helper/SKILL.md",
      "triage-helper/scripts/run.sh",
    ]);
    expect(outcome.publishedYaml).toContain("custom-exported-skills");
  });
});
