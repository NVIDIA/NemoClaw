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
