// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  MCP_BRIDGE_ALLOWED_METHODS,
  buildMcpBridgePolicyKey,
} from "../../../src/lib/actions/sandbox/mcp-bridge-policy-render.ts";
import { EXPORTED_SKILLS_MOUNT_TARGET } from "../../../src/lib/domain/config/export-document.ts";
import { V1_MIGRATION_WORKSPACE_FILES_URL } from "../../../src/lib/domain/config/export-omissions.ts";
import { load } from "../../../src/lib/state/registry/persistence.ts";
import type { ArtifactSink } from "./artifacts.ts";
import type { CleanupRegistry } from "./cleanup.ts";
import { resultText } from "./clients/command.ts";
import type { HostCliClient } from "./clients/host.ts";
import { type SandboxClient, trustedSandboxShellScript } from "./clients/sandbox.ts";
import { expectedExportImageRef, type ReleasePinSource } from "./config-export-image-evidence.ts";
import { CLI_ENTRYPOINT, REPO_ROOT } from "./paths.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "../live/config-export/config-export-validation.ts";
import { redactString } from "./redaction.ts";

export const OPENCLAW_TOOLING_MCP_SERVER = "bookings";
export const OPENCLAW_TOOLING_MCP_URL = "https://api.githubcopilot.com/mcp";
export const OPENCLAW_TOOLING_MCP_ENV = "BOOKINGS_API_KEY";
export const OPENCLAW_TOOLING_MCP_SECRET = "test-fake-bookings-mcp-bridge-secret-canary";

const COMMAND_TIMEOUT_MS = 120_000;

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
  /** Replaces the GitHub release lookup, for unit tests. */
  readonly releasePins?: ReleasePinSource;
}

export interface OpenClawToolingConfigExportPublishedEvidence {
  readonly outcome: "published";
  readonly agentMatches: boolean;
  readonly cleanupDiagnostics?: readonly string[];
  readonly cleanupSucceeded: boolean;
  readonly imageMatches: boolean;
  readonly credentialValuesOmitted: boolean;
  readonly harnessToolSettingsMatch: boolean;
  readonly managedMcpIntegrationMatches: boolean;
  readonly mcpBridgePolicyOmitted: boolean;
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
    evidence.imageMatches &&
    evidence.credentialValuesOmitted &&
    evidence.harnessToolSettingsMatch &&
    evidence.managedMcpIntegrationMatches &&
    evidence.mcpBridgePolicyOmitted &&
    evidence.mcpServersMatch &&
    evidence.reportLinesMatch &&
    evidence.skillsMatch
  );
}

function sanitizeDiagnostic(raw: string, secrets: readonly string[]): string {
  const redacted = redactString(raw, secrets).slice(0, 1_000);
  const safe = inspectConfigExportArtifactSafety(redacted, secrets, redacted);
  return safe.knownSecretsAbsent && safe.internalTransportsAbsent
    ? redacted
    : "[REDACTED] OpenClaw tooling export live diagnostic contained sensitive material.";
}

const READ_OPENCLAW_TOOL_SEARCH_SCRIPT = [
  "node -e '",
  'const fs = require("node:fs");',
  "try {",
  '  const cfg = JSON.parse(fs.readFileSync("/sandbox/.openclaw/openclaw.json", "utf8"));',
  "  const ts = cfg && cfg.tools ? cfg.tools.toolSearch : undefined;",
  '  if (typeof ts === "boolean") console.log(String(ts));',
  '  else if (ts && typeof ts === "object" && !Array.isArray(ts)) console.log("true");',
  '  else console.log("absent");',
  '} catch { console.log("absent"); }',
  "'",
].join(" ");

async function readExpectedOpenClawToolSearch(
  input: OpenClawToolingConfigExportLiveInput,
  fallbackDisclosure: string | undefined,
): Promise<boolean> {
  const probe = await input.sandbox.execShell(
    input.sandboxName,
    trustedSandboxShellScript(READ_OPENCLAW_TOOL_SEARCH_SCRIPT),
    {
      artifactName: "openclaw-tooling-read-tool-search",
      env: input.env,
      timeoutMs: 30_000,
    },
  );
  const token = probe.exitCode === 0 ? probe.stdout.trim() : "";
  if (token === "true") return true;
  if (token === "false") return false;
  return (fallbackDisclosure ?? "progressive") === "progressive";
}

export async function verifyOpenClawToolingConfigExportLive(
  input: OpenClawToolingConfigExportLiveInput,
): Promise<OpenClawToolingConfigExportLiveResult> {
  const mcpUrl = input.mcpServerUrl ?? OPENCLAW_TOOLING_MCP_URL;
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-skill-export-"));
  input.cleanup.trackDisposable("openclaw skills export temp dir", () => {
    fs.rmSync(exportDir, { force: true, recursive: true });
  });
  const allSecrets = [...input.redactionValues, OPENCLAW_TOOLING_MCP_SECRET];
  const expectedSkillName = path.posix.basename(path.posix.dirname(input.expectedSkillPath));

  const previousHome = process.env.HOME;
  if (input.env.HOME) process.env.HOME = input.env.HOME;
  let entry: ReturnType<typeof load>["sandboxes"][string] | undefined;
  try {
    entry = load().sandboxes[input.sandboxName];
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }

  const outputPath = path.join(exportDir, "openclaw-skills.yaml");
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
    const refusedSafety = inspectConfigExportArtifactSafety(diag, allSecrets, diag);
    const evidence: OpenClawToolingConfigExportHttpRefusalEvidence = {
      outcome: "expected-http-credential-refusal",
      credentialValuesOmitted:
        refusedSafety.knownSecretsAbsent && refusedSafety.internalTransportsAbsent,
      outputFileAbsent: !fs.existsSync(outputPath),
      refusalReported:
        refused.exitCode !== 0 && diag.includes("spec.inferenceProviders[].credential"),
    };
    await input.artifacts.writeJson("openclaw-tooling-config-export-live-evidence.json", evidence);
    return { passed: passesOpenClawToolingConfigExportLiveEvidence(evidence) };
  }

  let mcpAdded = false;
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
        "--no-probe",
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
        `OpenClaw tooling config export failed (exit=${exported.exitCode}): ${sanitizeDiagnostic(resultText(exported), allSecrets)}`,
      );
    }
    raw = fs.readFileSync(outputPath, "utf8");
    const document = parseConfigExport(raw);
    const safety = inspectConfigExportArtifactSafety(raw, allSecrets, document);
    const sandbox = document.spec.sandboxes[input.sandboxName];
    const expectedImageRef = await expectedExportImageRef(
      raw,
      "nvidia.fabric.openclaw",
      input.releasePins,
    );

    const expectedSkillsDir = path.join(exportDir, "openclaw-skills-skills");
    const copiedSkillFile = path.join(expectedSkillsDir, expectedSkillName, "SKILL.md");
    let copiedSkillPresent = false;
    try {
      const stat = fs.lstatSync(copiedSkillFile);
      copiedSkillPresent = !stat.isSymbolicLink() && stat.isFile();
    } catch {
      copiedSkillPresent = false;
    }

    const explicitPolicies = (
      sandbox?.network.policy.explicit as { network_policies?: Record<string, unknown> }
    )?.network_policies;
    const bridgeKey = buildMcpBridgePolicyKey(OPENCLAW_TOOLING_MCP_SERVER);
    const openclawSettings =
      sandbox?.harness.kind === "nvidia.fabric.openclaw" ? sandbox.harness.settings : undefined;
    const expectedToolSearch = await readExpectedOpenClawToolSearch(input, entry?.toolDisclosure);

    partialEvidence = {
      outcome: "published",
      agentMatches: sandbox?.harness.kind === "nvidia.fabric.openclaw",
      imageMatches: sandbox?.image.ref === expectedImageRef,
      credentialValuesOmitted: safety.knownSecretsAbsent && safety.internalTransportsAbsent,
      harnessToolSettingsMatch: openclawSettings?.tools?.toolSearch === expectedToolSearch,
      managedMcpIntegrationMatches:
        isDeepStrictEqual(document.spec.integrations?.[OPENCLAW_TOOLING_MCP_SERVER], {
          kind: "api",
          endpoints: [mcpUrl],
          credential: { env: OPENCLAW_TOOLING_MCP_ENV },
          sandboxEnv: OPENCLAW_TOOLING_MCP_ENV,
          mcp: {
            rules: MCP_BRIDGE_ALLOWED_METHODS.map((method) => ({ allow: { method } })),
          },
        }) && (sandbox?.agent.integrationRefs ?? []).includes(OPENCLAW_TOOLING_MCP_SERVER),
      mcpBridgePolicyOmitted: Object.keys(explicitPolicies ?? {}).every(
        (key) => !key.startsWith("_provider_") && key !== bridgeKey,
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
      }),
      reportLinesMatch: [
        "# nemoclaw-export-report: 1",
        "# review skills.directories",
        EXPORTED_SKILLS_MOUNT_TARGET,
        V1_MIGRATION_WORKSPACE_FILES_URL,
        `# changed network_policies.${bridgeKey}.endpoints[0].allowed_ips`,
        `# changed network_policies.${bridgeKey}.endpoints[0].mcp.max_body_bytes`,
      ].every((line) => raw.includes(line)),
      skillsMatch:
        copiedSkillPresent &&
        isDeepStrictEqual(sandbox?.agent.skills?.directories, [
          { folder: EXPORTED_SKILLS_MOUNT_TARGET },
        ]) &&
        sandbox?.agent.skills?.duplicates === "reject",
    };
  } catch (error) {
    primaryError = error;
  } finally {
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
  if (passed) {
    await input.artifacts.writeText("openclaw-tooling-config-export.yaml", raw);
  }
  return { passed };
}
