// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { parseArgs } from "node:util";
import { assert, describe, expect, it, vi } from "vitest";
import {
  assertTarZstdProofCoverage,
  verifyManagedArchiveImage,
} from "../../../scripts/checks/verify-managed-archive-image.mts";

const exec = vi.hoisted(() => vi.fn<(command: string, args: string[]) => string>());
vi.mock("node:child_process", () => ({ execFileSync: exec }));

it("limits archive qualification to 2 GiB of memory with no additional swap", () => {
  const image = `sha256:${"a".repeat(64)}`;
  exec.mockReturnValueOnce(JSON.stringify([{ Id: image, Os: "linux", Architecture: "amd64" }]));
  exec.mockReturnValueOnce("");

  verifyManagedArchiveImage(image, "linux/amd64", "openclaw");

  const run = exec.mock.calls.find(([command, args]) => command === "docker" && args[0] === "run");
  assert(run, "expected the verifier to start Docker");
  const args = run[1];
  const imageIndex = args.indexOf(image);
  expect(imageIndex).toBeGreaterThan(0);
  const { values } = parseArgs({
    args: args.slice(1, imageIndex),
    strict: false,
    allowPositionals: true,
    options: {
      memory: { type: "string" },
      "memory-swap": { type: "string" },
      network: { type: "string" },
      "cap-drop": { type: "string" },
      "security-opt": { type: "string" },
      "read-only": { type: "boolean" },
    },
  });
  expect(values).toMatchObject({
    memory: "2g",
    "memory-swap": "2g",
    network: "none",
    "cap-drop": "ALL",
    "security-opt": "no-new-privileges",
    "read-only": true,
  });
});

const runtime = "/usr/local/lib/nemoclaw/openclaw-runtime";
const migration = "/usr/local/lib/nemoclaw/openclaw-migrations/2026.9.5";
const tested = (...paths: string[]) => paths.map((path) => ({ path, passed: true }));

describe("tar zstd proof coverage", () => {
  it("accepts a passing proof that tested a copy under every runtime root", () => {
    const record = {
      passed: true,
      nativeZstdDecompress: true,
      tested: tested(`${runtime}/node_modules/tar`, `${migration}/node_modules/tar`),
    };
    expect(() => assertTarZstdProofCoverage(record, [runtime, migration], true)).not.toThrow();
  });

  it("rejects a passing proof that found no in-range copy under a runtime root", () => {
    const record = {
      passed: true,
      nativeZstdDecompress: true,
      tested: tested(`${runtime}/node_modules/tar`),
    };
    expect(() => assertTarZstdProofCoverage(record, [runtime, migration], true)).toThrow(
      `tested no in-range copy under ${migration}`,
    );
  });

  it("rejects a passing proof with no tested copies while the exception is active", () => {
    expect(() =>
      assertTarZstdProofCoverage(
        { passed: true, nativeZstdDecompress: true, tested: [] },
        [runtime],
        true,
      ),
    ).toThrow(`tested no in-range copy under ${runtime}`);
  });

  it("rejects an image without native Zstandard support while the exception is active", () => {
    const record = {
      passed: true,
      nativeZstdDecompress: false,
      tested: tested(`${runtime}/node_modules/tar`),
    };
    expect(() => assertTarZstdProofCoverage(record, [runtime], true)).toThrow(
      "the image lacks zlib.ZstdDecompress",
    );
  });

  it("allows no in-range copies once the exception is gone", () => {
    expect(() =>
      assertTarZstdProofCoverage({ passed: true, tested: [] }, [runtime], false),
    ).not.toThrow();
  });

  it("rejects a failed proof regardless of the exception", () => {
    const record = { passed: false, tested: tested(`${runtime}/node_modules/tar`) };
    expect(() => assertTarZstdProofCoverage(record, [runtime], false)).toThrow(
      "tar proof did not pass",
    );
  });
});
