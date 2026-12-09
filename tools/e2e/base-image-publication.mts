// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const REPOSITORY = "NVIDIA/NemoClaw";
const MAIN_BRANCH = "main";
// The Classic line accepts main until its rename to v0, then reads both histories.
export type PublicationBranch = "main" | "v0";
const WORKFLOW_PATH = ".github/workflows/base-image.yaml";
const WORKFLOW_FILE = "base-image.yaml";
const WORKFLOW_NAMES = new Set([
  "Images / Publish Base and Managed Images",
  "Images / Base Images",
]);
const API_ROOT = "https://api.github.com";
const RUN_URL_ROOT = `https://github.com/${REPOSITORY}/actions/runs`;
// GitHub builds workflow html_url from the repository's current default branch.
const WORKFLOW_URL_BRANCHES = [MAIN_BRANCH, "v0", "v1"] as const;
const WORKFLOW_URLS = new Set(
  WORKFLOW_URL_BRANCHES.map(
    (branch) => `https://github.com/${REPOSITORY}/blob/${branch}/${WORKFLOW_PATH}`,
  ),
);
const PAGE_SIZE = 100;
const MAX_API_PAGES = 10;
const MAX_CHANGED_PATHS = 6_000;
const PAGINATION_ATTEMPTS = 3;
const REQUEST_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_REQUEST_BUDGET_MS = 3_000_000;
const MAX_RETRY_DELAY_MS = 10_000;
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const SAFE_PATH_PATTERN = /^[A-Za-z0-9._/-]+$/u;
const REVIEWED_PATH_GLOBS = new Map<string, RegExp>([
  [".github/actions/ci-reviewed-npm-audit/**", /^[.]github\/actions\/ci-reviewed-npm-audit\/.+$/u],
  [".github/actions/setup-reviewed-npm/**", /^[.]github\/actions\/setup-reviewed-npm\/.+$/u],
  [
    ".github/actions/publish-managed-image-digest/**",
    /^[.]github\/actions\/publish-managed-image-digest\/.+$/u,
  ],
  [
    ".github/actions/build-base-image-platform/**",
    /^[.]github\/actions\/build-base-image-platform\/.+$/u,
  ],
  [
    ".github/actions/publish-base-image-manifest/**",
    /^[.]github\/actions\/publish-base-image-manifest\/.+$/u,
  ],
  ["agents/**", /^agents\/.+$/u],
  ["ci/pi-agent-qualification-v1-*.json", /^ci\/pi-agent-qualification-v1-[^/]*[.]json$/u],
  ["nemoclaw/**", /^nemoclaw\/.+$/u],
  ["nemoclaw-blueprint/**", /^nemoclaw-blueprint\/.+$/u],
  ["scripts/**", /^scripts\/.+$/u],
  [
    "test/e2e/live/managed-image-activation-e2e*.ts",
    /^test\/e2e\/live\/managed-image-activation-e2e[^/]*[.]ts$/u,
  ],
  ["test/e2e/live/mcp-bridge*.ts", /^test\/e2e\/live\/mcp-bridge[^/]*[.]ts$/u],
  [
    "test/e2e/support/mcp-bridge-portable-lock-barrier.ts",
    /^test\/e2e\/support\/mcp-bridge-portable-lock-barrier[.]ts$/u,
  ],
  [
    "src/lib/actions/sandbox/mcp-bridge-*.ts",
    /^src\/lib\/actions\/sandbox\/mcp-bridge-[^/]*[.]ts$/u,
  ],
  [
    "src/lib/actions/sandbox/openshell-child-visible-credentials.v*.json",
    /^src\/lib\/actions\/sandbox\/openshell-child-visible-credentials[.]v[^/]*[.]json$/u,
  ],
  ["src/lib/adapters/podman/**", /^src\/lib\/adapters\/podman\/.+$/u],
  ["src/lib/messaging/**", /^src\/lib\/messaging\/.+$/u],
  ["src/lib/onboard/**", /^src\/lib\/onboard\/.+$/u],
  [
    "src/lib/onboard/managed-bootstrap/envelope.ts",
    /^src\/lib\/onboard\/managed-bootstrap\/envelope[.]ts$/u,
  ],
  ["src/lib/onboard/managed-startup/**", /^src\/lib\/onboard\/managed-startup\/.+$/u],
  ["tools/mcp-tool-discovery-runtime/**", /^tools\/mcp-tool-discovery-runtime\/.+$/u],
]);
const PENDING_RUN_STATUSES = new Set(["requested", "waiting", "pending", "queued", "in_progress"]);
const COMPLETED_CONCLUSIONS = new Set([
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "startup_failure",
  "success",
  "timed_out",
]);

export const REQUIRED_PUBLISHER_JOBS = [
  "Build and push OpenClaw base image",
  "Build and push Hermes base image",
  "Build and push Deep Agents Code base image",
] as const;
const REQUIRED_MANUAL_MANAGED_IMAGE_JOB =
  "Publish complete managed images / Promote complete multi-platform managed image cohort";
type RequiredPublisherJob =
  | (typeof REQUIRED_PUBLISHER_JOBS)[number]
  | typeof REQUIRED_MANUAL_MANAGED_IMAGE_JOB;
const PUBLISHER_JOB_ALIASES = new Map<string, RequiredPublisherJob>([
  ["Build and push OpenClaw base image", "Build and push OpenClaw base image"],
  ["Manifests / OpenClaw", "Build and push OpenClaw base image"],
  ["Build and push Hermes base image", "Build and push Hermes base image"],
  ["Manifests / Hermes", "Build and push Hermes base image"],
  ["Build and push Deep Agents Code base image", "Build and push Deep Agents Code base image"],
  ["Manifests / Deep Agents Code", "Build and push Deep Agents Code base image"],
  [REQUIRED_MANUAL_MANAGED_IMAGE_JOB, REQUIRED_MANUAL_MANAGED_IMAGE_JOB],
]);

class IneligibleManualManagedImagePromotionError extends Error {}
class PaginationCapExceededError extends Error {}
class PaginationUnstableError extends Error {}

function requiredPublisherIneligibilityError(
  requiredName: RequiredPublisherJob,
  message: string,
): Error {
  return requiredName === REQUIRED_MANUAL_MANAGED_IMAGE_JOB
    ? new IneligibleManualManagedImagePromotionError(message)
    : new Error(message);
}

type JsonRecord = Record<string, unknown>;

export interface FirstParentHistory {
  expectedSha: string;
  relevantSha: string;
  relevantDistance: number;
  distanceBySha: ReadonlyMap<string, number>;
}

export interface PublicationRun {
  id: number;
  attempt: number;
  event: "push" | "workflow_dispatch";
  branch: PublicationBranch;
  workflowId: number;
  headSha: string;
  status: string;
  conclusion: string | null;
  url: string;
}

export type PublicationSelection =
  | { state: "missing" }
  | { state: "selected"; run: PublicationRun };

export interface PublicationWaitOptions {
  history: FirstParentHistory;
  branches?: readonly PublicationBranch[];
  request: (path: string, budgetMs?: number) => Promise<unknown>;
  requireWorkflowSuccess?: boolean;
  selectNearestSuccessfulRun?: boolean;
  waitMs: number;
  pollMs: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  notice?: (message: string) => void;
}

export function writePublicationRunOutputs(path: string, run: PublicationRun): void {
  if (!path || path.includes("\r") || path.includes("\n")) {
    throw new Error("GITHUB_OUTPUT must be a non-empty single-line path");
  }
  appendFileSync(
    path,
    [`run_id=${run.id}`, `run_attempt=${run.attempt}`, `head_sha=${run.headSha}`, ""].join("\n"),
    "utf8",
  );
}

export interface GithubRequestOptions {
  authenticated?: boolean;
  additionalRepository?: string;
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  attempts?: number;
  timeoutMs?: number;
  budgetMs?: number;
}

function asRecord(value: unknown): JsonRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("GitHub response must contain JSON objects");
  }
  return value as JsonRecord;
}

function positiveSafeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return Number(value);
}

function exactString(value: unknown, expected: string, label: string): string {
  if (value !== expected) {
    throw new Error(`${label} must be ${expected}`);
  }
  return expected;
}

function trustedWorkflowName(value: unknown, label: string): string {
  if (typeof value !== "string" || !WORKFLOW_NAMES.has(value)) {
    throw new Error(`${label} must be one of ${[...WORKFLOW_NAMES].join(", ")}`);
  }
  return value;
}

function trustedWorkflowUrl(value: unknown, label: string): string {
  if (typeof value !== "string" || !WORKFLOW_URLS.has(value)) {
    throw new Error(`${label} must be one of ${[...WORKFLOW_URLS].join(", ")}`);
  }
  return value;
}

function sha(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) {
    throw new Error(`${label} must be a lowercase 40-character SHA`);
  }
  return value;
}

function parseQuotedPath(raw: string, lineNumber: number): string {
  let value: unknown;
  try {
    if (raw.startsWith('"') && raw.endsWith('"')) {
      value = JSON.parse(raw);
    } else if (raw.startsWith("'") && raw.endsWith("'")) {
      value = raw.slice(1, -1).replaceAll("''", "'");
    } else {
      throw new Error("not quoted");
    }
  } catch {
    throw new Error(`base-image push path on line ${lineNumber} must be one quoted scalar`);
  }
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) {
    throw new Error(`base-image push path on line ${lineNumber} must be a non-empty exact path`);
  }
  if (REVIEWED_PATH_GLOBS.has(value)) return value;
  if (
    !SAFE_PATH_PATTERN.test(value) ||
    value.startsWith("/") ||
    value.startsWith("-") ||
    value.startsWith(":") ||
    value.includes("//") ||
    value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`base-image push path on line ${lineNumber} is not a safe literal path`);
  }
  return value;
}

/** Match one validated base-image workflow path without duplicating its glob semantics. */
export function matchesBaseImagePushPath(pattern: string, changedPath: string): boolean {
  if (
    changedPath.length === 0 ||
    changedPath.length > 4_096 ||
    /[\0\r\n]/u.test(changedPath) ||
    changedPath.startsWith("/") ||
    changedPath.includes("//") ||
    changedPath.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error("base-image changed path is invalid");
  }
  const matcher = REVIEWED_PATH_GLOBS.get(pattern);
  if (matcher) return matcher.test(changedPath);
  if (
    !SAFE_PATH_PATTERN.test(pattern) ||
    pattern.startsWith("/") ||
    pattern.startsWith("-") ||
    pattern.startsWith(":") ||
    pattern.includes("//") ||
    pattern.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error("base-image push pattern is not reviewed");
  }
  return pattern === changedPath;
}

/** Determine whether reviewed base-image inputs contain a changed repository path. */
export function baseImageInputsChanged(
  changedFiles: readonly string[],
  reviewedPaths: readonly string[],
): boolean {
  if (changedFiles.length > MAX_CHANGED_PATHS) {
    throw new Error(`PR changed-path count exceeds ${MAX_CHANGED_PATHS}`);
  }
  for (const changedFile of changedFiles) {
    if (reviewedPaths.some((reviewedPath) => matchesBaseImagePushPath(reviewedPath, changedFile))) {
      return true;
    }
  }
  return false;
}

/**
 * Read the controlled path list without requiring a dependency install in the
 * preflight job. Deliberately reject YAML features such as flow lists, aliases,
 * unreviewed globs, and folded scalars instead of guessing.
 */
export function parseBaseImagePushPaths(source: string): string[] {
  const lines = source.split(/\r?\n/u);
  let inOn = false;
  let inPush = false;
  let inPaths = false;
  let sawOn = false;
  let sawPush = false;
  let sawPaths = false;
  let sawMainBranch = false;
  const paths: string[] = [];

  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1;
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (indent === 0) {
      inOn = trimmed === "on:";
      inPush = false;
      inPaths = false;
      if (inOn) {
        if (sawOn) throw new Error("base-image workflow must declare exactly one on block");
        sawOn = true;
      }
      continue;
    }
    if (!inOn) continue;

    if (indent === 2) {
      inPush = trimmed === "push:";
      inPaths = false;
      if (inPush) {
        if (sawPush) throw new Error("base-image workflow must declare exactly one push trigger");
        sawPush = true;
      }
      continue;
    }
    if (!inPush) continue;

    if (indent === 4) {
      if (trimmed === "branches: [main]" || trimmed === "branches: [main, v0]")
        sawMainBranch = true;
      inPaths = trimmed === "paths:";
      if (inPaths) {
        if (sawPaths)
          throw new Error("base-image push trigger must declare exactly one paths list");
        sawPaths = true;
      }
      continue;
    }
    if (!inPaths) continue;

    const match = line.match(/^ {6}- (.+)$/u);
    if (!match) {
      throw new Error(
        `base-image push paths must be a six-space-indented scalar list (line ${lineNumber})`,
      );
    }
    paths.push(parseQuotedPath(match[1], lineNumber));
  }

  if (!sawOn || !sawPush || !sawMainBranch || !sawPaths || paths.length === 0) {
    throw new Error("base-image workflow must declare a non-empty on.push.paths list");
  }
  if (new Set(paths).size !== paths.length) {
    throw new Error("base-image push paths must be unique");
  }
  if (!paths.includes(WORKFLOW_PATH)) {
    throw new Error(`base-image push paths must include ${WORKFLOW_PATH}`);
  }
  return paths;
}

function defaultGit(args: string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function expandBaseImagePushPaths(expectedSha: string, paths: readonly string[]): string[] {
  sha(expectedSha, "expected SHA");
  return [
    ...new Set(paths.map((path) => (REVIEWED_PATH_GLOBS.has(path) ? `:(glob)${path}` : path))),
  ].sort();
}

export function resolveFirstParentHistory(
  expectedSha: string,
  paths: readonly string[],
  runGit: (args: string[]) => string = defaultGit,
  options: { readonly allowCheckedOutDescendant?: boolean } = {},
): FirstParentHistory {
  sha(expectedSha, "expected SHA");
  if (paths.length === 0) throw new Error("at least one base-image path is required");

  const checkedOutSha = runGit(["rev-parse", "--verify", "HEAD^{commit}"]);
  sha(checkedOutSha, "checked-out commit");
  if (options.allowCheckedOutDescendant !== true && checkedOutSha !== expectedSha) {
    throw new Error(
      `checked-out commit ${checkedOutSha || "missing"} does not match ${expectedSha}`,
    );
  }
  if (runGit(["rev-parse", "--is-shallow-repository"]) !== "false") {
    throw new Error("base-image publication gate requires a complete Git history");
  }
  const expandedPaths = expandBaseImagePushPaths(expectedSha, paths);
  if (expandedPaths.length === 0) {
    throw new Error("base-image push paths did not resolve to any Git paths");
  }

  const relevantSha = runGit([
    "log",
    "--first-parent",
    "-n",
    "1",
    "--format=%H",
    expectedSha,
    "--",
    ...expandedPaths,
  ]);
  sha(relevantSha, "latest applicable base-image commit");

  let historyHeadSha = options.allowCheckedOutDescendant === true ? checkedOutSha : expectedSha;
  let firstParentShas = runGit(["rev-list", "--first-parent", historyHeadSha])
    .split(/\r?\n/u)
    .filter(Boolean);
  if (options.allowCheckedOutDescendant === true && !firstParentShas.includes(expectedSha)) {
    if (runGit(["merge-base", expectedSha, checkedOutSha]) !== expectedSha) {
      throw new Error("expected SHA is not an ancestor of the checked-out commit");
    }
    historyHeadSha = expectedSha;
    firstParentShas = runGit(["rev-list", "--first-parent", historyHeadSha])
      .split(/\r?\n/u)
      .filter(Boolean);
  }
  if (firstParentShas.length === 0 || firstParentShas[0] !== historyHeadSha) {
    throw new Error("first-parent history must begin at the selected history commit");
  }
  if (new Set(firstParentShas).size !== firstParentShas.length) {
    throw new Error("first-parent history must not contain duplicate commits");
  }
  for (const [index, value] of firstParentShas.entries())
    sha(value, `first-parent commit ${index}`);

  if (!firstParentShas.includes(expectedSha)) {
    throw new Error("expected SHA is not on the checked-out first-parent history");
  }

  const relevantDistance = firstParentShas.indexOf(relevantSha);
  if (relevantDistance < 0) {
    throw new Error("latest applicable base-image commit is not on the first-parent history");
  }
  const eligibleShas = firstParentShas.slice(0, relevantDistance + 1);
  return {
    expectedSha,
    relevantSha,
    relevantDistance,
    distanceBySha: new Map(eligibleShas.map((value, index) => [value, index])),
  };
}

export function validateWorkflow(payload: unknown, allowDeleted = false): number {
  const workflow = asRecord(payload);
  const workflowId = positiveSafeInteger(workflow.id, "base-image workflow id");
  trustedWorkflowName(workflow.name, "base-image workflow name");
  exactString(workflow.path, WORKFLOW_PATH, "base-image workflow path");
  // GitHub marks workflows absent from the default branch as deleted.
  // Publications still require verified runs and publisher jobs.
  if (!(allowDeleted && workflow.state === "deleted")) {
    exactString(workflow.state, "active", "base-image workflow state");
  }
  trustedWorkflowUrl(workflow.html_url, "base-image workflow URL");
  exactString(
    workflow.url,
    `${API_ROOT}/repos/${REPOSITORY}/actions/workflows/${workflowId}`,
    "base-image workflow API URL",
  );
  return workflowId;
}

function validateRun(
  value: unknown,
  index: number,
  expectedWorkflowId: number,
  allowWorkflowDispatch = false,
  allowedBranches: readonly PublicationBranch[] = [MAIN_BRANCH, "v0"],
): PublicationRun {
  const run = asRecord(value);
  const id = positiveSafeInteger(run.id, `workflow run ${index} id`);
  const attempt = positiveSafeInteger(run.run_attempt, `workflow run ${index} attempt`);
  if (
    positiveSafeInteger(run.workflow_id, `workflow run ${index} workflow id`) !== expectedWorkflowId
  ) {
    throw new Error(`workflow run ${index} workflow id does not match the base-image workflow`);
  }
  const headSha = sha(run.head_sha, `workflow run ${index} head SHA`);
  const event = run.event;
  if (event !== "push" && !(allowWorkflowDispatch && event === "workflow_dispatch")) {
    throw new Error(
      `workflow run ${index} event must be push${allowWorkflowDispatch ? " or workflow_dispatch" : ""}`,
    );
  }
  const branch = run.head_branch;
  if (typeof branch !== "string" || !allowedBranches.includes(branch as PublicationBranch)) {
    throw new Error(`workflow run ${index} branch must be ${allowedBranches.join(" or ")}`);
  }
  exactString(run.path, WORKFLOW_PATH, `workflow run ${index} path`);
  trustedWorkflowName(run.name, `workflow run ${index} name`);
  exactString(asRecord(run.repository).full_name, REPOSITORY, `workflow run ${index} repository`);
  exactString(
    asRecord(run.head_repository).full_name,
    REPOSITORY,
    `workflow run ${index} head repository`,
  );
  const url = `${RUN_URL_ROOT}/${id}`;
  exactString(run.html_url, url, `workflow run ${index} URL`);

  if (typeof run.status !== "string") throw new Error(`workflow run ${index} status is invalid`);
  const status = run.status;
  let conclusion: string | null = null;
  if (status === "completed") {
    if (typeof run.conclusion !== "string" || !COMPLETED_CONCLUSIONS.has(run.conclusion)) {
      throw new Error(`workflow run ${index} completed conclusion is invalid`);
    }
    conclusion = run.conclusion;
  } else {
    if (!PENDING_RUN_STATUSES.has(status) || run.conclusion !== null) {
      throw new Error(`workflow run ${index} pending state is invalid`);
    }
  }
  return {
    id,
    attempt,
    event,
    branch: branch as PublicationBranch,
    workflowId: expectedWorkflowId,
    headSha,
    status,
    conclusion,
    url,
  };
}

export function selectPublicationRun(
  payload: unknown,
  history: FirstParentHistory,
  workflowId: number,
  options: {
    readonly allowWorkflowDispatch?: boolean;
    readonly completedSuccessOnly?: boolean;
    readonly excludedRunIds?: ReadonlySet<number>;
    readonly preferredBranches?: readonly PublicationBranch[];
  } = {},
): PublicationSelection {
  positiveSafeInteger(workflowId, "base-image workflow id");
  const preferredBranches = options.preferredBranches ?? ["v0", MAIN_BRANCH];
  if (
    preferredBranches.length === 0 ||
    new Set(preferredBranches).size !== preferredBranches.length
  ) {
    throw new Error("base-image publication branches must be distinct and non-empty");
  }
  const response = asRecord(payload);
  const totalCount = Number(response.total_count);
  if (!Number.isSafeInteger(totalCount) || totalCount < 0) {
    throw new Error("workflow run total_count is invalid");
  }
  if (!Array.isArray(response.workflow_runs) || response.workflow_runs.length !== totalCount) {
    throw new Error("workflow run listing is incomplete");
  }

  const runs = response.workflow_runs.flatMap((value, index) => {
    const run = asRecord(value);
    return typeof run.head_sha === "string" && history.distanceBySha.has(run.head_sha)
      ? [
          validateRun(
            run,
            index,
            workflowId,
            options.allowWorkflowDispatch === true,
            preferredBranches,
          ),
        ]
      : [];
  });
  if (new Set(runs.map((run) => run.id)).size !== runs.length) {
    throw new Error("workflow run listing contains duplicate run ids");
  }
  const eligible = runs.flatMap((run) => {
    if (options.excludedRunIds?.has(run.id)) return [];
    const distance = history.distanceBySha.get(run.headSha);
    return distance === undefined ? [] : [{ run, distance }];
  });
  const selectable = eligible.filter(({ run }) => {
    if (options.completedSuccessOnly || run.event === "workflow_dispatch") {
      return run.status === "completed" && run.conclusion === "success";
    }
    return true;
  });
  if (selectable.length === 0) return { state: "missing" };

  const nearestDistance = Math.min(...selectable.map(({ distance }) => distance));
  const nearest = selectable.filter(({ distance }) => distance === nearestDistance);
  const preferredEvent = nearest.some(({ run }) => run.event === "push")
    ? "push"
    : "workflow_dispatch";
  const eventPreferred = nearest.filter(({ run }) => run.event === preferredEvent);
  const preferredBranch = preferredBranches.find((branch) =>
    eventPreferred.some(({ run }) => run.branch === branch),
  );
  const preferred =
    preferredBranch === undefined
      ? eventPreferred
      : eventPreferred.filter(({ run }) => run.branch === preferredBranch);
  if (preferredEvent === "push" && preferred.length !== 1) {
    throw new Error(
      `multiple trusted ${preferredEvent} base-image workflow runs match ${preferred[0]?.run.headSha ?? history.relevantSha}: ${preferred.map(({ run }) => run.url).join(", ")}`,
    );
  }
  const run = [...preferred].sort((left, right) => right.run.id - left.run.id)[0].run;
  return { state: "selected", run };
}

export function validatePublisherJobs(payload: unknown, run: PublicationRun): "pending" | "ready" {
  const response = asRecord(payload);
  const totalCount = Number(response.total_count);
  if (!Number.isSafeInteger(totalCount) || totalCount < 0) {
    throw new Error("publisher job total_count is invalid");
  }
  if (!Array.isArray(response.jobs) || response.jobs.length !== totalCount) {
    throw new Error("publisher job listing is incomplete");
  }

  const jobsByName = new Map<string, { status: string; conclusion: string | null }>();
  for (const [index, value] of response.jobs.entries()) {
    const job = asRecord(value);
    positiveSafeInteger(job.id, `publisher job ${index} id`);
    const attempt = positiveSafeInteger(job.run_attempt, `publisher job ${index} attempt`);
    if (job.run_id !== run.id || attempt !== run.attempt || job.head_sha !== run.headSha) {
      throw new Error(`publisher job ${index} provenance does not match the selected run`);
    }
    if (typeof job.name !== "string" || job.name.length === 0) {
      throw new Error(`publisher job ${index} name is invalid`);
    }
    const requiredName = PUBLISHER_JOB_ALIASES.get(job.name);
    if (!requiredName) continue;
    if (typeof job.status !== "string") {
      throw new Error(`publisher job ${requiredName} status is invalid; ${run.url}`);
    }
    const status = job.status;
    let conclusion: string | null = null;
    if (status === "completed") {
      if (typeof job.conclusion !== "string" || !COMPLETED_CONCLUSIONS.has(job.conclusion)) {
        throw new Error(`publisher job ${requiredName} conclusion is invalid; ${run.url}`);
      }
      conclusion = job.conclusion;
    } else if (!PENDING_RUN_STATUSES.has(status) || job.conclusion !== null) {
      throw new Error(`publisher job ${requiredName} pending state is invalid; ${run.url}`);
    }
    if (jobsByName.has(requiredName)) {
      throw new Error(
        `publisher job ${requiredName} is duplicated in attempt ${run.attempt}; ${run.url}`,
      );
    }
    jobsByName.set(requiredName, { status, conclusion });
  }

  let pending = false;
  const requiredJobs: readonly RequiredPublisherJob[] =
    run.event === "workflow_dispatch"
      ? [...REQUIRED_PUBLISHER_JOBS, REQUIRED_MANUAL_MANAGED_IMAGE_JOB]
      : REQUIRED_PUBLISHER_JOBS;
  for (const requiredName of requiredJobs) {
    const current = jobsByName.get(requiredName);
    if (!current) {
      if (run.status === "completed") {
        throw requiredPublisherIneligibilityError(
          requiredName,
          `missing required ${requiredName} job in attempt ${run.attempt}; ${run.url}`,
        );
      }
      pending = true;
      continue;
    }
    if (current.status !== "completed") {
      if (run.status === "completed") {
        throw requiredPublisherIneligibilityError(
          requiredName,
          `${requiredName} job is not complete in terminal attempt ${run.attempt}; ${run.url}`,
        );
      }
      pending = true;
      continue;
    }
    if (current.conclusion !== "success") {
      throw requiredPublisherIneligibilityError(
        requiredName,
        `${requiredName} job did not complete successfully in attempt ${run.attempt}; ${run.url}`,
      );
    }
  }
  return pending ? "pending" : "ready";
}

export function validateBoundRun(payload: unknown, expected: PublicationRun): PublicationRun {
  const actual = validateRun(
    payload,
    0,
    expected.workflowId,
    expected.event === "workflow_dispatch",
  );
  if (
    actual.id !== expected.id ||
    actual.attempt !== expected.attempt ||
    actual.event !== expected.event ||
    actual.branch !== expected.branch ||
    actual.headSha !== expected.headSha
  ) {
    throw new Error(
      `selected base-image workflow changed while evidence was verified; ${expected.url}`,
    );
  }
  return actual;
}

async function collectPaginationAttempt(
  request: (path: string) => Promise<unknown>,
  basePath: string,
  collectionKey: "workflow_runs" | "jobs",
  maxPages: number,
  label: string,
): Promise<JsonRecord | undefined> {
  const values: unknown[] = [];
  const ids = new Set<number>();
  let totalCount: number | undefined;
  const separator = basePath.includes("?") ? "&" : "?";

  for (let page = 1; page <= maxPages; page += 1) {
    const response = asRecord(await request(`${basePath}${separator}page=${page}`));
    const pageTotal = Number(response.total_count);
    if (!Number.isSafeInteger(pageTotal) || pageTotal < 0) {
      throw new Error(`${label} total_count is invalid`);
    }
    if (totalCount === undefined) totalCount = pageTotal;
    if (pageTotal !== totalCount) {
      return undefined;
    }
    const pageValues = response[collectionKey];
    if (!Array.isArray(pageValues) || pageValues.length > PAGE_SIZE) {
      throw new Error(`${label} page ${page} must contain at most ${PAGE_SIZE} entries`);
    }
    const expectedLength = Math.min(PAGE_SIZE, totalCount - values.length);
    if (expectedLength < 0 || pageValues.length !== expectedLength) {
      throw new Error(`${label} pagination is incomplete`);
    }
    for (const [index, value] of pageValues.entries()) {
      const id = positiveSafeInteger(asRecord(value).id, `${label} page ${page} entry ${index} id`);
      if (ids.has(id)) throw new Error(`${label} pagination contains duplicate id ${id}`);
      ids.add(id);
      values.push(value);
    }
    if (values.length === totalCount) {
      return { total_count: totalCount, [collectionKey]: values };
    }
  }

  throw new PaginationCapExceededError(
    `${label} pagination exceeded the ${maxPages}-page safety cap`,
  );
}

export async function collectPaginated(
  request: (path: string) => Promise<unknown>,
  basePath: string,
  collectionKey: "workflow_runs" | "jobs",
  maxPages = MAX_API_PAGES,
): Promise<JsonRecord> {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new Error("pagination page cap must be a positive integer");
  }
  const label = collectionKey === "workflow_runs" ? "workflow run" : "publisher job";
  for (let attempt = 1; attempt <= PAGINATION_ATTEMPTS; attempt += 1) {
    const result = await collectPaginationAttempt(
      request,
      basePath,
      collectionKey,
      maxPages,
      label,
    );
    if (result) return result;
  }
  throw new PaginationUnstableError(
    `${label} total_count changed during ${PAGINATION_ATTEMPTS} pagination attempts`,
  );
}

export async function collectPublicationRuns(
  request: (path: string) => Promise<unknown>,
  basePath: string,
  history: FirstParentHistory,
): Promise<JsonRecord> {
  try {
    return await collectPaginated(request, basePath, "workflow_runs");
  } catch (error) {
    if (
      !(error instanceof PaginationCapExceededError || error instanceof PaginationUnstableError)
    ) {
      throw error;
    }
  }

  const workflowRuns: unknown[] = [];
  for (const headSha of history.distanceBySha.keys()) {
    const response = await collectPaginated(
      request,
      `${basePath}&head_sha=${headSha}`,
      "workflow_runs",
    );
    const runs = response.workflow_runs;
    if (!Array.isArray(runs)) throw new Error("workflow run listing is incomplete");
    for (const [index, value] of runs.entries()) {
      exactString(asRecord(value).head_sha, headSha, `workflow run ${index} queried head SHA`);
    }
    workflowRuns.push(...runs);
  }
  return { total_count: workflowRuns.length, workflow_runs: workflowRuns };
}

function annotationValue(value: string): string {
  return value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function publicationEvidenceError(error: unknown, run: PublicationRun): Error {
  const message = error instanceof Error ? error.message : "unknown publisher evidence error";
  const context: string[] = [];
  if (!message.includes(run.headSha)) context.push(`expected publisher SHA ${run.headSha}`);
  if (!message.includes(run.url)) context.push(run.url);
  return new Error([message, ...context].join("; "));
}

async function resolveCompletedPublicationAttempt(
  request: (path: string, budgetMs?: number) => Promise<unknown>,
  latest: PublicationRun,
  requireWorkflowSuccess: boolean,
  deadline: number,
  now: () => number,
): Promise<PublicationRun> {
  if (
    !requireWorkflowSuccess ||
    latest.status !== "completed" ||
    latest.conclusion !== "cancelled" ||
    latest.attempt === 1
  ) {
    return latest;
  }

  for (let attempt = latest.attempt - 1; attempt >= 1; attempt -= 1) {
    const remainingMs = Math.floor(deadline - now());
    if (remainingMs < 1) {
      throw new Error(
        `timed out validating base-image publication for ${latest.headSha}; ${latest.url}`,
      );
    }
    const previous = validateBoundRun(
      await request(
        `/repos/${REPOSITORY}/actions/runs/${latest.id}/attempts/${attempt}`,
        remainingMs,
      ),
      { ...latest, attempt },
    );
    if (previous.status === "completed" && previous.conclusion === "success") {
      return previous;
    }
  }
  return latest;
}

export async function waitForBaseImagePublication(
  options: PublicationWaitOptions,
): Promise<PublicationRun> {
  const now = options.now ?? performance.now.bind(performance);
  const sleep =
    options.sleep ?? ((milliseconds) => new Promise((done) => setTimeout(done, milliseconds)));
  const notice =
    options.notice ?? ((message) => console.log(`::notice::${annotationValue(message)}`));
  if (!Number.isSafeInteger(options.waitMs) || options.waitMs < 0) {
    throw new Error("waitMs must be a non-negative integer");
  }
  if (!Number.isSafeInteger(options.pollMs) || options.pollMs < 1) {
    throw new Error("pollMs must be a positive integer");
  }

  const deadline = now() + options.waitMs;
  const request: PublicationWaitOptions["request"] = async (path, requestedBudgetMs) => {
    const remainingMs = Math.floor(deadline - now());
    if (remainingMs < 1) {
      throw new Error(
        `timed out waiting for base-image publication covering ${options.history.relevantSha}`,
      );
    }
    return options.request(path, Math.min(requestedBudgetMs ?? remainingMs, remainingMs));
  };
  const branches = options.branches ?? [MAIN_BRANCH];
  if (branches.length === 0 || new Set(branches).size !== branches.length) {
    throw new Error("base-image publication branches must be distinct and non-empty");
  }
  const workflowId = validateWorkflow(
    await request(`/repos/${REPOSITORY}/actions/workflows/${WORKFLOW_FILE}`),
    branches[0] === "v0",
  );
  while (true) {
    const workflowRuns: unknown[] = [];
    for (const branch of branches) {
      const runsPath = `/repos/${REPOSITORY}/actions/workflows/${WORKFLOW_FILE}/runs?branch=${branch}&per_page=100`;
      const listing = await collectPublicationRuns(request, runsPath, options.history);
      if (
        !Array.isArray(listing.workflow_runs) ||
        Number(listing.total_count) !== listing.workflow_runs.length
      ) {
        throw new Error("workflow run listing is incomplete");
      }
      for (const [index, value] of listing.workflow_runs.entries()) {
        const run = asRecord(value);
        if (typeof run.head_sha === "string" && options.history.distanceBySha.has(run.head_sha)) {
          exactString(run.head_branch, branch, `workflow run ${index} queried branch`);
        }
      }
      workflowRuns.push(...listing.workflow_runs);
    }
    const runs = { total_count: workflowRuns.length, workflow_runs: workflowRuns };
    const excludedRunIds = new Set<number>();
    const select = () =>
      selectPublicationRun(runs, options.history, workflowId, {
        allowWorkflowDispatch: true,
        completedSuccessOnly: options.selectNearestSuccessfulRun === true,
        excludedRunIds,
        preferredBranches: branches,
      });
    let selection = select();
    while (selection.state === "selected") {
      if (now() > deadline) {
        throw new Error(
          `timed out validating base-image publication for ${selection.run.headSha}; ${selection.run.url}`,
        );
      }
      let publisherState: "pending" | "ready";
      let validatedRun = selection.run;
      try {
        const evidenceRun = await resolveCompletedPublicationAttempt(
          request,
          selection.run,
          options.requireWorkflowSuccess === true,
          deadline,
          now,
        );
        const jobsPath = `/repos/${REPOSITORY}/actions/runs/${evidenceRun.id}/attempts/${evidenceRun.attempt}/jobs?per_page=100`;
        const jobs = await collectPaginated(request, jobsPath, "jobs");
        publisherState = validatePublisherJobs(jobs, evidenceRun);
        if (publisherState === "ready") {
          const latestBound = validateBoundRun(
            await request(`/repos/${REPOSITORY}/actions/runs/${selection.run.id}`),
            selection.run,
          );
          const boundRun =
            evidenceRun.attempt === selection.run.attempt
              ? latestBound
              : validateBoundRun(
                  await request(
                    `/repos/${REPOSITORY}/actions/runs/${evidenceRun.id}/attempts/${evidenceRun.attempt}`,
                  ),
                  evidenceRun,
                );
          validatedRun = boundRun;
          if (options.requireWorkflowSuccess === true) {
            if (boundRun.status !== "completed") {
              publisherState = "pending";
            } else if (boundRun.conclusion !== "success") {
              throw new Error(
                `managed-image publication workflow did not complete successfully; ${boundRun.url}`,
              );
            }
          }
        }
      } catch (error) {
        if (
          selection.run.event === "workflow_dispatch" &&
          error instanceof IneligibleManualManagedImagePromotionError
        ) {
          excludedRunIds.add(selection.run.id);
          selection = select();
          continue;
        }
        throw publicationEvidenceError(error, selection.run);
      }
      if (publisherState === "ready") {
        if (now() > deadline) {
          throw new Error(
            `timed out validating base-image publication for ${selection.run.headSha}; ${selection.run.url}`,
          );
        }
        return validatedRun;
      }
      break;
    }

    if (now() >= deadline) {
      const pending = selection.state === "selected" ? `; ${selection.run.url}` : "";
      throw new Error(
        `timed out waiting for base-image publication covering ${options.history.relevantSha}${pending}`,
      );
    }
    notice(
      selection.state === "selected"
        ? `Required base image publishers are not complete for ${selection.run.headSha}; selected workflow run status ${selection.run.status}; ${selection.run.url}`
        : `Waiting for a trusted base-image publication run covering ${options.history.relevantSha}`,
    );
    await sleep(Math.min(options.pollMs, Math.max(1, deadline - now())));
  }
}

function retryDelay(response: Response, attempt: number, now: () => number): number {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter && /^(0|[1-9][0-9]*)$/u.test(retryAfter)) {
    return Math.min(Number(retryAfter) * 1000, MAX_RETRY_DELAY_MS);
  }
  if (retryAfter) {
    const retryDate = Date.parse(retryAfter);
    if (Number.isFinite(retryDate)) {
      return Math.min(Math.max(0, retryDate - now()), MAX_RETRY_DELAY_MS);
    }
  }
  const reset = response.headers.get("x-ratelimit-reset");
  if (reset && /^(0|[1-9][0-9]*)$/u.test(reset)) {
    return Math.min(Math.max(0, Number(reset) * 1000 - now()), MAX_RETRY_DELAY_MS);
  }
  return Math.min(attempt * 1000, MAX_RETRY_DELAY_MS);
}

export async function githubRequest(
  path: string,
  token: string,
  options: GithubRequestOptions = {},
): Promise<unknown> {
  const additionalRepository = options.additionalRepository;
  if (
    additionalRepository !== undefined &&
    (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(additionalRepository) ||
      additionalRepository.split("/").some((segment) => segment === "." || segment === ".."))
  ) {
    throw new Error("additional GitHub API repository is invalid");
  }
  const allowedRepositories = [REPOSITORY, ...(additionalRepository ? [additionalRepository] : [])];
  if (
    path.includes("\r") ||
    path.includes("\n") ||
    !allowedRepositories.some((repository) => path.startsWith(`/repos/${repository}/`))
  ) {
    throw new Error("GitHub API path must stay within an allowed repository");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep =
    options.sleep ?? ((milliseconds) => new Promise((done) => setTimeout(done, milliseconds)));
  const now = options.now ?? Date.now;
  const attempts = options.attempts ?? REQUEST_ATTEMPTS;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const budgetMs = options.budgetMs;
  const authenticated = options.authenticated ?? true;
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > REQUEST_ATTEMPTS) {
    throw new Error(`request attempts must be between 1 and ${REQUEST_ATTEMPTS}`);
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > REQUEST_TIMEOUT_MS) {
    throw new Error(`request timeout must be between 1 and ${REQUEST_TIMEOUT_MS} milliseconds`);
  }
  if (
    budgetMs !== undefined &&
    (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > MAX_REQUEST_BUDGET_MS)
  ) {
    throw new Error(`request budget must be between 1 and ${MAX_REQUEST_BUDGET_MS} milliseconds`);
  }
  const deadline = budgetMs === undefined ? undefined : now() + budgetMs;

  const remainingBudget = (): number | undefined => {
    if (deadline === undefined) return undefined;
    const remainingMs = Math.floor(deadline - now());
    if (remainingMs < 1) throw new Error("GitHub API request exceeded its time budget");
    return remainingMs;
  };

  const boundedSleep = async (milliseconds: number): Promise<void> => {
    const remainingMs = remainingBudget();
    await sleep(remainingMs === undefined ? milliseconds : Math.min(milliseconds, remainingMs));
    remainingBudget();
  };

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let response: Response;
    try {
      const remainingMs = remainingBudget();
      response = await fetchImpl(`${API_ROOT}${path}`, {
        headers: {
          Accept: "application/vnd.github+json",
          ...(authenticated ? { Authorization: `Bearer ${token}` } : {}),
          "User-Agent": "NemoClaw-base-image-publication-gate",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(
          remainingMs === undefined ? timeoutMs : Math.min(timeoutMs, remainingMs),
        ),
      });
    } catch {
      remainingBudget();
      if (attempt === attempts) {
        throw new Error(`GitHub API request failed after ${attempts} attempts`);
      }
      await boundedSleep(Math.min(attempt * 1000, MAX_RETRY_DELAY_MS));
      continue;
    }

    if (!response.ok) {
      const rateLimited =
        response.status === 429 ||
        (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
      const transient = response.status === 408 || response.status >= 500 || rateLimited;
      if (!transient || attempt === attempts) {
        throw new Error(`GitHub API request failed with HTTP ${response.status}`);
      }
      await boundedSleep(retryDelay(response, attempt, now));
      continue;
    }
    let result: unknown;
    try {
      result = await response.json();
    } catch {
      throw new Error("GitHub API response was not valid JSON");
    }
    remainingBudget();
    return result;
  }

  throw new Error("GitHub API request failed unexpectedly");
}

function parseDurationArgument(argv: string[], name: string, defaultSeconds: number): number {
  const index = argv.indexOf(name);
  if (index < 0) return defaultSeconds;
  if (index !== argv.lastIndexOf(name) || index + 1 >= argv.length) {
    throw new Error(`${name} must be provided exactly once with a value`);
  }
  const raw = argv[index + 1];
  if (!/^(0|[1-9][0-9]*)$/u.test(raw)) throw new Error(`${name} must be whole seconds`);
  const seconds = Number(raw);
  if (!Number.isSafeInteger(seconds)) throw new Error(`${name} is too large`);
  return seconds;
}

export function isBaseImagePublicationEvent(eventName: string | undefined): boolean {
  return eventName === "push" || eventName === "workflow_dispatch";
}

export async function main(argv = process.argv.slice(2), env = process.env): Promise<void> {
  const known = new Set(["--wait-seconds", "--poll-seconds"]);
  for (let index = 0; index < argv.length; index += 2) {
    if (!known.has(argv[index]) || index + 1 >= argv.length) {
      throw new Error(`unsupported argument ${argv[index] ?? "missing"}`);
    }
  }
  const waitSeconds = parseDurationArgument(argv, "--wait-seconds", 3000);
  const pollSeconds = parseDurationArgument(argv, "--poll-seconds", 15);
  if (waitSeconds > 3000) throw new Error("--wait-seconds must not exceed 3000");
  if (pollSeconds < 1 || pollSeconds > 60) {
    throw new Error("--poll-seconds must be between 1 and 60");
  }

  const token = env.GITHUB_TOKEN ?? "";
  const expectedSha = env.EXPECTED_SHA ?? "";
  const outputPath = env.GITHUB_OUTPUT ?? "";
  const requireManagedImagePublication = env.REQUIRE_MANAGED_IMAGE_PUBLICATION ?? "0";
  const selectNearestSuccessfulRun = env.SELECT_NEAREST_SUCCESSFUL_PUBLICATION ?? "0";
  const allowNonHeadHistory = env.PUBLICATION_HISTORY_ALLOW_NON_HEAD ?? "0";
  const workspace = env.GITHUB_WORKSPACE ?? process.cwd();
  if (token.length === 0 || token.includes("\r") || token.includes("\n")) {
    throw new Error("GITHUB_TOKEN must be a non-empty single-line value");
  }
  sha(expectedSha, "EXPECTED_SHA");
  if (env.GITHUB_REPOSITORY !== REPOSITORY) {
    throw new Error(`GITHUB_REPOSITORY must be ${REPOSITORY}`);
  }
  if (env.GITHUB_REF !== "refs/heads/main" && env.GITHUB_REF !== "refs/heads/v0") {
    throw new Error("GITHUB_REF must be refs/heads/main or refs/heads/v0");
  }
  const branches: readonly PublicationBranch[] =
    env.GITHUB_REF === "refs/heads/v0" ? ["v0", MAIN_BRANCH] : [MAIN_BRANCH];
  if (!isBaseImagePublicationEvent(env.GITHUB_EVENT_NAME)) {
    throw new Error("GITHUB_EVENT_NAME must be push or workflow_dispatch");
  }
  if (env.GITHUB_SHA !== expectedSha) {
    throw new Error("EXPECTED_SHA must match GITHUB_SHA");
  }
  if (requireManagedImagePublication !== "0" && requireManagedImagePublication !== "1") {
    throw new Error("REQUIRE_MANAGED_IMAGE_PUBLICATION must be 0 or 1");
  }
  if (selectNearestSuccessfulRun !== "0" && selectNearestSuccessfulRun !== "1") {
    throw new Error("SELECT_NEAREST_SUCCESSFUL_PUBLICATION must be 0 or 1");
  }
  if (allowNonHeadHistory !== "0" && allowNonHeadHistory !== "1") {
    throw new Error("PUBLICATION_HISTORY_ALLOW_NON_HEAD must be 0 or 1");
  }

  const workflowSource =
    allowNonHeadHistory === "1"
      ? defaultGit(["show", `${expectedSha}:${WORKFLOW_PATH}`])
      : readFileSync(resolve(workspace, WORKFLOW_PATH), "utf8");
  const paths = parseBaseImagePushPaths(workflowSource);
  const history = resolveFirstParentHistory(expectedSha, paths, defaultGit, {
    allowCheckedOutDescendant: allowNonHeadHistory === "1",
  });
  const run = await waitForBaseImagePublication({
    history,
    branches,
    request: (path, budgetMs) => githubRequest(path, token, { budgetMs }),
    requireWorkflowSuccess: requireManagedImagePublication === "1",
    selectNearestSuccessfulRun: selectNearestSuccessfulRun === "1",
    waitMs: waitSeconds * 1000,
    pollMs: pollSeconds * 1000,
  });
  writePublicationRunOutputs(outputPath, run);
  console.log(
    `::notice title=Base-image publication verified::${annotationValue(
      `All required publishers succeeded for ${run.headSha}; ${run.url}`,
    )}`,
  );
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "unknown base-image publication error";
    console.error(`::error title=Base-image publication gate failed::${annotationValue(message)}`);
    process.exitCode = 1;
  });
}
