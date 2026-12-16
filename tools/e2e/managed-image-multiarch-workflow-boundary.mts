// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import * as importedProtectedManagedImageContract from "../../scripts/checks/protected-managed-image-contract.ts";

// The root TypeScript package is exposed as CJS under the exact
// `node --import tsx` workflow execution mode, but as an ESM namespace under
// Vitest. Normalize both representations before reading shared identifiers.
const protectedManagedImageContract = (
  "default" in importedProtectedManagedImageContract &&
  importedProtectedManagedImageContract.default
    ? importedProtectedManagedImageContract.default
    : importedProtectedManagedImageContract
) as typeof import("../../scripts/checks/protected-managed-image-contract.ts");

const { PROTECTED_MANAGED_IMAGE_ACTIVATION_PATH, PROTECTED_MANAGED_IMAGE_MULTIARCH_JOB_ID } =
  protectedManagedImageContract;

type WorkflowRecord = Record<string, unknown>;
type WorkflowStep = WorkflowRecord & {
  env?: WorkflowRecord;
  name?: string;
  run?: string;
  shell?: string;
  uses?: string;
  with?: WorkflowRecord;
};

const JOB_ID = PROTECTED_MANAGED_IMAGE_MULTIARCH_JOB_ID;
const PROTECTED_RUNTIME_JOB_ID = "managed-image-protected-runtime";
const SELECTOR = `\${{ github.repository == 'NVIDIA/NemoClaw' && (github.event_name == 'workflow_dispatch' || (github.event_name == 'push' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0'))) && (contains(fromJSON(needs.generate-matrix.outputs.selected_jobs), '${JOB_ID}') || contains(fromJSON(needs.generate-matrix.outputs.selected_jobs), '${PROTECTED_RUNTIME_JOB_ID}')) }}`;
const ACTIVATION_PATH = PROTECTED_MANAGED_IMAGE_ACTIVATION_PATH;
const DIRECT_TEST_PATH = "test/e2e/live/managed-image-multiarch-startup.test.ts";
const REGISTRY_IMAGE =
  "docker.io/library/registry@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373";
const CHECKOUT_ACTION = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
const TRUSTED_HERMES_RESOLVER_ROOT = ".trusted-hermes-resolver";
const REVIEWED_HERMES_PLATFORM_ACTION = `./${TRUSTED_HERMES_RESOLVER_ROOT}/.github/actions/resolve-reviewed-hermes-platform`;
// Candidate-controlled execution starts at checkout and ends after the direct
// managed-image consumer. Exact topology and complete step objects within that
// window are the review boundary: matching selected command strings cannot
// reject shell-equivalent full builds added to another step. Later cleanup,
// evidence, security, and cache steps retain their targeted validators.
const REVIEWED_EXECUTION_STEP_NAMES = [
  "Checkout protected managed-image candidate source",
  "Validate trusted Hermes resolver checkout path",
  "Checkout trusted Hermes resolver",
  "Bind protected managed-image Buildx configuration",
  "Set up protected managed-image Buildx",
  "Reuse only an input-equivalent published OpenClaw base",
  "Download reviewed OpenShell SDK archive",
  "Prepare E2E workspace",
  "Install reviewed OpenShell SDK archive without package credentials",
  "Build candidate CLI and shared policy boundary",
  "Authenticate to Docker Hub",
  "Validate candidate activation contract",
  "Resolve reviewed Hermes platform base image",
  "Remove trusted Hermes resolver checkout",
  "Resolve digest-pinned platform base images",
  "Start isolated protected managed-image registry",
  "Build exact all-agent protected managed images",
  "Run every exact managed-image contract directly",
] as const;
const REVIEWED_EXECUTION_SURFACE_SHA256 =
  "660f15924b617ddf291b97761f14ac6c2e3b1180b00e4073fb25d3dbee94a7d6";
const CANDIDATE_CLI_BUILD_RUN = [
  "set -euo pipefail",
  "[[ ! -e dist && ! -L dist && ! -e nemoclaw/dist && ! -L nemoclaw/dist ]] || {",
  '  echo "::error::CLI or shared policy boundary output exists before the candidate build" >&2',
  "  exit 1",
  "}",
  "npm run build:cli",
  "for artifact in \\",
  "  nemoclaw/dist/shared/openshell-policy-boundary.cjs \\",
  "  nemoclaw/dist/shared/sandbox-name.cjs \\",
  "  dist/lib/actions/sandbox/channel-status.js; do",
  '  [[ -f "$artifact" && ! -L "$artifact" && -s "$artifact" ]] || {',
  '    echo "::error::Shared policy boundary artifact is missing or invalid: $artifact" >&2',
  "    exit 1",
  "  }",
  "done",
  "",
].join("\n");

function record(value: unknown): WorkflowRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as WorkflowRecord)
    : {};
}

function workflowSteps(value: unknown): WorkflowStep[] {
  return Array.isArray(value) ? (value as WorkflowStep[]) : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function requireStep(
  errors: string[],
  steps: readonly WorkflowStep[],
  name: string,
): WorkflowStep | undefined {
  const matching = steps.filter((step) => step.name === name);
  if (matching.length !== 1) {
    errors.push(`${JOB_ID} must define exactly one '${name}' step`);
  }
  return matching[0];
}

function requireValues(
  errors: string[],
  subject: string,
  actual: WorkflowRecord,
  expected: Readonly<Record<string, unknown>>,
): void {
  for (const [key, value] of Object.entries(expected)) {
    if (actual[key] !== value) errors.push(`${subject} must bind ${key} to ${String(value)}`);
  }
}

function requireFragments(
  errors: string[],
  step: WorkflowStep | undefined,
  fragments: readonly string[],
): void {
  if (!step) return;
  const run = text(step.run);
  for (const fragment of fragments) {
    if (!run.includes(fragment)) {
      errors.push(`${JOB_ID} step '${step.name}' must include ${fragment}`);
    }
  }
}

function requireOrderedSteps(
  errors: string[],
  steps: readonly WorkflowStep[],
  names: readonly string[],
): void {
  const indexes = names.map((name) => steps.findIndex((step) => step.name === name));
  if (indexes.some((index) => index < 0)) return;
  if (indexes.some((index, offset) => offset > 0 && index <= indexes[offset - 1])) {
    errors.push(
      `${JOB_ID} protected build, execution, cleanup, validation, and upload steps drifted`,
    );
  }
}

export function validateManagedImageMultiarchWorkflow(workflow: WorkflowRecord): string[] {
  const errors: string[] = [];
  const job = record(record(workflow.jobs)[JOB_ID]);
  if (Object.keys(job).length === 0) {
    return [`workflow missing ${JOB_ID} job`];
  }

  if (
    !isDeepStrictEqual(job.needs, [
      "base-image-publication",
      "generate-matrix",
      "package-openshell-sdk",
    ])
  ) {
    errors.push(`${JOB_ID} must depend on base-image-publication and generate-matrix`);
  }
  if (job.if !== SELECTOR) errors.push(`${JOB_ID} must use the trusted execution plan`);
  if (job["runs-on"] !== "${{ matrix.runner }}") {
    errors.push(`${JOB_ID} must run on the native matrix runner`);
  }
  if (job["timeout-minutes"] !== 210) errors.push(`${JOB_ID} must keep the 210 minute timeout`);
  if (record(job.permissions).contents !== "read") {
    errors.push(`${JOB_ID} permissions must be contents: read`);
  }
  if (job["continue-on-error"] !== undefined) {
    errors.push(`${JOB_ID} must not weaken failures with continue-on-error`);
  }

  const expectedStrategy = {
    "fail-fast": false,
    matrix: {
      include: [
        {
          platform: "linux/amd64",
          runner: "ubuntu-24.04",
          shard: "linux-amd64",
          environment_or_inference_endpoint: "AMD64 Ubuntu; exact managed image startup",
          coverage_variant: "linux-amd64",
        },
        {
          platform: "linux/arm64",
          runner: "ubuntu-24.04-arm",
          shard: "linux-arm64",
          environment_or_inference_endpoint: "Arm64 Ubuntu; exact managed image startup",
          coverage_variant: "linux-arm64",
        },
      ],
    },
  };
  if (!isDeepStrictEqual(job.strategy, expectedStrategy)) {
    errors.push(`${JOB_ID} must preserve the native amd64 and arm64 runner matrix`);
  }

  requireValues(errors, `${JOB_ID} env`, record(job.env), {
    E2E_ARTIFACT_DIR:
      "${{ github.workspace }}/e2e-artifacts/live/managed-image-multiarch-startup/${{ matrix.shard }}",
    E2E_JOB: "1",
    E2E_TARGET_ID: JOB_ID,
    NEMOCLAW_E2E_EXPECTED_SHA: "${{ inputs.checkout_sha || github.sha }}",
    NEMOCLAW_E2E_SHARD: "${{ matrix.shard }}",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_BASE_SHA:
      "${{ inputs.base_sha || github.event.before || github.sha }}",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE:
      "${{ github.workspace }}/.protected-managed-image-build-cache/${{ matrix.shard }}",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE_ARTIFACT:
      "protected-managed-image-build-cache-${{ github.run_id }}-${{ inputs.checkout_sha || github.sha }}",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_COHORT:
      "protected-${{ github.run_id }}-${{ github.run_attempt }}",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_HEAD_SHA: "${{ inputs.checkout_sha || github.sha }}",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_CONTRACT:
      "${{ github.workspace }}/e2e-artifacts/live/managed-image-multiarch-startup/${{ matrix.shard }}/contracts.json",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_EVIDENCE:
      "${{ github.workspace }}/e2e-artifacts/live/managed-image-multiarch-startup/${{ matrix.shard }}/evidence.json",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_PLATFORM: "${{ matrix.platform }}",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_WORKFLOW_SHA:
      "${{ inputs.workflow_sha || github.workflow_sha }}",
    NEMOCLAW_PROTECTED_REGISTRY_NAME:
      "nemoclaw-managed-${{ matrix.shard }}-${{ github.run_id }}-${{ github.run_attempt }}",
    NEMOCLAW_RUN_LIVE_E2E: "1",
  });

  const steps = workflowSteps(job.steps);
  const executionStart = steps.findIndex((step) => step.name === REVIEWED_EXECUTION_STEP_NAMES[0]);
  const executionEnd = steps.findIndex(
    (step) => step.name === REVIEWED_EXECUTION_STEP_NAMES.at(-1),
  );
  const executionSteps =
    executionStart >= 0 && executionEnd >= executionStart
      ? steps.slice(executionStart, executionEnd + 1)
      : [];
  if (
    !isDeepStrictEqual(
      executionSteps.map((step) => step.name),
      REVIEWED_EXECUTION_STEP_NAMES,
    )
  ) {
    errors.push(`${JOB_ID} must preserve the reviewed candidate execution window topology`);
  }
  const executionSurfaceSha256 = createHash("sha256")
    .update(JSON.stringify(executionSteps))
    .digest("hex");
  if (executionSurfaceSha256 !== REVIEWED_EXECUTION_SURFACE_SHA256) {
    errors.push(`${JOB_ID} must preserve the reviewed candidate execution window surface`);
  }
  const guard = requireStep(errors, steps, "Validate protected exact-head dispatch");
  requireValues(errors, `${JOB_ID} exact-head guard env`, record(guard?.env), {
    BASE_SHA: "${{ inputs.base_sha || github.event.before || github.sha }}",
    CHECKOUT_SHA: "${{ inputs.checkout_sha || github.sha }}",
    EVENT_NAME: "${{ github.event_name }}",
    EXPECTED_WORKFLOW_SHA: "${{ inputs.workflow_sha || github.workflow_sha }}",
    PLATFORM: "${{ matrix.platform }}",
    REF: "${{ github.ref }}",
    REPOSITORY: "${{ github.repository }}",
    RUNNER_ARCH_KIND: "${{ runner.arch }}",
    WORKFLOW_SHA: "${{ github.workflow_sha }}",
  });
  requireFragments(errors, guard, [
    '"NVIDIA/NemoClaw"',
    '"refs/heads/main"',
    '"$REF" == refs/heads/*',
    '"push"',
    '"workflow_dispatch"',
    '[[ "$CHECKOUT_SHA" =~ ^[a-f0-9]{40}$ && "$BASE_SHA" =~ ^[a-f0-9]{40}$ ]]',
    '"$WORKFLOW_SHA" == "$EXPECTED_WORKFLOW_SHA"',
    "linux/amd64:X64 | linux/arm64:ARM64",
  ]);

  const checkouts = steps.filter((step) => text(step.uses).startsWith("actions/checkout@"));
  if (checkouts.length !== 2) {
    errors.push(`${JOB_ID} must define one candidate checkout and one trusted resolver checkout`);
  }
  const candidateCheckout = requireStep(
    errors,
    steps,
    "Checkout protected managed-image candidate source",
  );
  const trustedResolverPath = requireStep(
    errors,
    steps,
    "Validate trusted Hermes resolver checkout path",
  );
  const trustedResolverCheckout = requireStep(errors, steps, "Checkout trusted Hermes resolver");
  if (
    candidateCheckout?.uses !== CHECKOUT_ACTION ||
    trustedResolverCheckout?.uses !== CHECKOUT_ACTION
  ) {
    errors.push(`${JOB_ID} must pin the candidate and trusted resolver checkouts`);
  }
  requireValues(errors, `${JOB_ID} candidate checkout`, record(candidateCheckout?.with), {
    repository: "${{ inputs.checkout_repository || github.repository }}",
    ref: "${{ inputs.checkout_sha || github.sha }}",
    "fetch-depth": 0,
    "persist-credentials": false,
  });
  requireFragments(errors, trustedResolverPath, [
    `trusted_resolver_root="$GITHUB_WORKSPACE/${TRUSTED_HERMES_RESOLVER_ROOT}"`,
    '[[ ! -e "$trusted_resolver_root" && ! -L "$trusted_resolver_root" ]]',
  ]);
  requireValues(
    errors,
    `${JOB_ID} trusted Hermes resolver checkout`,
    record(trustedResolverCheckout?.with),
    {
      repository: "${{ github.repository }}",
      ref: "${{ inputs.workflow_sha || github.workflow_sha }}",
      path: TRUSTED_HERMES_RESOLVER_ROOT,
      "sparse-checkout":
        ".github/actions/resolve-reviewed-hermes-platform\nscripts/checks/resolve-managed-pr-base.sh\nscripts/lib/dockerfile-copy-sources.mts\n",
      "fetch-depth": 1,
      "persist-credentials": false,
    },
  );
  const openclawBase = requireStep(
    errors,
    steps,
    "Reuse only an input-equivalent published OpenClaw base",
  );
  if (
    openclawBase?.id !== "openclaw-base" ||
    openclawBase?.if !== "${{ inputs.checkout_sha != '' }}"
  ) {
    errors.push(`${JOB_ID} OpenClaw base resolution must bind a PR-only output`);
  }
  requireValues(errors, `${JOB_ID} OpenClaw base resolver env`, record(openclawBase?.env), {
    AGENT: "openclaw",
    BASE_ALIAS: "ghcr.io/nvidia/nemoclaw/sandbox-base:latest",
    BASE_DOCKERFILE: "Dockerfile.base",
    BASE_REPOSITORY: "ghcr.io/nvidia/nemoclaw/sandbox-base",
    BASE_SHA: "${{ inputs.base_sha }}",
    CANDIDATE_SHA: "${{ inputs.checkout_sha }}",
    PLATFORM: "${{ matrix.platform }}",
    RESOLUTION_MODE: "reference-or-candidate",
  });
  if (openclawBase?.run !== ".trusted-hermes-resolver/scripts/checks/resolve-managed-pr-base.sh") {
    errors.push(`${JOB_ID} must execute the trusted OpenClaw base resolver`);
  }
  const buildxConfig = requireStep(
    errors,
    steps,
    "Bind protected managed-image Buildx configuration",
  );
  requireValues(errors, `${JOB_ID} Buildx configuration env`, record(buildxConfig?.env), {
    SHARD: "${{ matrix.shard }}",
  });
  if (buildxConfig?.shell !== "bash") {
    errors.push(`${JOB_ID} must bind protected Buildx configuration in a Bash step`);
  }
  requireFragments(errors, buildxConfig, [
    '[[ "$SHARD" =~ ^linux-(amd64|arm64)$ ]]',
    'buildx_config="${RUNNER_TEMP}/nemoclaw-protected-buildx-${SHARD}"',
    '[[ ! -e "$buildx_config" && ! -L "$buildx_config" ]]',
    'install -d -m 0700 "$buildx_config"',
    `printf 'BUILDX_CONFIG=%s\\n' "$buildx_config" >>"$GITHUB_ENV"`,
  ]);

  const buildx = requireStep(errors, steps, "Set up protected managed-image Buildx");
  if (buildx?.uses !== "docker/setup-buildx-action@bb05f3f5519dd87d3ba754cc423b652a5edd6d2c") {
    errors.push(`${JOB_ID} must pin the reviewed Buildx setup action`);
  }
  requireValues(errors, `${JOB_ID} Buildx setup`, record(buildx?.with), {
    "driver-opts": "network=host",
    "buildkitd-config-inline": '[registry."localhost:5000"]\n  http = true\n',
  });

  const policyBoundary = requireStep(
    errors,
    steps,
    "Build candidate CLI and shared policy boundary",
  );
  if (policyBoundary?.if !== undefined || policyBoundary?.["continue-on-error"] !== undefined) {
    errors.push(`${JOB_ID} shared policy boundary step must not set if or continue-on-error`);
  }
  if (policyBoundary?.run !== CANDIDATE_CLI_BUILD_RUN) {
    errors.push(`${JOB_ID} shared policy boundary step must match the reviewed narrow script`);
  }
  const dockerAuth = requireStep(errors, steps, "Authenticate to Docker Hub");
  if (
    policyBoundary &&
    dockerAuth &&
    steps.indexOf(dockerAuth) !== steps.indexOf(policyBoundary) + 1
  ) {
    errors.push(`${JOB_ID} Docker Hub auth must run immediately after the shared boundary build`);
  }

  const activation = requireStep(errors, steps, "Validate candidate activation contract");
  if (activation?.id !== "candidate-contract")
    errors.push(`${JOB_ID} activation must bind the DCode base source`);
  requireFragments(errors, activation, [
    `activation="${ACTIVATION_PATH}"`,
    '[[ "$(git rev-parse --verify HEAD)" == "$CHECKOUT_SHA" ]]',
    '[[ -f "$activation" && ! -L "$activation" ]]',
    '(keys | sort) == ["agents", "contractVersion", "jobId", "platforms"]',
    '.agents == ["openclaw", "hermes", "langchain-deepagents-code"]',
    '.platforms == ["linux/amd64", "linux/arm64"]',
    ".contractVersion == 1",
    '.contractVersion == 2 and .dcodeBaseSource == "candidate"',
    '(keys | sort) == ["agents", "contractVersion", "dcodeBaseSource", "jobId", "platforms"]',
    "dcode_source=%s",
  ]);

  const hermesBase = requireStep(errors, steps, "Resolve reviewed Hermes platform base image");
  if (hermesBase?.uses !== REVIEWED_HERMES_PLATFORM_ACTION) {
    errors.push(`${JOB_ID} must use the shared reviewed Hermes platform resolver`);
  }
  if (hermesBase?.if !== "${{ inputs.checkout_sha == '' }}") {
    errors.push(`${JOB_ID} must resolve a published Hermes base only without a PR candidate`);
  }
  requireValues(errors, `${JOB_ID} Hermes platform resolver`, record(hermesBase?.with), {
    "dockerfile-path": "agents/hermes/Dockerfile",
    platform: "${{ matrix.platform }}",
  });

  const trustedResolverCleanup = requireStep(
    errors,
    steps,
    "Remove trusted Hermes resolver checkout",
  );
  if (trustedResolverCleanup?.if !== "always()") {
    errors.push(`${JOB_ID} trusted Hermes resolver cleanup must always run`);
  }
  requireFragments(errors, trustedResolverCleanup, [
    `trusted_resolver_root="$GITHUB_WORKSPACE/${TRUSTED_HERMES_RESOLVER_ROOT}"`,
    '[[ -d "$trusted_resolver_root" && ! -L "$trusted_resolver_root" ]]',
    'rm -rf -- "$trusted_resolver_root"',
    '[[ ! -e "$trusted_resolver_root" && ! -L "$trusted_resolver_root" ]]',
  ]);

  const bases = requireStep(errors, steps, "Resolve digest-pinned platform base images");
  requireValues(errors, `${JOB_ID} exact base resolution`, record(bases?.env), {
    CANDIDATE_BASES: "${{ inputs.checkout_sha != '' }}",
    DCODE_BASE_CONTRACT: "${{ needs.base-image-publication.outputs.dcode_base_contract }}",
    HERMES_BASE_REF:
      "ghcr.io/nvidia/nemoclaw/hermes-sandbox-base@${{ steps.hermes-base.outputs.digest }}",
    OPENCLAW_BASE_REF: "${{ steps.openclaw-base.outputs.ref }}",
    PLATFORM: "${{ matrix.platform }}",
  });
  requireFragments(errors, bases, [
    'case "$CANDIDATE_BASES" in',
    '[[ "$OPENCLAW_BASE_REF" == candidate ||',
    `printf 'openclaw=%s\\nhermes=candidate\\ndcode=candidate\\n' "$OPENCLAW_BASE_REF"`,
    'arch="${PLATFORM#linux/}"',
    'docker buildx imagetools inspect "$alias" --raw',
    '.platform.os == "linux" and .platform.architecture == $arch',
    'reference="${repository}@${digest}"',
    '"sha256:$(sha256sum "$exact_raw" | awk \'{print $1}\')" == "$digest"',
    "ghcr.io/nvidia/nemoclaw/sandbox-base:latest",
    "'.platformReferences[$platform]' <<< \"$DCODE_BASE_CONTRACT\"",
    'docker buildx imagetools inspect "$dcode_reference" --raw',
    '"sha256:$(sha256sum "$work_dir/dcode-exact.raw" | awk \'{print $1}\')" == "$dcode_digest"',
    'printf \'dcode=%s\\n\' "$dcode_reference" >> "$GITHUB_OUTPUT"',
  ]);
  if (
    text(bases?.run).includes(
      "ghcr.io/nvidia/nemoclaw/langchain-deepagents-code-sandbox-base:latest",
    )
  ) {
    errors.push(`${JOB_ID} must not resolve the DCode base from a mutable alias`);
  }
  if (text(bases?.run).includes("ghcr.io/nvidia/nemoclaw/hermes-sandbox-base:latest")) {
    errors.push(`${JOB_ID} must resolve Hermes from the immutable reviewed Dockerfile index`);
  }

  const registry = requireStep(errors, steps, "Start isolated protected managed-image registry");
  requireFragments(errors, registry, [
    'docker container inspect "$NEMOCLAW_PROTECTED_REGISTRY_NAME"',
    "http://127.0.0.1:5000/v2/",
    "io.nvidia.nemoclaw.managed-image.cohort=${NEMOCLAW_PROTECTED_MANAGED_IMAGE_COHORT}",
    "--publish 127.0.0.1:5000:5000",
    REGISTRY_IMAGE,
  ]);

  const build = requireStep(errors, steps, "Build exact all-agent protected managed images");
  requireValues(errors, `${JOB_ID} candidate base selection`, record(build?.env), {
    BASE_DCODE:
      "${{ steps.candidate-contract.outputs.dcode_source == 'candidate' && 'candidate' || steps.bases.outputs.dcode }}",
    BASE_OPENCLAW: "${{ steps.bases.outputs.openclaw }}",
  });
  requireFragments(errors, build, [
    "scripts/checks/build-protected-managed-images.sh",
    '--revision "$CHECKOUT_SHA"',
    '--cohort "$NEMOCLAW_PROTECTED_MANAGED_IMAGE_COHORT"',
    '--platform "$NEMOCLAW_PROTECTED_MANAGED_IMAGE_PLATFORM"',
    'cache_args=(--cache-to "$NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE")',
    '"${cache_args[@]}"',
    '--openclaw-base "$BASE_OPENCLAW"',
    '--hermes-base "$BASE_HERMES"',
    '--dcode-base "$BASE_DCODE"',
  ]);
  requireValues(errors, `${JOB_ID} protected build bases`, record(build?.env), {
    BASE_HERMES: "${{ steps.bases.outputs.hermes }}",
  });

  const direct = requireStep(errors, steps, "Run every exact managed-image contract directly");
  requireFragments(errors, direct, [
    "scripts/checks/run-managed-image-direct-e2e.ts",
    "done < <(jq -c '.[]' \"$NEMOCLAW_PROTECTED_MANAGED_IMAGE_CONTRACT\")",
    '--agent "$agent"',
    '--image "$reference"',
    '--platform "$platform"',
    'kind: "nemoclaw-protected-managed-image-multiarch-v1"',
    "headSha: $headSha",
    "baseSha: $baseSha",
    "workflowSha: $workflowSha",
    "platform: $platform",
    "cohort: $cohort",
    "contractSha256: $contractSha256",
    "contracts: $contracts[0]",
    "directRuns: $directRuns",
    "run: {id: $runId, attempt: $runAttempt}",
  ]);
  const cleanup = requireStep(errors, steps, "Remove isolated protected managed-image registry");
  if (cleanup?.if !== "always()") errors.push(`${JOB_ID} registry cleanup must always run`);
  requireFragments(errors, cleanup, [
    "io.nvidia.nemoclaw.managed-image.cohort",
    '[[ "$owner" == "$NEMOCLAW_PROTECTED_MANAGED_IMAGE_COHORT" ]]',
    'docker rm -f "$NEMOCLAW_PROTECTED_REGISTRY_NAME"',
    "http://127.0.0.1:5000/v2/",
  ]);

  const cohortCleanup = requireStep(
    errors,
    steps,
    "Remove protected managed-image cohort resources",
  );
  if (cohortCleanup?.if !== "always()") errors.push(`${JOB_ID} cohort cleanup must always run`);
  requireFragments(errors, cohortCleanup, [
    'label="io.nvidia.nemoclaw.managed-image.cohort=${NEMOCLAW_PROTECTED_MANAGED_IMAGE_COHORT}"',
    'docker image rm -f "${owned_images[@]}"',
    'docker volume rm -f "${owned_volumes[@]}"',
  ]);

  const evidence = requireStep(errors, steps, "Validate protected managed-image evidence");
  requireFragments(errors, evidence, [
    "tools/e2e/live-vitest-invocation.mts run",
    `--test-path ${DIRECT_TEST_PATH}`,
  ]);
  const receiptDaemonCleanup = requireStep(
    errors,
    steps,
    "Remove owned Docker Engine 27 receipt daemon",
  );
  if (receiptDaemonCleanup?.if !== "always()") {
    errors.push(`${JOB_ID} Docker Engine 27 receipt daemon cleanup must always run`);
  }
  requireFragments(errors, receiptDaemonCleanup, [
    "scripts/checks/docker-engine-27-receipt-transfer-e2e.ts",
    "--cleanup-only",
    '--run-id "$GITHUB_RUN_ID"',
    '--run-attempt "$GITHUB_RUN_ATTEMPT"',
    '--platform "$NEMOCLAW_PROTECTED_MANAGED_IMAGE_PLATFORM"',
  ]);
  const cacheUpload = requireStep(
    errors,
    steps,
    "Publish exact amd64 protected runtime build cache",
  );
  if (cacheUpload?.if !== "${{ matrix.platform == 'linux/amd64' }}") {
    errors.push(`${JOB_ID} build cache publication must remain amd64-only`);
  }
  if (cacheUpload?.uses !== "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a") {
    errors.push(`${JOB_ID} must pin the reviewed build cache upload action`);
  }
  requireValues(errors, `${JOB_ID} build cache upload`, record(cacheUpload?.with), {
    name: "${{ env.NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE_ARTIFACT }}",
    path: "${{ env.NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE }}/",
    "if-no-files-found": "error",
    "retention-days": 1,
    "compression-level": 1,
    overwrite: true,
  });
  const security = requireStep(errors, steps, "Validate OpenClaw managed-image security boundary");
  if (security?.["continue-on-error"] !== undefined) {
    errors.push(`${JOB_ID} managed-image security boundary must not continue on error`);
  }
  requireFragments(errors, security, [
    "env -u DOCKER_CONFIG -u DOCKERHUB_USERNAME -u DOCKERHUB_TOKEN",
    "npx vitest run --project integration",
    "test/e2e-runtime/managed-image-openclaw-security.test.ts",
    "--reporter=test/e2e/risk-signal-reporter.ts",
  ]);
  const glibc = requireStep(errors, steps, "Validate managed-image glibc probe lifecycle");
  if (glibc?.if !== "${{ !cancelled() }}") {
    errors.push(`${JOB_ID} managed-image glibc probe must run unless cancelled`);
  }
  if (glibc?.["continue-on-error"] !== undefined) {
    errors.push(`${JOB_ID} managed-image glibc probe must not continue on error`);
  }
  requireFragments(errors, glibc, [
    "export NEMOCLAW_RUN_GLIBC_PROBE_DOCKER_E2E=1",
    "NEMOCLAW_TEST_IMAGE=",
    "env -u DOCKER_CONFIG -u DOCKERHUB_USERNAME -u DOCKERHUB_TOKEN",
    "npx vitest run --project integration",
    "test/e2e-runtime/image-compatibility-docker-lifecycle.test.ts",
    "--reporter=test/e2e/risk-signal-reporter.ts",
  ]);
  requireStep(errors, steps, "Upload protected managed-image evidence");
  requireStep(errors, steps, "Clean up Docker auth");
  requireOrderedSteps(errors, steps, [
    "Validate protected exact-head dispatch",
    "Checkout protected managed-image candidate source",
    "Validate trusted Hermes resolver checkout path",
    "Checkout trusted Hermes resolver",
    "Download reviewed OpenShell SDK archive",
    "Prepare E2E workspace",
    "Install reviewed OpenShell SDK archive without package credentials",
    "Build candidate CLI and shared policy boundary",
    "Authenticate to Docker Hub",
    "Validate candidate activation contract",
    "Resolve reviewed Hermes platform base image",
    "Remove trusted Hermes resolver checkout",
    "Resolve digest-pinned platform base images",
    "Start isolated protected managed-image registry",
    "Build exact all-agent protected managed images",
    "Run every exact managed-image contract directly",
    "Remove isolated protected managed-image registry",
    "Validate protected managed-image evidence",
    "Remove owned Docker Engine 27 receipt daemon",
    "Validate OpenClaw managed-image security boundary",
    "Validate managed-image glibc probe lifecycle",
    "Remove protected managed-image cohort resources",
    "Publish exact amd64 protected runtime build cache",
    "Upload protected managed-image evidence",
    "Clean up Docker auth",
  ]);

  return errors;
}
