// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { validateDgxStationDispatchBoundary } from "./dgx-station-workflow-boundary.mts";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";
import {
  PRE_CANDIDATE_WORKFLOW_ENV,
  PRE_CANDIDATE_STEP_ENV,
  PRE_CANDIDATE_STEP_CONDITIONS,
  PRE_CANDIDATE_STEP_SHELLS,
} from "./pre-candidate-workflow-contract.mts";
import {
  CREDENTIAL_FREE_TEST_TAG,
  discoverCredentialFreeTests,
  SHARED_E2E_JOB_ID,
} from "./credential-free-tests.mts";
import {
  type HermesDashboardWorkflow,
  validateHermesDashboardWorkflow,
} from "./hermes-dashboard-workflow-boundary.mts";
import { validateHermesGpuStartupWorkflow } from "./hermes-gpu-startup-workflow-boundary.mts";
import { HERMES_ACP_E2E_OWNING_PATHS } from "./hermes-acp-owning-paths.mts";
import {
  HERMES_TIMEOUT_CONTRACTS,
  HERMES_TIMEOUT_HEADROOM_MAX_MINUTES,
  HERMES_TIMEOUT_HEADROOM_MINUTES,
} from "./hermes-timeout-contract.mts";
import { validateManagedImageMultiarchWorkflow } from "./managed-image-multiarch-workflow-boundary.mts";
import { validateManagedImageProtectedRuntimeWorkflow } from "./managed-image-protected-runtime-workflow-boundary.mts";
import {
  type OpenShellGatewayAuthContractWorkflow,
  validateOpenShellGatewayAuthContractWorkflow,
} from "./openshell-gateway-auth-contract-workflow-boundary.mts";
import {
  type OperationsWorkflow,
  MANUAL_PR_CANCEL_IN_PROGRESS,
  validateE2eOperationsWorkflow,
} from "./operations-workflow-boundary.mts";
import { validateRunnerComparisonWorkflowBoundary } from "./runner-comparison-workflow-boundary.mts";
import { normalizeE2eSelectorIds } from "./selector-aliases.mts";
import {
  type E2eExecutionRow,
  validateE2eExecutionRows,
  validateE2eExecutionMetadata,
} from "./execution-coverage.mts";
import {
  E2E_RUNTIME_AGNOSTIC,
  E2E_GATEWAY_RUNTIMES as SUPPORTED_E2E_GATEWAY_RUNTIMES,
  type E2eGatewayRuntime,
  type E2eGatewayRuntimeSupport,
} from "./gateway-runtime.mts";
import { validateStandardProfileWorkflowBoundary } from "./standard-profile-workflow-boundary.mts";
import {
  isReviewedOpenShellSdkInstallStep,
  REVIEWED_OPEN_SHELL_SDK_INSTALL_STEP,
  validateReviewedOpenShellSdkInstallAction,
} from "./reviewed-openshell-sdk-install-workflow-boundary.mts";
import {
  validateTrustedHermesSwapHelperSource,
  validateTrustedHermesSwapWorkflow,
} from "./trusted-hermes-swap-workflow-boundary.mts";
import {
  E2E_ACTION_PROVENANCE,
  UPLOAD_E2E_ARTIFACTS_ACTION,
  validatePortableHermesCliArtifactRestoreAction,
  validateUploadE2eArtifactsWorkflowBoundary,
} from "./upload-e2e-artifacts-workflow-boundary.mts";
import { validateE2eWorkspaceBootstrapBoundary } from "./workspace-bootstrap-workflow-boundary.mts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_E2E_WORKFLOW_PATH = join(REPO_ROOT, ".github", "workflows", "e2e.yaml");
const DEFAULT_LIVE_VITEST_INVOCATION_PATH = join(
  REPO_ROOT,
  "tools",
  "e2e",
  "live-vitest-invocation.mts",
);
const DEFAULT_DOCKER_HUB_AUTH_ACTION_PATH = join(
  REPO_ROOT,
  ".github",
  "actions",
  "docker-auth-setup",
  "action.yaml",
);
const DEFAULT_DOCKER_HUB_AUTH_SCRIPT_PATH = join(
  REPO_ROOT,
  ".github",
  "scripts",
  "docker-auth-setup.sh",
);
const DEFAULT_DOCKER_HUB_CLEANUP_ACTION_PATH = join(
  REPO_ROOT,
  ".github",
  "actions",
  "docker-auth-cleanup",
  "action.yaml",
);
const DEFAULT_DOCKER_HUB_CLEANUP_SCRIPT_PATH = join(
  REPO_ROOT,
  ".github",
  "scripts",
  "docker-auth-cleanup.sh",
);
const DEFAULT_HOST_DEPENDENCY_ACTION_PATH = join(
  REPO_ROOT,
  ".github",
  "actions",
  "host-dependency-setup",
  "action.yaml",
);
const DEFAULT_NATIVE_PODMAN_SETUP_ACTION_PATH = join(
  REPO_ROOT,
  ".github",
  "actions",
  "setup-native-podman-e2e",
  "action.yaml",
);
const DEFAULT_NATIVE_PODMAN_RESTORE_ACTION_PATH = join(
  REPO_ROOT,
  ".github",
  "actions",
  "restore-native-podman-e2e",
  "action.yaml",
);
const DEFAULT_HOST_DEPENDENCY_SCRIPT_PATH = join(
  REPO_ROOT,
  ".github",
  "scripts",
  "host-dependency-setup.sh",
);
const REVIEWED_HERMES_PLATFORM_ACTION = "./.github/actions/resolve-reviewed-hermes-platform";
const TRUSTED_MULTIARCH_HERMES_PLATFORM_ACTION =
  "./.trusted-hermes-resolver/.github/actions/resolve-reviewed-hermes-platform";

type WorkflowRecord = Record<string, unknown>;
type WorkflowStep = WorkflowRecord & {
  name?: string;
  run?: string;
  uses?: string;
  with?: WorkflowRecord;
};

export interface FreeStandingJobsInventory {
  allowedJobs: string[];
  workflowJobs: string[];
  explicitOnlyJobs: string[];
  freeStandingTargets: string[];
  targetToJob: Map<string, string>;
  liveTestToJobs: Map<string, string[]>;
  coverageRows: E2eExecutionRow[];
  gatewayRuntimesByJob: Map<string, E2eGatewayRuntimeSupport>;
  gatewayRuntimesByCoverageRow: Map<string, E2eGatewayRuntimeSupport>;
}

export interface FocusedE2eJob {
  id: string;
  matchedFiles: string[];
}

export interface StagingBrevLaunchableDispatchEvaluation {
  runLaunchableE2e: boolean;
}

type CachedFreeStandingJobsInventory = {
  mtimeMs: number;
  size: number;
  inventory: FreeStandingJobsInventory;
};

const SELECTOR_PATTERN = /^[A-Za-z0-9_-]+(,[A-Za-z0-9_-]+)*$/;
const SELECTOR_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const LIVE_TEST_FILE_PATTERN = /test\/e2e\/live\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.test\.ts/g;
const FREE_STANDING_JOB_MARKER = "E2E_JOB";
const FREE_STANDING_TARGET_MARKER = "E2E_TARGET_ID";
const FREE_STANDING_DEFAULT_ENABLED_MARKER = "E2E_DEFAULT_ENABLED";
const GATEWAY_RUNTIMES_MARKER = "E2E_GATEWAY_RUNTIMES";
const AGENT_RUNTIME_MARKER = "E2E_AGENT_RUNTIME";
const OUTCOME_MARKER = "E2E_OBSERVABLE_OUTCOME";
const ENVIRONMENT_MARKER = "E2E_ENVIRONMENT_OR_INFERENCE_ENDPOINT";
const UNRESOLVED_MARKER = "E2E_UNRESOLVED_REASON";
const COVERAGE_MATRIX_KEYS = [
  "agent_runtime",
  "observable_outcome",
  "environment_or_inference_endpoint",
  "unresolved_reason",
  "coverage_variant",
] as const;
const COVERAGE_GATEWAY_RUNTIMES_KEY = "gateway_runtimes";
const STAGING_BREV_JOB_ID = "staging-brev-launchable";
const STAGING_BREV_IDENTITY_JOB_ID = "staging-brev-launchable-identity";
const STAGING_BREV_JOB_IDS = new Set([STAGING_BREV_JOB_ID, STAGING_BREV_IDENTITY_JOB_ID]);
const COMMON_SECRET_ENV_NAMES = [
  "NVIDIA_API_KEY",
  "NVIDIA_INFERENCE_API_KEY",
  "DOCKERHUB_USERNAME",
  "DOCKERHUB_TOKEN",
  "GITHUB_TOKEN",
];
const FREE_STANDING_SELECTOR_SPECIAL_CASES = new Set([
  "llama-cpp-dgx-spark-qualification",
  "dgx-station-express",
  "hermes-e2e",
  "hermes-gpu-startup",
  "jetson-nvmap-gpu",
  "managed-image-multiarch-startup",
  "managed-image-protected-runtime",
  "openshell-credential-generation-window",
  "portable-hermes-finalization",
  "staging-brev-launchable",
  "staging-brev-launchable-identity",
]);
const ADAPTER_MANAGED_INFERENCE_JOBS = new Set(["hermes-e2e"]);
const NO_IMAGE_E2E_JOBS = new Set([
  "llama-cpp-dgx-spark-qualification",
  "dgx-station-express",
  "external-gateway-health",
  "staging-brev-launchable",
  "staging-brev-launchable-identity",
  SHARED_E2E_JOB_ID,
]);
const DOCKER_HUB_AUTH_STEP = "Authenticate to Docker Hub";
const DOCKER_HUB_CLEANUP_STEP = "Clean up Docker auth";
const DOCKER_HUB_CLEANUP_RUN = "bash .github/scripts/docker-auth-cleanup.sh";
const DOCKER_HUB_AUTH_PROVENANCE = E2E_ACTION_PROVENANCE.dockerAuth;
const DOCKER_HUB_CLEANUP_PROVENANCE = E2E_ACTION_PROVENANCE.dockerCleanup;
const DOCKER_HUB_AUTH_USES = DOCKER_HUB_AUTH_PROVENANCE.reference;
const HOST_DEPENDENCY_ACTION_PROVENANCE = E2E_ACTION_PROVENANCE.hostDependencies;
const HOST_DEPENDENCY_ACTION_USES = HOST_DEPENDENCY_ACTION_PROVENANCE.reference;
const DOCKER_HUB_CLEANUP_KEYS = ["if", "name", "run", "shell"];
// The general E2E workflow runs on push/manual dispatch. Its event set is
// intentionally distinct from the reusable image workflow's push/manual boundary.
const TRUSTED_DOCKER_HUB_PREDICATE =
  "github.repository == 'NVIDIA/NemoClaw' && (github.event_name == 'workflow_dispatch' || (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0')) && (inputs.checkout_sha == '' || needs.generate-matrix.outputs.e2e_credentials_allowed == 'true')";
const GUARDED_DOCKER_HUB_AUTH_REQUIRED = `\${{ ${TRUSTED_DOCKER_HUB_PREDICATE} && '1' || '0' }}`;
const GUARDED_DOCKER_HUB_USERNAME = `\${{ ${TRUSTED_DOCKER_HUB_PREDICATE} && secrets.DOCKERHUB_USERNAME || '' }}`;
const GUARDED_DOCKER_HUB_TOKEN = `\${{ ${TRUSTED_DOCKER_HUB_PREDICATE} && secrets.DOCKERHUB_TOKEN || '' }}`;
const GUARDED_HERMES_E2E_INFERENCE_KEY = `\${{ github.repository == 'NVIDIA/NemoClaw' && github.event_name == 'workflow_dispatch' && (inputs.checkout_sha == '' || needs.generate-matrix.outputs.e2e_credentials_allowed == 'true') && (inputs.inference_mode || 'mock') != 'mock' && secrets.NVIDIA_INFERENCE_API_KEY || '' }}`;
const GUARDED_LIVE_E2E_INFERENCE_KEY = `\${{ github.repository == 'NVIDIA/NemoClaw' && (github.event_name == 'workflow_dispatch' || (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0')) && (inputs.checkout_sha == '' || needs.generate-matrix.outputs.e2e_credentials_allowed == 'true') && secrets.NVIDIA_INFERENCE_API_KEY || '' }}`;
const RUNNER_ROUTING_OUTPUT = "${{ steps.runner_routing.outputs.runner_routing }}";
const RUNNER_ROUTING_STEP_NAME = "Build trusted larger-runner routing";
const RUNNER_ROUTING_SCRIPT = [
  "set -euo pipefail",
  'larger_runner="ubuntu-latest"',
  'if [[ "${REPOSITORY}" == "NVIDIA/NemoClaw" && ( "${REF}" == "refs/heads/main" || "${REF}" == "refs/heads/v0" ) && -z "${CHECKOUT_SHA}" && -n "${LARGER_RUNNER_LABEL}" ]]; then',
  '  if [[ ! "${LARGER_RUNNER_LABEL}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]]; then',
  '    echo "::error::E2E_LARGER_RUNNER_LABEL must be a 1-64 character workflow label using letters, digits, dots, underscores, or hyphens" >&2',
  "    exit 1",
  "  fi",
  '  larger_runner="${LARGER_RUNNER_LABEL}"',
  "fi",
  'runner_routing="$(jq -cn --arg standard "ubuntu-latest" --arg larger "${larger_runner}" \'{"channels-stop-start-hermes":$larger,"common-egress-agent":$larger,"hermes-discord":$larger,"hermes-e2e":$larger,"hermes-inference-switch":$larger,"mcp-bridge-deepagents":$larger,"mcp-bridge-hermes":$larger,"mcp-bridge-openclaw":$standard,"security-posture-hermes":$larger}\')"',
  'printf \'runner_routing=%s\\n\' "${runner_routing}" >> "${GITHUB_OUTPUT}"',
].join("\n");
const ROUTED_JOB_RUNNER_EXPRESSIONS = {
  "hermes-e2e": "${{ fromJSON(needs.generate-matrix.outputs.runner_routing)['hermes-e2e'] }}",
} as const;
const MATRIX_ROUTED_JOB_RUNNER_EXPRESSIONS = {
  "mcp-bridge":
    "${{ fromJSON(needs.generate-matrix.outputs.runner_routing)[format('mcp-bridge-{0}', matrix.agent)] }}",
} as const;
const CATALOGUE_ROUTED_JOB_NAMES = [
  "catalogue-standard",
  "catalogue-nvidia-api",
  "catalogue-nvidia-inference",
  "catalogue-hosted-inference",
  "catalogue-github-read",
] as const;
const CATALOGUE_RUNNER_EXPRESSION =
  "${{ matrix.runner_key != '' && fromJSON(needs.generate-matrix.outputs.runner_routing)[matrix.runner_key] || matrix.runner }}";

const ROUTED_JOB_NAMES = new Set([
  ...Object.keys(ROUTED_JOB_RUNNER_EXPRESSIONS),
  ...Object.keys(MATRIX_ROUTED_JOB_RUNNER_EXPRESSIONS),
  ...CATALOGUE_ROUTED_JOB_NAMES,
]);

function asRecord(value: unknown): WorkflowRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as WorkflowRecord)
    : {};
}

export function validateDockerHubAuthAction(
  actionPath = DEFAULT_DOCKER_HUB_AUTH_ACTION_PATH,
  scriptPath = DEFAULT_DOCKER_HUB_AUTH_SCRIPT_PATH,
): string[] {
  const actionSource = readFileSync(actionPath, "utf8");
  const scriptSource = readFileSync(scriptPath, "utf8");
  const errors: string[] = [];

  if (
    createHash("sha256").update(actionSource).digest("hex") !==
    DOCKER_HUB_AUTH_PROVENANCE.actionSha256
  ) {
    errors.push(
      "docker-auth-setup action content must match the action reviewed at its immutable commit pin",
    );
  }
  if (
    createHash("sha256").update(scriptSource).digest("hex") !==
    DOCKER_HUB_AUTH_PROVENANCE.scriptSha256
  ) {
    errors.push(
      "docker-auth-setup script content must match the helper reviewed at its immutable commit pin",
    );
  }

  const expectedAction = {
    name: "docker-auth-setup",
    description: "Authenticate to Docker Hub from an isolated per-job Docker config, fail closed.",
    inputs: {
      "auth-required": {
        description: "Whether trusted Docker Hub credentials are present for this run.",
        required: true,
      },
      username: {
        description: "Docker Hub username; only populated for trusted runs.",
        required: false,
        default: "",
      },
      token: {
        description: "Docker Hub token; only populated for trusted runs.",
        required: false,
        default: "",
      },
    },
    runs: {
      using: "composite",
      steps: [
        {
          name: "Authenticate to Docker Hub",
          shell: "bash",
          env: {
            DOCKERHUB_AUTH_REQUIRED: "${{ inputs.auth-required }}",
            DOCKERHUB_USERNAME: "${{ inputs.username }}",
            DOCKERHUB_TOKEN: "${{ inputs.token }}",
          },
          run: 'bash "${{ github.action_path }}/../../scripts/docker-auth-setup.sh"',
        },
      ],
    },
  };
  if (!isDeepStrictEqual(asRecord(YAML.parse(actionSource)), expectedAction)) {
    errors.push(
      "docker-auth-setup action must preserve its exact three-input environment mapping and pinned helper invocation",
    );
  }

  return errors;
}

export function validateDockerHubCleanupAction(
  actionPath = DEFAULT_DOCKER_HUB_CLEANUP_ACTION_PATH,
  scriptPath = DEFAULT_DOCKER_HUB_CLEANUP_SCRIPT_PATH,
): string[] {
  const actionSource = readFileSync(actionPath, "utf8");
  const scriptSource = readFileSync(scriptPath, "utf8");
  const errors: string[] = [];

  if (
    createHash("sha256").update(actionSource).digest("hex") !==
    DOCKER_HUB_CLEANUP_PROVENANCE.actionSha256
  ) {
    errors.push("docker-auth-cleanup action content must match the pinned commit");
  }
  if (
    createHash("sha256").update(scriptSource).digest("hex") !==
    DOCKER_HUB_CLEANUP_PROVENANCE.scriptSha256
  ) {
    errors.push("docker-auth-cleanup script content must match the pinned commit");
  }

  const expectedAction = {
    name: "docker-auth-cleanup",
    description: "Remove isolated Docker Hub credentials with validated path checks.",
    runs: {
      using: "composite",
      steps: [
        {
          name: "Clean up Docker auth",
          shell: "bash",
          run: 'bash "${{ github.action_path }}/../../scripts/docker-auth-cleanup.sh"',
        },
      ],
    },
  };
  if (!isDeepStrictEqual(asRecord(YAML.parse(actionSource)), expectedAction)) {
    errors.push("docker-auth-cleanup action must invoke the helper through github.action_path");
  }

  return errors;
}

export function validateHostDependencyAction(
  actionPath = DEFAULT_HOST_DEPENDENCY_ACTION_PATH,
  scriptPath = DEFAULT_HOST_DEPENDENCY_SCRIPT_PATH,
): string[] {
  const actionSource = readFileSync(actionPath, "utf8");
  const scriptSource = readFileSync(scriptPath, "utf8");
  const errors: string[] = [];

  if (
    createHash("sha256").update(actionSource).digest("hex") !==
    HOST_DEPENDENCY_ACTION_PROVENANCE.actionSha256
  ) {
    errors.push(
      "host-dependency-setup action content must match the action reviewed at its immutable commit pin",
    );
  }
  if (
    createHash("sha256").update(scriptSource).digest("hex") !==
    HOST_DEPENDENCY_ACTION_PROVENANCE.scriptSha256
  ) {
    errors.push(
      "host-dependency-setup script content must match the helper reviewed at its immutable commit pin",
    );
  }

  const expectedAction = {
    name: "host-dependency-setup",
    description:
      "Install reviewed apt host dependencies with bounded retries from a trusted pinned action.",
    inputs: {
      packages: {
        description: "Space-separated apt packages from the reviewed host dependency allowlist.",
        required: true,
      },
    },
    runs: {
      using: "composite",
      steps: [
        {
          name: "Install host dependencies",
          shell: "bash",
          env: {
            HOST_DEPENDENCY_PACKAGES: "${{ inputs.packages }}",
          },
          run: 'bash "${{ github.action_path }}/../../scripts/host-dependency-setup.sh"',
        },
      ],
    },
  };
  if (!isDeepStrictEqual(asRecord(YAML.parse(actionSource)), expectedAction)) {
    errors.push(
      "host-dependency-setup action must preserve its exact single-input package mapping and pinned helper invocation",
    );
  }

  return errors;
}

function collectLiveTestFiles(value: unknown): string[] {
  if (typeof value === "string") return value.match(LIVE_TEST_FILE_PATTERN) ?? [];
  if (Array.isArray(value)) return value.flatMap(collectLiveTestFiles);
  if (!value || typeof value !== "object") return [];
  return Object.values(value).flatMap(collectLiveTestFiles);
}

function addMapValue(map: Map<string, string[]>, key: string, value: string): void {
  const values = map.get(key) ?? [];
  if (!values.includes(value)) values.push(value);
  map.set(key, values);
}

function cloneStringArrayMap(map: ReadonlyMap<string, readonly string[]>): Map<string, string[]> {
  return new Map([...map].map(([key, values]) => [key, [...values]]));
}

function findDuplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates].sort();
}

function gatewayRuntimeSupport(value: unknown): E2eGatewayRuntimeSupport | undefined {
  const declaration = stringValue(value);
  if (declaration === E2E_RUNTIME_AGNOSTIC) return E2E_RUNTIME_AGNOSTIC;
  const runtimes = declaration.split(",");
  return runtimes.length > 0 &&
    new Set(runtimes).size === runtimes.length &&
    runtimes.every((runtime) =>
      SUPPORTED_E2E_GATEWAY_RUNTIMES.includes(runtime as E2eGatewayRuntime),
    )
    ? (runtimes as E2eGatewayRuntime[])
    : undefined;
}

function scenarioCoverageCandidates(
  matrix: WorkflowRecord,
  jobGatewayRuntimes: E2eGatewayRuntimeSupport,
): WorkflowRecord[] {
  if (!Array.isArray(matrix.scenario) || jobGatewayRuntimes === E2E_RUNTIME_AGNOSTIC) return [];
  const scenarios = matrix.scenario.map(stringValue).filter(Boolean);
  if (scenarios.length !== matrix.scenario.length || new Set(scenarios).size !== scenarios.length) {
    return [];
  }
  const exclusions = Array.isArray(matrix.exclude) ? matrix.exclude.map(asRecord) : [];
  return scenarios.map((scenario) => ({
    coverage_variant: scenario,
    gateway_runtimes: jobGatewayRuntimes
      .filter(
        (runtime) =>
          !exclusions.some(
            (entry) => entry.scenario === scenario && entry.runtime_provider === runtime,
          ),
      )
      .join(","),
  }));
}

function workflowCoverageRows(
  jobId: string,
  job: WorkflowRecord,
  jobGatewayRuntimes: E2eGatewayRuntimeSupport,
): Array<{ row: E2eExecutionRow; gatewayRuntimes: E2eGatewayRuntimeSupport }> {
  const env = asRecord(job.env);
  const matrix = asRecord(asRecord(job.strategy).matrix);
  const includes = Array.isArray(matrix.include)
    ? matrix.include
        .map(asRecord)
        .filter((entry) => COVERAGE_MATRIX_KEYS.some((key) => Object.hasOwn(entry, key)))
    : [];
  const hasEnvironmentMetadata = [
    AGENT_RUNTIME_MARKER,
    OUTCOME_MARKER,
    ENVIRONMENT_MARKER,
    UNRESOLVED_MARKER,
  ].some((key) => Object.hasOwn(env, key));
  if (!hasEnvironmentMetadata && includes.length === 0) return [];

  const scenarioCandidates = scenarioCoverageCandidates(matrix, jobGatewayRuntimes);
  const candidates =
    includes.length > 0 ? includes : scenarioCandidates.length > 0 ? scenarioCandidates : [{}];
  return candidates.map((entry) => {
    const metadata = validateE2eExecutionMetadata(
      {
        agentRuntime: stringValue(entry.agent_runtime || env[AGENT_RUNTIME_MARKER]),
        observableOutcome: stringValue(entry.observable_outcome || env[OUTCOME_MARKER]),
        environmentOrInferenceEndpoint: stringValue(
          entry.environment_or_inference_endpoint || env[ENVIRONMENT_MARKER],
        ),
        unresolvedReason: stringValue(entry.unresolved_reason || env[UNRESOLVED_MARKER]),
      } as Parameters<typeof validateE2eExecutionMetadata>[0],
      `E2E workflow job ${jobId}`,
    );
    return {
      row: {
        id: jobId,
        variant: stringValue(entry.coverage_variant),
        source: STAGING_BREV_JOB_IDS.has(jobId) ? "staging" : "retained-workflow",
        ...metadata,
      },
      gatewayRuntimes:
        gatewayRuntimeSupport(entry[COVERAGE_GATEWAY_RUNTIMES_KEY]) ?? jobGatewayRuntimes,
    };
  });
}

function deriveFreeStandingJobsInventoryFromJobs(jobs: WorkflowRecord): {
  errors: string[];
  inventory: FreeStandingJobsInventory;
} {
  const errors: string[] = [];
  const allowedJobs: string[] = [];
  const workflowJobs: string[] = [];
  const explicitOnlyJobs: string[] = [];
  const freeStandingTargets: string[] = [];
  const targetToJob = new Map<string, string>();
  const liveTestToJobs = new Map<string, string[]>();
  const coverageRows: E2eExecutionRow[] = [];
  const gatewayRuntimesByJob = new Map<string, E2eGatewayRuntimeSupport>();
  const gatewayRuntimesByCoverageRow = new Map<string, E2eGatewayRuntimeSupport>();

  for (const [jobId, rawJob] of Object.entries(jobs)) {
    const job = asRecord(rawJob);
    const env = asRecord(job.env);
    if (jobId === SHARED_E2E_JOB_ID) continue;
    const hasJobMarker = Object.hasOwn(env, FREE_STANDING_JOB_MARKER);
    const hasTargetMarker = Object.hasOwn(env, FREE_STANDING_TARGET_MARKER);
    if (!hasJobMarker && !hasTargetMarker) continue;

    if (!SELECTOR_ID_PATTERN.test(jobId)) {
      errors.push(`free-standing workflow metadata contains invalid job id: ${jobId}`);
    }
    if (!hasJobMarker) {
      errors.push(
        `${jobId} job ${FREE_STANDING_TARGET_MARKER} requires ${FREE_STANDING_JOB_MARKER}`,
      );
      continue;
    }
    if (env[FREE_STANDING_JOB_MARKER] !== "1") {
      errors.push(`${jobId} job ${FREE_STANDING_JOB_MARKER} must be "1"`);
      continue;
    }

    allowedJobs.push(jobId);
    workflowJobs.push(jobId);
    const gatewayRuntimes =
      gatewayRuntimeSupport(env[GATEWAY_RUNTIMES_MARKER]) ?? E2E_RUNTIME_AGNOSTIC;
    if (gatewayRuntimes === undefined) {
      errors.push(`${jobId} job ${GATEWAY_RUNTIMES_MARKER} is invalid`);
    } else {
      gatewayRuntimesByJob.set(jobId, gatewayRuntimes);
      try {
        for (const declaration of workflowCoverageRows(jobId, job, gatewayRuntimes)) {
          coverageRows.push(declaration.row);
          gatewayRuntimesByCoverageRow.set(
            `${declaration.row.id}:${declaration.row.variant}`,
            declaration.gatewayRuntimes,
          );
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    for (const file of collectLiveTestFiles(rawJob)) addMapValue(liveTestToJobs, file, jobId);
    if (Object.hasOwn(env, FREE_STANDING_DEFAULT_ENABLED_MARKER)) {
      if (env[FREE_STANDING_DEFAULT_ENABLED_MARKER] !== "0") {
        errors.push(`${jobId} job ${FREE_STANDING_DEFAULT_ENABLED_MARKER} must be "0" when set`);
      } else {
        explicitOnlyJobs.push(jobId);
      }
    }
    if (!hasTargetMarker) continue;

    const target = env[FREE_STANDING_TARGET_MARKER];
    if (typeof target !== "string" || !SELECTOR_ID_PATTERN.test(target)) {
      errors.push(`${jobId} job ${FREE_STANDING_TARGET_MARKER} must be a selector id`);
      continue;
    }
    freeStandingTargets.push(target);
    targetToJob.set(target, jobId);
  }

  if (Object.hasOwn(jobs, SHARED_E2E_JOB_ID)) {
    workflowJobs.push(SHARED_E2E_JOB_ID);
    try {
      for (const row of discoverCredentialFreeTests()) {
        allowedJobs.push(row.id);
        freeStandingTargets.push(row.id);
        targetToJob.set(row.id, SHARED_E2E_JOB_ID);
        addMapValue(liveTestToJobs, row.file, row.id);
      }
    } catch (error) {
      errors.push(
        `credential-free test discovery failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (allowedJobs.length === 0) {
    errors.push("free-standing workflow metadata must declare at least one job");
  }
  for (const duplicate of findDuplicates(allowedJobs)) {
    errors.push(`free-standing workflow metadata repeats job id: ${duplicate}`);
  }
  for (const duplicate of findDuplicates(workflowJobs)) {
    errors.push(`free-standing workflow metadata repeats workflow job id: ${duplicate}`);
  }
  for (const duplicate of findDuplicates(freeStandingTargets)) {
    errors.push(`free-standing workflow metadata repeats target id: ${duplicate}`);
  }
  for (const jobId of workflowJobs) {
    if (jobId !== SHARED_E2E_JOB_ID && !coverageRows.some((row) => row.id === jobId)) {
      errors.push(`${jobId} job requires execution coverage metadata`);
    }
  }
  if (
    Object.hasOwn(jobs, STAGING_BREV_JOB_ID) &&
    !coverageRows.some((row) => row.source === "staging")
  ) {
    errors.push(`${STAGING_BREV_JOB_ID} job requires execution coverage metadata`);
  }
  try {
    validateE2eExecutionRows(coverageRows);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  return {
    errors,
    inventory: {
      allowedJobs,
      workflowJobs,
      explicitOnlyJobs,
      freeStandingTargets,
      targetToJob,
      coverageRows,
      gatewayRuntimesByJob,
      gatewayRuntimesByCoverageRow,
      liveTestToJobs: new Map(
        [...liveTestToJobs]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([file, jobs]) => [
            file,
            [...jobs].sort((left, right) => left.localeCompare(right)),
          ]),
      ),
    },
  };
}

const freeStandingJobsInventoryCache = new Map<string, CachedFreeStandingJobsInventory>();

function readWorkflowRecord(workflowPath: string): WorkflowRecord {
  return asRecord(YAML.parse(readFileSync(workflowPath, "utf-8")));
}

function cloneFreeStandingJobsInventory(
  inventory: FreeStandingJobsInventory,
): FreeStandingJobsInventory {
  return {
    allowedJobs: [...inventory.allowedJobs],
    workflowJobs: [...inventory.workflowJobs],
    explicitOnlyJobs: [...inventory.explicitOnlyJobs],
    freeStandingTargets: [...inventory.freeStandingTargets],
    targetToJob: new Map(inventory.targetToJob),
    coverageRows: inventory.coverageRows.map((row) => ({ ...row })),
    gatewayRuntimesByJob: new Map(
      [...inventory.gatewayRuntimesByJob].map(([job, runtimes]) => [
        job,
        runtimes === E2E_RUNTIME_AGNOSTIC ? runtimes : [...runtimes],
      ]),
    ),
    gatewayRuntimesByCoverageRow: new Map(
      [...inventory.gatewayRuntimesByCoverageRow].map(([key, runtimes]) => [
        key,
        runtimes === E2E_RUNTIME_AGNOSTIC ? runtimes : [...runtimes],
      ]),
    ),
    liveTestToJobs: cloneStringArrayMap(inventory.liveTestToJobs),
  };
}

export function validateFreeStandingWorkflowInventory(
  workflowPath = DEFAULT_E2E_WORKFLOW_PATH,
): string[] {
  const workflow = readWorkflowRecord(workflowPath);
  return deriveFreeStandingJobsInventoryFromJobs(asRecord(workflow.jobs)).errors;
}

export function readFreeStandingJobsInventory(
  workflowPath = DEFAULT_E2E_WORKFLOW_PATH,
): FreeStandingJobsInventory {
  const stats = statSync(workflowPath);
  const cached = freeStandingJobsInventoryCache.get(workflowPath);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cloneFreeStandingJobsInventory(cached.inventory);
  }

  const workflow = readWorkflowRecord(workflowPath);
  const { errors, inventory } = deriveFreeStandingJobsInventoryFromJobs(asRecord(workflow.jobs));
  if (errors.length > 0) {
    throw new Error(`Invalid free-standing workflow inventory:\n${errors.join("\n")}`);
  }
  freeStandingJobsInventoryCache.set(workflowPath, {
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    inventory: cloneFreeStandingJobsInventory(inventory),
  });
  return inventory;
}

const LIVE_E2E_OWNING_FILE_JOBS = new Map<string, readonly string[]>([
  ...HERMES_ACP_E2E_OWNING_PATHS.map((file) => [file, ["hermes-e2e"]] as const),
  ["test/e2e/lib/fake-wechat-api.mts", ["messaging-providers"]],
  ["test/e2e/live/hermes-gpu-startup-proof.ts", ["hermes-gpu-startup"]],
  ["test/helpers/openshell-gateway-start-output.ts", ["hermes-gpu-startup"]],
  ["test/helpers/openshell-components.ts", ["mcp-bridge"]],
  ["test/e2e/live/mcp-bridge-servers.ts", ["mcp-bridge"]],
  ["test/e2e/live/openclaw-stopped-recovery.ts", ["mcp-bridge"]],
  ["test/e2e/live/openshell-driver-config-test-wrapper.ts", ["mcp-bridge"]],
]);

export function focusedE2eJobsForChangedFiles(
  changedFiles: readonly string[],
  inventory: FreeStandingJobsInventory = readFreeStandingJobsInventory(),
): FocusedE2eJob[] {
  const matchedFilesByJob = new Map<string, string[]>();
  for (const file of [...new Set(changedFiles)].sort((left, right) => left.localeCompare(right))) {
    for (const job of inventory.liveTestToJobs.get(file) ?? []) {
      addMapValue(matchedFilesByJob, job, file);
    }
    for (const job of LIVE_E2E_OWNING_FILE_JOBS.get(file) ?? []) {
      if (inventory.allowedJobs.includes(job)) addMapValue(matchedFilesByJob, job, file);
    }
  }
  return [...matchedFilesByJob]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, matchedFiles]) => ({ id, matchedFiles }));
}

export interface WorkflowDispatchSelectorEvaluation {
  valid: boolean;
  errors: string[];
  selectedFreeStandingJobs: string[];
  registryTargets: string[];
  liveTargetsRun: boolean;
}

function isNativePodmanStagingReference(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const [owner, repository, ...actionPath] =
    E2E_ACTION_PROVENANCE.stageNativePodmanToolchains.reference.split("@")[0].split("/");
  const expectedPath = actionPath.join("/");
  if (value.startsWith("./") || value.startsWith("$/")) {
    return posix.normalize(value.slice(2)).replace(/\/$/, "") === expectedPath;
  }
  const [candidateOwner, candidateRepository, ...candidatePath] = value.split("@")[0].split("/");
  return (
    candidateOwner?.toLowerCase() === owner.toLowerCase() &&
    candidateRepository?.toLowerCase() === repository.toLowerCase() &&
    posix.normalize(candidatePath.join("/")).replace(/\/$/, "") === expectedPath
  );
}

function asSteps(value: unknown): WorkflowStep[] {
  return Array.isArray(value)
    ? (value.filter((entry) => asRecord(entry) === entry) as WorkflowStep[])
    : [];
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function extractCallArguments(script: string, callStart: number): string {
  const openIndex = script.indexOf("(", callStart);
  if (openIndex < 0) return "";
  let depth = 0;
  for (let index = openIndex; index < script.length; index += 1) {
    if (script[index] === "(") depth += 1;
    else if (script[index] === ")") {
      depth -= 1;
      if (depth === 0) return script.slice(openIndex + 1, index);
    }
  }
  return script.slice(openIndex + 1);
}

function splitSelector(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function evaluateE2eWorkflowDispatchSelectors(input: {
  jobs?: string;
  targets?: string;
}): WorkflowDispatchSelectorEvaluation {
  const inventory = readFreeStandingJobsInventory();
  const freeStandingJobIds = inventory.allowedJobs;
  const freeStandingTargetToJob = inventory.targetToJob;
  const jobs = input.jobs ?? "";
  const targets = input.targets ?? "";
  const errors: string[] = [];
  const jobsMatchSelectorPattern = !jobs || SELECTOR_PATTERN.test(jobs);
  const normalizedJobs = jobsMatchSelectorPattern
    ? normalizeE2eSelectorIds(splitSelector(jobs))
    : [];

  if (targets && !SELECTOR_PATTERN.test(targets)) {
    errors.push("Invalid target input");
  }
  if (!jobsMatchSelectorPattern) {
    errors.push("Invalid jobs input");
  }
  for (const job of normalizedJobs) {
    if (!freeStandingJobIds.includes(job)) {
      errors.push(`Unknown free-standing E2E job: ${job}`);
    }
  }

  if (errors.length > 0) {
    return {
      valid: false,
      errors,
      selectedFreeStandingJobs: [],
      registryTargets: [],
      liveTargetsRun: false,
    };
  }

  if (!jobs && !targets) {
    return {
      valid: true,
      errors: [],
      selectedFreeStandingJobs: freeStandingJobIds
        .filter((job) => !inventory.explicitOnlyJobs.includes(job))
        .sort(),
      registryTargets: [],
      liveTargetsRun: true,
    };
  }

  const selectedFreeStandingJobs = new Set(normalizedJobs);
  const registryTargets: string[] = [];
  for (const target of normalizeE2eSelectorIds(splitSelector(targets))) {
    const job = freeStandingTargetToJob.get(target);
    if (job) selectedFreeStandingJobs.add(target);
    else registryTargets.push(target);
  }

  return {
    valid: true,
    errors: [],
    selectedFreeStandingJobs: [...selectedFreeStandingJobs].sort(),
    registryTargets,
    liveTargetsRun: registryTargets.length > 0,
  };
}

export function evaluateStagingBrevLaunchableDispatch(input: {
  eventName: "push" | "workflow_dispatch";
  includeStagingBrevLaunchable?: boolean;
  jobs?: string;
  targets?: string;
  trustedMain?: boolean;
}): StagingBrevLaunchableDispatchEvaluation {
  const jobs = input.jobs ?? "";
  const targets = input.targets ?? "";
  const fullDispatch =
    input.eventName === "workflow_dispatch" &&
    input.includeStagingBrevLaunchable === true &&
    jobs === "" &&
    targets === "";
  const explicitlySelected =
    input.eventName === "workflow_dispatch" && jobs === "staging-brev-launchable" && targets === "";
  const requested = fullDispatch || explicitlySelected;
  const trustedMain = input.trustedMain !== false;

  return {
    runLaunchableE2e: requested && trustedMain,
  };
}

function namedStep(steps: readonly WorkflowStep[], name: string): WorkflowStep | undefined {
  return steps.find((step) => step.name === name);
}

function requireInput(errors: string[], inputs: WorkflowRecord, name: string): WorkflowRecord {
  if (!Object.hasOwn(inputs, name)) {
    errors.push(`workflow_dispatch missing input: ${name}`);
    return {};
  }
  return asRecord(inputs[name]);
}

function requireStep(
  errors: string[],
  steps: readonly WorkflowStep[],
  name: string,
): WorkflowStep | undefined {
  const step = namedStep(steps, name);
  if (!step) errors.push(`run-target job missing step: ${name}`);
  return step;
}

function requireJobStep(
  errors: string[],
  jobName: string,
  steps: readonly WorkflowStep[],
  name: string,
): WorkflowStep | undefined {
  const step = namedStep(steps, name);
  if (!step) errors.push(`${jobName} job missing step: ${name}`);
  return step;
}

function requireRunContains(
  errors: string[],
  step: WorkflowStep | undefined,
  expected: string,
): void {
  if (!step) return;
  if (!stringValue(step.run).includes(expected)) {
    errors.push(`step '${step.name ?? "<unnamed>"}' run script must include ${expected}`);
  }
}

function requireRunFragmentBefore(
  errors: string[],
  step: WorkflowStep | undefined,
  before: string,
  after: string,
): void {
  if (!step) return;
  const run = stringValue(step.run);
  const beforeIndex = run.indexOf(before);
  const afterIndex = run.indexOf(after);
  if (beforeIndex === -1 || afterIndex === -1) return;
  if (beforeIndex > afterIndex) {
    errors.push(
      `step '${step.name ?? "<unnamed>"}' run script must include ${before} before ${after}`,
    );
  }
}

function requireRunDoesNotContain(
  errors: string[],
  step: WorkflowStep | undefined,
  forbidden: string,
): void {
  if (!step) return;
  if (stringValue(step.run).includes(forbidden)) {
    errors.push(`step '${step.name ?? "<unnamed>"}' run script must not include ${forbidden}`);
  }
}

function validateCloudOnboardDockerAbsenceBoundary(
  errors: string[],
  steps: readonly WorkflowStep[],
): void {
  const hideDockerForPodman = requireJobStep(
    errors,
    "cloud-onboard",
    steps,
    "Hide Docker CLI from native Podman public install",
  );
  const runCloudOnboard = requireJobStep(
    errors,
    "cloud-onboard",
    steps,
    "Run cloud-onboard live Vitest test",
  );
  const restoreDockerAfterPodman = requireJobStep(
    errors,
    "cloud-onboard",
    steps,
    "Restore Docker CLI after native Podman public install",
  );
  const uploadCloudOnboard = requireJobStep(
    errors,
    "cloud-onboard",
    steps,
    "Upload cloud-onboard artifacts",
  );
  if (stringValue(hideDockerForPodman?.if) !== "${{ matrix.runtime_provider == 'podman' }}") {
    errors.push("cloud-onboard Docker removal must run only for native Podman");
  }
  if (
    stringValue(restoreDockerAfterPodman?.if) !==
    "${{ always() && matrix.runtime_provider == 'podman' }}"
  ) {
    errors.push("cloud-onboard Docker restoration must always run for native Podman");
  }
  requireRunContains(errors, hideDockerForPodman, "if command -v docker >/dev/null 2>&1");
  requireRunContains(errors, hideDockerForPodman, "dockerClientAvailable: false");
  if (
    restoreDockerAfterPodman?.uses !== E2E_ACTION_PROVENANCE.restoreNativePodmanRuntime.reference ||
    !isDeepStrictEqual(asRecord(restoreDockerAfterPodman?.with), { enabled: "true" })
  ) {
    errors.push("cloud-onboard must restore Docker through the reviewed Podman cleanup action");
  }
  if (
    hideDockerForPodman &&
    runCloudOnboard &&
    uploadCloudOnboard &&
    restoreDockerAfterPodman &&
    !(
      steps.indexOf(hideDockerForPodman) < steps.indexOf(runCloudOnboard) &&
      steps.indexOf(runCloudOnboard) < steps.indexOf(uploadCloudOnboard) &&
      steps.indexOf(uploadCloudOnboard) < steps.indexOf(restoreDockerAfterPodman)
    )
  ) {
    errors.push(
      "cloud-onboard must hide Docker through the live test and artifact upload before restoring it",
    );
  }
}

function validateLargerRunnerRouting(
  errors: string[],
  jobs: WorkflowRecord,
  generateMatrix: WorkflowRecord,
  generateSteps: readonly WorkflowStep[],
  generateCheckout: WorkflowStep | undefined,
): void {
  const generateOutputs = asRecord(generateMatrix.outputs);
  if (generateOutputs.runner_routing !== RUNNER_ROUTING_OUTPUT) {
    errors.push("generate-matrix job must expose the trusted larger-runner routing output");
  }

  const routing = requireJobStep(
    errors,
    "generate-matrix",
    generateSteps,
    RUNNER_ROUTING_STEP_NAME,
  );
  if (!routing) return;
  if (routing.id !== "runner_routing") {
    errors.push("trusted larger-runner routing step must use id runner_routing");
  }
  if (routing.if !== undefined) {
    errors.push("trusted larger-runner routing step must always publish the fallback map");
  }
  if (routing.shell !== "bash") {
    errors.push("trusted larger-runner routing step must use bash");
  }
  const expectedEnv = PRE_CANDIDATE_STEP_ENV["Build trusted larger-runner routing"];
  if (!isDeepStrictEqual(asRecord(routing.env), expectedEnv)) {
    errors.push(
      "trusted larger-runner routing step must bind only the administrator label and trusted repository identity",
    );
  }
  if (stringValue(routing.run).trimEnd() !== RUNNER_ROUTING_SCRIPT) {
    errors.push(
      "trusted larger-runner routing step must preserve the exact main-only map and ubuntu-latest fallback",
    );
  }
  if (
    generateCheckout &&
    generateSteps.indexOf(routing) >= generateSteps.indexOf(generateCheckout)
  ) {
    errors.push("trusted larger-runner routing step must run before PR checkout");
  }

  for (const [jobName, expected] of Object.entries(ROUTED_JOB_RUNNER_EXPRESSIONS)) {
    if (asRecord(jobs[jobName])["runs-on"] !== expected) {
      errors.push(`${jobName} job must use the trusted larger-runner routing map`);
    }
  }
  for (const [jobName, expected] of Object.entries(MATRIX_ROUTED_JOB_RUNNER_EXPRESSIONS)) {
    if (asRecord(jobs[jobName])["runs-on"] !== expected) {
      errors.push(`${jobName} job must route each matrix entry through the trusted runner map`);
    }
  }
  for (const jobName of CATALOGUE_ROUTED_JOB_NAMES) {
    if (asRecord(asRecord(jobs[jobName]).with).runner !== CATALOGUE_RUNNER_EXPRESSION) {
      errors.push(`${jobName} job must route catalogue runners through the trusted runner map`);
    }
  }
  if (asRecord(jobs["mcp-bridge-dev"])["runs-on"] !== "ubuntu-latest") {
    errors.push("mcp-bridge-dev job must remain on ubuntu-latest");
  }

  for (const [jobName, jobValue] of Object.entries(jobs)) {
    if (
      jobName !== "generate-matrix" &&
      JSON.stringify(jobValue).includes("needs.generate-matrix.outputs.runner_routing") &&
      !ROUTED_JOB_NAMES.has(jobName)
    ) {
      errors.push(`${jobName} job must not use the larger-runner routing map`);
    }
    if (
      jobName !== "generate-matrix" &&
      JSON.stringify(jobValue).includes("vars.E2E_LARGER_RUNNER_LABEL")
    ) {
      errors.push(`${jobName} job must not consume E2E_LARGER_RUNNER_LABEL directly`);
    }
  }
  for (const step of generateSteps) {
    if (step !== routing && JSON.stringify(step).includes("vars.E2E_LARGER_RUNNER_LABEL")) {
      errors.push(
        "only the trusted larger-runner routing step may consume E2E_LARGER_RUNNER_LABEL",
      );
    }
  }
}

function requireUploadPathContains(errors: string[], uploadPath: string, expected: string): void {
  if (!uploadPath.includes(expected)) {
    errors.push(`artifact upload path must include ${expected}`);
  }
}

function requireUploadPathDoesNotContain(
  errors: string[],
  uploadPath: string,
  forbidden: string,
): void {
  if (uploadPath.includes(forbidden)) {
    errors.push(`artifact upload path must not include ${forbidden}`);
  }
}

function validateHostDependencyActionStep(
  errors: string[],
  jobName: string,
  steps: readonly WorkflowStep[],
  stepName: string,
  expectedPackages: readonly string[],
): void {
  const step = requireJobStep(errors, jobName, steps, stepName);
  if (!step) return;
  if (step.uses !== HOST_DEPENDENCY_ACTION_USES) {
    errors.push(`${jobName} host dependency setup must invoke only ${HOST_DEPENDENCY_ACTION_USES}`);
  }
  if (step.run !== undefined || step.shell !== undefined || step.env !== undefined) {
    errors.push(
      `${jobName} host dependency setup must invoke the pinned action, not an inline script`,
    );
  }
  if (step["continue-on-error"] !== undefined) {
    errors.push(`${jobName} host dependency setup must fail closed`);
  }

  const withInputs = asRecord(step.with);
  const expectedPackagesValue = expectedPackages.join(" ");
  if (withInputs.packages !== expectedPackagesValue) {
    errors.push(`${jobName} host dependency install must map only '${expectedPackagesValue}'`);
  }
  const unexpectedWith = Object.keys(withInputs).filter((name) => name !== "packages");
  if (unexpectedWith.length > 0) {
    errors.push(`${jobName} host dependency setup must expose only the packages input`);
  }
}

function requireEnvDoesNotExposeSecret(
  errors: string[],
  owner: string,
  env: WorkflowRecord,
  secretName: string,
): void {
  if (Object.hasOwn(env, secretName)) {
    errors.push(`${owner} env must not include ${secretName}`);
  }
}

function requireWorkflowDispatch(errors: string[], triggers: WorkflowRecord): WorkflowRecord {
  const workflowDispatch = asRecord(triggers.workflow_dispatch);
  if (Object.keys(workflowDispatch).length === 0)
    errors.push("workflow must support workflow_dispatch");
  return workflowDispatch;
}

function requirePushRun(errors: string[], triggers: WorkflowRecord): void {
  const push = asRecord(triggers.push);
  const branches = Array.isArray(push.branches) ? push.branches : [];
  if (!branches.includes("main")) {
    errors.push("workflow push trigger must include main");
  }
}

function rejectUnexpectedTriggers(errors: string[], triggers: WorkflowRecord): void {
  for (const unsafe of ["schedule", "pull_request", "pull_request_target"]) {
    if (Object.hasOwn(triggers, unsafe)) errors.push(`workflow must not run on ${unsafe}`);
  }
}

function requireFullShaAction(
  errors: string[],
  step: WorkflowStep | undefined,
  description: string,
): void {
  if (!step) return;
  if (!/@[0-9a-f]{40}$/i.test(stringValue(step.uses))) {
    errors.push(`${description} action must be pinned to a full commit SHA`);
  }
}

function isReviewedLocalAction(jobName: string, step: WorkflowStep): boolean {
  return (
    (jobName === "managed-image-multiarch-startup" &&
      step.name === "Resolve reviewed Hermes platform base image" &&
      step.uses === TRUSTED_MULTIARCH_HERMES_PLATFORM_ACTION) ||
    (jobName === "managed-image-protected-runtime" &&
      step.name === "Resolve reviewed Hermes runtime base image" &&
      step.uses === REVIEWED_HERMES_PLATFORM_ACTION) ||
    (jobName === "managed-image-protected-runtime" &&
      step.name === "Reuse or refresh reviewed audit evidence before the offline build" &&
      step.uses === "./.github/actions/ci-reviewed-npm-audit") ||
    (jobName === "managed-image-protected-runtime" &&
      step.name === "Install reviewed OpenShell SDK from trusted controller" &&
      step.uses === "./.github/actions/install-reviewed-openshell-sdk")
  );
}

function requireNoDispatchInputInterpolation(
  errors: string[],
  steps: readonly WorkflowStep[],
): void {
  const expressionPattern = /\$\{\{\s*(?:inputs|github\.event\.inputs)\s*(?:\.|\[)/;
  for (const step of steps) {
    if (expressionPattern.test(stringValue(step.run))) {
      errors.push(
        `step '${step.name ?? "<unnamed>"}' run script must not interpolate dispatch inputs directly`,
      );
    }
  }
}

function selectedJobsCondition(jobName: string): string {
  return `\${{ contains(fromJSON(needs.generate-matrix.outputs.selected_jobs), '${jobName}') }}`;
}

function validateFreeStandingJobSelector(
  errors: string[],
  jobs: WorkflowRecord,
  jobName: string,
  _targetName?: string,
  _explicitOnly = false,
): void {
  const job = asRecord(jobs[jobName]);
  const expectedNeeds =
    jobName === "external-gateway-health"
      ? ["generate-matrix", "package-openshell-sdk"]
      : jobName === "mcp-bridge"
        ? ["base-image-publication", "generate-matrix", "package-openshell-sdk"]
        : jobName === "mcp-bridge-dev"
          ? [
              "base-image-publication",
              "generate-matrix",
              "openshell-dev-artifact",
              "package-openshell-sdk",
            ]
          : [
                "mcp-bridge",
                "openshell-credential-generation-window",
                "cloud-onboard",
                "messaging-providers",
              ].includes(jobName)
            ? ["base-image-publication", "generate-matrix", "package-openshell-sdk"]
            : jobName === "openshell-gateway-auth-contract"
              ? ["generate-matrix", "package-openshell-sdk"]
              : "generate-matrix";
  if (!isDeepStrictEqual(job.needs, expectedNeeds)) {
    errors.push(`${jobName} job must depend on generate-matrix`);
  }
  if (job.if !== selectedJobsCondition(jobName)) {
    errors.push(`${jobName} job must use the shared jobs selector condition`);
  }
}

function validateCatalogueOwnedJobs(errors: string[], jobs: WorkflowRecord): void {
  for (const jobName of ["gpu-double-onboard", "gpu-e2e", "llama-cpp-generic-gpu"]) {
    if (Object.hasOwn(jobs, jobName)) {
      errors.push(`${jobName} must run through the catalogue execution profile`);
    }
  }
}

function validateReviewedSdkInstall(
  errors: string[],
  jobs: WorkflowRecord,
  jobName: "external-gateway-health" | "mcp-bridge",
): void {
  const job = asRecord(jobs[jobName]);
  if (Object.keys(job).length === 0) return;
  const jobSteps = asSteps(job.steps);
  const sdkDownload = requireJobStep(
    errors,
    jobName,
    jobSteps,
    "Download reviewed OpenShell SDK archive",
  );
  if (
    !isDeepStrictEqual(sdkDownload, {
      name: "Download reviewed OpenShell SDK archive",
      uses: "actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c",
      with: {
        name: "${{ needs.package-openshell-sdk.outputs.artifact_name }}",
        path: "${{ runner.temp }}/openshell-sdk",
      },
    })
  ) {
    errors.push(`${jobName} job must download the run-scoped reviewed SDK archive`);
  }
  const sdkInstall = requireJobStep(
    errors,
    jobName,
    jobSteps,
    REVIEWED_OPEN_SHELL_SDK_INSTALL_STEP,
  );
  if (!isReviewedOpenShellSdkInstallStep(sdkInstall)) {
    errors.push(`${jobName} job must install the reviewed SDK with the shared action`);
  }
}

function jobPassesNvidiaInferenceSecret(job: WorkflowRecord): boolean {
  return asSteps(job.steps).some(
    (step) => asRecord(step.env).NVIDIA_INFERENCE_API_KEY !== undefined,
  );
}

function validateHostedCompatibleInferenceFlag(
  errors: string[],
  jobName: string,
  jobEnv: WorkflowRecord,
): void {
  if (ADAPTER_MANAGED_INFERENCE_JOBS.has(jobName)) {
    return;
  }
  if (jobEnv.NEMOCLAW_E2E_USE_HOSTED_INFERENCE !== "1") {
    errors.push(`${jobName} job must enable hosted-compatible inference mode`);
  }
}

function validateFreeStandingInventoryBoundary(
  errors: string[],
  jobs: WorkflowRecord,
  inventory: FreeStandingJobsInventory,
): void {
  const targetByJob = new Map([...inventory.targetToJob].map(([target, job]) => [job, target]));

  for (const jobName of inventory.workflowJobs) {
    const job = asRecord(jobs[jobName]);
    if (Object.keys(job).length === 0) continue;

    if (jobName !== SHARED_E2E_JOB_ID && !FREE_STANDING_SELECTOR_SPECIAL_CASES.has(jobName)) {
      validateFreeStandingJobSelector(
        errors,
        jobs,
        jobName,
        targetByJob.get(jobName),
        inventory.explicitOnlyJobs.includes(jobName),
      );
    }

    const jobEnv = asRecord(job.env);
    if (jobEnv.NEMOCLAW_RUN_LIVE_E2E === "1" && jobPassesNvidiaInferenceSecret(job)) {
      validateHostedCompatibleInferenceFlag(errors, jobName, jobEnv);
    }
    for (const secret of COMMON_SECRET_ENV_NAMES) {
      requireEnvDoesNotExposeSecret(errors, `${jobName} job`, jobEnv, secret);
    }

    const steps = asSteps(job.steps);
    requireNoDispatchInputInterpolation(errors, steps);
    for (const step of steps) {
      if (step.uses && !isReviewedLocalAction(jobName, step)) {
        requireFullShaAction(errors, step, `${jobName} step '${step.name ?? step.uses}'`);
      }
      if (/\$\{\{\s*secrets\./.test(stringValue(step.run))) {
        errors.push(
          `${jobName} step '${step.name ?? step.uses ?? "<unnamed>"}' run script must not interpolate secrets directly`,
        );
      }
    }
  }
}

function validateFreeStandingInventoryCoverage(
  errors: string[],
  jobs: WorkflowRecord,
  reportNeeds: readonly unknown[],
  inventory: FreeStandingJobsInventory,
): void {
  for (const jobId of inventory.workflowJobs) {
    if (!Object.hasOwn(jobs, jobId)) {
      errors.push(`free-standing inventory job missing workflow job: ${jobId}`);
    }
    if (!reportNeeds.includes(jobId)) {
      errors.push(`report-to-pr job must wait for ${jobId}`);
    }
  }
  for (const [target, jobId] of inventory.targetToJob) {
    if (!inventory.workflowJobs.includes(jobId)) {
      errors.push(`free-standing inventory maps ${target} to unknown workflow job ${jobId}`);
      continue;
    }
    if (jobId === SHARED_E2E_JOB_ID) continue;
    const job = asRecord(jobs[jobId]);
    if (Object.keys(job).length === 0) continue;
    const jobIf = stringValue(job.if);
    const specialSelector =
      FREE_STANDING_SELECTOR_SPECIAL_CASES.has(jobId) &&
      jobIf.includes("fromJSON(needs.generate-matrix.outputs.selected_jobs)") &&
      jobIf.includes(`'${jobId}'`);
    const mappingIsRepresented =
      jobIf === selectedJobsCondition(jobId) ||
      specialSelector ||
      (jobId === "llama-cpp-dgx-spark-qualification" &&
        jobIf === "${{ !cancelled() && needs.llama-cpp-dgx-spark-plan.result == 'success' }}") ||
      (jobId === "hermes-e2e" && jobIf.includes("needs.generate-matrix.outputs.hermes_selected"));
    if (!mappingIsRepresented) {
      errors.push(
        `free-standing inventory mapping ${target}:${jobId} must match the workflow job selector`,
      );
    }
  }
}

function validateSharedE2eJob(errors: string[], jobs: WorkflowRecord): void {
  const job = asRecord(jobs[SHARED_E2E_JOB_ID]);
  if (Object.keys(job).length === 0) {
    errors.push("workflow missing shared E2E job");
    return;
  }

  if (job.name !== "Shared E2E (${{ matrix.execution_id }})") {
    errors.push("shared E2E job name must expose the test ID");
  }
  if (!isDeepStrictEqual(job.needs, ["generate-matrix", "package-openshell-sdk"])) {
    errors.push("shared E2E job must depend on generate-matrix");
  }
  if (job.if !== "${{ needs.generate-matrix.outputs.test_matrix != '[]' }}") {
    errors.push("shared E2E job must run only for a non-empty test matrix");
  }
  if (job["runs-on"] !== "ubuntu-latest") {
    errors.push("shared E2E job must run on ubuntu-latest");
  }
  if (job["timeout-minutes"] !== 15) {
    errors.push("shared E2E job timeout must remain 15 minutes");
  }

  const strategy = asRecord(job.strategy);
  if (strategy["fail-fast"] !== false) {
    errors.push("shared E2E strategy.fail-fast must be false");
  }
  if (
    asRecord(strategy.matrix).include !==
    "${{ fromJSON(needs.generate-matrix.outputs.test_matrix) }}"
  ) {
    errors.push("shared E2E matrix must come from tagged credential-free tests");
  }

  const jobEnv = asRecord(job.env);
  const expectedEnv = {
    CHECK_DOC_LINKS_REMOTE: "0",
    E2E_ARTIFACT_DIR: "${{ github.workspace }}/e2e-artifacts/live/${{ matrix.execution_id }}",
    E2E_EXECUTION_ID: "${{ matrix.execution_id }}",
    E2E_TARGET_ID: "${{ matrix.id }}",
    NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
    NEMOCLAW_CLI_BIN: "${{ github.workspace }}/bin/nemoclaw.js",
    NEMOCLAW_NON_INTERACTIVE: "1",
    NEMOCLAW_RUN_LIVE_E2E: "1",
    NEMOCLAW_GATEWAY_RUNTIME: "${{ matrix.runtime_provider }}",
  };
  for (const [name, expected] of Object.entries(expectedEnv)) {
    if (jobEnv[name] !== expected) {
      errors.push(`shared E2E job must set ${name} to ${expected}`);
    }
  }
  if (Object.hasOwn(jobEnv, FREE_STANDING_JOB_MARKER)) {
    errors.push("shared E2E job must not become a jobs selector");
  }
  if (Object.hasOwn(jobEnv, "E2E_EXECUTION_PROFILE")) {
    errors.push("shared E2E job must not declare E2E_EXECUTION_PROFILE");
  }
  for (const secret of COMMON_SECRET_ENV_NAMES) {
    requireEnvDoesNotExposeSecret(errors, "shared E2E job", jobEnv, secret);
  }

  const steps = asSteps(job.steps);
  requireNoDispatchInputInterpolation(errors, steps);
  for (const step of steps) {
    for (const secret of COMMON_SECRET_ENV_NAMES) {
      requireEnvDoesNotExposeSecret(
        errors,
        `shared E2E step '${step.name ?? step.uses ?? "<unnamed>"}'`,
        asRecord(step.env),
        secret,
      );
    }
  }

  const checkout = steps.find((step) => stringValue(step.uses).startsWith("actions/checkout@"));
  if (!checkout) errors.push("shared E2E job missing checkout step");
  requireFullShaAction(errors, checkout, "shared E2E checkout");
  if (asRecord(checkout?.with)["persist-credentials"] !== false) {
    errors.push("shared E2E checkout must disable persisted credentials");
  }

  const runVitest = requireJobStep(
    errors,
    SHARED_E2E_JOB_ID,
    steps,
    "Run tagged credential-free test",
  );
  const runEnv = asRecord(runVitest?.env);
  if (runEnv.TEST_FILE !== "${{ matrix.file }}") {
    errors.push("shared E2E test step must pass matrix.file through TEST_FILE");
  }
  if (runEnv.TEST_PROJECT !== "${{ matrix.project }}") {
    errors.push("shared E2E test step must pass matrix.project through TEST_PROJECT");
  }
  requireRunContains(
    errors,
    runVitest,
    'npx vitest run --project "${TEST_PROJECT}" "${TEST_FILE}"',
  );
  requireRunContains(errors, runVitest, `--tags-filter=${CREDENTIAL_FREE_TEST_TAG}`);
  requireRunContains(errors, runVitest, "--reporter=test/e2e/risk-signal-reporter.ts");
}

function requireCanonicalDockerHubAuthRun(
  errors: string[],
  authStep: WorkflowStep | undefined,
): void {
  if (!authStep) return;
  if (Object.hasOwn(authStep, "if")) {
    errors.push(
      "canonical Docker Hub auth step must always run so untrusted refs receive an isolated empty Docker config",
    );
  }
  if (authStep.run !== undefined || authStep.shell !== undefined || authStep.env !== undefined) {
    errors.push(
      "canonical Docker Hub auth step must invoke the pinned composite action, not an inline script",
    );
  }
  if (authStep["continue-on-error"] !== undefined) {
    errors.push(
      "canonical Docker Hub auth step must fail closed when trusted authentication fails",
    );
  }

  if (authStep.uses !== DOCKER_HUB_AUTH_USES) {
    errors.push(`canonical Docker Hub auth step must invoke only ${DOCKER_HUB_AUTH_USES}`);
  }

  const authWith = asRecord(authStep.with);
  if (authWith["auth-required"] !== GUARDED_DOCKER_HUB_AUTH_REQUIRED) {
    errors.push(
      "canonical Docker Hub auth must gate auth-required on the trusted repository, main ref, and push/manual events",
    );
  }
  if (authWith.username !== GUARDED_DOCKER_HUB_USERNAME) {
    errors.push(
      "canonical Docker Hub auth must gate username on the trusted repository, main ref, and push/manual events",
    );
  }
  if (authWith.token !== GUARDED_DOCKER_HUB_TOKEN) {
    errors.push(
      "canonical Docker Hub auth must gate token on the trusted repository, main ref, and push/manual events",
    );
  }
  const unexpectedWith = Object.keys(authWith).filter(
    (name) => !["auth-required", "username", "token"].includes(name),
  );
  if (unexpectedWith.length > 0) {
    errors.push("canonical Docker Hub auth step must expose only its three guarded inputs");
  }
}

function requireCanonicalDockerHubCleanupRun(
  errors: string[],
  jobName: string,
  cleanupStep: WorkflowStep | undefined,
): void {
  if (!cleanupStep) return;

  const expectedKeys = [...DOCKER_HUB_CLEANUP_KEYS];
  if (jobName === "managed-image-protected-runtime") {
    expectedKeys.push("timeout-minutes");
    expectedKeys.sort();
    if (cleanupStep["timeout-minutes"] !== 1) {
      errors.push(`${jobName} Docker Hub cleanup must retain its one-minute finalization budget`);
    }
  }
  const cleanupKeys = Object.keys(cleanupStep).sort();
  if (
    cleanupKeys.length !== expectedKeys.length ||
    cleanupKeys.some((key, index) => key !== expectedKeys[index])
  ) {
    errors.push(`${jobName} Docker Hub cleanup step must contain exactly name, if, shell, and run`);
  }
  if (cleanupStep.name !== DOCKER_HUB_CLEANUP_STEP) {
    errors.push(`${jobName} Docker Hub cleanup step must use the canonical name`);
  }
  if (cleanupStep.if !== "always()") {
    errors.push(`${jobName} Docker Hub cleanup step must always run`);
  }
  if (cleanupStep.shell !== "bash") {
    errors.push(`${jobName} Docker Hub cleanup step must use bash`);
  }
  if (cleanupStep.run !== DOCKER_HUB_CLEANUP_RUN) {
    errors.push(`${jobName} Docker Hub cleanup step must run only ${DOCKER_HUB_CLEANUP_RUN}`);
  }
}

/** Appends violations of Docker Hub credential placement and authentication ordering across E2E jobs. */
function validateDockerHubAuthBoundary(errors: string[], jobs: WorkflowRecord): void {
  const e2eJobNames = Object.entries(jobs)
    .filter(([jobName, rawJob]) => {
      const env = asRecord(asRecord(rawJob).env);
      return env.E2E_JOB === "1" || NO_IMAGE_E2E_JOBS.has(jobName);
    })
    .map(([jobName]) => jobName);
  for (const exemptJobName of NO_IMAGE_E2E_JOBS) {
    if (!e2eJobNames.includes(exemptJobName)) {
      errors.push(`Docker Hub no-image exemption references unknown E2E job: ${exemptJobName}`);
    }
  }

  const imageJobNames = [
    "live",
    ...e2eJobNames.filter((jobName) => !NO_IMAGE_E2E_JOBS.has(jobName)),
  ];
  const liveSteps = asSteps(asRecord(jobs.live).steps);
  const canonicalAuth = namedStep(liveSteps, DOCKER_HUB_AUTH_STEP);
  requireCanonicalDockerHubAuthRun(errors, canonicalAuth);

  for (const jobName of imageJobNames) {
    const job = asRecord(jobs[jobName]);
    const jobEnv = asRecord(job.env);
    for (const variable of [
      "DOCKER_CONFIG",
      "DOCKERHUB_AUTH_REQUIRED",
      "DOCKERHUB_USERNAME",
      "DOCKERHUB_TOKEN",
    ]) {
      requireEnvDoesNotExposeSecret(errors, `${jobName} job`, jobEnv, variable);
    }

    const workflowSteps = asSteps(job.steps);
    const authSteps = workflowSteps.filter((step) => step.name === DOCKER_HUB_AUTH_STEP);
    const cleanupSteps = workflowSteps.filter((step) => step.name === DOCKER_HUB_CLEANUP_STEP);
    if (authSteps.length !== 1) {
      errors.push(`${jobName} image-consuming job must have exactly one Docker Hub auth step`);
    }
    if (cleanupSteps.length !== 1) {
      errors.push(`${jobName} image-consuming job must have exactly one Docker Hub cleanup step`);
    }
    const auth = authSteps[0];
    const cleanup = cleanupSteps[0];
    if (auth && canonicalAuth && auth !== canonicalAuth) {
      errors.push(`${jobName} Docker Hub auth must reuse the canonical workflow alias`);
    }
    requireCanonicalDockerHubCleanupRun(errors, jobName, cleanup);

    const checkoutIndexes = workflowSteps.flatMap((step, index) => {
      if (jobName === "managed-image-protected-runtime") {
        return step.name === "Checkout exact protected runtime candidate source" ? [index] : [];
      }
      if (jobName === "managed-image-multiarch-startup") {
        return step.name === "Checkout trusted Hermes resolver" ? [index] : [];
      }
      if (jobName === "portable-hermes-finalization") {
        return step.name === "Check out the exact candidate" ? [index] : [];
      }
      return stringValue(step.uses).startsWith("actions/checkout@") ? [index] : [];
    });
    const checkoutIndex = checkoutIndexes[0] ?? -1;
    const protectedCacheDownloadIndex =
      jobName === "managed-image-protected-runtime"
        ? workflowSteps.findIndex(
            (step) => step.name === "Download exact protected runtime build cache",
          )
        : -1;
    const sharedBoundaryBuildIndex =
      jobName === "managed-image-multiarch-startup"
        ? workflowSteps.findIndex(
            (step) => step.name === "Build candidate CLI and shared policy boundary",
          )
        : -1;
    const pinnedV1ToolchainIndex =
      jobName === "live" || jobName === "hermes-e2e"
        ? workflowSteps.findIndex(
            (step) => step.name === "Set up pinned v1 compatibility toolchain",
          )
        : -1;
    const authIndex = workflowSteps.indexOf(auth);
    const cleanupIndex = workflowSteps.indexOf(cleanup);
    const expectedAuthIndex =
      jobName === "live" || jobName === "hermes-e2e"
        ? pinnedV1ToolchainIndex + 1
        : jobName === "hermes-gpu-startup"
          ? checkoutIndex + 3
          : jobName === "managed-image-protected-runtime"
            ? protectedCacheDownloadIndex + 1
            : jobName === "managed-image-multiarch-startup"
              ? sharedBoundaryBuildIndex + 1
              : checkoutIndex + 1;
    if (
      checkoutIndex < 0 ||
      ((jobName === "live" || jobName === "hermes-e2e") && pinnedV1ToolchainIndex < 0) ||
      (jobName === "managed-image-protected-runtime" && protectedCacheDownloadIndex < 0) ||
      (jobName === "managed-image-multiarch-startup" && sharedBoundaryBuildIndex < 0) ||
      authIndex !== expectedAuthIndex
    ) {
      errors.push(
        jobName === "managed-image-protected-runtime"
          ? `${jobName} Docker Hub auth must run immediately after the protected cache download`
          : jobName === "managed-image-multiarch-startup"
            ? `${jobName} Docker Hub auth must run immediately after the shared boundary build`
            : jobName === "live" || jobName === "hermes-e2e"
              ? `${jobName} Docker Hub auth must run immediately after the pinned v1 toolchain setup`
              : `${jobName} Docker Hub auth must run immediately after checkout`,
      );
    }
    if (authIndex < 0 || cleanupIndex <= authIndex) {
      errors.push(`${jobName} Docker Hub cleanup must run after authentication and test work`);
    }
    if (cleanupIndex !== workflowSteps.length - 1) {
      errors.push(`${jobName} Docker Hub cleanup must be the final job step`);
    }

    for (const step of workflowSteps) {
      const stepName = `${jobName} step '${step.name ?? step.uses ?? "<unnamed>"}'`;
      const stepEnv = asRecord(step.env);
      if (step !== auth) {
        for (const variable of [
          "DOCKER_CONFIG",
          "DOCKERHUB_AUTH_REQUIRED",
          "DOCKERHUB_USERNAME",
          "DOCKERHUB_TOKEN",
        ]) {
          requireEnvDoesNotExposeSecret(errors, stepName, stepEnv, variable);
        }
        const runScript = stringValue(step.run);
        if (/\bdocker\s+login\b/iu.test(runScript) || /secrets\.DOCKERHUB_/u.test(runScript)) {
          errors.push(`${stepName} must not authenticate or interpolate Docker Hub secrets`);
        }
        if (/DOCKER_CONFIG=.*GITHUB_ENV/su.test(runScript) && step !== cleanup) {
          errors.push(`${stepName} must not override the canonical Docker auth directory`);
        }
      }
    }
  }

  for (const jobName of NO_IMAGE_E2E_JOBS) {
    const workflowSteps = asSteps(asRecord(jobs[jobName]).steps);
    if (
      namedStep(workflowSteps, DOCKER_HUB_AUTH_STEP) ||
      namedStep(workflowSteps, DOCKER_HUB_CLEANUP_STEP)
    ) {
      errors.push(`${jobName} no-image job must not receive Docker Hub authentication`);
    }
  }

  const classifiedJobNames = new Set([...imageJobNames, ...NO_IMAGE_E2E_JOBS]);
  for (const [jobName, rawJob] of Object.entries(jobs)) {
    if (classifiedJobNames.has(jobName)) continue;
    const workflowSteps = asSteps(asRecord(rawJob).steps);
    if (
      namedStep(workflowSteps, DOCKER_HUB_AUTH_STEP) ||
      namedStep(workflowSteps, DOCKER_HUB_CLEANUP_STEP)
    ) {
      errors.push(`${jobName} non-E2E job must not own the shared Docker Hub auth aliases`);
    }
  }
}
function validateHermesE2EJob(errors: string[], jobs: WorkflowRecord): void {
  const jobName = "hermes-e2e";
  const job = asRecord(jobs[jobName]);
  if (Object.keys(job).length === 0) {
    errors.push("workflow missing hermes-e2e job");
    return;
  }

  if (
    !isDeepStrictEqual(job.needs, [
      "base-image-publication",
      "generate-matrix",
      "package-openshell-sdk",
    ])
  ) {
    errors.push(
      "hermes-e2e job must depend on publication, generate-matrix validation, and reviewed SDK packaging",
    );
  }
  if (job.if !== "${{ needs.generate-matrix.outputs.hermes_selected == 'true' }}") {
    errors.push("hermes-e2e job must use validated hermes_selected output");
  }
  if (stringValue(job.if).includes("inputs.targets")) {
    errors.push("hermes-e2e job must not inspect raw workflow dispatch targets");
  }

  const jobEnv = asRecord(job.env);
  if (jobEnv.NEMOCLAW_RUN_LIVE_E2E !== "1") {
    errors.push("hermes-e2e job must set NEMOCLAW_RUN_LIVE_E2E=1");
  }
  if (jobEnv.NEMOCLAW_CLI_BIN !== "${{ github.workspace }}/bin/nemoclaw.js") {
    errors.push("hermes-e2e job must point NEMOCLAW_CLI_BIN at the repo CLI");
  }
  if (
    jobEnv.E2E_ARTIFACT_DIR !==
    "${{ github.workspace }}/e2e-artifacts/live/hermes-e2e/${{ matrix.runtime_provider }}"
  ) {
    errors.push("hermes-e2e job must write artifacts under e2e-artifacts/live/hermes-e2e");
  }
  if (jobEnv.NEMOCLAW_AGENT !== "hermes") {
    errors.push("hermes-e2e job must set NEMOCLAW_AGENT=hermes");
  }
  if (jobEnv.NEMOCLAW_E2E_INFERENCE_MODE !== "${{ inputs.inference_mode || 'mock' }}") {
    errors.push("hermes-e2e job must consume the defaulted inference mode input");
  }
  if ("NEMOCLAW_E2E_USE_HOSTED_INFERENCE" in jobEnv) {
    errors.push("hermes-e2e job must leave hosted inference selection to the adapter");
  }
  if (jobEnv.NEMOCLAW_MODEL !== undefined) {
    errors.push("hermes-e2e job must use the shared hosted-compatible model default");
  }
  if (jobEnv.NEMOCLAW_ONBOARD_VALIDATION_TIMEOUT_SECONDS !== "60") {
    errors.push("hermes-e2e job must give hosted endpoint validation a CI-safe timeout");
  }
  requireEnvDoesNotExposeSecret(errors, "hermes-e2e job", jobEnv, "NVIDIA_INFERENCE_API_KEY");

  const steps = asSteps(job.steps);
  requireNoDispatchInputInterpolation(errors, steps);
  for (const step of steps) {
    if (step.name !== "Run Hermes live Vitest test") {
      requireEnvDoesNotExposeSecret(
        errors,
        `hermes-e2e step '${step.name ?? step.uses ?? "<unnamed>"}'`,
        asRecord(step.env),
        "NVIDIA_INFERENCE_API_KEY",
      );
    }
  }

  const checkout = steps.find((step) => stringValue(step.uses).startsWith("actions/checkout@"));
  if (!checkout) errors.push("hermes-e2e job missing checkout step");
  requireFullShaAction(errors, checkout, "hermes-e2e checkout");
  if (asRecord(checkout?.with)["persist-credentials"] !== false) {
    errors.push("hermes-e2e checkout step must set persist-credentials=false");
  }
  const sdkDownload = requireJobStep(
    errors,
    jobName,
    steps,
    "Download reviewed OpenShell SDK archive",
  );
  if (
    !isDeepStrictEqual(sdkDownload, {
      name: "Download reviewed OpenShell SDK archive",
      uses: "actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c",
      with: {
        name: "${{ needs.package-openshell-sdk.outputs.artifact_name }}",
        path: "${{ runner.temp }}/openshell-sdk",
      },
    })
  ) {
    errors.push("hermes-e2e job must download the run-scoped reviewed SDK archive");
  }
  const sdkInstall = requireJobStep(errors, jobName, steps, REVIEWED_OPEN_SHELL_SDK_INSTALL_STEP);
  if (!isReviewedOpenShellSdkInstallStep(sdkInstall)) {
    errors.push(
      "hermes-e2e job must install the reviewed SDK archive without credentials or package scripts",
    );
  }
  const runVitest = requireJobStep(errors, jobName, steps, "Run Hermes live Vitest test");
  const runVitestEnv = asRecord(runVitest?.env);
  if (runVitestEnv.NVIDIA_INFERENCE_API_KEY !== GUARDED_HERMES_E2E_INFERENCE_KEY) {
    errors.push(
      "hermes-e2e run step must guard NVIDIA_INFERENCE_API_KEY behind a direct main dispatch or an authorized NVIDIA-owned PR dispatch, plus the inference mode condition",
    );
  }
  requireRunContains(errors, runVitest, "tools/e2e/live-vitest-invocation.mts run --test-path");
  requireRunContains(errors, runVitest, "test/e2e/live/hermes-e2e.test.ts");
  requireRunDoesNotContain(errors, runVitest, "${{ inputs.");
}

function validateHermesTimeoutHeadroom(errors: string[], jobs: WorkflowRecord): void {
  for (const {
    innerTest,
    innerTimeoutMinutes,
    jobName,
    jobTimeoutMinutes,
  } of HERMES_TIMEOUT_CONTRACTS) {
    const actualJobTimeoutMinutes = asRecord(jobs[jobName])["timeout-minutes"];
    const maximumJobTimeoutMinutes = innerTimeoutMinutes + HERMES_TIMEOUT_HEADROOM_MAX_MINUTES;
    if (
      !Number.isInteger(actualJobTimeoutMinutes) ||
      (actualJobTimeoutMinutes as number) < jobTimeoutMinutes ||
      (actualJobTimeoutMinutes as number) > maximumJobTimeoutMinutes
    ) {
      errors.push(
        `${jobName} timeout must be between ${jobTimeoutMinutes} and ${maximumJobTimeoutMinutes} minutes to cover the ${innerTimeoutMinutes}-minute Vitest timeout in ${innerTest} with ${HERMES_TIMEOUT_HEADROOM_MINUTES}-${HERMES_TIMEOUT_HEADROOM_MAX_MINUTES} minutes of job headroom`,
      );
    }
  }
}

function validateAllowJetsonDispatchInput(errors: string[], dispatchInputs: WorkflowRecord): void {
  const input = requireInput(errors, dispatchInputs, "allow_jetson_dispatch");
  if (input.type !== "boolean") {
    errors.push("workflow_dispatch allow_jetson_dispatch input must be boolean");
  }
  if (input.default !== false) {
    errors.push("workflow_dispatch allow_jetson_dispatch input must default to false");
  }
  const description = stringValue(input.description);
  if (
    !description.includes("operator-owned dispatch backend") ||
    !description.includes("JETSON_DISPATCH_URL") ||
    !description.includes("test/e2e/docs/jetson-dispatch.md")
  ) {
    errors.push(
      "workflow_dispatch allow_jetson_dispatch input must require the operator-owned backend, repository URL variable, and controller documentation",
    );
  }
}

function validateJetsonControllerBoundary(errors: string[], jobs: WorkflowRecord): void {
  const publication = asRecord(jobs["base-image-publication"]);
  if (
    asRecord(publication.outputs).managed_image_revision !==
    "${{ steps.validate_managed_cohort.outputs.revision }}"
  ) {
    errors.push("base-image-publication must expose the managed-image revision to Jetson dispatch");
  }
  const job = asRecord(jobs["jetson-nvmap-gpu"]);
  if (!isDeepStrictEqual(job.needs, ["base-image-publication", "generate-matrix"])) {
    errors.push("jetson-nvmap-gpu job must depend on managed publication and generate-matrix");
  }
  const trustedPushOrManualSelector =
    "${{ always() && needs['base-image-publication'].result == 'success' && needs['base-image-publication'].outputs.managed_image_revision != '' && needs['generate-matrix'].result == 'success' && github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0') && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && inputs.allow_jetson_dispatch && (inputs.checkout_repository == '' || inputs.checkout_repository == github.repository) && ((inputs.jobs == '' && inputs.targets == '') || contains(fromJSON(needs.generate-matrix.outputs.selected_jobs), 'jetson-nvmap-gpu')))) }}";
  if (job.if !== trustedPushOrManualSelector) {
    errors.push(
      "jetson-nvmap-gpu job must run on trusted main pushes and require opt-in for same-repository manual selections",
    );
  }
  if (job["runs-on"] !== "ubuntu-latest") {
    errors.push("jetson-nvmap-gpu controller must use a GitHub-hosted runner");
  }
  if (job["timeout-minutes"] !== 60)
    errors.push("jetson-nvmap-gpu controller timeout must be 60 minutes");
  if (
    !isDeepStrictEqual(asRecord(job.concurrency), {
      group: "jetson-nvmap-gpu-dispatch",
      "cancel-in-progress": false,
    })
  ) {
    errors.push(
      "jetson-nvmap-gpu concurrency must preserve its operator-backend group without cancellation",
    );
  }
  if (!isDeepStrictEqual(asRecord(job.permissions), { contents: "read", "id-token": "write" })) {
    errors.push("jetson-nvmap-gpu controller must grant only contents:read and id-token:write");
  }
  if (Object.keys(asRecord(job.env)).length !== 0) {
    errors.push("jetson-nvmap-gpu controller must not define a job-level environment");
  }

  const steps = asSteps(job.steps);
  const checkout = namedStep(steps, "Check out trusted Jetson controller");
  if (!checkout || !stringValue(checkout.uses).startsWith("actions/checkout@")) {
    errors.push("jetson-nvmap-gpu controller must check out the trusted workflow source");
  } else {
    requireFullShaAction(errors, checkout, "jetson-nvmap-gpu trusted checkout");
    if (
      !isDeepStrictEqual(asRecord(checkout.with), {
        repository: "NVIDIA/NemoClaw",
        ref: "${{ github.workflow_sha }}",
        "persist-credentials": false,
      })
    ) {
      errors.push(
        "jetson-nvmap-gpu checkout must use the trusted workflow SHA without credentials",
      );
    }
  }
  const setupNode = namedStep(steps, "Set up Node for Jetson controller");
  if (!setupNode || !stringValue(setupNode.uses).startsWith("actions/setup-node@")) {
    errors.push("jetson-nvmap-gpu controller must set up Node.js");
  } else {
    requireFullShaAction(errors, setupNode, "jetson-nvmap-gpu Node setup");
  }
  const setupNpm = namedStep(steps, "Install reviewed npm");
  if (setupNpm?.uses !== E2E_ACTION_PROVENANCE.reviewedNpmSetup.reference) {
    errors.push("jetson-nvmap-gpu controller must install reviewed npm immutably");
  }
  const dispatch = namedStep(steps, "Dispatch exact commit to Jetson through operator backend");
  if (
    dispatch?.run !== "node --no-warnings tools/e2e/jetson-dispatch-client.mts" ||
    !isDeepStrictEqual(asRecord(dispatch?.env), {
      E2E_ARTIFACT_DIR: "${{ runner.temp }}/e2e-artifacts/live/jetson-nvmap-gpu",
      JETSON_DISPATCH_CANDIDATE_SHA: "${{ inputs.checkout_sha || github.sha }}",
      JETSON_DISPATCH_MANAGED_IMAGE_REVISION:
        "${{ needs.base-image-publication.outputs.managed_image_revision }}",
      JETSON_DISPATCH_URL: "${{ vars.JETSON_DISPATCH_URL }}",
    })
  ) {
    errors.push(
      "jetson-nvmap-gpu controller must dispatch the exact candidate, managed-image revision, and configured URL",
    );
  }
  const upload = namedStep(steps, "Upload Jetson nvmap GPU artifacts");
  if (
    upload?.if !== "always()" ||
    upload.uses !== UPLOAD_E2E_ARTIFACTS_ACTION ||
    !isDeepStrictEqual(asRecord(upload.with), {
      name: "e2e-jetson-nvmap-gpu",
      path: "${{ runner.temp }}/e2e-artifacts/live/jetson-nvmap-gpu/",
    })
  ) {
    errors.push("jetson-nvmap-gpu controller must upload its bounded dispatch artifact");
  }
  if (steps.length !== 5 || steps.indexOf(setupNpm ?? {}) !== steps.indexOf(setupNode ?? {}) + 1) {
    errors.push(
      "jetson-nvmap-gpu controller must contain only checkout, Node/npm setup, dispatch, and upload",
    );
  }
}

export function validateJetsonDispatchBoundary(workflow: unknown): string[] {
  const workflowRecord = asRecord(workflow);
  const triggers = asRecord(workflowRecord.on ?? workflowRecord[true as unknown as string]);
  const workflowDispatch = asRecord(triggers.workflow_dispatch);
  const errors: string[] = [];

  validateAllowJetsonDispatchInput(errors, asRecord(workflowDispatch.inputs));
  validateJetsonControllerBoundary(errors, asRecord(workflowRecord.jobs));
  return errors;
}

function validateInferenceModeInput(
  errors: string[],
  workflow: WorkflowRecord,
  dispatchInputs: WorkflowRecord,
): void {
  const input = requireInput(errors, dispatchInputs, "inference_mode");
  if (
    input.type !== "choice" ||
    input.default !== "mock" ||
    JSON.stringify(input.options) !== JSON.stringify(["mock", "internal-nvidia", "public-nvidia"])
  ) {
    errors.push("workflow_dispatch inference_mode must be the canonical three-mode choice");
  }
  if ("NEMOCLAW_E2E_INFERENCE_MODE" in asRecord(workflow.env)) {
    errors.push("workflow env must leave inference mode scoped to adapter-consuming jobs");
  }
}

function validateInferenceModeGeneration(
  errors: string[],
  step: WorkflowStep | undefined,
  env: WorkflowRecord,
): void {
  if (env.INFERENCE_MODE !== "${{ inputs.inference_mode || 'mock' }}") {
    errors.push("matrix generation step must pass the defaulted inference mode through env");
  }
  requireRunContains(errors, step, "--ci-output");
}

function validateFullE2eConcurrency(errors: string[], workflow: WorkflowRecord): void {
  const concurrency = asRecord(workflow.concurrency);
  const expectedGroup =
    "e2e-${{ github.ref }}-${{ inputs.jobs == 'llama-cpp-dgx-spark-qualification' && format('spark-{0}', github.run_id) || (inputs.jobs == 'staging-brev-launchable' || inputs.jobs == 'staging-brev-launchable-identity' || inputs.include_staging_brev_launchable) && format('launchable-{0}', github.run_id) || inputs.checkout_sha != '' && (inputs.checkout_sha == inputs.base_sha && format('pr-{0}-base-{1}-jobs-{2}-targets-{3}', inputs.pr_number, inputs.base_sha, toJSON(inputs.jobs), toJSON(inputs.targets)) || format('pr-{0}-candidate', inputs.pr_number)) || inputs.targets || 'supported' }}-${{ inputs.checkout_sha != '' && 'manual-pr' || inputs.jobs || 'all-jobs' }}${{ inputs.native_hermes_gpu_diagnostic && '-native-hermes-gpu-diagnostic' || '' }}";
  if (concurrency.group !== expectedGroup) {
    errors.push(
      "workflow concurrency must isolate baseline comparisons, Launchable dispatches, and native Hermes GPU diagnostics",
    );
  }
  if (concurrency["cancel-in-progress"] !== MANUAL_PR_CANCEL_IN_PROGRESS) {
    errors.push(
      "workflow concurrency must not cancel an active baseline, Jetson, or Launchable dispatch",
    );
  }
}

function validateStagingBrevLaunchableJob(errors: string[], jobs: WorkflowRecord): void {
  const job = asRecord(jobs["staging-brev-launchable"]);
  if (job.name !== "Exact staging Brev Launchable") {
    errors.push("staging-brev-launchable must identify the exact Launchable E2E contract");
  }
  if (job.needs !== "generate-matrix") {
    errors.push("staging-brev-launchable must depend on the authorized generate-matrix job");
  }
  if (Object.hasOwn(job, "environment")) {
    errors.push("staging-brev-launchable must not use a GitHub environment");
  }
  const trustedRun =
    "github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0')";
  if (
    !stringValue(job.if).includes(trustedRun) ||
    stringValue(job.if).includes("checkout_sha == ''")
  ) {
    errors.push("staging-brev-launchable must allow only trusted-main dispatches");
  }
  const expectedSelector =
    "${{ github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0') && github.event_name == 'workflow_dispatch' && ((inputs.jobs == 'staging-brev-launchable' && inputs.targets == '') || (inputs.include_staging_brev_launchable && inputs.jobs == '' && inputs.targets == '')) }}";
  if (job.if !== expectedSelector) {
    errors.push("staging-brev-launchable must retain trusted manual selection");
  }
  const generateMatrix = asRecord(jobs["generate-matrix"]);
  const generateSteps = asSteps(generateMatrix.steps);
  const authorization = requireJobStep(
    errors,
    "generate-matrix",
    generateSteps,
    "Authorize Launchable E2E maintainer dispatch",
  );
  const expectedAuthorizationSelector =
    PRE_CANDIDATE_STEP_CONDITIONS["Authorize Launchable E2E maintainer dispatch"];
  if (authorization?.if !== expectedAuthorizationSelector) {
    errors.push("Launchable E2E maintainer authorization must cover exact and full dispatches");
  }
  if (authorization?.shell !== "bash") {
    errors.push("Launchable E2E maintainer authorization must use bash");
  }
  const authorizationEnv = asRecord(authorization?.env);
  for (const [key, expected] of Object.entries(
    PRE_CANDIDATE_STEP_ENV["Authorize Launchable E2E maintainer dispatch"],
  )) {
    if (authorizationEnv[key] !== expected) {
      errors.push(`Launchable E2E maintainer authorization must bind ${key}`);
    }
  }
  for (const required of [
    "/collaborators/${maintainer}/permission",
    "'.user.login // \"\"'",
    "'.role_name // \"\"'",
    "maintain | admin",
    'require_maintainer "$ACTOR"',
    'require_maintainer "$TRIGGERING_ACTOR"',
    "requires a repository maintainer or administrator",
  ]) {
    requireRunContains(errors, authorization, required);
  }
  const generateCheckout = namedStep(generateSteps, "Check out E2E candidate");
  if (
    authorization &&
    generateCheckout &&
    generateSteps.indexOf(authorization) >= generateSteps.indexOf(generateCheckout)
  ) {
    errors.push("Launchable E2E maintainer authorization must run before generate-matrix checkout");
  }
  const concurrency = asRecord(job.concurrency);
  if (
    concurrency.group !== "staging-brev-launchable-cpu" ||
    concurrency.queue !== "max" ||
    concurrency["cancel-in-progress"] !== false
  ) {
    errors.push(
      "staging-brev-launchable concurrency must queue pending jobs in its Launchable group without cancelling the running job",
    );
  }
  const steps = asSteps(job.steps);
  const checkout = requireStep(errors, steps, "Checkout trusted Launchable lane");
  const checkoutWith = asRecord(checkout?.with);
  if (
    checkoutWith.ref !== "${{ github.workflow_sha }}" ||
    checkoutWith["persist-credentials"] !== false
  ) {
    errors.push(
      "staging-brev-launchable must check out trusted workflow source without credentials",
    );
  }
  const prepare = requireStep(errors, steps, "Prepare the trusted lane");
  const prepareEnv = asRecord(prepare?.env);
  const run = requireStep(errors, steps, "Build, deploy, verify, test, and clean up");
  if (run?.run !== "tools/e2e/brev-launchable-e2e.sh") {
    errors.push("staging-brev-launchable must execute the trusted Launchable E2E script");
  }
  if (prepare && run && steps.indexOf(prepare) >= steps.indexOf(run)) {
    errors.push("staging-brev-launchable must prepare the workspace before the Launchable E2E run");
  }
  const runEnv = asRecord(run?.env);
  for (const [env, key, secret] of [
    [prepareEnv, "BREV_API_KEY", "BREV_API_KEY"],
    [prepareEnv, "BREV_ORG_ID", "BREV_ORG_ID"],
    [runEnv, "GH_TOKEN", "NEMOCLAW_IMAGE_DISPATCH_TOKEN"],
    [runEnv, "NVIDIA_INFERENCE_API_KEY", "NVIDIA_API_KEY"],
  ] as const) {
    const expected = `\${{ ${trustedRun} && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') && secrets.${secret} || '' }}`;
    if (env[key] !== expected) {
      errors.push(`staging-brev-launchable ${key} must use the trusted-run secret guard`);
    }
  }
  if (runEnv.BREV_LAUNCHABLE_ID !== "${{ vars.NEMOCLAW_STAGING_LAUNCHABLE_ID }}") {
    errors.push("staging-brev-launchable must read the repository Launchable ID variable");
  }
  if (runEnv.WORK_DIR !== "${{ steps.workspace.outputs.work_dir }}") {
    errors.push("staging-brev-launchable must pass its private evidence directory to the lane");
  }
  if (Object.hasOwn(runEnv, "NEMOCLAW_BREV_LAUNCHABLE_IMAGE_ONLY")) {
    errors.push("staging-brev-launchable must not stop after image publication");
  }
  if (Object.hasOwn(runEnv, "NEMOCLAW_BREV_LAUNCHABLE_IDENTITY_ONLY")) {
    errors.push("staging-brev-launchable must retain the full E2E contract");
  }
  const jobEnv = asRecord(job.env);
  for (const [env, scope, forbidden] of [
    [jobEnv, "job", ["BREV_API_KEY", "BREV_ORG_ID", "GH_TOKEN", "NVIDIA_INFERENCE_API_KEY"]],
    [prepareEnv, "preparation step", ["GH_TOKEN", "NVIDIA_INFERENCE_API_KEY"]],
    [runEnv, "execution step", ["BREV_API_KEY", "BREV_ORG_ID"]],
  ] as const) {
    for (const key of forbidden) {
      if (Object.hasOwn(env, key)) {
        errors.push(`staging-brev-launchable ${scope} must not receive ${key}`);
      }
    }
  }
  if (
    !/^0\.\d+\.\d+$/u.test(stringValue(prepareEnv.BREV_CLI_VERSION)) ||
    !/^[0-9a-f]{64}$/u.test(stringValue(prepareEnv.BREV_CLI_SHA256))
  ) {
    errors.push("staging-brev-launchable must pin the Brev CLI version and SHA-256 checksum");
  }
  const prepareRun = stringValue(prepare?.run);
  if (
    !prepareRun.includes("sha256sum -c -") ||
    !prepareRun.includes('brev login --api-key "$BREV_API_KEY" --org-id "$BREV_ORG_ID"')
  ) {
    errors.push("staging-brev-launchable must verify and authenticate the pinned Brev CLI");
  }
}

function validateStagingBrevLaunchableIdentityJob(errors: string[], jobs: WorkflowRecord): void {
  const jobName = STAGING_BREV_IDENTITY_JOB_ID;
  const job = asRecord(jobs[jobName]);
  if (job.name !== "Exact staging Brev Launchable identity") {
    errors.push(`${jobName} must identify the exact image and runtime identity contract`);
  }
  if (job.needs !== "generate-matrix") {
    errors.push(`${jobName} must depend only on the authorized generate-matrix job`);
  }
  if (job["runs-on"] !== "ubuntu-latest") {
    errors.push(
      `${jobName} must run on GitHub-hosted ubuntu-latest so GitHub decommissions the VM after the job`,
    );
  }
  if (job["timeout-minutes"] !== 180) {
    errors.push(`${jobName} must reserve the bounded 180 minute image, boot, and cleanup window`);
  }
  if (!isDeepStrictEqual(asRecord(job.permissions), { contents: "read" })) {
    errors.push(`${jobName} must grant only contents read permission`);
  }
  if (Object.hasOwn(job, "environment")) {
    errors.push(`${jobName} must not use a GitHub environment`);
  }
  const expectedSelector =
    "${{ github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0') && github.event_name == 'workflow_dispatch' && inputs.checkout_sha == '' && inputs.jobs == 'staging-brev-launchable-identity' && inputs.targets == '' }}";
  if (job.if !== expectedSelector) {
    errors.push(`${jobName} must run only when trusted main explicitly selects it`);
  }
  const concurrency = asRecord(job.concurrency);
  if (
    concurrency.group !== "staging-brev-launchable-cpu" ||
    concurrency.queue !== "max" ||
    concurrency["cancel-in-progress"] !== false
  ) {
    errors.push(
      `${jobName} must share the Launchable concurrency group with queue: max and no cancellation`,
    );
  }

  const jobEnv = asRecord(job.env);
  const expectedJobEnv = {
    CANDIDATE_SHA: "${{ github.sha }}",
    E2E_DEFAULT_ENABLED: "0",
    E2E_GATEWAY_RUNTIMES: "agnostic",
    E2E_JOB: "1",
    INSTANCE_NAME: "nclaw-identity-${{ github.run_id }}-${{ github.run_attempt }}",
    E2E_AGENT_RUNTIME: "none",
    E2E_OBSERVABLE_OUTCOME:
      "The staging image boots, passes the SSH access probe, and matches the baked runtime identity",
    E2E_ENVIRONMENT_OR_INFERENCE_ENDPOINT: "Brev Launchable host; no inference endpoint",
  };
  if (!isDeepStrictEqual(jobEnv, expectedJobEnv)) {
    errors.push(`${jobName} job environment must match its reviewed identity-only contract`);
  }
  for (const [key, value] of Object.entries(expectedJobEnv)) {
    if (jobEnv[key] !== value) errors.push(`${jobName} must bind ${key} to its reviewed value`);
  }
  for (const secret of ["BREV_API_KEY", "BREV_ORG_ID", "GH_TOKEN", "NVIDIA_INFERENCE_API_KEY"]) {
    if (Object.hasOwn(jobEnv, secret)) {
      errors.push(`${jobName} job scope must not receive ${secret}`);
    }
  }

  const steps = asSteps(job.steps);
  const checkout = requireJobStep(
    errors,
    jobName,
    steps,
    "Checkout trusted Launchable identity lane",
  );
  const checkoutWith = asRecord(checkout?.with);
  if (
    checkoutWith.ref !== "${{ github.workflow_sha }}" ||
    checkoutWith["persist-credentials"] !== false ||
    checkoutWith["sparse-checkout"] !== "tools/e2e/brev-launchable-e2e.sh\n" ||
    checkoutWith["sparse-checkout-cone-mode"] !== false
  ) {
    errors.push(`${jobName} must check out only the trusted shared Launchable harness`);
  }
  if (!isDeepStrictEqual(asRecord(checkout?.env), {})) {
    errors.push(`${jobName} checkout step must not receive environment values`);
  }

  const prepare = requireJobStep(errors, jobName, steps, "Prepare the trusted identity lane");
  const execute = requireJobStep(errors, jobName, steps, "Build, boot, and verify identity");
  const resourceCleanup = requireJobStep(
    errors,
    jobName,
    steps,
    "Verify identity workspace cleanup",
  );
  const apiCredentialCleanup = requireJobStep(
    errors,
    jobName,
    steps,
    "Remove Brev API credentials",
  );
  const upload = requireJobStep(errors, jobName, steps, "Upload Launchable identity evidence");
  const expectedStepNames = [
    "Checkout trusted Launchable identity lane",
    "Prepare the trusted identity lane",
    "Build, boot, and verify identity",
    "Verify identity workspace cleanup",
    "Remove Brev API credentials",
    "Upload Launchable identity evidence",
  ];
  if (
    !isDeepStrictEqual(
      steps.map((step) => step.name),
      expectedStepNames,
    )
  ) {
    errors.push(`${jobName} must contain only the reviewed identity-lane steps in order`);
  }
  if (
    checkout &&
    prepare &&
    execute &&
    resourceCleanup &&
    apiCredentialCleanup &&
    upload &&
    !(
      steps.indexOf(checkout) < steps.indexOf(prepare) &&
      steps.indexOf(prepare) < steps.indexOf(execute) &&
      steps.indexOf(execute) < steps.indexOf(resourceCleanup) &&
      steps.indexOf(resourceCleanup) < steps.indexOf(apiCredentialCleanup) &&
      steps.indexOf(apiCredentialCleanup) < steps.indexOf(upload)
    )
  ) {
    errors.push(
      `${jobName} must prepare, execute, verify cleanup, remove API credentials, then upload evidence`,
    );
  }

  const trustedDispatch =
    "github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0') && github.event_name == 'workflow_dispatch'";
  const prepareEnv = asRecord(prepare?.env);
  if (
    !isDeepStrictEqual(Object.keys(prepareEnv).sort(), [
      "BREV_API_KEY",
      "BREV_CLI_SHA256",
      "BREV_CLI_VERSION",
      "BREV_ORG_ID",
    ])
  ) {
    errors.push(`${jobName} preparation step must receive only its reviewed environment`);
  }
  for (const [key, secret] of [
    ["BREV_API_KEY", "BREV_API_KEY"],
    ["BREV_ORG_ID", "BREV_ORG_ID"],
  ] as const) {
    const expected = `\${{ ${trustedDispatch} && secrets.${secret} || '' }}`;
    if (prepareEnv[key] !== expected) {
      errors.push(`${jobName} ${key} must use the trusted manual-dispatch guard`);
    }
  }
  if (
    !/^0\.\d+\.\d+$/u.test(stringValue(prepareEnv.BREV_CLI_VERSION)) ||
    !/^[0-9a-f]{64}$/u.test(stringValue(prepareEnv.BREV_CLI_SHA256))
  ) {
    errors.push(`${jobName} must pin the Brev CLI version and SHA-256 checksum`);
  }
  for (const forbidden of ["GH_TOKEN", "NVIDIA_INFERENCE_API_KEY"]) {
    if (Object.hasOwn(prepareEnv, forbidden)) {
      errors.push(`${jobName} preparation step must not receive ${forbidden}`);
    }
  }
  const prepareRun = stringValue(prepare?.run);
  for (const required of [
    'install -d -m 0700 "$HOME/.brev"',
    "sha256sum -c -",
    'brev login --api-key "$BREV_API_KEY" --org-id "$BREV_ORG_ID"',
  ]) {
    if (!prepareRun.includes(required))
      errors.push(`${jobName} preparation must retain ${required}`);
  }

  const executeEnv = asRecord(execute?.env);
  if (
    !isDeepStrictEqual(Object.keys(executeEnv).sort(), [
      "BREV_LAUNCHABLE_ID",
      "GH_TOKEN",
      "NEMOCLAW_BREV_DEFER_CLEANUP",
      "NEMOCLAW_BREV_LAUNCHABLE_IDENTITY_ONLY",
      "WORK_DIR",
    ])
  ) {
    errors.push(`${jobName} execution step must receive only its reviewed environment`);
  }
  if (execute?.run !== "tools/e2e/brev-launchable-e2e.sh" || execute?.["timeout-minutes"] !== 150) {
    errors.push(`${jobName} must execute the trusted shared Launchable harness`);
  }
  if (executeEnv.BREV_LAUNCHABLE_ID !== "${{ vars.NEMOCLAW_STAGING_LAUNCHABLE_ID }}") {
    errors.push(`${jobName} must use the configured staging Launchable`);
  }
  if (
    executeEnv.GH_TOKEN !==
    "${{ github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0') && github.event_name == 'workflow_dispatch' && secrets.NEMOCLAW_IMAGE_DISPATCH_TOKEN || '' }}"
  ) {
    errors.push(`${jobName} image dispatch token must use the trusted manual-dispatch guard`);
  }
  if (
    executeEnv.NEMOCLAW_BREV_DEFER_CLEANUP !== "1" ||
    executeEnv.NEMOCLAW_BREV_LAUNCHABLE_IDENTITY_ONLY !== "1" ||
    executeEnv.WORK_DIR !== "${{ steps.workspace.outputs.work_dir }}"
  ) {
    errors.push(
      `${jobName} must set NEMOCLAW_BREV_DEFER_CLEANUP, NEMOCLAW_BREV_LAUNCHABLE_IDENTITY_ONLY, and WORK_DIR to their reviewed values`,
    );
  }
  for (const forbidden of [
    "BREV_API_KEY",
    "BREV_ORG_ID",
    "NVIDIA_INFERENCE_API_KEY",
    "NEMOCLAW_BREV_LAUNCHABLE_IMAGE_ONLY",
  ]) {
    if (Object.hasOwn(executeEnv, forbidden)) {
      errors.push(`${jobName} execution step must not receive ${forbidden}`);
    }
  }

  const resourceCleanupEnv = asRecord(resourceCleanup?.env);
  if (
    resourceCleanup?.if !== "${{ always() && steps.workspace.outputs.work_dir != '' }}" ||
    resourceCleanup?.["timeout-minutes"] !== 15 ||
    resourceCleanup?.run !== "tools/e2e/brev-launchable-e2e.sh cleanup-owned-workspace" ||
    !isDeepStrictEqual(resourceCleanupEnv, {
      BREV_CREATE_RECONCILE_SECONDS: "120",
      BREV_DELETE_TIMEOUT_SECONDS: "600",
      POLL_SECONDS: "15",
      WORK_DIR: "${{ steps.workspace.outputs.work_dir }}",
    })
  ) {
    errors.push(`${jobName} must reserve and verify exact-name workspace cleanup`);
  }

  for (const currentStep of steps) {
    const currentEnv = asRecord(currentStep.env);
    if (
      Object.hasOwn(currentEnv, "NVIDIA_INFERENCE_API_KEY") ||
      Object.keys(currentEnv).some((key) => /(?:GCP|GOOGLE)_/u.test(key))
    ) {
      errors.push(
        `${jobName} steps must not receive NVIDIA_INFERENCE_API_KEY or GCP_/GOOGLE_ environment identifiers`,
      );
      break;
    }
  }

  if (steps.some((currentStep) => Object.hasOwn(asRecord(currentStep.env), "HOME"))) {
    errors.push(
      `${jobName} steps must use the runner account home so Brev and OpenSSH share SSH configuration`,
    );
  }

  const apiCredentialCleanupEnv = asRecord(apiCredentialCleanup?.env);
  if (
    apiCredentialCleanup?.if !== "always()" ||
    !isDeepStrictEqual(apiCredentialCleanupEnv, {}) ||
    !stringValue(apiCredentialCleanup?.run).includes("$HOME/.brev/credentials.json") ||
    !stringValue(apiCredentialCleanup?.run).includes('rm -f -- "$credentials"') ||
    !stringValue(apiCredentialCleanup?.run).includes('test ! -e "$credentials"')
  ) {
    errors.push(`${jobName} must always remove and verify removal of its Brev API credential file`);
  }
  if (!isDeepStrictEqual(asRecord(upload?.env), {})) {
    errors.push(`${jobName} evidence upload step must not receive environment values`);
  }
}

function validateStagingBrevLaunchableInput(
  errors: string[],
  dispatchInputs: WorkflowRecord,
): void {
  const input = requireInput(errors, dispatchInputs, "include_staging_brev_launchable");
  if (input.type !== "boolean" || input.default !== false) {
    errors.push(
      "workflow_dispatch include_staging_brev_launchable input must be boolean and default to false",
    );
  }
  const description = stringValue(input.description);
  if (
    !description.includes("staging Brev Launchable") ||
    !description.includes("jobs and targets are empty") ||
    !description.includes("full E2E run")
  ) {
    errors.push(
      "workflow_dispatch include_staging_brev_launchable input must document full-run Launchable E2E scope",
    );
  }
}

/** Appends violations that could detach a dispatch receipt from its trusted source and selection. */
function validateTrustedE2eDispatchReceipt(
  errors: string[],
  generateSteps: readonly WorkflowStep[],
): void {
  const dispatchReceipt = requireStep(errors, generateSteps, "Record trusted E2E dispatch receipt");
  if (
    dispatchReceipt?.if !== PRE_CANDIDATE_STEP_CONDITIONS["Record trusted E2E dispatch receipt"]
  ) {
    errors.push("trusted E2E dispatch receipt must run for workflow dispatches only");
  }
  const dispatchReceiptEnv = asRecord(dispatchReceipt?.env);
  const expectedDispatchReceiptEnv = PRE_CANDIDATE_STEP_ENV["Record trusted E2E dispatch receipt"];
  if (!isDeepStrictEqual(dispatchReceiptEnv, expectedDispatchReceiptEnv)) {
    errors.push(
      "trusted E2E dispatch receipt must bind only the authenticated repository, PR, candidate, workflow, run, and dispatch identities",
    );
  }
  if (dispatchReceipt?.shell !== "bash") {
    errors.push("trusted E2E dispatch receipt must use bash");
  }
  for (const fragment of [
    'kind: "nemoclaw-e2e-dispatch-v2"',
    "actor: $actor",
    "repository: $repository",
    'prNumber: (if $prNumber == "" then null else ($prNumber | tonumber) end)',
    "candidateRepository: $candidateRepository",
    "candidateSha: $candidateSha",
    "baseSha: $baseSha",
    "workflowSha: $workflowSha",
    "eventName: $eventName",
    "workflowRunId: $workflowRunId",
    "workflowRunAttempt: $workflowRunAttempt",
    "jobs: $jobs",
    "targets: $targets",
    "allowDgxSparkRunnerQueue: $allowDgxSparkRunnerQueue",
    "allowJetsonDispatch: $allowJetsonDispatch",
    "allowJetsonRunnerQueue: $allowJetsonRunnerQueue",
    "includeStagingBrevLaunchable: $includeStagingBrevLaunchable",
    "--argjson nativeHermesGpuDiagnostic",
    "if $nativeHermesGpuDiagnostic then {nativeHermesGpuDiagnostic: true} else {} end",
    "triggeringActor: $triggeringActor",
    'emptySelectors: ($jobs == "" and $targets == "")',
    '>"$DISPATCH_RECEIPT_DIR/dispatch.json"',
  ]) {
    requireRunContains(errors, dispatchReceipt, fragment);
  }

  const dispatchUpload = requireStep(errors, generateSteps, "Upload trusted E2E dispatch receipt");
  if (dispatchUpload?.if !== PRE_CANDIDATE_STEP_CONDITIONS["Upload trusted E2E dispatch receipt"]) {
    errors.push("trusted E2E dispatch receipt upload must run for workflow dispatches only");
  }
  if (dispatchUpload?.uses !== UPLOAD_E2E_ARTIFACTS_ACTION) {
    errors.push("trusted E2E dispatch receipt upload must use the reviewed pinned action");
  }
  if (
    !isDeepStrictEqual(asRecord(dispatchUpload?.with), {
      name: "e2e-dispatch-${{ github.run_id }}-${{ github.run_attempt }}",
      path: "${{ runner.temp }}/nemoclaw-e2e-dispatch/dispatch.json",
    })
  ) {
    errors.push("trusted E2E dispatch receipt upload must preserve its immutable run identity");
  }

  const authentication = namedStep(generateSteps, "Authenticate manual PR dispatch");
  const candidateCheckout = namedStep(generateSteps, "Check out E2E candidate");
  const authenticationIndex = authentication ? generateSteps.indexOf(authentication) : -1;
  const receiptIndex = dispatchReceipt ? generateSteps.indexOf(dispatchReceipt) : -1;
  const uploadIndex = dispatchUpload ? generateSteps.indexOf(dispatchUpload) : -1;
  const checkoutIndex = candidateCheckout ? generateSteps.indexOf(candidateCheckout) : -1;
  const trustedPrefix = [
    "Build trusted larger-runner routing",
    "Authenticate manual PR dispatch",
    "Record trusted E2E dispatch receipt",
    "Upload trusted E2E dispatch receipt",
  ];
  if (
    !isDeepStrictEqual(
      generateSteps.slice(0, trustedPrefix.length).map((step) => step.name),
      trustedPrefix,
    ) ||
    authenticationIndex < 0 ||
    receiptIndex !== authenticationIndex + 1 ||
    uploadIndex !== receiptIndex + 1 ||
    checkoutIndex <= uploadIndex
  ) {
    errors.push(
      "trusted E2E dispatch receipt must be created and uploaded immediately after authentication and before candidate execution",
    );
  }
}

// Reviewed canonical shell bodies from the trusted generate-matrix prefix.
// Substring checks cannot exclude extra commands before immutable toolchain staging.
const PRE_CANDIDATE_RUN_SHA256: Readonly<Record<string, string>> = {
  "Authenticate manual PR dispatch":
    "36f46e12966405ea303ef16b3c5d4d868f09d5866057015ded7a4a2ea015f655",
  "Record trusted E2E dispatch receipt":
    "2e7b6855f48b461af88745639cb23b08dc33b0b6d279bf4e55d8c89b972ef93e",
  "Authorize Launchable E2E maintainer dispatch":
    "bbf442a006b47016eda56133eb400a48c6931c55364c1220b84327b5ffd6f171",
  "Generate E2E target matrix": "79b86ef51dbb0c98b1d0682037f79310336a9e15bd38aeb72d7aefdf1755274b",
};

function requirePreCandidateEnvironment(
  errors: string[],
  owner: string,
  actual: unknown,
  expected: Readonly<Record<string, string>>,
): void {
  if (!isDeepStrictEqual(actual === undefined ? {} : actual, expected)) {
    errors.push(`trusted pre-candidate ${owner} must preserve its exact reviewed environment`);
  }
}

function validatePreCandidateActions(
  errors: string[],
  steps: WorkflowRecord[],
  candidateCheckout: WorkflowRecord | undefined,
): void {
  const approved = new Map<string, string>([
    ["Upload trusted E2E dispatch receipt", UPLOAD_E2E_ARTIFACTS_ACTION],
    ["Check out trusted E2E planner", "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"],
    [
      "Set up Node for trusted E2E planning",
      "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
    ],
    [
      "Install reviewed npm for trusted E2E planning",
      E2E_ACTION_PROVENANCE.reviewedNpmSetup.reference,
    ],
    [
      "Stage immutable native Podman E2E toolchains",
      E2E_ACTION_PROVENANCE.stageNativePodmanToolchains.reference,
    ],
  ]);
  // Routing and dependency installation already have exact-body checks in their owners.
  // Pin the remaining approved bodies here in addition to their semantic checks.
  const approvedRunSteps = new Set([
    "Build trusted larger-runner routing",
    "Authenticate manual PR dispatch",
    "Record trusted E2E dispatch receipt",
    "Authorize Launchable E2E maintainer dispatch",
    "Install trusted E2E planner dependencies",
    "Generate E2E target matrix",
    "Resolve reviewed candidate OpenShell version",
  ]);
  const seen = new Set<string>();
  for (const step of steps.slice(0, candidateCheckout ? steps.indexOf(candidateCheckout) : 0)) {
    const name = stringValue(step.name);
    const expected = approved.get(name);
    const referenceMatches =
      step.uses === undefined
        ? approvedRunSteps.has(name) && typeof step.run === "string"
        : expected !== undefined && step.uses === expected && step.run === undefined;
    if (seen.has(name) || !referenceMatches) {
      errors.push(
        "native Podman staging must run with only approved actions before candidate checkout",
      );
    }
    requirePreCandidateEnvironment(
      errors,
      `step ${name}`,
      step.env,
      PRE_CANDIDATE_STEP_ENV[name] ?? {},
    );
    if (
      step.if !== PRE_CANDIDATE_STEP_CONDITIONS[name] ||
      step["continue-on-error"] !== undefined
    ) {
      errors.push(
        `trusted pre-candidate step ${name} must preserve its reviewed execution condition and failure propagation`,
      );
    }
    if (step.run !== undefined && step.shell !== PRE_CANDIDATE_STEP_SHELLS[name]) {
      errors.push(`trusted pre-candidate step ${name} must preserve its reviewed shell`);
    }
    if (step["working-directory"] !== undefined) {
      errors.push(
        `trusted pre-candidate step ${name} must preserve its reviewed working directory`,
      );
    }
    const expectedRunSha256 = PRE_CANDIDATE_RUN_SHA256[name];
    if (
      expectedRunSha256 !== undefined &&
      createHash("sha256").update(stringValue(step.run).trimEnd()).digest("hex") !==
        expectedRunSha256
    ) {
      errors.push(
        `trusted pre-candidate step ${name} must preserve its exact reviewed command body`,
      );
    }
    seen.add(name);
  }
}

function validateTrustedE2ePlannerBoundary(
  errors: string[],
  generateSteps: WorkflowRecord[],
  generate: WorkflowRecord | undefined,
  candidateCheckout: WorkflowRecord | undefined,
): void {
  const trustedPlannerCheckout = requireStep(
    errors,
    generateSteps,
    "Check out trusted E2E planner",
  );
  const trustedPlannerSetup = requireStep(
    errors,
    generateSteps,
    "Set up Node for trusted E2E planning",
  );
  const trustedPlannerInstall = requireStep(
    errors,
    generateSteps,
    "Install trusted E2E planner dependencies",
  );
  const trustedNpmInstall = requireStep(
    errors,
    generateSteps,
    "Install reviewed npm for trusted E2E planning",
  );
  requireFullShaAction(errors, trustedPlannerCheckout, "trusted E2E planner checkout");
  if (
    !isDeepStrictEqual(asRecord(trustedPlannerCheckout?.with), {
      repository: "${{ github.repository }}",
      ref: "${{ github.workflow_sha }}",
      "fetch-depth": 0,
      "persist-credentials": false,
    })
  ) {
    errors.push("trusted E2E planner checkout must use the workflow commit without credentials");
  }
  requireFullShaAction(errors, trustedPlannerSetup, "trusted E2E planner Node setup");
  if (Object.keys(asRecord(trustedPlannerSetup?.with)).some((key) => key !== "node-version")) {
    errors.push("trusted E2E planner must not enable additional Node setup inputs");
  }
  if (trustedNpmInstall?.uses !== E2E_ACTION_PROVENANCE.reviewedNpmSetup.reference) {
    errors.push("trusted E2E planner must install reviewed npm from an immutable action");
  }
  if (trustedPlannerInstall?.run !== "npm ci --ignore-scripts --no-audit --no-fund") {
    errors.push("trusted E2E planner dependencies must install without lifecycle scripts");
  }
  const trustedPlannerIndex = trustedPlannerCheckout
    ? generateSteps.indexOf(trustedPlannerCheckout)
    : -1;
  const trustedSetupIndex = trustedPlannerSetup ? generateSteps.indexOf(trustedPlannerSetup) : -1;
  const trustedNpmIndex = trustedNpmInstall ? generateSteps.indexOf(trustedNpmInstall) : -1;
  const trustedInstallIndex = trustedPlannerInstall
    ? generateSteps.indexOf(trustedPlannerInstall)
    : -1;
  const generateIndex = generate ? generateSteps.indexOf(generate) : -1;
  const candidateCheckoutIndex = candidateCheckout ? generateSteps.indexOf(candidateCheckout) : -1;
  const version = requireStep(
    errors,
    generateSteps,
    "Resolve reviewed candidate OpenShell version",
  );
  const versionIndex = version ? generateSteps.indexOf(version) : -1;
  if (
    versionIndex <= generateIndex ||
    versionIndex >= candidateCheckoutIndex ||
    version?.id !== "openshell_version" ||
    version?.run !== "node --no-warnings tools/e2e/candidate-openshell-version.mts"
  ) {
    errors.push(
      "candidate OpenShell selection must use the trusted verifier before candidate checkout",
    );
  }
  if (
    trustedPlannerIndex < 0 ||
    trustedSetupIndex <= trustedPlannerIndex ||
    trustedNpmIndex <= trustedSetupIndex ||
    trustedInstallIndex <= trustedNpmIndex ||
    generateIndex <= trustedInstallIndex ||
    candidateCheckoutIndex <= generateIndex
  ) {
    errors.push("trusted E2E planning must finish before candidate checkout and execution");
  }

  const generateEnv = asRecord(generate?.env);
  if (
    generateEnv.NEMOCLAW_E2E_CREDENTIALS_ALLOWED !==
    "${{ (inputs.checkout_sha == '' || steps.candidate_authorization.outputs.nvidia_owned == 'true') && 'true' || 'false' }}"
  ) {
    errors.push("matrix generation step must bind NVIDIA-owned candidate authorization");
  }
}

function validateNativePodmanDockerIsolationWorkflow(workflow: WorkflowRecord): string[] {
  const errors: string[] = [];
  const jobs = asRecord(workflow.jobs);
  for (const [jobName, jobValue] of Object.entries(jobs)) {
    const jobSteps = asSteps(asRecord(jobValue).steps);
    const setupIndex = jobSteps.findIndex(
      (step) => step.uses === E2E_ACTION_PROVENANCE.nativePodmanRuntime.reference,
    );
    if (setupIndex < 0) continue;
    const setupInputs = asRecord(jobSteps[setupIndex]!.with);
    const preservesDockerCli = setupInputs["isolate-docker-cli"] === "false";
    if (jobName === "portable-hermes-finalization" && !preservesDockerCli) {
      errors.push(
        "portable-hermes-finalization must retain the Docker client for its Podman compatibility proof",
      );
    }
    if (jobName !== "portable-hermes-finalization" && preservesDockerCli) {
      errors.push(`${jobName} must not retain the Docker client during native Podman execution`);
    }
    const restores = jobSteps
      .map((step, index) => ({ index, step }))
      .filter(
        ({ step }) => step.uses === E2E_ACTION_PROVENANCE.restoreNativePodmanRuntime.reference,
      );
    const preSetupRestores = restores.filter(({ index }) => index < setupIndex);
    const postSetupRestores = restores.filter(({ index }) => index > setupIndex);
    const requiresStaleRecovery = new Set([
      "hermes-gpu-startup",
      "portable-hermes-finalization",
    ]).has(jobName);
    const expectedPreRestoreName =
      jobName === "portable-hermes-finalization"
        ? "Recover stale Docker isolation before Portable Podman E2E"
        : "Recover Docker CLI before native Podman E2E";
    const expectedPreRestoreCondition =
      jobName === "portable-hermes-finalization"
        ? ""
        : "${{ matrix.runtime_provider == 'podman' }}";
    const expectedPostRestoreCondition =
      jobName === "portable-hermes-finalization"
        ? "always()"
        : "${{ always() && matrix.runtime_provider == 'podman' }}";
    if (
      requiresStaleRecovery &&
      (preSetupRestores.length !== 1 ||
        preSetupRestores[0]!.index !== setupIndex - 1 ||
        preSetupRestores[0]!.step.name !== expectedPreRestoreName ||
        stringValue(preSetupRestores[0]!.step.if) !== expectedPreRestoreCondition ||
        !isDeepStrictEqual(asRecord(preSetupRestores[0]!.step.with), { enabled: "true" }))
    ) {
      errors.push(
        `${jobName} must recover stale Docker CLI isolation immediately before native Podman setup`,
      );
    }
    if (!requiresStaleRecovery && preSetupRestores.length !== 0) {
      errors.push(`${jobName} must not restore Docker before native Podman setup`);
    }
    const resultUploads = jobSteps
      .map((step, index) => ({ index, step }))
      .filter(({ step }) => step.uses === E2E_ACTION_PROVENANCE.uploadArtifacts.reference);
    const finalResultUploadIndex = Math.max(
      ...resultUploads.map(({ index }) => index),
      Number.NEGATIVE_INFINITY,
    );
    if (
      postSetupRestores.length !== 1 ||
      stringValue(postSetupRestores[0]!.step.if) !== expectedPostRestoreCondition ||
      !isDeepStrictEqual(asRecord(postSetupRestores[0]!.step.with), { enabled: "true" })
    ) {
      errors.push(
        `${jobName} must restore the Docker CLI exactly once after native Podman execution`,
      );
    }
    if (
      resultUploads.length === 0 ||
      (postSetupRestores.length === 1 && postSetupRestores[0]!.index <= finalResultUploadIndex)
    ) {
      errors.push(`${jobName} must keep Docker unavailable through result artifact upload`);
    }
  }
  return errors;
}

type RecordValue = Record<string, unknown>;
type Step = { name?: unknown; run?: unknown; if?: unknown };

const RUNTIME =
  "/usr/local/libexec/nemoclaw/portable-crun.${{ github.run_id }}.${{ github.run_attempt }}";
const SHA256 = "2aa6b7024a9c9f153895c0d11ae233d3758f54844011c3a039e3e89048d01d42";

function record(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : {};
}

function step(steps: Step[], name: string): Step {
  const matches = steps.filter((candidate) => candidate.name === name);
  return matches.length === 1 ? matches[0]! : {};
}

function containsAll(run: unknown, fragments: string[]): boolean {
  return typeof run === "string" && fragments.every((fragment) => run.includes(fragment));
}

function ordered(run: unknown, earlier: string, later: string): boolean {
  if (typeof run !== "string") return false;
  const first = run.indexOf(earlier);
  return first >= 0 && run.indexOf(later) > first;
}

/** Protects the reviewed runtime downloaded before candidate checkout and its fail-closed teardown. */
export function validatePortableCrunWorkflow(workflow: unknown): string[] {
  const job = record(record(record(workflow).jobs)["portable-hermes-finalization"]);
  const steps = Array.isArray(job.steps) ? (job.steps as Step[]) : [];
  const select = step(steps, "Select pinned compatible Portable crun");
  const probe = step(steps, "Prove Portable Podman OCI execution before Hermes");
  const live = step(steps, "Run Portable Hermes finalization live Vitest test");
  const retain = step(steps, "Retain Portable Podman process headroom");
  const upload = step(steps, "Upload Portable Hermes finalization artifacts");
  const remove = step(steps, "Remove pinned Portable crun");
  const restore = step(steps, "Restore Docker and retire Portable Podman runtime");
  const fallback = step(steps, "Remove pinned Portable crun after restoration");
  const checkout = step(steps, "Check out the exact candidate");
  const errors: string[] = [];

  if (
    !containsAll(select.run, [
      "--proto '=https'",
      "--proto-redir '=https'",
      "--tlsv1.2",
      "https://github.com/containers/crun/releases/download/1.28/crun-1.28-linux-amd64",
      `expected_sha=${SHA256}`,
      "sha256sum --check --strict",
      `runtime=${RUNTIME}`,
      "sudo install --owner=root --group=root --mode=0755",
      "sudo stat -c '%u:%g:%a'",
      "sudo sha256sum",
      "crun version 1.28",
      "[engine.runtimes]",
      'crun = ["%s"]',
    ]) ||
    !ordered(select.run, "sha256sum --check --strict", "sudo install")
  )
    errors.push(
      "Portable crun must retain its HTTPS, digest, root-owned installation, and runtime mapping controls",
    );

  if (
    !containsAll(select.run, [
      '/usr/bin/systemctl --user restart "$service"',
      'podman --url "unix://$socket" info --format json',
      "podman info --format json",
      "(.host.ociRuntime.path // .Host.OCIRuntime.Path) == $runtime",
      "remoteServiceSelected: true",
      "localCliSelected: true",
    ]) ||
    !ordered(select.run, 'restart "$service"', 'podman --url "unix://$socket" info')
  )
    errors.push(
      "Portable crun must be selected by both the restarted API service and local build client",
    );

  if (
    !containsAll(probe.run, [
      'podman --url "unix://${OPENSHELL_PODMAN_SOCKET:?}" run --rm --pull=always',
      "docker.io/library/registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373",
    ]) ||
    !containsAll(live.run, [`--runtime "${RUNTIME}"`])
  ) {
    errors.push(
      "Portable crun must execute the pinned OCI probe and Hermes build through the selected runtime",
    );
  }

  if (
    !containsAll(retain.run, [
      "portable-podman-crun-authority",
      "portable-podman-process-headroom",
    ]) ||
    retain.if !== "always()"
  ) {
    errors.push("Portable crun selection and headroom evidence must survive failed jobs");
  }

  if (
    remove.if !== "always()" ||
    !containsAll(remove.run, [
      `runtime=${RUNTIME}`,
      'manager_state="$(/usr/bin/systemctl is-active',
      'user_systemctl stop "$service.socket" "$service.service"',
      'user_systemctl is-active "$service.socket"',
      'user_systemctl is-active "$service.service"',
      '"$socket_state" != inactive',
      '"$service_state" != inactive',
      '"$manager_state" != inactive',
      "sudo test ! -L",
      "sudo stat -c '%u:%g' \"$runtime\"",
      "== 0:0",
      'sudo rm -f -- "$runtime"',
      'sudo test ! -e "$runtime"',
    ]) ||
    !ordered(remove.run, "user_systemctl stop", 'sudo rm -f -- "$runtime"') ||
    !ordered(remove.run, '"$service_state" != inactive', 'sudo rm -f -- "$runtime"')
  )
    errors.push(
      "Portable crun teardown must stop and verify the service before removing the root-owned runtime",
    );

  if (
    fallback.if !== "always()" ||
    !containsAll(fallback.run, [
      `runtime=${RUNTIME}`,
      'manager_state="$(/usr/bin/systemctl is-active',
      "user_systemctl is-active nemoclaw-native-podman-e2e.socket",
      "user_systemctl is-active nemoclaw-native-podman-e2e.service",
      '"$socket_state" != inactive',
      '"$service_state" != inactive',
      '"$manager_state" != inactive',
      'sudo test -f "$runtime"',
      'sudo test ! -L "$runtime"',
      "sudo stat -c '%u:%g'",
      "== 0:0",
      'sudo rm -f -- "$runtime"',
      'sudo test ! -e "$runtime"',
    ]) ||
    !ordered(fallback.run, '"$service_state" != inactive', 'sudo rm -f -- "$runtime"')
  )
    errors.push("Portable crun must retain a safe post-restoration removal fallback");

  const positions = [select, checkout, probe, live, retain, upload, remove, restore, fallback].map(
    (item) => steps.indexOf(item),
  );
  if (
    positions.some((position) => position < 0) ||
    positions.some((position, index) => index > 0 && position <= positions[index - 1]!)
  ) {
    errors.push(
      "Portable crun trust, evidence, and teardown steps must retain their reviewed order",
    );
  }
  return errors;
}

/** Returns workflow contract violations before a caller dispatches E2E jobs with credentials or external resources. */
export function validateE2eWorkflow(workflowValue: unknown): string[] {
  const workflow = asRecord(workflowValue);
  const errors: string[] = [];
  errors.push(...validateE2eWorkspaceBootstrapBoundary(workflow));
  errors.push(...validateUploadE2eArtifactsWorkflowBoundary(workflow));
  errors.push(...validateHermesDashboardWorkflow(workflow as unknown as HermesDashboardWorkflow));
  errors.push(...validateHermesGpuStartupWorkflow(workflow));
  errors.push(...validateManagedImageMultiarchWorkflow(workflow));
  errors.push(...validateManagedImageProtectedRuntimeWorkflow(workflow));
  errors.push(
    ...validateOpenShellGatewayAuthContractWorkflow(
      workflow as unknown as OpenShellGatewayAuthContractWorkflow,
    ),
  );
  errors.push(...validateE2eOperationsWorkflow(workflow as unknown as OperationsWorkflow));
  errors.push(...validateStandardProfileWorkflowBoundary(workflow));
  errors.push(...validateTrustedHermesSwapWorkflow(workflow));
  errors.push(...validateRunnerComparisonWorkflowBoundary(workflow));
  errors.push(...validateNativePodmanDockerIsolationWorkflow(workflow));
  errors.push(...validatePortableCrunWorkflow(workflow));
  errors.push(...validatePortableHermesCliArtifactRestoreAction(workflow));
  const triggers = asRecord(workflow.on ?? workflow[true as unknown as string]);

  const workflowDispatch = requireWorkflowDispatch(errors, triggers);
  requirePushRun(errors, triggers);
  rejectUnexpectedTriggers(errors, triggers);

  const dispatchInputs = asRecord(workflowDispatch.inputs);
  requireInput(errors, dispatchInputs, "targets");
  validateFullE2eConcurrency(errors, workflow);
  validateStagingBrevLaunchableInput(errors, dispatchInputs);
  const nativeDiagnosticInput = requireInput(
    errors,
    dispatchInputs,
    "native_hermes_gpu_diagnostic",
  );
  if (nativeDiagnosticInput.type !== "boolean" || nativeDiagnosticInput.default !== false) {
    errors.push("native_hermes_gpu_diagnostic must be boolean and default to false");
  }
  validateInferenceModeInput(errors, workflow, dispatchInputs);
  const jobsInput = requireInput(errors, dispatchInputs, "jobs");
  const jobsDescription = stringValue(jobsInput.description);
  if (!jobsDescription.includes("include_staging_brev_launchable")) {
    errors.push(
      "workflow_dispatch jobs input description must identify how to include staging Brev Launchable",
    );
  }
  if (!jobsDescription.includes("staging-brev-launchable-identity")) {
    errors.push(
      "workflow_dispatch jobs input must document the explicit Launchable identity smoke selector",
    );
  }
  if (Object.hasOwn(dispatchInputs, "test_filter")) {
    errors.push("workflow_dispatch must not expose legacy test_filter input");
  }

  const permissions = asRecord(workflow.permissions);
  if (permissions.contents !== "read") errors.push("workflow permissions.contents must be read");

  const jobs = asRecord(workflow.jobs);
  if (
    asRecord(asRecord(jobs["generate-matrix"]).outputs).hermes_gpu_native_diagnostic_matrix !==
    "${{ steps.matrix.outputs.hermes_gpu_native_diagnostic_matrix }}"
  ) {
    errors.push("native Hermes GPU diagnostics must use the trusted planner matrix output");
  }
  if (Object.hasOwn(jobs, "staging-brev-launchable-readiness")) {
    errors.push("workflow must not define superseded staging-brev-launchable-readiness job");
  }
  if (Object.hasOwn(jobs, "openshell-gateway-upgrade")) {
    errors.push("workflow must not define superseded openshell-gateway-upgrade job");
  }
  const expectedRunName =
    "${{ inputs.checkout_sha != '' && format('E2E PR #{0} ({1})', inputs.pr_number, inputs.correlation_id) || inputs.correlation_id != '' && inputs.include_staging_brev_launchable && inputs.jobs == '' && inputs.targets == '' && !inputs.allow_jetson_dispatch && format('E2E full {0} ({1})', github.ref_name, inputs.correlation_id) || inputs.include_staging_brev_launchable && inputs.jobs == '' && inputs.targets == '' && !inputs.allow_jetson_dispatch && format('E2E full {0}', github.ref_name) || inputs.correlation_id != '' && format('E2E {0} ({1})', github.ref_name, inputs.correlation_id) || format('E2E {0}', github.ref_name) }}";
  if (workflow["run-name"] !== expectedRunName) {
    errors.push("workflow run-name must expose the unique manual-dispatch correlation ID");
  }
  errors.push(...validateJetsonDispatchBoundary(workflow));
  errors.push(...validateDgxStationDispatchBoundary(workflow));
  const { errors: inventoryErrors, inventory: freeStandingInventory } =
    deriveFreeStandingJobsInventoryFromJobs(jobs);
  errors.push(...inventoryErrors);
  validateFreeStandingInventoryBoundary(errors, jobs, freeStandingInventory);
  validateDockerHubAuthBoundary(errors, jobs);
  const generateMatrix = asRecord(jobs["generate-matrix"]);
  if (Object.keys(generateMatrix).length === 0) errors.push("workflow missing generate-matrix job");
  if (generateMatrix["runs-on"] !== "ubuntu-latest") {
    errors.push("generate-matrix job must run on ubuntu-latest");
  }
  if (generateMatrix["timeout-minutes"] !== 10) {
    errors.push("generate-matrix job must keep the 10 minute timeout");
  }
  const generateOutputs = asRecord(generateMatrix.outputs);
  if (generateOutputs.matrix !== "${{ steps.matrix.outputs.matrix }}") {
    errors.push("generate-matrix job must expose trusted planner matrix output");
  }
  if (generateOutputs.test_matrix !== "${{ steps.matrix.outputs.test_matrix }}") {
    errors.push("generate-matrix job must expose test_matrix output");
  }
  if (generateOutputs.openshell_version !== "${{ steps.openshell_version.outputs.version }}") {
    errors.push("generate-matrix must expose the reviewed candidate OpenShell version");
  }
  for (const field of ["supervisor_image", "runtime_provenance"]) {
    if (
      generateOutputs[`openshell_${field}`] !== `\${{ steps.openshell_version.outputs.${field} }}`
    ) {
      errors.push(`generate-matrix must expose the reviewed candidate OpenShell ${field}`);
    }
  }
  if (
    asRecord(asRecord(jobs["external-gateway-health"]).env).NEMOCLAW_OPENSHELL_PIN_VERSION !==
    "${{ needs.generate-matrix.outputs.openshell_version }}"
  ) {
    errors.push("external-gateway-health must use the reviewed candidate OpenShell version");
  }
  if (generateOutputs.hermes_selected !== "${{ steps.matrix.outputs.hermes_selected }}") {
    errors.push("generate-matrix job must expose hermes_selected output");
  }
  if (generateOutputs.explicit_only_jobs !== "${{ steps.matrix.outputs.explicit_only_jobs }}") {
    errors.push("generate-matrix job must expose explicit_only_jobs output");
  }
  if (
    generateOutputs.release_required_jobs !== "${{ steps.matrix.outputs.release_required_jobs }}"
  ) {
    errors.push("generate-matrix job must expose release_required_jobs output");
  }
  const generateSteps = asSteps(generateMatrix.steps);
  requireNoDispatchInputInterpolation(errors, generateSteps);
  const generateCheckout = requireStep(errors, generateSteps, "Check out E2E candidate");
  if (!generateCheckout) errors.push("generate-matrix job missing checkout step");
  requireFullShaAction(errors, generateCheckout, "generate-matrix checkout");
  if (asRecord(generateCheckout?.with)["persist-credentials"] !== false) {
    errors.push("generate-matrix checkout step must set persist-credentials=false");
  }
  const stagingSteps = generateSteps.filter(
    (step) =>
      step.name === "Stage immutable native Podman E2E toolchains" ||
      isNativePodmanStagingReference(step.uses),
  );
  const staging = stagingSteps[0];
  if (
    stagingSteps.length !== 1 ||
    staging?.name !== "Stage immutable native Podman E2E toolchains" ||
    staging?.uses !== E2E_ACTION_PROVENANCE.stageNativePodmanToolchains.reference
  ) {
    errors.push("native Podman staging must use exactly one reviewed action reference");
  }
  if (
    generateMatrix.if !==
      "${{ !cancelled() && (needs.package-openshell-sdk.result == 'success' || (needs.package-openshell-sdk.result == 'skipped' && inputs.checkout_sha != '' && (inputs.jobs == 'native-runtime-qualification-producer' || inputs.jobs == 'llama-cpp-dgx-spark-qualification') && inputs.targets == '')) }}" ||
    generateMatrix["continue-on-error"] !== undefined ||
    staging?.if !== undefined ||
    staging?.["continue-on-error"] !== undefined ||
    asRecord(staging?.with).enabled !==
      "${{ (contains(format(',{0},', inputs.gateway_runtimes || inputs.gateway_runtime || 'docker'), ',podman,') || contains(fromJSON(steps.matrix.outputs.selected_jobs), 'portable-hermes-finalization')) && 'true' || 'false' }}" ||
    asRecord(staging?.with)["github-token"] !== "${{ github.token }}"
  ) {
    errors.push(
      "native Podman staging must preserve runtime selection, token, and fail-closed execution",
    );
  }
  for (const boundary of [
    generateCheckout,
    generateSteps.find((step) => step.name === "Prepare E2E workspace"),
  ]) {
    if (
      !staging ||
      !boundary ||
      generateSteps.indexOf(staging) >= generateSteps.indexOf(boundary)
    ) {
      errors.push(
        "native Podman staging must precede candidate checkout and workspace preparation",
      );
      break;
    }
  }
  requirePreCandidateEnvironment(errors, "workflow", workflow.env, PRE_CANDIDATE_WORKFLOW_ENV);
  if (
    asRecord(asRecord(workflow.defaults).run).shell !== undefined ||
    asRecord(asRecord(generateMatrix.defaults).run).shell !== undefined
  ) {
    errors.push("trusted pre-candidate scripts must not inherit a custom default shell");
  }

  if (
    asRecord(asRecord(workflow.defaults).run)["working-directory"] !== undefined ||
    asRecord(asRecord(generateMatrix.defaults).run)["working-directory"] !== undefined
  ) {
    errors.push("trusted pre-candidate scripts must not inherit a custom working directory");
  }
  requirePreCandidateEnvironment(errors, "generate-matrix job", generateMatrix.env, {});
  validatePreCandidateActions(errors, generateSteps, generateCheckout);
  validateLargerRunnerRouting(errors, jobs, generateMatrix, generateSteps, generateCheckout);
  const generate = requireStep(errors, generateSteps, "Generate E2E target matrix");
  validateTrustedE2ePlannerBoundary(errors, generateSteps, generate, generateCheckout);
  const generateEnv = asRecord(generate?.env);
  if (generateEnv.JOBS !== "${{ inputs.jobs }}") {
    errors.push("matrix generation step must pass jobs through JOBS env");
  }
  if (generateEnv.TARGETS !== "${{ inputs.targets }}") {
    errors.push("matrix generation step must pass targets through TARGETS env");
  }
  validateInferenceModeGeneration(errors, generate, generateEnv);
  requireRunContains(errors, generate, "npx --no-install tsx tools/e2e/workflow-plan.mts");
  requireRunContains(errors, generate, "--ci-output");
  requireRunContains(errors, generate, "git diff --name-only --diff-filter=ACMRD");
  requireRunContains(errors, generate, "GITHUB_OUTPUT");
  validateTrustedE2eDispatchReceipt(errors, generateSteps);

  const liveTargets = asRecord(jobs["live"]);
  if (Object.keys(liveTargets).length === 0) errors.push("workflow missing live job");
  if (liveTargets.name !== "${{ matrix.label }}") {
    errors.push("live job name must expose the semantic matrix label");
  }
  if (liveTargets["runs-on"] !== "${{ matrix.runner }}") {
    errors.push("live job must run on the matrix runner");
  }
  if (liveTargets["timeout-minutes"] !== "${{ matrix.timeout_minutes }}") {
    errors.push("live job timeout must come from the typed target matrix");
  }
  if (
    !isDeepStrictEqual(liveTargets.needs, [
      "base-image-publication",
      "generate-matrix",
      "package-openshell-sdk",
    ])
  ) {
    errors.push(
      "live job must depend on base-image-publication, generate-matrix, and package-openshell-sdk",
    );
  }
  if (liveTargets.if !== "${{ needs.generate-matrix.outputs.matrix != '[]' }}") {
    errors.push("live job must run whenever the trusted planner emits typed targets");
  }
  const strategy = asRecord(liveTargets.strategy);
  if (strategy["fail-fast"] !== false) {
    errors.push("live strategy.fail-fast must be false");
  }
  const matrix = asRecord(strategy.matrix);
  if (matrix.include !== "${{ fromJSON(needs.generate-matrix.outputs.matrix) }}") {
    errors.push("live matrix.include must come from generate-matrix output");
  }

  const jobEnv = asRecord(liveTargets.env);
  if (jobEnv.NEMOCLAW_RUN_LIVE_E2E !== "1") {
    errors.push("live job must set NEMOCLAW_RUN_LIVE_E2E=1");
  }
  validateHostedCompatibleInferenceFlag(errors, "live", jobEnv);
  if (!stringValue(jobEnv.E2E_ARTIFACT_DIR).includes("e2e-artifacts/live")) {
    errors.push("live job must write artifacts under e2e-artifacts/live");
  }
  if (stringValue(jobEnv.E2E_ARTIFACT_DIR).includes("${{ matrix.id }}")) {
    errors.push("live job E2E_ARTIFACT_DIR must be the Vitest artifact parent");
  }
  if (!stringValue(jobEnv.NEMOCLAW_CLI_BIN).includes("bin/nemoclaw.js")) {
    errors.push("live job must point NEMOCLAW_CLI_BIN at the repo CLI");
  }
  requireEnvDoesNotExposeSecret(errors, "live job", jobEnv, "NVIDIA_INFERENCE_API_KEY");

  const steps = asSteps(liveTargets.steps);
  requireNoDispatchInputInterpolation(errors, steps);
  for (const step of steps) {
    if (step.name !== "Run live E2E tests") {
      requireEnvDoesNotExposeSecret(
        errors,
        `step '${step.name ?? step.uses ?? "<unnamed>"}'`,
        asRecord(step.env),
        "NVIDIA_INFERENCE_API_KEY",
      );
    }
  }

  const checkout = steps.find((step) => stringValue(step.uses).startsWith("actions/checkout@"));
  if (!checkout) errors.push("live job missing checkout step");
  requireFullShaAction(errors, checkout, "checkout");
  if (asRecord(checkout?.with)["persist-credentials"] !== false) {
    errors.push("checkout step must set persist-credentials=false");
  }

  const dcodeTargetIf = "${{ matrix.id == 'ubuntu-repo-cloud-langchain-deepagents-code' }}";
  const dcodeDockerTargetIf =
    "${{ matrix.id == 'ubuntu-repo-cloud-langchain-deepagents-code' && matrix.runtime_provider == 'docker' }}";
  const configureTrace = requireStep(errors, steps, "Configure live E2E trace directory");
  const configureTraceEnv = asRecord(configureTrace?.env);
  if (configureTraceEnv.TARGET_ID !== "${{ matrix.id }}") {
    errors.push("live trace setup step must pass matrix.id through TARGET_ID env");
  }
  if (configureTrace?.["if"] !== undefined) {
    errors.push("live trace setup step must run before live E2E tests without an if condition");
  }
  if (stringValue(jobEnv.NEMOCLAW_TRACE_DIR).length > 0) {
    errors.push("live job must not set NEMOCLAW_TRACE_DIR at job scope");
  }
  requireRunContains(errors, configureTrace, "NEMOCLAW_TRACE_DIR=%s");
  requireRunContains(errors, configureTrace, "${RUNNER_TEMP}/nemoclaw-e2e-traces/${TARGET_ID}");
  requireRunContains(errors, configureTrace, '>> "${GITHUB_ENV}"');

  const dcodeHostDependencies = requireStep(
    errors,
    steps,
    "Install Deep Agents Code TUI host dependencies",
  );
  validateHostDependencyActionStep(
    errors,
    "live",
    steps,
    "Install Deep Agents Code TUI host dependencies",
    ["expect"],
  );
  if (dcodeHostDependencies?.if !== dcodeTargetIf) {
    errors.push("live DCode TUI host dependencies must be scoped to the typed DCode target");
  }

  const prepareWorkspace = requireStep(errors, steps, "Prepare E2E workspace");
  if (
    dcodeHostDependencies &&
    prepareWorkspace &&
    steps.indexOf(dcodeHostDependencies) >= steps.indexOf(prepareWorkspace)
  ) {
    errors.push("live DCode TUI host dependencies must be installed before workspace prep");
  }

  const dcodeProfileImportGate = requireStep(
    errors,
    steps,
    "Verify DCode profile import gate rejects missing base dependencies",
  );
  if (
    Object.hasOwn(asRecord(dcodeProfileImportGate?.env), "NEMOCLAW_DCODE_PROFILE_GATE_BASE_IMAGE")
  ) {
    errors.push(
      "live DCode profile import gate must build the reviewed repository base without an override",
    );
  }
  if (dcodeProfileImportGate?.["if"] !== dcodeDockerTargetIf) {
    errors.push("live DCode profile import gate must be scoped to the typed DCode target");
  }
  if (dcodeProfileImportGate?.shell !== "bash") {
    errors.push("live DCode profile import gate must use bash");
  }
  if (
    stringValue(dcodeProfileImportGate?.run).trim() !==
    "bash scripts/check-dcode-profile-import-gate.sh"
  ) {
    errors.push("live DCode profile import gate must run the reviewed negative-build script");
  }
  const dcodeGateIndex = dcodeProfileImportGate
    ? steps.indexOf(dcodeProfileImportGate)
    : steps.length;
  const routesDcodeBuildsThroughBuildx = steps.slice(0, dcodeGateIndex).some((step) => {
    const stepCanRunForDcode =
      step["if"] === undefined ||
      step["if"] === dcodeTargetIf ||
      step["if"] === dcodeDockerTargetIf;
    const run = stringValue(step.run);
    return (
      stepCanRunForDcode &&
      (stringValue(step.uses).startsWith("docker/setup-buildx-action@") ||
        /BUILDX_BUILDER(?:=|<<)/u.test(run) ||
        /docker\s+buildx\s+use(?:\s|$)/u.test(run))
    );
  });
  if (
    Object.hasOwn(jobEnv, "BUILDX_BUILDER") ||
    Object.hasOwn(asRecord(dcodeProfileImportGate?.env), "BUILDX_BUILDER") ||
    routesDcodeBuildsThroughBuildx
  ) {
    errors.push(
      "live DCode profile import gate must keep its local image chain on the Docker engine",
    );
  }

  const runVitest = requireStep(errors, steps, "Run live E2E tests");
  if (
    prepareWorkspace &&
    dcodeProfileImportGate &&
    steps.indexOf(prepareWorkspace) >= steps.indexOf(dcodeProfileImportGate)
  ) {
    errors.push("live DCode profile import gate must run after workspace prep");
  }
  if (
    dcodeProfileImportGate &&
    runVitest &&
    steps.indexOf(dcodeProfileImportGate) >= steps.indexOf(runVitest)
  ) {
    errors.push("live DCode profile import gate must run before live E2E tests");
  }
  const runVitestEnv = asRecord(runVitest?.env);
  if (runVitestEnv.E2E_TARGET_ID !== "${{ matrix.id }}") {
    errors.push("live E2E step must bind risk-signal identity to matrix.id");
  }
  if (runVitestEnv.TARGET_ID !== "${{ matrix.id }}") {
    errors.push("live E2E step must pass matrix.id through TARGET_ID env");
  }
  if (runVitestEnv.NVIDIA_INFERENCE_API_KEY !== GUARDED_LIVE_E2E_INFERENCE_KEY) {
    errors.push(
      "live E2E step must guard NVIDIA_INFERENCE_API_KEY behind a trusted main run or an authorized NVIDIA-owned PR dispatch",
    );
  }
  if (
    [asRecord(workflow.env), jobEnv, runVitestEnv].some((env) =>
      ["TAVILY_API_KEY", "NEMOCLAW_E2E_TAVILY_AUTHENTICATED"].some((key) =>
        Object.hasOwn(env, key),
      ),
    )
  ) {
    errors.push(
      "hosted live E2E must not define TAVILY_API_KEY or NEMOCLAW_E2E_TAVILY_AUTHENTICATED",
    );
  }
  requireRunContains(errors, runVitest, "tools/e2e/live-vitest-invocation.mts run --test-path");
  requireRunContains(errors, runVitest, "test/e2e/live/registry-targets.test.ts");
  requireRunContains(errors, runVitest, '"^${TARGET_ID}:"');

  const sanitizeTrace = requireStep(errors, steps, "Build trusted live E2E timing summary");
  const sanitizeTraceEnv = asRecord(sanitizeTrace?.env);
  if (sanitizeTrace?.["if"] !== "always()") {
    errors.push("live trace sanitizer must always run");
  }
  if (sanitizeTraceEnv.TARGET_ID !== "${{ matrix.id }}") {
    errors.push("live trace sanitizer must pass matrix.id through TARGET_ID env");
  }
  requireRunContains(errors, sanitizeTrace, "${RUNNER_TEMP}/nemoclaw-e2e-traces/${TARGET_ID}");
  requireRunContains(
    errors,
    sanitizeTrace,
    '[ "${NEMOCLAW_TRACE_DIR}" != "${expected_trace_dir}" ]',
  );
  requireRunContains(errors, sanitizeTrace, "scripts/e2e/sanitize-trace-timing.py");
  requireRunFragmentBefore(
    errors,
    sanitizeTrace,
    'expected_trace_dir="${RUNNER_TEMP}/nemoclaw-e2e-traces/${TARGET_ID}"',
    "python3 scripts/e2e/sanitize-trace-timing.py",
  );
  requireRunFragmentBefore(
    errors,
    sanitizeTrace,
    '[ "${NEMOCLAW_TRACE_DIR}" != "${expected_trace_dir}" ]',
    "python3 scripts/e2e/sanitize-trace-timing.py",
  );
  requireRunContains(errors, sanitizeTrace, '"${NEMOCLAW_TRACE_DIR}"');
  requireRunContains(errors, sanitizeTrace, '"${E2E_ARTIFACT_DIR}/${TARGET_ID}"');

  const deleteTrace = requireStep(errors, steps, "Delete raw live E2E traces");
  const deleteTraceEnv = asRecord(deleteTrace?.env);
  if (deleteTrace?.["if"] !== "always()") {
    errors.push("live raw trace cleanup must always run");
  }
  if (deleteTraceEnv.TARGET_ID !== "${{ matrix.id }}") {
    errors.push("live raw trace cleanup must pass matrix.id through TARGET_ID env");
  }
  requireRunContains(errors, deleteTrace, "${RUNNER_TEMP}/nemoclaw-e2e-traces/${TARGET_ID}");
  requireRunContains(errors, deleteTrace, '[ "${NEMOCLAW_TRACE_DIR}" != "${expected_trace_dir}" ]');
  requireRunContains(errors, deleteTrace, 'rm -rf -- "${NEMOCLAW_TRACE_DIR}"');

  const configureTraceIndex = steps.indexOf(configureTrace as WorkflowStep);
  const runVitestIndex = steps.indexOf(runVitest as WorkflowStep);
  const sanitizeTraceIndex = steps.indexOf(sanitizeTrace as WorkflowStep);
  const deleteTraceIndex = steps.indexOf(deleteTrace as WorkflowStep);
  const prepareWorkspaceIndex = steps.indexOf(prepareWorkspace as WorkflowStep);
  if (
    configureTraceIndex === -1 ||
    prepareWorkspaceIndex === -1 ||
    runVitestIndex === -1 ||
    sanitizeTraceIndex === -1 ||
    deleteTraceIndex === -1 ||
    !(
      configureTraceIndex < prepareWorkspaceIndex &&
      prepareWorkspaceIndex < runVitestIndex &&
      runVitestIndex < sanitizeTraceIndex &&
      sanitizeTraceIndex < deleteTraceIndex
    )
  ) {
    errors.push(
      "live trace setup, workspace preparation, Vitest run, sanitizer, and cleanup steps must stay in order",
    );
  }

  const summary = requireStep(errors, steps, "Summarize artifacts");
  const summaryEnv = asRecord(summary?.env);
  if (summaryEnv.TARGET_ID !== "${{ matrix.id }}") {
    errors.push("summary step must pass matrix.id through TARGET_ID env");
  }
  if (summaryEnv.TARGET_LABEL !== "${{ matrix.label }}") {
    errors.push("summary step must pass matrix.label through TARGET_LABEL env");
  }
  requireRunContains(errors, summary, "run-plan.json");
  requireRunContains(
    errors,
    summary,
    'Path(os.environ["E2E_ARTIFACT_DIR"]) / os.environ["TARGET_ID"]',
  );
  requireRunContains(errors, summary, "| Target | Manifest | Expected state | Suites | Phases |");
  requireRunContains(errors, summary, "TARGET_ID");

  const upload = requireStep(errors, steps, "Upload E2E artifacts");
  const uploadWith = asRecord(upload?.with);
  if (uploadWith.name !== "e2e-${{ matrix.execution_id }}") {
    errors.push("artifact upload name must include matrix.execution_id");
  }
  const uploadPath = stringValue(uploadWith.path);
  requireUploadPathContains(
    errors,
    uploadPath,
    "e2e-artifacts/live/${{ matrix.id }}/run-plan.json",
  );
  requireUploadPathContains(errors, uploadPath, "e2e-artifacts/live/${{ matrix.id }}/target.json");
  requireUploadPathContains(
    errors,
    uploadPath,
    "e2e-artifacts/live/${{ matrix.id }}/target-result.json",
  );
  requireUploadPathContains(
    errors,
    uploadPath,
    "e2e-artifacts/live/${{ matrix.id }}/test-progress.json",
  );
  requireUploadPathContains(
    errors,
    uploadPath,
    "e2e-artifacts/live/${{ matrix.id }}/environment.result.json",
  );
  requireUploadPathContains(
    errors,
    uploadPath,
    "e2e-artifacts/live/${{ matrix.id }}/onboarding.result.json",
  );
  requireUploadPathContains(
    errors,
    uploadPath,
    "e2e-artifacts/live/${{ matrix.id }}/state-validation.result.json",
  );
  requireUploadPathContains(
    errors,
    uploadPath,
    "e2e-artifacts/live/${{ matrix.id }}/config-export-evidence.v1.json",
  );
  requireUploadPathContains(
    errors,
    uploadPath,
    "e2e-artifacts/live/${{ matrix.id }}/config-export.yaml",
  );
  requireUploadPathContains(
    errors,
    uploadPath,
    "e2e-artifacts/live/${{ matrix.id }}/cloud-onboard-trace-timing-summary.json",
  );
  requireUploadPathContains(errors, uploadPath, "e2e-artifacts/live/risk-signal.json");
  requireUploadPathContains(errors, uploadPath, "e2e-artifacts/live/${{ matrix.id }}/actions/");
  requireUploadPathContains(errors, uploadPath, "e2e-artifacts/live/${{ matrix.id }}/logs/");
  requireUploadPathContains(errors, uploadPath, "e2e-artifacts/live/${{ matrix.id }}/shell/");
  requireUploadPathDoesNotContain(errors, uploadPath, "nemoclaw-e2e-traces");
  requireUploadPathDoesNotContain(errors, uploadPath, "NEMOCLAW_TRACE_DIR");
  for (const line of uploadPath.split("\n")) {
    if (line.trim() === "e2e-artifacts/live/${{ matrix.id }}/") {
      errors.push("artifact upload path must not list the whole matrix artifact directory");
    }
  }

  const cloudOnboardSteps = asSteps(asRecord(jobs["cloud-onboard"]).steps);
  validateHostDependencyActionStep(
    errors,
    "cloud-onboard",
    cloudOnboardSteps,
    "Install cloud-onboard DCode TUI host dependencies",
    ["expect"],
  );
  const cloudOnboardHostDependencies = requireStep(
    errors,
    cloudOnboardSteps,
    "Install cloud-onboard DCode TUI host dependencies",
  );
  const cloudOnboardPrepareWorkspace = requireStep(
    errors,
    cloudOnboardSteps,
    "Prepare E2E workspace",
  );
  if (
    cloudOnboardHostDependencies &&
    cloudOnboardPrepareWorkspace &&
    cloudOnboardSteps.indexOf(cloudOnboardHostDependencies) >=
      cloudOnboardSteps.indexOf(cloudOnboardPrepareWorkspace)
  ) {
    errors.push("cloud-onboard DCode TUI host dependencies must precede workspace prep");
  }
  validateCloudOnboardDockerAbsenceBoundary(errors, cloudOnboardSteps);

  validateSharedE2eJob(errors, jobs);
  validateStagingBrevLaunchableJob(errors, jobs);
  validateStagingBrevLaunchableIdentityJob(errors, jobs);
  validateCatalogueOwnedJobs(errors, jobs);
  validateReviewedSdkInstall(errors, jobs, "external-gateway-health");
  validateReviewedSdkInstall(errors, jobs, "mcp-bridge");
  validateHermesE2EJob(errors, jobs);
  validateHermesTimeoutHeadroom(errors, jobs);

  const reportToPr = asRecord(jobs["report-to-pr"]);
  if (Object.keys(reportToPr).length === 0) {
    errors.push("workflow missing report-to-pr job");
  } else {
    if (reportToPr["timeout-minutes"] !== 15) {
      errors.push("report-to-pr job must keep the 15 minute timeout");
    }
    const needs = Array.isArray(reportToPr.needs) ? reportToPr.needs : [];
    for (const required of ["generate-matrix", "live"]) {
      if (!needs.includes(required)) errors.push(`report-to-pr job must wait for ${required}`);
    }
    validateFreeStandingInventoryCoverage(errors, jobs, needs, freeStandingInventory);
    const reportSteps = asSteps(reportToPr.steps);
    const report = requireJobStep(
      errors,
      "report-to-pr",
      reportSteps,
      "Post E2E target results to PR",
    );
    const reportEnv = asRecord(report?.env);
    if (reportEnv.JOBS !== "${{ inputs.jobs }}") {
      errors.push("report-to-pr step must pass jobs through JOBS env");
    }
    if (reportEnv.TEST_MATRIX !== "${{ needs.generate-matrix.outputs.test_matrix }}") {
      errors.push("report-to-pr must receive the credential-free test matrix");
    }
    if (reportEnv.JOB_PR_NUMBER !== "${{ inputs.pr_number }}") {
      errors.push("report-to-pr step must pass pr_number through JOB_PR_NUMBER env");
    }
    if (reportEnv.JOB_TARGETS !== "${{ inputs.targets }}") {
      errors.push("report-to-pr step must pass targets through JOB_TARGETS env");
    }
    if (
      reportEnv.EXPLICIT_ONLY_JOBS !== "${{ needs.generate-matrix.outputs.explicit_only_jobs }}"
    ) {
      errors.push(
        "report-to-pr must derive jobs omitted from the manual run from workflow inventory",
      );
    }
    const reportScript = stringValue(asRecord(report?.with).script ?? report?.run);
    if (
      !reportScript.includes("tools/e2e/report-e2e-results.mts") ||
      !reportScript.includes("process.env.GITHUB_WORKSPACE")
    ) {
      errors.push(
        "step 'Post E2E target results to PR' run script must load the trusted report helper from the checked-out workspace",
      );
    }
    const prNumberAssignment = /\b(?:const|let)\s+(\w+)\s*=\s*await\s+resolveReportPr\(/.exec(
      reportScript,
    );
    if (!prNumberAssignment) {
      errors.push(
        "step 'Post E2E target results to PR' run script must assign resolveReportPr's result before use",
      );
    } else if (!new RegExp(`issue_number:\\s*${prNumberAssignment[1]}\\b`).test(reportScript)) {
      errors.push(
        "step 'Post E2E target results to PR' run script must pass resolveReportPr's result as the comment issue_number",
      );
    }
    const loadJobsAssignment = /\{\s*([^}]+)\}\s*=\s*await\s+loadReportJobs\(/.exec(reportScript);
    if (!loadJobsAssignment) {
      errors.push(
        "step 'Post E2E target results to PR' run script must destructure loadReportJobs's result before use",
      );
    } else {
      const renderCallIndex = reportScript.indexOf("renderE2eReport(");
      const renderArguments =
        renderCallIndex >= 0 ? extractCallArguments(reportScript, renderCallIndex) : "";
      const loadedNames = loadJobsAssignment[1]
        .split(",")
        .map((name) => name.split(":").pop()?.trim())
        .filter((name): name is string => Boolean(name));
      if (!loadedNames.some((name) => new RegExp(`\\b${name}\\b`).test(renderArguments))) {
        errors.push(
          "step 'Post E2E target results to PR' run script must pass loadReportJobs's result into renderE2eReport",
        );
      }
    }
    const reportAssignment = /\b(?:const|let)\s+(\w+)\s*=\s*renderE2eReport\(/.exec(reportScript);
    if (!reportAssignment) {
      errors.push(
        "step 'Post E2E target results to PR' run script must assign renderE2eReport's result before use",
      );
    } else if (!new RegExp(`body:\\s*${reportAssignment[1]}\\.body\\b`).test(reportScript)) {
      errors.push(
        "step 'Post E2E target results to PR' run script must pass renderE2eReport's result body as the comment body",
      );
    }
    if (reportScript.includes("checkout_sha")) {
      errors.push(
        "step 'Post E2E target results to PR' run script must not reference checkout_sha",
      );
    }
    const reportCheckout = reportSteps.find((step) =>
      stringValue(asRecord(step).uses).startsWith("actions/checkout@"),
    );
    if (!reportCheckout) {
      errors.push("report-to-pr must check out the trusted workflow revision before reporting");
    } else {
      const checkoutWith = asRecord(asRecord(reportCheckout).with);
      if (checkoutWith.ref !== "${{ github.workflow_sha }}") {
        errors.push("report-to-pr must pin the report helper checkout to github.workflow_sha");
      }
      if (checkoutWith["persist-credentials"] !== false) {
        errors.push("report-to-pr report helper checkout must not persist credentials");
      }
      if (
        !stringValue(checkoutWith["sparse-checkout"]).includes("tools/e2e/report-e2e-results.mts")
      ) {
        errors.push("report-to-pr report helper checkout must sparse-checkout the report helper");
      }
      if (
        !stringValue(checkoutWith["sparse-checkout"]).includes("tools/e2e/selector-aliases.mts")
      ) {
        errors.push("report-to-pr report helper checkout must sparse-checkout selector aliases");
      }
      const reportStepIndex = reportSteps.findIndex(
        (step) => asRecord(step).name === "Post E2E target results to PR",
      );
      if (reportStepIndex >= 0 && reportSteps.indexOf(reportCheckout) >= reportStepIndex) {
        errors.push("report-to-pr must check out the report helper before the reporting step");
      }
    }
    for (const forbidden of ["toJSON(inputs.pr_number)", "toJSON(inputs.targets)"]) {
      if (reportScript.includes(forbidden)) {
        errors.push(
          `step 'Post E2E target results to PR' run script must not include ${forbidden}`,
        );
      }
    }
  }

  const scorecard = asRecord(jobs.scorecard);
  if (scorecard["timeout-minutes"] !== 15) {
    errors.push("scorecard job must keep the 15 minute timeout");
  }

  return errors;
}

export function validateE2eWorkflowBoundary(workflowPath = DEFAULT_E2E_WORKFLOW_PATH): string[] {
  const workflow = readWorkflowRecord(workflowPath);
  return [
    ...validateReviewedOpenShellSdkInstallAction(),
    ...validateDockerHubAuthAction(),
    ...validateDockerHubCleanupAction(),
    ...validateHostDependencyAction(),
    ...validateNativePodmanStagingAction(),
    ...validateNativePodmanSetupAction(),
    ...validateNativePodmanRestoreAction(),
    ...validateE2eWorkflow(workflow),
    ...validateTrustedHermesSwapHelperSource(
      readFileSync(DEFAULT_LIVE_VITEST_INVOCATION_PATH, "utf8"),
    ),
  ];
}

export function validateNativePodmanStagingAction(
  actionPath = join(
    REPO_ROOT,
    ".github",
    "actions",
    "stage-native-podman-e2e-toolchains",
    "action.yaml",
  ),
): string[] {
  // Bind the complete reviewed handoff, including verification predicates,
  // paired download IDs and verification-before-download ordering.
  let actionSource: string;
  try {
    actionSource = readFileSync(actionPath, "utf8");
  } catch {
    return ["native Podman staging action must be readable to verify its immutable commit pin"];
  }
  return createHash("sha256").update(actionSource).digest("hex") ===
    E2E_ACTION_PROVENANCE.stageNativePodmanToolchains.contentSha256
    ? []
    : ["native Podman staging action content must match its immutable commit pin"];
}

export function validateNativePodmanSetupAction(
  actionPath = DEFAULT_NATIVE_PODMAN_SETUP_ACTION_PATH,
): string[] {
  const actionSource = readFileSync(actionPath, "utf8");
  const action = asRecord(YAML.parse(actionSource));
  const inputs = asRecord(action.inputs);
  const steps = asSteps(asRecord(action.runs).steps);
  const artifact = steps.find((step) => step.name === "Resolve native Podman toolchain artifact");
  const start = steps.find((step) => step.name === "Start native Podman runtime");
  const isolate = steps.find(
    (step) => step.name === "Remove Docker CLI from native Podman execution",
  );
  const run = stringValue(start?.run);
  const errors: string[] = [];

  if (
    createHash("sha256").update(actionSource).digest("hex") !==
    E2E_ACTION_PROVENANCE.nativePodmanRuntime.contentSha256
  ) {
    errors.push("native Podman setup action content must match its immutable commit pin");
  }

  if (!start) return ["native Podman setup action must start the runtime"];
  if (
    asRecord(inputs.toolchain).default !== "native-6.1" ||
    asRecord(inputs["isolate-docker-cli"]).default !== "true" ||
    asRecord(artifact?.env).TOOLCHAIN_PROFILE !== "${{ inputs.toolchain }}" ||
    !stringValue(artifact?.run).includes("native-6.1)") ||
    !stringValue(artifact?.run).includes("portable-5.7)") ||
    !stringValue(artifact?.run).includes(
      "podman_source_sha=0370128fc8dcae93533334324ef838db8f8da8cb",
    ) ||
    !stringValue(artifact?.run).includes(
      'echo "::error::Unsupported reviewed Podman toolchain: $TOOLCHAIN_PROFILE"',
    )
  ) {
    errors.push("native Podman setup must select only reviewed toolchain contracts");
  }
  if (!run.includes('systemctl start "user-runtime-dir@${uid}.service" "user@${uid}.service"')) {
    errors.push("native Podman setup must start the runner user manager");
  }
  if (!run.includes("/usr/bin/systemctl --user start dbus.socket")) {
    errors.push("native Podman setup must start the runner user D-Bus socket");
  }
  if (!run.includes('[[ -S "$runtime_directory/bus" && ! -L "$runtime_directory/bus" ]]')) {
    errors.push("native Podman setup must verify the runner user D-Bus authority");
  }
  if (run.includes("printf 'DOCKER_HOST=")) {
    errors.push("native Podman setup must not expose its API socket as Docker");
  }
  if (
    !run.includes("restore_root=/usr/lib/nemoclaw-native-podman-e2e/docker-cli-restore") ||
    !run.includes('runtime_state_path="$restore_root/runtime.json"') ||
    !run.includes("capture_unit_state docker.service") ||
    !run.includes("capture_unit_state docker.socket") ||
    !run.includes("sudo -n install -d --owner=root --group=root --mode=0700") ||
    !run.includes(
      "{schemaVersion: 1, dockerService: $dockerService, dockerSocket: $dockerSocket}",
    ) ||
    run.indexOf("capture_unit_state docker.service") >
      run.indexOf("systemctl stop docker.service docker.socket") ||
    !run.includes("systemctl stop docker.service docker.socket") ||
    !run.includes("systemctl mask --runtime docker.service docker.socket") ||
    !run.includes(
      '[[ "$unit_file_state" == "masked" || "$unit_file_state" == "masked-runtime" ]]',
    ) ||
    !run.includes("! pgrep -x dockerd >/dev/null") ||
    !run.includes("docker info >/dev/null 2>&1")
  ) {
    errors.push("native Podman setup must make Docker unavailable before qualification");
  }
  if (
    !run.includes('export DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime_directory/bus"') ||
    !run.includes('systemctl --user start "$service_name.socket"') ||
    run.indexOf('export DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime_directory/bus"') >
      run.indexOf('systemctl --user start "$service_name.socket"')
  ) {
    errors.push("native Podman setup must bind user D-Bus before starting the API service");
  }
  if (!run.includes("printf 'OPENSHELL_PODMAN_SOCKET=%s\\n'")) {
    errors.push("native Podman setup must expose the provider-owned socket authority");
  }
  if (!run.includes('printf \'PATH=%s:%s\\n\' "$toolchain_install_root/bin" "$PATH"')) {
    errors.push("native Podman setup must preserve the reviewed executable authority on PATH");
  }
  if (
    !run.includes('cleanup_state_path="$toolchain_install_root/cleanup.json"') ||
    !run.includes("podman_directory_preexisting") ||
    !run.includes("loopback_address_added") ||
    !run.includes("user_runtime_active") ||
    !run.includes("user_manager_active") ||
    !run.includes("dbus_active") ||
    !run.includes("select_subordinate_range") ||
    !run.includes("subuidRange") ||
    !run.includes("subgidRange") ||
    !run.includes('sudo tee "$cleanup_state_path"') ||
    run.indexOf('sudo tee "$cleanup_state_path"') >
      run.indexOf('sudo systemctl start "user-runtime-dir@${uid}.service"')
  ) {
    errors.push("native Podman setup must record cleanup authority before runner mutation");
  }
  if (
    run.includes("apt-get") ||
    !run.includes("required_host_commands=(") ||
    !run.includes("conmon") ||
    !run.includes("fuse-overlayfs") ||
    !run.includes("newgidmap") ||
    !run.includes("newuidmap") ||
    !run.includes("runc") ||
    !run.includes("slirp4netns") ||
    !run.includes("refusing mutable privileged package acquisition") ||
    !run.includes("(( (8#$command_mode & 022) == 0 ))")
  ) {
    errors.push(
      "native Podman setup must use trusted preinstalled host dependencies without mutable privileged acquisition",
    );
  }
  const isolationRun = stringValue(isolate?.run);
  if (
    isolate?.if !== "${{ inputs.enabled == 'true' && inputs.isolate-docker-cli == 'true' }}" ||
    steps.at(-1) !== isolate ||
    !isolationRun.includes("restore_root=/usr/lib/nemoclaw-native-podman-e2e/docker-cli-restore") ||
    !isolationRun.includes('runtime_state_path="$restore_root/runtime.json"') ||
    !isolationRun.includes('[[ "${restore_files[*]}" == "runtime.json" ]]') ||
    !isolationRun.includes('sudo -n test ! -L "$docker_cli"') ||
    !isolationRun.includes('docker_sha256="$(sudo -n sha256sum -- "$docker_cli"') ||
    !isolationRun.includes('sudo -n tee "$metadata_path"') ||
    !isolationRun.includes('sudo -n mv -- "$docker_cli" "$disabled_path"') ||
    isolationRun.includes("NEMOCLAW_E2E_DISABLED_DOCKER_CLI") ||
    isolationRun.includes("NEMOCLAW_E2E_DOCKER_CLI_RESTORE_PATH") ||
    !isolationRun.includes("if command -v docker >/dev/null 2>&1")
  ) {
    errors.push(
      "native Podman setup must preserve Docker in a root-owned integrity-bound restore authority",
    );
  }
  return errors;
}

export function validateNativePodmanRestoreAction(
  actionPath = DEFAULT_NATIVE_PODMAN_RESTORE_ACTION_PATH,
): string[] {
  const actionSource = readFileSync(actionPath, "utf8");
  const action = asRecord(YAML.parse(actionSource));
  const steps = asSteps(asRecord(action.runs).steps);
  const restore = steps.find(
    (step) => step.name === "Restore Docker CLI after native Podman execution",
  );
  const run = stringValue(restore?.run);
  const errors: string[] = [];
  if (
    createHash("sha256").update(actionSource).digest("hex") !==
    E2E_ACTION_PROVENANCE.restoreNativePodmanRuntime.contentSha256
  ) {
    errors.push("native Podman restore action content must match its immutable commit pin");
  }
  if (
    steps.length !== 1 ||
    restore?.if !== "${{ inputs.enabled == 'true' }}" ||
    !run.includes("restore_root=/usr/lib/nemoclaw-native-podman-e2e/docker-cli-restore") ||
    !run.includes('[[ "$(sudo -n stat -c \'%u:%g:%a\' "$restore_root")" == "0:0:700" ]]') ||
    !run.includes('runtime_state_path="$restore_root/runtime.json"') ||
    !run.includes('"docker metadata runtime.json"') ||
    !run.includes("restore_unit_mask docker.service dockerService") ||
    !run.includes("restore_unit_mask docker.socket dockerSocket") ||
    !run.includes("apply_unit_activity docker.service dockerService") ||
    !run.includes("apply_unit_activity docker.socket dockerSocket") ||
    !run.includes("verify_unit_state docker.service dockerService") ||
    !run.includes("verify_unit_state docker.socket dockerSocket") ||
    !run.includes('sudo -n test ! -L "$disabled_path"') ||
    !run.includes('sha256sum -- "$disabled_path"') ||
    !run.includes("/usr/bin/docker | /usr/local/bin/docker | /snap/bin/docker") ||
    !run.includes('sudo -n mv -- "$disabled_path" "$restore_path"') ||
    !run.includes('sudo -n rmdir -- "$restore_root"') ||
    !run.includes('test "$(command -v docker)" = "$restore_path"')
  ) {
    errors.push(
      "native Podman restore action must verify and restore its root-owned Docker runtime state",
    );
  }
  if (
    !run.includes("cleanup_native_podman_runtime()") ||
    !run.includes("(set -e; cleanup_native_podman_runtime)") ||
    !run.includes('if [[ "$cleanup_status" -ne 0 ]]') ||
    run.indexOf('if [[ "$cleanup_status" -ne 0 ]]') > run.indexOf("restore_present=false") ||
    !run.includes(
      '/usr/bin/systemctl --user stop "$service_name.socket" "$service_name.service"',
    ) ||
    !run.includes('remove_user_file "$service_unit"') ||
    !run.includes('remove_user_file "$socket_unit"') ||
    !run.includes('sudo -n rm -rf --one-file-system -- "$storage_directory"') ||
    !run.includes('rm -f -- "$socket_path"') ||
    !run.includes("apparmor_parser -R") ||
    !run.includes('helper_path="$helper_install_root/$helper"') ||
    !run.includes("remove_subordinate_range subuidRange /etc/subuid --del-subuids") ||
    !run.includes("remove_subordinate_range subgidRange /etc/subgid --del-subgids") ||
    !run.includes("ip address del 169.254.2.2/32 dev lo") ||
    !run.includes('sudo -n rm -f -- "$cleanup_state_path"') ||
    run.indexOf("(set -e; cleanup_native_podman_runtime)") >
      run.indexOf("restore_unit_mask docker.service dockerService")
  ) {
    errors.push(
      "native Podman restore action must remove recorded runner resources before restoring Docker",
    );
  }
  return errors;
}
