// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

import { exportSnapshots } from "../../../src/lib/actions/config/export-test-fixture.ts";
import { V1_IMAGE_REF_PLACEHOLDER } from "../../../src/lib/domain/config/export-document.ts";
import {
  dcodeSnapshot,
  entry,
  hermesImageRef,
  hermesProfileInput,
  hermesSnapshot,
  managedWorkload,
  policy,
  profileInput,
  snapshot,
} from "../../../src/lib/domain/config/export-source-test-fixture.ts";
import type { ObservedExportAgentTooling } from "../../../src/lib/domain/config/export-tooling-evidence.ts";
import { V1ALPHA1_CHECKED_REVISION } from "../../../src/lib/domain/config/v1alpha1-checked-revision.ts";
import { summarizeV1Parse, type V1ParseSummary } from "../../support/v1-parse-consumer.ts";
import {
  OPENCLAW_TOOLING_MCP_ENV,
  OPENCLAW_TOOLING_MCP_SERVER,
  OPENCLAW_TOOLING_MCP_URL,
  OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT,
  OPENCLAW_TOOLING_REMOTE_SERVER,
  OPENCLAW_TOOLING_REMOTE_URL,
  OPENCLAW_TOOLING_STDIO_SERVER,
  type OpenClawToolingConfigExportPublishedEvidence,
  verifyOpenClawToolingConfigExportLive,
} from "../fixtures/openclaw-tooling-config-export-live.ts";
import { parseConfigExport } from "../live/config-export/config-export-validation.ts";

export type ToolingAgent = "openclaw" | "hermes" | "langchain-deepagents-code";

export function mcpBridgePolicyDocument(
  sandboxName: string,
  server = OPENCLAW_TOOLING_MCP_SERVER,
  url = OPENCLAW_TOOLING_MCP_URL,
  options: { readonly denyTools?: readonly string[]; readonly restRepresentable?: boolean } = {
    restRepresentable: true,
  },
): string {
  const parsedUrl = new URL(url);
  const parsed = YAML.parse(policy) as Record<string, any>;
  const denyTools = options.denyTools ?? [];
  const restRepresentable = options.restRepresentable ?? false;
  parsed.network_policies.api.endpoints.push(
    { host: "alerts.example.com", port: 443 },
    { host: "openclaw.ai", port: 443 },
  );
  parsed.network_policies[`_provider_${sandboxName}_mcp_${server}`] = {
    name: `_provider_${sandboxName}_mcp_${server}`,
  };
  parsed.network_policies[`mcp_bridge_${server}`] = {
    name: `mcp_bridge_${server}`,
    endpoints: [
      restRepresentable
        ? {
            host: parsedUrl.hostname,
            port: 443,
            path: parsedUrl.pathname,
            protocol: "rest",
            enforcement: "enforce",
            credential_binding: { provider: `${sandboxName}-mcp-${server}` },
            rules: [
              { allow: { method: "GET", path: parsedUrl.pathname } },
              { allow: { method: "POST", path: parsedUrl.pathname } },
            ],
            ...(denyTools.length > 0
              ? { deny_rules: denyTools.map((tool) => ({ method: "tools/call", tool })) }
              : {}),
          }
        : {
            host: parsedUrl.hostname,
            port: 443,
            path: parsedUrl.pathname,
            protocol: "mcp",
            enforcement: "enforce",
            allowed_ips: ["140.82.112.22"],
            credential_binding: { provider: `${sandboxName}-mcp-${server}` },
            mcp: {
              max_body_bytes: 131_072,
              strict_tool_names: true,
              allow_all_known_mcp_methods: false,
            },
            rules: [
              { allow: { method: "initialize" } },
              { allow: { method: "tools/list" } },
              { allow: { method: "tools/call" } },
            ],
            ...(denyTools.length > 0
              ? { deny_rules: denyTools.map((tool) => ({ method: "tools/call", tool })) }
              : {}),
          },
    ],
    binaries: [{ path: "/usr/local/bin/node" }],
  };
  return YAML.stringify(parsed);
}

function emptyTooling(
  overrides: Partial<ObservedExportAgentTooling> = {},
): ObservedExportAgentTooling {
  return {
    skills: {
      enabledSkills: [],
      configuredFolders: [],
      unresolvedDirectories: [],
      disabledSkills: [],
    },
    mcpServers: [],
    toolSettings: {
      blockedTools: [],
      omittedToolSettings: [],
      omittedPlugins: [],
    },
    ...overrides,
  };
}

export function toolingSnapshot(agent: ToolingAgent) {
  if (agent === "openclaw") {
    const base = snapshot({
      registry: entry({
        toolDisclosure: "progressive",
        workload: managedWorkload(profileInput({ toolDisclosure: "progressive" })),
      }),
    });
    return {
      ...base,
      sandbox: {
        ...base.sandbox,
        providerNames: [...base.sandbox.providerNames, "alpha-mcp-bookings"],
      },
      mcpProviders: [
        {
          gatewayName: "nemoclaw",
          workspace: "default",
          name: "alpha-mcp-bookings",
          id: "mcp-provider-1",
          resourceVersion: "2",
          type: "nemoclaw-mcp-v1",
          credentialKeys: [OPENCLAW_TOOLING_MCP_ENV],
          configKeys: [],
        },
      ],
      policy: {
        ...base.policy,
        document: mcpBridgePolicyDocument("alpha"),
      },
      agentTooling: emptyTooling({
        skills: {
          enabledSkills: [
            {
              name: "openclaw-skill-cli-fixture",
              path: "/sandbox/.openclaw/workspace/skills/openclaw-skill-cli-fixture",
              files: ["SKILL.md"],
            },
          ],
          configuredFolders: [],
          unresolvedDirectories: [],
          disabledSkills: [],
          bundled: { include: ["github"] },
        },
        mcpServers: [
          {
            kind: "remote",
            name: OPENCLAW_TOOLING_MCP_SERVER,
            sourceField: `mcp.servers.${OPENCLAW_TOOLING_MCP_SERVER}`,
            sourceKind: "native",
            enabled: true,
            transport: "streamable-http",
            url: OPENCLAW_TOOLING_MCP_URL,
            embeddedCredentials: false,
            credentialEnv: OPENCLAW_TOOLING_MCP_ENV,
            credentialOrigin: "openshell-placeholder",
            authStyle: "bearer",
            headerName: "Authorization",
            safeCustomHeaders: {},
            literalSecretHeaderCount: 0,
            oauthConfigured: false,
          },
          {
            kind: "remote",
            name: "alerts",
            sourceField: "mcp.servers.alerts",
            sourceKind: "native",
            enabled: true,
            transport: "sse",
            url: "https://alerts.example.com/sse",
            embeddedCredentials: false,
            credentialEnv: OPENCLAW_TOOLING_MCP_ENV,
            credentialOrigin: "env-template",
            authStyle: "header",
            headerName: "X-Api-Key",
            safeCustomHeaders: { "X-Client": "nemoclaw" },
            literalSecretHeaderCount: 0,
            oauthConfigured: false,
          },
          {
            kind: "stdio",
            name: OPENCLAW_TOOLING_STDIO_SERVER,
            sourceField: `mcp.servers.${OPENCLAW_TOOLING_STDIO_SERVER}`,
            sourceKind: "native",
            enabled: true,
            command: "node",
            args: [OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT],
            embeddedSecretArg: false,
            safeEnv: { LOG_LEVEL: "info" },
            secretEnvCount: 0,
            requiredFiles: [OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT],
            missingFiles: [OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT],
          },
        ],
        toolSettings: {
          enabledTools: ["read_file"],
          blockedTools: ["web_fetch"],
          openclawCodeMode: true,
          openclawNotifyOnExit: false,
          memoryCoreDreaming: true,
          omittedToolSettings: [],
          omittedPlugins: [
            {
              id: "custom-ext",
              sourceField: "plugins.entries.custom-ext",
              reason: "External OpenClaw plugins require manual volume migration.",
            },
          ],
        },
      }),
    };
  }

  if (agent === "hermes") {
    const base = hermesSnapshot({
      toolDisclosure: "direct",
      hermesToolGateways: ["nous-web"],
      workload: managedWorkload(
        {
          ...hermesProfileInput(),
          toolDisclosure: "direct",
          hermesToolGateways: ["nous-web"],
        },
        hermesImageRef,
      ),
    });
    return {
      ...base,
      sandbox: {
        ...base.sandbox,
        providerNames: [
          ...base.sandbox.providerNames,
          "alpha-mcp-bookings",
          "alpha-hermes-tool-gateway",
        ],
      },
      mcpProviders: [
        {
          gatewayName: "nemoclaw",
          workspace: "default",
          name: "alpha-mcp-bookings",
          id: "mcp-provider-2",
          resourceVersion: "3",
          type: "nemoclaw-mcp-v1",
          credentialKeys: [OPENCLAW_TOOLING_MCP_ENV],
          configKeys: [],
        },
        {
          gatewayName: "nemoclaw",
          workspace: "default",
          name: "alpha-hermes-tool-gateway",
          id: "hermes-gw-1",
          resourceVersion: "1",
          type: "nemoclaw-hermes-tool-gateway-v1",
          credentialKeys: ["NEMOCLAW_HERMES_TOOL_GATEWAY_REFRESH_TOKEN"],
          configKeys: [],
        },
      ],
      policy: {
        ...base.policy,
        document: mcpBridgePolicyDocument("alpha"),
      },
      agentTooling: emptyTooling({
        skills: {
          enabledSkills: [
            {
              name: "user-audit",
              path: "/sandbox/.hermes/skills/user-audit",
              files: ["SKILL.md"],
            },
          ],
          configuredFolders: [],
          unresolvedDirectories: [],
          disabledSkills: [],
          bundled: { exclude: ["bundled-core"] },
        },
        mcpServers: [
          {
            kind: "remote",
            name: OPENCLAW_TOOLING_MCP_SERVER,
            sourceField: `mcp_servers.${OPENCLAW_TOOLING_MCP_SERVER}`,
            sourceKind: "native",
            enabled: true,
            transport: "streamable-http",
            url: OPENCLAW_TOOLING_MCP_URL,
            embeddedCredentials: false,
            credentialEnv: OPENCLAW_TOOLING_MCP_ENV,
            credentialOrigin: "openshell-placeholder",
            authStyle: "bearer",
            headerName: "Authorization",
            safeCustomHeaders: {},
            literalSecretHeaderCount: 0,
            oauthConfigured: false,
          },
        ],
        toolSettings: {
          blockedTools: ["terminal"],
          hermesPluginControls: { auto_apply: false },
          omittedToolSettings: [],
          omittedPlugins: [],
        },
      }),
    };
  }

  const base = dcodeSnapshot();
  return {
    ...base,
    sandbox: {
      ...base.sandbox,
      providerNames: [...base.sandbox.providerNames, "alpha-mcp-bookings"],
    },
    mcpProviders: [
      {
        gatewayName: "nemoclaw",
        workspace: "default",
        name: "alpha-mcp-bookings",
        id: "mcp-provider-3",
        resourceVersion: "4",
        type: "nemoclaw-mcp-v1",
        credentialKeys: [OPENCLAW_TOOLING_MCP_ENV],
        configKeys: [],
      },
    ],
    policy: {
      ...base.policy,
      document: mcpBridgePolicyDocument("alpha"),
    },
    agentTooling: emptyTooling({
      skills: {
        enabledSkills: [
          {
            name: "repo-helper",
            path: "/sandbox/.deepagents/agent/skills/repo-helper",
            files: ["SKILL.md"],
          },
        ],
        configuredFolders: [],
        unresolvedDirectories: [],
        disabledSkills: [],
      },
      mcpServers: [
        {
          kind: "remote",
          name: OPENCLAW_TOOLING_MCP_SERVER,
          sourceField: `mcpServers.${OPENCLAW_TOOLING_MCP_SERVER}`,
          sourceKind: "native",
          enabled: true,
          transport: "streamable-http",
          url: OPENCLAW_TOOLING_MCP_URL,
          embeddedCredentials: false,
          credentialEnv: OPENCLAW_TOOLING_MCP_ENV,
          credentialOrigin: "openshell-placeholder",
          authStyle: "bearer",
          headerName: "Authorization",
          safeCustomHeaders: {},
          literalSecretHeaderCount: 0,
          oauthConfigured: false,
        },
      ],
      toolSettings: {
        blockedTools: [],
        omittedToolSettings: [],
        omittedPlugins: [],
      },
    }),
  };
}

export async function renderToolingExport(agent: ToolingAgent): Promise<string> {
  const source = toolingSnapshot(agent);
  const exported = await exportSnapshots([source]);
  if (!exported.outcome.ok) {
    throw new Error(`expected tooling export for ${agent} to succeed`);
  }
  return exported.writeStdout.mock.calls[0]![0];
}

export async function renderOpenClawLiveFixtureExport(): Promise<string> {
  const base = snapshot({
    registry: entry({
      toolDisclosure: "progressive",
      workload: managedWorkload(profileInput({ toolDisclosure: "progressive" })),
    }),
  });
  const parsedPolicy = YAML.parse(policy) as Record<string, any>;
  parsedPolicy.network_policies.api.endpoints.push({ host: "openclaw.ai", port: 443 });
  const source = {
    ...base,
    policy: {
      ...base.policy,
      document: YAML.stringify(parsedPolicy),
    },
    agentTooling: emptyTooling({
      skills: {
        enabledSkills: [
          {
            name: "openclaw-skill-cli-fixture",
            path: "/sandbox/.openclaw/workspace/skills/openclaw-skill-cli-fixture",
            files: ["SKILL.md"],
          },
        ],
        configuredFolders: [],
        unresolvedDirectories: [],
        disabledSkills: [],
      },
      mcpServers: [
        {
          kind: "stdio",
          name: OPENCLAW_TOOLING_STDIO_SERVER,
          sourceField: `mcp.servers.${OPENCLAW_TOOLING_STDIO_SERVER}`,
          sourceKind: "native",
          enabled: true,
          command: "node",
          args: [OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT],
          embeddedSecretArg: false,
          safeEnv: {},
          secretEnvCount: 0,
          requiredFiles: [OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT],
          missingFiles: [OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT],
        },
        {
          kind: "remote",
          name: OPENCLAW_TOOLING_REMOTE_SERVER,
          sourceField: `mcp.servers.${OPENCLAW_TOOLING_REMOTE_SERVER}`,
          sourceKind: "native",
          enabled: true,
          transport: "streamable-http",
          url: OPENCLAW_TOOLING_REMOTE_URL,
          embeddedCredentials: false,
          safeCustomHeaders: {},
          literalSecretHeaderCount: 0,
          oauthConfigured: false,
        },
      ],
      toolSettings: {
        blockedTools: [],
        openclawCodeMode: true,
        omittedToolSettings: [],
        omittedPlugins: [],
      },
    }),
  };
  const exported = await exportSnapshots([source]);
  if (!exported.outcome.ok) {
    throw new Error("expected OpenClaw live fixture export to succeed");
  }
  return exported.writeStdout.mock.calls[0]![0];
}

export function passingOpenClawToolingEvidence(): OpenClawToolingConfigExportPublishedEvidence {
  return {
    outcome: "published",
    agentMatches: true,
    cleanupSucceeded: true,
    consumerChecked: true,
    consumerPassed: true,
    credentialValuesOmitted: true,
    harnessToolSettingsMatch: true,
    mcpProviderRulesOmitted: true,
    mcpServersMatch: true,
    reportLinesMatch: true,
    restrictedBridgePreventedPublication: true,
    restrictedBridgeReported: true,
    skillsMatch: true,
  };
}

export async function runMockedOpenClawToolingLiveFixture(options: {
  readonly endpointUrl?: string;
  readonly mutatePublishedRaw?: (raw: string) => string;
  readonly driftedSucceeds?: boolean;
  readonly stageToolingFails?: boolean;
  readonly restoreFails?: boolean;
  readonly mcpRemoveFails?: boolean;
}) {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "nemoclaw-oc-e2e-home-"));
  const disposables: Array<() => void> = [];
  const writtenJson: Array<{ name: string; payload: unknown }> = [];
  const writtenText: Array<{ name: string; content: string }> = [];
  const hostCalls: string[][] = [];
  const sandboxShellCalls: string[] = [];

  try {
    fs.mkdirSync(path.join(home, ".nemoclaw"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".nemoclaw", "sandboxes.json"),
      JSON.stringify({
        sandboxes: {
          alpha: {
            name: "alpha",
            agent: "openclaw",
            credentialEnv: "COMPATIBLE_API_KEY",
            endpointUrl: options.endpointUrl ?? "https://inference.example/v1",
            gatewayName: "nemoclaw",
            gatewayPort: 8080,
            workload: { kind: "managed-image", reference: V1_IMAGE_REF_PLACEHOLDER },
          },
        },
      }),
    );

    const baseRaw = await renderOpenClawLiveFixtureExport();
    const publishedRaw = options.mutatePublishedRaw ? options.mutatePublishedRaw(baseRaw) : baseRaw;
    let exportCount = 0;
    let shellCount = 0;
    let result: { passed: boolean } | null = null;
    let error: Error | null = null;

    try {
      result = await verifyOpenClawToolingConfigExportLive({
        artifacts: {
          writeJson: async (name: string, payload: unknown) => {
            writtenJson.push({ name, payload });
          },
          writeText: async (name: string, content: string) => {
            writtenText.push({ name, content });
          },
        } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["artifacts"],
        cleanup: {
          trackDisposable: (_label: string, fn: () => void) => {
            disposables.push(fn);
          },
        } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["cleanup"],
        env: { HOME: home },
        expectedSkillPath:
          "/sandbox/.openclaw/workspace/skills/openclaw-skill-cli-fixture/SKILL.md",
        host: {
          command: async (_bin: string, args: string[]) => {
            hostCalls.push(args);
            if (args[2] === "mcp" && args[3] === "remove" && options.mcpRemoveFails) {
              return {
                exitCode: 1,
                signal: null,
                timedOut: false,
                stdout: "",
                stderr: "mcp remove failed",
              };
            }
            if (args[1] === "config" && args[2] === "export") {
              exportCount += 1;
              const outIdx = args.indexOf("--output");
              const outPath = args[outIdx + 1]!;
              if ((options.endpointUrl ?? "https://").startsWith("http:")) {
                return {
                  exitCode: 2,
                  signal: null,
                  timedOut: false,
                  stdout: "",
                  stderr:
                    "Config export failed (unsupported).\nspec.inferenceProviders[].credential (unsupported): HTTPS required.",
                };
              }
              if (exportCount === 1) {
                fs.writeFileSync(outPath, publishedRaw);
                return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
              }
              if (options.driftedSucceeds) {
                fs.writeFileSync(outPath, publishedRaw);
                return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
              }
              return {
                exitCode: 2,
                signal: null,
                timedOut: false,
                stdout: "",
                stderr:
                  "Config export failed (unsupported).\nspec.sandboxes[].agent.mcp.servers (unsupported): Managed MCP server policy declares OpenShell MCP method, tool-name, or body-size restrictions that v1 API integrations cannot enforce.",
              };
            }
            return { exitCode: 0, signal: null, timedOut: false, stdout: "ok", stderr: "" };
          },
        } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["host"],
        redactionValues: ["nvapi-testHostedInferenceKey999"],
        sandbox: {
          execShell: async (_sandboxName: string, script: unknown) => {
            shellCount += 1;
            const text = String(script);
            sandboxShellCalls.push(text);
            if (shellCount === 2 && options.stageToolingFails) {
              return {
                exitCode: 1,
                signal: null,
                timedOut: false,
                stdout: "",
                stderr: "stage failed after backup",
              };
            }
            if (text.includes("mv -f") && options.restoreFails) {
              return {
                exitCode: 1,
                signal: null,
                timedOut: false,
                stdout: "",
                stderr: "restore failed",
              };
            }
            return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
          },
        } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["sandbox"],
        sandboxName: "alpha",
        validateWithPinnedV1: (raw: string): V1ParseSummary =>
          summarizeV1Parse({
            revision: V1ALPHA1_CHECKED_REVISION,
            document: JSON.parse(JSON.stringify(parseConfigExport(raw))),
          }),
      });
    } catch (caught) {
      error = caught instanceof Error ? caught : new Error(String(caught));
    }

    return { result, error, writtenJson, writtenText, hostCalls, sandboxShellCalls };
  } finally {
    for (const dispose of disposables) dispose();
    fs.rmSync(home, { force: true, recursive: true });
  }
}
