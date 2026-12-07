// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { captureSandboxFailureDiagnostics } from "../fixtures/sandbox-failure-diagnostics.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hashCredential } from "../../../src/lib/security/credential-hash.ts";
import { getSandbox, updateSandbox } from "../../../src/lib/state/registry.ts";
import { execTimeout, testTimeoutOptions } from "../../helpers/timeouts";
import { buildAvailabilityProbeEnv } from "../fixtures/availability-env.ts";
import { assertExitZero, resultText } from "../fixtures/clients/command.ts";
import type { HostCliClient } from "../fixtures/clients/host.ts";
import {
  type SandboxClient,
  sandboxAccessEnv,
  validateSandboxName,
} from "../fixtures/clients/sandbox.ts";
import { expect, test } from "../fixtures/e2e-test.ts";
import { startFakeDockerApi } from "../fixtures/fake-docker-api.ts";
import { startFakeOpenAiCompatibleServer } from "../fixtures/fake-openai-compatible.ts";
import {
  applyFixtureProviderPolicyEndpoint,
  clearFixtureProviderPolicyEndpoint,
} from "../fixtures/gateway-providers.ts";
import { parseOpenClawAgentText } from "../fixtures/openclaw-agent-output.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";
import {
  acceptForcedTelegramRebuild,
  readSandboxId,
  registerTelegramPeer,
  openClawHasConfiguredTelegram,
  telegramArtifactContainsCredential,
  type OpenClawTelegramState,
} from "./channels-add-remove-helpers.ts";
import { channelPlanStateErrors } from "./channels-stop-start-plan-state.ts";
import { sendWithInstalledTelegramRuntime } from "./messaging-providers-telegram-runtime-proof.ts";

// Preserve the user-visible contract: onboard OpenClaw without messaging,
// add Telegram later, rebuild through the real CLI/OpenShell boundary, verify
// registry/gateway/policy/in-sandbox state, then remove Telegram and rebuild
// back to a clean state.

const TEST_SANDBOX_PREFIX = "e2e-ch-add-remove";
const SANDBOX_NAME = process.env.NEMOCLAW_SANDBOX_NAME ?? TEST_SANDBOX_PREFIX;
validateSandboxName(SANDBOX_NAME);

const REGISTRY_FILE = path.join(process.env.HOME ?? os.homedir(), ".nemoclaw", "sandboxes.json");
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? "test-fake-telegram-token-add-remove-e2e";
const TELEGRAM_ALLOWED_IDS = process.env.TELEGRAM_ALLOWED_IDS ?? "123456789";
const TELEGRAM_REQUIRE_MENTION = process.env.TELEGRAM_REQUIRE_MENTION ?? "0";
const FIXTURE_SLACK_BOT_TOKEN = "xoxb-fake-channels-add-remove";
const FIXTURE_SLACK_APP_TOKEN = "xapp-fake-channels-add-remove";
const PROVIDER_NAME = `${SANDBOX_NAME}-telegram-bridge`;
const BASELINE_API_KEY = "channels-add-remove-baseline-credential";
const BASELINE_MODEL = "channels-add-remove-baseline-model";
const ONBOARD_ARGS = [
  "onboard",
  "--non-interactive",
  "--yes",
  "--yes-i-accept-third-party-software",
];

const TEST_TIMEOUT_MS = Number(process.env.NEMOCLAW_E2E_TIMEOUT_SECONDS ?? 4_500) * 1_000;
const ONBOARD_TIMEOUT_MS = execTimeout(25 * 60_000);
const REBUILD_TIMEOUT_MS = 30 * 60_000;
const COMMAND_TIMEOUT_MS = 2 * 60_000;

type JsonRecord = Record<string, unknown>;

interface RegistrySandboxEntry extends JsonRecord {
  messaging?: {
    schemaVersion?: unknown;
    plan?: JsonRecord;
  };
}

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, "");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isFakeTelegramToken(value: string): boolean {
  return value.includes("fake");
}

function baseEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...buildAvailabilityProbeEnv(),
    NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
    NEMOCLAW_NON_INTERACTIVE: "1",
    NEMOCLAW_SANDBOX_NAME: SANDBOX_NAME,
    OPENSHELL_GATEWAY: "nemoclaw",
    NEMOCLAW_SKIP_SLACK_AUTH_VALIDATION: "1",
    ...extra,
  };
}

function channelEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return baseEnv({
    TELEGRAM_ALLOWED_IDS,
    TELEGRAM_BOT_TOKEN: TELEGRAM_TOKEN,
    TELEGRAM_REQUIRE_MENTION,
    ...(isFakeTelegramToken(TELEGRAM_TOKEN) ? { NEMOCLAW_SKIP_TELEGRAM_REACHABILITY: "1" } : {}),
    ...extra,
  });
}

function redactionValues(apiKey: string): string[] {
  return [apiKey, TELEGRAM_TOKEN, FIXTURE_SLACK_BOT_TOKEN, FIXTURE_SLACK_APP_TOKEN].filter(
    (value) => value.length > 0,
  );
}

async function bestEffortPreclean(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch {
    // Cleanup and pre-cleanup must not mask the primary phase failure.
  }
}

async function onboardWithLocalBaseline(host: HostCliClient, endpointUrl: string): Promise<void> {
  const result = await host.nemoclaw(ONBOARD_ARGS, {
    artifactName: "onboard-channels-add-remove",
    env: baseEnv({
      COMPATIBLE_API_KEY: BASELINE_API_KEY,
      NEMOCLAW_AGENT: "openclaw",
      NEMOCLAW_COMPAT_MODEL: BASELINE_MODEL,
      NEMOCLAW_ENDPOINT_URL: endpointUrl,
      NEMOCLAW_MODEL: BASELINE_MODEL,
      NEMOCLAW_PREFERRED_API: "openai-completions",
      NEMOCLAW_PROVIDER: "custom",
    }),
    redactionValues: [BASELINE_API_KEY],
    timeoutMs: ONBOARD_TIMEOUT_MS,
  });
  assertExitZero(result, "channels add/remove baseline onboarding");
}

function readSandboxEntry(): RegistrySandboxEntry {
  const registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8")) as {
    sandboxes?: Record<string, RegistrySandboxEntry>;
  };
  const entry = registry.sandboxes?.[SANDBOX_NAME];
  if (!entry) throw new Error(`sandbox ${SANDBOX_NAME} missing from registry`);
  return entry;
}

function planArray(plan: JsonRecord, key: string): JsonRecord[] {
  const value = plan[key];
  return Array.isArray(value)
    ? (value.filter((item) => item && typeof item === "object") as JsonRecord[])
    : [];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function messagingPlan(): JsonRecord {
  const state = readSandboxEntry().messaging;
  expect(state?.schemaVersion, "messaging state missing or schemaVersion != 1").toBe(1);
  const plan = state?.plan ?? {};
  expect(plan.sandboxName, "messaging.plan.sandboxName mismatch").toBe(SANDBOX_NAME);
  return plan;
}

function expectChannelPlanState(
  plan: JsonRecord,
  channelId: "telegram" | "slack",
  expected: "active" | "removed",
  context: string,
) {
  expect(
    channelPlanStateErrors(plan, {
      agent: "openclaw",
      channelId,
      credentialBindingRequired: true,
      expected,
      sandboxName: SANDBOX_NAME,
    }),
    context,
  ).toEqual([]);
}

function expectActiveHostTelegramPlan(
  context: string,
  requireMention = TELEGRAM_REQUIRE_MENTION,
): void {
  const plan = messagingPlan();
  expectChannelPlanState(plan, "telegram", "active", context);
  const channel = planArray(plan, "channels").find((item) => item.channelId === "telegram");
  const inputs = planArray(channel ?? {}, "inputs");
  const inputValue = (id: string): unknown => inputs.find((input) => input.inputId === id)?.value;
  expect(inputValue("allowedIds"), `allowedIds input mismatch ${context}`).toBe(
    TELEGRAM_ALLOWED_IDS,
  );
  expect(inputValue("requireMention"), `requireMention input mismatch ${context}`).toBe(
    requireMention,
  );
  expect(
    planArray(plan, "credentialBindings").some(
      (entry) => entry.channelId === "telegram" && entry.providerEnvKey === "TELEGRAM_BOT_TOKEN",
    ),
    `telegram TELEGRAM_BOT_TOKEN credential binding missing ${context}`,
  ).toBe(true);
}

function expectSlackAppBinding(plan: JsonRecord, available: boolean, context: string): void {
  expectChannelPlanState(plan, "slack", "active", context);
  const app = planArray(plan, "credentialBindings").find(
    (binding) => binding.channelId === "slack" && binding.providerEnvKey === "SLACK_APP_TOKEN",
  );
  expect(app?.credentialAvailable, context).toBe(available);
  expect(app?.credentialHash, context).toBe(hashCredential(FIXTURE_SLACK_APP_TOKEN));
}

function expectQueuedTelegramRemoval(context: string): void {
  const plan = messagingPlan();
  const channel = planArray(plan, "channels").find((item) => item.channelId === "telegram");
  expect(channel, `telegram removal tombstone missing ${context}`).toMatchObject({
    active: false,
    configured: false,
    disabled: true,
  });
  expect(stringArray(plan.disabledChannels), `telegram not queued disabled ${context}`).toContain(
    "telegram",
  );
  expect(
    planArray(plan, "credentialBindings").some((entry) => entry.channelId === "telegram"),
    `telegram credential binding still present ${context}`,
  ).toBe(false);
}

async function expectSandboxReady(
  sandbox: SandboxClient,
  artifactName: string,
): Promise<ShellProbeResult> {
  const result = await sandbox.list({
    artifactName,
    env: sandboxAccessEnv(),
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  assertExitZero(result, "openshell sandbox list");
  const lines = stripAnsi(resultText(result)).split(/\r?\n/);
  expect(
    lines.some((line) => {
      const trimmed = line.trim();
      const [name] = trimmed.split(/\s+/);
      return name === SANDBOX_NAME && /\bReady\b/i.test(trimmed);
    }),
    `${SANDBOX_NAME} was not Ready:\n${resultText(result)}`,
  ).toBe(true);
  return result;
}

async function expectProviderAbsent(host: HostCliClient, artifactName: string): Promise<void> {
  const result = await host.command("openshell", ["provider", "get", PROVIDER_NAME], {
    artifactName,
    env: baseEnv(),
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  const text = stripAnsi(resultText(result));
  expect(result.exitCode, `${PROVIDER_NAME} unexpectedly exists:\n${resultText(result)}`).not.toBe(
    0,
  );
  expect(
    /not found|does not exist|no provider|unknown provider/i.test(text),
    `${PROVIDER_NAME} absence check failed for an unexpected reason:\n${resultText(result)}`,
  ).toBe(true);
}

/** Read non-secret Telegram activation state from the rendered OpenClaw config. */
async function readOpenClawTelegramState(
  sandbox: SandboxClient,
  artifactName: string,
): Promise<OpenClawTelegramState> {
  const result = await sandbox.exec(
    SANDBOX_NAME,
    [
      "python3",
      "-c",
      [
        "import json, os, re",
        "data=json.load(open('/sandbox/.openclaw/openclaw.json'))",
        "channels=data.get('channels', {})",
        "plugins=data.get('plugins', {}).get('entries', {})",
        "channel=channels.get('telegram', {})",
        "plugin=plugins.get('telegram', {})",
        "accounts=channel.get('accounts', {})",
        "account_values=list(accounts.values()) if isinstance(accounts, dict) else []",
        "runtime_token=os.environ.get('TELEGRAM_BOT_TOKEN', '')",
        "runtime_state='revision-scoped' if re.fullmatch(r'openshell:resolve:env:v[0-9]+_TELEGRAM_BOT_TOKEN', runtime_token) else ('unexpected' if runtime_token else 'missing')",
        "gateway_log=open('/tmp/gateway.log').read().splitlines()[-400:] if os.path.exists('/tmp/gateway.log') else []",
        "gateway_output='\\n'.join(gateway_log)",
        "gateway_ready='runtime credential is ready (revision-scoped)' in gateway_output and not re.search(r'TELEGRAM_BOT_TOKEN is missing|identityless canonical placeholder|placeholder is malformed|credential placeholder mismatch|available from a non-placeholder source', gateway_output)",
        "state={'channelPresent': 'telegram' in channels, 'pluginPresent': 'telegram' in plugins, 'channelEnabled': channel.get('enabled') is True, 'pluginEnabled': plugin.get('enabled') is True, 'accountPresent': len(account_values) > 0, 'accountEnabled': any(isinstance(account, dict) and account.get('enabled') is True for account in account_values), 'credentialPresent': any(isinstance(account, dict) and ('botToken' in account or 'token' in account) for account in account_values), 'runtimeCredentialState': runtime_state, 'gatewayCredentialReady': gateway_ready}",
        "print(json.dumps(state))",
      ].join("; "),
    ],
    {
      artifactName,
      env: sandboxAccessEnv(),
      timeoutMs: COMMAND_TIMEOUT_MS,
    },
  );
  assertExitZero(result, "read /sandbox/.openclaw/openclaw.json");
  const output = stripAnsi(result.stdout).trim().split(/\r?\n/).at(-1) ?? "";
  return JSON.parse(output) as OpenClawTelegramState;
}

/** Detect an active policy preset in the human-readable policy listing. */
function policyListHasActivePreset(output: string, preset: string): boolean {
  const activePreset = new RegExp(`^\\s*\\u25cf\\s+${escapeRegex(preset)}\\b`, "im");
  return activePreset.test(stripAnsi(output));
}

async function expectPolicyPreset(
  host: HostCliClient,
  preset: string,
  expected: "applied" | "not-applied",
  artifactName: string,
): Promise<void> {
  const result = await host.nemoclaw([SANDBOX_NAME, "policy-list"], {
    artifactName,
    env: baseEnv(),
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  assertExitZero(result, `nemoclaw ${SANDBOX_NAME} policy-list`);
  const applied = policyListHasActivePreset(resultText(result), preset);
  expect(applied, `${preset} preset expected ${expected}:\n${resultText(result)}`).toBe(
    expected === "applied",
  );
}

function artifactFiles(root: string): string[] {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const candidate = path.join(root, entry.name);
    if (entry.isDirectory()) return artifactFiles(candidate);
    return entry.isFile() ? [candidate] : [];
  });
}

function scanArtifactCredentialLeak(root: string): void {
  for (const file of artifactFiles(root)) {
    const content = fs.readFileSync(file, "utf8");
    if (telegramArtifactContainsCredential(content, TELEGRAM_TOKEN)) {
      throw new Error(`Telegram credential material persisted in ${path.basename(file)}`);
    }
  }
}

test(
  "channels add/remove telegram updates registry, gateway, policy, and sandbox state",
  {
    ...testTimeoutOptions(TEST_TIMEOUT_MS),
    meta: {
      e2ePhases: [
        "prepare clean channel lifecycle sandbox",
        "onboard OpenClaw without Telegram",
        "verify baseline channel absence",
        "add Telegram and rebuild sandbox",
        "validate active Telegram integration",
        "remove Telegram and rebuild sandbox",
        "validate Telegram removal",
      ],
    },
  },
  async ({ artifacts, cleanup, environment, host, lifecycle, onboard, progress, sandbox }) => {
    if (!SANDBOX_NAME.startsWith(TEST_SANDBOX_PREFIX)) {
      throw new Error(
        `channels-add-remove live test is destructive and only accepts sandbox names with prefix ${TEST_SANDBOX_PREFIX}; got ${SANDBOX_NAME}`,
      );
    }
    // The OpenShell router reaches this fixture from its own network namespace,
    // so runner loopback is not a valid advertised provider endpoint.
    const baseline = await startFakeOpenAiCompatibleServer({
      apiKey: BASELINE_API_KEY,
      host: "0.0.0.0",
      model: BASELINE_MODEL,
      progress,
      publicHost: "host.openshell.internal",
      replyFromPrompt: true,
      requireAuth: true,
    });
    cleanup.add("close channels add/remove baseline fixture", async () => {
      await artifacts.writeJson("baseline-inference-requests.json", baseline.requests());
      await baseline.close();
    });
    const apiKey = BASELINE_API_KEY;
    const secretsToRedact = redactionValues(apiKey);
    artifacts.addRedactionValues(secretsToRedact);

    await environment.assertReady({
      platform: "ubuntu-local",
      install: "repo-current",
      runtime: "managed-runtime-running",
      onboarding: "cloud-openclaw",
    });

    await artifacts.target.declare({
      id: "channels-add-remove",
      sandboxName: SANDBOX_NAME,
      contract: [
        "onboard creates an OpenClaw sandbox with no Telegram channel",
        "channels add telegram registers the bridge and saves the allowed IDs and mention setting",
        "post-add rebuild reuses the gateway-stored inference credential when COMPATIBLE_API_KEY is absent",
        "an unavailable Slack binding with a saved hash queues the Telegram change and preserves the running sandbox",
        "standalone rebuild preserves the original sandbox and explains how to refresh Slack, resolve peer conflicts, or keep the shared Telegram credential through the offered rebuild",
        "the rebuild offered by a forced add replaces the sandbox and enables Telegram with a confirmed peer match",
        "the replacement OpenClaw agent completes a turn through the configured inference provider",
        "a subsequent standalone rebuild refuses that same match before replacing the sandbox",
        "the installed Telegram runtime sends through OpenShell with the configured token resolved only on the request path",
        "removing Telegram clears its provider, policy and channel state while preserving the refreshed Slack binding",
        "an unrelated direct OpenShell policy edit survives channel add, remove, and both rebuilds",
        "post-remove rebuild does not use stale Telegram host env inputs that would stage a fresh channel add",
      ],
    });

    cleanup.trackGateway(host, "nemoclaw", {
      artifactName: "cleanup-openshell-gateway-destroy",
      env: baseEnv(),
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    cleanup.trackDisposable(`delete ${SANDBOX_NAME} OpenShell sandbox`, () =>
      sandbox.cleanupSandbox(SANDBOX_NAME, {
        artifactName: "cleanup-openshell-sandbox-delete",
        env: sandboxAccessEnv(),
        timeoutMs: COMMAND_TIMEOUT_MS,
      }),
    );
    cleanup.trackDisposable(
      `destroy ${SANDBOX_NAME} after channels add/remove live test`,
      async () => {
        await onboard.destroySandbox(SANDBOX_NAME, "cleanup-nemoclaw-destroy");
      },
    );

    await bestEffortPreclean(() =>
      onboard.destroySandbox(SANDBOX_NAME, "pre-cleanup-nemoclaw-destroy"),
    );
    await bestEffortPreclean(() =>
      sandbox.openshell(["sandbox", "delete", SANDBOX_NAME], {
        artifactName: "pre-cleanup-openshell-sandbox-delete",
        env: sandboxAccessEnv(),
        timeoutMs: COMMAND_TIMEOUT_MS,
      }),
    );
    await bestEffortPreclean(() =>
      host.command("openshell", ["gateway", "destroy", "-g", "nemoclaw"], {
        artifactName: "pre-cleanup-openshell-gateway-destroy",
        env: baseEnv(),
        timeoutMs: COMMAND_TIMEOUT_MS,
      }),
    );

    progress.phase("onboard OpenClaw without Telegram");
    await onboardWithLocalBaseline(host, baseline.baseUrl);
    await expectSandboxReady(sandbox, "phase-1-sandbox-ready-after-onboard");

    progress.phase("verify baseline channel absence");
    await expectProviderAbsent(host, "phase-2-provider-get-baseline");
    const baselineTelegram = await readOpenClawTelegramState(
      sandbox,
      "phase-2-openclaw-json-baseline",
    );
    expect(baselineTelegram).toMatchObject({
      accountEnabled: false,
      accountPresent: false,
      channelEnabled: false,
      channelPresent: true,
      credentialPresent: false,
      pluginEnabled: false,
      pluginPresent: true,
    });
    await expectPolicyPreset(host, "telegram", "not-applied", "phase-2-policy-list-baseline");

    const hostPolicyEdit = await sandbox.openshell(
      [
        "policy",
        "update",
        SANDBOX_NAME,
        "--add-endpoint",
        "host-edit-channels.example.com:443:read-only:rest:enforce",
        "--rule-name",
        "channels_host_edit_e2e",
        "--binary",
        "/usr/bin/curl",
        "--wait",
      ],
      {
        artifactName: "phase-2-host-policy-edit-before-channel-add",
        env: baseEnv(),
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    assertExitZero(hostPolicyEdit, "direct OpenShell policy edit before channel add");

    progress.phase("add Telegram and rebuild sandbox");
    const add = await host.nemoclaw([SANDBOX_NAME, "channels", "add", "telegram"], {
      artifactName: "phase-3-channels-add-telegram",
      env: channelEnv(),
      redactionValues: secretsToRedact,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    assertExitZero(add, `nemoclaw ${SANDBOX_NAME} channels add telegram`);
    expectActiveHostTelegramPlan("after channels add");

    // Stage a real sibling provider so the same binding can be refreshed before rebuild.
    const refreshSlack = async (artifactName: string) => {
      const result = await host.nemoclaw([SANDBOX_NAME, "channels", "add", "slack"], {
        artifactName,
        env: baseEnv({
          SLACK_BOT_TOKEN: FIXTURE_SLACK_BOT_TOKEN,
          SLACK_APP_TOKEN: FIXTURE_SLACK_APP_TOKEN,
        }),
        redactionValues: secretsToRedact,
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
      assertExitZero(result, artifactName);
    };
    await refreshSlack("phase-3-stage-slack");
    const messaging = getSandbox(SANDBOX_NAME)?.messaging;
    const app = messaging?.plan.credentialBindings.find(
      (b) => b.providerEnvKey === "SLACK_APP_TOKEN",
    );
    if (!messaging || !app?.credentialAvailable || !app.credentialHash) {
      throw new Error("Expected a registered Slack app token with a saved hash");
    }
    const credentialBindings = messaging.plan.credentialBindings.map((b) =>
      b === app ? { ...b, credentialAvailable: false } : b,
    );
    updateSandbox(SANDBOX_NAME, {
      messaging: { ...messaging, plan: { ...messaging.plan, credentialBindings } },
    });
    const peer = registerTelegramPeer(cleanup, TELEGRAM_TOKEN);
    const beforeRebuildId = await readSandboxId(
      sandbox,
      SANDBOX_NAME,
      "phase-3-id-before-offered-rebuild",
    );
    const readStandaloneRebuildRefusal = async (artifactName: string, expectedId: string) => {
      const result = await host.nemoclaw([SANDBOX_NAME, "rebuild", "--yes"], {
        artifactName,
        env: channelEnv(),
        redactionValues: secretsToRedact,
        timeoutMs: REBUILD_TIMEOUT_MS,
      });
      const output = resultText(result);
      expect(result.exitCode, output).toBe(1);
      expect(await readSandboxId(sandbox, SANDBOX_NAME, `${artifactName}-id`)).toBe(expectedId);
      return output;
    };
    const queuedMention = TELEGRAM_REQUIRE_MENTION === "1" ? "0" : "1";
    const queued = await acceptForcedTelegramRebuild(
      host,
      channelEnv({ TELEGRAM_REQUIRE_MENTION: queuedMention }),
      secretsToRedact,
      "phase-3-forced-add-with-unavailable-slack",
    );
    assertExitZero(queued, "queue Telegram while the Slack app token is unavailable");
    expect(resultText(queued)).toContain(
      `Refresh the missing credential identity with 'NEMOCLAW_GATEWAY_PORT=8080 nemoclaw ${SANDBOX_NAME} channels add slack'`,
    );
    expectActiveHostTelegramPlan(
      "after the forced add queued a new mention setting",
      queuedMention,
    );
    expect(await readSandboxId(sandbox, SANDBOX_NAME, "phase-3-id-after-queued-add")).toBe(
      beforeRebuildId,
    );
    expectSlackAppBinding(
      messagingPlan(),
      false,
      "before standalone rebuild with incomplete Slack",
    );
    const incompleteSlack = await readStandaloneRebuildRefusal(
      "phase-3-standalone-rebuild-incomplete-slack",
      beforeRebuildId,
    );
    const registryTarget = `NEMOCLAW_GATEWAY_PORT=8080 nemoclaw ${SANDBOX_NAME}`;
    expect(incompleteSlack).toContain(`'${registryTarget} channels add slack'`);
    expect(incompleteSlack).toContain(
      `Resolve all remaining peer conflicts before running '${registryTarget} rebuild'.\n` +
        `  To keep a shared credential, resolve any other conflicts, then run '${registryTarget} channels add <channel> --force' interactively for that channel and accept the offered rebuild.`,
    );
    await refreshSlack("phase-3-refresh-slack");
    expectSlackAppBinding(messagingPlan(), true, "after refreshing Slack");

    const baselineRequestCountBeforeCredentialReuseRebuild = baseline.requests().length;
    const offered = await acceptForcedTelegramRebuild(
      host,
      channelEnv(),
      secretsToRedact,
      "phase-3-forced-add-and-offered-rebuild",
    );
    assertExitZero(offered, "forced Telegram add and its offered rebuild");
    expect(resultText(offered)).toContain(
      `keeps the --force override for the telegram conflict with '${peer}'`,
    );
    expect(
      baseline.requests().slice(baselineRequestCountBeforeCredentialReuseRebuild),
    ).toContainEqual(
      expect.objectContaining({
        auth: "ok",
        model: BASELINE_MODEL,
        path: "/v1/chat/completions",
      }),
    );
    await lifecycle.assertSandboxReadyAfterRebuild(SANDBOX_NAME, {
      artifactNamePrefix: "phase-3-sandbox-ready-after-add-rebuild",
      env: sandboxAccessEnv(),
      attempts: 12,
      delayMs: 5_000,
    });

    progress.phase("validate active Telegram integration");
    await expectPolicyPreset(host, "telegram", "applied", "phase-4-policy-list-after-add");
    const activeTelegram = await readOpenClawTelegramState(
      sandbox,
      "phase-4-openclaw-json-after-add",
    );
    expect(
      activeTelegram.channelEnabled &&
        activeTelegram.pluginEnabled &&
        activeTelegram.runtimeCredentialState === "revision-scoped" &&
        activeTelegram.gatewayCredentialReady === true,
    ).toBe(true);
    const replacementId = await readSandboxId(
      sandbox,
      SANDBOX_NAME,
      "phase-4-id-after-offered-rebuild",
    );
    expect(replacementId).not.toBe(beforeRebuildId);
    const turn = await host.nemoclaw(
      [
        SANDBOX_NAME,
        "agent",
        "--agent",
        "main",
        "--json",
        "--session-id",
        `${SANDBOX_NAME}-replacement`,
        "-m",
        "Reply with only the value of NEMOCLAW_E2E_FAKE_RESPONSE=CHANNEL_REBUILD_OK.",
      ],
      {
        artifactName: "phase-4-openclaw-replacement-turn",
        env: sandboxAccessEnv(),
        redactionValues: secretsToRedact,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    expect(turn.exitCode, resultText(turn)).toBe(0);
    expect(parseOpenClawAgentText(turn.stdout)).toBe("CHANNEL_REBUILD_OK");

    const peerConflict = await readStandaloneRebuildRefusal(
      "phase-4-standalone-rebuild-refused",
      replacementId,
    );
    expect(peerConflict).toContain(`Sandbox '${peer}' uses the same telegram credential`);
    expectActiveHostTelegramPlan("after add+rebuild");

    const fakeTelegram = await startFakeDockerApi(host, cleanup.add.bind(cleanup), {
      kind: "telegram",
      imageScript: "fake-telegram-api.cjs",
      containerPrefix: "nemoclaw-fake-telegram-add-remove",
      portEnv: "FAKE_TELEGRAM_API_PORT",
      captureFileEnv: "FAKE_TELEGRAM_API_CAPTURE_FILE",
      expectedEnv: {
        FAKE_TELEGRAM_API_EXPECTED_TOKEN: TELEGRAM_TOKEN,
      },
      env: channelEnv(),
      redactionValues: secretsToRedact,
    });
    await applyFixtureProviderPolicyEndpoint(host, SANDBOX_NAME, {
      artifactName: "phase-4-apply-fake-telegram-policy",
      endpoint: { port: fakeTelegram.port },
      env: channelEnv(),
      protocol: "rest",
      providerName: PROVIDER_NAME,
      redactionValues: secretsToRedact,
      restMethods: ["POST"],
      rewrite: "request-body-credential-rewrite",
    });
    const telegramMockTarget = "42424242";
    const telegramMockText = "NemoClaw Telegram add/remove credential-resolution proof";
    await sendWithInstalledTelegramRuntime(
      sandbox,
      SANDBOX_NAME,
      fakeTelegram,
      telegramMockTarget,
      telegramMockText,
      secretsToRedact,
    );
    const telegramCaptureText = fs.readFileSync(fakeTelegram.captureFile, "utf8");
    const telegramCaptureRows = telegramCaptureText
      .trim()
      .split(/\n+/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const telegramRuntimeCapture = telegramCaptureRows
      .filter((row) => row.event === "request" && row.endpoint === "sendMessage")
      .at(-1);
    expect(telegramRuntimeCapture).toMatchObject({
      tokenMatchesExpected: true,
      tokenLooksPlaceholder: false,
      chatId: telegramMockTarget,
      text: telegramMockText,
    });
    await artifacts.writeJson("phase-4-fake-telegram-requests.json", telegramCaptureRows);
    scanArtifactCredentialLeak(artifacts.rootDir);
    await clearFixtureProviderPolicyEndpoint(host, SANDBOX_NAME, {
      artifactName: "phase-4-clear-fake-telegram-binding",
      endpoint: {
        host: "host.openshell.internal",
        port: Number(fakeTelegram.port),
        protocol: "rest",
      },
      env: channelEnv(),
      providerName: PROVIDER_NAME,
      redactionValues: secretsToRedact,
    });

    progress.phase("remove Telegram and rebuild sandbox");
    const remove = await host.nemoclaw([SANDBOX_NAME, "channels", "remove", "telegram"], {
      artifactName: "phase-5-channels-remove-telegram",
      env: channelEnv({ COMPATIBLE_API_KEY: apiKey }),
      redactionValues: secretsToRedact,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    assertExitZero(remove, `nemoclaw ${SANDBOX_NAME} channels remove telegram`);
    expectQueuedTelegramRemoval("after channels remove");

    const rebuildRemove = await host.nemoclaw([SANDBOX_NAME, "rebuild", "--yes"], {
      artifactName: "phase-5-rebuild-after-remove-with-stale-telegram-env",
      env: channelEnv({ COMPATIBLE_API_KEY: apiKey }),
      redactionValues: secretsToRedact,
      timeoutMs: REBUILD_TIMEOUT_MS,
    });
    await captureSandboxFailureDiagnostics(host, rebuildRemove, {
      sandboxName: SANDBOX_NAME,
      artifactPrefix: "phase-5-rebuild-remove-failure",
      redactionValues: secretsToRedact,
      captureGatewayLog: true,
    });
    assertExitZero(rebuildRemove, `nemoclaw ${SANDBOX_NAME} rebuild --yes after remove`);
    await lifecycle.assertSandboxReadyAfterRebuild(SANDBOX_NAME, {
      artifactNamePrefix: "phase-5-sandbox-ready-after-remove-rebuild",
      env: sandboxAccessEnv(),
      attempts: 12,
      delayMs: 5_000,
    });
    const remainingPlan = messagingPlan();
    expectSlackAppBinding(remainingPlan, true, "after remove rebuild");
    expectChannelPlanState(remainingPlan, "telegram", "removed", "after remove rebuild");
    const remainingTelegram = planArray(remainingPlan, "channels").find(
      (channel) => channel.channelId === "telegram",
    );
    expect(remainingTelegram, "Telegram still present after removal and rebuild").toBeUndefined();

    progress.phase("validate Telegram removal");
    const removedTelegram = await readOpenClawTelegramState(
      sandbox,
      "phase-6-openclaw-json-after-remove",
    );
    expect(
      openClawHasConfiguredTelegram(removedTelegram) ||
        removedTelegram.runtimeCredentialState !== "missing",
    ).toBe(false);
    expect(removedTelegram).toMatchObject({
      channelPresent: false,
      pluginPresent: false,
    });
    await expectProviderAbsent(host, "phase-6-provider-get-after-remove");
    await expectPolicyPreset(host, "telegram", "not-applied", "phase-6-policy-list-after-remove");
    const policyAfterChannelLifecycle = await sandbox.openshell(
      ["policy", "get", "--full", SANDBOX_NAME],
      {
        artifactName: "phase-6-policy-after-channel-lifecycle",
        env: baseEnv(),
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    assertExitZero(policyAfterChannelLifecycle, "read policy after channel lifecycle");
    expect(policyAfterChannelLifecycle.stdout).toContain("channels_host_edit_e2e");
    scanArtifactCredentialLeak(artifacts.rootDir);
  },
);
