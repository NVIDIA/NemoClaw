// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../adapters/openshell/runtime", () => ({
  captureOpenshell: vi.fn(),
}));

import { accessVmFile } from "../../adapters/fs/vm-file-access";

import { applyOpenShellVmDnsMonkeypatch, shouldApplyVmDnsMonkeypatch } from "./vm-dns-monkeypatch";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-vm-dns-monkeypatch-"));
  tempDirs.push(dir);
  return dir;
}

function sandboxRootfs(stateDir: string, sandboxId = "abc"): string {
  return path.join(stateDir, "vm-driver", "sandboxes", sandboxId, "rootfs");
}

function sandboxDir(stateDir: string, sandboxId = "abc"): string {
  return path.join(stateDir, "vm-driver", "sandboxes", sandboxId);
}

function writeRecognizedInit(rootfs: string): void {
  fs.mkdirSync(path.join(rootfs, "srv"), { recursive: true });
  fs.writeFileSync(
    path.join(rootfs, "srv", "openshell-vm-sandbox-init.sh"),
    [
      "elif ip link show eth0 >/dev/null 2>&1; then",
      "    if [ ! -s /etc/resolv.conf ]; then",
      '        echo "nameserver 8.8.8.8" > /etc/resolv.conf',
      '        echo "nameserver 8.8.4.4" >> /etc/resolv.conf',
      "    fi",
      "fi",
      "",
    ].join("\n"),
  );
}

function writeRootfsFiles(rootfs: string, resolver: string): void {
  fs.mkdirSync(path.join(rootfs, "etc"), { recursive: true });
  fs.writeFileSync(path.join(rootfs, "etc", "resolv.conf"), resolver);
  writeRecognizedInit(rootfs);
}

describe("OpenShell VM DNS monkeypatch", () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accesses VM files without importing Python modules from the working directory", () => {
    const fixture = fs.realpathSync(makeTempDir());
    const marker = path.join(fixture, "imported");
    const target = path.join(fixture, "resolver");
    fs.writeFileSync(target, "before");
    fs.writeFileSync(
      path.join(fixture, "json.py"),
      `from pathlib import Path\nPath(${JSON.stringify(marker)}).touch()\nraise RuntimeError('workspace module imported')\n`,
    );
    const control = spawnSync("python3", ["-c", "import json"], {
      cwd: fixture,
      encoding: "utf8",
      timeout: 5000,
    });
    expect(control.status).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
    fs.unlinkSync(marker);

    const adapter = fileURLToPath(new URL("../../adapters/fs/vm-file-access.ts", import.meta.url));
    const result = spawnSync(
      process.execPath,
      [
        "--require",
        fileURLToPath(import.meta.resolve("tsx/cjs")),
        "-e",
        `const { accessVmFile } = require(${JSON.stringify(adapter)});
         const target = ${JSON.stringify(target)};
         const before = accessVmFile(target);
         accessVmFile(target, { before, after: 'after' });
         console.log(JSON.stringify({ before, after: accessVmFile(target) }));`,
      ],
      { cwd: fixture, encoding: "utf8", timeout: 10000 },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ before: "before", after: "after" });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it.each(["é", "\u0001"])("reads a byte-limited VM file containing %j", (character) => {
    const target = path.join(fs.realpathSync(makeTempDir()), "resolver");
    const content = character.repeat((1024 * 1024) / Buffer.byteLength(character));
    fs.writeFileSync(target, content);
    expect(accessVmFile(target)).toBe(content);
    accessVmFile(target, { before: content, after: "updated\r\n" });
    expect(accessVmFile(target)).toBe("updated\r\n");
  });

  it("rejects oversized UTF-8 reads and replacements without changing existing data", () => {
    const target = path.join(fs.realpathSync(makeTempDir()), "resolver");
    const oversized = "é".repeat(512 * 1024 + 1);
    fs.writeFileSync(target, oversized);
    expect(() => accessVmFile(target)).toThrow("VM file exceeds size limit");
    expect(fs.readFileSync(target, "utf8")).toBe(oversized);
    fs.writeFileSync(target, "original");
    expect(() => accessVmFile(target, { before: "original", after: oversized })).toThrow(
      "VM replacement exceeds size limit",
    );
    expect(fs.readFileSync(target, "utf8")).toBe("original");
    fs.unlinkSync(target);
    expect(() => accessVmFile(target, { before: null, after: oversized })).toThrow(
      "VM replacement exceeds size limit",
    );
    expect(fs.existsSync(target)).toBe(false);
  });

  it("does not attempt non-VM sandboxes", () => {
    const capture = vi.fn();

    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { openshellDriver: "kubernetes" },
      {
        capture,
        env: {},
        platform: "darwin",
        stateDir: makeTempDir(),
      },
    );

    expect(result).toMatchObject({
      attempted: false,
      changed: false,
      ok: false,
      status: "skipped",
    });
    expect(result.reason).toContain("not an OpenShell VM sandbox");
    expect(capture).not.toHaveBeenCalled();
  });

  it("does not attempt non-Darwin VM sandboxes unless force-enabled", () => {
    const capture = vi.fn();

    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { openshellDriver: "vm" },
      {
        capture,
        env: {},
        platform: "linux",
        stateDir: makeTempDir(),
      },
    );

    expect(result).toMatchObject({
      attempted: false,
      changed: false,
      ok: false,
      status: "skipped",
    });
    expect(result.reason).toContain("not running on macOS");
    expect(capture).not.toHaveBeenCalled();
    expect(shouldApplyVmDnsMonkeypatch({ openshellDriver: "vm" }, "linux", {})).toBe(false);
    expect(
      shouldApplyVmDnsMonkeypatch({ openshellDriver: "vm" }, "linux", {
        NEMOCLAW_FORCE_VM_DNS_MONKEYPATCH: "1",
      }),
    ).toBe(true);
  });

  it("honors the VM DNS monkeypatch kill switch", () => {
    const capture = vi.fn();

    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { openshellDriver: "vm" },
      {
        capture,
        env: { NEMOCLAW_DISABLE_VM_DNS_MONKEYPATCH: "1" },
        platform: "darwin",
        stateDir: makeTempDir(),
      },
    );

    expect(result).toMatchObject({
      attempted: false,
      changed: false,
      ok: false,
      status: "skipped",
    });
    expect(result.reason).toContain("disabled");
    expect(capture).not.toHaveBeenCalled();
  });

  it("puts gvproxy DNS first while preserving resolver options and private resolvers", () => {
    const stateDir = makeTempDir();
    const rootfs = sandboxRootfs(stateDir);
    writeRootfsFiles(
      rootfs,
      [
        "search corp.example",
        "options ndots:5",
        "nameserver 8.8.8.8",
        "nameserver 10.0.0.2",
        "nameserver 192.168.127.1",
        "nameserver 10.0.0.2",
        "nameserver 8.8.4.4",
        "",
      ].join("\n"),
    );

    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { openshellDriver: "vm" },
      {
        capture: () => ({ status: 0, output: "Id: abc\n" }),
        platform: "darwin",
        stateDir,
      },
    );

    expect(result).toMatchObject({
      attempted: true,
      changed: true,
      ok: true,
      status: "applied",
    });
    expect(fs.readFileSync(path.join(rootfs, "etc", "resolv.conf"), "utf-8")).toBe(
      [
        "nameserver 192.168.127.1",
        "search corp.example",
        "options ndots:5",
        "nameserver 10.0.0.2",
        "",
      ].join("\n"),
    );
    expect(
      fs.readFileSync(path.join(rootfs, "srv", "openshell-vm-sandbox-init.sh"), "utf-8"),
    ).toContain('echo "nameserver ${GVPROXY_GATEWAY_IP}" > /etc/resolv.conf');
  });

  it("uses the sandbox gateway port when resolving VM state", () => {
    const homeDir = makeTempDir();
    const stateDir = path.join(
      homeDir,
      ".local",
      "state",
      "nemoclaw",
      "openshell-docker-gateway-9123",
    );
    const rootfs = sandboxRootfs(stateDir);
    writeRootfsFiles(rootfs, "nameserver 8.8.8.8\n");

    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { gatewayPort: 9123, openshellDriver: "vm" },
      {
        capture: () => ({ status: 0, output: "Id: abc\n" }),
        env: {},
        homeDir,
        platform: "darwin",
      },
    );

    expect(result).toMatchObject({
      attempted: true,
      changed: true,
      ok: true,
      rootfs: fs.realpathSync.native(rootfs),
    });
  });

  it("stops VM DNS mutation when authority changes between file writes (#9833)", () => {
    const stateDir = makeTempDir();
    const rootfs = sandboxRootfs(stateDir);
    const resolverPath = path.join(rootfs, "etc", "resolv.conf");
    const initPath = path.join(rootfs, "srv", "openshell-vm-sandbox-init.sh");
    writeRootfsFiles(rootfs, "nameserver 8.8.8.8\n");
    const originalInit = fs.readFileSync(initPath, "utf-8");
    const revalidateSandboxIdentity = vi
      .fn<(operation: string) => void>()
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error("sandbox identity changed");
      });

    expect(() =>
      applyOpenShellVmDnsMonkeypatch(
        "demo",
        { openshellDriver: "vm" },
        {
          capture: () => ({ status: 0, output: "Id: abc\n" }),
          platform: "darwin",
          revalidateSandboxIdentity,
          stateDir,
        },
      ),
    ).toThrow("sandbox identity changed");

    expect(fs.readFileSync(resolverPath, "utf-8")).toBe("nameserver 192.168.127.1\n");
    expect(fs.readFileSync(initPath, "utf-8")).toBe(originalInit);
    expect(revalidateSandboxIdentity).toHaveBeenCalledTimes(2);
  });

  it("is idempotent when resolver and init script are already patched", () => {
    const stateDir = makeTempDir();
    const rootfs = sandboxRootfs(stateDir);
    fs.mkdirSync(path.join(rootfs, "etc"), { recursive: true });
    fs.mkdirSync(path.join(rootfs, "srv"), { recursive: true });
    fs.writeFileSync(
      path.join(rootfs, "etc", "resolv.conf"),
      "nameserver 192.168.127.1\nsearch corp.example\noptions ndots:5\n",
    );
    fs.writeFileSync(
      path.join(rootfs, "srv", "openshell-vm-sandbox-init.sh"),
      'echo "nameserver ${GVPROXY_GATEWAY_IP}" > /etc/resolv.conf\n',
    );

    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { openshellDriver: "vm" },
      {
        capture: () => ({ status: 0, output: "Id: abc\n" }),
        platform: "darwin",
        stateDir,
      },
    );

    expect(result).toMatchObject({
      attempted: true,
      changed: false,
      ok: true,
      status: "already-present",
    });
  });

  it("returns a soft failure when the VM rootfs is missing", () => {
    const stateDir = makeTempDir();
    fs.mkdirSync(sandboxDir(stateDir), { recursive: true });

    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { openshellDriver: "vm" },
      {
        capture: () => ({ status: 0, output: "Id: abc\n" }),
        platform: "darwin",
        stateDir,
      },
    );

    expect(result).toMatchObject({
      attempted: true,
      changed: false,
      ok: false,
      status: "failed",
    });
    expect(result.reason).toContain("VM rootfs not found");
  });

  it("returns a specific unsupported-layout reason for ext4-style VM root disks", () => {
    const stateDir = makeTempDir();
    const dir = sandboxDir(stateDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "rootfs.ext4"), "");

    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { openshellDriver: "vm" },
      {
        capture: () => ({ status: 0, output: "Id: abc\n" }),
        platform: "darwin",
        stateDir,
      },
    );

    expect(result).toMatchObject({
      attempted: true,
      changed: false,
      ok: false,
      status: "failed",
    });
    expect(result.reason).toContain("ext4 root disk layout");
    expect(result.reason).toContain("rootfs DNS monkeypatch no longer applies");
  });

  it("refuses unknown init-script shapes without rewriting resolver files", () => {
    const stateDir = makeTempDir();
    const rootfs = sandboxRootfs(stateDir);
    fs.mkdirSync(path.join(rootfs, "etc"), { recursive: true });
    fs.mkdirSync(path.join(rootfs, "srv"), { recursive: true });
    const resolverPath = path.join(rootfs, "etc", "resolv.conf");
    const originalResolver = "nameserver 8.8.8.8\n";
    fs.writeFileSync(resolverPath, originalResolver);
    fs.writeFileSync(path.join(rootfs, "srv", "openshell-vm-sandbox-init.sh"), "echo unknown\n");

    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { openshellDriver: "vm" },
      {
        capture: () => ({ status: 0, output: "Id: abc\n" }),
        platform: "darwin",
        stateDir,
      },
    );

    expect(result).toMatchObject({
      attempted: true,
      changed: false,
      ok: false,
      status: "failed",
    });
    expect(result.reason).toContain("init script shape not recognized");
    expect(fs.readFileSync(resolverPath, "utf-8")).toBe(originalResolver);
  });

  it.each([
    {
      kind: "leaf",
      replace: (rootfs: string, victim: string) => {
        const resolver = path.join(rootfs, "etc", "resolv.conf");
        fs.unlinkSync(resolver);
        fs.symlinkSync(victim, resolver);
      },
    },
    {
      kind: "hardlink",
      replace: (rootfs: string, victim: string) => {
        const resolver = path.join(rootfs, "etc", "resolv.conf");
        fs.unlinkSync(resolver);
        fs.linkSync(victim, resolver);
      },
    },
    {
      kind: "parent",
      replace: (rootfs: string, victim: string) => {
        fs.renameSync(path.join(rootfs, "etc"), path.join(rootfs, "etc-old"));
        fs.symlinkSync(path.dirname(victim), path.join(rootfs, "etc"));
      },
    },
  ])("refuses a changed resolver $kind at the write boundary", ({ replace }) => {
    const stateDir = makeTempDir();
    const rootfs = sandboxRootfs(stateDir);
    writeRootfsFiles(rootfs, "nameserver 8.8.8.8\n");
    const outside = makeTempDir();
    const victim = path.join(outside, "resolv.conf");
    fs.writeFileSync(victim, "nameserver 8.8.8.8\n");
    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { openshellDriver: "vm" },
      {
        capture: () => ({ output: "Id: abc", status: 0 }),
        env: {},
        platform: "darwin",
        stateDir,
        revalidateSandboxIdentity: () => replace(rootfs, victim),
      },
    );
    expect(result.ok).toBe(false);
    expect(fs.readFileSync(victim, "utf8")).toBe("nameserver 8.8.8.8\n");
  });

  it("refuses resolver symlinks that escape the VM rootfs", () => {
    const stateDir = makeTempDir();
    const rootfs = sandboxRootfs(stateDir);
    const outside = path.join(stateDir, "outside-resolv.conf");
    fs.mkdirSync(path.join(rootfs, "etc"), { recursive: true });
    fs.writeFileSync(outside, "nameserver 8.8.8.8\n");
    fs.symlinkSync(outside, path.join(rootfs, "etc", "resolv.conf"));
    writeRecognizedInit(rootfs);

    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { openshellDriver: "vm" },
      {
        capture: () => ({ status: 0, output: "Id: abc\n" }),
        platform: "darwin",
        stateDir,
      },
    );

    expect(result).toMatchObject({
      attempted: true,
      changed: false,
      ok: false,
      status: "failed",
    });
    expect(result.reason).toContain("resolves outside VM rootfs");
    expect(fs.readFileSync(outside, "utf-8")).toBe("nameserver 8.8.8.8\n");
  });

  it("refuses dangling resolver symlinks before writing", () => {
    const stateDir = makeTempDir();
    const rootfs = sandboxRootfs(stateDir);
    const outside = path.join(stateDir, "missing-resolv.conf");
    fs.mkdirSync(path.join(rootfs, "etc"), { recursive: true });
    fs.symlinkSync(outside, path.join(rootfs, "etc", "resolv.conf"));
    writeRecognizedInit(rootfs);

    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { openshellDriver: "vm" },
      {
        capture: () => ({ status: 0, output: "Id: abc\n" }),
        platform: "darwin",
        stateDir,
      },
    );

    expect(result).toMatchObject({
      attempted: true,
      changed: false,
      ok: false,
      status: "failed",
    });
    expect(result.reason).toContain("dangling symlink");
    expect(fs.existsSync(outside)).toBe(false);
  });

  it("returns a warning result instead of throwing when rootfs files cannot be patched", () => {
    const stateDir = makeTempDir();
    const rootfs = sandboxRootfs(stateDir);
    fs.mkdirSync(path.join(rootfs, "etc", "resolv.conf"), { recursive: true });
    writeRecognizedInit(rootfs);

    const result = applyOpenShellVmDnsMonkeypatch(
      "demo",
      { openshellDriver: "vm" },
      {
        capture: () => ({ status: 0, output: "Id: abc\n" }),
        platform: "darwin",
        stateDir,
      },
    );

    expect(result).toMatchObject({
      attempted: true,
      changed: false,
      ok: false,
      rootfs: fs.realpathSync.native(rootfs),
      status: "failed",
    });
    expect(result.reason).toContain("failed to patch VM DNS files");
  });
});
