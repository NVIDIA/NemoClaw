// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  REAL_TAR,
  restoreEnv,
  rewriteNativeArchiveFromSource,
  writeFakeOpenshell,
  writeFakeSsh,
  writeLiveExcludeApplyingSsh,
  writeNativeFile,
  writeNoHardDereferenceTar,
  writePortableUidStat,
  writeSnapshotRegistry,
} from "../support/native-snapshot.ts";

const ORIGINAL_HOME = process.env.HOME;
// This suite executes the real restore shell; provider trust publication is covered separately.
const restoreOptions = {
  prepareHermesIntegrity: async () => ({
    begin: async () => undefined,
    wrapRestoreCommand: (command: string) => ["bash", "-c", command],
    release: async () => undefined,
    assertReleased: async () => undefined,
    assertCurrent: async () => undefined,
    publish: async () => undefined,
  }),
};
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-cache-"));
process.env.HOME = TMP_HOME;
const sandboxState = await import("../../src/lib/state/sandbox");

const HERMES_FAKE_TOKEN = `ghp_${"fedcba9876543210"}`;

describe("Hermes top-level .cache backup exclusion and restore preservation", () => {
  beforeEach(() => {
    fs.rmSync(path.join(TMP_HOME, ".nemoclaw"), { recursive: true, force: true });
  });

  afterAll(() => {
    restoreEnv("HOME", ORIGINAL_HOME);
    fs.rmSync(TMP_HOME, { recursive: true, force: true });
  });

  it.each(["default-tar", "bsd-tar-fallback"] as const)(
    "excludes top-level .cache during Hermes stopped capture (%s) while keeping workspace/.cache",
    (tarMode) => {
      const fixture = fs.mkdtempSync(path.join(os.tmpdir(), `nemoclaw-hermes-cache-${tarMode}-`));
      const oldPath = process.env.PATH;
      try {
        const binDir = path.join(fixture, "bin");
        const nativeRoot = path.join(fixture, "native-home");
        tarMode === "bsd-tar-fallback" &&
          (() => {
            fs.mkdirSync(binDir, { recursive: true });
            writeNoHardDereferenceTar(binDir);
            process.env.PATH = `${binDir}:${oldPath ?? ""}`;
          })();
        writeNativeFile(
          nativeRoot,
          ".cache/uv/CACHEDIR.TAG",
          "Signature: 8a477f597d28d172789f06886806bc55",
        );
        writeNativeFile(nativeRoot, ".cache/uv/wheels-v6/entry.txt", "disposable-uv-cache");
        writeNativeFile(nativeRoot, ".hermes/config.yaml", "model: test-model\n");
        writeNativeFile(nativeRoot, "workspace/.cache/notes.txt", "user-workspace-cache");
        writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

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
        expect(archivedPaths).not.toMatch(/^\.\/\.cache(?:\/|$)/mu);
        expect(archivedPaths).toContain(".hermes/config.yaml");
        expect(archivedPaths).toContain("workspace/.cache/notes.txt");
        expect(
          fs.readFileSync(path.join(nativeRoot, ".cache/uv/wheels-v6/entry.txt"), "utf8"),
        ).toBe("disposable-uv-cache");
      } finally {
        restoreEnv("PATH", oldPath);
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it("excludes top-level .cache from the archive produced by live SSH Hermes capture", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-cache-live-"));
    const oldPath = process.env.PATH;
    const oldOpenshell = process.env.NEMOCLAW_OPENSHELL_BIN;
    const oldNativeRoot = process.env.NEMOCLAW_TEST_NATIVE_ROOT;
    try {
      const binDir = path.join(fixture, "bin");
      const nativeRoot = path.join(fixture, "native-home");
      fs.mkdirSync(binDir, { recursive: true });
      writeNativeFile(nativeRoot, ".cache/uv/wheels-v6/entry.txt", "disposable-uv-cache");
      writeNativeFile(nativeRoot, ".hermes/config.yaml", "model: test-model\n");
      writeNativeFile(nativeRoot, "workspace/.cache/notes.txt", "user-workspace-cache");
      writeFakeOpenshell(binDir);
      writeLiveExcludeApplyingSsh(binDir);
      writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
      process.env.NEMOCLAW_TEST_NATIVE_ROOT = nativeRoot;

      const backup = sandboxState.backupSandboxState("alpha");

      expect(backup.success, backup.error).toBe(true);
      const archivedPaths = spawnSync(REAL_TAR, [
        "-tf",
        path.join(backup.manifest!.backupPath, "native-home.tar"),
      ]).stdout.toString();
      expect(archivedPaths).not.toMatch(/^\.\/\.cache(?:\/|$)/mu);
      expect(archivedPaths).toContain("workspace/.cache/notes.txt");
    } finally {
      restoreEnv("PATH", oldPath);
      restoreEnv("NEMOCLAW_OPENSHELL_BIN", oldOpenshell);
      restoreEnv("NEMOCLAW_TEST_NATIVE_ROOT", oldNativeRoot);
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("rejects credentials inside workspace/.cache on Hermes without publishing a backup", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-ws-cache-cred-"));
    try {
      const nativeRoot = path.join(fixture, "native-home");
      writeNativeFile(nativeRoot, "workspace/.cache/token.txt", HERMES_FAKE_TOKEN);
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
      expect(backup.error).toContain("workspace/.cache/token.txt");
      const backupRoot = path.join(TMP_HOME, ".nemoclaw", "rebuild-backups", "alpha");
      expect(fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : []).toEqual([]);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("removes a symlinked .cache entry in BSD staging without deleting its external target", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-cache-symlink-"));
    const oldPath = process.env.PATH;
    try {
      const binDir = path.join(fixture, "bin");
      const nativeRoot = path.join(fixture, "native-home");
      const externalTarget = path.join(fixture, "external-cache");
      const externalKeep = path.join(externalTarget, "keep.txt");
      fs.mkdirSync(binDir, { recursive: true });
      writeNoHardDereferenceTar(binDir);
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      fs.mkdirSync(nativeRoot, { recursive: true });
      writeNativeFile(externalTarget, "keep.txt", "do-not-delete");
      fs.symlinkSync(externalTarget, path.join(nativeRoot, ".cache"));
      writeNativeFile(nativeRoot, ".hermes/config.yaml", "model: test-model\n");
      writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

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
      expect(archivedPaths).not.toMatch(/^\.\/\.cache(?:\/|$)/mu);
      expect(archivedPaths).toContain(".hermes/config.yaml");
      expect(fs.readFileSync(externalKeep, "utf8")).toBe("do-not-delete");
    } finally {
      restoreEnv("PATH", oldPath);
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each(["new-backup", "pre-exclusion-backup"] as const)(
    "preserves replacement .cache and discards archived .cache when restoring a Hermes %s",
    async (archiveKind) => {
      const fixture = fs.mkdtempSync(
        path.join(os.tmpdir(), `nemoclaw-hermes-cache-restore-${archiveKind}-`),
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
        writeNativeFile(sourceRoot, ".hermes/config.yaml", "model: archived-model\n");
        writeNativeFile(sourceRoot, ".hermes/.env", "SAFE_SETTING=archived\n");
        writeNativeFile(sourceRoot, ".cache/uv/old.txt", "stale-uv-cache");
        writeNativeFile(sourceRoot, "workspace/user.txt", "archived-user-state");
        writeNativeFile(sourceRoot, "workspace/.cache/user-cache.txt", "archived-workspace-cache");
        writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

        const backup = sandboxState.backupSandboxState("alpha", {
          nativeStateSource: {
            root: targetRoot,
            directory: sourceRoot,
            assertCurrent: () => undefined,
          },
        });
        expect(backup.success, backup.error).toBe(true);
        const backupPath = backup.manifest!.backupPath;

        archiveKind === "pre-exclusion-backup" &&
          rewriteNativeArchiveFromSource(backupPath, sourceRoot);

        writeNativeFile(targetRoot, ".cache/uv/live.txt", "replacement-uv-cache");
        writeNativeFile(targetRoot, "workspace/stale.txt", "remove-me");

        process.env.PATH = `${binDir}:${oldPath ?? ""}`;
        process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
        process.env.NEMOCLAW_TEST_NATIVE_ROOT = targetRoot;
        process.env.NEMOCLAW_TEST_NATIVE_HOME = targetRoot;
        process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE = targetRoot;
        process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT = "1";

        const restored = await sandboxState.restoreSandboxState(
          "alpha",
          backupPath,
          restoreOptions,
        );

        expect(restored.success, restored.error).toBe(true);
        expect(fs.readFileSync(path.join(targetRoot, ".cache/uv/live.txt"), "utf8")).toBe(
          "replacement-uv-cache",
        );
        expect(fs.existsSync(path.join(targetRoot, ".cache/uv/old.txt"))).toBe(false);
        expect(fs.readFileSync(path.join(targetRoot, ".hermes/config.yaml"), "utf8")).toBe(
          "model: archived-model\n",
        );
        expect(fs.readFileSync(path.join(targetRoot, "workspace/user.txt"), "utf8")).toBe(
          "archived-user-state",
        );
        expect(
          fs.readFileSync(path.join(targetRoot, "workspace/.cache/user-cache.txt"), "utf8"),
        ).toBe("archived-workspace-cache");
        expect(fs.existsSync(path.join(targetRoot, "workspace/stale.txt"))).toBe(false);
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

  it("succeeds when a replacement Hermes process creates non-empty .cache concurrently mid-restore", async () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-cache-race-"));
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
      writeFakeSsh(binDir, { statOwnership: true });
      writePortableUidStat(binDir, {
        matchSuffix: "/.hermes",
        createFile: path.join(targetRoot, ".cache", "uv", "concurrent.txt"),
        content: "created-during-restore",
      });
      writeNativeFile(sourceRoot, ".hermes/config.yaml", "model: archived-model\n");
      writeNativeFile(sourceRoot, ".hermes/.env", "SAFE_SETTING=archived\n");
      writeNativeFile(sourceRoot, ".cache/uv/old.txt", "stale-uv-cache");
      writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: targetRoot,
          directory: sourceRoot,
          assertCurrent: () => undefined,
        },
      });
      expect(backup.success, backup.error).toBe(true);
      const backupPath = backup.manifest!.backupPath;
      // Include .cache in the archive to simulate a pre-exclusion backup hitting the mv race.
      rewriteNativeArchiveFromSource(backupPath, sourceRoot);

      writeNativeFile(targetRoot, ".hermes/config.yaml", "model: fresh-model\n");

      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
      process.env.NEMOCLAW_TEST_NATIVE_ROOT = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_HOME = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE = targetRoot;
      process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT = "1";

      const restored = await sandboxState.restoreSandboxState("alpha", backupPath, restoreOptions);

      expect(restored.success, restored.error).toBe(true);
      expect(fs.readFileSync(path.join(targetRoot, ".cache/uv/concurrent.txt"), "utf8")).toBe(
        "created-during-restore",
      );
      expect(fs.existsSync(path.join(targetRoot, ".cache/uv/old.txt"))).toBe(false);
      expect(fs.readFileSync(path.join(targetRoot, ".hermes/config.yaml"), "utf8")).toBe(
        "model: archived-model\n",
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
  });

  it("retains top-level .cache for non-Hermes (OpenClaw) backups and restores", async () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-cache-retained-"));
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
      writeNativeFile(sourceRoot, ".cache/openclaw-marker.txt", "openclaw-archived-cache");
      writeNativeFile(sourceRoot, "workspace/user.txt", "openclaw-user-state");
      writeSnapshotRegistry(TMP_HOME, "alpha");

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
      expect(archivedPaths).toContain(".cache/openclaw-marker.txt");

      fs.mkdirSync(targetRoot, { recursive: true });
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
      process.env.NEMOCLAW_TEST_NATIVE_ROOT = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_HOME = targetRoot;
      process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE = targetRoot;
      process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT = "1";

      const restored = await sandboxState.restoreSandboxState("alpha", backup.manifest!.backupPath);
      expect(restored.success, restored.error).toBe(true);
      expect(fs.readFileSync(path.join(targetRoot, ".cache/openclaw-marker.txt"), "utf8")).toBe(
        "openclaw-archived-cache",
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
  });
});
