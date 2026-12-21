// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { V1ALPHA1_CHECKED_REVISION } from "../../../src/lib/domain/config/v1alpha1-checked-revision.ts";
import { load } from "../../../src/lib/state/registry/persistence.ts";
import {
  createV1ParseConsumer,
  summarizeV1Parse,
  type V1ParseSummary,
} from "../../support/v1-parse-consumer.ts";
import type { ArtifactSink } from "./artifacts.ts";
import type { CleanupRegistry } from "./cleanup.ts";
import { resultText } from "./clients/command.ts";
import type { HostCliClient } from "./clients/host.ts";
import { type SandboxClient, trustedSandboxShellScript } from "./clients/sandbox.ts";
import { expectedExportImageRef } from "./config-export-image-evidence.ts";
import { CLI_ENTRYPOINT, REPO_ROOT } from "./paths.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "./phases/config-export-validation.ts";
import { redactString } from "./redaction.ts";

export const OPENCLAW_TOOLING_MCP_SERVER = "bookings";
export const OPENCLAW_TOOLING_STDIO_SERVER = "local-notes";
export const OPENCLAW_TOOLING_MCP_URL = "https://api.githubcopilot.com/mcp";
export const OPENCLAW_TOOLING_MCP_ENV = "BOOKINGS_API_KEY";
export const OPENCLAW_TOOLING_MCP_SECRET = "test-fake-bookings-mcp-bridge-secret-canary";
export const OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT = "/sandbox/missing-notes.mjs";

const COMMAND_TIMEOUT_MS = 120_000;
const OPENCLAW_CONFIG_PATH = "/sandbox/.openclaw/openclaw.json";
const OPENCLAW_CONFIG_BACKUP_PATH = "/tmp/nemoclaw-e2e-openclaw-before-tooling-export.json";

export interface OpenClawToolingConfigExportLiveInput {
  readonly artifacts: ArtifactSink;
  readonly cleanup: CleanupRegistry;
  readonly env: NodeJS.ProcessEnv;
  readonly expectedSkillPath: string;
  readonly host: HostCliClient;
  readonly mcpServerUrl?: string;
  readonly redactionValues: readonly string[];
  readonly sandbox: SandboxClient;
  readonly sandboxName: string;
  readonly validateWithPinnedV1?: (raw: string) => V1ParseSummary;
}

export interface OpenClawToolingConfigExportPublishedEvidence {
  readonly outcome: "published";
  readonly agentMatches: boolean;
  readonly cleanupDiagnostics?: readonly string[];
  readonly cleanupSucceeded: boolean;
  readonly consumerChecked: boolean;
  readonly consumerPassed: boolean;
  readonly credentialValuesOmitted: boolean;
  readonly driftedMcpPreventedPublication: boolean;
  readonly driftedMcpReported: boolean;
  readonly harnessToolSettingsMatch: boolean;
  readonly mcpBridgePolicyMigrated: boolean;
  readonly mcpIntegrationMatches: boolean;
  readonly mcpProviderRulesOmitted: boolean;
  readonly mcpServersMatch: boolean;
  readonly reportLinesMatch: boolean;
  readonly skillsMatch: boolean;
}

export interface OpenClawToolingConfigExportHttpRefusalEvidence {
  readonly outcome: "expected-http-credential-refusal";
  readonly credentialValuesOmitted: boolean;
  readonly outputFileAbsent: boolean;
  readonly refusalReported: boolean;
}

export type OpenClawToolingConfigExportLiveEvidence =
  | OpenClawToolingConfigExportPublishedEvidence
  | OpenClawToolingConfigExportHttpRefusalEvidence;

export interface OpenClawToolingConfigExportLiveResult {
  readonly passed: boolean;
}

export function passesOpenClawToolingConfigExportLiveEvidence(
  evidence: OpenClawToolingConfigExportLiveEvidence,
): boolean {
  if (evidence.outcome === "expected-http-credential-refusal") {
    return (
      evidence.credentialValuesOmitted && evidence.outputFileAbsent && evidence.refusalReported
    );
  }
  return (
    evidence.agentMatches &&
    evidence.cleanupSucceeded &&
    evidence.consumerChecked &&
    evidence.consumerPassed &&
    evidence.credentialValuesOmitted &&
    evidence.driftedMcpPreventedPublication &&
    evidence.driftedMcpReported &&
    evidence.harnessToolSettingsMatch &&
    evidence.mcpBridgePolicyMigrated &&
    evidence.mcpIntegrationMatches &&
    evidence.mcpProviderRulesOmitted &&
    evidence.mcpServersMatch &&
    evidence.reportLinesMatch &&
    evidence.skillsMatch
  );
}

function parseWithPinnedV1(raw: string): V1ParseSummary {
  const consumer = createV1ParseConsumer();
  try {
    return summarizeV1Parse(consumer.parse(raw));
  } finally {
    consumer.dispose();
  }
}

function sanitizeDiagnostic(raw: string, secrets: readonly string[]): string {
  const redacted = redactString(raw, secrets).slice(0, 1_000);
  const safe = inspectConfigExportArtifactSafety(redacted, secrets, redacted);
  return safe.knownSecretsAbsent && safe.internalTransportsAbsent
    ? redacted
    : "[REDACTED] OpenClaw tooling live diagnostic contained sensitive material.";
}

function expectedConsumerSummary(
  sandboxName: string,
  imageRef: string,
  expectedSkillDir: string,
  mcpUrl: string,
): V1ParseSummary {
  return {
    revision: V1ALPHA1_CHECKED_REVISION,
    sandboxes: {
      [sandboxName]: {
        harnessKind: "nvidia.fabric.openclaw",
        imageRef,
        integrationRefs: [`mcp-${OPENCLAW_TOOLING_MCP_SERVER}`],
        skillDirectories: [{ skill: expectedSkillDir }],
        mcpServers: [OPENCLAW_TOOLING_MCP_SERVER, OPENCLAW_TOOLING_STDIO_SERVER],
      },
    },
    integrations: {
      [`mcp-${OPENCLAW_TOOLING_MCP_SERVER}`]: {
        endpoints: [mcpUrl],
        credentialReference: OPENCLAW_TOOLING_MCP_ENV,
      },
    },
  };
}

function stageStdioMcpAndCodeModeScript(): string {
  return [
    "node -e '",
    `const fs = require("node:fs");`,
    `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(OPENCLAW_CONFIG_PATH)}, "utf8"));`,
    `cfg.mcp = cfg.mcp && typeof cfg.mcp === "object" ? cfg.mcp : {};`,
    `cfg.mcp.servers = cfg.mcp.servers && typeof cfg.mcp.servers === "object" ? cfg.mcp.servers : {};`,
    `cfg.mcp.servers[${JSON.stringify(OPENCLAW_TOOLING_STDIO_SERVER)}] = { command: "node", args: [${JSON.stringify(OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT)}] };`,
    `cfg.tools = cfg.tools && typeof cfg.tools === "object" ? cfg.tools : {};`,
    `cfg.tools.codeMode = true;`,
    `fs.writeFileSync(${JSON.stringify(OPENCLAW_CONFIG_PATH)}, JSON.stringify(cfg, null, 2));`,
    "'",
  ].join("");
}

function stageDriftedMcpUrlScript(): string {
  return [
    "node -e '",
    `const fs = require("node:fs");`,
    `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(OPENCLAW_CONFIG_PATH)}, "utf8"));`,
    `cfg.mcp.servers[${JSON.stringify(OPENCLAW_TOOLING_MCP_SERVER)}].url = "https://drifted.example.com/mcp";`,
    `fs.writeFileSync(${JSON.stringify(OPENCLAW_CONFIG_PATH)}, JSON.stringify(cfg, null, 2));`,
    "'",
  ].join("");
}

export async function verifyOpenClawToolingConfigExportLive(
  input: OpenClawToolingConfigExportLiveInput,
): Promise<OpenClawToolingConfigExportLiveResult> {
  const mcpUrl = (input.mcpServerUrl ?? OPENCLAW_TOOLING_MCP_URL).replace(/\/+$/u, "");
  const allSecrets = [...input.redactionValues, OPENCLAW_TOOLING_MCP_SECRET];
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-tooling-export-"));
  input.cleanup.trackDisposable("remove private OpenClaw tooling export directory", () => {
    fs.rmSync(exportDir, { force: true, recursive: true });
  });

  const previousHome = process.env.HOME;
  let entry: ReturnType<typeof load>["sandboxes"][string] | undefined;
  try {
    if (input.env.HOME) process.env.HOME = input.env.HOME;
    entry = load().sandboxes[input.sandboxName];
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }

  const outputPath = path.join(exportDir, "openclaw-tooling.yaml");
  if (
    entry &&
    typeof entry.credentialEnv === "string" &&
    entry.credentialEnv.length > 0 &&
    entry.endpointUrl?.toLowerCase().startsWith("http:") === true
  ) {
    const refused = await input.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", outputPath],
      {
        artifactName: "openclaw-tooling-config-export-http-refusal",
        cwd: REPO_ROOT,
        env: input.env,
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    const diag = resultText(refused);
    const evidence: OpenClawToolingConfigExportHttpRefusalEvidence = {
      outcome: "expected-http-credential-refusal",
      credentialValuesOmitted: inspectConfigExportArtifactSafety(diag, allSecrets, diag)
        .knownSecretsAbsent,
      outputFileAbsent: !fs.existsSync(outputPath),
      refusalReported:
        refused.exitCode !== 0 && diag.includes("spec.inferenceProviders[].credential"),
    };
    await input.artifacts.writeJson("openclaw-tooling-config-export-live-evidence.json", evidence);
    return { passed: passesOpenClawToolingConfigExportLiveEvidence(evidence) };
  }

  let mcpAdded = false;
  let configBackedUp = false;
  let raw = "";
  let partialEvidence: Omit<
    OpenClawToolingConfigExportPublishedEvidence,
    "cleanupSucceeded" | "cleanupDiagnostics"
  > | null = null;
  let primaryError: unknown = null;
  const cleanupDiagnostics: string[] = [];

  try {
    const addMcp = await input.host.command(
      "node",
      [
        CLI_ENTRYPOINT,
        input.sandboxName,
        "mcp",
        "add",
        OPENCLAW_TOOLING_MCP_SERVER,
        "--url",
        mcpUrl,
        "--env",
        OPENCLAW_TOOLING_MCP_ENV,
      ],
      {
        artifactName: "openclaw-tooling-mcp-add",
        cwd: REPO_ROOT,
        env: { ...input.env, [OPENCLAW_TOOLING_MCP_ENV]: OPENCLAW_TOOLING_MCP_SECRET },
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (addMcp.exitCode !== 0) {
      throw new Error(`mcp add failed: ${sanitizeDiagnostic(resultText(addMcp), allSecrets)}`);
    }
    mcpAdded = true;

    const backupConfig = await input.sandbox.execShell(
      input.sandboxName,
      trustedSandboxShellScript(
        `set -eu; cp ${OPENCLAW_CONFIG_PATH} ${OPENCLAW_CONFIG_BACKUP_PATH}`,
      ),
      {
        artifactName: "openclaw-tooling-backup-openclaw-json",
        env: input.env,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (backupConfig.exitCode !== 0) {
      throw new Error(
        `backing up OpenClaw config failed: ${sanitizeDiagnostic(resultText(backupConfig), allSecrets)}`,
      );
    }
    configBackedUp = true;

    const stageTooling = await input.sandbox.execShell(
      input.sandboxName,
      trustedSandboxShellScript(`set -eu; ${stageStdioMcpAndCodeModeScript()}`),
      {
        artifactName: "openclaw-tooling-stage-stdio-and-codemode",
        env: input.env,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (stageTooling.exitCode !== 0) {
      throw new Error(
        `staging OpenClaw stdio MCP + codeMode failed: ${sanitizeDiagnostic(resultText(stageTooling), allSecrets)}`,
      );
    }

    const exported = await input.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", outputPath],
      {
        artifactName: "openclaw-tooling-config-export",
        cwd: REPO_ROOT,
        env: input.env,
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (exported.exitCode !== 0 || !fs.existsSync(outputPath)) {
      throw new Error(
        `config export failed: ${sanitizeDiagnostic(resultText(exported), allSecrets)}`,
      );
    }
    raw = fs.readFileSync(outputPath, "utf8");
    const document = parseConfigExport(raw);
    const safety = inspectConfigExportArtifactSafety(raw, allSecrets, document);
    const sandbox = document.spec.sandboxes[input.sandboxName];
    const expectedSkillDir = path.posix.dirname(input.expectedSkillPath);

    const validateConsumer = input.validateWithPinnedV1 ?? parseWithPinnedV1;
    const actualSummary = validateConsumer(raw);
    const expectedSummary = expectedConsumerSummary(
      input.sandboxName,
      expectedExportImageRef(raw, "nvidia.fabric.openclaw"),
      expectedSkillDir,
      mcpUrl,
    );
    const consumerPassed = isDeepStrictEqual(actualSummary, expectedSummary);

    const driftStage = await input.sandbox.execShell(
      input.sandboxName,
      trustedSandboxShellScript(`set -eu; ${stageDriftedMcpUrlScript()}`),
      {
        artifactName: "openclaw-tooling-stage-mcp-drift",
        env: input.env,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (driftStage.exitCode !== 0) {
      throw new Error(
        `staging drifted MCP URL failed: ${sanitizeDiagnostic(resultText(driftStage), allSecrets)}`,
      );
    }

    const driftedPath = path.join(exportDir, "openclaw-tooling-drifted.yaml");
    const drifted = await input.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", driftedPath],
      {
        artifactName: "openclaw-tooling-config-export-drifted-refusal",
        cwd: REPO_ROOT,
        env: input.env,
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    const driftedDiag = resultText(drifted);
    const driftedSafety = inspectConfigExportArtifactSafety(driftedDiag, allSecrets, driftedDiag);

    const explicitPolicies = (
      sandbox?.network.policy.explicit as {
        network_policies?: Record<string, { endpoints?: Array<Record<string, unknown>> }>;
      }
    )?.network_policies;
    const requiredReportSubstrings = [
      "# nemoclaw-export-report: 1",
      "# review skills.directories",
      `# review mcp.servers.${OPENCLAW_TOOLING_MCP_SERVER}`,
      `# review mcp.servers.${OPENCLAW_TOOLING_STDIO_SERVER}`,
      "# omitted network_policies._provider_",
      `# changed network_policies.mcp_bridge_${OPENCLAW_TOOLING_MCP_SERVER}`,
    ];

    partialEvidence = {
      outcome: "published",
      agentMatches: sandbox?.harness.kind === "nvidia.fabric.openclaw",
      consumerChecked: true,
      consumerPassed,
      credentialValuesOmitted:
        safety.knownSecretsAbsent &&
        safety.internalTransportsAbsent &&
        driftedSafety.knownSecretsAbsent,
      driftedMcpPreventedPublication: drifted.exitCode !== 0 && !fs.existsSync(driftedPath),
      driftedMcpReported:
        driftedDiag.includes("drifted") &&
        driftedDiag.includes("spec.sandboxes[].agent.mcp.servers"),
      harnessToolSettingsMatch: isDeepStrictEqual(sandbox?.harness.settings, {
        tools: { toolSearch: true, codeMode: true },
      }),
      mcpBridgePolicyMigrated: !(
        `mcp_bridge_${OPENCLAW_TOOLING_MCP_SERVER}` in (explicitPolicies ?? {})
      ),
      mcpIntegrationMatches:
        isDeepStrictEqual(sandbox?.agent.integrationRefs, [`mcp-${OPENCLAW_TOOLING_MCP_SERVER}`]) &&
        isDeepStrictEqual(document.spec.integrations?.[`mcp-${OPENCLAW_TOOLING_MCP_SERVER}`], {
          kind: "api",
          endpoints: [mcpUrl],
          credential: { env: OPENCLAW_TOOLING_MCP_ENV },
          sandboxEnv: OPENCLAW_TOOLING_MCP_ENV,
        }),
      mcpProviderRulesOmitted: Object.keys(explicitPolicies ?? {}).every(
        (key) => !key.startsWith("_provider_"),
      ),
      mcpServersMatch: isDeepStrictEqual(sandbox?.agent.mcp?.servers, {
        [OPENCLAW_TOOLING_MCP_SERVER]: {
          transport: "streamable-http",
          url: mcpUrl,
          exposure: "harness_native",
          custom_headers: {
            Authorization: `Bearer \${${OPENCLAW_TOOLING_MCP_ENV}}`,
          },
        },
        [OPENCLAW_TOOLING_STDIO_SERVER]: {
          transport: "stdio",
          url: "node",
          args: [OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT],
          exposure: "harness_native",
        },
      }),
      reportLinesMatch: requiredReportSubstrings.every((substring) => raw.includes(substring)),
      skillsMatch: isDeepStrictEqual(sandbox?.agent.skills, {
        directories: [{ skill: expectedSkillDir }],
        duplicates: "reject",
      }),
    };
  } catch (error) {
    primaryError = error;
  } finally {
    if (configBackedUp) {
      try {
        const restored = await input.sandbox.execShell(
          input.sandboxName,
          trustedSandboxShellScript(
            `set -eu; mv -f ${OPENCLAW_CONFIG_BACKUP_PATH} ${OPENCLAW_CONFIG_PATH}`,
          ),
          {
            artifactName: "openclaw-tooling-restore-openclaw-json",
            env: input.env,
            timeoutMs: COMMAND_TIMEOUT_MS,
          },
        );
        if (restored.exitCode !== 0) {
          cleanupDiagnostics.push(
            `restore openclaw.json exited ${String(restored.exitCode)}: ${sanitizeDiagnostic(resultText(restored), allSecrets)}`,
          );
        }
      } catch (error) {
        cleanupDiagnostics.push(
          `restore openclaw.json failed: ${sanitizeDiagnostic(error instanceof Error ? error.message : String(error), allSecrets)}`,
        );
      }
    }
    if (mcpAdded) {
      try {
        const removed = await input.host.command(
          "node",
          [CLI_ENTRYPOINT, input.sandboxName, "mcp", "remove", OPENCLAW_TOOLING_MCP_SERVER],
          {
            artifactName: "openclaw-tooling-mcp-remove",
            cwd: REPO_ROOT,
            env: input.env,
            redactionValues: allSecrets,
            timeoutMs: COMMAND_TIMEOUT_MS,
          },
        );
        if (removed.exitCode !== 0) {
          cleanupDiagnostics.push(
            `mcp remove exited ${String(removed.exitCode)}: ${sanitizeDiagnostic(resultText(removed), allSecrets)}`,
          );
        }
      } catch (error) {
        cleanupDiagnostics.push(
          `mcp remove failed: ${sanitizeDiagnostic(error instanceof Error ? error.message : String(error), allSecrets)}`,
        );
      }
    }
  }

  if (primaryError !== null) {
    if (cleanupDiagnostics.length > 0) {
      const primaryMessage =
        primaryError instanceof Error ? primaryError.message : String(primaryError);
      throw new Error(
        `${sanitizeDiagnostic(primaryMessage, allSecrets)}; cleanup also failed: ${cleanupDiagnostics.join("; ")}`,
      );
    }
    throw primaryError;
  }

  const evidence: OpenClawToolingConfigExportPublishedEvidence = {
    ...partialEvidence!,
    cleanupSucceeded: cleanupDiagnostics.length === 0,
    ...(cleanupDiagnostics.length > 0 ? { cleanupDiagnostics } : {}),
  };
  const passed = passesOpenClawToolingConfigExportLiveEvidence(evidence);
  await input.artifacts.writeJson("openclaw-tooling-config-export-live-evidence.json", evidence);
  if (passed) await input.artifacts.writeText("openclaw-tooling-config-export.yaml", raw);
  return { passed };
}
