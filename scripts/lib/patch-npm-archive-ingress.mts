#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";
import { publishArchiveArtifact, verifyArchiveArtifact } from "./managed-archive.mts";

type Edit = readonly [string, string];
const MARKER = "// nemoclaw: validate complete archive before node-tar\n";
const PACOTE_EXTRACT = `  async extract (dest) {
    await this.#mkdir(dest)
    return this.tarballStream((tarball) => this.#extract(dest, tarball))
  }`;
const GUARDED_EXTRACT = `  async extract (dest) {
    return withArchiveBudget(() => this.tarballStream(async (tarball) => {
      const staged = await stageArchiveStream(tarball, 'package').catch(error => {
        if (error.archiveFailure === 'gzip-decoding') error.code = 'Z_DATA_ERROR'
        error.message = 'Managed package ' + (this.spec.name || this.spec.type) + ': ' + error.message
        throw error
      })
      return withArchiveCleanup({ ...staged, applied: true }, async () => {
        return withArchiveAllocation(staged.inventory.entryCount * 4096 + staged.inventory.metadataBytes * 4, () =>
          extractManagedPackage(dest, () => getContents({ path: dest, depth: 1 }), directory => this.#extract(directory, staged.archivePath)))
      })
    }))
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
            await readManagedTarFile(tar.extract, { file: staged.archivePath, strip: 1, filter: isValid, onwarn, cwd: tarExtractDir })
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
              await readManagedTarFile(tar.extract, { file: staged.archivePath, strip: 1, cwd: tarExtractDir, filter: isValid, onwarn })
            })`;

const plans: { file: string; sha256: string; edits: Edit[] }[] = [
  {
    file: "node_modules/pacote/lib/fetcher.js",
    sha256: "b7d5a642322323017f778d113729a87dd340d4155bab90c44089b8b0ffced486",
    edits: [
      [
        "const tar = require('tar')",
        "const tar = require('tar')\nconst { stageArchiveStream, withArchiveCleanup, readManagedTar, withArchiveBudget, withArchiveAllocation, extractManagedPackage, collectManagedArchive } = require('../../../lib/nemoclaw-archive.mjs')",
      ],
      [PACOTE_EXTRACT, GUARDED_EXTRACT],
      ["stream => stream.concat().then(data", "stream => collectManagedArchive(stream).then(data"],
      [
        "      tarball.on('error', er => reject(er))\n    })\n\n    tarball.pipe(extractor)\n    return p",
        "    })\n    return Promise.all([p, readManagedTar(tarball, extractor)]).then(([result]) => result)",
      ],
    ],
  },
  {
    file: "lib/utils/tar.js",
    sha256: "4e2b3f4dd2d35e3eb31fe27c91ca89798e832aa813db946c8773fffab50ceae6",
    edits: [
      [
        "const tar = require('tar')",
        "const tar = require('tar')\nconst { withArchiveBudget, withArchiveSnapshot, readManagedTar } = require('../nemoclaw-archive.mjs')",
      ],
      [
        "const getContents = async (manifest, tarball) => {",
        "const getContents = async (manifest, tarball) => withArchiveBudget(() => {\n  const integrity = ssri.fromData(tarball, { algorithms: ['sha1', 'sha512'] })\n  return withArchiveSnapshot(tarball, async (file) => {",
      ],
      [
        "  stream.end(tarball)\n\n  const integrity = ssri.fromData(tarball, {\n    algorithms: ['sha1', 'sha512'],\n  })",
        "  await readManagedTar(file, stream)",
      ],
      [
        "\n}\n\nmodule.exports = { logTar, getContents }",
        "\n  })\n})\n\nmodule.exports = { logTar, getContents }",
      ],
    ],
  },
  {
    file: "node_modules/libnpmdiff/lib/untar.js",
    sha256: "945beeab5e36f3f0097570fb52767e51b1dd0fb5b214c32ac3028f71ea37a9f2",
    edits: [
      [
        "const tar = require('tar')",
        "const tar = require('tar')\nconst { withArchiveSnapshot, withArchiveBudget, reserveArchiveBytes, finishArchiveAllocation, readManagedTar } = require('../../../lib/nemoclaw-archive.mjs')",
      ],
      [
        "const untar = ({ files, refs }, { filterFiles, item, prefix }) => {",
        "const untar = async ({ files, refs }, { filterFiles, item, prefix }) => withArchiveSnapshot(item, async (file) => {",
      ],
      ["  tar.list({", "  const stream = tar.list({"],
      [
        "    .on('error', /* istanbul ignore next */ e => {\n      throw e\n    })\n    .end(item)\n}",
        "  await readManagedTar(file, stream)\n})",
      ],
      [
        "        files.add(key)",
        "        try { reserveArchiveBytes(entry.size * 6 + key.length * 4 + 2048) } catch (error) { stream.abort(error); return false }\n        files.add(key)",
      ],
      [
        "content = entry.concat()",
        "content = entry.concat().then(data => { finishArchiveAllocation(data.length); return data })",
      ],
      [
        "module.exports = readTarballs",
        "module.exports = (...args) => withArchiveBudget(() => readTarballs(...args))",
      ],
      ["    untar({", "    await untar({"],
    ],
  },
  {
    file: "node_modules/libnpmdiff/lib/index.js",
    sha256: "8762e2f0ad5d12e9e0cd2f9d00a3e93451a1f27b38d1b8e72848126c7018fabd",
    edits: [
      ["await Promise.all(specs.map", "await settleArchiveInputs(specs.map"],
      ["const [a, b] = await Promise.all([", "const [a, b] = await settleArchiveInputs(["],
      [
        "module.exports = diff",
        "const { withArchiveBudget, settleArchiveInputs } = require('../../../lib/nemoclaw-archive.mjs')\nmodule.exports = (...args) => withArchiveBudget(() => diff(...args))",
      ],
    ],
  },
  {
    file: "node_modules/libnpmdiff/lib/tarball.js",
    sha256: "fb5db8efd2c8c708ab556ceeaa808083032b6ef6a4f86e843c9aef3e55e0a2a7",
    edits: [
      [
        "const tar = require('tar')",
        "const tar = require('tar')\nconst { collectManagedArchive } = require('../../../lib/nemoclaw-archive.mjs')",
      ],
      [
        "tar.c(tarCreateOptions(manifest), files).concat()",
        "collectManagedArchive(tar.c(tarCreateOptions(manifest), files))",
      ],
    ],
  },
  {
    file: "lib/commands/stage/download.js",
    sha256: "2db24308b3221cb1a0260c654961727c648c4490d8910c0c10c1f4c24e0546c5",
    edits: [
      [
        "const tar = require('tar')",
        "const tar = require('tar')\nconst { collectManagedArchive, withArchiveBudget, withArchiveSnapshot, readManagedTar, reserveArchiveBytes, finishArchiveAllocation } = require('../../nemoclaw-archive.mjs')",
      ],
      [
        "  async exec (args) {",
        "  exec (args) { return withArchiveBudget(() => this.download(args)) }\n  async download (args) {",
      ],
      ["Buffer.from(await res.arrayBuffer())", "await collectManagedArchive(res.body)"],
      [
        "          const chunks = []",
        "          try { reserveArchiveBytes(entry.size * 6 + 2048) } catch (error) { stream.abort(error); return }\n          const chunks = []",
      ],
      [
        "manifestJson = JSON.parse(Buffer.concat(chunks).toString())",
        "manifestJson = JSON.parse(Buffer.concat(chunks).toString())\n            finishArchiveAllocation(entry.size * 6 + 2048)",
      ],
      [
        "    stream.end(tarballData)",
        "    await withArchiveSnapshot(tarballData, file => readManagedTar(file, stream))",
      ],
    ],
  },
  {
    file: "node_modules/node-gyp/lib/install.js",
    sha256: "f0a0017fec48692a8eb8922b6eaff8d12f4a4eb1af4e42f23efa3e8797dff2c3",
    edits: [
      [
        "const tar = require('tar')",
        "const tar = require('tar')\nconst { stageBackupArchive, archiveByteLimit, withArchiveCleanup, readManagedTarFile } = require('../../../lib/nemoclaw-archive.mjs')",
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
  const changes = plans.map(({ file, sha256, edits }) => {
    const filename = path.join(root, file);
    const current = fs.readFileSync(filename, "utf8");
    let original = current;
    if (current.startsWith(MARKER)) {
      original = current.slice(MARKER.length);
      for (const [before, after] of [...edits].reverse())
        original = replaceOnce(original, after, before);
    }
    if (createHash("sha256").update(original).digest("hex") !== sha256)
      throw new Error(`Unreviewed npm archive caller: ${file}`);
    let updated = original;
    for (const [before, after] of edits) updated = replaceOnce(updated, before, after);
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  patchNpmArchiveIngress(path.resolve(process.argv[2] ?? "."));
}
