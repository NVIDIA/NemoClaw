// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { nextPatchReleaseTag } from "../../tools/post-merge-docs/contract.mts";
import { configurePostMergeDocs, executePostMergeDocs } from "../../tools/post-merge-docs/run.mts";
import { docsTarget } from "../../tools/post-merge-docs/target.mts";
import type { OpenShellTools } from "../../tools/openshell-agent/runtime.mts";
import {
  FakeGitHub,
  type Fixture,
  type RunnerStage,
  artifact,
  emptyFixture,
  expectDraftNotice,
  fixture,
  git,
  managedBody,
  managedTitle,
  publish,
  rangeStartTag,
  removeTemporaryDirectories,
  repository,
  requestCount,
  runnerFixture,
  runnerTools,
  signOff,
  targetReleaseTag,
  temporary,
  writeCount,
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

function selection(pulls: unknown[]) {
  const workflow = parse(
    fs.readFileSync(
      new URL("../../.github/workflows/post-merge-docs.yaml", import.meta.url),
      "utf8",
    ),
  );
  const root = temporary("docs-selection");
  const fixture = path.join(root, "pulls.json");
  const output = path.join(root, "output");
  fs.writeFileSync(fixture, JSON.stringify(pulls));
  const run = () =>
    execFileSync(
      "bash",
      ["-c", `gh() { cat "$PULLS_FIXTURE"; }\n${workflow.jobs.gate.steps[0].run}`],
      {
        env: {
          ...process.env,
          GITHUB_REPOSITORY: repository,
          GITHUB_OUTPUT: output,
          PULLS_FIXTURE: fixture,
        },
        stdio: "pipe",
      },
    );
  return { run, output };
}

describe("post-merge documentation selection", () => {
  it.each(["absent", "draft", "ready"])(
    "selects the draft baseline when PR state is %s",
    (state) => {
      const api = new FakeGitHub(emptyFixture());
      api.installActive();
      const pull = api.openPulls[0]!;
      pull.draft = state !== "ready";
      const { run, output } = selection(state === "absent" ? [] : [pull]);
      run();
      expect(fs.readFileSync(output, "utf8")).toBe(
        `automate=${state !== "ready"}\nprevious_sha=${state === "absent" ? "" : api.existingSha}\n`,
      );
    },
  );
  it("stops selection when multiple managed PRs are open", () => {
    const api = new FakeGitHub(emptyFixture());
    api.installActive();
    const { run, output } = selection([...api.openPulls, ...api.openPulls]);
    expect(run).toThrow();
    expect(fs.existsSync(output)).toBe(false);
  });
});

describe("post-merge documentation target", () => {
  it("documents the v0 branch unless the v1 writer is selected", () => {
    expect(docsTarget({}).branch).toBe("v0");
    expect(docsTarget({ POST_MERGE_DOCS_TARGET: "v0" }).branch).toBe("v0");
    expect(docsTarget({ POST_MERGE_DOCS_TARGET: "v1" }).branch).toBe("v1");
  });
  it("rejects the retired main target", () => {
    expect(() => docsTarget({ POST_MERGE_DOCS_TARGET: "main" })).toThrow(
      "POST_MERGE_DOCS_TARGET must be v0 or v1",
    );
  });
});

describe("post-merge documentation publisher", () => {
  it("increments a canonical release tag", () => {
    expect(nextPatchReleaseTag("v1.2.3")).toBe("v1.2.4");
  });
  it.each(["v01.2.3", "v1.02.3", "v1.2.003"])("rejects non-canonical release tag %s", (tag) => {
    expect(() => nextPatchReleaseTag(tag)).toThrow("cannot produce a release target");
  });
  it("creates one verified branch and cumulative draft PR", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    await expect(publish(value, api)).resolves.toBeUndefined();
    expect(api.commitBodies[0]?.message).toBe(`docs: catch up after v0\n\n${signOff}`);
    expect(api.commitBodies[0]).toMatchObject({
      parents: [value.mainSha],
      tree: value.finalTree,
    });
    expect(api.branchRef?.object.sha).toBe(api.commitSha);
    expect(api.openPulls[0]?.title).toBe(managedTitle);
    expect(api.openPulls[0]?.body).toContain(
      "through the reviewed `v0` commit recorded as a parent of the latest workflow-created commit",
    );
    expect(api.openPulls[0]?.body).toContain(
      "https://github.com/NVIDIA/NemoClaw/blob/v0/docs/AUTOMATION.md#post-merge-documentation-catch-up",
    );
    expect(api.openPulls[0]?.body).not.toContain("## Release cutoff");
    expectDraftNotice(api);
  });
  it("creates no writes for an approved empty patch without an active PR", async () => {
    const value = emptyFixture();
    const api = new FakeGitHub(value);
    await publish(value, api);
    expect(writeCount(api)).toBe(0);
  });
  it("reports the exact orphaned branch when draft PR creation fails", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.beforePullCreation = () => {
      throw new Error("pull creation failed");
    };
    await expect(publish(value, api)).rejects.toThrow(
      `managed documentation branch ${api.branch} at ${api.commitSha} remains without a draft PR; PR creation failed: pull creation failed; follow https://github.com/NVIDIA/NemoClaw/blob/v0/docs/AUTOMATION.md#recover-an-orphaned-managed-branch`,
    );
    expect(api.branchRef?.object.sha).toBe(api.commitSha);
    expect(api.openPulls).toEqual([]);
    expect(requestCount(api, "POST", "/pulls")).toBe(1);
  });
  it("reports the exact orphaned branch when another managed PR appears", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.beforePullCreation = () => {
      const other = api.pull();
      api.openPulls = [
        {
          ...other,
          head: {
            ...other.head,
            ref: `automation/post-merge-docs-${"f".repeat(12)}`,
          },
          html_url: `https://github.com/${repository}/pull/43`,
          number: 43,
        },
      ];
      throw new Error("pull creation failed");
    };
    await expect(publish(value, api)).rejects.toThrow(
      `managed documentation branch ${api.branch} at ${api.commitSha} remains without a draft PR`,
    );
    expect(console.error).toHaveBeenCalledWith(
      `managed documentation branch ${api.branch} at ${api.commitSha} was created; if publication stops before draft PR creation, follow https://github.com/NVIDIA/NemoClaw/blob/v0/docs/AUTOMATION.md#recover-an-orphaned-managed-branch`,
    );
    expect(api.branchRef?.object.sha).toBe(api.commitSha);
    expect(api.openPulls[0]?.head.ref).not.toBe(api.branch);
  });
  it("succeeds without writes when an active draft has no new changes", async () => {
    const value = emptyFixture();
    const api = new FakeGitHub(value);
    api.installActive();
    await expect(publish(value, api)).resolves.toBeUndefined();
    expect(writeCount(api)).toBe(0);
    expectDraftNotice(api);
  });
  it("leaves a ready-for-review managed PR unchanged", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installActive();
    api.openPulls[0]!.draft = false;
    await publish(value, api);
    expect(api.branchRef?.object.sha).toBe(api.existingSha);
    expect(writeCount(api)).toBe(0);
  });
  it.each(["changed", "closed", "appeared"])(
    "rejects publication when the draft %s after authoring started",
    async (change) => {
      const value = fixture();
      const api = new FakeGitHub(value);
      api.installActive();
      const previousSha = change === "appeared" ? "" : api.existingSha;
      const approved = artifact(value, previousSha);
      const changes = {
        closed: () => {
          api.openPulls = [];
        },
        changed: () => api.projectPullHead(api.partialSha),
        appeared: () => undefined,
      };
      changes[change as keyof typeof changes]();
      await expect(publish(value, api, approved)).rejects.toThrow(
        "draft changed after authoring started",
      );
      expect(writeCount(api)).toBe(0);
      expect(api.branchRef?.object.sha).toBe(api.existingSha);
    },
  );
  it("rejects a patch whose digest was not approved", async () => {
    const value = emptyFixture();
    const approved = artifact(value);
    fs.writeFileSync(path.join(approved, "docs.patch"), "changed");
    const api = new FakeGitHub(value);
    await expect(publish(value, api, approved)).rejects.toThrow("does not approve the exact patch");
    expect(api.request).not.toHaveBeenCalled();
  });
  it("rejects a release target that is not the next patch", async () => {
    const value = emptyFixture();
    const approved = artifact(value);
    const reviewFile = path.join(approved, "review.json");
    const review = JSON.parse(fs.readFileSync(reviewFile, "utf8"));
    review.targetReleaseTag = "v1.0.2";
    fs.writeFileSync(reviewFile, JSON.stringify(review));
    const api = new FakeGitHub(value);
    await expect(publish(value, api, approved)).rejects.toThrow("release target");
    expect(api.request).not.toHaveBeenCalled();
  });
  it("preserves the publisher diagnostic for an invalid review range tag", async () => {
    const value = emptyFixture();
    const approved = artifact(value);
    const reviewFile = path.join(approved, "review.json");
    const review = JSON.parse(fs.readFileSync(reviewFile, "utf8"));
    review.rangeStartTag = "v01.0.0";
    fs.writeFileSync(reviewFile, JSON.stringify(review));
    const api = new FakeGitHub(value);
    await expect(publish(value, api, approved)).rejects.toThrow(
      "review range start tag cannot produce a release target",
    );
    expect(api.request).not.toHaveBeenCalled();
  });
  it.each(["src/bad.ts", "fern/package.json", "fern/.npmrc", "fern/components/CustomFooter.tsx"])(
    "rejects an approved patch at unsupported path %s",
    async (file) => {
      const value = fixture(file);
      const api = new FakeGitHub(value);
      await expect(publish(value, api)).rejects.toThrow("patch changes unsupported path");
      expect(writeCount(api)).toBe(0);
    },
  );
  it("stops when v0 moved after review", async () => {
    const value = emptyFixture();
    const api = new FakeGitHub(value);
    api.liveSha = "d".repeat(40);
    await expect(publish(value, api)).rejects.toThrow("v0 changed after documentation review");
  });
  it("fails when multiple managed documentation PRs are open", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installActive();
    api.openPulls.push({
      ...api.pull(),
      html_url: `https://github.com/${repository}/pull/43`,
      number: 43,
    });
    await expect(publish(value, api)).rejects.toThrow("multiple managed documentation PRs");
    expect(writeCount(api)).toBe(0);
  });
  it("refreshes the active PR with a verified fast-forward merge commit", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installActive();
    await expect(publish(value, api)).resolves.toBeUndefined();
    expect(api.commitBodies[0]).toMatchObject({
      parents: [api.existingSha, value.mainSha],
      tree: value.finalTree,
    });
    expect(api.branchRef?.object.sha).toBe(api.commitSha);
    expect(api.openPulls[0]?.head.sha).toBe(api.commitSha);
    expect(api.openPulls[0]?.body).toBe(managedBody);
    expect(api.openPulls[0]?.title).toBe(managedTitle);
    expect(requestCount(api, "POST", "/graphql")).toBe(1);
    expect(
      api.request.mock.calls.find(([method, url]) => method === "POST" && url === "/graphql")?.[2],
    ).toMatchObject({
      variables: {
        input: {
          refUpdates: [{ beforeOid: api.existingSha }],
        },
      },
    });
    expect(requestCount(api, "POST", "/pulls")).toBe(0);
    expectDraftNotice(api);
  });
  it("accepts a confirmed fast-forward before the PR head projection catches up", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installActive();
    api.projectPullHead = () => undefined;
    await expect(publish(value, api)).resolves.toBeUndefined();
    expect(api.branchRef?.object.sha).toBe(api.commitSha);
    expect(api.openPulls[0]?.head.sha).toBe(api.existingSha);
    expect(requestCount(api, "POST", "/graphql")).toBe(1);
    expectDraftNotice(api);
  });
  it("rejects a conditional update when the managed branch moves to an ancestor", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installActive();
    api.beforeRefUpdate = () => {
      api.branchRef = {
        object: { sha: api.initialParent },
        ref: `refs/heads/${api.branch}`,
      };
    };
    await expect(publish(value, api)).rejects.toThrow("conditional branch update rejected");
    expect(api.branchRef?.object.sha).toBe(api.initialParent);
    expect(
      api.request.mock.calls.find(([method, url]) => method === "POST" && url === "/graphql")?.[2],
    ).toMatchObject({
      variables: {
        input: {
          refUpdates: [{ beforeOid: api.existingSha }],
        },
      },
    });
  });
  it("stops without writes for exact previous workflow metadata", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installActive("e".repeat(40), undefined, true);
    await expect(publish(value, api)).rejects.toThrow(
      "managed documentation PR https://github.com/NVIDIA/NemoClaw/pull/42 uses previous workflow metadata; close this legacy draft so a later qualifying push can create a current workflow-owned draft, or mark the PR ready for review to transfer ownership",
    );
    expect(writeCount(api)).toBe(0);
  });
  it("stops without writes for previous metadata after a workflow refresh", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installPartiallyPublishedLegacy(value.finalTree);
    await expect(publish(value, api)).rejects.toThrow("uses previous workflow metadata");
    expect(writeCount(api)).toBe(0);
  });
  it("does not overwrite a concurrent edit to previous workflow metadata", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installActive("e".repeat(40), undefined, true);
    api.afterPullRead = () => {
      api.openPulls[0]!.title = "maintainer title";
      api.afterPullRead = () => undefined;
    };
    await expect(publish(value, api)).rejects.toThrow(
      "managed documentation PR changed during publication",
    );
    expect(writeCount(api)).toBe(0);
  });
  it("rejects a partially published legacy PR without a verified legacy parent", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installPartiallyPublishedLegacy();
    const previous = api.commits.get(api.existingSha)!;
    previous.verification = { verified: false };
    await expect(publish(value, api)).rejects.toThrow("not created by the workflow");
    expect(writeCount(api)).toBe(0);
  });
  it("names the managed PR and recovery paths when its metadata changes", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installActive();
    api.openPulls[0]!.title = "maintainer title";
    await expect(publish(value, api)).rejects.toThrow(
      "managed documentation PR https://github.com/NVIDIA/NemoClaw/pull/42 title or body no longer matches the workflow-owned release target; restore the previous workflow-authored title and body to resume updates on the next qualifying push, or mark the PR ready for review to transfer ownership",
    );
    expect(writeCount(api)).toBe(0);
  });
  it("does not add a redundant refresh when the active tree already matches", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installActive(value.finalTree);
    await expect(publish(value, api)).resolves.toBeUndefined();
    expect(writeCount(api)).toBe(0);
    expectDraftNotice(api);
  });
  it("rejects a human commit at the active branch head", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installActive("e".repeat(40), "maintainer@example.com");
    await expect(publish(value, api)).rejects.toThrow("not created by the workflow");
    expect(writeCount(api)).toBe(0);
  });
  it("rejects an active PR whose branch ref moved", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installActive();
    api.branchRef = { object: { sha: "d".repeat(40) } };
    await expect(publish(value, api)).rejects.toThrow("point to different commits");
    expect(writeCount(api)).toBe(0);
  });
  it("rejects an unmanaged branch for the current v0 commit", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.branchRef = { object: { sha: api.existingSha } };
    await expect(publish(value, api)).rejects.toThrow("unmanaged documentation branch");
    expect(writeCount(api)).toBe(0);
  });
  it("reconciles a verified orphan branch into exactly one draft PR", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installOrphan();
    await expect(publish(value, api)).resolves.toBeUndefined();
    expect(api.branchRef?.object.sha).toBe(api.existingSha);
    expect(api.openPulls).toHaveLength(1);
    expect(api.openPulls[0]?.head.sha).toBe(api.existingSha);
    expect(api.commitBodies).toEqual([]);
    expect(requestCount(api, "POST", "/pulls")).toBe(1);
    expect(requestCount(api, "POST", "/git/refs")).toBe(0);
    expect(requestCount(api, "POST", "/graphql")).toBe(0);
    expectDraftNotice(api);
  });
  it("preserves a concurrently attached draft while recovering an orphan", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installOrphan();
    api.beforePullCreation = () => {
      api.openPulls = [api.pull(managedBody, api.existingSha, managedTitle)];
      throw new Error("pull already attached");
    };
    await expect(publish(value, api)).resolves.toBeUndefined();
    expect(api.branchRef?.object.sha).toBe(api.existingSha);
    expect(api.openPulls).toHaveLength(1);
    expect(api.openPulls[0]?.head.sha).toBe(api.existingSha);
    expect(requestCount(api, "POST", "/pulls")).toBe(1);
    expectDraftNotice(api);
  });
  it("rejects an orphan branch whose workflow commit has the wrong parent", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installOrphan();
    api.commits.get(api.existingSha)!.parents = [{ sha: api.initialParent }];
    await expect(publish(value, api)).rejects.toThrow("unmanaged documentation branch");
    expect(writeCount(api)).toBe(0);
  });
  it("rejects an orphan branch whose tree differs from the approved patch", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installOrphan("e".repeat(40));
    await expect(publish(value, api)).rejects.toThrow("unmanaged documentation branch");
    expect(api.branchRef?.object.sha).toBe(api.existingSha);
    expect(api.openPulls).toEqual([]);
    expect(writeCount(api)).toBe(0);
  });
  it("reconciles exact lost branch and PR responses without retrying", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.afterWrite = () => {
      throw new Error("lost response");
    };
    await expect(publish(value, api)).resolves.toBeUndefined();
    expect(requestCount(api, "POST", "/pulls")).toBe(1);
    expect(requestCount(api, "POST", "/git/refs")).toBe(1);
    expectDraftNotice(api);
  });
  it("reconciles an applied conditional update after a lost response", async () => {
    const value = fixture();
    const api = new FakeGitHub(value);
    api.installActive();
    api.afterWrite = () => {
      throw new Error("lost response");
    };
    await expect(publish(value, api)).resolves.toBeUndefined();
    expect(api.branchRef?.object.sha).toBe(api.commitSha);
    expect(requestCount(api, "POST", "/graphql")).toBe(1);
    expectDraftNotice(api);
  });
});

describe("post-merge documentation runner", () => {
  it.each(["New guidance.\n", ""])(
    "preserves the previous draft when the author appends %j",
    async (additionalText) => {
      const input = runnerFixture("author");
      const source = input.env.TRUSTED_CHECKOUT;
      git(source, ["checkout", "-b", "draft", input.env.GITHUB_SHA]);
      fs.writeFileSync(path.join(source, "docs/previous.mdx"), "Previously reviewed guidance.\n");
      git(source, ["add", "."]);
      git(source, ["commit", "-m", "docs: previous draft"]);
      input.env.POST_MERGE_DOCS_PREVIOUS_SHA = git(source, ["rev-parse", "HEAD"]);
      git(source, ["checkout", "v0"]);
      input.env.GITHUB_SHA = git(source, ["rev-parse", "HEAD"]);
      const { state, tools } = runnerTools(input);
      state.author = (repository) => {
        expect(fs.readFileSync(path.join(repository, "docs/previous.mdx"), "utf8")).toBe(
          "Previously reviewed guidance.\n",
        );
        expect(fs.readFileSync(path.join(repository, "docs/guide.mdx"), "utf8")).toBe("later\n");
        fs.appendFileSync(path.join(repository, "docs/guide.mdx"), additionalText);
      };
      executePostMergeDocs(input.env, tools);
      const patch = fs.readFileSync(path.join(input.root, "artifact/docs.patch"), "utf8");
      expect(patch).toContain("+Previously reviewed guidance.");
      expect(patch.includes("+New guidance.")).toBe(Boolean(additionalText));
      expect(fs.readFileSync(path.join(input.root, "work/repo/docs/previous.mdx"), "utf8")).toBe(
        "Previously reviewed guidance.\n",
      );
      const value: Fixture = {
        finalTree: git(path.join(input.root, "work/repo"), ["write-tree"]),
        mainSha: input.env.GITHUB_SHA,
        patch: Buffer.from(patch),
        source,
      };
      input.env.POST_MERGE_DOCS_PHASE = "review";
      input.env.POST_MERGE_DOCS_CANDIDATE_DIR = input.env.POST_MERGE_DOCS_ARTIFACT_DIR;
      input.env.POST_MERGE_DOCS_ARTIFACT_DIR = path.join(input.root, "approved");
      executePostMergeDocs(input.env, runnerTools(input).tools);
      const api = new FakeGitHub(value, input.env.POST_MERGE_DOCS_PREVIOUS_SHA);
      api.installActive();
      await expect(
        publish(value, api, input.env.POST_MERGE_DOCS_ARTIFACT_DIR),
      ).resolves.toBeUndefined();
      expect(api.commitBodies[0]).toMatchObject({
        parents: [input.env.POST_MERGE_DOCS_PREVIOUS_SHA, input.env.GITHUB_SHA],
        tree: value.finalTree,
      });
      expectDraftNotice(api);
    },
  );

  it("stops before authoring when the draft conflicts with newer v0 changes", () => {
    const input = runnerFixture("author");
    const source = input.env.TRUSTED_CHECKOUT;
    git(source, ["checkout", "-b", "draft", input.env.GITHUB_SHA]);
    fs.writeFileSync(path.join(source, "docs/guide.mdx"), "Previous draft guidance.\n");
    git(source, ["commit", "-am", "docs: previous draft"]);
    input.env.POST_MERGE_DOCS_PREVIOUS_SHA = git(source, ["rev-parse", "HEAD"]);
    git(source, ["checkout", "v0"]);
    input.env.GITHUB_SHA = git(source, ["rev-parse", "HEAD"]);
    const { tools } = runnerTools(input);
    const run = () => executePostMergeDocs(input.env, tools);
    expect(run).toThrow(
      `The managed documentation draft ${input.env.POST_MERGE_DOCS_PREVIOUS_SHA} conflicts with v0 ${input.env.GITHUB_SHA} in: docs/guide.mdx`,
    );
    expect(run).toThrow("CONFLICT (content): Merge conflict in docs/guide.mdx");
    expect(run).toThrow("docs/AUTOMATION.md#resolve-a-draft-merge-conflict");
    expect(tools.run).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(input.root, "artifact/docs.patch"))).toBe(false);
  });

  it("preserves separate v0 and draft edits to the same page", () => {
    const input = runnerFixture("author");
    const source = input.env.TRUSTED_CHECKOUT;
    const file = path.join(source, "docs/guide.mdx");
    const original = "Introduction\n\nA\nB\nC\nD\nE\nF\nG\nH\n\nConclusion\n";
    fs.writeFileSync(file, original);
    git(source, ["commit", "-am", "docs: initialize shared page"]);
    git(source, ["checkout", "-b", "draft"]);
    fs.writeFileSync(file, original.replace("Introduction", "Reviewed introduction"));
    git(source, ["commit", "-am", "docs: previous draft"]);
    input.env.POST_MERGE_DOCS_PREVIOUS_SHA = git(source, ["rev-parse", "HEAD"]);
    git(source, ["checkout", "v0"]);
    fs.writeFileSync(file, original.replace("Conclusion", "Updated conclusion on v0"));
    git(source, ["commit", "-am", "docs: advance v0"]);
    input.env.GITHUB_SHA = git(source, ["rev-parse", "HEAD"]);
    const { state, tools } = runnerTools(input);
    state.author = () => undefined;
    executePostMergeDocs(input.env, tools);
    expect(fs.readFileSync(path.join(input.root, "work/repo/docs/guide.mdx"), "utf8")).toBe(
      original
        .replace("Introduction", "Reviewed introduction")
        .replace("Conclusion", "Updated conclusion on v0"),
    );
  });

  it("rejects code changes in the draft before creating a sandbox", () => {
    const input = runnerFixture("author");
    const source = input.env.TRUSTED_CHECKOUT;
    fs.writeFileSync(path.join(source, "unrelated.ts"), "throw new Error('untrusted');\n");
    git(source, ["add", "."]);
    git(source, ["commit", "-m", "fix: change code"]);
    input.env.POST_MERGE_DOCS_PREVIOUS_SHA = git(source, ["rev-parse", "HEAD"]);
    const { tools } = runnerTools(input);
    expect(() => executePostMergeDocs(input.env, tools)).toThrow("unsupported path: unrelated.ts");
    expect(tools.run).not.toHaveBeenCalled();
  });

  it("enables bind mounts before creating a reviewer sandbox", async () => {
    const input = runnerFixture("review");
    const responses = new Map([["which", "/trusted/bin/openshell-sandbox"]]);
    const tools: OpenShellTools = {
      run: vi.fn((command) => responses.get(command) ?? ""),
      runAsync: vi.fn(() => ({ cancel: vi.fn(), completion: Promise.resolve() })),
      start: vi.fn(),
      wait: async () => undefined,
    };
    await configurePostMergeDocs(input.env, tools);
    const config = fs.readFileSync(
      path.join(input.root, "runner-temp/openshell-gateway/gateway.toml"),
      "utf8",
    );
    expect(config).toContain("enable_bind_mounts = true");
  });

  it("authors from the triggering SHA without exposing host credentials", () => {
    const input = runnerFixture("author");
    const { state, tools } = runnerTools(input);
    executePostMergeDocs(input.env, tools);
    expect(fs.readFileSync(path.join(input.root, "artifact/docs.patch"), "utf8")).toContain(
      "+authored",
    );
    expect(state.createArgs.filter((argument) => argument === "--upload")).toHaveLength(3);
    expect(state.createArgs).not.toContain("--driver-config-json");
    expect(state.createArgs).not.toContain("--");
    expect(state.bootstrapArgs).toEqual([
      "sandbox",
      "exec",
      "--name",
      "docs-author",
      "--",
      "/usr/bin/git",
      "-C",
      "/sandbox/repo",
      "status",
      "--short",
    ]);
    expect(state.agentArgs.join("\n")).not.toContain("GIT_DIR=");
    expect(state.deleted).toBe(true);
  });
  it("records the exact independent approval", () => {
    const input = runnerFixture("review");
    const { state, tools } = runnerTools(input);
    executePostMergeDocs(input.env, tools);
    const driverConfigIndex = state.createArgs.indexOf("--driver-config-json");
    expect(JSON.parse(state.createArgs[driverConfigIndex + 1] as string)).toEqual({
      docker: {
        mounts: [
          {
            read_only: true,
            source: path.join(input.root, "work/repo"),
            target: "/sandbox/repo",
            type: "bind",
          },
          {
            read_only: true,
            source: path.join(input.root, "config"),
            target: "/sandbox/config",
            type: "bind",
          },
        ],
      },
    });
    expect(state.createArgs).not.toContain("--upload");
    expect(state.createArgs).not.toContain("--");
    const policyIndex = state.createArgs.indexOf("--policy");
    expect(state.createArgs[policyIndex + 1]).toBe(
      path.join(input.env.TRUSTED_CHECKOUT, "tools/post-merge-docs/review-policy.yaml"),
    );
    expect(state.bootstrapArgs).toEqual([
      "sandbox",
      "exec",
      "--name",
      "docs-review",
      "--",
      "/usr/bin/git",
      "--git-dir=/sandbox/repo/.git",
      "--work-tree=/sandbox/repo",
      "status",
      "--short",
    ]);
    expect(state.agentArgs).toEqual(
      expect.arrayContaining(["GIT_DIR=/sandbox/repo/.git", "GIT_WORK_TREE=/sandbox/repo"]),
    );
    expect(fs.statSync(path.join(input.root, "config")).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(input.root, "config/task.txt")).mode & 0o777).toBe(0o444);
    expect(
      JSON.parse(fs.readFileSync(path.join(input.root, "artifact/review.json"), "utf8")),
    ).toEqual({
      mainSha: input.env.GITHUB_SHA,
      outcome: "approved",
      patchSha256: createHash("sha256").update("").digest("hex"),
      previousSha: "",
      rangeStartTag,
      repository,
      targetReleaseTag,
      version: 3,
    });
  });
  it("produces and accepts an exact release target above the safe-integer range", async () => {
    const input = runnerFixture("review", "v9007199254740992.0.0");
    const { tools } = runnerTools(input);
    executePostMergeDocs(input.env, tools);
    const approved = path.join(input.root, "artifact");
    const review = JSON.parse(fs.readFileSync(path.join(approved, "review.json"), "utf8"));
    expect(review.targetReleaseTag).toBe("v9007199254740992.0.1");
    const value: Fixture = {
      finalTree: git(input.env.TRUSTED_CHECKOUT, ["rev-parse", `${input.env.GITHUB_SHA}^{tree}`]),
      mainSha: input.env.GITHUB_SHA,
      patch: Buffer.alloc(0),
      source: input.env.TRUSTED_CHECKOUT,
    };
    const api = new FakeGitHub(value);
    await publish(value, api, approved);
    expect(writeCount(api)).toBe(0);
  });
  it("preserves the runner diagnostic for an invalid range tag", () => {
    const input = runnerFixture("review", "v01.2.3");
    const { state, tools } = runnerTools(input);
    expect(() => executePostMergeDocs(input.env, tools)).toThrow(
      "RANGE_START_TAG cannot produce a release target",
    );
    expect(state.deleted).toBe(true);
  });
  it("rejects an independent review denial and deletes the sandbox", () => {
    const input = runnerFixture("review");
    const { state, tools } = runnerTools(input, undefined, "rejected");
    expect(() => executePostMergeDocs(input.env, tools)).toThrow("did not approve");
    expect(fs.readFileSync(path.join(input.root, "artifact/review-report.txt"), "utf8")).toBe(
      "The candidate omits one user-visible change.\n",
    );
    expect(fs.existsSync(path.join(input.root, "artifact/review.json"))).toBe(false);
    expect(state.deleted).toBe(true);
  });
  it("retains an independent review report at the size limit", () => {
    const input = runnerFixture("review");
    const report = "x".repeat(65_536);
    const { state, tools } = runnerTools(input, undefined, "rejected", report);
    expect(() => executePostMergeDocs(input.env, tools)).toThrow("did not approve");
    expect(fs.readFileSync(path.join(input.root, "artifact/review-report.txt"), "utf8")).toBe(
      report,
    );
    expect(state.deleted).toBe(true);
  });
  it("rejects an oversized independent review report and deletes the sandbox", () => {
    const input = runnerFixture("review");
    const { state, tools } = runnerTools(input, undefined, "rejected", "x".repeat(65_537));
    expect(() => executePostMergeDocs(input.env, tools)).toThrow("bounded regular file");
    expect(state.deleted).toBe(true);
  });
  it.each<RunnerStage>(["create", "bootstrap", "agent", "export", "download"])(
    "deletes the sandbox after %s fails",
    (stage) => {
      const input = runnerFixture("author");
      const { state, tools } = runnerTools(input, stage);
      expect(() => executePostMergeDocs(input.env, tools)).toThrow();
      expect(state.deleted).toBe(true);
    },
  );
  it("attempts named cleanup and reports its failure when sandbox listing fails", () => {
    const input = runnerFixture("author");
    const { run, tools } = runnerTools(input);
    tools.run = vi
      .fn<OpenShellTools["run"]>()
      .mockImplementationOnce(run)
      .mockImplementationOnce(run)
      .mockImplementationOnce(run)
      .mockImplementationOnce(run)
      .mockImplementationOnce(run)
      .mockImplementationOnce(() => {
        throw new Error("list failed");
      })
      .mockImplementationOnce(() => {
        throw new Error("delete failed");
      });
    expect(() => executePostMergeDocs(input.env, tools)).toThrow(
      "Failed to delete OpenShell sandbox docs-author: delete failed; sandbox listing also failed: list failed",
    );
    expect(vi.mocked(tools.run).mock.calls.some(([, args]) => args[1] === "delete")).toBe(true);
  });
  it("preserves the primary failure when named sandbox cleanup also fails", () => {
    const input = runnerFixture("author");
    const { run, tools } = runnerTools(input);
    tools.run = vi
      .fn<OpenShellTools["run"]>()
      .mockImplementationOnce(run)
      .mockImplementationOnce(run)
      .mockImplementationOnce(() => {
        throw new Error("agent failed");
      })
      .mockImplementationOnce(() => {
        throw new Error("list failed");
      })
      .mockImplementationOnce(() => {
        throw new Error("delete failed");
      });
    expect(() => executePostMergeDocs(input.env, tools)).toThrow("agent failed");
    expect(console.error).toHaveBeenCalledWith(
      "Failed to delete OpenShell sandbox docs-author: delete failed; sandbox listing also failed: list failed",
    );
  });
});
