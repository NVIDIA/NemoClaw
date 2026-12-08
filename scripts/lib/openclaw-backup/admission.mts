// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFile, type ExecFileOptions } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

type BackupLink = { entryPath: string; linkpath: string };
type BackupOptions = { target: string } | { requiredSnapshots: unknown[] };

const exec = promisify(execFile);
async function run(executable: string, args: string[], options: ExecFileOptions) {
  try {
    await exec(executable, args, options);
  } catch (cause) {
    const error = cause as Error & { killed?: boolean; signal?: string; stderr?: string };
    if (error.killed || error.signal)
      throw new Error("Backup processing stopped before completion.");
    // Do not propagate execFile's command line, which includes private scratch paths.
    throw new Error(error.stderr?.trim().slice(-1024) || "Backup processing failed.");
  }
}
const deadlineMs = 30 * 60 * 1000;
const canonicalizer = fileURLToPath(new URL("./canonicalize.py", import.meta.url));

export async function verifyOrRestore(source: string, options: BackupOptions) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nemoclaw-openclaw-backup-"));
  let failed = false;
  let primaryError: unknown;
  try {
    const archive = path.join(directory, "validated.tar.gz");
    await run("/usr/bin/python3", ["-I", canonicalizer, source, archive], {
      timeout: deadlineMs,
      killSignal: "SIGKILL",
      maxBuffer: 8192,
      env: { PATH: "/usr/bin:/bin" },
    });
    const request = path.join(directory, "request.json");
    const output = path.join(directory, "result.json");
    await fs.writeFile(request, JSON.stringify(options), { flag: "wx", mode: 0o600 });
    const worker = fileURLToPath(new URL("./consume.mjs", import.meta.url));
    await run(process.execPath, ["--max-old-space-size=384", worker, archive, request, output], {
      timeout: deadlineMs,
      killSignal: "SIGKILL",
      maxBuffer: 16384,
      env: { ...process.env, TMPDIR: directory, TEMP: directory, TMP: directory },
    });
    const result = JSON.parse(await fs.readFile(output, "utf8"));
    return { ...result, archivePath: source };
  } catch (error) {
    failed = true;
    primaryError = error;
    throw error;
  } finally {
    try {
      await fs.rm(directory, { recursive: true, force: true });
    } catch (cleanupError) {
      if (failed)
        throw new AggregateError(
          [primaryError, cleanupError],
          "Backup processing and staging cleanup failed",
          { cause: primaryError },
        );
      throw cleanupError;
    }
  }
}

export async function downloadBackup(
  body: Readable,
  archive: string,
  createWriteStream: typeof import("node:fs").createWriteStream,
) {
  const disk = await fs.statfs(path.dirname(archive));
  let remaining = Math.floor((disk.bavail * disk.bsize - 256 * 1024 ** 2) / 3);
  const bound = new Transform({
    transform(chunk, encoding, callback) {
      remaining -= chunk.byteLength;
      callback(remaining < 0 ? new Error("Backup exceeds available scratch space.") : null, chunk);
    },
  });
  await pipeline(body, bound, createWriteStream(archive, { flags: "wx", mode: 0o600 }), {
    signal: AbortSignal.timeout(deadlineMs),
  });
}

// OpenClaw records absolute links against the producer's state directory.
// Anchor those internal targets to the archived state before checking the graph.
export function restoreLink(
  link: BackupLink,
  state: { sourcePath: string; archivePath: string } | undefined,
  platform: string,
) {
  const windows = platform === "win32";
  const sourcePaths = windows ? path.win32 : path.posix;
  if (!state || !sourcePaths.isAbsolute(link.linkpath)) return link;
  const portable = (value: string) => (windows ? value.replaceAll("\\", "/") : value);
  const components = (value: string) =>
    portable(value)
      .split("/")
      .filter((part) => part && part !== ".");
  const root = components(state.sourcePath);
  const target = components(link.linkpath);
  if (
    !sourcePaths.isAbsolute(state.sourcePath) ||
    root.includes("..") ||
    root.some((part, i) =>
      windows ? part.toLowerCase() !== target[i]?.toLowerCase() : part !== target[i],
    )
  ) {
    throw new Error("Cannot locate absolute link target within the archived state directory.");
  }
  const toState = path.posix.relative(path.posix.dirname(link.entryPath), state.archivePath);
  // Preserve '..' after a link and trailing directory requirements.
  const linkpath = [toState, ...target.slice(root.length)].filter(Boolean).join("/") || ".";
  return {
    ...link,
    linkpath: /\/(?:\.)?$/u.test(portable(link.linkpath)) ? linkpath + "/" : linkpath,
  };
}

// Walk components in filesystem order. Normalizing '..' before expanding a
// preceding symlink would classify a different destination from the kernel.
export function reachesOutside(
  link: BackupLink,
  links: Map<string, BackupLink>,
  permittedRoots: string[],
) {
  const parts = link.entryPath.split("/").slice(0, -1);
  let remaining = link.linkpath.split("/");
  let expansions = 0;
  if (link.linkpath.startsWith("/")) return true;
  while (remaining.length) {
    const component = remaining.shift();
    if (!component || component === ".") continue;
    if (component === "..") {
      if (!parts.length) return true;
      parts.pop();
      continue;
    }
    parts.push(component);
    const candidate = parts.join("/");
    const match = links.get(candidate.normalize("NFC").toLowerCase());
    if (!match) continue;
    if (match.entryPath !== candidate)
      throw new Error("Ambiguous symbolic link spelling in backup.");
    const next = match.linkpath;
    if (++expansions > 40) throw new Error("Backup exceeds the symbolic link resolution limit.");
    if (next.startsWith("/")) return true;
    parts.pop();
    remaining = next.split("/").concat(remaining);
  }
  const resolved = parts.join("/");
  return !permittedRoots.some((root) => resolved === root || resolved.startsWith(root + "/"));
}

export async function restoreToTarget(
  source: string,
  targetPath: string,
  target: { created: boolean },
) {
  let container;
  let published = false;
  let failed = false;
  let primaryError: unknown;
  try {
    container = await fs.mkdtemp(path.join(targetPath, ".openclaw-restore-"));
    const staging = path.join(container, "tree");
    const result = await verifyOrRestore(source, { target: staging });
    // The upstream verifier requires exactly one archive root.
    const contents = await fs.readdir(targetPath);
    if (contents.length !== 1 || contents[0] !== path.basename(container)) {
      throw new Error("Restore target changed during extraction.");
    }
    await fs.rename(
      path.join(staging, result.archiveRoot),
      path.join(targetPath, result.archiveRoot),
    );
    published = true;
    return { ...result, targetPath };
  } catch (error) {
    failed = true;
    primaryError = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (container) {
      try {
        await fs.rm(container, { recursive: true, force: true });
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (target.created && !published) {
      try {
        await fs.rmdir(targetPath);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length) {
      if (failed)
        throw new AggregateError(
          [primaryError, ...cleanupErrors],
          "Backup restore and staging cleanup failed",
          { cause: primaryError },
        );
      if (published) {
        const message =
          "Backup restore completed, but staging cleanup failed; do not retry the restore";
        console.error(message);
        throw Object.assign(new Error(message, { cause: new AggregateError(cleanupErrors) }), {
          code: "NEMOCLAW_RESTORE_APPLIED_CLEANUP_FAILED",
          restoreCompleted: true,
        });
      }
      throw new AggregateError(cleanupErrors, "Backup staging cleanup failed");
    }
  }
}

export function validateHardlinks(
  hardlinks: Map<string, string>,
  entries: { path: string; type: string }[],
) {
  const files = new Set(
    entries
      .filter((entry) => entry.type === "File" || entry.type === "OldFile")
      .map((entry) => entry.path),
  );
  for (const [name, initialTarget] of hardlinks) {
    let target = initialTarget;
    let depth = 0;
    while (hardlinks.has(target) && ++depth <= 40) target = hardlinks.get(target)!;
    if (!files.has(target))
      throw new Error("Backup hardlink must resolve to an archived regular file.");
    if (name.startsWith(target + "/") || target.startsWith(name + "/"))
      throw new Error(
        "Backup hardlink path cannot be an ancestor or descendant of its regular-file target.",
      );
    hardlinks.set(name, target);
  }
}
