// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

import { exportSnapshots } from "../../../src/lib/actions/config/export-test-fixture.ts";
import { V1_IMAGE_REF_PLACEHOLDER } from "../../../src/lib/domain/config/export-document.ts";
import {
  emptyObservedTooling,
  entry,
  managedWorkload,
  mcpBridgePolicyDocument,
  profileInput,
  snapshot,
  toolingSnapshot,
  type ToolingAgent,
} from "../../../src/lib/domain/config/export-source-test-fixture.ts";
import { V1ALPHA1_CHECKED_REVISION } from "../../../src/lib/domain/config/v1alpha1-checked-revision.ts";
import { summarizeV1Parse, type V1ParseSummary } from "../../support/v1-parse-consumer.ts";
import {
  DEEPAGENTS_LIVE_EXPORT_TARGET_ID,
  DEEPAGENTS_TOOLING_MCP_SERVER,
  DEEPAGENTS_TOOLING_MISSING_SCRIPT,
  DEEPAGENTS_TOOLING_PYTHON_BIN,
  DEEPAGENTS_TOOLING_SKILL_DIR,
  DEEPAGENTS_TOOLING_SKILL_NAME,
  type DeepAgentsToolingConfigExportPublishedEvidence,
  verifyDeepAgentsToolingConfigExportIfSelected,
  verifyDeepAgentsToolingConfigExportLive,
} from "../fixtures/deepagents-tooling-config-export-live.ts";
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

export { toolingSnapshot, type ToolingAgent };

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
  const source = {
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
        id: "mcp-provider-live-1",
        resourceVersion: "1",
        type: "nemoclaw-mcp-v1",
        credentialKeys: [OPENCLAW_TOOLING_MCP_ENV],
        configKeys: [],
      },
    ],
    policy: {
      ...base.policy,
      document: mcpBridgePolicyDocument({
        sandboxName: "alpha",
        server: OPENCLAW_TOOLING_MCP_SERVER,
        url: OPENCLAW_TOOLING_MCP_URL,
        extraApiHosts: ["openclaw.ai"],
        includeProviderPolicy: true,
      }),
    },
    agentTooling: emptyObservedTooling({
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
    managedMcpIntegrationMatches: true,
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
                    "Config export failed (unsupported).\nspec.sandboxes[].agent.mcp.servers (unsupported): Managed MCP server policy declares OpenShell MCP controls that v1 API integrations cannot enforce.",
                };
              }
              fs.writeFileSync(outPath, publishedRaw);
              return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
            }
            return { exitCode: 0, signal: null, timedOut: false, stdout: "ok", stderr: "" };
          },
        } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["host"],
        policyReader: {
          readSandboxPolicy: async () => ({
            ok: true,
            value: {
              metadata: { activeVersion: 1 },
              document: mcpBridgePolicyDocument({
                sandboxName: "alpha",
                server: OPENCLAW_TOOLING_MCP_SERVER,
                url: OPENCLAW_TOOLING_MCP_URL,
                restRepresentable: false,
              }),
            },
          }),
        } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["policyReader"],
        policyWriter: {
          setSandboxPolicy: async () => ({
            status: 0,
            outcome: { kind: "applied" as const },
          }),
        } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["policyWriter"],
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
        releasePins: {
          latestStableRelease: async () => "v0.1.0",
          releasePins: async () => ({ release: "v0.1.0", agentImages: [] }),
        },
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

export function passingDeepAgentsToolingEvidence(): DeepAgentsToolingConfigExportPublishedEvidence {
  return {
    outcome: "published",
    agentMatches: true,
    cleanupSucceeded: true,
    conflictRefusalPreventedPublication: true,
    conflictRefusalReported: true,
    consumerChecked: true,
    consumerPassed: true,
    credentialValuesOmitted: true,
    mcpServersMatch: true,
    reportLinesMatch: true,
    skillsMatch: true,
  };
}

export async function renderDeepAgentsLiveFixtureExport(): Promise<string> {
  const { dcodeSnapshot } =
    await import("../../../src/lib/domain/config/export-source-test-fixture.ts");
  const base = dcodeSnapshot();
  const source = {
    ...base,
    agentTooling: emptyObservedTooling({
      skills: {
        enabledSkills: [
          {
            name: DEEPAGENTS_TOOLING_SKILL_NAME,
            path: DEEPAGENTS_TOOLING_SKILL_DIR,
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
          name: DEEPAGENTS_TOOLING_MCP_SERVER,
          sourceField: `mcpServers.${DEEPAGENTS_TOOLING_MCP_SERVER}`,
          sourceKind: "native",
          enabled: true,
          command: DEEPAGENTS_TOOLING_PYTHON_BIN,
          args: [DEEPAGENTS_TOOLING_MISSING_SCRIPT],
          embeddedSecretArg: false,
          safeEnv: { SAFE_MODE: "1" },
          secretEnvCount: 1,
          requiredFiles: [DEEPAGENTS_TOOLING_PYTHON_BIN, DEEPAGENTS_TOOLING_MISSING_SCRIPT],
          missingFiles: [DEEPAGENTS_TOOLING_MISSING_SCRIPT],
        },
      ],
    }),
  };
  const exported = await exportSnapshots([source]);
  if (!exported.outcome.ok) {
    throw new Error("expected Deep Agents live fixture export to succeed");
  }
  return exported.writeStdout.mock.calls[0]![0];
}

export async function runMockedDeepAgentsToolingLiveFixture(options: {
  readonly conflictPublishes?: boolean;
  readonly restoreFails?: boolean;
}) {
  const disposables: Array<() => void> = [];
  const writtenJson: Array<{ name: string; payload: unknown }> = [];
  const writtenText: Array<{ name: string; content: string }> = [];
  const hostCalls: string[][] = [];
  const sandboxShellCalls: string[] = [];

  try {
    const publishedRaw = await renderDeepAgentsLiveFixtureExport();
    let exportCount = 0;
    let shellCount = 0;
    const result = await verifyDeepAgentsToolingConfigExportLive({
      artifacts: {
        writeJson: async (name: string, payload: unknown) => {
          writtenJson.push({ name, payload });
        },
        writeText: async (name: string, content: string) => {
          writtenText.push({ name, content });
        },
      } as unknown as Parameters<typeof verifyDeepAgentsToolingConfigExportLive>[0]["artifacts"],
      cleanup: {
        trackDisposable: (_label: string, fn: () => void) => {
          disposables.push(fn);
        },
      } as unknown as Parameters<typeof verifyDeepAgentsToolingConfigExportLive>[0]["cleanup"],
      env: {},
      host: {
        command: async (_bin: string, args: string[]) => {
          hostCalls.push(args);
          exportCount += 1;
          const outIdx = args.indexOf("--output");
          const outPath = args[outIdx + 1]!;
          if (exportCount === 1 && !options.conflictPublishes) {
            return {
              exitCode: 2,
              signal: null,
              timedOut: false,
              stdout: "",
              stderr:
                "Config export failed (unsupported).\nspec.sandboxes[].agent.mcp.servers (unsupported): Duplicate MCP server name across .mcp.json and .nemoclaw-mcp.json.",
            };
          }
          fs.writeFileSync(outPath, publishedRaw);
          return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
        },
      } as unknown as Parameters<typeof verifyDeepAgentsToolingConfigExportLive>[0]["host"],
      redactionValues: ["nvapi-testHostedInferenceKey999"],
      releasePins: {
        latestStableRelease: async () => "v0.1.0",
        releasePins: async () => ({ release: "v0.1.0", agentImages: [] }),
      },
      sandbox: {
        execShell: async (_sandboxName: string, script: unknown) => {
          shellCount += 1;
          const text = String(script);
          sandboxShellCalls.push(text);
          if (shellCount === 3 && options.restoreFails) {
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
      } as unknown as Parameters<typeof verifyDeepAgentsToolingConfigExportLive>[0]["sandbox"],
      sandboxName: "alpha",
      validateWithPinnedV1: (raw: string): V1ParseSummary =>
        summarizeV1Parse({
          revision: V1ALPHA1_CHECKED_REVISION,
          document: JSON.parse(JSON.stringify(parseConfigExport(raw))),
        }),
    });
    return {
      result,
      writtenJson,
      writtenText,
      hostCalls,
      sandboxShellCalls,
      targetId: DEEPAGENTS_LIVE_EXPORT_TARGET_ID,
      verifyIfSelected: verifyDeepAgentsToolingConfigExportIfSelected,
    };
  } finally {
    for (const dispose of disposables) dispose();
  }
}
