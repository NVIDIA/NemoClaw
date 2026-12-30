// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { ArtifactSink } from "./artifacts.ts";
import { buildAvailabilityProbeEnv } from "./availability-env.ts";
import type { CleanupRegistry } from "./cleanup.ts";
import { resultText, shellQuote } from "./clients/command.ts";
import type { HostCliClient } from "./clients/host.ts";
import { type SandboxClient, trustedSandboxShellScript } from "./clients/sandbox.ts";
import { expectedExportImageRef, type ReleasePinSource } from "./config-export-image-evidence.ts";
import { CLI_ENTRYPOINT, REPO_ROOT } from "./paths.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
  type ConfigExportClassification,
} from "../live/config-export/config-export-validation.ts";
import { redactString } from "./redaction.ts";

export const DEEPAGENTS_LIVE_EXPORT_TARGET_ID = "ubuntu-repo-cloud-langchain-deepagents-code";
export const DEEPAGENTS_TOOLING_SKILL_NAME = "e2e-dcode-export-skill";
export const DEEPAGENTS_TOOLING_SKILL_DIR = `/sandbox/.deepagents/agent/skills/${DEEPAGENTS_TOOLING_SKILL_NAME}`;
export const DEEPAGENTS_TOOLING_MCP_SERVER = "dcode-local";
export const DEEPAGENTS_TOOLING_PYTHON_BIN = "/opt/venv/bin/python3";
export const DEEPAGENTS_TOOLING_MISSING_SCRIPT = "/sandbox/missing-dcode-mcp.py";
export const DEEPAGENTS_TOOLING_SECRET_CANARY = "test-fake-deepagents-tooling-secret-canary";

const COMMAND_TIMEOUT_MS = 120_000;
const DCODE_BACKUP_DIR = "/tmp/nemoclaw-e2e-deepagents-tooling-backup";

export interface DeepAgentsToolingConfigExportLiveInput {
  readonly artifacts: ArtifactSink;
  readonly cleanup: CleanupRegistry;
  readonly env: NodeJS.ProcessEnv;
  readonly host: HostCliClient;
  readonly redactionValues: readonly string[];
  readonly releasePins?: ReleasePinSource;
  readonly sandbox: SandboxClient;
  readonly sandboxName: string;
}

export interface DeepAgentsToolingConfigExportPublishedEvidence {
  readonly outcome: "published";
  readonly agentMatches: boolean;
  readonly cleanupDiagnostics?: readonly string[];
  readonly cleanupSucceeded: boolean;
  readonly conflictRefusalPreventedPublication: boolean;
  readonly conflictRefusalReported: boolean;
  readonly imageMatches: boolean;
  readonly credentialValuesOmitted: boolean;
  readonly mcpServersMatch: boolean;
  readonly reportLinesMatch: boolean;
  readonly skillsMatch: boolean;
}

export interface DeepAgentsToolingConfigExportLiveResult {
  readonly passed: boolean;
}

export function passesDeepAgentsToolingConfigExportLiveEvidence(
  evidence: DeepAgentsToolingConfigExportPublishedEvidence,
): boolean {
  return (
    evidence.agentMatches &&
    evidence.cleanupSucceeded &&
    evidence.conflictRefusalPreventedPublication &&
    evidence.conflictRefusalReported &&
    evidence.imageMatches &&
    evidence.credentialValuesOmitted &&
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
    : "[REDACTED] Deep Agents tooling live diagnostic contained sensitive material.";
}

function pathAbsent(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

function readPublishedText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const DEEPAGENTS_SKILL_OWNERSHIP_MARKER = ".nemoclaw-e2e-owned";

export function buildBackupAndStageConflictScript(
  sandboxRoot = "/sandbox",
  backupDir = DCODE_BACKUP_DIR,
): string {
  const mcpPath = `${sandboxRoot}/.deepagents/.mcp.json`;
  const legPath = `${sandboxRoot}/.deepagents/.nemoclaw-mcp.json`;
  const skillDir = `${sandboxRoot}/.deepagents/agent/skills/${DEEPAGENTS_TOOLING_SKILL_NAME}`;
  const py = [
    "import json, pathlib, shutil, sys",
    `skill_dir = pathlib.Path(${JSON.stringify(skillDir)})`,
    "if skill_dir.exists() or skill_dir.is_symlink():",
    `    sys.stderr.write(${JSON.stringify(
      `Refusing to overwrite pre-existing fixture skill directory ${skillDir}; remove or move it manually before rerunning.\\n`,
    )})`,
    "    sys.exit(2)",
    `bdir = pathlib.Path(${JSON.stringify(backupDir)})`,
    "shutil.rmtree(bdir, ignore_errors=True)",
    "bdir.mkdir(parents=True, exist_ok=True)",
    `mcp_path = pathlib.Path(${JSON.stringify(mcpPath)})`,
    `leg_path = pathlib.Path(${JSON.stringify(legPath)})`,
    "for label, src in [('mcp', mcp_path), ('legacy', leg_path)]:",
    "    if src.exists():",
    "        shutil.copy2(src, bdir / f'{label}.bak')",
    "    else:",
    "        (bdir / f'{label}.absent').write_text('1', encoding='utf-8')",
    "mcp_path.parent.mkdir(parents=True, exist_ok=True)",
    "skill_dir.parent.mkdir(parents=True, exist_ok=True)",
    "skill_dir.mkdir(exist_ok=False)",
    `(skill_dir / ${JSON.stringify(DEEPAGENTS_SKILL_OWNERSHIP_MARKER)}).write_text('1\\n', encoding='utf-8')`,
    `(skill_dir / 'SKILL.md').write_text(${JSON.stringify(
      `---\nname: ${DEEPAGENTS_TOOLING_SKILL_NAME}\n---\nSecret canary: ${DEEPAGENTS_TOOLING_SECRET_CANARY}\n`,
    )}, encoding='utf-8')`,
    "mcp_payload = {",
    "    'mcpServers': {",
    `        ${JSON.stringify(DEEPAGENTS_TOOLING_MCP_SERVER)}: {`,
    "            'type': 'stdio',",
    `            'command': ${JSON.stringify(DEEPAGENTS_TOOLING_PYTHON_BIN)},`,
    `            'args': [${JSON.stringify(DEEPAGENTS_TOOLING_MISSING_SCRIPT)}],`,
    `            'env': {'SAFE_MODE': '1', 'MCP_API_KEY': ${JSON.stringify(DEEPAGENTS_TOOLING_SECRET_CANARY)}},`,
    "        }",
    "    }",
    "}",
    "mcp_path.write_text(json.dumps(mcp_payload, indent=2), encoding='utf-8')",
    "leg_path.write_text(json.dumps({'mcpServers': {" +
      `${JSON.stringify(DEEPAGENTS_TOOLING_MCP_SERVER)}: {'type': 'stdio', 'command': ${JSON.stringify(DEEPAGENTS_TOOLING_PYTHON_BIN)}}` +
      "}}, indent=2), encoding='utf-8')",
  ].join("\n");
  return `set -eu; if [ -x /opt/venv/bin/python3 ]; then PY=/opt/venv/bin/python3; else PY=python3; fi; "$PY" -I -c ${shellQuote(py)}`;
}

export function buildRemoveLegacyConflictScript(sandboxRoot = "/sandbox"): string {
  return `set -eu; rm -f ${shellQuote(`${sandboxRoot}/.deepagents/.nemoclaw-mcp.json`)}`;
}

export function buildRestoreDeepAgentsToolingScript(
  sandboxRoot = "/sandbox",
  backupDir = DCODE_BACKUP_DIR,
): string {
  const mcpPath = `${sandboxRoot}/.deepagents/.mcp.json`;
  const legPath = `${sandboxRoot}/.deepagents/.nemoclaw-mcp.json`;
  const skillDir = `${sandboxRoot}/.deepagents/agent/skills/${DEEPAGENTS_TOOLING_SKILL_NAME}`;
  const py = [
    "import pathlib, shutil, sys",
    `bdir = pathlib.Path(${JSON.stringify(backupDir)})`,
    `skill_dir = pathlib.Path(${JSON.stringify(skillDir)})`,
    `marker = skill_dir / ${JSON.stringify(DEEPAGENTS_SKILL_OWNERSHIP_MARKER)}`,
    "if skill_dir.exists() or skill_dir.is_symlink():",
    "    if skill_dir.is_symlink() or not marker.is_file():",
    `        sys.stderr.write(${JSON.stringify(`Refusing to remove unowned skill directory ${skillDir}\\n`)})`,
    "        sys.exit(1)",
    "    shutil.rmtree(skill_dir)",
    "if not bdir.is_dir():",
    "    sys.stderr.write('missing Deep Agents tooling backup directory\\n')",
    "    sys.exit(1)",
    `for label, dst in [('mcp', pathlib.Path(${JSON.stringify(mcpPath)})), ('legacy', pathlib.Path(${JSON.stringify(legPath)}))]:`,
    "    bak = bdir / f'{label}.bak'",
    "    abs_f = bdir / f'{label}.absent'",
    "    if bak.is_file():",
    "        shutil.copy2(bak, dst)",
    "    elif abs_f.is_file():",
    "        dst.unlink(missing_ok=True)",
    "    else:",
    "        sys.stderr.write(f'missing Deep Agents backup state for {label}\\n')",
    "        sys.exit(1)",
    "shutil.rmtree(bdir, ignore_errors=True)",
  ].join("\n");
  return `set -eu; if [ -x /opt/venv/bin/python3 ]; then PY=/opt/venv/bin/python3; else PY=python3; fi; "$PY" -I -c ${shellQuote(py)}`;
}

export async function verifyDeepAgentsToolingConfigExportLive(
  input: DeepAgentsToolingConfigExportLiveInput,
): Promise<DeepAgentsToolingConfigExportLiveResult> {
  const allSecrets = [...input.redactionValues, DEEPAGENTS_TOOLING_SECRET_CANARY];
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-deepagents-tooling-export-"));
  input.cleanup.trackDisposable("remove private Deep Agents tooling export directory", () => {
    fs.rmSync(exportDir, { force: true, recursive: true });
  });

  let staged = false;
  let raw = "";
  let partialEvidence: Omit<
    DeepAgentsToolingConfigExportPublishedEvidence,
    "cleanupSucceeded" | "cleanupDiagnostics"
  > | null = null;
  let primaryError: unknown = null;
  const cleanupDiagnostics: string[] = [];

  try {
    staged = true;
    const stageResult = await input.sandbox.execShell(
      input.sandboxName,
      trustedSandboxShellScript(buildBackupAndStageConflictScript()),
      {
        artifactName: "deepagents-tooling-backup-and-stage",
        env: input.env,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (stageResult.exitCode !== 0) {
      if (stageResult.exitCode === 2) staged = false;
      throw new Error(
        `staging Deep Agents skill and MCP fixture failed: ${sanitizeDiagnostic(resultText(stageResult), allSecrets)}`,
      );
    }

    const refusedPath = path.join(exportDir, "deepagents-tooling-refused-conflict.yaml");
    const refused = await input.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", refusedPath],
      {
        artifactName: "deepagents-tooling-config-export-conflict-refusal",
        cwd: REPO_ROOT,
        env: input.env,
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    const refusedDiag = resultText(refused);
    const refusedSafety = inspectConfigExportArtifactSafety(refusedDiag, allSecrets, refusedDiag);
    const refusedAbsent = pathAbsent(refusedPath);

    const clearConflict = await input.sandbox.execShell(
      input.sandboxName,
      trustedSandboxShellScript(buildRemoveLegacyConflictScript()),
      {
        artifactName: "deepagents-tooling-clear-legacy-conflict",
        env: input.env,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (clearConflict.exitCode !== 0) {
      throw new Error(
        `clearing Deep Agents legacy MCP conflict failed: ${sanitizeDiagnostic(resultText(clearConflict), allSecrets)}`,
      );
    }

    const outputPath = path.join(exportDir, "deepagents-tooling.yaml");
    const exported = await input.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", outputPath],
      {
        artifactName: "deepagents-tooling-config-export",
        cwd: REPO_ROOT,
        env: input.env,
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    const exportedText = exported.exitCode === 0 ? readPublishedText(outputPath) : null;
    if (exportedText === null) {
      throw new Error(
        `Deep Agents config export failed: ${sanitizeDiagnostic(resultText(exported), allSecrets)}`,
      );
    }
    raw = exportedText;

    const document = parseConfigExport(raw);
    const safety = inspectConfigExportArtifactSafety(raw, allSecrets, document);
    const sandbox = document.spec.sandboxes[input.sandboxName];
    const expectedImageRef = await expectedExportImageRef(
      raw,
      "nvidia.fabric.langchain.deepagents",
      input.releasePins,
    );

    const requiredReportSubstrings = [
      "# nemoclaw-export-report: 1",
      `# review mcpServers.${DEEPAGENTS_TOOLING_MCP_SERVER}`,
      `# omitted mcpServers.${DEEPAGENTS_TOOLING_MCP_SERVER}.env`,
    ];

    partialEvidence = {
      outcome: "published",
      agentMatches: sandbox?.harness.kind === "nvidia.fabric.langchain.deepagents",
      conflictRefusalPreventedPublication: refused.exitCode !== 0 && refusedAbsent,
      conflictRefusalReported:
        refusedDiag.includes("drifted") &&
        refusedDiag.includes("spec.sandboxes[].agent.mcp.servers"),
      imageMatches: sandbox?.image.ref === expectedImageRef,
      credentialValuesOmitted:
        safety.knownSecretsAbsent &&
        safety.internalTransportsAbsent &&
        refusedSafety.knownSecretsAbsent &&
        refusedSafety.internalTransportsAbsent,
      mcpServersMatch: isDeepStrictEqual(sandbox?.agent.mcp?.servers, {
        [DEEPAGENTS_TOOLING_MCP_SERVER]: {
          transport: "stdio",
          url: DEEPAGENTS_TOOLING_PYTHON_BIN,
          args: [DEEPAGENTS_TOOLING_MISSING_SCRIPT],
          env: { SAFE_MODE: "1" },
          exposure: "harness_native",
        },
      }),
      reportLinesMatch: requiredReportSubstrings.every((substring) => raw.includes(substring)),
      skillsMatch: sandbox?.agent.skills === undefined,
    };
  } catch (error) {
    primaryError = error;
  } finally {
    if (staged) {
      try {
        const restored = await input.sandbox.execShell(
          input.sandboxName,
          trustedSandboxShellScript(buildRestoreDeepAgentsToolingScript()),
          {
            artifactName: "deepagents-tooling-restore",
            env: input.env,
            timeoutMs: COMMAND_TIMEOUT_MS,
          },
        );
        if (restored.exitCode !== 0) {
          cleanupDiagnostics.push(
            `restore Deep Agents tooling exited ${String(restored.exitCode)}: ${sanitizeDiagnostic(resultText(restored), allSecrets)}`,
          );
        }
      } catch (error) {
        cleanupDiagnostics.push(
          `restore Deep Agents tooling failed: ${sanitizeDiagnostic(error instanceof Error ? error.message : String(error), allSecrets)}`,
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

  const evidence: DeepAgentsToolingConfigExportPublishedEvidence = {
    ...partialEvidence!,
    cleanupSucceeded: cleanupDiagnostics.length === 0,
    ...(cleanupDiagnostics.length > 0 ? { cleanupDiagnostics } : {}),
  };
  const passed = passesDeepAgentsToolingConfigExportLiveEvidence(evidence);
  await input.artifacts.writeJson("deepagents-tooling-config-export-live-evidence.json", evidence);
  if (passed) await input.artifacts.writeText("deepagents-tooling-config-export.yaml", raw);
  return { passed };
}

export async function verifyDeepAgentsToolingConfigExportIfSelected(
  input: DeepAgentsToolingConfigExportLiveInput & {
    readonly configExportClassification: ConfigExportClassification;
    readonly targetId: string;
  },
): Promise<void> {
  if (
    input.targetId !== DEEPAGENTS_LIVE_EXPORT_TARGET_ID ||
    input.configExportClassification !== "success"
  ) {
    return;
  }
  const outcome = await verifyDeepAgentsToolingConfigExportLive(input);
  if (!outcome.passed) {
    throw new Error(
      `Deep Agents Code live tooling config export verification failed for '${input.targetId}'`,
    );
  }
}

export interface RegistryTargetConfigExportInput<
  TTarget extends { readonly id: string },
  TInstance extends { readonly sandboxName: string },
  TEvidence extends { readonly classification: ConfigExportClassification },
> {
  readonly artifacts: ArtifactSink;
  readonly cleanup: CleanupRegistry;
  readonly configExportValidation: {
    readonly from: (target: TTarget, instance: TInstance) => Promise<TEvidence>;
  };
  readonly env?: NodeJS.ProcessEnv;
  readonly host: HostCliClient;
  readonly instance: TInstance;
  readonly sandbox: SandboxClient;
  readonly secrets: { readonly redactionValues: () => readonly string[] };
  readonly target: TTarget;
  readonly verifyDeepAgentsTooling?: typeof verifyDeepAgentsToolingConfigExportIfSelected;
}

/**
 * Target-path owner for registry-selected config export validation: runs the
 * base automatic config export validator and, when the Deep Agents Code target
 * publishes a successful export, runs the live Deep Agents tooling/MCP export
 * verifier and fails the target if it does not pass.
 */
export async function validateRegistryTargetConfigExport<
  TTarget extends { readonly id: string },
  TInstance extends { readonly sandboxName: string },
  TEvidence extends { readonly classification: ConfigExportClassification },
>(input: RegistryTargetConfigExportInput<TTarget, TInstance, TEvidence>): Promise<TEvidence> {
  const configExport = await input.configExportValidation.from(input.target, input.instance);
  await (input.verifyDeepAgentsTooling ?? verifyDeepAgentsToolingConfigExportIfSelected)({
    artifacts: input.artifacts,
    cleanup: input.cleanup,
    configExportClassification: configExport.classification,
    env: input.env ?? buildAvailabilityProbeEnv(),
    host: input.host,
    redactionValues: input.secrets.redactionValues(),
    sandbox: input.sandbox,
    sandboxName: input.instance.sandboxName,
    targetId: input.target.id,
  });
  return configExport;
}
