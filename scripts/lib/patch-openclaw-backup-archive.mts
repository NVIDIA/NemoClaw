#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const IMPORT = 'import { stageBackupArchive } from "./nemoclaw-backup-archive.mjs";\n';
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
\tconst staged = await stageBackupArchive(originalPath);
\ttry {
\t\tconst prepared = await verifyResolvedBackupArchive(staged.archivePath, requiredSnapshots);
\t\treturn { ...prepared, result: { ...prepared.result, archivePath: originalPath }, validatedArchivePath: staged.archivePath, dispose: staged.dispose };
\t} catch (error) {
\t\tawait staged.dispose();
\t\tthrow error;
\t}
}`;
const ORIGINAL_VERIFY = "return (await prepareBackupArchive(archive, requiredSnapshots)).result;";
const GUARDED_VERIFY = `const prepared = await prepareBackupArchive(archive, requiredSnapshots);
\ttry { return prepared.result; } finally { await prepared.dispose(); }`;
const ORIGINAL_RESTORE_PREPARE =
  "const { result: verified, hardlinkTargets, symbolicLinks, regularFileExtractionBytes } = await prepareBackupArchive(options.archive);";
const GUARDED_RESTORE_PREPARE = `const prepared = await prepareBackupArchive(options.archive);
\ttry {
\tconst { result: verified, hardlinkTargets, symbolicLinks, regularFileExtractionBytes } = prepared;`;
const ORIGINAL_EXTRACT =
  "await extractBackupArchive(verified.archivePath, targetPath, hardlinkTargets,";
const GUARDED_EXTRACT =
  "await extractBackupArchive(prepared.validatedArchivePath, targetPath, hardlinkTargets,";
const ORIGINAL_RETURN =
  "\tif (options.json) writeRuntimeJson(runtime, result);\n\telse runtime.log(formatRestoreResult(result));\n\treturn result;\n}";
const GUARDED_RETURN =
  "\tif (options.json) writeRuntimeJson(runtime, result);\n\telse runtime.log(formatRestoreResult(result));\n\treturn result;\n\t} finally { await prepared.dispose(); }\n}";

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

export function patchOpenClawBackupArchive(
  directory: string,
  version: string,
): "patched" | "already-patched" {
  if (!["2026.9.5", "2026.9.7", "2026.10.5"].includes(version))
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
  const patched = verify.includes(MARKER);
  if (patched) {
    if (
      !verify.includes(IMPORT) ||
      !verify.includes(GUARDED_PREPARE) ||
      !verify.includes(guardedVerify) ||
      !restore.includes(guardedRestore) ||
      !restore.includes(GUARDED_EXTRACT) ||
      !restore.includes(GUARDED_RETURN)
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
    if (fs.existsSync(targetFile)) {
      if (!fs.lstatSync(targetFile).isFile() || !fs.readFileSync(targetFile).equals(expected)) {
        throw new Error("Installed backup archive validator has drifted");
      }
    }
    return { targetFile, target: target!, expected };
  });
  // Validate the full patch before changing the reviewed distribution.
  fs.writeFileSync(verifyFile, verify);
  fs.writeFileSync(restoreFile, restore);
  for (const { targetFile, expected, target } of artifacts) {
    if (!fs.existsSync(targetFile))
      fs.writeFileSync(targetFile, expected, { flag: "wx", mode: 0o444 });
    fs.chmodSync(targetFile, 0o444);
    if (!inventory.includes("dist/" + target)) inventory.push("dist/" + target);
  }
  fs.writeFileSync(inventoryFile, JSON.stringify(inventory, null, 2) + "\n");
  return patched ? "already-patched" : "patched";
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
