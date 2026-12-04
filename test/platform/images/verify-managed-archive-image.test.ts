// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { assertTarZstdProofCoverage } from "../../../scripts/checks/verify-managed-archive-image.mts";

const runtime = "/usr/local/lib/nemoclaw/openclaw-runtime";
const migration = "/usr/local/lib/nemoclaw/openclaw-migrations/2026.9.5";
const tested = (...paths: string[]) => paths.map((path) => ({ path, passed: true }));

describe("tar zstd proof coverage", () => {
  it("accepts a passing proof that tested a copy under every runtime root", () => {
    const record = {
      passed: true,
      tested: tested(`${runtime}/node_modules/tar`, `${migration}/node_modules/tar`),
    };
    expect(() => assertTarZstdProofCoverage(record, [runtime, migration], true)).not.toThrow();
  });

  it("rejects a passing proof that found no in-range copy under a runtime root", () => {
    const record = { passed: true, tested: tested(`${runtime}/node_modules/tar`) };
    expect(() => assertTarZstdProofCoverage(record, [runtime, migration], true)).toThrow(
      `tested no in-range copy under ${migration}`,
    );
  });

  it("rejects a passing proof with no tested copies while the exception is active", () => {
    expect(() => assertTarZstdProofCoverage({ passed: true, tested: [] }, [runtime], true)).toThrow(
      `tested no in-range copy under ${runtime}`,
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
