// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  stageArchiveStream,
  stageBackupArchive,
  validateArchiveBuffer,
} from "../../../scripts/lib/managed-archive.mts";
import { rawEntry, record } from "../../helpers/backup-archive-fixture";
import { patchNpmArchiveIngress } from "../../../scripts/lib/patch-npm-archive-ingress.mts";

const valid = gzipSync(
  Buffer.concat([
    rawEntry({ name: "package/payload", body: Buffer.from("saved") }),
    Buffer.alloc(1024),
  ]),
);

describe.skipIf(process.platform === "win32")("managed package archive ingress", () => {
  let scratch: string;
  beforeEach(async () => {
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "managed-ingress-test-"));
    vi.stubEnv("TMPDIR", scratch);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(scratch, { recursive: true, force: true });
  });

  it("returns a validated snapshot independent of a caller's buffer", async () => {
    const input = Buffer.from(valid);
    const snapshot = validateArchiveBuffer(input);
    input.fill(0);
    expect(snapshot).toEqual(valid);
    expect(await fs.readdir(scratch)).toEqual([]);
  });

  it("waits for the complete stream and exposes read-only staged bytes", async () => {
    const staged = await stageArchiveStream(
      Readable.from([valid.subarray(0, 10), valid.subarray(10)]),
    );
    try {
      expect(await fs.readFile(staged.archivePath)).toEqual(valid);
      expect((await fs.stat(staged.archivePath)).mode & 0o777).toBe(0o400);
    } finally {
      await staged.dispose();
    }
    expect(await fs.readdir(scratch)).toEqual([]);
  });

  it("propagates a late integrity failure and removes the partial snapshot", async () => {
    const input = Readable.from(
      (async function* () {
        yield valid;
        throw new Error("integrity verification failed");
      })(),
    );
    await expect(stageArchiveStream(input)).rejects.toThrow("integrity verification failed");
    expect(await fs.readdir(scratch)).toEqual([]);
  });

  it("contains producer errors after staging fails before the pipeline starts", async () => {
    const input = new Readable({ read() {} });
    const pending = stageArchiveStream(input);
    input.destroy(new Error("early integrity failure"));
    await expect(pending).rejects.toThrow("early integrity failure");
    expect(() => input.emit("error", new Error("producer cleanup failed"))).not.toThrow();
    expect(await fs.readdir(scratch)).toEqual([]);
  });

  it.each(["headers", "worker"] as const)(
    "rejects links in the %s profile before parser handoff",
    async (profile) => {
      const input = Buffer.concat([
        rawEntry({ name: "package/link", type: "2", link: "target" }),
        Buffer.alloc(1024),
      ]);
      expect(() => validateArchiveBuffer(input, profile)).toThrow("Links are not allowed");
      expect(await fs.readdir(scratch)).toEqual([]);
    },
  );

  it("rejects a worker's oversized declared payload before reading its body", () => {
    const input = Buffer.concat([
      rawEntry({ name: "PaxHeader", type: "x", body: record("size", "2147483649") }),
      rawEntry({ name: "payload.mjs" }),
      Buffer.alloc(1024),
    ]);
    expect(() => validateArchiveBuffer(input, "worker")).toThrow(
      /^Managed archive rejected: Worker archive exceeds its expanded byte limit$/,
    );
  });

  it("keeps package links available for npm's native exclusion filter", () => {
    const input = Buffer.concat([
      rawEntry({ name: "package/link", type: "1", link: "package/missing" }),
      Buffer.alloc(1024),
    ]);
    expect(validateArchiveBuffer(input, "package")).toEqual(input);
  });

  it("retains repeated package files while rejecting an entry type change", () => {
    const repeated = Buffer.concat([
      rawEntry({ name: "package/payload", body: Buffer.from("first") }),
      rawEntry({ name: "package//payload", body: Buffer.from("second") }),
      Buffer.alloc(1024),
    ]);
    expect(validateArchiveBuffer(repeated)).toEqual(repeated);
    const conflicting = Buffer.concat([
      rawEntry({ name: "package/payload", type: "5" }),
      rawEntry({ name: "package/payload", body: Buffer.from("second") }),
      Buffer.alloc(1024),
    ]);
    expect(() => validateArchiveBuffer(conflicting)).toThrow("conflicting duplicate");
  });

  it.each([
    ["size", "Infinity"],
    ["mtime", "Infinity"],
    ["path", "../outside"],
    ["linkpath", "outside"],
    ["comment", "first\n12 size=0"],
  ])("rejects unsafe %s metadata in both stream and buffer callers", async (key, value) => {
    const input = gzipSync(
      Buffer.concat([
        rawEntry({ name: "PaxHeader", type: "x", body: record(key, value) }),
        rawEntry({ name: "package/payload" }),
        Buffer.alloc(1024),
      ]),
    );
    expect(() => validateArchiveBuffer(input)).toThrow();
    await expect(stageArchiveStream(Readable.from([input]))).rejects.toThrow();
    expect(await fs.readdir(scratch)).toEqual([]);
  });

  it("allows root directories and redundant separators in package archives", () => {
    const input = Buffer.concat([
      rawEntry({ name: "./", type: "5" }),
      rawEntry({ name: "./package//dir/./payload" }),
      Buffer.alloc(1024),
    ]);
    expect(validateArchiveBuffer(input)).toEqual(input);
  });

  it("advances past ignored PAX attributes before validating the next record", () => {
    const input = Buffer.concat([
      rawEntry({
        name: "PaxHeader",
        type: "x",
        body: Buffer.concat([record("NODETAR.depth", "1"), record("path", "package/payload")]),
      }),
      rawEntry({ name: "fallback", body: Buffer.from("saved") }),
      Buffer.alloc(1024),
    ]);
    expect(validateArchiveBuffer(input)).toEqual(input);
  });

  it("stages a local header file once and preserves the snapshot after substitution", async () => {
    const filename = path.join(scratch, "headers.tgz");
    await fs.writeFile(filename, valid);
    const staged = await stageBackupArchive(filename, "headers");
    try {
      await fs.writeFile(filename, "changed");
      expect(await fs.readFile(staged.archivePath)).toEqual(valid);
    } finally {
      await staged.dispose();
    }
  });

  it("refuses an unreviewed npm caller without changing it", async () => {
    await fs.writeFile(path.join(scratch, "package.json"), '{"name":"npm","version":"12.0.2"}');
    const location = path.join(scratch, "node_modules/pacote/lib");
    await fs.mkdir(location, { recursive: true });
    await fs.writeFile(path.join(location, "fetcher.js"), "unreviewed source");
    expect(() => patchNpmArchiveIngress(scratch)).toThrow("Unreviewed npm archive caller");
    expect(await fs.readFile(path.join(location, "fetcher.js"), "utf8")).toBe("unreviewed source");
  });
});
