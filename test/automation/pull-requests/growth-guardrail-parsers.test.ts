// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { e2eAssertionBudget } from "../../helpers/e2e-assertion-budget";

import {
  addedJavaScriptViolations,
  conditionalGrowthViolations,
  diagnostics,
  dockerfileBudgetGrowthViolations,
  e2eAssertionBudgetGrowthViolations,
  loopGrowthViolations,
  onboardGrowthViolations,
  testOnly as checkTestOnly,
  testSizeViolations,
} from "../../helpers/growth-guardrail-checks";
import {
  type GrowthGuardrailDiff,
  loadGrowthGuardrailDiff,
  testOnly as diffTestOnly,
} from "../../helpers/growth-guardrail-diff";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    execFileSync: vi.fn(original.execFileSync),
    spawnSync: vi.fn(original.spawnSync),
  };
});

/** Build an in-memory PR diff so guardrail tests do not read repository files. */
function fixtureDiff(
  files: GrowthGuardrailDiff["files"],
  base: Readonly<Record<string, string>>,
  head: Readonly<Record<string, string>>,
  pullRequestNumber: number | null = null,
  exceptionPolicySource: "base" | "head" = pullRequestNumber === null ? "head" : "base",
): GrowthGuardrailDiff {
  return {
    files,
    pullRequestNumber,
    exceptionPolicySource,
    /**
     * Return each requested base-revision fixture file.
     *
     * @param paths - Repository-relative paths requested by the guardrail.
     * @returns A map from each path to fixture content or the missing-file marker.
     */
    async readBase(paths) {
      return new Map(paths.map((file) => [file, base[file] ?? null]));
    },
    /**
     * Return each requested candidate-revision fixture file.
     *
     * @param paths - Repository-relative paths requested by the guardrail.
     * @returns A map from each path to fixture content or the missing-file marker.
     */
    async readHead(paths) {
      return new Map(paths.map((file) => [file, head[file] ?? null]));
    },
  };
}

/** Register synthetic cases for the growth guardrail parsers and diagnostics. */
function defineCodebaseGrowthGuardrailTestSupport(): void {
  it.each([
    [undefined, undefined, "origin/v0"],
    ["main", undefined, "origin/main"],
    [" main ", undefined, "origin/main"],
    ["v0", undefined, "origin/v0"],
    ["", undefined, "origin/v0"],
    ["   ", undefined, "origin/v0"],
    ["main", "origin/custom", "origin/custom"],
  ] as const)("loads base %s with growth override %s from %s", async (base, override, expected) => {
    vi.stubEnv("PR_NUMBER", undefined);
    vi.stubEnv("GITHUB_BASE_REF", base);
    vi.stubEnv("NEMOCLAW_GROWTH_BASE_REF", override);
    vi.mocked(execFileSync)
      .mockReturnValueOnce("")
      .mockReturnValueOnce("base-revision\n")
      .mockReturnValueOnce("A\0test/example.test.ts\0")
      .mockReturnValueOnce("");
    vi.mocked(spawnSync).mockReturnValueOnce({
      pid: 0,
      output: [],
      stdout: "",
      stderr: "",
      status: 1,
      signal: null,
    });
    const diff = await loadGrowthGuardrailDiff();
    expect(diff.files).toEqual([{ filename: "test/example.test.ts", status: "added" }]);
    expect(execFileSync).toHaveBeenNthCalledWith(
      1,
      "git",
      ["rev-parse", "--verify", expected],
      expect.any(Object),
    );
    expect(execFileSync).toHaveBeenNthCalledWith(
      2,
      "git",
      ["merge-base", expected, "HEAD"],
      expect.any(Object),
    );
    expect(execFileSync).toHaveBeenNthCalledWith(
      3,
      "git",
      ["diff", "--name-status", "-z", "-M", "base-revision", "--"],
      expect.any(Object),
    );
  });

  it.each([
    ["pull_request", "head"],
    ["pull_request_target", "base"],
    ["workflow_dispatch", "base"],
    [undefined, "base"],
  ] as const)("selects %s exception policy from %s", (eventName, expected) => {
    expect(diffTestOnly.pullRequestExceptionPolicySource(eventName)).toBe(expected);
  });

  it("caches repeated blob reads across guardrail checks", () => {
    const read = vi.fn((file: string) => `${file} content`);
    const cache = new Map<string, string | null>();

    expect(diffTestOnly.readFilesCached(["test/a.test.ts"], cache, read)).toEqual(
      new Map([["test/a.test.ts", "test/a.test.ts content"]]),
    );
    expect(diffTestOnly.readFilesCached(["test/a.test.ts"], cache, read)).toEqual(
      new Map([["test/a.test.ts", "test/a.test.ts content"]]),
    );
    expect(read).toHaveBeenCalledOnce();
  });

  it("rejects an added JavaScript file without rejecting an existing JavaScript rename", () => {
    expect(
      addedJavaScriptViolations([
        { filename: "test/new.test.js", status: "added" },
        {
          filename: "test/new-name.test.js",
          previous_filename: "test/old-name.test.js",
          status: "renamed",
        },
      ]),
    ).toEqual(["test/new.test.js"]);
  });

  it("rejects growth in the onboarding entry point", async () => {
    const diff = fixtureDiff(
      [{ filename: "src/lib/onboard.ts", status: "modified" }],
      { "src/lib/onboard.ts": "first\n" },
      { "src/lib/onboard.ts": "first\nsecond\n" },
    );
    expect(await onboardGrowthViolations(diff)).toEqual(["src/lib/onboard.ts grew by 1 line(s)"]);
  });

  /** Separate failures identify both the visible and byte-level budget increases. */
  async function rejectDockerfileLineAndByteGrowth(): Promise<void> {
    const diff = fixtureDiff(
      [{ filename: "Dockerfile", status: "modified" }],
      { Dockerfile: "FROM scratch\nRUN true\n" },
      { Dockerfile: "FROM scratch\nRUN true\nCOPY setup /setup\nRUN /setup\n" },
    );
    expect(await dockerfileBudgetGrowthViolations(diff)).toEqual([
      "Dockerfile line budget increased from 2 to 4",
      "Dockerfile byte budget increased from 22 to 51",
    ]);
  }

  it("rejects root Dockerfile line and byte growth", rejectDockerfileLineAndByteGrowth);

  /** Byte growth closes the bypass left by instruction and physical-line counters. */
  async function rejectDockerfileSameLineGrowth(): Promise<void> {
    const diff = fixtureDiff(
      [{ filename: "Dockerfile", status: "modified" }],
      { Dockerfile: "FROM scratch\nRUN true\n" },
      { Dockerfile: "FROM scratch\nRUN true && second\n" },
    );
    expect(await dockerfileBudgetGrowthViolations(diff)).toEqual([
      "Dockerfile byte budget increased from 22 to 32",
    ]);

    const multibyteDiff = fixtureDiff(
      [{ filename: "Dockerfile", status: "modified" }],
      { Dockerfile: "FROM scratch\nRUN echo\n" },
      { Dockerfile: "FROM scratch\nRUN echo é\n" },
    );
    expect(await dockerfileBudgetGrowthViolations(multibyteDiff)).toEqual([
      "Dockerfile byte budget increased from 22 to 25",
    ]);
  }

  it("rejects root Dockerfile growth within an existing line", rejectDockerfileSameLineGrowth);

  /** Comments share the budget because the ratchet applies to the complete producer file. */
  async function rejectDockerfileDocumentationGrowth(): Promise<void> {
    const diff = fixtureDiff(
      [{ filename: "Dockerfile", status: "modified" }],
      { Dockerfile: "FROM scratch\n" },
      { Dockerfile: "# Managed image recipe\nFROM scratch\n" },
    );
    expect(await dockerfileBudgetGrowthViolations(diff)).toEqual([
      "Dockerfile line budget increased from 1 to 2",
      "Dockerfile byte budget increased from 13 to 36",
    ]);
  }

  it("rejects documentation-only root Dockerfile growth", rejectDockerfileDocumentationGrowth);

  /** The ratchet permits simplification without a maintainer override. */
  async function allowDockerfileBudgetShrinkage(): Promise<void> {
    const diff = fixtureDiff(
      [{ filename: "Dockerfile", status: "modified" }],
      { Dockerfile: "FROM scratch\nRUN true\n" },
      { Dockerfile: "FROM scratch\n" },
    );
    expect(await dockerfileBudgetGrowthViolations(diff)).toEqual([]);
  }

  it("allows the root Dockerfile budget to shrink", allowDockerfileBudgetShrinkage);

  it("allows the trusted-base Dockerfile ceiling only (#11105)", async () => {
    const policy = JSON.stringify({
      schemaVersion: 1,
      exceptions: [{ pullRequest: 11105, maxLines: 4, maxBytes: 51 }],
    });
    const files = [{ filename: "Dockerfile", status: "modified" }] as const;
    const base = {
      Dockerfile: "FROM scratch\nRUN true\n",
      "ci/dockerfile-growth-exceptions.json": policy,
    };
    const head = {
      Dockerfile: "FROM scratch\nRUN true\nCOPY setup /setup\nRUN /setup\n",
    };

    expect(await dockerfileBudgetGrowthViolations(fixtureDiff(files, base, head, 11105))).toEqual(
      [],
    );
    expect(await dockerfileBudgetGrowthViolations(fixtureDiff(files, base, head, 11106))).toEqual([
      "Dockerfile line budget increased from 2 to 4",
      "Dockerfile byte budget increased from 22 to 51",
    ]);
  });

  it("rejects either approved Dockerfile ceiling when exceeded (#11105)", async () => {
    const policy = JSON.stringify({
      schemaVersion: 1,
      exceptions: [{ pullRequest: 11105, maxLines: 3, maxBytes: 40 }],
    });
    const diff = fixtureDiff(
      [{ filename: "Dockerfile", status: "modified" }],
      {
        Dockerfile: "FROM scratch\nRUN true\n",
        "ci/dockerfile-growth-exceptions.json": policy,
      },
      { Dockerfile: "FROM scratch\nRUN true\nCOPY setup /setup\nRUN /setup\n" },
      11105,
    );

    expect(await dockerfileBudgetGrowthViolations(diff)).toEqual([
      "Dockerfile line budget exceeded the PR #11105 maximum of 3 with 4",
      "Dockerfile byte budget exceeded the PR #11105 maximum of 40 with 51",
    ]);
  });

  it("does not let a candidate revision add its own Dockerfile exception", async () => {
    const candidatePolicy = JSON.stringify({
      schemaVersion: 1,
      exceptions: [{ pullRequest: 11106, maxLines: 4, maxBytes: 51 }],
    });
    const diff = fixtureDiff(
      [
        { filename: "Dockerfile", status: "modified" },
        {
          filename: "ci/dockerfile-growth-exceptions.json",
          status: "modified",
        },
      ],
      {
        Dockerfile: "FROM scratch\nRUN true\n",
        "ci/dockerfile-growth-exceptions.json": JSON.stringify({
          schemaVersion: 1,
          exceptions: [],
        }),
      },
      {
        Dockerfile: "FROM scratch\nRUN true\nCOPY setup /setup\nRUN /setup\n",
        "ci/dockerfile-growth-exceptions.json": candidatePolicy,
      },
      11106,
    );

    expect(await dockerfileBudgetGrowthViolations(diff)).toEqual([
      "Dockerfile line budget increased from 2 to 4",
      "Dockerfile byte budget increased from 22 to 51",
    ]);
  });

  /** The remediation text records the escalation path for intentional growth. */
  function requireDockerfileBudgetDecision(): void {
    const message = diagnostics.dockerfileBudget(["Dockerfile byte budget increased"]);
    expect(message).toContain("Host-side stock Dockerfile onboarding is deprecated");
    expect(message).toContain("managed-image startup profile, bootstrap, or runtime-provider path");
    expect(message).toContain("record a maintainer decision before increasing this budget");
  }

  it(
    "requires a maintainer decision to increase the root Dockerfile budget",
    requireDockerfileBudgetDecision,
  );

  it("rejects a larger default test file budget", async () => {
    const diff = fixtureDiff(
      [{ filename: "ci/test-file-size-budget.json", status: "modified" }],
      { "ci/test-file-size-budget.json": '{"defaultMaxLines":1500}' },
      { "ci/test-file-size-budget.json": '{"defaultMaxLines":2000}' },
    );
    expect(await testSizeViolations(diff)).toContain("defaultMaxLines increased from 1500 to 2000");
  });

  it("accepts the initial live E2E assertion budget", async () => {
    const budget = e2eAssertionBudget(1);
    const diff = fixtureDiff(
      [{ filename: "ci/e2e-assertion-budget.json", status: "added" }],
      {},
      { "ci/e2e-assertion-budget.json": budget },
    );

    expect(await e2eAssertionBudgetGrowthViolations(diff)).toEqual([]);
  });

  it("accepts a lower live E2E assertion budget", async () => {
    const diff = fixtureDiff(
      [{ filename: "ci/e2e-assertion-budget.json", status: "modified" }],
      { "ci/e2e-assertion-budget.json": e2eAssertionBudget(2) },
      { "ci/e2e-assertion-budget.json": e2eAssertionBudget(1) },
    );

    expect(await e2eAssertionBudgetGrowthViolations(diff)).toEqual([]);
  });

  it("rejects a larger live E2E assertion budget and changed reference", async () => {
    const diff = fixtureDiff(
      [{ filename: "ci/e2e-assertion-budget.json", status: "modified" }],
      { "ci/e2e-assertion-budget.json": e2eAssertionBudget(1) },
      { "ci/e2e-assertion-budget.json": e2eAssertionBudget(2, "c".repeat(40)) },
    );
    const violations = await e2eAssertionBudgetGrowthViolations(diff);

    expect(violations).toContain("live E2E assertion reference metadata changed");
    expect(violations).toContain("direct.expectCalls increased from 1 to 2");
    expect(violations).toContain(
      "test/e2e/live/example.test.ts directExpectCalls increased from 1 to 2",
    );
  });

  it.each([
    { label: "approved PR", pr: 10341, policyAtHead: false, change: "none", approved: true },
    { label: "local hook", pr: null, policyAtHead: false, change: "none", approved: true },
    {
      label: "local candidate policy",
      pr: null,
      policyAtHead: true,
      change: "none",
      approved: true,
    },
    { label: "another PR", pr: 10342, policyAtHead: false, change: "none", approved: false },
    { label: "candidate policy", pr: 10341, policyAtHead: true, change: "none", approved: false },
    { label: "changed base", pr: 10341, policyAtHead: false, change: "base", approved: false },
    { label: "changed candidate", pr: 10341, policyAtHead: false, change: "head", approved: false },
  ])("matches an approved E2E budget transition: $label", async (scenario) => {
    const base = e2eAssertionBudget(1);
    const head = e2eAssertionBudget(2);
    const policy = JSON.stringify({
      schemaVersion: 1,
      exceptions: [
        {
          pullRequest: 10341,
          baseBudgetSha256: createHash("sha256").update(base).digest("hex"),
          headBudgetSha256: createHash("sha256").update(head).digest("hex"),
        },
      ],
    });
    const policyPath = "ci/e2e-assertion-growth-exceptions.json";
    const diff = fixtureDiff(
      [{ filename: "ci/e2e-assertion-budget.json", status: "modified" }],
      {
        "ci/e2e-assertion-budget.json": scenario.change === "base" ? `${base}\n` : base,
        ...(!scenario.policyAtHead ? { [policyPath]: policy } : {}),
      },
      {
        "ci/e2e-assertion-budget.json": scenario.change === "head" ? e2eAssertionBudget(3) : head,
        [policyPath]: policy,
      },
      scenario.pr,
    );
    const violations = await e2eAssertionBudgetGrowthViolations(diff);
    expect(violations.length === 0).toBe(scenario.approved);
  });

  it("allows the approved branch policy in candidate CI while enforcing the PR identity", async () => {
    const base = e2eAssertionBudget(1);
    const head = e2eAssertionBudget(2);
    const policy = JSON.stringify({
      schemaVersion: 1,
      exceptions: [
        {
          pullRequest: 10341,
          baseBudgetSha256: createHash("sha256").update(base).digest("hex"),
          headBudgetSha256: createHash("sha256").update(head).digest("hex"),
        },
      ],
    });
    const diff = fixtureDiff(
      [{ filename: "ci/e2e-assertion-budget.json", status: "modified" }],
      { "ci/e2e-assertion-budget.json": base },
      {
        "ci/e2e-assertion-budget.json": head,
        "ci/e2e-assertion-growth-exceptions.json": policy,
      },
      10341,
      diffTestOnly.pullRequestExceptionPolicySource("pull_request"),
    );
    expect(await e2eAssertionBudgetGrowthViolations(diff)).toEqual([]);
    expect(
      await e2eAssertionBudgetGrowthViolations({ ...diff, pullRequestNumber: 10342 }),
    ).not.toEqual([]);
  });

  it.each([
    { schemaVersion: 2, exceptions: [] },
    { schemaVersion: 1, exceptions: null },
    { schemaVersion: 1, exceptions: [null] },
    { schemaVersion: 1, exceptions: [{ pullRequest: 0 }] },
    { schemaVersion: 1, exceptions: [{ pullRequest: 10341, baseBudgetSha256: "invalid" }] },
  ])("rejects malformed trusted E2E exception policy: %j", async (policy) => {
    const diff = fixtureDiff(
      [{ filename: "ci/e2e-assertion-budget.json", status: "modified" }],
      {
        "ci/e2e-assertion-budget.json": e2eAssertionBudget(1),
        "ci/e2e-assertion-growth-exceptions.json": JSON.stringify(policy),
      },
      { "ci/e2e-assertion-budget.json": e2eAssertionBudget(2) },
      10341,
    );
    await expect(e2eAssertionBudgetGrowthViolations(diff)).rejects.toThrow();
  });

  it("rejects an omitted live E2E assertion budget unless its test was removed", async () => {
    const withoutFile = JSON.parse(e2eAssertionBudget(1)) as {
      limits: { files: Record<string, unknown> };
    };
    withoutFile.limits.files = {};
    const base = { "ci/e2e-assertion-budget.json": e2eAssertionBudget(1) };
    const head = {
      "ci/e2e-assertion-budget.json": JSON.stringify(withoutFile),
    };

    const omitted = fixtureDiff(
      [{ filename: "ci/e2e-assertion-budget.json", status: "modified" }],
      base,
      head,
    );
    expect(await e2eAssertionBudgetGrowthViolations(omitted)).toContain(
      "test/e2e/live/example.test.ts omitted its live E2E assertion budget",
    );

    const removed = fixtureDiff(
      [
        { filename: "ci/e2e-assertion-budget.json", status: "modified" },
        { filename: "test/e2e/live/example.test.ts", status: "removed" },
      ],
      base,
      head,
    );
    expect(await e2eAssertionBudgetGrowthViolations(removed)).toEqual([]);
  });

  it("carries a live E2E assertion budget across a test rename", async () => {
    const renamed = "test/e2e/live/renamed.test.ts";
    const diff = fixtureDiff(
      [
        { filename: "ci/e2e-assertion-budget.json", status: "modified" },
        {
          filename: renamed,
          previous_filename: "test/e2e/live/example.test.ts",
          status: "renamed",
        },
      ],
      { "ci/e2e-assertion-budget.json": e2eAssertionBudget(2) },
      {
        "ci/e2e-assertion-budget.json": e2eAssertionBudget(1, "a".repeat(40), renamed),
      },
    );

    expect(await e2eAssertionBudgetGrowthViolations(diff)).toEqual([]);
  });

  it("rejects a changed test that is missing from the latest PR commit", async () => {
    const diff = fixtureDiff(
      [{ filename: "test/example.test.ts", status: "modified" }],
      { "ci/test-file-size-budget.json": '{"defaultMaxLines":1500}' },
      {},
    );
    expect(await testSizeViolations(diff)).toContain(
      "test/example.test.ts was not found at the latest PR commit",
    );
  });

  it("asks for a stale legacy budget to be removed when its test is deleted", async () => {
    const budget = '{"defaultMaxLines":1500,"legacyMaxLines":{"test/legacy.test.ts":1}}';
    const diff = fixtureDiff(
      [{ filename: "test/legacy.test.ts", status: "removed" }],
      {
        "ci/test-file-size-budget.json": budget,
        "test/legacy.test.ts": "legacy\n",
      },
      { "ci/test-file-size-budget.json": budget },
    );
    expect(await testSizeViolations(diff)).toEqual([
      "test/legacy.test.ts no longer exists; remove its legacy budget 1",
    ]);
  });

  it("reports an oversized changed legacy test once", async () => {
    const budget = '{"defaultMaxLines":1500,"legacyMaxLines":{"test/legacy.test.ts":1}}';
    const diff = fixtureDiff(
      [{ filename: "test/legacy.test.ts", status: "modified" }],
      {
        "ci/test-file-size-budget.json": budget,
        "test/legacy.test.ts": "legacy\n",
      },
      {
        "ci/test-file-size-budget.json": budget,
        "test/legacy.test.ts": "legacy\ngrowth\n",
      },
    );
    expect(await testSizeViolations(diff)).toEqual([
      "test/legacy.test.ts has 2 lines, above its budget 1",
    ]);
  });

  it("rejects a new if statement in a changed test file", async () => {
    const diff = fixtureDiff(
      [{ filename: "test/example.test.ts", status: "modified" }],
      { "test/example.test.ts": "it('works', () => expect(ok).toBe(true));" },
      { "test/example.test.ts": "it('works', () => { if (ok) expect(ok).toBe(true); });" },
    );
    expect(await conditionalGrowthViolations(diff)).toEqual([
      "test/example.test.ts: 1 if statement(s), up from 0",
    ]);
  });

  it("rejects a new loop in a changed test callback", async () => {
    const diff = fixtureDiff(
      [{ filename: "test/example.test.ts", status: "modified" }],
      { "test/example.test.ts": "it('works', () => expect(rows).toBeDefined());" },
      {
        "test/example.test.ts":
          "it('works', () => { for (const row of rows) expect(row).toBeDefined(); });",
      },
    );
    expect(await loopGrowthViolations(diff)).toEqual([
      "test/example.test.ts: 1 test loop(s), up from 0",
    ]);
  });

  it.each([
    ["if statements", conditionalGrowthViolations, "if (ok) expect(ok).toBe(true);"],
    [
      "test loops",
      loopGrowthViolations,
      "for (const row of rows) it(row.name, () => expect(row).toBeDefined());",
    ],
  ])("compares %s across a renamed test", async (_name, violations, addedSyntax) => {
    const file = {
      filename: "test/new.test.ts",
      previous_filename: "test/old.test.ts",
      status: "renamed",
    };
    const base = "it('works', () => expect(ok).toBe(true));";

    expect(
      await violations(
        fixtureDiff([file], { "test/old.test.ts": base }, { "test/new.test.ts": base }),
      ),
    ).toEqual([]);
    expect(
      await violations(
        fixtureDiff(
          [file],
          { "test/old.test.ts": base },
          { "test/new.test.ts": `${base}\n${addedSyntax}` },
        ),
      ),
    ).toHaveLength(1);
  });

  it.each([
    ["plain assertion", "it('works', () => expect(true).toBe(true));", 0],
    ["conditional assertion", "it('works', () => { if (ok) expect(ok).toBe(true); });", 1],
  ])("counts if statements in %s", (_name, source, expected) => {
    expect(checkTestOnly.countIfStatements("test/example.test.ts", source)).toBe(expected);
  });

  it.each([
    ["plain assertion", "it('works', () => expect(true).toBe(true));", 0],
    [
      "test callback loop",
      "it('works', () => { for (const row of rows) expect(row).toBe(1); });",
      1,
    ],
    [
      "table definition loop",
      "for (const row of rows) it(row.name, () => expect(row).toBe(1));",
      1,
    ],
    [
      "named test callback loop",
      "function verifyRows() { for (const row of rows) expect(row).toBe(1); } it('works', verifyRows);",
      1,
    ],
    [
      "one-use loop helper",
      "function collect(rows) { for (const row of rows) consume(row); } it('works', () => collect(rows));",
      1,
    ],
    [
      "thin callback-forwarding helper",
      "function repeat(rows, action) { for (const row of rows) action(row); } it('works', () => repeat(rows, (row) => expect(row).toBe(1)));",
      1,
    ],
    [
      "callback-forwarding helper declared inside a test",
      "it('works', () => { function repeat(rows, action) { for (const row of rows) action(row); } repeat(rows, (row) => expect(row).toBe(1)); });",
      1,
    ],
    [
      "reused setup helper",
      "function collect(rows) { for (const row of rows) consume(row); } it('works', () => collect(rows)); it('also works', () => collect(moreRows));",
      0,
    ],
    [
      "same-named helpers in different lexical scopes",
      "function collect(rows) { for (const row of rows) consume(row); } it('outer', () => collect(rows)); it('nested', () => { function collect(value) { consume(value); } collect(value); });",
      1,
    ],
    [
      "uncalled nested helper loop",
      "it('works', () => { function collect(rows) { for (const row of rows) consume(row); } expect(ok).toBe(true); });",
      0,
    ],
    ["support helper loop", "function collect(rows) { for (const row of rows) consume(row); }", 0],
  ])("counts test loops in %s", (_name, source, expected) => {
    expect(checkTestOnly.countTestLoops("test/example.test.ts", source)).toBe(expected);
  });

  it("parses renamed and added files from a zero-delimited Git diff", () => {
    expect(diffTestOnly.parseChangedFiles("R100\0old.ts\0new.ts\0A\0added.ts\0")).toEqual([
      { filename: "new.ts", previous_filename: "old.ts", status: "renamed" },
      { filename: "added.ts", status: "added" },
    ]);
  });

  it("compares a main merge worktree with its MERGE_HEAD commit", () => {
    expect(diffTestOnly.selectLocalComparisonBase("branch-base", "main-head", true)).toBe(
      "main-head",
    );
  });

  it("keeps the branch merge base outside a main merge", () => {
    expect(diffTestOnly.selectLocalComparisonBase("branch-base", null, false)).toBe("branch-base");
    expect(diffTestOnly.selectLocalComparisonBase("branch-base", "topic-head", false)).toBe(
      "branch-base",
    );
  });

  it("accepts only conclusive Git ancestry probe results", () => {
    expect(diffTestOnly.parseAncestorProbe(0, undefined)).toBe(true);
    expect(diffTestOnly.parseAncestorProbe(1, undefined)).toBe(false);
    expect(() => diffTestOnly.parseAncestorProbe(128, undefined)).toThrow(
      "git merge-base --is-ancestor failed with status 128",
    );
    expect(() => diffTestOnly.parseAncestorProbe(null, new Error("spawn failed"))).toThrow(
      "spawn failed",
    );
  });
}

describe("codebase growth guardrail test support", defineCodebaseGrowthGuardrailTestSupport);
