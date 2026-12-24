// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { V1ALPHA1_CHECKED_REVISION } from "../../../src/lib/domain/config/v1alpha1-checked-revision.ts";
import {
  createV1ParseConsumer,
  summarizeV1Parse,
  type V1ParseSummary,
} from "../../support/v1-parse-consumer.ts";
import type { ArtifactSink } from "./artifacts.ts";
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
export const DEEPAGENTS_TOOLING_SECRET_CANARY = "test-fake-deepagents-tooling-secret-canary";

const COMMAND_TIMEOUT_MS = 120_000;

export interface DeepAgentsToolingConfigExportLiveInput {
  readonly artifacts: ArtifactSink;
  readonly cleanup: CleanupRegistry;
  readonly env: NodeJS.ProcessEnv;
  readonly host: HostCliClient;
  readonly redactionValues: readonly string[];
  readonly releasePins?: ReleasePinSource;
  readonly sandbox: SandboxClient;
  readonly sandboxName: string;
  readonly validateWithPinnedV1?: (raw: string) => V1ParseSummary;
}

export interface DeepAgentsToolingConfigExportPublishedEvidence {
  readonly outcome: "published";
  readonly agentMatches: boolean;
  readonly cleanupDiagnostics?: readonly string[];
  readonly cleanupSucceeded: boolean;
  readonly consumerChecked: boolean;
  readonly consumerPassed: boolean;
  readonly credentialValuesOmitted: boolean;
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
    evidence.consumerChecked &&
    evidence.consumerPassed &&
    evidence.credentialValuesOmitted &&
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
    : "[REDACTED] Deep Agents skills export live diagnostic contained sensitive material.";
}

const DEEPAGENTS_SKILL_OWNERSHIP_MARKER = ".nemoclaw-e2e-owned";

export function buildStageDeepAgentsSkillScript(sandboxRoot = "/sandbox"): string {
  const skillDir = `${sandboxRoot}/.deepagents/agent/skills/${DEEPAGENTS_TOOLING_SKILL_NAME}`;
  const py = [
    "import pathlib, sys",
    `skill_dir = pathlib.Path(${JSON.stringify(skillDir)})`,
    "if skill_dir.exists() or skill_dir.is_symlink():",
    `    sys.stderr.write(${JSON.stringify(
      `Refusing to overwrite pre-existing fixture skill directory ${skillDir}; remove or move it manually before rerunning.\\n`,
    )})`,
    "    sys.exit(2)",
    "skill_dir.parent.mkdir(parents=True, exist_ok=True)",
    "skill_dir.mkdir(exist_ok=False)",
    `(skill_dir / ${JSON.stringify(DEEPAGENTS_SKILL_OWNERSHIP_MARKER)}).write_text('1\\n', encoding='utf-8')`,
    `(skill_dir / 'SKILL.md').write_text(${JSON.stringify(
      `---\nname: ${DEEPAGENTS_TOOLING_SKILL_NAME}\n---\nSecret canary: ${DEEPAGENTS_TOOLING_SECRET_CANARY}\n`,
    )}, encoding='utf-8')`,
  ].join("\n");
  return `set -eu; if [ -x /opt/venv/bin/python3 ]; then PY=/opt/venv/bin/python3; else PY=python3; fi; "$PY" -I -c ${shellQuote(py)}`;
}

export function buildRestoreDeepAgentsToolingScript(sandboxRoot = "/sandbox"): string {
  const skillDir = `${sandboxRoot}/.deepagents/agent/skills/${DEEPAGENTS_TOOLING_SKILL_NAME}`;
  const marker = `${skillDir}/${DEEPAGENTS_SKILL_OWNERSHIP_MARKER}`;
  return [
    "set -eu",
    `if [ ! -e ${shellQuote(skillDir)} ] && [ ! -L ${shellQuote(skillDir)} ]; then exit 0; fi`,
    `if [ -L ${shellQuote(skillDir)} ] || [ ! -f ${shellQuote(marker)} ]; then echo ${shellQuote(`Refusing to remove unowned skill directory ${skillDir}`)} >&2; exit 1; fi`,
    `rm -rf ${shellQuote(skillDir)}`,
  ].join("\n");
}

function expectedConsumerSummary(sandboxName: string, imageRef: string): V1ParseSummary {
  return {
    revision: V1ALPHA1_CHECKED_REVISION,
    sandboxes: {
      [sandboxName]: {
        harnessKind: "nvidia.fabric.langchain.deepagents",
        imageRef,
        integrationRefs: [],
        skillDirectories: [{ skill: DEEPAGENTS_TOOLING_SKILL_DIR }],
      },
    },
    integrations: {},
  };
}

export async function verifyDeepAgentsToolingConfigExportLive(
  input: DeepAgentsToolingConfigExportLiveInput,
): Promise<DeepAgentsToolingConfigExportLiveResult> {
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-dcode-skills-export-"));
  input.cleanup.trackDisposable("deepagents skills export temp dir", () => {
    fs.rmSync(exportDir, { force: true, recursive: true });
  });
  const allSecrets = [...input.redactionValues, DEEPAGENTS_TOOLING_SECRET_CANARY];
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
    const stage = await input.sandbox.execShell(
      input.sandboxName,
      trustedSandboxShellScript(buildStageDeepAgentsSkillScript()),
      {
        artifactName: "deepagents-tooling-stage-skills",
        env: input.env,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (stage.exitCode !== 0) {
      if (stage.exitCode === 2) staged = false;
      throw new Error(
        `staging Deep Agents skill fixture failed: ${sanitizeDiagnostic(resultText(stage), allSecrets)}`,
      );
    }

    const outputPath = path.join(exportDir, "deepagents-skills.yaml");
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
    if (exported.exitCode !== 0 || !fs.existsSync(outputPath)) {
      throw new Error(
        `Deep Agents skills config export failed (exit=${exported.exitCode}): ${sanitizeDiagnostic(resultText(exported), allSecrets)}`,
      );
    }
    raw = fs.readFileSync(outputPath, "utf8");
    const document = parseConfigExport(raw);
    const safety = inspectConfigExportArtifactSafety(raw, allSecrets, document);
    const sandbox = document.spec.sandboxes[input.sandboxName];
    const expectedImageRef = await expectedExportImageRef(
      raw,
      "nvidia.fabric.langchain.deepagents",
      input.releasePins,
    );
    const expectedSummary = expectedConsumerSummary(input.sandboxName, expectedImageRef);
    let consumerPassed = false;
    try {
      const summary = (input.validateWithPinnedV1 ?? parseWithPinnedV1)(raw);
      consumerPassed = isDeepStrictEqual(summary, expectedSummary);
    } catch {
      consumerPassed = false;
    }

    partialEvidence = {
      outcome: "published",
      agentMatches: sandbox?.harness.kind === "nvidia.fabric.langchain.deepagents",
      consumerChecked: true,
      consumerPassed,
      credentialValuesOmitted: safety.knownSecretsAbsent && safety.internalTransportsAbsent,
      reportLinesMatch: ["# nemoclaw-export-report: 1", "# review skills.directories"].every(
        (line) => raw.includes(line),
      ),
      skillsMatch:
        isDeepStrictEqual(sandbox?.agent.skills?.directories, [
          { skill: DEEPAGENTS_TOOLING_SKILL_DIR },
        ]) && sandbox?.agent.skills?.duplicates === "reject",
    };
  } catch (error) {
    primaryError = error;
  } finally {
    if (staged) {
      try {
        const restore = await input.sandbox.execShell(
          input.sandboxName,
          trustedSandboxShellScript(buildRestoreDeepAgentsToolingScript()),
          {
            artifactName: "deepagents-tooling-restore-skills",
            env: input.env,
            timeoutMs: COMMAND_TIMEOUT_MS,
          },
        );
        if (restore.exitCode !== 0) {
          cleanupDiagnostics.push(
            `restoring Deep Agents skill fixture failed (staged ${DEEPAGENTS_TOOLING_SKILL_DIR} may remain on disk): ${sanitizeDiagnostic(resultText(restore), allSecrets)}`,
          );
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        cleanupDiagnostics.push(
          `restoring Deep Agents skill fixture threw: ${sanitizeDiagnostic(msg, allSecrets)}`,
        );
      }
    }
  }

  if (primaryError) {
    const primaryMsg = primaryError instanceof Error ? primaryError.message : String(primaryError);
    if (cleanupDiagnostics.length > 0) {
      throw new Error(
        `${sanitizeDiagnostic(primaryMsg, allSecrets)}; additionally, ${cleanupDiagnostics.join("; ")}`,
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
  if (passed) {
    await input.artifacts.writeText("deepagents-tooling-config-export.yaml", raw);
  }
  return { passed };
}

export async function verifyDeepAgentsToolingConfigExportIfSelected(
  input: DeepAgentsToolingConfigExportLiveInput & {
    readonly targetId: string;
    readonly configExportClassification: ConfigExportClassification;
  },
): Promise<boolean> {
  if (
    input.targetId !== DEEPAGENTS_LIVE_EXPORT_TARGET_ID ||
    input.configExportClassification !== "success"
  ) {
    return false;
  }
  const result = await verifyDeepAgentsToolingConfigExportLive(input);
  if (!result.passed) {
    throw new Error(
      `Deep Agents live skills config export verification failed for sandbox ${input.sandboxName}; see deepagents-tooling-config-export-live-evidence.json`,
    );
  }
  return true;
}
