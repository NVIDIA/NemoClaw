// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  writeExecutable,
  writeFakeOpenshell,
  writeFakeSsh,
  writeSnapshotRegistry,
} from "../support/native-snapshot.ts";

const ORIGINAL_HOME = process.env.HOME;
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-runtime-deps-"));
process.env.HOME = TMP_HOME;
const sandboxState = await import("../../src/lib/state/sandbox");

const SDK_EXAMPLE_CONTENT = `authorization_token: 'ghp_${"exampletoken"}'`;
const QUICKJS_WASM_NOISE = `data:application/octet-stream;base64,${["AKIA", "AAB0AAAAAAAAAKMA"].join("")}`;
const REAL_TAR = spawnSync("sh", ["-c", "command -v tar"], { encoding: "utf8" }).stdout.trim();

function restoreEnv(name: string, value: string | undefined): void {
  value === undefined
    ? Reflect.deleteProperty(process.env, name)
    : Reflect.set(process.env, name, value);
}

function writeNativeFile(root: string, relativePath: string, content: string): void {
  const full = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function writeNoHardDereferenceTar(binDir: string): void {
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

function writePortableUidStat(binDir: string): void {
  writeExecutable(
    path.join(binDir, "stat"),
    `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] !== "-c" || process.argv[3] !== "%u") process.exit(95);
console.log(fs.lstatSync(process.argv.at(-1)).uid);
`,
  );
}

afterAll(() => {
  restoreEnv("HOME", ORIGINAL_HOME);
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(TMP_HOME, ".nemoclaw", "rebuild-backups"), {
    recursive: true,
    force: true,
  });
});

describe("OpenClaw legacy plugin-runtime-deps backup exclusion (#14833)", () => {
  it.each(["default", "bsd-fallback"] as const)(
    "excludes obsolete plugin-runtime-deps caches in %s prepared capture while retaining workspace state",
    (mode) => {
      const fixture = fs.mkdtempSync(path.join(os.tmpdir(), `nemoclaw-plugin-deps-${mode}-`));
      const oldPath = process.env.PATH;
      try {
        const binDir = path.join(fixture, "bin");
        const nativeRoot = path.join(fixture, "native-home");
        const modernDep =
          ".openclaw/plugin-runtime-deps/openclaw-2026.4.24-17c3fa238f70/node_modules/@anthropic-ai/sdk/src/resources/beta/sessions/resources.ts";
        const legacyDep =
          ".openclaw-data/plugin-runtime-deps/openclaw-2026.4.24-17c3fa238f70/node_modules/@tootallnate/quickjs-emscripten/dist/generated/emscripten-module.WASM_RELEASE_SYNC.js";
        const workspacePath = "workspace/.openclaw/plugin-runtime-deps/notes.txt";
        fs.mkdirSync(binDir, { recursive: true });
        mode === "bsd-fallback" && writeNoHardDereferenceTar(binDir);
        process.env.PATH = `${binDir}:${oldPath ?? ""}`;
        writeNativeFile(nativeRoot, modernDep, SDK_EXAMPLE_CONTENT);
        writeNativeFile(nativeRoot, legacyDep, QUICKJS_WASM_NOISE);
        writeNativeFile(nativeRoot, workspacePath, "user-owned notes");
        writeSnapshotRegistry(TMP_HOME, "alpha");

        const backup = sandboxState.backupSandboxState("alpha", {
          nativeStateSource: {
            root: "/sandbox",
            directory: nativeRoot,
            assertCurrent: () => undefined,
          },
        });

        expect(backup.success, backup.error).toBe(true);
        const archivedPaths = spawnSync(REAL_TAR, [
          "-tf",
          path.join(backup.manifest!.backupPath, "native-home.tar"),
        ]).stdout.toString();
        expect(archivedPaths).not.toContain("plugin-runtime-deps/openclaw-2026.4.24");
        expect(archivedPaths).not.toContain(modernDep);
        expect(archivedPaths).not.toContain(legacyDep);
        expect(archivedPaths).toContain(workspacePath);
        expect(fs.readFileSync(path.join(nativeRoot, modernDep), "utf8")).toBe(SDK_EXAMPLE_CONTENT);
        expect(fs.readFileSync(path.join(nativeRoot, legacyDep), "utf8")).toBe(QUICKJS_WASM_NOISE);
      } finally {
        restoreEnv("PATH", oldPath);
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it("passes anchored plugin-runtime-deps exclusions during live SSH capture", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-live-"));
    const oldPath = process.env.PATH;
    const oldOpenshell = process.env.NEMOCLAW_OPENSHELL_BIN;
    const oldNativeRoot = process.env.NEMOCLAW_TEST_NATIVE_ROOT;
    const oldCommandLog = process.env.NEMOCLAW_TEST_SSH_COMMAND_LOG;
    try {
      const binDir = path.join(fixture, "bin");
      const nativeRoot = path.join(fixture, "native-home");
      const commandLog = path.join(fixture, "ssh-commands.log");
      fs.mkdirSync(binDir, { recursive: true });
      writeNativeFile(nativeRoot, "workspace/keep.txt", "ok");
      writeFakeOpenshell(binDir);
      writeFakeSsh(binDir);
      writeSnapshotRegistry(TMP_HOME, "alpha");
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
      process.env.NEMOCLAW_TEST_NATIVE_ROOT = nativeRoot;
      process.env.NEMOCLAW_TEST_SSH_COMMAND_LOG = commandLog;

      const backup = sandboxState.backupSandboxState("alpha");

      expect(backup.success, backup.error).toBe(true);
      const sshCommands = fs.readFileSync(commandLog, "utf8");
      expect(sshCommands).toContain("--exclude='./.openclaw/plugin-runtime-deps'");
      expect(sshCommands).toContain("--exclude='./.openclaw-data/plugin-runtime-deps'");
    } finally {
      restoreEnv("PATH", oldPath);
      restoreEnv("NEMOCLAW_OPENSHELL_BIN", oldOpenshell);
      restoreEnv("NEMOCLAW_TEST_NATIVE_ROOT", oldNativeRoot);
      restoreEnv("NEMOCLAW_TEST_SSH_COMMAND_LOG", oldCommandLog);
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each([
    "workspace/.openclaw/plugin-runtime-deps/token.txt",
    "workspace/.openclaw-data/plugin-runtime-deps/token.txt",
  ])(
    "rejects credentials inside similarly named %s without publishing a backup",
    (relativePath) => {
      const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-cred-"));
      try {
        const nativeRoot = path.join(fixture, "native-home");
        writeNativeFile(nativeRoot, relativePath, `ghp_${"fedcba9876543210"}`);
        writeSnapshotRegistry(TMP_HOME, "alpha");

        const backup = sandboxState.backupSandboxState("alpha", {
          nativeStateSource: {
            root: "/sandbox",
            directory: nativeRoot,
            assertCurrent: () => undefined,
          },
        });

        expect(backup.success).toBe(false);
        expect(backup.error).toContain("credential-bearing or uninspectable content");
        expect(backup.error).toContain(relativePath);
        const backupRoot = path.join(TMP_HOME, ".nemoclaw", "rebuild-backups", "alpha");
        expect(fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : []).toEqual([]);
      } finally {
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it("does not traverse a symlinked .openclaw directory when pruning staged captures", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-symlink-"));
    const oldPath = process.env.PATH;
    try {
      const binDir = path.join(fixture, "bin");
      const nativeRoot = path.join(fixture, "native-home");
      const externalTarget = path.join(fixture, "external-openclaw");
      const externalKeep = path.join(externalTarget, "plugin-runtime-deps", "keep.txt");
      fs.mkdirSync(binDir, { recursive: true });
      writeNoHardDereferenceTar(binDir);
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      fs.mkdirSync(nativeRoot, { recursive: true });
      writeNativeFile(externalTarget, "plugin-runtime-deps/keep.txt", "do-not-delete");
      fs.symlinkSync(externalTarget, path.join(nativeRoot, ".openclaw"));
      writeNativeFile(nativeRoot, "keep.txt", "ok");
      writeSnapshotRegistry(TMP_HOME, "alpha");

      sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: "/sandbox",
          directory: nativeRoot,
          assertCurrent: () => undefined,
        },
      });

      expect(fs.readFileSync(externalKeep, "utf8")).toBe("do-not-delete");
    } finally {
      restoreEnv("PATH", oldPath);
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("preserves replacement plugin-runtime-deps directories when restoring a backup", async () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-restore-"));
    const oldPath = process.env.PATH;
    const oldOpenshell = process.env.NEMOCLAW_OPENSHELL_BIN;
    const oldNativeRoot = process.env.NEMOCLAW_TEST_NATIVE_ROOT;
    const oldNativeHome = process.env.NEMOCLAW_TEST_NATIVE_HOME;
    const oldNativeWorkspace = process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE;
    const oldExecuteRestore = process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT;
    try {
      const binDir = path.join(fixture, "bin");
      const sourceRoot = path.join(fixture, "source-home");
      const targetRoot = path.join(fixture, "target-home");
      fs.mkdirSync(binDir, { recursive: true });
      writeFakeOpenshell(binDir);
      writeFakeSsh(binDir);
      writePortableUidStat(binDir);
      writeNativeFile(sourceRoot, "workspace/user.txt", "archived-user-state");
      writeNativeFile(sourceRoot, ".openclaw-data/state.txt", "archived-legacy-state");
      writeNativeFile(
        sourceRoot,
        ".openclaw/plugin-runtime-deps/old/resources.ts",
        SDK_EXAMPLE_CONTENT,
      );
      writeNativeFile(
        sourceRoot,
        ".openclaw-data/plugin-runtime-deps/old/module.js",
        QUICKJS_WASM_NOISE,
      );
      writeSnapshotRegistry(TMP_HOME, "alpha");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: targetRoot,
          directory: sourceRoot,
          assertCurrent: () => undefined,
        },
      });
      expect(backup.success, backup.error).toBe(true);

      writeNativeFile(
        targetRoot,
        ".openclaw/plugin-runtime-deps/current/marker.txt",
        "fresh-modern",
      );
      writeNativeFile(
        targetRoot,
        ".openclaw-data/plugin-runtime-deps/current/marker.txt",
        "fresh-legacy",
      );
      writeNativeFile(targetRoot, "workspace/stale.txt", "remove-me");

      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
      process.env.NEMOCLAW_TEST_NATIVE_ROOT = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_HOME = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE = targetRoot;
      process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT = "1";

      const restored = await sandboxState.restoreSandboxState("alpha", backup.manifest!.backupPath);

      expect(restored.success, restored.error).toBe(true);
      expect(fs.readFileSync(path.join(targetRoot, "workspace/user.txt"), "utf8")).toBe(
        "archived-user-state",
      );
      expect(fs.existsSync(path.join(targetRoot, "workspace/stale.txt"))).toBe(false);
      expect(
        fs.readFileSync(
          path.join(targetRoot, ".openclaw/plugin-runtime-deps/current/marker.txt"),
          "utf8",
        ),
      ).toBe("fresh-modern");
      expect(
        fs.readFileSync(
          path.join(targetRoot, ".openclaw-data/plugin-runtime-deps/current/marker.txt"),
          "utf8",
        ),
      ).toBe("fresh-legacy");
      expect(fs.existsSync(path.join(targetRoot, ".openclaw/plugin-runtime-deps/old"))).toBe(false);
    } finally {
      restoreEnv("PATH", oldPath);
      restoreEnv("NEMOCLAW_OPENSHELL_BIN", oldOpenshell);
      restoreEnv("NEMOCLAW_TEST_NATIVE_ROOT", oldNativeRoot);
      restoreEnv("NEMOCLAW_TEST_NATIVE_HOME", oldNativeHome);
      restoreEnv("NEMOCLAW_TEST_NATIVE_WORKSPACE", oldNativeWorkspace);
      restoreEnv("NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT", oldExecuteRestore);
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });
});
