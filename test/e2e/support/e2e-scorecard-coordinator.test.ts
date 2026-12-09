// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createRequire } from "node:module";

import { describe, expect, it, vi } from "vitest";

import type {
  ScorecardInput,
  ScorecardResult,
} from "../../../scripts/scorecard/coordinate-scorecard.mts";

import { readE2eOperationsWorkflow } from "../../../tools/e2e/operations-workflow-boundary.mts";

const require = createRequire(import.meta.url);
const coordinator = require("../../../scripts/scorecard/coordinate-scorecard.mts") as {
  buildScorecard: (input: ScorecardInput) => ScorecardResult;
  deriveRunMode: (
    eventName: string,
    rawJobs: string,
    rawTargets: string,
  ) => { runMode: string; isDispatch: boolean; isSelectiveDispatch: boolean };
  parseSelectors: (value: string) => string[];
  validateSlackData: (data: unknown) => boolean;
};

function coordinatorInput(overrides: Partial<ScorecardInput> = {}): ScorecardInput {
  return {
    eventName: "push",
    actor: "",
    serverUrl: "https://github.com",
    repo: { owner: "NVIDIA", repo: "NemoClaw" },
    runId: 123,
    rawJobs: "",
    rawTargets: "",
    rawExplicitOnly: "",
    needs: {},
    apiJobs: null,
    trace: { traceTimingLine: "Trace: none", traceSummaryLines: [] },
    today: "Jul 16",
    ...overrides,
  };
}

describe("scorecard coordinator selectors and run mode", () => {
  it("keeps only safe comma-separated selectors and drops the rest", () => {
    expect(coordinator.parseSelectors("cloud-onboard, bad selector!, live_1 ,")).toEqual([
      "cloud-onboard",
      "live_1",
    ]);
    expect(coordinator.parseSelectors("")).toEqual([]);
    expect(coordinator.parseSelectors("   ")).toEqual([]);
  });

  it("maps event and selectors to the main-push, full, and selective run modes", () => {
    expect(coordinator.deriveRunMode("push", "", "")).toEqual({
      runMode: "Main push",
      isDispatch: false,
      isSelectiveDispatch: false,
    });
    expect(coordinator.deriveRunMode("workflow_dispatch", "", "")).toEqual({
      runMode: "Manual full run",
      isDispatch: true,
      isSelectiveDispatch: false,
    });
    expect(coordinator.deriveRunMode("workflow_dispatch", "cloud-onboard", "")).toEqual({
      runMode: "Selective dispatch",
      isDispatch: true,
      isSelectiveDispatch: true,
    });
    expect(coordinator.deriveRunMode("workflow_dispatch", "", "hermes-slack").runMode).toBe(
      "Selective dispatch",
    );
  });
});

describe("scorecard coordinator assembly", () => {
  it.each([
    ["push", "", "daily", "🚀 V0 PUSH"],
    ["workflow_dispatch", "", "fullrun", "🛠 Manual full by octocat · v0"],
    ["workflow_dispatch", "cloud-onboard", "preview", "🛠 Selective by octocat · v0"],
  ])(
    "labels the originating branch on the %s %s Slack card",
    (eventName, rawJobs, channel, title) => {
      const { slackData } = coordinator.buildScorecard(
        coordinatorInput({ branch: "v0", actor: "octocat", eventName, rawJobs }),
      );
      expect(slackData.channel).toBe(channel);
      expect(slackData.payload.text).toContain(title);
      const blocks = slackData.payload.attachments[0].blocks;
      const context = blocks.find((block) => block.type === "context");
      expect(context?.elements).toContainEqual({ type: "mrkdwn", text: "*Branch:* v0" });
      const actions = blocks.find((block) => block.type === "actions");
      expect(actions?.elements[1]?.url).toBe(
        "https://github.com/NVIDIA/NemoClaw/actions/workflows/e2e.yaml?query=branch%3Av0",
      );
    },
  );

  it("routes a clean main-push run to the daily channel with a perfect summary", () => {
    const { scorecardData, slackData, summaryMarkdown } = coordinator.buildScorecard(
      coordinatorInput({
        needs: { "cloud-onboard": { result: "success" }, "report-to-pr": { result: "success" } },
        trace: {
          traceTimingLine: "Trace: cloud-onboard total 2.0s",
          traceSummaryLines: ["- phase"],
        },
      }),
    );

    expect(scorecardData.runMode).toBe("Main push");
    expect(scorecardData).toMatchObject({
      ran: 1,
      total: 1,
      success: 1,
      failure: 0,
      perfect: true,
    });
    expect(slackData.channel).toBe("daily");
    expect(slackData.payload.attachments[0].color).toBe("good");
    expect(summaryMarkdown).toContain("## 🌅 NemoClaw E2E Scorecard — Jul 16");
    expect(summaryMarkdown).toContain("**Run mode:** Main push");
    expect(summaryMarkdown).toContain("🎉 **All jobs passed!**");
    expect(summaryMarkdown).toContain("Trace: cloud-onboard total 2.0s");
    expect(summaryMarkdown).toContain(
      "🔗 [Full run details](https://github.com/NVIDIA/NemoClaw/actions/runs/123)",
    );
  });

  it("routes an opt-in selective dispatch to preview and renders requested selectors", () => {
    const { scorecardData, slackData, summaryMarkdown } = coordinator.buildScorecard(
      coordinatorInput({
        eventName: "workflow_dispatch",
        actor: "octocat",
        rawJobs: "cloud-onboard",
        apiJobs: [
          {
            name: "cloud-onboard",
            conclusion: "success",
            status: "completed",
            html_url: "https://github.com/NVIDIA/NemoClaw/actions/runs/123/job/1",
          },
          {
            name: "live (openclaw-nvidia)",
            conclusion: "failure",
            status: "completed",
            html_url: "https://github.com/NVIDIA/NemoClaw/actions/runs/123/job/2",
          },
        ],
      }),
    );

    expect(scorecardData.runMode).toBe("Selective dispatch");
    expect(scorecardData.isSelectiveDispatch).toBe(true);
    expect(scorecardData).toMatchObject({
      ran: 2,
      total: 2,
      success: 1,
      failure: 1,
      perfect: false,
    });
    expect(slackData.channel).toBe("preview");
    expect(slackData.payload.attachments[0].color).toBe("danger");
    expect(summaryMarkdown).toContain("**Requested jobs:** `cloud-onboard`");
    expect(summaryMarkdown).toContain(
      "  - [live (openclaw-nvidia)](https://github.com/NVIDIA/NemoClaw/actions/runs/123/job/2)",
    );
  });

  it("routes a manual full run to the fullrun channel", () => {
    const { slackData } = coordinator.buildScorecard(
      coordinatorInput({ eventName: "workflow_dispatch", actor: "octocat" }),
    );
    expect(slackData.channel).toBe("fullrun");
  });

  it("falls back to needs results when the jobs API is unavailable", () => {
    const { scorecardData } = coordinator.buildScorecard(
      coordinatorInput({
        needs: {
          "cloud-onboard": { result: "success" },
          "hermes-slack": { result: "failure" },
          "generate-matrix": { result: "success" },
        },
      }),
    );
    expect(scorecardData).toMatchObject({ total: 2, success: 1, failure: 1, perfect: false });
    expect(scorecardData.failedJobs).toEqual([{ name: "hermes-slack", url: null }]);
  });

  it("separates runner queue time from execution time without exposing runner labels", () => {
    const { summaryMarkdown } = coordinator.buildScorecard(
      coordinatorInput({
        apiJobs: [
          {
            completed_at: "2026-07-24T00:01:30Z",
            conclusion: "failure",
            created_at: "2026-07-24T00:00:00Z",
            labels: ["private-larger-runner-label"],
            name: "mcp-bridge",
            started_at: "2026-07-24T00:00:30Z",
            status: "completed",
          },
          {
            completed_at: "2026-07-24T00:00:25Z",
            conclusion: "success",
            created_at: "2026-07-24T00:00:00Z",
            labels: ["ubuntu-latest"],
            name: "cloud-onboard",
            started_at: "2026-07-24T00:00:05Z",
            status: "completed",
          },
          {
            completed_at: "2026-07-24T00:00:20Z",
            conclusion: "success",
            created_at: "invalid",
            labels: ["self-hosted", "ubuntu-latest", "Linux"],
            name: "manual-hardware-job",
            started_at: "2026-07-24T00:00:10Z",
            status: "completed",
          },
        ],
        rawExplicitOnly: "manual-hardware-job",
        rawJobs: "manual-hardware-job",
      }),
    );

    expect(summaryMarkdown).toContain("### Runner wait vs execution");
    expect(summaryMarkdown).toContain("| mcp-bridge | larger | failure | 30.0s | 60.0s |");
    expect(summaryMarkdown).toContain("| cloud-onboard | standard | success | 5.0s | 20.0s |");
    expect(summaryMarkdown).toContain("| manual-hardware-job | unknown | success | n/a | 10.0s |");
    expect(summaryMarkdown).not.toContain("private-larger-runner-label");
  });

  it("bounds the job timing table by combined queue and execution time", () => {
    const { summaryMarkdown } = coordinator.buildScorecard(
      coordinatorInput({
        apiJobs: Array.from({ length: 12 }, (_, index) => ({
          completed_at: new Date(
            Date.UTC(2026, 6, 24, 0, 0, index === 0 ? 21 : index + 1),
          ).toISOString(),
          conclusion: "success",
          created_at: "2026-07-24T00:00:00.000Z",
          labels: ["ubuntu-latest"],
          name: `job-${String(index + 1).padStart(2, "0")}`,
          started_at: index === 0 ? "2026-07-24T00:00:20.000Z" : "2026-07-24T00:00:00.000Z",
          status: "completed",
        })),
      }),
    );

    expect(summaryMarkdown).toContain("| job-01 | standard | success | 20.0s | 1.0s |");
    expect(summaryMarkdown).toContain("| job-12 | standard | success | 0.0s | 12.0s |");
    expect(summaryMarkdown).toContain("| job-04 | standard | success | 0.0s | 4.0s |");
    expect(summaryMarkdown).not.toContain("| job-03 |");
    expect(summaryMarkdown).not.toContain("| job-02 |");
  });
});

describe("scorecard coordinator Slack payload guard", () => {
  it("accepts a precomputed allowlisted channel and payload", () => {
    const { slackData } = coordinator.buildScorecard(coordinatorInput());
    expect(coordinator.validateSlackData(slackData)).toBe(true);
  });

  it("rejects an out-of-allowlist channel or malformed payload", () => {
    expect(coordinator.validateSlackData({ channel: "arbitrary", payload: {} })).toBe(false);
    expect(coordinator.validateSlackData({ channel: "daily" })).toBe(false);
    expect(coordinator.validateSlackData({ channel: "daily", payload: "text" })).toBe(false);
    expect(coordinator.validateSlackData(null)).toBe(false);
  });
});

describe("scorecard workflow Slack branch selection", () => {
  it.each([
    ['["main","v1"]', "main", true, false],
    ['["main","v1"]', "v0", false, false],
    ['["v0","v1"]', "v0", true, false],
    ['["v0","v1"]', "V0", false, false],
    ['["v0","v1"]', "v", false, false],
    ["[]", "v0", false, false],
    ["", "main", false, false],
    ['"main"', "main", false, true],
    ['["main",2]', "main", false, true],
    ["invalid", "main", false, true],
  ])("checks Slack branch list %s for %s", (branches, branch, enabled, warns) => {
    const step = readE2eOperationsWorkflow().jobs.scorecard.steps?.find(
      (candidate) => candidate.name === "Check Slack report branches",
    );
    expect(step?.with?.script).toEqual(expect.any(String));
    const warning = vi.fn();
    const result = new Function("process", "core", step?.with?.script as string)(
      { env: { REPORT_BRANCHES: branches, GITHUB_REF_NAME: branch } },
      { warning },
    );
    expect(result).toBe(enabled);
    expect(warning).toHaveBeenCalledTimes(warns ? 1 : 0);
  });
});
