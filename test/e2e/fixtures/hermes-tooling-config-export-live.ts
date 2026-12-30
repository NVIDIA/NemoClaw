// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
import { hasUnverifiableMessaging } from "../../../src/lib/domain/config/verify-export-source.ts";
import {
  deriveMcpBridgePolicyKey,
  deriveMcpBridgeProviderName,
} from "../../../src/lib/domain/mcp-credential-target.ts";
import { load } from "../../../src/lib/state/registry/persistence.ts";
import type {
  HermesConfigExportLiveInput,
  HermesPublishedToolingExpectations,
} from "../live/config-export/config-export-hermes.ts";
import { inspectConfigExportArtifactSafety } from "../live/config-export/config-export-validation.ts";
import { resultText, shellQuote } from "./clients/command.ts";
import { trustedSandboxShellScript } from "./clients/sandbox.ts";
import { CLI_ENTRYPOINT, REPO_ROOT } from "./paths.ts";
import { redactString } from "./redaction.ts";

export const HERMES_TOOLING_SKILL_NAME = "e2e-export-skill";
export const HERMES_TOOLING_SKILL_PATH = `/sandbox/.hermes/skills/${HERMES_TOOLING_SKILL_NAME}`;
export const HERMES_TOOLING_MCP_SERVER = "bookings";
export const HERMES_TOOLING_MCP_URL = "https://api.githubcopilot.com/mcp";
export const HERMES_TOOLING_MCP_ENV = "BOOKINGS_MCP_TOKEN";
export const HERMES_TOOLING_MCP_SECRET = "test-fake-hermes-bookings-mcp-bridge-secret-canary";
export const HERMES_TOOLING_REMOTE_MCP_SERVER = "e2e-docs";
export const HERMES_TOOLING_REMOTE_MCP_POLICY_KEY = "e2e_hermes_mcp_docs";
export const HERMES_TOOLING_REMOTE_MCP_ORIGIN = "https://mcp-export-fixture.example.com";
export const HERMES_TOOLING_REMOTE_MCP_URL = `${HERMES_TOOLING_REMOTE_MCP_ORIGIN}/mcp`;
export const HERMES_TOOLING_SKILL_SECRET_CANARY = "test-fake-hermes-skill-body-secret-canary";

const COMMAND_TIMEOUT_MS = 120_000;
const HERMES_MCP_MUTATION_TIMEOUT_MS = 12 * 60_000;
const HERMES_CONFIG_PATH = "/sandbox/.hermes/config.yaml";
const HERMES_CONFIG_BACKUP_NAME = "nemoclaw-e2e-hermes-config-before-tooling-export.yaml";
const HERMES_CONFIG_ABSENT_NAME = "nemoclaw-e2e-hermes-config-was-absent";
const HERMES_SKILL_OWNERSHIP_MARKER = ".nemoclaw-e2e-owned";

export function buildHermesLivePublishedTooling(
  mcpUrl = HERMES_TOOLING_MCP_URL,
  remoteUrl = HERMES_TOOLING_REMOTE_MCP_URL,
): HermesPublishedToolingExpectations {
  const normalizedMcpUrl = mcpUrl.replace(/\/+$/u, "");
  const normalizedRemoteUrl = remoteUrl.replace(/\/+$/u, "");
  const bridgeKey = deriveMcpBridgePolicyKey(HERMES_TOOLING_MCP_SERVER);
  return {
    skillDirectories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
    exportedSkillNames: [HERMES_TOOLING_SKILL_NAME],
    bundledSkills: { enabled: true },
    mcpServers: [HERMES_TOOLING_MCP_SERVER, HERMES_TOOLING_REMOTE_MCP_SERVER],
    mcpServerSpecs: {
      [HERMES_TOOLING_MCP_SERVER]: {
        transport: "streamable-http",
        url: normalizedMcpUrl,
        exposure: "harness_native",
        custom_headers: {
          Authorization: `Bearer \${${HERMES_TOOLING_MCP_ENV}}`,
        },
      },
      [HERMES_TOOLING_REMOTE_MCP_SERVER]: {
        transport: "streamable-http",
        url: normalizedRemoteUrl,
        exposure: "harness_native",
      },
    },
    mcpIntegrations: {
      [`mcp-${HERMES_TOOLING_MCP_SERVER}`]: {
        endpoints: [normalizedMcpUrl],
        credentialReference: HERMES_TOOLING_MCP_ENV,
        sandboxEnv: HERMES_TOOLING_MCP_ENV,
      },
    },
    reportSubstrings: [
      "# nemoclaw-export-report: 1",
      `# changed network_policies.${bridgeKey}`,
      "# review skills.directories",
      EXPORTED_SKILLS_MOUNT_TARGET,
      V1_MIGRATION_WORKSPACE_FILES_URL,
      `# review mcp_servers.${HERMES_TOOLING_MCP_SERVER}`,
      `# review mcp_servers.${HERMES_TOOLING_REMOTE_MCP_SERVER}`,
    ],
  };
}

export const HERMES_LIVE_PUBLISHED_TOOLING: HermesPublishedToolingExpectations =
  buildHermesLivePublishedTooling();

function sanitizeDiagnostic(raw: string, secrets: readonly string[]): string {
  const redacted = redactString(raw, secrets).slice(0, 1_000);
  const safe = inspectConfigExportArtifactSafety(redacted, secrets, redacted);
  return safe.knownSecretsAbsent && safe.internalTransportsAbsent
    ? redacted
    : "[REDACTED] Hermes tooling live diagnostic contained sensitive material.";
}

export function hasBoundHermesMcpBridgePolicy(
  policyDocument: string,
  sandboxName: string,
): boolean {
  const parsed = YAML.parse(policyDocument) as {
    network_policies?: Record<
      string,
      { endpoints?: Array<{ credential_binding?: { provider?: unknown } }> }
    >;
  } | null;
  const bridgeKey = deriveMcpBridgePolicyKey(HERMES_TOOLING_MCP_SERVER);
  const expectedProvider = deriveMcpBridgeProviderName(sandboxName, HERMES_TOOLING_MCP_SERVER);
  const endpoints = parsed?.network_policies?.[bridgeKey]?.endpoints;
  return (
    Array.isArray(endpoints) &&
    endpoints.some((endpoint) => endpoint?.credential_binding?.provider === expectedProvider)
  );
}

/**
 * Rewrite the live Hermes base policy for the positive MCP export proof:
 * replace `mcp_bridge_bookings` with a representable subtree REST rule bound to
 * the real attached OpenShell provider, and add a unique representable REST rule
 * (`e2e_hermes_mcp_docs`) authorizing the uncredentialed remote MCP endpoint.
 */
export function renderHermesToolingExportPolicy(
  baseDocument: string,
  sandboxName: string,
  mcpUrl = HERMES_TOOLING_MCP_URL,
  remoteUrl = HERMES_TOOLING_REMOTE_MCP_URL,
): string {
  const parsedMcpUrl = new URL(mcpUrl);
  const parsedRemoteUrl = new URL(remoteUrl);
  const parsedPolicy = (YAML.parse(baseDocument) ?? {}) as {
    network_policies?: Record<string, unknown>;
  };
  const bridgeKey = deriveMcpBridgePolicyKey(HERMES_TOOLING_MCP_SERVER);
  const providerName = deriveMcpBridgeProviderName(sandboxName, HERMES_TOOLING_MCP_SERVER);
  const mcpSubtreePath = `${parsedMcpUrl.pathname.replace(/\/+$/gu, "")}/**`;
  const remoteSubtreePath = `${parsedRemoteUrl.pathname.replace(/\/+$/gu, "")}/**`;
  parsedPolicy.network_policies ??= {};
  parsedPolicy.network_policies[bridgeKey] = {
    name: bridgeKey,
    endpoints: [
      {
        host: parsedMcpUrl.hostname,
        port: Number(parsedMcpUrl.port || 443),
        path: mcpSubtreePath,
        protocol: "rest",
        access: "full",
        credential_binding: { provider: providerName },
      },
    ],
    binaries: [{ path: "/**" }],
  };
  parsedPolicy.network_policies[HERMES_TOOLING_REMOTE_MCP_POLICY_KEY] = {
    name: HERMES_TOOLING_REMOTE_MCP_POLICY_KEY,
    endpoints: [
      {
        host: parsedRemoteUrl.hostname,
        port: Number(parsedRemoteUrl.port || 443),
        path: remoteSubtreePath,
        protocol: "rest",
        access: "full",
      },
    ],
    binaries: [{ path: "/**" }],
  };
  return YAML.stringify(parsedPolicy);
}

export function buildVerifyHermesManagedPlaceholderScript(
  sandboxRoot = "/sandbox",
  mcpUrl = HERMES_TOOLING_MCP_URL,
): string {
  const cfgPath = `${sandboxRoot}/.hermes/config.yaml`;
  const expectedPattern = `^Bearer openshell:resolve:env:(?:(?:v[0-9]{1,20}|s[a-f0-9]{64})_)?${HERMES_TOOLING_MCP_ENV}$`;
  const py = [
    "import pathlib, re, sys, yaml",
    `cfg_path = pathlib.Path(${JSON.stringify(cfgPath)})`,
    "raw = cfg_path.read_text(encoding='utf-8')",
    "cfg = yaml.safe_load(raw) or {}",
    `servers = cfg.get('mcp_servers') if isinstance(cfg, dict) else None`,
    `entry = servers.get(${JSON.stringify(HERMES_TOOLING_MCP_SERVER)}) if isinstance(servers, dict) else None`,
    "if not isinstance(entry, dict):",
    `    sys.stderr.write('missing managed Hermes MCP server entry\\n')`,
    "    sys.exit(1)",
    `if entry.get('url') != ${JSON.stringify(mcpUrl)}:`,
    `    sys.stderr.write('unexpected managed Hermes MCP server URL\\n')`,
    "    sys.exit(1)",
    "headers = entry.get('headers')",
    "auth = headers.get('Authorization') if isinstance(headers, dict) else None",
    `if not isinstance(auth, str) or not re.fullmatch(${JSON.stringify(expectedPattern)}, auth):`,
    `    sys.stderr.write('managed Hermes MCP server Authorization header is not an OpenShell env placeholder\\n')`,
    "    sys.exit(1)",
    "if set(headers.keys()) != {'Authorization'}:",
    `    sys.stderr.write('unexpected extra headers on managed Hermes MCP server\\n')`,
    "    sys.exit(1)",
  ].join("\n");
  return `set -eu; if [ -x /opt/hermes/.venv/bin/python ]; then PY=/opt/hermes/.venv/bin/python; else PY=python3; fi; "$PY" -I -c ${shellQuote(py)}`;
}

export function buildStageHermesToolingScript(
  sandboxRoot = "/sandbox",
  backupDir = "/tmp",
  remoteUrl = HERMES_TOOLING_REMOTE_MCP_URL,
): string {
  const cfgPath = `${sandboxRoot}/.hermes/config.yaml`;
  const bakPath = `${backupDir}/${HERMES_CONFIG_BACKUP_NAME}`;
  const absPath = `${backupDir}/${HERMES_CONFIG_ABSENT_NAME}`;
  const skillPath = `${sandboxRoot}/.hermes/skills/${HERMES_TOOLING_SKILL_NAME}`;
  const py = [
    "import os, pathlib, shutil, sys, yaml",
    `skill_dir = pathlib.Path(${JSON.stringify(skillPath)})`,
    "if skill_dir.exists() or skill_dir.is_symlink():",
    `    sys.stderr.write(${JSON.stringify(
      `Refusing to overwrite pre-existing fixture skill directory ${skillPath}; remove or move it manually before rerunning.\\n`,
    )})`,
    "    sys.exit(2)",
    `cfg_path = pathlib.Path(${JSON.stringify(cfgPath)})`,
    `bak_path = pathlib.Path(${JSON.stringify(bakPath)})`,
    `abs_path = pathlib.Path(${JSON.stringify(absPath)})`,
    "bak_path.unlink(missing_ok=True)",
    "abs_path.unlink(missing_ok=True)",
    "if cfg_path.exists():",
    "    shutil.copy2(cfg_path, bak_path)",
    "    raw = cfg_path.read_text(encoding='utf-8')",
    "    cfg = yaml.safe_load(raw) if raw.strip() else {}",
    "else:",
    "    abs_path.write_text('1', encoding='utf-8')",
    "    cfg_path.parent.mkdir(parents=True, exist_ok=True)",
    "    cfg = {}",
    "if not isinstance(cfg, dict):",
    "    cfg = {}",
    "mcp = dict(cfg.get('mcp_servers') or {}) if isinstance(cfg.get('mcp_servers'), dict) else {}",
    `mcp[${JSON.stringify(HERMES_TOOLING_REMOTE_MCP_SERVER)}] = {`,
    "    'transport': 'streamable-http',",
    `    'url': ${JSON.stringify(remoteUrl)},`,
    "}",
    "cfg['mcp_servers'] = mcp",
    "cfg_path.write_text(yaml.safe_dump(cfg, sort_keys=False), encoding='utf-8')",
    "skill_dir.parent.mkdir(parents=True, exist_ok=True)",
    "skill_dir.mkdir(exist_ok=False)",
    `(skill_dir / ${JSON.stringify(HERMES_SKILL_OWNERSHIP_MARKER)}).write_text('1\\n', encoding='utf-8')`,
    `(skill_dir / 'SKILL.md').write_text(${JSON.stringify(
      `---\nname: ${HERMES_TOOLING_SKILL_NAME}\n---\nSecret canary: ${HERMES_TOOLING_SKILL_SECRET_CANARY}\n`,
    )}, encoding='utf-8')`,
  ].join("\n");
  return `set -eu; if [ -x /opt/hermes/.venv/bin/python ]; then PY=/opt/hermes/.venv/bin/python; else PY=python3; fi; "$PY" -I -c ${shellQuote(py)}`;
}

export function buildRestoreHermesToolingScript(
  sandboxRoot = "/sandbox",
  backupDir = "/tmp",
): string {
  const cfgPath = `${sandboxRoot}/.hermes/config.yaml`;
  const bakPath = `${backupDir}/${HERMES_CONFIG_BACKUP_NAME}`;
  const absPath = `${backupDir}/${HERMES_CONFIG_ABSENT_NAME}`;
  const skillPath = `${sandboxRoot}/.hermes/skills/${HERMES_TOOLING_SKILL_NAME}`;
  const marker = `${skillPath}/${HERMES_SKILL_OWNERSHIP_MARKER}`;
  return [
    "set -eu",
    `if [ -e ${shellQuote(skillPath)} ] || [ -L ${shellQuote(skillPath)} ]; then`,
    `  if [ -L ${shellQuote(skillPath)} ] || [ ! -f ${shellQuote(marker)} ]; then echo ${shellQuote(`Refusing to remove unowned skill directory ${skillPath}`)} >&2; exit 1; fi`,
    `  rm -rf ${shellQuote(skillPath)}`,
    "fi",
    `if [ -f ${shellQuote(bakPath)} ]; then`,
    `  cp -p ${shellQuote(bakPath)} ${shellQuote(cfgPath)}`,
    `  rm -f ${shellQuote(bakPath)} ${shellQuote(absPath)}`,
    `elif [ -f ${shellQuote(absPath)} ]; then`,
    `  rm -f ${shellQuote(cfgPath)} ${shellQuote(absPath)}`,
    "else",
    "  echo 'missing Hermes config backup state' >&2",
    "  exit 1",
    "fi",
  ].join("\n");
}

function loadSandboxEntry(
  input: HermesConfigExportLiveInput,
): ReturnType<typeof load>["sandboxes"][string] | undefined {
  const previousHome = process.env.HOME;
  try {
    if (input.env.HOME) process.env.HOME = input.env.HOME;
    return load().sandboxes[input.sandboxName];
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
}

function shouldStagePublishedHermesTooling(
  entry: ReturnType<typeof load>["sandboxes"][string] | undefined,
  input: HermesConfigExportLiveInput,
): boolean {
  if (!input.enabled || !input.sandbox || !entry) return false;
  if (hasUnverifiableMessaging(entry) || entry.openshellDriver === "podman") return false;
  const credentialHttp =
    typeof entry.credentialEnv === "string" &&
    entry.credentialEnv.length > 0 &&
    entry.endpointUrl?.toLowerCase().startsWith("http:") === true;
  return !credentialHttp;
}

export interface HermesToolingConfigExportCallerInput extends HermesConfigExportLiveInput {
  readonly mcpServerUrl?: string;
  readonly policyReader?: OpenShellSandboxPolicyReader;
  readonly policyWriter?: OpenShellSandboxPolicyWriter;
  readonly remoteMcpServerUrl?: string;
  readonly verifyExport: (input: HermesConfigExportLiveInput) => Promise<boolean>;
}

/**
 * Exercise the full live Hermes skills + MCP export lifecycle:
 * 1. Register a credential-bound Classic managed MCP bridge via `nemoclaw <sandbox> mcp add`.
 * 2. Verify the native Hermes config retains an `openshell:resolve:env:` placeholder with no raw secret.
 * 3. Verify `config export` refuses the unrepresentable `protocol: mcp` bridge without publishing YAML.
 * 4. Rewrite the live base policy to a representable subtree REST rule for the managed MCP bridge and
 *    add a unique representable REST rule authorizing a staged uncredentialed remote MCP server.
 * 5. Stage the uncredentialed remote MCP server and representative skill, verify candidate-CLI export
 *    through both `nemoclaw` and `nemohermes` (`spec.integrations`, `agent.integrationRefs`,
 *    `agent.mcp.servers`, exported skills, effective policy, report lines, and redaction), and
 *    restore config, skill directory, managed MCP bridge, and base policy in reverse order.
 */
export async function assertHermesToolingAndConfigExport(
  input: HermesToolingConfigExportCallerInput,
): Promise<boolean> {
  const {
    mcpServerUrl,
    policyReader: providedPolicyReader,
    policyWriter: providedPolicyWriter,
    remoteMcpServerUrl,
    verifyExport,
    ...baseInput
  } = input;
  const entry = loadSandboxEntry(baseInput);
  if (!shouldStagePublishedHermesTooling(entry, baseInput) || !baseInput.sandbox) {
    return verifyExport(baseInput);
  }

  const mcpUrl = (mcpServerUrl ?? HERMES_TOOLING_MCP_URL).replace(/\/+$/u, "");
  const remoteUrl = (remoteMcpServerUrl ?? HERMES_TOOLING_REMOTE_MCP_URL).replace(/\/+$/u, "");
  const allSecrets = [
    ...baseInput.redactionValues,
    HERMES_TOOLING_MCP_SECRET,
    HERMES_TOOLING_SKILL_SECRET_CANARY,
  ];
  let policyCallIndex = 0;
  const hostPolicyCapture = async (
    args: string[],
    options: { readonly timeout?: number; readonly outputLimitBytes: number },
  ) => {
    policyCallIndex += 1;
    const openshellBin = baseInput.env.NEMOCLAW_OPENSHELL_BIN?.trim() || "openshell";
    const result = await baseInput.host.command(openshellBin, args, {
      artifactName: `phase-6-hermes-tooling-openshell-policy-${String(policyCallIndex)}`,
      cwd: REPO_ROOT,
      env: baseInput.env,
      redactionValues: [...allSecrets],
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
  const policyReader =
    providedPolicyReader ?? createCliOpenShellSandboxPolicyReader({ capture: hostPolicyCapture });
  const policyWriter =
    providedPolicyWriter ?? createCliOpenShellSandboxPolicyWriter({ capture: hostPolicyCapture });
  const gatewayTarget = namedOpenShellGateway(
    entry?.gatewayName ?? baseInput.env.OPENSHELL_GATEWAY ?? "nemoclaw",
  );
  const refusalDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-tooling-refusal-"));
  baseInput.cleanup.trackDisposable("remove private Hermes MCP refusal directory", () => {
    fs.rmSync(refusalDir, { force: true, recursive: true });
  });

  let originalBasePolicyYaml: string | null = null;
  let originalBridgePolicyYaml: string | null = null;
  let mcpAdded = false;
  let policyRewritten = false;
  let shouldRestoreTooling = false;
  let primaryError: unknown;
  let checked = false;
  const cleanupDiagnostics: string[] = [];

  try {
    const initialPolicy = await policyReader.readSandboxPolicy({
      target: gatewayTarget,
      sandboxName: baseInput.sandboxName,
      scope: "base",
    });
    if (!initialPolicy.ok) {
      throw new Error(
        `reading initial Hermes OpenShell policy failed: ${initialPolicy.error.message}`,
      );
    }
    originalBasePolicyYaml = initialPolicy.value.document;

    const addMcp = await baseInput.host.command(
      "node",
      [
        CLI_ENTRYPOINT,
        baseInput.sandboxName,
        "mcp",
        "add",
        HERMES_TOOLING_MCP_SERVER,
        "--url",
        mcpUrl,
        "--env",
        HERMES_TOOLING_MCP_ENV,
        "--no-probe",
      ],
      {
        artifactName: "phase-6-hermes-tooling-mcp-add",
        cwd: REPO_ROOT,
        env: { ...baseInput.env, [HERMES_TOOLING_MCP_ENV]: HERMES_TOOLING_MCP_SECRET },
        redactionValues: allSecrets,
        timeoutMs: HERMES_MCP_MUTATION_TIMEOUT_MS,
      },
    );
    if (addMcp.exitCode !== 0) {
      throw new Error(
        `Hermes mcp add failed: ${sanitizeDiagnostic(resultText(addMcp), allSecrets)}`,
      );
    }
    mcpAdded = true;

    const placeholderCheck = await baseInput.sandbox.execShell(
      baseInput.sandboxName,
      trustedSandboxShellScript(buildVerifyHermesManagedPlaceholderScript("/sandbox", mcpUrl)),
      {
        artifactName: "phase-6-hermes-tooling-verify-placeholder",
        env: baseInput.env,
        timeoutMs: 30_000,
      },
    );
    if (placeholderCheck.exitCode !== 0) {
      throw new Error(
        `verifying Hermes managed MCP placeholder failed: ${sanitizeDiagnostic(resultText(placeholderCheck), allSecrets)}`,
      );
    }

    const bridgePolicy = await policyReader.readSandboxPolicy({
      target: gatewayTarget,
      sandboxName: baseInput.sandboxName,
      scope: "base",
    });
    if (!bridgePolicy.ok) {
      throw new Error(
        `reading Hermes bridge OpenShell policy failed: ${bridgePolicy.error.message}`,
      );
    }
    originalBridgePolicyYaml = bridgePolicy.value.document;
    if (!hasBoundHermesMcpBridgePolicy(originalBridgePolicyYaml, baseInput.sandboxName)) {
      throw new Error(
        `Hermes mcp add did not bind ${deriveMcpBridgePolicyKey(HERMES_TOOLING_MCP_SERVER)} to ${deriveMcpBridgeProviderName(baseInput.sandboxName, HERMES_TOOLING_MCP_SERVER)}`,
      );
    }

    // Negative case: Classic `mcp add` installs `protocol: mcp` + `allowed_ips` + `binaries`, which export refuses.
    const refusedPath = path.join(refusalDir, "hermes-tooling-refused-bridge.yaml");
    const refused = await baseInput.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", baseInput.sandboxName, "--output", refusedPath],
      {
        artifactName: "phase-6-hermes-tooling-config-export-restricted-bridge-refusal",
        cwd: REPO_ROOT,
        env: baseInput.env,
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    const refusedDiag = resultText(refused);
    const refusedSafety = inspectConfigExportArtifactSafety(refusedDiag, allSecrets, refusedDiag);
    if (
      refused.exitCode === 0 ||
      fs.existsSync(refusedPath) ||
      !refusedDiag.includes("unsupported") ||
      !refusedDiag.includes("spec.sandboxes[].agent.mcp.servers") ||
      !refusedSafety.knownSecretsAbsent ||
      !refusedSafety.internalTransportsAbsent
    ) {
      throw new Error(
        `expected Hermes restricted MCP bridge export refusal without YAML: exit=${String(refused.exitCode)}, published=${String(fs.existsSync(refusedPath))}, safe=${String(refusedSafety.knownSecretsAbsent && refusedSafety.internalTransportsAbsent)}, diag=${sanitizeDiagnostic(refusedDiag, allSecrets)}`,
      );
    }

    // Positive case: replace `mcp_bridge_bookings` with a representable subtree REST rule and stage a
    // unique representable REST rule authorizing the uncredentialed remote MCP server (`e2e-docs`).
    const stagedPolicyYaml = renderHermesToolingExportPolicy(
      originalBridgePolicyYaml,
      baseInput.sandboxName,
      mcpUrl,
      remoteUrl,
    );
    policyRewritten = true;
    const policyWrite = await policyWriter.setSandboxPolicy({
      target: gatewayTarget,
      sandboxName: baseInput.sandboxName,
      document: stagedPolicyYaml,
    });
    if (policyWrite.outcome.kind !== "applied") {
      const writeDetail =
        policyWrite.outcome.kind === "rejected"
          ? policyWrite.outcome.message
          : policyWrite.outcome.detail;
      throw new Error(
        `setting representable Hermes MCP export policy failed: ${sanitizeDiagnostic(writeDetail, allSecrets)}`,
      );
    }

    shouldRestoreTooling = true;
    const staged = await baseInput.sandbox.execShell(
      baseInput.sandboxName,
      trustedSandboxShellScript(buildStageHermesToolingScript("/sandbox", "/tmp", remoteUrl)),
      {
        artifactName: "phase-6-stage-hermes-tooling-export",
        env: baseInput.env,
        timeoutMs: 30_000,
      },
    );
    if (staged.exitCode !== 0) {
      if (staged.exitCode === 2) shouldRestoreTooling = false;
      throw new Error(
        `staging Hermes skill and MCP export fixture failed: ${sanitizeDiagnostic(resultText(staged), allSecrets).slice(0, 400)}`,
      );
    }

    checked = await verifyExport({
      ...baseInput,
      redactionValues: allSecrets,
      publishedTooling: buildHermesLivePublishedTooling(mcpUrl, remoteUrl),
    });
  } catch (error) {
    primaryError = error;
  } finally {
    fs.rmSync(refusalDir, { force: true, recursive: true });
    if (shouldRestoreTooling) {
      try {
        const restored = await baseInput.sandbox.execShell(
          baseInput.sandboxName,
          trustedSandboxShellScript(buildRestoreHermesToolingScript()),
          {
            artifactName: "phase-6-restore-hermes-tooling-export",
            env: baseInput.env,
            timeoutMs: 30_000,
          },
        );
        if (restored.exitCode !== 0) {
          cleanupDiagnostics.push(
            `restoring Hermes config after tooling export failed (${HERMES_CONFIG_PATH} may remain modified and must be restored before retrying): ${sanitizeDiagnostic(resultText(restored), allSecrets).slice(0, 400)}`,
          );
        }
      } catch (restoreError) {
        const rawMsg = restoreError instanceof Error ? restoreError.message : String(restoreError);
        cleanupDiagnostics.push(
          `restoring Hermes config after tooling export failed (${HERMES_CONFIG_PATH} may remain modified and must be restored before retrying): ${sanitizeDiagnostic(rawMsg, allSecrets).slice(0, 400)}`,
        );
      }
    }
    if (policyRewritten && originalBridgePolicyYaml !== null) {
      try {
        const restoredBridgePolicy = await policyWriter.setSandboxPolicy({
          target: gatewayTarget,
          sandboxName: baseInput.sandboxName,
          document: originalBridgePolicyYaml,
        });
        if (restoredBridgePolicy.outcome.kind !== "applied") {
          const detail =
            restoredBridgePolicy.outcome.kind === "rejected"
              ? restoredBridgePolicy.outcome.message
              : restoredBridgePolicy.outcome.detail;
          cleanupDiagnostics.push(
            `restoring Hermes MCP bridge policy failed: ${sanitizeDiagnostic(detail, allSecrets)}`,
          );
        }
      } catch (error) {
        cleanupDiagnostics.push(
          `restoring Hermes MCP bridge policy failed: ${sanitizeDiagnostic(error instanceof Error ? error.message : String(error), allSecrets)}`,
        );
      }
    }
    if (mcpAdded) {
      try {
        const removed = await baseInput.host.command(
          "node",
          [CLI_ENTRYPOINT, baseInput.sandboxName, "mcp", "remove", HERMES_TOOLING_MCP_SERVER],
          {
            artifactName: "phase-6-hermes-tooling-mcp-remove",
            cwd: REPO_ROOT,
            env: baseInput.env,
            redactionValues: allSecrets,
            timeoutMs: HERMES_MCP_MUTATION_TIMEOUT_MS,
          },
        );
        if (removed.exitCode !== 0) {
          cleanupDiagnostics.push(
            `Hermes mcp remove exited ${String(removed.exitCode)}: ${sanitizeDiagnostic(resultText(removed), allSecrets)}`,
          );
        }
      } catch (error) {
        cleanupDiagnostics.push(
          `Hermes mcp remove failed: ${sanitizeDiagnostic(error instanceof Error ? error.message : String(error), allSecrets)}`,
        );
      }
    }
    if (policyRewritten && originalBasePolicyYaml !== null) {
      try {
        const restoredBasePolicy = await policyWriter.setSandboxPolicy({
          target: gatewayTarget,
          sandboxName: baseInput.sandboxName,
          document: originalBasePolicyYaml,
        });
        if (restoredBasePolicy.outcome.kind !== "applied") {
          const detail =
            restoredBasePolicy.outcome.kind === "rejected"
              ? restoredBasePolicy.outcome.message
              : restoredBasePolicy.outcome.detail;
          cleanupDiagnostics.push(
            `restoring original Hermes base policy failed: ${sanitizeDiagnostic(detail, allSecrets)}`,
          );
        }
      } catch (error) {
        cleanupDiagnostics.push(
          `restoring original Hermes base policy failed: ${sanitizeDiagnostic(error instanceof Error ? error.message : String(error), allSecrets)}`,
        );
      }
    }
  }

  if (primaryError && cleanupDiagnostics.length > 0) {
    const primaryMsg = primaryError instanceof Error ? primaryError.message : String(primaryError);
    throw new Error(
      `${sanitizeDiagnostic(primaryMsg, allSecrets).slice(0, 600)}; ${cleanupDiagnostics.join("; ")}`,
    );
  }
  if (cleanupDiagnostics.length > 0) {
    throw new Error(cleanupDiagnostics.join("; "));
  }
  if (primaryError) throw primaryError;
  return checked;
}
