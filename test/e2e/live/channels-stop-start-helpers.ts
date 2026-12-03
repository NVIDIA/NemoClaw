// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AddSandboxChannelDependencies } from "../../../src/lib/actions/sandbox/policy-channel.ts";
import * as policyChannelModule from "../../../src/lib/actions/sandbox/policy-channel.ts";
import {
  assertCleanupSucceededOrAbsent,
  cleanupWhenOpenShellAvailable,
} from "../fixtures/cleanup-resources.ts";
import type { CleanupRegistry } from "../fixtures/cleanup.ts";
import type { HostCliClient } from "../fixtures/clients/host.ts";
import { sandboxAccessEnv } from "../fixtures/clients/sandbox.ts";
import { expect } from "../fixtures/e2e-test.ts";
import { captureOpenClawOnboardFailure } from "../fixtures/openclaw-onboard-diagnostics.ts";
import { captureSandboxFailureDiagnostics } from "../fixtures/sandbox-failure-diagnostics.ts";
import { hermesRevisionScopedCredentialLinePattern } from "../fixtures/hermes-channel-credential-state.ts";
import {
  type OpenClawChannelConfigState,
  openClawChannelIsActive,
  openClawChannelIsInert,
  openClawChannelStateProbeScript,
} from "./channels-stop-start-config-state.ts";
import {
  channelPlanStateErrors,
  type ChannelPlanExpectedState,
} from "./channels-stop-start-plan-state.ts";
import { startChannelsStopStartProgress } from "./channels-stop-start-progress.ts";
import { assertChannelsStopStartSandboxName } from "./channels-stop-start-safety.ts";
import { expectGooglechatProviderEgress } from "./channels-stop-start-googlechat-proof.ts";
import {
  type AgentKind,
  runSecondaryCleanup as bestEffortPreclean,
  requirePhase6RuntimeProvider,
  expectExitZero,
  expectSandboxReady,
  installSandboxOrSkipOnRateLimit,
  phase6Env,
  precleanSandbox,
  resultText,
  sandboxSh,
  shellQuote,
  trackSandboxCleanup,
} from "./phase6-messaging-helpers.ts";
import {
  acceptForcedTelegramRebuild,
  readSandboxId,
  registerTelegramPeer,
} from "./channels-add-remove-helpers.ts";
import { parsePolicyPresetState } from "./policy-list-state.ts";

type PolicyChannelModule = typeof import("../../../src/lib/actions/sandbox/policy-channel.ts");
type PolicyChannelDependenciesModule =
  typeof import("../../../src/lib/actions/sandbox/policy-channel-dependencies.ts");
type MessagingSetupApplierModule =
  typeof import("../../../src/lib/messaging/applier/setup-applier.ts");

const policyChannel = (
  "default" in policyChannelModule ? policyChannelModule.default : policyChannelModule
) as PolicyChannelModule;
const { addSandboxChannel } = policyChannel;
// Rebuild enters a late-bound CommonJS graph. Route the injected channel-add
// dependency through the same module identities so one fixture covers both.
const requiredPolicyChannelDependenciesModule =
  require("../../../src/lib/actions/sandbox/policy-channel-dependencies") as PolicyChannelDependenciesModule;
const policyChannelDependenciesNamespace = (
  "default" in requiredPolicyChannelDependenciesModule
    ? requiredPolicyChannelDependenciesModule.default
    : requiredPolicyChannelDependenciesModule
) as PolicyChannelDependenciesModule;
const { policyChannelDependencies } = policyChannelDependenciesNamespace;
const { MessagingSetupApplier } =
  require("../../../src/lib/messaging/applier/setup-applier") as MessagingSetupApplierModule;

interface GooglechatLiveE2eComposition {
  readonly sandboxName: string;
  readonly agent: AgentKind;
  readonly audience: string;
}

interface GooglechatLiveE2eDependencies {
  readonly addSandboxChannel: (
    sandboxName: string,
    options: { readonly channel: string },
    dependencies: AddSandboxChannelDependencies,
  ) => Promise<void>;
  readonly installCredentialFixture: (sandboxName: string, agent: AgentKind) => () => void;
  readonly rebuildSandbox?: (sandboxName: string, args: string[]) => Promise<unknown>;
}

type InstalledGooglechatCredentialFixture = (() => void) & {
  readonly upsertMessagingProviders: NonNullable<
    AddSandboxChannelDependencies["upsertMessagingProviders"]
  >;
};

export const GOOGLECHAT_E2E_ACCESS_TOKEN = "e2e-fake-googlechat-access-token";

export async function waitForNativeChannelGateway(
  host: HostCliClient,
  sandbox: import("../fixtures/clients/sandbox.ts").SandboxClient,
  env: NodeJS.ProcessEnv,
  redactions: string[],
): Promise<void> {
  const port = AGENT === "hermes" ? 8642 : 18789;
  const ready = await sandboxSh(
    sandbox,
    SANDBOX_NAME,
    [
      "set -eu",
      "attempt=0",
      'while [ "$attempt" -lt 15 ]; do',
      `  code="$(curl -q --noproxy '*' -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 5 http://127.0.0.1:${String(port)}/health 2>/dev/null || true)"`,
      '  case "$code" in 200|401) printf "native-ready\\n"; exit 0 ;; esac',
      "  attempt=$((attempt + 1))",
      "  sleep 5",
      "done",
      "exit 1",
    ].join("\n"),
    {
      artifactName: `native-agent-ready-${AGENT}`,
      redactionValues: redactions,
      timeoutMs: 180_000,
    },
  );
  await captureSandboxFailureDiagnostics(host, ready, {
    sandboxName: SANDBOX_NAME,
    artifactPrefix: `channels-native-readiness-${AGENT}`,
    captureOpenClawOwner: AGENT === "openclaw",
    redactionValues: redactions,
    captureGatewayLog: true,
    env,
  });
  expectExitZero(ready, `${AGENT} native gateway readiness`);
}

async function waitForRestartedChannelSandbox(
  host: HostCliClient,
  sandbox: import("../fixtures/clients/sandbox.ts").SandboxClient,
  env: NodeJS.ProcessEnv,
  redactions: string[],
): Promise<void> {
  await expectSandboxReady(
    host,
    SANDBOX_NAME,
    env,
    redactions,
    `sandbox-list-after-openshell-start-${AGENT}`,
  );
  await waitForNativeChannelGateway(host, sandbox, env, redactions);
}

const PROVIDER_TYPE_BY_AGENT: Readonly<
  Record<AgentKind, "google-chat-bridge" | "google-chat-hermes-bridge">
> = {
  openclaw: "google-chat-bridge",
  hermes: "google-chat-hermes-bridge",
};

/**
 * Replace Google Chat's asynchronous Google OAuth mint only inside this live-test
 * helper. The fixed value is not a credential. Creating the real OpenShell
 * provider with it still exercises provider identity, revision-scoped sandbox
 * injection, bound provider egress, and removal without requiring a Google
 * service account in CI.
 */
export function installGooglechatCredentialFixture(
  sandboxName: string,
  agent: AgentKind,
): InstalledGooglechatCredentialFixture {
  assertChannelsStopStartSandboxName(sandboxName, agent);
  const channelDependencies = policyChannelDependencies;
  const originalChannelUpsert = channelDependencies.upsertMessagingProviders;
  const applier = MessagingSetupApplier;
  const originalApply = applier.applyCredentialsAtOpenShell;
  const expectedName = `${sandboxName}-googlechat-bridge`;
  const expectedType = PROVIDER_TYPE_BY_AGENT[agent];
  applier.applyCredentialsAtOpenShell = (plan, options) => {
    const fixtureDefinitions = (options.definitions ?? []).filter(
      ({ providerName }) => providerName === expectedName,
    );
    const fixtureDefinition = fixtureDefinitions[0];
    const fixtureRefreshes = (options.refreshes ?? []).filter(
      ({ providerName }) => providerName === expectedName,
    );
    const fixtureRefresh = fixtureRefreshes[0];
    if (
      plan.sandboxName !== sandboxName ||
      fixtureDefinitions.length !== 1 ||
      fixtureDefinition?.channelId !== "googlechat" ||
      fixtureDefinition.credentialId !== "GOOGLE_CHAT_ACCESS_TOKEN" ||
      fixtureDefinition?.providerType !== expectedType ||
      fixtureDefinition.credentials.length !== 1 ||
      fixtureDefinition.credentials[0]?.name !== "GOOGLE_CHAT_ACCESS_TOKEN" ||
      fixtureRefreshes.length !== 1 ||
      fixtureRefresh?.channelId !== "googlechat" ||
      fixtureRefresh.credentialKey !== "GOOGLE_CHAT_ACCESS_TOKEN" ||
      fixtureRefresh.strategy !== "google_service_account_jwt"
    ) {
      throw new Error("Google Chat live fixture received an unexpected provider application");
    }
    return originalApply.call(applier, plan, {
      ...options,
      definitions: (options.definitions ?? []).map((definition) =>
        definition.providerName === expectedName
          ? {
              ...definition,
              credentials: [
                {
                  name: "GOOGLE_CHAT_ACCESS_TOKEN",
                  value: GOOGLECHAT_E2E_ACCESS_TOKEN,
                },
              ],
            }
          : definition,
      ),
      refreshes: (options.refreshes ?? []).filter(
        ({ providerName }) => providerName !== expectedName,
      ),
    });
  };
  const restore = () => {
    applier.applyCredentialsAtOpenShell = originalApply;
  };
  return Object.assign(restore, {
    upsertMessagingProviders: originalChannelUpsert.bind(channelDependencies),
  });
}

const DEFAULT_GOOGLECHAT_DEPENDENCIES: GooglechatLiveE2eDependencies = {
  addSandboxChannel,
  installCredentialFixture: installGooglechatCredentialFixture,
  rebuildSandbox: (sandboxName, args) =>
    policyChannelDependencies.rebuildSandbox(sandboxName, args),
};

function requireLiveAudience(input: GooglechatLiveE2eComposition): string {
  assertChannelsStopStartSandboxName(input.sandboxName, input.agent);
  const audience = input.audience.trim();
  if (!audience) {
    throw new Error("GOOGLECHAT_AUDIENCE is required for the channels-stop-start live target");
  }
  return audience;
}

async function addGooglechatWithInstalledFixture(
  input: GooglechatLiveE2eComposition,
  audience: string,
  dependencies: GooglechatLiveE2eDependencies,
  fixture: (() => void) & {
    readonly upsertMessagingProviders?: AddSandboxChannelDependencies["upsertMessagingProviders"];
  },
): Promise<void> {
  const providerDependency = fixture.upsertMessagingProviders
    ? { upsertMessagingProviders: fixture.upsertMessagingProviders }
    : {};
  await dependencies.addSandboxChannel(
    input.sandboxName,
    { channel: "googlechat" },
    input.agent === "openclaw"
      ? {
          googlechatNonInteractiveAudienceCapability: Object.freeze({
            audience,
          }),
          ...providerDependency,
        }
      : providerDependency,
  );
}

/** Keep the fake OAuth mint installed across both provider registrations. */
export async function addAndRebuildGooglechatForChannelsStopStartLiveE2e(
  input: GooglechatLiveE2eComposition,
  dependencies: GooglechatLiveE2eDependencies = DEFAULT_GOOGLECHAT_DEPENDENCIES,
): Promise<void> {
  const audience = requireLiveAudience(input);
  if (!dependencies.rebuildSandbox) {
    throw new Error("Google Chat live rebuild dependency is unavailable");
  }

  const restore = dependencies.installCredentialFixture(input.sandboxName, input.agent);
  try {
    await addGooglechatWithInstalledFixture(input, audience, dependencies, restore);
    await dependencies.rebuildSandbox(input.sandboxName, ["--yes"]);
  } finally {
    restore();
  }
}

/** Keep the fake OAuth mint installed while a later lifecycle rebuild reconciles Google Chat. */
export async function rebuildGooglechatForChannelsStopStartLiveE2e(
  input: Pick<GooglechatLiveE2eComposition, "sandboxName" | "agent">,
  dependencies: GooglechatLiveE2eDependencies = DEFAULT_GOOGLECHAT_DEPENDENCIES,
): Promise<void> {
  if (!dependencies.rebuildSandbox) {
    throw new Error("Google Chat live rebuild dependency is unavailable");
  }

  const restore = dependencies.installCredentialFixture(input.sandboxName, input.agent);
  try {
    await dependencies.rebuildSandbox(input.sandboxName, ["--yes"]);
  } finally {
    restore();
  }
}

async function withLiveE2eEnvironment<T>(
  env: NodeJS.ProcessEnv,
  operation: () => Promise<T>,
): Promise<T> {
  const original = { ...process.env };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  try {
    return await operation();
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, original);
  }
}

const AGENT = (process.env.NEMOCLAW_CHANNELS_STOP_START_AGENT ??
  process.env.NEMOCLAW_AGENT ??
  "openclaw") as AgentKind;
if (AGENT !== "openclaw" && AGENT !== "hermes") {
  throw new Error(`NEMOCLAW_CHANNELS_STOP_START_AGENT must be openclaw or hermes, got ${AGENT}`);
}
const SANDBOX_NAME =
  process.env.NEMOCLAW_SANDBOX_NAME ??
  (AGENT === "openclaw" ? "e2e-oc-ch-cycle" : "e2e-hm-ch-cycle");
assertChannelsStopStartSandboxName(SANDBOX_NAME, AGENT);
const REGISTRY_FILE = path.join(process.env.HOME ?? os.homedir(), ".nemoclaw", "sandboxes.json");
const CHANNELS = [
  "telegram",
  "discord",
  "wechat",
  "slack",
  "whatsapp",
  "teams",
  "googlechat",
] as const;
const PROVIDERS: Record<string, (sandbox: string) => string[]> = {
  telegram: (sandbox) => [`${sandbox}-telegram-bridge`],
  discord: (sandbox) => [`${sandbox}-discord-bridge`],
  wechat: (sandbox) => [`${sandbox}-wechat-bridge`],
  slack: (sandbox) => [`${sandbox}-slack-bridge`, `${sandbox}-slack-app`],
  whatsapp: () => [],
  teams: (sandbox) => [`${sandbox}-teams-bridge`],
  googlechat: (sandbox) => [`${sandbox}-googlechat-bridge`],
};
const PROVIDER_ALREADY_ABSENT =
  /\bNotFound\b|provider[^\n]*(?:not found|does not exist)|no (?:such )?provider/i;

function channelsStopStartProviderNames(sandboxName: string): string[] {
  return CHANNELS.flatMap((channel) => PROVIDERS[channel](sandboxName));
}

async function cleanupChannelsStopStartProvider(
  host: HostCliClient,
  env: NodeJS.ProcessEnv,
  redactions: string[],
  provider: string,
): Promise<void> {
  const result = await host.command(host.openshellCommandPath, ["provider", "delete", provider], {
    artifactName: `cleanup-channels-stop-start-openshell-provider-delete-${provider}`,
    env,
    redactionValues: redactions,
    timeoutMs: 60_000,
  });
  assertCleanupSucceededOrAbsent(
    result,
    PROVIDER_ALREADY_ABSENT,
    `cleanup OpenShell provider ${provider}`,
  );
}

export function registerChannelsStopStartProviderCleanup(
  cleanup: CleanupRegistry,
  host: HostCliClient,
  options: {
    readonly agent: AgentKind;
    readonly env: NodeJS.ProcessEnv;
    readonly redactions: string[];
    readonly sandboxName: string;
  },
): void {
  assertChannelsStopStartSandboxName(options.sandboxName, options.agent);
  for (const provider of channelsStopStartProviderNames(options.sandboxName)) {
    cleanup.trackDisposable(`delete OpenShell provider ${provider}`, () =>
      cleanupWhenOpenShellAvailable(
        host,
        {
          artifactName: `cleanup-channels-stop-start-probe-openshell-provider-${provider}`,
          env: options.env,
          redactionValues: options.redactions,
          timeoutMs: 30_000,
        },
        () => cleanupChannelsStopStartProvider(host, options.env, options.redactions, provider),
      ),
    );
  }
}

export function registerChannelsStopStartCleanup(
  cleanup: CleanupRegistry,
  host: HostCliClient,
  sandbox: import("../fixtures/clients/sandbox.ts").SandboxClient,
  options: {
    readonly agent: AgentKind;
    readonly env: NodeJS.ProcessEnv;
    readonly redactions: string[];
    readonly sandboxName: string;
  },
): void {
  cleanup.trackGateway(host, "nemoclaw", {
    artifactName: `cleanup-openshell-gateway-destroy-${options.agent}`,
    env: options.env,
    redactionValues: options.redactions,
    timeoutMs: 60_000,
  });
  registerChannelsStopStartProviderCleanup(cleanup, host, options);
  trackSandboxCleanup(
    cleanup,
    host,
    sandbox,
    options.sandboxName,
    options.env,
    options.redactions,
    `cleanup-channels-stop-start-${options.agent}`,
  );
}
// Channels that emit no credentialBinding, each for its own reason. Independent oracle —
// hardcoded on purpose, not derived from the manifest under test (that would be circular).
const CHANNELS_WITHOUT_CREDENTIAL_BINDING: Record<string, string> = {
  whatsapp: "in-sandbox pairing — no host credential",
  googlechat: "gateway bridge-refresh material — not a per-channel binding",
};
export const LIVE_TIMEOUT_MS = 80 * 60_000;

type AgentConfigState = "active" | "inert";
type JsonRecord = Record<string, unknown>;
type Phase6Tokens = {
  telegram: string;
  discord: string;
  slackBot: string;
  slackApp: string;
  wechat: string;
  teams: string;
  googlechat: string;
  googlechatAccessToken: string;
};

function phase6Tokens(suffix: string): Phase6Tokens {
  return {
    telegram: process.env.TELEGRAM_BOT_TOKEN ?? `test-fake-telegram-token-${suffix}`,
    discord: process.env.DISCORD_BOT_TOKEN ?? `test-fake-discord-token-${suffix}`,
    slackBot: process.env.SLACK_BOT_TOKEN ?? `xoxb-fake-slack-token-${suffix}`,
    slackApp: process.env.SLACK_APP_TOKEN ?? `xapp-fake-slack-token-${suffix}`,
    wechat: process.env.WECHAT_BOT_TOKEN ?? `test-fake-wechat-token-${suffix}`,
    teams: process.env.MSTEAMS_APP_PASSWORD ?? `test-fake-teams-secret-${suffix}`,
    googlechat:
      process.env.GOOGLECHAT_SERVICE_ACCOUNT ??
      JSON.stringify({
        client_email: `e2e-fake-${suffix}@e2e-fake.iam.gserviceaccount.com`,
        private_key: "fake-e2e-not-a-real-private-key",
      }),
    googlechatAccessToken: GOOGLECHAT_E2E_ACCESS_TOKEN,
  };
}

function phase6TokenEnv(tokens: Phase6Tokens): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    TELEGRAM_BOT_TOKEN: tokens.telegram,
    TELEGRAM_ALLOWED_IDS: process.env.TELEGRAM_ALLOWED_IDS ?? "123456789,987654321",
    TELEGRAM_REQUIRE_MENTION: process.env.TELEGRAM_REQUIRE_MENTION ?? "0",
    DISCORD_BOT_TOKEN: tokens.discord,
    DISCORD_SERVER_ID: process.env.DISCORD_SERVER_ID ?? "1491590992753590594",
    DISCORD_SERVER_IDS:
      process.env.DISCORD_SERVER_IDS ?? process.env.DISCORD_SERVER_ID ?? "1491590992753590594",
    DISCORD_USER_ID: process.env.DISCORD_USER_ID ?? "1005536447329222676",
    DISCORD_ALLOWED_IDS:
      process.env.DISCORD_ALLOWED_IDS ?? process.env.DISCORD_USER_ID ?? "1005536447329222676",
    DISCORD_REQUIRE_MENTION: process.env.DISCORD_REQUIRE_MENTION ?? "0",
    SLACK_BOT_TOKEN: tokens.slackBot,
    SLACK_APP_TOKEN: tokens.slackApp,
    SLACK_ALLOWED_USERS: process.env.SLACK_ALLOWED_USERS ?? "U0123456789,U09ABCDEFGH",
    WECHAT_BOT_TOKEN: tokens.wechat,
    WECHAT_ACCOUNT_ID: process.env.WECHAT_ACCOUNT_ID ?? `e2e-fake-account-${SANDBOX_NAME}`,
    WECHAT_BASE_URL: process.env.WECHAT_BASE_URL ?? "https://ilinkai.wechat.com",
    WECHAT_USER_ID: process.env.WECHAT_USER_ID ?? "wxid_e2e_operator",
    WECHAT_ALLOWED_IDS:
      process.env.WECHAT_ALLOWED_IDS ?? process.env.WECHAT_USER_ID ?? "wxid_e2e_operator",
    WHATSAPP_MODE: "bot",
    WHATSAPP_ALLOWED_IDS: process.env.WHATSAPP_ALLOWED_IDS ?? "15551234567,15557654321",
    MSTEAMS_APP_ID: process.env.MSTEAMS_APP_ID ?? "00000000-0000-0000-0000-000000000000",
    MSTEAMS_APP_PASSWORD: tokens.teams,
    MSTEAMS_TENANT_ID: process.env.MSTEAMS_TENANT_ID ?? "11111111-1111-1111-1111-111111111111",
    TEAMS_ALLOWED_USERS: process.env.TEAMS_ALLOWED_USERS ?? "22222222-2222-2222-2222-222222222222",
    MSTEAMS_PORT: process.env.MSTEAMS_PORT ?? "3978",
    TEAMS_REQUIRE_MENTION: process.env.TEAMS_REQUIRE_MENTION ?? "0",
  };
  if (tokens.telegram.includes("fake")) env.NEMOCLAW_SKIP_TELEGRAM_REACHABILITY = "1";
  if (
    /^(xoxb|xapp)-(fake|test)-/.test(tokens.slackBot) ||
    /^(xoxb|xapp)-(fake|test)-/.test(tokens.slackApp)
  ) {
    env.NEMOCLAW_SKIP_SLACK_AUTH_VALIDATION = "1";
  }
  // The initial production onboarding receives an environment with these values
  // stripped. A test-only composition entrypoint later grants the OpenClaw
  // audience capability, creates a fixed non-secret provider credential, and
  // adds the channel for either supported agent.
  env.GOOGLECHAT_SERVICE_ACCOUNT = tokens.googlechat;
  env.GOOGLECHAT_AUDIENCE =
    process.env.GOOGLECHAT_AUDIENCE ?? "https://e2e-fake.trycloudflare.com/googlechat";
  env.GOOGLECHAT_APP_PRINCIPAL = process.env.GOOGLECHAT_APP_PRINCIPAL ?? "123456789012345678901";
  env.GOOGLECHAT_ALLOWED_USERS =
    process.env.GOOGLECHAT_ALLOWED_USERS ??
    (AGENT === "openclaw" ? "users/1234567890" : "e2e-operator@example.com");
  env.GOOGLE_CHAT_PROJECT_ID = process.env.GOOGLE_CHAT_PROJECT_ID ?? "nemoclaw-e2e";
  env.GOOGLE_CHAT_SUBSCRIPTION_NAME =
    process.env.GOOGLE_CHAT_SUBSCRIPTION_NAME ?? "projects/nemoclaw-e2e/subscriptions/hermes-chat";
  return env;
}

const GOOGLECHAT_ONBOARD_ENV_KEYS = [
  "GOOGLECHAT_SERVICE_ACCOUNT",
  "GOOGLECHAT_AUDIENCE_TYPE",
  "GOOGLECHAT_AUDIENCE",
  "GOOGLECHAT_APP_PRINCIPAL",
  "GOOGLECHAT_ALLOWED_USERS",
  "GOOGLE_CHAT_PROJECT_ID",
  "GOOGLE_CHAT_SUBSCRIPTION_NAME",
] as const;

function withoutGooglechatOnboardInputs(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const onboardingEnv = { ...env };
  for (const key of GOOGLECHAT_ONBOARD_ENV_KEYS) delete onboardingEnv[key];
  return onboardingEnv;
}

function redactionValues(apiKey: string | undefined, tokens: Phase6Tokens): string[] {
  return [apiKey, ...Object.values(tokens)].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
}

function arrayRecords(value: unknown): JsonRecord[] {
  return Array.isArray(value)
    ? value.filter((item): item is JsonRecord => Boolean(item) && typeof item === "object")
    : [];
}

function readRegistryEntry(sandboxName: string): JsonRecord {
  const registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8")) as {
    sandboxes?: Record<string, JsonRecord>;
  };
  const entry = registry.sandboxes?.[sandboxName];
  if (!entry) throw new Error(`registry entry ${sandboxName} missing`);
  return entry;
}

function messagingState(sandboxName: string): JsonRecord {
  const messaging = readRegistryEntry(sandboxName).messaging;
  if (!messaging || typeof messaging !== "object")
    throw new Error("registry messaging state missing");
  const state = messaging as JsonRecord;
  expect(state.schemaVersion, "messaging.schemaVersion").toBe(1);
  return state;
}

function messagingPlan(sandboxName: string): JsonRecord {
  const plan = messagingState(sandboxName).plan;
  if (!plan || typeof plan !== "object") throw new Error("registry messaging.plan missing");
  const record = plan as JsonRecord;
  expect(record.schemaVersion, "messaging.plan.schemaVersion").toBe(1);
  return record;
}

function planChannel(channelId: string) {
  return arrayRecords(messagingPlan(SANDBOX_NAME).channels).find(
    (channel) => channel.channelId === channelId,
  );
}

function expectPlanChannelState(channelId: string, expected: ChannelPlanExpectedState): void {
  expect(
    channelPlanStateErrors(messagingPlan(SANDBOX_NAME), {
      agent: AGENT,
      channelId,
      credentialBindingRequired: !Object.hasOwn(CHANNELS_WITHOUT_CREDENTIAL_BINDING, channelId),
      expected,
      sandboxName: SANDBOX_NAME,
    }),
    `${channelId} ${expected} persisted messaging plan contract`,
  ).toEqual([]);
}

function requireEnvValue(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value) throw new Error(`${key} must be configured for the channels stop/start target`);
  return value;
}

function expectChannelInputs(env: NodeJS.ProcessEnv): void {
  const expected: Record<string, Record<string, string>> = {
    telegram: {
      allowedIds: requireEnvValue(env, "TELEGRAM_ALLOWED_IDS"),
      requireMention: requireEnvValue(env, "TELEGRAM_REQUIRE_MENTION"),
    },
    discord: {
      serverId: requireEnvValue(env, "DISCORD_SERVER_ID"),
      userId: requireEnvValue(env, "DISCORD_USER_ID"),
      requireMention: requireEnvValue(env, "DISCORD_REQUIRE_MENTION"),
    },
    slack: { allowedUsers: requireEnvValue(env, "SLACK_ALLOWED_USERS") },
    wechat: {
      allowedIds: requireEnvValue(env, "WECHAT_ALLOWED_IDS"),
    },
    whatsapp: {
      mode: requireEnvValue(env, "WHATSAPP_MODE"),
      allowedIds: requireEnvValue(env, "WHATSAPP_ALLOWED_IDS"),
    },
    teams: {
      appId: requireEnvValue(env, "MSTEAMS_APP_ID"),
      tenantId: requireEnvValue(env, "MSTEAMS_TENANT_ID"),
      allowedUsers: requireEnvValue(env, "TEAMS_ALLOWED_USERS"),
      webhookPort: requireEnvValue(env, "MSTEAMS_PORT"),
      requireMention: requireEnvValue(env, "TEAMS_REQUIRE_MENTION"),
    },
  };
  expected.googlechat =
    AGENT === "openclaw"
      ? {
          appPrincipal: requireEnvValue(env, "GOOGLECHAT_APP_PRINCIPAL"),
          allowFrom: requireEnvValue(env, "GOOGLECHAT_ALLOWED_USERS"),
        }
      : {
          projectId: requireEnvValue(env, "GOOGLE_CHAT_PROJECT_ID"),
          subscriptionName: requireEnvValue(env, "GOOGLE_CHAT_SUBSCRIPTION_NAME"),
          allowFrom: requireEnvValue(env, "GOOGLECHAT_ALLOWED_USERS"),
        };
  for (const [channelId, inputs] of Object.entries(expected)) {
    const channel = planChannel(channelId);
    const planInputs = arrayRecords(channel?.inputs);
    for (const [inputId, value] of Object.entries(inputs)) {
      expect(
        planInputs.find((input) => input.inputId === inputId)?.value,
        `${channelId}.${inputId}`,
      ).toBe(value);
    }
  }
}

async function readOpenClawChannelState(
  sandbox: import("../fixtures/clients/sandbox.ts").SandboxClient,
  channel: string,
  context: string,
  redactions: string[],
): Promise<OpenClawChannelConfigState> {
  const script = openClawChannelStateProbeScript(channel);
  const result = await sandboxSh(sandbox, SANDBOX_NAME, `python3 -c ${shellQuote(script)}`, {
    artifactName: `config-channel-${AGENT}-${channel}-${context}`,
    redactionValues: redactions,
  });
  expectExitZero(result, `read OpenClaw channel ${channel} ${context}`);
  return JSON.parse(result.stdout.trim()) as OpenClawChannelConfigState;
}

async function hermesChannelIsActive(
  sandbox: import("../fixtures/clients/sandbox.ts").SandboxClient,
  channel: string,
  context: string,
  redactions: string[],
): Promise<boolean> {
  const probes: Record<string, string> = {
    // Telegram and Discord render no token line, for the same reason as Slack
    // below: OpenShell injects the revision-scoped placeholder into the process
    // environment, and a rendered line would shadow it. The allowlist line is
    // what proves the channel still renders.
    //
    // The negative checks match `export KEY=` as well as `KEY=`, because this
    // file can carry either form and a missed negative passes silently. The
    // positive checks are left anchored: a missed positive fails loudly.
    telegram:
      'grep -Eq "^TELEGRAM_ALLOWED_USERS=.+$" /sandbox/.hermes/.env && ! grep -qE "^[[:space:]]*(export[[:space:]]+)?TELEGRAM_BOT_TOKEN=" /sandbox/.hermes/.env',
    discord:
      'grep -Eq "^DISCORD_ALLOWED_USERS=.+$" /sandbox/.hermes/.env && ! grep -qE "^[[:space:]]*(export[[:space:]]+)?DISCORD_BOT_TOKEN=" /sandbox/.hermes/.env',
    wechat: `grep -Eq "${hermesRevisionScopedCredentialLinePattern("wechat")}" /sandbox/.hermes/.env`,
    // Slack renders no token line: OpenShell binds SLACK_* to the policy
    // endpoint and injects revision-scoped placeholders, and Hermes loads .env
    // with override=True, so a rendered line would shadow them. The allowlist
    // line is what proves the channel still renders.
    slack:
      'grep -Eq "^SLACK_ALLOWED_USERS=.+$" /sandbox/.hermes/.env && ! grep -qE "^[[:space:]]*(export[[:space:]]+)?SLACK_(BOT|APP)_TOKEN=" /sandbox/.hermes/.env',
    // The DM policy is derived from the mode and the allowlist rather than
    // supplied, so the live sealed .env is where that derivation is proven.
    whatsapp:
      'grep -Eq "^WHATSAPP_ENABLED=true$" /sandbox/.hermes/.env && grep -Eq "^WHATSAPP_MODE=bot$" /sandbox/.hermes/.env && grep -Eq "^WHATSAPP_DM_POLICY=allowlist$" /sandbox/.hermes/.env && grep -Eq "^WHATSAPP_ALLOWED_USERS=.+$" /sandbox/.hermes/.env',
    teams: `grep -Eq "${hermesRevisionScopedCredentialLinePattern("teams")}" /sandbox/.hermes/.env`,
    // The access token exists only in the live process environment. A rendered
    // line would shadow the revision-scoped placeholder OpenShell injects.
    googlechat:
      'grep -Eq "^GOOGLE_CHAT_PROJECT_ID=.+$" /sandbox/.hermes/.env && grep -Eq "^GOOGLE_CHAT_SUBSCRIPTION_NAME=projects/[^/]+/subscriptions/[^/]+$" /sandbox/.hermes/.env && grep -Eq "^GOOGLE_CHAT_ALLOWED_USERS=.+$" /sandbox/.hermes/.env && ! grep -qE "^[[:space:]]*(export[[:space:]]+)?GOOGLE_CHAT_ACCESS_TOKEN=" /sandbox/.hermes/.env',
  };
  const result = await sandboxSh(
    sandbox,
    SANDBOX_NAME,
    `if [ -r /sandbox/.hermes/.env ] && ${probes[channel]}; then echo yes; else echo no; fi`,
    {
      artifactName: `config-channel-${AGENT}-${channel}-${context}`,
      redactionValues: redactions,
    },
  );
  expectExitZero(result, `read Hermes channel ${channel} ${context}`);
  return result.stdout.trim() === "yes";
}

async function expectAgentConfig(
  sandbox: import("../fixtures/clients/sandbox.ts").SandboxClient,
  expected: AgentConfigState,
  context: string,
  redactions: string[],
): Promise<void> {
  for (const channel of CHANNELS) {
    if (AGENT === "openclaw") {
      const state = await readOpenClawChannelState(sandbox, channel, context, redactions);
      const matches =
        expected === "active" ? openClawChannelIsActive(state) : openClawChannelIsInert(state);
      expect(
        matches,
        `${AGENT}/${channel} config ${expected}; state=${JSON.stringify(state)}`,
      ).toBe(true);
      continue;
    }

    const active = await hermesChannelIsActive(sandbox, channel, context, redactions);
    expect(active, `${AGENT}/${channel} config ${expected}`).toBe(expected === "active");
  }
}

async function expectProvidersExist(
  host: import("../fixtures/clients/host.ts").HostCliClient,
  env: NodeJS.ProcessEnv,
  redactions: string[],
  context: string,
): Promise<void> {
  for (const channel of CHANNELS) {
    for (const provider of PROVIDERS[channel](SANDBOX_NAME)) {
      const result = await host.command("openshell", ["provider", "get", provider], {
        artifactName: `provider-${provider}-${context}`,
        env,
        redactionValues: redactions,
        timeoutMs: 60_000,
      });
      expectExitZero(result, `${provider} exists ${context}`);
    }
  }
}

async function precleanProviders(
  host: import("../fixtures/clients/host.ts").HostCliClient,
  env: NodeJS.ProcessEnv,
  redactions: string[],
  context: string,
): Promise<void> {
  for (const channel of CHANNELS) {
    for (const provider of PROVIDERS[channel](SANDBOX_NAME)) {
      await host.command("openshell", ["provider", "delete", provider], {
        artifactName: `provider-delete-${provider}-${context}`,
        env,
        redactionValues: redactions,
        timeoutMs: 60_000,
      });
      const result = await host.command("openshell", ["provider", "get", provider], {
        artifactName: `provider-absent-${provider}-${context}`,
        env,
        redactionValues: redactions,
        timeoutMs: 60_000,
      });
      expect(
        result.exitCode,
        `${provider} absent after provider pre-clean\n${resultText(result)}`,
      ).not.toBe(0);
    }
  }
}

async function precleanNemoclawGateway(
  host: import("../fixtures/clients/host.ts").HostCliClient,
  env: NodeJS.ProcessEnv,
  redactions: string[],
  artifactName: string,
): Promise<void> {
  await bestEffortPreclean(() =>
    host.command("openshell", ["gateway", "destroy", "-g", "nemoclaw"], {
      artifactName,
      env,
      redactionValues: redactions,
      timeoutMs: 60_000,
    }),
  );
}

async function addGooglechatForLiveE2e(
  host: import("../fixtures/clients/host.ts").HostCliClient,
  env: NodeJS.ProcessEnv,
  redactions: string[],
): Promise<void> {
  await withLiveE2eEnvironment(env, () =>
    addAndRebuildGooglechatForChannelsStopStartLiveE2e({
      sandboxName: SANDBOX_NAME,
      agent: AGENT,
      audience: env.GOOGLECHAT_AUDIENCE ?? "",
    }),
  );
  await expectSandboxReady(
    host,
    SANDBOX_NAME,
    env,
    redactions,
    "sandbox-list-after-googlechat-live-e2e-add",
  );
}

async function policyPresetState(
  host: import("../fixtures/clients/host.ts").HostCliClient,
  env: NodeJS.ProcessEnv,
  redactions: string[],
  channel: string,
  context: string,
): Promise<ReturnType<typeof parsePolicyPresetState>> {
  const result = await host.command(
    "node",
    [process.env.NEMOCLAW_CLI_BIN ?? "bin/nemoclaw.js", SANDBOX_NAME, "policy-list"],
    {
      artifactName: `policy-list-${channel}-${AGENT}-${context}`,
      env,
      redactionValues: redactions,
      timeoutMs: 60_000,
    },
  );
  expectExitZero(result, `policy-list ${channel} ${context}`);
  return parsePolicyPresetState(resultText(result), channel);
}

export const CHANNELS_STOP_START_TEST_NAME = `${AGENT} channels stop/start preserves credentials and validates runtime config lifecycle`;

export async function runChannelsStopStartTarget({
  artifacts,
  cleanup,
  host,
  progress,
  runtimeProvider,
  sandbox,
  secrets,
  skip,
}: import("../fixtures/e2e-test.ts").E2ETargetFixtures & {
  skip: (note?: string) => never;
}): Promise<void> {
  const apiKey = secrets.required("NVIDIA_INFERENCE_API_KEY");
  const tokens = phase6Tokens(AGENT);
  const baseEnv = phase6Env({
    sandboxName: SANDBOX_NAME,
    agent: AGENT,
    apiKey,
    extra: AGENT === "hermes" ? { NEMOCLAW_DASHBOARD_PORT: "18795" } : undefined,
  });
  const env =
    AGENT === "hermes"
      ? baseEnv
      : phase6Env({
          sandboxName: SANDBOX_NAME,
          agent: AGENT,
          apiKey,
          extra: phase6TokenEnv(tokens),
        });
  const redactions = redactionValues(apiKey, tokens);

  await artifacts.target.declare({
    id: "channels-stop-start",
    boundary:
      "messaging onboard + channel lifecycle + channel removal cleanup + revision-scoped placeholder and provider egress + installed Hermes pull/ack",
    agent: AGENT,
    sandboxName: SANDBOX_NAME,
    channels: CHANNELS,
  });

  let attemptedTelegramAdd = false;
  const heartbeat = startChannelsStopStartProgress(AGENT);
  cleanup.trackDisposable("stop channels stop/start heartbeat", heartbeat.stop);

  if (AGENT === "hermes") {
    cleanup.trackGateway(host, "nemoclaw", {
      artifactName: "cleanup-openshell-gateway-destroy-hermes",
      env,
      redactionValues: redactions,
      timeoutMs: 60_000,
    });
    const telegramProvider = `${SANDBOX_NAME}-telegram-bridge`;
    cleanup.trackDisposable(`delete OpenShell provider ${telegramProvider}`, async () => {
      if (attemptedTelegramAdd)
        await cleanupChannelsStopStartProvider(host, env, redactions, telegramProvider);
    });
    cleanup.trackDisposable(`delete OpenShell sandbox ${SANDBOX_NAME}`, () =>
      sandbox.cleanupSandbox(SANDBOX_NAME, {
        artifactName: "cleanup-channels-stop-start-hermes-openshell-delete",
        env,
        redactionValues: redactions,
        timeoutMs: 120_000,
      }),
    );
  } else {
    registerChannelsStopStartCleanup(cleanup, host, sandbox, {
      agent: AGENT,
      env,
      redactions,
      sandboxName: SANDBOX_NAME,
    });
  }
  await precleanSandbox(
    host,
    SANDBOX_NAME,
    env,
    redactions,
    `preclean-channels-stop-start-${AGENT}`,
  );
  await precleanNemoclawGateway(
    host,
    env,
    redactions,
    `preclean-openshell-gateway-destroy-${AGENT}`,
  );
  if (AGENT === "openclaw")
    await precleanProviders(host, env, redactions, `preclean-channels-stop-start-${AGENT}`);

  await requirePhase6RuntimeProvider(runtimeProvider, `${AGENT} channels stop/start`);
  progress.phase("onboard channel lifecycle sandbox");
  const onboardingEnv = AGENT === "hermes" ? env : withoutGooglechatOnboardInputs(env);
  const install = await installSandboxOrSkipOnRateLimit(
    host,
    onboardingEnv,
    redactions,
    `install-channels-stop-start-${AGENT}`,
    skip,
    "NVIDIA endpoint validation was rate-limited before channel lifecycle assertions ran",
  );
  if (AGENT === "openclaw")
    await captureOpenClawOnboardFailure(install, sandbox, {
      sandboxName: SANDBOX_NAME,
      artifactPrefix: "channels-onboard",
      env: onboardingEnv,
      redactionValues: redactions,
    });
  expectExitZero(install, `${AGENT} install.sh`);
  await expectSandboxReady(
    host,
    SANDBOX_NAME,
    env,
    redactions,
    `sandbox-list-channels-stop-start-${AGENT}`,
  );
  if (AGENT === "hermes") {
    progress.phase("validate configured channel state");
    const inertConfig = [
      "# NEMOCLAW_E2E_CHANNEL_CONFIG_BEGIN",
      "TELEGRAM_ALLOWED_USERS=123456789,987654321",
      "DISCORD_ALLOWED_USERS=1005536447329222676",
      "SLACK_ALLOWED_USERS=U0123456789,U09ABCDEFGH",
      "WEIXIN_ALLOWED_USERS=wxid_e2e_operator",
      "WHATSAPP_ENABLED=false",
      "WHATSAPP_MODE=bot",
      "WHATSAPP_ALLOWED_USERS=15551234567,15557654321",
      "TEAMS_ALLOWED_USERS=22222222-2222-2222-2222-222222222222",
      "GOOGLE_CHAT_PROJECT_ID=nemoclaw-e2e",
      "GOOGLE_CHAT_SUBSCRIPTION_NAME=projects/nemoclaw-e2e/subscriptions/hermes-chat",
      "GOOGLE_CHAT_ALLOWED_USERS=e2e-operator@example.com",
      "# NEMOCLAW_E2E_CHANNEL_CONFIG_END",
    ].join("\n");
    const write = await sandboxSh(
      sandbox,
      SANDBOX_NAME,
      `printf '%s\n' ${shellQuote(inertConfig)} >> /sandbox/.hermes/.env`,
      {
        artifactName: "hermes-write-inert-channel-config",
        redactionValues: redactions,
      },
    );
    const readConfig = (context: string) =>
      sandboxSh(
        sandbox,
        SANDBOX_NAME,
        "sed -n '/^# NEMOCLAW_E2E_CHANNEL_CONFIG_BEGIN$/,/^# NEMOCLAW_E2E_CHANNEL_CONFIG_END$/p' /sandbox/.hermes/.env",
        {
          artifactName: `hermes-read-inert-channel-config-${context}`,
          redactionValues: redactions,
        },
      );
    const before = await readConfig("before-stop");
    expect(
      write.exitCode === 0 && before.exitCode === 0 && before.stdout.trim() === inertConfig,
      `${resultText(write)}\n${resultText(before)}`,
    ).toBe(true);

    progress.phase("stop and start the sandbox through OpenShell");
    const stop = await sandbox.openshell(
      ["sandbox", "stop", "-g", process.env.OPENSHELL_GATEWAY ?? "nemoclaw", SANDBOX_NAME],
      {
        artifactName: "openshell-sandbox-stop-hermes",
        env,
        timeoutMs: 120_000,
      },
    );
    const start = await sandbox.openshell(
      ["sandbox", "start", "-g", process.env.OPENSHELL_GATEWAY ?? "nemoclaw", SANDBOX_NAME],
      {
        artifactName: "openshell-sandbox-start-hermes",
        env,
        timeoutMs: 120_000,
      },
    );
    expect(
      stop.exitCode === 0 && start.exitCode === 0,
      `${resultText(stop)}\n${resultText(start)}`,
    ).toBe(true);

    progress.phase("validate channel state after native readiness");
    await waitForRestartedChannelSandbox(host, sandbox, env, redactions);
    const after = await readConfig("after-start");
    expect(after.exitCode === 0 && after.stdout.trim() === inertConfig, resultText(after)).toBe(
      true,
    );

    progress.phase("apply Telegram through the offered Hermes rebuild");
    const telegramToken = "test-fake-telegram-token-forced-rebuild-hermes";
    const peer = registerTelegramPeer(cleanup, telegramToken);
    const originalId = await readSandboxId(sandbox, SANDBOX_NAME, "hermes-before-forced-rebuild");
    attemptedTelegramAdd = true;
    const offered = await acceptForcedTelegramRebuild(
      host,
      {
        ...env,
        TELEGRAM_BOT_TOKEN: telegramToken,
        TELEGRAM_ALLOWED_IDS: "123456789",
        TELEGRAM_REQUIRE_MENTION: "0",
        NEMOCLAW_SKIP_TELEGRAM_REACHABILITY: "1",
      },
      [...redactions, telegramToken],
      "hermes-forced-telegram-rebuild",
    );
    expectExitZero(offered, "apply the forced Telegram add to Hermes");
    expect(resultText(offered)).toContain(
      `This rebuild keeps the --force override for the telegram conflict with '${peer}'`,
    );
    const replacementId = await readSandboxId(sandbox, SANDBOX_NAME, "hermes-after-forced-rebuild");
    expect(replacementId).not.toBe(originalId);
    progress.phase("verify running sandbox channel configuration");
    const telegramState = await sandbox.exec(
      SANDBOX_NAME,
      [
        "/opt/hermes/.venv/bin/python3",
        "-c",
        'import json, yaml; from pathlib import Path; print(json.dumps(yaml.safe_load(Path("/sandbox/.hermes/config.yaml").read_text())["platforms"]["telegram"]["enabled"]))',
      ],
      {
        artifactName: "hermes-replacement-telegram-config",
        env: sandboxAccessEnv(),
        redactionValues: redactions,
      },
    );
    expectExitZero(telegramState, "read Telegram configuration on the replacement Hermes sandbox");
    expect(JSON.parse(telegramState.stdout)).toBe(true);

    await artifacts.target.complete({
      id: "channels-stop-start",
      status: "passed",
      agent: AGENT,
      openshellStopStartCompleted: true,
      nativeAgentReadyAfterStart: true,
      channelConfigurationSurvived: true,
      telegramEnabledOnReplacement: true,
      originalId,
      replacementId,
      liveCredentialConnectivityRequired: false,
    });
    return;
  }

  await addGooglechatForLiveE2e(host, env, redactions);

  progress.phase("validate configured channel state");
  expectChannelInputs(env);
  for (const channel of CHANNELS) expectPlanChannelState(channel, "active");
  await expectAgentConfig(sandbox, "active", "baseline", redactions);
  await expectGooglechatProviderEgress(sandbox, SANDBOX_NAME, AGENT, "baseline", redactions);
  await expectProvidersExist(host, env, redactions, "baseline");
  for (const channel of CHANNELS) {
    expect(
      await policyPresetState(host, env, redactions, channel, "baseline"),
      `${channel} policy active`,
    ).toBe("active");
  }
  progress.phase("stop and start the sandbox through OpenShell");
  const stop = await sandbox.openshell(
    ["sandbox", "stop", "-g", process.env.OPENSHELL_GATEWAY ?? "nemoclaw", SANDBOX_NAME],
    {
      artifactName: `openshell-sandbox-stop-${AGENT}`,
      env,
      timeoutMs: 120_000,
    },
  );
  expectExitZero(stop, `${AGENT} OpenShell sandbox stop`);
  const start = await sandbox.openshell(
    ["sandbox", "start", "-g", process.env.OPENSHELL_GATEWAY ?? "nemoclaw", SANDBOX_NAME],
    {
      artifactName: `openshell-sandbox-start-${AGENT}`,
      env,
      timeoutMs: 120_000,
    },
  );
  expectExitZero(start, `${AGENT} OpenShell sandbox start`);

  progress.phase("validate channel state after native readiness");
  await waitForRestartedChannelSandbox(host, sandbox, env, redactions);
  progress.phase("verify running sandbox channel configuration");
  expectChannelInputs(env);
  await expectAgentConfig(sandbox, "active", "after-openshell-start", redactions);
  await expectGooglechatProviderEgress(
    sandbox,
    SANDBOX_NAME,
    AGENT,
    "after-openshell-start",
    redactions,
  );
  await expectProvidersExist(host, env, redactions, "after-openshell-start");
  for (const channel of CHANNELS) {
    expectPlanChannelState(channel, "active");
    expect(
      await policyPresetState(host, env, redactions, channel, "after-openshell-start"),
      `${channel} policy active after OpenShell stop/start`,
    ).toBe("active");
  }

  await artifacts.target.complete({
    id: "channels-stop-start",
    status: "passed",
    agent: AGENT,
    openshellStopStartCompleted: true,
    nativeAgentReadyAfterStart: true,
    channelConfigurationSurvived: true,
  });
}
