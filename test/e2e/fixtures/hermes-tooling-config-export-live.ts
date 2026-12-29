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
export const HERMES_TOOLING_SKILL_SECRET_CANARY = "test-fake-hermes-skill-body-secret-canary";

export const HERMES_LIVE_PUBLISHED_TOOLING: HermesPublishedToolingExpectations = {
  skillDirectories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
  exportedSkillNames: [HERMES_TOOLING_SKILL_NAME],
  bundledSkills: { enabled: true },
  reportSubstrings: [
    "# review skills.directories",
    EXPORTED_SKILLS_MOUNT_TARGET,
    V1_MIGRATION_WORKSPACE_FILES_URL,
  ],
};

const HERMES_SKILL_OWNERSHIP_MARKER = ".nemoclaw-e2e-owned";

export function buildStageHermesToolingScript(sandboxRoot = "/sandbox"): string {
  const skillPath = `${sandboxRoot}/.hermes/skills/${HERMES_TOOLING_SKILL_NAME}`;
  const py = [
    "import pathlib, sys",
    `skill_dir = pathlib.Path(${JSON.stringify(skillPath)})`,
    "if skill_dir.exists() or skill_dir.is_symlink():",
    `    sys.stderr.write(${JSON.stringify(
      `Refusing to overwrite pre-existing fixture skill directory ${skillPath}; remove or move it manually before rerunning.\\n`,
    )})`,
    "    sys.exit(2)",
    "skill_dir.parent.mkdir(parents=True, exist_ok=True)",
    "skill_dir.mkdir(exist_ok=False)",
    `(skill_dir / ${JSON.stringify(HERMES_SKILL_OWNERSHIP_MARKER)}).write_text('1\\n', encoding='utf-8')`,
    `(skill_dir / 'SKILL.md').write_text(${JSON.stringify(
      `---\nname: ${HERMES_TOOLING_SKILL_NAME}\n---\nSecret canary: ${HERMES_TOOLING_SKILL_SECRET_CANARY}\n`,
    )}, encoding='utf-8')`,
  ].join("\n");
  return `set -eu; if [ -x /opt/hermes/.venv/bin/python ]; then PY=/opt/hermes/.venv/bin/python; else PY=python3; fi; "$PY" -I -c ${shellQuote(py)}`;
}

export function buildRestoreHermesToolingScript(sandboxRoot = "/sandbox"): string {
  const skillPath = `${sandboxRoot}/.hermes/skills/${HERMES_TOOLING_SKILL_NAME}`;
  const marker = `${skillPath}/${HERMES_SKILL_OWNERSHIP_MARKER}`;
  return [
    "set -eu",
    `if [ ! -e ${shellQuote(skillPath)} ] && [ ! -L ${shellQuote(skillPath)} ]; then exit 0; fi`,
    `if [ -L ${shellQuote(skillPath)} ] || [ ! -f ${shellQuote(marker)} ]; then echo ${shellQuote(`Refusing to remove unowned skill directory ${skillPath}`)} >&2; exit 1; fi`,
    `rm -rf ${shellQuote(skillPath)}`,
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

export async function assertHermesToolingAndConfigExport(
  input: HermesConfigExportLiveInput & {
    readonly verifyExport: (nextInput: HermesConfigExportLiveInput) => Promise<boolean>;
  },
): Promise<boolean> {
  const { verifyExport, ...baseInput } = input;
  if (!shouldStagePublishedHermesTooling(baseInput) || !baseInput.sandbox) {
    return verifyExport(baseInput);
  }
  const allSecrets = [...baseInput.redactionValues, HERMES_TOOLING_SKILL_SECRET_CANARY];
  let primaryError: unknown = null;
  let checked = false;
  let shouldRestore = true;
  try {
    const stage = await baseInput.sandbox.execShell(
      baseInput.sandboxName,
      trustedSandboxShellScript(buildStageHermesToolingScript()),
      {
        artifactName: "hermes-tooling-stage-skills",
        env: baseInput.env,
        timeoutMs: 60_000,
      },
    );
    if (stage.exitCode !== 0) {
      if (stage.exitCode === 2) shouldRestore = false;
      throw new Error(
        `staging Hermes skill fixture failed: ${redactString(resultText(stage), allSecrets).slice(0, 1_000)}`,
      );
    }
    checked = await verifyExport({
      ...baseInput,
      publishedTooling: HERMES_LIVE_PUBLISHED_TOOLING,
      redactionValues: allSecrets,
    });
  } catch (error) {
    primaryError = error;
  }

  let restoreError: Error | null = null;
  if (shouldRestore) {
    try {
      const restore = await baseInput.sandbox.execShell(
        baseInput.sandboxName,
        trustedSandboxShellScript(buildRestoreHermesToolingScript()),
        {
          artifactName: "hermes-tooling-restore-skills",
          env: baseInput.env,
          timeoutMs: 60_000,
        },
      );
      if (restore.exitCode !== 0) {
        restoreError = new Error(
          `restoring Hermes skill fixture failed (staged ${HERMES_TOOLING_SKILL_PATH} may remain on disk): ${redactString(resultText(restore), allSecrets).slice(0, 1_000)}`,
        );
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      restoreError = new Error(
        `restoring Hermes skill fixture threw (staged ${HERMES_TOOLING_SKILL_PATH} may remain on disk): ${redactString(msg, allSecrets).slice(0, 1_000)}`,
      );
    }
  }

  if (primaryError && restoreError) {
    const primaryMsg = primaryError instanceof Error ? primaryError.message : String(primaryError);
    throw new Error(
      `${redactString(primaryMsg, allSecrets)}; additionally, ${restoreError.message}`,
    );
  }
  if (primaryError) throw primaryError;
  if (restoreError) throw restoreError;
  return checked;
}
