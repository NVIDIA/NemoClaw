// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..").replaceAll("\\", "/");

export type VitestWatchTriggerPattern = {
  pattern: RegExp;
  testsToRun: (file: string, match: RegExpMatchArray) => string[];
};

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

function runTests(...tests: string[]): () => string[] {
  return () => [...tests];
}

export const vitestWatchTriggerPatterns: VitestWatchTriggerPattern[] = [
  {
    pattern: /(?:^|\/)test\/fixtures\/promzard-4\.0\.0\.txt$/,
    testsToRun: runTests(
      "test/install/patch-bundled-npm-promzard.test.ts",
      "test/automation/releases/reviewed-npm-promzard-policy.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)ci\/npm-audit-exceptions(?:-tar8)?\.json$/,
    testsToRun: runTests(
      "test/automation/releases/reviewed-npm-audit.test.ts",
      "test/automation/releases/reviewed-npm-promzard-policy.test.ts",
      "test/automation/releases/reviewed-replacement-audit-policy.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)scripts\/lib\/install-openclaw-migration-runtimes\.sh$/,
    testsToRun: runTests("test/agents/openclaw/openclaw-lifecycle-policy.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/actions\/setup-reviewed-npm\//,
    testsToRun: runTests(
      "test/repository/reviewed-npm-runner-setup.test.ts",
      "test/repository/github-actions-node-npm-invariant.test.ts",
      "test/automation/releases/reviewed-npm-bootstrap.test.ts",
      "test/automation/releases/reviewed-npm-audit-handoff.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/candidate-(?:upgrade-admission|review-signal)\.yaml$/,
    testsToRun: runTests(
      "test/automation/pull-requests/candidate-upgrade-admission-workflow.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/pr-self-hosted\.yaml$/,
    testsToRun: runTests("test/e2e/support/pr-self-hosted-llama-selector.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/native-runtime-qualification-collector\.yaml$/,
    testsToRun: runTests(
      "test/e2e/support/native-runtime-qualification-collector-workflow.test.ts",
    ),
  },
  {
    pattern:
      /(?:^|\/)scripts\/lib\/(?:validate-managed-archive\.py|patch-openclaw-backup-archive\.mts)$/,
    testsToRun: runTests(
      "test/agents/openclaw/openclaw-backup-archive.test.ts",
      "test/agents/openclaw/managed-archive-ingress.test.ts",
      "test/agents/openclaw/openclaw-real-patched-dist-harness.test.ts",
    ),
  },
  {
    pattern:
      /(?:^|\/)test\/(?:support\/openclaw-backup-archive-proof\.mts|helpers\/(?:archive-proof-npm\.mts|managed-(?:npm|worker|bootstrap|file|embedded)-archive-proof\.mts))$/,
    testsToRun: runTests("test/agents/openclaw/openclaw-real-patched-dist-harness.test.ts"),
  },
  {
    pattern:
      /(?:^|\/)test\/e2e\/fixtures\/provider-profiles\/nemoclaw-e2e-(?:extra-provider|switchyard-peer)-v1\.yaml$/,
    testsToRun: runTests("test/e2e/support/gateway-extra-provider-profile.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.agents\/skills\/nemoclaw-maintainer-security-code-review\/SKILL\.md$/,
    testsToRun: runTests("test/security/security-review-paths.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/pr\.yaml$/,
    testsToRun: runTests(
      "test/automation/pull-requests/pr-workflow-contract.test.ts",
      "test/automation/pull-requests/pr-sdk-artifact-selection.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)scripts\/install-openshell\.sh$/,
    testsToRun: runTests(
      "test/installer-integration/install-openshell-version-check.test.ts",
      "test/installer-integration/install-openshell-retained-state-size.test.ts",
      "test/installer-integration/install-openshell-version-pin.test.ts",
      "test/installer-integration/install-openshell-directory-safety.test.ts",
      "test/install/installer-directory-bsd-stat.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)scripts\/install\.sh$/,
    testsToRun: runTests("test/install/installer-directory-bsd-stat.test.ts"),
  },
  {
    pattern: /(?:^|\/)schemas\/network-policy\.schema\.json$/,
    testsToRun: runTests("test/onboarding/validate-config-schemas.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.agents\/skills\/nemoclaw-maintainer-e2e\/references\/manual-pr\.md$/,
    testsToRun: runTests("test/repository/manual-pr-dispatch-checkpoint.test.ts"),
  },
  {
    pattern: /(?:^|\/)tools\/e2e\/protected-openshell-filesystem\.py$/,
    testsToRun: runTests(
      "test/e2e/support/protected-openshell-filesystem.test.ts",
      "test/e2e/support/protected-openshell-workspace.test.ts",
    ),
  },
  {
    pattern:
      /(?:^|\/)test\/e2e\/(?:lib\/openclaw-owner-diagnostic|support\/openclaw-owner-diagnostic-cases)\.py$/,
    testsToRun: runTests("test/e2e/support/openclaw-owner-diagnostic.test.ts"),
  },
  {
    pattern: /(?:^|\/)test\/e2e\/lib\/issue-4462-admin-request-selector\.py$/,
    testsToRun: runTests(
      "test/security/admin-approval-helper.test.ts",
      "test/e2e/support/issue-4462-gateway-snapshot.test.ts",
      "test/e2e/support/managed-image-activation-diagnostics.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)scripts\/lib\/openclaw-gateway-owner\.mts$/,
    testsToRun: runTests("src/lib/onboard/managed-startup/provider-root-apply.test.ts"),
  },
  {
    pattern: /(?:^|\/)scripts\/lib\/openclaw_pairing_state\.py$/,
    testsToRun: runTests(
      "src/lib/actions/sandbox/auto-pair-approval-sqlite.test.ts",
      "src/lib/actions/sandbox/launch-readiness/openclaw-pairing-qualification.test.ts",
      "src/lib/onboard/managed-startup/provider-root-apply.test.ts",
      "test/agents/openclaw/runtime/nemoclaw-start-auto-pair-sqlite.test.ts",
      "test/e2e/support/issue-4462-gateway-snapshot.test.ts",
      "test/e2e/support/managed-image-activation-diagnostics.test.ts",
      "test/runtime/sandbox/sandbox-build-context.test.ts",
      "test/runtime/sandbox/sandbox-provisioning-helper-permissions.test.ts",
      "test/security/admin-approval-helper.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)Dockerfile(?:\.base)?$/,
    testsToRun: (file) => {
      const relative = file.startsWith(`${REPO_ROOT}/`) ? file.slice(REPO_ROOT.length + 1) : file;
      return /^Dockerfile(?:\.base)?$/.test(relative)
        ? ["test/runtime/messaging/messaging-build-applier-integrity.test.ts"]
        : [];
    },
  },
  {
    pattern:
      /(?:^|\/)agents\/langchain-deepagents-code\/(?:requirements\.(?:in|lock)|dependency-overrides\.in|Dockerfile(?:\.base)?|patch-dependency-compatibility\.py|validate-runtime-contract\.py|validate-nemotron-ultra-profile\.py|profile-plugin\/.*)$/,
    testsToRun: runTests(
      "test/agents/deepagents/langchain-deepagents-code-image.test.ts",
      "test/agents/deepagents/dcode-base-image-workflow.test.ts",
      "test/agents/deepagents/langchain-deepagents-code-nemotron-profile-plugin.test.ts",
    ),
  },
  {
    pattern:
      /(?:^|\/)agents\/langchain-deepagents-code\/(?:patch-managed-deepagents-code\.py|dcode-wrapper\.sh|dcode-launcher\.sh|start\.sh)$/,
    testsToRun: runTests(
      "test/agents/deepagents/langchain-deepagents-code-managed-entrypoints.test.ts",
      "test/agents/deepagents/langchain-deepagents-code-dotenv-reload.test.ts",
      "test/agents/deepagents/langchain-deepagents-code-headless-runtime.test.ts",
      "test/agents/deepagents/langchain-deepagents-code-nemotron-profile-plugin.test.ts",
      "test/agents/deepagents/dcode-non-interactive-json.test.ts",
      "test/agents/deepagents/langchain-deepagents-code-image.test.ts",
    ),
  },
  {
    pattern:
      /(?:^|\/)(?:agents\/langchain-deepagents-code\/dcode-session-supervisor\.py|test\/agents\/deepagents\/dcode-session-supervisor\.fixture\.py)$/,
    testsToRun: runTests(
      "test/agents/deepagents/dcode-session-supervisor.test.ts",
      "test/agents/deepagents/langchain-deepagents-code-image.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)test\/process-recovery\/sandbox-exec-deadline\.fixture\.py$/,
    testsToRun: runTests("test/process-recovery/sandbox-exec-deadline.test.ts"),
  },
  {
    pattern:
      /(?:^|\/)agents\/langchain-deepagents-code\/(?:patch-shell-cancellation\.py|Dockerfile)$/,
    testsToRun: runTests(
      "test/agents/deepagents/dcode-shell-cancellation.test.ts",
      "test/agents/deepagents/langchain-deepagents-code-image.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)test\/e2e\/fixtures\/discord-enrollment-preload\.mts$/,
    testsToRun: runTests("test/e2e/support/discord-enrollment-child.test.ts"),
  },
  {
    pattern:
      /(?:^|\/)(?:scripts\/generate-openclaw-config\.mts|agents\/hermes\/(?:generate-config\.ts|config\/[^/]+\.ts|managed_policy\.py))$/,
    testsToRun: runTests("test/generation/providerless-agent-config.test.ts"),
  },

  {
    pattern: /(?:^|\/)(?:scripts\/checks\/read-only-fixer\.py|\.pre-commit-config\.yaml)$/,
    testsToRun: runTests(
      "test/repository/publication-validation.test.ts",
      "test/repository/checks-runner.test.ts",
    ),
  },
  {
    pattern:
      /(?:^|\/)(?:oxlint\.config\.ts|oxc\.ignore-patterns\.ts|tsconfig(?:\.cli)?\.json|nemoclaw\/tsconfig(?:\.test)?\.json|\.pre-commit-config\.yaml)$/,
    testsToRun: runTests(
      "test/automation/lint/config-export-complexity.test.ts",
      "test/automation/lint/adapters.test.ts",
      "test/automation/lint/plugin.test.ts",
      "test/automation/lint/correctness.test.ts",
    ),
  },
  {
    pattern:
      /(?:^|\/)(?:oxfmt\.config\.ts|oxc\.ignore-patterns\.ts|package\.json|\.pre-commit-config\.yaml)$/,
    testsToRun: runTests("test/automation/lint/source-formatting.test.ts"),
  },
  {
    pattern: /(?:^|\/)scripts\/lib\/sandbox-init\.sh$/,
    testsToRun: runTests("test/runtime/sandbox/sandbox-init.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/pr\.ya?ml$/,
    testsToRun: runTests("test/automation/pull-requests/pr-workflow-contract.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/,
    testsToRun: runTests("test/repository/github-actions-workflow-names.test.ts"),
  },
  {
    pattern: /(?:^|\/)test\/helpers\/(?:onboard-fixture-contract\.json|onboard-script-mocks\.cjs)$/,
    testsToRun: runTests(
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
    ),
  },
  {
    pattern: /(?:^|\/)docs\/reference\/troubleshooting\.mdx$/,
    testsToRun: runTests("test/runtime/policy/policy-finality-docs.test.ts"),
  },
  {
    pattern:
      /(?:^|\/)(?:\.github\/workflows\/release-daily-brev-image\.yaml|scripts\/release-daily-brev-image\.sh)$/,
    testsToRun: runTests("test/automation/releases/release-daily-brev-image.test.ts"),
  },
  {
    pattern:
      /(?:^|\/)(?:\.github\/workflows\/release-lkg-brev-image\.yaml|scripts\/release-lkg-brev-image\.sh)$/,
    testsToRun: runTests("test/automation/releases/release-lkg-brev-image.test.ts"),
  },
  {
    pattern: /(?:^|\/)tools\/e2e\/brev-launchable-e2e\.sh$/,
    testsToRun: runTests(
      "test/e2e-runtime/brev-launchable-e2e.test.ts",
      "test/e2e-runtime/brev-launchable-gateway-diagnostics.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)managed-inference\/(?:models|presets|recipes|schemas)\/[^/]+\.(?:json|yaml)$/,
    testsToRun: runTests(
      "src/lib/inference/serving/catalog.test.ts",
      "src/lib/inference/serving/resolver.test.ts",
      "test/inference/managed/managed-inference-catalog-compiler.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)\.github\/actions\/resolve-hermes-base-image\/action\.yaml$/,
    testsToRun: runTests("test/platform/images/base-image-resolver-helper.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/actions\/resolve-reviewed-hermes-platform\/action\.yaml$/,
    testsToRun: runTests(
      "test/agents/hermes/reviewed-hermes-platform-action.test.ts",
      "test/platform/images/protected-managed-image-contract.test.ts",
      "test/e2e/support/managed-image-protected-runtime-workflow.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/managed-images\.yaml$/,
    testsToRun: runTests("test/inference/managed/hermes-policy-cleanup-workflow.test.ts"),
  },
  {
    pattern:
      /(?:^|\/)(?:agents\/hermes\/(?:managed-startup-image-runtime\.bundle|managed-startup-filesystem\.ts|build-managed-startup-runtime\.ts)|src\/lib\/onboard\/managed-startup\/image-runtime\.ts|tools\/mcp-tool-discovery-runtime\/managed-startup-direct-entry\.ts)$/,
    testsToRun: runTests(
      "test/agents/hermes/managed-startup-runtime.test.ts",
      "src/lib/onboard/experimental/hermes-portable-build-context.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/Dockerfile\.base$/,
    testsToRun: runTests(
      "test/agents/hermes/hermes-share-mount-deps.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/runtime/sandbox/sandbox-provisioning.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)scripts\/security\/build-pip-security-packages\.py$/,
    testsToRun: runTests("test/install/pip-security-packages.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/install-switchyard\.py$/,
    testsToRun: runTests("test/agents/hermes/hermes-switchyard-package.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/(?:qualify-switchyard-judge\.py|start\.sh)$/,
    testsToRun: runTests("test/agents/hermes/hermes-switchyard-judge-preflight.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/switchyard-preflight\.py$/,
    testsToRun: runTests("test/agents/hermes/hermes-switchyard-preflight.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/plugin\/(?:switchyard_events\.py|__init__\.py)$/,
    testsToRun: runTests(
      "test/agents/hermes/hermes-switchyard-events.test.ts",
      "test/agents/hermes/hermes-plugin-handlers.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/image-build-probes\.py$/,
    testsToRun: runTests("test/agents/hermes/hermes-image-build-probes.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/patch-onboarding-state\.py$/,
    testsToRun: runTests(
      "test/agents/hermes/hermes-onboarding-state.test.ts",
      "test/agents/hermes/hermes-image-build-probes.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/messaging-constraints\.py$/,
    testsToRun: runTests(
      "src/lib/onboard/experimental/hermes-portable-build-context.test.ts",
      "test/runtime/messaging/hermes-messaging-package-constraints.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)src\/lib\/messaging\/applier\/build\/messaging-build-applier\.mts$/,
    testsToRun: runTests("test/runtime/messaging/hermes-messaging-package-constraints.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/patch-agent-home\.py$/,
    testsToRun: runTests("test/agents/hermes/hermes-agent-home-patch.test.ts"),
  },
  {
    pattern:
      /(?:^|\/)agents\/hermes\/(?:patch-dashboard-action-polling\.py|(?:build-)?dashboard-restart-observer\.(?:ts|bundle))$/,
    testsToRun: runTests("test/agents/hermes/hermes-dashboard-action-polling.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/patch-cron-restore-drain\.py$/,
    testsToRun: runTests("test/agents/hermes/hermes-cron-restore-drain-patch.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/patch-external-supervisor-recovery\.py$/,
    testsToRun: runTests("test/agents/hermes/hermes-external-supervisor-recovery-patch.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/patch-external-supervisor-restart\.py$/,
    testsToRun: runTests("test/agents/hermes/hermes-external-supervisor-restart-patch.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/patch-mcp-http-proxy\.py$/,
    testsToRun: runTests("test/agents/hermes/hermes-mcp-http-proxy-patch.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/patch-session-list-preview\.py$/,
    testsToRun: runTests("test/agents/hermes/hermes-session-list-preview-patch.test.ts"),
  },
  {
    pattern: /(?:^|\/)(agents\/(?:hermes|langchain-deepagents-code)\/)?Dockerfile$/,
    testsToRun: (_file, match) => {
      if (match[1] === "agents/hermes/") {
        return [
          "test/generation/providerless-agent-config.test.ts",
          "test/agents/hermes/hermes-image-build-probes.test.ts",
          "src/lib/onboard/experimental/hermes-portable-build-context.test.ts",
          "src/lib/onboard/managed-startup-profile.test.ts",
          "test/agents/hermes/hermes-mcp-runtime-capability.test.ts",
          "test/mcp/mcp-tool-discovery-image-contract.test.ts",
        ];
      }
      return match[1]
        ? [
            "src/lib/onboard/managed-startup-profile.test.ts",
            "test/mcp/mcp-tool-discovery-image-contract.test.ts",
          ]
        : [
            "test/generation/providerless-agent-config.test.ts",
            "test/networking/dashboard-remote-bind-lifecycle.test.ts",
            "src/lib/onboard/managed-startup-profile.test.ts",
            "src/lib/sandbox/optimized-build-context-copy-sources.test.ts",
            "test/mcp/mcp-tool-discovery-image-contract.test.ts",
          ];
    },
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/policy-additions\.yaml$/,
    testsToRun: runTests(
      "src/lib/onboard/initial-policy-real-policy.test.ts",
      "src/lib/onboard/initial-policy.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)src\/lib\/messaging\/channels\/[^/]+\/policy\/(?:hermes|openclaw)\.yaml$/,
    testsToRun: runTests("src/lib/messaging/channels/policy.test.ts"),
  },
  {
    pattern: /(?:^|\/)nemoclaw-blueprint\/policies\/presets\/local-inference\.yaml$/,
    testsToRun: runTests(
      "src/lib/onboard/inference-providers/compatible-endpoint-gateway-route.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)nemoclaw-blueprint\/policies\/presets\/local-memory\.yaml$/,
    testsToRun: runTests("test/onboarding/effective-policy-contracts.test.ts"),
  },
  {
    pattern: /(?:^|\/)nemoclaw-blueprint\/policies\/presets\/nous-browser\.yaml$/,
    testsToRun: runTests("test/onboarding/effective-policy-contracts.test.ts"),
  },
  {
    pattern: /(?:^|\/)nemoclaw-blueprint\/policies\/presets\/claude-code\.yaml$/,
    testsToRun: runTests("test/onboarding/effective-policy-contracts.test.ts"),
  },
  {
    pattern:
      /(?:^|\/)(?:agents\/hermes\/(?:snapshot-maintenance\.py|start\.sh)|test\/agents\/hermes\/hermes-snapshot-maintenance\.fixture\.py)$/,
    testsToRun: runTests("test/agents/hermes/hermes-snapshot-maintenance.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/runtime-config-guard\.py$/,
    testsToRun: runTests(
      "src/lib/actions/sandbox/gateway-restart-hermes-drift.test.ts",
      "test/agents/hermes/hermes-runtime-config-guard.test.ts",
      "test/agents/hermes/hermes-capability-free-supervisor.test.ts",
      "test/agents/hermes/hermes-restart-config-seal-write-lock.test.ts",
      "test/agents/hermes/hermes-nvidia-restore-validation.test.ts",
      "test/agents/hermes/hermes-snapshot-integrity.test.ts",
      "test/state/snapshot-hermes-integrity.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)test\/agents\/hermes\/hermes-snapshot-integrity\.fixture\.py$/,
    testsToRun: runTests(
      "test/agents/hermes/hermes-snapshot-integrity.test.ts",
      "test/state/snapshot-hermes-integrity.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)scripts\/lib\/refresh-openclaw-wechat-placeholder\.py$/,
    testsToRun: runTests("test/agents/openclaw/runtime/nemoclaw-start-wechat-placeholder.test.ts"),
  },
  {
    pattern: /(?:^|\/)agents\/hermes\/mcp-config-transaction\.py$/,
    testsToRun: runTests(
      "src/lib/actions/sandbox/gateway-restart-hermes-drift.test.ts",
      "test/agents/hermes/hermes-mcp-credential-revision.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)test\/e2e\/lib\/ci-compatible-inference\.sh$/,
    testsToRun: runTests("test/e2e/support/hosted-inference.test.ts"),
  },
  {
    pattern:
      /(?:^|\/)nemoclaw\/(?:src\/shared\/openshell-policy-boundary\.cts|tsconfig\.shared\.json)$/,
    testsToRun: runTests("test/e2e/support/hermes-discord-policy-binding.test.ts"),
  },
  {
    pattern: /(?:^|\/)scripts\/setup-jetson\.sh$/,
    testsToRun: runTests("test/install/setup-jetson.test.ts"),
  },
  {
    pattern: /(?:^|\/)scripts\/backup-workspace\.sh$/,
    testsToRun: runTests("test/scripts/backup-workspace.test.ts"),
  },
  {
    pattern: /(?:^|\/)tools\/e2e\/contracts\/v3\/dgx-station-dispatch\.json$/,
    testsToRun: runTests(
      "test/e2e/support/dispatch-client.test.ts",
      "test/e2e/support/dgx-station-dispatch.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/base-image\.yaml$/,
    testsToRun: runTests(
      "test/inference/managed/managed-base-image-contract.test.ts",
      "test/inference/managed/managed-image-mcp-bridge-publication.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/agents/deepagents/dcode-base-image-workflow.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)scripts\/export-managed-base-image-contract\.sh$/,
    testsToRun: runTests(
      "test/inference/managed/managed-base-image-contract.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/agents/deepagents/dcode-base-image-workflow.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/managed-images\.yaml$/,
    testsToRun: runTests(
      "test/inference/managed/managed-image-discord-workflow-boundary.test.ts",
      "test/e2e/support/managed-podman-docker-guard.test.ts",
      "test/inference/managed/managed-image-mcp-bridge-publication.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/inference/managed/managed-image-publication-promotion.test.ts",
      "test/e2e-runtime/pull-public-exact-digest.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)test\/e2e\/live\/managed-image-activation-e2e-helpers\.ts$/,
    testsToRun: runTests("test/inference/managed/managed-image-publication-workflow.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/actions\/build-base-image-platform\/action\.yaml$/,
    testsToRun: runTests(
      "test/agents/deepagents/dcode-base-image-workflow.test.ts",
      "test/agents/openclaw/openclaw-dependency-review.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)\.github\/actions\/publish-base-image-manifest\//,
    testsToRun: runTests(
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/platform/images/publish-base-image-manifest.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/base-image-platform\.yaml$/,
    testsToRun: runTests(
      "test/agents/deepagents/dcode-base-image-workflow.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/install/perl-critical-cve-remediation.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)scripts\/checks\/validate-managed-base-index\.sh$/,
    testsToRun: runTests("test/inference/managed/validate-managed-base-index.test.ts"),
  },
  {
    pattern: /(?:^|\/)scripts\/checks\/download-hermes-source-archive[.]sh$/,
    testsToRun: runTests(
      "test/agents/hermes/hermes-share-mount-deps.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)scripts\/checks\/retry-docker-imagetools-inspect\.sh$/,
    testsToRun: runTests(
      "test/platform/images/retry-docker-imagetools-inspect.test.ts",
      "test/inference/managed/validate-managed-base-index.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
      "test/agents/deepagents/dcode-base-image-workflow.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)scripts\/checks\/inspect-published-manifest-raw\.sh$/,
    testsToRun: runTests(
      "test/platform/images/inspect-published-manifest-raw.test.ts",
      "test/inference/managed/managed-image-publication-promotion.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)scripts\/checks\/pull-public-exact-digest\.sh$/,
    testsToRun: runTests(
      "test/e2e-runtime/pull-public-exact-digest.test.ts",
      "test/inference/managed/managed-image-publication-workflow.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)scripts\/e2e\/sanitize-trace-timing\.py$/,
    testsToRun: runTests(
      "test/e2e/support/e2e-scorecard.test.ts",
      "test/e2e/support/sanitize-trace-timing.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)test\/e2e\/manifests\/[^/]+\.yaml$/,
    testsToRun: runTests("test/e2e/support/e2e-manifests.test.ts"),
  },
  {
    pattern:
      /(?:^|\/)(?:\.github\/workflows\/e2e(?:-public-fixture-consumer)?\.yaml|tools\/e2e\/public-fixture-consumer-workflow\.mts)$/,
    testsToRun: runTests(
      ...E2E_WORKFLOW_CONTRACTS,
      "test/e2e/support/openshell-sdk-install.test.ts",
      "test/e2e/support/public-fixture-consumer-workflow.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/e2e-standard-profile\.yaml$/,
    testsToRun: runTests(
      "test/e2e/support/standard-profile-workflow-boundary.test.ts",
      "test/e2e/support/openshell-sdk-install.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/portable-profile-e2e\.yaml$/,
    testsToRun: runTests(
      "test/e2e/support/portable-profile-rootless-runtime-workflow.test.ts",
      "test/e2e/support/portable-profile-systemctl-shim.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)test\/e2e\/live\/portable-profile-rootless-linux\.test\.ts$/,
    testsToRun: runTests("test/e2e/support/portable-profile-rootless-runtime-workflow.test.ts"),
  },
  {
    pattern: /(?:^|\/)test\/e2e\/fixtures\/portable-profile-systemctl-shim\.sh$/,
    testsToRun: runTests("test/e2e/support/portable-profile-systemctl-shim.test.ts"),
  },
  {
    pattern:
      /(?:^|\/)\.github\/(?:actions\/docker-auth-(?:cleanup|setup)\/action\.yaml|scripts\/docker-auth-(?:cleanup|setup)\.sh)$/,
    testsToRun: runTests("test/e2e/support/dockerhub-auth-workflow-boundary.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/docs-publish-(?:staging|public)\.yaml$/,
    testsToRun: runTests("test/generation/docs-publish-staging-workflow.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/code-scanning\.yaml$/,
    testsToRun: runTests("test/repository/code-scanning-workflow.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/label-v1-prs\.yaml$/,
    testsToRun: runTests("test/automation/pull-requests/label-v1-prs-workflow.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/(?:pr-limits\.json|workflows\/pr-limit\.yaml)$/,
    testsToRun: runTests("test/automation/pull-requests/pr-limit-workflow.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/pr-merge-conflict-fixer\.yaml$/,
    testsToRun: runTests(
      "test/automation/pull-requests/pr-merge-conflict-fixer-workflow-boundary.test.ts",
    ),
  },
  {
    pattern:
      /(?:^|\/)(?:\.github\/workflows\/post-merge-docs\.yaml|test\/helpers\/post-merge-docs-fixtures\.ts|tools\/post-merge-docs\/(?:review-policy\.yaml|[^/]+\.mts))$/,
    testsToRun: runTests(
      "test/generation/post-merge-docs.test.ts",
      "test/generation/post-merge-docs-v1.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/pr-review-advisor\.yaml$/,
    testsToRun: runTests("test/e2e/support/pr-review-advisor-workflow-boundary.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/pr-review-coordinator-shadow-sample\.yaml$/,
    testsToRun: runTests(
      "test/automation/pull-requests/pr-review-coordinator-shadow-sample-workflow.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)tools\/pr-review-advisor\/openshell-policy\.yaml$/,
    testsToRun: runTests("test/automation/pull-requests/pr-review-advisor-openshell.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/e2e-main-retry\.yaml$/,
    testsToRun: runTests("test/e2e/support/main-run-retry.test.ts"),
  },
  {
    pattern: /(?:^|\/)\.github\/workflows\/(?:hosted-runner-recovery|platform-vitest-main)\.yaml$/,
    testsToRun: runTests("test/automation/pull-requests/hosted-runner-recovery-workflow.test.ts"),
  },
  {
    pattern:
      /(?:^|\/)(?:\.github\/workflows\/platform-vitest-main\.yaml|tools\/wsl\/ci-helper\.ps1)$/,
    testsToRun: runTests(
      "test/automation/e2e/platform-vitest-main-workflow.test.ts",
      "test/automation/e2e/wsl-ci-helper.test.ts",
    ),
  },
  {
    pattern: /(?:^|\/)ci\/platform-vitest-macos-requirements\.lock$/,
    testsToRun: runTests("test/automation/e2e/platform-vitest-main-workflow.test.ts"),
  },
  {
    pattern: /(?:^|\/)tools\/e2e\/full-e2e-timeout-contract\.mts$/,
    testsToRun: runTests(
      "test/automation/e2e/e2e-recommendations.test.ts",
      "test/automation/e2e/platform-vitest-main-workflow.test.ts",
      "test/e2e/support/portable-profile-rootless-runtime-workflow.test.ts",
      "test/e2e/support/security-posture-workflow-boundary.test.ts",
    ),
  },
  {
    pattern:
      /(?:^|\/)\.agents\/skills\/(?:nemoclaw-maintainer-cut-release-tag\/(?:SKILL\.md|references\/cut-and-follow-through\.md)|nemoclaw-maintainer-evening\/SKILL\.md|nemoclaw-maintainer-release-notes\/SKILL\.md|nemoclaw-maintainer-policies\/references\/release-train\.md)$/,
    testsToRun: runTests("test/automation/releases/release-post-tag-follow-through.test.ts"),
  },
];
export function resolveVitestWatchTests(file: string): string[] {
  const normalized = file.replaceAll("\\", "/");
  const tests = new Set<string>();
  for (const trigger of vitestWatchTriggerPatterns) {
    const match = trigger.pattern.exec(normalized);
    if (!match) continue;
    for (const test of trigger.testsToRun(normalized, match)) tests.add(test);
  }
  return [...tests];
}
