#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";
import { publishArchiveArtifact, verifyArchiveArtifact } from "./managed-archive.mts";
import {
  migrateNpmTar8Caller,
  restoreNpmTar8Caller,
  NPM_TAR8_ADDITIONAL_CALLERS,
} from "./npm-tar8-migration.mts";
import { MANAGED_TAR_VERSION } from "./managed-tar8.mts";

type Edit = readonly [string, string];
const MARKER = "// nemoclaw: validate complete archive before node-tar\n";
const TAR8_MARKER = "// nemoclaw: tar 8.1.0 API migration\n";
const PACOTE_EXTRACT = `  async extract (dest) {
    await this.#mkdir(dest)
    return this.tarballStream((tarball) => this.#extract(dest, tarball))
  }`;
const GUARDED_EXTRACT = `  async extract (dest) {
    return this.tarballStream(async (tarball) => {
      const staged = await stageArchiveStream(tarball, 'package').catch(error => {
        if (error.archiveFailure === 'gzip-decoding') error.code = 'Z_DATA_ERROR'
        error.message = 'Managed package ' + (this.spec.name || this.spec.type) + ': ' + error.message
        throw error
      })
      return withArchiveCleanup(staged, async () => {
        await this.#mkdir(dest)
        const reader = require('node:fs').createReadStream(staged.archivePath, { highWaterMark: 4096 })
        try { return await this.#extract(dest, reader) } finally { reader.destroy() }
      })
    })
  }`;
const LOCAL_HEADERS = `          await tar.extract({
            file: tarPath,
            strip: 1,
            filter: isValid,
            onwarn,
            cwd: tarExtractDir
          })`;
const GUARDED_LOCAL_HEADERS = `          const staged = await stageBackupArchive(tarPath, 'headers')
          await withArchiveCleanup(staged, async () => {
            await tar.extract({ file: staged.archivePath, maxReadSize: 4096, strip: 1, filter: isValid, onwarn, cwd: tarExtractDir })
          })`;
const REMOTE_HEADERS = `              tar.extract({
                strip: 1,
                cwd: tarExtractDir,
                filter: isValid,
                onwarn
              })
            )`;
const GUARDED_REMOTE_HEADERS = `              archiveByteLimit(),
              createWriteStream(path.join(tarExtractDir, '.headers-download.tgz'), { flags: 'wx', mode: 0o600 }),
              { signal: AbortSignal.timeout(125000) }
            )
            await downloadShasums()
            const archiveName = path.basename(release.tarballUrl).trim()
            if (!expectShasums[archiveName] || contentShasums[archiveName] !== expectShasums[archiveName]) {
              throw new Error('Node header archive checksum mismatch')
            }
            const staged = await stageBackupArchive(path.join(tarExtractDir, '.headers-download.tgz'), 'headers')
            await withArchiveCleanup(staged, async () => {
              await fs.unlink(path.join(tarExtractDir, '.headers-download.tgz'))
              await tar.extract({ file: staged.archivePath, maxReadSize: 4096, strip: 1, cwd: tarExtractDir, filter: isValid, onwarn })
            })`;

const plans: { file: string; sha256: string; edits: Edit[] }[] = [
  {
    file: "node_modules/pacote/lib/fetcher.js",
    sha256: "b7d5a642322323017f778d113729a87dd340d4155bab90c44089b8b0ffced486",
    edits: [
      [
        "const tar = require('tar')",
        "const tar = require('tar')\nconst { stageArchiveStream, withArchiveCleanup } = require('../../../lib/nemoclaw-archive.mjs')",
      ],
      [PACOTE_EXTRACT, GUARDED_EXTRACT],
    ],
  },
  {
    file: "node_modules/libnpmdiff/lib/index.js",
    sha256: "8762e2f0ad5d12e9e0cd2f9d00a3e93451a1f27b38d1b8e72848126c7018fabd",
    edits: [
      [
        "const diff = async (specs, opts = {}) => {",
        `const finishArchiveReads = async reads => {
  const results = await Promise.allSettled(reads.map(async read => read()))
  const failure = results.find(result => result.status === 'rejected')
  if (failure) throw failure.reason
  return results.map(result => result.value)
}

const diff = async (specs, opts = {}) => {`,
      ],
      [
        "await Promise.all(specs.map(spec => pacote.manifest(spec, {",
        "await finishArchiveReads(specs.map(spec => () => pacote.manifest(spec, {",
      ],
      ["= await Promise.all([", "= await finishArchiveReads(["],
      ["    getTarball(aManifest, opts),", "    () => getTarball(aManifest, opts),"],
      ["    getTarball(bManifest, opts),", "    () => getTarball(bManifest, opts),"],
    ],
  },
  {
    file: "lib/utils/tar.js",
    sha256: "4e2b3f4dd2d35e3eb31fe27c91ca89798e832aa813db946c8773fffab50ceae6",
    edits: [
      [
        "const tar = require('tar')",
        "const tar = require('tar')\nconst { validateArchiveBuffer } = require('../nemoclaw-archive.mjs')",
      ],
      [
        "const getContents = async (manifest, tarball) => {",
        "const getContents = async (manifest, tarball) => {\n  tarball = validateArchiveBuffer(tarball, 'package')",
      ],
    ],
  },
  {
    file: "node_modules/libnpmdiff/lib/untar.js",
    sha256: "945beeab5e36f3f0097570fb52767e51b1dd0fb5b214c32ac3028f71ea37a9f2",
    edits: [
      [
        "const tar = require('tar')",
        "const tar = require('tar')\nconst { validateArchiveBuffer } = require('../../../lib/nemoclaw-archive.mjs')",
      ],
      [
        "const untar = ({ files, refs }, { filterFiles, item, prefix }) => {",
        "const untar = ({ files, refs }, { filterFiles, item, prefix }) => {\n  item = validateArchiveBuffer(item, 'package')",
      ],
    ],
  },
  {
    file: "node_modules/node-gyp/lib/install.js",
    sha256: "f0a0017fec48692a8eb8922b6eaff8d12f4a4eb1af4e42f23efa3e8797dff2c3",
    edits: [
      [
        "const tar = require('tar')",
        "const tar = require('tar')\nconst { stageBackupArchive, archiveByteLimit, withArchiveCleanup } = require('../../../lib/nemoclaw-archive.mjs')",
      ],
      [
        "const devDir = path.resolve(gyp.devDir, release.versionDir)",
        "const devDir = path.resolve(gyp.devDir, release.versionDir)\n  let rollbackRequired = false",
      ],
      [
        "    log.verbose('ensuring devDir is created', devDir)\n\n    // first create the dir for the node dev files\n    try {\n      const created = await fs.mkdir(devDir, { recursive: true })\n\n      if (created) {\n        log.verbose('created devDir', created)\n      }\n    } catch (err) {\n      if (err.code === 'EACCES') {\n        return eaccesFallback(err)\n      }\n\n      throw err\n    }\n\n",
        "    // nemoclaw: publish headers only after complete validation\n",
      ],
      [
        "      await copyDirectory(tarExtractDir, devDir)",
        "      try { await fs.mkdir(devDir, { recursive: true }) } catch (error) {\n        if (error.code === 'EACCES') return eaccesFallback(error)\n        throw error\n      }\n      rollbackRequired = true\n      await copyDirectory(tarExtractDir, devDir)",
      ],
      [
        "    await gyp.commands.remove([release.versionDir])",
        "    if (rollbackRequired) await gyp.commands.remove([release.versionDir])",
      ],
      [LOCAL_HEADERS, GUARDED_LOCAL_HEADERS],
      [REMOTE_HEADERS, GUARDED_REMOTE_HEADERS],
      [
        "...(!tarPath || win ? [downloadShasums()] : [])",
        "...((!tarPath || win) && !Object.keys(expectShasums).length ? [downloadShasums()] : [])",
      ],
    ],
  },
];

function replaceOnce(source: string, before: string, after: string): string {
  if (source.split(before).length !== 2) throw new Error("Reviewed npm archive caller has drifted");
  return source.replace(before, after);
}

export function patchNpmArchiveIngress(root: string): void {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  if (manifest.name !== "npm" || !["12.0.2", "12.2.1"].includes(manifest.version))
    throw new Error("Unreviewed npm archive ingress version");
  const tarManifest = path.join(root, "node_modules/tar/package.json");
  const hasTarManifest = fs.existsSync(tarManifest);
  const tarVersion: unknown = hasTarManifest
    ? JSON.parse(fs.readFileSync(tarManifest, "utf8")).version
    : undefined;
  if (
    hasTarManifest &&
    (typeof tarVersion !== "string" ||
      (!/^7\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tarVersion) && tarVersion !== MANAGED_TAR_VERSION))
  )
    throw new Error("Unreviewed npm tar archive ingress version");
  const tar8 = tarVersion === MANAGED_TAR_VERSION;
  if (tar8) {
    const originalRange = manifest.version === "12.0.2" ? "^7.5.19" : "^7.5.22";
    if (![originalRange, MANAGED_TAR_VERSION].includes(manifest.dependencies?.tar))
      throw new Error("npm tar dependency declaration has drifted");
    if (
      manifest.overrides !== undefined &&
      (!manifest.overrides ||
        typeof manifest.overrides !== "object" ||
        Array.isArray(manifest.overrides))
    )
      throw new Error("npm dependency overrides have drifted");
    if (manifest.overrides?.tar !== undefined && manifest.overrides.tar !== MANAGED_TAR_VERSION)
      throw new Error("npm tar dependency override has drifted");
  }
  const selectedPlans = tar8 ? [...plans, ...NPM_TAR8_ADDITIONAL_CALLERS] : plans;
  const changes = selectedPlans.map(({ file, sha256, edits }) => {
    const filename = path.join(root, file);
    const current = fs.readFileSync(filename, "utf8");
    let original = current;
    if (current.startsWith(MARKER)) {
      original = current.slice(MARKER.length);
      if (original.startsWith(TAR8_MARKER)) {
        if (!tar8) throw new Error("Cannot restore tar 7 after migrating npm callers");
        original = restoreNpmTar8Caller(file, original.slice(TAR8_MARKER.length));
      }
      for (const [before, after] of [...edits].reverse())
        original = replaceOnce(original, after, before);
    }
    if (createHash("sha256").update(original).digest("hex") !== sha256)
      throw new Error(`Unreviewed npm archive caller: ${file}`);
    let updated = original;
    for (const [before, after] of edits) updated = replaceOnce(updated, before, after);
    if (tar8) updated = TAR8_MARKER + migrateNpmTar8Caller(file, updated);
    return { filename, updated: MARKER + updated };
  });
  const artifacts = [
    {
      filename: path.join(root, "lib/nemoclaw-archive.mjs"),
      bytes: Buffer.from(
        stripTypeScriptTypes(
          fs.readFileSync(path.join(import.meta.dirname, "managed-archive.mts"), "utf8"),
          { mode: "strip" },
        ),
      ),
    },
    {
      filename: path.join(root, "lib/validate-managed-archive.py"),
      bytes: fs.readFileSync(path.join(import.meta.dirname, "validate-managed-archive.py")),
    },
  ];
  for (const { filename, bytes } of artifacts) {
    verifyArchiveArtifact(filename, bytes);
  }
  for (const { filename, bytes } of artifacts) {
    publishArchiveArtifact(filename, bytes);
  }
  for (const { filename, updated } of changes) fs.writeFileSync(filename, updated);
  if (tar8) {
    manifest.dependencies.tar = MANAGED_TAR_VERSION;
    manifest.overrides = { ...manifest.overrides, tar: MANAGED_TAR_VERSION };
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  patchNpmArchiveIngress(path.resolve(process.argv[2] ?? "."));
}
