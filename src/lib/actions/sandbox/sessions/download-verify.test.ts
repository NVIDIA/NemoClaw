// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import * as childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertDownloadArtifactExists,
  assertDownloadedFile,
  publishDownloadArtifact,
  resolveDownloadArtifactPath,
} from "./download-verify";

vi.mock("node:child_process", { spy: true });
const actualChildProcess =
  await vi.importActual<typeof import("node:child_process")>("node:child_process");

describe("assertDownloadedFile", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nc-7367-verify-")));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("passes when the download reported success and wrote a non-empty file", () => {
    const target = path.join(dir, "bundle.tgz");
    fs.writeFileSync(target, "payload");
    expect(() =>
      assertDownloadedFile({ status: 0 }, target, {
        remoteLabel: "/sandbox/x.tgz",
        sandboxName: "alpha",
        requireNonEmpty: true,
      }),
    ).not.toThrow();
  });

  it("rejects a downloaded link without changing its target", () => {
    const victim = path.join(dir, "existing");
    const staged = path.join(dir, "download");
    fs.writeFileSync(victim, "original", { mode: 0o644 });
    const victimFd = fs.openSync(victim, "r");
    try {
      const original = fs.fstatSync(victimFd);
      fs.symlinkSync(victim, staged);
      expect(() =>
        assertDownloadedFile({ status: 0 }, staged, {
          remoteLabel: "session",
          sandboxName: "demo",
        }),
      ).toThrow(/not a regular file/);
      expect(() => publishDownloadArtifact(staged, path.join(dir, "out"), "file", 0o600)).toThrow(
        /symbolic link/,
      );
      expect(fs.readFileSync(victimFd, "utf8")).toBe("original");
      expect(fs.fstatSync(victimFd).mode & 0o777).toBe(original.mode & 0o777);
      expect(fs.statSync(victim).ino).toBe(original.ino);
    } finally {
      fs.closeSync(victimFd);
    }
  });

  it("publishes owner-only sessions without changing the staged file mode", () => {
    const staged = path.join(dir, "download");
    const output = path.join(dir, "export");
    fs.writeFileSync(staged, "session", { mode: 0o644 });
    const stagedMode = fs.statSync(staged).mode & 0o777;
    publishDownloadArtifact(staged, output, "file", 0o600);
    expect(fs.readFileSync(output, "utf8")).toBe("session");
    expect(fs.statSync(output).mode & 0o777).toBe(0o600);
    expect(fs.statSync(staged).mode & 0o777).toBe(stagedMode);
  });

  it("rejects a non-zero exit status with the exit code in the message", () => {
    const target = path.join(dir, "bundle.tgz");
    fs.writeFileSync(target, "payload");
    expect(() =>
      assertDownloadedFile({ status: 1 }, target, {
        remoteLabel: "/sandbox/x.tgz",
        sandboxName: "alpha",
      }),
    ).toThrow(/Failed to download '\/sandbox\/x\.tgz' from sandbox 'alpha' \(exit 1\)\./);
  });

  // The #7367 core: openshell can exit 0 while writing nothing. Trusting the
  // exit code alone would record the rejected download as a valid bundle.
  it("rejects exit 0 when no file was written", () => {
    const target = path.join(dir, "missing.tgz");
    expect(() =>
      assertDownloadedFile({ status: 0 }, target, {
        remoteLabel: "/sandbox/x.tgz",
        sandboxName: "alpha",
        requireNonEmpty: true,
      }),
    ).toThrow(/reported success \(exit 0\) but no file was written to/);
  });

  it("rejects exit 0 when the destination is a directory, not a regular file", () => {
    const target = path.join(dir, "adir");
    fs.mkdirSync(target);
    expect(() =>
      assertDownloadedFile({ status: 0 }, target, {
        remoteLabel: "/sandbox/x.tgz",
        sandboxName: "alpha",
      }),
    ).toThrow(/reported success \(exit 0\) but '.*' is not a regular file/);
  });

  it("rejects exit 0 with an empty file when requireNonEmpty is set", () => {
    const target = path.join(dir, "empty.tgz");
    fs.writeFileSync(target, "");
    expect(() =>
      assertDownloadedFile({ status: 0 }, target, {
        remoteLabel: "/sandbox/x.tgz",
        sandboxName: "alpha",
        requireNonEmpty: true,
      }),
    ).toThrow(/reported success \(exit 0\) but wrote an empty file/);
  });

  it("allows an empty file when requireNonEmpty is not set (per-session files)", () => {
    const target = path.join(dir, "session.jsonl");
    fs.writeFileSync(target, "");
    expect(() =>
      assertDownloadedFile({ status: 0 }, target, {
        remoteLabel: "/sandbox/.openclaw/agents/main/sessions/session.jsonl",
        sandboxName: "alpha",
      }),
    ).not.toThrow();
  });
});

describe("resolveDownloadArtifactPath", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nc-7367-artifact-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("returns the exact dest for a file source when the dest is not a directory", () => {
    const dest = path.join(dir, "out.txt");
    expect(resolveDownloadArtifactPath("/sandbox/a/b.txt", dest, "file")).toBe(dest);
  });

  it("joins the source basename when the dest is an existing directory (file source)", () => {
    expect(resolveDownloadArtifactPath("/sandbox/a/b.txt", dir, "file")).toBe(
      path.join(fs.realpathSync(dir), "b.txt"),
    );
  });

  it("joins the source basename when the dest has a trailing separator (file source)", () => {
    const dest = `${path.join(dir, "sub")}${path.sep}`;
    expect(resolveDownloadArtifactPath("/sandbox/a/b.txt", dest, "file")).toBe(
      path.join(dest, "b.txt"),
    );
  });

  it("returns the dest itself for a directory source (contents extract into it)", () => {
    expect(resolveDownloadArtifactPath("/sandbox/a/mydir", dir, "dir")).toBe(fs.realpathSync(dir));
  });

  it("resolves an existing symbolic-link directory before publication", () => {
    const linkedDir = path.join(dir, "linked");
    const actualDir = path.join(dir, "actual");
    fs.mkdirSync(actualDir);
    fs.symlinkSync(actualDir, linkedDir);

    const canonicalDir = fs.realpathSync(actualDir);
    expect(resolveDownloadArtifactPath("/sandbox/a/mydir", linkedDir, "dir")).toBe(canonicalDir);
    expect(resolveDownloadArtifactPath("/sandbox/a/file.txt", linkedDir, "file")).toBe(
      path.join(canonicalDir, "file.txt"),
    );
  });
});

describe("assertDownloadArtifactExists", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nc-7367-exists-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("passes when a file artifact exists", () => {
    const target = path.join(dir, "f.txt");
    fs.writeFileSync(target, "x");
    expect(() =>
      assertDownloadArtifactExists(target, { remoteLabel: "/sandbox/f.txt", sandboxName: "alpha" }),
    ).not.toThrow();
  });

  it("passes when a directory artifact exists (directory downloads are valid)", () => {
    expect(() =>
      assertDownloadArtifactExists(dir, { remoteLabel: "/sandbox/d", sandboxName: "alpha" }),
    ).not.toThrow();
  });

  it("throws when nothing was written, the exit-0 race (#7367)", () => {
    const target = path.join(dir, "missing");
    expect(() =>
      assertDownloadArtifactExists(target, { remoteLabel: "/sandbox/x", sandboxName: "alpha" }),
    ).toThrow(/reported success \(exit 0\) but nothing was written to/);
  });
});

describe("publishDownloadArtifact", () => {
  let dir: string;

  beforeEach(() => {
    // Canonical: the publication guard rejects a destination reached through a
    // symbolic link, and the platform temporary root is itself a link on macOS.
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nc-7367-publish-")));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("merges a staged directory into an existing destination directory", () => {
    const staged = path.join(dir, "staged");
    const destination = path.join(dir, "destination");
    fs.mkdirSync(staged);
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(staged, "new.txt"), "new");
    fs.writeFileSync(path.join(destination, "existing.txt"), "existing");

    publishDownloadArtifact(staged, destination, "dir");

    expect(fs.readFileSync(path.join(destination, "new.txt"), "utf8")).toBe("new");
    expect(fs.readFileSync(path.join(destination, "existing.txt"), "utf8")).toBe("existing");
  });

  it("preserves a 240-byte filename when publishing a directory", () => {
    const staged = path.join(dir, "staged");
    const destination = path.join(dir, "destination");
    const filename = "a".repeat(240);
    fs.mkdirSync(staged);
    fs.writeFileSync(path.join(staged, filename), "payload");

    publishDownloadArtifact(staged, destination, "dir");

    expect(fs.readFileSync(path.join(destination, filename), "utf8")).toBe("payload");
  });

  it("rejects a destination path that traverses a symbolic link", () => {
    const staged = path.join(dir, "staged");
    const outside = path.join(dir, "outside");
    const destination = path.join(dir, "destination");
    fs.mkdirSync(path.join(staged, "linked"), { recursive: true });
    fs.mkdirSync(outside);
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(staged, "linked", "new.txt"), "new");
    fs.symlinkSync(outside, path.join(destination, "linked"));

    expect(() => publishDownloadArtifact(staged, destination, "dir")).toThrow(
      /destination path '.*linked' is a symbolic link/,
    );
    const linkedDestination = path.join(destination, "linked");
    expect(fs.lstatSync(linkedDestination).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(linkedDestination)).toBe(outside);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("rejects a fresh destination below a symbolic-link parent without writing the target", () => {
    const staged = path.join(dir, "staged.txt");
    const outside = path.join(dir, "outside");
    const linkedParent = path.join(dir, "linked-parent");
    const destination = path.join(linkedParent, "fresh.txt");
    fs.writeFileSync(staged, "payload");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, linkedParent);

    expect(() => publishDownloadArtifact(staged, destination, "file")).toThrow(
      /destination path '.*linked-parent' is a symbolic link/,
    );
    expect(fs.lstatSync(linkedParent).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(linkedParent)).toBe(outside);
    expect(fs.existsSync(path.join(outside, "fresh.txt"))).toBe(false);
  });

  it("rejects a fresh destination whose symbolic-link parent chain already exists", () => {
    const staged = path.join(dir, "staged.txt");
    const outside = path.join(dir, "outside");
    const destinationRoot = path.join(dir, "destination");
    const linkedParent = path.join(destinationRoot, "symlink-parent");
    const destination = path.join(linkedParent, "subdir", "newfile.txt");
    fs.writeFileSync(staged, "payload");
    // The directory below the link exists, so every component of the
    // destination parent resolves and the walk has nothing left to create.
    fs.mkdirSync(path.join(outside, "subdir"), { recursive: true });
    fs.mkdirSync(destinationRoot);
    fs.symlinkSync(outside, linkedParent);

    expect(() => publishDownloadArtifact(staged, destination, "file")).toThrow(
      /destination path '.*symlink-parent' is a symbolic link/,
    );
    expect(fs.lstatSync(linkedParent).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(path.join(outside, "subdir"))).toEqual([]);
  });

  it("rejects a directory publication below an existing symbolic-link parent", () => {
    const staged = path.join(dir, "staged");
    const outside = path.join(dir, "outside");
    const destinationRoot = path.join(dir, "destination");
    const linkedParent = path.join(destinationRoot, "symlink-parent");
    fs.mkdirSync(staged);
    fs.writeFileSync(path.join(staged, "new.txt"), "new");
    fs.mkdirSync(path.join(outside, "subdir"), { recursive: true });
    fs.mkdirSync(destinationRoot);
    fs.symlinkSync(outside, linkedParent);

    expect(() => publishDownloadArtifact(staged, path.join(linkedParent, "subdir"), "dir")).toThrow(
      /destination path '.*symlink-parent' is a symbolic link/,
    );
    expect(fs.readdirSync(path.join(outside, "subdir"))).toEqual([]);
  });

  it("publishes a fresh destination whose parent chain holds no symbolic link", () => {
    const staged = path.join(dir, "staged.txt");
    const destination = path.join(dir, "destination", "subdir", "newfile.txt");
    fs.writeFileSync(staged, "payload");
    fs.mkdirSync(path.join(dir, "destination", "subdir"), { recursive: true });

    publishDownloadArtifact(staged, destination, "file");

    expect(fs.readFileSync(destination, "utf8")).toBe("payload");
  });

  it("rejects a destination parent swapped for a symbolic link before publication", () => {
    const staged = path.join(dir, "staged.txt");
    const destinationParent = path.join(dir, "destination");
    const movedParent = path.join(dir, "moved-destination");
    const outside = path.join(dir, "outside");
    const destination = path.join(destinationParent, "fresh.txt");
    fs.writeFileSync(staged, "payload");
    fs.mkdirSync(destinationParent);
    fs.mkdirSync(outside);

    let swapped = false;
    const spawnSync = vi
      .spyOn(childProcess, "spawnSync")
      .mockImplementation((command, args, options) => {
        fs.renameSync(destinationParent, movedParent);
        fs.symlinkSync(outside, destinationParent);
        swapped = true;
        return actualChildProcess.spawnSync(command, args, options);
      });

    expect(() => publishDownloadArtifact(staged, destination, "file")).toThrow(
      /could not enter the pinned destination directory|changed before atomic publication/,
    );
    spawnSync.mockRestore();
    expect(swapped).toBe(true);
    expect(fs.existsSync(path.join(outside, "fresh.txt"))).toBe(false);
    expect(fs.existsSync(path.join(movedParent, "fresh.txt"))).toBe(false);
  });

  it("rejects an existing symbolic-link file without changing its target", () => {
    const staged = path.join(dir, "staged.txt");
    const outside = path.join(dir, "outside.txt");
    const destination = path.join(dir, "destination.txt");
    fs.writeFileSync(staged, "new");
    fs.writeFileSync(outside, "outside");
    fs.symlinkSync(outside, destination);

    expect(() => publishDownloadArtifact(staged, destination, "file")).toThrow(
      /destination path '.*destination\.txt' is a symbolic link/,
    );
    expect(fs.lstatSync(destination).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(destination)).toBe(outside);
    expect(fs.readFileSync(outside, "utf8")).toBe("outside");
  });

  // #10636: the destination directory used to be created before the staged
  // members were inspected, so a rejected artifact still published a partial
  // host destination.
  it("rejects a symbolic link in the staged artifact without publishing it", () => {
    const staged = path.join(dir, "staged");
    const outside = path.join(dir, "outside.txt");
    const destination = path.join(dir, "destination");
    fs.mkdirSync(staged);
    fs.writeFileSync(outside, "outside");
    fs.symlinkSync(outside, path.join(staged, "linked.txt"));

    expect(() => publishDownloadArtifact(staged, destination, "dir")).toThrow(
      /Refusing to publish symbolic link from staged artifact/,
    );
    expect(fs.existsSync(destination)).toBe(false);
    expect(fs.existsSync(path.join(destination, "linked.txt"))).toBe(false);
    expect(fs.readFileSync(outside, "utf8")).toBe("outside");
  });

  it("leaves a fresh destination absent when a nested member is a symbolic link (#10636)", () => {
    const staged = path.join(dir, "staged");
    const outside = path.join(dir, "outside.txt");
    const destination = path.join(dir, "destination");
    fs.mkdirSync(path.join(staged, "nested"), { recursive: true });
    fs.writeFileSync(outside, "outside");
    fs.writeFileSync(path.join(staged, "keep.txt"), "keep");
    fs.symlinkSync(outside, path.join(staged, "nested", "linked.txt"));

    expect(() => publishDownloadArtifact(staged, destination, "dir")).toThrow(
      /Refusing to publish symbolic link from staged artifact/,
    );
    expect(fs.existsSync(destination)).toBe(false);
    expect(fs.readFileSync(outside, "utf8")).toBe("outside");
  });

  it.runIf(process.platform !== "win32")(
    "leaves a fresh destination absent when a nested member is a FIFO (#10636)",
    () => {
      const staged = path.join(dir, "staged");
      const destination = path.join(dir, "destination");
      const fifo = path.join(staged, "nested", "input");
      fs.mkdirSync(path.dirname(fifo), { recursive: true });
      fs.writeFileSync(path.join(staged, "keep.txt"), "keep");
      const created = actualChildProcess.spawnSync("mkfifo", [fifo], {
        encoding: "utf8",
        timeout: 5_000,
      });
      expect(created.status, created.stderr).toBe(0);
      expect(fs.lstatSync(fifo).isFIFO()).toBe(true);

      expect(() => publishDownloadArtifact(staged, destination, "dir")).toThrow(
        /Refusing to publish unsupported staged artifact/,
      );
      expect(fs.existsSync(destination)).toBe(false);
    },
  );

  it("replaces an existing regular file", () => {
    const staged = path.join(dir, "staged.txt");
    const destination = path.join(dir, "destination.txt");
    fs.writeFileSync(staged, "new");
    fs.writeFileSync(destination, "old");

    publishDownloadArtifact(staged, destination, "file");

    expect(fs.readFileSync(destination, "utf8")).toBe("new");
  });
});
