// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { Check } from "typebox/value";
import { afterAll, describe, expect, it } from "vitest";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import { SEARCH_API_DEFINITIONS, V1_IMAGE_REF_PLACEHOLDER } from "./export-document";
import {
  createV1ParseConsumer,
  summarizeV1Parse,
} from "../../../../test/support/v1-parse-consumer";
import { testTimeoutOptions } from "../../../../test/helpers/timeouts";
import {
  braveSnapshot,
  dcodeSnapshot,
  hermesManagedAuthSnapshot,
  hermesSnapshot,
  proxySnapshot,
  sandboxId,
  snapshot,
  tavilySnapshot,
  toolingSnapshot,
  tunedSnapshot,
} from "./export-source-test-fixture";

const consumer = createV1ParseConsumer();
afterAll(consumer.dispose);

// The v1 example at the pinned revision that declares each agent's Fabric adapter.
const V1_EXAMPLE = {
  openclaw: "examples/agents/fabric-openclaw.yaml",
  hermes: "examples/agents/fabric-hermes.yaml",
  deepagents: "examples/agents/fabric.yaml",
} as const;

const cases = [
  { name: "openclaw", source: snapshot, example: V1_EXAMPLE.openclaw },
  { name: "hermes", source: hermesSnapshot, example: V1_EXAMPLE.hermes },
  { name: "deepagents", source: dcodeSnapshot, example: V1_EXAMPLE.deepagents },
  { name: "openclaw tuned", source: tunedSnapshot, example: V1_EXAMPLE.openclaw },
  { name: "openclaw brave", source: braveSnapshot, example: V1_EXAMPLE.openclaw },
  {
    name: "openclaw tavily",
    source: () => tavilySnapshot("openclaw"),
    example: V1_EXAMPLE.openclaw,
  },
  { name: "hermes tavily", source: () => tavilySnapshot("hermes"), example: V1_EXAMPLE.hermes },
  { name: "openclaw proxy", source: proxySnapshot, example: V1_EXAMPLE.openclaw },
  { name: "hermes managed auth", source: hermesManagedAuthSnapshot, example: V1_EXAMPLE.hermes },
  {
    name: "openclaw skills, MCP, and tool settings",
    source: () => toolingSnapshot("openclaw"),
    example: V1_EXAMPLE.openclaw,
  },
  {
    name: "hermes skills, MCP, and tool settings",
    source: () => toolingSnapshot("hermes"),
    example: V1_EXAMPLE.hermes,
  },
  {
    name: "deepagents skills and MCP",
    source: () => toolingSnapshot("langchain-deepagents-code"),
    example: V1_EXAMPLE.deepagents,
  },
];

describe("parsed web-search and MCP integration shape (#14580, #15388, #15306)", () => {
  it.runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1").each([
    { name: "openclaw brave", source: braveSnapshot, provider: "brave" },
    { name: "openclaw tavily", source: () => tavilySnapshot("openclaw"), provider: "tavily" },
    { name: "hermes tavily", source: () => tavilySnapshot("hermes"), provider: "tavily" },
  ] as const)(
    "$name keeps every search API field through Document::parse",
    testTimeoutOptions(15 * 60_000),
    async ({ source, provider }) => {
      const exported = await exportSnapshots([source()]);
      const { document } = consumer.parse(exported.writeStdout.mock.calls[0]![0]);
      const name = `${provider}-search`;
      expect(document.spec.integrations).toEqual({
        [name]: {
          ...SEARCH_API_DEFINITIONS[provider],
          credential: { env: provider === "brave" ? "BRAVE_API_KEY" : "TAVILY_API_KEY" },
        },
      });
      expect(document.spec.sandboxes.alpha.agent.integrationRefs).toEqual([name]);
    },
  );

  it.runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1").each([
    { provider: "brave", source: braveSnapshot },
    { provider: "tavily", source: () => tavilySnapshot("openclaw") },
  ] as const)(
    "OpenClaw $provider keeps its plugin, dashboard port, volume, and driver setting through Document::parse",
    testTimeoutOptions(15 * 60_000),
    async ({ source, provider }) => {
      const exported = await exportSnapshots([source()]);
      const { document } = consumer.parse(exported.writeStdout.mock.calls[0]![0]);
      const sandbox = document.spec.sandboxes.alpha;
      expect(sandbox.harness.settings).toEqual({
        interfaces: { dashboard: { port: 18_789 } },
        tools: { toolSearch: true },
        plugins: {
          external: {
            paths: [`/sandbox/plugins/${provider}`],
            entries: { [provider]: { enabled: true } },
          },
        },
      });
      expect(
        Check(consumer.adapterSettingsSchema("nvidia.fabric.openclaw"), sandbox.harness.settings),
      ).toBe(true);
      expect(sandbox.driverConfig.docker.mounts).toEqual([
        {
          type: "volume",
          source: `openclaw-search-plugins-${sandboxId}`,
          target: "/sandbox/plugins",
          read_only: true,
        },
      ]);
      expect(document.spec.gateway.config).toEqual({
        "openshell.drivers.docker": { allow_driver_config: true },
      });
    },
  );

  it.runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1")(
    "exposes skills, MCP servers, and collision-free MCP API integrations in the parsed v1 document",
    testTimeoutOptions(15 * 60_000),
    async () => {
      const exported = await exportSnapshots([toolingSnapshot("openclaw")]);
      const parsed = consumer.parse(exported.writeStdout.mock.calls[0]![0]);
      const summary = summarizeV1Parse(parsed);
      expect(summary.sandboxes.alpha).toMatchObject({
        integrationRefs: ["mcp-bookings", "mcp-alerts"],
        skillDirectories: [
          { skill: "/sandbox/.openclaw/workspace/skills/openclaw-skill-cli-fixture" },
        ],
        mcpServers: ["alerts", "bookings", "local-notes"],
      });
      expect(summary.integrations).toEqual({
        "mcp-bookings": {
          endpoints: ["https://api.githubcopilot.com/mcp"],
          credentialReference: "BOOKINGS_API_KEY",
        },
        "mcp-alerts": {
          endpoints: ["https://alerts.example.com/sse"],
          credentialReference: "BOOKINGS_API_KEY",
        },
      });
      expect(parsed.document.spec.integrations).toMatchObject({
        "mcp-bookings": {
          sandboxEnv: "BOOKINGS_API_KEY",
        },
        "mcp-alerts": { sandboxEnv: "MCP_ALERTS_KEY" },
      });
    },
  );
});

describe("parsed terminal interface shape and Fabric adapter schemas (#15438)", () => {
  it.runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1").each([
    {
      label: "OpenClaw gateway-backed dashboard.port",
      source: snapshot,
      adapter: "nvidia.fabric.openclaw",
      expectedSettings: {
        interfaces: { dashboard: { port: 18_789 } },
        tools: { toolSearch: true },
      },
    },
    {
      label: "Hermes terminal.port 9119",
      source: hermesSnapshot,
      adapter: "nvidia.fabric.hermes",
      expectedSettings: {
        interfaces: { terminal: { port: 9119 } },
        tools: { tool_search: { enabled: true } },
      },
    },
  ] as const)(
    "parses $label and validates against the pinned Fabric adapter schema",
    testTimeoutOptions(15 * 60_000),
    async ({ source, adapter, expectedSettings }) => {
      const exported = await exportSnapshots([source()]);
      const { document } = consumer.parse(exported.writeStdout.mock.calls[0]![0]);
      const settings = document.spec.sandboxes.alpha.harness.settings;
      expect(settings).toEqual(expectedSettings);
      expect(Check(consumer.adapterSettingsSchema(adapter), settings)).toBe(true);
    },
  );
});

describe("config export parses on current v1 (#14580)", () => {
  it.runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1").each(cases)(
    "$name export passes Document::parse and names the Fabric adapter v1's example declares",
    testTimeoutOptions(15 * 60_000),
    async ({ source, example }) => {
      const exported = await exportSnapshots([source()]);
      expect(exported.outcome.ok).toBe(true);
      const { document } = consumer.parse(exported.writeStdout.mock.calls[0]![0]);
      expect(document.spec.gateway.target.docker.port).toBe(8080);
      const sandboxes = Object.values(document.spec.sandboxes) as Array<{
        harness: { kind: string };
        image: { ref: string };
      }>;
      expect(sandboxes).toHaveLength(1);
      // v1 accepts any nonempty kind, so a parse alone does not prove the adapter ID. Compare it
      // with the kind v1's own example for this agent declares at the pinned revision.
      const declared = consumer.exampleHarnessKinds(example);
      expect(declared).toHaveLength(1);
      expect(sandboxes[0]!.harness.kind).toBe(declared[0]);
      // This fixture supplies no release pins, so the export carries the placeholder.
      expect(sandboxes[0]!.image.ref).toBe(V1_IMAGE_REF_PLACEHOLDER);
    },
  );
});
