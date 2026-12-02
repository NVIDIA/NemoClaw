// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { stageBackupArchive } from "../../../scripts/lib/managed-archive.mts";

import {
  archive,
  ASSET,
  MANIFEST,
  rawEntry,
  record,
  type Entry,
} from "../../helpers/backup-archive-fixture";

describe.skipIf(process.platform === "win32")("managed backup archive validation", () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), "nemoclaw-backup-guard-test-"));
    vi.stubEnv("TMPDIR", scratch);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  async function input(bytes: Buffer): Promise<string> {
    const filename = path.join(scratch, "input.tgz");
    await writeFile(filename, bytes);
    return filename;
  }

  async function reject(bytes: Buffer, reason = "Managed archive rejected"): Promise<void> {
    await expect(stageBackupArchive(await input(bytes))).rejects.toThrow(reason);
    expect(await readdir(scratch)).toEqual(["input.tgz"]);
  }

  it("stages gzip bytes once and preserves long names and internal links", async () => {
    const longName = "x".repeat(160);
    const bytes = gzipSync(
      archive([
        {
          name: ASSET + "/fallback",
          pax: { path: ASSET + "/" + longName },
          body: Buffer.from("saved"),
        },
        { name: ASSET + "/current", type: "2", link: "." },
        { name: ASSET + "/alias", type: "2", link: "current/" + longName },
      ]),
    );
    const filename = await input(bytes);
    const staged = await stageBackupArchive(filename);
    try {
      await writeFile(filename, "substituted after validation");
      expect(await readFile(staged.archivePath)).toEqual(bytes);
      expect((await stat(staged.archivePath)).mode & 0o777).toBe(0o400);
      expect((await stat(path.dirname(staged.archivePath))).mode & 0o777).toBe(0o700);
    } finally {
      await staged.dispose();
    }
    expect(await readdir(scratch)).toEqual(["input.tgz"]);
  });

  it("preserves declared external and dangling links", async () => {
    const external = { entryPath: ASSET + "/external", linkpath: "/outside/file" };
    const manifest = { ...MANIFEST, externalSymbolicLinks: [external] };
    const staged = await stageBackupArchive(
      await input(
        archive(
          [
            { name: external.entryPath, type: "2", link: external.linkpath },
            { name: ASSET + "/dangling", type: "2", link: "missing" },
          ],
          manifest,
        ),
      ),
    );
    await staged.dispose();
    expect(await readdir(scratch)).toEqual(["input.tgz"]);
  });

  it("rejects chained traversal before a consumer receives the archive", async () => {
    await reject(
      archive([
        { name: ASSET + "/current", type: "2", link: "." },
        {
          name: ASSET + "/alias",
          type: "2",
          link: "current/current/current/current/../../../../marker",
        },
      ]),
    );
  });

  it("rejects an unreported link through a declared external link", async () => {
    const external = { entryPath: ASSET + "/external", linkpath: "/outside/file" };
    await reject(
      archive(
        [
          { name: external.entryPath, type: "2", link: external.linkpath },
          { name: ASSET + "/alias", type: "2", link: "external" },
        ],
        { ...MANIFEST, externalSymbolicLinks: [external] },
      ),
    );
  });

  it.each([
    ["non-finite size", { name: ASSET + "/file", pax: { size: "Infinity" } }],
    ["non-finite timestamp", { name: ASSET + "/file", pax: { mtime: "Infinity" } }],
    ["newline field injection", { name: ASSET + "/file", pax: { comment: "first\n12 size=0" } }],
    ["link metadata on a regular file", { name: ASSET + "/file", pax: { linkpath: "target" } }],
    [
      "excessive path length",
      { name: ASSET + "/file", pax: { path: ASSET + "/" + "x".repeat(4096) } },
    ],
    [
      "excessive path depth",
      { name: ASSET + "/file", pax: { path: ASSET + "/" + "a/".repeat(65) + "file" } },
    ],
    ["NUL in a name", { name: ASSET + "/good\0hidden" }],
    ["link cycle", { name: ASSET + "/loop", type: "2", link: "loop" }],
    ["self hard link", { name: ASSET + "/loop", type: "1", link: ASSET + "/loop" }],
    ["missing hard-link target", { name: ASSET + "/link", type: "1", link: ASSET + "/missing" }],
    ["entry beneath a file", { name: "b/manifest.json/child" }],
  ] satisfies [string, Entry][])("rejects %s and removes scratch", async (_name, entry) => {
    await reject(archive([entry]));
  });

  it("rejects global PAX link metadata", async () => {
    await reject(
      archive([
        { name: "GlobalHeader", type: "g", body: record("linkpath", "outside") },
        { name: ASSET + "/file", body: Buffer.from("saved") },
      ]),
    );
  });

  it("rejects cumulative path-reservation work before extraction", async () => {
    const prefix = ("x".repeat(120) + "/").repeat(32);
    await reject(
      gzipSync(
        archive(
          Array.from({ length: 600 }, (_, index) => ({
            name: ASSET + "/fallback",
            pax: { path: prefix + index },
          })),
        ),
      ),
      "path-reservation budget",
    );
  });

  it("rejects a pending PAX size before another metadata record", async () => {
    await reject(
      archive([
        { name: "PaxHeader", type: "x", body: record("size", "512") },
        { name: "PaxHeader", type: "x", body: record("path", ASSET + "/file") },
        { name: ASSET + "/file", body: Buffer.alloc(512) },
      ]),
    );
  });

  it("rejects bytes hidden after an archive end marker", async () => {
    await reject(
      Buffer.concat([archive([{ name: ASSET + "/file" }]), rawEntry({ name: "hidden" })]),
    );
  });

  it("rejects truncated compression input without killing its parent", async () => {
    await reject(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
    const staged = await stageBackupArchive(
      await input(archive([{ name: ASSET + "/file", body: Buffer.from("retry") }])),
    );
    await staged.dispose();
    expect(await readdir(scratch)).toEqual(["input.tgz"]);
  });
});
