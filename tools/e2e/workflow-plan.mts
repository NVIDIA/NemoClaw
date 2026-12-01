// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { appendFileSync } from "node:fs";
import { OPENROUTER_SMOKE } from "./hosted-provider-smoke.mts";
import { requiresManagedImages } from "./workflow-prerequisites.mts";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import {
  buildLiveTargetMatrix,
  liveTargetGatewayRuntimes,
  type LiveTargetMatrixEntry,
} from "../../test/e2e/registry/run.ts";
import { listTargets } from "../../test/e2e/registry/registry.ts";
import { buildRiskPlan } from "../advisors/risk-plan.mts";
import {
  type CredentialFreeTestDefinitionRow,
  type CredentialFreeTestMatrixRow,
  credentialFreeTestCoverage,
  credentialFreeTestGatewayRuntimes,
  credentialFreeTestMatrix,
  credentialFreeTestSupportsGatewayRuntime,
  discoverCredentialFreeTests,
  SHARED_E2E_JOB_ID,
} from "./credential-free-tests.mts";
import {
  DGX_STATION_DISPATCH_TARGET,
  DGX_SPARK_DISPATCH_TARGET,
  JETSON_DISPATCH_TARGET,
} from "./jetson-dispatch-contract.mts";
import { normalizeE2eSelectorIds } from "./selector-aliases.mts";
import {
  catalogueExclusionReason,
  catalogueHostPackages,
  catalogueMatrix,
  catalogueTargetsForChangedFiles,
  E2E_EXECUTION_PROFILES,
  E2E_HOST_PACKAGES,
  E2E_TARGET_CATALOGUE,
  type E2eCatalogueMatrixRow,
  type E2eCatalogueTarget,
  type E2eExecutionProfile,
  pathMatches,
} from "./target-catalogue.mts";
import {
  focusedE2eJobsForChangedFiles,
  readFreeStandingJobsInventory,
} from "./workflow-boundary.mts";
import {
  e2eExecutionLabel,
  type E2eExecutionRow,
  validateE2eExecutionRows,
  validateE2eExecutionMetadata,
} from "./execution-coverage.mts";
import {
  E2E_RUNTIME_AGNOSTIC,
  type E2eGatewayRuntime,
  type E2eGatewayRuntimeSupport,
  type E2eRuntimeProvider,
  e2eGatewayRuntimes,
  e2eRuntimeProviders,
  runtimeCoverageVariant,
  supportsE2eGatewayRuntime,
} from "./gateway-runtime.mts";

export type WorkflowPlanSelectors = {
  jobs?: string;
  targets?: string;
  nativeHermesGpuDiagnostic?: boolean;
};

export type E2eWorkflowPlan = {
  nativeHermesGpuDiagnostic?: true;
  gatewayRuntimes: E2eGatewayRuntime[];
  matrix: LiveTargetMatrixEntry[];
  testMatrix: CredentialFreeTestMatrixRow[];
  catalogueMatrices: Record<E2eExecutionProfile, E2eCatalogueMatrixRow[]>;
  coverageMatrix: E2eExecutionRow[];
  selectedJobs: string[];
  runtimeProvidersByJob: Record<string, E2eRuntimeProvider[]>;
  hermesSelected: boolean;
  explicitOnlyJobs: string[];
};

type WorkflowPlanOptions = {
  includeStagingBrevLaunchable?: boolean;
  changedFiles?: readonly string[];
  gatewayRuntimes?: readonly E2eGatewayRuntime[];
};

type WorkflowPlanCliOptions = WorkflowPlanSelectors & {
  ciOutput: boolean;
  summary: boolean;
};

const SAFE_SELECTOR_LIST_PATTERN = /^[A-Za-z0-9_-]+(?:,[A-Za-z0-9_-]+)*$/;
const HERMES_JOB_ID = "hermes-e2e";
const HERMES_GPU_JOB_ID = "hermes-gpu-startup";
const STAGING_BREV_IDENTITY_JOB_ID = "staging-brev-launchable-identity";
const COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;
const INFERENCE_MODES = new Set(["mock", "internal-nvidia", "public-nvidia"]);
const CATALOGUE_JOB_BY_PROFILE: Record<E2eExecutionProfile, string> = {
  standard: "catalogue-standard",
  "nvidia-api": "catalogue-nvidia-api",
  "nvidia-inference": "catalogue-nvidia-inference",
  "hosted-inference": "catalogue-hosted-inference",
  "github-read": "catalogue-github-read",
};
const REGISTRY_OWNING_PATHS = [
  "nemoclaw-blueprint/",
  "src/lib/onboard/",
  "test/e2e/fixtures/",
  "test/e2e/live/registry-targets.test.ts",
  "test/e2e/registry/",
  "tools/e2e/onboard-timeout-contract.mts",
] as const;
const DCODE_OWNING_PATHS = [
  "agents/langchain-deepagents-code/manifest.yaml",
  "src/commands/sandbox/skill.ts",
  "src/commands/sandbox/skill/",
  "src/lib/actions/sandbox/skill-install.ts",
  "src/lib/adapters/openshell/sandbox-command-sdk.ts",
  "src/lib/agent/skill-integration.ts",
  "src/lib/skill-install.ts",
  "src/lib/state/sandbox.ts",
  "src/lib/state/snapshot/sqlite-credential-scan.ts",
  "test/e2e/e2e-cloud-experimental/checks/07-deepagents-code-headless-inference.sh",
  "test/e2e/e2e-cloud-experimental/checks/12-deepagents-code-thread-auto-approval.sh",
] as const;
const FULL_SUITE_OWNING_PATHS = [
  ".github/actions/docker-auth-setup/",
  ".github/actions/prepare-e2e/",
  ".github/actions/restore-e2e-cli-artifact/",
  ".github/actions/upload-e2e-artifacts/",
  ".github/scripts/docker-auth-cleanup.sh",
  ".github/workflows/e2e.yaml",
  "test/e2e/fixtures/",
  "tools/e2e/live-vitest-invocation.mts",
  "tools/e2e/workflow-plan.mts",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function hasValidExecutionMetadata(value: Record<string, unknown>): boolean {
  if (
    typeof value.agentRuntime !== "string" ||
    typeof value.observableOutcome !== "string" ||
    typeof value.environmentOrInferenceEndpoint !== "string" ||
    typeof value.unresolvedReason !== "string"
  ) {
    return false;
  }
  try {
    validateE2eExecutionMetadata(
      {
        agentRuntime: value.agentRuntime as E2eExecutionRow["agentRuntime"],
        observableOutcome: value.observableOutcome,
        environmentOrInferenceEndpoint: value.environmentOrInferenceEndpoint,
        unresolvedReason: value.unresolvedReason,
      },
      "E2E workflow plan row",
    );
    return true;
  } catch {
    return false;
  }
}

function isLiveTargetMatrixEntry(value: unknown): value is LiveTargetMatrixEntry {
  if (!isRecord(value)) return false;
  if (
    !hasExactKeys(value, [
      "agentRuntime",
      "environmentOrInferenceEndpoint",
      "execution_id",
      "expectedStateId",
      "id",
      "install",
      "label",
      "onboarding",
      "observableOutcome",
      "pendingRuntimeSuites",
      "platform",
      "requiredSecrets",
      "runtime_provider",
      "coverage_variant",
      "runner",
      "runtime",
      "suites",
      "timeout_minutes",
      "unresolvedReason",
    ])
  ) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.id) &&
    typeof value.execution_id === "string" &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.execution_id) &&
    typeof value.coverage_variant === "string" &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.coverage_variant) &&
    (value.runtime_provider === "docker" ||
      value.runtime_provider === "podman" ||
      value.runtime_provider === "none") &&
    typeof value.runner === "string" &&
    /^[A-Za-z0-9_-]+$/u.test(value.runner) &&
    typeof value.label === "string" &&
    typeof value.platform === "string" &&
    typeof value.install === "string" &&
    typeof value.runtime === "string" &&
    typeof value.onboarding === "string" &&
    typeof value.expectedStateId === "string" &&
    typeof value.agentRuntime === "string" &&
    typeof value.observableOutcome === "string" &&
    typeof value.environmentOrInferenceEndpoint === "string" &&
    typeof value.unresolvedReason === "string" &&
    typeof value.timeout_minutes === "number" &&
    Number.isSafeInteger(value.timeout_minutes) &&
    value.timeout_minutes > 0 &&
    isStringArray(value.suites) &&
    isStringArray(value.requiredSecrets) &&
    isStringArray(value.pendingRuntimeSuites) &&
    hasValidExecutionMetadata(value)
  );
}

function isCredentialFreeTestMatrixRow(value: unknown): value is CredentialFreeTestMatrixRow {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "coverage_variant",
      "execution_id",
      "file",
      "id",
      "project",
      "runtime_provider",
    ])
  )
    return false;
  if (
    typeof value.id !== "string" ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.id) ||
    typeof value.file !== "string" ||
    value.file.split("/").some((segment) => segment === "." || segment === "..") ||
    !/^test\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+[.]test[.](?:js|ts)$/u.test(value.file) ||
    typeof value.project !== "string" ||
    typeof value.execution_id !== "string" ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.execution_id) ||
    typeof value.coverage_variant !== "string" ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.coverage_variant) ||
    (value.runtime_provider !== "docker" &&
      value.runtime_provider !== "podman" &&
      value.runtime_provider !== "none")
  ) {
    return false;
  }
  return (
    (value.project === "e2e-live" && value.file.startsWith("test/e2e/live/")) ||
    (value.project === "integration" &&
      value.file.startsWith("test/") &&
      !value.file.startsWith("test/e2e/"))
  );
}

function hasUniqueValues<T>(rows: readonly T[], value: (row: T) => string): boolean {
  return new Set(rows.map(value)).size === rows.length;
}

function isCatalogueMatrixRow(value: unknown): value is E2eCatalogueMatrixRow {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      ...(value.model_env === undefined ? [] : ["model_env"]),
      "artifact_layout",
      "agent_runtime",
      "cloudflared",
      "compatible_api_key",
      "coverage_variant",
      "id",
      "execution_id",
      "display_name",
      "environment_or_inference_endpoint",
      "host_preparation",
      "host_packages",
      "install_mode",
      "install_non_interactive",
      "restore_cli",
      "observable_outcome",
      "runner",
      "runner_comparison",
      "runner_key",
      "runner_pressure",
      "runtime_provider",
      "shard",
      "target_id",
      "test_file",
      "timeout_minutes",
      "unresolved_reason",
    ]) &&
    typeof value.id === "string" &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.id) &&
    typeof value.execution_id === "string" &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.execution_id) &&
    typeof value.coverage_variant === "string" &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.coverage_variant) &&
    (value.runtime_provider === "docker" ||
      value.runtime_provider === "podman" ||
      value.runtime_provider === "none") &&
    typeof value.display_name === "string" &&
    /^[A-Z][A-Za-z0-9 .'+()-]+: [^/\r\n]{1,72}$/u.test(value.display_name) &&
    typeof value.agent_runtime === "string" &&
    typeof value.observable_outcome === "string" &&
    typeof value.environment_or_inference_endpoint === "string" &&
    typeof value.unresolved_reason === "string" &&
    typeof value.runner === "string" &&
    /^[A-Za-z0-9._-]+$/u.test(value.runner) &&
    typeof value.runner_key === "string" &&
    /^(?:|[a-z0-9]+(?:-[a-z0-9]+)*)$/u.test(value.runner_key) &&
    typeof value.target_id === "string" &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.target_id) &&
    typeof value.test_file === "string" &&
    /^test\/e2e\/live\/[A-Za-z0-9._-]+[.]test[.]ts$/u.test(value.test_file) &&
    typeof value.timeout_minutes === "number" &&
    Number.isInteger(value.timeout_minutes) &&
    value.timeout_minutes > 0 &&
    typeof value.host_packages === "string" &&
    (value.host_packages === "" ||
      value.host_packages
        .split(" ")
        .every((name) => E2E_HOST_PACKAGES.some((packageName) => packageName === name))) &&
    typeof value.install_non_interactive === "boolean" &&
    typeof value.cloudflared === "boolean" &&
    typeof value.runner_comparison === "boolean" &&
    typeof value.runner_pressure === "boolean" &&
    typeof value.compatible_api_key === "boolean" &&
    typeof value.shard === "string" &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.shard) &&
    (value.artifact_layout === "target-shard" || value.artifact_layout === "flat-shard") &&
    (value.host_preparation === "none" || value.host_preparation === "hermes-swap") &&
    (value.install_mode === "none" ||
      value.install_mode === "authenticated" ||
      value.install_mode === "credential-free") &&
    typeof value.restore_cli === "boolean" &&
    hasValidExecutionMetadata({
      agentRuntime: value.agent_runtime,
      observableOutcome: value.observable_outcome,
      environmentOrInferenceEndpoint: value.environment_or_inference_endpoint,
      unresolvedReason: value.unresolved_reason,
    })
  );
}

function isE2eExecutionRow(value: unknown): value is E2eExecutionRow {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "agentRuntime",
      "environmentOrInferenceEndpoint",
      "id",
      "observableOutcome",
      "source",
      "unresolvedReason",
      "variant",
    ]) ||
    typeof value.id !== "string" ||
    typeof value.variant !== "string" ||
    typeof value.source !== "string" ||
    !hasValidExecutionMetadata(value)
  ) {
    return false;
  }
  try {
    validateE2eExecutionRows([value as unknown as E2eExecutionRow]);
    return true;
  } catch {
    return false;
  }
}

function isE2eExecutionRows(value: unknown): value is E2eExecutionRow[] {
  if (!Array.isArray(value) || !value.every(isE2eExecutionRow)) return false;
  try {
    validateE2eExecutionRows(value);
    return true;
  } catch {
    return false;
  }
}

function isCatalogueMatrixRowForProfile(
  value: unknown,
  profile: E2eExecutionProfile,
): value is E2eCatalogueMatrixRow {
  if (!isCatalogueMatrixRow(value)) return false;
  const target = E2E_TARGET_CATALOGUE.find((entry) => entry.id === value.id);
  return (
    target?.profile === profile &&
    value.model_env ===
      (target.id === "hosted-inference-openrouter" ? OPENROUTER_SMOKE.modelEnv : undefined) &&
    target.targetId === value.target_id &&
    target.displayName === value.display_name &&
    target.agentRuntime === value.agent_runtime &&
    target.displayName === value.observable_outcome &&
    target.environmentOrInferenceEndpoint === value.environment_or_inference_endpoint &&
    target.unresolvedReason === value.unresolved_reason &&
    target.runner === value.runner &&
    target.runnerKey === value.runner_key &&
    target.testFile === value.test_file &&
    target.timeoutMinutes === value.timeout_minutes &&
    target.installMode === value.install_mode &&
    target.installNonInteractive === value.install_non_interactive &&
    target.restoreCli === value.restore_cli &&
    target.cloudflared === value.cloudflared &&
    catalogueHostPackages(target, value.runtime_provider) === value.host_packages &&
    target.hostPreparation === value.host_preparation &&
    target.runnerComparison === value.runner_comparison &&
    target.runnerPressure === value.runner_pressure &&
    target.compatibleApiKey === value.compatible_api_key &&
    target.shard === value.shard &&
    target.artifactLayout === value.artifact_layout &&
    value.coverage_variant === runtimeCoverageVariant(target.shard, value.runtime_provider) &&
    value.execution_id === `${target.id}-${value.coverage_variant}` &&
    e2eRuntimeProviders(target.gatewayRuntimes, ["docker", "podman"]).includes(
      value.runtime_provider,
    )
  );
}

function isCatalogueMatrices(
  value: unknown,
): value is Record<E2eExecutionProfile, E2eCatalogueMatrixRow[]> {
  return (
    isRecord(value) &&
    hasExactKeys(value, E2E_EXECUTION_PROFILES) &&
    E2E_EXECUTION_PROFILES.every(
      (profile) =>
        Array.isArray(value[profile]) &&
        value[profile].every((row) => isCatalogueMatrixRowForProfile(row, profile)),
    )
  );
}

function emptyCatalogueMatrices(): Record<E2eExecutionProfile, E2eCatalogueMatrixRow[]> {
  return {
    standard: [],
    "nvidia-api": [],
    "nvidia-inference": [],
    "hosted-inference": [],
    "github-read": [],
  };
}

function catalogueMatrices(
  targets: readonly E2eCatalogueTarget[],
  gatewayRuntimes: readonly E2eGatewayRuntime[],
): Record<E2eExecutionProfile, E2eCatalogueMatrixRow[]> {
  return Object.fromEntries(
    E2E_EXECUTION_PROFILES.map((profile) => [
      profile,
      catalogueMatrix(profile, targets, gatewayRuntimes),
    ]),
  ) as Record<E2eExecutionProfile, E2eCatalogueMatrixRow[]>;
}

function registryTargetsForChangedFiles(
  changedFiles: readonly string[],
  gatewayRuntimes: readonly E2eGatewayRuntime[],
): LiveTargetMatrixEntry[] {
  if (
    changedFiles.some((file) => REGISTRY_OWNING_PATHS.some((owner) => pathMatches(file, owner)))
  ) {
    return buildLiveTargetMatrix([], gatewayRuntimes);
  }
  return changedFiles.some((file) => DCODE_OWNING_PATHS.some((owner) => pathMatches(file, owner)))
    ? buildLiveTargetMatrix(["ubuntu-repo-cloud-langchain-deepagents-code"], gatewayRuntimes)
    : [];
}

function workflowJobRuntimeProviders(
  inventory: ReturnType<typeof readFreeStandingJobsInventory>,
  job: string,
  gatewayRuntimes: readonly E2eGatewayRuntime[],
): E2eRuntimeProvider[] {
  return e2eRuntimeProviders(
    inventory.gatewayRuntimesByJob.get(job) ?? E2E_RUNTIME_AGNOSTIC,
    gatewayRuntimes,
  );
}

function runtimeProvidersByJob(
  inventory: ReturnType<typeof readFreeStandingJobsInventory>,
  jobs: readonly string[],
  gatewayRuntimes: readonly E2eGatewayRuntime[],
  sharedRows: readonly CredentialFreeTestMatrixRow[] = [],
): Record<string, E2eRuntimeProvider[]> {
  return Object.fromEntries(
    jobs.map((job) => [
      job,
      job === SHARED_E2E_JOB_ID && sharedRows.length > 0
        ? [...new Set(sharedRows.map((row) => row.runtime_provider))]
        : workflowJobRuntimeProviders(inventory, job, gatewayRuntimes),
    ]),
  );
}

function changedFilesFromEnvironment(environment: NodeJS.ProcessEnv): string[] | undefined {
  if (environment.EVENT_NAME !== "push") return undefined;
  const declared = environment.CHANGED_FILES;
  if (declared === undefined) {
    throw new Error("E2E planner requires CHANGED_FILES for a push event");
  }
  return [...new Set(declared.split("\n").filter(Boolean))].sort();
}

function selectorIds(value: string | undefined, label: "jobs" | "targets"): string[] {
  if (!value) return [];
  if (!SAFE_SELECTOR_LIST_PATTERN.test(value)) {
    throw new Error(
      `Invalid ${label} input; use comma-separated ids containing only letters, numbers, underscores, and hyphens`,
    );
  }
  return normalizeE2eSelectorIds(value.split(","));
}

function selectTestRows(
  rows: readonly CredentialFreeTestDefinitionRow[],
  ids: readonly string[],
): CredentialFreeTestDefinitionRow[] {
  if (ids.length === 0) return [...rows];
  const selected = new Set(ids);
  return rows.filter((row) => selected.has(row.id));
}

type E2eWorkflowPlanWithoutCoverage = Omit<E2eWorkflowPlan, "coverageMatrix">;

function coverageMatrixForPlan(
  plan: E2eWorkflowPlanWithoutCoverage,
  inventory: ReturnType<typeof readFreeStandingJobsInventory>,
): E2eExecutionRow[] {
  const catalogueRows = E2E_EXECUTION_PROFILES.flatMap((profile) =>
    plan.catalogueMatrices[profile].map((row) => ({
      id: row.id,
      variant: row.coverage_variant,
      source: "catalogue" as const,
      agentRuntime: row.agent_runtime,
      observableOutcome: row.observable_outcome,
      environmentOrInferenceEndpoint: row.environment_or_inference_endpoint,
      unresolvedReason: row.unresolved_reason,
    })),
  );
  const registryRows = plan.matrix.map((row) => ({
    id: row.id,
    variant: row.coverage_variant,
    source: "typed-registry" as const,
    agentRuntime: row.agentRuntime,
    observableOutcome: row.observableOutcome,
    environmentOrInferenceEndpoint: row.environmentOrInferenceEndpoint,
    unresolvedReason: row.unresolvedReason,
  }));
  const sharedRows = plan.testMatrix.map((row) => ({
    id: row.id,
    variant: row.coverage_variant,
    source: "shared-e2e" as const,
    ...credentialFreeTestCoverage(row.id),
  }));
  const selectedJobs = new Set(plan.selectedJobs);
  const workflowRows = inventory.coverageRows
    .filter((row) => selectedJobs.has(row.id))
    .filter(
      (row) =>
        !plan.nativeHermesGpuDiagnostic || row.id !== HERMES_GPU_JOB_ID || row.variant === "native",
    )
    .flatMap((row) => {
      const support =
        inventory.gatewayRuntimesByCoverageRow.get(`${row.id}:${row.variant}`) ??
        inventory.gatewayRuntimesByJob.get(row.id) ??
        E2E_RUNTIME_AGNOSTIC;
      return e2eRuntimeProviders(support, plan.gatewayRuntimes).map((runtimeProvider) => ({
        ...row,
        variant: runtimeCoverageVariant(row.variant, runtimeProvider),
      }));
    });
  const rows = [...catalogueRows, ...registryRows, ...sharedRows, ...workflowRows];
  validateE2eExecutionRows(rows);
  return rows;
}

function withCoverageMatrix(
  plan: E2eWorkflowPlanWithoutCoverage,
  inventory: ReturnType<typeof readFreeStandingJobsInventory>,
): E2eWorkflowPlan {
  return {
    ...plan,
    coverageMatrix: coverageMatrixForPlan(plan, inventory),
  };
}

export function releaseRequiredWorkflowJobs(): string[] {
  const inventory = readFreeStandingJobsInventory();
  const sharedTestsRun = discoverCredentialFreeTests().length > 0;
  const liveTargetsRun = buildLiveTargetMatrix().length > 0;
  const catalogueJobs = E2E_EXECUTION_PROFILES.filter((profile) =>
    E2E_TARGET_CATALOGUE.some((target) => target.profile === profile && target.releaseRequired),
  ).map((profile) => CATALOGUE_JOB_BY_PROFILE[profile]);
  return [
    ...new Set([
      ...inventory.workflowJobs,
      ...catalogueJobs,
      ...(liveTargetsRun ? ["live"] : []),
      "staging-brev-launchable",
    ]),
  ]
    .filter((job) => !inventory.explicitOnlyJobs.includes(job))
    .filter((job) => job !== SHARED_E2E_JOB_ID || sharedTestsRun)
    .sort();
}

export function selectedWorkflowJobs(plan: E2eWorkflowPlan): string[] {
  const jobs = new Set(plan.selectedJobs);
  if (plan.matrix.length > 0) jobs.add("live");
  if (plan.testMatrix.length > 0) jobs.add(SHARED_E2E_JOB_ID);
  for (const profile of E2E_EXECUTION_PROFILES) {
    if (plan.catalogueMatrices[profile].length > 0) {
      jobs.add(CATALOGUE_JOB_BY_PROFILE[profile]);
    }
  }
  return [...jobs].sort();
}

export function buildE2eWorkflowPlan(
  selectors: WorkflowPlanSelectors = {},
  options: WorkflowPlanOptions = {},
): E2eWorkflowPlan {
  const gatewayRuntimes = e2eGatewayRuntimes((options.gatewayRuntimes ?? ["docker"]).join(","));
  const jobs = selectorIds(selectors.jobs, "jobs");
  const targets = selectorIds(selectors.targets, "targets");

  if (
    selectors.nativeHermesGpuDiagnostic !== undefined &&
    typeof selectors.nativeHermesGpuDiagnostic !== "boolean"
  ) {
    throw new Error("nativeHermesGpuDiagnostic must be boolean");
  }
  if (
    selectors.nativeHermesGpuDiagnostic &&
    (selectors.jobs !== HERMES_GPU_JOB_ID || Boolean(selectors.targets))
  ) {
    throw new Error(
      "Native Hermes GPU diagnostics require only jobs=hermes-gpu-startup and no targets",
    );
  }

  for (const target of [DGX_STATION_DISPATCH_TARGET, DGX_SPARK_DISPATCH_TARGET]) {
    if (
      (jobs.includes(target) || targets.includes(target)) &&
      !(
        (selectors.jobs === target && !selectors.targets) ||
        (selectors.targets === target && !selectors.jobs)
      )
    ) {
      throw new Error(`${target} must be selected by itself`);
    }
  }

  if (jobs.includes(STAGING_BREV_IDENTITY_JOB_ID) && (jobs.length !== 1 || targets.length !== 0)) {
    throw new Error(`${STAGING_BREV_IDENTITY_JOB_ID} must be selected by itself`);
  }

  for (const id of [...jobs, ...targets]) {
    const reason = catalogueExclusionReason(id);
    if (reason) {
      throw new Error(`E2E catalogue target ${id} is not scheduled: ${reason}`);
    }
  }

  const inventory = readFreeStandingJobsInventory();
  const jetsonDispatchSelected =
    (jobs.length === 1 && jobs[0] === JETSON_DISPATCH_TARGET && targets.length === 0) ||
    (targets.length === 1 && targets[0] === JETSON_DISPATCH_TARGET && jobs.length === 0);
  if (jetsonDispatchSelected) {
    return withCoverageMatrix(
      {
        gatewayRuntimes,
        matrix: [],
        testMatrix: [],
        catalogueMatrices: emptyCatalogueMatrices(),
        selectedJobs: [JETSON_DISPATCH_TARGET],
        runtimeProvidersByJob: { [JETSON_DISPATCH_TARGET]: ["none"] },
        hermesSelected: false,
        explicitOnlyJobs: [...inventory.explicitOnlyJobs],
      },
      inventory,
    );
  }
  const credentialFreeTests = discoverCredentialFreeTests();
  const catalogueIds = new Set(
    E2E_TARGET_CATALOGUE.flatMap((target) => [target.id, target.targetId]),
  );

  if (jobs.length > 0) {
    const allowedJobs = new Set([...inventory.allowedJobs, ...catalogueIds]);
    for (const job of jobs) {
      if (!allowedJobs.has(job)) {
        throw new Error(
          `Unknown E2E test ID: ${job}\nAllowed test IDs: ${inventory.allowedJobs.join(",")}`,
        );
      }
    }
  }

  if (jobs.length > 0 || targets.length > 0) {
    const selectedIds = new Set([...jobs, ...targets]);
    const selectedCatalogueTargets = E2E_TARGET_CATALOGUE.filter(
      (target) => selectedIds.has(target.id) || selectedIds.has(target.targetId),
    );
    const unsupportedCatalogueTarget = selectedCatalogueTargets.find(
      (target) => e2eRuntimeProviders(target.gatewayRuntimes, gatewayRuntimes).length === 0,
    );
    if (unsupportedCatalogueTarget) {
      throw new Error(
        `E2E target ${unsupportedCatalogueTarget.id} does not support requested gateway runtimes ${gatewayRuntimes.join(",")}`,
      );
    }
    const unsupportedSharedTest = discoverCredentialFreeTests().find(
      (row) =>
        selectedIds.has(row.id) &&
        !gatewayRuntimes.some((runtime) =>
          credentialFreeTestSupportsGatewayRuntime(row.id, runtime),
        ),
    );
    if (unsupportedSharedTest) {
      throw new Error(
        `E2E target ${unsupportedSharedTest.id} does not support requested gateway runtimes ${gatewayRuntimes.join(",")}`,
      );
    }
    const registryTargets = targets.filter(
      (target) => !inventory.targetToJob.has(target) && !catalogueIds.has(target),
    );
    const selectedJobSet = new Set(
      [...selectedIds]
        .map((id) => inventory.targetToJob.get(id) ?? id)
        .filter((id) => inventory.workflowJobs.includes(id)),
    );
    if (selectedJobSet.has("mcp-bridge")) {
      selectedJobSet.add("openshell-credential-generation-window");
    }
    const selectedJobs = [...selectedJobSet];
    const unsupportedWorkflowJob = selectedJobs.find(
      (job) => workflowJobRuntimeProviders(inventory, job, gatewayRuntimes).length === 0,
    );
    if (unsupportedWorkflowJob) {
      throw new Error(
        `E2E job ${unsupportedWorkflowJob} does not support requested gateway runtimes ${gatewayRuntimes.join(",")}`,
      );
    }
    const registryMatrix =
      registryTargets.length > 0 ? buildLiveTargetMatrix(registryTargets, gatewayRuntimes) : [];
    if (registryTargets.some((target) => !registryMatrix.some((row) => row.id === target))) {
      throw new Error(
        `Selected typed E2E target does not support requested gateway runtimes ${gatewayRuntimes.join(",")}`,
      );
    }
    const selectedTestDefinitions = selectedIds.has(SHARED_E2E_JOB_ID)
      ? credentialFreeTests
      : selectTestRows(credentialFreeTests, [...jobs, ...targets]);
    const testMatrix = credentialFreeTestMatrix(selectedTestDefinitions, gatewayRuntimes);
    return withCoverageMatrix(
      {
        gatewayRuntimes,
        matrix: registryMatrix,
        testMatrix,
        catalogueMatrices: catalogueMatrices(selectedCatalogueTargets, gatewayRuntimes),
        selectedJobs,
        runtimeProvidersByJob: runtimeProvidersByJob(
          inventory,
          selectedJobs,
          gatewayRuntimes,
          testMatrix,
        ),
        hermesSelected: selectedJobs.includes(HERMES_JOB_ID),
        explicitOnlyJobs: [...inventory.explicitOnlyJobs],
        ...(selectors.nativeHermesGpuDiagnostic
          ? { nativeHermesGpuDiagnostic: true as const }
          : {}),
      },
      inventory,
    );
  }

  if (options.changedFiles) {
    const changedFiles = [...options.changedFiles];
    if (
      changedFiles.some((file) => FULL_SUITE_OWNING_PATHS.some((owner) => pathMatches(file, owner)))
    ) {
      const plan = buildE2eWorkflowPlan(selectors, {
        gatewayRuntimes,
        includeStagingBrevLaunchable: options.includeStagingBrevLaunchable,
      });
      const { coverageMatrix: _coverageMatrix, ...planWithoutCoverage } = plan;
      const selectedJobs = [...new Set([...plan.selectedJobs, JETSON_DISPATCH_TARGET])];
      return withCoverageMatrix(
        {
          ...planWithoutCoverage,
          selectedJobs,
          runtimeProvidersByJob: {
            ...plan.runtimeProvidersByJob,
            [JETSON_DISPATCH_TARGET]: ["none"],
          },
        },
        inventory,
      );
    }
    const focusedLegacyJobs = focusedE2eJobsForChangedFiles(changedFiles, inventory);
    const directlySelectedCatalogueTargets = catalogueTargetsForChangedFiles(changedFiles);
    const riskPlan = buildRiskPlan({
      headSha: "0".repeat(40),
      changedFiles,
      focusedE2eJobs: [
        ...focusedLegacyJobs,
        ...directlySelectedCatalogueTargets.map((target) => {
          const matchedFiles = changedFiles.filter((file) =>
            target.owningPaths.some((owner) => pathMatches(file, owner)),
          );
          return {
            id: target.id,
            matchedFiles: matchedFiles.length > 0 ? matchedFiles : changedFiles,
          };
        }),
      ],
    });
    const riskJobIds = riskPlan.requiredJobs.map((job) => job.id);
    const selectedJobSet = new Set(
      riskJobIds
        .map((id) => inventory.targetToJob.get(id) ?? id)
        .filter((id) => inventory.workflowJobs.includes(id)),
    );
    if (selectedJobSet.has("mcp-bridge")) {
      selectedJobSet.add("openshell-credential-generation-window");
    }
    selectedJobSet.add(JETSON_DISPATCH_TARGET);
    const selectedJobs = [...selectedJobSet];
    const runtimeSelectedJobs = selectedJobs.filter(
      (job) =>
        (job !== "staging-brev-launchable" || options.includeStagingBrevLaunchable !== false) &&
        workflowJobRuntimeProviders(inventory, job, gatewayRuntimes).length > 0,
    );
    const selectedTests = credentialFreeTestMatrix(
      credentialFreeTests.filter((row) => changedFiles.includes(row.file)),
      gatewayRuntimes,
    );
    const selectedCatalogueIds = new Set([
      ...directlySelectedCatalogueTargets.map((target) => target.id),
      ...riskJobIds,
    ]);
    const selectedCatalogueTargets = E2E_TARGET_CATALOGUE.filter(
      (target) => selectedCatalogueIds.has(target.id) || selectedCatalogueIds.has(target.targetId),
    );
    const unresolvedRiskJobIds = riskJobIds.filter((id) => {
      const workflowJob = inventory.targetToJob.get(id) ?? id;
      if (inventory.workflowJobs.includes(workflowJob)) return false;
      return !selectedCatalogueTargets.some((target) => target.id === id || target.targetId === id);
    });
    if (unresolvedRiskJobIds.length > 0) {
      throw new Error(
        `PR risk plan requires E2E identifiers that do not resolve to selected work: ${unresolvedRiskJobIds.join(",")}`,
      );
    }
    const riskTargetIds = riskPlan.requiredTargets.map((target) => target.id);
    const registryMatrix = [
      ...registryTargetsForChangedFiles(changedFiles, gatewayRuntimes),
      ...(riskTargetIds.length > 0 ? buildLiveTargetMatrix(riskTargetIds, gatewayRuntimes) : []),
    ].filter(
      (entry, index, rows) =>
        rows.findIndex((row) => row.execution_id === entry.execution_id) === index,
    );
    return withCoverageMatrix(
      {
        gatewayRuntimes,
        matrix: registryMatrix,
        testMatrix: selectedTests,
        catalogueMatrices: catalogueMatrices(selectedCatalogueTargets, gatewayRuntimes),
        selectedJobs: runtimeSelectedJobs,
        runtimeProvidersByJob: runtimeProvidersByJob(
          inventory,
          runtimeSelectedJobs,
          gatewayRuntimes,
          selectedTests,
        ),
        hermesSelected: runtimeSelectedJobs.includes(HERMES_JOB_ID),
        explicitOnlyJobs: [...inventory.explicitOnlyJobs],
      },
      inventory,
    );
  }

  const testMatrix = credentialFreeTestMatrix(credentialFreeTests, gatewayRuntimes);
  const selectedJobs = inventory.workflowJobs.filter(
    (job) =>
      !inventory.explicitOnlyJobs.includes(job) &&
      (job !== "staging-brev-launchable" || options.includeStagingBrevLaunchable !== false) &&
      (job !== SHARED_E2E_JOB_ID || testMatrix.length > 0) &&
      workflowJobRuntimeProviders(inventory, job, gatewayRuntimes).length > 0,
  );
  return withCoverageMatrix(
    {
      gatewayRuntimes,
      matrix: buildLiveTargetMatrix([], gatewayRuntimes),
      testMatrix,
      catalogueMatrices: catalogueMatrices(
        E2E_TARGET_CATALOGUE.filter((target) => target.profile !== "hosted-inference"),
        gatewayRuntimes,
      ),
      selectedJobs,
      runtimeProvidersByJob: runtimeProvidersByJob(
        inventory,
        selectedJobs,
        gatewayRuntimes,
        testMatrix,
      ),
      hermesSelected:
        workflowJobRuntimeProviders(inventory, HERMES_JOB_ID, gatewayRuntimes).length > 0,
      explicitOnlyJobs: [...inventory.explicitOnlyJobs],
    },
    inventory,
  );
}

export function validateE2eWorkflowPlan(plan: unknown): E2eWorkflowPlan {
  if (
    !isRecord(plan) ||
    !hasExactKeys(plan, [
      "catalogueMatrices",
      "explicitOnlyJobs",
      "gatewayRuntimes",
      "hermesSelected",
      "matrix",
      "coverageMatrix",
      "runtimeProvidersByJob",
      "selectedJobs",
      "testMatrix",
      ...(Object.hasOwn(plan, "nativeHermesGpuDiagnostic") ? ["nativeHermesGpuDiagnostic"] : []),
    ])
  ) {
    throw new Error("E2E planner returned an invalid output schema");
  }
  const catalogueMatricesValue = plan.catalogueMatrices;
  if (!isCatalogueMatrices(catalogueMatricesValue)) {
    throw new Error("E2E planner returned an invalid output schema");
  }
  const catalogueMatrixRows = E2E_EXECUTION_PROFILES.flatMap(
    (profile) => catalogueMatricesValue[profile],
  );
  const credentialFreeDefinitions = new Map(
    discoverCredentialFreeTests().map((row) => [row.id, row]),
  );
  const validCredentialFreeTestRows =
    Array.isArray(plan.testMatrix) &&
    plan.testMatrix.every((row) => {
      if (!isCredentialFreeTestMatrixRow(row)) return false;
      const definition = credentialFreeDefinitions.get(row.id);
      return (
        definition?.file === row.file &&
        definition.project === row.project &&
        row.runtime_provider !== "none" &&
        credentialFreeTestSupportsGatewayRuntime(row.id, row.runtime_provider)
      );
    });
  const validLiveTargetRows =
    Array.isArray(plan.matrix) && plan.matrix.every(isLiveTargetMatrixEntry);
  const uniqueExecutionIds =
    validLiveTargetRows &&
    validCredentialFreeTestRows &&
    hasUniqueValues(
      [
        ...(plan.matrix as LiveTargetMatrixEntry[]),
        ...(plan.testMatrix as CredentialFreeTestMatrixRow[]),
        ...catalogueMatrixRows,
      ],
      (row) => row.execution_id,
    );
  const validGatewayRuntimes =
    Array.isArray(plan.gatewayRuntimes) &&
    plan.gatewayRuntimes.length > 0 &&
    plan.gatewayRuntimes.every((runtime) => runtime === "docker" || runtime === "podman") &&
    new Set(plan.gatewayRuntimes).size === plan.gatewayRuntimes.length;
  const selectedJobsValue = plan.selectedJobs;
  const validNativeHermesGpuDiagnostic =
    !Object.hasOwn(plan, "nativeHermesGpuDiagnostic") ||
    (plan.nativeHermesGpuDiagnostic === true &&
      isDeepStrictEqual(selectedJobsValue, [HERMES_GPU_JOB_ID]) &&
      Array.isArray(plan.matrix) &&
      plan.matrix.length === 0 &&
      Array.isArray(plan.testMatrix) &&
      plan.testMatrix.length === 0 &&
      Object.values(catalogueMatricesValue).every((rows) => rows.length === 0));
  const validRuntimeProvidersByJob =
    isRecord(plan.runtimeProvidersByJob) &&
    isStringArray(selectedJobsValue) &&
    Object.keys(plan.runtimeProvidersByJob).length === selectedJobsValue.length &&
    Object.keys(plan.runtimeProvidersByJob).every((job) => selectedJobsValue.includes(job)) &&
    Object.values(plan.runtimeProvidersByJob).every(
      (providers) =>
        Array.isArray(providers) &&
        providers.length > 0 &&
        providers.every(
          (provider) => provider === "docker" || provider === "podman" || provider === "none",
        ) &&
        new Set(providers).size === providers.length,
    );
  if (
    !validGatewayRuntimes ||
    !validLiveTargetRows ||
    !validCredentialFreeTestRows ||
    !isE2eExecutionRows(plan.coverageMatrix) ||
    !uniqueExecutionIds ||
    !isStringArray(selectedJobsValue) ||
    !selectedJobsValue.every((job) => /^[A-Za-z0-9_-]+$/u.test(job)) ||
    !hasUniqueValues(selectedJobsValue, (id) => id) ||
    !validRuntimeProvidersByJob ||
    !validNativeHermesGpuDiagnostic ||
    typeof plan.hermesSelected !== "boolean" ||
    !isStringArray(plan.explicitOnlyJobs) ||
    !plan.explicitOnlyJobs.every((job) => /^[A-Za-z0-9_-]+$/u.test(job)) ||
    new Set(plan.explicitOnlyJobs).size !== plan.explicitOnlyJobs.length
  ) {
    throw new Error("E2E planner returned an invalid output schema");
  }
  const { coverageMatrix, ...planWithoutCoverage } = plan as E2eWorkflowPlan;
  const expectedCoverageMatrix = coverageMatrixForPlan(
    planWithoutCoverage,
    readFreeStandingJobsInventory(),
  );
  if (!isDeepStrictEqual(coverageMatrix, expectedCoverageMatrix)) {
    throw new Error(
      "E2E planner returned execution coverage that does not match its execution plan",
    );
  }
  return plan as E2eWorkflowPlan;
}

function expectedHermesSelection(selectors: WorkflowPlanSelectors): boolean {
  const selected = [
    ...selectorIds(selectors.jobs, "jobs"),
    ...selectorIds(selectors.targets, "targets"),
  ];
  return selected.length === 0 || selected.includes(HERMES_JOB_ID);
}

type RuntimeExclusion = {
  id: string;
  excluded: E2eGatewayRuntime[];
  supported: readonly E2eGatewayRuntime[];
};

function runtimeExclusion(
  id: string,
  support: E2eGatewayRuntimeSupport,
  requested: readonly E2eGatewayRuntime[],
): RuntimeExclusion | undefined {
  if (support === E2E_RUNTIME_AGNOSTIC) return undefined;
  const excluded = requested.filter((runtime) => !supportsE2eGatewayRuntime(support, runtime));
  return excluded.length > 0 ? { id, excluded, supported: support } : undefined;
}

function runtimeExclusionsForPlan(
  plan: E2eWorkflowPlan,
  inventory: ReturnType<typeof readFreeStandingJobsInventory>,
): RuntimeExclusion[] {
  const catalogueIds = new Set(
    Object.values(plan.catalogueMatrices)
      .flat()
      .map((row) => row.id),
  );
  const liveIds = new Set(plan.matrix.map((row) => row.id));
  const sharedIds = new Set(plan.testMatrix.map((row) => row.id));
  const selectedJobs = new Set(plan.selectedJobs);
  const candidates = [
    ...E2E_TARGET_CATALOGUE.filter((target) => catalogueIds.has(target.id)).map((target) =>
      runtimeExclusion(target.id, target.gatewayRuntimes, plan.gatewayRuntimes),
    ),
    ...listTargets()
      .filter((target) => liveIds.has(target.id))
      .map((target) =>
        runtimeExclusion(target.id, liveTargetGatewayRuntimes(target), plan.gatewayRuntimes),
      ),
    ...discoverCredentialFreeTests()
      .filter((row) => sharedIds.has(row.id))
      .map((row) =>
        runtimeExclusion(row.id, credentialFreeTestGatewayRuntimes(row.id), plan.gatewayRuntimes),
      ),
    ...inventory.coverageRows
      .filter((row) => selectedJobs.has(row.id))
      .map((row) =>
        runtimeExclusion(
          e2eExecutionLabel(row),
          inventory.gatewayRuntimesByCoverageRow.get(`${row.id}:${row.variant}`) ??
            inventory.gatewayRuntimesByJob.get(row.id) ??
            E2E_RUNTIME_AGNOSTIC,
          plan.gatewayRuntimes,
        ),
      ),
  ].filter((row): row is RuntimeExclusion => row !== undefined);
  return [...new Map(candidates.map((row) => [row.id, row])).values()].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
}

export function renderE2eWorkflowPlanSummary(
  plan: E2eWorkflowPlan,
  options: { includeCoverageAudit?: boolean } = {},
): string {
  const lines = [
    "## E2E Execution Plan",
    "",
    "| Target or job | Agent runtime | Observable outcome | Environment or inference endpoint | Source | Unresolved reason |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  if (plan.nativeHermesGpuDiagnostic) {
    lines.splice(
      2,
      0,
      "**Scope:** Native Hermes GPU diagnostic only. Fallback and compatibility-only remain unqualified.",
      "",
    );
  }
  for (const row of plan.coverageMatrix) {
    lines.push(
      `| \`${e2eExecutionLabel(row)}\` | ${row.agentRuntime} | ${row.observableOutcome} | ${row.environmentOrInferenceEndpoint} | ${row.source} | ${row.unresolvedReason} |`,
    );
  }
  if (options.includeCoverageAudit === false) {
    return `${lines.join("\n")}\n`;
  }
  const inventory = readFreeStandingJobsInventory();
  const explicitOnlyRows = inventory.coverageRows.filter((row) =>
    plan.explicitOnlyJobs.includes(row.id),
  );
  const runtimeExclusions = runtimeExclusionsForPlan(plan, inventory);
  const outcomeRows = new Map<string, E2eExecutionRow[]>();
  for (const row of plan.coverageMatrix) {
    const rows = outcomeRows.get(row.observableOutcome) ?? [];
    rows.push(row);
    outcomeRows.set(row.observableOutcome, rows);
  }
  const repeatedOutcomes = [...outcomeRows].filter(([, rows]) => rows.length > 1);
  lines.push(
    "",
    "### Repeated outcomes with distinct evidence",
    "",
    "| Observable outcome | Rows | Distinguishing dimensions |",
    "| --- | --- | --- |",
  );
  for (const [outcome, rows] of repeatedOutcomes) {
    const dimensions = [
      new Set(rows.map((row) => row.agentRuntime)).size > 1 ? "agent runtime" : "",
      new Set(rows.map((row) => row.environmentOrInferenceEndpoint)).size > 1
        ? "environment or inference endpoint"
        : "",
      new Set(rows.map((row) => row.variant)).size > 1 ? "coverage variant" : "",
    ].filter(Boolean);
    lines.push(
      `| ${outcome} | ${rows.map((row) => `\`${e2eExecutionLabel(row)}\``).join(", ")} | ${dimensions.join(" and ")} |`,
    );
  }
  lines.push(
    "",
    "### Intentional runtime exclusions",
    "",
    "| Target or job | Requested runtime not scheduled | Declared runtime support |",
    "| --- | --- | --- |",
  );
  for (const row of runtimeExclusions) {
    lines.push(`| \`${row.id}\` | ${row.excluded.join(", ")} | ${row.supported.join(", ")} |`);
  }
  lines.push(
    "",
    "### Intentional exclusions",
    "",
    "| Target or job | Agent runtime | Observable outcome | Environment or inference endpoint | Exclusion | Unresolved reason |",
    "| --- | --- | --- | --- | --- | --- |",
  );
  for (const row of explicitOnlyRows) {
    lines.push(
      `| \`${e2eExecutionLabel(row)}\` | ${row.agentRuntime} | ${row.observableOutcome} | ${row.environmentOrInferenceEndpoint} | Explicit dispatch only; excluded from the default release matrix | ${row.unresolvedReason} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function writeE2eWorkflowPlanCiOutput(
  selectors: WorkflowPlanSelectors,
  environment: NodeJS.ProcessEnv = process.env,
): void {
  const inferenceMode = environment.INFERENCE_MODE ?? "";
  if (!INFERENCE_MODES.has(inferenceMode)) {
    throw new Error(`Invalid inference_mode: ${inferenceMode}`);
  }
  if (
    COMMIT_SHA_PATTERN.test(environment.NEMOCLAW_E2E_EXPECTED_SHA ?? "") &&
    environment.NEMOCLAW_E2E_CREDENTIALS_ALLOWED !== "true"
  ) {
    throw new Error("Manual PR E2E requires an authorized source branch in NVIDIA/NemoClaw");
  }
  const gatewayRuntimes = e2eGatewayRuntimes(
    environment.NEMOCLAW_GATEWAY_RUNTIMES ?? environment.NEMOCLAW_GATEWAY_RUNTIME,
  );
  const hasPlannerSelectors = Boolean(selectors.jobs || selectors.targets);
  const nativeDiagnostic = environment.NEMOCLAW_E2E_NATIVE_HERMES_GPU_DIAGNOSTIC ?? "false";
  if (nativeDiagnostic !== "true" && nativeDiagnostic !== "false") {
    throw new Error("NEMOCLAW_E2E_NATIVE_HERMES_GPU_DIAGNOSTIC must be true or false");
  }
  if (selectors.nativeHermesGpuDiagnostic !== undefined) {
    throw new Error("CI native Hermes GPU diagnostics must use the diagnostic environment input");
  }
  if (nativeDiagnostic === "true" && environment.EVENT_NAME !== "workflow_dispatch") {
    throw new Error("Native Hermes GPU diagnostics require workflow_dispatch");
  }
  const changedFiles = hasPlannerSelectors ? undefined : changedFilesFromEnvironment(environment);
  const planned = buildE2eWorkflowPlan(
    {
      jobs: selectors.jobs,
      targets: selectors.targets,
      ...(nativeDiagnostic === "true" ? { nativeHermesGpuDiagnostic: true } : {}),
    },
    {
      changedFiles,
      gatewayRuntimes,
      includeStagingBrevLaunchable:
        environment.NEMOCLAW_E2E_INCLUDE_STAGING_BREV_LAUNCHABLE === "true",
    },
  );
  const plan = validateE2eWorkflowPlan(planned);
  const expectedHermes = expectedHermesSelection(selectors);
  if (!changedFiles && plan.hermesSelected !== expectedHermes) {
    throw new Error("E2E planner changed the trusted Hermes selection");
  }
  const output = environment.GITHUB_OUTPUT;
  const summary = environment.GITHUB_STEP_SUMMARY;
  if (!output || !summary) throw new Error("GitHub output paths are required");
  appendFileSync(
    output,
    [
      `matrix=${JSON.stringify(plan.matrix)}`,
      `test_matrix=${JSON.stringify(plan.testMatrix)}`,
      `catalogue_standard_matrix=${JSON.stringify(plan.catalogueMatrices.standard)}`,
      `catalogue_nvidia_api_matrix=${JSON.stringify(plan.catalogueMatrices["nvidia-api"])}`,
      `catalogue_nvidia_inference_matrix=${JSON.stringify(plan.catalogueMatrices["nvidia-inference"])}`,
      `catalogue_hosted_inference_matrix=${JSON.stringify(plan.catalogueMatrices["hosted-inference"])}`,
      `catalogue_github_read_matrix=${JSON.stringify(plan.catalogueMatrices["github-read"])}`,
      `gateway_runtimes=${JSON.stringify(plan.gatewayRuntimes)}`,
      `runtime_providers_by_job=${JSON.stringify(plan.runtimeProvidersByJob)}`,
      `selected_jobs=${JSON.stringify(plan.selectedJobs)}`,
      `selected_workflow_jobs=${JSON.stringify(selectedWorkflowJobs(plan))}`,
      `managed_image_required=${requiresManagedImages(selectedWorkflowJobs(plan))}`,
      `hermes_selected=${plan.hermesSelected}`,
      `hermes_gpu_native_diagnostic_matrix=${JSON.stringify([plan.nativeHermesGpuDiagnostic === true])}`,
      `explicit_only_jobs=${plan.explicitOnlyJobs.join(",")}`,
      `release_required_jobs=${JSON.stringify(releaseRequiredWorkflowJobs())}`,
      "",
    ].join("\n"),
  );
  appendFileSync(
    summary,
    renderE2eWorkflowPlanSummary(plan, {
      includeCoverageAudit: !hasPlannerSelectors && changedFiles === undefined,
    }),
  );
}

function parseArgs(argv: readonly string[]): WorkflowPlanCliOptions {
  const options: WorkflowPlanCliOptions = { ciOutput: false, summary: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--ci-output") {
      options.ciOutput = true;
      continue;
    }
    if (arg === "--summary") {
      options.summary = true;
      continue;
    }
    if (arg === "--native-hermes-gpu-diagnostic") {
      options.nativeHermesGpuDiagnostic = true;
      continue;
    }
    if (arg !== "--jobs" && arg !== "--targets") {
      throw new Error(`Unknown argument: ${arg}`);
    }
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${arg} requires a value`);
    if (arg === "--jobs") options.jobs = value;
    else options.targets = value;
    index += 1;
  }
  if (options.ciOutput && options.summary) {
    throw new Error("--ci-output and --summary cannot be combined");
  }
  if (options.ciOutput && options.nativeHermesGpuDiagnostic) {
    throw new Error("--ci-output requires the diagnostic environment input");
  }
  return options;
}

export function runE2eWorkflowPlanCli(argv = process.argv.slice(2)): void {
  const options = parseArgs(argv);
  if (options.ciOutput) {
    writeE2eWorkflowPlanCiOutput(
      { jobs: process.env.JOBS, targets: process.env.TARGETS },
      process.env,
    );
    return;
  }
  const plan = buildE2eWorkflowPlan(options);
  process.stdout.write(
    options.summary
      ? renderE2eWorkflowPlanSummary(plan, {
          includeCoverageAudit: !options.jobs && !options.targets,
        })
      : `${JSON.stringify(plan)}\n`,
  );
}

const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedFile === fileURLToPath(import.meta.url)) {
  try {
    runE2eWorkflowPlanCli();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    for (const line of message.split("\n")) console.error(`::error::${line}`);
    process.exitCode = 1;
  }
}
