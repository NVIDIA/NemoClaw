// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import {
  getHermesDashboardRegistryFields,
  resolveHermesDashboardOnboardState,
} from "../../onboard/hermes-dashboard";
import type { ExportOmission } from "./export-omissions";
import {
  braveSnapshot,
  dcodeSnapshot,
  entry,
  hermesImageRef,
  hermesProfileInput,
  hermesSnapshot,
  managedWorkload,
  profileInput,
  snapshot,
} from "./export-source-test-fixture";

function openClawDashboardSnapshot(
  port: number,
  bindAddress: "127.0.0.1" | "0.0.0.0" = "127.0.0.1",
) {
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

function hermesEnabledDashboardSnapshot(tui: boolean) {
  const state = resolveHermesDashboardOnboardState({
    agentName: "hermes",
    effectivePort: 19_000,
    env: {
      NEMOCLAW_HERMES_DASHBOARD: "1",
      NEMOCLAW_DASHBOARD_PORT: "19000",
      NEMOCLAW_HERMES_DASHBOARD_PORT: "19000",
      NEMOCLAW_HERMES_DASHBOARD_INTERNAL_PORT: "19120",
      NEMOCLAW_HERMES_DASHBOARD_TUI: tui ? "1" : "0",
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
          tuiEnabled: tui,
        },
      },
      hermesImageRef,
    ),
  });
}

describe("terminal UI interface export (#15438)", () => {
  it.each([
    {
      label: "OpenClaw default loopback dashboard (18789)",
      source: snapshot,
      expectedHarness: {
        kind: "nvidia.fabric.openclaw",
        runtime: { timeout_seconds: 600 },
        settings: {
          interfaces: { dashboard: { port: 18_789 } },
          tools: { toolSearch: true },
        },
      },
      expectedInterfaceOmissions: [],
    },
    {
      label: "OpenClaw minimum loopback port (1024)",
      source: () => openClawDashboardSnapshot(1024),
      expectedHarness: {
        kind: "nvidia.fabric.openclaw",
        runtime: { timeout_seconds: 600 },
        settings: {
          interfaces: { dashboard: { port: 1024 } },
          tools: { toolSearch: true },
        },
      },
      expectedInterfaceOmissions: [],
    },
    {
      label: "OpenClaw maximum loopback port (65425)",
      source: () => openClawDashboardSnapshot(65_425),
      expectedHarness: {
        kind: "nvidia.fabric.openclaw",
        runtime: { timeout_seconds: 600 },
        settings: {
          interfaces: { dashboard: { port: 65_425 } },
          tools: { toolSearch: true },
        },
      },
      expectedInterfaceOmissions: [],
    },
    {
      label: "OpenClaw dashboard merged with Brave search plugin settings",
      source: braveSnapshot,
      expectedHarness: {
        kind: "nvidia.fabric.openclaw",
        runtime: { timeout_seconds: 600 },
        settings: {
          interfaces: { dashboard: { port: 18_789 } },
          tools: { toolSearch: true },
          plugins: {
            external: {
              paths: ["/sandbox/plugins/brave"],
              entries: { brave: { enabled: true } },
            },
          },
        },
      },
      expectedInterfaceOmissions: [],
    },
    {
      label: "OpenClaw 0.0.0.0 remote bind keeps loopback port and reports bind omission",
      source: () => openClawDashboardSnapshot(19_000, "0.0.0.0"),
      expectedHarness: {
        kind: "nvidia.fabric.openclaw",
        runtime: { timeout_seconds: 600 },
        settings: {
          interfaces: { dashboard: { port: 19_000 } },
          tools: { toolSearch: true },
        },
      },
      expectedInterfaceOmissions: [{ field: "interfaces.dashboard.bind", value: "0.0.0.0" }],
    },
    {
      label: "OpenClaw port above 65425 omits dashboard and reports port omission",
      source: () => openClawDashboardSnapshot(65_426),
      expectedHarness: {
        kind: "nvidia.fabric.openclaw",
        runtime: { timeout_seconds: 600 },
        settings: { tools: { toolSearch: true } },
      },
      expectedInterfaceOmissions: [{ field: "interfaces.dashboard.port", value: 65_426 }],
    },
    {
      label: "OpenClaw 0.0.0.0 remote bind on port above 65425 reports both actionable omissions",
      source: () => openClawDashboardSnapshot(65_500, "0.0.0.0"),
      expectedHarness: {
        kind: "nvidia.fabric.openclaw",
        runtime: { timeout_seconds: 600 },
        settings: { tools: { toolSearch: true } },
      },
      expectedInterfaceOmissions: [
        { field: "interfaces.dashboard.bind", value: "0.0.0.0" },
        { field: "interfaces.dashboard.port", value: 65_500 },
      ],
    },
    {
      label: "Hermes disabled Classic dashboard emits terminal.port 9119 with SDK enabled",
      source: hermesSnapshot,
      expectedHarness: {
        kind: "nvidia.fabric.hermes",
        settings: {
          interfaces: { terminal: { port: 9119 } },
          tools: { tool_search: { enabled: true } },
        },
      },
      expectedInterfaceOmissions: [],
    },
    {
      label: "Hermes enabled dual-port Classic dashboard with browser TUI emits terminal.port 9119",
      source: () => hermesEnabledDashboardSnapshot(true),
      expectedHarness: {
        kind: "nvidia.fabric.hermes",
        settings: {
          interfaces: { terminal: { port: 9119 } },
          tools: { tool_search: { enabled: true } },
        },
      },
      expectedInterfaceOmissions: [],
    },
    {
      label:
        "Hermes enabled Classic dashboard with browser TUI disabled still emits terminal.port 9119",
      source: () => hermesEnabledDashboardSnapshot(false),
      expectedHarness: {
        kind: "nvidia.fabric.hermes",
        settings: {
          interfaces: { terminal: { port: 9119 } },
          tools: { tool_search: { enabled: true } },
        },
      },
      expectedInterfaceOmissions: [],
    },
    {
      label: "Deep Agents emits no interfaces or interface omissions",
      source: dcodeSnapshot,
      expectedHarness: {
        kind: "nvidia.fabric.langchain.deepagents",
      },
      expectedInterfaceOmissions: [],
    },
  ])(
    "verifies and exports $label",
    async ({ source, expectedHarness, expectedInterfaceOmissions }) => {
      const exported = await exportSnapshots([source()]);
      expect(exported.outcome.ok).toBe(true);
      const raw = exported.writeStdout.mock.calls[0]![0];
      expect(YAML.parse(raw).spec.sandboxes.alpha.harness).toEqual(expectedHarness);

      const outcome = exported.outcome as Extract<typeof exported.outcome, { ok: true }>;
      const interfaceOmissions = outcome.omissions
        .filter((item: ExportOmission) => item.field.startsWith("interfaces"))
        .map(({ field, value }) => ({ field, value }));
      expect(interfaceOmissions).toEqual(expectedInterfaceOmissions);
    },
  );
});
