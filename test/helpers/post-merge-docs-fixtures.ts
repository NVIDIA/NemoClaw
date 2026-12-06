// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Shared fixtures for the v0 and v1 post-merge documentation writer tests.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, vi } from "vitest";

import { publishDocumentation, type Request } from "../../tools/post-merge-docs/publish.mts";
import { TARGETS, type DocsTarget } from "../../tools/post-merge-docs/target.mts";
import type { OpenShellTools } from "../../tools/openshell-agent/runtime.mts";

export const directories: string[] = [];
export const repository = "NVIDIA/NemoClaw";
export const repositoryId = "R_kgDOTestRepository";
export const signOff =
  "Signed-off-by: github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>";
export const rangeStartTag = "v1.0.0";
export const targetReleaseTag = "v1.0.1";
export const managedTitle = "docs: prepare v1.0.1 documentation";
export const managedBody = `## Release target

This cumulative draft prepares documentation for \`v1.0.1\`.
It covers merged changes after \`v1.0.0\` through the reviewed \`main\` commit recorded as a parent of the latest workflow-created commit.
The workflow selects \`v1.0.1\` by incrementing the patch component of \`v1.0.0\`.

## Managed state

The workflow owns this branch while the PR is a draft. Ready-for-review status transfers branch ownership to maintainers, and later workflow runs leave the PR unchanged.

Follow [Post-Merge Documentation Catch-Up](https://github.com/NVIDIA/NemoClaw/blob/main/docs/AUTOMATION.md#post-merge-documentation-catch-up) for development, recovery, validation, and release-cutoff routing.

## Verification

- An independent documentation writer approved each exact cumulative patch.
- A maintainer must inspect and approve any approval-required workflow runs.

${signOff}`;
export function legacyManagedBody(mainSha: string): string {
  return `## Summary

Updates documentation for merged changes through \`${mainSha}\`.

## Verification

- An independent documentation writer approved the exact patch.
- Required PR checks must run \`npm run docs\` before merge.
- A maintainer must inspect and approve any approval-required workflow runs.

${signOff}`;
}
export function temporary(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  directories.push(directory);
  return directory;
}
export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
  }).trim();
}
export function sourceFixture() {
  const source = temporary("docs-source");
  git(source, ["init", "-b", "main"]);
  git(source, ["config", "user.name", "Test"]);
  git(source, ["config", "user.email", "test@example.com"]);
  fs.mkdirSync(path.join(source, "docs"));
  fs.writeFileSync(path.join(source, "docs/guide.mdx"), "old\n");
  git(source, ["add", "."]);
  git(source, ["commit", "-m", "docs: initialize"]);
  const mainSha = git(source, ["rev-parse", "HEAD"]);
  const mainTree = git(source, ["rev-parse", "HEAD^{tree}"]);
  return { mainSha, mainTree, source };
}
export function fixture(file = "docs/new.mdx") {
  const { mainSha, mainTree, source } = sourceFixture();
  const work = temporary("docs-change");
  git(work, ["clone", "--no-hardlinks", source, "."]);
  fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
  fs.writeFileSync(path.join(work, file), "new\n");
  git(work, ["add", file]);
  const finalTree = git(work, ["write-tree"]);
  const patch = execFileSync("git", ["diff", "--binary", "--full-index", mainTree, finalTree], {
    cwd: work,
  });
  return { finalTree, mainSha, patch, source };
}
export function emptyFixture() {
  const { mainSha, mainTree, source } = sourceFixture();
  return { finalTree: mainTree, mainSha, patch: Buffer.alloc(0), source };
}
export type Fixture = ReturnType<typeof fixture>;
export function artifact(value: Fixture, previousSha = ""): string {
  const directory = temporary("docs-artifact");
  fs.writeFileSync(path.join(directory, "docs.patch"), value.patch);
  fs.writeFileSync(
    path.join(directory, "review.json"),
    JSON.stringify({
      mainSha: value.mainSha,
      outcome: "approved",
      patchSha256: createHash("sha256").update(value.patch).digest("hex"),
      previousSha,
      rangeStartTag,
      repository,
      targetReleaseTag,
      version: 3,
    }),
  );
  return directory;
}
export class FakeGitHub {
  activeBody = managedBody;
  activeTitle = managedTitle;
  branchRef: { object: { sha: string }; ref?: string } | null = null;
  compareStatus = "diverged";
  closedPulls: unknown[] = [];
  coverageStatus = "ahead";
  commitBodies: Record<string, unknown>[] = [];
  liveSha: string;
  openPulls: Array<ReturnType<FakeGitHub["pull"]>> = [];
  readonly branch: string;
  readonly commitSha = "c".repeat(40);
  readonly initialParent = "a".repeat(40);
  readonly partialSha = "d".repeat(40);
  readonly commits = new Map<string, Record<string, unknown>>();
  beforePullCreation = (): void => undefined;
  beforeRefUpdate = (): void => undefined;
  afterWrite = (): void => undefined;
  afterPullRead = (): void => undefined;
  projectPullHead = (headSha: string): void => {
    this.openPulls = this.openPulls.map((pull) => ({
      ...pull,
      head: { ...pull.head, sha: headSha },
    }));
  };
  constructor(
    readonly value: Fixture,
    readonly existingSha = "b".repeat(40),
    readonly docs: DocsTarget = TARGETS.main,
  ) {
    this.branch = `${docs.headPrefix}${value.mainSha.slice(0, 12)}`;
    this.liveSha = value.mainSha;
  }
  pull(
    body = managedBody,
    headSha = this.branchRef?.object.sha ?? this.commitSha,
    title = managedTitle,
  ) {
    return {
      body,
      base: {
        ref: this.docs.branch as string,
        repo: { full_name: repository, node_id: repositoryId },
      },
      draft: true,
      head: {
        ref: this.branch,
        repo: { full_name: repository, node_id: repositoryId },
        sha: headSha,
      },
      html_url: `https://github.com/${repository}/pull/42`,
      number: 42,
      state: "open",
      title,
    };
  }
  installActive(
    tree = "e".repeat(40),
    authorEmail = "41898282+github-actions[bot]@users.noreply.github.com",
    legacy = false,
  ) {
    this.branchRef = {
      object: { sha: this.existingSha },
      ref: `refs/heads/${this.branch}`,
    };
    this.commits.set(this.existingSha, {
      author: { email: authorEmail },
      message: `${this.docs.commitMessage}\n\n${signOff}`,
      parents: [{ sha: this.initialParent }],
      sha: this.existingSha,
      tree: { sha: tree },
      verification: { verified: true },
    });
    this.openPulls = [
      legacy
        ? this.pull(
            legacyManagedBody(this.initialParent),
            this.existingSha,
            "docs: catch up after merged changes",
          )
        : this.pull(this.activeBody, this.existingSha, this.activeTitle),
    ];
  }
  installOrphan(tree = this.value.finalTree) {
    this.branchRef = {
      object: { sha: this.existingSha },
      ref: `refs/heads/${this.branch}`,
    };
    this.commits.set(this.existingSha, {
      author: { email: "41898282+github-actions[bot]@users.noreply.github.com" },
      message: `${this.docs.commitMessage}\n\n${signOff}`,
      parents: [{ sha: this.value.mainSha }],
      sha: this.existingSha,
      tree: { sha: tree },
      verification: { verified: true },
    });
    this.openPulls = [];
  }
  installPartiallyPublishedLegacy(tree = "f".repeat(40)) {
    this.installActive("e".repeat(40), undefined, true);
    this.commits.set(this.partialSha, {
      author: { email: "41898282+github-actions[bot]@users.noreply.github.com" },
      message: `docs: catch up after main\n\n${signOff}`,
      parents: [{ sha: this.existingSha }, { sha: this.initialParent }],
      sha: this.partialSha,
      tree: { sha: tree },
      verification: { verified: true },
    });
    this.branchRef = {
      object: { sha: this.partialSha },
      ref: `refs/heads/${this.branch}`,
    };
    this.openPulls = this.openPulls.map((pull) => ({
      ...pull,
      head: { ...pull.head, sha: this.partialSha },
    }));
  }
  readonly request = vi.fn<Request>(async (method, url, body) => {
    const key = `${method} ${url}`;
    switch (key) {
      case `GET /repos/${repository}/git/commits/${this.existingSha}`:
      case `GET /repos/${repository}/git/commits/${this.commitSha}`:
      case `GET /repos/${repository}/git/commits/${this.partialSha}`:
        return this.commits.get(url.slice(url.lastIndexOf("/") + 1));
      case `GET /repos/${repository}/git/ref/heads/${this.docs.branch}`:
        return { object: { sha: this.liveSha } };
      case `GET /repos/${repository}/compare/${this.value.mainSha}...${this.liveSha}`:
        return { status: this.compareStatus };
      case `GET /repos/${repository}/pulls?state=closed&head=${encodeURIComponent(`NVIDIA:${this.branch}`)}&per_page=1`:
        return this.closedPulls;
      case `GET /repos/${repository}/compare/${this.initialParent}...${this.value.mainSha}`:
        return { status: this.coverageStatus };
      case `PATCH /repos/${repository}/pulls/42`: {
        const metadata = body as { body: string; title: string };
        this.openPulls = this.openPulls.map((pull) => ({ ...pull, ...metadata }));
        return structuredClone(this.openPulls[0]);
      }
      case `GET /repos/${repository}/pulls?state=open&base=${this.docs.branch}&per_page=100&page=1`: {
        const pulls = structuredClone(this.openPulls);
        this.afterPullRead();
        return pulls;
      }
      case `GET /repos/${repository}/git/ref/heads/${this.branch}`:
        return this.branchRef;
      case `POST /repos/${repository}/git/blobs`: {
        const content = Buffer.from((body as { content: string }).content, "base64");
        return {
          sha: createHash("sha1")
            .update(Buffer.from(`blob ${content.length}\0`))
            .update(content)
            .digest("hex"),
        };
      }
      case `POST /repos/${repository}/git/trees`:
        return { sha: this.value.finalTree };
      case `POST /repos/${repository}/git/commits`: {
        const commitBody = body as Record<string, unknown>;
        this.commitBodies.push(commitBody);
        this.commits.set(this.commitSha, {
          author: { email: "41898282+github-actions[bot]@users.noreply.github.com" },
          message: commitBody.message,
          parents: (commitBody.parents as string[]).map((sha) => ({ sha })),
          sha: this.commitSha,
          tree: { sha: this.value.finalTree },
          verification: { verified: true },
        });
        return { sha: this.commitSha, verification: { verified: true } };
      }
      case `POST /repos/${repository}/git/refs`: {
        const ref = { object: { sha: this.commitSha }, ref: `refs/heads/${this.branch}` };
        this.branchRef = ref;
        this.afterWrite();
        return ref;
      }
      case "POST /graphql": {
        const graphql = body as {
          query: string;
          variables: {
            input: {
              clientMutationId: string;
              refUpdates: Array<{
                afterOid: string;
                beforeOid: string;
                force: boolean;
                name: string;
              }>;
              repositoryId: string;
            };
          };
        };
        const input = graphql.variables.input;
        expect(graphql.query).toContain("updateRefs");
        expect(input).toMatchObject({
          clientMutationId: this.commitSha,
          refUpdates: [
            {
              afterOid: this.commitSha,
              force: false,
              name: `refs/heads/${this.branch}`,
            },
          ],
          repositoryId,
        });
        this.beforeRefUpdate();
        expect(this.branchRef?.object.sha, "conditional branch update rejected").toBe(
          input.refUpdates[0]?.beforeOid,
        );
        const ref = { object: { sha: this.commitSha }, ref: `refs/heads/${this.branch}` };
        this.branchRef = ref;
        this.projectPullHead(this.commitSha);
        this.afterWrite();
        return { updateRefs: { clientMutationId: input.clientMutationId } };
      }
      case `POST /repos/${repository}/pulls`: {
        this.beforePullCreation();
        const metadata = body as { base: string; body: string; title: string };
        const pull = this.pull(metadata.body, undefined, metadata.title);
        pull.base.ref = metadata.base;
        this.openPulls = [pull];
        this.afterWrite();
        return pull;
      }
      default:
        throw new Error(`Unexpected request: ${key}`);
    }
  });
}
export function publish(
  value: Fixture,
  api: FakeGitHub,
  approved = artifact(value, api.openPulls[0]?.head.sha),
) {
  return publishDocumentation({
    artifactDirectory: approved,
    expectedMainSha: value.mainSha,
    expectedRepository: repository,
    request: api.request,
    sourceRepository: value.source,
  });
}
export function expectDraftNotice(api: FakeGitHub): void {
  expect(console.log).toHaveBeenCalledWith(
    `::notice::Documentation draft awaits maintainer review and merge: ${api.openPulls[0]?.html_url}`,
  );
}
export function requestCount(api: FakeGitHub, method: string, suffix?: string): number {
  return api.request.mock.calls.filter(
    ([calledMethod, url]) => calledMethod === method && (!suffix || url.endsWith(suffix)),
  ).length;
}
export function writeCount(api: FakeGitHub): number {
  return api.request.mock.calls.filter(([method]) => method === "POST").length;
}

export const credentials =
  "GH_TOKEN GITHUB_TOKEN NVIDIA_API_KEY OPENAI_API_KEY POST_MERGE_DOCS_API_KEY PR_REVIEW_ADVISOR_API_KEY".split(
    " ",
  );
export type RunnerStage = "create" | "bootstrap" | "agent" | "export" | "download";
// Variables every runner test sets; v1-only variables stay optional through NodeJS.ProcessEnv.
export type RunnerEnvironment = NodeJS.ProcessEnv &
  Record<
    | "GITHUB_SHA"
    | "POST_MERGE_DOCS_ARTIFACT_DIR"
    | "POST_MERGE_DOCS_CANDIDATE_DIR"
    | "POST_MERGE_DOCS_CONFIG_DIR"
    | "POST_MERGE_DOCS_PHASE"
    | "POST_MERGE_DOCS_PREVIOUS_SHA"
    | "POST_MERGE_DOCS_WORKDIR"
    | "SANDBOX_NAME"
    | "TRUSTED_CHECKOUT",
    string
  > & { POST_MERGE_DOCS_PHASE: "author" | "review" };
export function runnerFixture(phase: "author" | "review", startTag = rangeStartTag) {
  const { mainSha, source } = sourceFixture();
  fs.writeFileSync(path.join(source, "docs/guide.mdx"), "later\n");
  git(source, ["commit", "-am", "docs: advance source"]);
  const root = temporary("docs-runner");
  const candidate = path.join(root, "candidate");
  fs.mkdirSync(candidate);
  fs.writeFileSync(path.join(candidate, "docs.patch"), "");
  return {
    root,
    env: {
      ...process.env,
      ...Object.fromEntries(credentials.map((name) => [name, "secret"])),
      GITHUB_REPOSITORY: repository,
      GITHUB_SHA: mainSha,
      HOME: root,
      OPENSHELL_GATEWAY_ENDPOINT: "http://127.0.0.1:8080",
      PI_IMAGE: "image",
      POST_MERGE_DOCS_ARTIFACT_DIR: path.join(root, "artifact"),
      POST_MERGE_DOCS_CANDIDATE_DIR: candidate,
      POST_MERGE_DOCS_CONFIG_DIR: path.join(root, "config"),
      POST_MERGE_DOCS_PHASE: phase,
      POST_MERGE_DOCS_PREVIOUS_SHA: "",
      POST_MERGE_DOCS_WORKDIR: path.join(root, "work"),
      RANGE_START_SHA: mainSha,
      RANGE_START_TAG: startTag,
      RUNNER_TEMP: path.join(root, "runner-temp"),
      SANDBOX_NAME: `docs-${phase}`,
      TRUSTED_CHECKOUT: source,
    } as RunnerEnvironment,
  };
}
export function runnerTools(
  input: ReturnType<typeof runnerFixture>,
  failure?: RunnerStage,
  decision: "approved" | "rejected" = "approved",
  reviewReport = "The candidate omits one user-visible change.\n",
) {
  const { env, root } = input;
  const sandbox = path.join(root, "sandbox");
  const output = path.join(root, "work/output");
  const state = {
    author: (repository: string) =>
      fs.writeFileSync(path.join(repository, "docs/guide.mdx"), "authored\n"),
    agentArgs: [] as readonly string[],
    bootstrapArgs: [] as readonly string[],
    createArgs: [] as readonly string[],
    deleted: false,
  };
  const handlers: Record<string, (args: readonly string[]) => unknown> = {
    bootstrap: (args) => {
      state.bootstrapArgs = args;
    },
    create: (args) => {
      state.createArgs = args;
      fs.cpSync(path.join(root, "work/repo"), sandbox, { recursive: true });
      expect(git(sandbox, ["rev-parse", "HEAD"])).toBe(
        env.POST_MERGE_DOCS_HEAD_SHA ?? env.GITHUB_SHA,
      );
    },
    agent: (args) => {
      state.agentArgs = args;
      const agents = {
        author: () => state.author(sandbox),
        review: () => {
          const reports = {
            approved: () => undefined,
            rejected: () => fs.writeFileSync(path.join(output, "review-report.txt"), reviewReport),
          };
          fs.writeFileSync(
            path.join(output, "decision.json"),
            JSON.stringify({ outcome: decision }),
          );
          reports[decision]();
        },
      };
      agents[env.POST_MERGE_DOCS_PHASE]();
    },
    export: () => {
      const patch = execFileSync(
        "git",
        ["diff", "--binary", "--full-index", "HEAD", "--", "docs", "fern"],
        { cwd: sandbox },
      );
      fs.writeFileSync(path.join(output, "docs.patch"), patch);
    },
    download: (args) => {
      const name = path.basename(args[3]);
      fs.copyFileSync(path.join(output, name), path.join(args[4], name));
    },
    list: () => env.SANDBOX_NAME,
    delete: () => {
      fs.rmSync(sandbox, { recursive: true, force: true });
      state.deleted = true;
    },
  };
  const commands: Record<string, string> = { bash: "export", git: "bootstrap", node: "agent" };
  const run: OpenShellTools["run"] = (_command, args, options) => {
    for (const name of credentials) expect(options.env).not.toHaveProperty(name);
    const executable = path.basename(args[args.indexOf("--") + 1] ?? "");
    const stage = args[1] === "create" ? "create" : (commands[executable] ?? args[1]);
    expect(stage).not.toBe(failure);
    return String(handlers[stage](args) ?? "");
  };
  const tools: OpenShellTools = {
    run: vi.fn(run),
    runAsync: vi.fn(() => ({ cancel: vi.fn(), completion: Promise.resolve() })),
    start: () => undefined,
    wait: async () => undefined,
  };
  return { run, state, tools };
}
export function removeTemporaryDirectories(): void {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { force: true, recursive: true });
}
