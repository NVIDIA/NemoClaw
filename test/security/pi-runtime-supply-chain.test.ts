// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { createNpmCiFixture, type FixtureLock } from "../support/npm-lock-install-fixture.ts";

const runtime = path.resolve(import.meta.dirname, "../../agents/pi/pi-runtime");
const manifest = JSON.parse(readFileSync(path.join(runtime, "package.json"), "utf8"));
const reviewedLock: FixtureLock = JSON.parse(
  readFileSync(path.join(runtime, "package-lock.json"), "utf8"),
);

it.each([
  {
    version: "7.1.0",
    code: 0,
    integrity:
      "sha512-/PHUIV1x/hZLpJN8KmyV2aYkT8pll4RjQ59TmhwkL/9B4HdOtlBQ2pos6iB2cfVRzpGHk3HXlRa8sdVYrPjIYw==",
  },
  {
    version: "7.0.6",
    code: 1,
    integrity:
      "sha512-uV2QOWP2nWzsy2aMp8aRibhi9dlzF5Hgh5SHaB9OiTGEyDTiJJyx0uy51QXdyWbtAHNua4XJzUKca3OzKUd3vA==",
  },
])(
  "admits only the reviewed Pi lock at npm-ci for cross-spawn@$version",
  async ({ version, code, integrity }) => {
    const records = Object.entries(reviewedLock.packages).filter(([location]) =>
      location.endsWith("/cross-spawn"),
    );
    expect(records).toHaveLength(1);
    const [location, record] = records[0]!;
    expect(record).toMatchObject({
      version: "7.1.0",
      resolved: "https://registry.npmjs.org/cross-spawn/-/cross-spawn-7.1.0.tgz",
      integrity:
        "sha512-/PHUIV1x/hZLpJN8KmyV2aYkT8pll4RjQ59TmhwkL/9B4HdOtlBQ2pos6iB2cfVRzpGHk3HXlRa8sdVYrPjIYw==",
    });
    const lock = structuredClone(reviewedLock);
    lock.packages[location] = {
      ...record,
      version,
      resolved: `https://registry.npmjs.org/cross-spawn/-/cross-spawn-${version}.tgz`,
      integrity,
    };
    const fixture = await createNpmCiFixture(manifest, lock, reviewedLock);
    try {
      const result = await promisify(execFile)(
        fixture.executable,
        fixture.args,
        fixture.options,
      ).then(
        ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
        (error: { code: number | string; stdout: string; stderr: string }) => ({
          code: error.code,
          stdout: error.stdout,
          stderr: error.stderr,
        }),
      );
      expect(result.code, result.stderr).toBe(code);
      expect(result.stderr.includes("EUSAGE")).toBe(code !== 0);
      expect(/(?:Missing|Invalid):.*cross-spawn@7\.1\.0/u.test(result.stderr)).toBe(code !== 0);
    } finally {
      await fixture.close();
    }
  },
);
