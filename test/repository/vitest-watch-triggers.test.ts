// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  resolveVitestWatchTests,
  vitestWatchTriggerPatterns,
} from "../helpers/vitest-watch-triggers";

const E2E_WORKFLOW_CONTRACTS = [
  "test/e2e/support/manual-pr-concurrency.test.ts",
  "test/e2e/support/base-image-publication-workflow-boundary.test.ts",
  "test/e2e/support/dcode-profile-import-gate-workflow-boundary.test.ts",
  "test/e2e/support/dockerhub-auth-workflow-boundary.test.ts",
  "test/e2e/support/e2e-host-dependency-workflow-boundary.test.ts",
  "test/e2e/support/e2e-operations-workflow-boundary.test.ts",
  "test/e2e/support/e2e-report-to-pr-workflow-boundary.test.ts",
  "test/e2e/support/e2e-workflow-trace.test.ts",
  "test/e2e/support/hermes-dashboard-workflow-boundary.test.ts",
  "test/e2e/support/hermes-workflow-boundary.test.ts",
  "test/automation/pull-requests/hosted-runner-recovery-workflow.test.ts",
  "test/e2e/support/inference-switch-workflow-boundary.test.ts",
  "test/e2e/support/managed-image-protected-runtime-workflow.test.ts",
  "test/e2e/support/brev-public-fixture-workflow.test.ts",
  "test/e2e/support/mcp-workflow-boundary.test.ts",
  "test/e2e/support/mcp-workflow-compatibility.test.ts",
  "test/e2e/support/native-runtime-qualification-producer-workflow.test.ts",
  "test/e2e/support/onboard-timeout-contract.test.ts",
  "test/e2e/support/openshell-gateway-auth-contract-workflow-boundary.test.ts",
  "test/e2e/support/openshell-gateway-upgrade-workflow-boundary.test.ts",
  "test/e2e/support/prepare-e2e-workflow-boundary.test.ts",
  "test/e2e/support/security-posture-workflow-boundary.test.ts",
  "test/e2e/support/shared-e2e-workflow-boundary.test.ts",
  "test/e2e/support/staging-brev-launchable-identity-workflow-boundary.test.ts",
  "test/e2e/support/standard-profile-workflow-boundary.test.ts",
  "test/e2e/support/trusted-hermes-swap-workflow-boundary.test.ts",
  "test/e2e/support/upload-e2e-artifacts-workflow-boundary.test.ts",
  "test/e2e/support/workflow-plan.test.ts",
] as const;

const OPAQUE_INPUTS = [
  "tools/e2e/protected-openshell-filesystem.py",
  "test/e2e/lib/issue-4462-admin-request-selector.py",
  ".github/workflows/release-daily-brev-image.yaml",
  "test/helpers/onboard-script-mocks.cjs",
  "scripts/release-daily-brev-image.sh",
  ".github/workflows/release-lkg-brev-image.yaml",
  "scripts/release-lkg-brev-image.sh",
  "tools/e2e/brev-launchable-e2e.sh",
  "managed-inference/models/example.yaml",
  "managed-inference/recipes/vllm.example.managed-cluster.v1.yaml",
  ".github/actions/resolve-hermes-base-image/action.yaml",
  ".github/actions/resolve-reviewed-hermes-platform/action.yaml",
  "Dockerfile",
  "agents/hermes/Dockerfile.base",
  "agents/hermes/patch-agent-home.py",
  "agents/hermes/patch-external-supervisor-recovery.py",
  "agents/hermes/patch-external-supervisor-restart.py",
  "agents/hermes/patch-mcp-http-proxy.py",
  "agents/hermes/patch-session-list-preview.py",
  "agents/hermes/Dockerfile",
  "agents/langchain-deepagents-code/Dockerfile",
  "agents/hermes/policy-additions.yaml",
  "src/lib/messaging/channels/telegram/policy/openclaw.yaml",
  "nemoclaw-blueprint/policies/presets/local-inference.yaml",
  "nemoclaw-blueprint/policies/presets/claude-code.yaml",
  "agents/hermes/runtime-config-guard.py",
  "agents/hermes/mcp-config-transaction.py",
  "test/e2e/lib/ci-compatible-inference.sh",
  "nemoclaw/src/shared/openshell-policy-boundary.cts",
  "nemoclaw/tsconfig.shared.json",
  "scripts/setup-jetson.sh",
  "tools/e2e/contracts/v3/dgx-station-dispatch.json",
  ".github/workflows/base-image.yaml",
  ".github/workflows/base-image-platform.yaml",
  "test/e2e/live/managed-image-activation-e2e-helpers.ts",
  "scripts/export-managed-base-image-contract.sh",
  "scripts/checks/download-hermes-source-archive.sh",
  "scripts/checks/validate-managed-base-index.sh",
  "scripts/e2e/sanitize-trace-timing.py",
  "test/e2e/manifests/openclaw-nvidia.yaml",
  ".github/workflows/e2e.yaml",
  ".github/workflows/e2e-standard-profile.yaml",
  ".github/workflows/portable-profile-e2e.yaml",
  "test/e2e/fixtures/portable-profile-systemctl-shim.sh",
  ".github/actions/docker-auth-setup/action.yaml",
  ".github/actions/docker-auth-cleanup/action.yaml",
  ".github/scripts/docker-auth-setup.sh",
  ".github/scripts/docker-auth-cleanup.sh",
  ".github/workflows/code-scanning.yaml",
  ".github/workflows/post-merge-docs.yaml",
  "tools/post-merge-docs/review-policy.yaml",
  "tools/post-merge-docs/artifact.mts",
  "test/helpers/post-merge-docs-fixtures.ts",
  ".github/workflows/pr-review-advisor.yaml",
  "tools/pr-review-advisor/openshell-policy.yaml",
  ".github/workflows/hosted-runner-recovery.yaml",
  ".github/workflows/platform-vitest-main.yaml",
  "tools/wsl/ci-helper.ps1",
  "ci/platform-vitest-macos-requirements.lock",
  "tools/e2e/full-e2e-timeout-contract.mts",
  ".agents/skills/nemoclaw-maintainer-cut-release-tag/SKILL.md",
  ".agents/skills/nemoclaw-maintainer-evening/SKILL.md",
  ".agents/skills/nemoclaw-maintainer-release-notes/SKILL.md",
  ".agents/skills/nemoclaw-maintainer-policies/references/release-train.md",
] as const;

const WORKFLOW_NAME_TEST = "test/repository/github-actions-workflow-names.test.ts";

function triggeredBy(relativePath: string): string[] {
  return resolveVitestWatchTests(path.resolve(relativePath)).filter(
    (test) => test !== WORKFLOW_NAME_TEST,
  );
}

describe("Vitest opaque-input watch triggers", () => {
  it.each([
    ".github/workflows/public-fixture-key-canary.yaml",
    ".github/workflows/e2e-public-fixture-canary.yaml",
    "tools/e2e/public-fixture-key-canary.py",
  ])("selects synthetic key-handoff contracts for %s", (input) => {
    expect(triggeredBy(input)).toEqual([
      "test/e2e/support/brev-public-fixture-workflow.test.ts",
      "test/e2e/support/brev-public-fixture-handoff.test.ts",
      "test/e2e/support/public-fixture-key-canary.test.ts",
    ]);
  });

  it("selects copied-PR branch-identity regressions when its workflow changes", () => {
    expect(triggeredBy(".github/workflows/pr-self-hosted.yaml")).toContain(
      "test/e2e/support/pr-self-hosted-llama-selector.test.ts",
    );
  });
  it.each([
    ".github/workflows/candidate-upgrade-admission.yaml",
    ".github/workflows/candidate-review-signal.yaml",
  ])("selects admission status regressions when %s changes", (input) => {
    expect(triggeredBy(input)).toContain(
      "test/automation/pull-requests/candidate-upgrade-admission-workflow.test.ts",
    );
  });

  it("selects the security review procedure test when its skill changes", () => {
    expect(triggeredBy(".agents/skills/nemoclaw-maintainer-security-code-review/SKILL.md")).toEqual(
      ["test/security/security-review-paths.test.ts"],
    );
  });

  it("maps the installer cutover boundary to its process tests", () => {
    expect(triggeredBy("scripts/install-openshell.sh")).toEqual([
      "test/installer-integration/install-openshell-version-check.test.ts",
      "test/installer-integration/install-openshell-retained-state-size.test.ts",
      "test/installer-integration/install-openshell-version-pin.test.ts",
      "test/installer-integration/install-openshell-directory-safety.test.ts",
      "test/install/installer-directory-bsd-stat.test.ts",
    ]);
  });

  it("selects the root network-policy schema consumer", () => {
    expect(triggeredBy("schemas/network-policy.schema.json")).toEqual([
      "test/onboarding/validate-config-schemas.test.ts",
    ]);
  });

  it.each([
    "agents/langchain-deepagents-code/validate-nemotron-ultra-profile.py",
    "agents/langchain-deepagents-code/patch-managed-deepagents-code.py",
  ])("selects the profile-plugin contract for %s", (input) => {
    expect(triggeredBy(input)).toContain(
      "test/agents/deepagents/langchain-deepagents-code-nemotron-profile-plugin.test.ts",
    );
  });

  it.each(["test/helpers/onboard-fixture-contract.json", "test/helpers/onboard-script-mocks.cjs"])(
    "maps %s to opaque onboarding fixture consumers (#10463)",
    (fixturePath) => {
      expect(triggeredBy(fixturePath)).toEqual([
        "test/agents/hermes/hermes-config-transaction-wiring.test.ts",
        "test/credentials/rebuild-credential-hydration.test.ts",
        "test/credentials/rebuild-credential-preflight.test.ts",
        "test/helpers/onboard-created-sandbox-fixture.test.ts",
        "test/onboarding/onboard-custom-dockerfile.test.ts",
        "test/onboarding/onboard-extra-provider-reconciliation.test.ts",
        "test/onboarding/onboard-failed-backup-route.test.ts",
        "test/onboarding/onboard-fresh-create-identity.test.ts",
        "test/onboarding/onboard-fsm-live-slices.test.ts",
        "test/onboarding/onboard-inference-smoke.test.ts",
        "test/onboarding/onboard-installer-restore-intent.test.ts",
        "test/onboarding/onboard-messaging.test.ts",
        "test/onboarding/onboard-pi-native-lifecycle.test.ts",
        "test/onboarding/onboard-prepared-build-context.test.ts",
        "test/onboarding/onboard-prepared-gateway-handoff.test.ts",
        "test/onboarding/onboard-reservation-recreate.test.ts",
        "test/onboarding/onboard-sandbox-build.test.ts",
        "test/onboarding/onboard-sandbox-recreation.test.ts",
        "test/onboarding/onboard-script-mocks-contract.test.ts",
        "test/onboarding/onboard-terminal-dashboard.test.ts",
        "test/onboarding/onboard.test.ts",
        "test/runtime/gateway/gateway-state-reconcile-2276.test.ts",
        "test/security/shellquote-sandbox.test.ts",
        "test/security/strict-tool-call-probe.test.ts",
        "test/repository/source-require-loader.test.ts",
      ]);
    },
  );

  it.each([".github/workflows/pr.yaml", ".github/workflows/pr.yml"])(
    "maps YAML workflow files to the shared display-name contract [%s]",
    (workflowPath) => {
      expect(resolveVitestWatchTests(path.resolve(workflowPath))).toContain(WORKFLOW_NAME_TEST);
      expect(resolveVitestWatchTests(path.resolve(workflowPath))).toContain(
        "test/automation/pull-requests/pr-workflow-contract.test.ts",
      );
    },
  );

  it.each([".github/pr-limits.json", ".github/workflows/pr-limit.yaml"])(
    "maps each PR-limit input to its enforcement test [%s]",
    (inputPath) => {
      expect(triggeredBy(inputPath)).toEqual([
        "test/automation/pull-requests/pr-limit-workflow.test.ts",
      ]);
    },
  );

  it.each([
    ".github/workflows/release-daily-brev-image.yaml",
    "scripts/release-daily-brev-image.sh",
  ])("maps each daily image caller input to its contract test [%s] (#9799)", (inputPath) => {
    expect(triggeredBy(inputPath)).toEqual([
      "test/automation/releases/release-daily-brev-image.test.ts",
    ]);
  });

  it.each([".github/workflows/release-lkg-brev-image.yaml", "scripts/release-lkg-brev-image.sh"])(
    "maps each LKG image caller input to its contract test [%s] (#9798)",
    (inputPath) => {
      expect(triggeredBy(inputPath)).toEqual([
        "test/automation/releases/release-lkg-brev-image.test.ts",
      ]);
    },
  );

  it("maps the Launchable host harness to its integration tests (#6409)", () => {
    expect(triggeredBy("tools/e2e/brev-launchable-e2e.sh")).toEqual([
      "test/e2e-runtime/brev-launchable-e2e.test.ts",
      "test/e2e-runtime/brev-launchable-gateway-diagnostics.test.ts",
    ]);
  });

  it.each(["nemoclaw/src/shared/openshell-policy-boundary.cts", "nemoclaw/tsconfig.shared.json"])(
    "maps each policy compiler input to its spawned fixture contract [%s] (#10016)",
    (inputPath) => {
      expect(triggeredBy(inputPath)).toEqual([
        "test/e2e/support/hermes-discord-policy-binding.test.ts",
      ]);
    },
  );

  it.each([
    ".github/actions/docker-auth-setup/action.yaml",
    ".github/actions/docker-auth-cleanup/action.yaml",
    ".github/scripts/docker-auth-setup.sh",
    ".github/scripts/docker-auth-cleanup.sh",
  ])("maps current opaque inputs to their direct contract tests [%s] (#6692)", (authPath) => {
    expect(triggeredBy("managed-inference/models/example.yaml")).toEqual([
      "src/lib/inference/serving/catalog.test.ts",
      "src/lib/inference/serving/resolver.test.ts",
      "test/inference/managed/managed-inference-catalog-compiler.test.ts",
    ]);
    expect(triggeredBy("managed-inference/recipes/vllm.example.managed-cluster.v1.yaml")).toEqual([
      "src/lib/inference/serving/catalog.test.ts",
      "src/lib/inference/serving/resolver.test.ts",
      "test/inference/managed/managed-inference-catalog-compiler.test.ts",
    ]);
    expect(triggeredBy(".github/actions/resolve-hermes-base-image/action.yaml")).toEqual([
      "test/platform/images/base-image-resolver-helper.test.ts",
    ]);
    expect(triggeredBy(".github/actions/resolve-reviewed-hermes-platform/action.yaml")).toEqual([
      "test/agents/hermes/reviewed-hermes-platform-action.test.ts",
      "test/platform/images/protected-managed-image-contract.test.ts",
      "test/e2e/support/managed-image-protected-runtime-workflow.test.ts",
    ]);
    expect(triggeredBy("Dockerfile")).toEqual([
      "test/runtime/messaging/messaging-build-applier-integrity.test.ts",
      "test/generation/providerless-agent-config.test.ts",
      "test/networking/dashboard-remote-bind-lifecycle.test.ts",
      "src/lib/onboard/managed-startup-profile.test.ts",
      "src/lib/sandbox/optimized-build-context-copy-sources.test.ts",
      "test/mcp/mcp-tool-discovery-image-contract.test.ts",
    ]);
    expect(triggeredBy("agents/hermes/Dockerfile.base")).toEqual([
      "test/agents/hermes/hermes-share-mount-deps.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/runtime/sandbox/sandbox-provisioning.test.ts",
    ]);
    expect(triggeredBy("agents/hermes/patch-session-list-preview.py")).toEqual([
      "test/agents/hermes/hermes-session-list-preview-patch.test.ts",
    ]);
    expect(triggeredBy("agents/hermes/patch-agent-home.py")).toEqual([
      "test/agents/hermes/hermes-agent-home-patch.test.ts",
    ]);
    expect(triggeredBy("agents/hermes/patch-external-supervisor-recovery.py")).toEqual([
      "test/agents/hermes/hermes-external-supervisor-recovery-patch.test.ts",
    ]);
    expect(triggeredBy("agents/hermes/patch-external-supervisor-restart.py")).toEqual([
      "test/agents/hermes/hermes-external-supervisor-restart-patch.test.ts",
    ]);
    expect(triggeredBy("agents/hermes/patch-mcp-http-proxy.py")).toEqual([
      "test/agents/hermes/hermes-mcp-http-proxy-patch.test.ts",
    ]);
    expect(triggeredBy("nemoclaw-blueprint/policies/presets/nous-browser.yaml")).toEqual([
      "test/onboarding/effective-policy-contracts.test.ts",
    ]);
    expect(triggeredBy("agents/hermes/Dockerfile")).toEqual([
      "test/generation/providerless-agent-config.test.ts",
      "test/agents/hermes/hermes-image-build-probes.test.ts",
      "src/lib/onboard/experimental/hermes-portable-build-context.test.ts",
      "src/lib/onboard/managed-startup-profile.test.ts",
      "test/agents/hermes/hermes-mcp-runtime-capability.test.ts",
      "test/mcp/mcp-tool-discovery-image-contract.test.ts",
    ]);
    expect(triggeredBy("scripts/checks/download-hermes-source-archive.sh")).toEqual([
      "test/agents/hermes/hermes-share-mount-deps.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
    ]);
    expect(triggeredBy("agents/langchain-deepagents-code/Dockerfile")).toEqual([
      "test/agents/deepagents/langchain-deepagents-code-image.test.ts",
      "test/agents/deepagents/dcode-base-image-workflow.test.ts",
      "test/agents/deepagents/langchain-deepagents-code-nemotron-profile-plugin.test.ts",
      "src/lib/onboard/managed-startup-profile.test.ts",
      "test/mcp/mcp-tool-discovery-image-contract.test.ts",
    ]);
    expect(triggeredBy("agents/hermes/policy-additions.yaml")).toEqual([
      "src/lib/onboard/initial-policy-real-policy.test.ts",
      "src/lib/onboard/initial-policy.test.ts",
    ]);
    expect(triggeredBy("src/lib/messaging/channels/telegram/policy/openclaw.yaml")).toEqual([
      "src/lib/messaging/channels/policy.test.ts",
    ]);
    expect(triggeredBy("nemoclaw-blueprint/policies/presets/local-inference.yaml")).toEqual([
      "src/lib/onboard/inference-providers/compatible-endpoint-gateway-route.test.ts",
    ]);
    expect(triggeredBy("nemoclaw-blueprint/policies/presets/claude-code.yaml")).toEqual([
      "test/onboarding/effective-policy-contracts.test.ts",
    ]);
    expect(triggeredBy("agents/hermes/runtime-config-guard.py")).toEqual([
      "src/lib/actions/sandbox/gateway-restart-hermes-drift.test.ts",
      "test/agents/hermes/hermes-runtime-config-guard.test.ts",
      "test/agents/hermes/hermes-capability-free-supervisor.test.ts",
      "test/agents/hermes/hermes-restart-config-seal-write-lock.test.ts",
      "test/agents/hermes/hermes-nvidia-restore-validation.test.ts",
    ]);
    expect(triggeredBy("agents/hermes/mcp-config-transaction.py")).toEqual([
      "src/lib/actions/sandbox/gateway-restart-hermes-drift.test.ts",
      "test/agents/hermes/hermes-mcp-credential-revision.test.ts",
    ]);
    expect(triggeredBy("test/e2e/lib/ci-compatible-inference.sh")).toEqual([
      "test/e2e/support/hosted-inference.test.ts",
    ]);
    expect(triggeredBy("scripts/setup-jetson.sh")).toEqual(["test/install/setup-jetson.test.ts"]);
    expect(triggeredBy("tools/e2e/contracts/v3/dgx-station-dispatch.json")).toEqual([
      "test/e2e/support/dispatch-client.test.ts",
      "test/e2e/support/dgx-station-dispatch.test.ts",
    ]);
    expect(triggeredBy("scripts/backup-workspace.sh")).toEqual([
      "test/scripts/backup-workspace.test.ts",
    ]);
    expect(triggeredBy(".github/workflows/base-image.yaml")).toEqual([
      "test/inference/managed/managed-base-image-contract.test.ts",
      "test/inference/managed/managed-image-mcp-bridge-publication.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/agents/deepagents/dcode-base-image-workflow.test.ts",
    ]);
    expect(triggeredBy(".github/workflows/managed-images.yaml")).toEqual([
      "test/inference/managed/hermes-policy-cleanup-workflow.test.ts",
      "test/inference/managed/managed-image-discord-workflow-boundary.test.ts",
      "test/e2e/support/managed-podman-docker-guard.test.ts",
      "test/inference/managed/managed-image-mcp-bridge-publication.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/inference/managed/managed-image-publication-promotion.test.ts",
      "test/e2e-runtime/pull-public-exact-digest.test.ts",
    ]);
    expect(triggeredBy("test/e2e/live/managed-image-activation-e2e-helpers.ts")).toEqual([
      "test/inference/managed/managed-image-publication-workflow.test.ts",
    ]);
    expect(triggeredBy("scripts/export-managed-base-image-contract.sh")).toEqual([
      "test/inference/managed/managed-base-image-contract.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/agents/deepagents/dcode-base-image-workflow.test.ts",
    ]);
    expect(triggeredBy(".github/actions/build-base-image-platform/action.yaml")).toEqual([
      "test/agents/deepagents/dcode-base-image-workflow.test.ts",
      "test/agents/openclaw/openclaw-dependency-review.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
    ]);
    expect(triggeredBy(".github/actions/publish-base-image-manifest/action.yaml")).toEqual([
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/platform/images/publish-base-image-manifest.test.ts",
    ]);
    expect(triggeredBy(".github/workflows/base-image-platform.yaml")).toEqual([
      "test/agents/deepagents/dcode-base-image-workflow.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/install/perl-critical-cve-remediation.test.ts",
    ]);
    expect(triggeredBy("scripts/checks/validate-managed-base-index.sh")).toEqual([
      "test/inference/managed/validate-managed-base-index.test.ts",
    ]);
    expect(triggeredBy("scripts/checks/retry-docker-imagetools-inspect.sh")).toEqual([
      "test/platform/images/retry-docker-imagetools-inspect.test.ts",
      "test/inference/managed/validate-managed-base-index.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/agents/deepagents/dcode-base-image-workflow.test.ts",
    ]);
    expect(triggeredBy("scripts/checks/inspect-published-manifest-raw.sh")).toEqual([
      "test/platform/images/inspect-published-manifest-raw.test.ts",
      "test/inference/managed/managed-image-publication-promotion.test.ts",
    ]);
    expect(triggeredBy("scripts/checks/pull-public-exact-digest.sh")).toEqual([
      "test/e2e-runtime/pull-public-exact-digest.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
    ]);
    expect(triggeredBy("scripts/e2e/sanitize-trace-timing.py")).toEqual([
      "test/e2e/support/e2e-scorecard.test.ts",
      "test/e2e/support/sanitize-trace-timing.test.ts",
    ]);
    expect(triggeredBy("test/e2e/manifests/openclaw-nvidia.yaml")).toEqual([
      "test/e2e/support/e2e-manifests.test.ts",
    ]);
    expect(triggeredBy("test/e2e/manifests/openclaw-nvidia.yml")).toEqual([]);
    expect(triggeredBy(".github/workflows/e2e.yaml")).toEqual([
      ...E2E_WORKFLOW_CONTRACTS,
      "test/e2e/support/openshell-sdk-install.test.ts",
      "test/e2e/support/public-fixture-consumer-workflow.test.ts",
    ]);
    expect(triggeredBy("tools/e2e/public-fixture-consumer-workflow.mts")).toEqual([
      ...E2E_WORKFLOW_CONTRACTS,
      "test/e2e/support/openshell-sdk-install.test.ts",
      "test/e2e/support/public-fixture-consumer-workflow.test.ts",
    ]);
    expect(triggeredBy(".github/workflows/e2e-public-fixture-consumer.yaml")).toEqual([
      ...E2E_WORKFLOW_CONTRACTS,
      "test/e2e/support/openshell-sdk-install.test.ts",
      "test/e2e/support/public-fixture-consumer-workflow.test.ts",
    ]);
    expect(triggeredBy(".github/workflows/e2e-standard-profile.yaml")).toEqual([
      "test/e2e/support/standard-profile-workflow-boundary.test.ts",
      "test/e2e/support/brev-public-fixture-workflow.test.ts",
      "test/e2e/support/openshell-sdk-install.test.ts",
    ]);
    expect(triggeredBy(".github/workflows/portable-profile-e2e.yaml")).toEqual([
      "test/e2e/support/portable-profile-rootless-runtime-workflow.test.ts",
      "test/e2e/support/portable-profile-systemctl-shim.test.ts",
    ]);
    expect(triggeredBy("test/e2e/live/portable-profile-rootless-linux.test.ts")).toEqual([
      "test/e2e/support/portable-profile-rootless-runtime-workflow.test.ts",
    ]);
    expect(triggeredBy("test/e2e/fixtures/portable-profile-systemctl-shim.sh")).toEqual([
      "test/e2e/support/portable-profile-systemctl-shim.test.ts",
    ]);

    expect(triggeredBy(authPath)).toEqual([
      "test/e2e/support/dockerhub-auth-workflow-boundary.test.ts",
    ]);

    expect(triggeredBy(".github/workflows/code-scanning.yaml")).toEqual([
      "test/repository/code-scanning-workflow.test.ts",
    ]);
    expect(triggeredBy(".github/workflows/post-merge-docs.yaml")).toEqual([
      "test/generation/post-merge-docs.test.ts",
      "test/generation/post-merge-docs-v1.test.ts",
    ]);
    expect(triggeredBy("tools/post-merge-docs/review-policy.yaml")).toEqual([
      "test/generation/post-merge-docs.test.ts",
      "test/generation/post-merge-docs-v1.test.ts",
    ]);
    expect(triggeredBy("tools/post-merge-docs/artifact.mts")).toEqual([
      "test/generation/post-merge-docs.test.ts",
      "test/generation/post-merge-docs-v1.test.ts",
    ]);
    expect(triggeredBy(".github/workflows/pr-review-advisor.yaml")).toEqual([
      "test/e2e/support/pr-review-advisor-workflow-boundary.test.ts",
    ]);
    expect(triggeredBy("tools/pr-review-advisor/openshell-policy.yaml")).toEqual([
      "test/automation/pull-requests/pr-review-advisor-openshell.test.ts",
    ]);
    expect(triggeredBy(".github/workflows/hosted-runner-recovery.yaml")).toEqual([
      "test/automation/pull-requests/hosted-runner-recovery-workflow.test.ts",
    ]);
    expect(triggeredBy(".github/workflows/platform-vitest-main.yaml")).toEqual([
      "test/automation/pull-requests/hosted-runner-recovery-workflow.test.ts",
      "test/automation/e2e/platform-vitest-main-workflow.test.ts",
      "test/automation/e2e/wsl-ci-helper.test.ts",
    ]);
    expect(triggeredBy("tools/wsl/ci-helper.ps1")).toEqual([
      "test/automation/e2e/platform-vitest-main-workflow.test.ts",
      "test/automation/e2e/wsl-ci-helper.test.ts",
    ]);
    expect(triggeredBy("ci/platform-vitest-macos-requirements.lock")).toEqual([
      "test/automation/e2e/platform-vitest-main-workflow.test.ts",
    ]);
    expect(triggeredBy("tools/e2e/full-e2e-timeout-contract.mts")).toEqual([
      "test/automation/e2e/e2e-recommendations.test.ts",
      "test/automation/e2e/platform-vitest-main-workflow.test.ts",
      "test/e2e/support/portable-profile-rootless-runtime-workflow.test.ts",
      "test/e2e/support/security-posture-workflow-boundary.test.ts",
    ]);
    expect(triggeredBy(".agents/skills/nemoclaw-maintainer-cut-release-tag/SKILL.md")).toEqual([
      "test/automation/releases/release-post-tag-follow-through.test.ts",
    ]);
    expect(
      triggeredBy(
        ".agents/skills/nemoclaw-maintainer-cut-release-tag/references/cut-and-follow-through.md",
      ),
    ).toEqual(["test/automation/releases/release-post-tag-follow-through.test.ts"]);
    expect(triggeredBy(".agents/skills/nemoclaw-maintainer-evening/SKILL.md")).toEqual([
      "test/automation/releases/release-post-tag-follow-through.test.ts",
    ]);
    expect(triggeredBy(".agents/skills/nemoclaw-maintainer-release-notes/SKILL.md")).toEqual([
      "test/automation/releases/release-post-tag-follow-through.test.ts",
    ]);
    expect(
      triggeredBy(".agents/skills/nemoclaw-maintainer-policies/references/release-train.md"),
    ).toEqual(["test/automation/releases/release-post-tag-follow-through.test.ts"]);
  });

  it.each(Array.from(vitestWatchTriggerPatterns, (value) => [value]))(
    "returns only concrete test files that exist [case %#] (#6692)",
    (trigger) => {
      const triggeredTests = new Set(OPAQUE_INPUTS.flatMap(triggeredBy));

      expect(triggeredTests.size).toBeGreaterThan(0);
      for (const testFile of triggeredTests) {
        expect(testFile).toMatch(/\.test\.ts$/);
        expect(testFile).not.toMatch(/[?*{}[\]]/);
        expect(fs.existsSync(testFile), testFile).toBe(true);
      }

      expect(trigger.pattern.global).toBe(false);
      expect(trigger.pattern.sticky).toBe(false);
    },
  );

  it.each(["Dockerfile", "Dockerfile.base"])(
    "selects the build-module dependency proof for %s",
    (file) => {
      const proof = "test/runtime/messaging/messaging-build-applier-integrity.test.ts";
      expect(resolveVitestWatchTests(file)).toContain(proof);
      expect(resolveVitestWatchTests(path.resolve(file))).toContain(proof);
      expect(resolveVitestWatchTests(`agents/hermes/${file}`)).not.toContain(proof);
    },
  );

  it("leaves unrelated YAML, shell, Python, and workflow files alone (#6692)", () => {
    expect(triggeredBy("notes/example.yaml")).toEqual([]);
    expect(triggeredBy("scripts/unrelated.py")).toEqual([]);
    expect(triggeredBy("test/e2e/lib/unrelated.sh")).toEqual([]);
    expect(triggeredBy("agents/hermes/hermes-wrapper.py")).toEqual([]);
  });

  it.each([
    "test/e2e/lib/openclaw-owner-diagnostic.py",
    "test/e2e/support/openclaw-owner-diagnostic-cases.py",
  ])("maps owner diagnostic Python input to its behavior tests: %s", (input) => {
    expect(triggeredBy(input)).toEqual(["test/e2e/support/openclaw-owner-diagnostic.test.ts"]);
  });

  it("normalizes Windows-style paths before matching (#6692)", () => {
    expect(
      resolveVitestWatchTests("C:\\workspace\\NemoClaw\\scripts\\e2e\\sanitize-trace-timing.py"),
    ).toEqual([
      "test/e2e/support/e2e-scorecard.test.ts",
      "test/e2e/support/sanitize-trace-timing.test.ts",
    ]);
  });
});
