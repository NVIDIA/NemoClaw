// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// GHSA-72fp-85cc-g945: on a Node runtime without zlib.ZstdDecompress, tar 7.5.22 through 7.x
// crashes the process when its async named-file API reads input that starts with the Zstandard
// magic bytes. Run inside a managed image, this proof checks that every in-range tar copy under the
// given roots rejects that input without an uncaught exception. Each copy runs in its own child
// under a deadline, so a crash or hang fails the proof instead of taking it down.
//
//   node managed-zstd-archive-proof.mts <search-root>...
//
// TAR_ZSTD_PROOF_REMOVE_NATIVE_ZSTD=1 removes zlib.ZstdDecompress in each child. Use it as a
// negative control: the proof must then fail for every in-range copy.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

const CHILD_FLAG = "--child";
const CHILD_TIMEOUT_MS = 30_000;
const CALL_DEADLINE_MS = 5_000;
// The advisory's proof-of-concept input: Zstandard magic followed by four bytes that are not a frame.
const TRUNCATED_ZSTD = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x01, 0x02, 0x03, 0x04]);

type TarCopy = { path: string; version: string };
type Outcome = "resolved" | "rejected" | "pending";
type CallResult = { outcome: Outcome; error?: string };
type ChildReport = { passed: boolean; uncaught: string[]; results: Record<string, CallResult> };

function inAdvisoryRange(version: string): boolean {
  const [major, minor, patch] = version.split(/[.-]/u).map(Number);
  return major === 7 && (minor > 5 || (minor === 5 && patch >= 22));
}

function findTarCopies(roots: readonly string[]): TarCopy[] {
  const found = new Map<string, TarCopy>();
  const visit = (directory: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      // Symlinked package directories are reached through their real location.
      if (!entry.isDirectory()) continue;
      const child = path.join(directory, entry.name);
      if (entry.name === "tar" && path.basename(directory) === "node_modules") {
        const manifest = path.join(child, "package.json");
        if (fs.existsSync(manifest)) {
          const { name, version } = JSON.parse(fs.readFileSync(manifest, "utf8"));
          if (name === "tar") found.set(child, { path: child, version });
        }
      }
      visit(child);
    }
  };
  for (const root of roots) visit(path.resolve(root));
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}

async function settle(promise: Promise<unknown>): Promise<CallResult> {
  const result: CallResult = { outcome: "pending" };
  // Keep the deadline referenced: an unsettled tar promise holds nothing else open.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise.then(
      () => {
        result.outcome = "resolved";
      },
      (reason: unknown) => {
        result.outcome = "rejected";
        result.error =
          reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
      },
    ),
    new Promise((resolve) => {
      deadline = setTimeout(resolve, CALL_DEADLINE_MS);
    }),
  ]);
  clearTimeout(deadline);
  return result;
}

// Load the copy's own ESM entry so module resolution cannot substitute another tar.
async function importTar(tarDirectory: string) {
  const manifest = JSON.parse(fs.readFileSync(path.join(tarDirectory, "package.json"), "utf8"));
  const root = manifest.exports?.["."];
  const entry: unknown = root?.import?.default ?? root?.import ?? manifest.module;
  if (typeof entry !== "string") throw new Error(`No ESM entry for tar at ${tarDirectory}`);
  return import(pathToFileURL(path.join(tarDirectory, entry)).href);
}

async function runChild(tarDirectory: string): Promise<void> {
  if (process.env.TAR_ZSTD_PROOF_REMOVE_NATIVE_ZSTD === "1") {
    // tar loads as ESM, so update the builtin's ESM bindings as well as the CommonJS object.
    (zlib as unknown as Record<string, unknown>).ZstdDecompress = undefined;
    syncBuiltinESMExports();
  }
  const uncaught: string[] = [];
  process.on("uncaughtException", (error: Error) => {
    uncaught.push(`${error.name}: ${error.message}`);
  });

  const tar = await importTar(tarDirectory);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tar-zstd-proof-"));
  try {
    const source = path.join(scratch, "src");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "ok"), "control");
    const control = path.join(scratch, "control.tar");
    tar.c({ sync: true, file: control, cwd: source }, ["ok"]);
    const zstd = path.join(scratch, "truncated.tar.zst");
    fs.writeFileSync(zstd, TRUNCATED_ZSTD);
    const target = (name: string) => {
      const directory = path.join(scratch, name);
      fs.mkdirSync(directory);
      return directory;
    };

    const listed: string[] = [];
    const results = {
      controlExtract: await settle(tar.x({ file: control, cwd: target("control-out") })),
      controlList: await settle(
        tar.t({ file: control, onReadEntry: (entry: { path: string }) => listed.push(entry.path) }),
      ),
      zstdExtract: await settle(tar.x({ file: zstd, cwd: target("zstd-out") })),
      zstdList: await settle(tar.t({ file: zstd })),
    };
    const extracted = path.join(scratch, "control-out", "ok");
    const passed =
      uncaught.length === 0 &&
      results.controlExtract.outcome === "resolved" &&
      fs.existsSync(extracted) &&
      fs.readFileSync(extracted, "utf8") === "control" &&
      results.controlList.outcome === "resolved" &&
      listed.join(",") === "ok" &&
      results.zstdExtract.outcome === "rejected" &&
      results.zstdList.outcome === "rejected";
    const report: ChildReport = { passed, uncaught, results };
    process.stdout.write(`${JSON.stringify(report)}\n`);
    process.exitCode = passed ? 0 : 1;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function runCopy(copy: TarCopy) {
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(import.meta.url), CHILD_FLAG, copy.path],
    { encoding: "utf8", timeout: CHILD_TIMEOUT_MS, env: process.env },
  );
  let report: ChildReport | null = null;
  try {
    report = JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "") as ChildReport;
  } catch {
    report = null;
  }
  return {
    ...copy,
    status: child.status,
    signal: child.signal,
    timedOut: (child.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
    stderr: child.stderr.trim().slice(-2000),
    report,
    passed: child.status === 0 && report?.passed === true,
  };
}

function runParent(roots: readonly string[]): void {
  if (roots.length === 0) throw new Error("usage: managed-zstd-archive-proof.mts <search-root>...");
  const copies = findTarCopies(roots);
  const tested = copies.filter((copy) => inAdvisoryRange(copy.version)).map(runCopy);
  const record = {
    advisory: "GHSA-72fp-85cc-g945",
    node: process.version,
    arch: process.arch,
    nativeZstdDecompress: typeof zlib.ZstdDecompress === "function",
    nativeZstdRemovedInChildren: process.env.TAR_ZSTD_PROOF_REMOVE_NATIVE_ZSTD === "1",
    roots,
    outOfRange: copies.filter((copy) => !inAdvisoryRange(copy.version)),
    tested,
    passed: tested.every((copy) => copy.passed),
  };
  process.stdout.write(`${JSON.stringify(record)}\n`);
  if (!record.passed) {
    process.stderr.write(`${record.advisory} proof failed for ${roots.join(", ")}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[2] === CHILD_FLAG) {
  await runChild(process.argv[3] ?? "");
} else {
  runParent(process.argv.slice(2));
}
