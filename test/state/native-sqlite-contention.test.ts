// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import {
  blockNativeSshCleanup,
  REAL_TAR,
  writeExecutable,
  writeFakeOpenshell,
  writeNativeQuiescenceStates,
  writeSnapshotRegistry,
} from "../support/native-snapshot.ts";

const originalHome = process.env.HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-sqlite-contention-"));
process.env.HOME = home;
const sandboxState = await import("../../src/lib/state/sandbox.ts");
const { backupStartedSandboxState, startedSandboxBackupTransactionDeadline } =
  await import("../../src/lib/actions/sandbox/stopped-sandbox-backup.ts");
const backupsRoot = path.join(home, ".nemoclaw", "rebuild-backups");
const binDir = path.join(home, "bin");
const nativeRoot = path.join(home, "native-home");
const procRoot = path.join(home, "proc");
const stageRoot = path.join(home, "capture-stages");
const signalLog = path.join(home, "signals");
const gnuTar =
  spawnSync(REAL_TAR, ["--hard-dereference", "-cf", "-", "--files-from", "/dev/null"], {
    stdio: "ignore",
  }).status === 0;

beforeEach(() => {
  fs.rmSync(backupsRoot, { recursive: true, force: true });
  fs.rmSync(nativeRoot, { recursive: true, force: true });
  fs.rmSync(procRoot, { recursive: true, force: true });
  fs.rmSync(stageRoot, { recursive: true, force: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(nativeRoot, { recursive: true });
  fs.mkdirSync(stageRoot, { recursive: true });
  fs.writeFileSync(signalLog, "");
  fs.writeFileSync(path.join(nativeRoot, "payload.txt"), "workspace survives");
  writeFakeOpenshell(binDir);
  writeSnapshotRegistry(home, "alpha");
  writeNativeQuiescenceStates(procRoot, "T", "T", "T");
  // Execute the actual live capture command, including its SQLite subprocess,
  // exclusions, staged database replacement, and EXIT trap. Only /proc and
  // signals are isolated: the writer connection deliberately holds its lock
  // until the retry sleep, as a frozen writer would. No host process is stopped.
  writeExecutable(
    path.join(binDir, "ssh"),
    `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const command = process.argv.at(-1);
if (!command.includes("tar -C")) {
  process.stdout.write(Buffer.from([process.env.NEMOCLAW_TEST_NATIVE_ROOT, process.env.NEMOCLAW_TEST_NATIVE_ROOT, ""].join(String.fromCharCode(0))));
  process.exit(0);
}
const prelude = 'kill() { printf "%s\\\\n" "$*" >> "$NEMOCLAW_TEST_SIGNAL_LOG"; }; sleep() { :; }; ';
const result = spawnSync("sh", ["-c", prelude + command.replaceAll("/proc/", process.env.NEMOCLAW_TEST_NATIVE_PROC + "/")], {
  env: { ...process.env, TMPDIR: process.env.NEMOCLAW_TEST_CAPTURE_STAGES },
  stdio: ["ignore", "inherit", "inherit"],
  timeout: 10000,
});
process.exit(result.status ?? 95);
`,
  );
  // BSD tar spells GNU transforms differently. These fixtures contain no hard
  // links; keep real tar and every exclusion/staged member on both platforms.
  writeExecutable(
    path.join(binDir, "tar"),
    `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2).flatMap((arg) => {
  if (${gnuTar}) return [arg];
  if (arg === "--hard-dereference") return [];
  if (arg.startsWith("--transform=s")) return ["-s", arg.slice("--transform=s".length)];
  return [arg];
});
const result = spawnSync(${JSON.stringify(REAL_TAR)}, args, {
  env: { ...process.env, COPYFILE_DISABLE: "1" }, stdio: "inherit",
});
process.exit(result.status ?? 94);
`,
  );
  vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
  vi.stubEnv("NEMOCLAW_OPENSHELL_BIN", path.join(binDir, "openshell"));
  vi.stubEnv("NEMOCLAW_TEST_NATIVE_ROOT", nativeRoot);
  vi.stubEnv("NEMOCLAW_TEST_NATIVE_PROC", procRoot);
  vi.stubEnv("NEMOCLAW_TEST_CAPTURE_STAGES", stageRoot);
  vi.stubEnv("NEMOCLAW_TEST_SIGNAL_LOG", signalLog);
});

afterAll(() => {
  originalHome === undefined
    ? Reflect.deleteProperty(process.env, "HOME")
    : Reflect.set(process.env, "HOME", originalHome);
  fs.rmSync(home, { recursive: true, force: true });
});

function databasePath(stateDirectory = ".openclaw"): string {
  const file = path.join(nativeRoot, stateDirectory, "state", "openclaw.sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

function holdWriter(stateDirectory = ".openclaw"): DatabaseSync {
  const writer = new DatabaseSync(databasePath(stateDirectory));
  writer.exec(`
    PRAGMA journal_mode = DELETE;
    CREATE TABLE session_state (summary TEXT);
    INSERT INTO session_state VALUES ('before startup');
    BEGIN EXCLUSIVE;
    UPDATE session_state SET summary = 'committed startup state';
  `);
  return writer;
}

function assertResumed(attempts: number): void {
  expect(fs.readFileSync(signalLog, "utf8").trim().split("\n")).toEqual(
    Array.from({ length: attempts }, () => ["-STOP 424242", "-CONT 424242"]).flat(),
  );
  expect(fs.readdirSync(stageRoot)).toEqual([]);
  expect(fs.readFileSync(path.join(nativeRoot, "payload.txt"), "utf8")).toBe("workspace survives");
}

function assertNoBackup(): void {
  expect(fs.readdirSync(path.join(backupsRoot, "alpha"))).toEqual([]);
}

it.each([".openclaw", ".openclaw-data"])(
  "resumes a locked %s writer before retrying and preserves its committed state",
  async (stateDirectory) => {
    const writer = holdWriter(stateDirectory);
    const sleep = vi.fn(async (ms: number) => {
      expect(ms).toBe(2_000);
      assertResumed(1);
      assertNoBackup();
      writer.exec("COMMIT");
    });
    try {
      const result = await backupStartedSandboxState("alpha", { probe: () => true, sleep });
      expect(result.success, result.error).toBe(true);
      expect(sleep).toHaveBeenCalledTimes(1);
      assertResumed(2);
      expect(result.manifest?.backupComplete).toBe(true);
      expect(fs.readdirSync(path.join(backupsRoot, "alpha"))).toHaveLength(1);
      const extracted = fs.mkdtempSync(path.join(home, "extracted-"));
      const archive = path.join(result.manifest!.backupPath, "native-home.tar");
      expect(spawnSync(REAL_TAR, ["-xf", archive, "-C", extracted]).status).toBe(0);
      expect(fs.readFileSync(path.join(extracted, "payload.txt"), "utf8")).toBe(
        "workspace survives",
      );
      const restored = new DatabaseSync(
        path.join(extracted, stateDirectory, "state", "openclaw.sqlite"),
        { readOnly: true },
      );
      try {
        expect(restored.prepare("SELECT summary FROM session_state").get()).toEqual({
          summary: "committed startup state",
        });
      } finally {
        restored.close();
      }
    } finally {
      writer.close();
    }
  },
);

it("bounds persistent SQLite contention without consuming the stopped-state cleanup reserve", async () => {
  const writer = holdWriter();
  let now = Date.now();
  const deadlineMs = startedSandboxBackupTransactionDeadline(() => now);
  const deadlines: number[] = [];
  const backup = vi.fn((name: string, workDeadlineMs: number) => {
    deadlines.push(workDeadlineMs);
    const result = sandboxState.backupSandboxState(name, { deadlineMs: workDeadlineMs });
    now += 149_000;
    return result;
  });
  try {
    const result = await backupStartedSandboxState("alpha", {
      probe: () => true,
      backup,
      deadlineMs,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    expect(result).toMatchObject({
      success: false,
      nativeChurn: true,
      error: expect.stringContaining("transaction deadline"),
    });
    expect(backup).toHaveBeenCalledTimes(2);
    expect(deadlines).toEqual([deadlineMs - 30_000, deadlineMs - 30_000]);
    expect(now).toBe(deadlineMs - 30_000);
    assertResumed(2);
    assertNoBackup();
  } finally {
    writer.close();
  }
});

it.each([
  ["corrupt database", (file: string) => fs.writeFileSync(file, "not a SQLite database")],
  [
    "symlink database",
    (file: string) => fs.symlinkSync(path.join(nativeRoot, "payload.txt"), file),
  ],
  [
    "symlink companion",
    (file: string) => {
      const database = new DatabaseSync(file);
      database.exec("CREATE TABLE session_state (summary TEXT)");
      database.close();
      fs.symlinkSync(path.join(nativeRoot, "payload.txt"), `${file}-wal`);
    },
  ],
] as const)("does not retry a %s as SQLite contention", async (_kind, prepare) => {
  prepare(databasePath());
  const sleep = vi.fn();
  const result = await backupStartedSandboxState("alpha", { probe: () => true, sleep });
  expect(result.success).toBe(false);
  expect(result.nativeChurn).not.toBe(true);
  expect(sleep).not.toHaveBeenCalled();
  assertResumed(1);
  assertNoBackup();
});

it("does not retry SQLite contention after SSH cleanup fails", async () => {
  const writer = holdWriter();
  const blockedCleanup = blockNativeSshCleanup();
  const sleep = vi.fn();
  try {
    const result = await backupStartedSandboxState("alpha", { probe: () => true, sleep });
    expect(result.success).toBe(false);
    expect(result.nativeChurn).not.toBe(true);
    expect(result.error).toContain("Remove that directory before retrying.");
    expect(sleep).not.toHaveBeenCalled();
    assertResumed(1);
    assertNoBackup();
  } finally {
    blockedCleanup.restore();
    blockedCleanup.directories.forEach((directory) =>
      fs.rmSync(directory, { recursive: true, force: true }),
    );
    writer.close();
  }
});

it("keeps a locked prepared stopped-state source nonretryable", () => {
  const writer = holdWriter();
  try {
    const result = sandboxState.backupSandboxState("alpha", {
      nativeStateSource: {
        directory: nativeRoot,
        root: "/sandbox",
        assertCurrent: () => {},
      },
    });
    expect(result.success).toBe(false);
    expect(result.nativeChurn).not.toBe(true);
    expect(result.error).toContain(
      "Could not materialize a consistent private OpenClaw database copy",
    );
    expect(fs.readFileSync(signalLog, "utf8")).toBe("");
    assertNoBackup();
  } finally {
    writer.close();
  }
});
