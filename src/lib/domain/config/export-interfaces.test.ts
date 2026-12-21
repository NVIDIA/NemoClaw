// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import {
  parseNemoClawConfigDocumentName,
  parseNemoClawConfigDocumentUid,
} from "../../config/model";
import {
  getHermesDashboardRegistryFields,
  resolveHermesDashboardOnboardState,
} from "../../onboard/hermes-dashboard";
import { buildExportConfig, exportFabricAdapter } from "./export-document";
import { ExportSourceValuesSchema, type VerifiedExportSource } from "./export-evidence";
import {
  exportFabricAdapter as interfaceFabricAdapter,
  HERMES_TERMINAL_DEFAULT_PORT,
  mapExportInterfaces,
} from "./export-interfaces";
import { exportOmissions } from "./export-omissions";
import {
  braveSnapshot,
  canonicalPolicy,
  dcodeSnapshot,
  entry,
  hermesImageRef,
  hermesProfileInput,
  hermesSnapshot,
  managedWorkload,
  profileInput,
  sandboxId,
  snapshot,
  verify,
} from "./export-source-test-fixture";

const docName = parseNemoClawConfigDocumentName("alpha");
const docUid = parseNemoClawConfigDocumentUid(sandboxId);
const piImageRef = "ghcr.io/nvidia/nemoclaw/pi-sandbox@sha256:" + "e".repeat(64);

function admittedSource(
  agent: VerifiedExportSource["agent"],
  interfaces?: Record<string, unknown>,
): VerifiedExportSource {
  const values = {
    sandboxName: "alpha",
    agent,
    runtime: { provider: "docker", imageRef: piImageRef },
    gateway: { name: "nemoclaw", port: 8080 },
    inference: {
      provider: "openai-api",
      model: "gpt-5",
      api: "openai-completions",
      endpoint: "https://api.openai.com/v1",
      credentialEnv: "OPENAI_API_KEY",
    },
    ...(interfaces === undefined ? {} : { interfaces }),
  };
  return { ...values, policy: canonicalPolicy } as unknown as VerifiedExportSource;
}

function hermesDualPortDashboardSnapshot(publicPort = 19_000, internalPort = 19_120) {
  const state = resolveHermesDashboardOnboardState({
    agentName: "hermes",
    effectivePort: publicPort,
    env: {
      NEMOCLAW_HERMES_DASHBOARD: "1",
      NEMOCLAW_DASHBOARD_PORT: String(publicPort),
      NEMOCLAW_HERMES_DASHBOARD_PORT: String(publicPort),
      NEMOCLAW_HERMES_DASHBOARD_INTERNAL_PORT: String(internalPort),
      NEMOCLAW_HERMES_DASHBOARD_TUI: "1",
    },
  });
  return hermesSnapshot({
    ...getHermesDashboardRegistryFields(state),
    dashboardPort: publicPort,
    hermesApiPort: 8643,
    workload: managedWorkload(
      {
        ...hermesProfileInput(),
        dashboard: {
          agent: "hermes",
          mode: "loopback-forwarded",
          url: `http://127.0.0.1:${publicPort}`,
          browserUrl: `http://127.0.0.1:${publicPort}`,
          publicPort,
          internalPort,
          tuiEnabled: true,
        },
      },
      hermesImageRef,
    ),
  });
}

describe("OpenClaw terminal interface export (#15438)", () => {
  it.each([1024, 18_789, 65_425])(
    "emits interfaces.dashboard.port %s and merges with existing harness settings",
    (port) => {
      const source = admittedSource("openclaw", {
        dashboard: { port, bind: "127.0.0.1" },
      });
      expect(Check(ExportSourceValuesSchema, source)).toBe(true);
      const config = buildExportConfig(source, {
        documentName: docName,
        documentUid: docUid,
        harnessSettings: {
          tools: { toolSearch: true },
          interfaces: { terminal: { enabled: true } },
        },
      });
      expect(config.spec.sandboxes.alpha?.harness.settings).toEqual({
        tools: { toolSearch: true },
        interfaces: {
          terminal: { enabled: true },
          dashboard: { port },
        },
      });
      expect(exportOmissions(source, docUid)).not.toContainEqual(
        expect.objectContaining({ field: expect.stringMatching(/^interfaces/) }),
      );
    },
  );

  it("merges OpenClaw dashboard.port with Brave search plugin settings", async () => {
    const exported = await exportSnapshots([braveSnapshot()]);
    expect(exported.outcome.ok).toBe(true);
    const parsed = YAML.parse(exported.writeStdout.mock.calls[0]![0]);
    expect(parsed.spec.sandboxes.alpha.harness.settings).toEqual({
      interfaces: { dashboard: { port: 18_789 } },
      plugins: {
        external: {
          paths: ["/sandbox/plugins/brave"],
          entries: { brave: { enabled: true } },
        },
      },
    });
  });

  it("keeps loopback dashboard.port and reports omitted 0.0.0.0 remote bind", () => {
    const source = admittedSource("openclaw", {
      dashboard: { port: 19_000, bind: "0.0.0.0" },
    });
    const config = buildExportConfig(source, { documentName: docName, documentUid: docUid });
    expect(config.spec.sandboxes.alpha?.harness.settings).toEqual({
      interfaces: { dashboard: { port: 19_000 } },
    });
    expect(exportOmissions(source, docUid)).toContainEqual(
      expect.objectContaining({
        field: "interfaces.dashboard.bind",
        kind: "omitted",
        value: "0.0.0.0",
      }),
    );
  });

  it.each([1023, 65_426, 65_535])(
    "omits and reports unsupported OpenClaw dashboard port %s outside 1024-65425",
    (port) => {
      const source = admittedSource("openclaw", {
        dashboard: { port, bind: "127.0.0.1" },
      });
      const mapped = mapExportInterfaces(source, { existingSettings: { tools: { allow: [] } } });
      expect(mapped.harnessSettings).toEqual({ tools: { allow: [] } });
      expect(mapped.omissions).toContainEqual(
        expect.objectContaining({
          field: "interfaces.dashboard.port",
          kind: "omitted",
          value: port,
        }),
      );
    },
  );

  it("omits and reports an OpenClaw dashboard port above 65425 from a verified snapshot", async () => {
    const highPort = snapshot({
      registry: entry({
        dashboardPort: 65_500,
        workload: managedWorkload(
          profileInput({
            dashboard: {
              agent: "openclaw",
              mode: "loopback",
              url: "http://127.0.0.1:65500",
              port: 65_500,
              bindAddress: "127.0.0.1",
              wslExposure: false,
            },
          }),
        ),
      }),
    });
    const exported = await exportSnapshots([highPort]);
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    expect(YAML.parse(raw).spec.sandboxes.alpha.harness).not.toHaveProperty("settings");
    expect(raw).toContain("# omitted interfaces.dashboard.port value=65500:");
  });

  it("omits and reports disabled, unknown, and conflicting OpenClaw interfaces", () => {
    const disabled = admittedSource("openclaw", {
      dashboard: { enabled: false, port: 18_789 },
      webui: { port: 9000 },
    });
    const disabledResult = mapExportInterfaces(disabled);
    expect(disabledResult.harnessSettings).toBeUndefined();
    expect(disabledResult.omissions.map(({ field }) => field)).toEqual([
      "interfaces.webui",
      "interfaces.dashboard",
    ]);

    const missingPort = admittedSource("openclaw", { dashboard: { bind: "127.0.0.1" } });
    expect(mapExportInterfaces(missingPort).omissions).toContainEqual(
      expect.objectContaining({ field: "interfaces.dashboard", kind: "omitted" }),
    );

    const conflicting = admittedSource("openclaw", { dashboard: { port: 18_789 } });
    const conflictResult = mapExportInterfaces(conflicting, {
      existingSettings: { interfaces: { dashboard: { port: 19_000 } } },
    });
    expect(conflictResult.harnessSettings).toEqual({
      interfaces: { dashboard: { port: 19_000 } },
    });
    expect(conflictResult.omissions).toContainEqual(
      expect.objectContaining({ field: "interfaces.dashboard.port", value: 18_789 }),
    );
  });

  it("honors --no-terminal on OpenClaw by omitting dashboard into the report", async () => {
    const exported = await exportSnapshots([snapshot()], undefined, undefined, undefined, {
      enabled: false,
    });
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    expect(YAML.parse(raw).spec.sandboxes.alpha.harness).not.toHaveProperty("settings");
    expect(raw).toContain("# omitted interfaces.dashboard");
  });
});

describe("Hermes terminal interface export (#15438)", () => {
  it("does not enable native terminal from Classic's browser TUI flag alone", async () => {
    const exported = await exportSnapshots([hermesDualPortDashboardSnapshot()]);
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    expect(YAML.parse(raw).spec.sandboxes.alpha.harness).toEqual({
      kind: "nvidia.fabric.hermes",
    });
    expect(raw).toContain("# omitted interfaces value=");
    expect(raw).toContain("dashboard.tui");
  });

  it("emits interfaces.terminal.port from user choice and preserves SDK access", async () => {
    const exported = await exportSnapshots([hermesSnapshot()], undefined, undefined, undefined, {
      enabled: true,
    });
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    const sandbox = YAML.parse(raw).spec.sandboxes.alpha;
    expect(sandbox.harness.settings).toEqual({
      interfaces: { terminal: { port: HERMES_TERMINAL_DEFAULT_PORT } },
    });
    expect(sandbox.harness.settings).not.toHaveProperty("sdk");
    expect(raw).toContain("# omitted interfaces value=");
  });

  it("uses the enabled v1 dashboard port when merging Hermes terminal settings", () => {
    const source = admittedSource("hermes", {
      api: { port: 8642 },
      dashboard: { enabled: false },
      terminal: { enabled: true },
    });
    expect(Check(ExportSourceValuesSchema, source)).toBe(true);
    const existingSettings = {
      tools: { tool_search: { enabled: true } },
      sdk: { enabled: true },
      interfaces: { api: { port: 8642 }, dashboard: { port: 9119 } },
    };
    const config = buildExportConfig(source, {
      documentName: docName,
      documentUid: docUid,
      harnessSettings: existingSettings,
    });
    expect(config.spec.sandboxes.alpha?.harness.settings).toEqual({
      tools: { tool_search: { enabled: true } },
      sdk: { enabled: true },
      interfaces: {
        api: { port: 8642 },
        dashboard: { port: 9119 },
        terminal: { port: 9119 },
      },
    });
  });

  it("reports ambiguous Classic public vs internal dashboard ports unless --terminal-port is given", async () => {
    const ambiguous = await exportSnapshots(
      [hermesDualPortDashboardSnapshot(19_000, 19_120)],
      undefined,
      undefined,
      undefined,
      { enabled: true },
    );
    expect(ambiguous.outcome.ok).toBe(true);
    const ambiguousRaw = ambiguous.writeStdout.mock.calls[0]![0];
    expect(YAML.parse(ambiguousRaw).spec.sandboxes.alpha.harness).not.toHaveProperty("settings");
    expect(ambiguousRaw).toContain(
      '# omitted interfaces.terminal.port value={"port":19000,"internalPort":19120}:',
    );

    const explicit = await exportSnapshots(
      [hermesDualPortDashboardSnapshot(19_000, 19_120)],
      undefined,
      undefined,
      undefined,
      { enabled: true, port: 9119 },
    );
    expect(explicit.outcome.ok).toBe(true);
    expect(
      YAML.parse(explicit.writeStdout.mock.calls[0]![0]).spec.sandboxes.alpha.harness.settings,
    ).toEqual({
      interfaces: { terminal: { port: 9119 } },
    });
  });

  it.each([
    {
      label: "port below 1024",
      source: admittedSource("hermes", { terminal: { port: 80 } }),
      existingSettings: undefined,
      expectedField: "interfaces.terminal.port",
    },
    {
      label: "port conflicting with enabled v1 dashboard",
      source: admittedSource("hermes", { terminal: { port: 9200 } }),
      existingSettings: { interfaces: { dashboard: { port: 9119 } } },
      expectedField: "interfaces.terminal.port",
    },
    {
      label: "port conflicting with enabled v1 api",
      source: admittedSource("hermes", { terminal: { port: 8642 } }),
      existingSettings: { interfaces: { api: { port: 8642 } } },
      expectedField: "interfaces.terminal.port",
    },
    {
      label: "source terminal without port when v1 dashboard is disabled",
      source: admittedSource("hermes", { terminal: { enabled: true } }),
      existingSettings: undefined,
      expectedField: "interfaces.terminal.port",
    },
    {
      label: "disabled source terminal",
      source: admittedSource("hermes", { terminal: { enabled: false, port: 9119 } }),
      existingSettings: undefined,
      expectedField: "interfaces.terminal",
    },
    {
      label: "unknown source interface",
      source: admittedSource("hermes", { customUi: { port: 9999 } }),
      existingSettings: undefined,
      expectedField: "interfaces.customUi",
    },
  ])("omits and reports $label on Hermes", ({ source, existingSettings, expectedField }) => {
    const mapped = mapExportInterfaces(source, { existingSettings });
    expect(mapped.harnessSettings).toEqual(existingSettings);
    expect(mapped.omissions).toContainEqual(
      expect.objectContaining({ field: expectedField, kind: "omitted" }),
    );
  });

  it("omits --terminal default 9119 with a conflict report when enabled v1 api.port uses 9119", () => {
    const source = admittedSource("hermes", { dashboard: { enabled: false } });
    const mapped = mapExportInterfaces(source, {
      terminal: { enabled: true },
      existingSettings: { interfaces: { api: { port: 9119 } } },
    });
    expect(mapped.harnessSettings).toEqual({ interfaces: { api: { port: 9119 } } });
    expect(mapped.omissions).toContainEqual(
      expect.objectContaining({
        field: "interfaces.terminal.port",
        kind: "omitted",
        value: 9119,
        message: expect.stringContaining("conflicts with enabled interfaces.api.port (9119)"),
      }),
    );
  });

  it.each(["openclaw", "hermes", "pi", "langchain-deepagents-code"] as const)(
    "uses one canonical Fabric adapter mapping across buildExportConfig and omissions for %s",
    (agent) => {
      const source = admittedSource(agent, { unknownUi: { port: 9090 } });
      const config = buildExportConfig(source, { documentName: docName, documentUid: docUid });
      const expectedAdapter = exportFabricAdapter(agent);
      expect(interfaceFabricAdapter(agent)).toBe(expectedAdapter);
      expect(config.spec.sandboxes.alpha?.harness.kind).toBe(expectedAdapter);
      expect(mapExportInterfaces(source).omissions).toContainEqual(
        expect.objectContaining({
          field: "interfaces.unknownUi",
          message: expect.stringContaining(expectedAdapter),
        }),
      );
    },
  );
});

describe("Pi refusal and admitted Pi terminal mapping (#15438, #15130)", () => {
  it("preserves the Classic Pi refusal and explains how to enable Pi's TUI in v1 YAML", () => {
    const piCandidate = snapshot({
      registry: entry({ agent: "pi", imageTag: piImageRef }),
      sandbox: { ...snapshot().sandbox, imageRef: piImageRef },
    });
    const verified = verify(piCandidate);
    expect(verified.kind).toBe("rejected");
    const findings = (verified as Extract<typeof verified, { kind: "rejected" }>).findings;
    const harnessFinding = findings.find(({ field }) => field === "spec.sandboxes[].harness.kind");
    expect(harnessFinding).toMatchObject({
      field: "spec.sandboxes[].harness.kind",
      category: "unsupported",
    });
    expect(harnessFinding?.diagnostic).toContain("nvidia.fabric.pi");
    expect(harnessFinding?.diagnostic).toContain("harness.settings.interfaces.terminal to {}");
    expect(harnessFinding?.diagnostic).toContain("harness.settings.sdk.enabled to false");
  });

  it("keeps SDK invocation enabled for an admitted Pi source without explicit terminal intent", () => {
    const source = admittedSource("pi");
    expect(Check(ExportSourceValuesSchema, source)).toBe(true);
    const config = buildExportConfig(source, {
      documentName: docName,
      documentUid: docUid,
      harnessSettings: { custom_setting: "kept" },
    });
    expect(config.spec.sandboxes.alpha?.harness).toEqual({
      kind: "nvidia.fabric.pi",
      settings: { custom_setting: "kept" },
    });
    expect(exportOmissions(source, docUid)).toContainEqual(
      expect.objectContaining({ field: "interfaces.terminal", kind: "review" }),
    );
  });

  it("maps an admitted Pi source with explicit terminal intent to terminal: {} and sdk.enabled: false", () => {
    const source = admittedSource("pi", { terminal: {} });
    expect(Check(ExportSourceValuesSchema, source)).toBe(true);
    const config = buildExportConfig(source, {
      documentName: docName,
      documentUid: docUid,
      harnessSettings: { custom_setting: "kept" },
    });
    expect(config.spec.sandboxes.alpha?.harness).toEqual({
      kind: "nvidia.fabric.pi",
      settings: {
        custom_setting: "kept",
        interfaces: { terminal: {} },
        sdk: { enabled: false },
      },
    });
    expect(exportOmissions(source, docUid)).toContainEqual(
      expect.objectContaining({
        field: "sdk.enabled",
        kind: "changed",
        before: "true",
        after: "false",
      }),
    );
  });

  it("omits and reports Pi terminal settings when targeting pre-0.8.0 release v0.1.0 or an unsupported port", () => {
    const source = admittedSource("pi", { terminal: { enabled: true } });
    const releaseChecked = buildExportConfig(source, {
      documentName: docName,
      documentUid: docUid,
      v1Release: "v0.1.0",
    });
    expect(releaseChecked.spec.sandboxes.alpha?.harness).toEqual({ kind: "nvidia.fabric.pi" });
    expect(exportOmissions(source, docUid, false, { v1Release: "v0.1.0" })).toContainEqual(
      expect.objectContaining({
        field: "interfaces.terminal",
        kind: "omitted",
        message: expect.stringContaining('"v0.1.0"'),
      }),
    );

    const withPort = admittedSource("pi", { terminal: { port: 9119 } });
    expect(mapExportInterfaces(withPort)).toEqual({
      harnessSettings: undefined,
      omissions: [
        expect.objectContaining({
          field: "interfaces.terminal.port",
          kind: "omitted",
          value: 9119,
        }),
      ],
    });

    const sdkConflict = mapExportInterfaces(source, {
      existingSettings: { sdk: { enabled: true } },
    });
    expect(sdkConflict.harnessSettings).toEqual({ sdk: { enabled: true } });
    expect(sdkConflict.omissions).toContainEqual(
      expect.objectContaining({ field: "interfaces.terminal", kind: "omitted" }),
    );
  });

  it("reports unsupported --terminal on Deep Agents without emitting interfaces", async () => {
    const exported = await exportSnapshots([dcodeSnapshot()], undefined, undefined, undefined, {
      enabled: true,
    });
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    expect(YAML.parse(raw).spec.sandboxes.alpha.harness).toEqual({
      kind: "nvidia.fabric.langchain.deepagents",
    });
    expect(raw).toContain("# omitted interfaces.terminal value=true:");
  });
});
