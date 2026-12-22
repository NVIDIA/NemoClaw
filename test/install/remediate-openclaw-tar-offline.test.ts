// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remediateOpenClawRuntimeDependencies } from "../../scripts/lib/remediate-openclaw-runtime-dependencies.mts";
import { verifyManagedTar8Package } from "../../scripts/lib/managed-tar8.mts";
import { patchNpmArchiveIngress } from "../../scripts/lib/patch-npm-archive-ingress.mts";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: vi.fn(),
}));
vi.mock("../../scripts/lib/patch-bundled-npm-undici.mts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../scripts/lib/patch-bundled-npm-undici.mts")>()),
  patchBundledNpmUndiciFromRegistry: vi.fn(),
}));
vi.mock("../../scripts/lib/managed-tar8.mts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../scripts/lib/managed-tar8.mts")>()),
  verifyManagedTar8Package: vi.fn(),
}));
vi.mock("../../scripts/lib/patch-bundled-npm-promzard.mts", () => ({
  patchBundledNpmPromzard: vi.fn(),
}));
vi.mock("../../scripts/lib/patch-npm-archive-ingress.mts", () => ({
  patchNpmArchiveIngress: vi.fn(),
}));

let root: string;
let npm: string;
let source: string;
let installed: string;
const lock = JSON.stringify({
  packages: {
    "node_modules/npm": { version: "12.2.1" },
    "node_modules/npm/node_modules/undici": { version: "6.29.1" },
    "node_modules/npm/node_modules/tar": { version: "8.1.0" },
    "node_modules/tar": { version: "8.1.0" },
  },
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(spawnSync).mockImplementation(() => {
    throw new Error("Subprocess access is unavailable in the offline remediation test");
  });
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "offline-tar-remediation-")));
  npm = path.join(root, "node_modules/npm");
  source = path.join(root, "node_modules/tar");
  installed = path.join(npm, "node_modules/tar");
  fs.mkdirSync(installed, { recursive: true });
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(root, "package-lock.json"), lock);
  fs.writeFileSync(
    path.join(npm, "package.json"),
    JSON.stringify({
      name: "npm",
      version: "12.2.1",
      dependencies: { tar: "^7.5.22" },
      bundleDependencies: ["tar"],
    }),
  );
  fs.writeFileSync(
    path.join(installed, "package.json"),
    JSON.stringify({ name: "tar", version: "7.5.22" }),
  );
  fs.writeFileSync(
    path.join(source, "package.json"),
    JSON.stringify({ name: "tar", version: "8.1.0" }),
  );
  fs.writeFileSync(path.join(source, "payload"), "reviewed package");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("offline OpenClaw npm tar remediation", () => {
  it("reuses the verified installed package without registry access and preserves the lock on repeated runs", () => {
    remediateOpenClawRuntimeDependencies(root);
    remediateOpenClawRuntimeDependencies(root);
    expect(verifyManagedTar8Package).toHaveBeenCalledWith(source);
    expect(fs.readFileSync(path.join(installed, "payload"), "utf8")).toBe("reviewed package");
    expect(JSON.parse(fs.readFileSync(path.join(installed, "package.json"), "utf8")).version).toBe(
      "8.1.0",
    );
    expect(fs.readFileSync(path.join(root, "package-lock.json"), "utf8")).toBe(lock);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(patchNpmArchiveIngress).toHaveBeenCalledWith(npm);
  });

  it("rejects failed source verification before replacing npm's package or migrating its callers", () => {
    vi.mocked(verifyManagedTar8Package).mockImplementationOnce(() => {
      throw new Error("artifact drift");
    });
    expect(() => remediateOpenClawRuntimeDependencies(root)).toThrow("artifact drift");
    expect(JSON.parse(fs.readFileSync(path.join(installed, "package.json"), "utf8")).version).toBe(
      "7.5.22",
    );
    expect(patchNpmArchiveIngress).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("rejects an unverified existing tar 8 tree before migrating callers", () => {
    fs.writeFileSync(
      path.join(installed, "package.json"),
      JSON.stringify({ name: "tar", version: "8.1.0" }),
    );
    vi.mocked(verifyManagedTar8Package)
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error("installed artifact drift");
      });
    expect(() => remediateOpenClawRuntimeDependencies(root)).toThrow("installed artifact drift");
    expect(verifyManagedTar8Package).toHaveBeenCalledWith(installed);
    expect(patchNpmArchiveIngress).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(root, "package-lock.json"), "utf8")).toBe(lock);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "rejects a linked source package before replacing npm's package",
    () => {
      fs.renameSync(source, source + "-target");
      fs.symlinkSync("tar-target", source, "dir");
      expect(() => remediateOpenClawRuntimeDependencies(root)).toThrow(
        "OpenClaw managed tar root must be a real directory",
      );
      expect(
        JSON.parse(fs.readFileSync(path.join(installed, "package.json"), "utf8")).version,
      ).toBe("7.5.22");
      expect(verifyManagedTar8Package).not.toHaveBeenCalled();
      expect(patchNpmArchiveIngress).not.toHaveBeenCalled();
    },
  );
});
