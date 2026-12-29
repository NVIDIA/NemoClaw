// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { downloadFromSandbox, type SandboxDownloadOptions } from "../sandbox/download";
import { publishDownloadArtifact } from "../sandbox/sessions/download-verify";

export interface ExportSandboxSkillSource {
  readonly name: string;
  readonly path: string;
}

export interface ExportSandboxSkillsRequest {
  readonly sandboxName: string;
  readonly skills: readonly ExportSandboxSkillSource[];
  readonly skillsDir: string;
  readonly force: boolean;
}

export type ExportSandboxSkillsFailureCategory =
  | "output-conflict"
  | "unsafe-output"
  | "download-failed";

export type ExportSandboxSkillsOutcome =
  | Readonly<{
      ok: true;
      skillsDir: string;
      cleanupOnAbort?: () => void;
    }>
  | Readonly<{
      ok: false;
      category: ExportSandboxSkillsFailureCategory;
      detail: string;
    }>;

export interface ExportSandboxSkillsDeps {
  readonly download?: (opts: SandboxDownloadOptions) => Promise<unknown>;
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/** Derive `<dir>/<stem>-skills` beside a file export path. */
export function defaultExportSkillsDir(outputPath: string): string {
  const resolved = path.resolve(outputPath);
  const parsed = path.parse(resolved);
  const stem = parsed.name || parsed.base;
  return path.join(parsed.dir, `${stem}-skills`);
}

function validateDestinationAncestors(targetDir: string): string | null {
  const resolved = path.resolve(targetDir);
  const root = path.parse(resolved).root;
  const parts = path
    .relative(root, resolved)
    .split(path.sep)
    .filter((part) => part.length > 0);
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        return `Refusing to export skills through symbolic link '${current}'.`;
      }
      if (!stat.isDirectory()) {
        return `Refusing to export skills under non-directory path '${current}'.`;
      }
    } catch (error) {
      if (errnoCode(error) === "ENOENT") break;
      return `Could not verify skills export ancestor '${current}'.`;
    }
  }
  return null;
}

function inspectSkillsDestination(
  resolvedSkillsDir: string,
  force: boolean,
):
  | Readonly<{ ok: true; existed: boolean }>
  | Readonly<{ ok: false; category: "output-conflict" | "unsafe-output"; detail: string }> {
  if (path.dirname(resolvedSkillsDir) === resolvedSkillsDir) {
    return {
      ok: false,
      category: "unsafe-output",
      detail: `Refusing to write exported skills to filesystem root '${resolvedSkillsDir}'.`,
    };
  }
  const ancestorError = validateDestinationAncestors(resolvedSkillsDir);
  if (ancestorError) {
    return { ok: false, category: "unsafe-output", detail: ancestorError };
  }
  try {
    const stat = fs.lstatSync(resolvedSkillsDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return {
        ok: false,
        category: "unsafe-output",
        detail: `Refusing to write exported skills to '${resolvedSkillsDir}': destination is not a directory.`,
      };
    }
    if (!force) {
      return {
        ok: false,
        category: "output-conflict",
        detail: `The exported skills directory '${resolvedSkillsDir}' already exists. Pass --force to replace it or choose a different --skills-dir.`,
      };
    }
    return { ok: true, existed: true };
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return { ok: true, existed: false };
    }
    return {
      ok: false,
      category: "unsafe-output",
      detail: `Could not inspect skills directory '${resolvedSkillsDir}'.`,
    };
  }
}

function assertPublishableTree(entryPath: string): void {
  const stat = fs.lstatSync(entryPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to publish symbolic link from staged skill '${entryPath}'.`);
  }
  if (stat.isDirectory()) {
    for (const child of fs.readdirSync(entryPath)) {
      assertPublishableTree(path.join(entryPath, child));
    }
    return;
  }
  if (!stat.isFile()) {
    throw new Error(`Refusing to publish unsupported staged skill entry '${entryPath}'.`);
  }
}

function assertStagedSkillsPublishable(
  stagingDir: string,
  skills: readonly ExportSandboxSkillSource[],
): void {
  for (const skill of skills) {
    const stagedSkillDir = path.join(stagingDir, skill.name);
    const stat = fs.lstatSync(stagedSkillDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Staged skill '${skill.name}' is not a regular directory.`);
    }
    assertPublishableTree(stagedSkillDir);
  }
}

function clearExistingDirectoryEntries(directory: string): void {
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to clear non-directory skills destination '${directory}'.`);
  }
  for (const entry of fs.readdirSync(directory)) {
    fs.rmSync(path.join(directory, entry), { recursive: true, force: true });
  }
}

function cleanupNewSkillsDir(resolvedSkillsDir: string): () => void {
  return () => {
    try {
      const stat = fs.lstatSync(resolvedSkillsDir);
      if (!stat.isSymbolicLink() && stat.isDirectory()) {
        fs.rmSync(resolvedSkillsDir, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup of a newly created skills directory when YAML publication fails.
    }
  };
}

/**
 * Copy each verified Classic skill into `<skills-dir>/<name>/` by reusing the
 * existing `nemoclaw <sandbox> download` action (`downloadFromSandbox`), which
 * rejects symlinks and special files before and after transfer.
 */
export async function exportSandboxSkills(
  request: ExportSandboxSkillsRequest,
  deps: ExportSandboxSkillsDeps = {},
): Promise<ExportSandboxSkillsOutcome> {
  const resolvedSkillsDir = path.resolve(request.skillsDir);
  const destination = inspectSkillsDestination(resolvedSkillsDir, request.force);
  if (!destination.ok) return destination;

  const download = deps.download ?? downloadFromSandbox;
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-skills-export-"));
  let phase: "download" | "publish" = "download";
  try {
    for (const skill of request.skills) {
      await download({
        sandboxName: request.sandboxName,
        sandboxPath: skill.path,
        hostDest: path.join(stagingDir, skill.name),
        allowNonReadyPhase: false,
      });
    }
    phase = "publish";
    assertStagedSkillsPublishable(stagingDir, request.skills);
    if (destination.existed) clearExistingDirectoryEntries(resolvedSkillsDir);
    publishDownloadArtifact(stagingDir, resolvedSkillsDir, "dir");
    return {
      ok: true,
      skillsDir: resolvedSkillsDir,
      ...(!destination.existed ? { cleanupOnAbort: cleanupNewSkillsDir(resolvedSkillsDir) } : {}),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      category: phase === "download" ? "download-failed" : "unsafe-output",
      detail,
    };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
