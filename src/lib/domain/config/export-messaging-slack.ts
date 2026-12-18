// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  carried,
  type Channel,
  type ChannelExport,
  type ChannelMapper,
  envSettings,
  fragment,
  isRecord,
  listedIds,
  MISSING_CREDENTIAL,
  NEEDS_BODY_REWRITE,
  rendersOnly,
  UNKNOWN_SETTING,
} from "./export-messaging-mapping";

const SLACK_BOT_TOKEN = "SLACK_BOT_TOKEN";
const SLACK_APP_TOKEN = "SLACK_APP_TOKEN";

/**
 * Slack's Web API with the bot token, on the hosts the source's presets grant. The integration
 * takes v1's default bearer style, so v1 sends the token in `Authorization`.
 */
const SLACK_API = {
  kind: "api",
  endpoints: ["https://slack.com", "https://api.slack.com", "https://hooks.slack.com"],
  sandboxEnv: SLACK_BOT_TOKEN,
} as const satisfies ChannelExport["integration"];

/** Socket Mode with the app-level token: the request that opens a connection, and its hosts. */
const SLACK_APP_API = {
  kind: "api",
  endpoints: [
    "https://slack.com/api/apps.connections.open",
    "wss://wss-primary.slack.com",
    "wss://wss-backup.slack.com",
  ],
  sandboxEnv: SLACK_APP_TOKEN,
} as const satisfies ChannelExport["integration"];

const SLACK_POLICY_NOTE =
  "the slack and slack-app integrations grant the bot's API requests and its Socket Mode " +
  "connection instead. v1 allows every method on slack.com, api.slack.com, and hooks.slack.com, " +
  "where the source allowed GET and POST. The integrations replace a token in the Authorization " +
  "header and in WebSocket text messages. The source also replaced it in request bodies, which " +
  "the export does not carry over.";

const SLACK_OPERATOR_NOTE =
  "Stop the channel in the source sandbox before apply, because Slack delivers each event to only one of the connections that share an app token.";

const OPENCLAW_SENDS_TOKEN_IN_BODY = `OpenClaw's Slack plugin sends the bot token in request bodies. ${NEEDS_BODY_REWRITE}`;

/** Settings under `platforms.slack.extra` that v1's Hermes adapter does not accept. */
const HERMES_SLACK_EXTRA_SOURCE_ONLY = ["rich_blocks"];

/**
 * The source's `platforms.slack.extra`, which the export reports. Returns null when the source
 * wrote a Slack setting that the export does not know, so nothing is dropped silently.
 */
function hermesSlackExtra(channel: Channel): Record<string, unknown> | null {
  const platform = fragment(channel, "platforms.slack") ?? {};
  const extra = platform.extra ?? {};
  if (!isRecord(extra) || !rendersOnly(channel, ["platforms.slack"]) || platform.enabled !== true) {
    return null;
  }
  const known =
    carried(platform, [], ["enabled", "extra"]) &&
    carried(extra, [], HERMES_SLACK_EXTRA_SOURCE_ONLY);
  return known ? extra : null;
}

/**
 * The sender and channel allowlists. The source's `SLACK_ALLOWED_USERS` admits a sender in direct
 * messages and in channels. Hermes applies Slack's `allow_from` to direct messages only, so the
 * export writes the list as `group_allow_from` too. Hermes turns Telegram's and Discord's
 * `allow_from` into the variable the source sets, so those channels need no second list.
 */
function hermesSlackRules(env: Record<string, string>): Record<string, unknown> {
  const users = listedIds(env.SLACK_ALLOWED_USERS);
  const channels = listedIds(env.SLACK_ALLOWED_CHANNELS);
  return {
    ...(users.length > 0 ? { allow_from: users, group_allow_from: users } : {}),
    ...(channels.length > 0 ? { allowed_channels: channels } : {}),
  };
}

/** Hermes's Slack settings, and one integration for each of Slack's two tokens. */
function hermesSlack(channel: Channel): ChannelExport | string {
  const extra = hermesSlackExtra(channel);
  const env = envSettings(channel, ["SLACK_ALLOWED_USERS", "SLACK_ALLOWED_CHANNELS"]);
  if (!extra || !env) return UNKNOWN_SETTING;
  const rules = hermesSlackRules(env);
  return {
    settings: {
      platforms: { slack: { enabled: true } },
      ...(Object.keys(rules).length > 0 ? { slack: rules } : {}),
    },
    integration: SLACK_API,
    appIntegration: SLACK_APP_API,
    policyNote: SLACK_POLICY_NOTE,
    operatorNote: SLACK_OPERATOR_NOTE,
    sourceOnly: Object.fromEntries(
      Object.entries(extra).map(([key, value]) => [`platforms.slack.extra.${key}`, value]),
    ),
  };
}

export const mapSlack: ChannelMapper = (channel, agent) => {
  if (agent === "openclaw") return OPENCLAW_SENDS_TOKEN_IN_BODY;
  const credentials = [...channel.credentialEnvs].sort().join();
  if (credentials !== `${SLACK_APP_TOKEN},${SLACK_BOT_TOKEN}`) return MISSING_CREDENTIAL;
  return hermesSlack(channel);
};
