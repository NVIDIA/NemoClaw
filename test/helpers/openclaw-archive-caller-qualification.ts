// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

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
