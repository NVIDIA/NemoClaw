// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { assert, describe, expect, it, vi } from "vitest";
import {
  assertTarZstdProofCoverage,
  tarZstdCoverageRequirements,
  verifyManagedArchiveImage,
} from "../../../scripts/checks/verify-managed-archive-image.mts";
import { parseAuditExceptionRegistry } from "../../../scripts/lib/reviewed-npm-audit.mts";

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

it("keeps a failed archive qualification's output before rethrowing", () => {
  const image = `sha256:${"b".repeat(64)}`;
  exec.mockReturnValueOnce(JSON.stringify([{ Id: image, Os: "linux", Architecture: "arm64" }]));
  const failure = Object.assign(new Error("docker run failed"), {
    stdout: '{"advisory":"GHSA-72fp-85cc-g945","passed":false}\n',
    stderr: "GHSA-72fp-85cc-g945 proof failed\n",
  });
  exec.mockImplementationOnce(() => {
    throw failure;
  });
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(() => verifyManagedArchiveImage(image, "linux/arm64", "openclaw")).toThrow(failure);
    expect(stdout.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain(failure.stdout);
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain(failure.stderr);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
});

const CHECKED_IN_EXCEPTIONS = parseAuditExceptionRegistry(
  fs.readFileSync(path.join(import.meta.dirname, "../../../ci/npm-audit-exceptions.json"), "utf8"),
);
const runtime = "/usr/local/lib/nemoclaw/openclaw-runtime";
const npm = `${runtime}/node_modules/npm`;
const graphs = ["openclaw-runtime", "reviewed-archive-graph"];
const requirements = tarZstdCoverageRequirements(graphs, [npm]);
const record = (nativeZstdDecompress: boolean, ...paths: string[]) => ({
  passed: true,
  nativeZstdDecompress,
  tested: paths.map((path) => ({ path, passed: true })),
});

describe("tar zstd proof coverage", () => {
  it("accepts a proof that tested a copy for every covered graph", () => {
    const proof = record(true, `${runtime}/node_modules/tar`, `${npm}/node_modules/tar`);
    expect(() => assertTarZstdProofCoverage(proof, requirements)).not.toThrow();
  });

  it("rejects a proof without a tested copy for one covered graph", () => {
    // The runtime's top-level tar does not cover the npm-private archive graph.
    const proof = record(true, `${runtime}/node_modules/tar`);
    expect(() => assertTarZstdProofCoverage(proof, requirements)).toThrow(
      `tested no in-range copy for reviewed-archive-graph under ${npm}`,
    );
  });

  it("rejects a proof that tested nothing while an exception is active", () => {
    expect(() => assertTarZstdProofCoverage(record(true), requirements)).toThrow(
      "tested no in-range copy for openclaw-runtime",
    );
  });

  it("rejects an image without native Zstandard support while an exception is active", () => {
    const proof = record(false, `${runtime}/node_modules/tar`, `${npm}/node_modules/tar`);
    expect(() => assertTarZstdProofCoverage(proof, requirements)).toThrow(
      "the image lacks zlib.ZstdDecompress",
    );
  });

  it("allows no in-range copies once the exceptions are gone", () => {
    expect(() => assertTarZstdProofCoverage(record(false), [])).not.toThrow();
  });

  it("rejects a failed proof regardless of the exceptions", () => {
    const proof = { ...record(true, `${runtime}/node_modules/tar`), passed: false };
    expect(() => assertTarZstdProofCoverage(proof, [])).toThrow("tar proof did not pass");
  });

  it("maps every graph in the checked-in exceptions and rejects an unmapped graph", () => {
    const checkedIn = CHECKED_IN_EXCEPTIONS.exceptions
      .filter(({ advisory }) => advisory === "GHSA-72fp-85cc-g945")
      .map(({ graph }) => graph);
    expect(() => tarZstdCoverageRequirements(checkedIn, [npm])).not.toThrow();
    expect(() => tarZstdCoverageRequirements(["new-graph"], [npm])).toThrow(
      "No managed image root is mapped for GHSA-72fp-85cc-g945 graph new-graph",
    );
  });
});
