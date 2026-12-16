// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

type Edit = readonly [string, string];

/** Applied after the caller's native source identity and archive guards are verified. */
export const NPM_TAR8_EDITS: Readonly<Record<string, readonly Edit[]>> = {
  "node_modules/pacote/lib/util/tar-create-options.js": [
    ["  cwd: manifest._resolved,", "  cwd: manifest._resolved,\n  strict: true,"],
  ],
  "node_modules/pacote/lib/fetcher.js": [
    [
      `  #extract (dest, tarball) {
    const extractor = tar.x(this.#tarxOptions({ cwd: dest }))
    const p = new Promise((resolve, reject) => {
      extractor.on('end', () => {
        resolve({
          resolved: this.resolved,
          integrity: this.integrity && String(this.integrity),
          from: this.from,
        })
      })

      extractor.on('error', er => {
        log.warn('tar', er.message)
        log.silly('tar', er)
        reject(er)
      })

      tarball.on('error', er => reject(er))
    })

    tarball.pipe(extractor)
    return p
  }`,
      `  async #extract (dest, tarball) {
    try {
      await tar.x({ ...this.#tarxOptions({ cwd: dest }), input: tarball })
      return {
        resolved: this.resolved,
        integrity: this.integrity && String(this.integrity),
        from: this.from,
      }
    } catch (er) {
      log.warn('tar', er.message)
      log.silly('tar', er)
      throw er
    }
  }`,
    ],
  ],
  "lib/utils/tar.js": [
    ["const stream = tar.t({", "await tar.t({\n    input: tarball,"],
    ["  stream.end(tarball)\n", "  // The awaited listing has delivered every entry.\n"],
  ],
  "node_modules/libnpmdiff/lib/untar.js": [
    [
      "const untar = ({ files, refs }, { filterFiles, item, prefix }) => {",
      "const untar = async ({ files, refs }, { filterFiles, item, prefix }) => {",
    ],
    [
      "  tar.list({\n    filter: (path, entry) => {",
      "  await tar.list({\n    input: item,\n    onEntry: async (entry) => {\n      const path = entry.path",
    ],
    ["content = entry.concat()", "content = Buffer.from(await entry.bytes())"],
    [
      "  })\n    .on('error', /* istanbul ignore next */ e => {\n      throw e\n    })\n    .end(item)",
      "  }) // Parsing errors reject the awaited listing.",
    ],
    ["    untar({\n", "    await untar({\n"],
  ],
  "node_modules/pacote/lib/dir.js": [
    [
      "const source = tar.c(options, files)",
      "const source = require('node:stream').Readable.fromWeb(tar.c(options, files))",
    ],
    [
      `        entry.absolute = strippedPath
        entry.stat.size = size
        entry.stat.nlink = 1`,
      `        entry.body = Buffer.from(stripped)
        entry.size = size
        entry.type = 'File'
        entry.linkpath = undefined`,
    ],
  ],
  "node_modules/libnpmdiff/lib/tarball.js": [
    [
      "tar.c(tarCreateOptions(manifest), files).concat()",
      "new Response(tar.c(tarCreateOptions(manifest), files)).arrayBuffer().then(bytes => Buffer.from(bytes))",
    ],
  ],
  "lib/commands/stage/download.js": [
    [
      "    const stream = tar.t({\n      onentry (entry) {",
      "    await tar.t({\n      input: validateArchiveBuffer(tarballData, 'package'),\n      async onEntry (entry) {",
    ],
    [
      `          const chunks = []
          entry.on('data', c => chunks.push(c))
          entry.on('end', () => {
            manifestJson = JSON.parse(Buffer.concat(chunks).toString())
          })
        } else {
          entry.resume()`,
      "          manifestJson = JSON.parse(await entry.text())",
    ],
    [
      "    // node-tar uses Minipass which processes synchronously on .end()\n    stream.end(tarballData)\n",
      "    // The awaited listing has consumed the manifest body.\n",
    ],
    [
      "const tar = require('tar')",
      "const tar = require('tar')\nconst { validateArchiveBuffer } = require('../../nemoclaw-archive.mjs')",
    ],
  ],
};

export const NPM_TAR8_ADDITIONAL_CALLERS = [
  {
    file: "node_modules/pacote/lib/util/tar-create-options.js",
    sha256: "87c387d44fea5d1aaef41decd6896e19c45a8a8dfd560334777db2f2cf02a840",
    edits: [],
  },
  {
    file: "node_modules/pacote/lib/dir.js",
    sha256: "8ac1c50bdb3a74d6c3e3730185b681fe3f474b3e907cc0614b905338c3b55339",
    edits: [],
  },
  {
    file: "node_modules/libnpmdiff/lib/tarball.js",
    sha256: "fb5db8efd2c8c708ab556ceeaa808083032b6ef6a4f86e843c9aef3e55e0a2a7",
    edits: [],
  },
  {
    file: "lib/commands/stage/download.js",
    sha256: "2db24308b3221cb1a0260c654961727c648c4490d8910c0c10c1f4c24e0546c5",
    edits: [],
  },
] as const;

export function migrateNpmTar8Caller(file: string, source: string): string {
  for (const [before, after] of NPM_TAR8_EDITS[file] ?? []) {
    if (source.split(before).length !== 2) throw new Error(`npm tar 8 caller has drifted: ${file}`);
    source = source.replace(before, after);
  }
  return source;
}

export function restoreNpmTar8Caller(file: string, source: string): string {
  for (const [before, after] of [...(NPM_TAR8_EDITS[file] ?? [])].reverse()) {
    if (source.split(after).length !== 2) throw new Error(`npm tar 8 caller has drifted: ${file}`);
    source = source.replace(after, before);
  }
  return source;
}
