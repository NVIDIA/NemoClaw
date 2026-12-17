// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import YAML from "yaml";
import { hydrateDerivedSandboxMessagingPlanFields } from "../../messaging/hydration";
import { compactSandboxMessagingPlanForPersistence } from "../../messaging/persistence";
import { filterEnabledPlanEntries } from "../../messaging/post-agent-install-selection";
import type { ManagedStartupProfileBuilderInput } from "../../onboard/managed-startup/profile-builder";
import {
  cloneSandboxMessagingState,
  getMessagingPlanFromEntry,
  type SandboxMessagingState,
} from "../../state/registry-messaging";
import type { SandboxEntry } from "../../state/registry/types";
import type { ObservedExportSnapshot } from "./export-evidence";
import {
  hermesImageRef,
  hermesProfileInput,
  hermesSnapshot,
  imageRef,
  managedWorkload,
  policy,
  profileInput,
  snapshot,
  tavilySnapshot,
} from "./export-source-test-fixture";

export type MessagingAgent = "openclaw" | "hermes";

/** Non-secret inputs as onboarding stores them; `true` marks a secret that is only available. */
type ChannelInputs = Readonly<Record<string, string | true>>;

/** The channel inputs a sandbox onboarded with each channel records, keyed by channel ID. */
export const CHANNEL_INPUTS = {
  telegram: {
    allowedIds: "123456789,987654321",
    botToken: true,
    groupPolicy: "open",
    requireMention: "1",
  },
  discord: {
    botToken: true,
    requireMention: "1",
    serverId: "1491590992753590594",
    userId: "1005536447329222676",
  },
  slack: {
    allowedChannels: "C0123456789",
    allowedUsers: "U0123456789",
    appToken: true,
    botToken: true,
  },
  teams: {
    allowedUsers: "22222222-2222-2222-2222-222222222222",
    appId: "00000000-0000-0000-0000-000000000000",
    clientSecret: true,
    requireMention: "0",
    tenantId: "11111111-1111-1111-1111-111111111111",
    webhookPort: "3978",
  },
  whatsapp: { allowedIds: "15551234567", mode: "bot" },
} as const satisfies Record<string, ChannelInputs>;

export type FixtureChannelId = keyof typeof CHANNEL_INPUTS;

/** A digest stands in for the credential hash; a real one never leaves the registry. */
export const CREDENTIAL_HASH = "f".repeat(64);

const CHANNEL_CREDENTIAL_ENVS: Readonly<Record<FixtureChannelId, readonly string[]>> = {
  telegram: ["TELEGRAM_BOT_TOKEN"],
  discord: ["DISCORD_BOT_TOKEN"],
  slack: ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"],
  teams: ["MSTEAMS_APP_PASSWORD"],
  whatsapp: [],
};

export interface MessagingChannelFixture {
  readonly id: FixtureChannelId;
  readonly inputs?: ChannelInputs;
  /** A channel stopped with `channels stop` stays configured but is not active. */
  readonly stopped?: boolean;
}

function channelPlan(channel: MessagingChannelFixture) {
  return {
    channelId: channel.id,
    active: channel.stopped !== true,
    configured: true,
    disabled: channel.stopped === true,
    inputs: Object.entries(channel.inputs ?? CHANNEL_INPUTS[channel.id]).map(([inputId, value]) =>
      value === true ? { inputId, credentialAvailable: true } : { inputId, value },
    ),
  };
}

/** The compact plan that onboarding persists in the registry for these channels. */
export function persistedMessagingPlan(
  agent: MessagingAgent,
  channels: readonly MessagingChannelFixture[],
): SandboxMessagingState["plan"] {
  const authored = {
    schemaVersion: 1,
    sandboxName: "alpha",
    agent,
    workflow: "onboard",
    disabledChannels: channels.filter((channel) => channel.stopped).map(({ id }) => id),
    channels: channels.map(channelPlan),
    credentialBindings: channels.flatMap(({ id }) =>
      CHANNEL_CREDENTIAL_ENVS[id].map((providerEnvKey) => ({
        channelId: id,
        providerEnvKey,
        credentialAvailable: true,
        credentialHash: CREDENTIAL_HASH,
      })),
    ),
  };
  const plan = getMessagingPlanFromEntry(
    { messaging: { schemaVersion: 1, plan: authored } },
    { agent },
  );
  if (!plan) throw new Error("The messaging fixture plan is invalid.");
  return JSON.parse(
    JSON.stringify(compactSandboxMessagingPlanForPersistence(plan)),
  ) as SandboxMessagingState["plan"];
}

/** The full plan a sandbox build derives from a persisted plan. */
export function hydrated(plan: SandboxMessagingState["plan"]) {
  const parsed = getMessagingPlanFromEntry(
    { messaging: { schemaVersion: 1, plan } },
    { agent: plan.agent },
  );
  if (!parsed) throw new Error("The persisted messaging fixture plan is invalid.");
  return hydrateDerivedSandboxMessagingPlanFields(parsed, { environment: {} });
}

/**
 * The policy entries each running channel's shipped preset adds, with its provider binding
 * resolved. The source applies no preset for a channel that is not running.
 */
function channelPolicies(agent: MessagingAgent, plan: SandboxMessagingState["plan"]) {
  const networks: Record<string, unknown> = {};
  const full = hydrated(plan);
  for (const { channelId, presetName } of filterEnabledPlanEntries(
    full,
    full.networkPolicy.entries,
  )) {
    const file = new URL(
      `../../messaging/channels/${channelId}/policy/${agent}.yaml`,
      import.meta.url,
    );
    const preset = YAML.parse(
      fs.readFileSync(file, "utf8").replaceAll("{sandboxName}", "alpha"),
    ) as { preset: { name: string }; network_policies: Record<string, unknown> };
    if (preset.preset.name !== presetName) throw new Error(`Unexpected preset for ${channelId}.`);
    Object.assign(networks, preset.network_policies);
  }
  return networks;
}

function providerNames(plan: SandboxMessagingState["plan"]): string[] {
  const full = hydrated(plan);
  return filterEnabledPlanEntries(full, full.credentialBindings).map(
    (binding) => binding.providerName,
  );
}

/** The effective policy OpenShell reports: the base, the channel presets, and provider entries. */
export function messagingPolicyDocument(
  agent: MessagingAgent,
  plan: SandboxMessagingState["plan"],
): string {
  const document = YAML.parse(policy) as { network_policies: Record<string, unknown> };
  Object.assign(document.network_policies, channelPolicies(agent, plan));
  for (const name of providerNames(plan)) {
    // OpenShell composes one entry per attached provider; these bridge profiles have no endpoint.
    const composed = `_provider_${name.replaceAll("-", "_")}`;
    document.network_policies[composed] = { name: composed };
  }
  return YAML.stringify(document);
}

/**
 * The messaging state as the registry loader returns it for a persisted plan. The loader parses
 * the plan with the environment of the process that reads the registry.
 */
export function loadedMessagingState(plan: SandboxMessagingState["plan"]): SandboxMessagingState {
  const state = cloneSandboxMessagingState({ schemaVersion: 1, plan });
  if (!state) throw new Error("The registry loader rejected the messaging fixture plan.");
  return state;
}

export interface MessagingSnapshotOptions {
  /** Environment of the onboarding process that built the sandbox's startup profile. */
  readonly profileEnvironment?: ManagedStartupProfileBuilderInput["environment"];
  /** The plan the sandbox was built with, when it differs from the persisted one. */
  readonly builtPlan?: SandboxMessagingState["plan"];
  readonly registry?: Partial<SandboxEntry>;
  /** Also configure Tavily web search, which attaches its own provider. */
  readonly tavily?: boolean;
  /** Keep the plan as the registry file holds it, instead of as the loader returns it. */
  readonly persistedForm?: boolean;
}

function profileInputFor(
  agent: MessagingAgent,
  plan: SandboxMessagingState["plan"],
  options: MessagingSnapshotOptions,
): ManagedStartupProfileBuilderInput {
  return {
    ...(agent === "hermes" ? hermesProfileInput() : profileInput()),
    ...(options.tavily ? { webSearch: { fetchEnabled: true, provider: "tavily" } } : {}),
    messagingPlan: options.builtPlan ?? plan,
    environment: options.profileEnvironment ?? {},
  };
}

/** The agent's sandbox before channels; Tavily attaches its own provider beside theirs. */
function baseSnapshot(agent: MessagingAgent, tavily: boolean): ObservedExportSnapshot {
  if (tavily) return tavilySnapshot(agent);
  return agent === "hermes" ? hermesSnapshot() : snapshot();
}

/** A managed sandbox observed with messaging channels configured as onboarding leaves them. */
export function messagingSnapshot(
  agent: MessagingAgent,
  channels: readonly MessagingChannelFixture[],
  options: MessagingSnapshotOptions = {},
): ObservedExportSnapshot {
  const plan = persistedMessagingPlan(agent, channels);
  const reference = agent === "hermes" ? hermesImageRef : imageRef;
  const search = baseSnapshot(agent, options.tavily === true);
  return {
    ...search,
    registry: {
      ...search.registry,
      agent,
      imageTag: reference,
      workload: managedWorkload(profileInputFor(agent, plan, options), reference),
      messaging: options.persistedForm ? { schemaVersion: 1, plan } : loadedMessagingState(plan),
      ...options.registry,
    },
    sandbox: {
      ...search.sandbox,
      imageRef: reference,
      providerNames: [...search.sandbox.providerNames, ...providerNames(plan)],
    },
    policy: { ...search.policy, document: messagingPolicyDocument(agent, plan) },
  };
}
