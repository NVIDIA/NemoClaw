// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import YAML from "yaml";

type WorkflowStep = {
  env?: Record<string, string>;
  id?: string;
  if?: string;
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
};

type WorkflowJob = {
  env?: Record<string, string>;
  if?: string;
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  "runs-on"?: string;
  steps?: WorkflowStep[];
  "timeout-minutes"?: number;
  needs?: string;
  uses?: string;
  with?: Record<string, unknown>;
};

type Workflow = {
  jobs: Record<string, WorkflowJob>;
};

const WORKFLOW_PATH = ".github/workflows/pr-self-hosted.yaml";
const SANDBOX_IMAGES_WORKFLOW_PATH = ".github/workflows/sandbox-images.yaml";
const LLAMA_LIVE_TEST_PATH = "test/e2e/live/llama-cpp-generic-gpu.test.ts";
const CANDIDATE_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const REQUIRED_RUNTIME_AUTHORITY_PATHS = [
  "src/lib/inference/nim.ts",
  "src/lib/onboard/provider-selection.ts",
  "src/lib/onboard/runtime-provider/configured-runtime.ts",
  "src/lib/onboard/runtime-provider/current.ts",
  "src/lib/onboard/setup-nim-flow.ts",
] as const;
const SHARED_ADMIN_APPROVAL_PATHS = [
  "test/e2e/fixtures/admin-approval-connect.sh",
  "test/e2e/fixtures/admin-approval-connect.ts",
  "test/e2e/fixtures/admin-request-selector.ts",
  "test/e2e/fixtures/issue-4462-admin-approval-evidence.ts",
  "test/e2e/lib/issue-4462-admin-request-selector.py",
] as const;
const ARM64_PROOF_AUTHORITY_PATHS = [
  "src/lib/container-gpu-proof.ts",
  "src/lib/onboard/runtime-provider/nvidia-container-proof.ts",
] as const;

type RunProcessResult = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

function runBashCommand(args: readonly string[], env: NodeJS.ProcessEnv) {
  return new Promise<RunProcessResult>((resolve) => {
    execFile(
      "bash",
      [...args],
      { encoding: "utf8", env, killSignal: "SIGKILL", timeout: 10_000 },
      (error, stdout, stderr) => {
        const signal = error?.signal ?? null;
        resolve({
          status: signal ? null : Number(error?.code) || (error ? -1 : 0),
          signal,
          stdout,
          stderr,
        });
      },
    );
  });
}

vi.setConfig({ maxConcurrency: 4 });

function workflow(): Workflow {
  return YAML.parse(readFileSync(WORKFLOW_PATH, "utf8")) as Workflow;
}

function selectorScript(): string {
  const script = workflow().jobs["select-llama-cpp-generic-gpu"]?.steps?.find(
    (step) => step.name === "Select llama.cpp generic GPU E2E from PR files",
  )?.run;
  assert(typeof script === "string", "llama.cpp GPU selector script is missing");
  return script;
}

function hermesSelectorScript(): string {
  const script = workflow().jobs["select-hermes-root-entrypoint"]?.steps?.find(
    (step) => step.name === "Select Hermes root-entrypoint qualification from PR files",
  )?.run;
  assert(typeof script === "string", "Hermes root-entrypoint selector script is missing");
  return script;
}

function declaredSelectionPaths(): readonly string[] {
  const script = selectorScript();
  const exactPaths = [...script.matchAll(/\.filename == "([^"]+)"/gu)].map(([, value]) => {
    assert(typeof value === "string", "exact selector path is missing");
    return value;
  });
  const representativePrefixPaths = [...script.matchAll(/startswith\("([^"]+)"\)/gu)].map(
    ([, value]) => {
      assert(typeof value === "string", "selector prefix is missing");
      return `${value}selector-contract.ts`;
    },
  );
  const paths = [...new Set([...exactPaths, ...representativePrefixPaths])].sort();
  assert(paths.length > 0, "llama.cpp GPU selector inventory is empty");
  return paths;
}

async function executeSelector(
  script: string,
  fixtureName: string,
  changedFiles: readonly string[],
  copiedSha = CANDIDATE_SHA,
  baseSha = BASE_SHA,
  filesRequestStatus = 0,
  reportedChangedFileCount: unknown = changedFiles.length,
  expectedStatus: number | readonly number[] = filesRequestStatus,
  filesResponse = JSON.stringify([changedFiles.map((filename) => ({ filename }))]),
  prResponse = JSON.stringify({
    number: 8748,
    base: { ref: "main", sha: baseSha },
    changed_files: reportedChangedFileCount,
    head: { sha: CANDIDATE_SHA },
  }),
) {
  const directory = mkdtempSync(join(tmpdir(), `nemoclaw-${fixtureName}-selector-`));
  const binDirectory = join(directory, "bin");
  const outputPath = join(directory, "github-output");
  const ghPath = join(binDirectory, "gh");
  mkdirSync(binDirectory);
  writeFileSync(
    ghPath,
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${!#}" == "repos/NVIDIA/NemoClaw/pulls/8748" ]]; then
  printf '%s' "$PR_JSON"
else
  printf '%s' "$PR_FILES_JSON"
  exit "$PR_FILES_EXIT"
fi
`,
  );
  chmodSync(ghPath, 0o755);
  writeFileSync(outputPath, "");

  try {
    const result = await runBashCommand(
      ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script],
      {
        ...process.env,
        GH_TOKEN: "test-token",
        GITHUB_REF_NAME: "pull-request/8748",
        GITHUB_OUTPUT: outputPath,
        GITHUB_REPOSITORY: "NVIDIA/NemoClaw",
        GITHUB_SHA: copiedSha,
        PATH: `${binDirectory}:${process.env.PATH ?? ""}`,
        PR_FILES_JSON: filesResponse,
        PR_FILES_EXIT: String(filesRequestStatus),
        PR_JSON: prResponse,
      },
    );
    assert.equal(result.signal, null, result.stderr);
    assert([expectedStatus].flat().includes(result.status ?? -1), result.stderr);
    const output = readFileSync(outputPath, "utf8");
    assert(result.status === 0 || output === "", "failed discovery wrote job outputs");
    return result.status === 0 ? output.trim() : `status=${result.status}`;
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

function selectGenericGpuLane(
  changedFiles: readonly string[],
  copiedSha = CANDIDATE_SHA,
  baseSha = BASE_SHA,
) {
  return executeSelector(selectorScript(), "generic-gpu", changedFiles, copiedSha, baseSha);
}

function selectHermesRootEntrypoint(
  changedFiles: readonly string[],
  copiedSha = CANDIDATE_SHA,
  baseSha = BASE_SHA,
  filesRequestStatus = 0,
  reportedChangedFileCount = changedFiles.length,
  expectedStatus = filesRequestStatus,
) {
  return executeSelector(
    hermesSelectorScript(),
    "hermes-root-entrypoint",
    changedFiles,
    copiedSha,
    baseSha,
    filesRequestStatus,
    reportedChangedFileCount,
    expectedStatus,
  );
}

describe.concurrent("generic NVIDIA GPU PR selection", () => {
  it.each(["main", "v0"])("retains the authenticated %s base branch", async (baseRef) => {
    const output = await executeSelector(
      selectorScript(),
      "generic-gpu-base",
      [],
      CANDIDATE_SHA,
      BASE_SHA,
      0,
      0,
      0,
      "[[]]",
      JSON.stringify({
        base: { ref: baseRef, sha: BASE_SHA },
        changed_files: 0,
        head: { sha: CANDIDATE_SHA },
      }),
    );
    expect(Object.fromEntries(output.split("\n").map((line) => line.split("=")))).toMatchObject({
      base_ref: baseRef,
      base_sha: BASE_SHA,
    });
  });

  it.each([undefined, null, 1, "", "v1", " main ", "v0\nmain", "v0;exit 0"])(
    "rejects base branch %s without publishing selector outputs",
    async (baseRef) => {
      await executeSelector(
        selectorScript(),
        "generic-gpu-invalid-base",
        [],
        CANDIDATE_SHA,
        BASE_SHA,
        0,
        0,
        4,
        "[[]]",
        JSON.stringify({
          base: { ref: baseRef, sha: BASE_SHA },
          changed_files: 0,
          head: { sha: CANDIDATE_SHA },
        }),
      );
    },
  );

  it.each([
    ["main", "candidate-catalog"],
    ["v0", "candidate-catalog"],
    ["main", "base-cohort"],
    ["v0", "base-cohort"],
  ])("passes the authenticated %s branch through %s selection", async (baseRef, selection) => {
    const output = await executeSelector(
      selectorScript(),
      "generic-gpu-publication-base",
      ["scripts/install.sh"],
      CANDIDATE_SHA,
      BASE_SHA,
      0,
      1,
      0,
      '[[{"filename":"scripts/install.sh"}]]',
      JSON.stringify({
        base: { ref: baseRef, sha: BASE_SHA },
        changed_files: 1,
        head: { sha: CANDIDATE_SHA },
      }),
    );
    const outputs = Object.fromEntries(output.split("\n").map((line) => line.split("=")));
    const publication =
      workflow().jobs["select-llama-cpp-generic-gpu"]?.steps?.find(
        (step) => step.id === "publication",
      ) ?? assert.fail("Copied-PR publication fixture is missing its step");
    const script =
      publication.run ?? assert.fail("Copied-PR publication fixture is missing its script");
    const directory = mkdtempSync(join(tmpdir(), "nemoclaw-copied-publication-base-"));
    const tracePath = join(directory, "calls");
    const outputPath = join(directory, "github-output");
    writeFileSync(outputPath, "");
    const env = Object.fromEntries(
      Object.entries(publication.env ?? {}).map(([name, value]) => [
        name,
        value
          .replace(
            /\$\{\{ steps\.changed\.outputs\.(\w+) \}\}/gu,
            (_expression, key) => outputs[key] ?? "",
          )
          .replace("${{ github.repository }}", "NVIDIA/NemoClaw")
          .replace("${{ github.token }}", "test-token"),
      ]),
    );
    try {
      const result = await runBashCommand(
        [
          "--noprofile",
          "--norc",
          "-c",
          `
node() {
  if [[ "$*" == *tools/e2e/pr-managed-image-publication.mts* ]]; then
    printf 'resolver|%s\\n' "\${PR_BASE_REF:-}" >> "$TRACE_PATH"
    printf '%s\\n' "$SELECTION"
  else
    printf 'base|%s|%s|%s|%s|%s|%s\\n' "$GITHUB_REF" "$GITHUB_SHA" "$EXPECTED_SHA" \\
      "$PUBLICATION_HISTORY_ALLOW_NON_HEAD" "$REQUIRE_MANAGED_IMAGE_PUBLICATION" \\
      "$SELECT_NEAREST_SUCCESSFUL_PUBLICATION" >> "$TRACE_PATH"
  fi
}
sleep() { return 97; }
${script}`,
        ],
        {
          ...process.env,
          ...env,
          GITHUB_OUTPUT: outputPath,
          GITHUB_REF: "refs/heads/pull-request/8748",
          GITHUB_SHA: CANDIDATE_SHA,
          RUNNER_TEMP: directory,
          SELECTION: selection,
          TRACE_PATH: tracePath,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(tracePath, "utf8").trim().split("\n")).toEqual([
        `resolver|${baseRef}`,
        ...(selection === "base-cohort"
          ? [`base|refs/heads/${baseRef}|${BASE_SHA}|${BASE_SHA}|1|1|0`]
          : []),
      ]);
      expect(readFileSync(outputPath, "utf8")).toBe(
        selection === "candidate-catalog" ? `head_sha=${CANDIDATE_SHA}\n` : "",
      );
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  // source-shape-contract: security -- The copied PR workflow must run the exact Hermes root-entrypoint recovery proof while excluding unrelated image jobs
  it("runs the Hermes root-entrypoint recovery proof for the copied PR revision", ({ expect }) => {
    const selector = workflow().jobs["select-hermes-root-entrypoint"];
    const caller = workflow().jobs["hermes-root-entrypoint-smoke"];
    expect(selector).toMatchObject({
      outputs: { selected: "${{ steps.changed.outputs.selected }}" },
      permissions: { contents: "read" },
      "runs-on": "ubuntu-latest",
    });
    expect(caller).toMatchObject({
      if: "${{ needs.select-hermes-root-entrypoint.outputs.selected == 'true' }}",
      needs: "select-hermes-root-entrypoint",
      uses: "./.github/workflows/sandbox-images.yaml",
      with: { hermes_only: true },
    });

    const reusable = YAML.parse(readFileSync(SANDBOX_IMAGES_WORKFLOW_PATH, "utf8")) as {
      on: { workflow_call: { inputs: Record<string, unknown> } };
      jobs: Record<string, WorkflowJob>;
    };
    expect(reusable.on.workflow_call.inputs.hermes_only).toMatchObject({
      default: false,
      required: false,
      type: "boolean",
    });
    expect(reusable.jobs["test-hermes-sandbox-image"]?.needs).toBe("build-hermes-sandbox-image");
    expect(
      reusable.jobs["test-hermes-sandbox-image"]?.steps?.find(
        (step) => step.name === "Run Hermes root entrypoint smoke Vitest test",
      )?.run,
    ).toContain("test/e2e/live/hermes-root-entrypoint-smoke.test.ts");
    expect(
      reusable.jobs["test-hermes-sandbox-image"]?.steps?.find(
        (step) => step.name === "Upload Hermes root entrypoint smoke artifacts",
      ),
    ).toMatchObject({
      if: "always()",
      with: { path: "e2e-artifacts/live/hermes-root-entrypoint-smoke/" },
    });
    expect(
      Object.fromEntries(
        Object.entries(reusable.jobs)
          .filter(
            ([jobName]) =>
              jobName !== "build-hermes-sandbox-image" && jobName !== "test-hermes-sandbox-image",
          )
          .map(([jobName, job]) => [jobName, job.if]),
      ),
    ).toEqual({
      "build-sandbox-images": "${{ inputs.hermes_only != true }}",
      "build-sandbox-images-arm64": "${{ inputs.hermes_only != true && inputs.run_arm64 }}",
      "managed-image-openclaw-security": "${{ inputs.hermes_only != true }}",
      "messaging-plan-image-boundary": "${{ inputs.hermes_only != true }}",
      "port-override-image-contract": "${{ inputs.hermes_only != true }}",
    });
  });

  // source-shape-contract: security -- Executes the copied-PR selector to prove a Hermes runtime owner retains the trusted root-entrypoint qualification
  it("selects Hermes qualification for a Hermes runtime change", async ({ expect }) => {
    await expect(selectHermesRootEntrypoint(["agents/hermes/start.sh"])).resolves.toBe(
      "selected=true",
    );
  });

  // source-shape-contract: security -- Hermes lifecycle source changes must retain copied-PR root-entrypoint qualification
  it("selects Hermes qualification for a Hermes lifecycle source-only change", async ({
    expect,
  }) => {
    await expect(
      selectHermesRootEntrypoint(["src/lib/actions/sandbox/runtime/hermes-lifecycle.ts"]),
    ).resolves.toBe("selected=true");
  });

  // source-shape-contract: security -- Every source copied into the Hermes image must retain copied-PR root-entrypoint qualification
  it("selects Hermes qualification for a copied Hermes runtime source", async ({ expect }) => {
    await expect(selectHermesRootEntrypoint(["src/lib/hermes-managed-route.ts"])).resolves.toBe(
      "selected=true",
    );
    await expect(
      selectHermesRootEntrypoint(["src/lib/inference/native-provider/catalog.ts"]),
    ).resolves.toBe("selected=true");
    await expect(
      selectHermesRootEntrypoint([
        "src/lib/actions/sandbox/openshell-child-visible-credentials.v0.1.11.json",
      ]),
    ).resolves.toBe("selected=true");
  });

  // source-shape-contract: security -- Changed-file discovery failures must stop trusted copied-PR qualification instead of silently skipping it
  it("fails Hermes qualification when changed files cannot be fetched", async ({ expect }) => {
    await expect(
      selectHermesRootEntrypoint(["agents/hermes/start.sh"], CANDIDATE_SHA, BASE_SHA, 17),
    ).resolves.toBe("status=17");
  });

  // source-shape-contract: security -- A truncated PR-file response must fail closed instead of skipping trusted qualification
  it("fails Hermes qualification when changed-file discovery is incomplete", async ({ expect }) => {
    await expect(
      selectHermesRootEntrypoint(
        ["docs/get-started/quickstart.mdx"],
        CANDIDATE_SHA,
        BASE_SHA,
        0,
        2,
        1,
      ),
    ).resolves.toBe("status=1");
  });

  // source-shape-contract: security -- Executes the copied-PR selector to prove unrelated documentation cannot consume trusted Hermes image runners
  it("skips Hermes qualification for unrelated documentation", async ({ expect }) => {
    await expect(selectHermesRootEntrypoint(["docs/get-started/quickstart.mdx"])).resolves.toBe(
      "selected=false",
    );
  });

  it.for(declaredSelectionPaths())(
    "selects the generic NVIDIA GPU E2E job when %s can change installer readiness",
    async (changedFile, { expect }) => {
      const result = await selectGenericGpuLane([changedFile]);
      expect(result).toBe(
        `base_sha=${BASE_SHA}\nbase_ref=main\nhead_sha=${CANDIDATE_SHA}\npr_number=8748\nselected=true`,
      );
    },
  );

  it.for(REQUIRED_RUNTIME_AUTHORITY_PATHS)(
    "independently requires the generic GPU E2E when runtime authority owner %s changes",
    async (changedFile, { expect }) => {
      const result = await selectGenericGpuLane([changedFile]);
      expect(result).toBe(
        `base_sha=${BASE_SHA}\nbase_ref=main\nhead_sha=${CANDIDATE_SHA}\npr_number=8748\nselected=true`,
      );
    },
  );

  it.for(["test/e2e/live/gpu-e2e-helpers.ts", "test/e2e/live/gpu-e2e-ollama.ts"])(
    "selects the generic GPU E2E when only shared helper %s changes",
    async (changedFile, { expect }) => {
      const result = await selectGenericGpuLane([changedFile]);
      expect(result).toBe(
        `base_sha=${BASE_SHA}\nbase_ref=main\nhead_sha=${CANDIDATE_SHA}\npr_number=8748\nselected=true`,
      );
    },
  );

  it.for(SHARED_ADMIN_APPROVAL_PATHS)(
    "selects the generic GPU E2E when shared admin approval owner %s changes",
    async (changedFile, { expect }) => {
      const result = await selectGenericGpuLane([changedFile]);
      expect(result).toBe(
        `base_sha=${BASE_SHA}\nbase_ref=main\nhead_sha=${CANDIDATE_SHA}\npr_number=8748\nselected=true`,
      );
    },
  );

  it("selects the generic GPU E2E when only its llama.cpp diagnostics owner changes", async ({
    expect,
  }) => {
    const result = await selectGenericGpuLane([
      "test/e2e/fixtures/llama-cpp-runtime-diagnostics.ts",
    ]);
    expect(result).toBe(
      `base_sha=${BASE_SHA}\nbase_ref=main\nhead_sha=${CANDIDATE_SHA}\npr_number=8748\nselected=true`,
    );
  });

  it.for(ARM64_PROOF_AUTHORITY_PATHS)(
    "does not select the Docker-qualified AMD64 GPU job for ARM64 proof owner %s",
    async (changedFile, { expect }) => {
      const result = await selectGenericGpuLane([changedFile]);
      expect(result).toBe(
        `base_sha=${BASE_SHA}\nbase_ref=main\nhead_sha=${CANDIDATE_SHA}\npr_number=8748\nselected=false`,
      );
    },
  );

  it("does not select the Docker-qualified GPU job for a Podman-only change", async ({
    expect,
  }) => {
    const result = await selectGenericGpuLane(["src/lib/onboard/runtime-provider/podman.ts"]);
    expect(result).toBe(
      `base_sha=${BASE_SHA}\nbase_ref=main\nhead_sha=${CANDIDATE_SHA}\npr_number=8748\nselected=false`,
    );
  });

  it("does not treat an N1x identity-only change as generic x86 GPU evidence", async ({
    expect,
  }) => {
    const result = await selectGenericGpuLane(["src/lib/inference/platform-identity/n1x.ts"]);
    expect(result).toBe(
      `base_sha=${BASE_SHA}\nbase_ref=main\nhead_sha=${CANDIDATE_SHA}\npr_number=8748\nselected=false`,
    );
  });

  it("does not select the generic NVIDIA GPU E2E job for unrelated documentation", async ({
    expect,
  }) => {
    const result = await selectGenericGpuLane(["docs/get-started/quickstart.mdx"]);
    expect(result).toBe(
      `base_sha=${BASE_SHA}\nbase_ref=main\nhead_sha=${CANDIDATE_SHA}\npr_number=8748\nselected=false`,
    );
  });

  it.for([
    {
      name: "API failure with matching files",
      response: '[[{"filename":"scripts/install.sh"}]]',
      count: 1,
      status: 17,
      expectedExit: 17,
    },
    {
      name: "API failure with nonmatching files",
      response: '[[{"filename":"docs/readme.md"}]]',
      count: 1,
      status: 17,
      expectedExit: 17,
    },
    { name: "malformed JSON", response: "{", count: 1, status: 0, expectedExit: [4, 5] },
    { name: "non-array pages", response: "null", count: 0, status: 0, expectedExit: 1 },
    {
      name: "flat file list",
      response: '[{"filename":"scripts/install.sh"}]',
      count: 1,
      status: 0,
      expectedExit: 1,
    },
    { name: "non-array page", response: "[[], {}]", count: 0, status: 0, expectedExit: 1 },
    {
      name: "non-object file",
      response: '[["scripts/install.sh"]]',
      count: 1,
      status: 0,
      expectedExit: 1,
    },
    { name: "missing filename", response: "[[{}]]", count: 1, status: 0, expectedExit: 1 },
    {
      name: "non-string filename",
      response: '[[{"filename":null}]]',
      count: 1,
      status: 0,
      expectedExit: 1,
    },
    {
      name: "incomplete nonmatching files",
      response: '[[{"filename":"docs/readme.md"}]]',
      count: 2,
      status: 0,
      expectedExit: 1,
    },
    {
      name: "incomplete matching files",
      response: '[[{"filename":"scripts/install.sh"}]]',
      count: 2,
      status: 0,
      expectedExit: 1,
    },
    {
      name: "excess files",
      response: '[[{"filename":"scripts/install.sh"}]]',
      count: 0,
      status: 0,
      expectedExit: 1,
    },
    {
      name: "empty pages with nonzero count",
      response: "[]",
      count: 1,
      status: 0,
      expectedExit: 1,
    },
    {
      name: "empty page with nonzero count",
      response: "[[]]",
      count: 1,
      status: 0,
      expectedExit: 1,
    },
    { name: "negative count", response: "[[]]", count: -1, status: 0, expectedExit: 4 },
    { name: "fractional count", response: "[[]]", count: 0.5, status: 0, expectedExit: 4 },
    { name: "string count", response: "[[]]", count: "0", status: 0, expectedExit: 4 },
    { name: "null count", response: "[[]]", count: null, status: 0, expectedExit: 4 },
  ])("fails GPU discovery without outputs for $name", async (fixture) => {
    await executeSelector(
      selectorScript(),
      "generic-gpu",
      [],
      CANDIDATE_SHA,
      BASE_SHA,
      fixture.status,
      fixture.count,
      fixture.expectedExit,
      fixture.response,
    );
  });

  it("fails GPU discovery without outputs for missing changed_files", async () => {
    await executeSelector(
      selectorScript(),
      "generic-gpu",
      [],
      CANDIDATE_SHA,
      BASE_SHA,
      0,
      0,
      4,
      "[[]]",
      JSON.stringify({
        number: 8748,
        base: { ref: "main", sha: BASE_SHA },
        head: { sha: CANDIDATE_SHA },
      }),
    );
  });

  it.for(["[]", "[[]]"])(
    "skips GPU qualification for complete empty pages %s",
    async (response, { expect }) => {
      const result = await executeSelector(
        selectorScript(),
        "generic-gpu",
        [],
        CANDIDATE_SHA,
        BASE_SHA,
        0,
        0,
        0,
        response,
      );
      expect(result).toBe(
        `base_sha=${BASE_SHA}\nbase_ref=main\nhead_sha=${CANDIDATE_SHA}\npr_number=8748\nselected=false`,
      );
    },
  );

  it("selects GPU qualification when a later complete page matches", async ({ expect }) => {
    const result = await executeSelector(
      selectorScript(),
      "generic-gpu",
      [],
      CANDIDATE_SHA,
      BASE_SHA,
      0,
      2,
      0,
      '[[{"filename":"docs/readme.md"}],[{"filename":"scripts/install.sh"}]]',
    );
    expect(result).toBe(
      `base_sha=${BASE_SHA}\nbase_ref=main\nhead_sha=${CANDIDATE_SHA}\npr_number=8748\nselected=true`,
    );
  });

  it("rejects a copied branch whose commit does not match the current PR head", async ({
    expect,
  }) => {
    const rejected = selectGenericGpuLane(["scripts/install.sh"], "b".repeat(40));
    await expect(rejected).rejects.toThrow(
      "Copied PR branch SHA does not match the current PR head",
    );
  });

  it("rejects a PR whose base SHA is not a lowercase 40-character SHA", async ({ expect }) => {
    const rejected = selectGenericGpuLane(["scripts/install.sh"], CANDIDATE_SHA, "main");
    await expect(rejected).rejects.toThrow();
  });

  it("pins the Docker-qualified GPU job and captures post-request runtime diagnostics", ({
    expect,
  }) => {
    assert.match(
      readFileSync(LLAMA_LIVE_TEST_PATH, "utf8"),
      /const agent = await host\.nemoclaw\([\s\S]*await captureManagedLlamaCppRuntimeLogs\([^)]*\);[\s\S]*expect\(agent\.exitCode/u,
      "llama.cpp runtime logs must be captured after the agent request and before its exit assertion",
    );
    expect(workflow().jobs["llama-cpp-generic-gpu"]?.env?.NEMOCLAW_GATEWAY_RUNTIME).toBe("docker");
  });

  // source-shape-contract: security -- The copied PR workflow must use the base-reviewed verifier to bind the exact PR managed-image publication before the generic GPU job receives its revision
  it("binds the exact PR publication to the generic NVIDIA GPU job", ({ expect }) => {
    const value = workflow();
    const selector = value.jobs["select-llama-cpp-generic-gpu"];

    expect(selector?.permissions).toEqual({ actions: "read", contents: "read" });
    expect(selector?.outputs).toMatchObject({
      base_sha: "${{ steps.changed.outputs.base_sha }}",
      managed_image_revision: "${{ steps.publication.outputs.head_sha }}",
    });

    const checkout = selector?.steps?.find(
      (step) => step.name === "Check out PR base SHA for publication verification",
    );
    expect(checkout).toMatchObject({
      if: "${{ steps.changed.outputs.selected == 'true' }}",
      uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      with: {
        "fetch-depth": 0,
        "persist-credentials": false,
        ref: "${{ steps.changed.outputs.base_sha }}",
      },
    });

    const reviewedNpm = selector?.steps?.find((step) => step.name === "Install reviewed npm");
    expect(reviewedNpm).toMatchObject({
      if: "${{ steps.changed.outputs.selected == 'true' }}",
      uses: "NVIDIA/NemoClaw/.github/actions/setup-reviewed-npm@eb615c2bfe9c30959cd809702ee383398ce728bd",
    });

    const publication = selector?.steps?.find((step) => step.id === "publication");
    expect(publication).toMatchObject({
      env: {
        BASE_SHA: "${{ steps.changed.outputs.base_sha }}",
        CANDIDATE_REPOSITORY: "${{ github.repository }}",
        CANDIDATE_SHA: "${{ steps.changed.outputs.head_sha }}",
        GITHUB_TOKEN: "${{ github.token }}",
        MANAGED_IMAGE_SHA: "${{ steps.changed.outputs.head_sha }}",
        PR_BASE_REF: "${{ steps.changed.outputs.base_ref }}",
        PR_NUMBER: "${{ steps.changed.outputs.pr_number }}",
      },
      if: "${{ steps.changed.outputs.selected == 'true' }}",
    });
    expect(publication?.run).toContain("tools/e2e/pr-managed-image-publication.mts");
    expect(publication?.run).toContain("candidate-catalog)");
    expect(publication?.run).toContain("base-cohort)");
    expect(publication?.run).toContain("sleep 30");
    expect(publication?.run).toContain('export GITHUB_REF="refs/heads/${PR_BASE_REF}"');
    expect(publication?.run).toContain('export GITHUB_SHA="$EXPECTED_SHA"');
    expect(publication?.run).toContain(
      "node --no-warnings tools/e2e/base-image-publication.mts \\",
    );

    expect(value.jobs["llama-cpp-generic-gpu"]?.env?.E2E_MANAGED_IMAGE_REVISION).toBe(
      "${{ needs.select-llama-cpp-generic-gpu.outputs.managed_image_revision }}",
    );
  });
});

describe("OpenClaw managed-image copied-PR qualification", () => {
  // source-shape-contract: security -- Copied PR qualification must run the exact typed final-image security test and retain its evidence
  it("runs the typed security test against the produced image and uploads evidence", () => {
    const job = workflow().jobs["managed-image-openclaw-security"];
    expect(job).toMatchObject({
      env: {
        E2E_TARGET_ID: "managed-image-openclaw-security",
        NEMOCLAW_E2E_SHARD: "default",
        NEMOCLAW_MANAGED_IMAGE_SECURITY_COHORT: "pr-${{ github.run_id }}-${{ github.run_attempt }}",
        NEMOCLAW_RUN_LIVE_E2E: "1",
        NEMOCLAW_TEST_IMAGE: "nemoclaw-production",
      },
      needs: "build-sandbox-images",
      "timeout-minutes": 15,
    });
    expect(
      job.steps?.find((step) => step.name === "Bind managed-image risk signal identity"),
    ).toMatchObject({
      run: expect.stringMatching(/NEMOCLAW_E2E_EXPECTED_SHA[\s\S]*NEMOCLAW_E2E_CORRELATION_ID/u),
    });
    expect(
      job.steps?.find((step) => step.name === "Validate OpenClaw managed-image security boundary"),
    ).toMatchObject({
      run: expect.stringContaining(
        "vitest run --project integration test/e2e-runtime/managed-image-openclaw-security.test.ts",
      ),
    });
    expect(job.steps?.find((step) => step.name === "Validate glibc probe lifecycle")).toMatchObject(
      {
        if: "${{ !cancelled() }}",
        env: { NEMOCLAW_RUN_GLIBC_PROBE_DOCKER_E2E: "1" },
        run: expect.stringContaining(
          "test/e2e-runtime/image-compatibility-docker-lifecycle.test.ts",
        ),
      },
    );
    expect(
      job.steps?.find((step) => step.name === "Remove managed-image security resources"),
    ).toMatchObject({
      if: "${{ always() }}",
      run: expect.stringMatching(
        /managed-image\.cohort[\s\S]*docker ps -aq[\s\S]*docker rm -f[\s\S]*docker volume rm -f[\s\S]*docker ps -aq[\s\S]*docker volume ls -q[\s\S]*cleanup_failed/u,
      ),
    });
    expect(
      job.steps?.find((step) => step.name === "Upload OpenClaw managed-image security evidence"),
    ).toMatchObject({
      if: "${{ always() }}",
      uses: "./.github/actions/upload-e2e-artifacts",
      with: {
        name: "managed-image-openclaw-security-evidence",
        path: "${{ env.E2E_ARTIFACT_DIR }}",
      },
    });
  });
});
