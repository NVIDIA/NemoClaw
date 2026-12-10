// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import {
  type FirstParentHistory,
  type PublicationRun,
  selectPublicationRun,
  validateBoundRun,
  validateWorkflow,
  waitForBaseImagePublication,
} from "../../../tools/e2e/base-image-publication.mts";

const EXPECTED_SHA = "a".repeat(40);
const DESCENDANT_SHA = "b".repeat(40);
const RELEVANT_SHA = "c".repeat(40);
const RUN_ID = 29891942278;
const WORKFLOW_ID = 251475843;
const RUN_URL_ROOT = "https://github.com/NVIDIA/NemoClaw/actions/runs";
const RUN_URL = `${RUN_URL_ROOT}/${RUN_ID}`;

function history(): FirstParentHistory {
  return {
    expectedSha: EXPECTED_SHA,
    relevantSha: RELEVANT_SHA,
    relevantDistance: 2,
    distanceBySha: new Map([
      [EXPECTED_SHA, 0],
      [DESCENDANT_SHA, 1],
      [RELEVANT_SHA, 2],
    ]),
  };
}

function workflowMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: WORKFLOW_ID,
    name: "Images / Publish Base and Managed Images",
    path: ".github/workflows/base-image.yaml",
    state: "active",
    html_url: "https://github.com/NVIDIA/NemoClaw/blob/main/.github/workflows/base-image.yaml",
    url: `https://api.github.com/repos/NVIDIA/NemoClaw/actions/workflows/${WORKFLOW_ID}`,
    ...overrides,
  };
}

function workflowRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: RUN_ID,
    run_attempt: 1,
    workflow_id: WORKFLOW_ID,
    name: "Images / Publish Base and Managed Images",
    event: "push",
    status: "completed",
    conclusion: "success",
    head_sha: RELEVANT_SHA,
    head_branch: "main",
    path: ".github/workflows/base-image.yaml",
    repository: { full_name: "NVIDIA/NemoClaw" },
    head_repository: { full_name: "NVIDIA/NemoClaw" },
    html_url: RUN_URL,
    ...overrides,
  };
}

function runsPayload(runs: unknown[]): Record<string, unknown> {
  return { total_count: runs.length, workflow_runs: runs };
}

function selectedRun(overrides: Partial<PublicationRun> = {}): PublicationRun {
  return {
    id: RUN_ID,
    attempt: 1,
    event: "push",
    branch: "main",
    workflowId: WORKFLOW_ID,
    headSha: RELEVANT_SHA,
    status: "completed",
    conclusion: "success",
    url: RUN_URL,
    ...overrides,
  };
}

function successfulJobs(runId = RUN_ID): Record<string, unknown>[] {
  return [
    "Build and push OpenClaw base image",
    "Build and push Hermes base image",
    "Build and push Deep Agents Code base image",
  ].map((name, index) => ({
    id: index + 1,
    run_id: runId,
    run_attempt: 1,
    head_sha: RELEVANT_SHA,
    name,
    status: "completed",
    conclusion: "success",
  }));
}

describe("base-image publication multi-branch selection", () => {
  it.each([
    ["v0", "active"],
    ["v0", "deleted"],
    ["main", "active"],
    ["main", "deleted"],
  ] as const)(
    "verifies ordinary v0 push using %s publication with workflow state %s",
    async (branch, state) => {
      const run = workflowRun({ head_branch: branch });
      const responses = [
        workflowMetadata({ state }),
        runsPayload(branch === "v0" ? [run] : []),
        runsPayload(branch === "main" ? [run] : []),
        { total_count: 3, jobs: successfulJobs() },
        run,
      ];
      await expect(
        waitForBaseImagePublication({
          history: history(),
          branches: ["v0", "main"],
          selectNearestSuccessfulRun: false,
          requireWorkflowSuccess: true,
          request: async () => responses.shift(),
          waitMs: 100,
          pollMs: 10,
        }),
      ).resolves.toEqual(selectedRun({ branch }));
      expect(responses).toEqual([]);
    },
  );

  it.each([
    ["v0", "active"],
    ["v0", "deleted"],
    ["main", "deleted"],
  ] as const)(
    "verifies historical %s publication with workflow state %s after the default branch changes",
    async (branch, state) => {
      const run = workflowRun({ head_branch: branch });
      const responses = [
        workflowMetadata({
          state,
          html_url: "https://github.com/NVIDIA/NemoClaw/blob/v1/.github/workflows/base-image.yaml",
        }),
        runsPayload(branch === "v0" ? [run] : []),
        runsPayload(branch === "main" ? [run] : []),
        { total_count: 3, jobs: successfulJobs() },
        run,
      ];

      await expect(
        waitForBaseImagePublication({
          history: history(),
          branches: ["v0", "main"],
          selectNearestSuccessfulRun: true,
          request: async () => responses.shift(),
          waitMs: 100,
          pollMs: 10,
        }),
      ).resolves.toEqual(selectedRun({ branch }));
      expect(responses).toEqual([]);
    },
  );

  it.each(["failure", "cancelled", "skipped"])(
    "rejects ordinary v0 publication after the complete workflow reports %s",
    async (conclusion) => {
      const run = workflowRun({ head_branch: "v0", conclusion });
      const responses = [
        workflowMetadata({ state: "deleted" }),
        runsPayload([run]),
        runsPayload([]),
        { total_count: 3, jobs: successfulJobs() },
        run,
      ];
      await expect(
        waitForBaseImagePublication({
          history: history(),
          branches: ["v0", "main"],
          selectNearestSuccessfulRun: false,
          requireWorkflowSuccess: true,
          request: async () => responses.shift(),
          waitMs: 100,
          pollMs: 10,
        }),
      ).rejects.toThrow(/managed-image publication workflow did not complete successfully/u);
    },
  );

  describe.each([true, false])("nearest successful selection %s", (selectNearestSuccessfulRun) => {
    it.each([
      [{ id: 0 }, /workflow id must be a positive/u],
      [{ name: "Untrusted publisher" }, /workflow name must be/u],
      [{ path: ".github/workflows/other.yaml" }, /workflow path must be/u],
      [
        { url: `https://api.github.com/repos/other/NemoClaw/actions/workflows/${WORKFLOW_ID}` },
        /workflow API URL must be/u,
      ],
    ])("rejects substituted deleted workflow identity %j", async (overrides, error) => {
      await expect(
        waitForBaseImagePublication({
          history: history(),
          branches: ["v0", "main"],
          selectNearestSuccessfulRun,
          request: async () => workflowMetadata({ state: "deleted", ...overrides }),
          waitMs: 100,
          pollMs: 10,
        }),
      ).rejects.toThrow(error);
    });

    it.each([
      [{ workflow_id: WORKFLOW_ID + 1 }, /workflow id does not match/u],
      [{ path: ".github/workflows/other.yaml" }, /path must be/u],
      [{ repository: { full_name: "other/NemoClaw" } }, /repository must be/u],
      [{ head_repository: { full_name: "other/NemoClaw" } }, /head repository must be/u],
      [{ event: "pull_request" }, /event must be push/u],
    ])("rejects substituted historical publication run %j", async (overrides, error) => {
      const responses = [
        workflowMetadata({ state: "deleted" }),
        runsPayload([workflowRun({ head_branch: "v0", ...overrides })]),
        runsPayload([]),
      ];
      await expect(
        waitForBaseImagePublication({
          history: history(),
          branches: ["v0", "main"],
          selectNearestSuccessfulRun,
          request: async () => responses.shift(),
          waitMs: 100,
          pollMs: 10,
        }),
      ).rejects.toThrow(error);
    });

    it.each([
      [{ run_id: RUN_ID + 1 }, /provenance does not match/u],
      [{ run_attempt: 2 }, /provenance does not match/u],
      [{ head_sha: EXPECTED_SHA }, /provenance does not match/u],
      [{ conclusion: "skipped" }, /did not complete successfully/u],
      [{ conclusion: "failure" }, /did not complete successfully/u],
    ])("rejects invalid historical publisher job %j", async (overrides, error) => {
      const jobs = successfulJobs();
      jobs[0] = { ...jobs[0], ...overrides };
      const responses = [
        workflowMetadata({ state: "deleted" }),
        runsPayload([workflowRun({ head_branch: "v0" })]),
        runsPayload([]),
        { total_count: jobs.length, jobs },
      ];
      await expect(
        waitForBaseImagePublication({
          history: history(),
          branches: ["v0", "main"],
          selectNearestSuccessfulRun,
          request: async () => responses.shift(),
          waitMs: 100,
          pollMs: 10,
        }),
      ).rejects.toThrow(error);
    });
  });

  it.each([
    ["disabled_manually", ["v0", "main"], true],
    ["disabled_inactivity", ["v0", "main"], true],
    ["disabled_fork", ["v0", "main"], true],
    ["unknown", ["v0", "main"], true],
    ["deleted", ["main"], true],
    ["deleted", ["main"], false],
    ["disabled_manually", ["v0", "main"], false],
    ["disabled_inactivity", ["v0", "main"], false],
    ["disabled_fork", ["v0", "main"], false],
    ["unknown", ["v0", "main"], false],
  ] as const)(
    "rejects workflow state %s with branches %j and historical selection %s",
    async (state, branches, selectNearestSuccessfulRun) => {
      const requests: string[] = [];
      await expect(
        waitForBaseImagePublication({
          history: history(),
          branches,
          selectNearestSuccessfulRun,
          request: async (requestPath) => {
            requests.push(requestPath);
            return workflowMetadata({ state });
          },
          waitMs: 100,
          pollMs: 10,
        }),
      ).rejects.toThrow(/workflow state must be active/u);
      expect(requests).toEqual(["/repos/NVIDIA/NemoClaw/actions/workflows/base-image.yaml"]);
    },
  );

  it("prefers v0 over main when both branches publish the same commit, falls back to main, and rejects same-branch ambiguity", () => {
    const v0RunId = RUN_ID + 10;
    const mainRunId = RUN_ID + 11;
    const secondV0RunId = RUN_ID + 12;
    const v0Run = workflowRun({
      id: v0RunId,
      head_branch: "v0",
      html_url: `${RUN_URL_ROOT}/${v0RunId}`,
    });
    const mainRun = workflowRun({
      id: mainRunId,
      head_branch: "main",
      html_url: `${RUN_URL_ROOT}/${mainRunId}`,
    });

    expect(
      selectPublicationRun(runsPayload([mainRun, v0Run]), history(), WORKFLOW_ID, {
        preferredBranches: ["v0", "main"],
      }),
    ).toMatchObject({
      state: "selected",
      run: { id: v0RunId, branch: "v0", headSha: RELEVANT_SHA },
    });

    expect(
      selectPublicationRun(runsPayload([mainRun]), history(), WORKFLOW_ID, {
        preferredBranches: ["v0", "main"],
      }),
    ).toMatchObject({
      state: "selected",
      run: { id: mainRunId, branch: "main", headSha: RELEVANT_SHA },
    });

    expect(() =>
      selectPublicationRun(
        runsPayload([
          v0Run,
          workflowRun({
            id: secondV0RunId,
            head_branch: "v0",
            html_url: `${RUN_URL_ROOT}/${secondV0RunId}`,
          }),
          mainRun,
        ]),
        history(),
        WORKFLOW_ID,
        { preferredBranches: ["v0", "main"] },
      ),
    ).toThrow(/multiple trusted push/u);
  });

  it("rejects branch mutation when reconfirming a bound publication run", () => {
    expect(() => validateBoundRun(workflowRun({ head_branch: "v0" }), selectedRun())).toThrow(
      /changed while evidence was verified/u,
    );
  });

  it("prefers v0 when both v0 and main publish the required SHA, falls back to main, and rejects same-branch ambiguity", async () => {
    const v0RunId = RUN_ID + 20;
    const v0Run = workflowRun({
      id: v0RunId,
      head_branch: "v0",
      html_url: `${RUN_URL_ROOT}/${v0RunId}`,
    });
    const mainRun = workflowRun();
    const v0Jobs = successfulJobs(v0RunId);
    const bothResponses = [
      workflowMetadata(),
      runsPayload([v0Run]),
      runsPayload([mainRun]),
      { total_count: v0Jobs.length, jobs: v0Jobs },
      v0Run,
    ];
    const bothRequests: string[] = [];

    await expect(
      waitForBaseImagePublication({
        history: history(),
        branches: ["v0", "main"],
        request: async (requestPath) => {
          bothRequests.push(requestPath);
          return bothResponses.shift();
        },
        waitMs: 100,
        pollMs: 10,
      }),
    ).resolves.toEqual(
      selectedRun({
        id: v0RunId,
        branch: "v0",
        url: `${RUN_URL_ROOT}/${v0RunId}`,
      }),
    );
    expect(bothRequests).toEqual([
      "/repos/NVIDIA/NemoClaw/actions/workflows/base-image.yaml",
      "/repos/NVIDIA/NemoClaw/actions/workflows/base-image.yaml/runs?branch=v0&per_page=100&page=1",
      "/repos/NVIDIA/NemoClaw/actions/workflows/base-image.yaml/runs?branch=main&per_page=100&page=1",
      `/repos/NVIDIA/NemoClaw/actions/runs/${v0RunId}/attempts/1/jobs?per_page=100&page=1`,
      `/repos/NVIDIA/NemoClaw/actions/runs/${v0RunId}`,
    ]);

    const fallbackResponses = [
      workflowMetadata(),
      runsPayload([]),
      runsPayload([mainRun]),
      { total_count: 3, jobs: successfulJobs() },
      mainRun,
    ];
    await expect(
      waitForBaseImagePublication({
        history: history(),
        branches: ["v0", "main"],
        request: async () => fallbackResponses.shift(),
        waitMs: 100,
        pollMs: 10,
      }),
    ).resolves.toEqual(selectedRun());

    const ambiguousMainResponses = [
      workflowMetadata(),
      runsPayload([]),
      runsPayload([
        mainRun,
        workflowRun({ id: RUN_ID + 1, html_url: `${RUN_URL_ROOT}/${RUN_ID + 1}` }),
      ]),
    ];
    await expect(
      waitForBaseImagePublication({
        history: history(),
        branches: ["v0", "main"],
        request: async () => ambiguousMainResponses.shift(),
        waitMs: 100,
        pollMs: 10,
      }),
    ).rejects.toThrow(/multiple trusted push/u);

    const mismatchedBranchResponses = [workflowMetadata(), runsPayload([mainRun])];
    await expect(
      waitForBaseImagePublication({
        history: history(),
        branches: ["v0", "main"],
        request: async () => mismatchedBranchResponses.shift(),
        waitMs: 100,
        pollMs: 10,
      }),
    ).rejects.toThrow(/queried branch must be v0/u);
  });

  it.each(["main", "v0", "v1"])(
    "accepts a %s display URL when deleted metadata is allowed",
    (branch) => {
      expect(
        validateWorkflow(
          workflowMetadata({
            state: "deleted",
            html_url: `https://github.com/NVIDIA/NemoClaw/blob/${branch}/.github/workflows/base-image.yaml`,
          }),
          true,
        ),
      ).toBe(WORKFLOW_ID);
    },
  );

  it.each([
    undefined,
    null,
    1,
    "https://github.com/NVIDIA/NemoClaw/blob/untrusted/.github/workflows/base-image.yaml",
    "https://github.com/other/NemoClaw/blob/v1/.github/workflows/base-image.yaml",
    "https://github.com/NVIDIA/NemoClaw/blob/v1/.github/workflows/other.yaml",
  ])("rejects display URL %s even when deleted metadata is allowed", (htmlUrl) => {
    expect(() =>
      validateWorkflow(workflowMetadata({ state: "deleted", html_url: htmlUrl }), true),
    ).toThrow(/base-image workflow URL must be one of/u);
  });

  it("accepts default-branch workflow URLs across main, v0, and v1 without permitting v1 runs", () => {
    expect(
      validateWorkflow(
        workflowMetadata({
          html_url:
            "https://github.com/NVIDIA/NemoClaw/blob/main/.github/workflows/base-image.yaml",
        }),
      ),
    ).toBe(WORKFLOW_ID);
    expect(
      validateWorkflow(
        workflowMetadata({
          html_url: "https://github.com/NVIDIA/NemoClaw/blob/v0/.github/workflows/base-image.yaml",
        }),
      ),
    ).toBe(WORKFLOW_ID);
    expect(
      validateWorkflow(
        workflowMetadata({
          html_url: "https://github.com/NVIDIA/NemoClaw/blob/v1/.github/workflows/base-image.yaml",
        }),
      ),
    ).toBe(WORKFLOW_ID);

    expect(() =>
      validateWorkflow(
        workflowMetadata({
          html_url:
            "https://github.com/NVIDIA/NemoClaw/blob/untrusted/.github/workflows/base-image.yaml",
        }),
      ),
    ).toThrow(/base-image workflow URL must be one of/u);
    expect(() =>
      validateWorkflow(
        workflowMetadata({
          html_url: "https://github.com/other/NemoClaw/blob/v1/.github/workflows/base-image.yaml",
        }),
      ),
    ).toThrow(/base-image workflow URL must be one of/u);
    expect(() =>
      validateWorkflow(
        workflowMetadata({
          html_url: "https://github.com/NVIDIA/NemoClaw/blob/v1/.github/workflows/other.yaml",
        }),
      ),
    ).toThrow(/base-image workflow URL must be one of/u);

    expect(() =>
      selectPublicationRun(
        runsPayload([workflowRun({ head_branch: "v1" })]),
        history(),
        WORKFLOW_ID,
        { preferredBranches: ["v0", "main"] },
      ),
    ).toThrow(/branch must be v0 or main/u);
  });
});
