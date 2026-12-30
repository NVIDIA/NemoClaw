// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createLiveExportSnapshotReader: vi.fn(),
  lookupV1ImagePins: vi.fn(),
}));

vi.mock("../../src/lib/adapters/config/live-export-source", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/adapters/config/live-export-source")>()),
  createLiveExportSnapshotReader: mocks.createLiveExportSnapshotReader,
}));

vi.mock("../../src/lib/adapters/config/v1-release-pins", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/adapters/config/v1-release-pins")>()),
  lookupV1ImagePins: mocks.lookupV1ImagePins,
  latestV1Release: async () => undefined,
}));

import ConfigExportCommand from "../../src/commands/config/export";
import type { ObservedExportSnapshot } from "../../src/lib/domain/config/export-evidence";
import {
  dcodeSnapshot,
  entry,
  hermesImageRef,
  hermesProfileInput,
  hermesSnapshot,
  managedWorkload,
  profileInput,
  snapshot,
} from "../../src/lib/domain/config/export-source-test-fixture";
import {
  getHermesDashboardRegistryFields,
  resolveHermesDashboardOnboardState,
} from "../../src/lib/onboard/hermes-dashboard";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "../e2e/live/config-export/config-export-validation.ts";

const CLI_SECRET_CANARY = "sk-cli-interface-export-secret-canary-9876543210";

function openClawScenario(port: number, bindAddress: "127.0.0.1" | "0.0.0.0" = "127.0.0.1") {
  const remote = bindAddress === "0.0.0.0";
  return snapshot({
    registry: entry({
      dashboardPort: port,
      ...(remote ? { dashboardRemoteBindPrepared: true } : {}),
      workload: managedWorkload(
        profileInput({
          dashboard: {
            agent: "openclaw",
            mode: remote ? "remote" : "loopback",
            url: `http://127.0.0.1:${port}`,
            port,
            bindAddress,
            wslExposure: false,
          },
        }),
      ),
    }),
  });
}

function hermesDashboardScenario() {
  const state = resolveHermesDashboardOnboardState({
    agentName: "hermes",
    effectivePort: 19_000,
    env: {
      NEMOCLAW_HERMES_DASHBOARD: "1",
      NEMOCLAW_DASHBOARD_PORT: "19000",
      NEMOCLAW_HERMES_DASHBOARD_PORT: "19000",
      NEMOCLAW_HERMES_DASHBOARD_INTERNAL_PORT: "19120",
      NEMOCLAW_HERMES_DASHBOARD_TUI: "1",
    },
  });
  return hermesSnapshot({
    ...getHermesDashboardRegistryFields(state),
    dashboardPort: 19_000,
    hermesApiPort: 8643,
    workload: managedWorkload(
      {
        ...hermesProfileInput(),
        dashboard: {
          agent: "hermes",
          mode: "loopback-forwarded",
          url: "http://127.0.0.1:19000",
          browserUrl: "http://127.0.0.1:19000",
          publicPort: 19_000,
          internalPort: 19_120,
          tuiEnabled: true,
        },
      },
      hermesImageRef,
    ),
  });
}

async function runCliExport(observed: ObservedExportSnapshot, extraArgs: readonly string[] = []) {
  let readCount = 0;
  mocks.createLiveExportSnapshotReader.mockReturnValue({
    read: async () => {
      readCount += 1;
      return structuredClone(observed);
    },
  });

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-cli-interfaces-"));
  const outputPath = path.join(tempRoot, "exported.yaml");
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const originalConsoleLog = console.log;
  const originalConsoleError = console.error;
  vi.stubEnv("OPENAI_API_KEY", CLI_SECRET_CANARY);
  console.log = (...values: unknown[]) => {
    stdoutChunks.push(`${values.map(String).join(" ")}\n`);
  };
  console.error = (...values: unknown[]) => {
    stderrChunks.push(`${values.map(String).join(" ")}\n`);
  };

  try {
    await ConfigExportCommand.run(["alpha", "--output", outputPath, ...extraArgs], process.cwd());
    const descriptor = fs.openSync(outputPath, "r");
    try {
      return {
        outputMode: fs.fstatSync(descriptor).mode & 0o777,
        publishedYaml: fs.readFileSync(descriptor, "utf8"),
        readCount,
        stderr: stderrChunks.join(""),
        stdout: stdoutChunks.join(""),
      };
    } finally {
      fs.closeSync(descriptor);
    }
  } finally {
    console.log = originalConsoleLog;
    console.error = originalConsoleError;
    fs.rmSync(tempRoot, { force: true, recursive: true });
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookupV1ImagePins.mockResolvedValue({
    agent: { kind: "asset-unavailable" },
    vllm: { kind: "asset-unavailable" },
    llamaCpp: { kind: "asset-unavailable" },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("CLI config export terminal interfaces (#15438)", () => {
  it.each([
    {
      label: "OpenClaw default sandbox exports dashboard.port 18789",
      observed: snapshot,
      expectedSettings: {
        interfaces: { dashboard: { port: 18_789 } },
        tools: { toolSearch: true },
      },
    },
    {
      label: "Hermes default sandbox exports terminal.port 9119",
      observed: hermesSnapshot,
      expectedSettings: {
        interfaces: { terminal: { port: 9119 } },
        tools: { tool_search: { enabled: true } },
      },
    },
    {
      label: "Hermes enabled Classic dashboard exports terminal.port 9119",
      observed: hermesDashboardScenario,
      expectedSettings: {
        interfaces: { terminal: { port: 9119 } },
        tools: { tool_search: { enabled: true } },
      },
    },
    {
      label: "Deep Agents exports without interface settings",
      observed: dcodeSnapshot,
      expectedSettings: undefined,
    },
  ])(
    "publishes secret-free 0600 YAML without interface omissions: $label",
    async ({ observed, expectedSettings }) => {
      const outcome = await runCliExport(observed(), ["--json"]);
      expect(outcome.outputMode).toBe(0o600);
      expect(outcome.readCount).toBe(2);

      const parsed = parseConfigExport(outcome.publishedYaml);
      expect(
        inspectConfigExportArtifactSafety(
          `${outcome.stdout}\n${outcome.stderr}\n${outcome.publishedYaml}`,
          [CLI_SECRET_CANARY],
          parsed,
        ),
      ).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });
      expect(parsed.spec.sandboxes.alpha?.harness.settings).toEqual(expectedSettings);
      expect(outcome.publishedYaml).not.toContain("# omitted interfaces");
    },
  );

  it.each([
    {
      label: "OpenClaw remote bind keeps loopback dashboard.port and reports 0.0.0.0 omission",
      observed: () => openClawScenario(19_000, "0.0.0.0"),
      expectedSettings: {
        interfaces: { dashboard: { port: 19_000 } },
        tools: { toolSearch: true },
      },
      expectedReportSubstring: '# omitted interfaces.dashboard.bind value="0.0.0.0":',
    },
    {
      label: "OpenClaw port above 65425 omits dashboard and reports port omission",
      observed: () => openClawScenario(65_500),
      expectedSettings: { tools: { toolSearch: true } },
      expectedReportSubstring: "# omitted interfaces.dashboard.port value=65500:",
    },
  ])(
    "reports actionable OpenClaw omission in 0600 YAML: $label",
    async ({ observed, expectedSettings, expectedReportSubstring }) => {
      const outcome = await runCliExport(observed(), ["--json"]);
      expect(outcome.outputMode).toBe(0o600);
      const parsed = parseConfigExport(outcome.publishedYaml);
      expect(parsed.spec.sandboxes.alpha?.harness.settings).toEqual(expectedSettings);
      expect(outcome.publishedYaml).toContain(expectedReportSubstring);
    },
  );
});
