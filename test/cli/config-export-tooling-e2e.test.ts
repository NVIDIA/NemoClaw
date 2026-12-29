// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createLiveExportSnapshotReader: vi.fn(),
  downloadFromSandbox: vi.fn(),
  lookupV1ImagePin: vi.fn(),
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
  lookupV1ImagePin: mocks.lookupV1ImagePin,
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
  CLI_EMBEDDED_URL_SECRET_CANARY,
  CLI_SKILL_SECRET_CANARY,
  CLI_STDIO_SECRET_CANARY,
  runConfigExportCliRoundtrip,
} from "../support/config-export-tooling-cli-harness.ts";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookupV1ImagePin.mockResolvedValue({ kind: "asset-unavailable" });
});

describe("CLI config export end-to-end with real sandbox filesystem inspection (#15306)", () => {
  it("exports OpenClaw skills, remote/SSE/stdio MCP, and tool settings end-to-end without leaking secrets", async () => {
    const outcome = await runConfigExportCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      (download) => mocks.downloadFromSandbox.mockImplementation(download),
      { agent: "openclaw", extraArgs: ["--json"] },
    );

    expect(outcome.exitError).toBeNull();
    expect(outcome.outputExists).toBe(true);
    expect(outcome.outputMode).toBe(0o600);
    expect(outcome.skillsDirExists).toBe(true);
    expect(outcome.exportedSkillFiles).toEqual([
      "triage-helper/SKILL.md",
      "triage-helper/scripts/run.sh",
    ]);
    expect(outcome.readCount).toBe(2);

    const parsed = parseConfigExport(outcome.publishedYaml);
    const safety = inspectConfigExportArtifactSafety(
      `${outcome.stdout}\n${outcome.stderr}\n${outcome.publishedYaml}`,
      [CLI_SKILL_SECRET_CANARY, CLI_STDIO_SECRET_CANARY],
      parsed,
    );
    expect(safety).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });

    const sandbox = parsed.spec.sandboxes.alpha!;
    expect(sandbox.agent.skills).toEqual({
      directories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
      duplicates: "reject",
      bundled: { include: ["github"] },
    });
    expect(sandbox.agent.tools).toEqual({ blocked: ["web_fetch"] });
    expect(sandbox.harness.settings).toEqual({
      interfaces: { dashboard: { port: 18789 } },
      tools: {
        toolSearch: true,
        codeMode: true,
        exec: { notifyOnExit: false },
      },
      plugins: {
        bundled: {
          entries: {
            "memory-core": { config: { dreaming: { enabled: true } } },
          },
        },
      },
    });
    expect(sandbox.agent.integrationRefs).toEqual(["mcp-bookings", "mcp-zephyr"]);
    expect(parsed.spec.integrations).toEqual({
      "mcp-bookings": {
        kind: "api",
        endpoints: ["https://api.githubcopilot.com/mcp"],
        credential: { env: "BOOKINGS_API_KEY" },
        sandboxEnv: "BOOKINGS_API_KEY",
      },
      "mcp-zephyr": {
        kind: "api",
        endpoints: ["https://alerts.example.com/sse"],
        credential: { env: "BOOKINGS_API_KEY" },
        sandboxEnv: "MCP_ZEPHYR_KEY",
        authStyle: "header",
        headerName: "X-Api-Key",
      },
    });
    expect(sandbox.agent.mcp?.servers).toEqual({
      bookings: {
        transport: "streamable-http",
        url: "https://api.githubcopilot.com/mcp",
        exposure: "harness_native",
        custom_headers: {
          Authorization: "Bearer ${BOOKINGS_API_KEY}",
        },
      },
      "local-notes": {
        transport: "stdio",
        url: "node",
        args: ["/sandbox/missing-notes.mjs"],
        env: { LOG_LEVEL: "info" },
        exposure: "harness_native",
      },
      zephyr: {
        transport: "sse",
        url: "https://alerts.example.com/sse",
        exposure: "harness_native",
        custom_headers: {
          "X-Api-Key": "${MCP_ZEPHYR_KEY}",
          "X-Client": "nemoclaw",
        },
      },
    });
    expect(outcome.publishedYaml).toContain("# review skills.directories");
    expect(outcome.publishedYaml).toContain(V1_MIGRATION_WORKSPACE_FILES_URL);
    expect(outcome.publishedYaml).toContain("# review mcp.servers.bookings");
    expect(outcome.publishedYaml).toContain("# review mcp.servers.local-notes");
    expect(outcome.publishedYaml).toContain("# omitted mcp.servers.local-notes.env");
    expect(outcome.publishedYaml).toContain("# omitted plugins.entries.custom-ext");
  });

  it("exports Hermes user skills while filtering .bundled_manifest skills and preserves plugin/tool settings", async () => {
    const outcome = await runConfigExportCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      (download) => mocks.downloadFromSandbox.mockImplementation(download),
      { agent: "hermes" },
    );

    expect(outcome.exitError).toBeNull();
    expect(outcome.outputExists).toBe(true);
    expect(outcome.skillsDirExists).toBe(true);
    expect(outcome.exportedSkillFiles).toEqual(["user-audit/SKILL.md"]);
    const parsed = parseConfigExport(outcome.publishedYaml);
    const safety = inspectConfigExportArtifactSafety(
      outcome.publishedYaml,
      [CLI_SKILL_SECRET_CANARY],
      parsed,
    );
    expect(safety).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });

    const sandbox = parsed.spec.sandboxes.alpha!;
    expect(sandbox.agent.skills).toEqual({
      directories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
      duplicates: "reject",
      bundled: { exclude: ["bundled-core"] },
    });
    expect(sandbox.agent.tools).toEqual({ blocked: ["terminal"] });
    expect(sandbox.harness.settings).toEqual({
      interfaces: { terminal: { port: 9119 } },
      tools: { tool_search: { enabled: false } },
      plugins: { auto_apply: false },
    });
    expect(outcome.publishedYaml).toContain("# omitted tools.enabledGateways");
  });

  it("exports Deep Agents MCP bridge without exporting skills while reporting omitted progressive tool disclosure", async () => {
    const outcome = await runConfigExportCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      (download) => mocks.downloadFromSandbox.mockImplementation(download),
      { agent: "langchain-deepagents-code" },
    );

    expect(outcome.exitError).toBeNull();
    expect(outcome.outputExists).toBe(true);
    expect(outcome.skillsDirExists).toBe(false);
    const parsed = parseConfigExport(outcome.publishedYaml);
    const safety = inspectConfigExportArtifactSafety(
      outcome.publishedYaml,
      [CLI_SKILL_SECRET_CANARY],
      parsed,
    );
    expect(safety).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });

    const sandbox = parsed.spec.sandboxes.alpha!;
    expect(sandbox.agent.skills).toBeUndefined();
    expect(sandbox.agent.mcp?.servers.bookings).toEqual({
      transport: "streamable-http",
      url: "https://api.githubcopilot.com/mcp",
      exposure: "harness_native",
      custom_headers: { Authorization: "Bearer ${BOOKINGS_API_KEY}" },
    });
    expect(sandbox.harness).toEqual({ kind: "nvidia.fabric.langchain.deepagents" });
    expect(outcome.publishedYaml).toContain('# omitted tools.disclosure value="progressive"');
  });

  it.each([
    {
      scenario: "mcp-restricted-bridge" as const,
      expectedCategory: "unsupported",
      expectedField: "spec.sandboxes[].agent.mcp.servers",
    },
    {
      scenario: "deny-tools-bridge" as const,
      expectedCategory: "unsupported",
      expectedField: "spec.sandboxes[].agent.mcp.servers",
    },
    {
      scenario: "drifted-mcp-url" as const,
      expectedCategory: "drifted",
      expectedField: "spec.sandboxes[].agent.mcp.servers",
    },
    {
      scenario: "embedded-url-secret" as const,
      expectedCategory: "unsupported",
      expectedField: "spec.sandboxes[].agent.mcp.servers",
    },
    {
      scenario: "orphan-mcp-provider" as const,
      expectedCategory: "drifted",
      expectedField: "source.sandbox.providers",
    },
  ])(
    "refuses CLI export on $scenario without writing an output file or leaking secrets",
    async ({ scenario, expectedCategory, expectedField }) => {
      const outcome = await runConfigExportCliRoundtrip(
        (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
        (download) => mocks.downloadFromSandbox.mockImplementation(download),
        { agent: "openclaw", scenario },
      );

      expect(outcome.exitError).not.toBeNull();
      expect(outcome.outputExists).toBe(false);
      expect(outcome.skillsDirExists).toBe(false);
      const diagnostic = `${outcome.stdout}\n${outcome.stderr}\n${outcome.exitError?.message ?? ""}`;
      expect(diagnostic).toContain(expectedCategory);
      expect(diagnostic).toContain(expectedField);
      expect(
        inspectConfigExportArtifactSafety(
          diagnostic,
          [CLI_SKILL_SECRET_CANARY, CLI_STDIO_SECRET_CANARY, CLI_EMBEDDED_URL_SECRET_CANARY],
          diagnostic,
        ),
      ).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });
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
