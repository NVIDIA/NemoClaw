// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { allowedDocumentationPath } from "../../tools/post-merge-docs/contract.mts";
import { publishDocumentation, pullBody } from "../../tools/post-merge-docs/publish.mts";
import { executePostMergeDocs } from "../../tools/post-merge-docs/run.mts";
import {
  TARGETS,
  v1AllowedDocumentationPath,
  v1ReleaseTarget,
} from "../../tools/post-merge-docs/target.mts";
import {
  FakeGitHub,
  type Fixture,
  emptyFixture,
  expectDraftNotice,
  fixture,
  git,
  repository,
  requestCount,
  runnerFixture,
  runnerTools,
  signOff,
  temporary,
  writeCount,
  removeTemporaryDirectories,
} from "../helpers/post-merge-docs-fixtures.ts";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTemporaryDirectories();
});

describe("v1 post-merge documentation target", () => {
  const v1RangeStartTag = "v0.1.0-rc.8";
  const v1TargetReleaseTag = "v0.1.0";
  const workflow = () =>
    parse(
      fs.readFileSync(
        new URL("../../.github/workflows/post-merge-docs-v1.yaml", import.meta.url),
        "utf8",
      ),
    );
  function gateStep(id: string, fixtureName: string, fixtureContent: string, script: string) {
    const step = workflow().jobs.gate.steps.find(
      (candidate: { id?: string }) => candidate.id === id,
    );
    const root = temporary("docs-v1-gate");
    fs.writeFileSync(path.join(root, fixtureName), fixtureContent);
    const output = path.join(root, "output");
    const run = (env: Record<string, string> = {}) =>
      execFileSync("bash", ["-c", `${script}\n${step.run}`], {
        cwd: root,
        env: { ...process.env, GITHUB_REPOSITORY: repository, GITHUB_OUTPUT: output, ...env },
        stdio: "pipe",
      });
    return { output, run };
  }
  const headSha = "a".repeat(40);
  const beforeSha = "b".repeat(40);
  // gh returns the v1 ancestry status, the push activity, and the push range comparison.
  type ChangedFile = string | { filename: string; previous_filename: string };
  function changes(ancestry: string, before: string, rangeStatus: string, files: ChangedFile[]) {
    const gate = gateStep(
      "changes",
      "activity.json",
      JSON.stringify([{ after: headSha, before }]),
      'gh() { case "$2" in */compare/v1...*) echo "$ANCESTRY" ;; */activity*) cat activity.json ;; *) printf %s "$RANGE" ;; esac; }',
    );
    const range = JSON.stringify({
      files: files.map((file) => (typeof file === "string" ? { filename: file } : file)),
      status: rangeStatus,
    });
    return {
      output: gate.output,
      run: () => gate.run({ ANCESTRY: ancestry, HEAD_SHA: headSha, RANGE: range }),
    };
  }
  function v1Runner(phase: "author" | "review") {
    const input = runnerFixture(phase, v1RangeStartTag);
    const headSha = input.env.GITHUB_SHA;
    input.env.POST_MERGE_DOCS_TARGET = "v1";
    input.env.POST_MERGE_DOCS_HEAD_SHA = headSha;
    input.env.POST_MERGE_DOCS_SOURCE_CHECKOUT = input.env.TRUSTED_CHECKOUT;
    // A workflow_run event sets GITHUB_SHA to main, so the runner must not use it for v1.
    input.env.GITHUB_SHA = "f".repeat(40);
    input.env.TRUSTED_CHECKOUT = process.cwd();
    return { headSha, input };
  }

  it.each([
    ["v0.1.0-rc.8", "v0.1.0"],
    ["v0.1.0-rc.12", "v0.1.0"],
    ["v0.1.0", "v0.1.1"],
    ["v0.2.3", "v0.2.4"],
  ])("targets the release after %s as %s", (tag, target) => {
    expect(v1ReleaseTarget(tag)).toBe(target);
  });
  it.each(["v0.0.150", "v1.0.0", "v0.1.0-rc1", "v0.1.0-msi-validation.1", "v0.01.0", "v0.1.0+b"])(
    "rejects %s as a v1 range start",
    (tag) => {
      expect(() => v1ReleaseTarget(tag)).toThrow("cannot produce a release target");
    },
  );
  it.each([
    ["docs/get-started/install.md", true],
    ["fern/pages.json", true],
    ["docs/reference/configuration.md", false],
    ["fern/docs.yml", false],
    ["fern/product.yml", false],
    ["internal-docs/contributing/documentation.md", false],
    ["docs/../crates/lib.rs", false],
  ])("allows v1 writer changes to %s: %s", (file, allowed) => {
    expect(v1AllowedDocumentationPath(file)).toBe(allowed);
  });
  it.each([
    "docs/../crates/lib.rs",
    "docs/.git/config",
    "docs/a//b.md",
    "docs/node_modules/x.md",
    "docs/space name.md",
    "docs/guide/",
  ])("rejects the unsafe path %s for both writers", (file) => {
    expect([allowedDocumentationPath(file), v1AllowedDocumentationPath(file)]).toEqual([
      false,
      false,
    ]);
  });
  // source-shape-contract: security -- The v1 publisher must receive only a patch that passed v1 validation and independent review.
  it("validates the candidate before review and publishes only the reviewed patch", () => {
    const { jobs } = workflow();
    const selected = {
      POST_MERGE_DOCS_HEAD_SHA: "${{ needs.gate.outputs.head_sha }}",
      POST_MERGE_DOCS_TARGET: "v1",
    };
    const extended = {
      ...selected,
      POST_MERGE_DOCS_PREVIOUS_SHA: "${{ needs.gate.outputs.previous_sha }}",
    };
    expect(jobs.author.env).toMatchObject(extended);
    expect(jobs.review.env).toMatchObject(extended);
    expect(jobs.publish.env).toMatchObject(selected);
    expect(jobs.validate.needs).toEqual(["gate", "author"]);
    expect(jobs.review.needs).toEqual(["gate", "author", "validate"]);
    expect(jobs.publish.needs).toEqual(["gate", "review"]);
    expect(JSON.stringify(jobs.validate)).toContain("${{ needs.author.outputs.artifact_id }}");
    expect(JSON.stringify(jobs.validate)).toContain("fern check");
    expect(JSON.stringify(jobs.publish)).toContain("${{ needs.review.outputs.artifact_id }}");
  });
  // source-shape-contract: security -- v1 code must never run in a job that holds the inference credential.
  it("runs v1 code only in the job without the inference credential", () => {
    const { jobs } = workflow();
    const credentialed = Object.keys(jobs).filter((name) =>
      JSON.stringify(jobs[name]).includes("secrets."),
    );
    const localActions = (name: string): string[] =>
      jobs[name].steps
        .map((step: { uses?: string }) => step.uses ?? "")
        .filter((uses: string) => uses.startsWith("./"));
    expect(credentialed).toEqual(["author", "review"]);
    expect(credentialed.flatMap(localActions)).toEqual([
      "./trusted/.github/actions/setup-reviewed-npm",
      "./trusted/.github/actions/setup-reviewed-npm",
    ]);
    expect(localActions("validate")).toEqual(["./.github/actions/setup-docs"]);
  });
  it("keeps v0 and v1 managed branches apart", () => {
    const v0Branch = `${TARGETS.main.headPrefix}${"a".repeat(12)}`;
    const v1Branch = `${TARGETS.v1.headPrefix}${"a".repeat(12)}`;
    expect(TARGETS.main.headPattern.test(v0Branch)).toBe(true);
    expect(TARGETS.main.headPattern.test(v1Branch)).toBe(false);
    expect(TARGETS.v1.headPattern.test(v1Branch)).toBe(true);
    expect(TARGETS.v1.headPattern.test(v0Branch)).toBe(false);
  });

  it.each([
    [
      "a push with a code commit before a docs commit",
      "identical",
      beforeSha,
      "ahead",
      ["crates/nemoclaw/src/main.rs", "docs/guide.md"],
      "true",
    ],
    ["an older v1 commit", "behind", beforeSha, "ahead", ["crates/nemoclaw/src/main.rs"], "true"],
    [
      "a documentation-only push",
      "identical",
      beforeSha,
      "ahead",
      ["docs/guide.md", "fern/pages.json"],
      "false",
    ],
    ["a push missing from the activity list", "identical", "", "ahead", ["docs/guide.md"], "true"],
    ["a branch-creating push", "identical", "0".repeat(40), "ahead", ["docs/guide.md"], "true"],
    ["a force push", "identical", beforeSha, "diverged", ["docs/guide.md"], "true"],
    [
      "a rename from code into docs",
      "identical",
      beforeSha,
      "ahead",
      [{ filename: "docs/examples/client.sh", previous_filename: "examples/client.sh" }],
      "true",
    ],
    [
      "a rename within docs",
      "identical",
      beforeSha,
      "ahead",
      [{ filename: "docs/new.md", previous_filename: "docs/old.md" }],
      "false",
    ],
  ] as Array<[string, string, string, string, ChangedFile[], string]>)(
    "gates %s with automate=%s",
    (_case, ancestry, before, rangeStatus, files, automate) => {
      const { output, run } = changes(ancestry, before, rangeStatus, files);
      run();
      expect(fs.readFileSync(output, "utf8")).toBe(`automate=${automate}\nhead_sha=${headSha}\n`);
    },
  );
  it.each([
    ["a newer v1 commit", "ahead", "newer=true"],
    ["a rerun of the covered commit", "identical", "newer=true"],
    ["an older v1 commit", "behind", "newer=false"],
  ])("lets the gate author %s only when the draft does not cover it", (_case, status, expected) => {
    const { output, run } = gateStep(
      "coverage",
      "covered.txt",
      beforeSha,
      'gh() { case "$2" in */commits/*) cat covered.txt ;; *) echo "$STATUS" ;; esac; }',
    );
    run({ HEAD_SHA: headSha, PREVIOUS_SHA: "c".repeat(40), STATUS: status });
    expect(fs.readFileSync(output, "utf8")).toBe(`${expected}\n`);
  });
  it("refuses a workflow run whose commit is not on v1", () => {
    const { output, run } = changes("diverged", beforeSha, "ahead", [
      "crates/nemoclaw/src/main.rs",
    ]);
    expect(run).toThrow();
    expect(fs.existsSync(output)).toBe(false);
  });
  it("selects only the managed v1 draft", () => {
    const api = new FakeGitHub(emptyFixture(), undefined, TARGETS.v1);
    api.installActive();
    const v1Pull = api.openPulls[0]!;
    const v0Pull = new FakeGitHub(emptyFixture()).pull();
    const { output, run } = gateStep(
      "scan",
      "pulls.json",
      JSON.stringify([v0Pull, v1Pull]),
      "gh() { cat pulls.json; }",
    );
    run();
    expect(fs.readFileSync(output, "utf8")).toBe(
      `automate=true\nprevious_sha=${api.existingSha}\n`,
    );
  });

  it("authors from the v1 commit and v1 writing rules", () => {
    const { headSha, input } = v1Runner("author");
    const { state, tools } = runnerTools(input);
    executePostMergeDocs(input.env, tools);
    expect(fs.readFileSync(path.join(input.root, "artifact/docs.patch"), "utf8")).toContain(
      "+authored",
    );
    expect(git(path.join(input.root, "work/repo"), ["rev-parse", "HEAD"])).toBe(headSha);
    const task = fs.readFileSync(path.join(input.root, "config/task.txt"), "utf8");
    expect(task).toContain("internal-docs/contributing/documentation.md");
    expect(task).toContain("Update only files under docs/ or fern/pages.json.");
    expect(task).not.toContain("docs/AGENTS.md");
    expect(state.createArgs[state.createArgs.indexOf("--policy") + 1]).toBe(
      path.join(process.cwd(), "tools/pr-merge-conflict-fixer/policy.yaml"),
    );
    expect(state.deleted).toBe(true);
  });
  it("rejects a v1 candidate that edits the generated configuration reference", () => {
    const { input } = v1Runner("author");
    const source = input.env.POST_MERGE_DOCS_SOURCE_CHECKOUT!;
    fs.mkdirSync(path.join(source, "docs/reference"));
    fs.writeFileSync(path.join(source, "docs/reference/configuration.md"), "generated\n");
    git(source, ["add", "."]);
    git(source, ["commit", "-m", "docs: generate reference"]);
    input.env.POST_MERGE_DOCS_HEAD_SHA = git(source, ["rev-parse", "HEAD"]);
    const { state, tools } = runnerTools(input);
    state.author = (repository) =>
      fs.writeFileSync(path.join(repository, "docs/reference/configuration.md"), "edited\n");
    expect(() => executePostMergeDocs(input.env, tools)).toThrow(
      "unsupported path: docs/reference/configuration.md",
    );
    expect(state.deleted).toBe(true);
  });
  it("records the v1 release target for the approved candidate", () => {
    const { headSha, input } = v1Runner("review");
    executePostMergeDocs(input.env, runnerTools(input).tools);
    expect(
      JSON.parse(fs.readFileSync(path.join(input.root, "artifact/review.json"), "utf8")),
    ).toMatchObject({
      mainSha: headSha,
      rangeStartTag: v1RangeStartTag,
      targetReleaseTag: v1TargetReleaseTag,
    });
  });

  it("creates a verified draft PR into v1", async () => {
    const value = fixture();
    const api = new FakeGitHub(value, undefined, TARGETS.v1);
    await publishDocumentation({
      artifactDirectory: v1Artifact(value),
      expectedMainSha: value.mainSha,
      expectedRepository: repository,
      request: api.request,
      sourceRepository: value.source,
      target: TARGETS.v1,
    });
    expect(api.commitBodies[0]).toMatchObject({
      message: `docs: catch up after v1\n\n${signOff}`,
      parents: [value.mainSha],
      tree: value.finalTree,
    });
    expect(api.branchRef?.ref).toBe(
      `refs/heads/automation/post-merge-docs-v1-${value.mainSha.slice(0, 12)}`,
    );
    const pull = api.openPulls[0]!;
    expect(pull.base.ref).toBe("v1");
    expect(pull.title).toBe("docs(v1): prepare v0.1.0 documentation");
    expect(pull.body).toContain("through the reviewed `v1` commit");
    expect(pull.body).toContain(
      "https://github.com/NVIDIA/NemoClaw/blob/main/docs/AUTOMATION.md#v1-post-merge-documentation-catch-up",
    );
    expect(requestCount(api, "POST", "/pulls")).toBe(1);
    expectDraftNotice(api);
  });
  function publishV1(value: Fixture, api: FakeGitHub, approved = v1Artifact(value)) {
    return publishDocumentation({
      artifactDirectory: approved,
      expectedMainSha: value.mainSha,
      expectedRepository: repository,
      request: api.request,
      sourceRepository: value.source,
      target: TARGETS.v1,
    });
  }
  function v1Artifact(value: Fixture, rangeStart = v1RangeStartTag, previousSha = ""): string {
    const directory = temporary("docs-v1-artifact");
    fs.writeFileSync(path.join(directory, "docs.patch"), value.patch);
    fs.writeFileSync(
      path.join(directory, "review.json"),
      JSON.stringify({
        mainSha: value.mainSha,
        outcome: "approved",
        patchSha256: createHash("sha256").update(value.patch).digest("hex"),
        previousSha,
        rangeStartTag: rangeStart,
        repository,
        targetReleaseTag: v1ReleaseTarget(rangeStart),
        version: 3,
      }),
    );
    return directory;
  }
  // An open v1 draft whose untouched workflow metadata records the rc.7 range.
  function v1DraftFromEarlierCandidate(value: Fixture) {
    const api = new FakeGitHub(value, undefined, TARGETS.v1);
    api.activeBody = pullBody(repository, "v0.1.0-rc.7", "v0.1.0", TARGETS.v1);
    api.activeTitle = TARGETS.v1.pullTitle("v0.1.0");
    api.installActive();
    return api;
  }
  it("publishes after a later v1 push that contains the reviewed commit", async () => {
    const value = fixture();
    const api = new FakeGitHub(value, undefined, TARGETS.v1);
    api.liveSha = "f".repeat(40);
    api.compareStatus = "ahead";
    await expect(publishV1(value, api)).resolves.toBeUndefined();
    expect(api.openPulls[0]?.base.ref).toBe("v1");
    expectDraftNotice(api);
  });
  it("refreshes untouched draft metadata after a new release candidate tag", async () => {
    const value = fixture();
    const api = v1DraftFromEarlierCandidate(value);
    await expect(
      publishV1(value, api, v1Artifact(value, v1RangeStartTag, api.existingSha)),
    ).resolves.toBeUndefined();
    expect(api.branchRef?.object.sha).toBe(api.commitSha);
    expect(api.openPulls[0]?.body).toBe(
      pullBody(repository, v1RangeStartTag, v1TargetReleaseTag, TARGETS.v1),
    );
    expect(requestCount(api, "PATCH")).toBe(1);
    expectDraftNotice(api);
  });
  it("records the reviewed v1 commit when a range refresh adds no documentation", async () => {
    const value = emptyFixture();
    const api = v1DraftFromEarlierCandidate(value);
    await publishV1(value, api, v1Artifact(value, v1RangeStartTag, api.existingSha));
    expect(api.commitBodies[0]).toMatchObject({ parents: [api.existingSha, value.mainSha] });
    expect(api.openPulls[0]?.body).toContain("after `v0.1.0-rc.8`");
    expect(requestCount(api, "PATCH")).toBe(1);
  });
  it("leaves the metadata unchanged when a person marks the draft ready during publication", async () => {
    const value = fixture();
    const api = v1DraftFromEarlierCandidate(value);
    api.afterWrite = () => {
      api.openPulls[0]!.draft = false;
    };
    await expect(
      publishV1(value, api, v1Artifact(value, v1RangeStartTag, api.existingSha)),
    ).rejects.toThrow("managed documentation PR changed during publication");
    expect(api.openPulls[0]?.body).toContain("after `v0.1.0-rc.7`");
    expect(requestCount(api, "PATCH")).toBe(0);
  });
  it("stops without writes when a person edited the v1 draft metadata", async () => {
    const value = fixture();
    const api = v1DraftFromEarlierCandidate(value);
    api.openPulls[0]!.body += "\nMaintainer note.";
    await expect(
      publishV1(value, api, v1Artifact(value, v1RangeStartTag, api.existingSha)),
    ).rejects.toThrow("title or body no longer matches");
    expect(writeCount(api) + requestCount(api, "PATCH")).toBe(0);
  });
  it("leaves the metadata unchanged when a person moves the draft branch during publication", async () => {
    const value = fixture();
    const api = v1DraftFromEarlierCandidate(value);
    api.afterWrite = () => {
      api.branchRef = { object: { sha: "9".repeat(40) } };
    };
    await expect(
      publishV1(value, api, v1Artifact(value, v1RangeStartTag, api.existingSha)),
    ).rejects.toThrow("managed documentation PR changed during publication");
    expect(requestCount(api, "PATCH")).toBe(0);
  });
  it("does not reopen a draft that a maintainer closed without deleting its branch", async () => {
    const value = fixture();
    const api = new FakeGitHub(value, undefined, TARGETS.v1);
    api.installOrphan();
    api.closedPulls = [{ number: 7 }];
    await expect(publishV1(value, api)).rejects.toThrow("belongs to a closed PR");
    expect(writeCount(api)).toBe(0);
  });
  it("records a newer reviewed v1 commit when the documentation tree is unchanged", async () => {
    const value = fixture();
    const api = new FakeGitHub(value, undefined, TARGETS.v1);
    api.activeBody = pullBody(repository, v1RangeStartTag, v1TargetReleaseTag, TARGETS.v1);
    api.activeTitle = TARGETS.v1.pullTitle(v1TargetReleaseTag);
    api.installActive(value.finalTree);
    await publishV1(value, api, v1Artifact(value, v1RangeStartTag, api.existingSha));
    expect(api.commitBodies[0]).toMatchObject({
      parents: [api.existingSha, value.mainSha],
      tree: value.finalTree,
    });
    expect(api.branchRef?.object.sha).toBe(api.commitSha);
    expect(requestCount(api, "PATCH")).toBe(0);
  });
  it("stops without writes when the draft already covers a newer v1 commit", async () => {
    const value = fixture();
    const api = v1DraftFromEarlierCandidate(value);
    api.coverageStatus = "behind";
    await expect(
      publishV1(value, api, v1Artifact(value, v1RangeStartTag, api.existingSha)),
    ).rejects.toThrow(`already covers v1 commit ${api.initialParent}`);
    expect(writeCount(api) + requestCount(api, "PATCH")).toBe(0);
  });
  it("stops when v1 no longer contains the reviewed commit", async () => {
    const value = fixture();
    const api = new FakeGitHub(value, undefined, TARGETS.v1);
    api.liveSha = "f".repeat(40);
    await expect(
      publishDocumentation({
        artifactDirectory: v1Artifact(value),
        expectedMainSha: value.mainSha,
        expectedRepository: repository,
        request: api.request,
        sourceRepository: value.source,
        target: TARGETS.v1,
      }),
    ).rejects.toThrow("v1 changed after documentation review");
    expect(writeCount(api)).toBe(0);
  });
  it("rejects a v1 approval that uses the v0 release rule", async () => {
    const value = fixture();
    const approved = v1Artifact(value);
    const reviewPath = path.join(approved, "review.json");
    const review = JSON.parse(fs.readFileSync(reviewPath, "utf8"));
    fs.writeFileSync(reviewPath, JSON.stringify({ ...review, targetReleaseTag: "v0.1.1" }));
    const api = new FakeGitHub(value, undefined, TARGETS.v1);
    await expect(
      publishDocumentation({
        artifactDirectory: approved,
        expectedMainSha: value.mainSha,
        expectedRepository: repository,
        request: api.request,
        sourceRepository: value.source,
        target: TARGETS.v1,
      }),
    ).rejects.toThrow("release target for this v1 commit");
  });
});
