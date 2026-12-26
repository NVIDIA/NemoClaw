// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import { expect, it } from "vitest";
import YAML from "yaml";

import {
  expandPublicFixtureConsumers,
  readPublicFixtureConsumerWorkflow,
} from "../../../tools/e2e/public-fixture-consumer-workflow.mts";

const reference = "./.github/workflows/e2e-public-fixture-consumer.yaml";
const load = (filename: string) =>
  YAML.parse(fs.readFileSync(`.github/workflows/${filename}`, "utf8"));

it.each(["mcp-bridge", "openshell-credential-generation-window"])(
  "projects the local trusted-controller consumer while preserving selected job %s",
  (name) => {
    expect(readPublicFixtureConsumerWorkflow(reference)).toEqual(
      load("e2e-public-fixture-consumer.yaml"),
    );
    const original = load("e2e.yaml");
    const result = expandPublicFixtureConsumers(original);
    expect(result.errors).toEqual([]);
    expect(result.workflow.jobs[name].steps.length).toBeGreaterThan(0);
    expect(result.workflow.jobs[name].needs).toEqual(original.jobs[name].needs);
    expect(result.workflow.jobs[name].if).toBe(original.jobs[name].if);
    expect(result.workflow.jobs[name].strategy).toEqual(original.jobs[name].strategy);
    expect(original.jobs[name].uses).toBe(reference);
  },
);

it.each([
  "NVIDIA/NemoClaw/.github/workflows/e2e-public-fixture-consumer.yaml@" + "a".repeat(40),
  "./.github/workflows/other.yaml",
  "../.github/workflows/e2e-public-fixture-consumer.yaml",
  "./.github/workflows/e2e-public-fixture-consumer.yaml@main",
])("rejects a consumer outside the controller revision: %s", (untrusted) => {
  expect(() => readPublicFixtureConsumerWorkflow(untrusted)).toThrow(
    "public fixture consumer must use the local trusted-controller workflow",
  );
  const workflow = load("e2e.yaml");
  workflow.jobs["mcp-bridge"].uses = untrusted;
  expect(expandPublicFixtureConsumers(workflow).errors).toContain(
    "mcp-bridge must use the local trusted-controller public fixture consumer workflow",
  );
});

it.each([
  "public-fixture-plan",
  "provision-public-fixtures",
  "prepare-public-fixtures",
  "cleanup-public-fixtures",
])("rejects reactivation of retired job %s", (name) => {
  const workflow = load("e2e.yaml");
  workflow.jobs[name] = { "runs-on": "ubuntu-latest", steps: [] };
  expect(expandPublicFixtureConsumers(workflow).errors).toContain(
    "retired managed public fixture authority must remain absent",
  );
});

it.each(["PUBLIC_FIXTURE_SESSION_KEY", "PUBLIC_FIXTURE_KEY_MCP_OPENCLAW", "BREV_API_KEY"])(
  "rejects extra consumer credential %s",
  (name) => {
    const workflow = load("e2e.yaml");
    workflow.jobs["mcp-bridge"].secrets[name] = `\${{ secrets.${name} }}`;
    expect(expandPublicFixtureConsumers(workflow).errors).toContain(
      "mcp-bridge must pass only its reviewed Docker Hub credentials",
    );
  },
);

it("rejects a missing candidate provenance binding", () => {
  const consumer = load("e2e-public-fixture-consumer.yaml");
  delete consumer.env.NEMOCLAW_E2E_EXPECTED_SHA;
  expect(expandPublicFixtureConsumers(load("e2e.yaml"), consumer).errors).toContain(
    "fixture consumer workflow must preserve its reviewed global execution context",
  );
});

it.each(["workflow_sha", "package_openshell_sdk_artifact_name", "checkout_sha"])(
  "rejects changed consumer input authority %s",
  (name) => {
    const workflow = load("e2e.yaml");
    workflow.jobs["openshell-credential-generation-window"].with[name] = "untrusted";
    expect(expandPublicFixtureConsumers(workflow).errors).toContain(
      "openshell-credential-generation-window must preserve its reviewed reusable consumer inputs",
    );
  },
);

it("rejects restored relay input declarations", () => {
  const consumer = load("e2e-public-fixture-consumer.yaml");
  consumer.on.workflow_call.inputs.public_fixture_plan_lanes = { type: "string", required: true };
  expect(expandPublicFixtureConsumers(load("e2e.yaml"), consumer).errors).toContain(
    "fixture consumers must expose only their reviewed execution input interface",
  );
});

it.each([
  { "timeout-minutes": 120 },
  { if: "${{ always() }}" },
  { env: { BAD: "${{ needs.other.outputs.value }}" } },
])("rejects changed selection, deadline or dependency context: %j", (change) => {
  const consumer = load("e2e-public-fixture-consumer.yaml");
  Object.assign(consumer.jobs.mcp, change);
  expect(expandPublicFixtureConsumers(load("e2e.yaml"), consumer).errors).toContain(
    "fixture consumers must preserve job selection, budgets, and isolated dependency context",
  );
});

it.each([
  ".github/workflows/e2e-public-fixtures.yaml",
  ".github/workflows/e2e-public-fixture-canary.yaml",
  ".github/workflows/public-fixture-key-canary.yaml",
  ".github/actions/brev-public-fixtures/action.yaml",
  ".github/actions/unseal-public-fixture/action.yaml",
  "tools/e2e/brev-public-fixture.mts",
  "tools/e2e/brev-public-fixture-handoff.mts",
  "tools/e2e/brev-public-fixture-ownership.mts",
  "tools/e2e/public-fixture-key-canary.py",
  "test/e2e/fixtures/brev-public-tunnel.ts",
])("keeps the retired relay authority absent: %s", (filename) => {
  expect(fs.existsSync(filename)).toBe(false);
});
