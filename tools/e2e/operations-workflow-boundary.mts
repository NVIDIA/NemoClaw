// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { expandPublicFixtureConsumers } from "./public-fixture-consumer-workflow.mts";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import ts from "typescript";
import YAML from "yaml";
import {
  PRE_CANDIDATE_WORKFLOW_ENV,
  PRE_CANDIDATE_STEP_ENV,
  PRE_CANDIDATE_STEP_CONDITIONS,
} from "./pre-candidate-workflow-contract.mts";
import { RISK_RULES } from "../advisors/risk-plan.mts";
import { validateStandardProfileWorkflowBoundary } from "./standard-profile-workflow-boundary.mts";
import { catalogueTarget, E2E_TARGET_CATALOGUE } from "./target-catalogue.mts";
import {
  isReviewedOpenShellSdkInstallStep,
  REVIEWED_OPEN_SHELL_SDK_INSTALL_STEP,
} from "./reviewed-openshell-sdk-install-workflow-boundary.mts";

export const MANUAL_PR_CANCEL_IN_PROGRESS =
  "${{ inputs.checkout_sha != '' && inputs.checkout_sha != inputs.base_sha && inputs.jobs != 'llama-cpp-dgx-spark-qualification' && !contains(format(',{0},{1},', inputs.jobs, inputs.targets), ',dgx-station-express,') && !contains(format(',{0},', inputs.jobs), ',staging-brev-launchable,') && !contains(format(',{0},', inputs.jobs), ',staging-brev-launchable-identity,') && !inputs.include_staging_brev_launchable }}";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_WORKFLOW_PATH = join(REPO_ROOT, ".github", "workflows", "e2e.yaml");
const META_JOBS = new Set([
  "llama-cpp-dgx-spark-plan",
  "package-openshell-sdk",
  "native-runtime-qualification-podman-toolchain",
  "portable-podman-toolchain",
  "native-runtime-qualification-producer-plan",
  "release-qualification",
  "relevant-e2e",
  "report-to-pr",
  "scorecard",
]);
const FULL_SHA_ACTION = /^[^\s@]+@[0-9a-f]{40}$/u;
const GITHUB_SCRIPT_NODE24_ACTION =
  "actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3";
const DOWNLOAD_ARTIFACT_ACTION =
  "actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c";
const PR_GATE_REPORTER = "test/e2e/risk-signal-reporter.ts";
const LIVE_VITEST_HELPER = "tools/e2e/live-vitest-invocation.mts run --test-path";
const E2E_ARTIFACT_ACTION = "NVIDIA/NemoClaw/.github/actions/upload-e2e-artifacts@";
const COLD_ONBOARD_PERFORMANCE_EVIDENCE_PATH =
  "e2e-artifacts/live/${{ matrix.id }}/onboard-progress-budget.json";
const CONFIG_EXPORT_EVIDENCE_PATH =
  "e2e-artifacts/live/${{ matrix.id }}/config-export-evidence.v1.json";
const CONFIG_EXPORT_YAML_PATH = "e2e-artifacts/live/${{ matrix.id }}/config-export.yaml";
const CONFIG_EXPORT_REQUIREMENT_SCRIPT =
  [
    "set -euo pipefail",
    `evidence="${CONFIG_EXPORT_EVIDENCE_PATH}"`,
    `yaml="${CONFIG_EXPORT_YAML_PATH}"`,
    'test -f "$evidence"',
    "jq -e '.passed == true' \"$evidence\" >/dev/null",
    'case "$(jq -er \'.classification\' "$evidence")" in',
    "  success)",
    '    test -f "$yaml"',
    "    jq -e '.consumer.passed == true' \"$evidence\" >/dev/null",
    '    jq -er \'.consumer.revision | strings | select(test("^[0-9a-f]{40}$"))\' "$evidence" >/dev/null',
    '    expected_sha="$(jq -er \'.export.sha256 | strings | select(test("^[0-9a-f]{64}$"))\' "$evidence")"',
    '    actual_sha="$(sha256sum -- "$yaml")"',
    '    actual_sha="${actual_sha%% *}"',
    '    test "$actual_sha" = "$expected_sha"',
    "    ;;",
    "  expected-refusal|no-usable-sandbox) ;;",
    "  *) exit 1 ;;",
    "esac",
  ].join("\n") + "\n";
const MANAGED_SOURCE_CONDITION =
  "${{ inputs.pr_number == '' || steps.select_pr_source.outputs.selection == 'base-cohort' }}";
const BASE_PUBLICATION_CONDITION =
  "${{ inputs.pr_number == '' || steps.select_pr_source.outputs.selection == 'base-cohort' || inputs.jobs != '' || inputs.targets == '' || contains(inputs.targets, 'managed-image-') }}";
const PR_MANAGED_IMAGE_RESOLVER_SCRIPT =
  [
    "set -euo pipefail",
    'catalog_path="${RUNNER_TEMP}/pr-managed-image-catalog.json"',
    'rm -f -- "$catalog_path"',
    'if [[ -n "$MANAGED_IMAGE_SHA" ]]; then',
    '  [[ "$MANAGED_IMAGE_SHA" =~ ^[a-f0-9]{40}$ ]] || {',
    '    echo "::error::managed_image_revision must be a lowercase 40-character SHA" >&2',
    "    exit 1",
    "  }",
    '  git merge-base --is-ancestor "$MANAGED_IMAGE_SHA" "$CANDIDATE_SHA" || {',
    '    echo "::error::managed_image_revision must be an ancestor of checkout_sha" >&2',
    "    exit 1",
    "  }",
    "fi",
    'selection="$(node --no-warnings tools/e2e/pr-managed-image-publication.mts "$catalog_path")"',
    'case "$selection" in',
    "  base-cohort)",
    '    [[ ! -e "$catalog_path" && ! -L "$catalog_path" ]] || {',
    '      echo "::error::base-cohort selection produced a candidate catalog" >&2',
    "      exit 1",
    "    }",
    "    ;;",
    "  candidate-catalog)",
    '    [[ -f "$catalog_path" && ! -L "$catalog_path" && -s "$catalog_path" ]] || {',
    '      echo "::error::exact PR managed-image catalog is invalid" >&2',
    "      exit 1",
    "    }",
    '    catalog="$(jq -ce . "$catalog_path")"',
    "    (( ${#catalog} <= 65536 )) || {",
    '      echo "::error::exact PR managed-image catalog exceeds the output limit" >&2',
    "      exit 1",
    "    }",
    '    printf \'catalog=%s\\n\' "$catalog" >>"$GITHUB_OUTPUT"',
    "    ;;",
    '  *) echo "::error::PR managed-image selection is invalid" >&2; exit 1 ;;',
    "esac",
    'printf \'selection=%s\\n\' "$selection" >>"$GITHUB_OUTPUT"',
  ].join("\n") + "\n";
const PUBLICATION_CLASSIFIER_SCRIPT =
  [
    "set -euo pipefail",
    'case "${REPOSITORY}:${REF}:${EVENT_NAME}:${CHECKOUT_SHA:+controller}" in',
    "  NVIDIA/NemoClaw:refs/heads/main:push: | NVIDIA/NemoClaw:refs/heads/v0:push:)",
    '    expected_sha="$WORKFLOW_SHA"',
    '    publication_ref="$REF"',
    "    allow_non_head=0",
    "    select_nearest_successful=0",
    "    ;;",
    "  NVIDIA/NemoClaw:refs/heads/main:workflow_dispatch: | NVIDIA/NemoClaw:refs/heads/v0:workflow_dispatch:)",
    '    expected_sha="$WORKFLOW_SHA"',
    '    publication_ref="$REF"',
    "    allow_non_head=0",
    "    select_nearest_successful=1",
    "    ;;",
    "  NVIDIA/NemoClaw:refs/heads/*:workflow_dispatch:controller)",
    '    [[ "$BASE_SHA" =~ ^[a-f0-9]{40}$ ]] || {',
    '      echo "::error::manual PR publication selection requires an exact base SHA" >&2',
    "      exit 1",
    "    }",
    '    case "$PR_BASE_REF" in',
    "      main | v0)",
    '        publication_ref="refs/heads/${PR_BASE_REF}"',
    "        ;;",
    "      *)",
    '        echo "::error::manual PR publication selection requires an authenticated PR base branch" >&2',
    "        exit 1",
    "        ;;",
    "    esac",
    '    expected_sha="$BASE_SHA"',
    "    allow_non_head=1",
    "    select_nearest_successful=1",
    "    ;;",
    "  *)",
    '    echo "::error::base-image publication mode is not trusted" >&2',
    "    exit 1",
    "    ;;",
    "esac",
    'printf \'allow_non_head=%s\\n\' "${allow_non_head}" >> "${GITHUB_OUTPUT}"',
    'printf \'expected_sha=%s\\n\' "${expected_sha}" >> "${GITHUB_OUTPUT}"',
    'printf \'publication_ref=%s\\n\' "${publication_ref}" >> "${GITHUB_OUTPUT}"',
    'printf \'select_nearest_successful=%s\\n\' "${select_nearest_successful}" >> "${GITHUB_OUTPUT}"',
  ].join("\n") + "\n";
const ISSUE_API_REFERENCE = /\bgithub\.rest\.issues\b/u;
const ISSUE_MUTATION_BEYOND_COMMENT =
  /github\.rest\.issues\.(?:addAssignees|addLabels|create|deleteComment|lock|removeAssignees|removeLabel|setLabels|unlock|update|updateComment)\s*\(/u;
const GENERIC_GITHUB_WRITE_SURFACE =
  /github\s*(?:(?:\?\.|\.)\s*(?:graphql|request)\b|\[\s*["'](?:graphql|request)["']\s*\])|\b(?:const|let|var)\s+(?:[A-Za-z_$][\w$]*\s*=\s*github\b|\{[^}]*\b(?:graphql|request)\b[^}]*\}\s*=\s*github(?:\.rest)?\b)|\bfetch\b|\bgh\s+api\b/u;
const PUBLIC_FIXTURE_CAPABILITY_GET =
  "await fetch(`https://api.github.com/repos/NVIDIA/NemoClaw/contents/test/e2e/live/mcp-bridge-servers.ts?ref=${encodeURIComponent(process.env.SOURCE_REVISION)}`, {\n    method: 'GET',\n    headers: {Authorization: `Bearer ${process.env.SOURCE_TOKEN}`, Accept: 'application/vnd.github+json'},\n    signal: AbortSignal.timeout(30_000),\n  });";
const GH_API_WRITE_METHOD =
  /\bgh\s+api\b[\s\S]{0,160}?(?:(?:--method|-X)\s+(?:POST|PUT|PATCH|DELETE)\b|graphql\b[\s\S]{0,160}?\bmutation\b)/iu;
const NATIVE_RUNTIME_QUALIFICATION_READ_JOBS = new Set([
  "llama-cpp-dgx-spark-plan",
  "native-runtime-qualification-producer-plan",
  "native-runtime-qualification-producer-aggregate",
]);
const GENERIC_ISSUE_REST_MUTATION =
  /github\.request\s*\(\s*["'`](?:POST|PATCH|PUT|DELETE)\s+\/repos\/[^/\s]+\/[^/\s]+\/issues(?:\/|\b)/u;
const GENERIC_ISSUE_GRAPHQL_MUTATION =
  /github\.graphql\s*\(\s*["'`]\s*mutation\b[\s\S]*?\b(?:addComment|closeIssue|createIssue|reopenIssue|updateIssue)\b/u;
const NEEDS_INTERPOLATION = /\$\{\{\s*toJSON\s*\(\s*needs\s*\)\s*\}\}/iu;

type WorkflowStep = {
  "continue-on-error"?: boolean;
  env?: Record<string, unknown>;
  id?: string;
  if?: string;
  name?: string;
  run?: string;
  shell?: string;
  uses?: string;
  with?: Record<string, unknown>;
};

type WorkflowPermissions = Record<string, unknown> | string;

type WorkflowJob = {
  environment?: unknown;
  concurrency?: unknown;
  env?: Record<string, unknown>;
  if?: string;
  name?: unknown;
  needs?: unknown;
  outputs?: Record<string, unknown>;
  permissions?: WorkflowPermissions;
  "runs-on"?: unknown;
  steps?: WorkflowStep[];
  "timeout-minutes"?: unknown;
  with?: Record<string, unknown>;
};

export type OperationsWorkflow = {
  concurrency?: {
    "cancel-in-progress"?: unknown;
    group?: unknown;
  };
  env?: Record<string, unknown>;
  jobs: Record<string, WorkflowJob>;
  permissions?: WorkflowPermissions;
  "run-name"?: unknown;
  on?: {
    pull_request_target?: unknown;
    workflow_run?: {
      types?: unknown;
      workflows?: unknown;
    };
    workflow_dispatch?: {
      inputs?: Record<string, Record<string, unknown>>;
    };
  };
};

export function readE2eOperationsWorkflow(path = DEFAULT_WORKFLOW_PATH): OperationsWorkflow {
  return YAML.parse(readFileSync(path, "utf8")) as OperationsWorkflow;
}

function needs(job: WorkflowJob): string[] {
  return Array.isArray(job.needs)
    ? job.needs.filter((name): name is string => typeof name === "string")
    : typeof job.needs === "string"
      ? [job.needs]
      : [];
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  return JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));
}

function permissionMap(permissions: WorkflowPermissions | undefined): Record<string, unknown> {
  return permissions !== null && typeof permissions === "object" ? permissions : {};
}

function findStep(job: WorkflowJob, name: string): WorkflowStep {
  return job.steps?.find((step) => step.name === name) ?? {};
}

function hasPinnedV1ToolchainBeforeDockerAuthentication(job: WorkflowJob): boolean {
  const steps = job.steps ?? [];
  const checkoutIndex = steps.indexOf(
    steps.find((step) => step.uses?.startsWith("actions/checkout@")) ?? {},
  );
  const compatibilityToolchain = findStep(job, "Set up pinned v1 compatibility toolchain");
  const compatibilityToolchainIndex = steps.indexOf(compatibilityToolchain);
  const dockerAuthenticationIndex = steps.indexOf(findStep(job, "Authenticate to Docker Hub"));
  return (
    compatibilityToolchain.uses ===
      "actions-rust-lang/setup-rust-toolchain@166cdcfd11aee3cb47222f9ddb555ce30ddb9659" &&
    compatibilityToolchain.with?.toolchain === "1.98.1" &&
    checkoutIndex >= 0 &&
    checkoutIndex < compatibilityToolchainIndex &&
    compatibilityToolchainIndex < dockerAuthenticationIndex
  );
}

function executableSource(job: WorkflowJob): string {
  return (job.steps ?? [])
    .flatMap((step) => [step.run, step.with?.script])
    .filter((value): value is string => typeof value === "string")
    .join("\n");
}

function isNeedsEnvironmentAccess(expression: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== "NEEDS_JSON") {
    return false;
  }
  const environment = expression.expression;
  return (
    ts.isPropertyAccessExpression(environment) &&
    environment.name.text === "env" &&
    ts.isIdentifier(environment.expression) &&
    environment.expression.text === "process"
  );
}

function isNeedsEnvironmentParse(expression: ts.Expression): boolean {
  if (!ts.isCallExpression(expression) || expression.arguments.length !== 1) {
    return false;
  }
  const parser = expression.expression;
  const input = expression.arguments[0];
  return (
    ts.isPropertyAccessExpression(parser) &&
    ts.isIdentifier(parser.expression) &&
    parser.expression.text === "JSON" &&
    parser.name.text === "parse" &&
    ts.isBinaryExpression(input) &&
    input.operatorToken.kind === ts.SyntaxKind.BarBarToken &&
    isNeedsEnvironmentAccess(input.left) &&
    ts.isStringLiteral(input.right) &&
    input.right.text === "{}"
  );
}

function assignsNeedsFromEnvironment(script: string): boolean {
  const source = ts.createSourceFile(
    "github-script.js",
    script,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  let found = false;
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "needs" &&
      node.initializer !== undefined &&
      isNeedsEnvironmentParse(node.initializer)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function requirePinnedAction(errors: string[], step: WorkflowStep, owner: string): void {
  if (!FULL_SHA_ACTION.test(step.uses ?? "")) {
    errors.push(`${owner} must pin its action to a full SHA`);
  }
}

function requireNode24GithubScript(errors: string[], step: WorkflowStep, owner: string): void {
  requirePinnedAction(errors, step, owner);
  if (step.uses !== GITHUB_SCRIPT_NODE24_ACTION) {
    errors.push(`${owner} must use the pinned Node 24 github-script runtime`);
  }
}

function passesNeedsAsEnvironmentData(step: WorkflowStep): boolean {
  const script = String(step.with?.script ?? "");
  return (
    step.env?.NEEDS_JSON === "${{ toJSON(needs) }}" &&
    !NEEDS_INTERPOLATION.test(script) &&
    assignsNeedsFromEnvironment(script)
  );
}

/** Appends violations of the trusted PR dispatch boundary, including source identity and credential custody. */
function validateManualPrDispatch(errors: string[], workflow: OperationsWorkflow): void {
  const inputs = workflow.on?.workflow_dispatch?.inputs ?? {};
  for (const name of [
    "jobs",
    "pr_number",
    "checkout_sha",
    "checkout_repository",
    "base_sha",
    "workflow_sha",
    "correlation_id",
  ]) {
    const input = inputs[name];
    if (input?.type !== "string" || input.default !== "") {
      errors.push(`workflow_dispatch ${name} must be an optional string with an empty default`);
    }
  }
  const expectedEnvironment = PRE_CANDIDATE_WORKFLOW_ENV;
  for (const [name, value] of Object.entries(expectedEnvironment)) {
    if (workflow.env?.[name] !== value) errors.push(`E2E workflow must bind ${name}`);
  }
  const runName = String(workflow["run-name"] ?? "");
  for (const fragment of ["inputs.checkout_sha", "inputs.pr_number"]) {
    if (!runName.includes(fragment)) errors.push(`Manual PR E2E run name must include ${fragment}`);
  }
  const concurrencyGroup = String(workflow.concurrency?.group ?? "");
  if (
    !concurrencyGroup.includes("inputs.checkout_sha") ||
    !concurrencyGroup.includes("inputs.pr_number") ||
    !concurrencyGroup.includes("manual-pr")
  ) {
    errors.push("Manual PR E2E concurrency must be scoped to its pull request");
  }
  if (workflow.concurrency?.["cancel-in-progress"] !== MANUAL_PR_CANCEL_IN_PROGRESS) {
    errors.push(
      "Manual PR E2E concurrency must not cancel an active baseline, hardware, or Launchable dispatch",
    );
  }

  const matrixJob = workflow.jobs["generate-matrix"] ?? {};
  const steps = matrixJob.steps ?? [];
  const authenticationIndex = steps.findIndex(
    (step) => step.name === "Authenticate manual PR dispatch",
  );
  const checkoutIndex = steps.findIndex((step) => step.name === "Check out E2E candidate");
  const validationIndex = steps.findIndex((step) => step.name === "Validate manual PR checkout");
  const credentialAuthorizationIndex = steps.findIndex(
    (step) => step.name === "Authorize E2E credentials",
  );
  const prepareIndex = steps.findIndex((step) => step.name === "Prepare E2E workspace");
  const packageIndex = steps.findIndex((step) => step.name === "Package exact-commit CLI");
  if (
    authenticationIndex < 0 ||
    checkoutIndex < 0 ||
    validationIndex < 0 ||
    credentialAuthorizationIndex < 0 ||
    prepareIndex < 0 ||
    authenticationIndex >= checkoutIndex ||
    checkoutIndex >= validationIndex ||
    validationIndex >= credentialAuthorizationIndex ||
    credentialAuthorizationIndex >= prepareIndex
  ) {
    errors.push("Manual PR authorization and validation must surround checkout before preparation");
  }

  if (
    matrixJob.outputs?.managed_image_catalog !== undefined ||
    steps.some((step) => step.id === "resolve_pr_managed_image_catalog")
  ) {
    errors.push("Manual PR E2E must not resolve an exact candidate managed-image catalog");
  }

  const packageCli = packageIndex >= 0 ? steps[packageIndex] : {};
  const packageSource = String(packageCli.run ?? "");
  if (
    packageIndex <= prepareIndex ||
    workflow.env?.MANAGED_IMAGE_CATALOG !== undefined ||
    workflow.env?.MANAGED_IMAGE_CATALOG_SHA256 !== undefined ||
    matrixJob.env?.MANAGED_IMAGE_CATALOG !== undefined ||
    matrixJob.env?.MANAGED_IMAGE_CATALOG_SHA256 !== undefined ||
    packageCli.env?.MANAGED_IMAGE_CATALOG !== undefined ||
    packageCli.env?.MANAGED_IMAGE_CATALOG_SHA256 !== undefined ||
    packageSource.includes("pr-managed-image-catalog.json")
  ) {
    errors.push("Manual PR CLI packaging must not accept obsolete managed-image catalog authority");
  }

  const authentication = authenticationIndex >= 0 ? steps[authenticationIndex] : {};
  if (
    authentication.id !== "candidate_authorization" ||
    authentication.if !== PRE_CANDIDATE_STEP_CONDITIONS["Authenticate manual PR dispatch"]
  ) {
    errors.push("Manual PR authentication must run when any candidate identity input is present");
  }
  if (authentication["continue-on-error"] !== undefined) {
    errors.push("Manual PR authentication must not tolerate authorization failure");
  }
  const authEnvironment = PRE_CANDIDATE_STEP_ENV["Authenticate manual PR dispatch"];
  for (const [name, value] of Object.entries(authEnvironment)) {
    if (authentication.env?.[name] !== value)
      errors.push(`Manual PR authentication must bind ${name}`);
  }
  const authSource = String(authentication.run ?? "");
  for (const fragment of [
    '"$WORKFLOW_EVENT" == "workflow_dispatch"',
    '"$WORKFLOW_REF" == refs/heads/*',
    '"$PR_NUMBER" =~ ^[1-9][0-9]*$',
    '"$CHECKOUT_REPOSITORY" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$',
    '"$CHECKOUT_SHA" =~ ^[a-f0-9]{40}$',
    '"$BASE_SHA" =~ ^[a-f0-9]{40}$',
    '"$EXPECTED_WORKFLOW_SHA" == "$WORKFLOW_SHA"',
    '[[ -n "$GITHUB_TOKEN" ]]',
    '--header "Authorization: Bearer ${GITHUB_TOKEN}"',
    "https://api.github.com/repos/${GITHUB_REPOSITORY}/pulls/${PR_NUMBER}",
    `[[ "$(jq -r '.base.repo.full_name // ""' <<< "$pull_json")" == "NVIDIA/NemoClaw" ]]`,
    `base_ref="$(jq -r '.base.ref // ""' <<< "$pull_json")"`,
    `[[ "$base_ref" =~ ^(main|v0)$ ]]`,
    'if [[ "$CHECKOUT_SHA" == "$BASE_SHA" ]]',
    `[[ "$(jq -r '.base.repo.full_name // ""' <<< "$pull_json")" == "$CHECKOUT_REPOSITORY" ]]`,
    `[[ "$(jq -r '.head.repo.full_name // ""' <<< "$pull_json")" == "$CHECKOUT_REPOSITORY" ]]`,
    `[[ "$(jq -r '.head.sha' <<< "$pull_json")" == "$CHECKOUT_SHA" ]]`,
    `[[ "$(jq -r '.base.sha' <<< "$pull_json")" == "$BASE_SHA" ]]`,
    '"$INCLUDE_LAUNCHABLE" == "true"',
    '",${JOBS}," == *",staging-brev-launchable,"*',
    '",${JOBS}," == *",staging-brev-launchable-identity,"*',
    "Launchable identity smoke runs only against trusted main",
    '"$nvidia_owned" == "true"',
    "Launchable PR E2E requires an NVIDIA-owned source repository",
    '"$CHECKOUT_REPOSITORY" == "NVIDIA/NemoClaw"',
    "Launchable PR E2E requires a branch in NVIDIA/NemoClaw",
    `"$(jq -r '.head.repo.owner.login // ""' <<< "$pull_json")" == "NVIDIA"`,
    `"$(jq -r '.head.repo.owner.type // ""' <<< "$pull_json")" == "Organization"`,
    `"$(jq -r '.head.repo.full_name // ""' <<< "$pull_json")" == "NVIDIA/NemoClaw"`,
    "Manual PR E2E requires a source branch in NVIDIA/NemoClaw.",
    "nvidia_owned=false",
    "nvidia_owned=true",
    `printf 'base_ref=%s\\n' "$base_ref" >> "$GITHUB_OUTPUT"`,
    `printf 'nvidia_owned=%s\\n' "$nvidia_owned" >> "$GITHUB_OUTPUT"`,
  ]) {
    if (!authSource.includes(fragment))
      errors.push(`Manual PR authentication must retain ${fragment}`);
  }
  const qualificationPlanName = "native-runtime-qualification-producer-plan";
  const qualificationPlan = workflow.jobs[qualificationPlanName] ?? {};
  const trustedMainPlanCondition =
    "${{ !cancelled() && needs.generate-matrix.result == 'success' && github.event_name == 'workflow_dispatch' && github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0') && inputs.checkout_sha != '' && inputs.jobs == 'native-runtime-qualification-producer' && inputs.targets == '' }}";
  if (qualificationPlan.if !== trustedMainPlanCondition) {
    errors.push("Native runtime qualification producer plan must execute only from trusted main");
  }
  for (const jobName of [
    "native-runtime-qualification-podman-toolchain",
    "native-runtime-qualification-producer",
    "native-runtime-qualification-producer-aggregate",
  ]) {
    if (!needs(workflow.jobs[jobName] ?? {}).includes(qualificationPlanName)) {
      errors.push(`${jobName} must depend on the trusted-main qualification producer plan`);
    }
  }

  const validation = validationIndex >= 0 ? steps[validationIndex] : {};
  if (
    validation.if !==
    "${{ inputs.checkout_sha != '' && ((inputs.jobs != 'native-runtime-qualification-producer' && inputs.jobs != 'llama-cpp-dgx-spark-qualification') || inputs.targets != '') }}"
  ) {
    errors.push("Manual PR checkout validation must skip qualification producer dispatches");
  }
  const validationSource = String(validation.run ?? "");
  if (
    validation.env?.GITHUB_TOKEN !==
    "${{ steps.candidate_authorization.outputs.nvidia_owned == 'true' && github.token || '' }}"
  ) {
    errors.push(
      "Manual PR checkout validation token must be limited to authenticated NVIDIA-owned revisions",
    );
  }
  if (
    validation.env?.NVIDIA_OWNED !== "${{ steps.candidate_authorization.outputs.nvidia_owned }}"
  ) {
    errors.push("Manual PR checkout validation must bind authenticated NVIDIA ownership");
  }
  for (const fragment of [
    '"$(git rev-parse --verify HEAD)" == "$CHECKOUT_SHA"',
    "https://api.github.com/repos/${GITHUB_REPOSITORY}/pulls/${PR_NUMBER}",
    "pull request must still be open",
    "pull request base repository changed before execution",
    "pull request base branch changed before execution",
    "base_sha changed before execution",
    'if [[ "$CHECKOUT_SHA" == "$BASE_SHA" ]]',
    `[[ "$(jq -r '.base.repo.full_name // ""' <<< "$pull_json")" == "$CHECKOUT_REPOSITORY" ]]`,
    `[[ "$(jq -r '.head.repo.full_name // ""' <<< "$pull_json")" == "$CHECKOUT_REPOSITORY" ]]`,
    `[[ "$(jq -r '.head.sha' <<< "$pull_json")" == "$CHECKOUT_SHA" ]]`,
    '"$NVIDIA_OWNED" == "true"',
    '[[ -n "$GITHUB_TOKEN" ]]',
    'auth_args=(--header "Authorization: Bearer ${GITHUB_TOKEN}")',
    '"${auth_args[@]}"',
    `"$(jq -r '.head.repo.full_name // ""' <<< "$pull_json")" == "NVIDIA/NemoClaw"`,
    "PR source repository ownership changed before execution",
  ]) {
    if (!validationSource.includes(fragment)) {
      errors.push(`Manual PR checkout validation must retain ${fragment}`);
    }
  }
  const credentialAuthorization =
    credentialAuthorizationIndex >= 0 ? steps[credentialAuthorizationIndex] : {};
  if (
    matrixJob.outputs?.e2e_credentials_allowed !== "${{ steps.e2e_credentials.outputs.allowed }}" ||
    credentialAuthorization.id !== "e2e_credentials" ||
    credentialAuthorization.if !==
      "${{ inputs.checkout_sha != '' && ((inputs.jobs != 'native-runtime-qualification-producer' && inputs.jobs != 'llama-cpp-dgx-spark-qualification') || inputs.targets != '') }}" ||
    credentialAuthorization.shell !== "bash"
  ) {
    errors.push("Manual PR credential authorization must expose only the authorization result");
  }
  const expectedCredentialAuthorizationEnvironment = {
    CHECKOUT_REPOSITORY: "${{ inputs.checkout_repository }}",
    CHECKOUT_SHA: "${{ inputs.checkout_sha }}",
    EVENT_NAME: "${{ github.event_name }}",
    EXPECTED_WORKFLOW_SHA: "${{ inputs.workflow_sha }}",
    NVIDIA_OWNED: "${{ steps.candidate_authorization.outputs.nvidia_owned }}",
    REF: "${{ github.ref }}",
    WORKFLOW_REPOSITORY: "${{ github.repository }}",
    WORKFLOW_SHA: "${{ github.workflow_sha }}",
  };
  if (!isDeepStrictEqual(credentialAuthorization.env, expectedCredentialAuthorizationEnvironment)) {
    errors.push(
      "Manual PR credential authorization must bind the workflow and checkout identities",
    );
  }
  const authorizationSource = String(credentialAuthorization.run ?? "");
  for (const fragment of [
    '"$WORKFLOW_REPOSITORY" == "NVIDIA/NemoClaw"',
    '"$CHECKOUT_REPOSITORY" == "NVIDIA/NemoClaw"',
    '"$NVIDIA_OWNED" == "true"',
    '"$EVENT_NAME" == "workflow_dispatch"',
    '"$REF" == refs/heads/*',
    '"$CHECKOUT_SHA" =~ ^[a-f0-9]{40}$',
    '"$WORKFLOW_SHA" =~ ^[a-f0-9]{40}$',
    '"$EXPECTED_WORKFLOW_SHA" == "$WORKFLOW_SHA"',
    '"$(git rev-parse --verify HEAD)" == "$CHECKOUT_SHA"',
    "credentials_allowed=false",
    "credentials_allowed=true",
    'printf \'allowed=%s\\n\' "$credentials_allowed" >> "$GITHUB_OUTPUT"',
  ]) {
    if (!authorizationSource.includes(fragment)) {
      errors.push(`Manual PR credential authorization must retain ${fragment}`);
    }
  }

  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      const trustedHermesFixtureCheckout =
        jobName === "hermes-gpu-startup" &&
        step.name === "Checkout trusted Hermes GPU runtime fixture" &&
        step.with?.repository === "NVIDIA/NemoClaw" &&
        step.with?.ref === "${{ github.workflow_sha }}";
      const trustedPortablePodmanCleanupCheckout =
        jobName === "portable-hermes-finalization" &&
        step.name === "Check out trusted workflow cleanup authority" &&
        step.with?.ref === "${{ github.workflow_sha }}" &&
        step.with?.["fetch-depth"] === 1 &&
        step.with?.["persist-credentials"] === false;
      const trustedE2ePlannerCheckout =
        jobName === "generate-matrix" &&
        step.name === "Check out trusted E2E planner" &&
        step.with?.repository === "${{ github.repository }}" &&
        step.with?.ref === "${{ github.workflow_sha }}";
      const trustedReportHelperCheckout =
        jobName === "report-to-pr" &&
        step.name === "Check out the trusted E2E reporting helper" &&
        step.with?.ref === "${{ github.workflow_sha }}";
      const trustedReleaseQualificationCheckout =
        jobName === "release-qualification" &&
        step.name === "Check out the qualification evaluator" &&
        step.with?.ref === "${{ github.workflow_sha }}";
      const trustedRelevantE2eCheckout =
        jobName === "relevant-e2e" &&
        step.name === "Check out the E2E result evaluator" &&
        step.with?.ref === "${{ github.workflow_sha }}";
      const trustedLaunchableLaneCheckout =
        ((jobName === "staging-brev-launchable" &&
          step.name === "Checkout trusted Launchable lane") ||
          (jobName === "staging-brev-launchable-identity" &&
            step.name === "Checkout trusted Launchable identity lane")) &&
        step.with?.ref === "${{ github.workflow_sha }}";
      const trustedPublicationCheckout =
        jobName === "base-image-publication" &&
        step.name === "Check out trusted E2E workflow" &&
        step.with?.ref === "${{ github.workflow_sha }}";
      const trustedOpenShellSdkPackageCheckout =
        jobName === "package-openshell-sdk" &&
        step.name === "Check out trusted OpenShell SDK package verifier" &&
        step.with?.ref === "${{ github.workflow_sha }}";
      const trustedManagedImageRuntimeCheckout =
        jobName === "managed-image-protected-runtime" &&
        step.name === "Checkout trusted protected runtime qualification" &&
        step.with?.repository === "${{ github.repository }}" &&
        step.with?.ref === "${{ inputs.workflow_sha || github.workflow_sha }}";
      const trustedManagedImageMultiarchResolverCheckout =
        jobName === "managed-image-multiarch-startup" &&
        step.name === "Checkout trusted Hermes resolver" &&
        step.with?.repository === "${{ github.repository }}" &&
        step.with?.ref === "${{ inputs.workflow_sha || github.workflow_sha }}";
      const trustedStationControllerCheckout =
        jobName === "dgx-station-express" &&
        step.name === "Check out trusted Station controller" &&
        step.with?.repository === "NVIDIA/NemoClaw" &&
        step.with?.ref === "${{ github.workflow_sha }}";
      const trustedOpenShellDevToolingCheckout =
        ["mcp-bridge-dev", "openshell-dev-artifact"].includes(jobName) &&
        step.name === "Checkout trusted OpenShell dev tooling" &&
        step.with?.repository === "${{ github.repository }}" &&
        step.with?.ref === "${{ inputs.workflow_sha || github.workflow_sha }}" &&
        step.with?.path === ".trusted-openshell-dev-artifact";
      const nativeRuntimeQualificationCheckout =
        (jobName === "portable-podman-toolchain" &&
          step.name === "Check out the pinned Podman 5.7 source" &&
          step.with?.repository === "podman-container-tools/podman" &&
          step.with?.ref === "0370128fc8dcae93533334324ef838db8f8da8cb" &&
          step.with?.path === ".podman-source" &&
          step.with?.["fetch-depth"] === 1 &&
          step.with?.["persist-credentials"] === false) ||
        (jobName === "native-runtime-qualification-podman-toolchain" &&
          step.name === "Check out the pinned Podman source" &&
          step.with?.repository === "podman-container-tools/podman" &&
          step.with?.ref === "cade97a52ebdf9dbf9e81de8009015776837a074" &&
          step.with?.path === ".podman-source" &&
          step.with?.["fetch-depth"] === 1 &&
          step.with?.["persist-credentials"] === false) ||
        (jobName === "native-runtime-qualification-podman-toolchain" &&
          step.name === "Check out the pinned Netavark source" &&
          step.with?.repository === "containers/netavark" &&
          step.with?.ref === "8e91ad1d947ed325327b638f0cb906bea1f7d0ab" &&
          step.with?.path === ".netavark-source" &&
          step.with?.["fetch-depth"] === 1 &&
          step.with?.["persist-credentials"] === false) ||
        (jobName === "native-runtime-qualification-podman-toolchain" &&
          step.name === "Check out the pinned Aardvark DNS source" &&
          step.with?.repository === "containers/aardvark-dns" &&
          step.with?.ref === "cd7417681229219059939bdd9f0b3bd9ac9abb08" &&
          step.with?.path === ".aardvark-source" &&
          step.with?.["fetch-depth"] === 1 &&
          step.with?.["persist-credentials"] === false) ||
        (jobName === "native-runtime-qualification-producer-plan" &&
          step.name === "Check out the trusted qualification producer" &&
          step.with?.ref === "${{ github.workflow_sha }}") ||
        (jobName === "native-runtime-qualification-producer" &&
          step.name === "Check out the trusted qualification harness" &&
          step.with?.ref === "${{ matrix.source.workflowSha }}") ||
        (jobName === "native-runtime-qualification-producer" &&
          step.name === "Check out the candidate commit" &&
          step.with?.repository === "${{ matrix.source.candidateRepository }}" &&
          step.with?.ref === "${{ matrix.source.candidateSha }}") ||
        (jobName === "native-runtime-qualification-producer-aggregate" &&
          step.name === "Check out the qualification aggregator" &&
          step.with?.repository === "${{ github.repository }}" &&
          step.with?.ref === "${{ github.workflow_sha }}");
      const trustedCompilerCheckout =
        jobName === "generate-matrix" &&
        step.name === "Check out trusted compiled artifact action" &&
        step.with?.repository === "${{ github.repository }}" &&
        step.with?.ref === "${{ github.workflow_sha }}" &&
        step.with?.path === ".trusted-ci-actions" &&
        step.with?.["persist-credentials"] === false;
      const trustedCheckout =
        (["llama-cpp-dgx-spark-plan", "llama-cpp-dgx-spark-qualification"].includes(jobName) &&
          step.with?.repository === "NVIDIA/NemoClaw" &&
          step.with?.["persist-credentials"] === false &&
          ((step.name === "Check out inert Spark candidate data" &&
            step.with?.ref === "${{ inputs.checkout_sha }}" &&
            step.with?.path === ".candidate-source" &&
            step.with?.["fetch-depth"] === 0) ||
            ((step.name === "Check out trusted Spark plan compiler" ||
              step.name === "Check out trusted Spark qualification harness") &&
              step.with?.ref === "${{ github.workflow_sha }}"))) ||
        trustedCompilerCheckout ||
        trustedHermesFixtureCheckout ||
        trustedPortablePodmanCleanupCheckout ||
        trustedE2ePlannerCheckout ||
        trustedReportHelperCheckout ||
        trustedReleaseQualificationCheckout ||
        trustedRelevantE2eCheckout ||
        trustedLaunchableLaneCheckout ||
        trustedPublicationCheckout ||
        trustedOpenShellSdkPackageCheckout ||
        trustedManagedImageMultiarchResolverCheckout ||
        trustedManagedImageRuntimeCheckout ||
        trustedStationControllerCheckout ||
        nativeRuntimeQualificationCheckout ||
        trustedOpenShellDevToolingCheckout;
      if (
        step.uses?.startsWith("actions/checkout@") &&
        step.with?.ref !== "${{ inputs.checkout_sha || github.sha }}" &&
        !trustedCheckout
      ) {
        errors.push(`${jobName} checkout must use the selected PR commit`);
      }
      if (
        step.uses?.startsWith("actions/checkout@") &&
        !trustedCheckout &&
        step.with?.repository !== "${{ inputs.checkout_repository || github.repository }}"
      ) {
        errors.push(`${jobName} checkout must use the selected PR source repository`);
      }
    }
  }
}

export function validateBaseImagePublicationGate(workflow: OperationsWorkflow): string[] {
  const expanded = expandPublicFixtureConsumers(workflow);
  workflow = expanded.workflow;
  const errors: string[] = [...expanded.errors];
  const job = workflow.jobs["base-image-publication"] ?? {};
  const expectedJob = {
    needs: "generate-matrix",
    if: "${{ needs.generate-matrix.outputs.managed_image_required != 'false' }}",
    "runs-on": "ubuntu-latest",
    "timeout-minutes": 55,
    outputs: {
      dcode_base_contract: "${{ steps.validate_dcode_base.outputs.contract }}",
      dcode_base_ref: "${{ steps.validate_dcode_base.outputs.base_ref }}",
      managed_image_receipt: "${{ steps.validate_managed_cohort.outputs.receipt }}",
      managed_image_revision: "${{ steps.validate_managed_cohort.outputs.revision }}",
      managed_image_catalog: "${{ steps.select_pr_source.outputs.catalog }}",
      workload_source: "managed-image",
    },
    permissions: {
      actions: "read",
      contents: "read",
      "pull-requests": "read",
    },
    steps: [
      {
        id: "publication_mode",
        name: "Classify base-image publication requirement",
        env: {
          BASE_SHA: "${{ inputs.base_sha }}",
          CHECKOUT_SHA: "${{ inputs.checkout_sha }}",
          EVENT_NAME: "${{ github.event_name }}",
          PR_BASE_REF: "${{ needs.generate-matrix.outputs.pr_base_ref }}",
          REF: "${{ github.ref }}",
          REPOSITORY: "${{ github.repository }}",
          WORKFLOW_SHA: "${{ github.workflow_sha }}",
        },
        shell: "bash",
        run: PUBLICATION_CLASSIFIER_SCRIPT,
      },
      {
        name: "Check out trusted E2E workflow",
        uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
        with: {
          ref: "${{ github.workflow_sha }}",
          "fetch-depth": 0,
          "persist-credentials": false,
        },
      },
      {
        name: "Set up Node for publication verification",
        uses: "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
        with: {},
      },
      {
        name: "Install reviewed npm",
        uses: "./.github/actions/setup-reviewed-npm",
      },
      {
        id: "select_pr_source",
        name: "Resolve exact PR managed-image publication",
        if: "${{ inputs.pr_number != '' }}",
        env: {
          PR_BASE_REF: "${{ needs.generate-matrix.outputs.pr_base_ref }}",
          BASE_SHA: "${{ inputs.base_sha }}",
          CANDIDATE_REPOSITORY: "${{ inputs.checkout_repository }}",
          CANDIDATE_SHA: "${{ inputs.checkout_sha }}",
          GITHUB_TOKEN: "${{ github.token }}",
          MANAGED_IMAGE_SHA: "${{ inputs.managed_image_revision }}",
          PR_NUMBER: "${{ inputs.pr_number }}",
        },
        shell: "bash",
        run: PR_MANAGED_IMAGE_RESOLVER_SCRIPT,
      },
      {
        id: "publication",
        name: "Select base and optional managed-image publication",
        if: BASE_PUBLICATION_CONDITION,
        env: {
          EXPECTED_SHA: "${{ steps.publication_mode.outputs.expected_sha }}",
          GITHUB_TOKEN: "${{ github.token }}",
          PUBLICATION_HISTORY_ALLOW_NON_HEAD:
            "${{ steps.publication_mode.outputs.allow_non_head }}",
          PUBLICATION_REF: "${{ steps.publication_mode.outputs.publication_ref }}",
          REQUIRE_MANAGED_IMAGE_PUBLICATION:
            "${{ steps.select_pr_source.outputs.selection == 'candidate-catalog' && '0' || '1' }}",
          SELECT_NEAREST_SUCCESSFUL_PUBLICATION:
            "${{ steps.publication_mode.outputs.select_nearest_successful }}",
        },
        shell: "bash",
        run: [
          "set -euo pipefail",
          'export GITHUB_REF="$PUBLICATION_REF"',
          'export GITHUB_SHA="$EXPECTED_SHA"',
          "wait_seconds=3000",
          'if [[ "$PUBLICATION_HISTORY_ALLOW_NON_HEAD" == "1" ]]; then',
          "  wait_seconds=300",
          "fi",
          'node --no-warnings tools/e2e/base-image-publication.mts --wait-seconds "$wait_seconds" --poll-seconds 30',
          "",
        ].join("\n"),
      },
      {
        name: "Download immutable Deep Agents Code base contract",
        if: BASE_PUBLICATION_CONDITION,
        env: {
          GITHUB_TOKEN: "${{ github.token }}",
          PUBLICATION_HEAD_SHA: "${{ steps.publication.outputs.head_sha }}",
          PUBLICATION_RUN_ATTEMPT: "${{ steps.publication.outputs.run_attempt }}",
          PUBLICATION_RUN_ID: "${{ steps.publication.outputs.run_id }}",
        },
        run: 'node --no-warnings tools/e2e/exact-artifact-download.mts "${RUNNER_TEMP}/dcode-base-contract"',
      },
      {
        id: "validate_dcode_base",
        name: "Validate immutable Deep Agents Code base",
        if: BASE_PUBLICATION_CONDITION,
        env: {
          PUBLICATION_HEAD_SHA: "${{ steps.publication.outputs.head_sha }}",
          PUBLICATION_RUN_ATTEMPT: "${{ steps.publication.outputs.run_attempt }}",
          PUBLICATION_RUN_ID: "${{ steps.publication.outputs.run_id }}",
        },
        run: 'node --no-warnings tools/e2e/dcode-base-image-contract.mts "${RUNNER_TEMP}/dcode-base-contract/contract.json"',
      },
      {
        id: "download_managed_cohort",
        name: "Download immutable managed-image cohort contract",
        if: MANAGED_SOURCE_CONDITION,
        env: {
          GITHUB_TOKEN: "${{ github.token }}",
          PUBLICATION_ARTIFACT_KIND: "managed-image-cohort",
          PUBLICATION_HEAD_SHA: "${{ steps.publication.outputs.head_sha }}",
          PUBLICATION_RUN_ATTEMPT: "${{ steps.publication.outputs.run_attempt }}",
          PUBLICATION_RUN_ID: "${{ steps.publication.outputs.run_id }}",
        },
        run: 'node --no-warnings tools/e2e/exact-artifact-download.mts "${RUNNER_TEMP}/managed-image-cohort"',
      },
      {
        id: "validate_managed_cohort",
        name: "Validate immutable managed-image cohort contract",
        if: MANAGED_SOURCE_CONDITION,
        env: {
          PUBLICATION_HEAD_SHA: "${{ steps.publication.outputs.head_sha }}",
          PUBLICATION_RUN_ATTEMPT: "${{ steps.publication.outputs.run_attempt }}",
          PUBLICATION_RUN_ID: "${{ steps.publication.outputs.run_id }}",
        },
        run: 'node --no-warnings tools/e2e/managed-image-cohort-contract.mts "${RUNNER_TEMP}/managed-image-cohort/cohort.json"',
      },
    ],
  };

  const securityBoundary = {
    ...job,
    steps: job.steps?.map((step) => {
      if (step.name !== "Set up Node for publication verification") return step;
      const { "node-version": _nodeVersion, ...inputs } = step.with ?? {};
      return { ...step, with: inputs };
    }),
  };
  if (!isDeepStrictEqual(securityBoundary, expectedJob)) {
    errors.push(
      "base-image-publication job must preserve its exact trusted-mode classifier, minimal permissions, pinned checkout, and verifier boundary",
    );
  }
  const matrix = workflow.jobs["generate-matrix"] ?? {};
  if (!isDeepStrictEqual(needs(matrix), ["package-openshell-sdk"])) {
    errors.push("generate-matrix must wait only for reviewed SDK packaging");
  }
  const matrixOutputs = matrix.outputs ?? {};
  if (
    matrixOutputs.managed_image_required !== "${{ steps.matrix.outputs.managed_image_required }}"
  ) {
    errors.push("managed-image admission must use the trusted planner output");
  }
  if (matrixOutputs.pr_base_ref !== "${{ steps.candidate_authorization.outputs.base_ref }}") {
    errors.push("generate-matrix must expose the authenticated PR base branch output");
  }
  if ("dcode_base_contract" in matrixOutputs || "dcode_base_ref" in matrixOutputs) {
    errors.push("generate-matrix must not relay Deep Agents Code base outputs");
  }
  const live = workflow.jobs.live ?? {};
  if (
    !sameMembers(needs(live), [
      "base-image-publication",
      "generate-matrix",
      "package-openshell-sdk",
    ])
  ) {
    errors.push(
      "live E2E must wait for matrix generation, base-image publication, and the reviewed SDK",
    );
  }
  const sdkSteps = live.steps ?? [];
  if (!hasPinnedV1ToolchainBeforeDockerAuthentication(live)) {
    errors.push("live E2E must set up the pinned v1 toolchain before Docker authentication");
  }
  const hermesE2e = workflow.jobs["hermes-e2e"] ?? {};
  if (!hasPinnedV1ToolchainBeforeDockerAuthentication(hermesE2e)) {
    errors.push("Hermes E2E must set up the pinned v1 toolchain before Docker authentication");
  }
  const sdkDownload = findStep(live, "Download reviewed OpenShell SDK archive");
  const sdkInstall = findStep(live, REVIEWED_OPEN_SHELL_SDK_INSTALL_STEP);
  const prepareIndex = sdkSteps.indexOf(findStep(live, "Prepare E2E workspace"));
  const downloadIndex = sdkSteps.indexOf(sdkDownload);
  const installIndex = sdkSteps.indexOf(sdkInstall);
  const runIndex = sdkSteps.indexOf(findStep(live, "Run live E2E tests"));
  if (
    !isDeepStrictEqual(sdkDownload, {
      name: "Download reviewed OpenShell SDK archive",
      uses: DOWNLOAD_ARTIFACT_ACTION,
      with: {
        name: "${{ needs.package-openshell-sdk.outputs.artifact_name }}",
        path: "${{ runner.temp }}/openshell-sdk",
      },
    }) ||
    !isReviewedOpenShellSdkInstallStep(sdkInstall) ||
    !(
      downloadIndex >= 0 &&
      downloadIndex < prepareIndex &&
      prepareIndex < installIndex &&
      installIndex < runIndex
    )
  ) {
    errors.push(
      "live E2E must download the reviewed SDK before workspace preparation and install it before tests",
    );
  }
  const cloudOnboard = workflow.jobs["cloud-onboard"] ?? {};
  if (
    !sameMembers(needs(cloudOnboard), [
      "base-image-publication",
      "generate-matrix",
      "package-openshell-sdk",
    ])
  ) {
    errors.push("cloud-onboard must wait for matrix generation and base-image publication");
  }
  if (
    cloudOnboard.env?.E2E_MANAGED_IMAGE_REVISION !==
    "${{ needs.base-image-publication.outputs.managed_image_revision }}"
  ) {
    errors.push("cloud-onboard must use the selected managed-image revision");
  }
  if (
    cloudOnboard.env?.NEMOCLAW_E2E_MANAGED_IMAGE_CATALOG_JSON !==
    "${{ needs.base-image-publication.outputs.managed_image_catalog }}"
  ) {
    errors.push("cloud-onboard must use the exact PR managed-image catalog");
  }
  if (
    (cloudOnboard.steps ?? []).some(
      (step) => step.name === "Materialize cloud-onboard managed-image catalog",
    )
  ) {
    errors.push("cloud-onboard must not duplicate the exact inline managed-image catalog");
  }
  if (
    live.env?.E2E_MANAGED_IMAGE_REVISION !==
    "${{ needs.base-image-publication.outputs.managed_image_revision }}"
  ) {
    errors.push("live stock onboarding must use the selected managed-image revision");
  }
  if (
    live.env?.NEMOCLAW_E2E_MANAGED_IMAGE_CATALOG_JSON !==
    "${{ needs.base-image-publication.outputs.managed_image_catalog }}"
  ) {
    errors.push("live stock onboarding must use the exact PR managed-image catalog");
  }
  for (const jobName of [
    "mcp-bridge",
    "openshell-credential-generation-window",
    "mcp-bridge-dev",
    "hermes-e2e",
    "hermes-gpu-startup",
    "cloud-onboard",
    "messaging-providers",
  ]) {
    const consumer = workflow.jobs[jobName] ?? {};
    if (
      consumer.env?.NEMOCLAW_E2E_MANAGED_IMAGE_CATALOG_JSON !==
      "${{ needs.base-image-publication.outputs.managed_image_catalog }}"
    ) {
      errors.push(`${jobName} must use the exact PR managed-image catalog`);
    }
  }
  for (const jobName of [
    "catalogue-standard",
    "catalogue-nvidia-api",
    "catalogue-nvidia-inference",
    "catalogue-hosted-inference",
    "catalogue-github-read",
  ]) {
    const catalogue = workflow.jobs[jobName] ?? {};
    if (
      !sameMembers(needs(catalogue), [
        "base-image-publication",
        "generate-matrix",
        "package-openshell-sdk",
        ...(jobName === "catalogue-standard"
          ? ["public-fixture-plan", "prepare-public-fixtures"]
          : []),
      ])
    ) {
      errors.push(`${jobName} must wait for matrix generation and base-image publication`);
    }
    if (
      catalogue.with?.managed_image_revision !==
        "${{ needs.base-image-publication.outputs.managed_image_revision }}" ||
      catalogue.with?.managed_image_catalog !==
        "${{ needs.base-image-publication.outputs.managed_image_catalog }}"
    ) {
      errors.push(`${jobName} must use the selected managed-image revision`);
    }
    if (
      catalogue.with?.managed_image_catalog !==
      "${{ needs.base-image-publication.outputs.managed_image_catalog }}"
    ) {
      errors.push(`${jobName} must use the exact PR managed-image catalog`);
    }
  }
  if (
    live.env?.NEMOCLAW_LANGCHAIN_DEEPAGENTS_CODE_SANDBOX_BASE_IMAGE_REF !==
    "${{ needs.generate-matrix.outputs.workload_source == 'managed-image' && needs.base-image-publication.outputs.dcode_base_ref || '' }}"
  ) {
    errors.push("live DCode must use one selected immutable image authority");
  }
  const evidence = findStep(live, "Record immutable Deep Agents Code base evidence");
  const requireConfigExportEvidence = findStep(live, "Require automatic config export evidence");
  const upload = findStep(live, "Upload E2E artifacts");
  const uploadPaths = String(upload.with?.path ?? "")
    .split("\n")
    .map((path) => path.trim())
    .filter(Boolean);
  const liveSteps = live.steps ?? [];
  if (
    evidence.if !==
      "${{ matrix.id == 'ubuntu-repo-cloud-langchain-deepagents-code' && needs.generate-matrix.outputs.workload_source == 'managed-image' && needs.base-image-publication.outputs.managed_image_catalog == '' }}" ||
    evidence.env?.BASE_CONTRACT !==
      "${{ needs.base-image-publication.outputs.dcode_base_contract }}" ||
    !String(evidence.run ?? "").includes("dcode-base-image.json") ||
    liveSteps.indexOf(evidence) >= liveSteps.indexOf(findStep(live, "Run live E2E tests")) ||
    !String(upload.with?.path ?? "").includes("dcode-base-image.json")
  ) {
    errors.push(
      "live DCode must record its immutable base contract only without a candidate catalog",
    );
  }
  if (!uploadPaths.includes(COLD_ONBOARD_PERFORMANCE_EVIDENCE_PATH)) {
    errors.push("live E2E must upload cold-onboard performance evidence");
  }
  if (!uploadPaths.includes(CONFIG_EXPORT_EVIDENCE_PATH)) {
    errors.push("live E2E must upload automatic config export evidence");
  }
  if (!uploadPaths.includes(CONFIG_EXPORT_YAML_PATH)) {
    errors.push("live E2E must upload the validated config export YAML");
  }
  if (
    requireConfigExportEvidence.if !== "${{ success() }}" ||
    requireConfigExportEvidence.shell !== "bash" ||
    String(requireConfigExportEvidence.run ?? "") !== CONFIG_EXPORT_REQUIREMENT_SCRIPT ||
    (requireConfigExportEvidence["continue-on-error"] !== undefined &&
      requireConfigExportEvidence["continue-on-error"] !== false) ||
    liveSteps.indexOf(requireConfigExportEvidence) <=
      liveSteps.indexOf(findStep(live, "Run live E2E tests")) ||
    liveSteps.indexOf(requireConfigExportEvidence) >= liveSteps.indexOf(upload)
  ) {
    errors.push("live E2E must require automatic config export evidence before upload");
  }
  if (!sameMembers(needs(workflow.jobs["staging-brev-launchable"] ?? {}), ["generate-matrix"])) {
    errors.push("staging-brev-launchable must wait only for generate-matrix");
  }
  if (
    !sameMembers(needs(workflow.jobs["staging-brev-launchable-identity"] ?? {}), [
      "generate-matrix",
    ])
  ) {
    errors.push("staging-brev-launchable-identity must wait only for generate-matrix");
  }
  return errors;
}

const STOCK_ONBOARDING_JOBS = [
  "live",
  "mcp-bridge",
  "openshell-credential-generation-window",
  "mcp-bridge-dev",
  "hermes-e2e",
  "hermes-gpu-startup",
  "cloud-onboard",
  "messaging-providers",
] as const;

const STOCK_ONBOARDING_CATALOGUE_JOBS = [
  "catalogue-standard",
  "catalogue-nvidia-api",
  "catalogue-nvidia-inference",
  "catalogue-hosted-inference",
  "catalogue-github-read",
] as const;

const MANAGED_IMAGE_REVISION_EXPRESSION =
  "${{ needs.base-image-publication.outputs.managed_image_revision }}";
const MANAGED_IMAGE_RECEIPT_EXPRESSION =
  "${{ needs.base-image-publication.outputs.managed_image_receipt }}";

/** Require publication success and one exact cohort revision for every stock onboarding job. */
export function validateStockOnboardingPublicationBoundary(workflow: OperationsWorkflow): string[] {
  const errors: string[] = [];
  for (const jobName of STOCK_ONBOARDING_JOBS) {
    const job = workflow.jobs[jobName] ?? {};
    if (!needs(job).includes("base-image-publication")) {
      errors.push(`${jobName} must depend on base-image-publication before stock onboarding`);
    }
    if (job.env?.E2E_MANAGED_IMAGE_REVISION !== MANAGED_IMAGE_REVISION_EXPRESSION) {
      errors.push(`${jobName} must receive the selected managed-image cohort revision`);
    }
    if (job.env?.E2E_MANAGED_IMAGE_COHORT_RECEIPT !== MANAGED_IMAGE_RECEIPT_EXPRESSION) {
      errors.push(`${jobName} must receive the complete selected managed-image cohort receipt`);
    }
  }
  for (const jobName of STOCK_ONBOARDING_CATALOGUE_JOBS) {
    const job = workflow.jobs[jobName] ?? {};
    if (!needs(job).includes("base-image-publication")) {
      errors.push(`${jobName} must depend on base-image-publication before stock onboarding`);
    }
    if (job.with?.managed_image_revision !== MANAGED_IMAGE_REVISION_EXPRESSION) {
      errors.push(`${jobName} must pass the selected managed-image cohort revision`);
    }
    if (job.with?.managed_image_receipt !== MANAGED_IMAGE_RECEIPT_EXPRESSION) {
      errors.push(`${jobName} must pass the complete selected managed-image cohort receipt`);
    }
  }
  return errors;
}

function validatePrGateEvidenceProducers(errors: string[], workflow: OperationsWorkflow): void {
  const requiredJobs = new Set(RISK_RULES.flatMap((rule) => rule.requiredJobs));
  for (const jobId of requiredJobs) {
    const job = workflow.jobs[jobId];
    if (!job) {
      try {
        const catalogueId = E2E_TARGET_CATALOGUE.find((target) => target.targetId === jobId)?.id;
        catalogueTarget(catalogueId ?? jobId);
      } catch {
        errors.push(`Risk-plan job is missing from E2E workflow or catalogue: ${jobId}`);
      }
      continue;
    }
    if (job.env?.E2E_JOB !== "1" || job.env?.E2E_TARGET_ID !== jobId) {
      errors.push(`${jobId} must expose matching E2E job identity`);
    }
    if (typeof job.env?.E2E_ARTIFACT_DIR !== "string" || !job.env.E2E_ARTIFACT_DIR) {
      errors.push(`${jobId} must expose an evidence artifact directory`);
    }
    const vitestSteps = (job.steps ?? []).filter((step) => {
      const run = String(step.run ?? "");
      return run.includes("npx vitest") || run.includes(LIVE_VITEST_HELPER);
    });
    if (
      vitestSteps.length === 0 ||
      vitestSteps.some((step) => {
        const run = String(step.run);
        return !run.includes(LIVE_VITEST_HELPER) && !run.includes(PR_GATE_REPORTER);
      })
    ) {
      errors.push(`${jobId} must attach the risk-signal reporter to every Vitest invocation`);
    }
    const uploads = (job.steps ?? []).filter((step) => step.uses?.startsWith(E2E_ARTIFACT_ACTION));
    if (uploads.length !== 1 || uploads[0]?.if !== "always()") {
      errors.push(`${jobId} must always upload one evidence artifact`);
    }
  }
}

function validateAggregation(errors: string[], workflow: OperationsWorkflow): void {
  const executionJobs = Object.keys(workflow.jobs).filter(
    (name) => !META_JOBS.has(name) || name === "llama-cpp-dgx-spark-plan",
  );
  const reportNeeds = needs(workflow.jobs["report-to-pr"] ?? {});
  for (const name of executionJobs) {
    if (!reportNeeds.includes(name)) errors.push(`report-to-pr must wait for ${name}`);
  }
  for (const name of reportNeeds) {
    if (!executionJobs.includes(name)) errors.push(`report-to-pr waits for unknown job ${name}`);
  }
  const scorecardNeeds = needs(workflow.jobs.scorecard ?? {});
  if (!sameMembers(scorecardNeeds, reportNeeds)) {
    errors.push("scorecard needs must exactly match report-to-pr needs");
  }
  const releaseQualificationNeeds = needs(workflow.jobs["release-qualification"] ?? {});
  if (!sameMembers(releaseQualificationNeeds, reportNeeds)) {
    errors.push("release-qualification needs must exactly match report-to-pr needs");
  }
  const relevantE2eNeeds = needs(workflow.jobs["relevant-e2e"] ?? {});
  if (!sameMembers(relevantE2eNeeds, reportNeeds)) {
    errors.push("relevant-e2e needs must exactly match report-to-pr needs");
  }
}

/** Appends violations that could let the aggregate check omit a selected E2E result. */
function validateRelevantE2e(errors: string[], workflow: OperationsWorkflow): void {
  const job = workflow.jobs["relevant-e2e"] ?? {};
  const expectedCondition =
    "${{ always() && github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0') && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && inputs.checkout_sha != '')) }}";
  if (job.name !== "Relevant E2E" || job.if !== expectedCondition) {
    errors.push(
      "relevant-e2e must be the stable aggregate check for main pushes and trusted PR runs",
    );
  }
  if (!isDeepStrictEqual(permissionMap(job.permissions), { contents: "read" })) {
    errors.push("relevant-e2e permissions must be contents: read");
  }
  const checkout = findStep(job, "Check out the E2E result evaluator");
  const requireResults = findStep(job, "Require every selected E2E result");
  const steps = job.steps ?? [];
  requirePinnedAction(errors, checkout, "relevant-e2e checkout");
  if (
    steps.length !== 4 ||
    steps[0] !== checkout ||
    steps[1] !== requireResults ||
    checkout.with?.ref !== "${{ github.workflow_sha }}" ||
    checkout.with?.["persist-credentials"] !== false ||
    checkout.with?.["sparse-checkout"] !== "tools/e2e/release-qualification.mts" ||
    checkout.with?.["sparse-checkout-cone-mode"] !== false
  ) {
    errors.push("relevant-e2e must check out only the trusted evaluator");
  }
  if (
    requireResults.env?.NEEDS_JSON !== "${{ toJSON(needs) }}" ||
    requireResults.env?.RELEASE_REQUIRED_JOBS !==
      "${{ needs.generate-matrix.outputs.selected_workflow_jobs }}" ||
    requireResults.env?.MANAGED_IMAGE_REQUIRED !==
      "${{ needs.generate-matrix.outputs.managed_image_required }}" ||
    requireResults.env?.E2E_RESULT_PATH !==
      "${{ inputs.checkout_sha != '' && format('{0}/review-queue-e2e-result.json', runner.temp) || '' }}" ||
    requireResults.run !== "node --no-warnings tools/e2e/release-qualification.mts"
  ) {
    errors.push("relevant-e2e must evaluate planner-selected jobs from needs");
  }
}

function validateReleaseQualification(errors: string[], workflow: OperationsWorkflow): void {
  const job = workflow.jobs["release-qualification"] ?? {};
  const expectedCondition =
    "${{ always() && github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0') && github.event_name == 'workflow_dispatch' && inputs.checkout_sha == '' && inputs.jobs == '' && inputs.targets == '' && inputs.include_staging_brev_launchable }}";
  if (job.if !== expectedCondition) {
    errors.push("release-qualification must run only for a full manual run against main");
  }
  if (job["timeout-minutes"] !== 5) {
    errors.push("release-qualification must keep the 5-minute timeout");
  }
  if (!isDeepStrictEqual(permissionMap(job.permissions), { contents: "read" })) {
    errors.push("release-qualification permissions must be contents: read");
  }
  if (job.env && Object.keys(job.env).length > 0) {
    errors.push("release-qualification must not expose credentials at job scope");
  }

  const steps = job.steps ?? [];
  const checkout = findStep(job, "Check out the qualification evaluator");
  const requireResults = findStep(job, "Require every release E2E result");
  requirePinnedAction(errors, checkout, "release-qualification checkout");
  if (
    steps.length !== 2 ||
    steps[0] !== checkout ||
    steps[1] !== requireResults ||
    checkout.with?.ref !== "${{ github.workflow_sha }}" ||
    checkout.with?.["persist-credentials"] !== false ||
    checkout.with?.["sparse-checkout"] !== "tools/e2e/release-qualification.mts" ||
    checkout.with?.["sparse-checkout-cone-mode"] !== false
  ) {
    errors.push("release-qualification must check out only the trusted evaluator");
  }
  if (
    requireResults.env?.NEEDS_JSON !== "${{ toJSON(needs) }}" ||
    requireResults.env?.RELEASE_REQUIRED_JOBS !==
      "${{ needs.generate-matrix.outputs.release_required_jobs }}" ||
    requireResults.env?.MANAGED_IMAGE_REQUIRED !== undefined ||
    requireResults.run !== "node --no-warnings tools/e2e/release-qualification.mts"
  ) {
    errors.push("release-qualification must evaluate planner-selected jobs from needs");
  }
}

function validateIssueRoutingRetirement(errors: string[], workflow: OperationsWorkflow): void {
  if ("notify-on-failure" in workflow.jobs) {
    errors.push("notify-on-failure must remain retired");
  }

  if (
    workflow.permissions === "write-all" ||
    permissionMap(workflow.permissions).issues === "write"
  ) {
    errors.push("E2E workflow must not grant top-level issues: write");
  }
  if (
    workflow.permissions === "write-all" ||
    permissionMap(workflow.permissions)["pull-requests"] === "write"
  ) {
    errors.push("E2E workflow must not grant top-level pull-requests: write");
  }

  for (const [name, job] of Object.entries(workflow.jobs)) {
    const permissions = permissionMap(job.permissions);
    const jobSource = executableSource(job);
    if (job.permissions === "write-all" || permissions.issues === "write") {
      errors.push(`${name} must not hold issues: write`);
    }
    if (name === "report-to-pr") {
      if (
        job.permissions === "write-all" ||
        permissions.actions !== "read" ||
        permissions.contents !== "read" ||
        permissions["pull-requests"] !== "write" ||
        Object.keys(permissions).length !== 3
      ) {
        errors.push(
          "report-to-pr must hold only actions: read, contents: read, and pull-requests: write",
        );
      }
      if (
        job.if !==
        "${{ always() && github.event_name == 'workflow_dispatch' && (inputs.checkout_sha == '' || (github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0') && needs.generate-matrix.result == 'success' && (contains(fromJSON(needs.generate-matrix.outputs.selected_workflow_jobs || '[]'), 'catalogue-hosted-inference') || contains(fromJSON(needs.generate-matrix.outputs.selected_workflow_jobs || '[]'), 'llama-cpp-dgx-spark-qualification')))) }}"
      ) {
        errors.push("report-to-pr must run only for manual workflow dispatches");
      }
      const report = findStep(job, "Post E2E target results to PR");
      const steps = job.steps ?? [];
      const reportCheckout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
      if (
        steps.length !== 2 ||
        !reportCheckout ||
        steps.indexOf(reportCheckout) !== 0 ||
        reportCheckout.with?.ref !== "${{ github.workflow_sha }}" ||
        reportCheckout.with?.["persist-credentials"] !== false
      ) {
        errors.push(
          "report-to-pr must first check out the trusted workflow revision, then post its PR comment",
        );
      }
      requireNode24GithubScript(errors, report, "report-to-pr");
      const candidateReportEnv = {
        JOB_NATIVE_HERMES_GPU_DIAGNOSTIC:
          "${{ inputs.native_hermes_gpu_diagnostic && 'true' || 'false' }}",
        JOB_CHECKOUT_SHA: "${{ inputs.checkout_sha }}",
        JOB_CHECKOUT_REPOSITORY: "${{ inputs.checkout_repository }}",
        JOB_BASE_SHA: "${{ inputs.base_sha }}",
        JOB_WORKFLOW_SHA: "${{ inputs.workflow_sha }}",
        WORKFLOW_SHA: "${{ github.workflow_sha }}",
        MATRIX_RESULT: "${{ needs.generate-matrix.result }}",
        SELECTED_WORKFLOW_JOBS: "${{ needs.generate-matrix.outputs.selected_workflow_jobs }}",
      };
      for (const [key, value] of Object.entries(candidateReportEnv)) {
        if (report.env?.[key] !== value) {
          errors.push(`report-to-pr must bind ${key} to the trusted dispatch context`);
        }
      }
      const reportScript = String(report.with?.script ?? "");
      if (!passesNeedsAsEnvironmentData(report)) {
        errors.push(
          "report-to-pr must pass needs as environment data without script interpolation",
        );
      }
      const commentCalls = jobSource.match(/github\.rest\.issues\.createComment\s*\(/gu);
      const issueNamespaceReferences = reportScript.match(/github\.rest\.issues\b/gu);
      const prScopedComment =
        /await\s+github\.rest\.issues\.createComment\(\{\s*owner:\s*context\.repo\.owner,\s*repo:\s*context\.repo\.repo,\s*issue_number:\s*prNumber,\s*body:\s*report\.body,?\s*\}\);/u;
      if (commentCalls?.length !== 1 || !prScopedComment.test(reportScript)) {
        errors.push(
          "report-to-pr must limit issue mutation to one validated PR-scoped createComment call",
        );
      }
      if (!/\bconst\s+prNumber\s*=\s*await\s+resolveReportPr\(/u.test(reportScript)) {
        errors.push("report-to-pr must derive prNumber from the trusted resolveReportPr call");
      }
      if (!/\bconst\s+report\s*=\s*renderE2eReport\(/u.test(reportScript)) {
        errors.push("report-to-pr must derive report from the trusted renderE2eReport call");
      }
      if (
        issueNamespaceReferences?.length !== 1 ||
        ISSUE_MUTATION_BEYOND_COMMENT.test(jobSource) ||
        GENERIC_GITHUB_WRITE_SURFACE.test(jobSource)
      ) {
        errors.push("report-to-pr must not use issue mutations or generic GitHub write surfaces");
      }
      continue;
    }

    if (job.permissions === "write-all" || permissions["pull-requests"] === "write") {
      errors.push(`${name} must not hold pull-requests: write`);
    }

    // Deny these generic API clients by default. The scorecard's single fixed
    // Slack webhook and fixed read-only calls below are allowlisted outside report-to-pr;
    // validateScorecard binds webhookUrl to a step-scoped Slack secret. This
    // textual scan is defense in depth; token permissions are the hard boundary.
    const sourceWithoutSlackPublisher =
      name === "scorecard"
        ? jobSource.replace(/\bfetch\s*\(\s*webhookUrl\s*,/u, "validatedSlackFetch(")
        : jobSource;
    const trustedQualificationReadJob = NATIVE_RUNTIME_QUALIFICATION_READ_JOBS.has(name);
    if (
      trustedQualificationReadJob &&
      (!isDeepStrictEqual(
        permissions,
        name === "llama-cpp-dgx-spark-plan"
          ? { contents: "read", "pull-requests": "read" }
          : { actions: "read", contents: "read", "pull-requests": "read" },
      ) ||
        GH_API_WRITE_METHOD.test(jobSource))
    ) {
      errors.push(`${name} must limit GitHub API access to the reviewed read-only contract`);
    }
    const plan = job.steps?.find((step) => step.id === "plan");
    const reviewedFixtureRead =
      name === "public-fixture-plan" &&
      isDeepStrictEqual(permissions, { contents: "read" }) &&
      plan?.env?.SOURCE_REVISION === "${{ inputs.checkout_sha }}" &&
      plan?.env?.SOURCE_TOKEN === "${{ github.token }}";
    const sourceWithoutFixtureRead = reviewedFixtureRead
      ? sourceWithoutSlackPublisher.replace(
          PUBLIC_FIXTURE_CAPABILITY_GET,
          "validatedFixtureCapabilityRead()",
        )
      : sourceWithoutSlackPublisher;
    const sourceWithoutReviewedReads = trustedQualificationReadJob
      ? sourceWithoutFixtureRead.replace(/\bgh\s+api\b/gu, "validatedGhRead")
      : sourceWithoutFixtureRead;

    if (
      ISSUE_API_REFERENCE.test(jobSource) ||
      GENERIC_ISSUE_REST_MUTATION.test(jobSource) ||
      GENERIC_ISSUE_GRAPHQL_MUTATION.test(jobSource)
    ) {
      errors.push(`${name} must not mutate GitHub issues`);
    }
    if (GENERIC_GITHUB_WRITE_SURFACE.test(sourceWithoutReviewedReads)) {
      errors.push(`${name} must not use unvalidated generic write surfaces`);
    }
  }
}

function validateScorecard(errors: string[], workflow: OperationsWorkflow): void {
  const dispatchInput = workflow.on?.workflow_dispatch?.inputs?.post_to_slack;
  if (dispatchInput?.type !== "boolean" || dispatchInput.default !== false) {
    errors.push("workflow_dispatch post_to_slack must be an opt-in boolean");
  }

  const job = workflow.jobs.scorecard ?? {};
  const permissions = permissionMap(job.permissions);
  if (
    job.if !==
    "${{ always() && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && inputs.checkout_sha == '')) }}"
  ) {
    errors.push("scorecard must run after pushes and manual E2E runs dispatched against main");
  }
  if (
    permissions.actions !== "read" ||
    permissions.contents !== "read" ||
    Object.keys(permissions).length !== 2
  ) {
    errors.push("scorecard permissions must be actions: read and contents: read");
  }
  if (job.env && Object.keys(job.env).length > 0) {
    errors.push("scorecard must not expose credentials at job scope");
  }

  const checkout = findStep(job, "Checkout scorecard builders");
  requirePinnedAction(errors, checkout, "scorecard checkout");
  if (checkout.with?.["persist-credentials"] !== false) {
    errors.push("scorecard checkout must disable persisted credentials");
  }
  const sparseCheckout = String(checkout.with?.["sparse-checkout"] ?? "")
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (
    sparseCheckout.length !== 4 ||
    !sparseCheckout.includes("ci/onboard-performance-budget.json") ||
    !sparseCheckout.includes("scripts/audit-test-runtime.mts") ||
    !sparseCheckout.includes("scripts/lib/read-artifact-zip.mts") ||
    !sparseCheckout.includes("scripts/scorecard")
  ) {
    errors.push(
      "scorecard checkout must be limited to runtime and scorecard builders and budget config",
    );
  }

  const download = findStep(job, "Download E2E progress artifacts");
  requirePinnedAction(errors, download, "scorecard artifact download");
  if (
    download.uses !== DOWNLOAD_ARTIFACT_ACTION ||
    download["continue-on-error"] !== true ||
    download.with?.pattern !== "e2e-*" ||
    download.with?.path !== "${{ runner.temp }}/e2e-runtime-audit"
  ) {
    errors.push(
      "scorecard must download this run's E2E artifacts into the runtime audit directory",
    );
  }

  const generate = findStep(job, "Generate E2E scorecard");
  requireNode24GithubScript(errors, generate, "scorecard generator");
  const generateScript = String(generate.with?.script ?? "");
  if (!passesNeedsAsEnvironmentData(generate)) {
    errors.push(
      "scorecard generator must pass needs as environment data without script interpolation",
    );
  }
  for (const fragment of [
    "scripts/scorecard/coordinate-scorecard.mts",
    "buildScorecard",
    "scripts/scorecard/analyze-trace-timing.mts",
    "traceTiming.buildTraceTimingResult",
    "buildTraceTimingResult({ github, context, core })",
    "trace.budgetWarningMessage",
    "core.warning(trace.budgetWarningMessage)",
    "scripts/scorecard/summarize-jobs.mts",
    "scorecardJobs.loadWorkflowRunJobs",
    "scripts/audit-test-runtime.mts",
    "runtimeAudit.auditTestRuntime",
    "runtimeAudit.collectRuntimeHistorySamples",
    "runtimeAudit.formatRuntimeAuditSummary",
    "scripts/scorecard/analyze-runtime-history.mts",
    "runtimeHistory.buildRuntimeHistory",
    "scripts/scorecard/analyze-first-turn-latency.mts",
    "firstTurnLatency.readCurrentFirstTurnLatencySample",
    "currentFirstTurnLatency",
    "scripts/scorecard/analyze-sandbox-phase-tail.mts",
    "sandboxPhaseTail.readCurrentSandboxPhaseTailSample",
    "currentSandboxPhaseTail",
    "runtimeHistory.loadPriorPushHistory",
    "core.summary",
    "scorecardData",
    "slackData",
  ]) {
    if (!generateScript.includes(fragment))
      errors.push(`scorecard generator must retain ${fragment}`);
  }
  if (
    generate.env?.EXPLICIT_ONLY_JOBS !== "${{ needs.generate-matrix.outputs.explicit_only_jobs }}"
  ) {
    errors.push(
      "scorecard generator must derive jobs omitted from the manual run from workflow inventory",
    );
  }
  if (generate.env?.RUNTIME_ARTIFACTS !== "${{ runner.temp }}/e2e-runtime-audit") {
    errors.push("scorecard generator must read the downloaded runtime audit directory");
  }
  if (generate.env?.RUNTIME_SUMMARY_FILE !== "${{ runner.temp }}/e2e-runtime-summary.json") {
    errors.push("scorecard generator must write the bounded runtime summary under runner temp");
  }

  const slack = findStep(job, "Post scorecard to Slack");
  requirePinnedAction(errors, slack, "scorecard Slack publisher");
  if (
    slack.if !==
    "${{ steps.scorecard.outputs.slackData != '' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0') }}"
  ) {
    errors.push("scorecard Slack publisher must expose webhook secrets only on main");
  }
  const expectedSlackEnv = [
    "SLACK_WEBHOOK_URL_DAILY",
    "SLACK_WEBHOOK_URL_FULLRUN",
    "SLACK_WEBHOOK_URL_PREVIEW",
  ];
  for (const name of expectedSlackEnv) {
    if (!String(slack.env?.[name] ?? "").includes(`secrets.${name}`)) {
      errors.push(`scorecard Slack publisher must scope ${name} to its step`);
    }
  }
  if (slack.env?.POST_TO_SLACK !== "${{ inputs.post_to_slack }}") {
    errors.push("scorecard Slack publisher must honor the post_to_slack opt-in");
  }
  if (slack.env?.SLACK_DATA !== "${{ steps.scorecard.outputs.slackData }}") {
    errors.push("scorecard Slack publisher must consume the precomputed Slack payload");
  }
  const slackScript = String(slack.with?.script ?? "");
  for (const fragment of [
    "process.env.SLACK_DATA",
    "Invalid precomputed Slack payload",
    "Selective dispatch without post_to_slack",
    "SLACK_WEBHOOK_URL_PREVIEW",
    "const webhookUrl = process.env[envByChannel[channel]];",
    "await fetch(webhookUrl, {",
  ]) {
    if (!slackScript.includes(fragment))
      errors.push(`scorecard Slack publisher must retain ${fragment}`);
  }
  for (const forbidden of ["GITHUB_WORKSPACE", "require(", "scripts/scorecard/"]) {
    if (slackScript.includes(forbidden)) {
      errors.push(`scorecard Slack publisher must not execute workflow-ref code via ${forbidden}`);
    }
  }

  const runtimeUpload = findStep(job, "Upload E2E runtime summary");
  requirePinnedAction(errors, runtimeUpload, "scorecard runtime summary upload");
  if (
    runtimeUpload.if !== "${{ always() && github.event_name == 'push' }}" ||
    !String(runtimeUpload.uses ?? "").startsWith(E2E_ARTIFACT_ACTION) ||
    runtimeUpload.with?.name !== "e2e-runtime-summary" ||
    runtimeUpload.with?.path !== "${{ runner.temp }}/e2e-runtime-summary.json"
  ) {
    errors.push("scorecard must upload only the bounded push runtime summary");
  }
}

function validateTraceTiming(errors: string[], workflow: OperationsWorkflow): void {
  const job = workflow.jobs["cloud-onboard"] ?? {};
  if (job.env?.NEMOCLAW_TRACE_DIR !== undefined) {
    errors.push("cloud-onboard trace directory must not use unavailable job-level contexts");
  }
  const configure = findStep(job, "Configure cloud-onboard trace directory");
  for (const fragment of ['"${RUNNER_TEMP}/nemoclaw-cloud-onboard-traces"', '>> "${GITHUB_ENV}"']) {
    if (!String(configure.run ?? "").includes(fragment)) {
      errors.push(`cloud-onboard trace directory setup must retain ${fragment}`);
    }
  }
  const sanitize = findStep(job, "Build trusted cloud-onboard timing summary");
  if (sanitize.if !== "always()") {
    errors.push("cloud-onboard trace sanitizer must always run");
  }
  const script = sanitize.run ?? "";
  for (const fragment of [
    'expected_trace_dir="${RUNNER_TEMP}/nemoclaw-cloud-onboard-traces"',
    '[ "${NEMOCLAW_TRACE_DIR}" != "${expected_trace_dir}" ]',
    "scripts/e2e/sanitize-trace-timing.py",
    '"${NEMOCLAW_TRACE_DIR}"',
    '"${E2E_ARTIFACT_DIR}"',
  ]) {
    if (!script.includes(fragment))
      errors.push(`cloud-onboard trace sanitizer must retain ${fragment}`);
  }
  const sourceGuardIndex = script.indexOf('[ "${NEMOCLAW_TRACE_DIR}" != "${expected_trace_dir}" ]');
  const sanitizeCommandIndex = script.indexOf("python3 scripts/e2e/sanitize-trace-timing.py");
  if (
    sourceGuardIndex === -1 ||
    sanitizeCommandIndex === -1 ||
    sourceGuardIndex > sanitizeCommandIndex
  ) {
    errors.push("cloud-onboard trace sanitizer must verify source path before reading traces");
  }
  const steps = job.steps ?? [];
  const configureIndex = steps.findIndex(
    (step) => step.name === "Configure cloud-onboard trace directory",
  );
  const runIndex = steps.findIndex((step) => step.name === "Run cloud-onboard live Vitest test");
  const sanitizeIndex = steps.findIndex(
    (step) => step.name === "Build trusted cloud-onboard timing summary",
  );
  const cleanup = findStep(job, "Delete raw cloud-onboard traces");
  const cleanupIndex = steps.findIndex((step) => step.name === "Delete raw cloud-onboard traces");
  const uploadIndex = steps.findIndex((step) => step.name === "Upload cloud-onboard artifacts");
  if (cleanup.if !== "always()") {
    errors.push("cloud-onboard raw trace cleanup must always run");
  }
  for (const fragment of [
    'expected_trace_dir="${RUNNER_TEMP}/nemoclaw-cloud-onboard-traces"',
    '[ "${NEMOCLAW_TRACE_DIR}" != "${expected_trace_dir}" ]',
    'rm -rf -- "${NEMOCLAW_TRACE_DIR}"',
  ]) {
    if (!String(cleanup.run ?? "").includes(fragment)) {
      errors.push(`cloud-onboard raw trace cleanup must retain ${fragment}`);
    }
  }
  if (
    !(
      configureIndex >= 0 &&
      configureIndex < runIndex &&
      runIndex < sanitizeIndex &&
      sanitizeIndex < cleanupIndex &&
      cleanupIndex < uploadIndex
    )
  ) {
    errors.push(
      "cloud-onboard must test, sanitize raw traces, delete raw traces, then upload trusted artifacts",
    );
  }
}

function validateSparkQualificationBoundary(errors: string[], workflow: OperationsWorkflow): void {
  const plan = workflow.jobs["llama-cpp-dgx-spark-plan"] ?? {};
  const qualification = workflow.jobs["llama-cpp-dgx-spark-qualification"] ?? {};
  if (
    plan.if !==
      "${{ !cancelled() && needs.generate-matrix.result == 'success' && github.event_name == 'workflow_dispatch' && github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0') && inputs.jobs == 'llama-cpp-dgx-spark-qualification' && inputs.targets == '' }}" ||
    !sameMembers(needs(plan), ["generate-matrix"]) ||
    qualification.if !==
      "${{ !cancelled() && needs.llama-cpp-dgx-spark-plan.result == 'success' }}" ||
    !sameMembers(needs(qualification), ["llama-cpp-dgx-spark-plan"])
  )
    errors.push("Spark qualification must depend on authenticated trusted-main planning");
  if (
    qualification["runs-on"] !== "${{ needs.llama-cpp-dgx-spark-plan.outputs.runner }}" ||
    qualification.environment !== "${{ needs.llama-cpp-dgx-spark-plan.outputs.environment }}" ||
    !isDeepStrictEqual(qualification.concurrency, {
      group: "llama-cpp-dgx-spark-protected-runner",
      "cancel-in-progress": false,
    }) ||
    !isDeepStrictEqual(qualification.permissions, { contents: "read" })
  )
    errors.push(
      "Spark qualification must preserve protected infrastructure and read-only authority",
    );
  const authentication = findStep(plan, "Authenticate Spark qualification dispatch");
  for (const predicate of [
    '"$ALLOW_QUEUE" == true',
    '"$CHECKOUT_REPOSITORY" == NVIDIA/NemoClaw',
    '"$EXPECTED_WORKFLOW_SHA" == "$WORKFLOW_SHA"',
    ".head.sha == $head",
    ".base.sha == $base",
    ".base.ref == $baseRef",
    '--arg baseRef "$GITHUB_REF_NAME"',
    "merge-base --is-ancestor",
    "':!managed-inference/images/llama-cpp/image.yaml'",
  ])
    if (!String(authentication.run).includes(predicate))
      errors.push(`Spark qualification authentication must retain ${predicate}`);
  if (
    findStep(plan, "Export the digest-bound Spark plan").run !==
    'node --no-warnings scripts/checks/export-llama-cpp-dgx-spark-qualification-plan.mts --source-root "$GITHUB_WORKSPACE/.candidate-source"'
  )
    errors.push("Spark qualification must use the trusted plan exporter on inert candidate data");
  for (const [key, value] of Object.entries({
    BASE_SHA: "${{ inputs.base_sha }}",
    CHECKOUT_SHA: "${{ inputs.checkout_sha }}",
    WORKFLOW_SHA: "${{ github.workflow_sha }}",
    QUALIFICATION_PLAN: "${{ needs.llama-cpp-dgx-spark-plan.outputs.plan }}",
    PLAN_SHA256: "${{ needs.llama-cpp-dgx-spark-plan.outputs.plan_sha256 }}",
    MODEL_HOST_PATH: "${{ needs.llama-cpp-dgx-spark-plan.outputs.model_host_path }}",
    E2E_DEFAULT_ENABLED: "0",
  }))
    if (qualification.env?.[key] !== value)
      errors.push(`Spark qualification must bind ${key} to its authenticated plan`);
  const execution = findStep(qualification, "Run the trusted Spark qualification");
  for (const argument of [
    "node --no-warnings --import tsx scripts/checks/run-llama-cpp-dgx-spark-qualification.cts",
    '--head-sha "$CHECKOUT_SHA"',
    '--base-sha "$BASE_SHA"',
    '--workflow-sha "$WORKFLOW_SHA"',
    '--plan-sha256 "$PLAN_SHA256"',
    '--run-id "$GITHUB_RUN_ID"',
    '--run-attempt "$GITHUB_RUN_ATTEMPT"',
  ])
    if (!String(execution.run).includes(argument))
      errors.push(`Spark qualification must pass ${argument}`);
  const steps = qualification.steps ?? [];
  const cleanup = findStep(qualification, "Remove owned Spark qualification resources");
  const validation = findStep(qualification, "Validate the revision-bound Spark receipt");
  const upload = findStep(qualification, "Upload validated Spark qualification evidence");
  if (
    !String(cleanup.if).includes("always()") ||
    cleanup.id !== "cleanup" ||
    !String(cleanup.run).includes("--cleanup-only") ||
    !String(cleanup.run).includes(
      "node --no-warnings --import tsx scripts/checks/run-llama-cpp-dgx-spark-qualification.cts",
    ) ||
    !String(validation.run).includes("scripts/checks/validate-llama-cpp-dgx-spark-receipt.mts") ||
    !String(validation.run).includes(
      '--publish "$artifact_dir" "$EXECUTION_OUTCOME" "$CLEANUP_OUTCOME" "$PLAN_SHA256"',
    ) ||
    validation.id !== "evidence" ||
    validation.if !== "${{ always() && steps.qualification.outcome != 'skipped' }}" ||
    !isDeepStrictEqual(validation.env, {
      EXECUTION_OUTCOME: "${{ steps.qualification.outcome }}",
      CLEANUP_OUTCOME: "${{ steps.cleanup.outcome }}",
    }) ||
    !(
      steps.indexOf(execution) < steps.indexOf(cleanup) &&
      steps.indexOf(cleanup) < steps.indexOf(validation) &&
      steps.indexOf(validation) < steps.indexOf(upload)
    ) ||
    upload.if !== "${{ always() && steps.evidence.outcome == 'success' }}"
  )
    errors.push("Spark qualification must clean up and validate its receipt before upload");
  for (const job of [plan, qualification])
    for (const step of job.steps ?? []) {
      if (Object.hasOwn(step, "working-directory") || step["continue-on-error"])
        errors.push("Spark qualification must not execute candidate code or ignore step failures");
    }
}

/** The pinned v1 SDK build runs protoc, so every job that builds the v1 consumer installs it. */
function validatePinnedV1Protoc(errors: string[], workflow: OperationsWorkflow): void {
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const steps = job.steps ?? [];
    const toolchain = steps.findIndex(
      (step) => step.name === "Set up pinned v1 compatibility toolchain",
    );
    if (toolchain < 0) continue;
    const protoc = steps.findIndex(
      (step) =>
        step.name === "Set up the pinned v1 protoc" &&
        String(step.run ?? "").includes(".github/actions/setup-v1-protoc/install.sh"),
    );
    if (protoc <= toolchain) {
      errors.push(`${name} must install the pinned v1 protoc after the pinned v1 toolchain`);
    }
  }
}

export function validateE2eOperationsWorkflow(workflow: OperationsWorkflow): string[] {
  const expanded = expandPublicFixtureConsumers(workflow);
  workflow = expanded.workflow;
  const errors = validateStandardProfileWorkflowBoundary(
    workflow as unknown as Record<string, unknown>,
  );
  errors.push(...expanded.errors);
  errors.push(...validateBaseImagePublicationGate(workflow));
  errors.push(...validateStockOnboardingPublicationBoundary(workflow));
  validateManualPrDispatch(errors, workflow);
  validateSparkQualificationBoundary(errors, workflow);
  validatePrGateEvidenceProducers(errors, workflow);
  validateAggregation(errors, workflow);
  validateRelevantE2e(errors, workflow);
  validateReleaseQualification(errors, workflow);
  validateIssueRoutingRetirement(errors, workflow);
  validateScorecard(errors, workflow);
  validateTraceTiming(errors, workflow);
  validatePinnedV1Protoc(errors, workflow);
  return errors;
}

export function validateE2eOperationsWorkflowBoundary(
  workflowPath = DEFAULT_WORKFLOW_PATH,
): string[] {
  return validateE2eOperationsWorkflow(readE2eOperationsWorkflow(workflowPath));
}
