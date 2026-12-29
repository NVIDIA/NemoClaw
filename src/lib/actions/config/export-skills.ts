// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

import { downloadFromSandbox, type SandboxDownloadOptions } from "../sandbox/download";

export interface ExportSandboxSkillsRequest {
  readonly sandboxName: string;
  readonly skills: readonly Readonly<{ name: string; path: string }>[];
  readonly skillsDir: string;
}

export type ExportSandboxSkillsFailureCategory = "output-conflict" | "download-failed";

export type ExportSandboxSkillsOutcome =
  | Readonly<{ ok: true; skillsDir: string; cleanupOnAbort?: () => void }>
  | Readonly<{ ok: false; category: ExportSandboxSkillsFailureCategory; detail: string }>;

/** Derive `<dir>/<stem>-skills` beside a file export path. */
export function defaultExportSkillsDir(outputPath: string): string {
  const resolved = path.resolve(outputPath);
  const parsed = path.parse(resolved);
  return path.join(parsed.dir, `${parsed.name || parsed.base}-skills`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createFreshSkillsDir(
  resolvedSkillsDir: string,
):
  | Readonly<{ ok: true; realSkillsDir: string }>
  | Extract<ExportSandboxSkillsOutcome, { ok: false }> {
  try {
    fs.mkdirSync(path.dirname(resolvedSkillsDir), { recursive: true });
  } catch (error) {
    return { ok: false, category: "download-failed", detail: errorMessage(error) };
  }
  try {
    fs.mkdirSync(resolvedSkillsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return {
        ok: false,
        category: "output-conflict",
        detail: `The exported skills directory '${resolvedSkillsDir}' already exists. Remove it or pass a different --skills-dir.`,
      };
    }
    return { ok: false, category: "download-failed", detail: errorMessage(error) };
  }
  // Resolve realpath after creation so symlinked parent paths (such as macOS
  // /var -> /private/var or symlinked workspaces) pass downloadFromSandbox's
  // no-follow publication check.
  return { ok: true, realSkillsDir: fs.realpathSync(resolvedSkillsDir) };
}

/**
 * Copy each verified Classic skill into `<skills-dir>/<name>/` via
 * `downloadFromSandbox`. Refuses an existing destination and removes the newly
 * created folder if any transfer fails.
 */
export async function exportSandboxSkills(
  request: ExportSandboxSkillsRequest,
  download: (opts: SandboxDownloadOptions) => Promise<unknown> = downloadFromSandbox,
): Promise<ExportSandboxSkillsOutcome> {
  const resolvedSkillsDir = path.resolve(request.skillsDir);
  const created = createFreshSkillsDir(resolvedSkillsDir);
  if (!created.ok) return created;

  const cleanup = () => fs.rmSync(created.realSkillsDir, { recursive: true, force: true });
  try {
    for (const skill of request.skills) {
      await download({
        sandboxName: request.sandboxName,
        sandboxPath: skill.path,
        hostDest: path.join(created.realSkillsDir, skill.name),
        allowNonReadyPhase: false,
      });
    }
    return { ok: true, skillsDir: resolvedSkillsDir, cleanupOnAbort: cleanup };
  } catch (error) {
    cleanup();
    return { ok: false, category: "download-failed", detail: errorMessage(error) };
  }
}
