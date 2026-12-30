// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RUNTIME_CONFIG_GUARD } from "../../helpers/hermes-restart-config-seal-fixture";

describe.skipIf(process.platform === "win32")("Hermes verified snapshot integrity", () => {
  it.each([
    "success",
    "ordinary",
    "config-digest",
    "candidate",
    "env-digest",
    "mode-conflict",
    "invalid-env",
    "symlink",
    "hardlink",
    "schema",
    "source-drift",
    "partial",
    "concurrent",
  ])("enforces archive-bound trust and recovery for %s", (scenario) => {
    const result = spawnSync(
      "python3",
      [
        "-I",
        path.join(import.meta.dirname, "hermes-snapshot-integrity.fixture.py"),
        RUNTIME_CONFIG_GUARD,
        scenario,
      ],
      { encoding: "utf8", timeout: 15_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ case: scenario, passed: true });
  });
});
