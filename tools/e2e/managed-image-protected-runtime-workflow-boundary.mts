// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";

type WorkflowRecord = Record<string, unknown>;
type WorkflowStep = WorkflowRecord & {
  env?: WorkflowRecord;
  name?: string;
  run?: string;
  uses?: string;
  with?: WorkflowRecord;
};

const JOB_ID = "managed-image-protected-runtime";
const SELECTOR =
  "${{ always() && github.repository == 'NVIDIA/NemoClaw' && (github.event_name == 'workflow_dispatch' || (github.event_name == 'push' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0'))) && needs['base-image-publication'].result == 'success' && needs['generate-matrix'].result == 'success' && needs['managed-image-multiarch-startup'].result == 'success' && needs['package-openshell-sdk'].result == 'success' && contains(fromJSON(needs.generate-matrix.outputs.selected_jobs), 'managed-image-protected-runtime') }}";
const ACTIVATION_PATH = "ci/protected-managed-image-runtime-activation-v1.json";
const LIVE_TEST_PATH = "test/e2e/live/managed-image-protected-runtime.test.ts";
const REGISTRY_IMAGE =
  "docker.io/library/registry@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373";
const REVIEWED_HERMES_PLATFORM_ACTION = "./.github/actions/resolve-reviewed-hermes-platform";
const GUARDED_NVIDIA_API_KEY =
  "${{ github.repository == 'NVIDIA/NemoClaw' && (github.event_name == 'workflow_dispatch' || (github.event_name == 'push' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0'))) && (inputs.checkout_sha == '' || needs.generate-matrix.outputs.e2e_credentials_allowed == 'true') && secrets.NVIDIA_API_KEY || '' }}";

// Keep lane-specific trust assertions explicit: the multiarch lane executes
// candidate code directly, while this GPU lane keeps secrets in trusted code
// and isolates candidate source. The workflow-boundary aggregate runs both
// validators, which fail closed on the common job invariants without weakening
// either boundary into a generic lowest-common-denominator validator.

function record(value: unknown): WorkflowRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as WorkflowRecord)
    : {};
}

function steps(value: unknown): WorkflowStep[] {
  return Array.isArray(value) ? (value as WorkflowStep[]) : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function requireStep(
  errors: string[],
  workflowSteps: readonly WorkflowStep[],
  name: string,
): WorkflowStep | undefined {
  const matches = workflowSteps.filter((step) => step.name === name);
  if (matches.length !== 1) errors.push(`${JOB_ID} must define exactly one '${name}' step`);
  return matches[0];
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
  const run = text(step?.run);
  for (const fragment of fragments) {
    if (!run.includes(fragment)) {
      errors.push(`${JOB_ID} step '${step?.name ?? "missing"}' must include ${fragment}`);
    }
  }
}

function requireOrderedSteps(
  errors: string[],
  workflowSteps: readonly WorkflowStep[],
  names: readonly string[],
): void {
  const indexes = names.map((name) => workflowSteps.findIndex((step) => step.name === name));
  if (indexes.some((index) => index < 0)) return;
  if (indexes.some((index, offset) => offset > 0 && index <= indexes[offset - 1])) {
    errors.push(`${JOB_ID} protected qualification and cleanup steps drifted`);
  }
}

/** Returns violations of the protected GPU job contract, including authorization, runtime bounds, and cleanup. */
export function validateManagedImageProtectedRuntimeWorkflow(workflow: WorkflowRecord): string[] {
  const errors: string[] = [];
  const job = record(record(workflow.jobs)[JOB_ID]);
  if (Object.keys(job).length === 0) return [`workflow missing ${JOB_ID} job`];

  if (
    !isDeepStrictEqual(job.needs, [
      "base-image-publication",
      "generate-matrix",
      "managed-image-multiarch-startup",
      "package-openshell-sdk",
    ])
  ) {
    errors.push(
      `${JOB_ID} must depend on base-image-publication, generate-matrix, managed-image-multiarch-startup, and package-openshell-sdk`,
    );
  }
  if (job.if !== SELECTOR) errors.push(`${JOB_ID} must use the trusted execution plan`);
  if (job["runs-on"] !== "linux-amd64-gpu-rtxpro6000-latest-1") {
    errors.push(`${JOB_ID} must run on the protected amd64 GPU runner`);
  }
  if (job["timeout-minutes"] !== 90) errors.push(`${JOB_ID} must keep the 90 minute timeout`);
  if (!isDeepStrictEqual(job.permissions, { contents: "read", "pull-requests": "read" })) {
    errors.push(`${JOB_ID} permissions must be exactly contents: read and pull-requests: read`);
  }
  if (job["continue-on-error"] !== undefined) {
    errors.push(`${JOB_ID} must not weaken failures with continue-on-error`);
  }

  const jobEnv = record(job.env);
  requireValues(errors, `${JOB_ID} env`, jobEnv, {
    CHECKOUT_SHA: "${{ inputs.checkout_sha || github.sha }}",
    E2E_ARTIFACT_DIR: "${{ github.workspace }}/e2e-artifacts/live/managed-image-protected-runtime",
    E2E_JOB: "1",
    E2E_TARGET_ID: JOB_ID,
    RELEASE_E2E_ACTIVATION_PATH: ACTIVATION_PATH,
    NEMOCLAW_E2E_EXPECTED_SHA: "${{ inputs.checkout_sha }}",
    NEMOCLAW_E2E_SHARD: "linux-amd64-gpu",
    NEMOCLAW_E2E_TESTED_ROOT: "${{ github.workspace }}/.candidate-runtime",
    NEMOCLAW_NON_INTERACTIVE: "1",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_BASE_SHA:
      "${{ inputs.base_sha || github.event.before || github.sha }}",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE:
      "${{ github.workspace }}/.protected-managed-image-build-cache/linux-amd64",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE_ARTIFACT:
      "protected-managed-image-build-cache-${{ github.run_id }}-${{ inputs.checkout_sha || github.sha }}",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_COHORT:
      "protected-${{ github.run_id }}-${{ github.run_attempt }}",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_CONTRACT:
      "${{ github.workspace }}/e2e-artifacts/live/managed-image-protected-runtime/contracts.json",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_PLATFORM: "linux/amd64",
    NEMOCLAW_PROTECTED_MANAGED_IMAGE_WORKFLOW_SHA:
      "${{ inputs.workflow_sha || github.workflow_sha }}",
    NEMOCLAW_PROTECTED_REGISTRY_NAME:
      "nemoclaw-managed-runtime-${{ github.run_id }}-${{ github.run_attempt }}",
    NEMOCLAW_RUN_LIVE_E2E: "1",
  });
  if (jobEnv.NVIDIA_API_KEY !== undefined) {
    errors.push(`${JOB_ID} must not expose NVIDIA_API_KEY at job scope`);
  }

  const workflowSteps = steps(job.steps);
  const guard = requireStep(
    errors,
    workflowSteps,
    "Validate protected runtime exact-head dispatch",
  );
  if (workflowSteps[0] !== guard) errors.push(`${JOB_ID} must record its deadline before setup`);
  requireFragments(errors, guard, [
    `printf 'NEMOCLAW_PROTECTED_RUNTIME_STARTED_AT_MS=%s000\\n' "$(date +%s)" >> "$GITHUB_ENV"`,
  ]);
  requireValues(errors, `${JOB_ID} exact-head guard env`, record(guard?.env), {
    BASE_SHA: "${{ inputs.base_sha || github.event.before || github.sha }}",
    CHECKOUT_SHA: "${{ inputs.checkout_sha || github.sha }}",
    EVENT_NAME: "${{ github.event_name }}",
    EXPECTED_WORKFLOW_SHA: "${{ inputs.workflow_sha || github.workflow_sha }}",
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
    '"$RUNNER_ARCH_KIND" == "X64"',
  ]);

  const checkouts = workflowSteps.filter((step) => text(step.uses).startsWith("actions/checkout@"));
  if (checkouts.length !== 2) {
    errors.push(`${JOB_ID} must define one trusted checkout and one isolated candidate checkout`);
  }
  const trustedCheckout = requireStep(
    errors,
    workflowSteps,
    "Checkout trusted protected runtime qualification",
  );
  const candidateCheckout = requireStep(
    errors,
    workflowSteps,
    "Checkout exact protected runtime candidate source",
  );
  const checkoutAction = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
  if (trustedCheckout?.uses !== checkoutAction || candidateCheckout?.uses !== checkoutAction) {
    errors.push(`${JOB_ID} must pin both trusted and candidate checkouts`);
  }
  requireValues(errors, `${JOB_ID} trusted checkout`, record(trustedCheckout?.with), {
    repository: "${{ github.repository }}",
    ref: "${{ inputs.workflow_sha || github.workflow_sha }}",
    "fetch-depth": 0,
    "persist-credentials": false,
  });
  requireValues(errors, `${JOB_ID} candidate checkout`, record(candidateCheckout?.with), {
    repository: "${{ inputs.checkout_repository || github.repository }}",
    ref: "${{ inputs.checkout_sha || github.sha }}",
    path: ".candidate-runtime",
    "fetch-depth": 0,
    "persist-credentials": false,
  });

  const cacheDownload = requireStep(
    errors,
    workflowSteps,
    "Download exact protected runtime build cache",
  );
  if (
    cacheDownload?.uses !== "actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c"
  ) {
    errors.push(`${JOB_ID} must pin the reviewed build cache download action`);
  }
  requireValues(errors, `${JOB_ID} build cache download`, record(cacheDownload?.with), {
    name: "${{ env.NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE_ARTIFACT }}",
    path: "${{ env.NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE }}",
  });
  const audit = requireStep(
    errors,
    workflowSteps,
    "Reuse or refresh reviewed audit evidence before the offline build",
  );
  if (audit?.uses !== "./.github/actions/ci-reviewed-npm-audit") {
    errors.push(`${JOB_ID} must execute the trusted reviewed npm audit action`);
  }
  requireValues(errors, `${JOB_ID} audit action`, record(audit?.with), {
    "target-root": "${{ github.workspace }}/.candidate-runtime",
    "report-dir": "artifacts/reviewed-npm-audit",
    "cache-directory": "${{ runner.temp }}/reviewed-npm-audit-cache",
  });

  const buildx = requireStep(errors, workflowSteps, "Set up protected runtime Buildx");
  if (buildx?.uses !== "docker/setup-buildx-action@bb05f3f5519dd87d3ba754cc423b652a5edd6d2c") {
    errors.push(`${JOB_ID} must pin the reviewed Buildx setup action`);
  }
  requireValues(errors, `${JOB_ID} Buildx setup`, record(buildx?.with), {
    "driver-opts": "network=host",
    "buildkitd-config-inline": '[registry."localhost:5000"]\n  http = true\n',
  });

  const prepare = requireStep(errors, workflowSteps, "Prepare E2E workspace");
  if (
    prepare?.uses !==
    "NVIDIA/NemoClaw/.github/actions/prepare-e2e@d41895b8b38bfc4da6edd0fb8bbb79e4a0f7493c"
  ) {
    errors.push(`${JOB_ID} must pin the trusted E2E preparation action`);
  }
  if (!isDeepStrictEqual(prepare?.with, { "build-cli": "false" })) {
    errors.push(`${JOB_ID} must defer the CLI build until OpenShell projection`);
  }

  const projection = requireStep(
    errors,
    workflowSteps,
    "Bind reviewed candidate OpenShell runtime",
  );
  if (projection?.id !== "openshell-projection")
    errors.push(`${JOB_ID} must identify the OpenShell projection`);
  const verifyBeforeUse = requireStep(
    errors,
    workflowSteps,
    "Verify reviewed candidate OpenShell runtime before consumption",
  );
  const verify = requireStep(errors, workflowSteps, "Verify reviewed candidate OpenShell runtime");
  const restore = requireStep(errors, workflowSteps, "Restore trusted OpenShell sources");
  const admissionEnv = {
    GITHUB_TOKEN: "${{ github.token }}",
    UPGRADE_PR_NUMBER: "${{ inputs.pr_number }}",
  };
  if (
    jobEnv.GITHUB_TOKEN !== undefined ||
    jobEnv.GH_TOKEN !== undefined ||
    workflowSteps.some(
      (step) =>
        ![projection, verifyBeforeUse, verify].includes(step) &&
        (record(step.env).GITHUB_TOKEN !== undefined || record(step.env).GH_TOKEN !== undefined),
    )
  )
    errors.push(`${JOB_ID} must expose GitHub credentials only to candidate admission operations`);
  if (verifyBeforeUse?.if !== undefined || verify?.if !== undefined)
    errors.push(`${JOB_ID} must not skip OpenShell verification`);
  if (restore?.if !== "${{ always() }}") {
    errors.push(`${JOB_ID} must always reconcile a recorded OpenShell projection`);
  }
  for (const [step, operation, output] of [
    [projection, "prepare", "openshell-projection.json"],
    [verifyBeforeUse, "verify", "openshell-projection-initially-verified.json"],
    [verify, "verify", "openshell-projection-verified.json"],
    [restore, "restore", "openshell-projection-restored.json"],
  ] as const) {
    const expected =
      operation === "restore"
        ? [
            "set -euo pipefail",
            'receipt="$GITHUB_WORKSPACE/.git/nemoclaw-openshell-projection.json"',
            'if [[ "${PROJECTION_OUTCOME:-}" == success || -e "$receipt" || -L "$receipt" ]]; then',
            `  node tools/e2e/protected-openshell-workspace.mts restore > "$E2E_ARTIFACT_DIR/${output}"`,
            "fi",
            "",
          ].join("\n")
        : `set -euo pipefail\nnode tools/e2e/protected-openshell-workspace.mts ${operation} > "$E2E_ARTIFACT_DIR/${output}"\n`;
    const expectedEnv =
      operation === "restore"
        ? { PROJECTION_OUTCOME: "${{ steps.openshell-projection.outcome }}" }
        : admissionEnv;
    if (
      step?.run !== expected ||
      step?.shell !== "bash" ||
      !isDeepStrictEqual(step?.env, expectedEnv) ||
      step?.["continue-on-error"] !== undefined
    ) {
      errors.push(`${JOB_ID} must use the reviewed OpenShell ${operation} operation`);
    }
  }
  if (projection?.if !== undefined) errors.push(`${JOB_ID} must not skip OpenShell projection`);
  const sdkDownload = requireStep(errors, workflowSteps, "Download reviewed OpenShell SDK archive");
  if (
    !isDeepStrictEqual(sdkDownload, {
      name: "Download reviewed OpenShell SDK archive",
      uses: "actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c",
      with: {
        name: "${{ needs.package-openshell-sdk.outputs.artifact_name }}",
        path: "${{ runner.temp }}/openshell-sdk",
      },
    })
  )
    errors.push(`${JOB_ID} must download this run's reviewed SDK archives`);
  const sdkInstall = requireStep(
    errors,
    workflowSteps,
    "Install reviewed OpenShell SDK from trusted controller",
  );
  if (
    !isDeepStrictEqual(sdkInstall, {
      name: "Install reviewed OpenShell SDK from trusted controller",
      uses: "./.github/actions/install-reviewed-openshell-sdk",
    })
  )
    errors.push(
      `${JOB_ID} must install the projected SDK with the trusted controller's archive verifier`,
    );
  const cliBuild = requireStep(
    errors,
    workflowSteps,
    "Build trusted CLI with reviewed OpenShell runtime",
  );
  if (
    !isDeepStrictEqual(cliBuild, {
      name: "Build trusted CLI with reviewed OpenShell runtime",
      shell: "bash",
      run: "npm run build:cli",
    })
  ) {
    errors.push(`${JOB_ID} must build the trusted CLI after OpenShell projection`);
  }

  const activation = requireStep(
    errors,
    workflowSteps,
    "Validate protected runtime activation contract",
  );
  if (activation?.id !== "runtime-contract") {
    errors.push(`${JOB_ID} activation step must expose the reviewed runtime contract`);
  }
  requireFragments(errors, activation, [
    'candidate_root=".candidate-runtime"',
    `activation="$candidate_root/${ACTIVATION_PATH}"`,
    '[[ "$(git -C "$candidate_root" rev-parse --verify HEAD)" == "$CHECKOUT_SHA" ]]',
    '[[ -f "$activation" && ! -L "$activation" ]]',
    '(keys | sort) == ["agents", "contractVersion", "jobId", "platform", "providers"]',
    '(keys | sort) == ["agents", "contractVersion", "jobId", "platform", "providers", "runtimeUser"]',
    ".contractVersion == 1",
    ".contractVersion == 2",
    '.runtimeUser == "sandbox"',
    'then "root"',
    'then "sandbox"',
    '.agents == ["openclaw", "hermes", "langchain-deepagents-code"]',
    '.platform == "linux/amd64"',
    '.providers == ["ollama", "nim", "vllm"]',
    'printf \'runtime_user=%s\\n\' "$runtime_user" >> "$GITHUB_OUTPUT"',
  ]);

  const hermesBase = requireStep(
    errors,
    workflowSteps,
    "Resolve reviewed Hermes runtime base image",
  );
  if (hermesBase?.uses !== REVIEWED_HERMES_PLATFORM_ACTION) {
    errors.push(`${JOB_ID} must use the shared reviewed Hermes platform resolver`);
  }
  if (hermesBase?.if !== "${{ inputs.checkout_sha == '' }}") {
    errors.push(`${JOB_ID} must resolve a published Hermes base only without a PR candidate`);
  }
  requireValues(errors, `${JOB_ID} Hermes platform resolver`, record(hermesBase?.with), {
    "dockerfile-path": ".candidate-runtime/agents/hermes/Dockerfile",
    platform: "linux/amd64",
  });

  const bases = requireStep(
    errors,
    workflowSteps,
    "Resolve digest-pinned amd64 runtime base images",
  );
  requireValues(errors, `${JOB_ID} runtime base env`, record(bases?.env), {
    CANDIDATE_BASES: "${{ inputs.checkout_sha != '' }}",
    CHECKOUT_SHA: "${{ inputs.checkout_sha || github.sha }}",
    DCODE_BASE_REF: "${{ needs.base-image-publication.outputs.dcode_base_ref }}",
    HERMES_BASE_REF:
      "ghcr.io/nvidia/nemoclaw/hermes-sandbox-base@${{ steps.runtime-hermes-base.outputs.digest }}",
  });
  requireFragments(errors, bases, [
    '[[ "$CANDIDATE_BASES" == true || "$CANDIDATE_BASES" == false ]] || exit 1',
    'prepared_inputs="$NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE/prepared-inputs"',
    '[[ -f "$prepared_inputs" && ! -L "$prepared_inputs" ]]',
    'read -r cached_revision cached_platform cached_openclaw cached_hermes cached_dcode extra < "$prepared_inputs"',
    '[[ -z "$extra" &&',
    '"$cached_revision" == "$CHECKOUT_SHA"',
    '"$cached_platform" == "linux/amd64"',
    "node scripts/checks/protected-dcode-base-receipt.mts verify-reusable",
    '"$NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE/${name}-base"',
    '"$NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE/${name}-base-receipt.json" "$agent"',
    '"$verified" == "$reference"',
    'local candidate_prefix="localhost:5000/nemoclaw-managed-protected-base/${agent}@"',
    '[[ "$reference" == "${candidate_prefix}${digest}" ]]',
    '[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]',
    '[[ ( "$CANDIDATE_BASES" == false || "$agent" == openclaw ) &&',
    '"$reference" == "${repository}@${digest}" &&',
    '( -z "$expected_published" || "$reference" == "$expected_published" ) ]]',
    '"$(cat "$prepared_inputs")" == "$cached_revision $cached_platform $cached_openclaw $cached_hermes $cached_dcode"',
    'docker buildx imagetools inspect "$reference" --raw > "$work_dir/${name}-exact.raw"',
    '"sha256:$(sha256sum "$work_dir/${name}-exact.raw" | awk \'{print $1}\')" == "$digest"',
    'printf \'%s=%s\\n\' "$name" "$reference" >> "$GITHUB_OUTPUT"',
    "resolve_cached_base openclaw openclaw \"$cached_openclaw\" ghcr.io/nvidia/nemoclaw/sandbox-base ''",
    'resolve_cached_base hermes hermes "$cached_hermes" ghcr.io/nvidia/nemoclaw/hermes-sandbox-base "$HERMES_BASE_REF"',
    'resolve_cached_base dcode langchain-deepagents-code "$cached_dcode" ghcr.io/nvidia/nemoclaw/langchain-deepagents-code-sandbox-base "$DCODE_BASE_REF"',
  ]);
  if (text(bases?.run).includes("ghcr.io/nvidia/nemoclaw/sandbox-base:latest")) {
    errors.push(`${JOB_ID} must reuse the OpenClaw base from the prepared build cache`);
  }
  if (text(bases?.run).includes("langchain-deepagents-code-sandbox-base:latest")) {
    errors.push(`${JOB_ID} must not resolve the DCode base from a mutable alias`);
  }
  if (text(bases?.run).includes("ghcr.io/nvidia/nemoclaw/hermes-sandbox-base:latest")) {
    errors.push(`${JOB_ID} must resolve Hermes from the immutable reviewed Dockerfile index`);
  }

  const registry = requireStep(errors, workflowSteps, "Start isolated protected runtime registry");
  requireFragments(errors, registry, [
    'docker container inspect "$NEMOCLAW_PROTECTED_REGISTRY_NAME"',
    "http://127.0.0.1:5000/v2/",
    "io.nvidia.nemoclaw.managed-image.cohort=${NEMOCLAW_PROTECTED_MANAGED_IMAGE_COHORT}",
    "--publish 127.0.0.1:5000:5000",
    REGISTRY_IMAGE,
  ]);

  const build = requireStep(
    errors,
    workflowSteps,
    "Build exact all-agent protected runtime images",
  );
  requireFragments(errors, build, [
    "scripts/checks/build-protected-managed-images.sh",
    '--revision "$CHECKOUT_SHA"',
    '--cohort "$NEMOCLAW_PROTECTED_MANAGED_IMAGE_COHORT"',
    "--platform linux/amd64",
    '--runtime-user "$RUNTIME_USER"',
    '--source-root "$GITHUB_WORKSPACE/.candidate-runtime"',
    '--cache-from "$NEMOCLAW_PROTECTED_MANAGED_IMAGE_BUILD_CACHE"',
    '--audit-evidence-from "$GITHUB_WORKSPACE/.candidate-runtime/artifacts/reviewed-npm-audit"',
    '--openclaw-base "$BASE_OPENCLAW"',
    '--hermes-base "$BASE_HERMES"',
    '--dcode-base "$BASE_DCODE"',
  ]);
  if (
    text(build?.run).includes(".candidate-runtime/scripts/checks/build-protected-managed-images.sh")
  ) {
    errors.push(`${JOB_ID} build controller must execute trusted workflow code`);
  }
  requireValues(errors, `${JOB_ID} protected runtime build bases`, record(build?.env), {
    BASE_OPENCLAW: "${{ steps.runtime-bases.outputs.openclaw }}",
    BASE_HERMES: "${{ steps.runtime-bases.outputs.hermes }}",
    BASE_DCODE: "${{ steps.runtime-bases.outputs.dcode }}",
    RUNTIME_USER: "${{ steps.runtime-contract.outputs.runtime_user }}",
  });

  const install = requireStep(errors, workflowSteps, "Install OpenShell CLI");
  requireFragments(errors, install, [
    "env -u DOCKER_CONFIG",
    "-u NVIDIA_API_KEY",
    "-u NVIDIA_INFERENCE_API_KEY",
    "bash scripts/install-openshell.sh",
  ]);

  const qualification = requireStep(
    errors,
    workflowSteps,
    "Run all-agent GPU, local inference, rollback, and cleanup qualification",
  );
  requireValues(errors, `${JOB_ID} qualification env`, record(qualification?.env), {
    NVIDIA_API_KEY: GUARDED_NVIDIA_API_KEY,
  });
  const secretBearingSteps = workflowSteps.filter(
    (step) => record(step.env).NVIDIA_API_KEY !== undefined,
  );
  if (secretBearingSteps.length !== 1 || secretBearingSteps[0] !== qualification) {
    errors.push(`${JOB_ID} must expose NVIDIA_API_KEY only to trusted qualification code`);
  }
  requireFragments(errors, qualification, [
    '[[ "$(git rev-parse --verify HEAD)" == "$NEMOCLAW_PROTECTED_MANAGED_IMAGE_WORKFLOW_SHA" ]]',
    'OPENSHELL_BIN="$(command -v openshell)"\nexport OPENSHELL_BIN',
    "tools/e2e/live-vitest-invocation.mts run",
    `--test-path ${LIVE_TEST_PATH}`,
  ]);
  if (text(qualification?.run).includes(".candidate-runtime")) {
    errors.push(`${JOB_ID} trusted qualification must not execute candidate checkout paths`);
  }

  const cleanup = requireStep(errors, workflowSteps, "Remove isolated protected runtime registry");
  if (cleanup?.if !== "always()") errors.push(`${JOB_ID} registry cleanup must always run`);
  requireFragments(errors, cleanup, [
    "io.nvidia.nemoclaw.managed-image.cohort",
    '[[ "$owner" == "$NEMOCLAW_PROTECTED_MANAGED_IMAGE_COHORT" ]]',
    'docker rm -f "$NEMOCLAW_PROTECTED_REGISTRY_NAME"',
    "http://127.0.0.1:5000/v2/",
  ]);

  const upload = requireStep(
    errors,
    workflowSteps,
    "Upload protected managed-image runtime artifacts",
  );
  if (upload?.if !== "always()") errors.push(`${JOB_ID} artifact upload must always run`);
  requireValues(errors, `${JOB_ID} artifact upload`, record(upload?.with), {
    name: "e2e-managed-image-protected-runtime",
    path: "e2e-artifacts/live/managed-image-protected-runtime/",
  });
  requireStep(errors, workflowSteps, "Clean up Docker auth");
  for (const [name, minutes] of [
    ["Remove isolated protected runtime registry", 2],
    ["Restore trusted OpenShell sources", 1],
    ["Upload protected managed-image runtime artifacts", 4],
    ["Clean up Docker auth", 1],
  ] as const) {
    const step = workflowSteps.find((candidate) => candidate.name === name);
    if (step?.["timeout-minutes"] !== minutes) {
      errors.push(`${JOB_ID} step '${name}' must fit its ${minutes} minute finalization budget`);
    }
  }
  requireOrderedSteps(errors, workflowSteps, [
    "Validate protected runtime exact-head dispatch",
    "Checkout trusted protected runtime qualification",
    "Checkout exact protected runtime candidate source",
    "Reuse or refresh reviewed audit evidence before the offline build",
    "Download exact protected runtime build cache",
    "Prepare E2E workspace",
    "Validate protected runtime activation contract",
    "Bind reviewed candidate OpenShell runtime",
    "Verify reviewed candidate OpenShell runtime before consumption",
    "Download reviewed OpenShell SDK archive",
    "Install reviewed OpenShell SDK from trusted controller",
    "Build trusted CLI with reviewed OpenShell runtime",
    "Resolve reviewed Hermes runtime base image",
    "Resolve digest-pinned amd64 runtime base images",
    "Start isolated protected runtime registry",
    "Build exact all-agent protected runtime images",
    "Install OpenShell CLI",
    "Verify reviewed candidate OpenShell runtime",
    "Run all-agent GPU, local inference, rollback, and cleanup qualification",
    "Remove isolated protected runtime registry",
    "Restore trusted OpenShell sources",
    "Upload protected managed-image runtime artifacts",
    "Clean up Docker auth",
  ]);

  return errors;
}
