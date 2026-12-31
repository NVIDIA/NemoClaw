// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openRegularFileNoFollow } from "../adapters/fs/regular-file";

export const SANDBOX_BUILD_CONTEXT_PREFIX = "nemoclaw-build-";
export type SandboxBuildContextOrigin = "custom" | "generated";

export interface StagedBuildContext {
  buildCtx: string;
  stagedDockerfile: string;
}

export interface BuildContextStats {
  fileCount: number;
  totalBytes: number;
}

type BuildContextStatsFilter = (entryPath: string) => boolean;

const MAX_REVIEWED_RUNTIME_ARTIFACT_BYTES = 8 * 1024 * 1024;

function createBuildContextDir(tmpDir: string = os.tmpdir()): string {
  return fs.mkdtempSync(path.join(tmpDir, SANDBOX_BUILD_CONTEXT_PREFIX));
}

function normalizeReadModesForDockerCopy(rootDir: string): void {
  const stat = fs.lstatSync(rootDir);
  if (stat.isDirectory()) {
    fs.chmodSync(rootDir, (stat.mode & 0o777 & ~0o022) | 0o555);
    for (const entry of fs.readdirSync(rootDir)) {
      normalizeReadModesForDockerCopy(path.join(rootDir, entry));
    }
    return;
  }

  if (stat.isFile()) {
    const mode = stat.mode & 0o777;
    fs.chmodSync(rootDir, (mode & ~0o022) | 0o444 | (mode & 0o111 ? 0o111 : 0));
  }
}

function copyReviewedRegularFileSync(
  sourceRoot: string,
  relativePath: string,
  target: string,
): void {
  const source = path.join(sourceRoot, relativePath);
  const opened = openRegularFileNoFollow(source);
  try {
    const bytes = opened.readBytes(MAX_REVIEWED_RUNTIME_ARTIFACT_BYTES);
    const resolvedRoot = fs.realpathSync(sourceRoot);
    const resolvedSource = fs.realpathSync(source);
    if (path.relative(resolvedRoot, resolvedSource) !== path.normalize(relativePath)) {
      throw new Error(`reviewed runtime artifact escapes its source directory: ${source}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: "wx", mode: 0o644 });
  } finally {
    opened.close();
  }
}

function stageOpenClawRuntimeGraphs(rootDir: string, buildCtx: string): void {
  const sourceAgentDir = path.join(rootDir, "agents", "openclaw");
  const stagedAgentDir = path.join(buildCtx, "agents", "openclaw");
  fs.mkdirSync(stagedAgentDir, { recursive: true });
  for (const runtimeName of [
    "managed-image-messaging-runtime",
    "mcporter-runtime",
    "openclaw-runtime",
    "openclaw-migration-2026.9.5-runtime",
    "openclaw-migration-2026.9.7-runtime",
    "wechat-runtime",
  ]) {
    const sourceDir = path.join(sourceAgentDir, runtimeName);
    const stagedDir = path.join(stagedAgentDir, runtimeName);
    fs.mkdirSync(stagedDir, { recursive: true });
    for (const fileName of ["package.json", "package-lock.json"]) {
      fs.copyFileSync(path.join(sourceDir, fileName), path.join(stagedDir, fileName));
    }
  }
  fs.cpSync(
    path.join(sourceAgentDir, "managed-image-messaging-runtime", "npm-cache-seed"),
    path.join(stagedAgentDir, "managed-image-messaging-runtime", "npm-cache-seed"),
    { mode: fs.constants.COPYFILE_FICLONE, recursive: true },
  );
  normalizeReadModesForDockerCopy(path.join(buildCtx, "agents"));
}

function stageMcpToolDiscoveryRuntime(rootDir: string, buildCtx: string): void {
  const sourceDir = path.join(rootDir, "tools", "mcp-tool-discovery-runtime");
  const stagedDir = path.join(buildCtx, "tools", "mcp-tool-discovery-runtime");
  fs.mkdirSync(stagedDir, { recursive: true });
  for (const fileName of [
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "install-reviewed-runtime.sh",
    "npm-ci-locked.sh",
    "build-runtime.ts",
    "mcp-tool-discovery.ts",
    "streamable-http-client.test.ts",
    "tool-discovery-core.ts",
  ]) {
    fs.copyFileSync(path.join(sourceDir, fileName), path.join(stagedDir, fileName));
  }
  for (const seedDirectory of ["mcp-runtime-npm-cache-seed", "npm-cache-seed"]) {
    fs.cpSync(path.join(sourceDir, seedDirectory), path.join(stagedDir, seedDirectory), {
      mode: fs.constants.COPYFILE_FICLONE,
      recursive: true,
    });
  }
  for (const relativePath of [
    "managed-startup-direct-image-runtime.bundle",
    path.join("mcp-tool-discovery", "BUNDLED_PACKAGES.json"),
    path.join("mcp-tool-discovery", "THIRD_PARTY_LICENSES.txt"),
    path.join("mcp-tool-discovery", "mcp-tool-discovery.bundle"),
  ]) {
    const reviewedRuntimeDir = path.join(sourceDir, "reviewed-runtime-bundle");
    const target = path.join(stagedDir, "reviewed-runtime-bundle", relativePath);
    copyReviewedRegularFileSync(reviewedRuntimeDir, relativePath, target);
  }
  normalizeReadModesForDockerCopy(path.join(buildCtx, "tools"));
}

function stageManagedStartupRuntimeSources(rootDir: string, buildCtx: string): void {
  for (const relativePath of [
    "extra-agents-validation.ts",
    "inference-credential.ts",
    path.join("core", "json-types.ts"),
    path.join("core", "ports.ts"),
    path.join("core", "endpoint-url-safety.ts"),
    path.join("inference", "native-local", "agent-config.ts"),
    path.join("security", "credential-hash.ts"),
    path.join("state", "paths.ts"),
    path.join("state", "state-root.ts"),
  ]) {
    const source = path.join(rootDir, "src", "lib", relativePath);
    const target = path.join(buildCtx, "src", "lib", relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  fs.cpSync(
    path.join(rootDir, "src", "lib", "onboard", "managed-startup"),
    path.join(buildCtx, "src", "lib", "onboard", "managed-startup"),
    { recursive: true },
  );
}

function stageReviewedNpmAuditPolicy(rootDir: string, buildCtx: string): void {
  const stagedCiDir = path.join(buildCtx, "ci");
  fs.mkdirSync(stagedCiDir, { recursive: true });
  for (const fileName of ["npm-audit-exceptions.json", "reviewed-npm-audit.json"]) {
    fs.copyFileSync(path.join(rootDir, "ci", fileName), path.join(stagedCiDir, fileName));
  }
  normalizeReadModesForDockerCopy(stagedCiDir);
}

function stageSecurityInventorySources(rootDir: string, buildCtx: string): void {
  for (const relativePath of [
    "scripts/security/security-package-inventory.mts",
    "scripts/security/standalone-security-package-inventory.mts",
    "src/lib/sandbox-base-image/security-package-specs.ts",
  ]) {
    const target = path.join(buildCtx, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(rootDir, relativePath), target);
    fs.chmodSync(target, 0o644);
  }
  normalizeReadModesForDockerCopy(path.join(buildCtx, "scripts", "security"));
}

function stageNativeInferenceConfig(rootDir: string, buildCtx: string): void {
  const relativeDir = path.join("src", "lib", "inference", "native-provider");
  fs.mkdirSync(path.join(buildCtx, relativeDir), { recursive: true });
  for (const fileName of ["agent-config.ts", "catalog.ts"]) {
    fs.copyFileSync(
      path.join(rootDir, relativeDir, fileName),
      path.join(buildCtx, relativeDir, fileName),
    );
  }
}

function stageLegacySandboxBuildContext(
  rootDir: string,
  tmpDir: string = os.tmpdir(),
): StagedBuildContext {
  const buildCtx = createBuildContextDir(tmpDir);
  fs.copyFileSync(path.join(rootDir, "Dockerfile"), path.join(buildCtx, "Dockerfile"));
  fs.copyFileSync(
    path.join(rootDir, "tsconfig.runtime-preloads.json"),
    path.join(buildCtx, "tsconfig.runtime-preloads.json"),
  );
  stageReviewedNpmAuditPolicy(rootDir, buildCtx);
  stageOpenClawRuntimeGraphs(rootDir, buildCtx);
  stageMcpToolDiscoveryRuntime(rootDir, buildCtx);
  fs.cpSync(path.join(rootDir, "nemoclaw"), path.join(buildCtx, "nemoclaw"), {
    recursive: true,
  });
  fs.cpSync(path.join(rootDir, "nemoclaw-blueprint"), path.join(buildCtx, "nemoclaw-blueprint"), {
    recursive: true,
  });
  normalizeReadModesForDockerCopy(path.join(buildCtx, "nemoclaw-blueprint"));
  fs.cpSync(path.join(rootDir, "scripts"), path.join(buildCtx, "scripts"), {
    recursive: true,
  });
  normalizeReadModesForDockerCopy(path.join(buildCtx, "scripts"));
  fs.cpSync(
    path.join(rootDir, "src", "lib", "messaging"),
    path.join(buildCtx, "src", "lib", "messaging"),
    { recursive: true },
  );
  fs.copyFileSync(
    path.join(rootDir, "src", "lib", "tool-disclosure.ts"),
    path.join(buildCtx, "src", "lib", "tool-disclosure.ts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "src", "lib", "providerless-inference.ts"),
    path.join(buildCtx, "src", "lib", "providerless-inference.ts"),
  );
  stageNativeInferenceConfig(rootDir, buildCtx);
  stageManagedStartupRuntimeSources(rootDir, buildCtx);
  stageSecurityInventorySources(rootDir, buildCtx);
  normalizeReadModesForDockerCopy(path.join(buildCtx, "src"));
  fs.rmSync(path.join(buildCtx, "nemoclaw", "node_modules"), {
    recursive: true,
    force: true,
  });
  normalizeReadModesForDockerCopy(path.join(buildCtx, "nemoclaw"));

  return {
    buildCtx,
    stagedDockerfile: path.join(buildCtx, "Dockerfile"),
  };
}

function stageOptimizedSandboxBuildContext(
  rootDir: string,
  tmpDir: string = os.tmpdir(),
): StagedBuildContext {
  const buildCtx = createBuildContextDir(tmpDir);
  const stagedDockerfile = path.join(buildCtx, "Dockerfile");
  const sourceNemoclawDir = path.join(rootDir, "nemoclaw");
  const stagedNemoclawDir = path.join(buildCtx, "nemoclaw");
  const sourceBlueprintDir = path.join(rootDir, "nemoclaw-blueprint");
  const stagedBlueprintDir = path.join(buildCtx, "nemoclaw-blueprint");
  const stagedScriptsDir = path.join(buildCtx, "scripts");

  fs.copyFileSync(path.join(rootDir, "Dockerfile"), stagedDockerfile);
  fs.copyFileSync(
    path.join(rootDir, "tsconfig.runtime-preloads.json"),
    path.join(buildCtx, "tsconfig.runtime-preloads.json"),
  );
  stageOpenClawRuntimeGraphs(rootDir, buildCtx);
  stageMcpToolDiscoveryRuntime(rootDir, buildCtx);

  stageReviewedNpmAuditPolicy(rootDir, buildCtx);

  fs.mkdirSync(stagedNemoclawDir, { recursive: true });
  for (const fileName of [
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "openclaw.plugin.json",
  ]) {
    fs.copyFileSync(path.join(sourceNemoclawDir, fileName), path.join(stagedNemoclawDir, fileName));
  }
  fs.cpSync(path.join(sourceNemoclawDir, "src"), path.join(stagedNemoclawDir, "src"), {
    recursive: true,
  });
  normalizeReadModesForDockerCopy(stagedNemoclawDir);

  fs.mkdirSync(stagedBlueprintDir, { recursive: true });
  for (const fileName of ["blueprint.yaml", "private-networks.yaml"]) {
    fs.copyFileSync(
      path.join(sourceBlueprintDir, fileName),
      path.join(stagedBlueprintDir, fileName),
    );
  }
  fs.cpSync(path.join(sourceBlueprintDir, "policies"), path.join(stagedBlueprintDir, "policies"), {
    recursive: true,
  });
  fs.cpSync(path.join(sourceBlueprintDir, "scripts"), path.join(stagedBlueprintDir, "scripts"), {
    recursive: true,
  });
  fs.cpSync(
    path.join(sourceBlueprintDir, "openclaw-plugins"),
    path.join(stagedBlueprintDir, "openclaw-plugins"),
    {
      recursive: true,
    },
  );
  fs.cpSync(
    path.join(sourceBlueprintDir, "model-specific-setup"),
    path.join(stagedBlueprintDir, "model-specific-setup"),
    {
      recursive: true,
    },
  );
  fs.cpSync(
    path.join(sourceBlueprintDir, "provider-profiles"),
    path.join(stagedBlueprintDir, "provider-profiles"),
    { recursive: true },
  );
  normalizeReadModesForDockerCopy(stagedBlueprintDir);

  fs.mkdirSync(stagedScriptsDir, { recursive: true });
  fs.mkdirSync(path.join(stagedScriptsDir, "checks"), { recursive: true });
  fs.copyFileSync(
    path.join(rootDir, "scripts", "checks", "verify-openshell-policy-boundary-dependencies.mts"),
    path.join(stagedScriptsDir, "checks", "verify-openshell-policy-boundary-dependencies.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "checks", "materialize-locked-npm-cache-seed.mts"),
    path.join(stagedScriptsDir, "checks", "materialize-locked-npm-cache-seed.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "checks", "verify-managed-messaging-offline-install.mts"),
    path.join(stagedScriptsDir, "checks", "verify-managed-messaging-offline-install.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "nemoclaw-start.sh"),
    path.join(stagedScriptsDir, "nemoclaw-start.sh"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "managed-startup-hold.sh"),
    path.join(stagedScriptsDir, "managed-startup-hold.sh"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "openclaw-cli-wrapper.sh"),
    path.join(stagedScriptsDir, "openclaw-cli-wrapper.sh"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "codex-acp-wrapper.sh"),
    path.join(stagedScriptsDir, "codex-acp-wrapper.sh"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "generate-openclaw-config.mts"),
    path.join(stagedScriptsDir, "generate-openclaw-config.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "validate-openclaw-tool-search.mts"),
    path.join(stagedScriptsDir, "validate-openclaw-tool-search.mts"),
  );
  // Shared sandbox initialisation library sourced by the entrypoint (#2277)
  fs.mkdirSync(path.join(stagedScriptsDir, "lib"), { recursive: true });
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "sandbox-init.sh"),
    path.join(stagedScriptsDir, "lib", "sandbox-init.sh"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "corporate-ca-runtime.sh"),
    path.join(stagedScriptsDir, "lib", "corporate-ca-runtime.sh"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "entrypoint-env-wrapper.sh"),
    path.join(stagedScriptsDir, "lib", "entrypoint-env-wrapper.sh"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "sandbox-rlimits.sh"),
    path.join(stagedScriptsDir, "lib", "sandbox-rlimits.sh"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "openclaw_device_approval_policy.py"),
    path.join(stagedScriptsDir, "lib", "openclaw_device_approval_policy.py"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "openclaw_pairing_state.py"),
    path.join(stagedScriptsDir, "lib", "openclaw_pairing_state.py"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "refresh-openclaw-wechat-placeholder.py"),
    path.join(stagedScriptsDir, "lib", "refresh-openclaw-wechat-placeholder.py"),
  );
  for (const helper of ["migrate-legacy-layout.py", "prepare-codex-acp-state.py"]) {
    fs.copyFileSync(
      path.join(rootDir, "scripts", "lib", helper),
      path.join(stagedScriptsDir, "lib", helper),
    );
  }
  // Build-time messaging applier used by OpenClaw and Hermes Dockerfiles.
  fs.cpSync(
    path.join(rootDir, "src", "lib", "messaging"),
    path.join(buildCtx, "src", "lib", "messaging"),
    { recursive: true },
  );
  fs.copyFileSync(
    path.join(rootDir, "src", "lib", "tool-disclosure.ts"),
    path.join(buildCtx, "src", "lib", "tool-disclosure.ts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "src", "lib", "providerless-inference.ts"),
    path.join(buildCtx, "src", "lib", "providerless-inference.ts"),
  );
  stageNativeInferenceConfig(rootDir, buildCtx);
  stageManagedStartupRuntimeSources(rootDir, buildCtx);
  stageSecurityInventorySources(rootDir, buildCtx);
  normalizeReadModesForDockerCopy(path.join(buildCtx, "src"));
  fs.copyFileSync(
    path.join(rootDir, "scripts", "patch-openclaw-tool-catalog.mts"),
    path.join(stagedScriptsDir, "patch-openclaw-tool-catalog.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "patch-openclaw-native-network.mts"),
    path.join(stagedScriptsDir, "lib", "patch-openclaw-native-network.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "patch-openclaw-dependency-overrides.mts"),
    path.join(stagedScriptsDir, "lib", "patch-openclaw-dependency-overrides.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "patch-openclaw-npm12-pack-json.mts"),
    path.join(stagedScriptsDir, "lib", "patch-openclaw-npm12-pack-json.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "patch-openclaw-container-restart.mts"),
    path.join(stagedScriptsDir, "lib", "patch-openclaw-container-restart.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "patch-openclaw-worker-proxy.mts"),
    path.join(stagedScriptsDir, "lib", "patch-openclaw-worker-proxy.mts"),
  );
  fs.cpSync(
    path.join(rootDir, "scripts", "lib", "openclaw-backup"),
    path.join(stagedScriptsDir, "lib", "openclaw-backup"),
    { recursive: true },
  );
  for (const name of [
    "patch-openclaw-backup-archive.mts",
    "managed-archive.mts",
    "patch-npm-archive-ingress.mts",
    "managed-tar8.mts",
    "npm-tar8-migration.mts",
    "openclaw-tar8-backup-reader.mts",
    "openclaw-tar8-bootstrap.mts",
    "openclaw-tar8-library.mts",
    "openclaw-tar8-migration.mts",
    "openclaw-tar8-worker-reader.mts",
    "managed-worker-archive.mts",
    "managed-backup-archive.mts",
    "patch-openclaw-archive-ingress.mts",
    "validate-managed-archive.py",
    "openclaw-broker-session-probe.mts",
    "openclaw-command-session-cleanup.mts",
    "patch-openclaw-node-compile-cache.mts",
    "patch-openclaw-plugin-source-root.mts",
    "patch-openclaw-worker-archive.py",
    "patch-openclaw-worker-device-approval.mts",
    "openclaw-device-patch-payloads.mts",
    "openclaw-mcp-retry-payloads.mts",
    "patch-openclaw-worker-mcp-reliability.mts",
    "patch-openclaw-webhook-completion.mts",
  ]) {
    fs.copyFileSync(
      path.join(rootDir, "scripts", "lib", name),
      path.join(stagedScriptsDir, "lib", name),
    );
  }
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "patch-openclaw-explicit-proxy.mts"),
    path.join(stagedScriptsDir, "lib", "patch-openclaw-explicit-proxy.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "patch-openclaw-agent-message-input.mts"),
    path.join(stagedScriptsDir, "lib", "patch-openclaw-agent-message-input.mts"),
  );
  // Dockerfile copies this OpenClaw MCP patch into the optimized build context.
  fs.copyFileSync(
    path.join(rootDir, "scripts", "patch-openclaw-mcp-npx.mts"),
    path.join(stagedScriptsDir, "patch-openclaw-mcp-npx.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "patch-openclaw-mcp-reliability.mts"),
    path.join(stagedScriptsDir, "patch-openclaw-mcp-reliability.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "patch-openclaw-mcp-tools-list-timeout.mts"),
    path.join(stagedScriptsDir, "patch-openclaw-mcp-tools-list-timeout.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "patch-openclaw-issue-4434-diagnostics.mts"),
    path.join(stagedScriptsDir, "patch-openclaw-issue-4434-diagnostics.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "patch-openclaw-managed-transport-diagnostics.mts"),
    path.join(stagedScriptsDir, "patch-openclaw-managed-transport-diagnostics.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "patch-openclaw-device-self-approval.mts"),
    path.join(stagedScriptsDir, "patch-openclaw-device-self-approval.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "patch-openclaw-secondary-main-session-delete.mts"),
    path.join(stagedScriptsDir, "lib", "patch-openclaw-secondary-main-session-delete.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "extract-semver.sh"),
    path.join(stagedScriptsDir, "extract-semver.sh"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "patch-openclaw-shared-state-permissions.mts"),
    path.join(stagedScriptsDir, "patch-openclaw-shared-state-permissions.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "patch-bundled-npm-brace-expansion.mts"),
    path.join(stagedScriptsDir, "patch-bundled-npm-brace-expansion.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "patch-bundled-npm-tar.mts"),
    path.join(stagedScriptsDir, "patch-bundled-npm-tar.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "upgrade-bundled-npm.mts"),
    path.join(stagedScriptsDir, "upgrade-bundled-npm.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "verify-wechat-runtime-lock.mts"),
    path.join(stagedScriptsDir, "verify-wechat-runtime-lock.mts"),
  );
  fs.mkdirSync(path.join(stagedScriptsDir, "lib"), { recursive: true });
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "patch-bundled-npm-ip-address.mts"),
    path.join(stagedScriptsDir, "lib", "patch-bundled-npm-ip-address.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "patch-bundled-npm-undici.mts"),
    path.join(stagedScriptsDir, "lib", "patch-bundled-npm-undici.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "reviewed-npm-archive.mts"),
    path.join(stagedScriptsDir, "lib", "reviewed-npm-archive.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "verify-openclaw-official-plugin.mts"),
    path.join(stagedScriptsDir, "lib", "verify-openclaw-official-plugin.mts"),
  );
  for (const file of [
    "patch-bundled-npm-undici.mts",
    "patch-bundled-npm-promzard.mts",
    "remediate-openclaw-runtime-dependencies.mts",
    "install-openclaw-optional-plugins.sh",
    "install-openclaw-migration-runtimes.sh",
    "openclaw-legacy-session-admission.mts",
    "openclaw-gateway-owner.mts",
  ]) {
    fs.copyFileSync(
      path.join(rootDir, "scripts", "lib", file),
      path.join(stagedScriptsDir, "lib", file),
    );
  }
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "openclaw-legacy-migrations.mts"),
    path.join(stagedScriptsDir, "lib", "openclaw-legacy-migrations.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "reviewed-npm-identity.mts"),
    path.join(stagedScriptsDir, "lib", "reviewed-npm-identity.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "bundled-npm-package.mts"),
    path.join(stagedScriptsDir, "lib", "bundled-npm-package.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "seed-reviewed-npm-cache.mts"),
    path.join(stagedScriptsDir, "lib", "seed-reviewed-npm-cache.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "reviewed-npm-audit.mts"),
    path.join(stagedScriptsDir, "lib", "reviewed-npm-audit.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "openclaw-npm-remediation.mts"),
    path.join(stagedScriptsDir, "lib", "openclaw-npm-remediation.mts"),
  );
  fs.copyFileSync(
    path.join(rootDir, "scripts", "lib", "verify-mcporter-audit.sh"),
    path.join(stagedScriptsDir, "lib", "verify-mcporter-audit.sh"),
  );
  normalizeReadModesForDockerCopy(stagedScriptsDir);

  return { buildCtx, stagedDockerfile };
}

function collectBuildContextStats(
  dir: string,
  shouldInclude: BuildContextStatsFilter = () => true,
): BuildContextStats {
  let fileCount = 0;
  let totalBytes = 0;

  function walk(currentDir: string): void {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const entryPath = path.join(currentDir, entry.name);
      if (!shouldInclude(entryPath)) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(entryPath);
        continue;
      }
      if (entry.isFile()) {
        fileCount += 1;
        totalBytes += fs.statSync(entryPath).size;
      }
    }
  }

  walk(dir);
  return { fileCount, totalBytes };
}

export {
  collectBuildContextStats,
  normalizeReadModesForDockerCopy,
  stageLegacySandboxBuildContext,
  stageOptimizedSandboxBuildContext,
};
