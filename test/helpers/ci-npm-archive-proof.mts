// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { rawEntry, record } from "./backup-archive-fixture.ts";
import { MANAGED_TAR_VERSION } from "../../scripts/lib/managed-tar8.mts";

const npmRoot = path.resolve(process.argv[2]!);
const npm = path.join(npmRoot, "bin/npm-cli.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ci-npm-archive-proof-"));
try {
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const trace = path.join(root, "loads.jsonl");
  const hook = path.join(root, "trace.cjs");
  fs.mkdirSync(project);
  fs.mkdirSync(home);
  fs.writeFileSync(
    hook,
    `
const fs = require('node:fs');
const Module = require('node:module');
const { pathToFileURL } = require('node:url');
const load = Module._load;
Module._load = function (request, parent, ...rest) {
  const result = load.call(this, request, parent, ...rest);
  if (request === 'tar' && parent?.filename) {
    const manifest = Module.findPackageJSON('tar', pathToFileURL(parent.filename));
    const version = JSON.parse(fs.readFileSync(manifest, 'utf8')).version;
    fs.appendFileSync(process.env.TRACE_FILE, JSON.stringify({caller: parent.filename, version}) + '\\n');
  }
  return result;
};
`,
  );
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: root,
    npm_config_cache: path.join(root, "cache"),
    npm_config_registry: "http://127.0.0.1:1",
    npm_config_userconfig: os.devNull,
    npm_config_globalconfig: path.join(root, "npmrc"),
    TRACE_FILE: trace,
  };
  const manifest = {
    name: "ci-tar-test",
    version: "1.0.0",
    private: true,
    dependencies: { "ci-tar-fixture": "file:fixture.tgz" },
  };
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify(manifest));
  const valid = gzipSync(
    Buffer.concat([
      rawEntry({
        name: "package/package.json",
        body: Buffer.from('{"name":"ci-tar-fixture","version":"1.0.0"}'),
      }),
      rawEntry({ name: "package/ok.txt", body: Buffer.from("ok\n") }),
      Buffer.alloc(1024),
    ]),
  );
  const invalid = gzipSync(
    Buffer.concat([
      rawEntry({ name: "PaxHeader", type: "x", body: record("size", "Infinity") }),
      rawEntry({ name: "package/ok.txt" }),
      Buffer.alloc(1024),
    ]),
  );
  for (const [label, archive, succeeds] of [
    ["valid", valid, true],
    ["malformed", invalid, false],
    ["recovery", valid, true],
  ] as const) {
    fs.writeFileSync(path.join(project, "fixture.tgz"), archive);
    fs.writeFileSync(
      path.join(project, "package-lock.json"),
      JSON.stringify({
        name: manifest.name,
        version: manifest.version,
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": manifest,
          "node_modules/ci-tar-fixture": {
            version: "1.0.0",
            resolved: "file:fixture.tgz",
            integrity: "sha512-" + createHash("sha512").update(archive).digest("base64"),
          },
        },
      }),
    );
    const result = spawnSync(
      process.execPath,
      ["--require", hook, npm, "ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"],
      {
        cwd: project,
        env,
        encoding: "utf8",
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
      },
    );
    assert.ifError(result.error);
    const installed = path.join(project, "node_modules/ci-tar-fixture");
    if (succeeds) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(path.join(installed, "ok.txt"), "utf8"), "ok\n");
    } else {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /archive rejected/i);
      assert.equal(fs.existsSync(installed), false, "Malformed archive left a partial dependency");
    }
    assert.equal(
      fs.readdirSync(root).some((name) => name.startsWith("nemoclaw-archive-")),
      false,
    );
    console.log(JSON.stringify({ scenario: label, status: "pass" }));
  }
  const loads = fs
    .readFileSync(trace, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { caller: string; version: string });
  for (const caller of ["pacote/lib/fetcher.js", "pacote/lib/dir.js"]) {
    assert(
      loads.some((load) => load.caller.endsWith(caller)),
      "Missing parser trace for " + caller,
    );
  }
  assert.deepEqual([...new Set(loads.map((load) => load.version))], [MANAGED_TAR_VERSION]);
  console.log(
    JSON.stringify({
      node: process.version,
      npm: JSON.parse(fs.readFileSync(path.join(npmRoot, "package.json"), "utf8")).version,
      tarLoads: [...new Map(loads.map((load) => [load.caller, load])).values()],
    }),
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
