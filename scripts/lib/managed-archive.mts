// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFile, execFileSync } from "node:child_process";
import fs, {
  constants,
  mkdtempSync,
  writeFileSync,
  chmodSync,
  rmSync,
  readFileSync,
} from "node:fs";
import {
  appendFile,
  chmod,
  mkdtemp,
  open,
  rm,
  rename,
  readdir,
  mkdir,
  rmdir,
  lstat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createWriteStream } from "node:fs";
import { createGunzip } from "node:zlib";
import { AsyncLocalStorage } from "node:async_hooks";
import { Readable, Transform } from "node:stream";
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
const appliedCleanupCode = "NEMOCLAW_ARCHIVE_COMPLETED_CLEANUP_FAILED";

// Mark work applied only when success reaches the caller's live destination.
export async function withArchiveCleanup<T>(
  staged: { directory?: string; applied?: boolean; dispose: () => Promise<void> },
  operation: () => Promise<T>,
): Promise<T> {
  const cleanupLocation = staged.directory
    ? ". Inspect the retained directory at " + staged.directory
    : "";
  let result: T;
  try {
    result = await operation();
  } catch (error) {
    try {
      await staged.dispose();
    } catch (cleanupError) {
      if (error instanceof Error && "code" in error && error.code === appliedCleanupCode) {
        throw Object.assign(
          new AggregateError([error, cleanupError], error.message + cleanupLocation, {
            cause: error,
          }),
          {
            code: appliedCleanupCode,
            operationCompleted: true,
          },
        );
      }
      throw new AggregateError(
        [error, cleanupError],
        "Archive operation and staging cleanup failed" +
          cleanupLocation +
          (error instanceof Error ? ": " + error.message : ""),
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
    const applied = staged.applied === true;
    const message =
      (applied
        ? "Archive operation completed, but staging cleanup failed; do not retry the operation"
        : "Archive staging cleanup failed") + cleanupLocation;
    console.error(message);
    throw Object.assign(new Error(message, { cause: error }), {
      code: applied ? appliedCleanupCode : "NEMOCLAW_ARCHIVE_CLEANUP_FAILED",
      operationCompleted: applied,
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

const MiB = 1024 * 1024;
const reservations = new AsyncLocalStorage<{ bytes: number; pending: number; closed: boolean }>();
let reserved = 0;
let pending = 0;
let startingRss = 0;

export async function withArchiveBudget<T>(operation: () => Promise<T>): Promise<T> {
  if (reservations.getStore()) return operation();
  const scope = { bytes: 0, pending: 0, closed: false };
  try {
    return await reservations.run(scope, operation);
  } finally {
    scope.closed = true;
    reserved -= scope.bytes;
    pending -= scope.pending;
  }
}

// A rejected diff still owns its other fetch until that fetch has settled.
export function settleArchiveInputs<T>(inputs: Promise<T>[]): Promise<T[]> {
  return Promise.all(inputs).catch(async (error) => {
    await Promise.allSettled(inputs);
    throw error;
  });
}

// Account for in-flight allocations across callers of the same npm installation.
export function reserveArchiveBytes(bytes: number): void {
  const scope = reservations.getStore();
  if (!scope || scope.closed) throw new Error("Missing active managed archive memory budget");
  const limit = process.constrainedMemory() || 512 * MiB;
  const rss = process.memoryUsage.rss();
  if (reserved === 0) startingRss = rss;
  if (
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    bytes + Math.max(rss + pending, startingRss + reserved) > Math.floor(limit * 0.75)
  ) {
    throw new Error("Managed archive exceeds the available memory budget");
  }
  reserved += bytes;
  scope.bytes += bytes;
  pending += bytes;
  scope.pending += bytes;
}

// RSS covers completed allocations. Keep their original reservation in the scope's total.
export function finishArchiveAllocation(bytes: number): void {
  const scope = reservations.getStore();
  if (!scope || scope.closed || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > scope.pending)
    throw new Error("Invalid completed archive allocation");
  pending -= bytes;
  scope.pending -= bytes;
}

export async function withArchiveAllocation<T>(bytes: number, operation: () => Promise<T>) {
  reserveArchiveBytes(bytes);
  try {
    return await operation();
  } finally {
    finishArchiveAllocation(bytes);
  }
}

// Spool an unknown-length response before allocating the caller's result Buffer.
export async function collectManagedArchive(input: Readable): Promise<Buffer> {
  return withArchiveBudget(async () => {
    const staged = await spoolStream(input, "package", true, async (archivePath) => {
      const file = await open(archivePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const size = (await file.stat()).size;
        // Staging reserved the result one input chunk at a time. Recheck RSS before allocation.
        reserveArchiveBytes(0);
        const data = Buffer.allocUnsafeSlow(size);
        let offset = 0;
        while (offset < size) {
          const { bytesRead } = await file.read(data, offset, size - offset);
          if (bytesRead === 0) throw new Error("Unexpected end of managed archive");
          finishArchiveAllocation(bytesRead);
          offset += bytesRead;
        }
        return data;
      } finally {
        await file.close();
      }
    });
    return withArchiveCleanup(staged, async () => staged.result);
  });
}

// A paused tar 7 entry can retain the output of one whole parser write.
// Bound expanded writes, including when a caller supplies the entire gzip as a Buffer.
const readSize = 16 * 1024;

export async function readManagedTar(input: string | Buffer, sink: NodeJS.WritableStream) {
  let source: Readable;
  let gzip: boolean;
  if (Buffer.isBuffer(input)) {
    gzip = input[0] === 0x1f && input[1] === 0x8b;
    source = Readable.from(
      (function* () {
        for (let offset = 0; offset < input.length; offset += readSize)
          yield input.subarray(offset, offset + readSize);
      })(),
      { objectMode: false, highWaterMark: readSize },
    );
  } else {
    const handle = await open(input, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const magic = Buffer.alloc(2);
      await handle.read(magic, 0, 2, 0);
      gzip = magic[0] === 0x1f && magic[1] === 0x8b;
      source = fs.createReadStream(input, { fd: handle, start: 0, highWaterMark: readSize });
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
  const options = { signal: AbortSignal.timeout(125_000) };
  if (gzip) {
    const inflate = createGunzip({ chunkSize: readSize });
    const maxRatio = (sink as NodeJS.WritableStream & { maxDecompressionRatio?: number })
      .maxDecompressionRatio;
    let expanded = 0;
    const ratio = new Transform({
      transform(chunk, _encoding, callback) {
        expanded += chunk.length;
        const exceeded = maxRatio !== undefined && expanded > inflate.bytesWritten * maxRatio;
        callback(
          exceeded ? new Error("Managed archive exceeds its decompression ratio") : null,
          chunk,
        );
      },
    });
    await pipeline(source, inflate, ratio, sink, options);
  } else await pipeline(source, sink, options);
}

export function readManagedTarFile<T extends { file: string }>(
  operation: (options: Omit<T, "file">) => NodeJS.WritableStream,
  options: T,
) {
  const { file, ...streamOptions } = options;
  return readManagedTar(file, operation(streamOptions));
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
    const { stdout } = await execute(
      "/usr/bin/python3",
      ["-I", "-c", validator, filename, profile],
      executionOptions,
    );
    const { entryCount, metadataBytes } = JSON.parse(stdout);
    if (
      !Number.isSafeInteger(entryCount) ||
      entryCount < 1 ||
      !Number.isSafeInteger(metadataBytes) ||
      metadataBytes < 0
    )
      throw new Error("Invalid archive inventory");
    return { entryCount: Number(entryCount), metadataBytes: Number(metadataBytes) };
  } catch (error) {
    throw validationFailure(error);
  }
}

export function archiveByteLimit(profile: ArchiveProfile = "package", retained = false): Transform {
  const charge = retained ? AsyncLocalStorage.bind(reserveArchiveBytes) : undefined;
  let total = 0n;
  return new Transform({
    transform(chunk, _encoding, callback) {
      if (charge) {
        try {
          charge(chunk.length);
        } catch (error) {
          callback(error as Error);
          return;
        }
      }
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

// Complete extraction in a sibling directory before replacing any existing destination entries.
export async function extractManagedPackage<T>(
  destination: string,
  ownedContents: () => Promise<string[]>,
  extract: (directory: string) => Promise<T>,
): Promise<T> {
  const parent = path.dirname(path.resolve(destination));
  await mkdir(parent, { recursive: true });
  const stage = await mkdtemp(path.join(parent, ".nemoclaw-package-"));
  const fresh = path.join(stage, "new"),
    previous = path.join(stage, "old");
  let retained = false;
  const dispose = async () => {
    if (!retained) await rm(stage, { recursive: true, force: true });
  };
  return withArchiveCleanup({ directory: stage, dispose, applied: true }, async () => {
    await mkdir(fresh);
    const result = await extract(fresh);
    await mkdir(previous);
    const created = await mkdir(destination, { recursive: true });
    const moves: [string, string][] = [];
    const move = async (from: string, to: string) => {
      await rename(from, to);
      moves.push([from, to]);
    };
    const retire = async (target: string) => {
      const name = String(moves.length);
      // Record the original path before the rename so a killed process leaves a recovery map.
      await appendFile(
        path.join(previous, "original-paths.jsonl"),
        JSON.stringify([name, path.resolve(target)]) + "\n",
        { mode: 0o600 },
      );
      await move(target, path.join(previous, name));
    };
    const publish = async (from: string, to: string) => {
      const existing = await lstat(to).catch((error) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (existing?.isDirectory() && (await lstat(from)).isDirectory()) {
        // npm can install independent nested dependencies while their parent is unpacked.
        for (const entry of await readdir(from))
          await publish(path.join(from, entry), path.join(to, entry));
        return;
      }
      if (existing) await retire(to);
      await move(from, to);
    };
    try {
      for (const target of await ownedContents()) await retire(target);
      for (const name of await readdir(fresh))
        await publish(path.join(fresh, name), path.join(destination, name));
    } catch (error) {
      try {
        for (const [from, to] of moves.reverse()) await rename(to, from);
        if (created) await rmdir(destination);
      } catch (rollbackError) {
        retained = true;
        throw new AggregateError(
          [error, rollbackError],
          "Package rollback failed; previous files retained at " + previous,
        );
      }
      throw error;
    }
    return result;
  });
}

// Snapshot the original compressed bytes before an asynchronous listing or diff yields.
export async function withArchiveSnapshot<T>(input: Buffer, consume: (file: string) => Promise<T>) {
  if (!Buffer.isBuffer(input) || input.length === 0 || BigInt(input.length) > inputLimit("package"))
    throw new Error("Invalid managed archive buffer");
  const directory = mkdtempSync(path.join(tmpdir(), "nemoclaw-archive-input-"));
  return withArchiveCleanup(
    { directory, dispose: () => rm(directory, { recursive: true, force: true }) },
    async () => {
      const filename = path.join(directory, "archive.tar");
      writeFileSync(filename, input, { flag: "wx", mode: 0o400 });
      const { entryCount, metadataBytes } = await validateStagedArchive(filename, "package");
      return await withArchiveAllocation(entryCount * 2048 + metadataBytes * 4, () =>
        consume(filename),
      );
    },
  );
}

// npm's buffered listing consumers depend on synchronous Minipass entry delivery.
// Validate a private snapshot, then return those same bytes to the parser.
export function validateArchiveBuffer(input: Buffer, profile: ArchiveProfile = "package"): Buffer {
  if (!Buffer.isBuffer(input) || input.length === 0 || BigInt(input.length) > inputLimit(profile))
    throw new Error("Invalid managed archive buffer");
  const bytes = Buffer.from(input);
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

export async function stageArchiveStream(
  input: Readable,
  profile: ArchiveProfile = "package",
  retained = false,
) {
  const { result: inventory, ...staged } = await spoolStream(
    input,
    profile,
    retained,
    validateStagedArchive,
  );
  return { ...staged, inventory };
}

async function spoolStream<T>(
  input: Readable,
  profile: ArchiveProfile,
  retained: boolean,
  consume: (file: string, profile: ArchiveProfile) => Promise<T>,
) {
  // Attach before the first await: an integrity stream may fail while scratch is created.
  let inputError: Error | undefined;
  const captureError = (error: Error) => {
    inputError = error;
  };
  input.on("error", captureError);
  input.pause();
  let directory: string | undefined;
  try {
    directory = await mkdtemp(path.join(tmpdir(), "nemoclaw-archive-input-"));
    await chmod(directory, 0o700);
    if (inputError) throw inputError;
    const archivePath = path.join(directory, "archive.tar");
    await pipeline(
      input,
      archiveByteLimit(profile, retained),
      createWriteStream(archivePath, { flags: "wx", mode: 0o600 }),
      { signal: AbortSignal.timeout(125_000) },
    );
    if (inputError) throw inputError;
    await chmod(archivePath, 0o400);
    const result = await consume(archivePath, profile);
    if (inputError) throw inputError;
    const ownedDirectory = directory;
    input.removeListener("error", captureError);
    return {
      directory: ownedDirectory,
      archivePath,
      result,
      dispose: () => rm(ownedDirectory, { recursive: true, force: true }),
    };
  } catch (error) {
    input.destroy();
    if (directory) {
      try {
        await rm(directory, { recursive: true, force: true });
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Archive staging and cleanup failed. Inspect the retained directory at " + directory,
          { cause: error },
        );
      }
    }
    throw error;
  }
}

export async function stageBackupArchive(
  sourcePath: string,
  profile: ArchiveProfile = "backup",
): Promise<{
  directory: string;
  archivePath: string;
  dispose: () => Promise<void>;
}> {
  const directory = await mkdtemp(path.join(tmpdir(), "nemoclaw-backup-input-"));
  const archivePath = path.join(directory, "archive.tar");
  const dispose = () => rm(directory, { recursive: true, force: true });
  try {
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
    await chmod(archivePath, 0o400);
    await validateStagedArchive(archivePath, profile);
    return { directory, archivePath, dispose };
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
