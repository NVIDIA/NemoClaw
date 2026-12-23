// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import YAML from "yaml";
import { describe, expect, it } from "vitest";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import {
  getHermesDashboardRegistryFields,
  resolveHermesDashboardOnboardState,
} from "../../onboard/hermes-dashboard";
import { buildManagedStartupOnboardProfile } from "../../onboard/managed-startup/onboard-profile";
import {
  entry,
  snapshot,
  hermesImageRef,
  hermesProfileInput,
  managedWorkload,
  hermesSnapshot,
  tavilySnapshot,
  verify,
  changeRetainedProfile,
} from "./export-source-test-fixture";

function hermesInterfacesSnapshot(port = 19000, internalPort = 19120, tui = true, apiPort = 8643) {
  const state = resolveHermesDashboardOnboardState({
    agentName: "hermes",
    effectivePort: port,
    env: {
      NEMOCLAW_HERMES_DASHBOARD: "1",
      NEMOCLAW_DASHBOARD_PORT: String(port),
      NEMOCLAW_HERMES_DASHBOARD_PORT: String(port),
      NEMOCLAW_HERMES_DASHBOARD_INTERNAL_PORT: String(internalPort),
      NEMOCLAW_HERMES_DASHBOARD_TUI: tui ? "1" : "0",
    },
  });
  return hermesSnapshot({
    ...getHermesDashboardRegistryFields(state),
    dashboardPort: port,
    hermesApiPort: apiPort,
    workload: managedWorkload(
      {
        ...hermesProfileInput(),
        dashboard: {
          agent: "hermes",
          mode: "loopback-forwarded",
          url: `http://127.0.0.1:${port}`,
          browserUrl: `http://127.0.0.1:${port}`,
          publicPort: port,
          internalPort,
          tuiEnabled: tui,
        },
      },
      hermesImageRef,
    ),
  });
}

function onboardedTavilySnapshot(port: number) {
  const source = tavilySnapshot("hermes");
  const built = buildManagedStartupOnboardProfile({
    agentName: "hermes",
    inference: hermesProfileInput().inference,
    chatUiUrl: `http://127.0.0.1:${port}`,
    effectiveDashboardPort: port,
    manageDashboard: true,
    dashboardBindAddress: undefined,
    wslExposure: false,
    hermesDashboardState: resolveHermesDashboardOnboardState({
      agentName: "hermes",
      effectivePort: port,
      env: {},
    }),
    webSearch: { fetchEnabled: true, provider: "tavily" },
    toolDisclosure: "progressive",
    hermesToolGateways: [],
    messagingPlan: null,
    dcodeAutoApprovalMode: "disabled",
    observabilityEnabled: false,
    environment: {},
    corporateCa: null,
  });
  const workload = {
    ...managedWorkload(hermesProfileInput(), hermesImageRef),
    encodedProfile: built.encodedProfile,
    startupProfileSha256: built.startupProfileSha256,
  };
  return { ...source, registry: { ...source.registry, dashboardPort: port, workload } };
}

describe("Hermes retained interface export", () => {
  it("exports dashboard and allocated API intent through the complete action (#11433, #12132)", async () => {
    const source = hermesInterfacesSnapshot();
    const exported = await exportSnapshots([source]);
    expect(exported.outcome).toMatchObject({ ok: true, completion: { kind: "stdout" } });
    const document = asExportedConfig(YAML.parse(exported.writeStdout.mock.calls[0]![0]));
    expect(document.spec.sandboxes.alpha!.harness).toMatchObject({
      kind: "nvidia.fabric.hermes",
    });
    expect(exported.read).toHaveBeenCalledTimes(2);
    expect(exported.publish).not.toHaveBeenCalled();
    expect(source.registry.hermesApiPort).toBe(8643);
  });

  it("exports an explicitly disabled browser TUI while preserving the native terminal (#12132, #15438)", async () => {
    const exported = await exportSnapshots([hermesInterfacesSnapshot(18789, 19119, false, 8642)]);
    expect(exported.outcome.ok).toBe(true);
    const document = asExportedConfig(YAML.parse(exported.writeStdout.mock.calls[0]![0]));
    expect(document.spec.sandboxes.alpha!.harness).toEqual({
      kind: "nvidia.fabric.hermes",
      settings: {
        interfaces: { terminal: { port: 9119 } },
        tools: { tool_search: { enabled: true } },
      },
    });
  });

  it.each([undefined, null, 8642])(
    "preserves canonical disabled-dashboard output with legacy API %s (#11433, #12132, #15438)",
    async (hermesApiPort) => {
      const current = await exportSnapshots([hermesSnapshot()]);
      const legacy = await exportSnapshots([hermesSnapshot({ hermesApiPort })]);
      expect(legacy.outcome.ok).toBe(true);
      expect(legacy.writeStdout.mock.calls).toEqual(current.writeStdout.mock.calls);
      const document = asExportedConfig(YAML.parse(legacy.writeStdout.mock.calls[0]![0]));
      expect(document.spec.sandboxes.alpha!.harness).toEqual({
        kind: "nvidia.fabric.hermes",
        settings: {
          interfaces: { terminal: { port: 9119 } },
          tools: { tool_search: { enabled: true } },
        },
      });
    },
  );

  it("exports a published nondefault API allocation with the dashboard disabled (#11433, #15438)", async () => {
    const exported = await exportSnapshots([hermesSnapshot({ hermesApiPort: 8643 })]);
    expect(exported.outcome.ok).toBe(true);
    const document = asExportedConfig(YAML.parse(exported.writeStdout.mock.calls[0]![0]));
    expect(document.spec.sandboxes.alpha!.harness).toEqual({
      kind: "nvidia.fabric.hermes",
      settings: {
        interfaces: { terminal: { port: 9119 } },
        tools: { tool_search: { enabled: true } },
      },
    });
  });

  it("exports the same disabled dashboard when onboarding allocated a port other than 18789", async () => {
    const allocated = await exportSnapshots([onboardedTavilySnapshot(18790)]);
    const defaultPort = await exportSnapshots([onboardedTavilySnapshot(18789)]);
    expect(allocated.outcome).toMatchObject({ ok: true, completion: { kind: "stdout" } });
    expect(allocated.writeStdout.mock.calls).toEqual(defaultPort.writeStdout.mock.calls);
    const document = asExportedConfig(YAML.parse(allocated.writeStdout.mock.calls[0]![0]));
    expect(document.spec.sandboxes.alpha!.harness).toEqual({
      kind: "nvidia.fabric.hermes",
      settings: {
        interfaces: { terminal: { port: 9119 } },
        tools: { tool_search: { enabled: true } },
      },
    });
  });

  it("exports a disabled dashboard with an allocated port when the profile has no browser URL", async () => {
    const source = changeRetainedProfile(onboardedTavilySnapshot(18790), (profile) => {
      delete profile.dashboard!.browserUrl;
    });
    const exported = await exportSnapshots([source]);
    expect(exported.outcome.ok).toBe(true);
  });

  it.each([
    { browserUrl: "https://hermes.example.test" },
    { browserUrl: "http://127.0.0.1:18791" },
    { url: "http://localhost:18790", browserUrl: "http://localhost:18790" },
    { url: "http://127.0.0.1:18790/custom", browserUrl: "http://127.0.0.1:18790/custom" },
    { url: "http://127.0.0.1:1023", browserUrl: "http://127.0.0.1:1023" },
  ])(
    "refuses a disabled dashboard unless both retained URLs are the same allocated 127.0.0.1 URL %j",
    (change) => {
      const source = changeRetainedProfile(onboardedTavilySnapshot(18790), (profile) =>
        Object.assign(profile.dashboard!, change),
      );
      expect(verify(source)).toEqual({
        kind: "rejected",
        findings: [
          {
            field: "source.workload.startupProfile",
            category: "unsupported",
            diagnostic:
              "The managed startup profile is not the canonical profile supported by v1 export.",
          },
        ],
      });
    },
  );

  it.each([undefined, null, 18789, 19001, "18790"])(
    "refuses an allocated disabled dashboard when registry dashboardPort is %s",
    async (dashboardPort) => {
      const source = onboardedTavilySnapshot(18790);
      const registry = { ...source.registry };
      Object.assign(registry, { dashboardPort });
      const candidate = { ...source, registry };
      expect(verify(candidate).kind).toBe("rejected");
      const exported = await exportSnapshots([candidate]);
      expect(exported.outcome.ok).toBe(false);
      expect(exported.writeStdout).not.toHaveBeenCalled();
      expect(exported.publish).not.toHaveBeenCalled();
    },
  );

  it.each([
    { dashboardPort: 19001 },
    { dashboardPort: null },
    { hermesDashboardEnabled: true },
    { hermesDashboardPort: 19000 },
    { hermesDashboardPort: false },
    { hermesDashboardInternalPort: 19120 },
    { hermesDashboardTui: true },
  ])("refuses stale settings for a disabled dashboard %j (#11433)", async (change) => {
    const source = hermesSnapshot();
    const registry = { ...source.registry };
    Object.assign(registry, change);
    const exported = await exportSnapshots([{ ...source, registry }]);
    expect(exported.outcome.ok).toBe(false);
    expect(exported.writeStdout).not.toHaveBeenCalled();
    expect(exported.publish).not.toHaveBeenCalled();
  });

  it.each([
    { hermesDashboardEnabled: false },
    { hermesDashboardEnabled: undefined },
    { dashboardPort: undefined },
    { dashboardPort: 19001 },
    { hermesDashboardPort: 19001 },
    { hermesDashboardPort: null },
    { hermesDashboardInternalPort: 19121 },
    { hermesDashboardInternalPort: undefined },
    { hermesDashboardTui: false },
    { hermesDashboardTui: undefined },
    { hermesApiPort: undefined },
    { hermesApiPort: null },
    { hermesApiPort: 8641 },
    { hermesApiPort: 8653 },
    { hermesApiPort: "8643" },
    { pendingRouteReservation: true },
    { lifecycleLiveIdentityFingerprint: "previous-sandbox" },
    { lifecycleGeneration: undefined },
    { dashboardRemoteBindPrepared: true },
  ])(
    "refuses missing, contradictory or foreign interface authority %j (#11433)",
    async (change) => {
      const source = hermesInterfacesSnapshot();
      const registry = { ...source.registry };
      Object.assign(registry, change);
      const exported = await exportSnapshots([{ ...source, registry }]);
      expect(exported.outcome).toMatchObject({ ok: false, failure: { kind: "observation" } });
      expect(exported.writeStdout).not.toHaveBeenCalled();
      expect(exported.publish).not.toHaveBeenCalled();
    },
  );

  it.each([
    "hermesApiPort",
    "hermesDashboardPort",
    "hermesDashboardInternalPort",
    "hermesDashboardEnabled",
    "hermesDashboardTui",
  ] as const)("includes %s in both complete observations (#11433)", async (key) => {
    const first = hermesInterfacesSnapshot();
    const registry = { ...first.registry };
    Object.assign(registry, { [key]: key.endsWith("Port") ? 19001 : false });
    const second = { ...first, registry };
    const exported = await exportSnapshots([first, second, first, second]);
    expect(exported.outcome).toMatchObject({
      ok: false,
      failure: { findings: [expect.objectContaining({ category: "unstable-source" })] },
    });
    expect(exported.read).toHaveBeenCalledTimes(4);
    expect(exported.writeStdout).not.toHaveBeenCalled();
  });

  it.each([
    { url: "https://user:hermes-interface-secret@dashboard.example.com" },
    { browserUrl: "https://dashboard.example.com" },
    { browserUrl: "http://127.0.0.1:19000/custom" },
    { publicPort: 18642 },
    { internalPort: 8643 },
    { internalPort: 19000 },
  ])(
    "refuses unsupported retained interfaces without exposing values %j (#11433)",
    async (change) => {
      const source = changeRetainedProfile(hermesInterfacesSnapshot(), (profile) =>
        Object.assign(profile.dashboard!, change),
      );
      const exported = await exportSnapshots([source]);
      expect(exported.outcome.ok).toBe(false);
      expect(JSON.stringify(exported.outcome)).not.toContain("hermes-interface-secret");
      expect(exported.writeStdout).not.toHaveBeenCalled();
      expect(exported.publish).not.toHaveBeenCalled();
    },
  );

  it("rejects stale Hermes interface fields on an OpenClaw source (#11433)", () => {
    expect(verify(snapshot({ registry: entry({ hermesApiPort: 8643 }) })).kind).toBe("rejected");
  });
});
