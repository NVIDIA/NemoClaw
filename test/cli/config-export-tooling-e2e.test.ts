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
  CLI_EMBEDDED_URL_SECRET_CANARY,
  CLI_SKILL_SECRET_CANARY,
  CLI_STDIO_SECRET_CANARY,
  runConfigExportCliRoundtrip,
} from "../support/config-export-tooling-cli-harness.ts";
import { createV1ParseConsumer, summarizeV1Parse } from "../support/v1-parse-consumer.ts";

const consumer = createV1ParseConsumer();
afterAll(consumer.dispose);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookupV1ImagePin.mockResolvedValue({ kind: "asset-unavailable" });
});

describe("CLI config export end-to-end with real sandbox filesystem inspection (#15306)", () => {
  it("exports OpenClaw skills, remote/SSE/stdio MCP, and tool settings end-to-end without leaking secrets", async () => {
    const outcome = await runConfigExportCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      { agent: "openclaw", extraArgs: ["--json"] },
    );

    expect(outcome.exitError).toBeNull();
    expect(outcome.outputExists).toBe(true);
    expect(outcome.outputMode).toBe(0o600);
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
      directories: [{ skill: "/sandbox/.openclaw/workspace/skills/triage-helper" }],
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
    expect(outcome.publishedYaml).toContain("# review mcp.servers.bookings");
    expect(outcome.publishedYaml).toContain("# review mcp.servers.local-notes");
    expect(outcome.publishedYaml).toContain("# omitted mcp.servers.local-notes.env");
    expect(outcome.publishedYaml).toContain("# omitted plugins.entries.custom-ext");
  });

  it("exports Hermes user skills while filtering .bundled_manifest skills and preserves plugin/tool settings", async () => {
    const outcome = await runConfigExportCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      { agent: "hermes" },
    );

    expect(outcome.exitError).toBeNull();
    expect(outcome.outputExists).toBe(true);
    const parsed = parseConfigExport(outcome.publishedYaml);
    const safety = inspectConfigExportArtifactSafety(
      outcome.publishedYaml,
      [CLI_SKILL_SECRET_CANARY],
      parsed,
    );
    expect(safety).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });

    const sandbox = parsed.spec.sandboxes.alpha!;
    expect(sandbox.agent.skills).toEqual({
      directories: [{ skill: "/sandbox/.hermes/skills/user-audit" }],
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

  it("exports Deep Agents skills and MCP bridge while reporting omitted progressive tool disclosure", async () => {
    const outcome = await runConfigExportCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      { agent: "langchain-deepagents-code" },
    );

    expect(outcome.exitError).toBeNull();
    expect(outcome.outputExists).toBe(true);
    const parsed = parseConfigExport(outcome.publishedYaml);
    const safety = inspectConfigExportArtifactSafety(
      outcome.publishedYaml,
      [CLI_SKILL_SECRET_CANARY],
      parsed,
    );
    expect(safety).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });

    const sandbox = parsed.spec.sandboxes.alpha!;
    expect(sandbox.agent.skills).toEqual({
      directories: [{ skill: "/sandbox/.deepagents/agent/skills/repo-helper" }],
      duplicates: "reject",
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
        { agent: "openclaw", scenario },
      );

      expect(outcome.exitError).not.toBeNull();
      expect(outcome.outputExists).toBe(false);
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

  it
    .runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1")
    .each(["openclaw", "hermes", "langchain-deepagents-code"] as const)(
    "parses the unedited CLI %s tooling export with the pinned v1 SDK",
    testTimeoutOptions(15 * 60_000),
    async (agent) => {
      const outcome = await runConfigExportCliRoundtrip(
        (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
        { agent },
      );

      expect(outcome.exitError).toBeNull();
      const parsed = consumer.parse(outcome.publishedYaml);
      const summary = summarizeV1Parse(parsed);
      expect(summary.sandboxes.alpha?.mcpServers).toContain("bookings");
      expect(summary.sandboxes.alpha?.skillDirectories).toHaveLength(1);
      expect(summary.integrations["mcp-bookings"]).toEqual({
        endpoints: ["https://api.githubcopilot.com/mcp"],
        credentialReference: "BOOKINGS_API_KEY",
      });
      expect(parsed.document.spec.integrations["mcp-bookings"]).toMatchObject({
        kind: "api",
        sandboxEnv: "BOOKINGS_API_KEY",
      });
    },
  );
});
