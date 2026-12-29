// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { type E2eAgentRuntime, validateE2eExecutionMetadata } from "./execution-coverage.mts";
import {
  E2E_GATEWAY_RUNTIMES,
  type E2eGatewayRuntime,
  type E2eGatewayRuntimeSupport,
  type E2eRuntimeProvider,
  E2E_RUNTIME_AGNOSTIC,
  e2eRuntimeProviders,
  runtimeCoverageVariant,
  runtimeExecutionId,
} from "./gateway-runtime.mts";
import { FULL_E2E_STANDARD_PROFILE_JOB_TIMEOUT_MINUTES } from "./full-e2e-timeout-contract.mts";
import {
  ONBOARD_REPAIR_TARGET_TIMEOUT_MINUTES,
  ONBOARD_RESUME_TARGET_TIMEOUT_MINUTES,
  INFERENCE_ROUTING_TARGET_TIMEOUT_MINUTES,
  OPENCLAW_NATIVE_LOCAL_TARGET_TIMEOUT_MINUTES,
  PI_QUALIFICATION_TARGET_TIMEOUT_MINUTES,
} from "./onboard-timeout-contract.mts";
import { HERMES_ACP_E2E_OWNING_PATHS } from "./hermes-acp-owning-paths.mts";
import {
  REVIEWED_GATEWAY_REGISTRATION_UPGRADE_FIXTURE,
  REVIEWED_RECENT_GATEWAY_UPGRADE_FIXTURE,
  REVIEWED_GATEWAY_UPGRADE_FIXTURE,
} from "./openshell-gateway-upgrade-fixture.mts";
import { REBUILD_OPENCLAW_TARGET_TIMEOUT_MINUTES } from "./rebuild-openclaw-timeout-contract.mts";
import { SANDBOX_SURVIVAL_TARGET_TIMEOUT_MINUTES } from "./sandbox-survival-timeout-contract.mts";
import { normalizeE2eSelectorId } from "./selector-aliases.mts";

import { OPENROUTER_SMOKE, configureOpenRouterSmokeEnvironment } from "./hosted-provider-smoke.mts";

export const E2E_EXECUTION_PROFILES = [
  "standard",
  "nvidia-api",
  "nvidia-inference",
  "hosted-inference",
  "github-read",
] as const;
export type E2eExecutionProfile = (typeof E2E_EXECUTION_PROFILES)[number];

export const E2E_INSTALL_MODES = ["none", "authenticated", "credential-free"] as const;
export type E2eInstallMode = (typeof E2E_INSTALL_MODES)[number];

const NATIVE_PODMAN_HOST_PACKAGES = [
  "conmon",
  "fuse-overlayfs",
  "golang-github-containers-common",
  "iptables",
  "nftables",
  "slirp4netns",
  "uidmap",
] as const;
export const E2E_HOST_PACKAGES = ["expect", ...NATIVE_PODMAN_HOST_PACKAGES] as const;
export type E2eHostPackage = (typeof E2E_HOST_PACKAGES)[number];

export const E2E_CATALOGUE_RUNNER_KEYS = [
  "channels-stop-start-hermes",
  "common-egress-agent",
  "hermes-discord",
  "hermes-inference-switch",
  "security-posture-hermes",
] as const;

export const E2E_HOST_PREPARATIONS = ["none", "hermes-swap"] as const;
export type E2eHostPreparation = (typeof E2E_HOST_PREPARATIONS)[number];

export const E2E_ARTIFACT_LAYOUTS = ["target-shard", "flat-shard"] as const;
export type E2eArtifactLayout = (typeof E2E_ARTIFACT_LAYOUTS)[number];

export interface E2eCatalogueTarget {
  id: string;
  targetId: string;
  displayName: string;
  agentRuntime: E2eAgentRuntime;
  environmentOrInferenceEndpoint: string;
  unresolvedReason: string;
  testFile: string;
  profile: E2eExecutionProfile;
  runner: string;
  runnerKey: string;
  owningPaths: readonly string[];
  releaseRequired: boolean;
  explicitOnly?: boolean;
  timeoutMinutes: number;
  installMode: E2eInstallMode;
  installNonInteractive: boolean;
  restoreCli: boolean;
  exposeCliBin: boolean;
  cloudflared: boolean;
  hostPackages: readonly E2eHostPackage[];
  podmanHostPackages: readonly E2eHostPackage[];
  hostPreparation: E2eHostPreparation;
  runnerComparison: boolean;
  runnerPressure: boolean;
  compatibleApiKey: boolean;
  prAdvisorSelectable: boolean;
  shard: string;
  artifactLayout: E2eArtifactLayout;
  selector?: string;
  environment: Readonly<Record<string, string>>;
  gatewayRuntimes: E2eGatewayRuntimeSupport;
}

export interface E2eCatalogueMatrixRow {
  model_env?: string;
  id: string;
  execution_id: string;
  runtime_provider: E2eRuntimeProvider;
  coverage_variant: string;
  target_id: string;
  display_name: string;
  agent_runtime: E2eAgentRuntime;
  observable_outcome: string;
  environment_or_inference_endpoint: string;
  unresolved_reason: string;
  runner: string;
  runner_key: string;
  test_file: string;
  timeout_minutes: number;
  install_mode: E2eInstallMode;
  install_non_interactive: boolean;
  restore_cli: boolean;
  cloudflared: boolean;
  host_packages: string;
  host_preparation: E2eHostPreparation;
  runner_comparison: boolean;
  runner_pressure: boolean;
  compatible_api_key: boolean;
  shard: string;
  artifact_layout: E2eArtifactLayout;
}

type TargetOptions = Omit<
  E2eCatalogueTarget,
  | "id"
  | "testFile"
  | "owningPaths"
  | "releaseRequired"
  | "agentRuntime"
  | "environmentOrInferenceEndpoint"
  | "unresolvedReason"
  | "environment"
  | "hostPackages"
  | "podmanHostPackages"
  | "cloudflared"
  | "installNonInteractive"
  | "runner"
  | "runnerKey"
  | "targetId"
  | "hostPreparation"
  | "runnerComparison"
  | "runnerPressure"
  | "compatibleApiKey"
  | "prAdvisorSelectable"
  | "shard"
  | "artifactLayout"
  | "gatewayRuntimes"
> & {
  agentRuntime: E2eAgentRuntime;
  environmentOrInferenceEndpoint: string;
  unresolvedReason?: string;
  releaseRequired?: boolean;
  owningPaths?: readonly string[];
  environment?: Readonly<Record<string, string>>;
  hostPackages?: readonly E2eHostPackage[];
  podmanHostPackages?: readonly E2eHostPackage[];
  cloudflared?: boolean;
  installNonInteractive?: boolean;
  runner?: string;
  runnerKey?: string;
  targetId?: string;
  hostPreparation?: E2eHostPreparation;
  runnerComparison?: boolean;
  runnerPressure?: boolean;
  compatibleApiKey?: boolean;
  prAdvisorSelectable?: boolean;
  shard?: string;
  artifactLayout?: E2eArtifactLayout;
  testFile?: string;
  gatewayRuntimes: E2eGatewayRuntimeSupport;
};

function target(id: string, options: TargetOptions): E2eCatalogueTarget {
  const {
    displayName,
    agentRuntime,
    environmentOrInferenceEndpoint,
    unresolvedReason = "",
    owningPaths = [],
    environment = {},
    hostPackages = [],
    podmanHostPackages = [],
    cloudflared = false,
    installNonInteractive = false,
    runner = "ubuntu-latest",
    runnerKey = "",
    targetId = id,
    hostPreparation = "none",
    runnerComparison = false,
    runnerPressure = false,
    compatibleApiKey = false,
    prAdvisorSelectable = false,
    shard = "default",
    artifactLayout = "target-shard",
    testFile = `test/e2e/live/${id}.test.ts`,
    gatewayRuntimes,
    ...execution
  } = options;
  return {
    id,
    displayName,
    agentRuntime,
    environmentOrInferenceEndpoint,
    unresolvedReason,
    testFile,
    owningPaths: [testFile, ...owningPaths],
    releaseRequired: true,
    runner,
    runnerKey,
    targetId,
    environment,
    hostPackages,
    podmanHostPackages,
    cloudflared,
    hostPreparation,
    runnerComparison,
    runnerPressure,
    compatibleApiKey,
    prAdvisorSelectable,
    shard,
    artifactLayout,
    installNonInteractive,
    gatewayRuntimes,
    ...execution,
  };
}

function managedRuntimeTarget(
  id: string,
  options: Omit<TargetOptions, "gatewayRuntimes">,
): E2eCatalogueTarget {
  return target(id, { ...options, gatewayRuntimes: E2E_GATEWAY_RUNTIMES });
}

function dockerOnlyTarget(
  id: string,
  options: Omit<TargetOptions, "gatewayRuntimes">,
): E2eCatalogueTarget {
  return target(id, { ...options, gatewayRuntimes: ["docker"] });
}

function runtimeAgnosticTarget(
  id: string,
  options: Omit<TargetOptions, "gatewayRuntimes">,
): E2eCatalogueTarget {
  return target(id, { ...options, gatewayRuntimes: E2E_RUNTIME_AGNOSTIC });
}

const hostedInference = {
  NEMOCLAW_E2E_USE_HOSTED_INFERENCE: "1",
  NEMOCLAW_ENDPOINT_URL: "https://openrouter.ai/api/v1",
  NEMOCLAW_MODEL: "nvidia/nemotron-3-ultra-550b-a55b",
  NEMOCLAW_COMPAT_MODEL: "nvidia/nemotron-3-ultra-550b-a55b",
} as const;

const nonInteractive = {
  NEMOCLAW_NON_INTERACTIVE: "1",
  NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
} as const;

const SKILL_LIFECYCLE_OWNING_PATHS = [
  "src/commands/sandbox/skill.ts",
  "src/commands/sandbox/skill/",
  "src/lib/actions/sandbox/skill-install.ts",
  "src/lib/adapters/openshell/sandbox-command-sdk.ts",
  "src/lib/agent/skill-integration.ts",
  "src/lib/skill-install.ts",
] as const;

const OPEN_SHELL_FORWARD_ADAPTER_OWNING_PATHS = [
  "src/lib/adapters/openshell/command-execution.ts",
  "src/lib/adapters/openshell/forward-cli.ts",
  "src/lib/adapters/openshell/forward-runtime.ts",
  "src/lib/adapters/openshell/forward.ts",
] as const;

// Keep every checked-in input copied by the Pi Dockerfiles in the PR selection boundary.
// test/e2e/support/pi-agent-qualification-events.test.ts verifies this list against the
// real Dockerfiles so a new COPY instruction cannot silently reuse a stale image receipt.
const PI_IMAGE_SOURCE_OWNING_PATHS = [
  ".dockerignore",
  "agents/pi/",
  "ci/reviewed-npm-audit.json",
  "nemoclaw-blueprint/",
  "scripts/lib/bundled-npm-package.mts",
  "scripts/lib/entrypoint-env-wrapper.sh",
  "scripts/lib/patch-bundled-npm-ip-address.mts",
  "scripts/lib/patch-bundled-npm-undici.mts",
  "scripts/lib/patch-bundled-npm-promzard.mts",
  "scripts/lib/patch-npm-archive-ingress.mts",
  "scripts/lib/npm-tar8-migration.mts",
  "scripts/lib/managed-tar8.mts",
  "scripts/lib/managed-archive.mts",
  "scripts/lib/validate-managed-archive.py",
  "scripts/lib/reviewed-npm-archive.mts",
  "scripts/lib/reviewed-npm-audit.mts",
  "scripts/lib/reviewed-npm-identity.mts",
  "scripts/lib/sandbox-rlimits.sh",
  "scripts/managed-bootstrap-entrypoint.c",
  "scripts/managed-bootstrap-trampoline.sh",
  "scripts/managed-startup-hold.sh",
  "scripts/patch-bundled-npm-brace-expansion.mts",
  "scripts/patch-bundled-npm-tar.mts",
  "scripts/security/build-native-security-packages.sh",
  "scripts/security/build-perl-security-packages.sh",
  "scripts/security/patches/libssh2-1.11.1-cve-2026.patch",
  "scripts/security/patches/perl-5.44.0-net-ping-capability-tests.patch",
  "scripts/security/patches/python3.13-htmlparser-cve-2026-15308.patch",
  "scripts/security/patches/zlib-1.3.1-write-error.patch",
  "scripts/security/zlib-write-error.c",
  "scripts/security/libssh2-sftp-response-regression.c",
  "scripts/security/security-package-inventory.mts",
  "src/lib/sandbox-base-image/security-package-specs.ts",
  "scripts/upgrade-bundled-npm.mts",
  "src/lib/core/endpoint-url-safety.ts",
  "src/lib/inference/native-local/agent-config.ts",
  "src/lib/inference/native-provider/agent-config.ts",
  "src/lib/inference/native-provider/catalog.ts",
  "src/lib/inference/native-nvidia/contract.ts",
  "src/lib/inference/native-provider/contract.ts",
  "src/lib/inference/native-provider/hosted.ts",
  "tools/mcp-tool-discovery-runtime/reviewed-runtime-bundle/managed-startup-direct-image-runtime.bundle",
] as const;

const OPENCLAW_SEARCH_RUNTIME_OWNING_PATHS = [
  "agents/openclaw/manifest.yaml",
  "nemoclaw-blueprint/blueprint.yaml",
  "nemoclaw/package.json",
  "nemoclaw/src/index.ts",
  "nemoclaw/src/denied-search-state.ts",
  "nemoclaw/src/runtime-context.ts",
  "nemoclaw/src/search-config.ts",
  "scripts/generate-openclaw-config.mts",
  "scripts/nemoclaw-start.sh",
  "src/lib/openclaw/agent-json-provenance.ts",
] as const;

function commonEgressTarget(options: {
  displayName: string;
  environment?: Readonly<Record<string, string>>;
  environmentOrInferenceEndpoint: string;
  hermes?: boolean;
  owningPaths?: readonly string[];
  profile?: E2eExecutionProfile;
  prAdvisorSelectable?: boolean;
  runnerComparison?: boolean;
  selector: string;
  shard: string;
}): E2eCatalogueTarget {
  return managedRuntimeTarget(`common-egress-agent-${options.shard}`, {
    targetId: "common-egress-agent",
    displayName: options.displayName,
    agentRuntime: options.hermes ? "hermes" : "openclaw",
    environmentOrInferenceEndpoint: options.environmentOrInferenceEndpoint,
    profile: options.profile ?? "nvidia-inference",
    prAdvisorSelectable: options.prAdvisorSelectable,
    testFile: "test/e2e/live/common-egress-agent.test.ts",
    timeoutMinutes: 60,
    installMode: "credential-free",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    runnerKey: "common-egress-agent",
    hostPreparation: options.hermes ? "hermes-swap" : "none",
    runnerComparison: options.runnerComparison ?? true,
    shard: options.shard,
    selector: options.selector,
    owningPaths: [
      "test/e2e/live/common-egress-agent-helpers.ts",
      ...(options.hermes ? [] : ["test/e2e/live/openclaw-agent-assertion.ts"]),
      ...(options.owningPaths ?? []),
    ],
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_RECREATE_SANDBOX: "1",
      OPENSHELL_GATEWAY: "nemoclaw",
      ...options.environment,
    },
  });
}

const GATEWAY_UPGRADE_OWNING_PATHS = Object.freeze([
  "scripts/install.sh",
  "src/lib/actions/global.ts",
  "src/lib/actions/maintenance.ts",
  "src/lib/actions/sandbox/forward-recovery.ts",
  "src/lib/actions/upgrade-sandboxes.ts",
  "tools/e2e/openshell-gateway-upgrade-fixture.mts",
  "test/e2e/live/openshell-gateway-upgrade-helpers.ts",
  "test/e2e/live/openshell-gateway-upgrade-old-installer.ts",
]);

const GATEWAY_UPGRADE_TARGET = dockerOnlyTarget("openshell-gateway-upgrade-v0-0-89-x86-64", {
  targetId: "openshell-gateway-upgrade",
  displayName: `Cutover: preserves a ${REVIEWED_GATEWAY_UPGRADE_FIXTURE.nemoclawRef} gateway with sandboxes on x86-64`,
  agentRuntime: "openclaw",
  environmentOrInferenceEndpoint:
    "x86-64 Ubuntu; GitHub release artifacts; host-local compatible inference endpoint",
  profile: "github-read",
  runner: "ubuntu-latest",
  testFile: "test/e2e/live/openshell-gateway-upgrade.test.ts",
  timeoutMinutes: 70,
  installMode: "none",
  restoreCli: true,
  exposeCliBin: true,
  shard: "v0-0-89-x86-64",
  owningPaths: GATEWAY_UPGRADE_OWNING_PATHS,
  environment: {
    ...nonInteractive,
    NEMOCLAW_GATEWAY_UPGRADE_SURVIVOR_NAME: "e2e-gw-survivor",
    NEMOCLAW_OLD_NEMOCLAW_REF: REVIEWED_GATEWAY_UPGRADE_FIXTURE.nemoclawRef,
    NEMOCLAW_OLD_NEMOCLAW_COMMIT: REVIEWED_GATEWAY_UPGRADE_FIXTURE.nemoclawCommit,
    NEMOCLAW_OLD_INSTALLER_SHA256: REVIEWED_GATEWAY_UPGRADE_FIXTURE.installerSha256,
    NEMOCLAW_OLD_SANDBOX_BASE_IMAGE_REF: REVIEWED_GATEWAY_UPGRADE_FIXTURE.sandboxBaseImageRef,
    NEMOCLAW_OLD_OPENSHELL_VERSION: REVIEWED_GATEWAY_UPGRADE_FIXTURE.openShellVersion,
    NEMOCLAW_OLD_OPENCLAW_VERSION: REVIEWED_GATEWAY_UPGRADE_FIXTURE.openclawVersion,
    // The attempted cutover must leave this historical gateway and its
    // reviewed OpenClaw sandbox state intact.
    OPENSHELL_GATEWAY: "nemoclaw",
  },
});

const GATEWAY_REGISTRATION_UPGRADE_TARGET = dockerOnlyTarget(
  "openshell-gateway-upgrade-v0-0-123-x86-64",
  {
    targetId: "openshell-gateway-upgrade",
    displayName: `Cutover: preserves ${REVIEWED_GATEWAY_REGISTRATION_UPGRADE_FIXTURE.nemoclawRef} gateway registration and sandboxes on x86-64`,
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint:
      "x86-64 Ubuntu; GitHub release artifacts; host-local compatible inference endpoint",
    profile: "github-read",
    runner: "ubuntu-latest",
    testFile: "test/e2e/live/openshell-gateway-upgrade.test.ts",
    timeoutMinutes: 120,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    shard: "v0-0-123-x86-64",
    owningPaths: GATEWAY_UPGRADE_OWNING_PATHS,
    environment: {
      ...nonInteractive,
      NEMOCLAW_GATEWAY_UPGRADE_SURVIVOR_NAME: "e2e-gw-survivor",
      NEMOCLAW_OLD_NEMOCLAW_REF: REVIEWED_GATEWAY_REGISTRATION_UPGRADE_FIXTURE.nemoclawRef,
      NEMOCLAW_OLD_NEMOCLAW_COMMIT: REVIEWED_GATEWAY_REGISTRATION_UPGRADE_FIXTURE.nemoclawCommit,
      NEMOCLAW_OLD_INSTALLER_SHA256: REVIEWED_GATEWAY_REGISTRATION_UPGRADE_FIXTURE.installerSha256,
      NEMOCLAW_OLD_SANDBOX_BASE_IMAGE_REF:
        REVIEWED_GATEWAY_REGISTRATION_UPGRADE_FIXTURE.sandboxBaseImageRef,
      NEMOCLAW_OLD_OPENSHELL_VERSION:
        REVIEWED_GATEWAY_REGISTRATION_UPGRADE_FIXTURE.openShellVersion,
      NEMOCLAW_OLD_OPENCLAW_VERSION: REVIEWED_GATEWAY_REGISTRATION_UPGRADE_FIXTURE.openclawVersion,
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  },
);

const RECENT_GATEWAY_UPGRADE_TARGET = dockerOnlyTarget(
  "openshell-gateway-upgrade-v0-0-141-x86-64",
  {
    targetId: "openshell-gateway-upgrade",
    displayName: `Upgrade: restores ${REVIEWED_RECENT_GATEWAY_UPGRADE_FIXTURE.nemoclawRef} running and stopped sandboxes on x86-64`,
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint:
      "x86-64 Ubuntu; GitHub release artifacts; host-local compatible inference endpoint",
    profile: "github-read",
    runner: "ubuntu-latest",
    testFile: "test/e2e/live/openshell-gateway-upgrade.test.ts",
    timeoutMinutes: 120,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    shard: "v0-0-141-x86-64",
    owningPaths: GATEWAY_UPGRADE_OWNING_PATHS,
    environment: {
      ...nonInteractive,
      NEMOCLAW_GATEWAY_UPGRADE_SURVIVOR_NAME: "e2e-gw-survivor",
      NEMOCLAW_OLD_NEMOCLAW_REF: REVIEWED_RECENT_GATEWAY_UPGRADE_FIXTURE.nemoclawRef,
      NEMOCLAW_OLD_NEMOCLAW_COMMIT: REVIEWED_RECENT_GATEWAY_UPGRADE_FIXTURE.nemoclawCommit,
      NEMOCLAW_OLD_INSTALLER_SHA256: REVIEWED_RECENT_GATEWAY_UPGRADE_FIXTURE.installerSha256,
      NEMOCLAW_OLD_SANDBOX_BASE_IMAGE_REF:
        REVIEWED_RECENT_GATEWAY_UPGRADE_FIXTURE.sandboxBaseImageRef,
      NEMOCLAW_OLD_OPENSHELL_VERSION: REVIEWED_RECENT_GATEWAY_UPGRADE_FIXTURE.openShellVersion,
      NEMOCLAW_OLD_OPENCLAW_VERSION: REVIEWED_RECENT_GATEWAY_UPGRADE_FIXTURE.openclawVersion,
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  },
);

const GATEWAY_UPGRADE_TARGETS = Object.freeze([
  GATEWAY_UPGRADE_TARGET,
  GATEWAY_REGISTRATION_UPGRADE_TARGET,
  RECENT_GATEWAY_UPGRADE_TARGET,
]);

export const E2E_CATALOGUE_EXCLUSION_REASONS = {
  "issue-4434-tui-unreachable-inference":
    "the nvidia-inference profile uses gateway-managed inference, which this test skips by design",
  "overlayfs-autofix":
    "the managed Linux Docker gateway bypasses the legacy overlayfs autofix path",
} as const satisfies Readonly<Record<string, string>>;

export function catalogueExclusionReason(id: string): string | undefined {
  return Object.hasOwn(E2E_CATALOGUE_EXCLUSION_REASONS, id)
    ? E2E_CATALOGUE_EXCLUSION_REASONS[id as keyof typeof E2E_CATALOGUE_EXCLUSION_REASONS]
    : undefined;
}

const GPU_E2E_TARGET = dockerOnlyTarget("gpu-e2e", {
  displayName: "Inference: validates GPU Ollama plus Ollama and vLLM configuration export",
  agentRuntime: "openclaw",
  environmentOrInferenceEndpoint: "NVIDIA GPU runner; local Ollama and managed vLLM",
  profile: "standard",
  runner: "linux-amd64-gpu-rtxpro6000-latest-1",
  timeoutMinutes: 150,
  installMode: "authenticated",
  restoreCli: true,
  exposeCliBin: true,
  owningPaths: [
    "test/e2e/live/config-export/config-export-validation.ts",
    "test/e2e/live/config-export/config-export-inference-local.ts",
    "test/e2e/live/gpu-e2e-helpers.ts",
    "test/e2e/live/gpu-e2e-ollama.ts",
    "test/e2e/fixtures/native-local-chat.ts",
    "test/e2e/live/hermes-cli-adapter-live.ts",
    "src/lib/inference/ollama/proxy.ts",
    "src/lib/inference/ollama/proxy-observation.ts",
    "scripts/ollama-auth-proxy.mts",
    "src/lib/adapters/config/live-export-source.ts",
    "src/lib/config/model.ts",
    "src/lib/config/schema.ts",
    "src/lib/config/v1alpha1-export.ts",
    "src/lib/domain/config/export-document.ts",
    "src/lib/domain/config/verify-export-source.ts",
    "src/lib/inference/local-model-profile/cleanup.ts",
    "src/lib/inference/serving/vllm-export-runtime.ts",
  ],
  environment: {
    ...nonInteractive,
    NEMOCLAW_MODEL: "qwen3.5:9b",
    NEMOCLAW_PROVIDER: "ollama",
    NEMOCLAW_OLLAMA_PULL_TIMEOUT: "2400",
    NEMOCLAW_SANDBOX_NAME: "e2e-gpu-ollama",
    OPENSHELL_GATEWAY: "nemoclaw",
  },
});

export const E2E_TARGET_CATALOGUE: readonly E2eCatalogueTarget[] = [
  managedRuntimeTarget("agent-turn-latency", {
    displayName: "Performance: bounds hosted inference turns for OpenClaw and Hermes",
    agentRuntime: "openclaw + hermes",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-api",
    prAdvisorSelectable: true,
    owningPaths: ["scripts/patch-openclaw-device-self-approval.mts"],
    timeoutMinutes: 110,
    installMode: "authenticated",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    hostPreparation: "hermes-swap",
    runnerComparison: true,
    environment: {
      ...nonInteractive,
      NEMOCLAW_E2E_INFERENCE_MODE: "public-nvidia",
      NEMOCLAW_MODEL: "nvidia/nemotron-3.5-super-vl-120b-a12b",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("bedrock-runtime-compatible-anthropic-openclaw", {
    targetId: "bedrock-runtime-compatible-anthropic",
    displayName: "Inference: OpenClaw routes an Anthropic request through Amazon Bedrock",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; Amazon Bedrock Anthropic-compatible endpoint",
    profile: "standard",
    testFile: "test/e2e/live/bedrock-runtime-compatible-anthropic.test.ts",
    timeoutMinutes: 60,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    shard: "openclaw",
    environment: {
      ...nonInteractive,
      NEMOCLAW_RECREATE_SANDBOX: "1",
      NEMOCLAW_AGENT: "openclaw",
      NEMOCLAW_SANDBOX_NAME: "e2e-oc-bedrock",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("bedrock-runtime-compatible-anthropic-hermes", {
    targetId: "bedrock-runtime-compatible-anthropic",
    displayName: "Inference: Hermes routes an Anthropic request through Amazon Bedrock",
    agentRuntime: "hermes",
    environmentOrInferenceEndpoint: "Ubuntu; Amazon Bedrock Anthropic-compatible endpoint",
    profile: "standard",
    testFile: "test/e2e/live/bedrock-runtime-compatible-anthropic.test.ts",
    timeoutMinutes: 60,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    hostPreparation: "hermes-swap",
    shard: "hermes",
    environment: {
      ...nonInteractive,
      NEMOCLAW_RECREATE_SANDBOX: "1",
      NEMOCLAW_AGENT: "hermes",
      NEMOCLAW_SANDBOX_NAME: "e2e-hm-bedrock",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  dockerOnlyTarget("bootstrap-install-smoke", {
    displayName: "Install: bootstraps NemoClaw and completes hosted inference",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    prAdvisorSelectable: true,
    timeoutMinutes: 30,
    installMode: "none",
    restoreCli: false,
    exposeCliBin: false,
    compatibleApiKey: true,
    environment: {
      ...hostedInference,
      NEMOCLAW_SANDBOX_NAME: "e2e-bootstrap",
      NEMOCLAW_RECREATE_SANDBOX: "1",
      NEMOCLAW_PROVIDER: "custom",
      NEMOCLAW_ENDPOINT_URL: "https://openrouter.ai/api/v1",
      NEMOCLAW_MODEL: "nvidia/nemotron-3-ultra-550b-a55b",
      NEMOCLAW_COMPAT_MODEL: "nvidia/nemotron-3-ultra-550b-a55b",
      NEMOCLAW_PREFERRED_API: "openai-completions",
      SKIP_DOCKER_PULL: "1",
    },
  }),
  managedRuntimeTarget("brave-search", {
    displayName: "Search: Brave credentials stay outside OpenClaw and login shells",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference and mocked Brave Search",
    profile: "nvidia-inference",
    timeoutMinutes: 45,
    installMode: "credential-free",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: ["test/e2e/live/brave-search-helpers.ts", "test/e2e/fixtures/brave-backend.ts"],
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_SANDBOX_NAME: "e2e-brave-search",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  ...(["openclaw", "hermes"] as const).map((agent) =>
    managedRuntimeTarget(`tavily-search-export-${agent}`, {
      targetId: "tavily-search-export",
      displayName: `Search: Classic ${agent === "openclaw" ? "OpenClaw" : "Hermes"} Tavily exports as a v1 kind: api integration`,
      agentRuntime: agent,
      environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference and mocked Tavily Search",
      profile: "nvidia-inference",
      testFile: "test/e2e/live/tavily-search-export.test.ts",
      timeoutMinutes: 60,
      installMode: "credential-free",
      installNonInteractive: true,
      restoreCli: true,
      exposeCliBin: true,
      hostPreparation: agent === "hermes" ? "hermes-swap" : "none",
      shard: agent,
      selector: `^tavily-search-export:${agent}:`,
      owningPaths: [
        "test/e2e/live/tavily-search-export-helpers.ts",
        "test/e2e/fixtures/tavily-backend.ts",
      ],
      environment: {
        ...hostedInference,
        ...nonInteractive,
        OPENSHELL_GATEWAY: "nemoclaw",
      },
    }),
  ),
  managedRuntimeTarget("channels-add-remove", {
    displayName: "Messaging: adds and removes Telegram configuration",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; no inference endpoint",
    profile: "standard",
    timeoutMinutes: 75,
    installMode: "credential-free",
    restoreCli: true,
    exposeCliBin: true,
    environment: {
      ...nonInteractive,
      NEMOCLAW_SANDBOX_NAME: "e2e-ch-add-remove",
      OPENSHELL_GATEWAY: "nemoclaw",
      TELEGRAM_BOT_TOKEN: "test-fake-telegram-token-add-remove-e2e",
      TELEGRAM_ALLOWED_IDS: "123456789",
      TELEGRAM_REQUIRE_MENTION: "0",
    },
  }),
  managedRuntimeTarget("channels-stop-start-openclaw", {
    targetId: "channels-stop-start",
    displayName: "Messaging: OpenClaw preserves channels across stop and start",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    prAdvisorSelectable: true,
    testFile: "test/e2e/live/channels-stop-start.test.ts",
    timeoutMinutes: 90,
    installMode: "credential-free",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    shard: "openclaw",
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_AGENT: "openclaw",
      NEMOCLAW_CHANNELS_STOP_START_AGENT: "openclaw",
      NEMOCLAW_SANDBOX_NAME: "e2e-oc-ch-cycle",
      OPENSHELL_GATEWAY: "nemoclaw",
      TELEGRAM_BOT_TOKEN: "test-fake-telegram-token-stop-start-openclaw",
      DISCORD_BOT_TOKEN: "test-fake-discord-token-stop-start-openclaw",
      SLACK_BOT_TOKEN: "xoxb-fake-slack-token-stop-start-openclaw",
      SLACK_APP_TOKEN: "xapp-fake-slack-token-stop-start-openclaw",
      WECHAT_BOT_TOKEN: "test-fake-wechat-token-stop-start-openclaw",
    },
  }),
  managedRuntimeTarget("channels-stop-start-hermes", {
    targetId: "channels-stop-start",
    displayName: "Messaging: Hermes preserves channels across stop and start",
    agentRuntime: "hermes",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    prAdvisorSelectable: true,
    testFile: "test/e2e/live/channels-stop-start.test.ts",
    timeoutMinutes: 90,
    installMode: "credential-free",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    runnerKey: "channels-stop-start-hermes",
    hostPreparation: "hermes-swap",
    runnerComparison: true,
    shard: "hermes",
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_AGENT: "hermes",
      NEMOCLAW_CHANNELS_STOP_START_AGENT: "hermes",
      NEMOCLAW_SANDBOX_NAME: "e2e-hm-ch-cycle",
      OPENSHELL_GATEWAY: "nemoclaw",
      TELEGRAM_BOT_TOKEN: "test-fake-telegram-token-stop-start-hermes",
      DISCORD_BOT_TOKEN: "test-fake-discord-token-stop-start-hermes",
      SLACK_BOT_TOKEN: "xoxb-fake-slack-token-stop-start-hermes",
      SLACK_APP_TOKEN: "xapp-fake-slack-token-stop-start-hermes",
      WECHAT_BOT_TOKEN: "test-fake-wechat-token-stop-start-hermes",
    },
  }),
  commonEgressTarget({
    displayName: "Networking: OpenClaw answers through balanced egress",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference and public weather endpoint",
    shard: "openclaw-balanced-weather",
    prAdvisorSelectable: true,
    selector: "^common-egress.+C1.+$",
    owningPaths: OPENCLAW_SEARCH_RUNTIME_OWNING_PATHS,
  }),
  commonEgressTarget({
    displayName: "Networking: OpenClaw open applies public-reference policy",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference; installed open egress policy",
    shard: "openclaw-open-reference",
    selector: "^common-egress.+C2.+$",
  }),
  commonEgressTarget({
    displayName: "Networking: Hermes open applies public-reference and Nous policies",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference; installed open egress policy",
    hermes: true,
    owningPaths: ["test/e2e/live/hermes-reference-proof.ts"],
    shard: "hermes-open-reference",
    selector: "^common-egress.+C3.+$",
  }),
  commonEgressTarget({
    displayName: "Networking: Personal public fetch without Brave Search or Tavily Search API keys",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference and public HTTPS connectivity",
    profile: "nvidia-inference",
    runnerComparison: false,
    owningPaths: [
      ...OPENCLAW_SEARCH_RUNTIME_OWNING_PATHS,
      "nemoclaw-blueprint/policies/presets/personal-open-internet.yaml",
      "nemoclaw-blueprint/policies/tiers.yaml",
      "src/lib/onboard/policy-selection.ts",
      "src/lib/onboard/policy-tier-suppression.ts",
      "src/lib/policy/index.ts",
    ],
    shard: "openclaw-personal-public-fetch",
    selector: "^common-egress.+C4.+$",
    environment: {
      BRAVE_API_KEY: "",
      NEMOCLAW_WEB_SEARCH_ENABLED: "0",
      NEMOCLAW_WEB_SEARCH_PROVIDER: "none",
      TAVILY_API_KEY: "",
    },
  }),
  dockerOnlyTarget("concurrent-gateway-ports", {
    displayName: "Gateway: isolates ports for concurrent sandboxes",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu Docker host; local gateway; no inference endpoint",
    profile: "standard",
    timeoutMinutes: 150,
    installMode: "authenticated",
    restoreCli: true,
    exposeCliBin: true,
    environment: nonInteractive,
  }),
  managedRuntimeTarget("cron-preflight-inference-local", {
    displayName: "Preflight: reaches managed inference without DNS failure",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu Docker host; local managed inference",
    profile: "nvidia-inference",
    timeoutMinutes: 45,
    installMode: "authenticated",
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: ["test/e2e/live/network-policy-transient-provider.ts"],
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_SANDBOX_NAME: "e2e-cron-preflight",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("dashboard-remote-bind", {
    displayName: "Dashboard: retains OpenClaw audit findings and Hermes API isolation",
    agentRuntime: "openclaw + hermes",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    timeoutMinutes: 115,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: [
      ...OPEN_SHELL_FORWARD_ADAPTER_OWNING_PATHS,
      "src/lib/agent/hermes-api-forward.ts",
      "src/lib/onboard/agent-dashboard-forward.ts",
      "src/lib/onboard/dashboard.ts",
      "src/lib/onboard/dashboard-runtime.ts",
      "test/e2e/live/dashboard-remote-bind-env.ts",
      "test/e2e/live/json-envelope.ts",
    ],
    environment: {
      ...hostedInference,
      NEMOCLAW_E2E_DASHBOARD_REMOTE_BIND: "1",
      NEMOCLAW_SANDBOX_NAME: "e2e-dashboard-bind",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("double-onboard", {
    displayName: "Onboarding: reuses the gateway and preserves sibling sandboxes",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu Docker host; local gateway fixtures",
    profile: "standard",
    timeoutMinutes: 90,
    installMode: "authenticated",
    restoreCli: true,
    exposeCliBin: true,
    environment: nonInteractive,
  }),
  ...(["double-onboard", "onboard-resume"] as const).map((scenario) =>
    dockerOnlyTarget(`${scenario}-hermes`, {
      targetId: scenario,
      shard: "hermes",
      displayName: `Onboarding: Hermes ${scenario === "double-onboard" ? "reuses" : "resumes"} its sandbox and forwards`,
      agentRuntime: "hermes",
      environmentOrInferenceEndpoint: "Ubuntu Docker host; local onboarding fixtures",
      profile: "standard",
      hostPreparation: "hermes-swap",
      testFile: `test/e2e/live/${scenario}.test.ts`,
      timeoutMinutes: scenario === "double-onboard" ? 90 : ONBOARD_RESUME_TARGET_TIMEOUT_MINUTES,
      installMode: "credential-free",
      restoreCli: true,
      exposeCliBin: true,
      owningPaths: [
        ...OPEN_SHELL_FORWARD_ADAPTER_OWNING_PATHS,
        "src/lib/onboard/dashboard.ts",
        "src/lib/onboard/dashboard-forward-control.ts",
        "src/lib/onboard/dashboard-runtime.ts",
        "src/lib/agent/hermes-api-forward.ts",
        "src/lib/onboard/agent-dashboard-forward.ts",
        "src/lib/onboard/sandbox-reuse.ts",
      ],
      environment: {
        ...nonInteractive,
        NEMOCLAW_AGENT: "hermes",
        NEMOCLAW_HERMES_API_PORT: "8643",
        NEMOCLAW_SANDBOX_NAME: "e2e-hermes-resume",
      },
    }),
  ),
  ...(
    [
      ["hermes", "Hermes", "e2e-defer-hermes"],
      ["langchain-deepagents-code", "Deep Agents Code", "e2e-defer-dcode"],
    ] as const
  ).map(([agent, displayName, sandboxName]) =>
    managedRuntimeTarget(`deferred-onboarding-${agent}`, {
      targetId: "deferred-onboarding",
      displayName: `Installation: ${displayName} onboards after credentials arrive`,
      agentRuntime: agent,
      environmentOrInferenceEndpoint:
        agent === "langchain-deepagents-code"
          ? "Ubuntu; deferred OpenRouter hosted inference onboarding"
          : "Ubuntu; deferred NVIDIA hosted inference onboarding",
      profile: agent === "langchain-deepagents-code" ? "nvidia-inference" : "nvidia-api",
      prAdvisorSelectable: true,
      testFile: "test/e2e/live/deferred-onboarding.test.ts",
      timeoutMinutes: 60,
      installMode: "credential-free",
      installNonInteractive: true,
      restoreCli: true,
      exposeCliBin: true,
      shard: agent,
      owningPaths: [
        "install.sh",
        "scripts/install.sh",
        "src/lib/actions/installer/",
        "src/commands/internal/installer/plan.ts",
        "src/lib/inference/provider-key/contract.ts",
        `agents/${agent}/manifest.yaml`,
      ],
      environment: {
        ...nonInteractive,
        NEMOCLAW_AGENT: agent,
        NEMOCLAW_MODEL: "nvidia/nemotron-3.5-super-vl-120b-a12b",
        NEMOCLAW_SANDBOX_NAME: sandboxName,
      },
    }),
  ),
  managedRuntimeTarget("gpu-double-onboard", {
    displayName: "Onboarding: preserves Ollama authentication after GPU re-onboarding",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "NVIDIA GPU runner; local Ollama",
    profile: "standard",
    runner: "linux-amd64-gpu-rtxpro6000-latest-1",
    podmanHostPackages: NATIVE_PODMAN_HOST_PACKAGES,
    timeoutMinutes: 100,
    installMode: "authenticated",
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: [
      "test/e2e/fixtures/native-local-chat.ts",
      "test/e2e/live/gpu-e2e-helpers.ts",
      "test/e2e/live/gpu-e2e-ollama.ts",
    ],
    environment: {
      ...nonInteractive,
      NEMOCLAW_MODEL: "qwen3.5:9b",
      NEMOCLAW_SANDBOX_NAME: "e2e-gpu-double",
      NEMOCLAW_PROVIDER: "ollama",
      NEMOCLAW_OLLAMA_PROXY_PORT: "11435",
    },
  }),
  GPU_E2E_TARGET,
  {
    ...GPU_E2E_TARGET,
    id: "gpu-vllm-export",
    displayName: "Inference: validates managed vLLM export and final-consumer retirement",
    environmentOrInferenceEndpoint: "NVIDIA GPU runner; managed vLLM",
    explicitOnly: true,
    releaseRequired: false,
    shard: "vllm",
    selector: "^config-export-inference-local.+Managed.vLLM.",
  },
  managedRuntimeTarget("full-e2e", {
    displayName: "OpenClaw: installs, onboards, and completes an agent turn",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    timeoutMinutes: FULL_E2E_STANDARD_PROFILE_JOB_TIMEOUT_MINUTES,
    installMode: "authenticated",
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: [
      "scripts/patch-openclaw-device-self-approval.mts",
      "scripts/lib/patch-openclaw-container-restart.mts",
      "test/e2e/live/launch-agent-turn.ts",
      "test/e2e/live/pr-base-comparison.ts",
      "src/lib/tunnel/gateway-stop-script.ts",
      "tools/e2e/full-e2e-timeout-contract.mts",
    ],
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_SANDBOX_NAME: "e2e-full",
    },
  }),
  managedRuntimeTarget("hermes-discord", {
    displayName: "Messaging: Hermes isolates Discord credentials and verifies transport",
    agentRuntime: "hermes",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference and Discord",
    profile: "nvidia-inference",
    prAdvisorSelectable: true,
    timeoutMinutes: 90,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    runnerKey: "hermes-discord",
    hostPreparation: "hermes-swap",
    runnerComparison: true,
    owningPaths: [
      "test/e2e/live/config-export/config-export-hermes.ts",
      "test/e2e/live/config-export/config-export-validation.ts",
    ],
    environment: {
      ...hostedInference,
      NEMOCLAW_AGENT: "hermes",
      NEMOCLAW_POLICY_TIER: "open",
      NEMOCLAW_SANDBOX_NAME: "e2e-hermes-discord",
      OPENSHELL_GATEWAY: "nemoclaw",
      DISCORD_BOT_TOKEN: "test-fake-discord-token-hermes-e2e",
      DISCORD_SERVER_IDS: "1491590992753590594",
      DISCORD_ALLOWED_IDS: "1005536447329222676",
      DISCORD_REQUIRE_MENTION: "0",
    },
  }),
  managedRuntimeTarget("hermes-inference-switch", {
    displayName: "Inference: Hermes switches to NVIDIA and preserves Discord across rebuild",
    agentRuntime: "hermes",
    environmentOrInferenceEndpoint: "Ubuntu; native NVIDIA Endpoints provider",
    profile: "nvidia-api",
    // The switch test's 75 minutes, ten for each config export test, and ten for job cleanup.
    timeoutMinutes: 105,
    installMode: "authenticated",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    runnerKey: "hermes-inference-switch",
    hostPreparation: "hermes-swap",
    runnerComparison: true,
    shard: "native-nvidia",
    owningPaths: [
      "src/lib/actions/inference-set.ts",
      "src/lib/inference/native-nvidia/index.ts",
      "managed-inference/provider-profiles/nemoclaw-nvidia-inference-v1.yaml",
      "test/e2e/live/public-nvidia-switch-provider.ts",
      "test/e2e/live/config-export/config-export-inference-hosted.ts",
      "test/e2e/live/config-export/config-export-validation.ts",
      "src/lib/actions/config/",
      "src/lib/adapters/config/",
      "src/lib/domain/config/",
    ],
    environment: {
      ...nonInteractive,
      NEMOCLAW_AGENT: "hermes",
      NEMOCLAW_SANDBOX_NAME: "e2e-hm-inf-switch",
      NEMOCLAW_SWITCH_PROVIDER: "nvidia-prod",
      NEMOCLAW_SWITCH_MODEL: "nvidia/nemotron-3.5-super-vl-120b-a12b",
      NEMOCLAW_SWITCH_INFERENCE_API: "openai-completions",
      // Reserve the added damaged-state rebuild and keep ten minutes for job cleanup.
      NEMOCLAW_TEST_TIMEOUT: String(75 * 60_000),
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("hermes-compatible-anthropic-inference-switch", {
    targetId: "hermes-inference-switch",
    displayName: "Inference: Hermes switches to an Anthropic-compatible endpoint",
    agentRuntime: "hermes",
    environmentOrInferenceEndpoint: "Ubuntu; Anthropic-compatible inference fixture",
    profile: "standard",
    testFile: "test/e2e/live/hermes-inference-switch.test.ts",
    timeoutMinutes: 55,
    installMode: "authenticated",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    runnerKey: "hermes-inference-switch",
    hostPreparation: "hermes-swap",
    runnerComparison: true,
    shard: "anthropic",
    environment: {
      ...nonInteractive,
      NEMOCLAW_AGENT: "hermes",
      NEMOCLAW_SANDBOX_NAME: "e2e-hm-anthropic",
      NEMOCLAW_SWITCH_PROVIDER: "compatible-anthropic-endpoint",
      NEMOCLAW_SWITCH_MODEL: "mock-anthropic-model",
      NEMOCLAW_SWITCH_INFERENCE_API: "anthropic-messages",
      NEMOCLAW_SWITCH_MOCK_ANTHROPIC: "1",
      NEMOCLAW_SWITCH_NATIVE_CUSTOM: "1",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),

  managedRuntimeTarget("hermes-slack", {
    displayName: "Messaging: isolates Hermes Slack credentials and reaches Slack APIs",
    agentRuntime: "hermes",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference and Slack",
    profile: "nvidia-inference",
    runner: "linux-amd64-cpu4",
    podmanHostPackages: NATIVE_PODMAN_HOST_PACKAGES,
    testFile: "test/e2e/live/hermes-slack-e2e.test.ts",
    timeoutMinutes: 75,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: ["test/e2e/live/hermes-slack-e2e-helpers.ts"],
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_AGENT: "hermes",
      NEMOCLAW_POLICY_TIER: "open",
      NEMOCLAW_RECREATE_SANDBOX: "1",
      NEMOCLAW_SANDBOX_NAME: "e2e-hermes-slack",
      OPENSHELL_GATEWAY: "nemoclaw",
      SLACK_APP_TOKEN: "xapp-test-hermes-slack-app-token",
      SLACK_BOT_TOKEN: "xoxb-test-hermes-slack-token",
    },
  }),
  managedRuntimeTarget("issue-4462-scope-upgrade-approval", {
    displayName: "Authorization: approves a write-scope upgrade without operator.admin",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    timeoutMinutes: 90,
    installMode: "authenticated",
    restoreCli: true,
    exposeCliBin: true,
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_SANDBOX_NAME: "e2e-issue-4462",
    },
  }),
  dockerOnlyTarget("hosted-inference-openrouter", {
    displayName: "Inference: completes native OpenRouter agent requests",
    agentRuntime: "openclaw + hermes + langchain-deepagents-code",
    prAdvisorSelectable: true,
    owningPaths: [
      "test/e2e/live/inference-routing-credential-scan.ts",
      "managed-inference/provider-profiles/nemoclaw-openrouter-inference-v1.yaml",
      "agents/langchain-deepagents-code/managed-dcode-runtime.py",
      "agents/langchain-deepagents-code/generate-config.ts",
      "src/lib/inference/managed-dcode/",
    ],
    environmentOrInferenceEndpoint: "Ubuntu; OpenRouter hosted inference",
    profile: "hosted-inference",
    releaseRequired: false,
    testFile: "test/e2e/live/inference-routing-provider-smoke.test.ts",
    selector: OPENROUTER_SMOKE.id,
    timeoutMinutes: 140,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    environment: { NEMOCLAW_INFERENCE_ROUTING_PROVIDER_SMOKE: "openrouter" },
  }),
  managedRuntimeTarget("inference-routing", {
    displayName: "Inference: rejects unsafe routes and proves runtime identities",
    agentRuntime: "openclaw + langchain-deepagents-code",
    environmentOrInferenceEndpoint: "Ubuntu; local compatible and HTTPS inference fixtures",
    profile: "standard",
    timeoutMinutes: INFERENCE_ROUTING_TARGET_TIMEOUT_MINUTES,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: false,
    cloudflared: true,
    owningPaths: [
      "test/e2e/support/bearerless-vllm-readiness.ts",
      "tools/e2e/onboard-timeout-contract.mts",
      "src/lib/inference/local.ts",
      "src/lib/inference/serving/vllm-host-local-lifecycle.ts",
      "src/lib/inference/serving/vllm-host-local-network.ts",
      "src/lib/inference/vllm-docker-env.ts",
    ],
  }),
  managedRuntimeTarget("inference-routing-openclaw-native", {
    testFile: "test/e2e/live/openclaw-inference-switch.test.ts",
    selector: "^TC-INF-1",
    displayName: "Inference: OpenClaw native local requests and isolation",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint:
      "Ubuntu; authenticated llama.cpp and credentialless vLLM fixtures; skips WSL-only TC-INF-19",
    profile: "standard",
    timeoutMinutes: OPENCLAW_NATIVE_LOCAL_TARGET_TIMEOUT_MINUTES,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: false,
    owningPaths: [
      "src/lib/actions/inference-set/native-local.ts",
      "src/lib/actions/inference-set/local-runtime.ts",
      "src/lib/inference/native-local/",
      "src/lib/onboard/openclaw/initial-inference-route.ts",
      "src/lib/onboard/setup-inference.ts",
      "src/lib/actions/sandbox/rebuild-preflight-guards.ts",
      "src/lib/actions/sandbox/inference-invocation-probe.ts",
      "src/lib/actions/sandbox/inference-route-health.ts",
      "test/e2e/fixtures/inference-routing-openclaw-native.ts",
      "test/e2e/fixtures/native-local-ipv6-evidence.ts",
      "test/e2e/live/gpu-e2e-helpers.ts",
      "test/e2e/live/gpu-e2e-ollama.ts",
      "tools/e2e/onboard-timeout-contract.mts",
    ],
  }),
  dockerOnlyTarget("llama-cpp-generic-gpu", {
    displayName: "Inference: completes an agent turn with llama.cpp on a generic NVIDIA GPU",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "NVIDIA GPU runner; local llama.cpp",
    profile: "standard",
    owningPaths: [
      "scripts/patch-openclaw-device-self-approval.mts",
      "test/e2e/live/gpu-e2e-helpers.ts",
      "test/e2e/live/gpu-e2e-ollama.ts",
    ],
    runner: "linux-amd64-gpu-rtxpro6000-latest-1",
    timeoutMinutes: 120,
    installMode: "authenticated",
    restoreCli: true,
    exposeCliBin: true,
    environment: {
      ...nonInteractive,
      NEMOCLAW_PROVIDER: "install-llama-cpp",
      NEMOCLAW_LLAMACPP_RECIPE: "llama-cpp.nemotron-3-nano-30b-a3b.spark-single.v1",
      NEMOCLAW_SANDBOX_NAME: "e2e-llamacpp-gpu",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("messaging-compatible-endpoint", {
    displayName: "Messaging: routes Telegram through a compatible endpoint",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; compatible inference and Telegram fixtures",
    profile: "standard",
    owningPaths: ["scripts/patch-openclaw-device-self-approval.mts"],
    timeoutMinutes: 45,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    environment: {
      NEMOCLAW_SANDBOX_NAME: "e2e-msg-compat",
      OPENSHELL_GATEWAY: "nemoclaw",
      NEMOCLAW_COMPAT_MOCK_API_KEY: "fake-compatible-key-e2e",
      TELEGRAM_ALLOWED_IDS: "123456789",
      TELEGRAM_BOT_TOKEN: "test-fake-telegram-token-e2e",
    },
  }),
  managedRuntimeTarget("network-policy", {
    displayName: "Network policy: enforces restricted allow and deny rules",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference and a host-gateway probe",
    profile: "nvidia-inference",
    timeoutMinutes: 90,
    installMode: "credential-free",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    selector: "^network-policy:",
    shard: "live-probes",
    owningPaths: [
      "test/e2e/live/config-export/config-export-sandbox-policy.ts",
      "test/e2e/live/network-policy-transient-provider.ts",
      "test/e2e/live/restricted-onboard-helpers.ts",
      "src/commands/config/",
      "src/lib/actions/config/",
      "src/lib/adapters/config/",
      "src/lib/adapters/fs/config-export-file.ts",
      "src/lib/config/",
      "src/lib/domain/config/",
      "src/lib/adapters/openshell/providers.ts",
      "src/lib/adapters/openshell/sandboxes.ts",
      "src/lib/adapters/openshell/sandbox-config.ts",
      "src/lib/adapters/openshell/sdk-read.ts",
      "src/lib/adapters/openshell/sdk-read-schema.ts",
      "src/lib/adapters/openshell/sdk.ts",
    ],
    environment: {
      ...hostedInference,
      NEMOCLAW_SANDBOX_NAME: "e2e-net-policy",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  dockerOnlyTarget("ollama-auth-proxy", {
    displayName: "Inference: Ollama proxy enforces and preserves authentication",
    agentRuntime: "none",
    environmentOrInferenceEndpoint: "Ubuntu Docker host; local Ollama proxy",
    profile: "standard",
    timeoutMinutes: 45,
    installMode: "none",
    restoreCli: false,
    exposeCliBin: false,
    owningPaths: ["test/e2e/fixtures/owned-tcp-listener.ts"],
    environment: {
      NEMOCLAW_E2E_OLLAMA_PORT: "11436",
      NEMOCLAW_E2E_OLLAMA_PROXY_PORT: "11435",
    },
  }),
  managedRuntimeTarget("onboard-repair", {
    displayName: "Onboarding: repairs a missing sandbox and rejects conflicting resume input",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu Docker host; local onboarding fixtures",
    profile: "standard",
    timeoutMinutes: ONBOARD_REPAIR_TARGET_TIMEOUT_MINUTES,
    installMode: "authenticated",
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: ["tools/e2e/onboard-timeout-contract.mts"],
    environment: { ...nonInteractive, NEMOCLAW_SANDBOX_NAME: "e2e-repair" },
  }),
  managedRuntimeTarget("onboard-policy-preset-sequencing", {
    displayName: "Onboarding: preserves policy preset step order",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; public HTTPS compatible inference fixture",
    profile: "standard",
    timeoutMinutes: 60,
    installMode: "authenticated",
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: [
      "test/e2e/live/onboard-interactive-pty.ts",
      "test/e2e/live/cloudflared-prerequisite.ts",
      "test/e2e/live/mcp-bridge-servers.ts",
    ],
    environment: { NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1" },
  }),
  managedRuntimeTarget("onboard-resume", {
    displayName: "Onboarding: resumes interrupted setup from recorded progress",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu Docker host; local onboarding fixtures",
    profile: "standard",
    timeoutMinutes: ONBOARD_RESUME_TARGET_TIMEOUT_MINUTES,
    installMode: "credential-free",
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: [
      "test/helpers/openshell-gateway-start-output.ts",
      "tools/e2e/onboard-timeout-contract.mts",
    ],
    environment: { ...nonInteractive, NEMOCLAW_SANDBOX_NAME: "e2e-resume" },
  }),
  managedRuntimeTarget("openclaw-discord-pairing", {
    displayName: "Messaging: shares OpenClaw Discord pairing approval",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference and Discord",
    profile: "nvidia-inference",
    timeoutMinutes: 60,
    installMode: "credential-free",
    restoreCli: true,
    exposeCliBin: true,
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_SANDBOX_NAME: "e2e-oc-disc-pair",
      OPENSHELL_GATEWAY: "nemoclaw",
      DISCORD_BOT_TOKEN: "test-fake-discord-pairing-e2e",
    },
  }),
  managedRuntimeTarget("openclaw-skill-cli", {
    displayName: "Skills: OpenClaw owns the public stateless lifecycle",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    prAdvisorSelectable: true,
    timeoutMinutes: 70,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: [
      ...SKILL_LIFECYCLE_OWNING_PATHS,
      "agents/openclaw/manifest.yaml",
      "schemas/nemoclaw-config-v1.schema.json",
      "scripts/patch-openclaw-device-self-approval.mts",
      "src/commands/config/export.ts",
      "src/lib/actions/config/",
      "src/lib/adapters/config/",
      "src/lib/adapters/fs/config-export-file.ts",
      "src/lib/config/",
      "src/lib/domain/config/",
      "test/e2e/fixtures/openclaw-tooling-config-export-live.ts",
      "test/e2e/live/config-export/config-export-validation.ts",
    ],
    environment: {
      ...hostedInference,
      NEMOCLAW_SANDBOX_NAME: "e2e-oc-skill-cli",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("openclaw-inference-switch", {
    selector: "^openclaw-inference-switch:",
    displayName: "Inference: OpenClaw switches to native NVIDIA and remains responsive",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; native NVIDIA Endpoints provider",
    profile: "nvidia-api",
    timeoutMinutes: 90,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: [
      "src/lib/inference/native-provider/network-policy.ts",
      "src/lib/inference/native-nvidia/index.ts",
      "managed-inference/provider-profiles/nemoclaw-nvidia-inference-v1.yaml",
      "src/lib/actions/inference-set.ts",
      "src/lib/onboard.ts",
      "src/lib/onboard/machine/core-flow-phases.ts",
      "src/lib/onboard/machine/final-flow-phases.ts",
      "src/lib/onboard/machine/finalization-deps.ts",
      "src/lib/onboard/machine/flow-context.ts",
      "src/lib/onboard/machine/handlers/agent-setup.ts",
      "src/lib/onboard/machine/handlers/sandbox.ts",
      "src/lib/onboard/openclaw-setup.ts",
      "src/lib/onboard/openclaw/initial-inference-route.ts",
      "src/lib/onboard/sandbox-prebuild.ts",
      "src/lib/onboard/sandbox-recreate-transaction.ts",
      "test/e2e/live/openclaw-inference-switch-helpers.ts",
      "test/e2e/live/gpu-e2e-helpers.ts",
      "test/e2e/live/gpu-e2e-ollama.ts",
      "test/e2e/live/public-nvidia-switch-provider.ts",
      "scripts/patch-openclaw-device-self-approval.mts",
      "test/e2e/live/openclaw-admin-scope.ts",
      "test/e2e/fixtures/admin-approval-connect.ts",
      "test/e2e/fixtures/admin-approval-connect.sh",
      "test/e2e/fixtures/issue-4462-admin-approval-evidence.ts",
    ],
    environment: {
      ...nonInteractive,
      NEMOCLAW_AGENT: "openclaw",
      NEMOCLAW_E2E_SHARD: "native-nvidia",
      NEMOCLAW_SANDBOX_NAME: "e2e-oc-inf-switch",
      NEMOCLAW_SWITCH_PROVIDER: "nvidia-prod",
      NEMOCLAW_SWITCH_MODEL: "nvidia/nemotron-3.5-super-vl-120b-a12b",
      NEMOCLAW_SWITCH_INFERENCE_API: "openai-completions",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("openclaw-compatible-anthropic-inference-switch", {
    selector: "^openclaw-inference-switch:",
    targetId: "openclaw-inference-switch",
    displayName: "Inference: OpenClaw switches to an Anthropic-compatible endpoint",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; Anthropic-compatible inference fixture",
    profile: "standard",
    testFile: "test/e2e/live/openclaw-inference-switch.test.ts",
    timeoutMinutes: 90,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    shard: "anthropic",
    owningPaths: [
      "src/lib/actions/inference-set.ts",
      "src/lib/actions/inference-set/native.ts",
      "src/lib/inference/native-provider/",
      "src/lib/onboard/setup-inference.ts",
      "test/e2e/live/openclaw-inference-switch-helpers.ts",
      "test/e2e/live/gpu-e2e-helpers.ts",
      "test/e2e/live/gpu-e2e-ollama.ts",
      "test/e2e/live/openclaw-anthropic-provider.ts",
      "test/e2e/live/cloudflared-prerequisite.ts",
      "test/e2e/live/mcp-bridge-servers.ts",
    ],
    environment: {
      ...nonInteractive,
      NEMOCLAW_AGENT: "openclaw",
      NEMOCLAW_E2E_SHARD: "anthropic",
      NEMOCLAW_SANDBOX_NAME: "e2e-oc-anthropic",
      NEMOCLAW_SWITCH_PROVIDER: "compatible-anthropic-endpoint",
      NEMOCLAW_SWITCH_MODEL: "mock-anthropic-model",
      NEMOCLAW_SWITCH_INFERENCE_API: "anthropic-messages",
      NEMOCLAW_SWITCH_MOCK_ANTHROPIC: "1",
      NEMOCLAW_SWITCH_NATIVE_CUSTOM: "1",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("openclaw-registered-provider-inference-switch", {
    selector: "^openclaw-inference-switch:",
    targetId: "openclaw-inference-switch",
    displayName: "Inference: OpenClaw uses an existing provider and rejects its replacement",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; fixture-owned registered inference provider",
    profile: "standard",
    testFile: "test/e2e/live/openclaw-inference-switch.test.ts",
    timeoutMinutes: 90,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    shard: "registered-provider",
    owningPaths: [
      "src/lib/actions/inference-set.ts",
      "src/lib/actions/inference-set/native.ts",
      "src/lib/inference/native-provider/registered.ts",
      "src/lib/inference/native-provider/recorded-selection.ts",
      "src/lib/onboard/setup-inference.ts",
      "test/e2e/fixtures/registered-inference.ts",
      "test/e2e/fixtures/gateway-providers.ts",
      "test/e2e/fixtures/fake-openai-compatible.ts",
      "test/e2e/lib/fake-openai-compatible-api.mts",
      "test/e2e/live/openclaw-inference-switch-helpers.ts",
      "test/e2e/live/cloudflared-prerequisite.ts",
      "test/e2e/live/mcp-bridge-servers.ts",
    ],
    environment: {
      ...nonInteractive,
      NEMOCLAW_AGENT: "openclaw",
      NEMOCLAW_E2E_SHARD: "registered-provider",
      NEMOCLAW_SANDBOX_NAME: "e2e-oc-registered",
      NEMOCLAW_SWITCH_PROVIDER: "e2e-operator-inference",
      NEMOCLAW_SWITCH_MODEL: "openclaw-switch-baseline-model",
      NEMOCLAW_SWITCH_INFERENCE_API: "openai-completions",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("openclaw-slack-pairing", {
    displayName: "Messaging: shares OpenClaw Slack pairing approval",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference and Slack",
    profile: "nvidia-inference",
    timeoutMinutes: 60,
    installMode: "credential-free",
    restoreCli: true,
    exposeCliBin: true,
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_SANDBOX_NAME: "e2e-oc-slack-pair",
      OPENSHELL_GATEWAY: "nemoclaw",
      SLACK_BOT_TOKEN: "xoxb-fake-slack-pairing-e2e",
      SLACK_APP_TOKEN: "xapp-fake-slack-pairing-e2e",
    },
  }),
  dockerOnlyTarget("pi-agent-qualification-amd64", {
    targetId: "pi-agent-qualification",
    displayName: "Pi: qualifies managed runtime on Linux AMD64",
    agentRuntime: "pi",
    environmentOrInferenceEndpoint: "Linux AMD64 Docker; NVIDIA hosted and native-local inference",
    profile: "nvidia-api",
    testFile: "test/e2e/live/pi-agent-qualification.test.ts",
    timeoutMinutes: PI_QUALIFICATION_TARGET_TIMEOUT_MINUTES,
    installMode: "authenticated",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    prAdvisorSelectable: true,
    runner: "ubuntu-24.04",
    shard: "linux-amd64",
    owningPaths: [
      ...PI_IMAGE_SOURCE_OWNING_PATHS,
      "tools/e2e/onboard-timeout-contract.mts",
      "ci/pi-agent-qualification-v1-linux-amd64.json",
      "src/lib/agent/candidate-authority.ts",
      "src/lib/agent/candidate.ts",
      "src/lib/onboard/managed-workload/",
      "src/lib/onboard/workload/",
      "test/e2e/live/pi-agent-qualification-events.ts",
    ],
    environment: {
      ...nonInteractive,
      NEMOCLAW_CANDIDATE_AGENTS: "1",
      NEMOCLAW_CANDIDATE_QUALIFICATION_RECEIPT: "ci/pi-agent-qualification-v1-linux-amd64.json",
      NEMOCLAW_E2E_INFERENCE_MODE: "public-nvidia",
      NEMOCLAW_MODEL: "nvidia/nemotron-3.5-super-vl-120b-a12b",
      NEMOCLAW_PI_QUALIFICATION_PLATFORM: "linux/amd64",
      NEMOCLAW_SANDBOX_NAME: "e2e-pi-qual-amd64",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  ...GATEWAY_UPGRADE_TARGETS,
  dockerOnlyTarget("rebuild-openclaw", {
    displayName: "Rebuild: restores OpenClaw state and native readiness",
    owningPaths: [
      "test/e2e/live/openclaw-stopped-recovery.ts",
      "test/e2e/live/openclaw-restoration.ts",
      "tools/e2e/rebuild-openclaw-timeout-contract.mts",
    ],
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    timeoutMinutes: REBUILD_OPENCLAW_TARGET_TIMEOUT_MINUTES,
    prAdvisorSelectable: true,
    installMode: "credential-free",
    restoreCli: true,
    exposeCliBin: true,
    environment: hostedInference,
  }),
  dockerOnlyTarget("rebuild-hermes", {
    displayName: "Rebuild: restores Hermes state and native readiness",
    agentRuntime: "hermes",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    prAdvisorSelectable: true,
    owningPaths: HERMES_ACP_E2E_OWNING_PATHS,
    timeoutMinutes: 45,
    installMode: "credential-free",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_AGENT: "hermes",
      NEMOCLAW_PROVIDER: "custom",
      NEMOCLAW_ENDPOINT_URL: "https://openrouter.ai/api/v1",
      NEMOCLAW_MODEL: "nvidia/nemotron-3-ultra-550b-a55b",
      NEMOCLAW_COMPAT_MODEL: "nvidia/nemotron-3-ultra-550b-a55b",
      NEMOCLAW_PREFERRED_API: "openai-completions",
      NEMOCLAW_SANDBOX_NAME: "e2e-rebuild-hermes",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("sandbox-survival", {
    displayName: "Lifecycle: OpenShell stop and start preserves native agent state",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; OpenShell sandbox lifecycle",
    profile: "nvidia-inference",
    prAdvisorSelectable: true,
    owningPaths: [
      "src/lib/actions/sandbox/connect.ts",
      "src/lib/actions/sandbox/process-recovery.ts",
      "src/lib/actions/sandbox/start.ts",
      "src/lib/actions/sandbox/gateway-state.ts",
      "src/lib/onboard/runtime-provider/docker.ts",
      "tools/e2e/sandbox-survival-timeout-contract.mts",
    ],
    timeoutMinutes: SANDBOX_SURVIVAL_TARGET_TIMEOUT_MINUTES,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: false,
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_SANDBOX_NAME: "e2e-survival",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("snapshot-commands", {
    displayName: "Snapshot compatibility: exposes complete-state replacements",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu Docker host; no inference endpoint",
    profile: "standard",
    timeoutMinutes: 40,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: false,
    owningPaths: ["src/lib/cli/public-display-defaults.ts"],
    environment: {
      ...nonInteractive,
      NEMOCLAW_SANDBOX_NAME: "e2e-snapshot",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("sandbox-operations", {
    displayName: "Sandbox: preserves lifecycle and final gateway cleanup",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    owningPaths: [
      "src/lib/actions/sandbox/destroy-gateway-cleanup.ts",
      "src/lib/actions/sandbox/destroy.ts",
      "src/lib/domain/sandbox/destroy.ts",
      "src/lib/onboard/runtime-provider/contract.ts",
      "src/lib/onboard/runtime-provider/docker.ts",
      "src/lib/onboard/runtime-provider/mxc.ts",
      "src/lib/onboard/runtime-provider/podman.ts",
      "src/lib/onboard/runtime-provider/registry.ts",
      "test/e2e/fixtures/clients/gateway.ts",
    ],
    timeoutMinutes: 120,
    installMode: "credential-free",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    environment: {
      ...hostedInference,
      ...nonInteractive,
      // Open policy permits the inference and log probes.
      // TC-SBX-11 verifies sandbox-to-sandbox network isolation.
      NEMOCLAW_POLICY_TIER: "open",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("security-posture-openclaw", {
    targetId: "security-posture",
    displayName: "Security: OpenClaw retains the required sandbox posture",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    prAdvisorSelectable: true,
    testFile: "test/e2e/live/full-e2e.test.ts",
    timeoutMinutes: FULL_E2E_STANDARD_PROFILE_JOB_TIMEOUT_MINUTES,
    installMode: "credential-free",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    shard: "openclaw",
    artifactLayout: "flat-shard",
    owningPaths: ["tools/e2e/full-e2e-timeout-contract.mts"],
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_AGENT: "openclaw",
      NEMOCLAW_E2E_EXPECT_OPENSHELL_SPLIT_PROCESS: "1",
      NEMOCLAW_E2E_EXPECT_NON_ROOT_HOST: "1",
      NEMOCLAW_E2E_SECURITY_POSTURE: "1",
      NEMOCLAW_ONBOARD_VALIDATION_TIMEOUT_SECONDS: "60",
      NEMOCLAW_RECREATE_SANDBOX: "1",
      NEMOCLAW_SANDBOX_NAME: "e2e-oc-security",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("security-posture-hermes", {
    targetId: "security-posture",
    displayName: "Security: Hermes retains the required sandbox posture",
    agentRuntime: "hermes",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    prAdvisorSelectable: true,
    testFile: "test/e2e/live/hermes-e2e.test.ts",
    timeoutMinutes: 75,
    installMode: "credential-free",
    installNonInteractive: true,
    restoreCli: true,
    exposeCliBin: true,
    runnerKey: "security-posture-hermes",
    hostPreparation: "hermes-swap",
    runnerComparison: true,
    shard: "hermes",
    artifactLayout: "flat-shard",
    owningPaths: [
      "test/e2e/live/config-export/config-export-validation.ts",
      ...SKILL_LIFECYCLE_OWNING_PATHS,
      "agents/hermes/manifest.yaml",
      "schemas/nemoclaw-config-v1.schema.json",
      "src/commands/config/export.ts",
      "src/lib/actions/config/",
      "src/lib/adapters/config/",
      "src/lib/adapters/fs/config-export-file.ts",
      "src/lib/config/",
      "src/lib/domain/config/",
      "test/e2e/fixtures/hermes-tooling-config-export-live.ts",
      "test/e2e/live/config-export/config-export-hermes.ts",
      "test/e2e/live/hermes-skill-lifecycle.ts",
    ],
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_AGENT: "hermes",
      NEMOCLAW_E2E_INFERENCE_MODE: "internal-nvidia",
      NEMOCLAW_E2E_EXPECT_OPENSHELL_SPLIT_PROCESS: "1",
      NEMOCLAW_E2E_EXPECT_NON_ROOT_HOST: "1",
      NEMOCLAW_E2E_SECURITY_POSTURE: "1",
      NEMOCLAW_ONBOARD_VALIDATION_TIMEOUT_SECONDS: "60",
      NEMOCLAW_RECREATE_SANDBOX: "1",
      NEMOCLAW_SANDBOX_NAME: "e2e-hm-security",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("sessions-agents-cli", {
    displayName: "CLI: routes sessions and agents to OpenClaw",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    timeoutMinutes: 70,
    installMode: "credential-free",
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: ["test/e2e/live/json-envelope.ts"],
    environment: {
      ...hostedInference,
      NEMOCLAW_SANDBOX_NAME: "e2e-sessions-cli",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),

  runtimeAgnosticTarget("spark-install", {
    displayName: "Install: leaves NemoClaw and OpenShell usable after standard installation",
    agentRuntime: "unresolved",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    unresolvedReason: "The test asserts CLI usability but does not assert an agent runtime",
    profile: "nvidia-inference",
    timeoutMinutes: 45,
    installMode: "none",
    restoreCli: false,
    exposeCliBin: true,
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_FRESH: "1",
      NEMOCLAW_SANDBOX_NAME: "e2e-spark-install",
      NEMOCLAW_PROVIDER: "cloud",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("skill-agent", {
    displayName: "Skills: OpenClaw reads an injected sandbox skill",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    prAdvisorSelectable: true,
    timeoutMinutes: 30,
    installMode: "authenticated",
    restoreCli: true,
    exposeCliBin: true,
    owningPaths: [
      "test/e2e/support/skill-agent-classifiers.ts",
      "test/e2e/e2e-cloud-experimental/features/skill/add-sandbox-skill.sh",
      "test/e2e/e2e-cloud-experimental/features/skill/verify-sandbox-skill-via-agent.sh",
    ],
    environment: hostedInference,
  }),
  managedRuntimeTarget("state-backup-restore", {
    displayName: "Backup: rebuild restores the complete native home",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference",
    profile: "nvidia-inference",
    timeoutMinutes: 60,
    installMode: "credential-free",
    restoreCli: true,
    exposeCliBin: true,
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_SANDBOX_NAME: "e2e-state-backup",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("telegram-injection", {
    displayName: "Messaging: treats Telegram shell metacharacters as data",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference and Telegram fixture",
    profile: "nvidia-inference",
    timeoutMinutes: 45,
    installMode: "credential-free",
    restoreCli: true,
    exposeCliBin: true,
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_SANDBOX_NAME: "e2e-tg-injection",
      OPENSHELL_GATEWAY: "nemoclaw",
    },
  }),
  managedRuntimeTarget("token-rotation", {
    displayName: "Messaging: rotates one provider token without rebuilding siblings",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; no inference endpoint",
    profile: "github-read",
    timeoutMinutes: 45,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    environment: {
      TELEGRAM_BOT_TOKEN_A: "test-fake-token-A-rotation-e2e",
      TELEGRAM_BOT_TOKEN_B: "test-fake-token-B-rotation-e2e",
      DISCORD_BOT_TOKEN_A: "dc-a-rotation-e2e",
      DISCORD_BOT_TOKEN_B: "dc-b-rotation-e2e",
      SLACK_BOT_TOKEN_A: "xoxb-fake-A-rotation-e2e",
      SLACK_BOT_TOKEN_B: "xoxb-fake-B-rotation-e2e",
      SLACK_APP_TOKEN_A: "xapp-fake-A-rotation-e2e",
      SLACK_APP_TOKEN_B: "xapp-fake-B-rotation-e2e",
    },
  }),
  managedRuntimeTarget("tunnel-lifecycle", {
    displayName: "Tunnel: starts, probes, and stops a public dashboard tunnel",
    agentRuntime: "openclaw",
    environmentOrInferenceEndpoint: "Ubuntu; NVIDIA hosted inference and Cloudflare tunnel",
    profile: "nvidia-inference",
    prAdvisorSelectable: true,
    timeoutMinutes: 75,
    installMode: "none",
    restoreCli: true,
    exposeCliBin: true,
    cloudflared: true,
    owningPaths: [
      "src/commands/tunnel/start.ts",
      "src/commands/tunnel/status.ts",
      "src/commands/tunnel/stop.ts",
      "src/lib/tunnel/services.ts",
      "src/lib/tunnel/service-command.ts",
      "test/e2e/live/tunnel-lifecycle-helpers.ts",
    ],
    environment: {
      ...hostedInference,
      ...nonInteractive,
      NEMOCLAW_GATEWAY_PORT: "18080",
      NEMOCLAW_SANDBOX_NAME: "e2e-tunnel-life",
      NEMOCLAW_DASHBOARD_PORT: "18790",
      OPENSHELL_GATEWAY: "nemoclaw-18080",
    },
  }),
  runtimeAgnosticTarget("whatsapp-qr-compact", {
    displayName: "Messaging: renders a compact WhatsApp pairing QR code",
    agentRuntime: "none",
    environmentOrInferenceEndpoint: "Ubuntu; no sandbox or inference endpoint",
    profile: "standard",
    timeoutMinutes: 15,
    installMode: "none",
    restoreCli: false,
    exposeCliBin: false,
  }),
] as const;

export const E2E_CATALOGUE_SHARED_PATHS = [
  ".github/actions/host-dependency-setup/",
  ".github/scripts/host-dependency-setup.sh",
  ".github/workflows/e2e-standard-profile.yaml",
  "scripts/install-openshell.sh",
  "tools/e2e/target-catalogue.mts",
  "tools/e2e/gateway-runtime.mts",
] as const;

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const DISPLAY_NAME_PATTERN = /^[A-Z][A-Za-z0-9 .'+()-]+: [^/\r\n]{1,72}$/u;
const DISPLAY_NAME_METADATA_PATTERN = /\b(?:catalogue|e2e|live)\b|(?:issue[-\s]*|#\s*)\d+/iu;
const TEST_FILE_PATTERN = /^test\/e2e\/live\/[A-Za-z0-9._-]+[.]test[.]ts$/u;
const ENVIRONMENT_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/u;
const SELECTOR_PATTERN = /^[A-Za-z0-9_./^$=:@+-]+$/u;
const E2E_CATALOGUE_RUNNER_KEY_SET = new Set<string>(E2E_CATALOGUE_RUNNER_KEYS);

export function pathMatches(file: string, owner: string): boolean {
  return owner.endsWith("/") ? file.startsWith(owner) : file === owner;
}

export function validateE2eTargetCatalogue(
  targets: readonly E2eCatalogueTarget[],
): readonly E2eCatalogueTarget[] {
  const ids = new Set<string>();
  const displayNames = new Set<string>();
  const evidencePaths = new Set<string>();
  for (const entry of targets) {
    if (!ID_PATTERN.test(entry.id) || ids.has(entry.id)) {
      throw new Error(`E2E target catalogue contains an invalid or duplicate ID: ${entry.id}`);
    }
    ids.add(entry.id);
    if (!ID_PATTERN.test(entry.targetId)) {
      throw new Error(`E2E target ${entry.id} has an invalid evidence target ID`);
    }
    const displayName = entry.displayName.toLowerCase();
    const implementationIdentifiers = [
      entry.id,
      entry.runner,
      entry.environment.NEMOCLAW_SANDBOX_NAME,
    ].filter((identifier): identifier is string => identifier !== undefined);
    if (
      !DISPLAY_NAME_PATTERN.test(entry.displayName) ||
      DISPLAY_NAME_METADATA_PATTERN.test(entry.displayName) ||
      implementationIdentifiers.some((identifier) =>
        displayName.includes(identifier.toLowerCase()),
      ) ||
      displayNames.has(entry.displayName)
    ) {
      throw new Error(
        `E2E target ${entry.id} has an invalid or duplicate display name: ${entry.displayName}`,
      );
    }
    displayNames.add(entry.displayName);
    if (entry.explicitOnly !== undefined && typeof entry.explicitOnly !== "boolean") {
      throw new Error(`E2E target ${entry.id} has an invalid explicit-only selection flag`);
    }
    if (!TEST_FILE_PATTERN.test(entry.testFile)) {
      throw new Error(`E2E target ${entry.id} has an invalid test file`);
    }
    if (!E2E_EXECUTION_PROFILES.includes(entry.profile)) {
      throw new Error(`E2E target ${entry.id} has an invalid execution profile`);
    }
    if (
      entry.gatewayRuntimes !== E2E_RUNTIME_AGNOSTIC &&
      (entry.gatewayRuntimes.length === 0 ||
        new Set(entry.gatewayRuntimes).size !== entry.gatewayRuntimes.length ||
        entry.gatewayRuntimes.some((runtime) => !E2E_GATEWAY_RUNTIMES.includes(runtime)))
    ) {
      throw new Error(`E2E target ${entry.id} has invalid gateway runtime support`);
    }
    if (!/^[A-Za-z0-9._-]+$/u.test(entry.runner)) {
      throw new Error(`E2E target ${entry.id} has an invalid runner`);
    }
    if (
      entry.runnerKey !== "" &&
      (!ID_PATTERN.test(entry.runnerKey) || !E2E_CATALOGUE_RUNNER_KEY_SET.has(entry.runnerKey))
    ) {
      throw new Error(`E2E target ${entry.id} has an invalid runner routing key`);
    }
    if (!E2E_HOST_PREPARATIONS.includes(entry.hostPreparation)) {
      throw new Error(`E2E target ${entry.id} has an invalid host preparation`);
    }
    if (!ID_PATTERN.test(entry.shard)) {
      throw new Error(`E2E target ${entry.id} has an invalid shard`);
    }
    if (!E2E_ARTIFACT_LAYOUTS.includes(entry.artifactLayout)) {
      throw new Error(`E2E target ${entry.id} has an invalid artifact layout`);
    }
    if (entry.artifactLayout === "flat-shard" && entry.shard === "default") {
      throw new Error(`E2E target ${entry.id} flat artifact layout requires a named shard`);
    }
    const evidencePath = `${entry.targetId}/${entry.shard}`;
    if (evidencePaths.has(evidencePath)) {
      throw new Error(`E2E target ${entry.id} duplicates an evidence target and shard`);
    }
    evidencePaths.add(evidencePath);
    if (!E2E_INSTALL_MODES.includes(entry.installMode)) {
      throw new Error(`E2E target ${entry.id} has an invalid install mode`);
    }
    if (
      new Set([...entry.hostPackages, ...entry.podmanHostPackages]).size !==
        entry.hostPackages.length + entry.podmanHostPackages.length ||
      [...entry.hostPackages, ...entry.podmanHostPackages].some(
        (packageName) => !E2E_HOST_PACKAGES.includes(packageName),
      )
    ) {
      throw new Error(`E2E target ${entry.id} has invalid or duplicate host packages`);
    }
    if (entry.selector !== undefined && !SELECTOR_PATTERN.test(entry.selector)) {
      throw new Error(`E2E target ${entry.id} has an invalid test selector`);
    }
    if (!Number.isInteger(entry.timeoutMinutes) || entry.timeoutMinutes < 1) {
      throw new Error(`E2E target ${entry.id} has an invalid timeout`);
    }
    if (
      entry.id === "onboard-policy-preset-sequencing" &&
      (entry.installNonInteractive || entry.environment.NEMOCLAW_NON_INTERACTIVE !== undefined)
    ) {
      throw new Error(
        "E2E target onboard-policy-preset-sequencing requires interactive installation and execution",
      );
    }
    if (
      entry.id === "inference-routing" &&
      (entry.profile !== "standard" ||
        entry.testFile !== "test/e2e/live/inference-routing.test.ts" ||
        !entry.cloudflared)
    ) {
      throw new Error(
        "E2E target inference-routing must remain credential-free with reviewed cloudflared",
      );
    }
    if (
      entry.targetId === "openshell-gateway-upgrade" ||
      entry.id.startsWith("openshell-gateway-upgrade-")
    ) {
      const reviewedTarget = GATEWAY_UPGRADE_TARGETS.find((candidate) => candidate.id === entry.id);
      if (!reviewedTarget || !isDeepStrictEqual(entry, reviewedTarget)) {
        throw new Error(
          `E2E target ${entry.id} must match the exact reviewed gateway-upgrade fixture`,
        );
      }
    }
    if (entry.owningPaths.length === 0 || !entry.owningPaths.includes(entry.testFile)) {
      throw new Error(`E2E target ${entry.id} must own its test file`);
    }
    for (const owner of entry.owningPaths) {
      if (owner.startsWith("/") || owner.split("/").includes("..") || owner.includes("\n")) {
        throw new Error(`E2E target ${entry.id} has an invalid owning path`);
      }
    }
    for (const [name, value] of Object.entries(entry.environment)) {
      if (!ENVIRONMENT_NAME_PATTERN.test(name) || value.includes("\n") || value.includes("\r")) {
        throw new Error(`E2E target ${entry.id} has an invalid environment entry`);
      }
    }
    validateE2eExecutionMetadata(
      {
        agentRuntime: entry.agentRuntime,
        environmentOrInferenceEndpoint: entry.environmentOrInferenceEndpoint,
        observableOutcome: entry.displayName,
        unresolvedReason: entry.unresolvedReason,
      },
      `E2E target ${entry.id}`,
    );
  }
  return targets;
}

validateE2eTargetCatalogue(E2E_TARGET_CATALOGUE);

export function catalogueTarget(id: string): E2eCatalogueTarget {
  const canonicalId = normalizeE2eSelectorId(id);
  const entry = E2E_TARGET_CATALOGUE.find((candidate) => candidate.id === canonicalId);
  if (!entry) throw new Error(`Unknown catalogue E2E target: ${id}`);
  return entry;
}

export function isPrCandidateCatalogueTarget(target: E2eCatalogueTarget): boolean {
  return target.profile === "standard";
}

export function isPrAdvisorSelectableCatalogueTarget(target: E2eCatalogueTarget): boolean {
  return (
    !target.explicitOnly && (target.prAdvisorSelectable || isPrCandidateCatalogueTarget(target))
  );
}

export function catalogueRecommendationSelectorIds(): string[] {
  return [
    ...new Set(
      E2E_TARGET_CATALOGUE.filter(isPrAdvisorSelectableCatalogueTarget).map(
        ({ targetId }) => targetId,
      ),
    ),
  ].sort();
}

export function catalogueTargetsForChangedFiles(
  changedFiles: readonly string[],
): E2eCatalogueTarget[] {
  const files = [...new Set(changedFiles)];
  const shared = files.some((file) =>
    E2E_CATALOGUE_SHARED_PATHS.some((owner) => pathMatches(file, owner)),
  );
  return E2E_TARGET_CATALOGUE.filter((entry) => {
    const ownsSource = files.some((file) =>
      entry.owningPaths.some((owner) => pathMatches(file, owner)),
    );
    // Native hosted behavior is qualified only by explicit selection until Slice 2 lands.
    if (entry.explicitOnly || entry.profile === "hosted-inference") return false;
    return shared || ownsSource || files.includes(entry.testFile);
  });
}

export function catalogueHostPackages(
  entry: E2eCatalogueTarget,
  runtimeProvider: E2eRuntimeProvider,
): string {
  return [
    ...entry.hostPackages,
    ...(runtimeProvider === "podman" ? entry.podmanHostPackages : []),
  ].join(" ");
}

export function catalogueMatrix(
  profile: E2eExecutionProfile,
  targets: readonly E2eCatalogueTarget[],
  gatewayRuntimes: readonly E2eGatewayRuntime[] = ["docker"],
): E2eCatalogueMatrixRow[] {
  return targets
    .filter((entry) => entry.profile === profile)
    .flatMap((entry) =>
      e2eRuntimeProviders(entry.gatewayRuntimes, gatewayRuntimes).map((runtimeProvider) => ({
        ...(profile === "hosted-inference"
          ? {
              model_env: OPENROUTER_SMOKE.modelEnv,
            }
          : {}),
        id: entry.id,
        execution_id: runtimeExecutionId(entry.id, entry.shard, runtimeProvider),
        runtime_provider: runtimeProvider,
        coverage_variant: runtimeCoverageVariant(entry.shard, runtimeProvider),
        target_id: entry.targetId,
        display_name: entry.displayName,
        agent_runtime: entry.agentRuntime,
        observable_outcome: entry.displayName,
        environment_or_inference_endpoint: entry.environmentOrInferenceEndpoint,
        unresolved_reason: entry.unresolvedReason,
        runner: entry.runner,
        runner_key: entry.runnerKey,
        test_file: entry.testFile,
        timeout_minutes: entry.timeoutMinutes,
        install_mode: entry.installMode,
        install_non_interactive: entry.installNonInteractive,
        restore_cli: entry.restoreCli,
        cloudflared: entry.cloudflared,
        host_packages: catalogueHostPackages(entry, runtimeProvider),
        host_preparation: entry.hostPreparation,
        runner_comparison: entry.runnerComparison,
        runner_pressure: entry.runnerPressure,
        compatible_api_key: entry.compatibleApiKey,
        shard: entry.shard,
        artifact_layout: entry.artifactLayout,
      })),
    );
}

export async function runCatalogueTarget(id: string, testFile: string): Promise<number> {
  const entry = catalogueTarget(id);
  if (entry.testFile !== testFile) {
    throw new Error(`E2E target ${id} does not own test file ${testFile}`);
  }
  Object.assign(process.env, entry.environment);
  if (entry.profile === "hosted-inference") {
    configureOpenRouterSmokeEnvironment(process.env);
  }
  if (entry.exposeCliBin) {
    process.env.NEMOCLAW_CLI_BIN = path.join(process.cwd(), "bin", "nemoclaw.js");
  }
  const runPressureCommand = (command: string): void => {
    const result = spawnSync(
      process.execPath,
      ["--no-warnings", "tools/e2e/runner-pressure.mts", command],
      { env: process.env, stdio: "inherit", timeout: 60_000 },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        `runner pressure ${command} exited with status ${result.status ?? "unknown"}`,
      );
    }
  };
  if (entry.runnerPressure) {
    const artifactDirectory = process.env.E2E_ARTIFACT_DIR;
    if (!artifactDirectory) throw new Error("runner pressure requires E2E_ARTIFACT_DIR");
    fs.mkdirSync(artifactDirectory, { recursive: true });
    Object.assign(process.env, {
      DOCKER_OOM_CONTAINER: entry.environment.NEMOCLAW_SANDBOX_NAME,
      E2E_PHASE: `${entry.targetId}.workflow`,
      E2E_RESOURCE_BASELINE_FILE: path.join(artifactDirectory, "runner-pressure-baseline.jsonl"),
      E2E_RESOURCE_PHASE_BASELINES_FILE: path.join(
        artifactDirectory,
        "runner-pressure-phase-baselines.jsonl",
      ),
      E2E_TERMINAL_CLASSIFICATION_FILE: path.join(
        artifactDirectory,
        "runner-pressure-classification.jsonl",
      ),
      E2E_TEST_OUTCOME_FILE: path.join(artifactDirectory, "live-test-outcome.json"),
    });
    runPressureCommand("snapshot");
    runPressureCommand("initialize-evidence");
  }
  const { runLiveVitestCommand } = await import("./live-vitest-invocation.mts");
  process.env.NEMOCLAW_E2E_REQUIRE_EXECUTED_TEST = "1";
  const selector = entry.selector ? ["--selector", entry.selector] : [];
  const exitCode = await runLiveVitestCommand(["run", "--test-path", entry.testFile, ...selector]);
  if (entry.runnerPressure && exitCode !== 0) {
    runPressureCommand("classify");
    runPressureCommand("validate-classification");
  }
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, id, testFile] = process.argv.slice(2);
  if (command !== "run" || !id || !testFile) {
    throw new Error("Usage: target-catalogue.mts run <target-id> <test-file>");
  }
  void runCatalogueTarget(id, testFile).then((exitCode) => process.exit(exitCode));
}
