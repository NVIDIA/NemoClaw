// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { patchBundledNpmPromzard } from "../../scripts/lib/patch-bundled-npm-promzard.mts";

const require = createRequire(import.meta.url);
const original = readFileSync(new URL("../fixtures/promzard-4.0.0.txt", import.meta.url));
const directories: string[] = [];

function fixture(version = "12.0.2") {
  const npmRoot = mkdtempSync(join(tmpdir(), "nemoclaw-promzard-"));
  directories.push(npmRoot);
  const packageRoot = join(npmRoot, "node_modules", "promzard");
  const source = join(packageRoot, "lib", "index.js");
  const manifest = join(packageRoot, "package.json");
  const readModule = join(npmRoot, "node_modules", "read");

  mkdirSync(join(packageRoot, "lib"), { recursive: true });
  mkdirSync(readModule);
  writeFileSync(join(npmRoot, "package.json"), JSON.stringify({ name: "npm", version }));
  writeFileSync(
    manifest,
    JSON.stringify({ name: "promzard", version: "4.0.0", main: "lib/index.js" }),
  );
  writeFileSync(source, original, { mode: 0o640 });
  writeFileSync(
    join(readModule, "index.js"),
    "exports.read = () => { throw Error('Unexpected prompt') }",
  );
  return { npmRoot, source, manifest };
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("bundled npm promzard remediation", () => {
  it("accepts identifiers and rejects non-identifier context names", async () => {
    const { npmRoot, source } = fixture();
    patchBundledNpmPromzard(npmRoot);
    const promzard = require(source) as {
      fromBuffer: (input: Buffer, context: Record<string, string>) => Promise<unknown>;
    };

    await expect(
      promzard.fromBuffer(Buffer.from("module.exports = { name: displayName, value: légende }"), {
        displayName: "sample",
        légende: "unicode",
      }),
    ).resolves.toEqual({ name: "sample", value: "unicode" });
    await expect(
      promzard.fromBuffer(Buffer.from("module.exports = {}"), { "display-name": "sample" }),
    ).rejects.toThrow(new TypeError("Invalid promzard context property name"));
  });

  it.each(["12.0.2", "12.2.1"])("preserves metadata when npm %s is patched twice", (version) => {
    const { npmRoot, source, manifest } = fixture(version);
    const originalManifest = readFileSync(manifest);
    patchBundledNpmPromzard(npmRoot);
    const patched = readFileSync(source);
    patchBundledNpmPromzard(npmRoot);

    expect(patched).not.toEqual(original);
    expect(readFileSync(source)).toEqual(patched);
    expect(readFileSync(manifest)).toEqual(originalManifest);
    expect(statSync(source).mode & 0o777).toBe(0o640);
  });

  it("rejects unreviewed installed source before writing", () => {
    const { npmRoot, source } = fixture();
    writeFileSync(source, "// Changed source");
    expect(() => patchBundledNpmPromzard(npmRoot)).toThrow("Unreviewed promzard source");
    expect(readFileSync(source, "utf8")).toBe("// Changed source");
  });
});
