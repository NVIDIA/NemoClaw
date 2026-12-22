// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { validateE2eWorkflow } from "../../../tools/e2e/workflow-boundary.mts";
import { readWorkflow } from "../../helpers/e2e-workflow-contract";

type E2eWorkflow = {
  env?: Record<string, string>;
  jobs: Record<
    string,
    {
      env?: Record<string, string>;
      steps: Array<{
        env?: Record<string, string>;
        id?: string;
        name?: string;
        run?: string;
        with?: Record<string, unknown>;
      }>;
    }
  >;
};

describe("trusted E2E planning boundary", () => {
  it.each([
    ["ref", "${{ inputs.checkout_sha }}"],
    ["repository", "${{ inputs.checkout_repository }}"],
    ["persist-credentials", true],
  ] as const)("rejects a trusted planner checkout with changed %s", (key, value) => {
    const workflow = readWorkflow() as E2eWorkflow;
    const checkout = workflow.jobs["generate-matrix"]!.steps.find(
      (step) => step.name === "Check out trusted E2E planner",
    )!;
    const validationError =
      "trusted E2E planner checkout must use the workflow commit without credentials";
    expect(validateE2eWorkflow(workflow)).not.toContain(validationError);

    checkout.with![key] = value;

    expect(validateE2eWorkflow(workflow)).toContain(validationError);
  });

  it("rejects candidate checkout before trusted planning finishes", () => {
    const workflow = readWorkflow() as E2eWorkflow;
    const steps = workflow.jobs["generate-matrix"]!.steps;
    const candidate = steps.find((step) => step.name === "Check out E2E candidate")!;
    const validationError =
      "trusted E2E planning must finish before candidate checkout and execution";
    expect(validateE2eWorkflow(workflow)).not.toContain(validationError);

    steps.splice(steps.indexOf(candidate), 1);
    steps.splice(
      steps.findIndex((step) => step.name === "Generate E2E target matrix"),
      0,
      candidate,
    );

    expect(validateE2eWorkflow(workflow)).toContain(validationError);
  });

  it("rejects an inference credential exposed to an unauthorized PR candidate", () => {
    const workflow = readWorkflow() as E2eWorkflow;
    const run = workflow.jobs.live!.steps.find((step) => step.name === "Run live E2E tests")!;
    const validationError =
      "live E2E step must guard NVIDIA_INFERENCE_API_KEY behind a trusted main run or an authorized NVIDIA-owned PR dispatch";

    expect(validateE2eWorkflow(workflow)).not.toContain(validationError);
    run.env!.NVIDIA_INFERENCE_API_KEY = "${{ secrets.NVIDIA_INFERENCE_API_KEY }}";

    expect(validateE2eWorkflow(workflow)).toContain(validationError);
  });

  it.each([
    "https://integrate.api.nvidia.com/v1",
    "${{ matrix.id == 'ubuntu-repo-cloud-langchain-deepagents-code' && 'https://openrouter.ai/api/v1/' || 'https://integrate.api.nvidia.com/v1' }}",
    "${{ matrix.id == 'ubuntu-repo-cloud-openclaw' && 'https://openrouter.ai/api/v1' || 'https://integrate.api.nvidia.com/v1' }}",
  ])(
    "rejects an inference endpoint that is not paired with its selected credential: %s",
    (endpoint) => {
      const workflow = readWorkflow() as E2eWorkflow;
      const validationError =
        "live E2E endpoint must select canonical OpenRouter only for the typed DCode target and NVIDIA for other targets";
      expect(validateE2eWorkflow(workflow)).toEqual([]);

      workflow.jobs.live!.env!.NEMOCLAW_ENDPOINT_URL = endpoint;

      expect(validateE2eWorkflow(workflow)).toContain(validationError);
    },
  );

  it("rejects falling back to the NVIDIA key when the DCode OpenRouter key is absent", () => {
    const workflow = readWorkflow() as E2eWorkflow;
    const run = workflow.jobs.live!.steps.find((step) => step.name === "Run live E2E tests")!;
    const validationError =
      "live E2E step must guard NVIDIA_INFERENCE_API_KEY behind a trusted main run or an authorized NVIDIA-owned PR dispatch";
    expect(validateE2eWorkflow(workflow)).toEqual([]);

    run.env!.NVIDIA_INFERENCE_API_KEY = run.env!.NVIDIA_INFERENCE_API_KEY!.replace(
      "secrets[matrix.id == 'ubuntu-repo-cloud-langchain-deepagents-code' && 'OPENROUTER_API_KEY' || 'NVIDIA_API_KEY']",
      "(matrix.id == 'ubuntu-repo-cloud-langchain-deepagents-code' && secrets.OPENROUTER_API_KEY || secrets.NVIDIA_API_KEY)",
    );

    expect(validateE2eWorkflow(workflow)).toContain(validationError);
  });

  describe.each(["workflow", "job", "step"] as const)("hosted %s environment", (scope) => {
    it.each([
      ["TAVILY_API_KEY", "${{ secrets.TAVILY_API_KEY }}"],
      ["TAVILY_API_KEY", ""],
      ["NEMOCLAW_E2E_TAVILY_AUTHENTICATED", "1"],
      ["NEMOCLAW_E2E_TAVILY_AUTHENTICATED", ""],
    ] as const)("rejects %s set to %j (#13082)", (key, value) => {
      const workflow = readWorkflow() as E2eWorkflow;
      const live = workflow.jobs.live!;
      const run = live.steps.find((step) => step.name === "Run live E2E tests")!;
      const environments = {
        workflow: (workflow.env ??= {}),
        job: (live.env ??= {}),
        step: (run.env ??= {}),
      };
      const env = environments[scope];
      const validationError =
        "hosted live E2E must not define TAVILY_API_KEY or NEMOCLAW_E2E_TAVILY_AUTHENTICATED";
      expect(validateE2eWorkflow(workflow)).toEqual([]);

      env[key] = value;

      expect(validateE2eWorkflow(workflow)).toContain(validationError);
    });
  });
});
