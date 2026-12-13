// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import YAML from "yaml";
import { validateBrevPublicFixtureJob } from "../../../tools/e2e/brev-public-fixture-workflow-boundary.mts";
import { validateStandardProfileWorkflowBoundary } from "../../../tools/e2e/standard-profile-workflow-boundary.mts";
import { REPO_ROOT } from "../fixtures/paths.ts";

const canonical = YAML.parse(
  fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/e2e.yaml"), "utf8"),
);
const profile = YAML.parse(
  fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/e2e-standard-profile.yaml"), "utf8"),
);
const scenarios = [
  { kind: "mcp" as const, job: canonical.jobs["mcp-bridge"] },
  { kind: "credential" as const, job: canonical.jobs["openshell-credential-generation-window"] },
  { kind: "anthropic" as const, job: profile.jobs.run },
];

it.each(scenarios)(
  "accepts the shipped $kind resource and credential boundary",
  ({ kind, job }) => {
    expect(validateBrevPublicFixtureJob(job, kind)).toEqual([]);
  },
);
it.each(scenarios)("rejects $kind setup that admits untrusted runs", ({ kind, job }) => {
  const changed = structuredClone(job);
  changed.steps.find((step: { id?: string }) => step.id === "public_fixtures").if =
    "${{ always() }}";
  expect(validateBrevPublicFixtureJob(changed, kind)).toContain(
    `${kind} must restrict public fixture creation to trusted Docker runs`,
  );
});
it.each(scenarios)("rejects $kind cleanup that can skip a failed setup", ({ kind, job }) => {
  const changed = structuredClone(job);
  changed.steps.find(
    (step: { name?: string }) => step.name === "Remove managed public HTTPS fixtures",
  ).if = "${{ success() }}";
  expect(validateBrevPublicFixtureJob(changed, kind)).toContain(
    `${kind} must always reconcile attempted public fixture creation`,
  );
});
it.each(scenarios)("rejects $kind setup that loads mutable candidate code", ({ kind, job }) => {
  const changed = structuredClone(job);
  changed.steps.find((step: { id?: string }) => step.id === "public_fixtures").uses =
    "./.github/actions/brev-public-fixtures";
  expect(validateBrevPublicFixtureJob(changed, kind)).toContain(
    `${kind} must pin the same trusted public fixture action for setup and cleanup`,
  );
});
it.each(scenarios)("rejects $kind setup with altered VM ownership", ({ kind, job }) => {
  const changed = structuredClone(job);
  changed.steps.find((step: { id?: string }) => step.id === "public_fixtures").with[
    "instance-name"
  ] = "someone-else";
  expect(validateBrevPublicFixtureJob(changed, kind)).toContain(
    `${kind} must preserve owned public fixture prepare inputs and failures`,
  );
});
it.each(scenarios)("rejects $kind API credentials in candidate environment", ({ kind, job }) => {
  const changed = structuredClone(job);
  changed.env.BREV_API_KEY = "${{ secrets.BREV_API_KEY }}";
  expect(validateBrevPublicFixtureJob(changed, kind)).toContain(
    `${kind} must confine Brev credentials to trusted setup and cleanup`,
  );
});
it.each(scenarios)("rejects $kind cleanup that discards its absence receipt", ({ kind, job }) => {
  const changed = structuredClone(job);
  changed.steps.find(
    (step: { name?: string }) => step.name === "Retain managed public fixture cleanup evidence",
  ).run = "true";
  expect(validateBrevPublicFixtureJob(changed, kind)).toContain(
    `${kind} must retain cleanup evidence after the product test and owned VM removal`,
  );
});
it.each(["BREV_API_KEY", "BREV_ORG_ID"])("rejects an unguarded catalogue %s", (name) => {
  const changed = structuredClone(canonical);
  changed.jobs["catalogue-standard"].secrets[name] = "${{ secrets." + name + " }}";
  expect(validateStandardProfileWorkflowBoundary(changed)).not.toEqual([]);
});
