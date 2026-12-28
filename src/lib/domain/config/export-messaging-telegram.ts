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
  listedIds,
  MISSING_CREDENTIAL,
  OPENCLAW_AGENT_ID,
  openClawAccount,
  rendersOnly,
  secretRef,
  UNKNOWN_SETTING,
} from "./export-messaging-mapping";

const TELEGRAM_TOKEN = "TELEGRAM_BOT_TOKEN";

/**
 * Telegram's Bot API, as the presets in `src/lib/messaging/channels/telegram/policy` grant it.
 * The token travels in the request path, and v1 sends it only beneath `/bot<token>`, so the
 * presets' file-download rule under `/file/bot<token>` has no v1 form.
 */
const TELEGRAM_API = {
  kind: "api",
  endpoints: ["https://api.telegram.org"],
  sandboxEnv: TELEGRAM_TOKEN,
  authStyle: "pathSubtree",
  pathTemplate: "/bot{credential}",
  rules: [
    { allow: { method: "GET", path: "/bot*/**" } },
    { allow: { method: "POST", path: "/bot*/**" } },
  ],
} as const satisfies ChannelExport["integration"];

const TELEGRAM_POLICY_NOTE =
  "the telegram integration grants the bot's API requests instead. v1 sends the token only in " +
  "paths beneath /bot<token>, so the source's GET /file/bot<token>/** file downloads are not carried over.";

const TELEGRAM_OPERATOR_NOTE =
  "Stop the channel in the source sandbox with the channels stop command before apply, because Telegram delivers a bot's updates to one poller at a time.";

/** The fragments the source writes for Telegram on OpenClaw. The plugin entry is source-only. */
const OPENCLAW_TELEGRAM_PATHS = [
  "channels.telegram",
  "channels.telegram.groups",
  "plugins.entries.telegram",
];

/**
 * OpenClaw's Telegram settings. The account's `proxy` and `healthMonitor` and the plugin entry
 * serve the source sandbox, so the export reports them instead of carrying them.
 */
function openClawTelegram(channel: Channel): ChannelExport | string {
  const root = fragment(channel, "channels.telegram") ?? {};
  const account =
    carried(root, [], ["enabled", "accounts"]) &&
    openClawAccount("telegram", root, ["dmPolicy", "allowFrom", "groupPolicy"]);
  const known = rendersOnly(channel, OPENCLAW_TELEGRAM_PATHS) && channel.envLines.length === 0;
  if (!account || !known) return UNKNOWN_SETTING;
  const groups = fragment(channel, "channels.telegram.groups");
  const plugin = fragment(channel, "plugins.entries.telegram");
  return {
    settings: {
      channel_config: {
        channels: {
          telegram: {
            enabled: true,
            botToken: secretRef(TELEGRAM_TOKEN),
            ...account.access,
            ...(groups ? { groups } : {}),
          },
        },
        bindings: [{ agentId: OPENCLAW_AGENT_ID, match: { channel: "telegram" } }],
      },
    },
    integration: TELEGRAM_API,
    policyNote: TELEGRAM_POLICY_NOTE,
    operatorNote: TELEGRAM_OPERATOR_NOTE,
    sourceOnly: {
      ...account.sourceOnly,
      ...(plugin ? { "plugins.entries.telegram": plugin } : {}),
    },
  };
}

/** The fragments the source writes for Telegram on Hermes. */
const HERMES_TELEGRAM_PATHS = ["telegram", "platforms.telegram"];

/**
 * Hermes's Telegram settings. The source allows senders through `TELEGRAM_ALLOWED_USERS`, which
 * v1 configures as `telegram.allow_from`.
 */
function hermesTelegram(channel: Channel): ChannelExport | string {
  const rules = carried(fragment(channel, "telegram") ?? {}, ["require_mention"], []);
  const env = envSettings(channel, ["TELEGRAM_ALLOWED_USERS"]);
  const known =
    rendersOnly(channel, HERMES_TELEGRAM_PATHS) && enablesAt(channel, "platforms.telegram");
  if (!rules || !env || !known) return UNKNOWN_SETTING;
  const allowFrom = listedIds(env.TELEGRAM_ALLOWED_USERS);
  return {
    settings: {
      platforms: { telegram: { enabled: true } },
      telegram: { ...rules, ...(allowFrom.length > 0 ? { allow_from: allowFrom } : {}) },
    },
    integration: TELEGRAM_API,
    policyNote: TELEGRAM_POLICY_NOTE,
    operatorNote: TELEGRAM_OPERATOR_NOTE,
  };
}

export const mapTelegram: ChannelMapper = (channel, agent) => {
  if (channel.credentialEnvs.join() !== TELEGRAM_TOKEN) return MISSING_CREDENTIAL;
  return agent === "openclaw" ? openClawTelegram(channel) : hermesTelegram(channel);
};
