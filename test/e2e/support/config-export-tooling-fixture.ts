// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";

import {
  buildAgentToolingInspectCommand,
  parseAgentToolingInspectOutput,
} from "../../../src/lib/adapters/config/live-export-agent-tooling-scripts.ts";
import { formatConfigExportFailure } from "../../../src/lib/cli/config-export-diagnostics.ts";
import { exportSnapshots } from "../../../src/lib/actions/config/export-test-fixture.ts";
import { V1_IMAGE_REF_PLACEHOLDER } from "../../../src/lib/domain/config/export-document.ts";
import {
  emptyObservedTooling,
  entry,
  hermesSnapshot,
  managedWorkload,
  mcpBridgePolicyDocument,
  profileInput,
  snapshot,
  toolingSnapshot,
  type ToolingAgent,
} from "../../../src/lib/domain/config/export-source-test-fixture.ts";
import { MINIMUM_V1_RELEASE } from "../../../src/lib/domain/config/v1-release.ts";
import { V1_RELEASE_PINS } from "../../fixtures/v1-config-consumer/v0.1.0-agent-image-pins.ts";
import {
  DEEPAGENTS_LIVE_EXPORT_TARGET_ID,
  DEEPAGENTS_TOOLING_MCP_SERVER,
  DEEPAGENTS_TOOLING_MISSING_SCRIPT,
  DEEPAGENTS_TOOLING_PYTHON_BIN,
  DEEPAGENTS_TOOLING_SECRET_CANARY,
  DEEPAGENTS_TOOLING_SKILL_DIR,
  DEEPAGENTS_TOOLING_SKILL_NAME,
  type DeepAgentsToolingConfigExportPublishedEvidence,
  buildBackupAndStageConflictScript,
  buildRemoveLegacyConflictScript,
  buildRestoreDeepAgentsToolingScript,
  validateRegistryTargetConfigExport,
  verifyDeepAgentsToolingConfigExportIfSelected,
  verifyDeepAgentsToolingConfigExportLive,
} from "../fixtures/deepagents-tooling-config-export-live.ts";
import {
  HERMES_LIVE_PUBLISHED_TOOLING,
  HERMES_TOOLING_MCP_ENV,
  HERMES_TOOLING_MCP_SECRET,
  HERMES_TOOLING_MCP_SERVER,
  HERMES_TOOLING_MCP_URL,
  HERMES_TOOLING_REMOTE_MCP_POLICY_KEY,
  HERMES_TOOLING_REMOTE_MCP_SERVER,
  HERMES_TOOLING_SKILL_NAME,
  HERMES_TOOLING_SKILL_SECRET_CANARY,
  assertHermesToolingAndConfigExport,
  buildRestoreHermesToolingScript,
  buildStageHermesToolingScript,
  buildVerifyHermesManagedPlaceholderScript,
  renderHermesToolingExportPolicy,
} from "../fixtures/hermes-tooling-config-export-live.ts";
import {
  OPENCLAW_TOOLING_MCP_ENV,
  OPENCLAW_TOOLING_MCP_SERVER,
  OPENCLAW_TOOLING_MCP_URL,
  OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT,
  OPENCLAW_TOOLING_REMOTE_SERVER,
  OPENCLAW_TOOLING_REMOTE_URL,
  OPENCLAW_TOOLING_STDIO_SERVER,
  type OpenClawToolingConfigExportPublishedEvidence,
  buildBackupOpenClawConfigScript,
  buildOpenClawConfigBackupPath,
  buildOpenClawRecoveryMarkerPath,
  buildOpenClawStagingLockPath,
  buildRestoreOpenClawConfigScript,
  verifyOpenClawToolingConfigExportLive,
} from "../fixtures/openclaw-tooling-config-export-live.ts";

export { toolingSnapshot, type ToolingAgent };

const RELEASE_PINS = { ...V1_RELEASE_PINS, release: MINIMUM_V1_RELEASE };

export const MOCK_RELEASE_PINS = {
  latestStableRelease: async () => MINIMUM_V1_RELEASE,
  releasePins: async () => RELEASE_PINS,
};

export function pinnedReleaseLookupFor(
  adapter: "nvidia.fabric.openclaw" | "nvidia.fabric.hermes" | "nvidia.fabric.langchain.deepagents",
): Parameters<typeof exportSnapshots>[3] {
  const reference = RELEASE_PINS.agentImages.find(({ adapters }) =>
    adapters.includes(adapter),
  )!.reference;
  return {
    lookupV1ImagePin: async () => ({ kind: "pinned", reference }),
    latestV1Release: async () => MINIMUM_V1_RELEASE,
  };
}

export async function renderToolingExport(
  agent: ToolingAgent,
  skillsDir = "/tmp/e2e-exported-skills",
  releaseLookup?: Parameters<typeof exportSnapshots>[3],
): Promise<string> {
  const source = toolingSnapshot(agent);
  const exported = await exportSnapshots([source], { kind: "stdout" }, undefined, releaseLookup, {
    skillsDir,
  });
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
  const exported = await exportSnapshots(
    [source],
    { kind: "stdout" },
    undefined,
    pinnedReleaseLookupFor("nvidia.fabric.openclaw"),
    { skillsDir: "/tmp/openclaw-live-skills" },
  );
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
    imageMatches: true,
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
  readonly backupInterruptsAfterCopy?: boolean;
  readonly stageToolingFails?: boolean;
  readonly restoreFails?: boolean;
  readonly mcpRemoveFails?: boolean;
  readonly policyWriteRejects?: boolean;
  readonly policyRestoreFails?: boolean;
  readonly refusedDiagnosticLeaksTransport?: boolean;
  readonly omitCopiedSkillFile?: boolean;
  readonly sandboxToolSearchProbe?: "true" | "false" | "absent";
}) {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "nemoclaw-oc-e2e-home-"));
  const disposables: Array<() => void> = [];
  const writtenJson: Array<{ name: string; payload: unknown }> = [];
  const writtenText: Array<{ name: string; content: string }> = [];
  const hostCalls: string[][] = [];
  const sandboxShellCalls: string[] = [];
  const sandboxShellArtifacts: string[] = [];
  const policyWriteDocuments: string[] = [];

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
                const leak = options.refusedDiagnosticLeaksTransport
                  ? "\nopenshell:resolve:env:COMPATIBLE_API_KEY"
                  : "";
                return {
                  exitCode: 2,
                  signal: null,
                  timedOut: false,
                  stdout: "",
                  stderr: `Config export failed (unsupported).\nspec.inferenceProviders[].credential (unsupported): HTTPS required.${leak}`,
                };
              }
              if (exportCount === 1) {
                if (options.driftedSucceeds) {
                  fs.writeFileSync(outPath, publishedRaw);
                  return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
                }
                const leak = options.refusedDiagnosticLeaksTransport
                  ? `\nopenshell:resolve:env:${OPENCLAW_TOOLING_MCP_ENV}`
                  : "";
                return {
                  exitCode: 2,
                  signal: null,
                  timedOut: false,
                  stdout: "",
                  stderr: `Config export failed (unsupported).\nspec.sandboxes[].agent.mcp.servers (unsupported): Managed MCP server policy declares OpenShell MCP controls that v1 API integrations cannot enforce.${leak}`,
                };
              }
              fs.writeFileSync(outPath, publishedRaw);
              if (!options.omitCopiedSkillFile) {
                const copiedDir = path.join(
                  path.dirname(outPath),
                  "openclaw-tooling-skills",
                  "openclaw-skill-cli-fixture",
                );
                fs.mkdirSync(copiedDir, { recursive: true });
                fs.writeFileSync(
                  path.join(copiedDir, "SKILL.md"),
                  "---\nname: openclaw-skill-cli-fixture\n---\n",
                );
              }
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
          setSandboxPolicy: async (req: { document: string }) => {
            policyWriteDocuments.push(req.document);
            if (policyWriteDocuments.length === 1 && options.policyWriteRejects) {
              throw new Error("gateway policy write timed out after remote apply");
            }
            if (policyWriteDocuments.length === 2 && options.policyRestoreFails) {
              return {
                status: 1,
                outcome: { kind: "rejected" as const, message: "policy restore rejected" },
              };
            }
            return {
              status: 0,
              outcome: { kind: "applied" as const },
            };
          },
        } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["policyWriter"],
        redactionValues: ["nvapi-testHostedInferenceKey999"],
        sandbox: {
          execShell: async (
            _sandboxName: string,
            script: unknown,
            opts?: { artifactName?: string },
          ) => {
            shellCount += 1;
            const text = String(script);
            const artifact = opts?.artifactName ?? "";
            sandboxShellCalls.push(text);
            sandboxShellArtifacts.push(artifact);
            if (shellCount === 1 && options.backupInterruptsAfterCopy) {
              throw new Error("backup transport dropped after remote copy");
            }
            if (shellCount === 2 && options.stageToolingFails) {
              return {
                exitCode: 1,
                signal: null,
                timedOut: false,
                stdout: "",
                stderr: "stage failed after backup",
              };
            }
            if (artifact === "openclaw-tooling-restore-openclaw-json" && options.restoreFails) {
              return {
                exitCode: 1,
                signal: null,
                timedOut: false,
                stdout: "",
                stderr: "restore failed",
              };
            }
            if (text.includes("tools.toolSearch")) {
              return {
                exitCode: 0,
                signal: null,
                timedOut: false,
                stdout: `${options.sandboxToolSearchProbe ?? "absent"}\n`,
                stderr: "",
              };
            }
            return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
          },
        } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["sandbox"],
        sandboxName: "alpha",
        releasePins: MOCK_RELEASE_PINS,
      });
    } catch (caught) {
      error = caught instanceof Error ? caught : new Error(String(caught));
    }

    return {
      result,
      error,
      writtenJson,
      writtenText,
      hostCalls,
      sandboxShellCalls,
      sandboxShellArtifacts,
      policyWriteDocuments,
    };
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
    imageMatches: true,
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
  const exported = await exportSnapshots(
    [source],
    { kind: "stdout" },
    undefined,
    pinnedReleaseLookupFor("nvidia.fabric.langchain.deepagents"),
  );
  if (!exported.outcome.ok) {
    throw new Error("expected Deep Agents live fixture export to succeed");
  }
  return exported.writeStdout.mock.calls[0]![0];
}

export async function runMockedDeepAgentsToolingLiveFixture(options: {
  readonly conflictPublishes?: boolean;
  readonly restoreFails?: boolean;
  readonly refusedDiagnosticLeaksTransport?: boolean;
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
            const leak = options.refusedDiagnosticLeaksTransport
              ? "\nopenshell:resolve:env:BOOKINGS_API_KEY"
              : "";
            return {
              exitCode: 2,
              signal: null,
              timedOut: false,
              stdout: "",
              stderr: `Config export failed (drifted).\nspec.sandboxes[].agent.mcp.servers (drifted): Agent MCP configuration sources define duplicate server names.${leak}`,
            };
          }
          fs.writeFileSync(outPath, publishedRaw);
          return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
        },
      } as unknown as Parameters<typeof verifyDeepAgentsToolingConfigExportLive>[0]["host"],
      redactionValues: ["nvapi-testHostedInferenceKey999"],
      releasePins: MOCK_RELEASE_PINS,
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

export async function runLiveShellStagingRoundtrip() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-live-stage-shell-"));
  const sandboxRoot = path.join(root, "sandbox");
  const backupRoot = path.join(root, "backup");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(sandboxRoot, { recursive: true });
  fs.mkdirSync(backupRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const hasUv = spawnSync("uv", ["--version"], { stdio: "ignore" }).status === 0;
  const hasSystemPyYaml =
    spawnSync("python3", ["-I", "-c", "import yaml"], { stdio: "ignore" }).status === 0;
  if (hasUv && !hasSystemPyYaml) {
    const shim = path.join(binDir, "python3");
    fs.writeFileSync(shim, `#!/bin/sh\nexec uv run --with pyyaml python3 "$@"\n`, { mode: 0o755 });
  }
  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
  };

  try {
    // 1. Deep Agents real bash + python staging, conflict refusal, clean export, and restore.
    const dcodeBackupDir = path.join(backupRoot, "dcode");
    execFileSync("bash", ["-c", buildBackupAndStageConflictScript(sandboxRoot, dcodeBackupDir)], {
      env,
      encoding: "utf8",
    });
    const dcodeInspectCmd = buildAgentToolingInspectCommand(
      "langchain-deepagents-code",
      sandboxRoot,
    );
    const dcodeConflictStdout = execFileSync(
      "bash",
      ["-c", dcodeInspectCmd[2]!, "sh", dcodeInspectCmd[4]!],
      { env, encoding: "utf8" },
    );
    const dcodeConflictTooling = parseAgentToolingInspectOutput(
      "langchain-deepagents-code",
      dcodeConflictStdout,
    );
    const { dcodeSnapshot } =
      await import("../../../src/lib/domain/config/export-source-test-fixture.ts");
    const conflictExport = await exportSnapshots([
      { ...dcodeSnapshot(), agentTooling: dcodeConflictTooling },
    ]);
    const conflictDiag = conflictExport.outcome.ok
      ? ""
      : formatConfigExportFailure(conflictExport.outcome.failure);

    execFileSync("bash", ["-c", buildRemoveLegacyConflictScript(sandboxRoot)], {
      env,
      encoding: "utf8",
    });
    const dcodeCleanStdout = execFileSync(
      "bash",
      ["-c", dcodeInspectCmd[2]!, "sh", dcodeInspectCmd[4]!],
      { env, encoding: "utf8" },
    );
    const dcodeCleanTooling = parseAgentToolingInspectOutput(
      "langchain-deepagents-code",
      dcodeCleanStdout,
    );
    const dcodeCleanExport = await exportSnapshots([
      { ...dcodeSnapshot(), agentTooling: dcodeCleanTooling },
    ]);
    const dcodeYaml = dcodeCleanExport.outcome.ok
      ? dcodeCleanExport.writeStdout.mock.calls[0]![0]
      : "";

    execFileSync("bash", ["-c", buildRestoreDeepAgentsToolingScript(sandboxRoot, dcodeBackupDir)], {
      env,
      encoding: "utf8",
    });

    // 2. Hermes real bash + python staging, policy cutover, omission/refusal, and restore.
    const hermesConfigPath = path.join(sandboxRoot, ".hermes", "config.yaml");
    fs.mkdirSync(path.dirname(hermesConfigPath), { recursive: true });
    const originalHermesConfig = [
      "tools:",
      "  tool_search:",
      "    enabled: 'on'",
      "mcp_servers:",
      `  ${HERMES_TOOLING_MCP_SERVER}:`,
      `    url: ${HERMES_TOOLING_MCP_URL}`,
      "    enabled: true",
      "    headers:",
      `      Authorization: Bearer openshell:resolve:env:v3_${HERMES_TOOLING_MCP_ENV}`,
      "",
    ].join("\n");
    fs.writeFileSync(hermesConfigPath, originalHermesConfig);

    let hermesChecked = false;
    let hermesPlaceholderVerified = false;
    let hermesRestrictedRefused = false;
    let hermesReportMatches = false;
    let hermesIntegrationMatches = false;
    let hermesOmittedWithoutPolicy = false;
    let hermesSecretRedacted = false;
    let hermesConfigRestored = false;
    let hermesSkillRemoved = false;
    if (hasUv || hasSystemPyYaml) {
      hermesChecked = true;
      execFileSync("bash", ["-c", buildVerifyHermesManagedPlaceholderScript(sandboxRoot)], {
        env,
        encoding: "utf8",
      });
      hermesPlaceholderVerified = true;
      execFileSync("bash", ["-c", buildStageHermesToolingScript(sandboxRoot, backupRoot)], {
        env,
        encoding: "utf8",
      });
      const hermesInspectCmd = buildAgentToolingInspectCommand("hermes", sandboxRoot);
      const hermesStdout = execFileSync(
        "bash",
        ["-c", hermesInspectCmd[2]!, "sh", hermesInspectCmd[4]!],
        { env, encoding: "utf8" },
      );
      const hermesTooling = parseAgentToolingInspectOutput("hermes", hermesStdout);
      const baseHermes = hermesSnapshot();
      const providerName = `alpha-mcp-${HERMES_TOOLING_MCP_SERVER}`;
      const restrictedBridgePolicy = mcpBridgePolicyDocument({
        sandboxName: "alpha",
        server: HERMES_TOOLING_MCP_SERVER,
        url: HERMES_TOOLING_MCP_URL,
        restRepresentable: false,
      });
      const stagedHermesPolicy = renderHermesToolingExportPolicy(
        restrictedBridgePolicy,
        "alpha",
        HERMES_TOOLING_MCP_URL,
      );
      const hermesSandbox = {
        ...baseHermes.sandbox,
        providerNames: [...baseHermes.sandbox.providerNames, providerName],
      };
      const hermesMcpProviders = [
        {
          gatewayName: "nemoclaw",
          workspace: "default",
          name: providerName,
          id: "mcp-provider-live-hermes",
          resourceVersion: "1",
          type: "nemoclaw-mcp-v1",
          credentialKeys: [HERMES_TOOLING_MCP_ENV],
          configKeys: [],
        },
      ];
      const restrictedExport = await exportSnapshots(
        [
          {
            ...baseHermes,
            sandbox: hermesSandbox,
            mcpProviders: hermesMcpProviders,
            policy: { ...baseHermes.policy, document: restrictedBridgePolicy },
            agentTooling: hermesTooling,
          },
        ],
        { kind: "stdout" },
        undefined,
        undefined,
        { skillsDir: path.join(root, "exported-skills-restricted") },
      );
      const restrictedDiag = restrictedExport.outcome.ok
        ? ""
        : formatConfigExportFailure(restrictedExport.outcome.failure);
      hermesRestrictedRefused =
        !restrictedExport.outcome.ok &&
        restrictedDiag.includes("unsupported") &&
        restrictedDiag.includes("spec.sandboxes[].agent.mcp.servers");

      const hermesExport = await exportSnapshots(
        [
          {
            ...baseHermes,
            sandbox: hermesSandbox,
            mcpProviders: hermesMcpProviders,
            policy: { ...baseHermes.policy, document: stagedHermesPolicy },
            agentTooling: hermesTooling,
          },
        ],
        { kind: "stdout" },
        undefined,
        undefined,
        { skillsDir: path.join(root, "exported-skills") },
      );
      const hermesYaml = hermesExport.outcome.ok ? hermesExport.writeStdout.mock.calls[0]![0] : "";
      const hermesReportSubstrings = HERMES_LIVE_PUBLISHED_TOOLING.reportSubstrings ?? [];
      hermesReportMatches =
        hermesReportSubstrings.length > 0 &&
        hermesReportSubstrings.every((sub) => hermesYaml.includes(sub));
      hermesIntegrationMatches =
        hermesYaml.includes(`mcp-${HERMES_TOOLING_MCP_SERVER}:`) &&
        hermesYaml.includes(`env: ${HERMES_TOOLING_MCP_ENV}`) &&
        hermesYaml.includes(`sandboxEnv: ${HERMES_TOOLING_MCP_ENV}`) &&
        hermesYaml.includes(`Bearer \${${HERMES_TOOLING_MCP_ENV}}`) &&
        hermesYaml.includes(`${HERMES_TOOLING_REMOTE_MCP_POLICY_KEY}:`);
      hermesSecretRedacted =
        hermesExport.outcome.ok &&
        !hermesYaml.includes(HERMES_TOOLING_SKILL_SECRET_CANARY) &&
        !hermesYaml.includes(HERMES_TOOLING_MCP_SECRET) &&
        !hermesYaml.includes("openshell:resolve:env:") &&
        hermesYaml.includes(HERMES_TOOLING_MCP_SERVER) &&
        hermesYaml.includes(HERMES_TOOLING_REMOTE_MCP_SERVER) &&
        hermesYaml.includes("/sandbox/skills");

      // Removing the staged policy rule must omit the uncredentialed remote MCP server.
      const policyWithoutRemoteRule = YAML.parse(stagedHermesPolicy) as {
        network_policies: Record<string, unknown>;
      };
      delete policyWithoutRemoteRule.network_policies[HERMES_TOOLING_REMOTE_MCP_POLICY_KEY];
      const omittedExport = await exportSnapshots(
        [
          {
            ...baseHermes,
            sandbox: hermesSandbox,
            mcpProviders: hermesMcpProviders,
            policy: { ...baseHermes.policy, document: YAML.stringify(policyWithoutRemoteRule) },
            agentTooling: hermesTooling,
          },
        ],
        { kind: "stdout" },
        undefined,
        undefined,
        { skillsDir: path.join(root, "exported-skills-omitted") },
      );
      const omittedYaml = omittedExport.outcome.ok
        ? omittedExport.writeStdout.mock.calls[0]![0]
        : "";
      hermesOmittedWithoutPolicy =
        omittedExport.outcome.ok &&
        omittedYaml.includes(`# omitted mcp_servers.${HERMES_TOOLING_REMOTE_MCP_SERVER}`) &&
        !omittedYaml.includes(`${HERMES_TOOLING_REMOTE_MCP_SERVER}:`);

      execFileSync("bash", ["-c", buildRestoreHermesToolingScript(sandboxRoot, backupRoot)], {
        env,
        encoding: "utf8",
      });
      hermesConfigRestored = fs.readFileSync(hermesConfigPath, "utf8") === originalHermesConfig;
      hermesSkillRemoved = !fs.existsSync(
        path.join(sandboxRoot, ".hermes", "skills", HERMES_TOOLING_SKILL_NAME),
      );
    }

    return {
      dcodeConflictOk: conflictExport.outcome.ok,
      dcodeConflictDiagHasDrifted:
        conflictDiag.includes("drifted") &&
        conflictDiag.includes("spec.sandboxes[].agent.mcp.servers"),
      dcodeCleanOk: dcodeCleanExport.outcome.ok,
      dcodeReportMatches: [
        "# nemoclaw-export-report: 1",
        `# review mcpServers.${DEEPAGENTS_TOOLING_MCP_SERVER}`,
        `# omitted mcpServers.${DEEPAGENTS_TOOLING_MCP_SERVER}.env`,
      ].every((sub) => dcodeYaml.includes(sub)),
      dcodeSecretRedacted: !dcodeYaml.includes(DEEPAGENTS_TOOLING_SECRET_CANARY),
      dcodeRestored:
        !fs.existsSync(path.join(sandboxRoot, ".deepagents", ".mcp.json")) &&
        !fs.existsSync(path.join(sandboxRoot, ".deepagents", ".nemoclaw-mcp.json")) &&
        !fs.existsSync(
          path.join(sandboxRoot, ".deepagents", "agent", "skills", DEEPAGENTS_TOOLING_SKILL_NAME),
        ),
      hermesChecked,
      hermesPlaceholderVerified,
      hermesRestrictedRefused,
      hermesReportMatches,
      hermesIntegrationMatches,
      hermesOmittedWithoutPolicy,
      hermesSecretRedacted,
      hermesConfigRestored,
      hermesSkillRemoved,
    };
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}

export function runPreexistingFixtureSkillOwnershipCheck() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-preexisting-skill-"));
  const sandboxRoot = path.join(root, "sandbox");
  const backupRoot = path.join(root, "backup");
  const binDir = path.join(root, "bin");
  const dcodeDir = path.join(
    sandboxRoot,
    ".deepagents",
    "agent",
    "skills",
    DEEPAGENTS_TOOLING_SKILL_NAME,
  );
  const hermesDir = path.join(sandboxRoot, ".hermes", "skills", HERMES_TOOLING_SKILL_NAME);
  const sentinel = "---\nname: preexisting-user-skill\n---\nKeep intact\n";
  fs.mkdirSync(dcodeDir, { recursive: true });
  fs.mkdirSync(hermesDir, { recursive: true });
  fs.mkdirSync(backupRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(dcodeDir, "SKILL.md"), sentinel);
  fs.writeFileSync(path.join(hermesDir, "SKILL.md"), sentinel);

  const hasUv = spawnSync("uv", ["--version"], { stdio: "ignore" }).status === 0;
  const hasSystemPyYaml =
    spawnSync("python3", ["-I", "-c", "import yaml"], { stdio: "ignore" }).status === 0;
  if (hasUv && !hasSystemPyYaml) {
    const shim = path.join(binDir, "python3");
    fs.writeFileSync(shim, `#!/bin/sh\nexec uv run --with pyyaml python3 "$@"\n`, { mode: 0o755 });
  }
  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };

  try {
    const dcodeStage = spawnSync(
      "bash",
      ["-c", buildBackupAndStageConflictScript(sandboxRoot, path.join(backupRoot, "dcode"))],
      { env, encoding: "utf8" },
    );
    const dcodeRestore = spawnSync(
      "bash",
      ["-c", buildRestoreDeepAgentsToolingScript(sandboxRoot, path.join(backupRoot, "dcode"))],
      { env, encoding: "utf8" },
    );
    const hermesStage = spawnSync(
      "bash",
      ["-c", buildStageHermesToolingScript(sandboxRoot, backupRoot)],
      { env, encoding: "utf8" },
    );
    const hermesRestore = spawnSync(
      "bash",
      ["-c", buildRestoreHermesToolingScript(sandboxRoot, backupRoot)],
      { env, encoding: "utf8" },
    );
    return {
      dcodeStageExit: dcodeStage.status,
      dcodeStageMentionsPath: dcodeStage.stderr.includes(dcodeDir),
      dcodeRestoreExit: dcodeRestore.status,
      dcodeSkillUnchanged: fs.readFileSync(path.join(dcodeDir, "SKILL.md"), "utf8") === sentinel,
      hermesStageExit: hermesStage.status,
      hermesStageMentionsPath: hermesStage.stderr.includes(hermesDir),
      hermesRestoreExit: hermesRestore.status,
      hermesSkillUnchanged: fs.readFileSync(path.join(hermesDir, "SKILL.md"), "utf8") === sentinel,
    };
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}

export async function runInterruptedStagingReconciliationCheck() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-interrupted-stage-"));
  const sandboxRoot = path.join(root, "sandbox");
  const backupRoot = path.join(root, "backup");
  const binDir = path.join(root, "bin");
  const dcodeDir = path.join(
    sandboxRoot,
    ".deepagents",
    "agent",
    "skills",
    DEEPAGENTS_TOOLING_SKILL_NAME,
  );
  const hermesDir = path.join(sandboxRoot, ".hermes", "skills", HERMES_TOOLING_SKILL_NAME);
  fs.mkdirSync(sandboxRoot, { recursive: true });
  fs.mkdirSync(backupRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const hasUv = spawnSync("uv", ["--version"], { stdio: "ignore" }).status === 0;
  const hasSystemPyYaml =
    spawnSync("python3", ["-I", "-c", "import yaml"], { stdio: "ignore" }).status === 0;
  if (hasUv && !hasSystemPyYaml) {
    const shim = path.join(binDir, "python3");
    fs.writeFileSync(shim, `#!/bin/sh\nexec uv run --with pyyaml python3 "$@"\n`, { mode: 0o755 });
  }
  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };
  const disposables: Array<() => void> = [];

  try {
    let dcodeCalls = 0;
    let dcodeError = "";
    const dcodeBackup = path.join(backupRoot, "dcode");
    try {
      await verifyDeepAgentsToolingConfigExportLive({
        artifacts: { writeJson: async () => {}, writeText: async () => {} } as never,
        cleanup: {
          trackDisposable: (_label: string, fn: () => void) => {
            disposables.push(fn);
          },
        } as never,
        env: {},
        host: { command: async () => ({ exitCode: 0, stdout: "", stderr: "" }) } as never,
        redactionValues: [],
        sandbox: {
          execShell: async () => {
            dcodeCalls += 1;
            if (dcodeCalls === 1) {
              execFileSync(
                "bash",
                ["-c", buildBackupAndStageConflictScript(sandboxRoot, dcodeBackup)],
                {
                  env,
                  encoding: "utf8",
                },
              );
              throw new Error("dcode stage transport interrupted");
            }
            const res = spawnSync(
              "bash",
              ["-c", buildRestoreDeepAgentsToolingScript(sandboxRoot, dcodeBackup)],
              { env, encoding: "utf8" },
            );
            return {
              exitCode: res.status ?? 1,
              signal: null,
              timedOut: false,
              stdout: res.stdout,
              stderr: res.stderr,
            };
          },
        } as never,
        sandboxName: "alpha",
      });
    } catch (error) {
      dcodeError = error instanceof Error ? error.message : String(error);
    }

    let hermesCalls = 0;
    let hermesError = "";
    const basePolicyDoc = YAML.stringify({ version: 1, network_policies: {} });
    const bridgePolicyDoc = mcpBridgePolicyDocument({
      sandboxName: "alpha",
      server: HERMES_TOOLING_MCP_SERVER,
      url: HERMES_TOOLING_MCP_URL,
      restRepresentable: false,
    });
    let hermesPolicyReads = 0;
    try {
      await assertHermesToolingAndConfigExport({
        artifacts: { writeJson: async () => {}, writeText: async () => {} } as never,
        cleanup: {
          trackDisposable: (_label: string, fn: () => void) => {
            disposables.push(fn);
          },
        } as never,
        enabled: true,
        env: {},
        host: {
          command: async (_cmd: string, args: string[]) => {
            if (args[1] === "config" && args[2] === "export") {
              return {
                exitCode: 2,
                stdout: "",
                stderr:
                  "Config export failed (unsupported).\nspec.sandboxes[].agent.mcp.servers (unsupported): protocol: mcp restrictions cannot be exported.",
              };
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        } as never,
        policyReader: {
          readSandboxPolicy: async () => {
            hermesPolicyReads += 1;
            return {
              ok: true,
              value: { document: hermesPolicyReads === 1 ? basePolicyDoc : bridgePolicyDoc },
            };
          },
        } as never,
        policyWriter: {
          setSandboxPolicy: async () => ({ outcome: { kind: "applied" } }),
        } as never,
        redactionValues: [],
        sandbox: {
          execShell: async () => {
            hermesCalls += 1;
            if (hermesCalls === 1) {
              return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
            }
            if (hermesCalls === 2) {
              execFileSync("bash", ["-c", buildStageHermesToolingScript(sandboxRoot, backupRoot)], {
                env,
                encoding: "utf8",
              });
              throw new Error("hermes stage transport interrupted");
            }
            const res = spawnSync(
              "bash",
              ["-c", buildRestoreHermesToolingScript(sandboxRoot, backupRoot)],
              { env, encoding: "utf8" },
            );
            return {
              exitCode: res.status ?? 1,
              signal: null,
              timedOut: false,
              stdout: res.stdout,
              stderr: res.stderr,
            };
          },
        } as never,
        sandboxName: "alpha",
        verifyExport: async () => true,
      });
    } catch (error) {
      hermesError = error instanceof Error ? error.message : String(error);
    }

    return {
      dcodeCalls,
      dcodeError,
      dcodeDirAbsent: !fs.existsSync(dcodeDir),
      hermesCalls,
      hermesError,
      hermesDirAbsent: !fs.existsSync(hermesDir),
    };
  } finally {
    for (const dispose of disposables) dispose();
    fs.rmSync(root, { force: true, recursive: true });
  }
}

export interface MockedHermesToolingLiveOptions {
  readonly refusalSucceeds?: boolean;
  readonly restoreConfigFails?: boolean;
  readonly verifyRejects?: string;
}

export async function runMockedHermesToolingLiveFixture(
  options: MockedHermesToolingLiveOptions = {},
) {
  const basePolicyDoc = YAML.stringify({ version: 1, network_policies: {} });
  const bridgePolicyDoc = mcpBridgePolicyDocument({
    sandboxName: "alpha",
    server: HERMES_TOOLING_MCP_SERVER,
    url: HERMES_TOOLING_MCP_URL,
    restRepresentable: false,
  });
  let policyReads = 0;
  const policyWrites: string[] = [];
  const hostCalls: string[][] = [];
  const sandboxShellCalls: string[] = [];
  const disposables: Array<() => void> = [];
  let verifyInput:
    | Parameters<Parameters<typeof assertHermesToolingAndConfigExport>[0]["verifyExport"]>[0]
    | null = null;

  let checked: boolean | null = null;
  let errorMessage: string | null = null;
  try {
    checked = await assertHermesToolingAndConfigExport({
      artifacts: { writeJson: async () => {}, writeText: async () => {} } as never,
      cleanup: {
        trackDisposable: (_label: string, fn: () => void) => {
          disposables.push(fn);
        },
      } as never,
      enabled: true,
      env: {},
      host: {
        command: async (_cmd: string, args: string[]) => {
          hostCalls.push(args);
          if (args[1] === "config" && args[2] === "export") {
            if (options.refusalSucceeds) {
              const outIdx = args.indexOf("--output");
              if (outIdx >= 0 && args[outIdx + 1])
                fs.writeFileSync(args[outIdx + 1]!, "leaked: true\n");
              return { exitCode: 0, stdout: "", stderr: "" };
            }
            return {
              exitCode: 2,
              stdout: "",
              stderr:
                "Config export failed (unsupported).\nspec.sandboxes[].agent.mcp.servers (unsupported): protocol: mcp restrictions cannot be exported.",
            };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      } as never,
      policyReader: {
        readSandboxPolicy: async () => {
          policyReads += 1;
          return {
            ok: true,
            value: { document: policyReads === 1 ? basePolicyDoc : bridgePolicyDoc },
          };
        },
      } as never,
      policyWriter: {
        setSandboxPolicy: async (req: { document: string }) => {
          policyWrites.push(req.document);
          return { outcome: { kind: "applied" } };
        },
      } as never,
      redactionValues: ["existing-secret"],
      sandbox: {
        execShell: async (_name: string, _script: unknown, opts: { artifactName?: string }) => {
          const artifact = opts.artifactName ?? "";
          sandboxShellCalls.push(artifact);
          if (options.restoreConfigFails && artifact === "phase-6-restore-hermes-tooling-export") {
            return { exitCode: 1, stdout: "", stderr: "cp: disk full" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      } as never,
      sandboxName: "alpha",
      verifyExport: async (input) => {
        verifyInput = input;
        if (options.verifyRejects) throw new Error(options.verifyRejects);
        return true;
      },
    });
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
  } finally {
    for (const dispose of disposables) dispose();
  }

  return {
    checked,
    errorMessage,
    hostCalls,
    policyWrites,
    basePolicyDoc,
    bridgePolicyDoc,
    sandboxShellCalls,
    verifyInput,
  };
}

export function buildHermesMcpExpectationFixture(
  baseDoc: {
    spec: { integrations?: unknown; sandboxes: { hermes: { agent: Record<string, unknown> } } };
  },
  overrides: { integrationEndpoint?: string; authHeader?: string } = {},
) {
  const integrationName = `mcp-${HERMES_TOOLING_MCP_SERVER}`;
  const expectedServerSpec = {
    transport: "streamable-http",
    url: HERMES_TOOLING_MCP_URL,
    exposure: "harness_native",
    custom_headers: { Authorization: `Bearer \${${HERMES_TOOLING_MCP_ENV}}` },
  };
  baseDoc.spec.integrations = {
    [integrationName]: {
      kind: "api",
      endpoints: [overrides.integrationEndpoint ?? HERMES_TOOLING_MCP_URL],
      credential: { env: HERMES_TOOLING_MCP_ENV },
      sandboxEnv: HERMES_TOOLING_MCP_ENV,
    },
  };
  baseDoc.spec.sandboxes.hermes.agent.integrationRefs = [integrationName];
  baseDoc.spec.sandboxes.hermes.agent.mcp = {
    servers: {
      [HERMES_TOOLING_MCP_SERVER]: {
        ...expectedServerSpec,
        custom_headers: {
          Authorization: overrides.authHeader ?? `Bearer \${${HERMES_TOOLING_MCP_ENV}}`,
        },
      },
    },
  };
  return {
    document: baseDoc,
    publishedTooling: {
      mcpServers: [HERMES_TOOLING_MCP_SERVER],
      mcpServerSpecs: { [HERMES_TOOLING_MCP_SERVER]: expectedServerSpec },
      mcpIntegrations: {
        [integrationName]: {
          endpoints: [HERMES_TOOLING_MCP_URL],
          credentialReference: HERMES_TOOLING_MCP_ENV,
          sandboxEnv: HERMES_TOOLING_MCP_ENV,
        },
      },
    },
  };
}

export function runOpenClawInterruptedBackupRecoveryCheck() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-backup-recovery-"));
  const cfgPath = path.join(root, "openclaw.json");
  const backupDir = path.join(root, "tmp");
  fs.mkdirSync(backupDir, { recursive: true });
  const original = JSON.stringify({ tools: { codeMode: false }, mcp: { servers: {} } }, null, 2);
  const staged = JSON.stringify(
    {
      tools: { codeMode: true },
      mcp: { servers: { "remote-docs": { url: OPENCLAW_TOOLING_REMOTE_URL } } },
    },
    null,
    2,
  );
  fs.writeFileSync(cfgPath, original, "utf8");

  try {
    const markerPath = buildOpenClawRecoveryMarkerPath(backupDir);
    const lockPath = buildOpenClawStagingLockPath(backupDir);
    const run1Backup = buildOpenClawConfigBackupPath(backupDir, "run-1");
    const run2Backup = buildOpenClawConfigBackupPath(backupDir, "run-2");
    const concurrentBackup = buildOpenClawConfigBackupPath(backupDir, "concurrent-2");

    // Run 1 acquires the sandbox lock, creates its unique backup and recovery marker,
    // and stages openclaw.json.
    execFileSync(
      "bash",
      [
        "-c",
        buildBackupOpenClawConfigScript(cfgPath, run1Backup, backupDir, {
          runId: "run-1",
          sandboxName: "alpha",
        }),
      ],
      { encoding: "utf8" },
    );
    const run1MarkerRecorded = fs.readFileSync(markerPath, "utf8").trim() === run1Backup;
    fs.writeFileSync(cfgPath, staged, "utf8");

    // A concurrent overlapping staging attempt without abandoned-owner recovery must fail
    // naming the sandbox without restoring or deleting Run 1's backup, marker, or lock.
    const overlapping = spawnSync(
      "bash",
      [
        "-c",
        buildBackupOpenClawConfigScript(cfgPath, concurrentBackup, backupDir, {
          runId: "concurrent-2",
          sandboxName: "alpha",
        }),
      ],
      { encoding: "utf8" },
    );
    // A stale local host lock from a different owner must also fail to reclaim Run 1's lock.
    const mismatchedStaleOwner = spawnSync(
      "bash",
      [
        "-c",
        buildBackupOpenClawConfigScript(cfgPath, concurrentBackup, backupDir, {
          expectedAbandonedOwnerRunId: "different-local-stale-run",
          runId: "concurrent-3",
          sandboxName: "alpha",
        }),
      ],
      { encoding: "utf8" },
    );
    const overlappingRestore = spawnSync(
      "bash",
      [
        "-c",
        buildRestoreOpenClawConfigScript(cfgPath, concurrentBackup, backupDir, {
          runId: "concurrent-2",
        }),
      ],
      { encoding: "utf8" },
    );
    const overlapPreservedRun1 =
      overlapping.status === 3 &&
      overlapping.stderr.includes("alpha") &&
      mismatchedStaleOwner.status === 3 &&
      mismatchedStaleOwner.stderr.includes("alpha") &&
      overlappingRestore.status === 0 &&
      fs.existsSync(run1Backup) &&
      fs.existsSync(lockPath) &&
      fs.readFileSync(markerPath, "utf8").trim() === run1Backup &&
      fs.readFileSync(cfgPath, "utf8") === staged;

    // Only when the matching abandoned owner run ID is proved dead does Run 2 recover the
    // incomplete owned backup on startup, restore original openclaw.json before backing up,
    // and then restore cleanly and release both marker and lock.
    execFileSync(
      "bash",
      [
        "-c",
        buildBackupOpenClawConfigScript(cfgPath, run2Backup, backupDir, {
          expectedAbandonedOwnerRunId: "run-1",
          runId: "run-2",
          sandboxName: "alpha",
        }),
      ],
      { encoding: "utf8" },
    );
    const run2BackedUpOriginal = fs.readFileSync(run2Backup, "utf8") === original;
    const run2MarkerUpdated = fs.readFileSync(markerPath, "utf8").trim() === run2Backup;
    const run1BackupConsumed = !fs.existsSync(run1Backup);

    fs.writeFileSync(cfgPath, staged, "utf8");
    execFileSync(
      "bash",
      ["-c", buildRestoreOpenClawConfigScript(cfgPath, run2Backup, backupDir, { runId: "run-2" })],
      { encoding: "utf8" },
    );

    return {
      uniquePaths: run1Backup !== run2Backup,
      run1MarkerRecorded,
      overlapPreservedRun1,
      run1BackupConsumed,
      run2BackedUpOriginal,
      run2MarkerUpdated,
      restoredOriginal: fs.readFileSync(cfgPath, "utf8") === original,
      markerRemovedAfterRestore: !fs.existsSync(markerPath),
      lockRemovedAfterRestore: !fs.existsSync(lockPath),
      run2BackupRemovedAfterRestore: !fs.existsSync(run2Backup),
    };
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}

export async function runConcurrentOpenClawStagingOwnershipCheck() {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "nemoclaw-oc-lock-home-"));
  const lockDir = path.join(home, "locks");
  const disposables: Array<() => void> = [];
  let releaseFirst!: () => void;
  const firstPaused = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let notifyFirstEntered!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    notifyFirstEntered = resolve;
  });
  const secondShellCalls: string[] = [];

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
            endpointUrl: "https://inference.example/v1",
            gatewayName: "nemoclaw",
            gatewayPort: 8080,
            workload: { kind: "managed-image", reference: V1_IMAGE_REF_PLACEHOLDER },
          },
        },
      }),
    );

    const firstPromise = verifyOpenClawToolingConfigExportLive({
      artifacts: { writeJson: async () => {}, writeText: async () => {} } as never,
      cleanup: {
        trackDisposable: (_label: string, fn: () => void) => {
          disposables.push(fn);
        },
      } as never,
      env: { HOME: home },
      expectedSkillPath: "/sandbox/.openclaw/workspace/skills/openclaw-skill-cli-fixture/SKILL.md",
      host: { command: async () => ({ exitCode: 0, stdout: "", stderr: "" }) } as never,
      lockDir,
      redactionValues: [],
      releasePins: MOCK_RELEASE_PINS,
      sandbox: {
        execShell: async (_name: string, _script: unknown, opts?: { artifactName?: string }) => {
          if (opts?.artifactName === "openclaw-tooling-backup-openclaw-json") {
            notifyFirstEntered();
            await firstPaused;
            return { exitCode: 1, stdout: "", stderr: "controlled pause exit" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      } as never,
      sandboxName: "alpha",
    }).catch((error) => (error instanceof Error ? error.message : String(error)));

    await firstEntered;

    let secondError = "";
    try {
      await verifyOpenClawToolingConfigExportLive({
        artifacts: { writeJson: async () => {}, writeText: async () => {} } as never,
        cleanup: {
          trackDisposable: (_label: string, fn: () => void) => {
            disposables.push(fn);
          },
        } as never,
        env: { HOME: home },
        expectedSkillPath:
          "/sandbox/.openclaw/workspace/skills/openclaw-skill-cli-fixture/SKILL.md",
        host: { command: async () => ({ exitCode: 0, stdout: "", stderr: "" }) } as never,
        lockDir,
        redactionValues: [],
        releasePins: MOCK_RELEASE_PINS,
        sandbox: {
          execShell: async (_name: string, _script: unknown, opts?: { artifactName?: string }) => {
            secondShellCalls.push(opts?.artifactName ?? "");
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        } as never,
        sandboxName: "alpha",
      });
    } catch (error) {
      secondError = error instanceof Error ? error.message : String(error);
    }

    const lockHeldDuringOverlap = fs.existsSync(path.join(lockDir, "alpha.lock"));
    releaseFirst();
    await firstPromise;
    const lockReleasedAfterFirstRestore = !fs.existsSync(path.join(lockDir, "alpha.lock"));

    return {
      secondErrorMentionsSandbox:
        secondError.includes("already owned") && secondError.includes("alpha"),
      secondMadeNoSandboxCalls: secondShellCalls.length === 0,
      lockHeldDuringOverlap,
      lockReleasedAfterFirstRestore,
    };
  } finally {
    for (const dispose of disposables) dispose();
    fs.rmSync(home, { force: true, recursive: true });
  }
}

export async function runMockedRegistryTargetDeepAgentsConfigExport(options: {
  readonly targetId: string;
  readonly classification: "success" | "expected-refusal" | "no-usable-sandbox";
  readonly conflictPublishes?: boolean;
}) {
  const disposables: Array<() => void> = [];
  const writtenJson: Array<{ name: string; payload: unknown }> = [];
  const hostCalls: string[][] = [];
  const sandboxShellCalls: string[] = [];
  const publishedRaw = await renderDeepAgentsLiveFixtureExport();
  let exportCount = 0;

  let returnedClassification: string | null = null;
  let errorMessage: string | null = null;
  try {
    const result = await validateRegistryTargetConfigExport({
      artifacts: {
        writeJson: async (name: string, payload: unknown) => {
          writtenJson.push({ name, payload });
        },
        writeText: async () => {},
      } as never,
      cleanup: {
        trackDisposable: (_label: string, fn: () => void) => {
          disposables.push(fn);
        },
      } as never,
      configExportValidation: {
        from: async () => ({ classification: options.classification }),
      },
      env: {},
      host: {
        command: async (_bin: string, args: string[]) => {
          hostCalls.push(args);
          exportCount += 1;
          const outPath = args[args.indexOf("--output") + 1]!;
          if (exportCount === 1 && !options.conflictPublishes) {
            return {
              exitCode: 2,
              signal: null,
              timedOut: false,
              stdout: "",
              stderr:
                "Config export failed (drifted).\nspec.sandboxes[].agent.mcp.servers (drifted): duplicate server names.",
            };
          }
          fs.writeFileSync(outPath, publishedRaw);
          return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
        },
      } as never,
      instance: { sandboxName: "alpha" },
      sandbox: {
        execShell: async (_name: string, _script: unknown, opts?: { artifactName?: string }) => {
          sandboxShellCalls.push(opts?.artifactName ?? "");
          return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
        },
      } as never,
      secrets: { redactionValues: () => ["nvapi-testHostedInferenceKey999"] },
      target: { id: options.targetId },
      verifyDeepAgentsTooling: async (verifierInput) =>
        verifyDeepAgentsToolingConfigExportIfSelected({
          ...verifierInput,
          releasePins: MOCK_RELEASE_PINS,
        }),
    });
    returnedClassification = result.classification;
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
  } finally {
    for (const dispose of disposables) dispose();
  }

  return {
    returnedClassification,
    errorMessage,
    hostCalls,
    sandboxShellCalls,
    writtenJson,
  };
}

export async function runOpenClawDefaultHostPolicyEnvForwardingCheck() {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "nemoclaw-oc-policy-env-"));
  const customBin = path.join(home, ".local", "bin");
  const customEnv = { HOME: home, PATH: `${customBin}:/usr/bin:/bin` };
  const disposables: Array<() => void> = [];
  const openshellCalls: Array<{ bin: string; args: string[]; envPath?: string; envHome?: string }> =
    [];
  const bridgePolicyDoc = mcpBridgePolicyDocument({
    sandboxName: "alpha",
    server: OPENCLAW_TOOLING_MCP_SERVER,
    url: OPENCLAW_TOOLING_MCP_URL,
    restRepresentable: false,
  });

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
            endpointUrl: "https://inference.example/v1",
            gatewayName: "nemoclaw",
            gatewayPort: 8080,
            workload: { kind: "managed-image", reference: V1_IMAGE_REF_PLACEHOLDER },
          },
        },
      }),
    );

    const publishedRaw = await renderOpenClawLiveFixtureExport();
    let exportCalls = 0;
    const outcome = await verifyOpenClawToolingConfigExportLive({
      artifacts: { writeJson: async () => {}, writeText: async () => {} } as never,
      cleanup: {
        trackDisposable: (_label: string, fn: () => void) => {
          disposables.push(fn);
        },
      } as never,
      env: customEnv,
      expectedSkillPath: "/sandbox/.openclaw/workspace/skills/openclaw-skill-cli-fixture/SKILL.md",
      host: {
        command: async (bin: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
          if (bin === "openshell") {
            openshellCalls.push({
              bin,
              args,
              envPath: opts?.env?.PATH,
              envHome: opts?.env?.HOME,
            });
            if (args.includes("get")) {
              return { exitCode: 0, stdout: `---\n${bridgePolicyDoc}`, stderr: "" };
            }
            return { exitCode: 0, stdout: "Policy applied", stderr: "" };
          }
          if (args[1] === "config" && args[2] === "export") {
            exportCalls += 1;
            const outPath = args[args.indexOf("--output") + 1]!;
            if (exportCalls === 1) {
              return {
                exitCode: 2,
                stdout: "",
                stderr:
                  "Config export failed (unsupported).\nspec.sandboxes[].agent.mcp.servers (unsupported): protocol: mcp restrictions cannot be exported.",
              };
            }
            fs.writeFileSync(outPath, publishedRaw);
            const skillsDir = path.join(path.dirname(outPath), "openclaw-tooling-skills");
            const copied = path.join(skillsDir, "openclaw-skill-cli-fixture", "SKILL.md");
            fs.mkdirSync(path.dirname(copied), { recursive: true });
            fs.writeFileSync(copied, "---\nname: openclaw-skill-cli-fixture\n---\n");
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      } as never,
      redactionValues: ["nvapi-testHostedInferenceKey999"],
      releasePins: MOCK_RELEASE_PINS,
      sandbox: {
        execShell: async () => ({ exitCode: 0, stdout: "absent\n", stderr: "" }),
      } as never,
      sandboxName: "alpha",
    });

    return {
      passed: outcome.passed,
      openshellCallCount: openshellCalls.length,
      allForwardedCustomEnv:
        openshellCalls.length === 3 &&
        openshellCalls.every((call) => call.envHome === home && call.envPath === customEnv.PATH),
    };
  } finally {
    for (const dispose of disposables) dispose();
    fs.rmSync(home, { force: true, recursive: true });
  }
}
