// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/** Bind candidate artifact validation to an open upstream PR and immutable commits. */
export interface CandidateUpgradeIdentity {
  prNumber: number;
  candidateSha: string;
  baseSha: string;
  baseRef?: string;
}

export type UpgradeRequest = (path: string) => Promise<unknown>;
type RecordValue = Record<string, unknown>;
const REPOSITORY = "NVIDIA/NemoClaw";
const PREFIX = `/repos/${REPOSITORY}`;
const SHA = /^[a-f0-9]{40}$/u;
// GitHub adds [bot] to app authors.
const PR_AUTHOR_LOGIN = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}(?:\[bot\])?$/u;
const MAX_SOURCE_BYTES = 1024 * 1024;

function record(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Upgrade admission received an invalid GitHub record");
  }
  return value as RecordValue;
}

function assertIdentity(identity: CandidateUpgradeIdentity): void {
  if (
    !Number.isSafeInteger(identity.prNumber) ||
    identity.prNumber < 1 ||
    !SHA.test(identity.candidateSha) ||
    !SHA.test(identity.baseSha) ||
    (identity.baseRef !== undefined && identity.baseRef !== "main" && identity.baseRef !== "v0")
  )
    throw new Error("Upgrade admission requires a PR number and immutable candidate/base commits");
}

function assertPullRequest(
  value: unknown,
  identity: CandidateUpgradeIdentity,
  mergeSha?: string,
): { author: string; baseRef: string } {
  const pr = record(value);
  const head = record(pr.head);
  const base = record(pr.base);
  const author = record(pr.user);
  if (mergeSha !== undefined && pr.merge_commit_sha !== mergeSha)
    throw new Error("Upgrade admission no longer matches the GitHub merge commit");
  if (
    pr.number !== identity.prNumber ||
    pr.state !== "open" ||
    head.sha !== identity.candidateSha ||
    base.sha !== identity.baseSha ||
    (base.ref !== "main" && base.ref !== "v0") ||
    (identity.baseRef !== undefined && base.ref !== identity.baseRef) ||
    record(head.repo).full_name !== REPOSITORY ||
    record(base.repo).full_name !== REPOSITORY ||
    typeof author.login !== "string" ||
    !PR_AUTHOR_LOGIN.test(author.login)
  )
    throw new Error("Upgrade admission no longer matches the open upstream PR");
  return { author: author.login.toLowerCase(), baseRef: base.ref };
}

export async function readCandidateUpgradeSource(
  request: UpgradeRequest,
  sha: string,
  path: string,
): Promise<string> {
  if (!SHA.test(sha)) throw new Error("Candidate source requires an immutable commit");
  if (
    path.includes("\n") ||
    !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/u.test(path) ||
    path.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new Error("Invalid candidate upgrade source path");
  }
  const blob = record(await request(`${PREFIX}/contents/${path}?ref=${sha}`));
  if (
    blob.type !== "file" ||
    blob.path !== path ||
    blob.encoding !== "base64" ||
    !Number.isSafeInteger(blob.size) ||
    Number(blob.size) < 1 ||
    Number(blob.size) > MAX_SOURCE_BYTES ||
    typeof blob.content !== "string" ||
    blob.content.length > 1_500_000 ||
    blob.target !== undefined ||
    blob.submodule_git_url !== undefined
  )
    throw new Error(`Invalid candidate upgrade source: ${path}`);
  const bytes = Buffer.from(blob.content, "base64");
  const value = bytes.toString("utf8");
  if (bytes.length !== blob.size || bytes.includes(0) || !Buffer.from(value).equals(bytes)) {
    throw new Error(`Invalid candidate upgrade source bytes: ${path}`);
  }
  return value;
}

/** Read inert inputs between two live PR identity checks; never execute candidate code. */
export async function readCandidateUpgrade(
  input: CandidateUpgradeIdentity,
  paths: readonly string[],
  request: UpgradeRequest,
  mergeSha?: string,
): Promise<{ sources: Readonly<Record<string, string>> }> {
  const identity = Object.freeze({ ...input });
  const selection = [...paths];
  assertIdentity(identity);
  if (mergeSha !== undefined && !SHA.test(mergeSha))
    throw new Error("Upgrade admission requires an immutable merge commit");
  if (
    selection.length === 0 ||
    selection.length > 32 ||
    new Set(selection).size !== selection.length
  ) {
    throw new Error("Upgrade admission requires a bounded, unique source selection");
  }
  const prPath = `${PREFIX}/pulls/${identity.prNumber}`;
  const { author, baseRef } = assertPullRequest(await request(prPath), identity, mergeSha);
  if (mergeSha !== undefined) {
    const merge = record(await request(`${PREFIX}/git/commits/${mergeSha}`));
    if (
      merge.sha !== mergeSha ||
      !Array.isArray(merge.parents) ||
      merge.parents.length !== 2 ||
      record(merge.parents[0]).sha !== identity.baseSha ||
      record(merge.parents[1]).sha !== identity.candidateSha
    )
      throw new Error(
        "Upgrade admission merge parents differ from the captured base and candidate; synchronize the PR",
      );
  }
  const sources: Record<string, string> = Object.create(null);
  for (const path of selection)
    sources[path] = await readCandidateUpgradeSource(
      request,
      mergeSha ?? identity.candidateSha,
      path,
    );
  const confirmed = assertPullRequest(await request(prPath), identity, mergeSha);
  if (confirmed.author !== author || confirmed.baseRef !== baseRef) {
    throw new Error("Upgrade admission PR author or base branch changed during source acquisition");
  }
  return { sources: Object.freeze(sources) };
}
