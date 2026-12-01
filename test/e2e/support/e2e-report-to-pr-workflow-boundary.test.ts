// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, it, vi } from "vitest";
import YAML from "yaml";
import {
  type CredentialFreeTestMatrixRow,
  discoverCredentialFreeTests,
} from "../../../tools/e2e/credential-free-tests.mts";
import {
  loadReportJobs,
  type ReportApiJob,
  type ReportContext,
  type ReportEnv,
  type ReportGithub,
  type ReportNeeds,
  renderE2eReport,
  resolveReportPr,
} from "../../../tools/e2e/report-e2e-results.mts";
import { validateE2eWorkflowBoundary } from "../../../tools/e2e/workflow-boundary.mts";
import { testTimeout } from "../../helpers/timeouts";
import { requireFixture } from "./require-fixture";

function readWorkflow(): Record<string, unknown> {
  return YAML.parse(
    fs.readFileSync(path.join(process.cwd(), ".github/workflows/e2e.yaml"), "utf-8"),
  ) as Record<string, unknown>;
}

function generateMatrixScript(): string {
  const workflow = readWorkflow() as {
    jobs: Record<string, { steps: Array<{ id?: string; run?: string }> }>;
  };
  const step = workflow.jobs["generate-matrix"].steps.find(
    (candidate) => candidate.id === "matrix",
  );
  expect(step?.run).toEqual(expect.any(String));
  return String(step!.run);
}

const DEFAULT_TEST_MATRIX: CredentialFreeTestMatrixRow[] = [
  {
    id: "alpha",
    execution_id: "alpha-docker",
    runtime_provider: "docker",
    coverage_variant: "docker",
    file: "test/e2e/live/alpha.test.ts",
    project: "e2e-live",
  },
  {
    id: "beta",
    execution_id: "beta-docker",
    runtime_provider: "docker",
    coverage_variant: "docker",
    file: "test/e2e/live/beta.test.ts",
    project: "e2e-live",
  },
];

const REPORT_CONTEXT: ReportContext = {
  ref: "refs/heads/main",
  repo: { owner: "NVIDIA", repo: "NemoClaw" },
  runId: 123,
  serverUrl: "https://github.com",
};

const RUN_URL = "https://github.com/NVIDIA/NemoClaw/actions/runs/123";

function reportGithub(fields: {
  createComment?: ReturnType<typeof vi.fn>;
  get?: ReturnType<typeof vi.fn>;
  list?: ReturnType<typeof vi.fn>;
  paginate?: ReturnType<typeof vi.fn>;
}): ReportGithub {
  return {
    paginate: fields.paginate ?? vi.fn(async () => []),
    rest: {
      actions: { listJobsForWorkflowRun: Symbol("listJobsForWorkflowRun") },
      issues: { createComment: fields.createComment ?? vi.fn(async () => undefined) },
      pulls: {
        get: fields.get ?? vi.fn(async () => ({ data: { state: "open" } })),
        list: fields.list ?? vi.fn(async () => ({ data: [] })),
      },
    },
  } as unknown as ReportGithub;
}

async function executeReport(options: {
  apiJobs?: ReportApiJob[];
  testMatrix?: CredentialFreeTestMatrixRow[];
  jobs?: string;
  targets?: string;
  needs?: ReportNeeds;
  paginateError?: Error;
}): Promise<{
  body: string;
  setFailed: ReturnType<typeof vi.fn>;
  warning: ReturnType<typeof vi.fn>;
}> {
  const {
    apiJobs = [],
    testMatrix = DEFAULT_TEST_MATRIX,
    jobs = testMatrix.map(({ id }) => id).join(","),
    targets = "",
    needs = {
      "generate-matrix": { result: "success" },
      "shared-e2e": { result: "failure" },
      live: { result: "skipped" },
    },
    paginateError,
  } = options;
  const createComment = vi.fn(async (_input: { body: string }) => undefined);
  const setFailed = vi.fn();
  const warning = vi.fn();
  const paginate = paginateError
    ? vi.fn(() => Promise.reject(paginateError))
    : vi.fn(async () => apiJobs);
  const github = reportGithub({ createComment, paginate });
  const core = { info: vi.fn(), setFailed, warning };
  const env = {
    EXPLICIT_ONLY_JOBS: "",
    TEST_MATRIX: JSON.stringify(testMatrix),
    JOB_PR_NUMBER: "42",
    JOB_TARGETS: targets,
    JOBS: jobs,
  };

  const prNumber = await resolveReportPr({ github, context: REPORT_CONTEXT, core, env });
  expect(prNumber).toBe(42);
  const loaded = await loadReportJobs({ github, context: REPORT_CONTEXT, core });
  const report = renderE2eReport({
    needs,
    env,
    apiJobs: loaded.apiJobs,
    apiJobsLoaded: loaded.loaded,
    context: REPORT_CONTEXT,
  });
  for (const message of report.warnings) warning(message);
  await github.rest.issues.createComment({
    owner: REPORT_CONTEXT.repo.owner,
    repo: REPORT_CONTEXT.repo.repo,
    issue_number: prNumber as number,
    body: report.body,
  });

  expect(createComment).toHaveBeenCalledOnce();
  return {
    body: createComment.mock.calls[0]?.[0]?.body as string,
    setFailed,
    warning,
  };
}

function parseSimpleOutput(output: string): Record<string, string> {
  return Object.fromEntries(
    output
      .trim()
      .split("\n")
      .map((line) => {
        const separator = line.indexOf("=");
        expect(separator).toBeGreaterThan(0);
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
}

it("rejects a non-numeric pr_number before contacting GitHub", async () => {
  const setFailed = vi.fn();
  const get = vi.fn();
  const prNumber = await resolveReportPr({
    github: reportGithub({ get }),
    context: REPORT_CONTEXT,
    core: { info: vi.fn(), setFailed, warning: vi.fn() },
    env: { JOB_PR_NUMBER: "12ab" },
  });

  expect(prNumber).toBeUndefined();
  expect(setFailed).toHaveBeenCalledWith(
    "Invalid pr_number input: 12ab. Use a positive pull request number.",
  );
  expect(get).not.toHaveBeenCalled();
});

it("rejects an unsafe pr_number integer", async () => {
  const setFailed = vi.fn();
  const prNumber = await resolveReportPr({
    github: reportGithub({}),
    context: REPORT_CONTEXT,
    core: { info: vi.fn(), setFailed, warning: vi.fn() },
    env: { JOB_PR_NUMBER: "99999999999999999999" },
  });

  expect(prNumber).toBeUndefined();
  expect(setFailed).toHaveBeenCalledWith(
    "Invalid pr_number input: 99999999999999999999. Use a safe positive integer.",
  );
});

it("verifies pr_number identifies an open pull request via pulls.get", async () => {
  const get = vi.fn(async () => ({ data: { state: "open" } }));
  const prNumber = await resolveReportPr({
    github: reportGithub({ get }),
    context: REPORT_CONTEXT,
    core: { info: vi.fn(), setFailed: vi.fn(), warning: vi.fn() },
    env: { JOB_PR_NUMBER: "42" },
  });

  expect(prNumber).toBe(42);
  expect(get).toHaveBeenCalledWith({ owner: "NVIDIA", repo: "NemoClaw", pull_number: 42 });
});

it("rejects a closed pr_number", async () => {
  const setFailed = vi.fn();
  const get = vi.fn(async () => ({ data: { state: "closed" } }));
  const prNumber = await resolveReportPr({
    github: reportGithub({ get }),
    context: REPORT_CONTEXT,
    core: { info: vi.fn(), setFailed, warning: vi.fn() },
    env: { JOB_PR_NUMBER: "42" },
  });

  expect(prNumber).toBeUndefined();
  expect(setFailed).toHaveBeenCalledWith("PR #42 is closed; E2E reports only comment on open PRs.");
});

it("treats a 404 pr_number as a missing pull request", async () => {
  const setFailed = vi.fn();
  const get = vi.fn(async () => {
    throw Object.assign(new Error("Not Found"), { status: 404 });
  });
  const prNumber = await resolveReportPr({
    github: reportGithub({ get }),
    context: REPORT_CONTEXT,
    core: { info: vi.fn(), setFailed, warning: vi.fn() },
    env: { JOB_PR_NUMBER: "42" },
  });

  expect(prNumber).toBeUndefined();
  expect(setFailed).toHaveBeenCalledWith(
    "pr_number 42 does not identify a pull request in NVIDIA/NemoClaw.",
  );
});

it("falls back to the workflow branch pull request when pr_number is empty", async () => {
  const list = vi.fn(async () => ({ data: [{ number: 7 }] }));
  const prNumber = await resolveReportPr({
    github: reportGithub({ list }),
    context: REPORT_CONTEXT,
    core: { info: vi.fn(), setFailed: vi.fn(), warning: vi.fn() },
    env: { JOB_PR_NUMBER: "" },
  });

  expect(prNumber).toBe(7);
  expect(list).toHaveBeenCalledWith({
    owner: "NVIDIA",
    repo: "NemoClaw",
    head: "NVIDIA:main",
    state: "open",
  });
});

it("fails closed when multiple open PRs match the workflow branch", async () => {
  const setFailed = vi.fn();
  const list = vi.fn(async () => ({ data: [{ number: 7 }, { number: 9 }] }));
  const prNumber = await resolveReportPr({
    github: reportGithub({ list }),
    context: REPORT_CONTEXT,
    core: { info: vi.fn(), setFailed, warning: vi.fn() },
    env: { JOB_PR_NUMBER: "" },
  });

  expect(prNumber).toBeUndefined();
  expect(setFailed).toHaveBeenCalledWith(
    "Multiple open PRs found for branch main; provide an explicit pr_number.",
  );
});

it("skips commenting when no open PR matches the workflow branch", async () => {
  const info = vi.fn();
  const prNumber = await resolveReportPr({
    github: reportGithub({ list: vi.fn(async () => ({ data: [] })) }),
    context: REPORT_CONTEXT,
    core: { info, setFailed: vi.fn(), warning: vi.fn() },
    env: { JOB_PR_NUMBER: "" },
  });

  expect(prNumber).toBeUndefined();
  expect(info).toHaveBeenCalledWith("No open PR found for branch main — skipping comment.");
});

it("renders comment content from job evidence without a live GitHub mutation", () => {
  const report = renderE2eReport({
    needs: {
      "generate-matrix": { result: "success" },
      "shared-e2e": { result: "success" },
    },
    env: {
      EXPLICIT_ONLY_JOBS: "",
      TEST_MATRIX: JSON.stringify(DEFAULT_TEST_MATRIX.slice(0, 1)),
      JOB_PR_NUMBER: "42",
      JOB_TARGETS: "",
      JOBS: "alpha",
    },
    apiJobs: [{ conclusion: "success", name: "Shared E2E (alpha)", status: "completed" }],
    apiJobsLoaded: true,
    context: REPORT_CONTEXT,
  });

  expect(report.fatal).toBeUndefined();
  expect(report.warnings).toEqual([]);
  expect(report.body).toContain("| alpha | ✅ success | — |");
  expect(report.body).toContain("All requested tests passed");
});

it.each([
  ["catalogue-standard", "no provider credential"],
  ["catalogue-nvidia-api", "NVIDIA API key"],
  ["catalogue-nvidia-inference", "NVIDIA inference API key"],
  ["catalogue-github-read", "GitHub read token"],
])("attributes %s matrix failures to the catalogue profile", (profile, boundary) => {
  const report = renderE2eReport({
    needs: { "generate-matrix": { result: "success" }, [profile]: { result: "failure" } },
    env: { TEST_MATRIX: "[]" },
    apiJobs: [
      {
        conclusion: "failure",
        id: 321,
        name: `Outcome-first target / ${boundary}`,
        status: "completed",
      },
    ],
    apiJobsLoaded: true,
    context: REPORT_CONTEXT,
  });

  expect(report.body).toContain(
    `[${profile}](${REPORT_CONTEXT.serverUrl}/${REPORT_CONTEXT.repo.owner}/${REPORT_CONTEXT.repo.repo}/actions/runs/123/job/321)`,
  );
});

it.each([
  {
    env: { JOB_TARGETS: "", JOBS: "hermes-dashboard" },
    label: "test ID",
    requestedLine: "**Requested test IDs:** `hermes-e2e`",
  },
  {
    env: { JOB_TARGETS: "hermes-dashboard", JOBS: "" },
    label: "target",
    requestedLine: "**Requested targets:** `hermes-e2e`",
  },
])(
  "reports the canonical Hermes result for a retired dashboard $label selector",
  ({ env, requestedLine }) => {
    const report = renderE2eReport({
      needs: {
        "generate-matrix": { result: "success" },
        "hermes-e2e": { result: "success" },
      },
      env: {
        EXPLICIT_ONLY_JOBS: "",
        TEST_MATRIX: "[]",
        JOB_PR_NUMBER: "42",
        ...env,
      },
      apiJobs: [{ conclusion: "success", name: "hermes-e2e", status: "completed" }],
      apiJobsLoaded: true,
      context: REPORT_CONTEXT,
    });

    expect(report.fatal).toBeUndefined();
    expect(report.body).toContain(requestedLine);
    expect(report.body).toContain("| hermes-e2e | ✅ success | — |");
    expect(report.body).not.toContain("| hermes-dashboard |");
    expect(report.body).not.toContain("not reported");
  },
);

it("fails closed on an invalid test matrix without rendering a comment", () => {
  const report = renderE2eReport({
    needs: {
      "generate-matrix": { result: "success" },
      "shared-e2e": { result: "success" },
    },
    env: {
      EXPLICIT_ONLY_JOBS: "",
      TEST_MATRIX: '[{"id":"bad id"}]',
      JOB_PR_NUMBER: "42",
      JOB_TARGETS: "",
      JOBS: "",
    },
    apiJobs: [],
    apiJobsLoaded: true,
    context: REPORT_CONTEXT,
  });

  expect(report.fatal).toBe("Invalid test matrix: matrix row has an invalid id");
  expect(report.body).toBe("");
});

it("marks requested targets and test IDs as rejected when selector validation failed", () => {
  const report = renderE2eReport({
    needs: {
      "generate-matrix": { result: "failure" },
    },
    env: {
      EXPLICIT_ONLY_JOBS: "",
      TEST_MATRIX: "[]",
      JOB_PR_NUMBER: "42",
      JOB_TARGETS: "cloud-onboard",
      JOBS: "alpha",
    },
    apiJobs: [],
    apiJobsLoaded: true,
    context: REPORT_CONTEXT,
  });

  expect(report.fatal).toBeUndefined();
  expect(report.body).toContain(
    "**Requested targets:** _(selector rejected by workflow validation)_",
  );
  expect(report.body).toContain(
    "**Requested test IDs:** _(selector rejected by workflow validation)_",
  );
});

it("reports a requested test ID that never appears among rendered entries as not reported", () => {
  const report = renderE2eReport({
    needs: {
      "generate-matrix": { result: "success" },
      "shared-e2e": { result: "success" },
    },
    env: {
      EXPLICIT_ONLY_JOBS: "",
      TEST_MATRIX: JSON.stringify(DEFAULT_TEST_MATRIX.slice(0, 1)),
      JOB_PR_NUMBER: "42",
      JOB_TARGETS: "",
      JOBS: "alpha,ghost",
    },
    apiJobs: [
      {
        conclusion: "success",
        name: "Shared E2E (alpha)",
        status: "completed",
      },
    ],
    apiJobsLoaded: true,
    context: REPORT_CONTEXT,
  });

  expect(report.body).toContain("| ghost | ❓ not reported | — |");
  expect(report.body).toContain(
    "> **Missing requested test IDs:** ghost. The reporting workflow needs to include these tests.",
  );
  expect(report.body).toContain("❌ Some tests failed");
});

it("reports a cancelled shared-e2e run with no passing tests as no signal", () => {
  const report = renderE2eReport({
    needs: {
      "generate-matrix": { result: "success" },
      "shared-e2e": { result: "cancelled" },
    },
    env: {
      EXPLICIT_ONLY_JOBS: "",
      TEST_MATRIX: JSON.stringify(DEFAULT_TEST_MATRIX.slice(0, 1)),
      JOB_PR_NUMBER: "42",
      JOB_TARGETS: "",
      JOBS: "alpha",
    },
    apiJobs: [
      {
        conclusion: "cancelled",
        name: "Shared E2E (alpha)",
        status: "completed",
      },
    ],
    apiJobsLoaded: true,
    context: REPORT_CONTEXT,
  });

  expect(report.body).toContain("⚠️ Run cancelled — no signal");
  expect(report.body).toContain("| alpha | ⚠️ cancelled | — |");
});

it("reports cancelled tests alongside passing tests as a partial pass", () => {
  const report = renderE2eReport({
    needs: {
      "generate-matrix": { result: "success" },
      "shared-e2e": { result: "cancelled" },
    },
    env: {
      EXPLICIT_ONLY_JOBS: "",
      TEST_MATRIX: JSON.stringify(DEFAULT_TEST_MATRIX),
      JOB_PR_NUMBER: "42",
      JOB_TARGETS: "",
      JOBS: "alpha,beta",
    },
    apiJobs: [
      {
        conclusion: "success",
        name: "Shared E2E (alpha)",
        status: "completed",
      },
      {
        conclusion: "cancelled",
        name: "Shared E2E (beta)",
        status: "completed",
      },
    ],
    apiJobsLoaded: true,
    context: REPORT_CONTEXT,
  });

  expect(report.body).toContain("⚠️ Some tests cancelled — partial pass");
});

it("warns when empty selectors produce no E2E results", async () => {
  const { body, setFailed, warning } = await executeReport({
    testMatrix: [],
    jobs: "",
    targets: "mcp-bridge-dev",
    needs: {
      "generate-matrix": { result: "success" },
    },
  });

  expect(setFailed).not.toHaveBeenCalled();
  expect(warning).toHaveBeenCalledWith(
    "No E2E target reported a result. The check remains successful but provides no affirmative E2E qualification evidence.",
  );
  expect(body).not.toContain("jobs skipped");
  expect(body).not.toContain("All tests selected by empty selectors passed");
  expect(body).toContain("⚠️ No E2E results reported");
  expect(body).toContain("**Requested targets:** `mcp-bridge-dev`");
});

it("preserves a matrix-planning failure in a selective report", () => {
  const report = renderE2eReport({
    needs: { "generate-matrix": { result: "failure" } },
    env: { TEST_MATRIX: "[]", JOB_TARGETS: "mcp-bridge-dev" },
    apiJobs: [],
    apiJobsLoaded: true,
    context: REPORT_CONTEXT,
  });

  expect(report.body).toContain(`| [generate-matrix](${RUN_URL}) | ❌ failure | — |`);
  expect(report.body).toContain("❌ Some tests failed");
  expect(report.body).not.toContain("No E2E results reported");
});

it("distinguishes unavailable job data from no reported results", async () => {
  const { body, warning } = await executeReport({
    testMatrix: [],
    jobs: "",
    targets: "mcp-bridge-dev",
    needs: { "generate-matrix": { result: "success" } },
    paginateError: new Error("API unavailable"),
  });

  expect(warning).toHaveBeenCalledWith(
    "Could not load per-test results; reporting them as unknown: API unavailable",
  );
  expect(body).toContain("⚠️ E2E results unavailable");
  expect(body).not.toContain("No E2E results reported");
});

it("reports matrix children by test ID without fabricating a missing child result", async () => {
  const { body, setFailed, warning } = await executeReport({
    apiJobs: [
      {
        conclusion: "success",
        name: "Shared E2E (alpha)",
        status: "completed",
      },
    ],
  });

  expect(setFailed).not.toHaveBeenCalled();
  expect(warning).toHaveBeenCalledWith(
    "Missing per-test results for beta; reporting them as unknown.",
  );
  expect(body).toContain("| alpha | ✅ success | — |");
  expect(body).toContain("| beta | ❓ unknown | — |");
  expect(body).toContain("Some tests failed");
  expect(body).toContain("Shared E2E job aggregate: failure");
});

it("reports the total wall clock time for a selected E2E job", async () => {
  const { body, setFailed } = await executeReport({
    apiJobs: [
      {
        completed_at: "2026-07-15T00:27:58Z",
        conclusion: "success",
        name: "rebuild-openclaw",
        started_at: "2026-07-15T00:16:48Z",
        status: "completed",
      },
    ],
    testMatrix: [],
    jobs: "rebuild-openclaw",
    needs: {
      "generate-matrix": { result: "success" },
      "rebuild-openclaw": { result: "success" },
    },
  });

  expect(setFailed).not.toHaveBeenCalled();
  expect(body).toContain("| Test | Result | Total wall clock time |");
  expect(body).toContain("| rebuild-openclaw | ✅ success | 11m 10s |");
});

it("links every failed entry to a validated same-run job and keeps the run fallback", async () => {
  const { body, setFailed } = await executeReport({
    apiJobs: [
      {
        conclusion: "failure",
        html_url: "https://attacker.example/job/456",
        id: 456,
        name: "rebuild-openclaw",
        status: "completed",
      },
      {
        conclusion: "failure",
        id: 0,
        name: "cloud-onboard",
        status: "completed",
      },
    ],
    testMatrix: [],
    jobs: "rebuild-openclaw,cloud-onboard",
    needs: {
      "generate-matrix": { result: "success" },
      "rebuild-openclaw": { result: "failure" },
      "cloud-onboard": { result: "failure" },
    },
  });

  const jobUrl = `${RUN_URL}/job/456`;
  expect(setFailed).not.toHaveBeenCalled();
  expect(body).toContain(`| [rebuild-openclaw](${jobUrl}) | ❌ failure | — |`);
  expect(body).toContain(`| [cloud-onboard](${RUN_URL}) | ❌ failure | — |`);
  expect(body).toContain(
    `> **Failed tests:** [cloud-onboard](${RUN_URL}), [rebuild-openclaw](${jobUrl}).`,
  );
  expect(body).not.toContain("attacker.example");
  expect(body).not.toContain("/job/0");
});

it("links failed shared-matrix entries to their physical job", async () => {
  const { body, setFailed } = await executeReport({
    apiJobs: [
      {
        conclusion: "failure",
        id: 789,
        name: "Shared E2E (alpha)",
        status: "completed",
      },
    ],
    testMatrix: DEFAULT_TEST_MATRIX.slice(0, 1),
    jobs: "alpha",
    needs: {
      "generate-matrix": { result: "success" },
      "shared-e2e": { result: "failure" },
    },
  });

  const jobUrl = `${RUN_URL}/job/789`;
  expect(setFailed).not.toHaveBeenCalled();
  expect(body).toContain(`| [alpha](${jobUrl}) | ❌ failure | — |`);
  expect(body).toContain(`> **Failed tests:** [alpha](${jobUrl}).`);
});

it("reports one total wall clock span when matrix job names start with their job ID", async () => {
  const { body, setFailed } = await executeReport({
    apiJobs: [
      {
        completed_at: "2026-07-15T04:56:38Z",
        conclusion: "success",
        name: "hermes-inference-switch (anthropic, e2e-hm-inf-switch, compatible-anthropic-e...",
        started_at: "2026-07-15T04:49:26Z",
        status: "completed",
      },
      {
        completed_at: "2026-07-15T05:06:51Z",
        conclusion: "success",
        name: "hermes-inference-switch (hosted, e2e-hermes-inference-switch, nvidia-prod, nvidia/nemotron-3-supe...",
        started_at: "2026-07-15T04:49:26Z",
        status: "completed",
      },
    ],
    testMatrix: [],
    jobs: "hermes-inference-switch",
    needs: {
      "generate-matrix": { result: "success" },
      "hermes-inference-switch": { result: "success" },
    },
  });

  expect(setFailed).not.toHaveBeenCalled();
  expect(body).toContain("| hermes-inference-switch | ✅ success | 17m 25s |");
  expect(body).not.toContain("hermes-inference-switch (anthropic");
  expect(body).not.toContain("hermes-inference-switch (hosted");
});

it("reports API lookup failures as unknown rather than copying the aggregate result", async () => {
  const { body, setFailed, warning } = await executeReport({
    testMatrix: DEFAULT_TEST_MATRIX.slice(0, 1),
    jobs: "alpha",
    needs: {
      "generate-matrix": { result: "success" },
      "shared-e2e": { result: "success" },
    },
    paginateError: new Error("API unavailable"),
  });

  expect(setFailed).not.toHaveBeenCalled();
  expect(warning).toHaveBeenCalledWith(
    "Could not load per-test results; reporting them as unknown: API unavailable",
  );
  expect(body).toContain("Per-test results incomplete");
  expect(body).toContain("| alpha | ❓ unknown |");
  expect(body).not.toContain("| alpha | ✅ success |");
});

it("keeps nonterminal API conclusions unknown", async () => {
  const { body, setFailed } = await executeReport({
    apiJobs: [
      {
        conclusion: null,
        name: "Shared E2E (alpha)",
        status: "in_progress",
      },
    ],
    testMatrix: DEFAULT_TEST_MATRIX.slice(0, 1),
    jobs: "alpha",
    needs: {
      "generate-matrix": { result: "success" },
      "shared-e2e": { result: "success" },
    },
  });

  expect(setFailed).not.toHaveBeenCalled();
  expect(body).toContain("Per-test results incomplete");
  expect(body).toContain("| alpha | ❓ unknown |");
});

it("does not claim child success when complete API results contradict the aggregate", async () => {
  const { body, setFailed, warning } = await executeReport({
    apiJobs: [
      {
        conclusion: "success",
        name: "Shared E2E (alpha)",
        status: "completed",
      },
    ],
    testMatrix: DEFAULT_TEST_MATRIX.slice(0, 1),
    jobs: "alpha",
    needs: {
      "generate-matrix": { result: "success" },
      "shared-e2e": { result: "failure" },
    },
  });

  expect(setFailed).not.toHaveBeenCalled();
  expect(warning).toHaveBeenCalledWith(
    "Per-test conclusions (success) contradict shared E2E job aggregate failure; reporting child attribution as unknown.",
  );
  expect(body).toContain("Some tests failed");
  expect(body).toContain("| alpha | ❓ unknown |");
  expect(body).not.toContain("| alpha | ✅ success |");
});

it(
  "carries the generated planner matrix through the workflow output and PR report",
  async () => {
    const [selected] = discoverCredentialFreeTests();
    expect(selected).toBeDefined();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-shared-e2e-integration-"));
    const outputPath = path.join(directory, "github-output");
    const summaryPath = path.join(directory, "summary.md");
    try {
      const generated = spawnSync("bash", ["-c", generateMatrixScript()], {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
          ...process.env,
          CHECKOUT_SHA: "",
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          INFERENCE_MODE: "mock",
          JOBS: selected.id,
          TARGETS: "",
        },
        timeout: 30_000,
      });
      expect(generated.status, generated.stderr || generated.stdout).toBe(0);
      const outputs = parseSimpleOutput(fs.readFileSync(outputPath, "utf8"));
      const testMatrix = JSON.parse(outputs.test_matrix) as CredentialFreeTestMatrixRow[];
      expect(testMatrix).toEqual([
        {
          ...selected,
          execution_id: `${selected.id}-docker`,
          runtime_provider: "docker",
          coverage_variant: "docker",
        },
      ]);

      const { body, setFailed } = await executeReport({
        apiJobs: [
          {
            conclusion: "success",
            name: `Shared E2E (${selected.id})`,
            status: "completed",
          },
        ],
        testMatrix,
        jobs: selected.id,
        needs: {
          "generate-matrix": { result: "success" },
          "shared-e2e": { result: "success" },
        },
      });

      expect(setFailed).not.toHaveBeenCalled();
      expect(body).toContain("All requested tests passed");
      expect(body).toContain(`| ${selected.id} | ✅ success |`);
    } finally {
      fs.rmSync(directory, { force: true, recursive: true });
    }
  },
  testTimeout(40_000),
);

it("requires the report-to-pr job to check out the trusted workflow revision", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-workflow-"));
  const workflowPath = path.join(tmp, "workflow.yaml");
  const workflow = readWorkflow() as {
    jobs: Record<
      string,
      { steps: Array<{ name?: string; uses?: string; with?: { ref?: string } }> }
    >;
  };
  const reportJob = workflow.jobs["report-to-pr"];
  requireFixture(Array.isArray(reportJob?.steps), "missing report-to-pr steps");
  reportJob.steps = reportJob.steps.filter((step) => !step.uses?.startsWith("actions/checkout@"));
  fs.writeFileSync(workflowPath, YAML.stringify(workflow));

  try {
    expect(validateE2eWorkflowBoundary(workflowPath)).toEqual(
      expect.arrayContaining([
        "report-to-pr must check out the trusted workflow revision before reporting",
      ]),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it("rejects a report helper checkout pinned outside the trusted workflow revision", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-workflow-"));
  const workflowPath = path.join(tmp, "workflow.yaml");
  const workflow = readWorkflow() as {
    jobs: Record<string, { steps: Array<{ uses?: string; with?: { ref?: string } }> }>;
  };
  const reportJob = workflow.jobs["report-to-pr"];
  const checkout = reportJob?.steps?.find((step) => step.uses?.startsWith("actions/checkout@"));
  requireFixture(checkout?.with !== undefined, "missing report-to-pr checkout");
  checkout!.with!.ref = "${{ inputs.checkout_sha }}";
  fs.writeFileSync(workflowPath, YAML.stringify(workflow));

  try {
    expect(validateE2eWorkflowBoundary(workflowPath)).toEqual(
      expect.arrayContaining([
        "report-to-pr must pin the report helper checkout to github.workflow_sha",
      ]),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it("rejects a report-to-pr script that references the trusted helpers without invoking them", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-workflow-"));
  const workflowPath = path.join(tmp, "workflow.yaml");
  const workflow = readWorkflow() as {
    jobs: Record<string, { steps: Array<{ name?: string; with?: { script?: string } }> }>;
  };
  const reportStep = workflow.jobs["report-to-pr"]?.steps?.find(
    (step) => step.name === "Post E2E target results to PR",
  );
  requireFixture(reportStep?.with !== undefined, "missing report-to-pr script step");
  reportStep!.with!.script = [
    "const path = require('node:path');",
    "const { pathToFileURL } = require('node:url');",
    "const { resolveReportPr, loadReportJobs, renderE2eReport } = await import(",
    "  pathToFileURL(path.join(process.env.GITHUB_WORKSPACE, 'tools/e2e/report-e2e-results.mts')).href",
    ");",
    "const prNumber = 42;",
    "const report = { body: 'fake' };",
    "await github.rest.issues.createComment({",
    "  owner: context.repo.owner,",
    "  repo: context.repo.repo,",
    "  issue_number: prNumber,",
    "  body: report.body,",
    "});",
  ].join("\n");
  fs.writeFileSync(workflowPath, YAML.stringify(workflow));

  try {
    expect(validateE2eWorkflowBoundary(workflowPath)).toEqual(
      expect.arrayContaining([
        "step 'Post E2E target results to PR' run script must assign resolveReportPr's result before use",
        "step 'Post E2E target results to PR' run script must destructure loadReportJobs's result before use",
        "step 'Post E2E target results to PR' run script must assign renderE2eReport's result before use",
      ]),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it("rejects a report-to-pr script that resolves the trusted helpers but posts a locally constructed comment", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-workflow-"));
  const workflowPath = path.join(tmp, "workflow.yaml");
  const workflow = readWorkflow() as {
    jobs: Record<string, { steps: Array<{ name?: string; with?: { script?: string } }> }>;
  };
  const reportStep = workflow.jobs["report-to-pr"]?.steps?.find(
    (step) => step.name === "Post E2E target results to PR",
  );
  requireFixture(reportStep?.with !== undefined, "missing report-to-pr script step");
  reportStep!.with!.script = [
    "const path = require('node:path');",
    "const { pathToFileURL } = require('node:url');",
    "const { resolveReportPr, loadReportJobs, renderE2eReport } = await import(",
    "  pathToFileURL(path.join(process.env.GITHUB_WORKSPACE, 'tools/e2e/report-e2e-results.mts')).href",
    ");",
    "const prNumber = await resolveReportPr({ github, context, core, env: process.env });",
    "const { apiJobs, loaded } = await loadReportJobs({ github, context, core });",
    "const report = renderE2eReport({ needs: {}, env: process.env, apiJobs, apiJobsLoaded: loaded, context });",
    "const decoyPrNumber = 42;",
    "const decoyReport = { body: 'fake' };",
    "await github.rest.issues.createComment({",
    "  owner: context.repo.owner,",
    "  repo: context.repo.repo,",
    "  issue_number: decoyPrNumber,",
    "  body: decoyReport.body,",
    "});",
  ].join("\n");
  fs.writeFileSync(workflowPath, YAML.stringify(workflow));

  try {
    expect(validateE2eWorkflowBoundary(workflowPath)).toEqual(
      expect.arrayContaining([
        "step 'Post E2E target results to PR' run script must pass resolveReportPr's result as the comment issue_number",
        "step 'Post E2E target results to PR' run script must pass renderE2eReport's result body as the comment body",
      ]),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const HOSTED_CANDIDATE_ENV: ReportEnv = {
  JOB_PR_NUMBER: "12886",
  JOB_CHECKOUT_SHA: "a".repeat(40),
  JOB_CHECKOUT_REPOSITORY: "NVIDIA/NemoClaw",
  JOB_BASE_SHA: "b".repeat(40),
  JOB_WORKFLOW_SHA: "c".repeat(40),
  WORKFLOW_SHA: "c".repeat(40),
  MATRIX_RESULT: "success",
  SELECTED_WORKFLOW_JOBS: '["catalogue-hosted-inference"]',
  JOB_TARGETS: "hosted-inference-openrouter",
};

function hostedCandidatePr() {
  return {
    state: "open",
    head: { sha: "a".repeat(40), repo: { full_name: "NVIDIA/NemoClaw" } },
    base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "NVIDIA/NemoClaw" } },
  };
}

it.each([
  ["JOBS", "success"],
  ["JOBS", "failure"],
  ["JOBS", "skipped"],
  ["JOB_TARGETS", "success"],
  ["JOB_TARGETS", "failure"],
  ["JOB_TARGETS", "skipped"],
])(
  "reports the selected Spark result for the matching PR through %s on %s",
  async (selector, result) => {
    const target = "spark-vllm-extra-arguments";
    const env = {
      ...HOSTED_CANDIDATE_ENV,
      JOB_TARGETS: "",
      [selector]: target,
      SELECTED_WORKFLOW_JOBS: JSON.stringify([target]),
    };
    const core = { info: vi.fn(), setFailed: vi.fn(), warning: vi.fn() };
    const github = reportGithub({ get: vi.fn(async () => ({ data: hostedCandidatePr() })) });
    expect(await resolveReportPr({ github, context: REPORT_CONTEXT, core, env })).toBe(12886);
    const report = renderE2eReport({
      context: REPORT_CONTEXT,
      env,
      apiJobs: [],
      apiJobsLoaded: true,
      needs: {
        "generate-matrix": { result: "success" },
        "base-image-publication": { result: "success" },
        "catalogue-hosted-inference": { result: "skipped" },
        [target]: { result },
      },
    });
    const row = report.body
      .split("\n")
      .find((line) => line.startsWith("|") && line.includes(target));
    expect(row).toContain(" " + result + " |");
    expect(report.body).not.toContain("| catalogue-hosted-inference |");
    expect(report.body.includes("tests passed")).toBe(result === "success");
  },
);

it.each(["failure", "cancelled"])(
  "reports the Spark plan %s alongside a skipped runner for the exact PR",
  async (result) => {
    const env = {
      ...HOSTED_CANDIDATE_ENV,
      SELECTED_WORKFLOW_JOBS: '["llama-cpp-dgx-spark-qualification"]',
      JOB_TARGETS: "",
      JOBS: "llama-cpp-dgx-spark-qualification",
    };
    const core = { info: vi.fn(), setFailed: vi.fn(), warning: vi.fn() };
    const github = reportGithub({ get: vi.fn(async () => ({ data: hostedCandidatePr() })) });
    expect(await resolveReportPr({ github, context: REPORT_CONTEXT, core, env })).toBe(12886);
    const report = renderE2eReport({
      context: REPORT_CONTEXT,
      env,
      apiJobs: [],
      apiJobsLoaded: true,
      needs: {
        "generate-matrix": { result: "success" },
        "llama-cpp-dgx-spark-plan": { result },
        "llama-cpp-dgx-spark-qualification": { result: "skipped" },
      },
    });
    expect(report.body).toContain("llama-cpp-dgx-spark-plan");
    expect(report.body).toContain(` ${result} |`);
    expect(report.body).toContain("llama-cpp-dgx-spark-qualification");
    expect(report.body).not.toContain("All selected tests passed");
    expect(core.setFailed).not.toHaveBeenCalled();
  },
);

it.each(["success", "failure", "skipped"])(
  "binds a hosted candidate report to its commit and retains %s results",
  async (result) => {
    const core = { info: vi.fn(), setFailed: vi.fn(), warning: vi.fn() };
    const github = reportGithub({ get: vi.fn(async () => ({ data: hostedCandidatePr() })) });
    expect(
      await resolveReportPr({ github, context: REPORT_CONTEXT, core, env: HOSTED_CANDIDATE_ENV }),
    ).toBe(12886);
    const report = renderE2eReport({
      context: REPORT_CONTEXT,
      env: HOSTED_CANDIDATE_ENV,
      apiJobs: [],
      apiJobsLoaded: true,
      needs: { "generate-matrix": { result: "success" }, "catalogue-hosted-inference": { result } },
    });
    expect(report.body).toContain(`**Candidate commit:** \`${"a".repeat(40)}\``);
    expect(report.body).toContain(`**Trusted workflow commit:** \`${"c".repeat(40)}\``);
    expect(report.body).toContain("hosted-inference-openrouter");
    expect(report.body).toContain(` ${result} |`);
    expect(report.body).toContain("cleanup.json");
    expect(report.body.includes("All selected tests passed")).toBe(result === "success");
    expect(core.setFailed).not.toHaveBeenCalled();
  },
);

it.each([
  ["missing PR", { JOB_PR_NUMBER: "" }],
  ["malformed commit", { JOB_CHECKOUT_SHA: "not-a-sha" }],
  ["foreign candidate repository", { JOB_CHECKOUT_REPOSITORY: "someone/fork" }],
  ["failed authorization", { MATRIX_RESULT: "failure" }],
  ["unselected hosted job", { SELECTED_WORKFLOW_JOBS: '["catalogue-standard"]' }],
  ["invalid selection", { SELECTED_WORKFLOW_JOBS: "{" }],
  ["wrong workflow commit", { JOB_WORKFLOW_SHA: "d".repeat(40) }],
])("rejects a candidate report with %s before a GitHub write", async (_reason, overrides) => {
  const core = { info: vi.fn(), setFailed: vi.fn(), warning: vi.fn() };
  const github = reportGithub({ get: vi.fn(async () => ({ data: hostedCandidatePr() })) });
  expect(
    await resolveReportPr({
      github,
      context: REPORT_CONTEXT,
      core,
      env: { ...HOSTED_CANDIDATE_ENV, ...overrides },
    }),
  ).toBeUndefined();
  expect(core.setFailed).toHaveBeenCalled();
  expect(github.rest.issues.createComment).not.toHaveBeenCalled();
});

it.each(["head", "base"] as const)(
  "rejects a candidate report after the PR %s changes",
  async (side) => {
    const pr = hostedCandidatePr();
    pr[side].sha = "d".repeat(40);
    const core = { info: vi.fn(), setFailed: vi.fn(), warning: vi.fn() };
    const github = reportGithub({ get: vi.fn(async () => ({ data: pr })) });
    expect(
      await resolveReportPr({ github, context: REPORT_CONTEXT, core, env: HOSTED_CANDIDATE_ENV }),
    ).toBeUndefined();
    expect(core.setFailed).toHaveBeenCalled();
  },
);

it.each(["refs/heads/candidate", "refs/tags/main"])(
  "rejects candidate reporting from %s",
  async (ref) => {
    const core = { info: vi.fn(), setFailed: vi.fn(), warning: vi.fn() };
    const github = reportGithub({ get: vi.fn(async () => ({ data: hostedCandidatePr() })) });
    expect(
      await resolveReportPr({
        github,
        context: { ...REPORT_CONTEXT, ref },
        core,
        env: HOSTED_CANDIDATE_ENV,
      }),
    ).toBeUndefined();
    expect(core.setFailed).toHaveBeenCalled();
  },
);

it("does not qualify a skipped hosted smoke when setup succeeded", () => {
  const report = renderE2eReport({
    context: REPORT_CONTEXT,
    env: HOSTED_CANDIDATE_ENV,
    apiJobs: [],
    apiJobsLoaded: true,
    needs: {
      "generate-matrix": { result: "success" },
      "base-image-publication": { result: "success" },
      "catalogue-hosted-inference": { result: "skipped" },
    },
  });
  expect(report.body).toContain("Some selected tests did not run");
  expect(report.body).not.toContain("All selected tests passed");
  expect(report.body).toContain("skipped");
});

it.each(["failure", "skipped"])(
  "retains a hosted %s when a requested shared test passes",
  (result) => {
    const report = renderE2eReport({
      context: REPORT_CONTEXT,
      env: {
        ...HOSTED_CANDIDATE_ENV,
        JOBS: "alpha",
        TEST_MATRIX: JSON.stringify([DEFAULT_TEST_MATRIX[0]]),
      },
      apiJobsLoaded: true,
      apiJobs: [
        { name: "Shared E2E (alpha)", status: "completed", conclusion: "success", id: 456 },
      ],
      needs: {
        "generate-matrix": { result: "success" },
        "shared-e2e": { result: "success" },
        "catalogue-hosted-inference": { result },
      },
    });
    expect(report.body).toContain(` ${result} |`);
    expect(report.body).toContain("| alpha | ✅ success |");
    expect(report.body).not.toContain("All requested tests passed");
  },
);

it("labels a native Hermes GPU diagnostic as partial scenario evidence", () => {
  const report = renderE2eReport({
    needs: {
      "generate-matrix": { result: "success" },
      "hermes-gpu-startup": { result: "success" },
    },
    env: { JOBS: "hermes-gpu-startup", JOB_NATIVE_HERMES_GPU_DIAGNOSTIC: "true" },
    apiJobs: [],
    apiJobsLoaded: true,
    context: REPORT_CONTEXT,
  });
  expect(report.body).toContain(
    "Native Hermes GPU diagnostic only. Fallback and compatibility-only remain unqualified.",
  );
});
