// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  validateDgxStationDispatchBoundary,
  validateDgxSparkDispatchBoundary,
} from "../../../tools/e2e/dgx-station-workflow-boundary.mts";
import { validateE2eWorkflow } from "../../../tools/e2e/workflow-boundary.mts";
import { buildE2eWorkflowPlan, selectedWorkflowJobs } from "../../../tools/e2e/workflow-plan.mts";
import { readWorkflow } from "../../helpers/e2e-workflow-contract.ts";

describe("Station workflow authorization and ownership", () => {
  it("accepts the checked-in explicit Station controller", () => {
    expect(validateDgxStationDispatchBoundary(readWorkflow())).toEqual([]);
  });

  it.each(["E2E_OBSERVABLE_OUTCOME", "E2E_ENVIRONMENT_OR_INFERENCE_ENDPOINT"])(
    "rejects a Station %s label that misidentifies the model",
    (field) => {
      const workflow = readWorkflow();
      const job = (workflow.jobs as Record<string, { env: Record<string, string> }>)[
        "dgx-station-express"
      ];
      job.env[field] = "Dedicated DGX Station GB300 with cached Nemotron 3 Ultra 550B";
      expect(validateDgxStationDispatchBoundary(workflow)).toContain(
        "Station evidence metadata must describe the Super VL default and cached model",
      );
    },
  );

  it.each([
    ["jobs", " && inputs.jobs == ''"],
    ["targets", " && inputs.targets == ''"],
  ])("rejects a Station guard that permits another selection in %s", (_selector, guard) => {
    const workflow = readWorkflow();
    const job = (workflow.jobs as Record<string, { if: string }>)["dgx-station-express"];
    job.if = job.if.replace(guard, "");
    expect(validateDgxStationDispatchBoundary(workflow)).toContain(
      "Station dispatch requires an explicit same-repository selection through the trusted main workflow after image publication",
    );
  });

  it.each([
    ["if", "${{ github.event_name == 'pull_request' }}", "trusted main workflow"],
    ["needs", ["generate-matrix"], "managed-image publication"],
    ["runs-on", "self-hosted", "GitHub-hosted"],
    ["timeout-minutes", 360, "bounded deadline"],
    ["permissions", { contents: "write", "id-token": "write" }, "only source read"],
    [
      "concurrency",
      { group: "jetson-nvmap-gpu-dispatch", "cancel-in-progress": true },
      "own queue",
    ],
    [
      "env",
      { E2E_JOB: "1", E2E_TARGET_ID: "dgx-station-express", E2E_DEFAULT_ENABLED: "1" },
      "explicit-only",
    ],
  ])("rejects an unsafe %s policy", (field, value, expected) => {
    const workflow = readWorkflow();
    const job = (workflow.jobs as Record<string, Record<string, unknown>>)["dgx-station-express"];
    job[field as string] = value;
    expect(validateDgxStationDispatchBoundary(workflow).join("\n")).toContain(expected);
  });

  it.each([
    [
      0,
      "with",
      {
        repository: "NVIDIA/NemoClaw",
        ref: "${{ inputs.checkout_sha }}",
        "persist-credentials": true,
      },
      "trusted workflow revision",
    ],
    [0, "uses", `unreviewed/checkout@${"a".repeat(40)}`, "reviewed checkout action"],
    [0, "uses", `actions/checkout@${"b".repeat(40)}`, "reviewed checkout action"],
    [0, "if", "false", "reviewed checkout action"],
    [1, "uses", "actions/setup-node@main", "reviewed Node setup"],
    [1, "with", { "node-version": ">=22.19.0 <23" }, "reviewed Node setup"],
    [1, "if", "false", "reviewed Node setup"],
    [2, "uses", "NVIDIA/NemoClaw/.github/actions/setup-reviewed-npm@main", "npm immutably"],
    [2, "if", "false", "npm immutably"],
    [3, "env", { DGX_STATION_DISPATCH_URL: "${{ vars.JETSON_DISPATCH_URL }}" }, "own URL variable"],
    [3, "run", "bash install.sh", "fixed controller client"],
    [4, "if", "success()", "failure and cancellation"],
    [4, "with", { name: "e2e-jetson-nvmap-gpu" }, "own namespace"],
  ])("rejects an unsafe controller step %s %s", (index, field, value, expected) => {
    const workflow = readWorkflow();
    const job = (workflow.jobs as Record<string, { steps: Record<string, unknown>[] }>)[
      "dgx-station-express"
    ];
    job.steps[index as number][field as string] = value;
    expect(validateDgxStationDispatchBoundary(workflow).join("\n")).toContain(expected);
    expect(validateE2eWorkflow(workflow).join("\n")).toContain(expected);
  });

  it("rejects a Station controller without reviewed npm setup", () => {
    const workflow = readWorkflow();
    const job = (workflow.jobs as Record<string, { steps: Record<string, unknown>[] }>)[
      "dgx-station-express"
    ];
    job.steps.splice(2, 1);
    expect(validateDgxStationDispatchBoundary(workflow).join("\n")).toContain("npm immutably");
  });

  it.each([
    [1, 2],
    [2, 3],
  ])("rejects Station bootstrap steps reordered at %i and %i", (first, second) => {
    const workflow = readWorkflow();
    const job = (workflow.jobs as Record<string, { steps: Record<string, unknown>[] }>)[
      "dgx-station-express"
    ];
    [job.steps[first], job.steps[second]] = [job.steps[second], job.steps[first]];
    expect(validateDgxStationDispatchBoundary(workflow).join("\n")).toContain("in order");
  });
});

it.each(["jobs", "targets"] as const)(
  "selects only the external Station controller through %s",
  (selector) => {
    const plan = buildE2eWorkflowPlan({ [selector]: "dgx-station-express" });
    expect(plan.selectedJobs).toEqual(["dgx-station-express"]);
    expect(plan.matrix).toEqual([]);
    expect(plan.testMatrix).toEqual([]);
    expect(plan.runtimeProvidersByJob).toEqual({ "dgx-station-express": ["none"] });
    expect(plan.coverageMatrix).toEqual([
      expect.objectContaining({
        id: "dgx-station-express",
        agentRuntime: "openclaw",
        observableOutcome:
          "Station Express installs managed Super VL vLLM and NemoClaw, serves sandbox inference, and removes job runtime",
        environmentOrInferenceEndpoint:
          "Dedicated DGX Station GB300 with cached Nemotron 3.5 Super VL 120B",
      }),
    ]);
    expect(plan.explicitOnlyJobs).toEqual([
      "llama-cpp-dgx-spark-qualification",
      "staging-brev-launchable-identity",
      "external-gateway-health",
      "mcp-bridge-dev",
      "portable-hermes-finalization",
      "dgx-station-express",
      "spark-vllm-extra-arguments",
    ]);
    expect(buildE2eWorkflowPlan().selectedJobs).not.toContain("dgx-station-express");
  },
);

it.each([
  { jobs: "dgx-station-express,hermes-e2e" },
  { jobs: "hermes-e2e,dgx-station-express" },
  { targets: "dgx-station-express,ubuntu-repo-cloud-openclaw" },
  { targets: "ubuntu-repo-cloud-openclaw,dgx-station-express" },
  { jobs: "dgx-station-express", targets: "ubuntu-repo-cloud-openclaw" },
  { jobs: "hermes-e2e", targets: "dgx-station-express" },
  { jobs: "dgx-station-express", targets: "dgx-station-express" },
  { jobs: "dgx-station-express,dgx-station-express" },
  { targets: "dgx-station-express,dgx-station-express" },
])("rejects Station selectors that its controller cannot execute: %j", (selectors) => {
  expect(() => buildE2eWorkflowPlan(selectors)).toThrow(
    "dgx-station-express must be selected by itself",
  );
});

it.each(["jobs", "targets"] as const)(
  "selects the Spark extra-arguments controller through %s without substituting Station",
  (selector) => {
    const plan = buildE2eWorkflowPlan({ [selector]: "spark-vllm-extra-arguments" });
    expect(plan.selectedJobs).toEqual(["spark-vllm-extra-arguments"]);
    expect(plan.matrix).toEqual([]);
    expect(plan.testMatrix).toEqual([]);
    expect(plan.runtimeProvidersByJob).toEqual({ "spark-vllm-extra-arguments": ["none"] });
    expect(plan.coverageMatrix).toEqual([
      expect.objectContaining({
        id: "spark-vllm-extra-arguments",
        agentRuntime: "openclaw",
        environmentOrInferenceEndpoint:
          "Dedicated DGX Spark GB10 reporting 60 GB to below 64 GB unified memory",
      }),
    ]);
    expect(buildE2eWorkflowPlan().selectedJobs).not.toContain("spark-vllm-extra-arguments");
  },
);

describe("Spark workflow authorization and evidence", () => {
  it("admits a Spark-only plan at the trusted PR reporting job", () => {
    const target = "spark-vllm-extra-arguments";
    const plan = buildE2eWorkflowPlan({ jobs: target });
    const { jobs } = readWorkflow() as { jobs: Record<string, { if: string }> };
    const condition = jobs["report-to-pr"].if
      .slice(3, -2)
      .replaceAll("needs.generate-matrix", "needs.matrix");
    const result = execFileSync(
      process.execPath,
      [
        "--permission",
        "--input-type=module",
        "-e",
        `import { readFileSync } from "node:fs";
       import { runInNewContext } from "node:vm";
       const { condition, selected } = JSON.parse(readFileSync(0, "utf8"));
       const repo = "NVIDIA/NemoClaw";
       const context = { github: { repository: repo, ref: "refs/heads/main", event_name: "workflow_dispatch" },
         inputs: { checkout_sha: "a".repeat(40), base_sha: "b".repeat(40), checkout_repository: repo },
         needs: { matrix: { result: "success", outputs: { selected_workflow_jobs: JSON.stringify(selected) } } },
         always: () => true, fromJSON: JSON.parse, contains: (items, id) => items.includes(id) };
       process.stdout.write(String(runInNewContext(condition, context, { timeout: 1000 })));`,
      ],
      {
        env: {},
        encoding: "utf8",
        timeout: 5000,
        input: JSON.stringify({ condition, selected: selectedWorkflowJobs(plan) }),
      },
    );
    expect(result).toBe("true");
  });

  it.each([76, 78])(
    "rejects a %i-minute Spark dispatch step that starves cancellation or upload",
    (minutes) => {
      const workflow = readWorkflow();
      const { jobs } = workflow as { jobs: Record<string, { steps: Record<string, unknown>[] }> };
      jobs["spark-vllm-extra-arguments"].steps[3]["timeout-minutes"] = minutes;
      expect(validateDgxSparkDispatchBoundary(workflow)).toContain(
        "Spark dispatch must reserve time for recovery and upload",
      );
    },
  );

  it("rejects Spark dispatch without an explicit same-repository candidate", () => {
    const workflow = readWorkflow();
    const job = (workflow.jobs as Record<string, { if: string }>)["spark-vllm-extra-arguments"];
    const station = (workflow.jobs as Record<string, { if: string }>)["dgx-station-express"];
    job.if = station.if.replaceAll("dgx-station-express", "spark-vllm-extra-arguments");
    expect(validateDgxSparkDispatchBoundary(workflow)).not.toEqual([]);
  });

  it("accepts the explicit Spark controller and its candidate-bound artifact handoff", () => {
    expect(validateDgxSparkDispatchBoundary(readWorkflow())).toEqual([]);
    expect(validateE2eWorkflow(readWorkflow())).toEqual([]);
  });

  it.each([
    ["if", "${{ github.event_name == 'pull_request' }}", "trusted main workflow"],
    ["needs", ["generate-matrix"], "managed-image publication"],
    ["permissions", { contents: "write", "id-token": "write" }, "only source read"],
    [
      "concurrency",
      { group: "dgx-station-express-dispatch", "cancel-in-progress": true },
      "own queue",
    ],
  ])("rejects unsafe Spark %s policy", (field, value, expected) => {
    const workflow = readWorkflow();
    const job = (workflow.jobs as Record<string, Record<string, unknown>>)[
      "spark-vllm-extra-arguments"
    ];
    job[field as string] = value;
    expect(validateDgxSparkDispatchBoundary(workflow).join("\n")).toContain(expected);
  });

  it.each([
    [
      0,
      "with",
      {
        repository: "NVIDIA/NemoClaw",
        ref: "${{ inputs.checkout_sha }}",
        "persist-credentials": false,
      },
      "trusted workflow revision",
    ],
    [
      3,
      "env",
      { DGX_SPARK_DISPATCH_CANDIDATE_SHA: "${{ github.workflow_sha }}" },
      "separate candidate/image revisions",
    ],
    [
      3,
      "run",
      "node --no-warnings tools/e2e/dgx-station-dispatch-client.mts",
      "fixed controller client",
    ],
    [4, "if", "success()", "failure and cancellation"],
    [4, "with", { name: "e2e-dgx-station-express" }, "own namespace"],
  ])(
    "rejects a broken Spark candidate or artifact handoff at step %s %s",
    (index, field, value, expected) => {
      const workflow = readWorkflow();
      const job = (workflow.jobs as Record<string, { steps: Record<string, unknown>[] }>)[
        "spark-vllm-extra-arguments"
      ];
      job.steps[index as number][field as string] = value;
      expect(validateDgxSparkDispatchBoundary(workflow).join("\n")).toContain(expected);
      expect(validateE2eWorkflow(workflow).join("\n")).toContain(expected);
    },
  );
});

it.each([
  { jobs: "spark-vllm-extra-arguments,dgx-station-express" },
  { targets: "spark-vllm-extra-arguments,ubuntu-repo-cloud-openclaw" },
  { jobs: "spark-vllm-extra-arguments", targets: "dgx-station-express" },
  { jobs: "spark-vllm-extra-arguments,spark-vllm-extra-arguments" },
  { targets: "spark-vllm-extra-arguments,spark-vllm-extra-arguments" },
])("rejects mixed or repeated Spark selections: %j", (selectors) => {
  expect(() => buildE2eWorkflowPlan(selectors)).toThrow("must be selected by itself");
});
