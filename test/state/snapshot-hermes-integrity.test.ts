// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { HermesSnapshotIntegrityInputs } from "../../src/lib/state/sandbox";
import { RUNTIME_CONFIG_GUARD } from "../helpers/hermes-restart-config-seal-fixture";
import {
  restoreEnv,
  writeFakeOpenshell,
  writeFakeSsh,
  writeNativeFile,
  writePortableUidStat,
  writeSnapshotRegistry,
} from "../support/native-snapshot";

const mocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  publish: vi.fn(),
  assertCurrent: vi.fn(),
  begin: vi.fn(),
  release: vi.fn(),
  wrap: vi.fn(),
}));
const originalHome = process.env.HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-integrity-"));
process.env.HOME = home;
const sandboxState = await import("../../src/lib/state/sandbox");
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

async function withArchive(
  run: (fixture: {
    root: string;
    target: string;
    backup: string;
    config: string;
    env: string;
  }) => Promise<void>,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-snapshot-"));
  const source = path.join(root, "source");
  const target = path.join(root, "target");
  const bin = path.join(root, "bin");
  const config = "model:\n  default: openrouter-model\n  max_tokens: 512\n";
  const env = "SAFE_SETTING=archived\n";
  const saved = new Map<string, string | undefined>();
  try {
    fs.mkdirSync(bin);
    fs.mkdirSync(target);
    fs.chmodSync(target, 0o770);
    writeFakeOpenshell(bin);
    writeFakeSsh(bin);
    writePortableUidStat(bin);
    writeNativeFile(source, ".hermes/config.yaml", config);
    writeNativeFile(source, ".hermes/.env", env);
    writeNativeFile(source, ".hermes/.config-hash", "untrusted archived compatibility hash\n");
    writeNativeFile(source, "workspace/marker", "keep me");
    fs.chmodSync(path.join(source, ".hermes"), 0o3770);
    for (const file of ["config.yaml", ".env", ".config-hash"])
      fs.chmodSync(path.join(source, ".hermes", file), 0o640);
    writeSnapshotRegistry(home, "alpha", "hermes");
    const backup = sandboxState.backupSandboxState("alpha", {
      nativeStateSource: { root: target, directory: source, assertCurrent: () => undefined },
    });
    expect(backup.success, backup.error).toBe(true);
    for (const [key, value] of Object.entries({
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      NEMOCLAW_OPENSHELL_BIN: path.join(bin, "openshell"),
      NEMOCLAW_TEST_NATIVE_ROOT: target,
      NEMOCLAW_TEST_NATIVE_HOME: target,
      NEMOCLAW_TEST_NATIVE_WORKSPACE: target,
      NEMOCLAW_TEST_EXECUTE_RESTORE_SCRIPT: "1",
    })) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }
    await run({ root, target, backup: backup.manifest!.backupPath, config, env });
  } finally {
    for (const [key, value] of saved) restoreEnv(key, value);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("Hermes snapshot archive integrity boundary", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.wrap.mockImplementation((command: string) => ["bash", "-c", command]);
    mocks.prepare.mockImplementation(async () => ({
      begin: mocks.begin,
      release: mocks.release,
      assertReleased: async () => undefined,
      wrapRestoreCommand: mocks.wrap,
      publish: mocks.publish,
      assertCurrent: mocks.assertCurrent,
    }));
    fs.rmSync(path.join(home, ".nemoclaw"), { recursive: true, force: true });
  });
  afterAll(() => {
    restoreEnv("HOME", originalHome);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("stops a native directory writer before executing the real archive merge", async () => {
    await withArchive(async ({ root, target, backup, env }) => {
      const running = path.join(root, "gateway-running");
      fs.writeFileSync(running, "running");
      writeNativeFile(target, ".hermes/aaa", "enumerated before kanban");
      const statPath = path.join(root, "bin/stat");
      const moveError = path.join(root, "move-error.log");
      fs.writeFileSync(
        path.join(root, "bin/mv"),
        `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const result = spawnSync('/bin/mv', process.argv.slice(2), { encoding: 'utf8' });
if (result.status !== 0) fs.appendFileSync(${JSON.stringify(moveError)}, result.stderr);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exit(result.status ?? 1);
`,
        { mode: 0o700 },
      );
      fs.writeFileSync(
        statPath,
        `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const target = process.argv.at(-1);
if (target.endsWith('/.hermes/aaa') && fs.existsSync(${JSON.stringify(running)})) {
  fs.mkdirSync(${JSON.stringify(path.join(target, ".hermes/kanban"))}, { recursive: true });
  fs.writeFileSync(${JSON.stringify(path.join(target, ".hermes/kanban/.dispatcher.lock"))}, 'live');
}
console.log(fs.lstatSync(target).uid);
`,
      );
      // Add kanban to this archive, as in the failed public recreate.
      const manifestPath = path.join(backup, "rebuild-manifest.json");
      const archive = path.join(backup, "native-home.tar");
      const source = path.join(root, "source");
      writeNativeFile(source, ".hermes/kanban/.dispatcher.lock", "archived");
      const tar = spawnSync("tar", ["-C", source, "-cf", archive, "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      expect(tar.status, tar.stderr.toString()).toBe(0);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      manifest.nativeState.sha256 = sha(fs.readFileSync(archive));
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      // Control: the previous restore ordering let this writer create kanban
      // after the merge enumerated its target. It must reproduce the failure.
      const raced = await sandboxState.restoreSandboxState("alpha", backup, {
        prepareHermesIntegrity: mocks.prepare,
      });
      expect(raced.success).toBe(false);
      expect(raced.error).toMatch(/Native home\/workspace restore failed: (?:\/bin\/)?mv:/);
      expect(fs.readFileSync(moveError, "utf8")).toMatch(/[Dd]irectory not empty/);
      expect(mocks.release).not.toHaveBeenCalled();
      fs.rmSync(target, { recursive: true });
      fs.mkdirSync(target, { mode: 0o770 });
      writeNativeFile(target, ".hermes/aaa", "enumerated before kanban");
      mocks.begin.mockClear();
      mocks.begin.mockImplementation(async () => {
        fs.unlinkSync(running);
      });
      const result = await sandboxState.restoreSandboxState("alpha", backup, {
        prepareHermesIntegrity: mocks.prepare,
      });
      expect(result.success, result.error).toBe(true);
      expect(mocks.begin).toHaveBeenCalledExactlyOnceWith(manifest.nativeState.sha256, undefined);
      expect(fs.readFileSync(path.join(target, ".hermes/.env"), "utf8")).toBe(env);
      expect(fs.readFileSync(path.join(target, ".hermes/kanban/.dispatcher.lock"), "utf8")).toBe(
        "archived",
      );
      expect(mocks.release).toHaveBeenCalledOnce();
      expect(mocks.publish.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.release.mock.invocationCallOrder[0]!,
      );
    });
  });

  it.each([
    {
      failure: "copy",
      configure: () => mocks.wrap.mockReturnValue(["bash", "-c", "exit 53"]),
      copied: false,
    },
    {
      failure: "publication",
      configure: () => mocks.publish.mockRejectedValue(new Error("publication failed")),
      copied: true,
    },
  ])("retains archive and startup hold on $failure failure", async ({ configure, copied }) => {
    await withArchive(async ({ backup, target }) => {
      const archive = path.join(backup, "native-home.tar");
      const original = fs.readFileSync(archive);
      configure();
      const result = await sandboxState.restoreSandboxState("alpha", backup, {
        prepareHermesIntegrity: mocks.prepare,
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain(backup);
      expect(result.error).toContain("startup may remain held");
      expect(fs.readFileSync(archive)).toEqual(original);
      expect(mocks.release).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(target, "workspace/marker"))).toBe(copied);
    });
  });

  it("restores the verified archive and passes the next ordinary same-value config write without route projection", async () => {
    await withArchive(async ({ root, target, backup, config, env }) => {
      // The replacement image already owns this mutable directory; restore preserves its mode.
      fs.mkdirSync(path.join(target, ".hermes"), { mode: 0o700 });
      const strict = path.join(root, "strict");
      fs.writeFileSync(
        strict,
        `${sha("fresh config")}  ${target}/.hermes/config.yaml\n${sha("fresh env")}  ${target}/.hermes/.env\n`,
        { mode: 0o444 },
      );
      mocks.publish.mockImplementation(async (inputs: HermesSnapshotIntegrityInputs) => {
        expect(inputs).toEqual({
          config: Buffer.from(config),
          configSha256: sha(config),
          envSha256: sha(env),
        });
        const result = spawnSync(
          "python3",
          [
            "-I",
            path.join(import.meta.dirname, "../agents/hermes/hermes-snapshot-integrity.fixture.py"),
            RUNTIME_CONFIG_GUARD,
            "restored",
          ],
          {
            input: JSON.stringify({
              ...inputs,
              config: inputs.config.toString("base64"),
              root: target,
              strict,
            }),
            encoding: "utf8",
            timeout: 15_000,
          },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe("updated=1\n");
      });
      const restored = await sandboxState.restoreSandboxState("alpha", backup, {
        prepareHermesIntegrity: mocks.prepare,
      });
      expect(restored.success, restored.error).toBe(true);
      expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith({
        url: "http://localhost:8642/health",
        port: 8642,
        timeout_seconds: 90,
      });
      expect(mocks.publish).toHaveBeenCalledOnce();
      expect(fs.readFileSync(path.join(target, "workspace/marker"), "utf8")).toBe("keep me");
      expect(fs.readFileSync(path.join(target, ".hermes/config.yaml"), "utf8")).toBe(config);
      expect(fs.readFileSync(path.join(target, ".hermes/.config-hash"))).toEqual(
        fs.readFileSync(strict),
      );
    });
  });

  it.each([
    "missing",
    "duplicate",
    "config-alias",
    "env-alias",
    "directory-alias",
    "symlink",
    "hardlink",
    "oversize",
  ])("rejects %s archive input before remote mutation", async (kind) => {
    await withArchive(async ({ target, backup }) => {
      const archive = path.join(backup, "native-home.tar");
      const rewrite = spawnSync(
        "python3",
        [
          "-I",
          "-c",
          String.raw`
import io, sys, tarfile
p, case = sys.argv[1:]
with tarfile.open(p, 'w') as tar:
 def add(name, data=b'', kind=tarfile.REGTYPE):
  info=tarfile.TarInfo(name);info.type=kind;info.size=len(data) if kind==tarfile.REGTYPE else 0
  if kind in (tarfile.SYMTYPE,tarfile.LNKTYPE):info.linkname='workspace/source'
  tar.addfile(info,io.BytesIO(data))
 if case not in ('symlink','directory-alias'):add('./.hermes/config.yaml',b'model: archived\n')
 if case not in ('missing','hardlink','oversize'):add('./.hermes/.env',b'SAFE_SETTING=archived\n')
 if case=='duplicate':add('./.hermes/config.yaml',b'model: replacement\n')
 if case=='config-alias':add('.hermes/./config.yaml',b'model: replacement\n')
 if case=='env-alias':add('.hermes//.env',b'SAFE_SETTING=replacement\n')
 if case=='directory-alias':add('.hermes/config.yaml/',kind=tarfile.DIRTYPE)
 if case=='symlink':add('.hermes/config.yaml',kind=tarfile.SYMTYPE)
 if case=='hardlink':add('.hermes/.env',kind=tarfile.LNKTYPE)
 if case=='oversize':add('.hermes/.env',b'X'*(4*1024*1024+1))
`,
          archive,
          kind,
        ],
        { encoding: "utf8", timeout: 5000 },
      );
      expect(rewrite.status, rewrite.stderr).toBe(0);
      const manifestPath = path.join(backup, "rebuild-manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      manifest.nativeState.sha256 = sha(fs.readFileSync(archive));
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      writeNativeFile(target, "keep", "replacement");
      const result = await sandboxState.restoreSandboxState("alpha", backup, {
        prepareHermesIntegrity: mocks.prepare,
      });
      expect(result.success).toBe(false);
      expect(mocks.prepare).not.toHaveBeenCalled();
      expect(fs.readdirSync(target)).toEqual(["keep"]);
    });
  });

  it("refuses trust publication when snapshot content changes after filesystem restore", async () => {
    await withArchive(async ({ backup, target }) => {
      const result = await sandboxState.restoreSandboxState("alpha", backup, {
        prepareHermesIntegrity: mocks.prepare,
        authority: sandboxState.captureSnapshotRestoreAuthority(backup)!,
        validateBeforeMutation: vi
          .fn()
          .mockImplementationOnce(() => undefined)
          .mockImplementationOnce(() => undefined)
          .mockImplementationOnce(() =>
            fs.appendFileSync(path.join(backup, "native-home.tar"), "changed"),
          ),
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain("Selected snapshot content changed");
      expect(fs.existsSync(path.join(target, "workspace/marker"))).toBe(true);
      expect(mocks.publish).not.toHaveBeenCalled();
    });
  });

  it("refuses Hermes restore without orchestration-owned runtime authority", async () => {
    await withArchive(async ({ backup, target }) => {
      writeNativeFile(target, "keep", "replacement");
      const result = await sandboxState.restoreSandboxState("alpha", backup);
      expect(result.success).toBe(false);
      expect(result.error).toContain("requires prepared runtime integrity authority");
      expect(fs.readdirSync(target)).toEqual(["keep"]);
      expect(mocks.prepare).not.toHaveBeenCalled();
    });
  });

  it.each([undefined, null, {}])(
    "rejects invalid prepared integrity authority %j before restore",
    async (authority) => {
      await withArchive(async ({ backup, target }) => {
        writeNativeFile(target, "keep", "replacement");
        mocks.prepare.mockResolvedValue(authority);
        const result = await sandboxState.restoreSandboxState("alpha", backup, {
          prepareHermesIntegrity: mocks.prepare,
        });
        expect(result.success).toBe(false);
        expect(result.error).toContain("no valid runtime integrity authority");
        expect(fs.readdirSync(target)).toEqual(["keep"]);
        expect(mocks.publish).not.toHaveBeenCalled();
      });
    },
  );
});
