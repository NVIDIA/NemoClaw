// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import {
  extractHermesGpuDiagnosticsDirectory,
  resolveHermesGpuStartupScenario,
} from "../live/hermes-gpu-startup-fallback.ts";

describe("Hermes GPU matrix identity", () => {
  it.each([
    [undefined, false, { route: "native-success", scenario: "native" }],
    ["native", false, { route: "native-success", scenario: "native" }],
    ["fallback", false, { route: "compatibility-fallback", scenario: "fallback" }],
    ["compatibility-only", false, { route: "compatibility-only", scenario: "compatibility-only" }],
  ] as const)(
    "retains scenario %s for native success or retired-control rejection",
    (scenario, forced, expected) => {
      expect(resolveHermesGpuStartupScenario(scenario, forced)).toEqual(expected);
    },
  );
  it("rejects unknown matrix scenarios", () => {
    expect(() => resolveHermesGpuStartupScenario("other", false)).toThrow("must be native");
  });
  it("rejects conflicting fallback scenario inputs", () => {
    expect(() => resolveHermesGpuStartupScenario("fallback", true)).toThrow(
      "not compatibility-only mode",
    );
  });
  it("extracts the latest diagnostics path", () => {
    expect(
      extractHermesGpuDiagnosticsDirectory(
        "Native GPU diagnostics saved: /tmp/first\nDiagnostics saved: /tmp/last",
      ),
    ).toBe("/tmp/last");
  });
});
