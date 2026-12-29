// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { EXPORTED_SKILLS_MOUNT_TARGET } from "../../../src/lib/domain/config/export-document.ts";
import { V1_MIGRATION_WORKSPACE_FILES_URL } from "../../../src/lib/domain/config/export-omissions.ts";
import { hasUnverifiableMessaging } from "../../../src/lib/domain/config/verify-export-source.ts";
import { load } from "../../../src/lib/state/registry/persistence.ts";
import type {
  HermesConfigExportLiveInput,
  HermesPublishedToolingExpectations,
} from "../live/config-export/config-export-hermes.ts";
import { resultText, shellQuote } from "./clients/command.ts";
import { trustedSandboxShellScript } from "./clients/sandbox.ts";
import { redactString } from "./redaction.ts";

export const HERMES_TOOLING_SKILL_NAME = "e2e-export-skill";
export const HERMES_TOOLING_SKILL_PATH = `/sandbox/.hermes/skills/${HERMES_TOOLING_SKILL_NAME}`;
export const HERMES_TOOLING_MCP_SERVER = "nous-docs";
export const HERMES_TOOLING_MCP_ORIGIN = "https://hermes-agent.nousresearch.com";
export const HERMES_TOOLING_MCP_URL = `${HERMES_TOOLING_MCP_ORIGIN}/mcp`;
export const HERMES_TOOLING_MCP_ENV = "NOUS_DOCS_MCP_TOKEN";
export const HERMES_TOOLING_SKILL_SECRET_CANARY = "test-fake-hermes-skill-body-secret-canary";

export const HERMES_LIVE_PUBLISHED_TOOLING: HermesPublishedToolingExpectations = {
  skillDirectories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
  exportedSkillNames: [HERMES_TOOLING_SKILL_NAME],
  bundledSkills: { enabled: true },
  mcpServers: [HERMES_TOOLING_MCP_SERVER],
  reportSubstrings: [
    "# review skills.directories",
    EXPORTED_SKILLS_MOUNT_TARGET,
    V1_MIGRATION_WORKSPACE_FILES_URL,
    `# review mcp_servers.${HERMES_TOOLING_MCP_SERVER}`,
  ],
};

const HERMES_CONFIG_PATH = "/sandbox/.hermes/config.yaml";
const HERMES_CONFIG_BACKUP_NAME = "nemoclaw-e2e-hermes-config-before-tooling-export.yaml";
const HERMES_CONFIG_ABSENT_NAME = "nemoclaw-e2e-hermes-config-was-absent";

const HERMES_SKILL_OWNERSHIP_MARKER = ".nemoclaw-e2e-owned";

export function buildStageHermesToolingScript(
  sandboxRoot = "/sandbox",
  backupDir = "/tmp",
): string {
  const cfgPath = `${sandboxRoot}/.hermes/config.yaml`;
  const bakPath = `${backupDir}/${HERMES_CONFIG_BACKUP_NAME}`;
  const absPath = `${backupDir}/${HERMES_CONFIG_ABSENT_NAME}`;
  const skillPath = `${sandboxRoot}/.hermes/skills/${HERMES_TOOLING_SKILL_NAME}`;
  const py = [
    "import os, pathlib, shutil, sys, yaml",
    `skill_dir = pathlib.Path(${JSON.stringify(skillPath)})`,
    "if skill_dir.exists() or skill_dir.is_symlink():",
    `    sys.stderr.write(${JSON.stringify(
      `Refusing to overwrite pre-existing fixture skill directory ${skillPath}; remove or move it manually before rerunning.\\n`,
    )})`,
    "    sys.exit(2)",
    `cfg_path = pathlib.Path(${JSON.stringify(cfgPath)})`,
    `bak_path = pathlib.Path(${JSON.stringify(bakPath)})`,
    `abs_path = pathlib.Path(${JSON.stringify(absPath)})`,
    "bak_path.unlink(missing_ok=True)",
    "abs_path.unlink(missing_ok=True)",
    "if cfg_path.exists():",
    "    shutil.copy2(cfg_path, bak_path)",
    "    raw = cfg_path.read_text(encoding='utf-8')",
    "    cfg = yaml.safe_load(raw) if raw.strip() else {}",
    "else:",
    "    abs_path.write_text('1', encoding='utf-8')",
    "    cfg_path.parent.mkdir(parents=True, exist_ok=True)",
    "    cfg = {}",
    "if not isinstance(cfg, dict):",
    "    cfg = {}",
    "mcp = dict(cfg.get('mcp_servers') or {}) if isinstance(cfg.get('mcp_servers'), dict) else {}",
    `mcp[${JSON.stringify(HERMES_TOOLING_MCP_SERVER)}] = {`,
    "    'transport': 'streamable-http',",
    `    'url': ${JSON.stringify(HERMES_TOOLING_MCP_URL)},`,
    "}",
    "cfg['mcp_servers'] = mcp",
    "cfg_path.write_text(yaml.safe_dump(cfg, sort_keys=False), encoding='utf-8')",
    "skill_dir.parent.mkdir(parents=True, exist_ok=True)",
    "skill_dir.mkdir(exist_ok=False)",
    `(skill_dir / ${JSON.stringify(HERMES_SKILL_OWNERSHIP_MARKER)}).write_text('1\\n', encoding='utf-8')`,
    `(skill_dir / 'SKILL.md').write_text(${JSON.stringify(
      `---\nname: ${HERMES_TOOLING_SKILL_NAME}\n---\nSecret canary: ${HERMES_TOOLING_SKILL_SECRET_CANARY}\n`,
    )}, encoding='utf-8')`,
  ].join("\n");
  return `set -eu; if [ -x /opt/hermes/.venv/bin/python ]; then PY=/opt/hermes/.venv/bin/python; else PY=python3; fi; "$PY" -I -c ${shellQuote(py)}`;
}

export function buildRestoreHermesToolingScript(
  sandboxRoot = "/sandbox",
  backupDir = "/tmp",
): string {
  const cfgPath = `${sandboxRoot}/.hermes/config.yaml`;
  const bakPath = `${backupDir}/${HERMES_CONFIG_BACKUP_NAME}`;
  const absPath = `${backupDir}/${HERMES_CONFIG_ABSENT_NAME}`;
  const skillPath = `${sandboxRoot}/.hermes/skills/${HERMES_TOOLING_SKILL_NAME}`;
  const marker = `${skillPath}/${HERMES_SKILL_OWNERSHIP_MARKER}`;
  return [
    "set -eu",
    `if [ -e ${shellQuote(skillPath)} ] || [ -L ${shellQuote(skillPath)} ]; then`,
    `  if [ -L ${shellQuote(skillPath)} ] || [ ! -f ${shellQuote(marker)} ]; then echo ${shellQuote(`Refusing to remove unowned skill directory ${skillPath}`)} >&2; exit 1; fi`,
    `  rm -rf ${shellQuote(skillPath)}`,
    "fi",
    `if [ -f ${shellQuote(bakPath)} ]; then`,
    `  cp -p ${shellQuote(bakPath)} ${shellQuote(cfgPath)}`,
    `  rm -f ${shellQuote(bakPath)} ${shellQuote(absPath)}`,
    `elif [ -f ${shellQuote(absPath)} ]; then`,
    `  rm -f ${shellQuote(cfgPath)} ${shellQuote(absPath)}`,
    "else",
    "  echo 'missing Hermes config backup state' >&2",
    "  exit 1",
    "fi",
  ].join("\n");
}

function shouldStagePublishedHermesTooling(input: HermesConfigExportLiveInput): boolean {
  if (!input.enabled || !input.sandbox) return false;
  const entry = load().sandboxes[input.sandboxName];
  if (!entry) return false;
  if (hasUnverifiableMessaging(entry) || entry.openshellDriver === "podman") return false;
  const credentialHttp =
    typeof entry.credentialEnv === "string" &&
    entry.credentialEnv.length > 0 &&
    entry.endpointUrl?.toLowerCase().startsWith("http:") === true;
  return !credentialHttp;
}

export interface HermesToolingConfigExportCallerInput extends HermesConfigExportLiveInput {
  readonly verifyExport: (input: HermesConfigExportLiveInput) => Promise<boolean>;
}

/**
 * Stage a representative Hermes skill and policy-authorized MCP server on the
 * live Hermes sandbox, verify candidate-CLI export + pinned-v1 parse + report
 * entries + redaction through `assertHermesConfigExport`, and restore the exact
 * pre-export Hermes configuration before returning.
 */
export async function assertHermesToolingAndConfigExport(
  input: HermesToolingConfigExportCallerInput,
): Promise<boolean> {
  const { verifyExport, ...baseInput } = input;
  if (!shouldStagePublishedHermesTooling(baseInput) || !baseInput.sandbox) {
    return verifyExport(baseInput);
  }

  const allSecrets = [...baseInput.redactionValues, HERMES_TOOLING_SKILL_SECRET_CANARY];
  let primaryError: unknown;
  let restoreFailureMessage: string | undefined;
  let checked = false;
  let shouldRestore = true;
  try {
    const staged = await baseInput.sandbox.execShell(
      baseInput.sandboxName,
      trustedSandboxShellScript(buildStageHermesToolingScript()),
      {
        artifactName: "phase-6-stage-hermes-tooling-export",
        env: baseInput.env,
        timeoutMs: 30_000,
      },
    );
    if (staged.exitCode !== 0) {
      if (staged.exitCode === 2) shouldRestore = false;
      throw new Error(
        `staging Hermes skill and MCP export fixture failed: ${redactString(resultText(staged), allSecrets).slice(0, 400)}`,
      );
    }
    checked = await verifyExport({
      ...baseInput,
      redactionValues: allSecrets,
      publishedTooling: HERMES_LIVE_PUBLISHED_TOOLING,
    });
  } catch (error) {
    primaryError = error;
  } finally {
    if (shouldRestore) {
      try {
        const restored = await baseInput.sandbox.execShell(
          baseInput.sandboxName,
          trustedSandboxShellScript(buildRestoreHermesToolingScript()),
          {
            artifactName: "phase-6-restore-hermes-tooling-export",
            env: baseInput.env,
            timeoutMs: 30_000,
          },
        );
        if (restored.exitCode !== 0) {
          restoreFailureMessage = `restoring Hermes config after tooling export failed (${HERMES_CONFIG_PATH} may remain modified and must be restored before retrying): ${redactString(resultText(restored), allSecrets).slice(0, 400)}`;
        }
      } catch (restoreError) {
        const rawMsg = restoreError instanceof Error ? restoreError.message : String(restoreError);
        restoreFailureMessage = `restoring Hermes config after tooling export failed (${HERMES_CONFIG_PATH} may remain modified and must be restored before retrying): ${redactString(rawMsg, allSecrets).slice(0, 400)}`;
      }
    }
  }
  if (primaryError && restoreFailureMessage) {
    const primaryMsg = primaryError instanceof Error ? primaryError.message : String(primaryError);
    throw new Error(
      `${redactString(primaryMsg, allSecrets).slice(0, 600)}; ${restoreFailureMessage}`,
    );
  }
  if (restoreFailureMessage) throw new Error(restoreFailureMessage);
  if (primaryError) throw primaryError;
  return checked;
}
