#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { publishArchiveArtifact, verifyArchiveArtifact } from "./managed-archive.mts";

const IMPORT =
  'import { stageBackupArchive, readManagedTarFile } from "./nemoclaw-backup-archive.mjs";\n';
const MARKER = "/* nemoclaw: validate staged backup bytes before node-tar */";
const ORIGINAL_PREPARE = `async function prepareBackupArchive(archive, requiredSnapshots = []) {
\tconst archivePath = resolveUserPath(archive);
\treturn await verifyResolvedBackupArchive(archivePath, requiredSnapshots).catch((error) => {
\t\tconst detail = error instanceof Error ? error.message : formatErrorMessage(error);
\t\tthrow new Error(\`Backup archive verification failed: \${archivePath}. \${detail}\`);
\t});
}`;
const GUARDED_PREPARE = `async function prepareBackupArchive(archive, requiredSnapshots = []) {
\t${MARKER}
\tconst originalPath = resolveUserPath(archive);
\tlet staged;
\ttry {
\t\tstaged = await stageBackupArchive(originalPath);
\t\tconst prepared = await verifyResolvedBackupArchive(staged.archivePath, requiredSnapshots);
\t\treturn { ...prepared, result: { ...prepared.result, archivePath: originalPath }, validatedArchivePath: staged.archivePath, dispose: staged.dispose };
\t} catch (error) {
\t\tlet detail = error instanceof Error ? error.message : formatErrorMessage(error);
\t\tif (staged) detail = detail.split(staged.archivePath).join(originalPath);
\t\tconst failure = new Error(\`Backup archive verification failed: \${originalPath}. \${detail}\`, { cause: error });
\t\tif (staged) { try { await staged.dispose(); } catch (cleanupError) { throw new AggregateError([failure, cleanupError], failure.message + "; staging cleanup failed", { cause: failure }); } }
\t\tthrow failure;
\t}
}`;
const ORIGINAL_VERIFY = "return (await prepareBackupArchive(archive, requiredSnapshots)).result;";
const GUARDED_VERIFY = `const prepared = await prepareBackupArchive(archive, requiredSnapshots);
\ttry { return prepared.result; } finally { await prepared.dispose(); }`;
const ORIGINAL_RESTORE_PREPARE =
  "const { result: verified, hardlinkTargets, symbolicLinks, regularFileExtractionBytes } = await prepareBackupArchive(options.archive);";
const GUARDED_RESTORE_PREPARE = `const prepared = await prepareBackupArchive(options.archive);
\tlet cleanupAttempted = false;
\ttry {
\tconst { result: verified, hardlinkTargets, symbolicLinks, regularFileExtractionBytes } = prepared;`;
const ORIGINAL_EXTRACT =
  "await extractBackupArchive(verified.archivePath, targetPath, hardlinkTargets,";
const GUARDED_EXTRACT =
  "await extractBackupArchive(prepared.validatedArchivePath, targetPath, hardlinkTargets,";
const ORIGINAL_RETURN =
  "\tif (options.json) writeRuntimeJson(runtime, result);\n\telse runtime.log(formatRestoreResult(result));\n\treturn result;\n}";
const GUARDED_RETURN =
  '\tcleanupAttempted = true;\n\ttry { await prepared.dispose(); } catch (error) { console.error("Backup restore completed, but staging cleanup failed; do not retry the restore"); throw Object.assign(new Error("Backup restore completed, but staging cleanup failed; do not retry the restore", { cause: error }), { code: "NEMOCLAW_RESTORE_APPLIED_CLEANUP_FAILED", restoreCompleted: true }); }\n\tif (options.json) writeRuntimeJson(runtime, result);\n\telse runtime.log(formatRestoreResult(result));\n\treturn result;\n\t} catch (error) { if (!cleanupAttempted) { cleanupAttempted = true; try { await prepared.dispose(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], "Backup restore and staging cleanup failed", { cause: error }); } } throw error; } finally { if (!cleanupAttempted) await prepared.dispose(); }\n}';

function replaceOnce(contents: string, before: string, after: string): string {
  if (contents.split(before).length !== 2)
    throw new Error("OpenClaw backup implementation has drifted");
  return contents.replace(before, after);
}

function chunk(directory: string, prefix: string): string {
  const names = fs
    .readdirSync(directory)
    .filter((name) => name.startsWith(prefix + "-") && name.endsWith(".mjs"));
  const matching = names.filter((name) =>
    fs
      .readFileSync(path.join(directory, name), "utf8")
      .includes(
        prefix === "backup-verify"
          ? "async function prepareBackupArchive("
          : "async function backupRestoreCommand(",
      ),
  );
  if (matching.length !== 1) throw new Error(`Expected one reviewed ${prefix} implementation`);
  return path.join(directory, matching[0]!);
}

function writeChunk(filename: string, contents: string): void {
  const descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let mode: number;
  try {
    const info = fs.fstatSync(descriptor);
    if (!info.isFile()) throw new Error("Expected a regular backup patch file");
    mode = info.mode & 0o777;
  } finally {
    fs.closeSync(descriptor);
  }
  const directory = fs.mkdtempSync(path.join(path.dirname(filename), ".nemoclaw-backup-patch-"));
  try {
    const temporary = path.join(directory, "chunk");
    fs.writeFileSync(temporary, contents, { flag: "wx", mode });
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

export function patchOpenClawBackupArchive(
  directory: string,
  version: string,
): "patched" | "already-patched" {
  if (!["2026.9.5", "2026.9.7"].includes(version))
    throw new Error(`No reviewed backup archive guard for OpenClaw ${version}`);
  const verifyFile = chunk(directory, "backup-verify");
  const restoreFile = chunk(
    directory,
    version === "2026.9.5" ? "register.backup" : "backup-restore",
  );
  const originalPrepare =
    version === "2026.9.5"
      ? ORIGINAL_PREPARE.replace("archive, requiredSnapshots = []", "archive").replace(
          "archivePath, requiredSnapshots",
          "archivePath",
        )
      : ORIGINAL_PREPARE;
  const originalVerify =
    version === "2026.9.5"
      ? ORIGINAL_VERIFY.replace("archive, requiredSnapshots", "archive")
      : ORIGINAL_VERIFY;
  const guardedVerify =
    version === "2026.9.5"
      ? GUARDED_VERIFY.replace("archive, requiredSnapshots", "archive")
      : GUARDED_VERIFY;
  const originalRestore =
    version === "2026.10.5"
      ? ORIGINAL_RESTORE_PREPARE
      : ORIGINAL_RESTORE_PREPARE.replace(", regularFileExtractionBytes", "");
  const guardedRestore =
    version === "2026.10.5"
      ? GUARDED_RESTORE_PREPARE
      : GUARDED_RESTORE_PREPARE.replace(", regularFileExtractionBytes", "");
  let verify = fs.readFileSync(verifyFile, "utf8");
  let restore = fs.readFileSync(restoreFile, "utf8");
  const verifyPatched = verify.includes(MARKER);
  const restorePatched = restore.includes(guardedRestore);
  if (verifyPatched) {
    if (
      !verify.includes(IMPORT) ||
      !verify.includes(GUARDED_PREPARE) ||
      !verify.includes(guardedVerify)
    ) {
      throw new Error("OpenClaw backup archive guard is incomplete");
    }
  } else {
    verify =
      IMPORT +
      replaceOnce(
        replaceOnce(verify, originalPrepare, GUARDED_PREPARE),
        originalVerify,
        guardedVerify,
      );
  }
  if (restorePatched) {
    if (!restore.includes(GUARDED_EXTRACT) || !restore.includes(GUARDED_RETURN))
      throw new Error("OpenClaw backup archive guard is incomplete");
  } else {
    restore = replaceOnce(
      replaceOnce(
        replaceOnce(restore, originalRestore, guardedRestore),
        ORIGINAL_EXTRACT,
        GUARDED_EXTRACT,
      ),
      ORIGINAL_RETURN,
      GUARDED_RETURN,
    );
  }
  const readerImport = 'import { readManagedTarFile } from "./nemoclaw-backup-archive.mjs";\n';
  if (!restore.includes(readerImport)) restore = readerImport + restore;
  function replaceRead(text: string, operation: string, file: string, indent: string) {
    const original = `await tar.${operation}({\n${indent}file: ${file},`;
    const guarded = original.replace(`tar.${operation}(`, `readManagedTarFile(tar.${operation},`);
    return text.includes(guarded) ? text : replaceOnce(text, original, guarded);
  }
  verify = replaceRead(verify, "t", "archivePath", "\t\t");
  verify = replaceRead(verify, "t", "params.archivePath", "\t\t");
  verify = replaceRead(verify, "x", "params.archivePath", "\t\t\t\t");
  restore = replaceRead(restore, "x", "archivePath", "\t\t");
  const inventoryFile = path.join(directory, "postinstall-inventory.json");
  const inventory: unknown = JSON.parse(fs.readFileSync(inventoryFile, "utf8"));
  if (
    !Array.isArray(inventory) ||
    !inventory.every((entry) => typeof entry === "string") ||
    !inventory.includes("dist/" + path.basename(verifyFile)) ||
    !inventory.includes("dist/" + path.basename(restoreFile))
  ) {
    throw new Error("OpenClaw backup chunks are absent from the native lifecycle inventory");
  }
  const artifacts = [
    ["managed-archive.mts", "nemoclaw-backup-archive.mjs"],
    ["validate-managed-archive.py", "validate-managed-archive.py"],
  ].map(([source, target]) => {
    const sourceFile = path.join(import.meta.dirname, source!);
    const targetFile = path.join(directory, target!);
    const expected = source!.endsWith(".mts")
      ? Buffer.from(stripTypeScriptTypes(fs.readFileSync(sourceFile, "utf8"), { mode: "strip" }))
      : fs.readFileSync(sourceFile);
    verifyArchiveArtifact(targetFile, expected);
    return { targetFile, target: target!, expected };
  });
  // Validate the full patch before changing the reviewed distribution.
  for (const { targetFile, expected, target } of artifacts) {
    publishArchiveArtifact(targetFile, expected);
    if (!inventory.includes("dist/" + target)) inventory.push("dist/" + target);
  }
  writeChunk(verifyFile, verify);
  writeChunk(restoreFile, restore);
  writeChunk(inventoryFile, JSON.stringify(inventory, null, 2) + "\n");
  return verifyPatched && restorePatched ? "already-patched" : "patched";
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    console.log(
      patchOpenClawBackupArchive(path.resolve(process.argv[2] ?? "."), process.argv[3] ?? ""),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
