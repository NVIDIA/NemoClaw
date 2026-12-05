// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { archive, linkDepthEntries, record } from "../helpers/backup-archive-fixture.ts";

const runtime = path.resolve(process.argv[2]!);
const cli = path.join(runtime, "node_modules/openclaw/openclaw.mjs");
const version = JSON.parse(
  fs.readFileSync(path.join(runtime, "node_modules/openclaw/package.json"), "utf8"),
).version;
const storageSupported = version === "2026.10.5";
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-backup-caller-"));
const deadline = Date.now() + 120_000;

function observeRestoredPayload(filename: string, links: string[]) {
  const descriptor = fs.openSync(filename, "r");
  try {
    const info = fs.fstatSync(descriptor, { bigint: true });
    return {
      inode: info.ino,
      modified: info.mtimeNs,
      contents: fs.readFileSync(descriptor, "utf8"),
      links: links.map((link) => {
        const info = fs.lstatSync(link, { bigint: true });
        return {
          inode: info.ino,
          mode: info.mode,
          modified: info.mtimeNs,
          target: info.isSymbolicLink() ? fs.readlinkSync(link) : null,
        };
      }),
    };
  } finally {
    fs.closeSync(descriptor);
  }
}

try {
  const state = path.join(directory, "state");
  const store = path.join(directory, "store");
  const scratch = path.join(directory, "scratch");
  for (const name of [state, store, scratch]) fs.mkdirSync(name, { mode: 0o700 });
  const config = path.join(state, "openclaw.json");
  fs.writeFileSync(
    config,
    JSON.stringify(
      storageSupported
        ? {
            storage: {
              locations: {
                test: {
                  provider: "filesystem",
                  settings: { path: store },
                  encryption: "none",
                },
              },
            },
          }
        : {},
    ),
  );
  const env = {
    HOME: directory,
    TMPDIR: scratch,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    OPENCLAW_CONFIG_PATH: config,
    OPENCLAW_STATE_DIR: state,
    NODE_DISABLE_COMPILE_CACHE: "1",
  };
  function run(args: string[], expectedFailure?: RegExp) {
    const started = Date.now();
    const remaining = Math.min(30_000, deadline - started);
    assert.ok(remaining > 0, "Backup caller proof exceeded its total deadline");
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: directory,
      env,
      encoding: "utf8",
      timeout: remaining,
      maxBuffer: 1024 * 1024,
    });
    process.stderr.write(
      `backup proof: ${args[0]} ${args[1]} took ${Date.now() - started}ms; status=${result.status}; signal=${result.signal}\n`,
    );
    if (result.error) process.stderr.write(result.stderr.slice(-600));
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status === 0, !expectedFailure, result.stderr);
    if (expectedFailure) {
      assert.doesNotMatch(result.stdout + result.stderr, /unsettled top-level await/i);
      if (args.includes("--json")) {
        const failure = JSON.parse(result.stdout);
        assert.equal(failure.ok, false);
        assert.equal(failure.error.type, "cli_error");
        assert.match(failure.error.message, expectedFailure);
      } else assert.match(result.stderr, expectedFailure);
    }
  }
  if (storageSupported) run(["storage", "init", "test"]);
  const asset = "b/payload/posix/config";
  const longName = "x".repeat(160);
  const external = { entryPath: asset + "/external", linkpath: path.join(directory, "outside") };
  const manifest = {
    schemaVersion: 1,
    archiveRoot: "b",
    createdAt: "2026-12-02T00:00:00Z",
    platform: "linux",
    assets: [{ kind: "state", sourcePath: "/config", archivePath: asset }],
    externalSymbolicLinks: [external],
  };
  const valid = gzipSync(
    archive(
      [
        {
          name: asset + "/fallback",
          pax: { path: asset + "/" + longName },
          body: Buffer.from("saved"),
        },
        { name: asset + "/alias", type: "2", link: longName },
        { name: asset + "/file", body: Buffer.from("saved") },
        { name: asset + "/file-copy", type: "1", link: asset + "/file" },
        { name: asset + "/dangling", type: "2", link: "missing" },
        { name: external.entryPath, type: "2", link: external.linkpath },
      ],
      manifest,
    ),
  );
  const invalid = gzipSync(
    archive([
      { name: "GlobalHeader", type: "g", body: record("linkpath", "outside") },
      { name: asset + "/file", body: Buffer.from("rejected") },
    ]),
  );
  const filename = path.join(directory, "backup.tgz");
  const modern = path.join(directory, "created-by-cli.tgz");
  const modernTarget = path.join(directory, "created-by-cli");
  run(["backup", "create", "--only-config", "--verify", "--output", modern]);
  run(["backup", "verify", modern]);
  run(["backup", "restore", modern, "--target", modernTarget]);
  const restoredConfigs = fs.globSync(path.join(modernTarget, "**/openclaw.json"));
  assert.equal(restoredConfigs.length, 1);
  assert.deepEqual(fs.readFileSync(restoredConfigs[0]!), fs.readFileSync(config));
  // The CLI can retain its per-user temp root and log after the control restore.
  // Snapshot those names so a leaked staging file on either route fails the proof.
  const scratchBaseline = fs.readdirSync(scratch, { recursive: true }).sort();
  const configBaseline = fs.readFileSync(config);
  assert(
    scratchBaseline.every((entry) =>
      /^openclaw-\d+(?:[/\\]openclaw-\d{4}-\d{2}-\d{2}\.log)?$/.test(String(entry)),
    ),
  );
  const backupName = "20261202T120000Z-a1b2c3d4.tar.gz";
  const objectPath = path.join(store, "backups/test", backupName);
  fs.mkdirSync(path.dirname(objectPath), { recursive: true });
  for (const route of storageSupported ? ["local", "download"] : ["local"]) {
    const target = path.join(directory, route);
    if (route === "download") fs.mkdirSync(target);
    const args =
      route === "local" ? [filename] : ["--from", "test", "--namespace", "test", backupName];
    for (const [bytes, denial] of [
      [
        invalid,
        storageSupported
          ? /global header changes member identity/
          : /Global PAX headers cannot change entry identity/,
      ],
      [
        gzipSync(
          archive(
            linkDepthEntries(storageSupported ? 257 : 65, "gnu", "2", asset + "/ln"),
            manifest,
          ),
        ),
        storageSupported ? /archive path exceeds limit/ : /Archive path exceeds its depth limit/,
      ],
      [valid, undefined],
    ] as const) {
      fs.writeFileSync(filename, bytes);
      fs.writeFileSync(objectPath, bytes);
      run(["backup", "verify", ...args], denial);
      run(["backup", "restore", ...args, "--target", target], denial);
      if (!denial) {
        assert.equal(fs.readFileSync(path.join(target, asset, "alias"), "utf8"), "saved");
        assert.equal(fs.readlinkSync(path.join(target, asset, "dangling")), "missing");
        assert.equal(fs.readlinkSync(path.join(target, external.entryPath)), external.linkpath);
        assert.equal(fs.existsSync(external.linkpath), false);
      } else if (fs.existsSync(target)) assert.deepEqual(fs.readdirSync(target), []);
      assert.deepEqual(fs.readdirSync(scratch, { recursive: true }).sort(), scratchBaseline);
    }
    if (storageSupported) {
      for (const [layout, name, link] of [
        ["target-is-ancestor", "root", "root/link"],
        ["target-is-descendant", "link/leaf", "link"],
      ] as const) {
        const retryTarget = path.join(directory, `${route}-${layout}`);
        if (route === "download") fs.mkdirSync(retryTarget);
        const malformed = gzipSync(
          archive(
            [
              { name: asset + "/" + name, body: Buffer.from("rejected") },
              { name: asset + "/" + link, type: "1", link: asset + "/" + name },
            ],
            { ...manifest, externalSymbolicLinks: [] },
          ),
        );
        fs.writeFileSync(filename, malformed);
        fs.writeFileSync(objectPath, malformed);
        const denial =
          /Backup hardlink path cannot be an ancestor or descendant of its regular-file target/;
        for (const command of [
          ["backup", "verify", ...args, "--json"],
          ["backup", "restore", ...args, "--target", retryTarget, "--json"],
        ]) {
          run(command, denial);
          if (fs.existsSync(retryTarget)) assert.deepEqual(fs.readdirSync(retryTarget), []);
          assert.deepEqual(fs.readFileSync(config), configBaseline);
          assert.deepEqual(fs.readdirSync(scratch, { recursive: true }).sort(), scratchBaseline);
        }
        fs.writeFileSync(filename, valid);
        fs.writeFileSync(objectPath, valid);
        run(["backup", "verify", ...args, "--json"]);
        run(["backup", "restore", ...args, "--target", retryTarget, "--json"]);
        const file = path.join(retryTarget, asset, "file");
        const alias = path.join(retryTarget, asset, "file-copy");
        assert.equal(fs.readFileSync(alias, "utf8"), "saved");
        assert.equal(fs.statSync(alias).ino, fs.statSync(file).ino);
        assert.equal(fs.statSync(alias).dev, fs.statSync(file).dev);
        assert.deepEqual(fs.readFileSync(config), configBaseline);
        assert.deepEqual(fs.readdirSync(scratch, { recursive: true }).sort(), scratchBaseline);
        console.log(
          JSON.stringify({
            advisory: "GHSA-98v3-7xjr-fg83",
            layout,
            route,
            verify: "rejected",
            restore: "rejected",
            cleanup: "pass",
            liveState: "preserved",
            retryWithSiblingHardlink: "pass",
          }),
        );
      }
    }
  }
  const cleanupHook = path.join(directory, "fail-staging-cleanup.mjs");
  fs.writeFileSync(
    cleanupHook,
    `
import fs from "node:fs/promises";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
const rm = fs.rm;
fs.rm = async (target, ...args) => {
  if (path.basename(String(target)).startsWith("nemoclaw-backup-input-") ||
      path.basename(String(target)).startsWith(".openclaw-restore-"))
    throw new Error("forced staging cleanup failure");
  return rm(target, ...args);
};
syncBuiltinESMExports();
`,
  );
  fs.writeFileSync(filename, valid);
  const cleanupTarget = path.join(directory, "cleanup-failure-restored");
  const cleanupTimeout = Math.min(30_000, deadline - Date.now());
  assert.ok(cleanupTimeout > 0, "Backup caller proof exceeded its total deadline");
  const cleanupResult = spawnSync(
    process.execPath,
    [
      "--import",
      cleanupHook,
      cli,
      "backup",
      "restore",
      filename,
      "--target",
      cleanupTarget,
      "--json",
    ],
    { cwd: directory, env, encoding: "utf8", timeout: cleanupTimeout, maxBuffer: 1024 * 1024 },
  );
  assert.ifError(cleanupResult.error);
  assert.equal(cleanupResult.signal, null);
  assert.notEqual(cleanupResult.status, 0);
  assert.match(
    cleanupResult.stderr,
    /Backup restore completed, but staging cleanup failed; do not retry the restore/,
  );
  if (cleanupResult.stdout.trim()) {
    assert.deepEqual(JSON.parse(cleanupResult.stdout), {
      ok: false,
      error: {
        type: "cli_error",
        message: "Backup restore completed, but staging cleanup failed; do not retry the restore",
      },
    });
  }
  const restoredFile = path.join(cleanupTarget, asset, longName);
  const restoredLinks = ["alias", "dangling", "external"].map((name) =>
    path.join(cleanupTarget, asset, name),
  );
  const beforeRetry = observeRestoredPayload(restoredFile, restoredLinks);
  assert.equal(beforeRetry.contents, "saved");
  run(
    ["backup", "restore", filename, "--target", cleanupTarget, "--json"],
    /Backup restore target directory must be empty/,
  );
  assert.deepEqual(observeRestoredPayload(restoredFile, restoredLinks), beforeRetry);
  assert.equal(
    storageSupported
      ? fs.readdirSync(cleanupTarget).filter((name) => name.startsWith(".openclaw-restore-")).length
      : fs.readdirSync(scratch).filter((name) => name.startsWith("nemoclaw-backup-input-")).length,
    1,
  );
  console.log(
    JSON.stringify({
      version,
      advisory: "GHSA-xm6h-2993-3ch9",
      localVerifyRestore: "pass",
      configuredStorage: storageSupported ? "pass" : "not supported by this release",
      createRoundTrip: "pass",
      cleanup: "pass",
      appliedRestoreCleanupFailure: "reported without success output",
      retryAfterAppliedCleanupFailure: "rejected without changing the restored payload",
      retry: "pass",
    }),
  );
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
