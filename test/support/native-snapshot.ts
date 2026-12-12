// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import childProcess, { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { vi } from "vitest";

export function writeExecutable(filePath: string, source: string): void {
  fs.writeFileSync(filePath, source, { mode: 0o755 });
}

export function writeSnapshotRegistry(
  home: string,
  sandboxName: string,
  agent: "hermes" | "langchain-deepagents-code" | null = null,
): void {
  fs.mkdirSync(path.join(home, ".nemoclaw"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".nemoclaw", "sandboxes.json"),
    JSON.stringify({
      defaultSandbox: sandboxName,
      sandboxes: {
        [sandboxName]: {
          name: sandboxName,
          model: "m",
          provider: "p",
          gpuEnabled: false,
          agent,
        },
      },
    }),
  );
}

export function writeFakeOpenshell(binDir: string): void {
  writeExecutable(
    path.join(binDir, "openshell"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "sandbox" && args[1] === "ssh-config") {
  process.stdout.write("Host openshell-alpha\\n  HostName 127.0.0.1\\n  User sandbox\\n");
  process.exit(0);
}
process.exit(0);
`,
  );
}

export function writeFakeSsh(binDir: string): void {
  writeExecutable(
    path.join(binDir, "ssh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const command = process.argv.at(-1) || "";
const root = process.env.NEMOCLAW_TEST_NATIVE_ROOT;
const remoteRoot = process.env.NEMOCLAW_TEST_NATIVE_HOME || "/sandbox";
const remoteWorkspace = process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE || remoteRoot;
const commandLog = process.env.NEMOCLAW_TEST_SSH_COMMAND_LOG;
const copyTree = (source, destination) => {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(source), destination);
    return;
  }
  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true });
    for (const name of fs.readdirSync(source)) {
      copyTree(path.join(source, name), path.join(destination, name));
    }
    return;
  }
  fs.copyFileSync(source, destination);
};
if (commandLog) fs.appendFileSync(commandLog, command + "\\n---\\n");
if (!root) process.exit(90);
if (command.includes("printf '%s\\\\0%s\\\\0'")) {
  process.stdout.write(Buffer.from(remoteRoot + "\\0" + remoteWorkspace + "\\0"));
  process.exit(0);
}

if (command.includes("tar -C")) {
  const churnMarker = process.env.NEMOCLAW_TEST_NATIVE_CHURN_MARKER;
  if (churnMarker && !fs.existsSync(churnMarker)) {
    fs.writeFileSync(churnMarker, "churned");
    process.exit(21);
  }
  const procRoot = process.env.NEMOCLAW_TEST_NATIVE_PROC;
  if (procRoot) {
    const prelude = 'kill() { printf "%s\\\\n" "$*" >> "$NEMOCLAW_TEST_SIGNAL_LOG"; }; sleep() { :; }; tar() { command tar -C "$NEMOCLAW_TEST_NATIVE_ROOT" -cf - .; }; ';
    const capture = spawnSync("sh", ["-c", prelude + command.replaceAll("/proc/", procRoot + "/")], {
      stdio: ["ignore", "inherit", "inherit"],
      timeout: 3000,
    });
    process.exit(capture.status ?? 95);
  }
  const captureBytes = process.env.NEMOCLAW_TEST_CAPTURE_BYTES;
  if (captureBytes) {
    process.stdout.write(Buffer.alloc(Number(captureBytes), 120));
    process.exit(0);
  }
  const copyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-native-capture-test-"));
  try {
    for (const name of fs.readdirSync(root)) {
      copyTree(path.join(root, name), path.join(copyRoot, name));
    }
    fs.rmSync(path.join(copyRoot, ".nemoclaw", "config.json"), { force: true });
    fs.rmSync(path.join(copyRoot, ".nemoclaw", "blueprints"), { recursive: true, force: true });
    fs.rmSync(path.join(copyRoot, ".deepagents", ".nemoclaw-observability-enabled"), { force: true });
    fs.rmSync(path.join(copyRoot, ".openclaw", ".nemoclaw-post-upgrade-doctor"), { force: true });
    const sessionDirectory = path.join(copyRoot, ".openclaw", "agents", "main", "sessions");
    if (fs.existsSync(sessionDirectory)) {
      for (const name of fs.readdirSync(sessionDirectory)) {
        if (name.startsWith("nemoclaw-onboard-warmup-")) {
          fs.rmSync(path.join(sessionDirectory, name), { recursive: true, force: true });
        }
      }
    }
    const hardDereferenceSupported = spawnSync("tar", ["--hard-dereference", "-cf", "-", "--files-from", "/dev/null"], { stdio: "ignore" }).status === 0;
    const tarArgs = hardDereferenceSupported
      ? ["-C", copyRoot, "--hard-dereference", "-cf", "-", "--", "."]
      : ["-C", copyRoot, "-cf", "-", "--", "."];
    process.exit(spawnSync("tar", tarArgs, { env: { ...process.env, COPYFILE_DISABLE: "1" }, stdio: ["ignore", "inherit", "inherit"] }).status ?? 91);
  } finally {
    fs.rmSync(copyRoot, { recursive: true, force: true });
  }
}
if (command.includes("nemoclaw-native-restore")) {
  if (process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT === "1") {
    const restored = spawnSync("sh", ["-c", command], {
      stdio: ["inherit", "inherit", "inherit"],
    });
    process.exit(restored.status ?? 94);
  }
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-native-restore-test-"));
  try {
    const extracted = spawnSync("tar", ["--no-same-owner", "-xf", "-", "-C", stage], { stdio: ["inherit", "inherit", "inherit"] });
    if (extracted.status !== 0) process.exit(extracted.status ?? 92);
    const walk = (current) => {
      for (const name of fs.readdirSync(current)) {
        const full = path.join(current, name);
        const stat = fs.lstatSync(full);
        if (stat.isDirectory()) {
          walk(full);
        } else if (stat.isFile() && stat.nlink > 1) {
          process.exit(21);
        }
      }
    };
    walk(stage);
    for (const entry of fs.readdirSync(root)) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
    for (const entry of fs.readdirSync(stage)) {
      copyTree(path.join(stage, entry), path.join(root, entry));
    }
    process.exit(0);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
process.exit(93);
`,
  );
}

/** Block temporary SSH-state cleanup so capture failure remains non-retryable. */
export function blockNativeSshCleanup(): { restore: () => void; directories: string[] } {
  const originalRemove = fs.rmSync;
  const directories: string[] = [];
  const remove = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
    if (typeof target === "string" && path.basename(target).startsWith("nemoclaw-native-state-")) {
      directories.push(target);
      throw new Error("cleanup blocked");
    }
    return originalRemove(target, options);
  });
  return { restore: () => remove.mockRestore(), directories };
}

export function writeNativeQuiescenceStates(
  procRoot: string,
  leader: string,
  first: string | null,
  second: string | null,
): void {
  const pidRoot = path.join(procRoot, "424242");
  fs.mkdirSync(path.join(pidRoot, "task"), { recursive: true });
  fs.writeFileSync(
    path.join(pidRoot, "status"),
    `Uid:\t${process.getuid?.() ?? 0}\nState:\t${leader}\n`,
  );
  writeTaskState(path.join(pidRoot, "task", "424242"), first);
  writeTaskState(path.join(pidRoot, "task", "424243"), second);
}

function writeTaskState(taskRoot: string, state: string | null): void {
  if (state === null) return;
  fs.mkdirSync(taskRoot);
  if (state) fs.writeFileSync(path.join(taskRoot, "status"), `State:\t${state}\n`);
}

/** Use real tar with explicit member order to exercise archive-tail movement deterministically. */
export function useOrderedNativeCapture(directory: string, entries: string[]): void {
  const originalSpawn = childProcess.spawnSync;
  vi.spyOn(childProcess, "spawnSync").mockImplementation((...args) => {
    if (Array.isArray(args[1]) && args[1].includes("nemoclaw-stopped-native-capture")) {
      return Reflect.apply(originalSpawn, childProcess, [
        "tar",
        ["-C", directory, "-cf", "-", "--", ...entries],
        args[2],
      ]);
    }
    return Reflect.apply(originalSpawn, childProcess, args);
  });
}

export function tarHeader(
  entryPath: string,
  content: Buffer,
  options: { type?: string; linkTarget?: string } = {},
): Buffer {
  const header = Buffer.alloc(512, 0);
  const type = options.type ?? "0";
  header.write(entryPath, 0, Math.min(entryPath.length, 100), "utf8");
  header.write("0000644\0", 100, 8, "utf8");
  header.write("0001000\0", 108, 8, "utf8");
  header.write("0001000\0", 116, 8, "utf8");
  const size = ["0", "S", "x", "g"].includes(type) ? content.length : 0;
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "utf8");
  header.write(
    `${Math.floor(Date.now() / 1000)
      .toString(8)
      .padStart(11, "0")}\0`,
    136,
    12,
    "utf8",
  );
  header.write(type, 156, 1, "utf8");
  if (options.linkTarget) {
    header.write(options.linkTarget, 157, Math.min(options.linkTarget.length, 100), "utf8");
  }
  header.write("ustar\0", 257, 6, "utf8");
  header.write("00", 263, 2, "utf8");
  header.fill(0x20, 148, 156);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
  return header;
}

export function paddedTarPayload(content: Buffer): Buffer {
  const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
  content.copy(padded);
  return padded;
}

export function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (Buffer.byteLength(`${length}${body}`) !== length) {
    length = Buffer.byteLength(`${length}${body}`);
  }
  return Buffer.from(`${length}${body}`, "utf8");
}

export const REAL_TAR = spawnSync("sh", ["-c", "command -v tar"], {
  encoding: "utf8",
}).stdout.trim();

export function restoreEnv(name: string, value: string | undefined): void {
  value === undefined
    ? Reflect.deleteProperty(process.env, name)
    : Reflect.set(process.env, name, value);
}

export function writeNativeFile(root: string, relativePath: string, content: string): void {
  const full = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

export function writeNoHardDereferenceTar(binDir: string): void {
  writeExecutable(
    path.join(binDir, "tar"),
    `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.includes("--hard-dereference")) process.exit(64);
const result = spawnSync(${JSON.stringify(REAL_TAR)}, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
  );
}

export interface PortableUidStatHook {
  matchSuffix: string;
  createFile: string;
  content: string;
}

export function writePortableUidStat(binDir: string, hook?: PortableUidStatHook): void {
  const hookScript = hook
    ? `
const target = process.argv.at(-1);
if (target && target.endsWith(${JSON.stringify(hook.matchSuffix)})) {
  const createFile = ${JSON.stringify(hook.createFile)};
  fs.mkdirSync(path.dirname(createFile), { recursive: true });
  fs.writeFileSync(createFile, ${JSON.stringify(hook.content)});
}
`
    : "";
  writeExecutable(
    path.join(binDir, "stat"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
if (process.argv[2] !== "-c" || process.argv[3] !== "%u") process.exit(95);
${hookScript}
console.log(fs.lstatSync(process.argv.at(-1)).uid);
`,
  );
}

export function writeLiveExcludeApplyingSsh(binDir: string): void {
  writeExecutable(
    path.join(binDir, "ssh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const command = process.argv.at(-1) || "";
const root = process.env.NEMOCLAW_TEST_NATIVE_ROOT;
if (!root) process.exit(90);
if (command.includes("printf")) {
  process.stdout.write(Buffer.from(["/sandbox", "/sandbox", ""].join(String.fromCharCode(0))));
  process.exit(0);
}
if (!command.includes("tar -C")) process.exit(93);
const excludes = [...command.matchAll(/--exclude='([^']+)'/g)].map((m) => m[1]);
const gnuTar =
  spawnSync(${JSON.stringify(REAL_TAR)}, ["--hard-dereference", "-cf", "-", "--files-from", "/dev/null"], {
    stdio: "ignore",
  }).status === 0;
if (gnuTar) {
  const result = spawnSync(
    ${JSON.stringify(REAL_TAR)},
    ["-C", root, "--hard-dereference", ...excludes.map((e) => "--exclude=" + e), "-cf", "-", "."],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  process.exit(result.status ?? 91);
}
const stage = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-live-exclude-stage-"));
try {
  fs.cpSync(root, stage, { recursive: true, verbatimSymlinks: true });
  for (const pattern of excludes) {
    const trimmed = pattern.startsWith("./") ? pattern.slice(2) : pattern;
    if (!trimmed || trimmed.includes("*")) continue;
    fs.rmSync(path.join(stage, trimmed), { recursive: true, force: true });
  }
  const result = spawnSync(${JSON.stringify(REAL_TAR)}, ["-C", stage, "-cf", "-", "--", "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  process.exit(result.status ?? 92);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
`,
  );
}

export function rewriteNativeArchiveFromSource(backupPath: string, sourceRoot: string): void {
  const archiveFile = path.join(backupPath, "native-home.tar");
  const tarRes = spawnSync(REAL_TAR, ["-C", sourceRoot, "-cf", archiveFile, "--", "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  if (tarRes.status !== 0) {
    throw new Error(`tar rewrite failed with status ${String(tarRes.status)}`);
  }
  const manifestPath = path.join(backupPath, "rebuild-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.nativeState.sha256 = createHash("sha256")
    .update(fs.readFileSync(archiveFile))
    .digest("hex");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}
