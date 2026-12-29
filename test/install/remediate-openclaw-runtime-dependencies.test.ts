// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs, {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  interruptMetadataWrite,
  replaceAfterMetadataRead,
  failMetadataDirectorySync,
} from "../support/metadata-write-faults";
import { OPENCLAW_MANAGED_PLUGIN_WORKSPACE } from "../fixtures/openclaw-managed-plugin-workspace";
import {
  remediateOpenClawRuntimeDependencies,
  patchOpenClawManagedPluginOverrides,
} from "../../scripts/lib/remediate-openclaw-runtime-dependencies.mts";

import { OPENCLAW_LEGACY_SECURITY_WORKSPACES } from "../fixtures/openclaw-legacy-security-workspaces";
import { OPENCLAW_97_WORKSPACE } from "../fixtures/openclaw-2026.9.7-workspace";

import {
  hashPackageTree,
  PLUGIN_SECURITY_REPLACEMENTS,
} from "../../scripts/lib/openclaw-npm-remediation.mts";

const directories: string[] = [];
function fixture(installedVersion = "8.12.3") {
  const root = mkdtempSync(join(tmpdir(), "nemoclaw-runtime-security-"));
  directories.push(root);
  const legacy = join(root, "node_modules/openclaw/node_modules/undici");
  const replacement = join(root, "node_modules/undici");
  mkdirSync(legacy, { recursive: true });
  mkdirSync(replacement, { recursive: true });
  writeFileSync(
    join(root, "node_modules/openclaw/package.json"),
    JSON.stringify({ name: "openclaw", version: "2026.9.7" }),
  );
  writeFileSync(join(root, "node_modules/openclaw/pnpm-workspace.yaml"), OPENCLAW_97_WORKSPACE, {
    mode: 0o600,
  });
  writeFileSync(
    join(legacy, "package.json"),
    JSON.stringify({ name: "undici", version: "8.10.2" }),
  );
  writeFileSync(join(legacy, "original.js"), "original");
  writeFileSync(
    join(replacement, "package.json"),
    JSON.stringify({ name: "undici", version: installedVersion }),
  );
  const lockfile = join(root, "package-lock.json");
  writeFileSync(
    lockfile,
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { openclaw: "2026.9.7", undici: "8.12.3" } },
        "node_modules/openclaw": { version: "2026.9.7" },
        "node_modules/undici": { version: "8.12.3" },
      },
    }),
  );
  return {
    root,
    legacy,
    replacement,
    lockfile,
    replacementManifest: join(replacement, "package.json"),
    backupManifest: join(
      root,
      "node_modules/openclaw/node_modules/.undici-security-remediation-backup/package.json",
    ),
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  syncBuiltinESMExports();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("OpenClaw migration HTTP dependency remediation", () => {
  it("removes the bundled copy only when the consumer resolves the reviewed replacement", () => {
    const target = fixture();
    const originalLock = readFileSync(target.lockfile, "utf8");
    remediateOpenClawRuntimeDependencies(target.root);
    expect(existsSync(target.legacy)).toBe(false);
    expect(readFileSync(target.lockfile, "utf8")).toBe(originalLock);
    remediateOpenClawRuntimeDependencies(target.root);
    expect(readFileSync(target.lockfile, "utf8")).toBe(originalLock);
  });

  it("rechecks the resolved package on an already remediated installation", () => {
    const target = fixture();
    remediateOpenClawRuntimeDependencies(target.root);
    writeFileSync(
      join(target.replacement, "package.json"),
      JSON.stringify({ name: "undici", version: "8.10.2" }),
    );
    expect(() => remediateOpenClawRuntimeDependencies(target.root)).toThrow(
      "HTTP client identity mismatch",
    );
    expect(existsSync(target.legacy)).toBe(false);
  });

  it("retries retained backup cleanup after verifying the replacement", () => {
    const target = fixture();
    const backup = join(
      fs.realpathSync(target.root),
      "node_modules/openclaw/node_modules/.undici-security-remediation-backup",
    );
    const originalLock = readFileSync(target.lockfile);
    const replacement = readFileSync(target.replacementManifest);
    const failure = vi.spyOn(fs, "rmSync").mockImplementation((filename) => {
      expect(filename).toBe(backup);
      throw new Error("injected backup cleanup failure");
    });
    syncBuiltinESMExports();
    expect(() => remediateOpenClawRuntimeDependencies(target.root)).toThrow(/cleanup/);
    expect(existsSync(target.legacy)).toBe(false);
    expect(readFileSync(join(backup, "original.js"), "utf8")).toBe("original");
    expect(() => remediateOpenClawRuntimeDependencies(target.root)).toThrow(backup);
    expect(readFileSync(join(backup, "original.js"), "utf8")).toBe("original");
    failure.mockRestore();
    syncBuiltinESMExports();

    remediateOpenClawRuntimeDependencies(target.root);
    expect(existsSync(backup)).toBe(false);
    expect(existsSync(target.legacy)).toBe(false);
    expect(readFileSync(target.replacementManifest)).toEqual(replacement);
    expect(readFileSync(target.lockfile)).toEqual(originalLock);
  });

  it.each([
    {
      condition: "wrong identity",
      mutate: (target: ReturnType<typeof fixture>, backup: string) =>
        writeFileSync(
          join(backup, "package.json"),
          JSON.stringify({ name: "other", version: "8.10.2" }),
        ),
    },
    {
      condition: "unsafe member",
      mutate: (target: ReturnType<typeof fixture>, backup: string) =>
        symlinkSync(target.replacement, join(backup, "unsafe")),
    },
    {
      condition: "linked backup",
      mutate: (target: ReturnType<typeof fixture>, backup: string) => {
        const retained = join(target.root, "retained");
        fs.renameSync(backup, retained);
        symlinkSync(retained, backup);
      },
    },
    {
      condition: "linked parent",
      mutate: (target: ReturnType<typeof fixture>) => {
        const parent = join(target.root, "node_modules/openclaw/node_modules");
        const retained = join(target.root, "retained-dependencies");
        fs.renameSync(parent, retained);
        symlinkSync(retained, parent);
      },
    },
    {
      condition: "invalid replacement",
      mutate: (target: ReturnType<typeof fixture>) =>
        writeFileSync(
          target.replacementManifest,
          JSON.stringify({ name: "undici", version: "8.10.2" }),
        ),
    },
    {
      condition: "both copies",
      mutate: (target: ReturnType<typeof fixture>, backup: string) =>
        fs.cpSync(backup, target.legacy, { recursive: true }),
    },
  ])("preserves a retained backup when recovery finds $condition", ({ condition, mutate }) => {
    const target = fixture();
    const backup = join(
      fs.realpathSync(target.root),
      "node_modules/openclaw/node_modules/.undici-security-remediation-backup",
    );
    const originalLock = readFileSync(target.lockfile);
    fs.renameSync(target.legacy, backup);
    mutate(target, backup);
    const before = readFileSync(target.backupManifest);
    expect(() => remediateOpenClawRuntimeDependencies(target.root)).toThrow();
    expect(readFileSync(join(backup, "original.js"), "utf8")).toBe("original");
    expect(readFileSync(target.backupManifest)).toEqual(before);
    expect(readFileSync(target.lockfile)).toEqual(originalLock);
    expect(existsSync(target.legacy)).toBe(condition === "both copies");
  });

  it("restores the original copy when replacement verification fails", () => {
    const target = fixture("8.10.2");
    const originalLock = readFileSync(target.lockfile, "utf8");
    expect(() => remediateOpenClawRuntimeDependencies(target.root)).toThrow(
      "HTTP client identity mismatch",
    );
    expect(readFileSync(join(target.legacy, "original.js"), "utf8")).toBe("original");
    expect(readFileSync(target.lockfile, "utf8")).toBe(originalLock);
  });

  it("rejects a linked dependency without changing its target", () => {
    const target = fixture();
    const outside = join(target.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "sentinel"), "preserved");
    rmSync(target.legacy, { recursive: true });
    symlinkSync(outside, target.legacy);
    expect(() => remediateOpenClawRuntimeDependencies(target.root)).toThrow(
      "must be a real directory",
    );
    expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("preserved");
  });

  it("rejects a replaced lock pathname without changing either file", () => {
    const target = fixture();
    const opened = join(target.root, "opened-lock.json");
    const originalLock = readFileSync(target.lockfile);
    const originalRead = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementationOnce((descriptor) => {
      const contents = originalRead(descriptor, "utf8");
      fs.renameSync(target.lockfile, opened);
      writeFileSync(target.lockfile, "replacement must remain unchanged");
      return contents;
    });
    expect(() => remediateOpenClawRuntimeDependencies(target.root, { updateLock: true })).toThrow(
      "changed before writing",
    );
    expect(readFileSync(target.lockfile, "utf8")).toBe("replacement must remain unchanged");
    expect(readFileSync(opened)).toEqual(originalLock);
  });

  it("rejects lock contents changed since the initial review", () => {
    const target = fixture();
    const originalRead = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementationOnce((descriptor) => {
      writeFileSync(target.lockfile, '{"changed":true}\n');
      return originalRead(descriptor, "utf8");
    });
    expect(() => remediateOpenClawRuntimeDependencies(target.root, { updateLock: true })).toThrow(
      "metadata changed before writing",
    );
    expect(readFileSync(target.lockfile, "utf8")).toBe('{"changed":true}\n');
  });

  it("refuses a stale lock instead of quietly changing its reviewed identity", () => {
    const target = fixture();
    const lock = JSON.parse(readFileSync(target.lockfile, "utf8"));
    lock.packages["node_modules/openclaw/node_modules/undici"] = {
      version: "8.10.2",
      inBundle: true,
    };
    writeFileSync(target.lockfile, JSON.stringify(lock));
    expect(() => remediateOpenClawRuntimeDependencies(target.root)).toThrow(
      "retains an unremediated bundled HTTP client",
    );
    expect(readFileSync(join(target.legacy, "original.js"), "utf8")).toBe("original");
  });
});

function workspaceFixture() {
  const { root } = fixture();
  const owner = join(root, "node_modules/openclaw");
  writeFileSync(
    join(owner, "package.json"),
    JSON.stringify({ name: "openclaw", version: "2026.10.5" }),
  );
  const workspace = join(owner, "pnpm-workspace.yaml");
  writeFileSync(workspace, OPENCLAW_MANAGED_PLUGIN_WORKSPACE, { mode: 0o600 });
  return { root, owner, workspace };
}

function readWorkspaceSnapshot(workspace: string) {
  const descriptor = fs.openSync(workspace, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    return { contents: readFileSync(descriptor), mode: fs.fstatSync(descriptor).mode & 0o777 };
  } finally {
    fs.closeSync(descriptor);
  }
}

describe("OpenClaw managed plugin security overrides", () => {
  it("preserves a workspace changed while replacement bytes are being staged", () => {
    const { owner, workspace } = workspaceFixture();
    const entries = fs.readdirSync(owner).sort();
    const write = fs.writeSync;
    vi.spyOn(fs, "writeSync").mockImplementationOnce((descriptor, bytes, ...args) => {
      const written = write(descriptor, bytes, ...args);
      writeFileSync(workspace, "concurrent owner data");
      return written;
    });
    expect(() => patchOpenClawManagedPluginOverrides(owner)).toThrow("changed before writing");
    expect(readFileSync(workspace, "utf8")).toBe("concurrent owner data");
    expect(fs.readdirSync(owner).sort()).toEqual(entries);
  });

  it.each(["fchmodSync", "fsyncSync", "renameSync"] as const)(
    "preserves the workspace when %s fails before replacement and permits retry",
    (operation) => {
      const { owner, workspace } = workspaceFixture();
      const original = readWorkspaceSnapshot(workspace);
      const entries = fs.readdirSync(owner).sort();
      const failure = vi.spyOn(fs, operation).mockImplementationOnce(() => {
        throw new Error("injected metadata publication failure");
      });
      expect(() => patchOpenClawManagedPluginOverrides(owner)).toThrow(
        "injected metadata publication failure",
      );
      expect(readWorkspaceSnapshot(workspace)).toEqual(original);
      expect(fs.readdirSync(owner).sort()).toEqual(entries);
      failure.mockRestore();
      patchOpenClawManagedPluginOverrides(owner);
      expect(createHash("sha256").update(readFileSync(workspace)).digest("hex")).toBe(
        "72130165bf9f578f8a02f4719751cdd535a160a30f24be823fb2345a597d4983",
      );
      expect(readWorkspaceSnapshot(workspace).mode).toBe(original.mode);
    },
  );

  it("rejects corrupted staging bytes without replacing the workspace", () => {
    const { owner, workspace } = workspaceFixture();
    const original = readWorkspaceSnapshot(workspace);
    const entries = fs.readdirSync(owner).sort();
    const write = fs.writeSync;
    vi.spyOn(fs, "writeSync").mockImplementationOnce((descriptor, bytes) =>
      write(descriptor, Buffer.alloc(bytes.length)),
    );
    expect(() => patchOpenClawManagedPluginOverrides(owner)).toThrow(
      "staged contents failed verification",
    );
    expect(readWorkspaceSnapshot(workspace)).toEqual(original);
    expect(fs.readdirSync(owner).sort()).toEqual(entries);
  });

  // source-shape-contract: compatibility -- Exact runtime metadata bytes must survive interrupted remediation so the original package manager can retry safely.
  it.each(["workspace", "manifest", "lock"] as const)(
    "preserves %s metadata after a partial write failure and permits retry",
    (kind) => {
      const { root, owner, workspace } = workspaceFixture();
      const manifest = join(owner, "package.json");
      const lock = join(root, "package-lock.json");
      writeFileSync(
        manifest,
        JSON.stringify({
          name: "openclaw",
          version: "2026.10.5",
          dependencies: { undici: "8.11.2", npm: "12.2.0" },
        }),
      );
      writeFileSync(
        lock,
        JSON.stringify({
          lockfileVersion: 3,
          packages: { "node_modules/openclaw": { version: "2026.10.5" } },
        }),
      );
      const filename = { workspace, manifest, lock }[kind];
      const original = readFileSync(filename);
      const entries = fs.readdirSync(kind === "lock" ? root : owner).sort();
      const marker = {
        workspace: "overrides:\n",
        manifest: '"name": "openclaw"',
        lock: '"lockfileVersion"',
      }[kind];
      const prefixLength = {
        workspace: (contents: string) => contents.indexOf("@azure/msal-node") + 10,
        manifest: (_contents: string) => 7,
        lock: (_contents: string) => 7,
      }[kind];
      const failure = interruptMetadataWrite(marker, prefixLength);
      expect(() => remediateOpenClawRuntimeDependencies(root, { updateLock: true })).toThrow(
        "injected partial metadata write failure",
      );
      expect(readWorkspaceSnapshot(filename).contents).toEqual(original);
      expect(fs.readdirSync(kind === "lock" ? root : owner).sort()).toEqual(entries);
      failure.mockRestore();
      remediateOpenClawRuntimeDependencies(root, { updateLock: true });
      expect(createHash("sha256").update(readFileSync(workspace)).digest("hex")).toBe(
        "72130165bf9f578f8a02f4719751cdd535a160a30f24be823fb2345a597d4983",
      );
      expect(JSON.parse(readFileSync(manifest, "utf8")).dependencies).toEqual({
        undici: "8.12.3",
        npm: "12.2.1",
      });
      expect(
        JSON.parse(readFileSync(lock, "utf8")).packages["node_modules/openclaw"].dependencies,
      ).toEqual({
        undici: "8.12.3",
        npm: "12.2.1",
      });
    },
  );

  it("reports directory sync failure and retries complete published metadata", () => {
    const { owner, workspace } = workspaceFixture();
    const entries = fs.readdirSync(owner).sort();
    const failure = failMetadataDirectorySync();
    expect(() => patchOpenClawManagedPluginOverrides(owner)).toThrow("directory sync failed");
    expect(createHash("sha256").update(readFileSync(workspace)).digest("hex")).toBe(
      "72130165bf9f578f8a02f4719751cdd535a160a30f24be823fb2345a597d4983",
    );
    expect(fs.readdirSync(owner).sort()).toEqual(entries);
    // Already patched bytes must not hide an incomplete directory publication on retry.
    expect(() => patchOpenClawManagedPluginOverrides(owner)).toThrow("directory sync failed");
    failure.mockRestore();
    patchOpenClawManagedPluginOverrides(owner);
    expect(createHash("sha256").update(readFileSync(workspace)).digest("hex")).toBe(
      "72130165bf9f578f8a02f4719751cdd535a160a30f24be823fb2345a597d4983",
    );
    expect(fs.readdirSync(owner).sort()).toEqual(entries);
  });

  it("patches the reviewed workspace and remains idempotent", () => {
    const { owner, workspace } = workspaceFixture();
    patchOpenClawManagedPluginOverrides(owner);
    const patched = readWorkspaceSnapshot(workspace);
    expect(createHash("sha256").update(patched.contents).digest("hex")).toBe(
      "72130165bf9f578f8a02f4719751cdd535a160a30f24be823fb2345a597d4983",
    );
    expect(patched.mode).toBe(0o600);
    patchOpenClawManagedPluginOverrides(owner);
    expect(readWorkspaceSnapshot(workspace)).toEqual(patched);
  });

  it.skipIf(process.platform === "win32")("rejects a symlink without changing its target", () => {
    const { root, owner, workspace } = workspaceFixture();
    const target = join(root, "target.yaml");
    fs.renameSync(workspace, target);
    symlinkSync(target, workspace);
    expect(() => patchOpenClawManagedPluginOverrides(owner)).toThrow();
    expect(readFileSync(target, "utf8")).toBe(OPENCLAW_MANAGED_PLUGIN_WORKSPACE);
  });

  it("does not follow a pathname replaced after reading the workspace", () => {
    const { root, owner, workspace } = workspaceFixture();
    const opened = join(root, "opened.yaml");
    const originalRead = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementationOnce((descriptor) => {
      const contents = originalRead(descriptor, "utf8");
      fs.renameSync(workspace, opened);
      writeFileSync(workspace, "replacement must remain unchanged");
      return contents;
    });
    expect(() => patchOpenClawManagedPluginOverrides(owner)).toThrow("changed before writing");
    expect(readFileSync(workspace, "utf8")).toBe("replacement must remain unchanged");
    expect(readFileSync(opened, "utf8")).toBe(OPENCLAW_MANAGED_PLUGIN_WORKSPACE);
  });

  it("completes a short write at the correct offset", () => {
    const { owner, workspace } = workspaceFixture();
    const originalWrite = fs.writeSync;
    vi.spyOn(fs, "writeSync").mockImplementationOnce((descriptor, bytes) =>
      originalWrite(descriptor, Buffer.from(bytes), 0, 7, 0),
    );
    patchOpenClawManagedPluginOverrides(owner);
    expect(createHash("sha256").update(readFileSync(workspace)).digest("hex")).toBe(
      "72130165bf9f578f8a02f4719751cdd535a160a30f24be823fb2345a597d4983",
    );
  });

  it("fails a stalled write and closes the opened file", () => {
    const { owner, workspace } = workspaceFixture();
    vi.spyOn(fs, "writeSync").mockReturnValueOnce(0);
    const opened = vi.spyOn(fs, "openSync");
    expect(() => patchOpenClawManagedPluginOverrides(owner)).toThrow("write made no progress");
    expect(opened.mock.results).toHaveLength(2);
    expect(opened.mock.results[0].type).toBe("return");
    expect(opened.mock.results[1].type).toBe("return");
    expect(() => fs.fstatSync(opened.mock.results[0].value)).toThrow();
    expect(() => fs.fstatSync(opened.mock.results[1].value)).toThrow();
    expect(readFileSync(workspace, "utf8")).toBe(OPENCLAW_MANAGED_PLUGIN_WORKSPACE);
  });

  it("rejects a missing workspace without creating it", () => {
    const { owner, workspace } = workspaceFixture();
    rmSync(workspace);
    expect(() => patchOpenClawManagedPluginOverrides(owner)).toThrow();
    expect(existsSync(workspace)).toBe(false);
  });

  it("rejects a replaced runtime manifest without changing either file or the lock", () => {
    const { root, owner, workspace } = workspaceFixture();
    const ownerFile = join(owner, "package.json");
    writeFileSync(
      ownerFile,
      JSON.stringify({
        name: "openclaw",
        version: "2026.10.5",
        dependencies: { undici: "8.11.2", npm: "12.2.0" },
      }),
    );
    const lockfile = join(root, "package-lock.json");
    writeFileSync(
      lockfile,
      JSON.stringify({
        lockfileVersion: 3,
        packages: { "node_modules/openclaw": { version: "2026.10.5" } },
      }),
    );
    const opened = join(root, "opened-manifest.json");
    const originalLock = readFileSync(lockfile);
    replaceAfterMetadataRead('"npm":"12.2.0"', () => {
      fs.renameSync(ownerFile, opened);
      writeFileSync(ownerFile, JSON.stringify({ name: "replacement", untouched: true }));
    });
    expect(() => remediateOpenClawRuntimeDependencies(root, { updateLock: true })).toThrow(
      "changed before writing",
    );
    expect(JSON.parse(readFileSync(ownerFile, "utf8"))).toEqual({
      name: "replacement",
      untouched: true,
    });
    expect(JSON.parse(readFileSync(opened, "utf8")).dependencies).toEqual({
      undici: "8.11.2",
      npm: "12.2.0",
    });
    expect(readFileSync(lockfile)).toEqual(originalLock);
    expect(createHash("sha256").update(readFileSync(workspace)).digest("hex")).toBe(
      "72130165bf9f578f8a02f4719751cdd535a160a30f24be823fb2345a597d4983",
    );
  });

  it("rejects workspace source drift without changing the file", () => {
    const { root } = fixture();
    const owner = join(root, "node_modules/openclaw");
    writeFileSync(
      join(owner, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.10.5" }),
    );
    const workspace = join(owner, "pnpm-workspace.yaml");
    writeFileSync(workspace, "overrides: {}\n");
    expect(() => patchOpenClawManagedPluginOverrides(owner)).toThrow("source integrity mismatch");
    expect(readFileSync(workspace, "utf8")).toBe("overrides: {}\n");
  });
});

describe("managed plugin domutils repair", () => {
  it.each([
    [
      "2026.9.5",
      OPENCLAW_LEGACY_SECURITY_WORKSPACES["2026.9.5"],
      "6202dda1b8d6df4f1ee3b915266c174e77bf1685bcb61fc9489f66ff3d15af5d",
    ],
    [
      "2026.9.7",
      OPENCLAW_97_WORKSPACE,
      "18f179a46415dbe3a9749982ad504cd82da5949b3e1f95c4436a8be83e29e3bc",
    ],
    [
      "2026.10.5",
      OPENCLAW_MANAGED_PLUGIN_WORKSPACE,
      "888953ffb621f73f897e34ca0a8fc06b89de8a3bbde3df38ec596238f1445f39",
    ],
  ])(
    "preserves prior repairs when adding the %s plugin override",
    (version, original, previousDigest) => {
      const { owner, workspace } = workspaceFixture();
      writeFileSync(join(owner, "package.json"), JSON.stringify({ name: "openclaw", version }));
      writeFileSync(workspace, original);
      patchOpenClawManagedPluginOverrides(owner);
      const patched = readFileSync(workspace, "utf8");
      expect(patched).toContain("  domutils: 4.1.0\n");
      const previous = patched
        .replace("  domutils: 4.1.0\n", "")
        .replace("  axios: 1.21.0\n", "  axios: 1.20.0\n")
        .replace("  follow-redirects: 1.16.2\n", "  follow-redirects: 1.16.1\n");
      expect(createHash("sha256").update(previous).digest("hex")).toBe(previousDigest);
      writeFileSync(workspace, previous);
      patchOpenClawManagedPluginOverrides(owner);
      expect(readFileSync(workspace, "utf8")).toBe(patched);
      patchOpenClawManagedPluginOverrides(owner);
      expect(readFileSync(workspace, "utf8")).toBe(patched);
      writeFileSync(workspace, previous + "# unreviewed change\n");
      expect(() => patchOpenClawManagedPluginOverrides(owner)).toThrow("source integrity mismatch");
      expect(readFileSync(workspace, "utf8")).toBe(previous + "# unreviewed change\n");
    },
  );
});

describe("managed plugin HTTP dependency repair", () => {
  it.each([
    [
      "2026.9.2",
      OPENCLAW_LEGACY_SECURITY_WORKSPACES["2026.9.2"],
      "596388ea92bd7bb6f12f5098d7b567eb227956ec3e7a1ba3219e8e80f892f76f",
    ],
    [
      "2026.9.5",
      OPENCLAW_LEGACY_SECURITY_WORKSPACES["2026.9.5"],
      "d4011d8f3535559639043e8b49dd07164b3b95e70672acdf2a73244c3de5e837",
    ],
    [
      "2026.9.7",
      OPENCLAW_97_WORKSPACE,
      "7cd588c6723c513c326bdb03380eae42b211a662734f512935d25779e76df3d2",
    ],
    [
      "2026.10.5",
      OPENCLAW_MANAGED_PLUGIN_WORKSPACE,
      "28b978d515a8ca88d68d0b0ec1c27794ddc1b52abf7f8e9ba3dcf2ba3a7e1318",
    ],
  ])(
    "migrates the authenticated %s workspace without duplicating earlier repairs",
    (version, original, previousDigest) => {
      const { owner, workspace } = workspaceFixture();
      writeFileSync(join(owner, "package.json"), JSON.stringify({ name: "openclaw", version }));
      writeFileSync(workspace, original);
      patchOpenClawManagedPluginOverrides(owner);
      const patched = readFileSync(workspace, "utf8");
      expect(patched).toContain("  axios: 1.21.0\n");
      expect(patched).toContain("  follow-redirects: 1.16.2\n");
      const previous = patched
        .replace("  axios: 1.21.0\n", "  axios: 1.20.0\n")
        .replace("  follow-redirects: 1.16.2\n", "  follow-redirects: 1.16.1\n");
      expect(createHash("sha256").update(previous).digest("hex")).toBe(previousDigest);
      writeFileSync(workspace, previous);
      patchOpenClawManagedPluginOverrides(owner);
      expect(readFileSync(workspace, "utf8")).toBe(patched);
      patchOpenClawManagedPluginOverrides(owner);
      expect(readFileSync(workspace, "utf8")).toBe(patched);
      writeFileSync(workspace, previous + "# unreviewed HTTP override\n");
      expect(() => patchOpenClawManagedPluginOverrides(owner)).toThrow("source integrity mismatch");
      expect(readFileSync(workspace, "utf8")).toBe(previous + "# unreviewed HTTP override\n");
    },
  );
});

describe("legacy OpenClaw managed override remediation", () => {
  it.each([
    ["2026.9.2", "689ba2b4e6947047f2aa64d0114d4c45a3503ee0a1727ed85be154cb68bbc533"],
    ["2026.9.5", "887a4f613d81dd826118bfe8a2ebd9bac116be79cf90dcead3369a1b58cbcb20"],
  ])("remediates and safely retries the reviewed %s workspace", (version, digest) => {
    const root = mkdtempSync(join(tmpdir(), "nemoclaw-legacy-overrides-"));
    directories.push(root);
    const owner = join(root, "node_modules/openclaw");
    mkdirSync(owner, { recursive: true });
    writeFileSync(join(owner, "package.json"), JSON.stringify({ name: "openclaw", version }));
    const workspace = join(owner, "pnpm-workspace.yaml");
    writeFileSync(workspace, OPENCLAW_LEGACY_SECURITY_WORKSPACES[version]);
    writeFileSync(
      join(root, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: { "node_modules/openclaw": { version } },
      }),
    );
    remediateOpenClawRuntimeDependencies(root, { updateLock: true });
    const patched = readFileSync(workspace);
    expect(createHash("sha256").update(patched).digest("hex")).toBe(digest);
    expect(patched.toString()).toContain("  undici: 8.12.2\n");
    remediateOpenClawRuntimeDependencies(root, { updateLock: true });
    expect(readFileSync(workspace)).toEqual(patched);
  });
});

function whatsappRuntimeFixture() {
  const root = fs.realpathSync(mkdtempSync(join(tmpdir(), "nemoclaw-whatsapp-runtime-")));
  directories.push(root);
  const location = "node_modules/@openclaw/whatsapp";
  const plugin = join(root, location);
  const consumer = join(plugin, "node_modules/baileys");
  const ws = join(consumer, "node_modules/ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(
    join(plugin, "package.json"),
    JSON.stringify({
      name: "@openclaw/whatsapp",
      version: "2026.10.5",
      dependencies: { baileys: "7.0.0-rc14" },
    }),
  );
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "baileys",
      version: "7.0.0-rc14",
      dependencies: { ws: "^8.13.0" },
    }),
  );
  const fixtures = join(import.meta.dirname, "../fixtures/npm");
  execFileSync("tar", [
    "-xzf",
    join(fixtures, "ws-8.22.0/ws-8.22.0.tgz"),
    "--strip-components=1",
    "-C",
    ws,
  ]);
  const archives = join(root, "archives");
  mkdirSync(archives);
  const archive = join(archives, "ws-8.23.0.tgz");
  copyFileSync(join(fixtures, "ws-8.23.0/ws-8.23.0.tgz"), archive);
  vi.stubEnv("NEMOCLAW_REVIEWED_NPM_ARCHIVE_DIR", archives);
  const lockfile = join(root, "package-lock.json");
  const wsLocation = `${location}/node_modules/baileys/node_modules/ws`;
  writeFileSync(
    lockfile,
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        [location]: { version: "2026.10.5", dependencies: { baileys: "7.0.0-rc14" } },
        [wsLocation]: { version: "8.22.0", inBundle: true },
      },
    }),
  );
  return { root, plugin, consumer, ws, archive, lockfile, wsLocation };
}

describe("installed WhatsApp WebSocket remediation", () => {
  it("updates the private consumer and lock, then verifies an unchanged repeat install", () => {
    const target = whatsappRuntimeFixture();
    remediateOpenClawRuntimeDependencies(target.root, { updateLock: true });
    const consumerRequire = createRequire(join(target.consumer, "package.json"));
    expect(consumerRequire.resolve("ws/package.json")).toBe(join(target.ws, "package.json"));
    expect(consumerRequire("ws/package.json").version).toBe("8.23.0");
    expect(typeof consumerRequire("ws").WebSocketServer).toBe("function");
    const lock = readFileSync(target.lockfile, "utf8");
    expect(JSON.parse(lock).packages[target.wsLocation]).toMatchObject({
      version: "8.23.0",
      resolved: PLUGIN_SECURITY_REPLACEMENTS.ws.tarball,
      integrity: PLUGIN_SECURITY_REPLACEMENTS.ws.integrity,
    });
    expect(JSON.parse(lock).packages[target.wsLocation].inBundle).toBeUndefined();
    const tree = hashPackageTree(target.plugin);
    remediateOpenClawRuntimeDependencies(target.root);
    expect(readFileSync(target.lockfile, "utf8")).toBe(lock);
    expect(hashPackageTree(target.plugin)).toBe(tree);
  });

  it.each(["source", "archive"] as const)(
    "rejects forged %s bytes without updating the lock or consumer",
    (corruption) => {
      const target = whatsappRuntimeFixture();
      writeFileSync(
        corruption === "source" ? join(target.ws, "index.js") : target.archive,
        "unreviewed bytes",
      );
      const lock = readFileSync(target.lockfile, "utf8");
      const tree = hashPackageTree(target.plugin);
      expect(() => remediateOpenClawRuntimeDependencies(target.root, { updateLock: true })).toThrow(
        "integrity mismatch",
      );
      expect(readFileSync(target.lockfile, "utf8")).toBe(lock);
      expect(hashPackageTree(target.plugin)).toBe(tree);
    },
  );

  it("rejects an unreviewed lock before changing the installed consumer", () => {
    const target = whatsappRuntimeFixture();
    const tree = hashPackageTree(target.plugin);
    const lock = readFileSync(target.lockfile, "utf8");
    expect(() => remediateOpenClawRuntimeDependencies(target.root)).toThrow(
      "lock identity has drifted",
    );
    expect(readFileSync(target.lockfile, "utf8")).toBe(lock);
    expect(hashPackageTree(target.plugin)).toBe(tree);
  });
});
