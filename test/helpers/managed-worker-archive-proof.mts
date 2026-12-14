// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { archive, linkDepthEntries, rawEntry, record } from "./backup-archive-fixture.ts";

const dist = path.resolve(process.argv[2]!);
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "nemoclaw-worker-proof-"));
const load = async (prefix: string) => {
  const names = (await fs.readdir(dist)).filter(
    (name) => name.startsWith(prefix + "-") && name.endsWith(".mjs"),
  );
  assert.equal(names.length, 1);
  return import(pathToFileURL(path.join(dist, names[0]!)).href);
};
const worker = await load("worker-bundle-archive");
const hashModule = await load("worker-bundle-hash");
const version = JSON.parse(await fs.readFile(path.join(dist, "../package.json"), "utf8")).version;
const hash = version === "2026.10.5" ? hashModule.s : hashModule.o;
const valid = gzipSync(
  Buffer.concat([
    rawEntry({ name: "payload.mjs", body: Buffer.from("saved payload") }),
    Buffer.alloc(1024),
  ]),
);
const invalid = gzipSync(
  Buffer.concat([
    rawEntry({ name: "PaxHeader", type: "x", body: record("size", "Infinity") }),
    rawEntry({ name: "payload.mjs" }),
    Buffer.alloc(1024),
  ]),
);
const filename = path.join(scratch, "worker.tgz");
const destination = path.join(scratch, "output");
const limits = { maxEntries: 20, maxExpandedBytes: 20000 };
const mkdir = fs.mkdir;
try {
  await fs.writeFile(filename, invalid);
  await assert.rejects(worker.n(filename, limits), /archive rejected/i);
  await assert.rejects(
    worker.t({ tarballPath: filename, destination, limits, expectedBundleHash: "0".repeat(64) }),
    /archive rejected/i,
  );
  assert.equal(await fs.stat(destination).catch(() => null), null);
  await fs.writeFile(filename, gzipSync(archive(linkDepthEntries(65, "pax"))));
  await assert.rejects(worker.n(filename, limits), /Links are not allowed/);
  await assert.rejects(
    worker.t({ tarballPath: filename, destination, limits, expectedBundleHash: "0".repeat(64) }),
    /Links are not allowed/,
  );
  assert.equal(await fs.stat(destination).catch(() => null), null);
  await fs.writeFile(filename, valid);
  const manifest = await worker.n(filename, limits);
  await assert.rejects(
    worker.t({ tarballPath: filename, destination, limits, expectedBundleHash: "0".repeat(64) }),
    /expected hash/,
  );
  assert.equal(await fs.stat(destination).catch(() => null), null);
  // Substitute the caller's original pathname after manifest verification.
  // Extraction must continue reading the same validated private snapshot.
  let substitutions = 0;
  fs.mkdir = (async (...args: Parameters<typeof fs.mkdir>) => {
    if (args[0] === destination) {
      substitutions += 1;
      await fs.writeFile(filename, invalid);
    }
    return Reflect.apply(mkdir, fs, args);
  }) as typeof fs.mkdir;
  await worker.t({
    tarballPath: filename,
    destination,
    limits,
    expectedBundleHash: hash(manifest),
  });
  assert.equal(await fs.readFile(path.join(destination, "payload.mjs"), "utf8"), "saved payload");
  assert.ok(substitutions > 0, "Worker extraction did not exercise input substitution");
  console.log(
    JSON.stringify({
      version,
      advisory: "GHSA-xm6h-2993-3ch9",
      malformedMetadata: "rejected",
      manifestMismatch: "rejected",
      stagedIdentity: "preserved",
      validRetry: "pass",
    }),
  );
} finally {
  fs.mkdir = mkdir;
  await fs.rm(scratch, { recursive: true, force: true });
}
