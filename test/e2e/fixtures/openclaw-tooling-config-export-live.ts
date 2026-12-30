// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";

import {
  createCliOpenShellSandboxPolicyReader,
  createCliOpenShellSandboxPolicyWriter,
  namedOpenShellGateway,
  type OpenShellSandboxPolicyReader,
  type OpenShellSandboxPolicyWriter,
} from "../../../src/lib/adapters/openshell/sandbox-policy-cli.ts";
import { EXPORTED_SKILLS_MOUNT_TARGET } from "../../../src/lib/domain/config/export-document.ts";
import { V1_MIGRATION_WORKSPACE_FILES_URL } from "../../../src/lib/domain/config/export-omissions.ts";
import {
  deriveMcpBridgePolicyKey,
  deriveMcpBridgeProviderName,
} from "../../../src/lib/domain/mcp-credential-target.ts";
import { load } from "../../../src/lib/state/registry/persistence.ts";
import type { ArtifactSink } from "./artifacts.ts";
import type { CleanupRegistry } from "./cleanup.ts";
import { resultText, shellQuote } from "./clients/command.ts";
import type { HostCliClient } from "./clients/host.ts";
import { type SandboxClient, trustedSandboxShellScript } from "./clients/sandbox.ts";
import { expectedExportImageRef, type ReleasePinSource } from "./config-export-image-evidence.ts";
import { CLI_ENTRYPOINT, REPO_ROOT } from "./paths.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "../live/config-export/config-export-validation.ts";
import { redactString } from "./redaction.ts";

export const OPENCLAW_TOOLING_REMOTE_SERVER = "remote-docs";
export const OPENCLAW_TOOLING_REMOTE_URL = "https://openclaw.ai/mcp";
export const OPENCLAW_TOOLING_MCP_SERVER = "bookings";
export const OPENCLAW_TOOLING_STDIO_SERVER = "local-notes";
export const OPENCLAW_TOOLING_MCP_URL = "https://api.githubcopilot.com/mcp";
export const OPENCLAW_TOOLING_MCP_ENV = "BOOKINGS_API_KEY";
export const OPENCLAW_TOOLING_MCP_SECRET = "test-fake-bookings-mcp-bridge-secret-canary";
export const OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT = "/sandbox/missing-notes.mjs";

const COMMAND_TIMEOUT_MS = 120_000;
const OPENCLAW_CONFIG_PATH = "/sandbox/.openclaw/openclaw.json";
const OPENCLAW_BACKUP_PREFIX = "nemoclaw-e2e-openclaw-before-tooling-export-";
const OPENCLAW_RECOVERY_MARKER_NAME = "nemoclaw-e2e-openclaw-tooling-recovery.path";
const OPENCLAW_STAGING_LOCK_DIR_NAME = "nemoclaw-e2e-openclaw-tooling.lock";

const activeOpenClawStagingLocks = new Set<string>();

function isHostPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function createHostEnvPolicyCapture(
  host: HostCliClient,
  env: NodeJS.ProcessEnv,
  redactionValues: readonly string[],
  artifactPrefix: string,
) {
  let callIndex = 0;
  return async (
    args: string[],
    options: { readonly timeout?: number; readonly outputLimitBytes: number },
  ) => {
    callIndex += 1;
    const openshellBin = env.NEMOCLAW_OPENSHELL_BIN?.trim() || "openshell";
    const result = await host.command(openshellBin, args, {
      artifactName: `${artifactPrefix}-openshell-policy-${String(callIndex)}`,
      cwd: REPO_ROOT,
      env,
      redactionValues: [...redactionValues],
      timeoutMs: options.timeout ?? COMMAND_TIMEOUT_MS,
    });
    return {
      status: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      output: [result.stdout, result.stderr].filter(Boolean).join("\n"),
      ...(result.timedOut
        ? { error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) }
        : {}),
    };
  };
}

function acquireHostStagingLock(
  lockDir: string,
  sandboxName: string,
  runId: string,
): { readonly lockFilePath: string; readonly staleOwnerRunId?: string } {
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const key = `${path.resolve(lockDir)}::${sandboxName}`;
  const safeName = sandboxName.replace(/[^A-Za-z0-9._-]/gu, "_");
  const lockFilePath = path.join(lockDir, `${safeName}.lock`);
  if (activeOpenClawStagingLocks.has(key)) {
    throw new Error(
      `OpenClaw tooling export staging is already owned by another active run for sandbox '${sandboxName}'`,
    );
  }
  let staleOwnerRunId: string | undefined;
  const payload = JSON.stringify({ pid: process.pid, runId, sandboxName });
  try {
    fs.writeFileSync(lockFilePath, payload, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    let existingPid: number | undefined;
    let existingRunId: string | undefined;
    try {
      const parsed = JSON.parse(fs.readFileSync(lockFilePath, "utf8")) as {
        pid?: unknown;
        runId?: unknown;
      };
      existingPid = typeof parsed.pid === "number" ? parsed.pid : undefined;
      existingRunId =
        typeof parsed.runId === "string" && parsed.runId.length > 0 ? parsed.runId : undefined;
    } catch {
      existingPid = undefined;
      existingRunId = undefined;
    }
    if (existingPid !== undefined && isHostPidAlive(existingPid)) {
      throw new Error(
        `OpenClaw tooling export staging is already owned by process ${String(existingPid)} for sandbox '${sandboxName}'`,
      );
    }
    fs.rmSync(lockFilePath, { force: true });
    fs.writeFileSync(lockFilePath, payload, { flag: "wx", mode: 0o600 });
    staleOwnerRunId = existingRunId;
  }
  activeOpenClawStagingLocks.add(key);
  return { lockFilePath, ...(staleOwnerRunId ? { staleOwnerRunId } : {}) };
}

function releaseHostStagingLock(
  lockDir: string,
  sandboxName: string,
  lockFilePath: string,
  runId: string,
  restoreSucceeded: boolean,
): void {
  const key = `${path.resolve(lockDir)}::${sandboxName}`;
  activeOpenClawStagingLocks.delete(key);
  if (restoreSucceeded) {
    fs.rmSync(lockFilePath, { force: true });
  } else {
    try {
      fs.writeFileSync(
        lockFilePath,
        JSON.stringify({ pid: 0, runId, sandboxName, restoreFailed: true }),
        { mode: 0o600 },
      );
    } catch {
      // Preserve existing lockfile state if rewriting failed.
    }
  }
}

export function buildOpenClawConfigBackupPath(
  backupDir = "/tmp",
  runId: string = randomUUID(),
): string {
  return `${backupDir}/${OPENCLAW_BACKUP_PREFIX}${runId}.json`;
}

export function buildOpenClawRecoveryMarkerPath(backupDir = "/tmp"): string {
  return `${backupDir}/${OPENCLAW_RECOVERY_MARKER_NAME}`;
}

export function buildOpenClawStagingLockPath(backupDir = "/tmp"): string {
  return `${backupDir}/${OPENCLAW_STAGING_LOCK_DIR_NAME}`;
}

export interface OpenClawBackupScriptOptions {
  readonly expectedAbandonedOwnerRunId?: string;
  readonly runId?: string;
  readonly sandboxName?: string;
}

function deriveRunIdFromBackupPath(backupPath: string): string {
  const base = path.posix.basename(backupPath, ".json");
  return base.startsWith(OPENCLAW_BACKUP_PREFIX) ? base.slice(OPENCLAW_BACKUP_PREFIX.length) : base;
}

/**
 * Acquire exclusive sandbox staging ownership before recovering an abandoned
 * backup or mutating `openclaw.json`. Reclaiming an existing sandbox lock
 * requires proving its owner matches `expectedAbandonedOwnerRunId`, so a stale
 * local host lock cannot disturb an active remote runner's staging state.
 */
export function buildBackupOpenClawConfigScript(
  configPath = OPENCLAW_CONFIG_PATH,
  backupPath = buildOpenClawConfigBackupPath(),
  backupDir = "/tmp",
  options: OpenClawBackupScriptOptions = {},
): string {
  const markerPath = buildOpenClawRecoveryMarkerPath(backupDir);
  const lockDirPath = buildOpenClawStagingLockPath(backupDir);
  const ownedPrefix = `${backupDir}/${OPENCLAW_BACKUP_PREFIX}`;
  const runId = options.runId ?? deriveRunIdFromBackupPath(backupPath);
  const sandboxName = options.sandboxName ?? "openclaw";
  const expectedAbandonedOwner = options.expectedAbandonedOwnerRunId ?? "";
  const restoreOwnedMarkerBlock = [
    'if [ -f "$marker" ] && [ ! -L "$marker" ]; then',
    '  prior="$(cat "$marker")"',
    '  case "$prior" in',
    '    "${owned_prefix}"*.json)',
    '      prior_base="${prior#"$owned_prefix"}"',
    '      case "$prior_base" in',
    '        */*|*..*) echo "refusing invalid OpenClaw recovery backup path" >&2; exit 1 ;;',
    "      esac",
    '      if [ -f "$prior" ] && [ ! -L "$prior" ]; then',
    '        mv -f "$prior" "$cfg"',
    "      fi",
    '      rm -f "$marker"',
    "      ;;",
    "    *)",
    '      echo "refusing unowned OpenClaw recovery backup path" >&2; exit 1',
    "      ;;",
    "  esac",
    "fi",
  ];
  return [
    "set -eu",
    `cfg=${shellQuote(configPath)}`,
    `bak=${shellQuote(backupPath)}`,
    `marker=${shellQuote(markerPath)}`,
    `lock_dir=${shellQuote(lockDirPath)}`,
    'owner_file="${lock_dir}/owner"',
    `run_id=${shellQuote(runId)}`,
    `owned_prefix=${shellQuote(ownedPrefix)}`,
    `expected_abandoned=${shellQuote(expectedAbandonedOwner)}`,
    'if ! mkdir "$lock_dir" 2>/dev/null; then',
    '  current_owner=""',
    '  if [ -f "$owner_file" ] && [ ! -L "$owner_file" ]; then',
    '    current_owner="$(cat "$owner_file")"',
    "  fi",
    '  if [ -z "$expected_abandoned" ] || [ "$current_owner" != "$expected_abandoned" ]; then',
    `    echo ${shellQuote(`OpenClaw tooling export staging is already owned for sandbox '${sandboxName}'`)} >&2`,
    "    exit 3",
    "  fi",
    ...restoreOwnedMarkerBlock.map((line) => `  ${line}`),
    '  rm -rf "$lock_dir"',
    '  mkdir "$lock_dir"',
    "fi",
    'printf "%s\\n" "$run_id" > "$owner_file"',
    ...restoreOwnedMarkerBlock,
    'tmp_bak="${bak}.tmp.$$"',
    'cp -p "$cfg" "$tmp_bak"',
    'mv -f "$tmp_bak" "$bak"',
    'tmp_marker="${marker}.tmp.$$"',
    'printf "%s\\n" "$bak" > "$tmp_marker"',
    'mv -f "$tmp_marker" "$marker"',
  ].join("\n");
}

/**
 * Restore `openclaw.json` from this owner's run-unique backup and release the
 * recovery marker and sandbox staging lock only after restoration succeeds.
 */
export function buildRestoreOpenClawConfigScript(
  configPath = OPENCLAW_CONFIG_PATH,
  backupPath = buildOpenClawConfigBackupPath(),
  backupDir = "/tmp",
  options: Pick<OpenClawBackupScriptOptions, "runId"> = {},
): string {
  const markerPath = buildOpenClawRecoveryMarkerPath(backupDir);
  const lockDirPath = buildOpenClawStagingLockPath(backupDir);
  const runId = options.runId ?? deriveRunIdFromBackupPath(backupPath);
  return [
    "set -eu",
    `cfg=${shellQuote(configPath)}`,
    `bak=${shellQuote(backupPath)}`,
    `marker=${shellQuote(markerPath)}`,
    `lock_dir=${shellQuote(lockDirPath)}`,
    'owner_file="${lock_dir}/owner"',
    `run_id=${shellQuote(runId)}`,
    'if [ -d "$lock_dir" ] && [ ! -L "$lock_dir" ]; then',
    '  current_owner=""',
    '  if [ -f "$owner_file" ] && [ ! -L "$owner_file" ]; then',
    '    current_owner="$(cat "$owner_file")"',
    "  fi",
    '  if [ -n "$current_owner" ] && [ "$current_owner" != "$run_id" ]; then',
    "    exit 0",
    "  fi",
    "fi",
    'if [ -f "$bak" ] && [ ! -L "$bak" ]; then',
    '  mv -f "$bak" "$cfg"',
    '  rm -f "$marker"',
    'elif [ -f "$marker" ] && [ ! -L "$marker" ]; then',
    '  recorded="$(cat "$marker")"',
    '  if [ "$recorded" = "$bak" ]; then',
    '    rm -f "$marker"',
    "  fi",
    "fi",
    'if [ -d "$lock_dir" ] && [ ! -L "$lock_dir" ]; then',
    '  rm -rf "$lock_dir"',
    "fi",
  ].join("\n");
}

export interface OpenClawToolingConfigExportLiveInput {
  readonly artifacts: ArtifactSink;
  readonly cleanup: CleanupRegistry;
  readonly env: NodeJS.ProcessEnv;
  readonly expectedSkillPath: string;
  readonly host: HostCliClient;
  readonly lockDir?: string;
  readonly mcpServerUrl?: string;
  readonly policyReader?: OpenShellSandboxPolicyReader;
  readonly policyWriter?: OpenShellSandboxPolicyWriter;
  readonly redactionValues: readonly string[];
  readonly remoteDocServerUrl?: string;
  readonly sandbox: SandboxClient;
  readonly sandboxName: string;
  /** Replaces the GitHub release lookup, for unit tests. */
  readonly releasePins?: ReleasePinSource;
}

export interface OpenClawToolingConfigExportPublishedEvidence {
  readonly outcome: "published";
  readonly agentMatches: boolean;
  readonly cleanupDiagnostics?: readonly string[];
  readonly cleanupSucceeded: boolean;
  readonly imageMatches: boolean;
  readonly credentialValuesOmitted: boolean;
  readonly harnessToolSettingsMatch: boolean;
  readonly managedMcpIntegrationMatches: boolean;
  readonly mcpProviderRulesOmitted: boolean;
  readonly mcpServersMatch: boolean;
  readonly reportLinesMatch: boolean;
  readonly restrictedBridgePreventedPublication: boolean;
  readonly restrictedBridgeReported: boolean;
  readonly skillsMatch: boolean;
}

export interface OpenClawToolingConfigExportHttpRefusalEvidence {
  readonly outcome: "expected-http-credential-refusal";
  readonly credentialValuesOmitted: boolean;
  readonly outputFileAbsent: boolean;
  readonly refusalReported: boolean;
}

export type OpenClawToolingConfigExportLiveEvidence =
  | OpenClawToolingConfigExportPublishedEvidence
  | OpenClawToolingConfigExportHttpRefusalEvidence;

export interface OpenClawToolingConfigExportLiveResult {
  readonly passed: boolean;
}

export function passesOpenClawToolingConfigExportLiveEvidence(
  evidence: OpenClawToolingConfigExportLiveEvidence,
): boolean {
  if (evidence.outcome === "expected-http-credential-refusal") {
    return (
      evidence.credentialValuesOmitted && evidence.outputFileAbsent && evidence.refusalReported
    );
  }
  return (
    evidence.agentMatches &&
    evidence.cleanupSucceeded &&
    evidence.imageMatches &&
    evidence.credentialValuesOmitted &&
    evidence.harnessToolSettingsMatch &&
    evidence.managedMcpIntegrationMatches &&
    evidence.mcpProviderRulesOmitted &&
    evidence.mcpServersMatch &&
    evidence.reportLinesMatch &&
    evidence.restrictedBridgePreventedPublication &&
    evidence.restrictedBridgeReported &&
    evidence.skillsMatch
  );
}

function sanitizeDiagnostic(raw: string, secrets: readonly string[]): string {
  const redacted = redactString(raw, secrets).slice(0, 1_000);
  const safe = inspectConfigExportArtifactSafety(redacted, secrets, redacted);
  return safe.knownSecretsAbsent && safe.internalTransportsAbsent
    ? redacted
    : "[REDACTED] OpenClaw tooling live diagnostic contained sensitive material.";
}

function stageRemoteStdioMcpAndCodeModeScript(remoteUrl: string): string {
  return [
    "node -e '",
    `const fs = require("node:fs");`,
    `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(OPENCLAW_CONFIG_PATH)}, "utf8"));`,
    `cfg.mcp = cfg.mcp && typeof cfg.mcp === "object" ? cfg.mcp : {};`,
    `cfg.mcp.servers = cfg.mcp.servers && typeof cfg.mcp.servers === "object" ? cfg.mcp.servers : {};`,
    `cfg.mcp.servers[${JSON.stringify(OPENCLAW_TOOLING_REMOTE_SERVER)}] = { transport: "streamable-http", url: ${JSON.stringify(remoteUrl)} };`,
    `cfg.mcp.servers[${JSON.stringify(OPENCLAW_TOOLING_STDIO_SERVER)}] = { command: "node", args: [${JSON.stringify(OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT)}] };`,
    `cfg.tools = cfg.tools && typeof cfg.tools === "object" ? cfg.tools : {};`,
    `cfg.tools.codeMode = true;`,
    `fs.writeFileSync(${JSON.stringify(OPENCLAW_CONFIG_PATH)}, JSON.stringify(cfg, null, 2));`,
    "'",
  ].join("");
}

function renderRepresentableBridgePolicy(
  baseDocument: string,
  sandboxName: string,
  mcpUrl: string,
): string {
  const parsedUrl = new URL(mcpUrl);
  const parsedPolicy = YAML.parse(baseDocument) as {
    network_policies?: Record<string, unknown>;
  };
  const bridgeKey = deriveMcpBridgePolicyKey(OPENCLAW_TOOLING_MCP_SERVER);
  const providerName = deriveMcpBridgeProviderName(sandboxName, OPENCLAW_TOOLING_MCP_SERVER);
  const subtreePath = `${parsedUrl.pathname.replace(/\/+$/gu, "")}/**`;
  parsedPolicy.network_policies ??= {};
  parsedPolicy.network_policies[bridgeKey] = {
    name: bridgeKey,
    endpoints: [
      {
        host: parsedUrl.hostname,
        port: Number(parsedUrl.port || 443),
        path: subtreePath,
        protocol: "rest",
        access: "full",
        credential_binding: { provider: providerName },
      },
    ],
    binaries: [{ path: "/**" }],
  };
  return YAML.stringify(parsedPolicy);
}

const READ_OPENCLAW_TOOL_SEARCH_SCRIPT = [
  "node -e '",
  'const fs = require("node:fs");',
  "try {",
  '  const cfg = JSON.parse(fs.readFileSync("/sandbox/.openclaw/openclaw.json", "utf8"));',
  "  const ts = cfg && cfg.tools ? cfg.tools.toolSearch : undefined;",
  '  if (typeof ts === "boolean") console.log(String(ts));',
  '  else if (ts && typeof ts === "object" && !Array.isArray(ts)) console.log("true");',
  '  else console.log("absent");',
  '} catch { console.log("absent"); }',
  "'",
].join(" ");

async function readExpectedOpenClawToolSearch(
  input: OpenClawToolingConfigExportLiveInput,
  fallbackDisclosure: string | undefined,
): Promise<boolean> {
  const probe = await input.sandbox.execShell(
    input.sandboxName,
    trustedSandboxShellScript(READ_OPENCLAW_TOOL_SEARCH_SCRIPT),
    {
      artifactName: "openclaw-tooling-read-tool-search",
      env: input.env,
      timeoutMs: 30_000,
    },
  );
  const token = probe.exitCode === 0 ? probe.stdout.trim() : "";
  if (token === "true") return true;
  if (token === "false") return false;
  return (fallbackDisclosure ?? "progressive") === "progressive";
}

export async function verifyOpenClawToolingConfigExportLive(
  input: OpenClawToolingConfigExportLiveInput,
): Promise<OpenClawToolingConfigExportLiveResult> {
  const mcpUrl = (input.mcpServerUrl ?? OPENCLAW_TOOLING_MCP_URL).replace(/\/+$/u, "");
  const remoteDocUrl = (input.remoteDocServerUrl ?? OPENCLAW_TOOLING_REMOTE_URL).replace(
    /\/+$/u,
    "",
  );
  const allSecrets = [...input.redactionValues, OPENCLAW_TOOLING_MCP_SECRET];
  const policyCapture =
    input.policyReader && input.policyWriter
      ? null
      : createHostEnvPolicyCapture(input.host, input.env, allSecrets, "openclaw-tooling");
  const policyReader =
    input.policyReader ?? createCliOpenShellSandboxPolicyReader({ capture: policyCapture! });
  const policyWriter =
    input.policyWriter ?? createCliOpenShellSandboxPolicyWriter({ capture: policyCapture! });
  const expectedSkillName = path.posix.basename(path.posix.dirname(input.expectedSkillPath));
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-tooling-export-"));
  input.cleanup.trackDisposable("remove private OpenClaw tooling export directory", () => {
    fs.rmSync(exportDir, { force: true, recursive: true });
  });

  const previousHome = process.env.HOME;
  let entry: ReturnType<typeof load>["sandboxes"][string] | undefined;
  try {
    if (input.env.HOME) process.env.HOME = input.env.HOME;
    entry = load().sandboxes[input.sandboxName];
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }

  const outputPath = path.join(exportDir, "openclaw-tooling.yaml");
  if (
    entry &&
    typeof entry.credentialEnv === "string" &&
    entry.credentialEnv.length > 0 &&
    entry.endpointUrl?.toLowerCase().startsWith("http:") === true
  ) {
    const refused = await input.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", outputPath],
      {
        artifactName: "openclaw-tooling-config-export-http-refusal",
        cwd: REPO_ROOT,
        env: input.env,
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    const diag = resultText(refused);
    const refusedSafety = inspectConfigExportArtifactSafety(diag, allSecrets, diag);
    const evidence: OpenClawToolingConfigExportHttpRefusalEvidence = {
      outcome: "expected-http-credential-refusal",
      credentialValuesOmitted:
        refusedSafety.knownSecretsAbsent && refusedSafety.internalTransportsAbsent,
      outputFileAbsent: !fs.existsSync(outputPath),
      refusalReported:
        refused.exitCode !== 0 && diag.includes("spec.inferenceProviders[].credential"),
    };
    await input.artifacts.writeJson("openclaw-tooling-config-export-live-evidence.json", evidence);
    return { passed: passesOpenClawToolingConfigExportLiveEvidence(evidence) };
  }

  const gatewayTarget = namedOpenShellGateway(
    entry?.gatewayName ?? input.env.OPENSHELL_GATEWAY ?? "nemoclaw",
  );
  const runId = randomUUID();
  const backupPath = buildOpenClawConfigBackupPath("/tmp", runId);
  const hostLockDir =
    input.lockDir ??
    path.join(input.env.HOME ?? os.tmpdir(), ".nemoclaw", "e2e-openclaw-tooling-locks");
  let hostLock: { readonly lockFilePath: string; readonly staleOwnerRunId?: string } | null = null;
  let mcpAdded = false;
  let bridgePolicyRewritten = false;
  let originalBridgePolicyYaml: string | null = null;
  let raw = "";
  let partialEvidence: Omit<
    OpenClawToolingConfigExportPublishedEvidence,
    "cleanupSucceeded" | "cleanupDiagnostics"
  > | null = null;
  let primaryError: unknown = null;
  const cleanupDiagnostics: string[] = [];

  try {
    hostLock = acquireHostStagingLock(hostLockDir, input.sandboxName, runId);
    const backupConfig = await input.sandbox.execShell(
      input.sandboxName,
      trustedSandboxShellScript(
        buildBackupOpenClawConfigScript(OPENCLAW_CONFIG_PATH, backupPath, "/tmp", {
          ...(hostLock.staleOwnerRunId
            ? { expectedAbandonedOwnerRunId: hostLock.staleOwnerRunId }
            : {}),
          runId,
          sandboxName: input.sandboxName,
        }),
      ),
      {
        artifactName: "openclaw-tooling-backup-openclaw-json",
        env: input.env,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (backupConfig.exitCode !== 0) {
      throw new Error(
        `backing up OpenClaw config failed: ${sanitizeDiagnostic(resultText(backupConfig), allSecrets)}`,
      );
    }

    const stageTooling = await input.sandbox.execShell(
      input.sandboxName,
      trustedSandboxShellScript(`set -eu; ${stageRemoteStdioMcpAndCodeModeScript(remoteDocUrl)}`),
      {
        artifactName: "openclaw-tooling-stage-remote-stdio-and-codemode",
        env: input.env,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (stageTooling.exitCode !== 0) {
      throw new Error(
        `staging OpenClaw remote/stdio MCP + codeMode failed: ${sanitizeDiagnostic(resultText(stageTooling), allSecrets)}`,
      );
    }

    const addMcp = await input.host.command(
      "node",
      [
        CLI_ENTRYPOINT,
        input.sandboxName,
        "mcp",
        "add",
        OPENCLAW_TOOLING_MCP_SERVER,
        "--url",
        mcpUrl,
        "--env",
        OPENCLAW_TOOLING_MCP_ENV,
        "--no-probe",
      ],
      {
        artifactName: "openclaw-tooling-mcp-add",
        cwd: REPO_ROOT,
        env: { ...input.env, [OPENCLAW_TOOLING_MCP_ENV]: OPENCLAW_TOOLING_MCP_SECRET },
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (addMcp.exitCode !== 0) {
      throw new Error(`mcp add failed: ${sanitizeDiagnostic(resultText(addMcp), allSecrets)}`);
    }
    mcpAdded = true;

    // Negative case: Classic `mcp add` installs `protocol: mcp` + `allowed_ips` + `binaries`, which export refuses.
    const refusedPath = path.join(exportDir, "openclaw-tooling-refused-bridge.yaml");
    const refused = await input.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", refusedPath],
      {
        artifactName: "openclaw-tooling-config-export-restricted-bridge-refusal",
        cwd: REPO_ROOT,
        env: input.env,
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    const refusedDiag = resultText(refused);
    const refusedSafety = inspectConfigExportArtifactSafety(refusedDiag, allSecrets, refusedDiag);

    // Positive managed-MCP case: replace `mcp_bridge_bookings` with a representable subtree REST rule while
    // retaining the real attached `nemoclaw-mcp-v1` provider and `openshell:resolve:env:` placeholder.
    const basePolicy = await policyReader.readSandboxPolicy({
      target: gatewayTarget,
      sandboxName: input.sandboxName,
      scope: "base",
    });
    if (!basePolicy.ok) {
      throw new Error(`reading base OpenShell policy failed: ${basePolicy.error.message}`);
    }
    originalBridgePolicyYaml = basePolicy.value.document;
    const representablePolicy = renderRepresentableBridgePolicy(
      originalBridgePolicyYaml,
      input.sandboxName,
      mcpUrl,
    );
    bridgePolicyRewritten = true;
    const policyWrite = await policyWriter.setSandboxPolicy({
      target: gatewayTarget,
      sandboxName: input.sandboxName,
      document: representablePolicy,
    });
    if (policyWrite.outcome.kind !== "applied") {
      const writeDetail =
        policyWrite.outcome.kind === "rejected"
          ? policyWrite.outcome.message
          : policyWrite.outcome.detail;
      throw new Error(`setting representable MCP bridge policy failed: ${writeDetail}`);
    }

    const exported = await input.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", outputPath],
      {
        artifactName: "openclaw-tooling-config-export",
        cwd: REPO_ROOT,
        env: input.env,
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (exported.exitCode !== 0 || !fs.existsSync(outputPath)) {
      throw new Error(
        `config export failed: ${sanitizeDiagnostic(resultText(exported), allSecrets)}`,
      );
    }
    raw = fs.readFileSync(outputPath, "utf8");
    const document = parseConfigExport(raw);
    const safety = inspectConfigExportArtifactSafety(raw, allSecrets, document);
    const sandbox = document.spec.sandboxes[input.sandboxName];
    const expectedImageRef = await expectedExportImageRef(
      raw,
      "nvidia.fabric.openclaw",
      input.releasePins,
    );
    const expectedSkillsDir = path.join(exportDir, "openclaw-tooling-skills");
    const copiedSkillFile = path.join(expectedSkillsDir, expectedSkillName, "SKILL.md");
    let copiedSkillPresent = false;
    try {
      const stat = fs.lstatSync(copiedSkillFile);
      copiedSkillPresent = !stat.isSymbolicLink() && stat.isFile();
    } catch {
      copiedSkillPresent = false;
    }

    const explicitPolicies = (
      sandbox?.network.policy.explicit as {
        network_policies?: Record<string, { endpoints?: Array<Record<string, unknown>> }>;
      }
    )?.network_policies;
    const bridgeKey = deriveMcpBridgePolicyKey(OPENCLAW_TOOLING_MCP_SERVER);
    const expectedToolSearch = await readExpectedOpenClawToolSearch(input, entry?.toolDisclosure);
    const requiredReportSubstrings = [
      "# nemoclaw-export-report: 1",
      `# changed network_policies.${bridgeKey}`,
      "# review skills.directories",
      EXPORTED_SKILLS_MOUNT_TARGET,
      V1_MIGRATION_WORKSPACE_FILES_URL,
      `# review mcp.servers.${OPENCLAW_TOOLING_MCP_SERVER}`,
      `# review mcp.servers.${OPENCLAW_TOOLING_REMOTE_SERVER}`,
      `# review mcp.servers.${OPENCLAW_TOOLING_STDIO_SERVER}`,
    ];

    partialEvidence = {
      outcome: "published",
      agentMatches: sandbox?.harness.kind === "nvidia.fabric.openclaw",
      imageMatches: sandbox?.image.ref === expectedImageRef,
      credentialValuesOmitted:
        safety.knownSecretsAbsent &&
        safety.internalTransportsAbsent &&
        refusedSafety.knownSecretsAbsent &&
        refusedSafety.internalTransportsAbsent,
      harnessToolSettingsMatch: isDeepStrictEqual(sandbox?.harness.settings?.tools, {
        toolSearch: expectedToolSearch,
        codeMode: true,
      }),
      managedMcpIntegrationMatches:
        isDeepStrictEqual(document.spec.integrations, {
          [`mcp-${OPENCLAW_TOOLING_MCP_SERVER}`]: {
            kind: "api",
            endpoints: [mcpUrl],
            credential: { env: OPENCLAW_TOOLING_MCP_ENV },
            sandboxEnv: OPENCLAW_TOOLING_MCP_ENV,
          },
        }) &&
        isDeepStrictEqual(sandbox?.agent.integrationRefs, [`mcp-${OPENCLAW_TOOLING_MCP_SERVER}`]),
      mcpProviderRulesOmitted: Object.keys(explicitPolicies ?? {}).every(
        (key) => !key.startsWith("_provider_") && key !== bridgeKey,
      ),
      mcpServersMatch: isDeepStrictEqual(sandbox?.agent.mcp?.servers, {
        [OPENCLAW_TOOLING_MCP_SERVER]: {
          transport: "streamable-http",
          url: mcpUrl,
          exposure: "harness_native",
          custom_headers: {
            Authorization: `Bearer \${${OPENCLAW_TOOLING_MCP_ENV}}`,
          },
        },
        [OPENCLAW_TOOLING_STDIO_SERVER]: {
          transport: "stdio",
          url: "node",
          args: [OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT],
          exposure: "harness_native",
        },
        [OPENCLAW_TOOLING_REMOTE_SERVER]: {
          transport: "streamable-http",
          url: remoteDocUrl,
          exposure: "harness_native",
        },
      }),
      reportLinesMatch: requiredReportSubstrings.every((substring) => raw.includes(substring)),
      restrictedBridgePreventedPublication: refused.exitCode !== 0 && !fs.existsSync(refusedPath),
      restrictedBridgeReported:
        refusedDiag.includes("unsupported") &&
        refusedDiag.includes("spec.sandboxes[].agent.mcp.servers"),
      skillsMatch:
        copiedSkillPresent &&
        isDeepStrictEqual(sandbox?.agent.skills, {
          directories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
          duplicates: "reject",
        }),
    };
  } catch (error) {
    primaryError = error;
  } finally {
    if (bridgePolicyRewritten && originalBridgePolicyYaml !== null) {
      try {
        const restoredPolicy = await policyWriter.setSandboxPolicy({
          target: gatewayTarget,
          sandboxName: input.sandboxName,
          document: originalBridgePolicyYaml,
        });
        if (restoredPolicy.outcome.kind !== "applied") {
          const restoreDetail =
            restoredPolicy.outcome.kind === "rejected"
              ? restoredPolicy.outcome.message
              : restoredPolicy.outcome.detail;
          cleanupDiagnostics.push(
            `restore MCP bridge policy failed: ${sanitizeDiagnostic(restoreDetail, allSecrets)}`,
          );
        }
      } catch (error) {
        cleanupDiagnostics.push(
          `restore MCP bridge policy failed: ${sanitizeDiagnostic(error instanceof Error ? error.message : String(error), allSecrets)}`,
        );
      }
    }
    if (mcpAdded) {
      try {
        const removed = await input.host.command(
          "node",
          [CLI_ENTRYPOINT, input.sandboxName, "mcp", "remove", OPENCLAW_TOOLING_MCP_SERVER],
          {
            artifactName: "openclaw-tooling-mcp-remove",
            cwd: REPO_ROOT,
            env: input.env,
            redactionValues: allSecrets,
            timeoutMs: COMMAND_TIMEOUT_MS,
          },
        );
        if (removed.exitCode !== 0) {
          cleanupDiagnostics.push(
            `mcp remove exited ${String(removed.exitCode)}: ${sanitizeDiagnostic(resultText(removed), allSecrets)}`,
          );
        }
      } catch (error) {
        cleanupDiagnostics.push(
          `mcp remove failed: ${sanitizeDiagnostic(error instanceof Error ? error.message : String(error), allSecrets)}`,
        );
      }
    }
    if (hostLock !== null) {
      let configRestored = false;
      try {
        const restored = await input.sandbox.execShell(
          input.sandboxName,
          trustedSandboxShellScript(
            buildRestoreOpenClawConfigScript(OPENCLAW_CONFIG_PATH, backupPath, "/tmp", { runId }),
          ),
          {
            artifactName: "openclaw-tooling-restore-openclaw-json",
            env: input.env,
            timeoutMs: COMMAND_TIMEOUT_MS,
          },
        );
        if (restored.exitCode !== 0) {
          cleanupDiagnostics.push(
            `restore openclaw.json exited ${String(restored.exitCode)}: ${sanitizeDiagnostic(resultText(restored), allSecrets)}`,
          );
        } else {
          configRestored = true;
        }
      } catch (error) {
        cleanupDiagnostics.push(
          `restore openclaw.json failed: ${sanitizeDiagnostic(error instanceof Error ? error.message : String(error), allSecrets)}`,
        );
      } finally {
        releaseHostStagingLock(
          hostLockDir,
          input.sandboxName,
          hostLock.lockFilePath,
          runId,
          configRestored,
        );
      }
    }
  }

  if (primaryError !== null) {
    if (cleanupDiagnostics.length > 0) {
      const primaryMessage =
        primaryError instanceof Error ? primaryError.message : String(primaryError);
      throw new Error(
        `${sanitizeDiagnostic(primaryMessage, allSecrets)}; cleanup also failed: ${cleanupDiagnostics.join("; ")}`,
      );
    }
    throw primaryError;
  }

  const evidence: OpenClawToolingConfigExportPublishedEvidence = {
    ...partialEvidence!,
    cleanupSucceeded: cleanupDiagnostics.length === 0,
    ...(cleanupDiagnostics.length > 0 ? { cleanupDiagnostics } : {}),
  };
  const passed = passesOpenClawToolingConfigExportLiveEvidence(evidence);
  await input.artifacts.writeJson("openclaw-tooling-config-export-live-evidence.json", evidence);
  if (passed) await input.artifacts.writeText("openclaw-tooling-config-export.yaml", raw);
  return { passed };
}
