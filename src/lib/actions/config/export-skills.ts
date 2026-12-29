// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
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
      /** Discard any retained backup after YAML publication completes. */
      commit?: () => void;
      /** Remove a newly created folder or restore a replaced folder if YAML publication fails. */
      cleanupOnAbort?: () => void;
    }>
  | Readonly<{
      ok: false;
      category: ExportSandboxSkillsFailureCategory;
      detail: string;
    }>;

export interface ExportSandboxSkillsDeps {
  readonly download?: (opts: SandboxDownloadOptions) => Promise<unknown>;
  readonly publish?: typeof publishDownloadArtifact;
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

function removeDirectoryIfRegular(dirPath: string): void {
  try {
    const stat = fs.lstatSync(dirPath);
    if (!stat.isSymbolicLink() && stat.isDirectory()) {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup; ignore missing or inaccessible directories.
  }
}

function cleanupNewSkillsDir(resolvedSkillsDir: string): () => void {
  return () => {
    removeDirectoryIfRegular(resolvedSkillsDir);
  };
}

function restoreReplacedSkillsDir(resolvedSkillsDir: string, backupDir: string): () => void {
  return () => {
    try {
      const backupStat = fs.lstatSync(backupDir);
      if (backupStat.isSymbolicLink() || !backupStat.isDirectory()) return;
      removeDirectoryIfRegular(resolvedSkillsDir);
      fs.renameSync(backupDir, resolvedSkillsDir);
    } catch {
      // Best-effort restoration when YAML publication aborts.
    }
  };
}

function revalidateDestinationBeforeSwap(resolvedSkillsDir: string, existed: boolean): void {
  try {
    const stat = fs.lstatSync(resolvedSkillsDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(
        `Refusing to replace non-directory skills destination '${resolvedSkillsDir}'.`,
      );
    }
    if (!existed) {
      throw new Error(
        `Skills destination '${resolvedSkillsDir}' appeared unexpectedly before publication.`,
      );
    }
  } catch (error) {
    if (errnoCode(error) === "ENOENT" && !existed) return;
    throw error;
  }
}

function swapReplacementIntoPlace(
  replacementDir: string,
  resolvedSkillsDir: string,
  existed: boolean,
): Pick<Extract<ExportSandboxSkillsOutcome, { ok: true }>, "commit" | "cleanupOnAbort"> {
  revalidateDestinationBeforeSwap(resolvedSkillsDir, existed);
  if (!existed) {
    fs.renameSync(replacementDir, resolvedSkillsDir);
    return { cleanupOnAbort: cleanupNewSkillsDir(resolvedSkillsDir) };
  }
  const backupDir = path.join(
    path.dirname(resolvedSkillsDir),
    `.nemoclaw-skills-bak-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  fs.renameSync(resolvedSkillsDir, backupDir);
  try {
    fs.renameSync(replacementDir, resolvedSkillsDir);
  } catch (swapError) {
    try {
      fs.renameSync(backupDir, resolvedSkillsDir);
    } catch {
      // Keep backupDir intact on disk if immediate restoration also fails.
    }
    throw swapError;
  }
  return {
    commit: () => removeDirectoryIfRegular(backupDir),
    cleanupOnAbort: restoreReplacedSkillsDir(resolvedSkillsDir, backupDir),
  };
}

/**
 * Copy each verified Classic skill into `<skills-dir>/<name>/` by reusing the
 * existing `nemoclaw <sandbox> download` action (`downloadFromSandbox`), which
 * rejects symlinks and special files before and after transfer.
 *
 * Replacement directories are published into a fresh sibling directory first and
 * swapped into place only after the complete tree is verified, preserving any
 * existing skills directory across download, publication, and YAML-write failures.
 */
export async function exportSandboxSkills(
  request: ExportSandboxSkillsRequest,
  deps: ExportSandboxSkillsDeps = {},
): Promise<ExportSandboxSkillsOutcome> {
  const resolvedSkillsDir = path.resolve(request.skillsDir);
  const destination = inspectSkillsDestination(resolvedSkillsDir, request.force);
  if (!destination.ok) return destination;

  const download = deps.download ?? downloadFromSandbox;
  const publish = deps.publish ?? publishDownloadArtifact;
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-skills-export-"));
  const replacementDir = path.join(
    path.dirname(resolvedSkillsDir),
    `.nemoclaw-skills-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  let phase: "download" | "publish" = "download";
  let replacementSwapped = false;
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
    publish(stagingDir, replacementDir, "dir");
    const lifecycle = swapReplacementIntoPlace(
      replacementDir,
      resolvedSkillsDir,
      destination.existed,
    );
    replacementSwapped = true;
    return {
      ok: true,
      skillsDir: resolvedSkillsDir,
      ...lifecycle,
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
    if (!replacementSwapped) removeDirectoryIfRegular(replacementDir);
  }
}
