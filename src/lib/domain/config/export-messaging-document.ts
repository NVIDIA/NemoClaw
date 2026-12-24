// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type {
  V1Alpha1ExportIntegration,
  V1Alpha1ExportMessagingChannel,
  V1Alpha1ExportMessagingIntegration,
  V1Alpha1ExportMessagingSettings,
  V1Alpha1ExportServiceExposure,
} from "../../config/v1alpha1-export";
import type { ObservedExportRegistry, VerifiedExportSource } from "./export-evidence";
import { readMessagingPlan, verifiedMessagingChannels } from "./export-messaging";
import { mapDiscord } from "./export-messaging-discord";
import {
  type Channel,
  type ChannelExport,
  type ChannelMapper,
  isProviderBoundEndpoint,
  type MessagingAgent,
  type PolicyEndpoint,
} from "./export-messaging-mapping";
import { mapSlack } from "./export-messaging-slack";
import { mapTeams } from "./export-messaging-teams";
import { mapTelegram } from "./export-messaging-telegram";
import type { ExportOmission, ExportOmissionValue } from "./export-omissions";

const NOT_RUNNING =
  "it is not running in the source sandbox. Start it there and export again, or configure it on v1.";
const UNSUPPORTED = "v1 does not support this channel.";
const NO_POLICY_ENTRY =
  "the source sandbox's policy has no entry for it, and the export writes the channel's policy endpoints into that entry. Add the channel's policy preset to the source sandbox and export again.";

/** Why the export leaves out each channel that it does not write. */
const OMITTED_CHANNELS: Readonly<Record<string, string>> = {
  wechat: "this export does not map WeChat yet.",
};

const CHANNEL_MAPPERS: Readonly<Record<V1Alpha1ExportMessagingChannel, ChannelMapper>> = {
  telegram: mapTelegram,
  discord: mapDiscord,
  slack: mapSlack,
  teams: mapTeams,
};

function isMappedChannel(id: string): id is V1Alpha1ExportMessagingChannel {
  return Object.hasOwn(CHANNEL_MAPPERS, id);
}

function channelOutcome(channel: Channel, agent: MessagingAgent): ChannelExport | string {
  if (!channel.active) return NOT_RUNNING;
  if (!isMappedChannel(channel.id)) return OMITTED_CHANNELS[channel.id] ?? UNSUPPORTED;
  return CHANNEL_MAPPERS[channel.id](channel, agent);
}

/** The settings and credential variable names of a channel, which are safe to repeat. */
function channelValue(channel: Channel): ExportOmissionValue {
  return {
    ...channel.inputs,
    ...(channel.credentialEnvs.length > 0 ? { credentials: [...channel.credentialEnvs] } : {}),
  };
}

function omitted(field: string, why: string, value?: ExportOmissionValue): ExportOmission {
  return {
    field,
    kind: "omitted",
    message: `${field} is not included in the exported YAML: ${why}`,
    ...(value === undefined ? {} : { value }),
  };
}

/** The report field that names a source channel, whether the export writes it or leaves it out. */
export function messagingChannelField(channelId: string): string {
  return `messaging.channels.${channelId}`;
}

/** A channel's policy entries that the source has: those the export keeps in part, and the rest. */
interface ChannelPolicies {
  /** Entries the export keeps without their endpoints that bind a source provider. */
  readonly kept: readonly string[];
  /** Entries the exported policy leaves out whole. */
  readonly dropped: readonly string[];
  /** The kept entry that takes the endpoints the export writes for the channel, when it has any. */
  readonly rewritten?: string;
}

/** What apply checks for the channel. A webhook's listener starts without using the credential. */
function applyCheck(exported: ChannelExport): string {
  return exported.serviceExposure
    ? "v1 waits for the channel's listener to start, which does not use the credential, so apply succeeds with a rejected credential."
    : "v1 waits for the channel to connect, so apply fails when a credential is rejected or the service is unreachable.";
}

/**
 * The operator's step that the YAML cannot carry. A stop changes the running channel only when the
 * source sandbox is rebuilt. The stop command offers that rebuild, and queues the change when the
 * rebuild does not run. A webhook's source keeps running, so its step comes after apply and has no
 * stop.
 */
function operatorStep(exported: ChannelExport): string {
  return exported.serviceExposure
    ? exported.operatorNote
    : `${exported.operatorNote} The channel keeps running until the source sandbox is rebuilt. The channels stop command offers the rebuild. If you decline it, or the command runs without a terminal, run this CLI's rebuild command. The channels status command reports the stop as soon as it is recorded, so it does not show whether the channel has stopped. Apply only after the rebuild has finished and the bot no longer answers from the source sandbox.`;
}

/**
 * How the operator returns to the source sandbox when the channel does not work on v1. A webhook's
 * source keeps running. Any other channel is stopped there before apply, and a failed apply keeps
 * the v1 sandbox that it created. A start changes the running channel only at a rebuild, as a stop
 * does, and removing the v1 sandbox stops every channel that it ran.
 */
function recovery(exported: ChannelExport): string {
  return exported.serviceExposure
    ? "Keep the channel running in the source sandbox until the bot replies from v1. If the bot does not reply, route the messaging endpoint back to the source host and check that it replies there."
    : "If apply fails or the bot does not reply, you can run the channel in the source sandbox again. Remove the v1 sandbox first, because a failed apply keeps the sandbox that it created and two deployments must not use one bot token. The Agent Configs CLI's destroy command removes it with that deployment's state directory, and deletes its sandbox files and conversation history. This CLI's destroy command deletes the source sandbox instead. Removing the v1 sandbox stops every channel of that deployment, so run the channels start command in the source sandbox for each channel that you stopped, and then rebuild that sandbox once. After the rebuild, check that each bot replies. Before the next apply, stop each of those channels again, rebuild the source sandbox, and check that no bot answers from it.";
}

function exportedChannelNotes(
  channel: Channel,
  exported: ChannelExport,
  policies: ChannelPolicies,
): ExportOmission[] {
  const field = messagingChannelField(channel.id);
  const names = channel.credentialEnvs;
  const held = names.length > 1 ? "their names" : "the name";
  const sourceOnly = exported.sourceOnly ?? {};
  return [
    {
      field,
      kind: "review",
      message: `${field}: set ${names.join(" and ")} on the host that runs apply; the YAML holds only ${held}. ${operatorStep(exported)} ${applyCheck(exported)} Pairing approvals stay in the source sandbox, so a sender without an allowlist entry pairs again. Send the bot a message after apply to check that it replies. ${recovery(exported)}`,
    },
    ...(Object.keys(sourceOnly).length > 0
      ? [
          omitted(
            `${field}.sourceSettings`,
            "the export does not carry these source settings; no v1 equivalent is confirmed.",
            sourceOnly as ExportOmissionValue,
          ),
        ]
      : []),
    ...(exported.imagePatch
      ? [
          omitted(
            `${field}.imagePatch`,
            `the source image patches the channel's OpenClaw plugin, and v1's image has no such patch. ${exported.imagePatch}`,
          ),
        ]
      : []),
    ...policies.dropped.map((key) => omitted(`network_policies.${key}`, exported.policyNote)),
    ...policies.kept.map((key): ExportOmission => ({
      field: `network_policies.${key}`,
      kind: "review",
      message: `network_policies.${key} loses its endpoints that bind a provider of the source sandbox: ${exported.policyNote}`,
    })),
  ];
}

function omittedChannelNotes(
  channel: Channel,
  why: string,
  policyKeys: readonly string[],
): ExportOmission[] {
  return [
    omitted(messagingChannelField(channel.id), why, channelValue(channel)),
    ...policyKeys.map((key) =>
      omitted(
        `network_policies.${key}`,
        `it belongs to the ${channel.id} messaging channel, which this export leaves out.`,
      ),
    ),
  ];
}

/** What the source's messaging channels contribute to the exported document and its report. */
export interface MessagingExport {
  /** Native harness settings for the exported channels. */
  readonly settings?: V1Alpha1ExportMessagingSettings;
  readonly integrations: Readonly<
    Partial<Record<V1Alpha1ExportMessagingIntegration, V1Alpha1ExportIntegration>>
  >;
  /**
   * OpenClaw channel plugins that v1's image lacks, each with the source channel it serves. The
   * operator prepares them in a volume.
   */
  readonly plugins: readonly (NonNullable<ChannelExport["plugin"]> & {
    readonly channel: string;
  })[];
  /** Sandbox ports that the gateway serves for the channels' webhooks, by service name. */
  readonly serviceExposures: Readonly<Record<string, V1Alpha1ExportServiceExposure>>;
  readonly notes: readonly ExportOmission[];
  /** Channel policy entries the exported policy leaves out whole. */
  readonly droppedPolicies: ReadonlySet<string>;
  /**
   * Channel policy entries the exported policy keeps without their provider-bound endpoints, each
   * with the endpoints the export writes in their place.
   */
  readonly unboundPolicies: ReadonlyMap<string, readonly PolicyEndpoint[]>;
}

type SourceNetworks = Readonly<Record<string, { readonly endpoints?: unknown } | undefined>>;

/** The parts of a verified source that decide what its channels contribute. */
type MessagingSource = Pick<VerifiedExportSource, "agent" | "messaging"> & {
  readonly policy: unknown;
};

/**
 * Sort the channel's policy entries that the source has. The source applies no entry for a
 * channel that is not running, so the report names only the entries the source has.
 */
function channelPolicies(
  channel: Channel,
  networks: SourceNetworks,
  exported?: ChannelExport,
): ChannelPolicies {
  const present = channel.policyKeys.filter((key) => key in networks);
  const rewritten = exported?.policyEndpoints?.length ? present[0] : undefined;
  const kept = present.filter((key) => {
    const endpoints = networks[key]?.endpoints;
    const keepsOwn = Array.isArray(endpoints) && !endpoints.every(isProviderBoundEndpoint);
    return exported !== undefined && (keepsOwn || key === rewritten);
  });
  return { kept, dropped: present.filter((key) => !kept.includes(key)), rewritten };
}

/** Two channels of one agent share the shape of their settings, so their maps and lists join. */
function mergeSettings(
  left: V1Alpha1ExportMessagingSettings,
  right: V1Alpha1ExportMessagingSettings,
): V1Alpha1ExportMessagingSettings {
  const config = left.channel_config;
  const added = right.channel_config;
  return {
    ...left,
    ...right,
    ...(config && added
      ? {
          channel_config: {
            channels: { ...config.channels, ...added.channels },
            bindings: [...config.bindings, ...added.bindings],
          },
        }
      : {}),
    ...(left.platforms && right.platforms
      ? { platforms: { ...left.platforms, ...right.platforms } }
      : {}),
  };
}

/**
 * The operator sets the key in the variable that the harness reads its placeholder from, unless
 * the channel names another host variable.
 */
function withCredential(
  integration: ChannelExport["integration"],
  env = integration.sandboxEnv,
): V1Alpha1ExportIntegration {
  return { ...integration, credential: { env } };
}

/** A webhook's caller signs each request, so the gateway passes the bearer token to the listener. */
function exposures(exported: ChannelExport): MessagingExport["serviceExposures"] {
  const exposure = exported.serviceExposure;
  if (!exposure) return {};
  return {
    [exposure.name]: { targetPort: exposure.targetPort, authorizationMode: "BEARER_PASSTHROUGH" },
  };
}

function withChannel(
  result: MessagingExport,
  channel: Channel,
  exported: ChannelExport,
  policies: ChannelPolicies,
): MessagingExport {
  return {
    ...result,
    settings: result.settings
      ? mergeSettings(result.settings, exported.settings)
      : exported.settings,
    integrations: {
      ...result.integrations,
      [channel.id]: withCredential(exported.integration, exported.credentialEnv),
      ...(exported.appIntegration ? { "slack-app": withCredential(exported.appIntegration) } : {}),
    },
    plugins: exported.plugin
      ? [...result.plugins, { ...exported.plugin, channel: channel.id }]
      : result.plugins,
    serviceExposures: { ...result.serviceExposures, ...exposures(exported) },
    notes: [...result.notes, ...exportedChannelNotes(channel, exported, policies)],
    droppedPolicies: new Set([...result.droppedPolicies, ...policies.dropped]),
    unboundPolicies: new Map([
      ...result.unboundPolicies,
      ...policies.kept.map(
        (key) => [key, key === policies.rewritten ? (exported.policyEndpoints ?? []) : []] as const,
      ),
    ]),
  };
}

/** True for an export that names policy endpoints when the source has no entry to hold them. */
function lacksPolicyEntry(outcome: ChannelExport | string, policies: ChannelPolicies): boolean {
  const names = typeof outcome !== "string" && (outcome.policyEndpoints?.length ?? 0) > 0;
  return names && policies.rewritten === undefined;
}

/**
 * Map each verified channel whole or leave it out with the reason. Channel policy endpoints bind
 * source-sandbox providers, which a v1 policy cannot name. An exported channel's integration
 * replaces them. Its entry loses them, keeps its other endpoints, and takes the endpoints the
 * channel export names.
 */
export function exportMessaging(source: MessagingSource): MessagingExport {
  const agent = source.agent === "hermes" ? "hermes" : "openclaw";
  const networks: SourceNetworks =
    (source.policy as { network_policies?: SourceNetworks }).network_policies ?? {};
  const none: MessagingExport = {
    integrations: {},
    plugins: [],
    serviceExposures: {},
    notes: [],
    droppedPolicies: new Set(),
    unboundPolicies: new Map(),
  };
  return (source.messaging?.channels ?? []).reduce((result, channel) => {
    const mapped = channelOutcome(channel, agent);
    const policies = channelPolicies(
      channel,
      networks,
      typeof mapped === "string" ? undefined : mapped,
    );
    const outcome = lacksPolicyEntry(mapped, policies) ? NO_POLICY_ENTRY : mapped;
    if (typeof outcome !== "string") return withChannel(result, channel, outcome, policies);
    return {
      ...result,
      notes: [...result.notes, ...omittedChannelNotes(channel, outcome, policies.dropped)],
      droppedPolicies: new Set([...result.droppedPolicies, ...policies.dropped]),
    };
  }, none);
}

/**
 * What the export writes for the channels of a registry row with this policy. Live checks and
 * the policy representation check hold the row, not a verified source, and reuse this so they
 * cannot drift from the export. It hydrates without the startup profile's proxy, which changes
 * no setting, integration, or policy entry that the export writes.
 */
export function exportMessagingForEntry(
  entry: ObservedExportRegistry,
  policy: unknown,
): MessagingExport {
  const plan = readMessagingPlan(entry);
  const messaging = plan ? { channels: verifiedMessagingChannels(plan) } : undefined;
  return exportMessaging({ agent: entry.agent as MessagingSource["agent"], messaging, policy });
}
