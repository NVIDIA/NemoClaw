// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readReviewedNpmArchiveFile } from "../../../scripts/lib/reviewed-npm-archive.mts";

// Explicit local inputs keep ordinary integration runs free of downloads and Docker work.
const image = process.env.NEMOCLAW_OFFLINE_NPM_TEST_IMAGE;
const runtime = process.env.NEMOCLAW_OFFLINE_NPM_TEST_RUNTIME;
const npmArchive = process.env.NEMOCLAW_OFFLINE_NPM_TEST_ARCHIVE;
const repo = path.resolve(import.meta.dirname, "../../..");

const proof = String.raw`
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { remediateOpenClawRuntimeDependencies } from "./scripts/lib/remediate-openclaw-runtime-dependencies.mts";
const root = "/proof/runtime";
const npm = root + "/node_modules/npm";
const version = (r) => JSON.parse(fs.readFileSync(r + "/node_modules/npm/node_modules/tar/package.json", "utf8")).version;
assert.equal(process.version, "v24.22.1");
assert.equal(version(root), "7.5.22");
const lock = fs.readFileSync(root + "/package-lock.json", "utf8");
const tamper = "/tmp/tar8-tamper-proof";
fs.cpSync(root, tamper, { recursive: true });
try {
  fs.appendFileSync(tamper + "/node_modules/tar/dist/esm/server/index.min.js", "// drift");
  assert.throws(() => remediateOpenClawRuntimeDependencies(tamper), /artifact has drifted/);
  assert.equal(version(tamper), "7.5.22");
  assert.equal(fs.readFileSync(tamper + "/package-lock.json", "utf8"), lock);
} finally {
  fs.rmSync(tamper, { recursive: true, force: true });
}
remediateOpenClawRuntimeDependencies(root);
assert.equal(version(root), "8.1.0");
for (const target of ["dist/commonjs/server/index.min.js", "package.json"]) {
  fs.cpSync(root, tamper, { recursive: true });
  try {
    const tarRoot = tamper + "/node_modules/npm/node_modules/tar";
    if (target === "package.json") {
      const manifest = JSON.parse(fs.readFileSync(tarRoot + "/package.json", "utf8"));
      manifest.exports["."].require.default = "./unreviewed.cjs";
      fs.writeFileSync(tarRoot + "/package.json", JSON.stringify(manifest));
    } else {
      fs.appendFileSync(tarRoot + "/" + target, "// drift");
    }
    assert.throws(() => remediateOpenClawRuntimeDependencies(tamper), /artifact has drifted/);
    assert.equal(fs.readFileSync(tamper + "/package-lock.json", "utf8"), lock);
  } finally {
    fs.rmSync(tamper, { recursive: true, force: true });
  }
}
remediateOpenClawRuntimeDependencies(root);
assert.equal(fs.readFileSync(root + "/package-lock.json", "utf8"), lock);
assert.equal(JSON.parse(fs.readFileSync(npm + "/package.json", "utf8")).dependencies.tar, "8.1.0");
for (const bin of ["npm", "npx"]) {
  assert.equal(execFileSync(process.execPath, [npm + "/bin/" + bin + "-cli.js", "--version"], {
    encoding: "utf8", timeout: 10000,
  }).trim(), "12.2.1");
}
console.log("Offline managed npm tar migration passed: " + process.arch);
`;

describe.runIf(image && runtime && npmArchive)("managed npm offline image build", () => {
  it("migrates verified local tar without networking and rejects tampering before replacement", () => {
    assert(image && runtime && npmArchive);
    // Require the selected base to be cached before building.
    assert.match(image, /^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$/u);
    const [baseId, platform] = execFileSync(
      "docker",
      ["image", "inspect", image, "--format", "{{.Id}} {{.Os}}/{{.Architecture}}"],
      { encoding: "utf8", timeout: 10000 },
    )
      .trim()
      .split(/\s+/u);
    assert.match(baseId, /^sha256:[a-f0-9]{64}$/u);
    assert.match(platform, /^linux\/(?:amd64|arm64)$/u);
    const lock = JSON.parse(
      fs.readFileSync(
        path.join(repo, "agents/openclaw/managed-image-messaging-runtime/package-lock.json"),
        "utf8",
      ),
    );
    const locations = [
      "node_modules/npm",
      "node_modules/npm/node_modules/undici",
      "node_modules/npm/node_modules/tar",
      "node_modules/tar",
    ];
    const packages = Object.fromEntries(locations.map((name) => [name, lock.packages[name]]));
    const archiveBytes = readReviewedNpmArchiveFile({
      archivePath: path.resolve(npmArchive),
      expectedIntegrity: packages["node_modules/npm"].integrity,
      label: "Offline image regression npm archive",
    });
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "managed-npm-offline-build-"));
    try {
      fs.cpSync(path.join(repo, "scripts"), path.join(temporary, "scripts"), { recursive: true });
      fs.mkdirSync(path.join(temporary, "ci"));
      fs.copyFileSync(
        path.join(repo, "ci/reviewed-npm-audit.json"),
        path.join(temporary, "ci/reviewed-npm-audit.json"),
      );
      const target = path.join(temporary, "runtime");
      const npm = path.join(target, "node_modules/npm");
      fs.mkdirSync(npm, { recursive: true });
      const archive = path.join(temporary, "npm.tgz");
      fs.writeFileSync(archive, archiveBytes);
      execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", npm], { timeout: 10000 });
      fs.rmSync(archive);
      fs.rmSync(path.join(npm, "node_modules/undici"), { recursive: true });
      fs.cpSync(
        path.join(runtime, "node_modules/npm/node_modules/undici"),
        path.join(npm, "node_modules/undici"),
        { recursive: true },
      );
      fs.cpSync(path.join(runtime, "node_modules/tar"), path.join(target, "node_modules/tar"), {
        recursive: true,
      });
      fs.writeFileSync(path.join(target, "package-lock.json"), JSON.stringify({ packages }));
      fs.writeFileSync(path.join(temporary, "proof.mts"), proof);
      fs.writeFileSync(
        path.join(temporary, "Dockerfile"),
        `FROM ${image}\nCOPY ci /proof/ci\nCOPY scripts /proof/scripts\nCOPY runtime /proof/runtime\nCOPY proof.mts /proof/proof.mts\nRUN --network=none node /proof/proof.mts\n`,
      );
      execFileSync(
        "docker",
        [
          "build",
          "--pull=false",
          "--platform",
          platform,
          "--network=none",
          "--progress=plain",
          temporary,
        ],
        { encoding: "utf8", timeout: 90000, maxBuffer: 4 * 1024 * 1024, stdio: "pipe" },
      );
      expect(
        execFileSync("docker", ["image", "inspect", image, "--format", "{{.Id}}"], {
          encoding: "utf8",
          timeout: 10000,
        }).trim(),
      ).toBe(baseId);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }, 120000);
});
