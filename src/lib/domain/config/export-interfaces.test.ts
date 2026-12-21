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
import { nativeLocalIdentity } from "../../inference/native-local/contract";
import {
  getHermesDashboardRegistryFields,
  resolveHermesDashboardOnboardState,
} from "../../onboard/hermes-dashboard";
import { buildExportConfig, exportFabricAdapter } from "./export-document";
import {
  exportNativeInferenceReceipt,
  ExportSourceValuesSchema,
  type VerifiedExportSource,
} from "./export-evidence";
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
  piImageRef,
  piProfileInput,
  piSnapshot,
  profileInput,
  sandboxId,
  snapshot,
  verify,
} from "./export-source-test-fixture";

const docName = parseNemoClawConfigDocumentName("alpha");
const docUid = parseNemoClawConfigConfigUid();

function parseNemoClawConfigConfigUid() {
  return parseNemoClawConfigDocumentUid(sandboxId);
}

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
    "emits interfaces.dashboard.port %s without interface omissions",
    (port) => {
      const source = admittedSource("openclaw", {
        dashboard: { port, bind: "127.0.0.1" },
      });
      expect(Check(ExportSourceValuesSchema, source)).toBe(true);
      const config = buildExportConfig(source, {
        documentName: docName,
        documentUid: docUid,
      });
      expect(config.spec.sandboxes.alpha?.harness.settings).toEqual({
        interfaces: { dashboard: { port } },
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
      const mapped = mapExportInterfaces(source);
      expect(mapped.harnessSettings).toBeUndefined();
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

  it("omits and reports disabled, unknown, and missing-port OpenClaw interfaces", () => {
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

  it("reuses an unambiguous single-port Hermes dashboard when --terminal is passed", () => {
    const source = admittedSource("hermes", {
      api: { port: 8642 },
      dashboard: { enabled: true, port: 19_000 },
    });
    expect(Check(ExportSourceValuesSchema, source)).toBe(true);
    const config = buildExportConfig(source, {
      documentName: docName,
      documentUid: docUid,
      terminal: { enabled: true },
    });
    expect(config.spec.sandboxes.alpha?.harness.settings).toEqual({
      interfaces: { terminal: { port: 19_000 } },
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
      expectedField: "interfaces.terminal.port",
    },
    {
      label: "source terminal without port when Classic dashboard is disabled",
      source: admittedSource("hermes", { terminal: { enabled: true } }),
      expectedField: "interfaces.terminal.port",
    },
    {
      label: "disabled source terminal",
      source: admittedSource("hermes", { terminal: { enabled: false, port: 9119 } }),
      expectedField: "interfaces.terminal",
    },
    {
      label: "unknown source interface",
      source: admittedSource("hermes", { customUi: { port: 9999 } }),
      expectedField: "interfaces.customUi",
    },
  ])("omits and reports $label on Hermes", ({ source, expectedField }) => {
    const mapped = mapExportInterfaces(source);
    expect(mapped.harnessSettings).toBeUndefined();
    expect(mapped.omissions).toContainEqual(
      expect.objectContaining({ field: expectedField, kind: "omitted" }),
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

describe("Classic Pi export and terminal mapping (#15438, #15130)", () => {
  it("verifies and exports a Classic Pi sandbox with SDK invocation preserved by default", async () => {
    const observed = piSnapshot();
    expect(verify(observed)).toMatchObject({
      kind: "verified",
      source: {
        agent: "pi",
        runtime: { provider: "docker", imageRef: piImageRef },
        inference: { api: "openai-completions", model: "gpt-5" },
      },
    });

    const exported = await exportSnapshots([observed]);
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    const parsed = YAML.parse(raw);
    expect(parsed.spec.sandboxes.alpha.harness).toEqual({ kind: "nvidia.fabric.pi" });
    expect(raw).toContain("# review interfaces.terminal:");
    expect(raw).toContain("# placeholder image.ref:");
  });

  it("emits interfaces.terminal: {} and sdk.enabled: false on Classic Pi when --terminal is passed", async () => {
    const exported = await exportSnapshots([piSnapshot()], undefined, undefined, undefined, {
      enabled: true,
    });
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    const parsed = YAML.parse(raw);
    expect(parsed.spec.sandboxes.alpha.harness).toEqual({
      kind: "nvidia.fabric.pi",
      settings: {
        interfaces: { terminal: {} },
        sdk: { enabled: false },
      },
    });
    expect(raw).toContain('# changed sdk.enabled before="true" after="false":');
  });

  it("preserves maxTokens and reports unsupported contextWindow and reasoning tuning on Classic Pi", async () => {
    const tunedPi = piSnapshot({
      workload: managedWorkload(
        piProfileInput({
          environment: {
            NEMOCLAW_CONTEXT_WINDOW: "131072",
            NEMOCLAW_MAX_TOKENS: "4096",
            NEMOCLAW_REASONING: "true",
          },
        }),
        piImageRef,
      ),
    });
    const exported = await exportSnapshots([tunedPi]);
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    const parsed = YAML.parse(raw);
    expect(parsed.spec.sandboxes.alpha.agent.inference.routes[0].overrides).toEqual({
      model: "gpt-5",
      maxTokens: 4096,
    });
    expect(raw).toContain("# omitted inference.contextWindow value=131072:");
    expect(raw).toContain("# omitted inference.reasoning value=true:");
  });

  it.each([
    {
      label: "non-completions inference API",
      overrides: { preferredInferenceApi: "openai-responses" as const },
      field: "spec.inferenceProviders[].api",
      category: "unsupported",
    },
    {
      label: "missing inference API provenance",
      overrides: { preferredInferenceApi: undefined },
      field: "spec.inferenceProviders[].api",
      category: "missing-provenance",
    },
    {
      label: "non-default tool disclosure",
      overrides: { toolDisclosure: "direct" as const },
      field: "spec.sandboxes[].agent.tools",
      category: "unsupported",
    },
    {
      label: "persisted dashboard port",
      overrides: { dashboardPort: 18_789 },
      field: "spec.sandboxes[].harness.interfaces.dashboard",
      category: "unsupported",
    },
  ])("rejects Classic Pi source with $label", ({ overrides, field, category }) => {
    expect(verify(piSnapshot(overrides))).toMatchObject({
      kind: "rejected",
      findings: expect.arrayContaining([expect.objectContaining({ field, category })]),
    });
  });

  it("rejects cross-agent native-local receipts on Pi", () => {
    const binding = {
      agent: "openclaw" as const,
      provider: "ollama-local" as const,
      endpointUrl: "http://host.openshell.internal:11434/v1",
      credentialEnv: "NEMOCLAW_LOCAL_INFERENCE_TOKEN",
      authMode: "authenticated" as const,
      sandboxName: "alpha",
      gatewayName: "nemoclaw",
    };
    const foreignReceipt = {
      ...binding,
      ...nativeLocalIdentity(binding),
      schemaVersion: 1 as const,
      providerId: "fixture-provider",
    };
    expect(
      exportNativeInferenceReceipt(
        entry({
          agent: "pi",
          provider: "ollama-local",
          credentialEnv: undefined,
          nativeLocalProviderAttachment: foreignReceipt,
        }),
      ),
    ).toBeNull();
  });

  it.each(["v0.1.2-rc.3", "v0.1.2"] as const)(
    "emits Pi terminal settings when targeting %s",
    (supportedRelease) => {
      const source = admittedSource("pi", { terminal: { enabled: true } });
      const supported = buildExportConfig(source, {
        documentName: docName,
        documentUid: docUid,
        v1Release: supportedRelease,
      });
      expect(supported.spec.sandboxes.alpha?.harness).toEqual({
        kind: "nvidia.fabric.pi",
        settings: { interfaces: { terminal: {} }, sdk: { enabled: false } },
      });
    },
  );

  it("omits and reports Pi terminal settings for v0.1.0 or an unsupported port", () => {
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
      omissions: [
        expect.objectContaining({
          field: "interfaces.terminal.port",
          kind: "omitted",
          value: 9119,
        }),
      ],
    });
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
