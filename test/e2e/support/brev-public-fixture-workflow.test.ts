// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  expandPublicFixtureConsumers,
  readPinnedFixtureWorkflow,
} from "../../../tools/e2e/public-fixture-consumer-workflow.mts";
import { execFileSync, spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { validateE2eOperationsWorkflow } from "../../../tools/e2e/operations-workflow-boundary.mts";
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
const canonical = expandPublicFixtureConsumers(load("e2e.yaml")).workflow;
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

function evaluate(source: string, context: Record<string, unknown>): unknown {
  return runInNewContext(
    source.slice(3, -2).replace(/needs\.([a-zA-Z0-9_-]+)/gu, 'needs["$1"]'),
    {
      always: () => true,
      cancelled: () => false,
      contains: (items: unknown[], item: unknown) => items.includes(item),
      fromJSON: JSON.parse,
      format: (pattern: string, value: string) => pattern.replace("{0}", value),
      ...context,
    },
    { timeout: 1_000 },
  );
}
it.each(
  (["mcp", "credential", "anthropic"] as const).flatMap((kind) =>
    ["success", "failure"].flatMap((planResult) =>
      ["docker", "podman"].map((runtime_provider) => ({ kind, planResult, runtime_provider })),
    ),
  ),
)(
  "preserves $kind/$runtime_provider coverage after preparation failure ($planResult)",
  ({ kind, planResult, runtime_provider }) => {
    const parent =
      canonical.jobs[
        kind === "mcp"
          ? "mcp-bridge"
          : kind === "credential"
            ? "openshell-credential-generation-window"
            : "catalogue-standard"
      ];
    const consumer = kind === "anthropic" ? profile.jobs.run : parent;
    const guard = consumer.steps.find(
      (step: { name?: string }) =>
        step.name === "Require managed public fixture preparation for this row",
    );
    const needs = {
      "base-image-publication": { result: "success" },
      "package-openshell-sdk": { result: "success" },
      "generate-matrix": {
        result: "success",
        outputs: {
          selected_jobs: '["mcp-bridge","openshell-credential-generation-window"]',
          catalogue_standard_matrix: '[{"id":"selected"}]',
        },
      },
      "public-fixture-plan": {
        result: planResult,
        outputs: { lanes: '["mcp-openclaw","credential","anthropic"]' },
      },
      "prepare-public-fixtures": { result: "failure", outputs: { artifact_id: "123" } },
    };
    expect(evaluate(parent.if, { needs })).toBe(true);
    const context = {
      needs,
      matrix: {
        agent: "openclaw",
        runtime_provider,
        id: "openclaw-compatible-anthropic-inference-switch",
      },
    };
    const inputs = {
      public_fixture_required:
        kind === "anthropic" && evaluate(parent.with.public_fixture_required, context),
      public_fixture_ready: false,
    };
    expect(evaluate(guard.if, { ...context, inputs })).toBe(runtime_provider === "docker");
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", guard.run],
      {
        encoding: "utf8",
        timeout: 2_000,
        env: { PATH: process.env.PATH, FIXTURE_PREPARED: "false", FIXTURE_ARTIFACT_ID: "123" },
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Managed fixture preparation failed for this row");
  },
);
it("leaves unrelated catalogue rows independent of managed fixture failure", () => {
  expect(
    evaluate(canonical.jobs["catalogue-standard"].with.public_fixture_required, {
      needs: { "public-fixture-plan": { result: "failure" } },
      matrix: { id: "unrelated", runtime_provider: "docker" },
    }),
  ).toBe(false);
});
it.each(["legacy cloudflared", "await prepareBrevPublicTunnel("])(
  "selects comparison fixtures from the fetched source capability: %s",
  (source) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nc-fixture-capability-"));
    try {
      const output = path.join(directory, "output");
      const setup = `globalThis.fetch = async (url, options) => { if (!url.endsWith('ref=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') || options.method !== 'GET' || options.headers.Authorization !== 'Bearer READ_ONLY_TOKEN') throw new Error('Invalid capability request'); return new Response(JSON.stringify({type:'file',encoding:'base64',content:Buffer.from(process.env.CAPABILITY_SOURCE).toString('base64')})); };`;
      const script = canonical.jobs["public-fixture-plan"].steps[0].run.replace(
        "import fs from 'node:fs';",
        "import fs from 'node:fs';\n" + setup,
      );
      execFileSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script], {
        timeout: 5_000,
        env: {
          PATH: process.env.PATH,
          ELIGIBLE: "true",
          SELECTED_JOBS: '["mcp-bridge"]',
          RUNTIME_PROVIDERS: '{"mcp-bridge":["docker"]}',
          STANDARD_MATRIX: "[]",
          SOURCE_REVISION: "a".repeat(40),
          SOURCE_TOKEN: "READ_ONLY_TOKEN",
          CAPABILITY_SOURCE: source,
          GITHUB_OUTPUT: output,
        },
      });
      expect(JSON.parse(fs.readFileSync(output, "utf8").trim().slice("lanes=".length))).toEqual(
        source.startsWith("await") ? ["mcp-openclaw", "mcp-hermes", "mcp-deepagents"] : [],
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);
it("rejects replacing the reviewed capability GET with a write", () => {
  const changed = structuredClone(canonical);
  changed.jobs["public-fixture-plan"].steps[0].run = changed.jobs[
    "public-fixture-plan"
  ].steps[0].run.replace("method: 'GET'", "method: 'POST'");
  expect(validateE2eOperationsWorkflow(changed)).toContain(
    "public-fixture-plan must not use unvalidated generic write surfaces",
  );
});
it.each(scenarios)("rejects $kind removal of the managed-row preparation gate", ({ kind, job }) => {
  const changed = structuredClone(job);
  changed.steps = changed.steps.filter(
    (step: { name?: string }) =>
      step.name !== "Require managed public fixture preparation for this row",
  );
  expect(validateBrevPublicFixtureJob(changed, kind)).toContain(
    `${kind} must fail only its managed row when preparation is unavailable`,
  );
});
it("rejects cleanup that disables authenticated lost-state recovery", () => {
  const changed = structuredClone(controller);
  changed.jobs.control.steps.find(
    (step: { name?: string }) => step.name === "Reconcile credential public fixtures",
  ).with.operation = "cleanup";
  expect(validateBrevPublicFixtureWorkflow(canonical, changed)).toContain(
    "credential must recover owned VMs when preparation state is unavailable",
  );
});

it.each(
  scenarios.flatMap((scenario) => [
    { ...scenario, ready: "true", artifact: "123", expected: 0 },
    { ...scenario, ready: "true", artifact: "", expected: 1 },
    { ...scenario, ready: "false", artifact: "123", expected: 1 },
  ]),
)(
  "requires readiness and an artifact for $kind: $ready/$artifact",
  ({ job, ready, artifact, expected }) => {
    const guard = job.steps.find(
      (step: { name?: string }) =>
        step.name === "Require managed public fixture preparation for this row",
    );
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", guard.run],
      {
        encoding: "utf8",
        timeout: 2_000,
        env: { PATH: process.env.PATH, FIXTURE_PREPARED: ready, FIXTURE_ARTIFACT_ID: artifact },
      },
    );
    expect(result.status).toBe(expected);
  },
);
it.each(["mcp", "credential"] as const)(
  "keeps the %s comparison fallback when no managed lanes are selected",
  (kind) => {
    const parent =
      canonical.jobs[kind === "mcp" ? "mcp-bridge" : "openshell-credential-generation-window"];
    const guard = parent.steps.find(
      (step: { name?: string }) =>
        step.name === "Require managed public fixture preparation for this row",
    );
    expect(
      evaluate(guard.if, {
        matrix: { agent: "openclaw", runtime_provider: "docker" },
        needs: { "public-fixture-plan": { result: "success", outputs: { lanes: "[]" } } },
      }),
    ).toBe(false);
  },
);

it.each([403, 200])(
  "classifies capability read status %s without exposing the response body",
  (status) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nc-fixture-capability-denial-"));
    try {
      const output = path.join(directory, "output");
      const setup =
        "globalThis.fetch = async () => new Response(process.env.CAPABILITY_BODY, {status:Number(process.env.CAPABILITY_STATUS)});";
      const script = canonical.jobs["public-fixture-plan"].steps[0].run.replace(
        "import fs from 'node:fs';",
        "import fs from 'node:fs';\n" + setup,
      );
      const result = spawnSync(
        "bash",
        ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script],
        {
          encoding: "utf8",
          timeout: 5_000,
          env: {
            PATH: process.env.PATH,
            ELIGIBLE: "true",
            SELECTED_JOBS: '["mcp-bridge"]',
            RUNTIME_PROVIDERS: '{"mcp-bridge":["docker"]}',
            STANDARD_MATRIX: "[]",
            SOURCE_REVISION: "a".repeat(40),
            SOURCE_TOKEN: "READ_ONLY_TOKEN",
            CAPABILITY_STATUS: String(status),
            CAPABILITY_BODY:
              status === 200
                ? '{"type":"symlink","encoding":"base64","content":""}'
                : "PRIVATE_CAPABILITY_RESPONSE",
            GITHUB_OUTPUT: output,
          },
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        status === 403
          ? "Cannot verify public fixture capability of comparison source"
          : "Invalid public fixture capability response",
      );
      expect(fs.existsSync(output)).toBe(false);
      expect(result.stdout + result.stderr).not.toContain("PRIVATE_CAPABILITY_RESPONSE");
      expect(result.stdout + result.stderr).not.toContain("READ_ONLY_TOKEN");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.each(["openclaw", "hermes", "deepagents"])(
  "gates only the planned Docker MCP %s row",
  (agent) => {
    const guard = canonical.jobs["mcp-bridge"].steps.find(
      (step: { name?: string }) =>
        step.name === "Require managed public fixture preparation for this row",
    );
    const needs = {
      "public-fixture-plan": {
        result: "success",
        outputs: { lanes: JSON.stringify([`mcp-${agent}`]) },
      },
    };
    expect(evaluate(guard.if, { needs, matrix: { agent, runtime_provider: "docker" } })).toBe(true);
    expect(evaluate(guard.if, { needs, matrix: { agent, runtime_provider: "podman" } })).toBe(
      false,
    );
    needs["public-fixture-plan"].outputs.lanes = "[]";
    expect(evaluate(guard.if, { needs, matrix: { agent, runtime_provider: "docker" } })).toBe(
      false,
    );
  },
);

it("omits managed fixtures when the comparison helper does not exist", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nc-fixture-capability-missing-"));
  try {
    const output = path.join(directory, "output");
    const script = canonical.jobs["public-fixture-plan"].steps[0].run.replace(
      "import fs from 'node:fs';",
      "import fs from 'node:fs';\nglobalThis.fetch = async () => new Response(null, {status:404});",
    );
    execFileSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script], {
      timeout: 5_000,
      env: {
        PATH: process.env.PATH,
        ELIGIBLE: "true",
        SELECTED_JOBS: '["mcp-bridge"]',
        RUNTIME_PROVIDERS: '{"mcp-bridge":["docker"]}',
        STANDARD_MATRIX: "[]",
        SOURCE_REVISION: "a".repeat(40),
        SOURCE_TOKEN: "READ_ONLY_TOKEN",
        GITHUB_OUTPUT: output,
      },
    });
    expect(fs.readFileSync(output, "utf8").trim()).toBe("lanes=[]");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it.each(["SYNTHETIC_ORG", "WRONG_ORG"])(
  "confines recovery credentials and checks authenticated organization %s",
  (actualOrg) => {
    const action = YAML.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, ".github/actions/brev-public-fixtures/action.yaml"),
        "utf8",
      ),
    );
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nc-fixture-action-"));
    const bin = path.join(directory, "bin");
    const receipt = path.join(directory, "receipt");
    fs.mkdirSync(bin);
    const shim = `#!/bin/bash
set -euo pipefail
command_name="\${0##*/}"
if [[ "$command_name" == node ]]; then
  [[ "$FIXTURE_RECOVERY_KEY" == SYNTHETIC_OWNERSHIP_KEY ]]
  [[ -z "\${BREV_API_KEY:-}\${BREV_ORG_ID:-}\${GH_TOKEN:-}\${GITHUB_TOKEN:-}\${SSH_AUTH_SOCK:-}" ]]
else
  if [[ "$command_name" == brev ]]; then
    mkdir -p "$HOME/.brev"
    printf '{"api_key_org_id":"%s"}' "$SYNTHETIC_ACTUAL_ORG" > "$HOME/.brev/credentials.json"
  fi
  [[ -z "\${FIXTURE_RECOVERY_KEY:-}" ]]
fi
printf '%s\\n' "$command_name" >> "$ACTION_RECEIPT"
`;
    const shimPath = path.join(directory, "shim");
    fs.writeFileSync(shimPath, shim, { mode: 0o700 });
    fs.copyFileSync(shimPath, path.join(bin, "node"));
    const downloads = `
record_tool() { [[ -z "\${FIXTURE_RECOVERY_KEY:-}" ]]; printf '%s\\n' "$1" >> "$ACTION_RECEIPT"; }
curl() { record_tool curl; }
sha256sum() { record_tool sha256sum; }
tar() { record_tool tar; /bin/cp "$ACTION_SHIM" "$BREV_BIN"; }
timeout() { record_tool timeout; shift 2; "$@"; }
`;
    try {
      const result = spawnSync(
        "/bin/bash",
        ["--noprofile", "--norc", "-c", downloads + action.runs.steps[0].run],
        {
          encoding: "utf8",
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: directory,
            ACTION_SHIM: shimPath,
            ACTION_RECEIPT: receipt,
            BREV_API_KEY: "SYNTHETIC_API_KEY",
            BREV_ORG_ID: "SYNTHETIC_ORG",
            SYNTHETIC_ACTUAL_ORG: actualOrg,
            FIXTURE_RECOVERY_KEY: "SYNTHETIC_OWNERSHIP_KEY",
            FIXTURE_OPERATION: "recover",
            FIXTURE_NAME: "synthetic",
            FIXTURE_STATE: directory,
            FIXTURE_CAPACITY: "1",
            GITHUB_ACTION_PATH: directory,
            GH_TOKEN: "SYNTHETIC_TOKEN",
            GITHUB_TOKEN: "SYNTHETIC_TOKEN",
            SSH_AUTH_SOCK: "synthetic",
          },
        },
      );
      expect(result.status, result.stderr).toBe(actualOrg === "SYNTHETIC_ORG" ? 0 : 1);
      expect(fs.readFileSync(receipt, "utf8").trim().split("\n")).toEqual([
        "curl",
        "sha256sum",
        "tar",
        "timeout",
        "brev",
        ...(actualOrg === "SYNTHETIC_ORG" ? ["node"] : []),
      ]);
      expect(result.stdout + result.stderr).not.toContain("SYNTHETIC_API_KEY");
      expect(result.stdout + result.stderr).not.toContain("SYNTHETIC_OWNERSHIP_KEY");
      expect(fs.readdirSync(directory).some((name) => name.startsWith("nc-brev-auth."))).toBe(
        false,
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

it("accepts isolated consumer workflows with only their run-specific fixture key", () => {
  expect(expandPublicFixtureConsumers(load("e2e.yaml")).errors).toEqual([]);
});
it("rejects a reusable ownership key passed to a candidate workflow", () => {
  const changed = load("e2e.yaml");
  changed.jobs["mcp-bridge"].secrets.PUBLIC_FIXTURE_SESSION_KEY =
    "${{ secrets.PUBLIC_FIXTURE_KEY_MCP_OPENCLAW }}";
  expect(expandPublicFixtureConsumers(changed).errors).toContain(
    "mcp-bridge must pass only its selected run-specific fixture key",
  );
});
it("rejects session keys in aggregate dependency context", () => {
  const changed = load("e2e.yaml");
  changed.jobs.scorecard.needs = [...changed.jobs.scorecard.needs, "provision-public-fixtures"];
  expect(expandPublicFixtureConsumers(changed).errors).toContain(
    "scorecard must not receive public fixture session outputs",
  );
});
it("rejects a status projection that forwards session keys", () => {
  const changed = load("e2e.yaml");
  changed.jobs["prepare-public-fixtures"].outputs.session_key =
    "${{ needs.provision-public-fixtures.outputs.session_credential }}";
  expect(expandPublicFixtureConsumers(changed).errors).toContain(
    "fixture result projection must exclude session keys and candidate execution",
  );
});
it("rejects reusable ownership secrets inside a candidate runner", () => {
  const consumer = load("e2e-public-fixture-consumer.yaml");
  consumer.jobs.mcp.env.ROOT_KEY = "${{ secrets.PUBLIC_FIXTURE_KEY_MCP_OPENCLAW }}";
  expect(expandPublicFixtureConsumers(load("e2e.yaml"), consumer).errors).toContain(
    "fixture consumers must exclude reusable ownership keys and caller dependency context",
  );
});
it("rejects omitted global provenance in an extracted consumer", () => {
  const consumer = load("e2e-public-fixture-consumer.yaml");
  delete consumer.env.NEMOCLAW_E2E_EXPECTED_SHA;
  expect(expandPublicFixtureConsumers(load("e2e.yaml"), consumer).errors).toContain(
    "fixture consumer workflow must preserve its reviewed global execution context",
  );
});

it.each([
  ["empty", (file: string) => fs.writeFileSync(file, "")],
  ["malformed", (file: string) => fs.writeFileSync(file, "{")],
  ["foreign", (file: string) => fs.writeFileSync(file, '{"name":"foreign","requested":true}')],
  ["missing", (file: string) => fs.rmSync(file, { force: true })],
] as const)(
  "recovers %s per-lane state without suppressing a valid sibling",
  async (_label, prepareOther) => {
    const { publicFixtureName } =
      await import("../../../tools/e2e/brev-public-fixture-ownership.mts");
    const { randomBytes } = await import("node:crypto");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nc-per-lane-recovery-"));
    const keys = [randomBytes(32).toString("hex"), randomBytes(32).toString("hex")];
    try {
      fs.mkdirSync(path.join(directory, "nemoclaw-public-fixtures/mcp-openclaw"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(directory, "nemoclaw-public-fixtures/mcp-hermes"), {
        recursive: true,
      });
      const ownerFile = path.join(
        directory,
        "nemoclaw-public-fixtures/mcp-openclaw/ownership.json",
      );
      const owner = JSON.stringify({
        name: publicFixtureName("123", "2", "mcp-openclaw", keys[0]),
        requested: true,
        id: "owned-openclaw",
      });
      fs.writeFileSync(ownerFile, owner);
      const otherFile = path.join(directory, "nemoclaw-public-fixtures/mcp-hermes/ownership.json");
      prepareOther(otherFile);
      const step = controller.jobs.control.steps.find(
        (step: { id?: string }) => step.id === "ownership",
      );
      const result = spawnSync(
        "bash",
        ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 5_000,
          env: {
            PATH: process.env.PATH,
            LANES: '["mcp-openclaw","mcp-hermes"]',
            OPERATION: "cleanup",
            HAS_STATE: "true",
            INSTANCE_ATTEMPT: "2",
            GITHUB_RUN_ID: "123",
            RUNNER_TEMP: directory,
            GITHUB_OUTPUT: path.join(directory, "output"),
            PUBLIC_FIXTURE_KEY_MCP_OPENCLAW: keys[0],
            PUBLIC_FIXTURE_KEY_MCP_HERMES: keys[1],
          },
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(fs.readFileSync(ownerFile, "utf8")).toBe(owner);
      expect(JSON.parse(fs.readFileSync(otherFile, "utf8"))).toEqual({
        name: publicFixtureName("123", "2", "mcp-hermes", keys[1]),
        requested: true,
      });
      const outputs = Object.fromEntries(
        fs
          .readFileSync(path.join(directory, "output"), "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
      expect(outputs.mcp_openclaw_name).toBe(
        publicFixtureName("123", "2", "mcp-openclaw", keys[0]),
      );
      expect(outputs.mcp_hermes_name).toBe(publicFixtureName("123", "2", "mcp-hermes", keys[1]));
      expect(outputs.mcp_openclaw_resolved).toBe("true");
      expect(outputs.mcp_hermes_resolved).toBe("true");
      expect(result.stdout + result.stderr).not.toContain(keys[0]);
      expect(result.stdout + result.stderr).not.toContain(keys[1]);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);
it("requires cleanup failure propagation after a failed artifact download", () => {
  const changed = structuredClone(controller);
  changed.jobs.control.steps.find((step: { id?: string }) => step.id === "restore")[
    "continue-on-error"
  ] = false;
  expect(validateBrevPublicFixtureWorkflow(canonical, changed)).toContain(
    "fixture cleanup must restore immutable preparation state by its trusted artifact ID",
  );
  const receipt = structuredClone(controller);
  receipt.jobs.control.steps.find(
    (step: { name?: string }) => step.name === "Verify every selected fixture absence receipt",
  )["continue-on-error"] = true;
  expect(validateBrevPublicFixtureWorkflow(canonical, receipt)).toContain(
    "fixture cleanup must verify every selected ownership and absence receipt",
  );
});
it("accepts a hosted canary that holds no repository fixture secrets", async () => {
  const { validatePublicFixtureKeyCanary } =
    await import("../../../tools/e2e/public-fixture-consumer-workflow.mts");
  const parent = load("public-fixture-key-canary.yaml");
  const child = load("e2e-public-fixture-canary.yaml");
  expect(validatePublicFixtureKeyCanary(parent, child)).toEqual([]);
  parent.jobs.consumer.secrets.PUBLIC_FIXTURE_SESSION_KEY =
    "${{ needs.prepare.outputs.ownership_key }}";
  expect(validatePublicFixtureKeyCanary(parent, child)).toContain(
    "fixture canary must pass only its selected synthetic session key",
  );
});
it("refuses to inspect a contributor host as a GitHub canary", () => {
  const result = spawnSync(
    "python3",
    [path.join(REPO_ROOT, "tools/e2e/public-fixture-key-canary.py")],
    {
      encoding: "utf8",
      timeout: 5_000,
      env: { PATH: process.env.PATH, GITHUB_ACTIONS: "false", RUNNER_ENVIRONMENT: "local" },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    "fixture key canary requires its disposable GitHub-hosted Linux runner",
  );
});

it("resumes the canary runner after its context snapshot fails", () => {
  const result = spawnSync(
    "python3",
    [
      "-c",
      `
import os, pathlib, runpy, signal, tempfile
from unittest.mock import patch, Mock
module = runpy.run_path("tools/e2e/public-fixture-key-canary.py")
with tempfile.TemporaryDirectory() as directory:
    process = pathlib.Path(directory) / "123"
    task = process / "task" / "123"
    task.mkdir(parents=True)
    (task / "status").write_text("State: T (stopped)\\n")
    watchdog = Mock()
    with patch.object(os, "pidfd_open", return_value=99, create=True), patch.object(os, "close") as close, patch.object(signal, "pidfd_send_signal", create=True) as send, patch("subprocess.Popen", return_value=watchdog) as launch:
        try:
            with module["frozen_runners"]([process]):
                assert send.call_args_list[0].args == (99, signal.SIGSTOP)
                raise RuntimeError("synthetic snapshot failure")
        except RuntimeError as error:
            assert str(error) == "synthetic snapshot failure"
        assert [call.args for call in send.call_args_list] == [(99, signal.SIGSTOP), (99, signal.SIGCONT)]
        compile(launch.call_args.args[0][2], "<resume-watchdog>", "exec")
        watchdog.terminate.assert_called_once()
        watchdog.wait.assert_called_once_with(timeout=3)
        close.assert_called_once_with(99)
`,
    ],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH } },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});

it("requires the standard catalogue's session producer before dependency projection", () => {
  const changed = load("e2e.yaml");
  changed.jobs["catalogue-standard"].needs = changed.jobs["catalogue-standard"].needs.filter(
    (name: string) => name !== "provision-public-fixtures",
  );
  expect(expandPublicFixtureConsumers(changed).errors).toContain(
    "standard catalogue must depend on its public fixture session producer",
  );
});
it.each(scenarios)(
  "returns diagnostics for a $kind job without an environment",
  ({ kind, job }) => {
    const changed = structuredClone(job);
    delete changed.env;
    expect(() => validateBrevPublicFixtureJob(changed, kind)).not.toThrow();
  },
);

it("detects overlapping and split forbidden keys in both encodings", () => {
  const result = spawnSync(
    "python3",
    [
      "-c",
      `
import hashlib, runpy
Scanner = runpy.run_path("tools/e2e/public-fixture-key-canary.py")["KeyScanner"]
selected, forbidden = "1" * 64, "2" * 64
digest = lambda key: hashlib.sha256(key.encode()).hexdigest()
for encoding in ("ascii", "utf-16-le"):
    safe = Scanner({digest(forbidden)}, digest(selected))
    safe.scan(("f" + selected).encode(encoding))
    assert safe.seen_selected
    for chunks in ([ ("a" + forbidden).encode(encoding) ], [ forbidden[:31].encode(encoding), forbidden[31:].encode(encoding) ]):
        scanner = Scanner({digest(forbidden)}, digest(selected))
        scanner.scan(selected.encode(encoding))
        assert scanner.seen_selected
        try:
            for chunk in chunks:
                scanner.scan(chunk)
        except RuntimeError as error:
            assert str(error) == "reusable or sibling synthetic key reached the consumer runner"
        else:
            raise AssertionError("forbidden key was missed")
`,
    ],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH } },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});

it("recovers an authenticated lane when its sibling ownership key is unavailable", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nc-missing-lane-key-"));
  const key = "1".repeat(64);
  try {
    const output = path.join(directory, "output");
    const step = controller.jobs.control.steps.find(
      (step: { id?: string }) => step.id === "ownership",
    );
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 5000,
        env: {
          PATH: process.env.PATH,
          LANES: '["mcp-openclaw","mcp-hermes"]',
          OPERATION: "cleanup",
          HAS_STATE: "false",
          INSTANCE_ATTEMPT: "2",
          GITHUB_RUN_ID: "123",
          RUNNER_TEMP: directory,
          GITHUB_OUTPUT: output,
          PUBLIC_FIXTURE_KEY_MCP_OPENCLAW: key,
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const outputs = Object.fromEntries(
      fs
        .readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
    expect(outputs.mcp_openclaw_resolved).toBe("true");
    expect(outputs.mcp_hermes_resolved).toBe("false");
    const context = {
      inputs: { operation: "cleanup", lanes: '["mcp-openclaw","mcp-hermes"]' },
      steps: { ownership: { outputs } },
      success: () => true,
    };
    const openclaw = controller.jobs.control.steps.find(
      (step: { name?: string }) => step.name === "Reconcile mcp-openclaw public fixtures",
    );
    const hermes = controller.jobs.control.steps.find(
      (step: { name?: string }) => step.name === "Reconcile mcp-hermes public fixtures",
    );
    expect(evaluate(openclaw.if, context)).toBe(true);
    expect(evaluate(hermes.if, context)).toBe(false);
    const verify = controller.jobs.control.steps.find(
      (step: { name?: string }) => step.name === "Verify every selected fixture absence receipt",
    );
    const verification = spawnSync("bash", ["-e", "-c", verify.run], {
      encoding: "utf8",
      timeout: 5000,
      env: {
        PATH: process.env.PATH,
        LANES: '["mcp-openclaw","mcp-hermes"]',
        RUNNER_TEMP: directory,
        GITHUB_RUN_ID: "123",
        INSTANCE_ATTEMPT: "2",
      },
    });
    expect(verification.status).not.toBe(0);
    expect(result.stdout + result.stderr).not.toContain(key);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  { managed: "true", helper: true, resolver: false, required: "false" },
  { managed: "false", helper: true, resolver: false, required: "true" },
  { managed: "true", helper: false, resolver: false, required: "true" },
  { managed: "true", helper: true, resolver: true, required: "true" },
])(
  "selects cloudflared required=$required for managed=$managed helper=$helper resolver=$resolver",
  ({ managed, helper, resolver, required }) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nc-cloudflared-selection-"));
    try {
      fs.mkdirSync(path.join(directory, "test/e2e/live"), { recursive: true });
      fs.mkdirSync(path.join(directory, "test/e2e/fixtures"), { recursive: true });
      fs.writeFileSync(
        path.join(directory, "test/e2e/live/mcp-bridge.test.ts"),
        resolver ? "resolveVerifiedCloudflaredBinary()" : "",
      );
      fs.writeFileSync(path.join(directory, "test/e2e/live/mcp-bridge-servers.ts"), "");
      fs.writeFileSync(
        path.join(directory, "test/e2e/live/openshell-credential-generation-window.test.ts"),
        "",
      );
      fs.writeFileSync(
        path.join(directory, "test/e2e/fixtures", helper ? "brev-public-tunnel.ts" : "unused.ts"),
        "",
      );
      const step = load("e2e-public-fixture-consumer.yaml").jobs.mcp.steps.find(
        (step: { id?: string }) => step.id === "cloudflared_prerequisite",
      );
      const output = path.join(directory, "output");
      const result = spawnSync(
        "bash",
        ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run],
        {
          cwd: directory,
          encoding: "utf8",
          timeout: 5000,
          env: { PATH: process.env.PATH, MANAGED_FIXTURE: managed, GITHUB_OUTPUT: output },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(output, "utf8")).toBe(`required=${required}\n`);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

it("rejects a consumer pin whose actual Git content differs from the validated file", () => {
  const changed = load("e2e.yaml");
  changed.jobs["mcp-bridge"].uses =
    "NVIDIA/NemoClaw/.github/workflows/e2e-public-fixture-consumer.yaml@ab97e36c7699e3c0cb7426cbb9451e340cc0ef13";
  expect(expandPublicFixtureConsumers(changed).errors).toContain(
    "public fixture workflow differs from its immutable pin: e2e-public-fixture-consumer.yaml",
  );
});

it("rejects a controller pin whose Git content differs from the validated file", () => {
  expect(() =>
    readPinnedFixtureWorkflow(
      "NVIDIA/NemoClaw/.github/workflows/e2e-public-fixtures.yaml@ab97e36c7699e3c0cb7426cbb9451e340cc0ef13",
      "e2e-public-fixtures.yaml",
    ),
  ).toThrow("public fixture workflow differs from its immutable pin: e2e-public-fixtures.yaml");
});
