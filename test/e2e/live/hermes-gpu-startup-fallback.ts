// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

export type HermesGpuStartupScenario = "compatibility-only" | "fallback" | "native";
export type HermesGpuStartupRoute =
  | "compatibility-fallback"
  | "compatibility-only"
  | "native-success";

export function resolveHermesGpuStartupScenario(
  rawScenario: string | undefined,
  forceCompatibility: boolean,
): { route: HermesGpuStartupRoute; scenario: HermesGpuStartupScenario } {
  const scenario = rawScenario ?? "native";
  if (scenario !== "native" && scenario !== "fallback" && scenario !== "compatibility-only") {
    throw new Error(
      `E2E_HERMES_GPU_STARTUP_SCENARIO must be native, fallback, or compatibility-only, got '${scenario}'`,
    );
  }
  if (scenario === "fallback" && forceCompatibility) {
    throw new Error(
      "fallback scenario requires automatic GPU routing, not compatibility-only mode",
    );
  }
  return {
    scenario,
    route:
      forceCompatibility || scenario === "compatibility-only"
        ? "compatibility-only"
        : scenario === "fallback"
          ? "compatibility-fallback"
          : "native-success",
  };
}

export function extractHermesGpuDiagnosticsDirectory(output: string): string {
  return (
    [
      ...output.matchAll(
        /(?:^|\n)\s*(?:(?:Pre-rollback|Docker GPU|Native GPU) diagnostics|Diagnostics) saved:\s*(\S+)/gu,
      ),
    ].at(-1)?.[1] ?? ""
  );
}
