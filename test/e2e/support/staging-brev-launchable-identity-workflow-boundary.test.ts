// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import { validateE2eWorkflow } from "../../../tools/e2e/workflow-boundary.mts";
import { buildE2eWorkflowPlan, selectedWorkflowJobs } from "../../../tools/e2e/workflow-plan.mts";
import {
  readWorkflow,
  type Workflow,
  type WorkflowStep,
} from "../../helpers/e2e-workflow-contract";

const JOB = "staging-brev-launchable-identity";

function workflow(): Workflow {
  return structuredClone(readWorkflow()) as Workflow;
}

function step(value: Workflow, name: string, jobName = JOB): WorkflowStep {
  const found = value.jobs[jobName]!.steps!.find((entry) => entry.name === name);
  expect(found).toBeDefined();
  return found!;
}

function stagingConditions(
  inputs: {
    jobs?: string;
    targets?: string;
    include_staging_brev_launchable?: boolean;
    checkout_sha?: string;
  },
  selectedJobs: string[],
  overrides: { repository?: string; ref?: string; event_name?: string; result?: string } = {},
) {
  const value = workflow();
  const { result = "success", ...github } = overrides;
  const expressions = {
    run: value.jobs["staging-brev-launchable"]!.if,
    authorize: step(value, "Authorize Launchable E2E maintainer dispatch", "generate-matrix").if,
  };
  return JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { readFileSync } from 'node:fs';
         import { runInNewContext } from 'node:vm';
         const { expressions, context } = JSON.parse(readFileSync(0, 'utf8'));
         context.fromJSON = JSON.parse;
         context.contains = (value, part) => value.includes(part);
         context.format = (pattern, ...args) => pattern.replace(/\\{(\\d+)\\}/g, (_, n) => String(args[Number(n)]));
         const evaluate = expression => runInNewContext(
           expression.slice(3, -2).replaceAll('needs.generate-matrix', "needs['generate-matrix']"),
           context, { timeout: 1000 });
         process.stdout.write(JSON.stringify(Object.fromEntries(
           Object.entries(expressions).map(([name, expression]) => [name,
             name === 'run' && context.needs['generate-matrix'].result !== 'success'
               ? false : evaluate(expression)]))));`,
      ],
      {
        input: JSON.stringify({
          expressions,
          context: {
            inputs: {
              jobs: "",
              targets: "",
              include_staging_brev_launchable: false,
              checkout_sha: "",
              ...inputs,
            },
            github: {
              repository: "NVIDIA/NemoClaw",
              ref: "refs/heads/v0",
              event_name: "workflow_dispatch",
              ...github,
            },
            needs: {
              "generate-matrix": {
                result,
                outputs: { selected_workflow_jobs: JSON.stringify(selectedJobs) },
              },
            },
          },
        }),
        env: {},
        encoding: "utf8",
        timeout: 5000,
      },
    ),
  ) as { run: boolean; authorize: boolean };
}

const workflowMutations: Array<[string, (value: Workflow) => void, string]> = [
  [
    "an untrusted selector",
    (value) => {
      value.jobs[JOB]!.if = "${{ true }}";
    },
    `${JOB} must run only when trusted main explicitly selects it`,
  ],
  [
    "a self-hosted runner label",
    (value) => {
      value.jobs[JOB]!["runs-on"] = "self-hosted";
    },
    `${JOB} must run on GitHub-hosted ubuntu-latest so GitHub decommissions the VM after the job`,
  ],
  [
    "a PR candidate SHA",
    (value) => {
      value.jobs[JOB]!.env!.CANDIDATE_SHA = "${{ inputs.checkout_sha || github.sha }}";
    },
    `${JOB} must bind CANDIDATE_SHA to its reviewed value`,
  ],
  [
    "a job-level GCP credential",
    (value) => {
      value.jobs[JOB]!.env!.GOOGLE_APPLICATION_CREDENTIALS =
        "${{ secrets.GOOGLE_APPLICATION_CREDENTIALS }}";
    },
    `${JOB} job environment must match its reviewed identity-only contract`,
  ],
  [
    "checkout credentials",
    (value) => {
      step(value, "Checkout trusted Launchable identity lane").env = {
        BREV_API_KEY: "${{ secrets.BREV_API_KEY }}",
        GH_TOKEN: "${{ secrets.NEMOCLAW_IMAGE_DISPATCH_TOKEN }}",
      };
    },
    `${JOB} checkout step must not receive environment values`,
  ],
  [
    "an inference credential",
    (value) => {
      step(value, "Build, boot, and verify identity").env!.NVIDIA_INFERENCE_API_KEY =
        "${{ secrets.NVIDIA_INFERENCE_API_KEY }}";
    },
    `${JOB} execution step must not receive NVIDIA_INFERENCE_API_KEY`,
  ],
  [
    "full E2E mode",
    (value) => {
      delete step(value, "Build, boot, and verify identity").env!
        .NEMOCLAW_BREV_LAUNCHABLE_IDENTITY_ONLY;
    },
    `${JOB} must set NEMOCLAW_BREV_DEFER_CLEANUP, NEMOCLAW_BREV_LAUNCHABLE_IDENTITY_ONLY, and WORK_DIR to their reviewed values`,
  ],
  [
    "inline workspace cleanup",
    (value) => {
      delete step(value, "Build, boot, and verify identity").env!.NEMOCLAW_BREV_DEFER_CLEANUP;
    },
    `${JOB} must set NEMOCLAW_BREV_DEFER_CLEANUP, NEMOCLAW_BREV_LAUNCHABLE_IDENTITY_ONLY, and WORK_DIR to their reviewed values`,
  ],
  [
    "unreserved workspace cleanup",
    (value) => {
      const cleanup = step(value, "Verify identity workspace cleanup") as WorkflowStep & {
        "timeout-minutes"?: number;
      };
      cleanup["timeout-minutes"] = 1;
    },
    `${JOB} must reserve and verify exact-name workspace cleanup`,
  ],
  [
    "persistent Brev credentials",
    (value) => {
      step(value, "Remove Brev API credentials").if = "success()";
    },
    `${JOB} must always remove and verify removal of its Brev API credential file`,
  ],
  [
    "a Brev credential directory without explicit mode 0700",
    (value) => {
      const prepare = step(value, "Prepare the trusted identity lane");
      prepare.run = String(prepare.run).replace(
        'install -d -m 0700 "$HOME/.brev"',
        'install -d "$HOME/.brev"',
      );
    },
    `${JOB} preparation must retain install -d -m 0700 "$HOME/.brev"`,
  ],
  [
    "missing cleanup evidence",
    (value) => {
      const upload = step(value, "Upload Launchable identity evidence");
      upload.with!.path = String(upload.with!.path).replace(
        "${{ steps.workspace.outputs.work_dir }}/cleanup.json\n",
        "",
      );
    },
    `${JOB} upload-e2e-artifacts must preserve its explicit name/path contract`,
  ],
  [
    "an injected secret-bearing step",
    (value) => {
      value.jobs[JOB]!.steps!.splice(4, 0, {
        name: "Injected step",
        env: { NVIDIA_INFERENCE_API_KEY: "${{ secrets.NVIDIA_INFERENCE_API_KEY }}" },
        run: "true",
      });
    },
    `${JOB} steps must not receive NVIDIA_INFERENCE_API_KEY or GCP_/GOOGLE_ environment identifiers`,
  ],
  [
    "a HOME override that separates Brev from OpenSSH",
    (value) => {
      step(value, "Build, boot, and verify identity").env!.HOME =
        "${{ runner.temp }}/isolated-home";
    },
    `${JOB} steps must use the runner account home so Brev and OpenSSH share SSH configuration`,
  ],
];

describe("staging Brev Launchable identity workflow boundary", () => {
  const fullRows = buildE2eWorkflowPlan().coverageMatrix;
  const fullSelectors = {
    jobs: fullRows
      .filter((row) => row.source !== "typed-registry")
      .map((row) => row.id)
      .join(","),
    targets: fullRows
      .filter((row) => row.source === "typed-registry")
      .map((row) => row.id)
      .join(","),
  };

  it.each([
    { name: "full explicit list", ...fullSelectors, include: true, expected: true },
    {
      name: "full explicit list without the inclusion flag",
      ...fullSelectors,
      include: false,
      expected: true,
    },
    {
      name: "single selection",
      jobs: "staging-brev-launchable",
      targets: "",
      include: false,
      expected: true,
    },
    { name: "implicit opt-in", jobs: "", targets: "", include: true, expected: true },
    { name: "implicit opt-out", jobs: "", targets: "", include: false, expected: false },
    {
      name: "unrelated selection with the inclusion flag",
      jobs: "hermes-e2e",
      targets: "",
      include: true,
      expected: false,
    },
    { name: "identity-only selection", jobs: JOB, targets: "", include: false, expected: false },
  ])(
    "runs staging only when the planner selects it for $name",
    ({ jobs, targets, include, expected }) => {
      const plan = buildE2eWorkflowPlan(
        { jobs, targets },
        { includeStagingBrevLaunchable: include },
      );
      const selected = selectedWorkflowJobs(plan);
      expect(selected.includes("staging-brev-launchable")).toBe(expected);
      expect(
        stagingConditions({ jobs, targets, include_staging_brev_launchable: include }, selected)
          .run,
      ).toBe(expected);
    },
  );

  it.each([
    { name: "full explicit list", ...fullSelectors, include_staging_brev_launchable: true },
    {
      name: "full explicit list without the inclusion flag",
      ...fullSelectors,
      include_staging_brev_launchable: false,
    },
    { name: "single selection", jobs: "staging-brev-launchable" },
    { name: "implicit opt-in", include_staging_brev_launchable: true },
    { name: "identity-only selection", jobs: JOB },
  ])(
    "requires maintainer authorization before planning $name without a PR candidate",
    ({ name: _name, ...inputs }) => {
      expect(stagingConditions(inputs, ["staging-brev-launchable"]).authorize).toBe(true);
      expect(
        stagingConditions({ ...inputs, checkout_sha: "a".repeat(40) }, ["staging-brev-launchable"])
          .authorize,
      ).toBe(false);
    },
  );

  it.each([
    { repository: "contributor/NemoClaw" },
    { ref: "refs/heads/feature" },
    { ref: "refs/pull/42/merge" },
    { event_name: "push" },
    { event_name: "pull_request" },
    { result: "failure" },
    { result: "cancelled" },
    { result: "skipped" },
  ])("does not run selected staging outside a successful trusted dispatch: %j", (context) => {
    expect(
      stagingConditions({ jobs: "staging-brev-launchable" }, ["staging-brev-launchable"], context)
        .run,
    ).toBe(false);
  });

  it.each(["refs/heads/main", "refs/heads/v0"])(
    "runs the selected PR candidate from trusted ref %s",
    (ref) => {
      expect(
        stagingConditions(
          { jobs: "staging-brev-launchable", checkout_sha: "a".repeat(40) },
          ["staging-brev-launchable"],
          { ref },
        ).run,
      ).toBe(true);
    },
  );

  it("does not run staging when successful planning omits it", () => {
    expect(stagingConditions({ jobs: "staging-brev-launchable" }, []).run).toBe(false);
  });

  it.each(["staging-brev-launchable", JOB])(
    "rejects %s scheduling that replaces waiting jobs or cancels an active job",
    (jobName) => {
      const value = workflow();
      const validationError =
        jobName === JOB
          ? `${JOB} must share the Launchable concurrency group with queue: max and no cancellation`
          : "staging-brev-launchable concurrency must queue pending jobs in its Launchable group without cancelling the running job";
      expect(validateE2eWorkflow(value)).not.toContain(validationError);

      delete value.jobs[jobName]!.concurrency!.queue;
      expect(validateE2eWorkflow(value)).toContain(validationError);

      value.jobs[jobName]!.concurrency!.queue = "max";
      value.jobs[jobName]!.concurrency!["cancel-in-progress"] = true;
      expect(validateE2eWorkflow(value)).toContain(validationError);
    },
  );

  it("rejects outer concurrency that lets focused Launchable dispatches replace each other", () => {
    const value = readWorkflow();
    const validationError =
      "workflow concurrency must isolate baseline comparisons, Launchable dispatches, and native Hermes GPU diagnostics";
    expect(validateE2eWorkflow(value)).not.toContain(validationError);
    (value.concurrency as Record<string, unknown>).group =
      "e2e-${{ github.ref }}-${{ inputs.jobs }}";
    expect(validateE2eWorkflow(value)).toContain(validationError);
  });

  it("keeps the explicit trusted-main identity job valid (#9925)", () => {
    expect(validateE2eWorkflow(workflow())).toEqual([]);
  });

  it.each(workflowMutations)("rejects %s (#9925)", (_case, mutate, expected) => {
    const value = workflow();
    mutate(value);

    expect(validateE2eWorkflow(value)).toContain(expected);
  });

  it("rejects the Inference Hub secret for public NVIDIA Launchable onboarding", () => {
    const value = workflow();
    const run = step(value, "Build, deploy, verify, test, and clean up", "staging-brev-launchable");
    run.env!.NVIDIA_INFERENCE_API_KEY = String(run.env!.NVIDIA_INFERENCE_API_KEY).replace(
      "secrets.NVIDIA_API_KEY",
      "secrets.NVIDIA_INFERENCE_API_KEY",
    );

    expect(validateE2eWorkflow(value)).toContain(
      "staging-brev-launchable NVIDIA_INFERENCE_API_KEY must use the trusted-run secret guard",
    );
  });

  it("rejects identity-only mode for staging-brev-launchable (#9925)", () => {
    const value = workflow();
    const strictStep = step(
      value,
      "Build, deploy, verify, test, and clean up",
      "staging-brev-launchable",
    );
    strictStep.env = {
      ...strictStep.env,
      NEMOCLAW_BREV_LAUNCHABLE_IDENTITY_ONLY: "1",
    };

    expect(validateE2eWorkflow(value)).toContain(
      "staging-brev-launchable must retain the full E2E contract",
    );
  });
});
