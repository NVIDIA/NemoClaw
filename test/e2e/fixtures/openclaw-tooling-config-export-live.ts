// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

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

const COMMAND_TIMEOUT_MS = 120_000;

export interface OpenClawToolingConfigExportLiveInput {
  readonly artifacts: ArtifactSink;
  readonly cleanup: CleanupRegistry;
  readonly env: NodeJS.ProcessEnv;
  readonly expectedSkillPath: string;
  readonly host: HostCliClient;
  readonly redactionValues: readonly string[];
  readonly sandbox: SandboxClient;
  readonly sandboxName: string;
  /** Replaces the GitHub release lookup, for unit tests. */
  readonly releasePins?: ReleasePinSource;
}

export interface OpenClawToolingConfigExportPublishedEvidence {
  readonly outcome: "published";
  readonly agentMatches: boolean;
  readonly imageMatches: boolean;
  readonly credentialValuesOmitted: boolean;
  readonly harnessToolSettingsMatch: boolean;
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
    evidence.imageMatches &&
    evidence.credentialValuesOmitted &&
    evidence.harnessToolSettingsMatch &&
    evidence.reportLinesMatch &&
    evidence.skillsMatch
  );
}

function sanitizeDiagnostic(raw: string, secrets: readonly string[]): string {
  const redacted = redactString(raw, secrets).slice(0, 1_000);
  const safe = inspectConfigExportArtifactSafety(redacted, secrets, redacted);
  return safe.knownSecretsAbsent && safe.internalTransportsAbsent
    ? redacted
    : "[REDACTED] OpenClaw skills export live diagnostic contained sensitive material.";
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
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-skill-export-"));
  input.cleanup.trackDisposable("openclaw skills export temp dir", () => {
    fs.rmSync(exportDir, { force: true, recursive: true });
  });
  const allSecrets = [...input.redactionValues];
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
      `OpenClaw skills config export failed (exit=${exported.exitCode}): ${sanitizeDiagnostic(resultText(exported), allSecrets)}`,
    );
  }
  const raw = fs.readFileSync(outputPath, "utf8");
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

  const openclawSettings =
    sandbox?.harness.kind === "nvidia.fabric.openclaw" ? sandbox.harness.settings : undefined;
  const expectedToolSearch = await readExpectedOpenClawToolSearch(input, entry?.toolDisclosure);
  const evidence: OpenClawToolingConfigExportPublishedEvidence = {
    outcome: "published",
    agentMatches: sandbox?.harness.kind === "nvidia.fabric.openclaw",
    imageMatches: sandbox?.image.ref === expectedImageRef,
    credentialValuesOmitted: safety.knownSecretsAbsent && safety.internalTransportsAbsent,
    harnessToolSettingsMatch: openclawSettings?.tools?.toolSearch === expectedToolSearch,
    reportLinesMatch: [
      "# nemoclaw-export-report: 1",
      "# review skills.directories",
      EXPORTED_SKILLS_MOUNT_TARGET,
      V1_MIGRATION_WORKSPACE_FILES_URL,
    ].every((line) => raw.includes(line)),
    skillsMatch:
      copiedSkillPresent &&
      isDeepStrictEqual(sandbox?.agent.skills?.directories, [
        { folder: EXPORTED_SKILLS_MOUNT_TARGET },
      ]) &&
      sandbox?.agent.skills?.duplicates === "reject",
  };
  const passed = passesOpenClawToolingConfigExportLiveEvidence(evidence);
  await input.artifacts.writeJson("openclaw-tooling-config-export-live-evidence.json", evidence);
  if (passed) {
    await input.artifacts.writeText("openclaw-tooling-config-export.yaml", raw);
  }
  return { passed };
}
