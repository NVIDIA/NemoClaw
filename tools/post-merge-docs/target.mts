// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { allowedDocumentationPath, nextPatchReleaseTag } from "./contract.mts";

// One documentation branch served by the post-merge writer. `main` is the v0 writer; `v1` is the
// separate writer for the unrelated v1 branch. Each target has its own managed PR branch, base, and
// release rule, so neither writer can select or update the other's draft.
export type DocsTarget = {
  allowedPath: (file: string) => boolean;
  branch: "main" | "v1";
  commitMessage: string;
  headPattern: RegExp;
  headPrefix: string;
  // The environment variable holding the target commit. A workflow_run event sets GITHUB_SHA to
  // the default branch, so the v1 workflow passes the v1 commit separately.
  headShaVariable: "GITHUB_SHA" | "POST_MERGE_DOCS_HEAD_SHA";
  legacyMetadata: boolean;
  procedureAnchor: string;
  procedureTitle: string;
  promptRules: string;
  promptScope: readonly string[];
  pullTitle: (target: string) => string;
  // v1 cuts release candidates without a documentation cutoff, so its drafts follow new range
  // tags and other v1 pushes. The v0 writer keeps its release-cutoff contract.
  publishesAfterBranchAdvances: boolean;
  refreshesRangeMetadata: boolean;
  releaseRule: (target: string, rangeStart: string) => string;
  releaseTarget: (rangeStartTag: string, invalidMessage?: string) => string;
};

const SAFE_PATH = /^[A-Za-z0-9._/-]+$/u;
const UNSAFE_SEGMENT =
  /(?:^|\/)(?:\.{1,2}|\.git|\.gitattributes|\.gitmodules|node_modules)(?:\/|$)/u;

function safePath(file: string): boolean {
  return (
    SAFE_PATH.test(file) &&
    Buffer.byteLength(file) <= 512 &&
    !file.includes("//") &&
    !UNSAFE_SEGMENT.test(file) &&
    !file.endsWith("/")
  );
}

// v1 release candidates are tagged v0.<minor>.<patch>-rc.<N>; a candidate's release is its final
// version, and a final release is followed by the next patch.
export function v1ReleaseTarget(
  rangeStartTag: string,
  invalidMessage = "release range start tag cannot produce a release target",
): string {
  const match = /^v0[.]([1-9]\d*)[.](0|[1-9]\d*)(?:-rc[.](?:0|[1-9]\d*))?$/u.exec(rangeStartTag);
  if (!match) throw new Error(invalidMessage);
  const patch = BigInt(match[2]!);
  return `v0.${BigInt(match[1]!)}.${rangeStartTag.includes("-") ? patch : patch + 1n}`;
}

export function v1AllowedDocumentationPath(file: string): boolean {
  return (
    safePath(file) &&
    (file === "fern/pages.json" || file.startsWith("docs/")) &&
    // Generated from Rust types; schema maintenance owns it.
    file !== "docs/reference/configuration.md"
  );
}

export const TARGETS: Readonly<Record<DocsTarget["branch"], DocsTarget>> = {
  main: {
    allowedPath: allowedDocumentationPath,
    branch: "main",
    commitMessage: "docs: catch up after main",
    headPattern: /^automation\/post-merge-docs-[0-9a-f]{12}$/u,
    headPrefix: "automation/post-merge-docs-",
    headShaVariable: "GITHUB_SHA",
    legacyMetadata: true,
    procedureAnchor: "post-merge-documentation-catch-up",
    procedureTitle: "Post-Merge Documentation Catch-Up",
    promptRules:
      "Read AGENTS.md, WRITING.md, docs/AGENTS.md, docs/CONTRIBUTING.md, .agents/skills/nemoclaw-contributor-update-docs/SKILL.md, and .agents/skills/_shared/documentation-writing-review.md.",
    promptScope: [
      "Update only public docs/ files, fern/docs.yml, or files under fern/assets/.",
      "Do not change fern/fern.config.json, docs/_build, dependencies, or code.",
    ],
    publishesAfterBranchAdvances: false,
    pullTitle: (target) => `docs: prepare ${target} documentation`,
    refreshesRangeMetadata: false,
    releaseRule: (target, rangeStart) =>
      `The workflow selects \`${target}\` by incrementing the patch component of \`${rangeStart}\`.`,
    releaseTarget: nextPatchReleaseTag,
  },
  v1: {
    allowedPath: v1AllowedDocumentationPath,
    branch: "v1",
    commitMessage: "docs: catch up after v1",
    headPattern: /^automation\/post-merge-docs-v1-[0-9a-f]{12}$/u,
    headPrefix: "automation/post-merge-docs-v1-",
    headShaVariable: "POST_MERGE_DOCS_HEAD_SHA",
    legacyMetadata: false,
    procedureAnchor: "v1-post-merge-documentation-catch-up",
    procedureTitle: "v1 Post-Merge Documentation Catch-Up",
    promptRules:
      "Read AGENTS.md, WRITING.md, internal-docs/contributing/documentation.md, and docs/README.md.",
    promptScope: [
      "Update only files under docs/ or fern/pages.json.",
      "Do not edit docs/reference/configuration.md; it is generated from Rust types.",
      "Do not change other fern/ files, internal-docs/, dependencies, or code.",
    ],
    publishesAfterBranchAdvances: true,
    pullTitle: (target) => `docs(v1): prepare ${target} documentation`,
    refreshesRangeMetadata: true,
    releaseRule: (target, rangeStart) =>
      `The workflow selects \`${target}\` as the final release of the \`${rangeStart}\` candidate, or the next patch after a final tag.`,
    releaseTarget: v1ReleaseTarget,
  },
};

export function docsTarget(env: NodeJS.ProcessEnv): DocsTarget {
  const name = env.POST_MERGE_DOCS_TARGET || "main";
  if (name !== "main" && name !== "v1")
    throw new Error("POST_MERGE_DOCS_TARGET must be main or v1");
  return TARGETS[name];
}
