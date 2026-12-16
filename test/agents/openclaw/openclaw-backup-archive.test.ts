// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  stageBackupArchive,
  validateArchiveBuffer,
} from "../../../scripts/lib/managed-archive.mts";
import {
  backupPrepareGuard,
  EMBEDDED_BACKUP_GUARDS,
  SPLIT_BACKUP_RESTORE_GUARDS,
} from "../../../scripts/lib/managed-backup-archive.mts";
import {
  restoreToTarget,
  validateHardlinks,
} from "../../../scripts/lib/openclaw-backup/admission.mts";

import {
  archive,
  ASSET,
  MANIFEST,
  rawEntry,
  record,
  restoreContainerRemoval,
  type Entry,
} from "../../helpers/backup-archive-fixture";

describe("backup hardlink admission", () => {
  it.each([
    { relationship: "ancestor", target: "root", links: [["root/link", "root"]] },
    { relationship: "descendant", target: "link/leaf", links: [["link", "link/leaf"]] },
    {
      relationship: "ancestor through a hardlink chain",
      target: "root",
      links: [
        ["root/link", "alias"],
        ["alias", "root"],
      ],
    },
    {
      relationship: "descendant through a hardlink chain",
      target: "link/leaf",
      links: [
        ["link", "alias"],
        ["alias", "link/leaf"],
      ],
    },
  ] satisfies { relationship: string; target: string; links: [string, string][] }[])(
    "rejects a hardlink whose target is its $relationship",
    ({ target, links }) => {
      expect(() => validateHardlinks(new Map(links), [{ path: target, type: "File" }])).toThrow(
        "Backup hardlink path cannot be an ancestor or descendant of its regular-file target.",
      );
    },
  );

  it.each(["File", "OldFile"])(
    "preserves sibling hardlinks and shared name prefixes for a %s target",
    (type) => {
      const target = ASSET + "/file";
      const links = new Map([
        [ASSET + "/file-copy", ASSET + "/alias"],
        [ASSET + "/alias", target],
      ]);
      validateHardlinks(links, [{ path: target, type }]);
      expect([...links.values()]).toEqual([target, target]);
    },
  );
});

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

  it("keeps the original archive path in generated backup verification errors", async () => {
    const [, guard] = backupPrepareGuard("resolveUserPath");
    const moduleUrl =
      "data:text/javascript;base64," +
      Buffer.from(
        `const resolveUserPath=value=>value;export ${guard}archive){throw new Error("Native verification failed: "+archive)}`,
      ).toString("base64");
    const { prepareBackupArchive: prepare } = await import(/* @vite-ignore */ moduleUrl);
    const filename = await input(Buffer.from("invalid archive"));
    await expect(prepare(filename)).rejects.toThrow(
      `Backup archive verification failed: ${filename}.`,
    );
    await writeFile(filename, archive([{ name: ASSET + "/payload", body: Buffer.from("saved") }]));
    await expect(prepare(filename)).rejects.toThrow(`Native verification failed: ${filename}`);
    expect(await readdir(scratch)).toEqual(["input.tgz"]);
  });

  it("retains native admission and cleanup errors without publishing a restore", async () => {
    const target = path.join(scratch, "destination");
    await fs.mkdir(target);
    const cleanupError = new Error("cleanup denied");
    const originalRm = fs.rm;
    const spy = vi
      .spyOn(fs, "rm")
      .mockImplementation(restoreContainerRemoval(target, cleanupError, originalRm));
    syncBuiltinESMExports();
    try {
      const error = await restoreToTarget(path.join(scratch, "missing.tgz"), target, {
        created: false,
      }).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(AggregateError);
      const failure = error as AggregateError;
      expect(failure.cause).toBeInstanceOf(Error);
      expect((failure.cause as Error).message).toContain("Backup admission failed:");
      expect(failure.errors).toEqual([failure.cause, cleanupError]);
      const retained = await readdir(target);
      expect(retained).toHaveLength(1);
      expect(retained[0]).toMatch(/^\.openclaw-restore-/);
      expect(await readdir(path.join(target, retained[0]!))).toEqual([]);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("retains native verification detail when staged cleanup also fails", async () => {
    const [, guard] = backupPrepareGuard("resolveUserPath");
    const moduleUrl =
      "data:text/javascript;base64," +
      Buffer.from(
        `const resolveUserPath=value=>value;export ${guard}archive){throw new Error("Native verification failed: "+archive)}`,
      ).toString("base64");
    const { prepareBackupArchive: prepare } = await import(/* @vite-ignore */ moduleUrl);
    const filename = await input(archive([{ name: ASSET + "/payload" }]));
    const cleanupError = new Error("cleanup denied");
    const spy = vi.spyOn(fs, "rm").mockRejectedValueOnce(cleanupError);
    syncBuiltinESMExports();
    try {
      const error = await prepare(filename).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(AggregateError);
      const failure = error as AggregateError;
      expect((failure.cause as Error).message).toContain(`Native verification failed: ${filename}`);
      expect(failure.errors).toEqual([failure.cause, cleanupError]);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each(["embedded", "split"] as const)(
    "preserves the native %s restore failure when cleanup also fails",
    async (variant) => {
      const embedded = variant === "embedded";
      const guards = embedded ? EMBEDDED_BACKUP_GUARDS : SPLIT_BACKUP_RESTORE_GUARDS;
      const start = embedded ? guards[2]![1] : guards[0]![1];
      const end = embedded ? guards[4]![1] : guards[2]![1];
      const parameters = embedded ? "Ot,Kt" : "e,t";
      const result = embedded ? "Ln" : "u";
      const prepareName = embedded ? "prepareBackupArchive" : "T";
      const moduleUrl =
        "data:text/javascript;base64," +
        Buffer.from(
          `export const failure=new Error("native restore failed");export const cleanupFailure=new Error("cleanup denied");export let disposals=0;const ${prepareName}=async()=>({result:{},dispose:async()=>{disposals++;throw cleanupFailure}});export async function restore(${parameters}){${start}const ${result}={restored:true};throw failure;${end} unused;`,
        ).toString("base64");
      const loaded = await import(/* @vite-ignore */ moduleUrl);
      const log = vi.fn();
      await expect(loaded.restore({ log }, { archive: "backup.tgz" })).rejects.toMatchObject({
        cause: loaded.failure,
        errors: [loaded.failure, loaded.cleanupFailure],
      });
      expect(loaded.disposals).toBe(1);
      expect(log).not.toHaveBeenCalled();
    },
  );

  it.each(["embedded", "split"] as const)(
    "reports completed %s restores without success output when cleanup fails",
    async (variant) => {
      const embedded = variant === "embedded";
      const guards = embedded ? EMBEDDED_BACKUP_GUARDS : SPLIT_BACKUP_RESTORE_GUARDS;
      const start = embedded ? guards[2]![1] : guards[0]![1];
      const end = embedded ? guards[4]![1] : guards[2]![1];
      const parameters = embedded ? "Ot,Kt" : "e,t";
      const result = embedded ? "Ln" : "u";
      const prepareName = embedded ? "prepareBackupArchive" : "T";
      const moduleUrl =
        "data:text/javascript;base64," +
        Buffer.from(
          `const ${prepareName}=async()=>({result:{},dispose:async()=>{throw new Error("cleanup denied")}});export async function restore(${parameters}){${start}const ${result}={restored:true};${end} unused;`,
        ).toString("base64");
      const { restore } = await import(/* @vite-ignore */ moduleUrl);
      const log = vi.fn();
      const warning = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(restore({ log }, { archive: "backup.tgz" })).rejects.toMatchObject({
          message: "Backup restore completed, but staging cleanup failed; do not retry the restore",
          code: "NEMOCLAW_RESTORE_APPLIED_CLEANUP_FAILED",
          restoreCompleted: true,
        });
        expect(log).not.toHaveBeenCalled();
        expect(warning).toHaveBeenCalledExactlyOnceWith(
          "Backup restore completed, but staging cleanup failed; do not retry the restore",
        );
      } finally {
        warning.mockRestore();
      }
    },
  );

  it.each([
    { type: "7", pax: undefined },
    { type: "0", pax: { path: ASSET + "/file" } },
    { type: "\0", pax: { path: ASSET + "/file" } },
  ])("consumes file bodies after applying backup metadata for type $type", ({ type, pax }) => {
    const prefix = [
      {
        name: ASSET + "/dir/",
        type,
        pax,
        body: rawEntry({ name: ASSET + "/decoy", declaredSize: 512 }),
      },
    ];
    const valid = archive([...prefix, { name: ASSET + "/payload" }]);
    expect(validateArchiveBuffer(valid, "backup")).toEqual(valid);
    const unsafe = archive([...prefix, { name: "../outside" }]);
    expect(() => validateArchiveBuffer(unsafe, "backup")).toThrow();
  });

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

  it("resolves hard links only through literal archive paths", async () => {
    const entries = [
      { name: ASSET + "/file", body: Buffer.from("saved") },
      { name: ASSET + "/alias", type: "1", link: ASSET + "/file" },
    ];
    const bytes = archive(entries);
    expect(validateArchiveBuffer(bytes, "backup")).toEqual(bytes);
    await reject(archive([entries[0]!, { ...entries[1]!, link: (ASSET + "/file").slice(2) }]));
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
    const compressed = gzipSync(archive([{ name: ASSET + "/file", body: Buffer.from("saved") }]));
    await reject(compressed.subarray(0, compressed.length - 8));
    const staged = await stageBackupArchive(
      await input(archive([{ name: ASSET + "/file", body: Buffer.from("retry") }])),
    );
    await staged.dispose();
    expect(await readdir(scratch)).toEqual(["input.tgz"]);
  });

  it("rejects unsupported compression before parser handoff", async () => {
    await reject(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
  });
});
