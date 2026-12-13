// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import YAML from "yaml";
import {
  validateBrevPublicFixtureJob,
  validateBrevPublicFixtureWorkflow,
} from "../../../tools/e2e/brev-public-fixture-workflow-boundary.mts";
import { REPO_ROOT } from "../fixtures/paths.ts";

const load = (name: string) =>
  YAML.parse(fs.readFileSync(path.join(REPO_ROOT, ".github/workflows", name), "utf8"));
const canonical = load("e2e.yaml");
const profile = load("e2e-standard-profile.yaml");
const controller = load("e2e-public-fixtures.yaml");
const scenarios = [
  { kind: "mcp" as const, job: canonical.jobs["mcp-bridge"] },
  { kind: "credential" as const, job: canonical.jobs["openshell-credential-generation-window"] },
  { kind: "anthropic" as const, job: profile.jobs.run },
];
it.each(scenarios)("accepts forwarding-only $kind candidate execution", ({ kind, job }) => {
  expect(validateBrevPublicFixtureJob(job, kind)).toEqual([]);
});
it.each(scenarios)("rejects $kind credentials on the candidate runner", ({ kind, job }) => {
  const changed = structuredClone(job);
  changed.env.BREV_API_KEY = "${{ secrets.BREV_API_KEY }}";
  expect(validateBrevPublicFixtureJob(changed, kind)).toContain(
    `${kind} must not run credentialed Brev control on the candidate runner`,
  );
});
it.each(scenarios)("rejects $kind decryption after candidate checkout", ({ kind, job }) => {
  const changed = structuredClone(job);
  const index = changed.steps.findIndex(
    (step: { name?: string }) => step.name === "Unseal only this lane's forwarding identity",
  );
  changed.steps.push(changed.steps.splice(index, 1)[0]);
  expect(validateBrevPublicFixtureJob(changed, kind)).toContain(
    `${kind} must unseal only its own forwarding identity before candidate checkout`,
  );
});
it.each(scenarios)("rejects $kind decryption with another lane's secret", ({ kind, job }) => {
  const changed = structuredClone(job);
  changed.steps.find(
    (step: { name?: string }) => step.name === "Unseal only this lane's forwarding identity",
  ).with.key = "${{ secrets.PUBLIC_FIXTURE_KEY_WRONG_LANE }}";
  expect(validateBrevPublicFixtureJob(changed, kind)).toContain(
    `${kind} must unseal only its own forwarding identity before candidate checkout`,
  );
});
it.each(scenarios)("rejects $kind consumer reruns without an attempt guard", ({ kind, job }) => {
  const changed = structuredClone(job);
  changed.steps.find(
    (step: { name?: string }) =>
      step.name === "Reject stale public fixture preparation on partial reruns",
  ).run = "true";
  expect(validateBrevPublicFixtureJob(changed, kind)).toContain(
    `${kind} must reject stale preparation before consumer setup`,
  );
});
it.each(scenarios)(
  "rejects $kind artifact lookup by candidate-controlled name",
  ({ kind, job }) => {
    const changed = structuredClone(job);
    changed.steps.find((step: { id?: string }) => step.id === "public_fixtures").with = {
      name: "candidate-state",
    };
    expect(validateBrevPublicFixtureJob(changed, kind)).toContain(
      `${kind} must restore only the trusted preparation artifact for Docker`,
    );
  },
);
it("accepts separate trusted preparation and cleanup jobs", () => {
  expect(validateBrevPublicFixtureWorkflow(canonical, controller)).toEqual([]);
});
it("rejects plaintext identities in public preparation artifacts", () => {
  const changed = structuredClone(controller);
  changed.jobs.control.steps.find((step: { id?: string }) => step.id === "state").with.path +=
    "\n${{ runner.temp }}/nemoclaw-public-fixtures/*/identity";
  expect(validateBrevPublicFixtureWorkflow(canonical, changed)).toContain(
    "fixture artifacts must contain sealed identities and consistent attempt metadata",
  );
});
it("rejects attempt metadata that differs from the prepared fixture name", () => {
  const changed = structuredClone(controller);
  changed.jobs.control.outputs.instance_attempt = "${{ github.run_attempt }}";
  expect(validateBrevPublicFixtureWorkflow(canonical, changed)).toContain(
    "fixture artifacts must contain sealed identities and consistent attempt metadata",
  );
});
it.each([
  [
    "untrusted eligibility",
    (workflow: typeof canonical) => {
      workflow.jobs["public-fixture-plan"].steps[0].env.ELIGIBLE = "true";
    },
  ],
  [
    "skippable cleanup",
    (workflow: typeof canonical) => {
      workflow.jobs["cleanup-public-fixtures"].if = "${{ success() }}";
    },
  ],
  [
    "mutable controller",
    (workflow: typeof canonical) => {
      workflow.jobs["prepare-public-fixtures"].uses =
        "./.github/workflows/e2e-public-fixtures.yaml";
    },
  ],
  [
    "missing cleanup dependency",
    (workflow: typeof canonical) => {
      workflow.jobs["cleanup-public-fixtures"].needs.pop();
    },
  ],
  [
    "missing qualification gate",
    (workflow: typeof canonical) => {
      delete workflow.jobs["relevant-e2e"].steps.find(
        (step: { name?: string }) => step.name === "Require every selected E2E result",
      ).env.NEEDS_JSON;
    },
  ],
] as const)("rejects %s", (_name, change) => {
  const changed = structuredClone(canonical);
  change(changed);
  expect(validateBrevPublicFixtureWorkflow(changed, controller)).not.toEqual([]);
});
it.each([
  [
    "reused runner",
    (workflow: typeof controller) => {
      workflow.jobs.control["runs-on"] = "self-hosted";
    },
  ],
  [
    "candidate checkout",
    (workflow: typeof controller) => {
      workflow.jobs.control.steps[0].with.ref = "${{ inputs.checkout_sha }}";
    },
  ],
  [
    "mutable preparation state",
    (workflow: typeof controller) => {
      workflow.jobs.control.steps.find(
        (step: { id?: string }) => step.id === "state",
      ).with.overwrite = true;
    },
  ],
  [
    "missing absence verification",
    (workflow: typeof controller) => {
      workflow.jobs.control.steps.find(
        (step: { name?: string }) => step.name === "Verify every selected fixture absence receipt",
      ).run = "true";
    },
  ],
] as const)("rejects %s in credentialed control", (_name, change) => {
  const changed = structuredClone(controller);
  change(changed);
  expect(validateBrevPublicFixtureWorkflow(canonical, changed)).not.toEqual([]);
});

it.each([
  {
    eligible: true,
    jobs: ["mcp-bridge"],
    providers: { "mcp-bridge": ["docker"] },
    catalogue: [],
    expected: ["mcp-openclaw", "mcp-hermes", "mcp-deepagents"],
  },
  {
    eligible: true,
    jobs: ["openshell-credential-generation-window"],
    providers: { "openshell-credential-generation-window": ["docker", "podman"] },
    catalogue: [],
    expected: ["credential"],
  },
  {
    eligible: true,
    jobs: [],
    providers: {},
    catalogue: [
      { id: "openclaw-compatible-anthropic-inference-switch", runtime_provider: "docker" },
    ],
    expected: ["anthropic"],
  },
  {
    eligible: false,
    jobs: ["mcp-bridge"],
    providers: { "mcp-bridge": ["docker"] },
    catalogue: [
      { id: "openclaw-compatible-anthropic-inference-switch", runtime_provider: "docker" },
    ],
    expected: [],
  },
  {
    eligible: true,
    jobs: ["mcp-bridge"],
    providers: { "mcp-bridge": ["podman"] },
    catalogue: [
      { id: "openclaw-compatible-anthropic-inference-switch", runtime_provider: "podman" },
    ],
    expected: [],
  },
])(
  "selects only authorized Docker fixtures: $expected",
  ({ eligible, jobs, providers, catalogue, expected }) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nc-fixture-plan-"));
    try {
      const output = path.join(directory, "output");
      const script = canonical.jobs["public-fixture-plan"].steps[0].run;
      execFileSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script], {
        env: {
          PATH: process.env.PATH,
          ELIGIBLE: String(eligible),
          SELECTED_JOBS: JSON.stringify(jobs),
          RUNTIME_PROVIDERS: JSON.stringify(providers),
          STANDARD_MATRIX: JSON.stringify(catalogue),
          GITHUB_OUTPUT: output,
        },
        timeout: 5_000,
        killSignal: "SIGKILL",
      });
      expect(JSON.parse(fs.readFileSync(output, "utf8").trim().slice("lanes=".length))).toEqual(
        expected,
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);
