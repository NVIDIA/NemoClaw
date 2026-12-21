// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  restoreEnv,
  writeExecutable,
  writeFakeOpenshell,
  writeFakeSsh,
  writeNativeFile,
  writePortableUidStat,
  writeSnapshotRegistry,
} from "../support/native-snapshot.ts";

const ORIGINAL_HOME = process.env.HOME;
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-native-permissions-"));
process.env.HOME = TMP_HOME;
const sandboxState = await import("../../src/lib/state/sandbox");

afterAll(() => {
  restoreEnv("HOME", ORIGINAL_HOME);
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
});

describe("native snapshot permission preservation", () => {
  it("preserves shared dependency permissions when restoring under a restrictive umask", async () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-native-modes-"));
    const oldPath = process.env.PATH;
    const oldOpenshell = process.env.NEMOCLAW_OPENSHELL_BIN;
    const oldNativeRoot = process.env.NEMOCLAW_TEST_NATIVE_ROOT;
    const oldNativeHome = process.env.NEMOCLAW_TEST_NATIVE_HOME;
    const oldNativeWorkspace = process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE;
    const oldExecuteRestore = process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT;
    try {
      const binDir = path.join(fixture, "bin");
      const nativeRoot = path.join(fixture, "native-home");
      const dependencies = path.join(nativeRoot, ".hermes/lazy-packages");
      const shared = path.join(dependencies, "shared.py");
      const entrypoint = path.join(dependencies, "entrypoint");
      const lock = path.join(dependencies, ".lock");
      const privateState = path.join(dependencies, "private.txt");
      fs.mkdirSync(binDir);
      fs.mkdirSync(dependencies, { recursive: true });
      fs.chmodSync(dependencies, 0o770);
      fs.writeFileSync(shared, "shared dependency source\n");
      fs.chmodSync(shared, 0o660);
      fs.writeFileSync(entrypoint, "#!/bin/sh\nprintf 'restored\\n'\n");
      fs.chmodSync(entrypoint, 0o771);
      fs.writeFileSync(lock, "");
      fs.chmodSync(lock, 0o666);
      fs.writeFileSync(privateState, "private state\n");
      fs.chmodSync(privateState, 0o600);
      writeNativeFile(nativeRoot, ".hermes/config.yaml", "setting: retained\n");
      writeNativeFile(nativeRoot, ".hermes/.env", "SAFE_SETTING=archived\n");
      writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");
      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: nativeRoot,
          directory: nativeRoot,
          assertCurrent: () => undefined,
        },
      });
      expect(backup.success, backup.error).toBe(true);
      fs.rmSync(path.join(nativeRoot, ".hermes"), { recursive: true });
      writeFakeOpenshell(binDir);
      writeFakeSsh(binDir);
      const sshFixture = path.join(binDir, "ssh-fixture.js");
      fs.renameSync(path.join(binDir, "ssh"), sshFixture);
      writeExecutable(
        path.join(binDir, "ssh"),
        `#!/bin/sh\numask 0027\nexec "${process.execPath}" "${sshFixture}" "$@"\n`,
      );
      writePortableUidStat(binDir);
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      process.env.NEMOCLAW_OPENSHELL_BIN = path.join(binDir, "openshell");
      process.env.NEMOCLAW_TEST_NATIVE_ROOT = nativeRoot;
      process.env.NEMOCLAW_TEST_NATIVE_HOME = nativeRoot;
      process.env.NEMOCLAW_TEST_NATIVE_WORKSPACE = nativeRoot;
      process.env.NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT = "1";
      const restore = await sandboxState.restoreSandboxState("alpha", backup.manifest!.backupPath, {
        prepareHermesIntegrity: async () => ({
          begin: async () => undefined,
          wrapRestoreCommand: (command: string) => ["bash", "-c", command],
          release: async () => undefined,
          assertReleased: async () => undefined,
          assertCurrent: async () => undefined,
          publish: async () => undefined,
        }),
      });
      expect(restore.success, restore.error).toBe(true);
      expect(fs.readFileSync(shared, "utf8")).toBe("shared dependency source\n");
      expect(fs.readFileSync(entrypoint, "utf8")).toBe("#!/bin/sh\nprintf 'restored\\n'\n");
      expect(fs.readFileSync(lock, "utf8")).toBe("");
      expect(fs.readFileSync(privateState, "utf8")).toBe("private state\n");
      expect(fs.statSync(shared).mode & 0o777).toBe(0o660);
      expect(fs.statSync(entrypoint).mode & 0o777).toBe(0o771);
      expect(fs.statSync(lock).mode & 0o777).toBe(0o666);
      expect(fs.statSync(privateState).mode & 0o777).toBe(0o600);
      const uid = fs.statSync(nativeRoot).uid;
      expect(fs.statSync(shared).uid).toBe(uid);
      expect(fs.statSync(entrypoint).uid).toBe(uid);
      expect(fs.statSync(lock).uid).toBe(uid);
      expect(fs.statSync(privateState).uid).toBe(uid);
      expect(fs.statSync(dependencies).mode & 0o777).toBe(0o770);
      expect(fs.statSync(path.join(nativeRoot, ".nemoclaw")).mode & 0o777).toBe(0o750);
      const executed = spawnSync(entrypoint, [], { encoding: "utf8" });
      expect(executed.status, executed.stderr).toBe(0);
      expect(executed.stdout).toBe("restored\n");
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
