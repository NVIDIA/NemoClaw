// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { patchBundledNpmPromzard } from "../../scripts/lib/patch-bundled-npm-promzard.mts";
import { readJsonObject } from "../../scripts/lib/bundled-npm-package.mts";

const directories: string[] = [];
const original = fs.readFileSync(
  new URL("../fixtures/promzard-4.0.0.txt", import.meta.url),
  "utf8",
);

function fixture(version = "12.2.1") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-promzard-"));
  directories.push(root);
  const npmRoot = path.join(root, "npm");
  const packageRoot = path.join(npmRoot, "node_modules/promzard");
  const source = path.join(packageRoot, "lib/index.js");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.mkdirSync(path.join(npmRoot, "node_modules/read"));
  fs.writeFileSync(path.join(npmRoot, "package.json"), JSON.stringify({ name: "npm", version }));
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify({ name: "promzard", version: "4.0.0", main: "lib/index.js" }),
  );
  // Prompt I/O is the only replacement; the reviewed evaluator runs unchanged.
  fs.writeFileSync(
    path.join(npmRoot, "node_modules/read/index.js"),
    "exports.read = async options => options.default;\n",
  );
  fs.writeFileSync(source, original, { mode: 0o644 });
  return { root, npmRoot, packageRoot, source };
}

function run(target: ReturnType<typeof fixture>, program: string, argument = "") {
  const result = spawnSync(process.execPath, ["-e", program, target.packageRoot, argument], {
    encoding: "utf8",
    timeout: 10_000,
    env: { PATH: process.env.PATH },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

const probe = `
  const promzard = require(process.argv[1]);
  const context = { [process.argv[2]]: undefined };
  promzard.fromBuffer('module.exports = { loaded: true }', context)
    .then(result => console.log(JSON.stringify({ result, executed: globalThis.promzardProbe === true })))
    .catch(error => console.log(JSON.stringify({ error: error.name, message: error.message, executed: globalThis.promzardProbe === true })));
`;
const injected = "value = (globalThis.promzardProbe = true)";

afterEach(() => {
  for (const root of directories.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("npm promzard context validation", () => {
  it("rejects parameter expressions that execute in the unpatched package", () => {
    const target = fixture();
    expect(run(target, probe, injected)).toEqual({ result: { loaded: true }, executed: true });
    patchBundledNpmPromzard(target.npmRoot);
    expect(run(target, probe, injected)).toEqual({
      error: "TypeError",
      message: "Invalid promzard context property name",
      executed: false,
    });
  });

  it.each([
    "",
    "first, second",
    "{ value }",
    "...values",
    "value/*comment*/",
    "value\n",
    "value\r",
    "value\u2028",
    "\\u0076alue",
    "value) { globalThis.promzardProbe = true };//",
  ])("rejects invalid context property %j before evaluating a template", (key) => {
    const target = fixture();
    patchBundledNpmPromzard(target.npmRoot);
    expect(run(target, probe, key)).toEqual({
      error: "TypeError",
      message: "Invalid promzard context property name",
      executed: false,
    });
  });

  it.each(["12.0.2", "12.2.1"])("preserves valid contexts and prompts in npm %s", (version) => {
    const target = fixture(version);
    patchBundledNpmPromzard(target.npmRoot);
    const result = run(
      target,
      `
      const promzard = require(process.argv[1]);
      const context = { name: 'demo', π: 3, $value: 4, _value: 5 };
      promzard.fromBuffer('module.exports = { name, total: π + $value + _value, self: this.name, dependency: require("path").basename("/tmp/demo"), nested: { answer: prompt("answer", "yes") }, deferred: function (cb) { cb(null, "done") } }', context)
        .then(result => console.log(JSON.stringify(result)))
        .catch(error => { console.error(error); process.exitCode = 1 });
    `,
    );
    expect(result).toEqual({
      name: "demo",
      total: 12,
      self: "demo",
      dependency: "demo",
      nested: { answer: "yes" },
      deferred: "done",
    });
  });

  it("preserves package identity and permissions when applying the patch twice", () => {
    const target = fixture();
    const manifestPath = path.join(target.packageRoot, "package.json");
    const manifest = readJsonObject(manifestPath, "promzard manifest");
    patchBundledNpmPromzard(target.npmRoot);
    const patched = fs.readFileSync(target.source);
    patchBundledNpmPromzard(target.npmRoot);
    expect(fs.readFileSync(target.source)).toEqual(patched);
    expect(readJsonObject(manifestPath, "promzard manifest")).toEqual(manifest);
    expect(fs.statSync(target.source).mode & 0o777).toBe(0o644);
  });

  it.each([
    { state: "original", prepare: () => undefined },
    { state: "patched", prepare: patchBundledNpmPromzard },
  ])("rejects changed $state source without overwriting it", ({ prepare }) => {
    const target = fixture();
    prepare(target.npmRoot);
    fs.appendFileSync(target.source, "\n// changed\n");
    const changed = fs.readFileSync(target.source);
    expect(() => patchBundledNpmPromzard(target.npmRoot)).toThrow("Unreviewed promzard source");
    expect(fs.readFileSync(target.source)).toEqual(changed);
  });

  it.each(["package", "library", "source"])(
    "rejects a linked %s without changing its target",
    (part) => {
      const target = fixture();
      const location =
        part === "package"
          ? target.packageRoot
          : part === "library"
            ? path.dirname(target.source)
            : target.source;
      const moved = path.join(target.root, "outside");
      fs.renameSync(location, moved);
      fs.symlinkSync(moved, location);
      expect(() => patchBundledNpmPromzard(target.npmRoot)).toThrow();
      expect(fs.readFileSync(target.source, "utf8")).toBe(original);
    },
  );

  it("rejects an unreviewed npm version before changing source", () => {
    const target = fixture("12.2.3");
    expect(() => patchBundledNpmPromzard(target.npmRoot)).toThrow("Unreviewed npm version");
    expect(fs.readFileSync(target.source, "utf8")).toBe(original);
  });
});
