// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { Check } from "typebox/value";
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
}));

import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "../e2e/live/config-export/config-export-validation.ts";
import { testTimeoutOptions } from "../helpers/timeouts.ts";
import {
  CLI_TERMINAL_SECRET_CANARY,
  runConfigExportTerminalCliRoundtrip,
} from "../support/config-export-terminal-cli-harness.ts";
import { createV1ParseConsumer, summarizeV1Parse } from "../support/v1-parse-consumer.ts";

const consumer = createV1ParseConsumer();
afterAll(consumer.dispose);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookupV1ImagePin.mockResolvedValue({ kind: "asset-unavailable" });
});

describe("CLI config export terminal UI end-to-end (#15438)", () => {
  it("exports OpenClaw gateway-backed dashboard.port with mode 0600 and merges remote-bind omission", async () => {
    const outcome = await runConfigExportTerminalCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      { scenario: "openclaw-remote-bind", extraArgs: ["--json"] },
    );

    expect(outcome.exitError).toBeNull();
    expect(outcome.outputExists).toBe(true);
    expect(outcome.outputMode).toBe(0o600);
    expect(outcome.readCount).toBe(2);

    const parsed = parseConfigExport(outcome.publishedYaml);
    const safety = inspectConfigExportArtifactSafety(
      `${outcome.stdout}\n${outcome.stderr}\n${outcome.publishedYaml}`,
      [CLI_TERMINAL_SECRET_CANARY],
      parsed,
    );
    expect(safety).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });
    expect(parsed.spec.sandboxes.alpha?.harness.settings).toEqual({
      interfaces: { dashboard: { port: 19_000 } },
    });
    expect(outcome.publishedYaml).toContain('# omitted interfaces.dashboard.bind value="0.0.0.0":');
  });

  it("omits OpenClaw dashboard.port when --no-terminal or an unsupported port above 65425 is used", async () => {
    const optedOut = await runConfigExportTerminalCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      { scenario: "openclaw-default", extraArgs: ["--no-terminal"] },
    );
    expect(optedOut.exitError).toBeNull();
    expect(
      parseConfigExport(optedOut.publishedYaml).spec.sandboxes.alpha?.harness,
    ).not.toHaveProperty("settings");
    expect(optedOut.publishedYaml).toContain("# omitted interfaces.dashboard");

    const highPort = await runConfigExportTerminalCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      { scenario: "openclaw-high-port" },
    );
    expect(highPort.exitError).toBeNull();
    expect(
      parseConfigExport(highPort.publishedYaml).spec.sandboxes.alpha?.harness,
    ).not.toHaveProperty("settings");
    expect(highPort.publishedYaml).toContain("# omitted interfaces.dashboard.port value=65500:");
  });

  it("leaves Hermes terminal disabled by default and emits interfaces.terminal.port with --terminal or --terminal-port", async () => {
    const defaultHermes = await runConfigExportTerminalCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      { scenario: "hermes-dual-port" },
    );
    expect(defaultHermes.exitError).toBeNull();
    expect(
      parseConfigExport(defaultHermes.publishedYaml).spec.sandboxes.alpha?.harness,
    ).not.toHaveProperty("settings");
    expect(defaultHermes.publishedYaml).toContain("# omitted interfaces value=");

    const ambiguousHermes = await runConfigExportTerminalCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      { scenario: "hermes-dual-port", extraArgs: ["--terminal"] },
    );
    expect(ambiguousHermes.exitError).toBeNull();
    expect(
      parseConfigExport(ambiguousHermes.publishedYaml).spec.sandboxes.alpha?.harness,
    ).not.toHaveProperty("settings");
    expect(ambiguousHermes.publishedYaml).toContain(
      '# omitted interfaces.terminal.port value={"port":19000,"internalPort":19120}:',
    );

    const enabledHermes = await runConfigExportTerminalCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      { scenario: "hermes-default", extraArgs: ["--terminal"] },
    );
    expect(enabledHermes.exitError).toBeNull();
    const hermesSandbox = parseConfigExport(enabledHermes.publishedYaml).spec.sandboxes.alpha!;
    expect(hermesSandbox.harness.settings).toEqual({
      interfaces: { terminal: { port: 9119 } },
    });
    expect(hermesSandbox.harness.settings).not.toHaveProperty("sdk");
  });

  it("exports Classic Pi with SDK enabled by default and emits terminal: {} + sdk.enabled: false with --terminal", async () => {
    const defaultPi = await runConfigExportTerminalCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      { scenario: "pi-default" },
    );
    expect(defaultPi.exitError).toBeNull();
    expect(defaultPi.outputExists).toBe(true);
    const defaultParsed = parseConfigExport(defaultPi.publishedYaml);
    expect(defaultParsed.spec.sandboxes.alpha?.harness).toEqual({
      kind: "nvidia.fabric.pi",
    });
    expect(defaultPi.publishedYaml).toContain("# review interfaces.terminal:");

    const terminalPi = await runConfigExportTerminalCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      { scenario: "pi-default", extraArgs: ["--terminal"] },
    );
    expect(terminalPi.exitError).toBeNull();
    const terminalParsed = parseConfigExport(terminalPi.publishedYaml);
    expect(terminalParsed.spec.sandboxes.alpha?.harness).toEqual({
      kind: "nvidia.fabric.pi",
      settings: {
        interfaces: { terminal: {} },
        sdk: { enabled: false },
      },
    });
    expect(terminalPi.publishedYaml).toContain(
      '# changed sdk.enabled before="true" after="false":',
    );
    expect(
      inspectConfigExportArtifactSafety(
        `${terminalPi.stdout}\n${terminalPi.stderr}\n${terminalPi.publishedYaml}`,
        [CLI_TERMINAL_SECRET_CANARY],
        terminalParsed,
      ),
    ).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });

    const portPi = await runConfigExportTerminalCliRoundtrip(
      (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
      { scenario: "pi-default", extraArgs: ["--terminal-port", "9119"] },
    );
    expect(portPi.exitError).toBeNull();
    expect(parseConfigExport(portPi.publishedYaml).spec.sandboxes.alpha?.harness).toEqual({
      kind: "nvidia.fabric.pi",
    });
    expect(portPi.publishedYaml).toContain("# omitted interfaces.terminal.port value=9119:");
  });

  it.runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1").each([
    {
      label: "OpenClaw default",
      scenario: "openclaw-default" as const,
      extraArgs: [] as const,
      adapter: "nvidia.fabric.openclaw",
      expectedSettings: { interfaces: { dashboard: { port: 18_789 } } },
    },
    {
      label: "Hermes --terminal-port 9200",
      scenario: "hermes-dual-port" as const,
      extraArgs: ["--terminal-port", "9200"] as const,
      adapter: "nvidia.fabric.hermes",
      expectedSettings: { interfaces: { terminal: { port: 9200 } } },
    },
    {
      label: "Pi default (SDK enabled)",
      scenario: "pi-default" as const,
      extraArgs: [] as const,
      adapter: "nvidia.fabric.pi",
      expectedSettings: undefined,
    },
    {
      label: "Pi --terminal",
      scenario: "pi-default" as const,
      extraArgs: ["--terminal"] as const,
      adapter: "nvidia.fabric.pi",
      expectedSettings: { interfaces: { terminal: {} }, sdk: { enabled: false } },
    },
    {
      label: "Deep Agents --terminal omitted",
      scenario: "deepagents-default" as const,
      extraArgs: ["--terminal"] as const,
      adapter: "nvidia.fabric.langchain.deepagents",
      expectedSettings: undefined,
    },
  ])(
    "parses unedited CLI export ($label) with pinned v1 SDK and adapter schema",
    testTimeoutOptions(15 * 60_000),
    async ({ scenario, extraArgs, adapter, expectedSettings }) => {
      const outcome = await runConfigExportTerminalCliRoundtrip(
        (reader) => mocks.createLiveExportSnapshotReader.mockReturnValue(reader),
        { scenario, extraArgs },
      );

      expect(outcome.exitError).toBeNull();
      const parsed = consumer.parse(outcome.publishedYaml);
      const summary = summarizeV1Parse(parsed);
      expect(summary.sandboxes.alpha?.harnessKind).toBe(adapter);
      expect(parsed.document.spec.sandboxes.alpha.harness.settings).toEqual(expectedSettings);
      expect(
        Check(
          consumer.adapterSettingsSchema(adapter),
          parsed.document.spec.sandboxes.alpha.harness.settings ?? {},
        ),
      ).toBe(true);
    },
  );
});
