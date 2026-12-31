// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFile, execFileSync } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { constants, mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createWriteStream } from "node:fs";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { openSync, closeSync, fstatSync, fchmodSync, linkSync } from "node:fs";

// Inspect and change modes through the opened file, never through a second
// pathname lookup. O_NONBLOCK also makes a substituted FIFO fail closed.
export function verifyArchiveArtifact(filename: string, expected: Buffer): boolean {
  let descriptor: number;
  try {
    descriptor = openSync(
      filename,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    if (!fstatSync(descriptor).isFile() || !readFileSync(descriptor).equals(expected))
      throw new Error("Installed archive validator has drifted");
    return true;
  } finally {
    closeSync(descriptor);
  }
}

export function publishArchiveArtifact(filename: string, expected: Buffer): void {
  const directory = mkdtempSync(path.join(path.dirname(filename), ".nemoclaw-archive-publish-"));
  try {
    const temporary = path.join(directory, "artifact");
    const descriptor = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(descriptor, expected);
      fchmodSync(descriptor, 0o444);
    } finally {
      closeSync(descriptor);
    }
    try {
      // A hard link publishes complete bytes without replacing a competing target.
      linkSync(temporary, filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = openSync(
        filename,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        if (!fstatSync(existing).isFile() || !readFileSync(existing).equals(expected))
          throw new Error("Installed archive validator has drifted");
        fchmodSync(existing, 0o444);
      } finally {
        closeSync(existing);
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const execute = promisify(execFile);
const MAX_ARCHIVE_BYTES = 64n * 1024n * 1024n * 1024n;
export type ArchiveProfile = "backup" | "package" | "headers" | "worker";

export async function withArchiveCleanup<T>(
  staged: { dispose: () => Promise<void> },
  operation: () => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await operation();
  } catch (error) {
    try {
      await staged.dispose();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Archive operation and staging cleanup failed",
        {
          cause: error,
        },
      );
    }
    throw error;
  }
  try {
    await staged.dispose();
  } catch (error) {
    const message =
      "Archive operation completed, but staging cleanup failed; do not retry the operation";
    console.error(message);
    throw Object.assign(new Error(message, { cause: error }), {
      code: "NEMOCLAW_ARCHIVE_COMPLETED_CLEANUP_FAILED",
      operationCompleted: true,
    });
  }
  return result;
}

const inputLimit = (profile: ArchiveProfile) =>
  profile === "worker" ? 512n * 1024n * 1024n : MAX_ARCHIVE_BYTES;
// npm retires its installation before extracting its replacement. Keep the
// validator available for the lifetime of the already loaded archive helper.
const validatorPath = path.join(import.meta.dirname, "validate-managed-archive.py");
const validator = readFileSync(validatorPath, "utf8");
const executionOptions = {
  env: {},
  timeout: 125_000,
  killSignal: "SIGKILL" as const,
  maxBuffer: 64 * 1024,
};

function reviewedNpmIntegrity(profile: ArchiveProfile): string | undefined {
  const expected = profile === "package" ? process.env.NEMOCLAW_REVIEWED_NPM_INTEGRITY : undefined;
  if (expected !== undefined && !/^sha512-[A-Za-z0-9+/]{86}==$/.test(expected))
    throw new Error("Invalid reviewed npm archive integrity");
  return expected;
}

function verifyNpmIntegrity(hash: Hash | undefined, expected: string | undefined): void {
  if (hash && `sha512-${hash.digest("base64")}` !== expected)
    throw new Error("Reviewed npm archive integrity mismatch");
}

function validationFailure(error: unknown): Error {
  const stderr = (error as { stderr?: unknown })?.stderr;
  const detail = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? "");
  const reason = detail.split("\n").find((line) => line.startsWith("Managed archive rejected:"));
  const processError = error as {
    code?: unknown;
    status?: unknown;
    signal?: unknown;
    killed?: unknown;
  };
  const failure = new Error(
    reason?.slice(0, 1024) ?? "Managed archive validation did not complete",
    {
      cause: {
        code: processError?.code,
        signal: processError?.signal,
        killed: processError?.killed,
      },
    },
  );
  return Object.assign(failure, {
    archiveFailure:
      processError?.code === 2 || processError?.status === 2 ? "gzip-decoding" : "validation",
  });
}

async function validateStagedArchive(filename: string, profile: ArchiveProfile) {
  try {
    await execute("/usr/bin/python3", ["-I", "-c", validator, filename, profile], executionOptions);
  } catch (error) {
    throw validationFailure(error);
  }
}

export function archiveByteLimit(profile: ArchiveProfile = "package"): Transform {
  let total = 0n;
  return new Transform({
    transform(chunk, _encoding, callback) {
      total += BigInt(chunk.length);
      callback(
        total > inputLimit(profile)
          ? new Error("Managed archive exceeds its input byte limit")
          : null,
        chunk,
      );
    },
  });
}

// npm's buffered listing consumers depend on synchronous Minipass entry delivery.
// Validate a private snapshot, then return those same bytes to the parser.
export function validateArchiveBuffer(input: Buffer, profile: ArchiveProfile = "package"): Buffer {
  if (!Buffer.isBuffer(input) || input.length === 0 || BigInt(input.length) > inputLimit(profile))
    throw new Error("Invalid managed archive buffer");
  const bytes = Buffer.from(input);
  const expected = reviewedNpmIntegrity(profile);
  verifyNpmIntegrity(
    expected === undefined ? undefined : createHash("sha512").update(bytes),
    expected,
  );
  const directory = mkdtempSync(path.join(tmpdir(), "nemoclaw-archive-input-"));
  try {
    chmodSync(directory, 0o700);
    const filename = path.join(directory, "archive.tar");
    writeFileSync(filename, bytes, { flag: "wx", mode: 0o400 });
    try {
      execFileSync("/usr/bin/python3", ["-I", "-c", validator, filename, profile], {
        ...executionOptions,
        stdio: "pipe",
      });
    } catch (error) {
      throw validationFailure(error);
    }
    return bytes;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function stageArchiveStream(input: Readable, profile: ArchiveProfile = "package") {
  // Attach before the first await: an integrity stream may fail while scratch is created.
  let inputError: Error | undefined;
  const captureError = (error: Error) => {
    inputError = error;
  };
  input.on("error", captureError);
  input.pause();
  let directory: string | undefined;
  try {
    const expected = reviewedNpmIntegrity(profile);
    const hash = expected === undefined ? undefined : createHash("sha512");
    directory = await mkdtemp(path.join(tmpdir(), "nemoclaw-archive-input-"));
    await chmod(directory, 0o700);
    if (inputError) throw inputError;
    const archivePath = path.join(directory, "archive.tar");
    await pipeline(
      input,
      archiveByteLimit(profile),
      new Transform({
        transform(chunk, _encoding, callback) {
          hash?.update(chunk);
          callback(null, chunk);
        },
      }),
      createWriteStream(archivePath, { flags: "wx", mode: 0o600 }),
      { signal: AbortSignal.timeout(125_000) },
    );
    if (inputError) throw inputError;
    verifyNpmIntegrity(hash, expected);
    await chmod(archivePath, 0o400);
    await validateStagedArchive(archivePath, profile);
    if (inputError) throw inputError;
    const ownedDirectory = directory;
    input.removeListener("error", captureError);
    return { archivePath, dispose: () => rm(ownedDirectory, { recursive: true, force: true }) };
  } catch (error) {
    input.destroy();
    if (directory) {
      try {
        await rm(directory, { recursive: true, force: true });
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Archive staging and cleanup failed", {
          cause: error,
        });
      }
    }
    throw error;
  }
}

export async function stageBackupArchive(
  sourcePath: string,
  profile: ArchiveProfile = "backup",
): Promise<{
  archivePath: string;
  dispose: () => Promise<void>;
}> {
  const directory = await mkdtemp(path.join(tmpdir(), "nemoclaw-backup-input-"));
  const archivePath = path.join(directory, "archive.tar");
  const dispose = () => rm(directory, { recursive: true, force: true });
  try {
    const expected = reviewedNpmIntegrity(profile);
    const hash = expected === undefined ? undefined : createHash("sha512");
    await chmod(directory, 0o700);
    const source = await open(sourcePath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const before = await source.stat({ bigint: true });
      if (!before.isFile() || before.size <= 0n || before.size > inputLimit(profile)) {
        throw new Error("Archive input must be a regular file within its byte limit");
      }
      const staged = await open(
        archivePath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      try {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let copied = 0n;
        for (;;) {
          const { bytesRead } = await source.read(buffer, 0, buffer.length);
          if (bytesRead === 0) break;
          hash?.update(buffer.subarray(0, bytesRead));
          copied += BigInt(bytesRead);
          if (copied > inputLimit(profile)) throw new Error("Archive input exceeds its byte limit");
          let written = 0;
          while (written < bytesRead) {
            const result = await staged.write(buffer, written, bytesRead - written);
            if (result.bytesWritten === 0) throw new Error("Backup input could not be staged");
            written += result.bytesWritten;
          }
        }
        const after = await source.stat({ bigint: true });
        if (
          copied !== before.size ||
          after.size !== before.size ||
          after.mtimeNs !== before.mtimeNs ||
          after.ctimeNs !== before.ctimeNs
        ) {
          throw new Error("Backup input changed while it was staged");
        }
        await staged.sync();
      } finally {
        await staged.close();
      }
    } finally {
      await source.close();
    }
    verifyNpmIntegrity(hash, expected);
    await chmod(archivePath, 0o400);
    await validateStagedArchive(archivePath, profile);
    return { archivePath, dispose };
  } catch (error) {
    try {
      await dispose();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Backup input validation failed and scratch could not be cleaned",
      );
    }
    throw error;
  }
}
