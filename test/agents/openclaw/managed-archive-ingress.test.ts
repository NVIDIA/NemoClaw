// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs/promises";
import fsSync, { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { Readable, Writable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectManagedArchive,
  stageArchiveStream,
  stageBackupArchive,
  validateArchiveBuffer,
  publishArchiveArtifact,
  verifyArchiveArtifact,
  withArchiveBudget,
  withArchiveCleanup,
  withArchiveSnapshot,
} from "../../../scripts/lib/managed-archive.mts";
import { archive, linkDepthEntries, rawEntry, record } from "../../helpers/backup-archive-fixture";
import { patchNpmArchiveIngress } from "../../../scripts/lib/patch-npm-archive-ingress.mts";
import { TAR_FILE_GUARD } from "../../../scripts/lib/managed-worker-archive.mts";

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

  describe.each(["ustar", "pax", "gnu"] as const)("%s link targets", (encoding) => {
    const depthError = "depth limit";
    const forbidden = "Links are not allowed";
    const metadata = "Non-link entry has link metadata";
    // Each row gives the outcome below/at the limit, then above the limit.
    const rules = [
      ["package", "1", "", depthError],
      ["package", "2", "", depthError],
      ["package", "0", metadata, depthError],
      ["backup", "1", encoding === "ustar" ? "not canonical" : "", depthError],
      ["backup", "2", "", depthError],
      ["backup", "0", metadata, depthError],
      ["headers", "1", forbidden, forbidden],
      ["headers", "2", forbidden, forbidden],
      ["headers", "0", metadata, depthError],
      ["worker", "1", forbidden, forbidden],
      ["worker", "2", forbidden, forbidden],
      ["worker", "0", metadata, depthError],
    ] as const;
    const cases = rules.flatMap(([profile, type, allowedDepth, excessDepth]) =>
      [63, 64, 65].map((depth) => ({
        profile,
        type,
        depth,
        reason: depth > 64 ? excessDepth : allowedDepth,
        bytes: archive([
          ...linkDepthEntries(depth, encoding, type),
          // A supported backup hard link must have an existing canonical target.
          ...(type === "1" && encoding !== "ustar" && depth <= 64
            ? [{ name: Array(depth).fill("x").join("/") }]
            : []),
        ]),
      })),
    );
    it.each(cases.filter((test) => !test.reason))(
      "admits $profile type $type at depth $depth",
      ({ bytes, profile }) => {
        expect(validateArchiveBuffer(bytes, profile)).toEqual(bytes);
      },
    );
    it.each(cases.filter((test) => test.reason))(
      "rejects $profile type $type at depth $depth",
      ({ bytes, profile, reason }) => {
        expect(() => validateArchiveBuffer(bytes, profile)).toThrow(reason);
      },
    );
  });

  it("returns a validated snapshot independent of a caller's buffer", async () => {
    const input = Buffer.from(valid);
    const snapshot = validateArchiveBuffer(input);
    input.fill(0);
    expect(snapshot).toEqual(valid);
    expect(await fs.readdir(scratch)).toEqual([]);
  });

  it("bounds expanded writes to a slow native reader after validating the archive", async () => {
    const filename = path.join(scratch, "input.tgz");
    const body = Buffer.alloc(256 * 1024, "archive payload ");
    const expanded = Buffer.concat([rawEntry({ name: "payload", body }), Buffer.alloc(1024)]);
    await fs.writeFile(filename, gzipSync(expanded));
    const moduleUrl =
      "data:text/javascript;base64," +
      Buffer.from(`${TAR_FILE_GUARD}export { nemoclawTarFile as invoke };`).toString("base64");
    const { invoke } = await import(/* @vite-ignore */ moduleUrl);
    const chunks: Buffer[] = [];
    await invoke(
      (options: { file?: string; strip: number }) => {
        expect(options.file).toBeUndefined();
        expect(options.strip).toBe(1);
        return new Writable({
          highWaterMark: 1,
          write(chunk, _encoding, callback) {
            chunks.push(Buffer.from(chunk));
            setImmediate(callback);
          },
        });
      },
      { file: filename, strip: 1 },
    );
    expect(Buffer.concat(chunks)).toEqual(expanded);
    expect(Math.max(...chunks.map((chunk) => chunk.length))).toBeLessThanOrEqual(16 * 1024);
    expect(await fs.readdir(scratch)).toEqual(["input.tgz"]);
  });

  it("returns the native result after removing the staged archive", async () => {
    const staged = await stageArchiveStream(Readable.from([valid]));
    const result = { extracted: true };
    await expect(withArchiveCleanup(staged, async () => result)).resolves.toBe(result);
    expect(await fs.readdir(scratch)).toEqual([]);
  });

  it("preserves the native error after removing the staged archive", async () => {
    const staged = await stageArchiveStream(Readable.from([valid]));
    const failure = Object.assign(new Error("native extraction failed"), {
      code: "TAR_BAD_ARCHIVE",
    });
    await expect(
      withArchiveCleanup(staged, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await fs.readdir(scratch)).toEqual([]);
  });

  it("retains extraction and cleanup errors when both operations fail", async () => {
    const failure = new Error("native extraction failed");
    const cleanupFailure = new Error("cleanup denied");
    const dispose = vi.fn().mockRejectedValue(cleanupFailure);
    await expect(
      withArchiveCleanup({ directory: scratch, dispose }, async () => {
        throw failure;
      }),
    ).rejects.toMatchObject({
      cause: failure,
      errors: [failure, cleanupFailure],
      message: expect.stringContaining(scratch),
    });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("identifies retained file staging without claiming publication completed", async () => {
    const filename = path.join(scratch, "input.tgz");
    await fs.writeFile(filename, valid);
    const staged = await stageBackupArchive(filename, "headers");
    const cleanup = vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("cleanup denied"));
    syncBuiltinESMExports();
    try {
      await expect(
        withArchiveCleanup(staged, () => fs.readFile(staged.archivePath)),
      ).rejects.toMatchObject({
        code: "NEMOCLAW_ARCHIVE_CLEANUP_FAILED",
        operationCompleted: false,
        message: expect.stringContaining(path.dirname(staged.archivePath)),
      });
      expect(await fs.readFile(staged.archivePath)).toEqual(valid);
    } finally {
      cleanup.mockRestore();
      syncBuiltinESMExports();
      await staged.dispose();
    }
  });

  it.each([false, true])("reports both retained stages when applied=%s", async (applied) => {
    const first = path.join(scratch, "first-stage");
    const second = path.join(scratch, "second-stage");
    const failure: unknown = await withArchiveCleanup(
      {
        directory: second,
        dispose: async () => {
          throw new Error("second cleanup denied");
        },
      },
      () =>
        withArchiveCleanup(
          {
            directory: first,
            applied,
            dispose: async () => {
              throw new Error("first cleanup denied");
            },
          },
          async () => {},
        ),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as Error).message).toContain(first);
    expect((failure as Error).message).toContain(second);
    expect((failure as { operationCompleted?: boolean }).operationCompleted === true).toBe(applied);
  });

  it.each([
    {
      operationCompleted: false,
      code: "NEMOCLAW_ARCHIVE_CLEANUP_FAILED",
      message: "Archive staging cleanup failed",
    },
    {
      operationCompleted: true,
      code: "NEMOCLAW_ARCHIVE_COMPLETED_CLEANUP_FAILED",
      message:
        "Archive operation completed, but staging cleanup failed; do not retry the operation",
    },
  ])(
    "reports cleanup failure for operationCompleted=$operationCompleted",
    async ({ operationCompleted, code, message }) => {
      const destination = path.join(scratch, "destination");
      const cleanupFailure = Object.assign(new Error("cleanup denied"), { code: "ENOENT" });
      const dispose = vi.fn().mockRejectedValue(cleanupFailure);
      const warning = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(
          withArchiveCleanup({ dispose, applied: operationCompleted }, async () => {
            await fs.writeFile(destination, "extracted");
          }),
        ).rejects.toMatchObject({
          code,
          operationCompleted,
          cause: cleanupFailure,
        });
        expect(await fs.readFile(destination, "utf8")).toBe("extracted");
        expect(dispose).toHaveBeenCalledOnce();
        expect(warning).toHaveBeenCalledExactlyOnceWith(message);
      } finally {
        warning.mockRestore();
      }
    },
  );

  const snapshotReadFailure = new Error("listing failed");
  it.each([
    {
      label: "successful read",
      result: () => 42,
      failure: (cleanup: Error) => ({
        code: "NEMOCLAW_ARCHIVE_CLEANUP_FAILED",
        operationCompleted: false,
        cause: cleanup,
      }),
    },
    {
      label: "read failure",
      result: () => {
        throw snapshotReadFailure;
      },
      failure: (cleanup: Error) => ({
        cause: snapshotReadFailure,
        errors: [snapshotReadFailure, cleanup],
      }),
    },
  ])("identifies a retained listing snapshot after $label", async ({ result, failure }) => {
    const cleanupFailure = new Error("cleanup denied");
    const cleanup = vi.spyOn(fs, "rm").mockRejectedValueOnce(cleanupFailure);
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    syncBuiltinESMExports();
    try {
      const operation = withArchiveBudget(() =>
        withArchiveSnapshot(valid, async (filename) => {
          expect(await fs.readFile(filename)).toEqual(valid);
          return result();
        }),
      );
      await expect(operation).rejects.toMatchObject(failure(cleanupFailure));
      const retained = await fs.readdir(scratch);
      expect(retained).toHaveLength(1);
      await expect(operation).rejects.toMatchObject({
        message: expect.stringContaining(path.join(scratch, retained[0]!)),
      });
      expect(await fs.readFile(path.join(scratch, retained[0]!, "archive.tar"))).toEqual(valid);
    } finally {
      cleanup.mockRestore();
      warning.mockRestore();
      syncBuiltinESMExports();
    }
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

  it.each([
    { label: "validation", stage: stageArchiveStream },
    { label: "byte collection", stage: collectManagedArchive },
  ])("reports retained $label input when integrity and cleanup fail", async ({ stage }) => {
    const failure = new Error("integrity verification failed");
    const cleanupFailure = new Error("cleanup denied");
    const input = Readable.from(
      (async function* () {
        yield valid;
        throw failure;
      })(),
    );
    const cleanup = vi.spyOn(fs, "rm").mockRejectedValueOnce(cleanupFailure);
    syncBuiltinESMExports();
    try {
      const operation = stage(input);
      await expect(operation).rejects.toMatchObject({
        cause: failure,
        errors: [failure, cleanupFailure],
      });
      const retained = await fs.readdir(scratch);
      expect(retained).toHaveLength(1);
      await expect(operation).rejects.toMatchObject({
        message: expect.stringContaining(path.join(scratch, retained[0]!)),
      });
    } finally {
      cleanup.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("rejects a producer error arriving after the pipeline completes", async () => {
    const input = Readable.from([valid]);
    const chmod = fs.chmod;
    const spy = vi
      .spyOn(fs, "chmod")
      .mockImplementationOnce(chmod)
      .mockImplementationOnce(async (filename, mode) => {
        await chmod(filename, mode);
        input.emit("error", new Error("late integrity failure"));
      });
    syncBuiltinESMExports();
    try {
      await expect(stageArchiveStream(input)).rejects.toThrow("late integrity failure");
      expect(await fs.readdir(scratch)).toEqual([]);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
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

  it("treats directory sizes as zero without skipping the following entry", () => {
    const directory = rawEntry({ name: "package/dir", type: "5", declaredSize: 4096 });
    const input = Buffer.concat([
      directory,
      rawEntry({ name: "package/payload" }),
      Buffer.alloc(1024),
    ]);
    expect(validateArchiveBuffer(input)).toEqual(input);
    const unsafe = Buffer.concat([directory, rawEntry({ name: "../outside" }), Buffer.alloc(1024)]);
    expect(() => validateArchiveBuffer(unsafe)).toThrow();
  });

  it.each(["package", "headers", "worker"] as const)(
    "rejects ambiguous raw sizes before framing %s entries",
    (profile) => {
      const input = Buffer.concat([
        rawEntry({ name: "package/file", sizeField: Buffer.from("0000_001000\0") }),
        rawEntry({ name: "../outside" }),
        rawEntry({ name: "package/final" }),
        Buffer.alloc(1024),
      ]);
      expect(() => validateArchiveBuffer(input, profile)).toThrow("Invalid raw archive size");
    },
  );

  it.each([
    Buffer.from("00000000001\0"),
    Buffer.from("          1 "),
    Buffer.from([0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
  ])("preserves supported raw size encoding %j", (sizeField) => {
    const input = Buffer.concat([
      rawEntry({ name: "package/file", body: Buffer.from("x"), sizeField }),
      Buffer.alloc(1024),
    ]);
    expect(validateArchiveBuffer(input)).toEqual(input);
  });

  it.each(
    (["package", "headers", "worker"] as const).flatMap((profile) =>
      ["0", "\0"].map((type) => ({ profile, type })),
    ),
  )("applies PAX paths before classifying regular type $type for $profile", ({ profile, type }) => {
    const prefix = [
      rawEntry({ name: "PaxHeader", type: "x", body: record("path", "package/file") }),
      rawEntry({ name: "package/dir/", type, declaredSize: 512 }),
      rawEntry({ name: "package/decoy", declaredSize: 512 }),
    ];
    const valid = Buffer.concat([
      ...prefix,
      rawEntry({ name: "package/final" }),
      Buffer.alloc(1024),
    ]);
    expect(validateArchiveBuffer(valid, profile)).toEqual(valid);
    const unsafe = Buffer.concat([...prefix, rawEntry({ name: "../outside" }), Buffer.alloc(1024)]);
    expect(() => validateArchiveBuffer(unsafe, profile)).toThrow();
  });

  it.each(["package", "headers", "worker"] as const)(
    "classifies empty raw names before adding USTAR prefixes for %s archives",
    (profile) => {
      const prefix = [
        rawEntry({ name: "", prefix: "package/file", declaredSize: 512 }),
        rawEntry({ name: "package/decoy", declaredSize: 512 }),
      ];
      const valid = Buffer.concat([
        ...prefix,
        rawEntry({ name: "package/final" }),
        Buffer.alloc(1024),
      ]);
      expect(validateArchiveBuffer(valid, profile)).toEqual(valid);
      const unsafe = Buffer.concat([
        ...prefix,
        rawEntry({ name: "../outside" }),
        Buffer.alloc(1024),
      ]);
      expect(() => validateArchiveBuffer(unsafe, profile)).toThrow();
    },
  );

  it.each(["package", "headers", "worker"] as const)(
    "consumes trailing-slash contiguous-file bodies for %s archives",
    (profile) => {
      const prefix = [
        rawEntry({ name: "package/dir/", type: "7", declaredSize: 512 }),
        rawEntry({ name: "package/decoy", declaredSize: 512 }),
      ];
      const valid = Buffer.concat([
        ...prefix,
        rawEntry({ name: "package/payload" }),
        Buffer.alloc(1024),
      ]);
      expect(validateArchiveBuffer(valid, profile)).toEqual(valid);
      const unsafe = Buffer.concat([
        ...prefix,
        rawEntry({ name: "../outside" }),
        Buffer.alloc(1024),
      ]);
      expect(() => validateArchiveBuffer(unsafe, profile)).toThrow();
    },
  );

  it("counts metadata records toward the archive entry limit", () => {
    const metadata = rawEntry({ name: "PaxHeader", type: "g" });
    const input = Buffer.concat([
      ...Array(100_000).fill(metadata),
      rawEntry({ name: "package/payload" }),
      Buffer.alloc(1024),
    ]);
    expect(() => validateArchiveBuffer(input)).toThrow(/entry limit/);
  });

  describe.each(["package", "backup"] as const)("%s archive link depth", (profile) => {
    describe.each([65, 10_000])("%d path segments", (segments) => {
      it.each([
        ["1", "GNU", "raw"],
        ["1", "GNU", "gzip"],
        ["1", "PAX", "raw"],
        ["1", "PAX", "gzip"],
        ["2", "GNU", "raw"],
        ["2", "GNU", "gzip"],
        ["2", "PAX", "raw"],
        ["2", "PAX", "gzip"],
      ] as const)(
        "rejects type %s with %s metadata in %s input",
        async (type, format, compression) => {
          const target = "a/".repeat(segments) + "x";
          const metadata = {
            GNU: rawEntry({ name: "././@LongLink", type: "K", body: Buffer.from(target + "\0") }),
            PAX: rawEntry({ name: "PaxHeader", type: "x", body: record("linkpath", target) }),
          }[format];
          const input = Buffer.concat([
            metadata,
            rawEntry({ name: "ln", type, link: "placeholder" }),
            Buffer.alloc(1024),
          ]);
          const archive = { raw: input, gzip: gzipSync(input) }[compression];
          expect(() => validateArchiveBuffer(archive, profile)).toThrow(
            /Archive path exceeds its (depth|byte) limit/,
          );
          await expect(stageArchiveStream(Readable.from([archive]), profile)).rejects.toThrow(
            /Archive path exceeds its (depth|byte) limit/,
          );
          expect(await fs.readdir(scratch)).toEqual([]);
        },
      );
    });
  });

  it("publishes immutable validator bytes and rejects drift or symlinks", async () => {
    const filename = path.join(scratch, "validator");
    const expected = Buffer.from("reviewed bytes");
    expect(verifyArchiveArtifact(filename, expected)).toBe(false);
    publishArchiveArtifact(filename, expected);
    publishArchiveArtifact(filename, expected);
    expect(verifyArchiveArtifact(filename, expected)).toBe(true);
    expect(() => publishArchiveArtifact(filename, Buffer.from("drift"))).toThrow(/drifted/);
    const link = path.join(scratch, "link");
    await fs.symlink(filename, link);
    expect(() => verifyArchiveArtifact(link, expected)).toThrow();
    expect(() => publishArchiveArtifact(link, expected)).toThrow();
    const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      expect((await handle.stat()).mode & 0o777).toBe(0o444);
      expect(await handle.readFile()).toEqual(expected);
    } finally {
      await handle.close();
    }
  });

  it("retries artifact publication after an incomplete write without exposing partial bytes", async () => {
    const filename = path.join(scratch, "validator");
    const expected = Buffer.from("reviewed bytes");
    const write = fsSync.writeFileSync;
    const spy = vi.spyOn(fsSync, "writeFileSync").mockImplementationOnce((file) => {
      write(file, expected.subarray(0, 2));
      throw new Error("storage full");
    });
    syncBuiltinESMExports();
    try {
      expect(() => publishArchiveArtifact(filename, expected)).toThrow("storage full");
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(await fs.readdir(scratch)).toEqual([]);
    publishArchiveArtifact(filename, expected);
    expect(verifyArchiveArtifact(filename, expected)).toBe(true);
  });

  it("classifies gzip decoding failures separately from archive policy rejection", async () => {
    const corrupt = Buffer.from(valid);
    corrupt[corrupt.length - 8]! ^= 1;
    expect(() => validateArchiveBuffer(corrupt)).toThrow(
      expect.objectContaining({ archiveFailure: "gzip-decoding" }),
    );
    await expect(stageArchiveStream(Readable.from([corrupt]))).rejects.toMatchObject({
      archiveFailure: "gzip-decoding",
    });
    const policy = gzipSync(Buffer.concat([rawEntry({ name: "../payload" }), Buffer.alloc(1024)]));
    await expect(stageArchiveStream(Readable.from([policy]))).rejects.toMatchObject({
      archiveFailure: "validation",
    });
    expect(await fs.readdir(scratch)).toEqual([]);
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
