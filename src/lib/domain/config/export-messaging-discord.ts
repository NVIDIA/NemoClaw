// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  carried,
  type Channel,
  type ChannelExport,
  type ChannelMapper,
  enablesAt,
  envSettings,
  fragment,
  isRecord,
  listedIds,
  MISSING_CREDENTIAL,
  OPENCLAW_AGENT_ID,
  openClawAccount,
  rendersOnly,
  secretRef,
  UNKNOWN_SETTING,
} from "./export-messaging-mapping";

const DISCORD_TOKEN = "DISCORD_BOT_TOKEN";

/**
 * Discord's REST API and gateway. The bot sends its token in `Authorization` and in the gateway's
 * WebSocket messages, as the source's provider profile and policy presets declare. A v1 endpoint
 * names one host, and an integration with a WebSocket endpoint takes no request rules.
 */
const DISCORD_API = {
  kind: "api",
  endpoints: ["https://discord.com/api", "wss://gateway.discord.gg"],
  sandboxEnv: DISCORD_TOKEN,
  authStyle: "header",
  headerName: "Authorization",
} as const satisfies ChannelExport["integration"];

const DISCORD_POLICY_NOTE =
  "the discord integration grants the bot's API and gateway requests instead. v1 allows every " +
  "method beneath /api on discord.com and no other path there, where the source allowed GET and " +
  "POST on every path and listed the paths of the other methods. v1 names the one gateway host " +
  "gateway.discord.gg, so the source's *.discord.gg hosts are not carried over, and v1 denies a " +
  "session that Discord resumes on another of those hosts.";

const DISCORD_OPERATOR_NOTE =
  "Stop the channel in the source sandbox with the channels stop command before apply, because two deployments that connect with one bot token both answer its messages.";

const ALLOWS_EVERY_USER =
  "the source lets every Discord user message the bot, and no v1 setting is confirmed to do that.";

/** The fragments the source writes for Discord on OpenClaw. */
const OPENCLAW_DISCORD_PATHS = ["channels.discord", "plugins.entries.discord"];

/**
 * OpenClaw's Discord settings. v1's OpenClaw image has no Discord plugin, so the export loads it
 * from a volume that the operator prepares.
 */
function openClawDiscord(channel: Channel): ChannelExport | string {
  const root = fragment(channel, "channels.discord") ?? {};
  const servers = carried(root, ["groupPolicy", "guilds"], ["enabled", "accounts"]);
  const account = openClawAccount("discord", root, ["dmPolicy", "allowFrom"]);
  const known = rendersOnly(channel, OPENCLAW_DISCORD_PATHS) && channel.envLines.length === 0;
  // The export enables the plugin it loads from the volume, as the source enables its own.
  if (!servers || !account || !known || !enablesAt(channel, "plugins.entries.discord")) {
    return UNKNOWN_SETTING;
  }
  return {
    settings: {
      channel_config: {
        channels: {
          discord: {
            enabled: true,
            token: secretRef(DISCORD_TOKEN),
            ...account.access,
            ...servers,
          },
        },
        bindings: [{ agentId: OPENCLAW_AGENT_ID, match: { channel: "discord" } }],
      },
    },
    integration: DISCORD_API,
    policyNote: DISCORD_POLICY_NOTE,
    operatorNote: DISCORD_OPERATOR_NOTE,
    sourceOnly: account.sourceOnly,
    plugin: { id: "discord", package: "@openclaw/discord" },
  };
}

/** The fragments the source writes for Discord on Hermes. */
const HERMES_DISCORD_PATHS = ["discord", "platforms.discord"];

/** Hermes's Discord rules that v1 accepts. The source writes the two channel lists empty. */
const HERMES_DISCORD_RULES = [
  "require_mention",
  "auto_thread",
  "free_response_channels",
  "allowed_channels",
];

/** Source settings v1's Hermes adapter does not accept. The export reports each one it finds. */
const HERMES_DISCORD_SOURCE_ONLY = ["reactions", "channel_prompts"];

/** True for a value that sets nothing: absent, an empty string, an empty list, or an empty map. */
function isEmpty(value: unknown): boolean {
  if (value === undefined || value === "") return true;
  return Array.isArray(value) ? value.length === 0 : isRecord(value) && !Object.keys(value).length;
}

function withoutEmpty(settings: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(settings).filter(([, value]) => !isEmpty(value)));
}

/**
 * Hermes's Discord settings. The source allows senders through `DISCORD_ALLOWED_USERS`, which v1
 * configures as `discord.allow_from`. `NEMOCLAW_DISCORD_GUILD_IDS` records the server ID that
 * onboarding asked for; Hermes does not read it.
 */
function hermesDiscord(channel: Channel): ChannelExport | string {
  const native = fragment(channel, "discord") ?? {};
  const rules = carried(native, HERMES_DISCORD_RULES, HERMES_DISCORD_SOURCE_ONLY);
  const env = envSettings(channel, [
    "NEMOCLAW_DISCORD_GUILD_IDS",
    "DISCORD_ALLOWED_USERS",
    "DISCORD_ALLOW_ALL_USERS",
  ]);
  const known =
    rendersOnly(channel, HERMES_DISCORD_PATHS) && enablesAt(channel, "platforms.discord");
  // v1 has no per-channel prompt setting; the source writes this map empty.
  if (!rules || !env || !known || !isEmpty(native.channel_prompts)) return UNKNOWN_SETTING;
  if (/^(1|true|yes|on)$/i.test(env.DISCORD_ALLOW_ALL_USERS ?? "")) return ALLOWS_EVERY_USER;
  return {
    settings: {
      platforms: { discord: { enabled: true } },
      discord: withoutEmpty({ ...rules, allow_from: listedIds(env.DISCORD_ALLOWED_USERS) }),
    },
    integration: DISCORD_API,
    policyNote: DISCORD_POLICY_NOTE,
    operatorNote: DISCORD_OPERATOR_NOTE,
    // The report names the server ID by its onboarding input. The export never repeats the name
    // of an internal variable.
    sourceOnly: withoutEmpty({
      "discord.reactions": native.reactions,
      serverId: env.NEMOCLAW_DISCORD_GUILD_IDS,
    }),
  };
}

export const mapDiscord: ChannelMapper = (channel, agent) => {
  if (channel.credentialEnvs.join() !== DISCORD_TOKEN) return MISSING_CREDENTIAL;
  return agent === "openclaw" ? openClawDiscord(channel) : hermesDiscord(channel);
};
