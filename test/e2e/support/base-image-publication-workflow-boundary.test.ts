// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  type OperationsWorkflow,
  validateBaseImagePublicationGate,
} from "../../../tools/e2e/operations-workflow-boundary.mts";
import { readWorkflow } from "../../helpers/e2e-workflow-contract";

type MutableStep = {
  env?: Record<string, unknown>;
  if?: string;
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
};

type MutableJob = Record<string, unknown> & {
  env?: Record<string, unknown>;
  needs?: unknown;
  outputs?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
  steps?: MutableStep[];
  with?: Record<string, unknown>;
};

type MutableWorkflow = {
  jobs: Record<string, MutableJob>;
};

function workflow(): MutableWorkflow {
  return structuredClone(readWorkflow()) as MutableWorkflow;
}

function validate(value: MutableWorkflow): string[] {
  return validateBaseImagePublicationGate(value as unknown as OperationsWorkflow);
}

function required<T>(value: T | undefined, message: string): T {
  return (
    value ??
    (() => {
      throw new Error(message);
    })()
  );
}

function gateSteps(value: MutableWorkflow): MutableStep[] {
  return required(
    value.jobs["base-image-publication"]?.steps,
    "base-image-publication test fixture is missing steps",
  );
}

function gateStep(value: MutableWorkflow, name: string): MutableStep {
  return required(
    gateSteps(value).find((step) => step.name === name),
    `base-image-publication test fixture is missing step ${name}`,
  );
}

function runClassifier(environment: {
  baseSha?: string;
  checkoutSha: string;
  eventName: string;
  prBaseRef?: string;
  ref: string;
  repository: string;
  workflowSha?: string;
}): { output: string; status: number | null } {
  const source = required(
    gateSteps(workflow())[0]?.run,
    "publication classifier fixture is missing its script",
  );
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-publication-mode-"));
  const outputPath = path.join(directory, "github-output");
  try {
    const result = spawnSync("/bin/bash", ["-c", source], {
      encoding: "utf8",
      env: {
        BASE_SHA: environment.baseSha ?? "b".repeat(40),
        CHECKOUT_SHA: environment.checkoutSha,
        EVENT_NAME: environment.eventName,
        GITHUB_OUTPUT: outputPath,
        PR_BASE_REF: environment.prBaseRef ?? (environment.checkoutSha ? "main" : ""),
        REF: environment.ref,
        REPOSITORY: environment.repository,
        WORKFLOW_SHA: environment.workflowSha ?? "c".repeat(40),
      },
    });
    return {
      output: fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : "",
      status: result.status,
    };
  } finally {
    fs.rmSync(directory, { force: true, recursive: true });
  }
}

describe("base-image publication workflow boundary (#7372)", () => {
  it.each([
    ["main push", "push", "", "3000"],
    ["manual main", "workflow_dispatch", "", "3000"],
    ["manual PR", "workflow_dispatch", "a".repeat(40), "300"],
  ])("gives %s its publication wait budget", (_case, eventName, checkoutSha, waitSeconds) => {
    const classification = runClassifier({
      checkoutSha,
      eventName,
      ref: checkoutSha ? "refs/heads/candidate" : "refs/heads/main",
      repository: "NVIDIA/NemoClaw",
    });
    expect(classification.status).toBe(0);
    const mode = Object.fromEntries(
      classification.output
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
    const source = required(
      gateStep(workflow(), "Select base and optional managed-image publication").run,
      "publication selection fixture is missing its script",
    );
    const result = spawnSync("/bin/bash", ["-c", `node() { printf '%s\\n' "$@"; }\n${source}`], {
      encoding: "utf8",
      env: {
        EXPECTED_SHA: mode.expected_sha,
        PUBLICATION_HISTORY_ALLOW_NON_HEAD: mode.allow_non_head,
        PUBLICATION_REF: mode.publication_ref,
        SELECT_NEAREST_SUCCESSFUL_PUBLICATION: mode.select_nearest_successful,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "--no-warnings",
      "tools/e2e/base-image-publication.mts",
      "--wait-seconds",
      waitSeconds,
      "--poll-seconds",
      "30",
    ]);
  });

  it("keeps Launchable off the base-image publication critical path", () => {
    const value = workflow();

    expect(validate(value)).toEqual([]);
  });

  it.each([
    [
      "push to main",
      "push",
      "",
      "refs/heads/main",
      "",
      "0",
      "c".repeat(40),
      "refs/heads/main",
      "0",
    ],
    ["push to v0", "push", "", "refs/heads/v0", "", "0", "c".repeat(40), "refs/heads/v0", "0"],
    [
      "manual main",
      "workflow_dispatch",
      "",
      "refs/heads/main",
      "",
      "0",
      "c".repeat(40),
      "refs/heads/main",
      "1",
    ],
    [
      "manual v0",
      "workflow_dispatch",
      "",
      "refs/heads/v0",
      "",
      "0",
      "c".repeat(40),
      "refs/heads/v0",
      "1",
    ],
    [
      "controller-selected PR targeting main from candidate branch",
      "workflow_dispatch",
      "a".repeat(40),
      "refs/heads/candidate",
      "main",
      "1",
      "b".repeat(40),
      "refs/heads/main",
      "1",
    ],
    [
      "controller-selected PR targeting v0 from main branch",
      "workflow_dispatch",
      "a".repeat(40),
      "refs/heads/main",
      "v0",
      "1",
      "b".repeat(40),
      "refs/heads/v0",
      "1",
    ],
    [
      "controller-selected PR targeting main from v0 branch",
      "workflow_dispatch",
      "a".repeat(40),
      "refs/heads/v0",
      "main",
      "1",
      "b".repeat(40),
      "refs/heads/main",
      "1",
    ],
    [
      "pinned a4f9b59 diagnostic",
      "workflow_dispatch",
      "a4f9b59aa64f88532a3e64e949dd1b4068aa1f1e",
      "refs/heads/candidate",
      "main",
      "1",
      "b".repeat(40),
      "refs/heads/main",
      "1",
    ],
  ])(
    "classifies %s without executing untrusted code (#7372)",
    (
      _case,
      eventName,
      checkoutSha,
      ref,
      prBaseRef,
      allowNonHead,
      expectedSha,
      publicationRef,
      selectNearest,
    ) => {
      expect(
        runClassifier({
          checkoutSha,
          eventName,
          prBaseRef,
          ref,
          repository: "NVIDIA/NemoClaw",
        }),
      ).toEqual({
        output: `allow_non_head=${allowNonHead}\nexpected_sha=${expectedSha}\npublication_ref=${publicationRef}\nselect_nearest_successful=${selectNearest}\n`,
        status: 0,
      });
    },
  );

  it.each([
    ["a fork", "push", "", "refs/heads/main", "attacker/NemoClaw", ""],
    ["a non-main ref", "push", "", "refs/heads/release", "NVIDIA/NemoClaw", ""],
    ["an unexpected event", "pull_request", "", "refs/heads/main", "NVIDIA/NemoClaw", ""],
    [
      "a push with a controller checkout",
      "push",
      "a".repeat(40),
      "refs/heads/main",
      "NVIDIA/NemoClaw",
      "main",
    ],
    [
      "a controller PR dispatch without an authenticated PR base branch",
      "workflow_dispatch",
      "a".repeat(40),
      "refs/heads/main",
      "NVIDIA/NemoClaw",
      "",
    ],
    [
      "a controller PR dispatch with an unsupported PR base branch",
      "workflow_dispatch",
      "a".repeat(40),
      "refs/heads/main",
      "NVIDIA/NemoClaw",
      "release",
    ],
  ])(
    "rejects %s instead of skipping the gate (#7372)",
    (_case, eventName, checkoutSha, ref, repository, prBaseRef) => {
      expect(runClassifier({ checkoutSha, eventName, prBaseRef, ref, repository }).status).not.toBe(
        0,
      );
    },
  );

  const mutations: Array<[string, (value: MutableWorkflow) => void]> = [
    ["runner size", (value) => (value.jobs["base-image-publication"]["runs-on"] = "self-hosted")],
    ["timeout", (value) => (value.jobs["base-image-publication"]["timeout-minutes"] = 60)],
    [
      "permissions",
      (value) => {
        value.jobs["base-image-publication"].permissions!.actions = "write";
      },
    ],
    [
      "failure tolerance",
      (value) => (value.jobs["base-image-publication"]["continue-on-error"] = true),
    ],
    [
      "classifier context",
      (value) => {
        gateSteps(value)[0].env!.REPOSITORY = "${{ github.actor }}";
      },
    ],
    [
      "classifier outcome",
      (value) => {
        gateSteps(value)[0].run = gateSteps(value)[0].run!.replace(
          "select_nearest_successful=0",
          "select_nearest_successful=1",
        );
      },
    ],
    ["checkout condition", (value) => (gateSteps(value)[1].if = "${{ always() }}")],
    ["checkout pin", (value) => (gateSteps(value)[1].uses = "actions/checkout@v6")],
    [
      "candidate checkout ref",
      (value) => (gateSteps(value)[1].with!.ref = "${{ inputs.checkout_sha }}"),
    ],
    ["checkout history", (value) => (gateSteps(value)[1].with!["fetch-depth"] = 1)],
    ["checkout credentials", (value) => (gateSteps(value)[1].with!["persist-credentials"] = true)],
    ["Node condition", (value) => (gateSteps(value)[2].if = "${{ always() }}")],
    ["Node pin", (value) => (gateSteps(value)[2].uses = "actions/setup-node@v6")],
    ["Node dependency cache", (value) => (gateSteps(value)[2].with!.cache = "npm")],
    [
      "verifier condition",
      (value) =>
        (gateStep(value, "Select base and optional managed-image publication").if =
          "${{ always() }}"),
    ],
    [
      "base publication selection condition",
      (value) =>
        (gateStep(value, "Select base and optional managed-image publication").if = "${{ false }}"),
    ],
    [
      "base contract download condition",
      (value) =>
        (gateStep(value, "Download immutable Deep Agents Code base contract").if = "${{ false }}"),
    ],
    [
      "base contract validation condition",
      (value) => (gateStep(value, "Validate immutable Deep Agents Code base").if = "${{ false }}"),
    ],
    [
      "verifier token",
      (value) =>
        (gateStep(value, "Select base and optional managed-image publication").env!.GITHUB_TOKEN =
          "${{ secrets.TOKEN }}"),
    ],
    [
      "verifier SHA",
      (value) =>
        (gateStep(value, "Select base and optional managed-image publication").env!.EXPECTED_SHA =
          "${{ inputs.checkout_sha }}"),
    ],
    [
      "managed-image publication requirement",
      (value) =>
        (gateStep(value, "Select base and optional managed-image publication").env![
          "REQUIRE_MANAGED_IMAGE_PUBLICATION"
        ] = "0"),
    ],
    [
      "verifier command",
      (value) => {
        gateStep(value, "Select base and optional managed-image publication").run =
          "node tools/e2e/base-image-publication.mts";
      },
    ],
    [
      "contract download command",
      (value) =>
        (gateStep(value, "Download immutable Deep Agents Code base contract").run =
          "node unreviewed.mts"),
    ],
    [
      "contract run binding",
      (value) =>
        (gateStep(value, "Download immutable Deep Agents Code base contract").env![
          "PUBLICATION_RUN_ID"
        ] = "${{ github.run_id }}"),
    ],
    [
      "contract validation",
      (value) =>
        (gateStep(value, "Validate immutable Deep Agents Code base").run =
          "node tools/e2e/dcode-base-image-contract.mts contract.json"),
    ],
    ["step count", (value) => gateSteps(value).push({ name: "Unreviewed step", run: "true" })],
    [
      "matrix publication dependency",
      (value) => (value.jobs["generate-matrix"].needs = ["base-image-publication"]),
    ],
    ["live publication dependency", (value) => (value.jobs.live.needs = ["generate-matrix"])],
    [
      "live SDK dependency",
      (value) => (value.jobs.live.needs = ["base-image-publication", "generate-matrix"]),
    ],
    [
      "live SDK download",
      (value) => {
        value.jobs.live.steps = value.jobs.live.steps!.filter(
          (step) => step.name !== "Download reviewed OpenShell SDK archive",
        );
      },
    ],
    [
      "live SDK artifact identity",
      (value) => {
        value.jobs.live.steps!.find(
          (step) => step.name === "Download reviewed OpenShell SDK archive",
        )!.with!.name = "unreviewed-sdk";
      },
    ],
    [
      "live conditional SDK install",
      (value) => {
        value.jobs.live.steps!.find(
          (step) =>
            step.name === "Install reviewed OpenShell SDK archive without package credentials",
        )!.if = "false";
      },
    ],
    [
      "live SDK install ordering",
      (value) => {
        const steps = value.jobs.live.steps!;
        const index = steps.findIndex(
          (step) =>
            step.name === "Install reviewed OpenShell SDK archive without package credentials",
        );
        steps.push(...steps.splice(index, 1));
      },
    ],
    [
      "live managed-image revision",
      (value) => (value.jobs.live.env!.E2E_MANAGED_IMAGE_REVISION = "${{ github.sha }}"),
    ],
    [
      "catalogue managed-image revision",
      (value) =>
        (value.jobs["catalogue-nvidia-inference"].with!.managed_image_revision =
          "${{ inputs.checkout_sha }}"),
    ],
    [
      "catalogue publication dependency",
      (value) => (value.jobs["catalogue-nvidia-inference"].needs = ["generate-matrix"]),
    ],
    [
      "cloud-onboard publication dependency",
      (value) => (value.jobs["cloud-onboard"].needs = ["generate-matrix"]),
    ],
    [
      "cloud-onboard managed-image revision",
      (value) =>
        (value.jobs["cloud-onboard"].env!.E2E_MANAGED_IMAGE_REVISION = "${{ github.sha }}"),
    ],
    [
      "Launchable publication dependency",
      (value) =>
        (value.jobs["staging-brev-launchable"].needs = [
          "base-image-publication",
          "generate-matrix",
        ]),
    ],
    [
      "Launchable identity publication dependency",
      (value) =>
        (value.jobs["staging-brev-launchable-identity"].needs = [
          "base-image-publication",
          "generate-matrix",
        ]),
    ],
    [
      "matrix base output",
      (value) => {
        (value.jobs["generate-matrix"].outputs as Record<string, unknown>).dcode_base_ref =
          "${{ inputs.base_ref }}";
      },
    ],
    [
      "matrix PR base branch output",
      (value) => {
        (value.jobs["generate-matrix"].outputs as Record<string, unknown>).pr_base_ref =
          "${{ inputs.base_ref }}";
      },
    ],
    [
      "publication ref expression",
      (value) => {
        gateStep(value, "Select base and optional managed-image publication").env!.PUBLICATION_REF =
          "${{ github.ref }}";
      },
    ],
    [
      "candidate catalog base branch",
      (value) => {
        gateStep(value, "Resolve exact PR managed-image publication").env!.PR_BASE_REF =
          "${{ github.ref_name }}";
      },
    ],
    [
      "live mutable base",
      (value) => {
        value.jobs.live.env!.NEMOCLAW_LANGCHAIN_DEEPAGENTS_CODE_SANDBOX_BASE_IMAGE_REF =
          "ghcr.io/nvidia/nemoclaw/langchain-deepagents-code-sandbox-base:latest";
      },
    ],
    [
      "live base evidence ordering",
      (value) => {
        const steps = value.jobs.live.steps!;
        const evidence = steps.find(
          (step) => step.name === "Record immutable Deep Agents Code base evidence",
        )!;
        steps.splice(steps.indexOf(evidence), 1);
        steps.push(evidence);
      },
    ],
    [
      "live base evidence upload",
      (value) => {
        const upload = value.jobs.live.steps!.find((step) => step.name === "Upload E2E artifacts")!;
        upload.with!.path = String(upload.with!.path).replace(
          "e2e-artifacts/live/${{ matrix.id }}/dcode-base-image.json\n",
          "",
        );
      },
    ],
  ];

  it.each(mutations)("rejects %s drift (#7372)", (_case, mutate) => {
    const value = workflow();
    mutate(value);
    expect(validate(value)).not.toEqual([]);
  });

  it.each(["main", "v0"] as const)(
    "emits authenticated PR base branch %s from candidate_authorization",
    (baseRef) => {
      const authStep = required(
        workflow().jobs["generate-matrix"]?.steps?.find(
          (step) => step.name === "Authenticate manual PR dispatch",
        ),
        "Authenticate manual PR dispatch step is missing",
      );
      const headSha = "a".repeat(40);
      const baseSha = "b".repeat(40);
      const workflowSha = "c".repeat(40);
      const prefix = [
        "curl() {",
        '  case "${@: -1}" in',
        `    *pulls/42) printf '%s' '{"state":"open","head":{"repo":{"full_name":"NVIDIA/NemoClaw","owner":{"login":"NVIDIA","type":"Organization"}},"sha":"${headSha}"},"base":{"repo":{"full_name":"NVIDIA/NemoClaw"},"ref":"${baseRef}","sha":"${baseSha}"}}' ;;`,
        "    *) return 1 ;;",
        "  esac",
        "}",
      ].join("\n");
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-pr-base-ref-"));
      const outputPath = path.join(directory, "github-output");
      try {
        const result = spawnSync("/bin/bash", ["-c", `${prefix}\n${authStep.run}`], {
          encoding: "utf8",
          env: {
            BASE_SHA: baseSha,
            CHECKOUT_REPOSITORY: "NVIDIA/NemoClaw",
            CHECKOUT_SHA: headSha,
            EXPECTED_WORKFLOW_SHA: workflowSha,
            GITHUB_OUTPUT: outputPath,
            GITHUB_REPOSITORY: "NVIDIA/NemoClaw",
            GITHUB_TOKEN: "token",
            INCLUDE_LAUNCHABLE: "false",
            JOBS: "",
            PR_NUMBER: "42",
            TARGETS: "",
            WORKFLOW_EVENT: "workflow_dispatch",
            WORKFLOW_REF: "refs/heads/main",
            WORKFLOW_SHA: workflowSha,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(fs.readFileSync(outputPath, "utf8")).toBe(
          `base_ref=${baseRef}\nnvidia_owned=true\n`,
        );
      } finally {
        fs.rmSync(directory, { force: true, recursive: true });
      }
    },
  );
});
