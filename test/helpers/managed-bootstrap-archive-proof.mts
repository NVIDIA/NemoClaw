// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { archive, linkDepthEntries } from "./backup-archive-fixture.ts";

export async function qualifyBootstrap(
  version: string,
  scratch: string,
  workerPaths: string[],
  hashManifest: (entries: { path: string; mode: number; size: number; sha256: string }[]) => string,
  verifyRelease: (options: { version: string; bundleHash: string }) => Promise<string>,
) {
  const bad = gzipSync(archive(linkDepthEntries(65, "gnu")));
  const paths = [...workerPaths].sort();
  const body = Buffer.from("clean worker\n");
  const bundleHash = hashManifest(
    paths.map((p) => ({
      path: p,
      mode: 0o700,
      size: body.length,
      sha256: createHash("sha256").update(body).digest("hex"),
    })),
  );
  const clean = gzipSync(archive(paths.map((p) => ({ name: "package/dist/worker/" + p, body }))));
  // Compiled releases can inline the command runner. Provide the same
  // offline supplier on PATH for those copies and assert it actually ran.
  const bin = await fs.mkdtemp(path.join(scratch, "npm-supplier-"));
  const originalPath = process.env.PATH;
  const offline = process.env.npm_config_offline;
  try {
    process.env.npm_config_offline = "true";
    process.env.PATH = bin + path.delimiter + originalPath;
    await fs.symlink(
      path.join(import.meta.dirname, "archive-proof-npm.mts"),
      path.join(bin, "npm"),
    );
    for (const bytes of [bad, clean]) {
      const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
      await fs.writeFile(path.join(bin, "archive"), bytes);
      await fs.writeFile(
        path.join(bin, "identity"),
        JSON.stringify({ name: "openclaw", version, integrity, filename: "openclaw.tgz" }),
      );
      const pending = verifyRelease({ version, bundleHash });
      if (bytes === bad) await assert.rejects(pending, /Links are not allowed/);
      else assert.equal(await pending, integrity);
      const packDirectory = await fs.readFile(path.join(bin, "pack-dir"), "utf8");
      await fs.unlink(path.join(bin, "pack-dir"));
      await assert.rejects(fs.stat(packDirectory), { code: "ENOENT" });
    }
  } finally {
    if (offline === undefined) delete process.env.npm_config_offline;
    else process.env.npm_config_offline = offline;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await fs.rm(bin, { recursive: true, force: true });
  }
}
