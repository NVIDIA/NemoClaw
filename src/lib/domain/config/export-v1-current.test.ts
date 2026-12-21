// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { Check } from "typebox/value";
import { afterAll, describe, expect, it } from "vitest";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import { renderCanonicalNemoClawConfig } from "../../config/canonical";
import {
  parseNemoClawConfigDocumentName,
  parseNemoClawConfigDocumentUid,
} from "../../config/model";
import {
  buildExportConfig,
  SEARCH_API_DEFINITIONS,
  V1_IMAGE_REF_PLACEHOLDER,
} from "./export-document";
import type { VerifiedExportSource } from "./export-evidence";
import { exportOmissions } from "./export-omissions";
import { renderExportReportHeader } from "./export-report";
import { createV1ParseConsumer } from "../../../../test/support/v1-parse-consumer";
import { testTimeoutOptions } from "../../../../test/helpers/timeouts";
import {
  braveSnapshot,
  canonicalPolicy,
  dcodeSnapshot,
  hermesManagedAuthSnapshot,
  hermesSnapshot,
  proxySnapshot,
  sandboxId,
  snapshot,
  tavilySnapshot,
  tunedSnapshot,
} from "./export-source-test-fixture";

const consumer = createV1ParseConsumer();
afterAll(consumer.dispose);

// The v1 example at the pinned revision that declares each agent's Fabric adapter.
const V1_EXAMPLE = {
  openclaw: "examples/agents/fabric-openclaw.yaml",
  hermes: "examples/agents/fabric-hermes.yaml",
  deepagents: "examples/agents/fabric.yaml",
  pi: "examples/agents/fabric-pi.yaml",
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
];

function admittedPiYaml(explicitTerminal: boolean): string {
  const uid = parseNemoClawConfigDocumentUid(sandboxId);
  const source = {
    sandboxName: "alpha",
    agent: "pi",
    runtime: {
      provider: "docker",
      imageRef: "ghcr.io/nvidia/nemoclaw/pi-sandbox@sha256:" + "e".repeat(64),
    },
    gateway: { name: "nemoclaw", port: 8080 },
    inference: {
      provider: "openai-api",
      model: "gpt-5",
      api: "openai-completions",
      endpoint: "https://api.openai.com/v1",
      credentialEnv: "OPENAI_API_KEY",
    },
    ...(explicitTerminal ? { interfaces: { terminal: {} } } : {}),
    policy: canonicalPolicy,
  } as unknown as VerifiedExportSource;
  const config = buildExportConfig(source, {
    documentName: parseNemoClawConfigDocumentName("alpha"),
    documentUid: uid,
  });
  const rendered = renderCanonicalNemoClawConfig(config);
  return (
    renderExportReportHeader(exportOmissions(source, uid), config.spec.gateway.target.docker.port) +
    rendered.yaml
  );
}

describe("parsed web-search shape (#14580, #15388)", () => {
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
});

describe("parsed terminal interface shape and Fabric adapter schemas (#15438)", () => {
  it.runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1")(
    "parses OpenClaw and Hermes terminal exports and validates against Fabric adapter schemas",
    testTimeoutOptions(15 * 60_000),
    async () => {
      const openclaw = await exportSnapshots([snapshot()]);
      const parsedOpenClaw = consumer.parse(openclaw.writeStdout.mock.calls[0]![0]);
      const openClawSettings = parsedOpenClaw.document.spec.sandboxes.alpha.harness.settings;
      expect(openClawSettings).toEqual({ interfaces: { dashboard: { port: 18_789 } } });
      expect(
        Check(consumer.adapterSettingsSchema("nvidia.fabric.openclaw"), openClawSettings),
      ).toBe(true);

      const hermes = await exportSnapshots([hermesSnapshot()], undefined, undefined, undefined, {
        enabled: true,
        port: 9119,
      });
      const parsedHermes = consumer.parse(hermes.writeStdout.mock.calls[0]![0]);
      const hermesSettings = parsedHermes.document.spec.sandboxes.alpha.harness.settings;
      expect(hermesSettings).toEqual({ interfaces: { terminal: { port: 9119 } } });
      expect(Check(consumer.adapterSettingsSchema("nvidia.fabric.hermes"), hermesSettings)).toBe(
        true,
      );
    },
  );

  it.runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1").each([
    {
      label: "without explicit terminal intent",
      explicitTerminal: false,
      expectedSettings: undefined,
    },
    {
      label: "with explicit terminal intent",
      explicitTerminal: true,
      expectedSettings: { interfaces: { terminal: {} }, sdk: { enabled: false } },
    },
  ] as const)(
    "parses admitted Pi export $label and matches nvidia.fabric.pi schema",
    testTimeoutOptions(15 * 60_000),
    ({ explicitTerminal, expectedSettings }) => {
      const yaml = admittedPiYaml(explicitTerminal);
      const { document } = consumer.parse(yaml);
      const sandbox = document.spec.sandboxes.alpha;
      expect(sandbox.harness.kind).toBe(consumer.exampleHarnessKinds(V1_EXAMPLE.pi)[0]);
      expect(sandbox.harness.settings).toEqual(expectedSettings);
      expect(
        Check(consumer.adapterSettingsSchema("nvidia.fabric.pi"), sandbox.harness.settings ?? {}),
      ).toBe(true);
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
