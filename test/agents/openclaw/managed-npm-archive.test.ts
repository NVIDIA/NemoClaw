// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectManagedArchive,
  extractManagedPackage,
  finishArchiveAllocation,
  reserveArchiveBytes,
  settleArchiveInputs,
  withArchiveBudget,
  withArchiveCleanup,
} from "../../../scripts/lib/managed-archive.mts";

const MiB = 1024 ** 2;
const helper = new URL("../../../scripts/lib/managed-archive.mts", import.meta.url).href;

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

describe("managed npm archive memory", () => {
  it("identifies retained byte copies without reporting an applied operation", async () => {
    vi.spyOn(process, "constrainedMemory").mockReturnValue(512 * MiB);
    vi.spyOn(process.memoryUsage, "rss").mockReturnValue(100 * MiB);
    const bytes = Buffer.from("opaque package bytes");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "npm-copy-cleanup-"));
    vi.spyOn(os, "tmpdir").mockReturnValue(root);
    const cleanup = vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("cleanup denied"));
    syncBuiltinESMExports();
    try {
      await expect(collectManagedArchive(Readable.from([bytes]))).rejects.toMatchObject({
        code: "NEMOCLAW_ARCHIVE_CLEANUP_FAILED",
        operationCompleted: false,
        message: expect.stringContaining(path.join(root, "nemoclaw-archive-input-")),
      });
      const directory = cleanup.mock.calls[0]![0] as string;
      expect(await fs.readFile(path.join(directory, "archive.tar"))).toEqual(bytes);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("counts other RSS growth and stops charging completed allocations twice", async () => {
    vi.spyOn(process, "constrainedMemory").mockReturnValue(512 * MiB);
    const rss = vi.spyOn(process.memoryUsage, "rss").mockReturnValue(100 * MiB);
    await withArchiveBudget(async () => {
      reserveArchiveBytes(200 * MiB);
      rss.mockReturnValue(263 * MiB);
      expect(() => reserveArchiveBytes(50 * MiB)).toThrow(/memory budget/);
      finishArchiveAllocation(160 * MiB);
      expect(() => reserveArchiveBytes(50 * MiB)).not.toThrow();
    });
  });

  it("keeps failed diff reservations until the other fetch settles", async () => {
    vi.spyOn(process, "constrainedMemory").mockReturnValue(512 * MiB);
    vi.spyOn(process.memoryUsage, "rss").mockReturnValue(100 * MiB);
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const error = new Error("tarball fetch failed");
    const diff = withArchiveBudget(async () => {
      reserveArchiveBytes(80 * MiB);
      await settleArchiveInputs([
        Promise.reject(error),
        slow.then(() => reserveArchiveBytes(100 * MiB)),
      ]);
    });
    const rejection = expect(diff).rejects.toBe(error);
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      await withArchiveBudget(async () => {
        expect(() => reserveArchiveBytes(230 * MiB)).toThrow(/memory budget/);
      });
    } finally {
      finish();
    }
    await rejection;
    await withArchiveBudget(async () => {
      expect(() => reserveArchiveBytes(250 * MiB)).not.toThrow();
    });
  });
});

describe.skipIf(process.platform === "win32")("managed npm package recovery", () => {
  it("leaves recoverable original paths after a kill between renames", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "npm-killed-"));
    try {
      const destination = path.join(root, "package");
      const original = path.join(destination, "original with spaces");
      await fs.mkdir(destination);
      await fs.writeFile(original, "before");
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import fs from "node:fs/promises";
        import { syncBuiltinESMExports } from "node:module";
        import { extractManagedPackage } from ${JSON.stringify(helper)};
        const [destination, original] = process.argv.slice(1);
        const rename = fs.rename;
        fs.rename = async (from, to) => {
          await rename(from, to);
          if (from === original) process.kill(process.pid, "SIGKILL");
        };
        syncBuiltinESMExports();
        await extractManagedPackage(destination, async () => [original], async () => {});
      `,
          destination,
          original,
        ],
        { timeout: 15_000, encoding: "utf8" },
      );
      expect(child.signal, child.stderr).toBe("SIGKILL");
      const stages = (await fs.readdir(root)).filter((name) =>
        name.startsWith(".nemoclaw-package-"),
      );
      expect(stages).toHaveLength(1);
      const backup = path.join(root, stages[0]!, "old");
      const [saved, previousPath] = JSON.parse(
        await fs.readFile(path.join(backup, "original-paths.jsonl"), "utf8"),
      );
      expect(previousPath).toBe(original);
      await fs.rename(path.join(backup, saved), previousPath);
      expect(await fs.readFile(original, "utf8")).toBe("before");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      failed: "the package stage",
      retained: ["package"] as const,
      packageCleanup: () => Promise.reject(new Error("cleanup denied")),
      dispose: () => Promise.resolve(),
    },
    {
      failed: "the archive snapshot",
      retained: ["archive"] as const,
      packageCleanup: () => Promise.resolve(),
      dispose: () => Promise.reject(new Error("archive cleanup denied")),
    },
    {
      failed: "both stages",
      retained: ["package", "archive"] as const,
      packageCleanup: () => Promise.reject(new Error("cleanup denied")),
      dispose: () => Promise.reject(new Error("archive cleanup denied")),
    },
  ])(
    "reports an applied replacement when cleanup fails for $failed",
    async ({ packageCleanup, dispose, retained }) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "npm-applied-"));
      const destination = path.join(root, "package");
      const archive = path.join(root, "archive-snapshot");
      await fs.mkdir(archive);
      const remove = fs.rm;
      const cleanup = vi.spyOn(fs, "rm").mockImplementationOnce(async (...args) => {
        await packageCleanup();
        await remove(...args);
      });
      syncBuiltinESMExports();
      try {
        const failure: unknown = await withArchiveCleanup(
          {
            directory: archive,
            applied: true,
            dispose: async () => {
              await dispose();
              await remove(archive, { recursive: true, force: true });
            },
          },
          () =>
            extractManagedPackage(
              destination,
              async () => [],
              async (dir) => {
                await fs.writeFile(path.join(dir, "payload"), "installed");
              },
            ),
        ).catch((error: unknown) => error);
        expect(failure).toMatchObject({
          code: "NEMOCLAW_ARCHIVE_COMPLETED_CLEANUP_FAILED",
          operationCompleted: true,
        });
        const directories = { package: cleanup.mock.calls[0]![0] as string, archive };
        retained.forEach((kind) => expect((failure as Error).message).toContain(directories[kind]));
        expect(await fs.readFile(path.join(destination, "payload"), "utf8")).toBe("installed");
      } finally {
        cleanup.mockRestore();
        syncBuiltinESMExports();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
});
