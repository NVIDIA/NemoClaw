#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { patchOpenClawBackupArchive } from "./patch-openclaw-backup-archive.mts";
import { patchNpmArchiveIngress } from "./patch-npm-archive-ingress.mts";
import { managedTar8ForConsumer } from "./managed-tar8.mts";
import {
  migrateOpenClawTar8Callers,
  restoreOpenClawTar8Callers,
} from "./openclaw-tar8-migration.mts";
import {
  backupPrepareGuard,
  backupVerifyGuard,
  EMBEDDED_BACKUP_VERIFY_READ_GUARDS,
} from "./managed-backup-archive.mts";
import {
  TAR_FILE_GUARD,
  WORKER_EXTRACT_GUARD,
  WORKER_MANIFEST_GUARD,
} from "./managed-worker-archive.mts";

const reviewedManifestBodies = new Set([
  "41e31088db713b8a295bc9e80d12bffaf076a71786370463d91898e249795aa8",
  "6c50258d0ad8b12f51a961b48ea8570d68a7506b2f10a8de27ee937a97d68bd3",
  "6a5f232eeab9a49183159a8866809306bdad6bc43173c0e8e1c9ad739b26c1aa",
  "46192c6b9f96bf59325dfcfdabe4efe4fb8ab9a91094650a7dcfc180ce6abf21",
]);

function apply(source: string, edit: readonly [string, string]): string {
  const [before, after] = edit;
  if (source.includes(after)) return source;
  if (source.split(before).length !== 2) throw new Error("OpenClaw archive ingress has drifted");
  return source.replace(before, after);
}

export function patchOpenClawArchiveIngress(dist: string, version: string): void {
  if (!["2026.9.5", "2026.9.7", "2026.10.5"].includes(version))
    throw new Error("Unreviewed OpenClaw archive ingress version");
  const tar8 = managedTar8ForConsumer(path.resolve(dist, ".."));
  const names = fs.readdirSync(dist).filter((name) => /^worker-bundle-archive-.*\.mjs$/.test(name));
  if (names.length !== 1) throw new Error("Expected one reviewed worker archive module");
  if (version === "2026.9.7") names.push("package-update-activation-recovery.mjs");
  if (version !== "2026.10.5") names.push("worker/worker.mjs");
  if (version === "2026.9.7") names.push("worker/sqlite-store.worker.mjs");
  const changes = names.map((name) => {
    const filename = path.join(dist, name);
    let original = fs.readFileSync(filename, "utf8");
    if (tar8) original = restoreOpenClawTar8Callers(original, tar8);
    for (const [before, after] of [WORKER_EXTRACT_GUARD, WORKER_MANIFEST_GUARD])
      original = original.replace(after, before);
    const start = original.indexOf(WORKER_MANIFEST_GUARD[0]);
    const pretty = original.slice(start, start + 100).includes("\n");
    const readBound: readonly [string, string] = pretty
      ? ["highWaterMark: 16777216", "highWaterMark: 4096"]
      : ["highWaterMark:16777216", "highWaterMark:4096"];
    const minified = original
      .slice(start)
      .match(/\}\)\.toSorted\(\([\w$]+,[\w$]+\)=>[\w$]+\([\w$]+\.path,[\w$]+\.path\)\)\}/);
    const end = pretty
      ? original.indexOf("\n}", start) + 2
      : start + (minified?.index ?? 0) + (minified?.[0].length ?? 0);
    // Restore only this known edit within the selected function before hashing.
    const nativeBody = original.slice(start, end).replace(readBound[1], readBound[0]);
    if (
      start < 0 ||
      end < 2 ||
      !reviewedManifestBodies.has(createHash("sha256").update(nativeBody).digest("hex"))
    )
      throw new Error(`Unreviewed worker manifest reader: ${name}`);
    let updated = original.slice(0, start) + apply(nativeBody, readBound) + original.slice(end);
    updated = apply(updated, WORKER_MANIFEST_GUARD);
    if (name.startsWith("worker-bundle-archive-")) {
      updated = apply(updated, WORKER_EXTRACT_GUARD);
      updated = apply(updated, [
        "\t\tfile: params.tarballPath,",
        "\t\tfile: params.tarballPath,\n\t\tmaxReadSize: 4096,",
      ]);
    } else if (name.startsWith("worker/")) {
      updated = apply(
        updated,
        backupPrepareGuard(version === "2026.9.5" ? "resolveUserPath$1" : "resolveUserPath"),
      );
      updated = apply(
        updated,
        backupVerifyGuard(
          version === "2026.9.5"
            ? "async function verifyBackupArchive(Ot){return(await prepareBackupArchive(Ot)).result}"
            : "async function verifyBackupArchive(Ot,Kt=[]){return(await prepareBackupArchive(Ot,Kt)).result}",
        ),
      );
      for (const bound of EMBEDDED_BACKUP_VERIFY_READ_GUARDS) updated = apply(updated, bound);
      const call =
        version === "2026.9.5"
          ? "await So({cwd:Ln,file:Pn,preservePaths:!1,strict:!0,strip:1})"
          : "await So({cwd:Fn,file:kn,preservePaths:!1,strict:!0,strip:1})";
      updated = apply(updated, [call, call.replace("await So(", "await nemoclawTarFile(So,")]);
    } else {
      updated = apply(updated, backupPrepareGuard("resolveUserPath"));
      for (const [indent, expression] of [
        ["\t\t", "archivePath"],
        ["\t\t", "params.archivePath"],
        ["\t\t\t\t", "params.archivePath"],
      ]) {
        const before = `\n${indent}file: ${expression},`;
        updated = apply(updated, [before, `${before}\n${indent}maxReadSize: 4096,`]);
      }
      updated = apply(
        updated,
        backupVerifyGuard(
          "async function verifyBackupArchive(archive, requiredSnapshots = []) {\n\treturn (await prepareBackupArchive(archive, requiredSnapshots)).result;\n}",
        ),
      );
      const call = "await So({\n\t\t\tcwd: extractedRoot,\n\t\t\tfile: packedTarballPath,";
      updated = apply(updated, [call, call.replace("await So(", "await nemoclawTarFile(So,")]);
    }
    return { filename, updated: tar8 ? migrateOpenClawTar8Callers(updated, tar8) : updated };
  });
  const fileConsumers = fs
    .readdirSync(dist)
    .filter(
      (name) =>
        /^claws-cli\.project-.*\.mjs$/.test(name) ||
        (version === "2026.9.5" &&
          /^bootstrap-.*\.mjs$/.test(name) &&
          fs
            .readFileSync(path.join(dist, name), "utf8")
            .includes("async function verifyPublishedNpmRelease(")),
    );
  if (fileConsumers.length !== (version === "2026.9.5" ? 2 : 1))
    throw new Error("OpenClaw file archive consumers have drifted");
  for (const name of fileConsumers) {
    const filename = path.join(dist, name);
    let updated = fs.readFileSync(filename, "utf8");
    if (!updated.includes(TAR_FILE_GUARD)) updated += "\n" + TAR_FILE_GUARD;
    for (const operation of name.startsWith("bootstrap-") ? ["extract"] : ["x", "t"])
      updated = apply(updated, [
        `await tar.${operation}({`,
        `await nemoclawTarFile(tar.${operation},{`,
      ]);
    changes.push({ filename, updated });
  }
  if (tar8) {
    for (const name of fs
      .readdirSync(dist)
      .filter(
        (name) =>
          /^node-bootstrap-artifact-.*\.mjs$/u.test(name) ||
          (version !== "2026.10.5" && /^backup-verify-.*\.mjs$/u.test(name)),
      )) {
      const filename = path.join(dist, name);
      const original = fs.readFileSync(filename, "utf8");
      if (
        !original.includes("async function prepareNodeBootstrapArtifact(") &&
        !original.includes("async function extractManifest(")
      )
        continue;
      changes.push({ filename, updated: migrateOpenClawTar8Callers(original, tar8) });
    }
  }
  for (const { filename, updated } of changes) fs.writeFileSync(filename, updated);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const dist = path.resolve(process.argv[2] ?? ".");
  const version = process.argv[3] ?? "";
  // Current top-level backup commands belong to openclaw-backup/patch.py.
  // Its reviewed module digests must see the original distribution bytes.
  if (version !== "2026.10.5") patchOpenClawBackupArchive(dist, version);
  if (version !== "2026.9.5")
    patchNpmArchiveIngress(path.resolve(fs.realpathSync(dist), "../../npm"));
  patchOpenClawArchiveIngress(dist, version);
}
