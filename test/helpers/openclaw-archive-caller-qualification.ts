// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Apply the image's native backup owner before exercising the real distribution's callers.
export function qualifyArchiveCallers(executable: string, runtime: string): void {
  const dist = path.join(runtime, "node_modules/openclaw/dist");
  const version = JSON.parse(fs.readFileSync(path.join(dist, "../package.json"), "utf8")).version;
  if (version === "2026.10.5") {
    const result = spawnSync(
      "python3",
      [
        "-I",
        path.join(import.meta.dirname, "../../scripts/lib/openclaw-backup/patch.py"),
        dist,
        executable,
      ],
      { encoding: "utf8", timeout: 120_000 },
    );
    if (result.error || result.status !== 0)
      throw new Error(`Native backup owner failed: ${result.error?.message ?? result.stderr}`);
  }
  function run(name: string, input: string, timeout: number) {
    const result = spawnSync(executable, [path.join(import.meta.dirname, name), input], {
      encoding: "utf8",
      timeout,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (result.error || result.status !== 0)
      throw new Error(`${name} failed: ${result.error?.message ?? result.stderr.slice(-5000)}`);
  }
  run("managed-worker-archive-proof.mts", dist, 120_000);
  run("managed-file-archive-proof.mts", runtime, 120_000);
  run("../support/openclaw-backup-archive-proof.mts", runtime, 150_000);
  run("managed-embedded-archive-proof.mts", runtime, 180_000);
  if (version !== "2026.9.5")
    run("managed-npm-archive-proof.mts", path.join(runtime, "node_modules/npm"), 120_000);
}

// Exercise the published tar callers, then the managed-image Zstandard proof, against a runtime.
export function verifyTarExtractionCallers(executable: string, runtime: string): void {
  const result = spawnSync(
    executable,
    [path.join(import.meta.dirname, "openclaw-tar-extraction-proof.mts"), runtime],
    { encoding: "utf8", timeout: 40_000 },
  );
  assert.equal(
    result.status,
    0,
    `exercise published tar callers with a valid archive and a broken hard link: ${String(
      result.stderr || result.stdout || "",
    ).trim()}`,
  );
  verifyZstdArchiveProof(executable, runtime);
}

// The managed-image proof must reject GHSA-72fp-85cc-g945 input with native Zstandard support and
// detect the advisory crash in every in-range tar copy once that support is removed.
export function verifyZstdArchiveProof(executable: string, runtime: string): void {
  const run = (removeNativeZstd: boolean) => {
    const result = spawnSync(
      executable,
      [path.join(import.meta.dirname, "managed-zstd-archive-proof.mts"), runtime],
      {
        encoding: "utf8",
        timeout: 120_000,
        env: { ...process.env, TAR_ZSTD_PROOF_REMOVE_NATIVE_ZSTD: removeNativeZstd ? "1" : "" },
      },
    );
    const record = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as {
      passed: boolean;
      tested: { passed: boolean; report: { uncaught: string[] } | null }[];
    };
    return { status: result.status, stderr: result.stderr, record };
  };

  const native = run(false);
  assert.equal(native.status, 0, `zstd proof failed with native support: ${native.stderr}`);
  assert(native.record.tested.length > 0, `zstd proof tested no tar copy under ${runtime}`);

  const removed = run(true);
  assert.equal(
    removed.status,
    1,
    `zstd proof did not fail without native support: ${removed.stderr}`,
  );
  assert.equal(removed.record.passed, false);
  assert.equal(removed.record.tested.length, native.record.tested.length);
  for (const copy of removed.record.tested) {
    assert.equal(copy.passed, false);
    assert.match(
      copy.report?.uncaught.join("\n") ?? "",
      /Compression method not supported: ZstdDecompress/u,
    );
  }
}
