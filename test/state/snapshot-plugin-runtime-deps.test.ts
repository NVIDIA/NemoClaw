// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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

function writeLiveExcludeApplyingSsh(binDir: string): void {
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

  it("omits obsolete plugin-runtime-deps caches from the archive produced by live SSH capture", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-live-"));
    const oldPath = process.env.PATH;
    const oldOpenshell = process.env.NEMOCLAW_OPENSHELL_BIN;
    const oldNativeRoot = process.env.NEMOCLAW_TEST_NATIVE_ROOT;
    try {
      const binDir = path.join(fixture, "bin");
      const nativeRoot = path.join(fixture, "native-home");
      const modernDep =
        ".openclaw/plugin-runtime-deps/openclaw-2026.4.24-17c3fa238f70/node_modules/@anthropic-ai/sdk/src/resources/beta/sessions/resources.ts";
      const legacyDep =
        ".openclaw-data/plugin-runtime-deps/openclaw-2026.4.24-17c3fa238f70/node_modules/@tootallnate/quickjs-emscripten/dist/generated/emscripten-module.WASM_RELEASE_SYNC.js";
      const workspacePath = "workspace/.openclaw/plugin-runtime-deps/notes.txt";
      fs.mkdirSync(binDir, { recursive: true });
      writeNativeFile(nativeRoot, modernDep, SDK_EXAMPLE_CONTENT);
      writeNativeFile(nativeRoot, legacyDep, QUICKJS_WASM_NOISE);
      writeNativeFile(nativeRoot, workspacePath, "user-owned notes");
      writeFakeOpenshell(binDir);
      writeLiveExcludeApplyingSsh(binDir);
      writeSnapshotRegistry(TMP_HOME, "alpha");
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
      process.env.NEMOCLAW_TEST_NATIVE_ROOT = nativeRoot;

      const backup = sandboxState.backupSandboxState("alpha");

      expect(backup.success, backup.error).toBe(true);
      const archivedPaths = spawnSync(REAL_TAR, [
        "-tf",
        path.join(backup.manifest!.backupPath, "native-home.tar"),
      ]).stdout.toString();
      expect(archivedPaths).not.toContain(modernDep);
      expect(archivedPaths).not.toContain(legacyDep);
      expect(archivedPaths).toContain(workspacePath);
    } finally {
      restoreEnv("PATH", oldPath);
      restoreEnv("NEMOCLAW_OPENSHELL_BIN", oldOpenshell);
      restoreEnv("NEMOCLAW_TEST_NATIVE_ROOT", oldNativeRoot);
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

  it("removes a symlinked plugin-runtime-deps entry in BSD staging without deleting its external target", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-symlink-"));
    const oldPath = process.env.PATH;
    try {
      const binDir = path.join(fixture, "bin");
      const nativeRoot = path.join(fixture, "native-home");
      const externalTarget = path.join(fixture, "external-plugin-deps");
      const externalKeep = path.join(externalTarget, "keep.txt");
      fs.mkdirSync(binDir, { recursive: true });
      writeNoHardDereferenceTar(binDir);
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      fs.mkdirSync(path.join(nativeRoot, ".openclaw"), { recursive: true });
      writeNativeFile(externalTarget, "keep.txt", "do-not-delete");
      fs.symlinkSync(externalTarget, path.join(nativeRoot, ".openclaw", "plugin-runtime-deps"));
      writeNativeFile(nativeRoot, "keep.txt", "ok");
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
      expect(archivedPaths).toContain("keep.txt");
      expect(archivedPaths).not.toContain("plugin-runtime-deps");
      expect(fs.readFileSync(externalKeep, "utf8")).toBe("do-not-delete");
    } finally {
      restoreEnv("PATH", oldPath);
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("refuses a symlinked .openclaw directory before staged pruning without touching its target", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-symlink-"));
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

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: "/sandbox",
          directory: nativeRoot,
          assertCurrent: () => undefined,
        },
      });

      expect(backup.success).toBe(false);
      expect(backup.error).toContain(
        "Could not materialize a consistent private OpenClaw database copy",
      );
      expect(fs.readFileSync(externalKeep, "utf8")).toBe("do-not-delete");
    } finally {
      restoreEnv("PATH", oldPath);
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each(["new-backup", "pre-exclusion-backup"] as const)(
    "preserves replacement plugin-runtime-deps directories when restoring a %s",
    async (archiveKind) => {
      const fixture = fs.mkdtempSync(
        path.join(os.tmpdir(), `nemoclaw-plugin-deps-${archiveKind}-`),
      );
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
          ".openclaw/plugin-runtime-deps/old/marker.txt",
          "stale-modern-dep",
        );
        writeNativeFile(
          sourceRoot,
          ".openclaw-data/plugin-runtime-deps/old/marker.txt",
          "stale-legacy-dep",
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
        const backupPath = backup.manifest!.backupPath;

        // Simulate a complete backup created before plugin-runtime-deps was excluded.
        archiveKind === "pre-exclusion-backup" &&
          (() => {
            const archiveFile = path.join(backupPath, "native-home.tar");
            const tarRes = spawnSync(REAL_TAR, ["-C", sourceRoot, "-cf", archiveFile, "--", "."], {
              env: { ...process.env, COPYFILE_DISABLE: "1" },
            });
            expect(tarRes.status).toBe(0);
            const manifestPath = path.join(backupPath, "rebuild-manifest.json");
            const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
            manifest.nativeState.sha256 = createHash("sha256")
              .update(fs.readFileSync(archiveFile))
              .digest("hex");
            fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
          })();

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

        const restored = await sandboxState.restoreSandboxState("alpha", backupPath);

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
        expect(fs.existsSync(path.join(targetRoot, ".openclaw/plugin-runtime-deps/old"))).toBe(
          false,
        );
        expect(fs.existsSync(path.join(targetRoot, ".openclaw-data/plugin-runtime-deps/old"))).toBe(
          false,
        );
      } finally {
        restoreEnv("PATH", oldPath);
        restoreEnv("NEMOCLAW_OPENSHELL_BIN", oldOpenshell);
        restoreEnv("NEMOCLAW_TEST_NATIVE_ROOT", oldNativeRoot);
        restoreEnv("NEMOCLAW_TEST_NATIVE_HOME", oldNativeHome);
        restoreEnv("NEMOCLAW_TEST_NATIVE_WORKSPACE", oldNativeWorkspace);
        restoreEnv("NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT", oldExecuteRestore);
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it("retains similarly named .openclaw/plugin-runtime-deps state for non-OpenClaw agents across backup and restore", async () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-hermes-"));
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
      const hermesPath = ".openclaw/plugin-runtime-deps/user-data.txt";
      fs.mkdirSync(binDir, { recursive: true });
      writeFakeOpenshell(binDir);
      writeFakeSsh(binDir);
      writePortableUidStat(binDir);
      writeNativeFile(sourceRoot, hermesPath, "hermes-user-state");
      writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: targetRoot,
          directory: sourceRoot,
          assertCurrent: () => undefined,
        },
      });
      expect(backup.success, backup.error).toBe(true);
      const archivedPaths = spawnSync(REAL_TAR, [
        "-tf",
        path.join(backup.manifest!.backupPath, "native-home.tar"),
      ]).stdout.toString();
      expect(archivedPaths).toContain(hermesPath);

      fs.mkdirSync(targetRoot, { recursive: true });
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
      process.env.NEMOCLAW_TEST_NATIVE_ROOT = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_HOME = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE = targetRoot;
      process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT = "1";

      const restored = await sandboxState.restoreSandboxState("alpha", backup.manifest!.backupPath);

      expect(restored.success, restored.error).toBe(true);
      expect(fs.readFileSync(path.join(targetRoot, hermesPath), "utf8")).toBe("hermes-user-state");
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

  it("still rejects credentials under .openclaw/plugin-runtime-deps for non-OpenClaw agents", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-hermes-cred-"));
    try {
      const nativeRoot = path.join(fixture, "native-home");
      const hermesCred = ".openclaw/plugin-runtime-deps/token.txt";
      writeNativeFile(nativeRoot, hermesCred, `ghp_${"fedcba9876543210"}`);
      writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: "/sandbox",
          directory: nativeRoot,
          assertCurrent: () => undefined,
        },
      });

      expect(backup.success).toBe(false);
      expect(backup.error).toContain("credential-bearing or uninspectable content");
      expect(backup.error).toContain(hermesCred);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each([".openclaw", ".openclaw-data"] as const)(
    "refuses restoring an OpenClaw archive whose %s entry is a symbolic link before writing through it",
    async (stateDir) => {
      const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-link-restore-"));
      const oldPath = process.env.PATH;
      const oldOpenshell = process.env.NEMOCLAW_OPENSHELL_BIN;
      const oldNativeRoot = process.env.NEMOCLAW_TEST_NATIVE_ROOT;
      const oldNativeHome = process.env.NEMOCLAW_TEST_NATIVE_HOME;
      const oldNativeWorkspace = process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE;
      const oldExecuteRestore = process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT;
      try {
        const binDir = path.join(fixture, "bin");
        const sourceRoot = path.join(fixture, "source-home");
        const archivedRoot = path.join(fixture, "archived-home");
        const externalTarget = path.join(fixture, "external-openclaw-state");
        const targetRoot = path.join(fixture, "target-home");
        fs.mkdirSync(binDir, { recursive: true });
        writeFakeOpenshell(binDir);
        writeFakeSsh(binDir);
        writePortableUidStat(binDir);
        writeNativeFile(sourceRoot, "workspace/user.txt", "archived-user-state");
        writeSnapshotRegistry(TMP_HOME, "alpha");

        const backup = sandboxState.backupSandboxState("alpha", {
          nativeStateSource: {
            root: targetRoot,
            directory: sourceRoot,
            assertCurrent: () => undefined,
          },
        });
        expect(backup.success, backup.error).toBe(true);
        const backupPath = backup.manifest!.backupPath;

        // Build a pre-exclusion archive where the OpenClaw state directory is a symbolic link.
        writeNativeFile(archivedRoot, "workspace/user.txt", "archived-user-state");
        writeNativeFile(externalTarget, "plugin-runtime-deps/keep.txt", "external-keep");
        fs.symlinkSync(externalTarget, path.join(archivedRoot, stateDir));
        const archiveFile = path.join(backupPath, "native-home.tar");
        const tarRes = spawnSync(REAL_TAR, ["-C", archivedRoot, "-cf", archiveFile, "--", "."], {
          env: { ...process.env, COPYFILE_DISABLE: "1" },
        });
        expect(tarRes.status).toBe(0);
        const manifestPath = path.join(backupPath, "rebuild-manifest.json");
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        manifest.nativeState.sha256 = createHash("sha256")
          .update(fs.readFileSync(archiveFile))
          .digest("hex");
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

        writeNativeFile(
          targetRoot,
          `${stateDir}/plugin-runtime-deps/current/marker.txt`,
          "fresh-replacement",
        );

        process.env.PATH = `${binDir}:${oldPath ?? ""}`;
        process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
        process.env.NEMOCLAW_TEST_NATIVE_ROOT = targetRoot;
        process.env.NEMOCLAW_TEST_NATIVE_HOME = targetRoot;
        process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE = targetRoot;
        process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT = "1";

        const restored = await sandboxState.restoreSandboxState("alpha", backupPath);

        expect(restored.success).toBe(false);
        expect(restored.error).toContain(
          "cannot preserve OpenClaw plugin-runtime-deps through a symbolic link",
        );
        expect(
          fs.readFileSync(
            path.join(targetRoot, stateDir, "plugin-runtime-deps/current/marker.txt"),
            "utf8",
          ),
        ).toBe("fresh-replacement");
        expect(
          fs.readFileSync(path.join(externalTarget, "plugin-runtime-deps/keep.txt"), "utf8"),
        ).toBe("external-keep");
        expect(fs.existsSync(path.join(externalTarget, "agents"))).toBe(false);
      } finally {
        restoreEnv("PATH", oldPath);
        restoreEnv("NEMOCLAW_OPENSHELL_BIN", oldOpenshell);
        restoreEnv("NEMOCLAW_TEST_NATIVE_ROOT", oldNativeRoot);
        restoreEnv("NEMOCLAW_TEST_NATIVE_HOME", oldNativeHome);
        restoreEnv("NEMOCLAW_TEST_NATIVE_WORKSPACE", oldNativeWorkspace);
        restoreEnv("NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT", oldExecuteRestore);
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it("preserves replacement .openclaw-data/plugin-runtime-deps even when the archive omits .openclaw-data", async () => {
    const fixture = fs.mkdtempSync(
      path.join(os.tmpdir(), "nemoclaw-plugin-deps-no-legacy-parent-"),
    );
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
        ".openclaw-data/plugin-runtime-deps/current/marker.txt",
        "fresh-legacy",
      );
      writeNativeFile(targetRoot, ".openclaw-data/stale.txt", "remove-me");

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
      expect(
        fs.readFileSync(
          path.join(targetRoot, ".openclaw-data/plugin-runtime-deps/current/marker.txt"),
          "utf8",
        ),
      ).toBe("fresh-legacy");
      expect(fs.existsSync(path.join(targetRoot, ".openclaw-data/stale.txt"))).toBe(false);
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

  it("excludes read-only 0555 plugin-runtime-deps caches in BSD staging without altering source modes", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-ro-bsd-"));
    const oldPath = process.env.PATH;
    const nativeRoot = path.join(fixture, "native-home");
    const roParent = path.join(nativeRoot, ".openclaw-data");
    const roCache = path.join(roParent, "plugin-runtime-deps");
    const roNested = path.join(roCache, "nested");
    const roFile = path.join(roNested, "old.txt");
    const externalDir = path.join(fixture, "external-ro");
    const externalFile = path.join(externalDir, "keep.txt");
    try {
      const binDir = path.join(fixture, "bin");
      fs.mkdirSync(binDir, { recursive: true });
      writeNoHardDereferenceTar(binDir);
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      writeNativeFile(nativeRoot, "workspace/keep.txt", "ok");
      writeNativeFile(nativeRoot, ".openclaw-data/state.txt", "keep-state");
      writeNativeFile(
        nativeRoot,
        ".openclaw-data/plugin-runtime-deps/nested/old.txt",
        SDK_EXAMPLE_CONTENT,
      );
      writeNativeFile(externalDir, "keep.txt", "external-ro-keep");
      fs.symlinkSync(externalDir, path.join(roCache, "ext-link"));
      fs.chmodSync(externalDir, 0o555);
      fs.chmodSync(roNested, 0o555);
      fs.chmodSync(roCache, 0o555);
      fs.chmodSync(roParent, 0o555);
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
      expect(archivedPaths).toContain("workspace/keep.txt");
      expect(archivedPaths).toContain(".openclaw-data/state.txt");
      expect(archivedPaths).not.toContain("plugin-runtime-deps");
      expect(fs.statSync(roParent).mode & 0o777).toBe(0o555);
      expect(fs.statSync(roCache).mode & 0o777).toBe(0o555);
      expect(fs.statSync(externalDir).mode & 0o777).toBe(0o555);
      expect(fs.readFileSync(roFile, "utf8")).toBe(SDK_EXAMPLE_CONTENT);
      expect(fs.readFileSync(externalFile, "utf8")).toBe("external-ro-keep");
    } finally {
      restoreEnv("PATH", oldPath);
      fs.chmodSync(roParent, 0o755);
      fs.chmodSync(roCache, 0o755);
      fs.chmodSync(roNested, 0o755);
      fs.chmodSync(externalDir, 0o755);
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("aborts BSD-fallback backup without publishing when staged plugin-runtime-deps pruning fails", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-prune-fail-"));
    const oldPath = process.env.PATH;
    try {
      const binDir = path.join(fixture, "bin");
      const nativeRoot = path.join(fixture, "native-home");
      const realRm = spawnSync("sh", ["-c", "command -v rm"], { encoding: "utf8" }).stdout.trim();
      fs.mkdirSync(binDir, { recursive: true });
      writeNoHardDereferenceTar(binDir);
      writeExecutable(
        path.join(binDir, "rm"),
        `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.some((arg) => arg.endsWith("/plugin-runtime-deps"))) process.exit(1);
const result = spawnSync(${JSON.stringify(realRm)}, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
      );
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      writeNativeFile(nativeRoot, "workspace/keep.txt", "ok");
      writeNativeFile(nativeRoot, ".openclaw-data/plugin-runtime-deps/old.txt", "benign-cache");
      writeSnapshotRegistry(TMP_HOME, "alpha");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: "/sandbox",
          directory: nativeRoot,
          assertCurrent: () => undefined,
        },
      });

      expect(backup.success).toBe(false);
      const backupRoot = path.join(TMP_HOME, ".nemoclaw", "rebuild-backups", "alpha");
      expect(fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : []).toEqual([]);
    } finally {
      restoreEnv("PATH", oldPath);
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("discards a read-only 0555 retired cache from a pre-exclusion archive during restore", async () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-ro-restore-"));
    const oldPath = process.env.PATH;
    const oldOpenshell = process.env.NEMOCLAW_OPENSHELL_BIN;
    const oldNativeRoot = process.env.NEMOCLAW_TEST_NATIVE_ROOT;
    const oldNativeHome = process.env.NEMOCLAW_TEST_NATIVE_HOME;
    const oldNativeWorkspace = process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE;
    const oldExecuteRestore = process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT;
    const archivedRoot = path.join(fixture, "archived-home");
    const roParent = path.join(archivedRoot, ".openclaw-data");
    const roCache = path.join(roParent, "plugin-runtime-deps");
    const roNested = path.join(roCache, "nested");
    const targetRoot = path.join(fixture, "target-home");
    try {
      const binDir = path.join(fixture, "bin");
      const sourceRoot = path.join(fixture, "source-home");
      fs.mkdirSync(binDir, { recursive: true });
      writeFakeOpenshell(binDir);
      writeFakeSsh(binDir);
      writePortableUidStat(binDir);
      writeNativeFile(sourceRoot, "workspace/user.txt", "archived-user-state");
      writeSnapshotRegistry(TMP_HOME, "alpha");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: targetRoot,
          directory: sourceRoot,
          assertCurrent: () => undefined,
        },
      });
      expect(backup.success, backup.error).toBe(true);
      const backupPath = backup.manifest!.backupPath;

      writeNativeFile(archivedRoot, "workspace/user.txt", "archived-user-state");
      writeNativeFile(archivedRoot, ".openclaw-data/state.txt", "archived-legacy-state");
      writeNativeFile(archivedRoot, ".openclaw-data/plugin-runtime-deps/nested/old.txt", "stale");
      fs.chmodSync(roNested, 0o555);
      fs.chmodSync(roCache, 0o555);
      const archiveFile = path.join(backupPath, "native-home.tar");
      const tarRes = spawnSync(REAL_TAR, ["-C", archivedRoot, "-cf", archiveFile, "--", "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      expect(tarRes.status).toBe(0);
      const manifestPath = path.join(backupPath, "rebuild-manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      manifest.nativeState.sha256 = createHash("sha256")
        .update(fs.readFileSync(archiveFile))
        .digest("hex");
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      fs.mkdirSync(targetRoot, { recursive: true });
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
      process.env.NEMOCLAW_TEST_NATIVE_ROOT = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_HOME = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE = targetRoot;
      process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT = "1";

      const restored = await sandboxState.restoreSandboxState("alpha", backupPath);

      expect(restored.success, restored.error).toBe(true);
      expect(fs.readFileSync(path.join(targetRoot, "workspace/user.txt"), "utf8")).toBe(
        "archived-user-state",
      );
      expect(fs.readFileSync(path.join(targetRoot, ".openclaw-data/state.txt"), "utf8")).toBe(
        "archived-legacy-state",
      );
      expect(fs.existsSync(path.join(targetRoot, ".openclaw-data/plugin-runtime-deps"))).toBe(
        false,
      );
    } finally {
      restoreEnv("PATH", oldPath);
      restoreEnv("NEMOCLAW_OPENSHELL_BIN", oldOpenshell);
      restoreEnv("NEMOCLAW_TEST_NATIVE_ROOT", oldNativeRoot);
      restoreEnv("NEMOCLAW_TEST_NATIVE_HOME", oldNativeHome);
      restoreEnv("NEMOCLAW_TEST_NATIVE_WORKSPACE", oldNativeWorkspace);
      restoreEnv("NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT", oldExecuteRestore);
      fs.chmodSync(roCache, 0o755);
      fs.chmodSync(roNested, 0o755);
      fs.existsSync(path.join(targetRoot, ".openclaw-data")) &&
        fs.chmodSync(path.join(targetRoot, ".openclaw-data"), 0o755);
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("refuses restoring an archive with a regular file at .openclaw-data over a replacement cache", async () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-file-parent-"));
    const oldPath = process.env.PATH;
    const oldOpenshell = process.env.NEMOCLAW_OPENSHELL_BIN;
    const oldNativeRoot = process.env.NEMOCLAW_TEST_NATIVE_ROOT;
    const oldNativeHome = process.env.NEMOCLAW_TEST_NATIVE_HOME;
    const oldNativeWorkspace = process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE;
    const oldExecuteRestore = process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT;
    try {
      const binDir = path.join(fixture, "bin");
      const sourceRoot = path.join(fixture, "source-home");
      const archivedRoot = path.join(fixture, "archived-home");
      const targetRoot = path.join(fixture, "target-home");
      fs.mkdirSync(binDir, { recursive: true });
      writeFakeOpenshell(binDir);
      writeFakeSsh(binDir);
      writePortableUidStat(binDir);
      writeNativeFile(sourceRoot, "workspace/user.txt", "archived-user-state");
      writeSnapshotRegistry(TMP_HOME, "alpha");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: targetRoot,
          directory: sourceRoot,
          assertCurrent: () => undefined,
        },
      });
      expect(backup.success, backup.error).toBe(true);
      const backupPath = backup.manifest!.backupPath;

      writeNativeFile(archivedRoot, "workspace/user.txt", "archived-user-state");
      writeNativeFile(archivedRoot, ".openclaw-data", "not-a-directory");
      const archiveFile = path.join(backupPath, "native-home.tar");
      const tarRes = spawnSync(REAL_TAR, ["-C", archivedRoot, "-cf", archiveFile, "--", "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      expect(tarRes.status).toBe(0);
      const manifestPath = path.join(backupPath, "rebuild-manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      manifest.nativeState.sha256 = createHash("sha256")
        .update(fs.readFileSync(archiveFile))
        .digest("hex");
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      writeNativeFile(
        targetRoot,
        ".openclaw-data/plugin-runtime-deps/current/marker.txt",
        "fresh-legacy",
      );

      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
      process.env.NEMOCLAW_TEST_NATIVE_ROOT = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_HOME = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE = targetRoot;
      process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT = "1";

      const restored = await sandboxState.restoreSandboxState("alpha", backupPath);

      expect(restored.success).toBe(false);
      expect(restored.error).toContain(
        "cannot preserve OpenClaw plugin-runtime-deps beneath a non-directory archive entry",
      );
      expect(
        fs.readFileSync(
          path.join(targetRoot, ".openclaw-data/plugin-runtime-deps/current/marker.txt"),
          "utf8",
        ),
      ).toBe("fresh-legacy");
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

  it("merges a read-only 0555 archived .openclaw-data into an existing replacement directory without losing files", async () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-deps-ro-merge-"));
    const oldPath = process.env.PATH;
    const oldOpenshell = process.env.NEMOCLAW_OPENSHELL_BIN;
    const oldNativeRoot = process.env.NEMOCLAW_TEST_NATIVE_ROOT;
    const oldNativeHome = process.env.NEMOCLAW_TEST_NATIVE_HOME;
    const oldNativeWorkspace = process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE;
    const oldExecuteRestore = process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT;
    const archivedRoot = path.join(fixture, "archived-home");
    const roParent = path.join(archivedRoot, ".openclaw-data");
    const roCache = path.join(roParent, "plugin-runtime-deps");
    const targetRoot = path.join(fixture, "target-home");
    try {
      const binDir = path.join(fixture, "bin");
      const sourceRoot = path.join(fixture, "source-home");
      fs.mkdirSync(binDir, { recursive: true });
      writeFakeOpenshell(binDir);
      writeFakeSsh(binDir);
      writePortableUidStat(binDir);
      writeNativeFile(sourceRoot, "workspace/user.txt", "archived-user-state");
      writeSnapshotRegistry(TMP_HOME, "alpha");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: targetRoot,
          directory: sourceRoot,
          assertCurrent: () => undefined,
        },
      });
      expect(backup.success, backup.error).toBe(true);
      const backupPath = backup.manifest!.backupPath;

      writeNativeFile(archivedRoot, "workspace/user.txt", "archived-user-state");
      writeNativeFile(archivedRoot, ".openclaw-data/state.txt", "archived-state");
      writeNativeFile(archivedRoot, ".openclaw-data/plugin-runtime-deps/old.txt", "stale");
      fs.chmodSync(roCache, 0o555);
      fs.chmodSync(roParent, 0o555);
      const archiveFile = path.join(backupPath, "native-home.tar");
      const tarRes = spawnSync(REAL_TAR, ["-C", archivedRoot, "-cf", archiveFile, "--", "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      expect(tarRes.status).toBe(0);
      const manifestPath = path.join(backupPath, "rebuild-manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      manifest.nativeState.sha256 = createHash("sha256")
        .update(fs.readFileSync(archiveFile))
        .digest("hex");
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      writeNativeFile(targetRoot, ".openclaw-data/state.txt", "replacement-state");
      writeNativeFile(
        targetRoot,
        ".openclaw-data/plugin-runtime-deps/current/marker.txt",
        "fresh-legacy",
      );
      const targetParentMode = fs.statSync(path.join(targetRoot, ".openclaw-data")).mode & 0o777;

      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
      process.env.NEMOCLAW_TEST_NATIVE_ROOT = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_HOME = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE = targetRoot;
      process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT = "1";

      const restored = await sandboxState.restoreSandboxState("alpha", backupPath);

      expect(restored.success, restored.error).toBe(true);
      expect(fs.readFileSync(path.join(targetRoot, ".openclaw-data/state.txt"), "utf8")).toBe(
        "archived-state",
      );
      expect(
        fs.readFileSync(
          path.join(targetRoot, ".openclaw-data/plugin-runtime-deps/current/marker.txt"),
          "utf8",
        ),
      ).toBe("fresh-legacy");
      expect(
        fs.existsSync(path.join(targetRoot, ".openclaw-data/plugin-runtime-deps/old.txt")),
      ).toBe(false);
      expect(fs.statSync(path.join(targetRoot, ".openclaw-data")).mode & 0o777).toBe(
        targetParentMode,
      );
    } finally {
      restoreEnv("PATH", oldPath);
      restoreEnv("NEMOCLAW_OPENSHELL_BIN", oldOpenshell);
      restoreEnv("NEMOCLAW_TEST_NATIVE_ROOT", oldNativeRoot);
      restoreEnv("NEMOCLAW_TEST_NATIVE_HOME", oldNativeHome);
      restoreEnv("NEMOCLAW_TEST_NATIVE_WORKSPACE", oldNativeWorkspace);
      restoreEnv("NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT", oldExecuteRestore);
      fs.chmodSync(roParent, 0o755);
      fs.chmodSync(roCache, 0o755);
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });
});
