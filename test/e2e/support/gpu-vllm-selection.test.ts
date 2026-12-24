// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { expect, it, vi } from "vitest";

import * as liveInvocation from "../../../tools/e2e/live-vitest-invocation.mts";
import { catalogueTarget, runCatalogueTarget } from "../../../tools/e2e/target-catalogue.mts";
import { buildE2eWorkflowPlan, selectedWorkflowJobs } from "../../../tools/e2e/workflow-plan.mts";

it.each(["jobs", "targets"] as const)(
  "selects only managed vLLM export through explicit %s",
  (selection) => {
    const plan = buildE2eWorkflowPlan({ [selection]: "gpu-vllm-export" });
    const full = catalogueTarget("gpu-e2e");
    const focused = catalogueTarget("gpu-vllm-export");
    expect(plan.catalogueMatrices.standard).toEqual([
      expect.objectContaining({
        id: "gpu-vllm-export",
        target_id: "gpu-e2e",
        shard: "vllm",
        test_file: full.testFile,
        runner: full.runner,
        timeout_minutes: full.timeoutMinutes,
        runtime_provider: "docker",
      }),
    ]);
    expect(focused.environment).toEqual(full.environment);
    expect(focused.selector).toBe("^config-export-inference-local.+Managed.vLLM.");
    expect(full.selector).toBeUndefined();
    expect(selectedWorkflowJobs(plan)).toEqual(["catalogue-standard"]);
    expect(plan.matrix).toEqual([]);
    expect(plan.testMatrix).toEqual([]);
    expect(plan.hermesSelected).toBe(false);
  },
);

it.each([
  "test/e2e/live/gpu-e2e.test.ts",
  "tools/e2e/target-catalogue.mts",
  ".github/workflows/e2e.yaml",
])("keeps changed-file selection complete for %s", (changedFile) => {
  const plan = buildE2eWorkflowPlan({}, { changedFiles: [changedFile] });
  const selected = Object.values(plan.catalogueMatrices).flatMap((rows) =>
    rows.map((row) => row.id),
  );
  expect(selected).toContain("gpu-e2e");
  expect(selected).not.toContain("gpu-vllm-export");
});

it("keeps the focused selection out of the default and full GPU plans", () => {
  const defaultPlan = buildE2eWorkflowPlan();
  const selected = Object.values(defaultPlan.catalogueMatrices).flatMap((rows) =>
    rows.map((row) => row.id),
  );
  expect(selected).not.toContain("gpu-vllm-export");
  const fullPlan = buildE2eWorkflowPlan({ targets: "gpu-e2e" });
  expect(
    Object.values(fullPlan.catalogueMatrices)
      .flat()
      .map((row) => row.id),
  ).toEqual(["gpu-e2e"]);
});

it("rejects Podman for the Docker-only vLLM selection", () => {
  expect(() =>
    buildE2eWorkflowPlan({ targets: "gpu-vllm-export" }, { gatewayRuntimes: ["podman"] }),
  ).toThrow("does not support requested gateway runtimes podman");
});

it("passes the fixed vLLM selector to the live runner and returns its failure status", async () => {
  const target = catalogueTarget("gpu-vllm-export");
  const invoke = vi.spyOn(liveInvocation, "runLiveVitestCommand").mockReturnValue(7);
  const originalEnvironment = process.env;
  process.env = { ...originalEnvironment };
  try {
    expect(await runCatalogueTarget(target.id, target.testFile)).toBe(7);
    expect(invoke).toHaveBeenCalledExactlyOnceWith([
      "run",
      "--test-path",
      "test/e2e/live/gpu-e2e.test.ts",
      "--selector",
      "^config-export-inference-local.+Managed.vLLM.",
    ]);
    expect(process.env.NEMOCLAW_E2E_REQUIRE_EXECUTED_TEST).toBe("1");
  } finally {
    invoke.mockRestore();
    process.env = originalEnvironment;
  }
});
