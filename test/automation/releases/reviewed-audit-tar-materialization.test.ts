// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { materializeReviewedAuditTar } from "../../../scripts/audit-reviewed-npm-graph.mts";
import { packReviewedNpmArchive } from "../../../scripts/lib/reviewed-npm-archive.mts";

vi.mock("../../../scripts/lib/reviewed-npm-archive.mts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../scripts/lib/reviewed-npm-archive.mts")>()),
  packReviewedNpmArchive: vi.fn(),
}));

const integrity =
  "sha512-0QsCa04wk0hddEWM4hSNMtgewhgvFTW+KzMKJzsSIGO2/snEWyaD9s72p9Is8SXHvbd6sxjInzzT39/yxOWTTw==";
const resolved = "https://registry.npmjs.org/tar/-/tar-8.1.0.tgz";
let root: string;
let graph: string;
let npm: string;
let tar: string;
let archiveRoot: string;
function write(file: string, value: unknown): void {
  fs.writeFileSync(file, JSON.stringify(value));
}
function writeLock(tarFields: object = {}, npmVersion = "12.2.1"): void {
  write(path.join(graph, "package-lock.json"), {
    packages: {
      "node_modules/npm": { version: npmVersion },
      "node_modules/npm/node_modules/tar": { version: "8.1.0", integrity, resolved, ...tarFields },
    },
  });
}
function snapshotFile(file: string): string {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    return fs.readFileSync(descriptor).toString("base64");
  } finally {
    fs.closeSync(descriptor);
  }
}
function snapshot(directory: string): unknown[] {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => {
      const file = path.join(directory, entry.name);
      return [
        entry.name,
        entry.isSymbolicLink()
          ? ["link", fs.readlinkSync(file)]
          : entry.isDirectory()
            ? snapshot(file)
            : snapshotFile(file),
      ];
    });
}
function archive(version = "8.1.0", unsafe = false): void {
  fs.mkdirSync(archiveRoot);
  const archivePath = path.join(archiveRoot, "tar.tgz");
  execFileSync("python3", [
    "-c",
    `
import io, json, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz", format=tarfile.USTAR_FORMAT) as archive:
    data = json.dumps({"name": "tar", "version": sys.argv[2]}).encode()
    item = tarfile.TarInfo("package/package.json")
    item.size = len(data)
    archive.addfile(item, io.BytesIO(data))
    if sys.argv[3] == "True":
        item = tarfile.TarInfo("package/link")
        item.type, item.linkname = tarfile.SYMTYPE, "package.json"
        archive.addfile(item)
`,
    archivePath,
    version,
    String(unsafe ? "True" : "False"),
  ]);
  vi.mocked(packReviewedNpmArchive).mockReturnValue({ rootDirectory: archiveRoot, archivePath });
}

beforeEach(() => {
  vi.resetAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "reviewed-audit-tar-"));
  graph = path.join(root, "graph");
  npm = path.join(graph, "node_modules/npm");
  tar = path.join(npm, "node_modules/tar");
  archiveRoot = path.join(root, "archive");
  fs.mkdirSync(tar, { recursive: true });
  writeLock();
  write(path.join(npm, "package.json"), { name: "npm", version: "12.2.1" });
  write(path.join(tar, "package.json"), { name: "tar", version: "7.5.22" });
  fs.writeFileSync(path.join(tar, "sentinel"), "old package");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("reviewed audit npm-private tar materialization", () => {
  it("materializes the reviewed package without running its npm callers and cleans staging", () => {
    archive();
    materializeReviewedAuditTar(graph);
    expect(packReviewedNpmArchive).toHaveBeenCalledExactlyOnceWith({
      packageSpec: "tar@8.1.0",
      expectedIntegrity: integrity,
      tarballUrl: resolved,
      label: "Reviewed audit tar 8.1.0",
    });
    expect(JSON.parse(fs.readFileSync(path.join(tar, "package.json"), "utf8"))).toEqual({
      name: "tar",
      version: "8.1.0",
    });
    expect(fs.existsSync(path.join(tar, "sentinel"))).toBe(false);
    expect(fs.existsSync(archiveRoot)).toBe(false);
    const after = snapshot(graph);
    materializeReviewedAuditTar(graph);
    expect(snapshot(graph)).toEqual(after);
    expect(packReviewedNpmArchive).toHaveBeenCalledTimes(1);
  });

  it("preserves the currently shipped tar 7 audit graphs without downloading", () => {
    writeLock({ version: "7.5.22" });
    const before = snapshot(graph);
    materializeReviewedAuditTar(graph);
    expect(snapshot(graph)).toEqual(before);
    expect(packReviewedNpmArchive).not.toHaveBeenCalled();
  });

  it.each([
    "integrity",
    "url",
    "lock npm",
    "installed npm",
    "installed tar",
    "tar symlink",
    "npm symlink",
    "tree symlink",
  ])("rejects %s drift before mutation or download", (kind) => {
    switch (kind) {
      case "integrity":
        writeLock({ integrity: "sha512-drift" });
        break;
      case "url":
        writeLock({ resolved: "https://example.invalid/tar.tgz" });
        break;
      case "lock npm":
        writeLock({}, "12.2.2");
        break;
      case "installed npm":
        write(path.join(npm, "package.json"), { name: "npm", version: "12.2.2" });
        break;
      case "installed tar":
        write(path.join(tar, "package.json"), { name: "tar", version: "7.5.21" });
        break;
      case "tar symlink":
        fs.renameSync(tar, tar + "-target");
        fs.symlinkSync("tar-target", tar, "dir");
        break;
      case "npm symlink":
        fs.renameSync(npm, npm + "-target");
        fs.symlinkSync("npm-target", npm, "dir");
        break;
      case "tree symlink":
        fs.symlinkSync("sentinel", path.join(tar, "link"));
        break;
    }
    const before = snapshot(graph);
    expect(() => materializeReviewedAuditTar(graph)).toThrow();
    expect(snapshot(graph)).toEqual(before);
    expect(packReviewedNpmArchive).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "identity", version: "8.2.0", unsafe: false },
    { kind: "unsafe tree", version: "8.1.0", unsafe: true },
  ])(
    "rejects replacement $kind and cleans staging without replacing the installed package",
    ({ version, unsafe }) => {
      archive(version, unsafe);
      const before = snapshot(graph);
      expect(() => materializeReviewedAuditTar(graph)).toThrow();
      expect(snapshot(graph)).toEqual(before);
      expect(fs.existsSync(archiveRoot)).toBe(false);
    },
  );

  it("cleans a broken archive without replacing the installed package", () => {
    fs.mkdirSync(archiveRoot);
    const archivePath = path.join(archiveRoot, "tar.tgz");
    fs.writeFileSync(archivePath, "broken");
    vi.mocked(packReviewedNpmArchive).mockReturnValue({ rootDirectory: archiveRoot, archivePath });
    const before = snapshot(graph);
    expect(() => materializeReviewedAuditTar(graph)).toThrow();
    expect(snapshot(graph)).toEqual(before);
    expect(fs.existsSync(archiveRoot)).toBe(false);
  });
});
