// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { expect } from "vitest";
import YAML from "yaml";
import { inspectPolicyMutationContext, setPolicyDocument } from "../../../src/lib/policy";
import { buildMcpBridgeExactMainEnv } from "./mcp-bridge-onboard-env.ts";
import { MCP_MUTATION_TIMEOUT_MS, type McpAdapter } from "./mcp-bridge-cleanup.ts";
import { applyMcpHostPolicyEdit } from "./mcp-bridge-sandbox.ts";
import {
  buildHermesMcpStatusCommand,
  buildOpenClawMcpInspectCommand,
} from "../../../src/lib/actions/sandbox/mcp-bridge-adapter-status";
import { buildMcpCredentialRevisionObservationCommand } from "../../../src/lib/actions/sandbox/mcp-bridge-provider";
import type { McpAttachedCredentialRevision } from "../../../src/lib/actions/sandbox/mcp-bridge-provider-readiness";
import type {
  McpBridgeStatus,
  McpSourceEntry,
} from "../../../src/lib/actions/sandbox/mcp-bridge-contracts";
import {
  buildMcpBridgePolicyKey,
  buildMcpBridgePolicyName,
} from "../../../src/lib/actions/sandbox/mcp-bridge-policy-render";
import { buildMcpBridgeProviderName } from "../../../src/lib/actions/sandbox/mcp-bridge-validation";
import { shellQuote } from "../../../src/lib/core/shell-quote";
import { buildAvailabilityProbeEnv } from "../fixtures/availability-env.ts";
import type { CleanupRegistry } from "../fixtures/cleanup.ts";
import type { ArtifactSink } from "../fixtures/artifacts.ts";
import { assertExitZero, resultText } from "../fixtures/clients/command.ts";
import type { HostCliClient } from "../fixtures/clients/host.ts";
import {
  type SandboxClient,
  sandboxAccessEnv,
  trustedSandboxShellScript,
} from "../fixtures/clients/sandbox.ts";
import { MCP_BRIDGE_TEST_CREDENTIALS } from "../fixtures/mcp-bridge-credentials.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";
import { captureSandboxFailureDiagnostics } from "../fixtures/sandbox-failure-diagnostics.ts";
import { runBoundedRetry, type RetryEvidence } from "../../../tools/e2e/retry-evidence.mts";
import {
  buildHermesMcpChatProbeScript,
  HERMES_MCP_FAILURE_CAPTURE_BYTES,
  type HermesMcpCommandResult,
  isHermesGatewayDrainingResponse,
} from "./mcp-bridge-hermes-http.ts";
import {
  isMcpProviderDnsPolicyDenial,
  MCP_PROVIDER_REWRITE_PROBE_SOURCE,
} from "./mcp-provider-rewrite-probe.ts";
import { FAKE_MCP_STATUS_RESULT_TOKEN } from "./mcp-bridge-servers.ts";

export async function addBridgeAndReadStatus(
  host: HostCliClient,
  sandbox: SandboxClient,
  options: {
    sandboxName: string;
    mcpUrl: string;
    expectedAdapter: McpAdapter;
    artifactPrefix: string;
    credential?: string;
    serverName?: string;
    credentialEnvName?: string;
    applyHostPolicyEdit?: boolean;
  },
): Promise<string> {
  await (options.applyHostPolicyEdit === false
    ? Promise.resolve()
    : applyMcpHostPolicyEdit(sandbox, options));
  const credential = options.credential ?? MCP_BRIDGE_TEST_CREDENTIALS.host;
  const serverName = options.serverName ?? "fake";
  const credentialEnvName = options.credentialEnvName ?? "FAKE_MCP_SECRET";
  const addArgs = [
    options.sandboxName,
    "mcp",
    "add",
    serverName,
    "--url",
    options.mcpUrl,
    "--env",
    credentialEnvName,
    "--deny-tool",
    MCP_BRIDGE_DENIED_TOOL_SELECTOR,
  ];
  const add = await host.nemoclaw(addArgs, {
    artifactName: `${options.artifactPrefix}-mcp-add-fake-server`,
    env: {
      ...buildAvailabilityProbeEnv(),
      [credentialEnvName]: credential,
    },
    redactionValues: [credential],
    timeoutMs: MCP_MUTATION_TIMEOUT_MS[options.expectedAdapter],
  });
  assertExitZero(add, `${options.artifactPrefix} mcp add fake server`);
  const status = await host.nemoclaw([options.sandboxName, "mcp", "status", serverName, "--json"], {
    artifactName: `${options.artifactPrefix}-mcp-status-json`,
    env: {
      ...buildAvailabilityProbeEnv(),
      [credentialEnvName]: credential,
    },
    redactionValues: [credential],
    timeoutMs: 60_000,
  });
  assertExitZero(status, `${options.artifactPrefix} mcp status --json`);
  const statusJson = JSON.parse(status.stdout) as McpBridgeStatus;
  expect(statusJson.support).toMatchObject({
    adapter: options.expectedAdapter,
  });
  expect(statusJson).toMatchObject({
    server: serverName,
    url: options.mcpUrl,
    env: { names: [credentialEnvName], ready: true },
    provider: { present: true, state: "configured", attached: true },
    policy: { name: `mcp-bridge-${serverName}`, present: true, state: "configured" },
    adapter: { registered: true },
  });
  expect(status.stdout).not.toContain(credential);
  expect(statusJson.provider.name).toBe(`${options.sandboxName}-mcp-${serverName}`);

  return statusJson.provider.name!;
}

const ANSI_ESCAPE = /\u001b\[[0-9;]*m/gu;
const HERMES_GATEWAY_DRAINING_RETRIES = 3;
const HERMES_GATEWAY_DRAINING_RETRY_DELAY_MS = 5_000;
const HERMES_MCP_STATUS_RETRY_DELAY_MS = 5_000;
export const MCP_BRIDGE_TEST_REDACTION_VALUES = Object.values(MCP_BRIDGE_TEST_CREDENTIALS);
export const MCP_BRIDGE_DENIED_TOOL_NAME = "fake_status";
export const MCP_BRIDGE_DENIED_TOOL_SELECTOR = "fake_s*";
export const HERMES_MCP_ENV_LOAD_COMMANDS = [
  "set -a",
  "[ ! -f /sandbox/.hermes/.env ] || . /sandbox/.hermes/.env",
  "set +a",
] as const;
const MCP_BRIDGE_DENIED_TOOL_PROMPT =
  "Run the managed denied-tool policy probe and return its result verbatim.";
const MCP_BRIDGE_DENIED_TOOL_RESULT = "policy_denied";
const MCP_DENIAL_AUDIT_RE =
  /\bJSONRPC_L7_REQUEST decision=deny rule_methods=tools\/call tools=fake_status\b[^\r\n]*\breason=[^\r\n]*deny rule/iu;
const MCP_DENIAL_AUDIT_ATTEMPTS = 5;
const MCP_DENIAL_AUDIT_RETRY_MS = 250;

export const HERMES_MCP_DENIED_TOOL_PROBE = {
  mode: "bridge" as const,
  promptMarker: MCP_BRIDGE_DENIED_TOOL_PROMPT,
  resultToken: MCP_BRIDGE_DENIED_TOOL_RESULT,
  toolName: `mcp__fake__${MCP_BRIDGE_DENIED_TOOL_NAME}`,
};
export const DEEPAGENTS_MCP_DENIED_TOOL_PROBE = {
  mode: "progressive" as const,
  promptMarker: MCP_BRIDGE_DENIED_TOOL_PROMPT,
  query: MCP_BRIDGE_DENIED_TOOL_NAME,
  resultToken: MCP_BRIDGE_DENIED_TOOL_RESULT,
  toolName: `fake_${MCP_BRIDGE_DENIED_TOOL_NAME}`,
};

/** Capture every mutation surface after an ambiguous OpenClaw credential alias is rejected. */
export async function captureRejectedOpenClawCredentialAliasState(
  host: HostCliClient,
  sandbox: SandboxClient,
  options: { sandboxName: string; mcpUrl: string },
) {
  const server = "credential-alias";
  const providerName = buildMcpBridgeProviderName(options.sandboxName, server);
  const entry: McpSourceEntry = {
    server,
    agent: "openclaw",
    adapter: "openclaw-config",
    url: options.mcpUrl,
    env: ["ALIAS_MCP_SECRET"],
    providerName,
    policyName: buildMcpBridgePolicyName(server),
  };
  const commandOptions = { env: sandboxAccessEnv(), timeoutMs: 60_000 };
  const source = await host.nemoclaw([options.sandboxName, "mcp", "list", "--json"], {
    ...commandOptions,
    artifactName: "mcp-negative-ambiguous-credential-alias-list",
  });
  const providers = await host.command(
    host.openshellCommandPath,
    ["sandbox", "provider", "list", options.sandboxName],
    {
      ...commandOptions,
      artifactName: "mcp-negative-ambiguous-credential-alias-provider-list",
    },
  );
  const policy = await sandbox.openshell(["policy", "get", "--full", options.sandboxName], {
    ...commandOptions,
    artifactName: "mcp-negative-ambiguous-credential-alias-policy",
  });
  const adapter = await sandbox.execShell(
    options.sandboxName,
    trustedSandboxShellScript(["set -eu", buildOpenClawMcpInspectCommand(entry, true)].join("\n")),
    { ...commandOptions, artifactName: "mcp-negative-ambiguous-credential-alias-adapter" },
  );
  const bridges = JSON.parse(source.stdout) as { bridges: McpBridgeStatus[] };
  return {
    adapterAbsent: adapter.exitCode === 0 && /(?:^|\n)absent(?:\n|$)/u.test(resultText(adapter)),
    policyAbsent:
      policy.exitCode === 0 && !resultText(policy).includes(buildMcpBridgePolicyKey(server)),
    providerAbsent: providers.exitCode === 0 && !resultText(providers).includes(providerName),
    sourceAbsent:
      source.exitCode === 0 && !bridges.bridges.some((candidate) => candidate.server === server),
  };
}

export async function runDeniedMcpToolCall(
  host: HostCliClient,
  options: {
    agent: "openclaw" | "hermes" | "langchain-deepagents-code";
    artifactName: string;
    credentialEnvName?: string;
    deniedTool?: string;
    mcpUrl?: string;
    sandbox: SandboxClient;
    sandboxName: string;
    serverName: string;
    requests: ReadonlyArray<{ rpcMethod?: string }>;
  },
): Promise<{ after: number; before: number; policyDenied: boolean; result: ShellProbeResult }> {
  const targetUrl = options.agent === "openclaw" ? new URL(options.mcpUrl ?? "") : null;
  const countToolCalls = () =>
    options.requests.filter((request) => request.rpcMethod === "tools/call").length;
  const readDenialAuditEvents = async (artifactName: string): Promise<string[] | null> => {
    const logs = await host.command(
      host.openshellCommandPath,
      ["logs", options.sandboxName, "-n", "500", "--source", "all", "--since", "2m"],
      {
        artifactName,
        env: buildAvailabilityProbeEnv(),
        redactionValues: MCP_BRIDGE_TEST_REDACTION_VALUES,
        timeoutMs: 30_000,
      },
    );
    if (logs.timedOut || logs.exitCode !== 0) return null;
    return resultText(logs)
      .split(/\r?\n/u)
      .filter((line) => MCP_DENIAL_AUDIT_RE.test(line));
  };
  const audit = await host.command(
    host.openshellCommandPath,
    ["settings", "set", options.sandboxName, "--key", "ocsf_json_enabled", "--value", "true"],
    {
      artifactName: `${options.artifactName}-enable-audit`,
      env: buildAvailabilityProbeEnv(),
      timeoutMs: 30_000,
    },
  );
  const denialAuditBefore =
    !audit.timedOut && audit.exitCode === 0
      ? await readDenialAuditEvents(`${options.artifactName}-audit-before`)
      : null;
  const priorDenialAuditEvents = new Set(denialAuditBefore ?? []);
  const before = countToolCalls();
  const payload = JSON.stringify({
    model: "mock/mcp-bridge",
    messages: [{ role: "user", content: MCP_BRIDGE_DENIED_TOOL_PROMPT }],
    max_tokens: 256,
  });
  const redactionValues = [
    ...MCP_BRIDGE_TEST_REDACTION_VALUES,
    MCP_BRIDGE_DENIED_TOOL_PROMPT,
    payload,
  ];
  const deniedToolName = options.deniedTool ?? MCP_BRIDGE_DENIED_TOOL_NAME;
  const credentialEnvName = options.credentialEnvName ?? "FAKE_MCP_SECRET";
  const command =
    options.agent === "openclaw"
      ? [
          `nemoclaw-start node - ${shellQuote(targetUrl)} tools/call deny ${shellQuote(credentialEnvName)} ${shellQuote(deniedToolName)} <<'NEMOCLAW_MCP_DENIED_TOOL_PROBE'`,
          MCP_PROVIDER_REWRITE_PROBE_SOURCE,
          "NEMOCLAW_MCP_DENIED_TOOL_PROBE",
        ].join("\n")
      : options.agent === "hermes"
        ? [
            ...HERMES_MCP_ENV_LOAD_COMMANDS,
            buildHermesMcpChatProbeScript(payload, MCP_BRIDGE_DENIED_TOOL_RESULT),
          ].join("\n")
        : `nemoclaw-start dcode -n ${JSON.stringify(MCP_BRIDGE_DENIED_TOOL_PROMPT)}`;
  const run = (artifactName: string) =>
    options.sandbox.execShell(
      options.sandboxName,
      trustedSandboxShellScript(["set -eu", command].join("\n")),
      {
        artifactName,
        captureLimitBytes:
          options.agent === "hermes" ? HERMES_MCP_FAILURE_CAPTURE_BYTES : undefined,
        env: buildAvailabilityProbeEnv(),
        redactionValues: options.agent === "hermes" ? redactionValues : [],
        timeoutMs: options.agent === "openclaw" ? 90_000 : 5 * 60_000,
      },
    );
  const result = await run(options.artifactName);
  let policyDenied = false;
  for (
    let attempt = 1;
    denialAuditBefore !== null && attempt <= MCP_DENIAL_AUDIT_ATTEMPTS;
    attempt += 1
  ) {
    const denialAuditAfter = await readDenialAuditEvents(
      `${options.artifactName}-audit-after-${String(attempt)}`,
    );
    policyDenied = denialAuditAfter?.some((event) => !priorDenialAuditEvents.has(event)) ?? false;
    if (policyDenied) break;
    if (attempt < MCP_DENIAL_AUDIT_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, MCP_DENIAL_AUDIT_RETRY_MS));
    }
  }
  return {
    after: countToolCalls(),
    before,
    policyDenied,
    result,
  };
}

export async function runOpenClawDeniedToolUpdateProof(
  host: HostCliClient,
  sandbox: SandboxClient,
  requests: Array<{ auth: string; rpcMethod?: string; rpcToolName?: string }>,
  sandboxName: string,
  mcpUrl: string,
): Promise<{
  after: number;
  before: number;
  clear: ShellProbeResult;
  commandsSucceeded: boolean;
  call: ShellProbeResult;
  lastCall: { auth: string; rpcMethod?: string; rpcToolName?: string } | undefined;
  replace: ShellProbeResult;
}> {
  const commandOptions = (artifactName: string) => ({
    artifactName,
    env: buildAvailabilityProbeEnv(),
    timeoutMs: 90_000,
  });
  const clear = await host.nemoclaw(
    [sandboxName, "mcp", "update", "fake", "--clear-deny-tools"],
    commandOptions("openclaw-clear-denied-tools"),
  );
  const before = requests.filter((request) => request.rpcMethod === "tools/call").length;
  const call = await runMcpProviderRewriteProbe(
    sandbox,
    sandboxName,
    mcpUrl,
    "tools/call",
    "allow",
    "openclaw-formerly-denied-tool-call",
    "FAKE_MCP_SECRET",
    MCP_BRIDGE_DENIED_TOOL_NAME,
  );
  const calls = requests.filter((request) => request.rpcMethod === "tools/call");
  const replace = await host.nemoclaw(
    [sandboxName, "mcp", "update", "fake", "--deny-tool", MCP_BRIDGE_DENIED_TOOL_SELECTOR],
    commandOptions("openclaw-restore-denied-tool"),
  );
  const denied = await runDeniedMcpToolCall(host, {
    agent: "openclaw",
    artifactName: "openclaw-restored-denied-tool-call",
    deniedTool: MCP_BRIDGE_DENIED_TOOL_NAME,
    mcpUrl,
    requests,
    sandbox,
    sandboxName,
    serverName: "fake",
  });
  const commandsSucceeded =
    [clear, call, replace].every((result) => !result.timedOut && result.exitCode === 0) &&
    resultText(call).includes(FAKE_MCP_STATUS_RESULT_TOKEN) &&
    calls.at(-1)?.rpcMethod === "tools/call" &&
    calls.at(-1)?.rpcToolName === MCP_BRIDGE_DENIED_TOOL_NAME &&
    !denied.result.timedOut &&
    denied.result.exitCode !== null &&
    denied.policyDenied &&
    /policy_denied|blocked by deny rule/iu.test(resultText(denied.result)) &&
    denied.after === denied.before;
  return {
    after: calls.length,
    before,
    call,
    clear,
    commandsSucceeded,
    lastCall: calls.at(-1),
    replace,
  };
}

/** Reproduce stale public pins independently of Cloudflare's DNS rotation schedule. */
export async function runOpenClawPublicPinRefreshProof(
  host: HostCliClient,
  sandbox: SandboxClient,
  sandboxName: string,
  mcpUrl: string,
): Promise<void> {
  const context = await inspectPolicyMutationContext(
    sandboxName,
    "exercise public MCP pin refresh",
  );
  const policy = YAML.parseDocument(context.basePolicyDocument);
  policy.setIn(["network_policies", "mcp_bridge_fake", "endpoints", 0, "allowed_ips"], ["8.8.8.8"]);
  try {
    expect(
      await setPolicyDocument(sandboxName, policy.toString(), { context, nonFatal: true }),
    ).toBe(true);
    const readDnsAudit = (suffix: string) =>
      sandbox.openshell(
        ["logs", sandboxName, "-n", "500", "--source", "sandbox", "--since", "2m"],
        {
          artifactName: `openclaw-stale-public-pins-dns-audit-${suffix}`,
          env: buildAvailabilityProbeEnv(),
          timeoutMs: 30_000,
        },
      );
    const dnsAuditBefore = await readDnsAudit("before");
    const denied = await runMcpProviderRewriteProbe(
      sandbox,
      sandboxName,
      mcpUrl,
      "tools/list",
      "deny-strict",
      "openclaw-stale-public-pins",
    );
    let policyDenied = denied.exitCode === 0 && !denied.timedOut && denied.signal === null;
    // Repeat only bounded audit reads; never retry the network probe.
    for (
      let attempt = 1;
      !policyDenied &&
      denied.exitCode === 1 &&
      !denied.timedOut &&
      denied.signal === null &&
      attempt <= 5;
      attempt += 1
    ) {
      policyDenied = isMcpProviderDnsPolicyDenial(
        denied,
        dnsAuditBefore,
        await readDnsAudit(`after-${attempt}`),
        new URL(mcpUrl).hostname,
      );
      if (!policyDenied && attempt < 5) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(policyDenied, `stale public pins deny the MCP connection: ${resultText(denied)}`).toBe(
      true,
    );
    const refreshed = await host.nemoclaw(
      [sandboxName, "mcp", "update", "fake", "--refresh-public-pins"],
      {
        artifactName: "openclaw-refresh-public-pins",
        env: buildAvailabilityProbeEnv(),
        timeoutMs: 90_000,
      },
    );
    assertExitZero(refreshed, "refresh live public MCP pins");
  } catch (error) {
    // Restore only on failure; the caller must prove the refreshed policy works.
    expect(
      await setPolicyDocument(sandboxName, context.basePolicyDocument, { nonFatal: true }),
    ).toBe(true);
    throw error;
  }
}

export async function runMcpProviderRewriteProbe(
  sandbox: SandboxClient,
  sandboxName: string,
  targetUrl: string,
  method: string,
  expectation: "allow" | "deny" | "deny-strict",
  artifactName: string,
  credentialKey = "FAKE_MCP_SECRET",
  toolName?: string,
): Promise<ShellProbeResult> {
  return sandbox.execShell(
    sandboxName,
    trustedSandboxShellScript(
      [
        "set -eu",
        `nemoclaw-start node - ${shellQuote(targetUrl)} ${shellQuote(method)} ${shellQuote(expectation)} ${shellQuote(credentialKey)}${toolName ? ` ${shellQuote(toolName)}` : ""} <<'NEMOCLAW_MCP_PROVIDER_REWRITE_PROBE'`,
        MCP_PROVIDER_REWRITE_PROBE_SOURCE,
        "NEMOCLAW_MCP_PROVIDER_REWRITE_PROBE",
      ].join("\n"),
    ),
    { artifactName, env: buildAvailabilityProbeEnv(), timeoutMs: 90_000 },
  );
}
const OPENCLAW_BASELINE_SCOPE_CAUSE =
  "its canonical CLI device did not receive the required baseline scopes";
const PORTABLE_HOST_LOCK_CONTENTION =
  /^Error: Failed to acquire lock on \/[^\n]*\/\.nemoclaw-portable-host\.lock after 120 retries(?:\. Recorded owner PID [1-9][0-9]* is still running\. Wait for it to finish\. Rerun this command to retry lock acquisition\.)?$/u;

function normalizeHermesTransportDiagnostic(diagnostic: string): string {
  return diagnostic
    .replace(ANSI_ESCAPE, "")
    .replaceAll("\u00d7", "x")
    .replaceAll("\u2502", "|")
    .replaceAll("\u251c\u2500\u25b6", "|->")
    .replaceAll("\u2570\u2500\u25b6", "|->")
    .split(/\r?\n/u)
    .map((line) => line.trim().replace(/\s+/gu, " "))
    .filter(Boolean)
    .join("\n");
}

interface McpStatusCommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

const HERMES_MCP_POST_ADD_NOT_READY = `code: 'The system is not in a state required for the operation's | execution', message: "sandbox is not ready"`;

function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Match the successful add result that reports OpenShell's post-reload not-ready state.
 * Remove this classifier when a committed Hermes add waits for its replacement sandbox to
 * expose the current credential revision before it returns (#9485).
 */
export function isHermesMcpAddPostProbeNotReady(
  adapter: string,
  result: McpStatusCommandResult,
): boolean {
  if (
    adapter !== "hermes-config" ||
    result.exitCode !== 0 ||
    result.signal !== null ||
    result.timedOut
  ) {
    return false;
  }
  const diagnostic = normalizeHermesTransportDiagnostic(
    `${result.stdout}\n${result.stderr}`,
  ).replace(/\s+/gu, " ");
  return (
    diagnostic.includes(" probe was inconclusive: Error: x ") &&
    diagnostic.includes(HERMES_MCP_POST_ADD_NOT_READY)
  );
}

/** Match only the structured status gap observed while a managed Hermes reload settles. */
export function isHermesMcpStatusAwaitingRestartSettlement(
  adapter: string,
  server: string,
  result: McpStatusCommandResult,
): boolean {
  if (
    adapter !== "hermes-config" ||
    result.exitCode !== 0 ||
    result.signal !== null ||
    result.timedOut ||
    result.stderr.trim() !== ""
  ) {
    return false;
  }

  let status: Record<string, unknown> | null = null;
  try {
    status = objectValue(JSON.parse(result.stdout) as unknown);
  } catch {
    return false;
  }
  if (!status) return false;

  const support = objectValue(status.support);
  const env = objectValue(status.env);
  const provider = objectValue(status.provider);
  const credentialResolution = objectValue(provider?.credentialResolution);
  const policy = objectValue(status.policy);
  const adapterStatus = objectValue(status.adapter);
  const warnings = status.warnings;
  return (
    status.server === server &&
    status.agent === "hermes" &&
    Array.isArray(warnings) &&
    warnings.length === 0 &&
    support?.supported === true &&
    support.mode === "bridge" &&
    support?.adapter === "hermes-config" &&
    Array.isArray(env?.names) &&
    env.names.length === 1 &&
    typeof env.names[0] === "string" &&
    Array.isArray(env.missing) &&
    env.missing.length === 0 &&
    env?.ready === true &&
    typeof provider?.name === "string" &&
    provider.name !== "" &&
    provider?.present === true &&
    provider.state === "configured" &&
    provider.attached === true &&
    provider.credentialReady === true &&
    credentialResolution?.ok === null &&
    credentialResolution.detail ===
      "probe skipped: the current OpenShell credential revision could not be observed" &&
    policy?.present === true &&
    typeof policy.name === "string" &&
    policy.name !== "" &&
    policy.state === "configured" &&
    adapterStatus?.registered === null &&
    adapterStatus.detail ===
      "Adapter inspection was skipped because the current OpenShell credential revision could not be observed."
  );
}

function statusAdapterRegistration(result: McpStatusCommandResult): boolean | null {
  if (result.exitCode !== 0 || result.signal !== null || result.timedOut) return null;
  try {
    const status = objectValue(JSON.parse(result.stdout) as unknown);
    const adapter = objectValue(status?.adapter);
    return typeof adapter?.registered === "boolean" ? adapter.registered : null;
  } catch {
    return null;
  }
}

type HermesRegistrationObservation =
  | { source: "cached-status"; result: McpStatusCommandResult }
  | { source: "direct-credential"; result: McpStatusCommandResult }
  | { source: "direct-adapter"; result: McpStatusCommandResult };

/**
 * Retry one read-only adapter observation after the exact managed-reload readiness gap.
 * Attempt one consumes the already-captured status result. It must not invoke `mcp status`
 * again because that command can recover gateway state. Attempt two reads and validates the
 * credential revision. It inspects Hermes config only when the revision and bridge entry are valid.
 */
export async function confirmHermesMcpRegistrationAfterRestartSettlement(options: {
  adapter: string;
  server: string;
  committedAddResult: McpStatusCommandResult;
  initialStatusResult: McpStatusCommandResult;
  observeCurrentRegistration: () => Promise<
    Exclude<HermesRegistrationObservation, { source: "cached-status" }>
  >;
  sleep?: (milliseconds: number) => Promise<void>;
  onEvidence?: (evidence: RetryEvidence) => Promise<void> | void;
}): Promise<{ registered: boolean; evidence: RetryEvidence }> {
  const execution = await runBoundedRetry<HermesRegistrationObservation>({
    operation: "mcp-bridge.hermes-registration-observation",
    owner: "mcp-bridge",
    idempotence: "read-only",
    maxAttempts: 2,
    delayMs: HERMES_MCP_STATUS_RETRY_DELAY_MS,
    run: async (attempt) =>
      attempt === 1
        ? { source: "cached-status", result: options.initialStatusResult }
        : options.observeCurrentRegistration(),
    classify: (value, error) => {
      if (error !== undefined || value === undefined) {
        return { outcome: "failed", failureClass: "deterministic" } as const;
      }
      if (value.source === "cached-status") {
        if (
          isHermesMcpAddPostProbeNotReady(options.adapter, options.committedAddResult) &&
          isHermesMcpStatusAwaitingRestartSettlement(options.adapter, options.server, value.result)
        ) {
          return { outcome: "failed", failureClass: "transient-external" } as const;
        }
        return statusAdapterRegistration(value.result) === true
          ? ({ outcome: "passed" } as const)
          : ({ outcome: "failed", failureClass: "deterministic" } as const);
      }
      if (value.source !== "direct-adapter") {
        return { outcome: "failed", failureClass: "deterministic" } as const;
      }
      const registered =
        value.result.exitCode === 0 &&
        value.result.signal === null &&
        !value.result.timedOut &&
        value.result.stderr.trim() === "" &&
        value.result.stdout.trim() === "registered";
      return registered
        ? ({ outcome: "passed" } as const)
        : ({ outcome: "failed", failureClass: "deterministic" } as const);
    },
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.onEvidence ? { onEvidence: options.onEvidence } : {}),
  });
  return { registered: execution.outcome === "passed", evidence: execution.evidence };
}

function hermesEntryFromStatus(
  result: McpStatusCommandResult,
  expected: { server: string; url: string; credentialEnvName: string },
): McpSourceEntry | null {
  try {
    const status = objectValue(JSON.parse(result.stdout) as unknown);
    const provider = objectValue(status?.provider);
    const policy = objectValue(status?.policy);
    if (
      status?.server !== expected.server ||
      status.agent !== "hermes" ||
      status.url !== expected.url ||
      typeof provider?.name !== "string" ||
      provider.name === "" ||
      typeof policy?.name !== "string" ||
      policy.name === ""
    ) {
      return null;
    }
    return {
      server: expected.server,
      agent: "hermes",
      adapter: "hermes-config",
      url: expected.url,
      env: [expected.credentialEnvName],
      providerName: provider.name,
      policyName: policy.name,
    };
  } catch {
    return null;
  }
}

/** Read concurrent status once, then confirm only an unknown Hermes registration directly. */
export async function readConcurrentMcpStatusAndConfirmHermesRegistration(options: {
  clients: {
    artifacts: Pick<ArtifactSink, "writeJson">;
    host: Pick<HostCliClient, "nemoclaw">;
    sandbox: Pick<SandboxClient, "execShell">;
  };
  committedAddResult: McpStatusCommandResult;
  credentialEnvName: string;
  env: Record<string, string>;
  redactionValues: string[];
  scenario: {
    artifactPrefix: string;
    expectedAdapter: string;
    mcpUrl: string;
    sandboxName: string;
  };
  server: string;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<{ result: McpStatusCommandResult; registered: boolean }> {
  const result = await options.clients.host.nemoclaw(
    [options.scenario.sandboxName, "mcp", "status", options.server, "--json"],
    {
      artifactName: `${options.scenario.artifactPrefix}-mcp-concurrent-add-coherent-status`,
      env: options.env,
      redactionValues: options.redactionValues,
      timeoutMs: 60_000,
    },
  );
  if (options.scenario.expectedAdapter !== "hermes-config") {
    return { result, registered: statusAdapterRegistration(result) === true };
  }

  const confirmation = await confirmHermesMcpRegistrationAfterRestartSettlement({
    adapter: options.scenario.expectedAdapter,
    server: options.server,
    committedAddResult: options.committedAddResult,
    initialStatusResult: result,
    observeCurrentRegistration: async () => {
      const revision = await options.clients.sandbox.execShell(
        options.scenario.sandboxName,
        trustedSandboxShellScript(
          buildMcpCredentialRevisionObservationCommand(options.credentialEnvName),
        ),
        {
          artifactName: `${options.scenario.artifactPrefix}-mcp-concurrent-status-restart-settlement-credential-revision`,
          env: buildAvailabilityProbeEnv(),
          redactionValues: options.redactionValues,
          timeoutMs: 60_000,
        },
      );
      const observedRevision = revision.stdout.trim();
      const entry = hermesEntryFromStatus(result, {
        server: options.server,
        url: options.scenario.mcpUrl,
        credentialEnvName: options.credentialEnvName,
      });
      if (
        revision.exitCode !== 0 ||
        revision.signal !== null ||
        revision.timedOut ||
        revision.stderr.trim() !== "" ||
        !/^(?:v[0-9]{1,20}|s[a-f0-9]{64})$/u.test(observedRevision) ||
        entry === null
      ) {
        return { source: "direct-credential", result: revision } as const;
      }
      return {
        source: "direct-adapter",
        result: await options.clients.sandbox.execShell(
          options.scenario.sandboxName,
          trustedSandboxShellScript(
            buildHermesMcpStatusCommand(entry, observedRevision as McpAttachedCredentialRevision),
          ),
          {
            artifactName: `${options.scenario.artifactPrefix}-mcp-concurrent-status-restart-settlement-adapter-registration`,
            env: buildAvailabilityProbeEnv(),
            redactionValues: options.redactionValues,
            timeoutMs: 60_000,
          },
        ),
      } as const;
    },
    onEvidence: async (evidence) => {
      await options.clients.artifacts.writeJson(
        "retry/hermes-mcp-concurrent-registration-restart-settlement.json",
        evidence,
      );
    },
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });
  return { result, registered: confirmation.registered };
}

export function isRetryableOpenClawBaselineScopeOnboardFailure(
  agent: string,
  sandboxName: string,
  result: {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
  },
): boolean {
  if (
    agent !== "openclaw" ||
    result.exitCode === null ||
    result.exitCode === 0 ||
    result.signal !== null ||
    result.timedOut
  ) {
    return false;
  }
  const expected = `OpenClaw onboarding for '${sandboxName}' is incomplete because ${OPENCLAW_BASELINE_SCOPE_CAUSE}. Resume or rerun onboarding.`;
  return `${result.stdout}\n${result.stderr}`
    .replace(ANSI_ESCAPE, "")
    .split(/\r?\n/u)
    .some((line) => line.trim() === expected);
}

export async function retryOpenClawBaselineScopeOnboardFailure<
  T extends {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
  },
>(options: {
  agent: string;
  sandboxName: string;
  initialResult: T;
  retry: () => Promise<T>;
}): Promise<T> {
  return isRetryableOpenClawBaselineScopeOnboardFailure(
    options.agent,
    options.sandboxName,
    options.initialResult,
  )
    ? options.retry()
    : options.initialResult;
}

export async function retryAfterConcurrentAddTransientFailure<T>(options: {
  committedBridgeVerified: boolean;
  diagnostic: string;
  originalResult: T;
  retry: () => Promise<T>;
}): Promise<T> {
  if (!options.committedBridgeVerified) {
    throw new Error("Concurrent add retry requires a verified committed bridge");
  }
  if (/already exists/iu.test(options.diagnostic)) return options.originalResult;
  const diagnostic = normalizeHermesTransportDiagnostic(options.diagnostic);
  if (!PORTABLE_HOST_LOCK_CONTENTION.test(diagnostic)) {
    throw new Error("rejected concurrent add was not a known transient failure");
  }
  return options.retry();
}

export async function retryHermesGatewayDraining<T extends HermesMcpCommandResult>(options: {
  initialResult: T;
  retry: (attempt: number) => Promise<T>;
  wait?: (milliseconds: number) => Promise<void>;
}): Promise<T> {
  const wait =
    options.wait ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  let result = options.initialResult;
  for (
    let attempt = 1;
    attempt <= HERMES_GATEWAY_DRAINING_RETRIES && isHermesGatewayDrainingResponse(result);
    attempt += 1
  ) {
    await wait(HERMES_GATEWAY_DRAINING_RETRY_DELAY_MS);
    result = await options.retry(attempt);
  }
  return result;
}

export async function restartBridgeWithoutHostSecret(
  host: HostCliClient,
  sandboxName: string,
  artifactPrefix: string,
): Promise<void> {
  const restart = await host.nemoclaw([sandboxName, "mcp", "restart", "fake"], {
    artifactName: `${artifactPrefix}-mcp-restart-provider-reuse`,
    env: buildAvailabilityProbeEnv(),
    redactionValues: MCP_BRIDGE_TEST_REDACTION_VALUES,
    timeoutMs: 12 * 60_000,
  });
  assertExitZero(restart, `${artifactPrefix} mcp restart without host secret`);
}

/** Register after acquired resources so failure evidence precedes destructive cleanup. */
export function trackMcpFailureDiagnostics(
  cleanup: Pick<CleanupRegistry, "trackDisposable">,
  host: HostCliClient,
  bridge: { sandboxName: string; artifactPrefix: string },
  toolChallenge: string,
  capture = captureSandboxFailureDiagnostics,
): () => void {
  let completed = false;
  cleanup.trackDisposable("capture OpenClaw MCP lifecycle failure diagnostics", async () => {
    if (!completed)
      await capture(
        host,
        { exitCode: 1, timedOut: false },
        {
          sandboxName: bridge.sandboxName,
          artifactPrefix: `${bridge.artifactPrefix}-mcp-lifecycle`,
          env: buildAvailabilityProbeEnv(),
          redactionValues: [...MCP_BRIDGE_TEST_REDACTION_VALUES, toolChallenge],
          captureOpenClawOwner: true,
        },
      );
  });
  return () => {
    completed = true;
  };
}

/** Retain native Doctor phase timings through both complete-home rebuilds. */
export async function enableOpenClawDoctorPhaseTrace(
  sandbox: SandboxClient,
  sandboxName: string,
): Promise<void> {
  await sandbox.execShell(
    sandboxName,
    trustedSandboxShellScript(
      [
        "python3 -I - <<'PY'",
        "import os, stat",
        'value = b"\\nOPENCLAW_GATEWAY_STARTUP_TRACE=1\\n"',
        'fd = os.open("/sandbox/.openclaw/.env", os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)',
        "try:",
        "    entry = os.fstat(fd)",
        "    if not stat.S_ISREG(entry.st_mode) or entry.st_uid != os.getuid() or entry.st_nlink != 1 or entry.st_size + len(value) > 1048576:",
        '        raise RuntimeError("Unsafe OpenClaw diagnostic environment file")',
        "    if os.write(fd, value) != len(value):",
        '        raise RuntimeError("Incomplete OpenClaw diagnostic environment write")',
        "    os.fsync(fd)",
        "finally:",
        "    os.close(fd)",
        "PY",
      ].join("\n"),
    ),
    {
      artifactName: "openclaw-enable-doctor-phase-trace",
      env: buildAvailabilityProbeEnv(),
      redactionValues: MCP_BRIDGE_TEST_REDACTION_VALUES,
      timeoutMs: 10_000,
    },
  );
}

export async function rebuildWithoutMcpHostSecret(
  host: HostCliClient,
  sandboxName: string,
  artifactPrefix: string,
  envOverlay: NodeJS.ProcessEnv = {},
): Promise<void> {
  const rebuild = await host.nemoclaw([sandboxName, "rebuild", "--yes"], {
    artifactName: `${artifactPrefix}-rebuild-with-provider-backed-mcp`,
    env: {
      ...buildMcpBridgeExactMainEnv({ envOverlay }),
      COMPATIBLE_API_KEY: MCP_BRIDGE_TEST_CREDENTIALS.compatibleEndpoint,
      NEMOCLAW_REBUILD_VERBOSE: "1",
      NVIDIA_INFERENCE_API_KEY: MCP_BRIDGE_TEST_CREDENTIALS.compatibleEndpoint,
    },
    redactionValues: [
      MCP_BRIDGE_TEST_CREDENTIALS.compatibleEndpoint,
      MCP_BRIDGE_TEST_CREDENTIALS.host,
      MCP_BRIDGE_TEST_CREDENTIALS.rotatedHost,
    ],
    timeoutMs: 25 * 60_000,
  });
  await captureSandboxFailureDiagnostics(host, rebuild, {
    sandboxName,
    artifactPrefix: `${artifactPrefix}-rebuild`,
    redactionValues: MCP_BRIDGE_TEST_REDACTION_VALUES,
    captureGatewayLog: true,
    captureOpenClawOwner: artifactPrefix.startsWith("openclaw"),
    env: {
      ...buildMcpBridgeExactMainEnv({ envOverlay }),
      OPENSHELL_GATEWAY: process.env.OPENSHELL_GATEWAY ?? "nemoclaw",
    },
  }).catch(() => undefined);
  assertExitZero(rebuild, `${artifactPrefix} rebuild without MCP host secret`);
}

export const DEEPAGENTS_MCP_CALL_TIMEOUT_MS = 5 * 60_000;
const MISSING_TOOLS =
  "mock protocol error: search_tools was not visible before progressive discovery;";
const POLICY_TRANSITION = "[reason:L7 tunnel closed before inspection because policy changed: ";
const DENIED_CONNECTION =
  /^\[(\d+(?:\.\d+)?)\]\s+\[sandbox\]\s+\[OCSF\s*\]\s+\[ocsf\]\s+NET:OPEN\s+\[MED\]\s+DENIED /u;

/** Match the pinned OpenShell generation guard, never an ordinary policy denial. */
export function hasPolicyTransition(
  logs: string,
  targetUrl: string,
  result: Pick<ShellProbeResult, "startedAt" | "finishedAt">,
): boolean {
  if (!URL.canParse(targetUrl)) return false;
  const target = new URL(targetUrl);
  const endpoint = `${target.hostname}:${target.port || "443"} [`;
  const start = Date.parse(result.startedAt ?? "");
  const end = Date.parse(result.finishedAt ?? "");
  if (
    target.protocol !== "https:" ||
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    end < start
  )
    return false;
  return logs.split(/\r?\n/u).some((line) => {
    const event = DENIED_CONNECTION.exec(line);
    const at = event ? Number(event[1]) * 1000 : Number.NaN;
    return (
      at >= start &&
      at <= end &&
      (line.includes(`DENIED ${endpoint}`) || line.includes(` -> ${endpoint}`)) &&
      line.includes(POLICY_TRANSITION)
    );
  });
}

/** Keep raw proxy logs in memory; retry artifacts contain only the classification. */
async function readPolicyTransition(options: {
  host: Pick<HostCliClient, "command" | "openshellCommandPath">;
  sandboxName: string;
  targetUrl: string;
  result: ShellProbeResult;
  remainingMs: number;
}): Promise<boolean> {
  const logs = await options.host.command(
    options.host.openshellCommandPath,
    ["logs", options.sandboxName, "-n", "4000", "--since", "5m", "--source", "sandbox"],
    {
      artifactName: "deepagents-policy-transition-observation",
      env: buildAvailabilityProbeEnv(),
      timeoutMs: Math.max(1, Math.min(10_000, Math.floor(options.remainingMs))),
      killGraceMs: 0,
      captureLimitBytes: 4 * 1024 * 1024,
      persistArtifacts: false,
    },
  );
  return (
    logs.exitCode === 0 &&
    logs.signal === null &&
    !logs.timedOut &&
    !logs.stdout.startsWith("[shell-probe omitted ") &&
    hasPolicyTransition(logs.stdout, options.targetUrl, options.result)
  );
}

/** Reconcile the controlled mock's zero tool calls before repeating native discovery. */
export async function retryDeepAgentsPolicyTransition<T extends ShellProbeResult>(options: {
  agent: string;
  initialResult: T;
  resultToken: string;
  targetUrl?: string | undefined;
  host: Pick<HostCliClient, "command" | "openshellCommandPath">;
  sandboxName: string;
  deadline: number;
  noToolCall: () => boolean;
  retry: (attempt: number) => Promise<T>;
  writeEvidence?: ((evidence: RetryEvidence) => Promise<void>) | undefined;
  now?: () => number;
  observe?: (result: T, remainingMs: number) => Promise<boolean>;
}): Promise<T> {
  if (
    options.agent !== "langchain-deepagents-code" ||
    !options.targetUrl ||
    !options.writeEvidence
  ) {
    return options.initialResult;
  }
  const now = options.now ?? (() => performance.now());
  let transition = false;
  const outcome = await runBoundedRetry({
    operation: "native-mcp-discovery-policy-transition",
    owner: "mcp-bridge-deepagents",
    idempotence: "reconciled-mutation",
    maxAttempts: 2,
    run: async (attempt) => {
      transition = false;
      if (attempt > 1 && now() >= options.deadline) return options.initialResult;
      const result = attempt === 1 ? options.initialResult : await options.retry(attempt);
      const remainingMs = options.deadline - now();
      if (
        result.exitCode === 0 &&
        result.signal === null &&
        !result.timedOut &&
        result.stdout.includes(MISSING_TOOLS) &&
        !result.stdout.includes(options.resultToken) &&
        options.noToolCall() &&
        remainingMs > 0
      ) {
        transition = await (options.observe
          ? options.observe(result, remainingMs)
          : readPolicyTransition({
              host: options.host,
              sandboxName: options.sandboxName,
              targetUrl: options.targetUrl!,
              result,
              remainingMs,
            }));
      }
      return result;
    },
    classify: (result) =>
      result?.exitCode === 0 &&
      result.signal === null &&
      !result.timedOut &&
      result.stdout.includes(options.resultToken)
        ? { outcome: "passed" }
        : {
            outcome: "failed",
            failureClass: transition ? "transient-external" : "ambiguous-mutation",
          },
    reconcile: () => Promise.resolve(options.noToolCall() && now() < options.deadline),
    onEvidence: options.writeEvidence,
  });
  return outcome.value ?? options.initialResult;
}

/** Keep native command execution and bounded recovery in the existing reliability owner. */
export async function runMcpAdapterToolCall(
  host: HostCliClient,
  sandbox: SandboxClient,
  options: {
    agent: "openclaw" | "hermes" | "langchain-deepagents-code";
    sandboxName: string;
    artifactName: string;
    resultToken: string;
    toolChallenge: string;
    model: string;
    mcpUrl?: string | undefined;
    artifacts?: Pick<ArtifactSink, "writeJson"> | undefined;
    noToolCall: () => boolean;
  },
): Promise<{ result: ShellProbeResult; redactionValues: string[] }> {
  const prompt = `Call the fake MCP tool exactly once with challenge ${options.toolChallenge} and return its result verbatim.`;
  const hermesPayload = JSON.stringify({
    model: options.model,
    messages: [{ role: "user", content: prompt }],
    max_tokens: 256,
  });
  // ShellProbe redacts these values before it returns command output or writes
  // artifacts. The HTTP assertion redacts them again before Vitest formats a
  // bounded failure preview.
  const hermesRedactionValues = [
    MCP_BRIDGE_TEST_CREDENTIALS.host,
    MCP_BRIDGE_TEST_CREDENTIALS.rotatedHost,
    MCP_BRIDGE_TEST_CREDENTIALS.compatibleEndpoint,
    options.toolChallenge,
    prompt,
    hermesPayload,
  ];
  const command =
    options.agent === "openclaw"
      ? `nemoclaw-start openclaw agent --agent main --json --thinking off --session-id ${shellQuote(`mcp-e2e-native-${options.artifactName}`)} -m ${shellQuote(prompt)}`
      : options.agent === "hermes"
        ? [
            ...HERMES_MCP_ENV_LOAD_COMMANDS,
            buildHermesMcpChatProbeScript(hermesPayload, options.resultToken),
          ].join("\n")
        : `nemoclaw-start dcode -n ${JSON.stringify(prompt)}`;
  const deadline = performance.now() + DEEPAGENTS_MCP_CALL_TIMEOUT_MS;
  const runToolCall = (artifactName: string) =>
    sandbox.execShell(
      options.sandboxName,
      trustedSandboxShellScript(["set -eu", command].join("\n")),
      {
        artifactName,
        env: buildAvailabilityProbeEnv(),
        captureLimitBytes:
          options.agent === "hermes" ? HERMES_MCP_FAILURE_CAPTURE_BYTES : undefined,
        redactionValues: options.agent === "hermes" ? hermesRedactionValues : [],
        timeoutMs:
          options.agent === "langchain-deepagents-code"
            ? Math.max(1, Math.floor(deadline - performance.now()))
            : 5 * 60_000,
      },
    );
  const initialResult = await runToolCall(options.artifactName);
  const result =
    options.agent === "hermes"
      ? await retryHermesGatewayDraining({
          initialResult,
          retry: (attempt) =>
            runToolCall(`${options.artifactName}-gateway-draining-retry-${attempt}`),
        })
      : await retryDeepAgentsPolicyTransition({
          agent: options.agent,
          initialResult,
          resultToken: options.resultToken,
          targetUrl: options.mcpUrl,
          host,
          sandboxName: options.sandboxName,
          deadline,
          noToolCall: options.noToolCall,
          retry: (attempt) => runToolCall(`${options.artifactName}-policy-stale-retry-${attempt}`),
          writeEvidence: options.artifacts
            ? async (evidence) => {
                await options.artifacts!.writeJson(
                  `${options.artifactName}-retry-evidence.json`,
                  evidence,
                );
              }
            : undefined,
        });
  return { result, redactionValues: hermesRedactionValues };
}
