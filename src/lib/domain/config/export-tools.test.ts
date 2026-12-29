// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import { formatConfigExportFailure } from "../../cli/config-export-diagnostics";
import { parseHermesToolGatewayPresetEnv } from "../../onboard/hermes-managed-tools";
import {
  HERMES_TOOL_GATEWAY_PRESET_IDS,
  HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
  HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV,
  deriveHermesToolGatewayProviderName,
} from "../mcp-credential-target";
import {
  dcodeSnapshot,
  emptyObservedTooling,
  entry,
  hermesImageRef,
  hermesProfileInput,
  hermesSnapshot,
  managedWorkload,
  profileInput,
  snapshot,
} from "./export-source-test-fixture";

function headerLines(raw: string): string {
  return raw
    .split("\n")
    .filter((line) => line.startsWith("#"))
    .join("\n");
}

describe("Classic tool disclosure, native tool settings, plugins, and Hermes gateways (#15306)", () => {
  it("exports OpenClaw toolSearch, codeMode, notifyOnExit, allow/deny, memory-core dreaming, and plugin omissions", async () => {
    const result = await exportSnapshots([
      {
        ...snapshot({
          registry: entry({
            toolDisclosure: "direct",
            workload: managedWorkload(profileInput({ toolDisclosure: "direct" })),
          }),
        }),
        agentTooling: emptyObservedTooling({
          toolSettings: {
            enabledTools: ["read", "write"],
            blockedTools: ["browser"],
            openclawCodeMode: true,
            openclawNotifyOnExit: false,
            memoryCoreDreaming: true,
            omittedToolSettings: [
              {
                field: "tools.alsoAllow",
                reason: "nvidia.fabric.openclaw does not accept tools.alsoAllow.",
              },
            ],
            omittedPlugins: [
              {
                id: "custom-plugin",
                sourceField: "plugins.entries.custom-plugin",
                reason: "external or user-enabled OpenClaw plugins require a prepared volume.",
              },
            ],
          },
        }),
      },
    ]);

    expect(result.outcome.ok).toBe(true);
    const raw = result.writeStdout.mock.calls[0]![0];
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha?.harness.settings).toEqual({
      interfaces: { dashboard: { port: 18_789 } },
      tools: {
        toolSearch: false,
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
    expect(doc.spec.sandboxes.alpha?.agent.tools).toEqual({
      enabled: ["read", "write"],
      blocked: ["browser"],
    });
    const report = headerLines(raw);
    expect(report).toContain("# omitted tools.alsoAllow:");
    expect(report).toContain("# omitted plugins.entries.custom-plugin ");
  });

  it("exports Hermes direct tool disclosure, disabled_toolsets, plugin controls, and Nous tool gateways report", async () => {
    const gatewayPreset = HERMES_TOOL_GATEWAY_PRESET_IDS[0]!;
    expect(parseHermesToolGatewayPresetEnv(`${gatewayPreset},${gatewayPreset}`)).toEqual([
      gatewayPreset,
    ]);
    const workload = managedWorkload(
      { ...hermesProfileInput(), toolDisclosure: "direct", hermesToolGateways: [gatewayPreset] },
      hermesImageRef,
    );
    const base = hermesSnapshot({
      toolDisclosure: "direct",
      hermesToolGateways: [gatewayPreset],
      workload,
    });
    const providerName = deriveHermesToolGatewayProviderName("alpha");
    const result = await exportSnapshots([
      {
        ...base,
        sandbox: {
          ...base.sandbox,
          providerNames: [...base.sandbox.providerNames, providerName],
        },
        mcpProviders: [
          {
            gatewayName: "nemoclaw",
            workspace: "default",
            name: providerName,
            id: "hermes-gw-1",
            resourceVersion: "1",
            type: HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
            credentialKeys: [HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV],
            configKeys: [],
          },
        ],
        agentTooling: emptyObservedTooling({
          toolSettings: {
            blockedTools: ["terminal", "browser"],
            hermesPluginControls: { auto_apply: false, isolation: "host" },
            omittedToolSettings: [
              { field: "tools.custom", reason: "adapter schema does not accept this setting." },
            ],
            omittedPlugins: [
              {
                id: "my-plugin",
                sourceField: ".hermes/plugins/my-plugin",
                path: "/sandbox/.hermes/plugins/my-plugin",
                reason: "Hermes plugin directories require a mounted volume.",
              },
            ],
          },
        }),
      },
    ]);

    expect(result.outcome.ok).toBe(true);
    const raw = result.writeStdout.mock.calls[0]![0];
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha?.harness.settings).toEqual({
      interfaces: { terminal: { port: 9119 } },
      tools: { tool_search: { enabled: false } },
      plugins: { auto_apply: false, isolation: "host" },
    });
    expect(doc.spec.sandboxes.alpha?.agent.tools).toEqual({
      blocked: ["terminal", "browser"],
    });
    const report = headerLines(raw);
    expect(report).toContain("# omitted tools.enabledGateways ");
    expect(report).toContain("# omitted .hermes/plugins/my-plugin ");
  });

  it("reports Deep Agents progressive tool disclosure as omitted without writing harness.settings", async () => {
    const result = await exportSnapshots([dcodeSnapshot()]);
    expect(result.outcome.ok).toBe(true);
    const raw = result.writeStdout.mock.calls[0]![0];
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha?.harness).not.toHaveProperty("settings");
    expect(headerLines(raw)).toContain("# omitted tools.disclosure ");
  });

  it.each([
    {
      label: "Hermes tool gateway drift against startup profile",
      mutate: () => hermesSnapshot({ hermesToolGateways: ["nous-web"] }),
      field: "spec.sandboxes[].agent.tools",
      category: "drifted",
    },
    {
      label: "Hermes tool gateway provider attached without enabled gateways",
      mutate: () => {
        const base = hermesSnapshot();
        return {
          ...base,
          sandbox: {
            ...base.sandbox,
            providerNames: [...base.sandbox.providerNames, "alpha-hermes-tool-gateway"],
          },
        };
      },
      field: "source.sandbox.providers",
      category: "drifted",
    },
    {
      label: "Hermes tool gateway provider with unexpected credential key",
      mutate: () => {
        const workload = managedWorkload(
          { ...hermesProfileInput(), hermesToolGateways: ["nous-web"] },
          hermesImageRef,
        );
        const base = hermesSnapshot({ hermesToolGateways: ["nous-web"], workload });
        return {
          ...base,
          sandbox: {
            ...base.sandbox,
            providerNames: [...base.sandbox.providerNames, "alpha-hermes-tool-gateway"],
          },
          mcpProviders: [
            {
              gatewayName: "nemoclaw",
              workspace: "default",
              name: "alpha-hermes-tool-gateway",
              id: "hermes-gw-bad",
              resourceVersion: "1",
              type: HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
              credentialKeys: ["UNEXPECTED_TOKEN"],
              configKeys: [],
            },
          ],
        };
      },
      field: "source.sandbox.providers",
      category: "drifted",
    },
  ])("refuses $label without writing YAML", async ({ mutate, field, category }) => {
    const exported = await exportSnapshots([mutate()], {
      kind: "file",
      outputPath: "/tmp/refused-tools.yaml",
      force: true,
    });
    expect(exported.outcome.ok).toBe(false);
    expect(exported.writeStdout).not.toHaveBeenCalled();
    expect(exported.publish).not.toHaveBeenCalled();
    const failure = (exported.outcome as Extract<typeof exported.outcome, { ok: false }>).failure;
    expect(formatConfigExportFailure(failure)).toContain(`${field} (${category}):`);
  });

  it("emits canonical OpenClaw and Hermes tool settings and plugin controls in exported YAML", async () => {
    const openclaw = await exportSnapshots([
      {
        ...snapshot({
          registry: entry({
            toolDisclosure: "direct",
            workload: managedWorkload(profileInput({ toolDisclosure: "direct" })),
          }),
        }),
        agentTooling: emptyObservedTooling({
          toolSettings: {
            enabledTools: ["read"],
            blockedTools: ["browser"],
            openclawCodeMode: true,
            openclawNotifyOnExit: false,
            memoryCoreDreaming: true,
            omittedToolSettings: [],
            omittedPlugins: [],
          },
        }),
      },
    ]);
    const hermes = await exportSnapshots([
      {
        ...hermesSnapshot({
          toolDisclosure: "direct",
          workload: managedWorkload(
            { ...hermesProfileInput(), toolDisclosure: "direct" },
            hermesImageRef,
          ),
        }),
        agentTooling: emptyObservedTooling({
          toolSettings: {
            blockedTools: ["terminal"],
            hermesPluginControls: { auto_apply: false, isolation: "in_process" },
            omittedToolSettings: [],
            omittedPlugins: [],
          },
        }),
      },
    ]);

    expect(openclaw.outcome.ok).toBe(true);
    expect(hermes.outcome.ok).toBe(true);
    const ocDoc = asExportedConfig(YAML.parse(openclaw.writeStdout.mock.calls[0]![0]));
    const hmDoc = asExportedConfig(YAML.parse(hermes.writeStdout.mock.calls[0]![0]));
    expect(ocDoc.spec.sandboxes.alpha?.harness.settings?.tools).toEqual({
      toolSearch: false,
      codeMode: true,
      exec: { notifyOnExit: false },
    });
    expect(hmDoc.spec.sandboxes.alpha?.harness.settings?.tools).toEqual({
      tool_search: { enabled: false },
    });
  });

  it("preserves OpenClaw sandbox tools.toolSearch: false even when registry toolDisclosure is progressive", async () => {
    const overridden = await exportSnapshots([
      {
        ...snapshot({
          registry: entry({
            toolDisclosure: "progressive",
            workload: managedWorkload(profileInput({ toolDisclosure: "progressive" })),
          }),
        }),
        agentTooling: emptyObservedTooling({
          toolSettings: {
            blockedTools: [],
            openclawToolSearch: false,
            omittedToolSettings: [],
            omittedPlugins: [],
          },
        }),
      },
    ]);
    expect(overridden.outcome.ok).toBe(true);
    const overriddenDoc = asExportedConfig(YAML.parse(overridden.writeStdout.mock.calls[0]![0]));
    expect(overriddenDoc.spec.sandboxes.alpha?.harness.settings?.tools).toEqual({
      toolSearch: false,
    });

    const structured = await exportSnapshots([
      {
        ...snapshot({
          registry: entry({
            toolDisclosure: "progressive",
            workload: managedWorkload(profileInput({ toolDisclosure: "progressive" })),
          }),
        }),
        agentTooling: emptyObservedTooling({
          toolSettings: {
            blockedTools: [],
            openclawToolSearch: true,
            omittedToolSettings: [],
            omittedPlugins: [],
          },
        }),
      },
    ]);
    expect(structured.outcome.ok).toBe(true);
    const structuredDoc = asExportedConfig(YAML.parse(structured.writeStdout.mock.calls[0]![0]));
    expect(structuredDoc.spec.sandboxes.alpha?.harness.settings?.tools).toEqual({
      toolSearch: true,
    });
  });
});
