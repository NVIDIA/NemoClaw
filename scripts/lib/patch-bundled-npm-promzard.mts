#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readJsonObject,
  requireRealDirectory,
  rewriteRegularFile,
} from "./bundled-npm-package.mts";

const ORIGINAL_SHA256 = "4d15120547acffc5d1d453e1630167677b9c2d732de4bacc33d902b5242710a0";
const PATCHED_SHA256 = "7f04d238f6aae0dd0c7b70a932b681ca16a9530f3b2eb2dcf73edf4816a41f48";
const ORIGINAL =
  "    const body = `(function(${Object.keys(this.#ctx).join(', ')}) { ${files[this.#file]}\\n })`\n    runInThisContext(body, this.#file).apply(this.#ctx, Object.values(this.#ctx))";
const PATCHED =
  "    const keys = Object.keys(this.#ctx)\n    // Context names are data, never function parameter expressions (GHSA-fc4x-77cm-c82f).\n    if (keys.some(key => !/^[$_\\p{ID_Start}][$_\\u200C\\u200D\\p{ID_Continue}]*(?![\\s\\S])/u.test(key))) {\n      throw new TypeError('Invalid promzard context property name')\n    }\n    const body = `(function(${keys.join(', ')}) { ${files[this.#file]}\\n })`\n    runInThisContext(body, this.#file).apply(this.#ctx, keys.map(key => this.#ctx[key]))";

/** Reject context names that can become executable parameter expressions. */
export function patchBundledNpmPromzard(npmDirectory: string): void {
  const npmRoot = requireRealDirectory(npmDirectory, "npm root");
  const npm = readJsonObject(join(npmRoot, "package.json"), "npm manifest");
  if (npm.name !== "npm" || !["12.0.2", "12.2.1"].includes(String(npm.version))) {
    throw new Error("Unreviewed npm version for promzard remediation");
  }
  const dependencies = requireRealDirectory(join(npmRoot, "node_modules"), "npm dependencies");
  const packageRoot = requireRealDirectory(join(dependencies, "promzard"), "npm promzard");
  const manifest = readJsonObject(join(packageRoot, "package.json"), "promzard manifest");
  if (
    manifest.name !== "promzard" ||
    manifest.version !== "4.0.0" ||
    manifest.main !== "lib/index.js"
  ) {
    throw new Error("Unreviewed promzard package identity");
  }
  const library = requireRealDirectory(join(packageRoot, "lib"), "promzard library");
  rewriteRegularFile(join(library, "index.js"), "promzard source", (source) => {
    const digest = createHash("sha256").update(source).digest("hex");
    if (digest === PATCHED_SHA256) return source;
    if (digest !== ORIGINAL_SHA256 || source.split(ORIGINAL).length !== 2) {
      throw new Error("Unreviewed promzard source; refusing to patch");
    }
    const patched = source.replace(ORIGINAL, PATCHED);
    if (createHash("sha256").update(patched).digest("hex") !== PATCHED_SHA256) {
      throw new Error("promzard remediation produced unexpected source");
    }
    return patched;
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--npm-root" || !args[1]) {
    throw new Error("Expected --npm-root <installed npm directory>");
  }
  patchBundledNpmPromzard(args[1]);
}
