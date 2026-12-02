// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { upgradeBundledNpm } from "../../scripts/upgrade-bundled-npm.mts";
import { patchBundledNpmTar } from "../../scripts/patch-bundled-npm-tar.mts";
import { patchNpmArchiveIngress } from "../../scripts/lib/patch-npm-archive-ingress.mts";

process.env.NEMOCLAW_MANAGED_NPM_ARCHIVES = "1";

const source = path.resolve(process.argv[2]!);
const archive = path.resolve(process.argv[3]!);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-npm-upgrade-proof-"));
const npm = path.join(scratch, "lib/node_modules/npm");
try {
  fs.cpSync(source, npm, { recursive: true, verbatimSymlinks: true });
  // The source is the guarded, remediated npm from the actual base image.
  assert(
    fs
      .readFileSync(path.join(npm, "node_modules/pacote/lib/fetcher.js"), "utf8")
      .includes("stageArchiveStream"),
  );
  const replacement = path.join(scratch, "fixed-tar");
  fs.cpSync(path.join(npm, "node_modules/tar"), replacement, { recursive: true });
  const upgraded = upgradeBundledNpm(npm, {
    archivePath: archive,
    commandRunner(command, args) {
      const cli = path.join(npm, "bin", command === "npx" ? "npx-cli.js" : "npm-cli.js");
      execFileSync(process.execPath, [cli, ...args], {
        env: {
          ...process.env,
          npm_config_prefix: scratch,
          npm_config_cache: path.join(scratch, "cache"),
          npm_config_update_notifier: "false",
        },
        timeout: 120_000,
        stdio: "pipe",
      });
    },
  });
  assert.equal(upgraded.npmVersion, "12.0.2");
  // A successful same-version install must actually replace the guarded tree.
  assert(!fs.existsSync(path.join(npm, "lib/nemoclaw-archive.mjs")));
  patchBundledNpmTar({ npmRoot: npm, replacementRoot: replacement });
  patchNpmArchiveIngress(npm);
  execFileSync(
    process.execPath,
    [path.join(import.meta.dirname, "managed-npm-archive-proof.mts"), npm],
    { timeout: 120_000, stdio: "inherit" },
  );
  console.log(
    JSON.stringify({ selfUpgrade: "pass", reinstalledGuards: "pass", arch: process.arch }),
  );
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
