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
  GET_AND_POST,
  isRecord,
  listedIds,
  MISSING_CREDENTIAL,
  OPENCLAW_AGENT_ID,
  openClawAccount,
  type PolicyEndpoint,
  rendersOnly,
  secretRef,
  UNKNOWN_SETTING,
} from "./export-messaging-mapping";

const SLACK_BOT_TOKEN = "SLACK_BOT_TOKEN";
const SLACK_APP_TOKEN = "SLACK_APP_TOKEN";

/**
 * Slack's Web API with the bot token, with the source's GET and POST limit. v1 takes request
 * rules only for an integration with one endpoint, so the integration names slack.com alone,
 * the only host that either harness sends the bot token to. The integration takes v1's default
 * bearer style, so v1 sends the token in `Authorization`.
 */
const SLACK_API = {
  kind: "api",
  endpoints: ["https://slack.com"],
  sandboxEnv: SLACK_BOT_TOKEN,
  rules: GET_AND_POST,
} as const satisfies ChannelExport["integration"];

/**
 * The source presets' api.slack.com and hooks.slack.com endpoints, without their provider binding
 * or their body rewriting. Neither harness sends a token there. Hermes posts a slash command's
 * reply to the URL that Slack gives it on hooks.slack.com.
 */
const SLACK_OTHER_HOSTS: readonly PolicyEndpoint[] = ["api.slack.com", "hooks.slack.com"].map(
  (host) => ({ host, port: 443, protocol: "rest", enforcement: "enforce", rules: GET_AND_POST }),
);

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

/**
 * The source presets' slack.com endpoint, without its provider binding and with a path. OpenClaw's
 * Slack plugin sends the bot token in request bodies, where an integration does not replace it.
 * This endpoint keeps the source's body rewriting for the Web API. OpenShell applies the most
 * specific path, so the path sits below the integration's host-wide grant.
 */
const SLACK_WEB_API_BODY_REWRITE = {
  host: "slack.com",
  port: 443,
  path: "/api/**",
  protocol: "rest",
  enforcement: "enforce",
  request_body_credential_rewrite: true,
  rules: GET_AND_POST,
} as const;

const SLACK_INTEGRATIONS_NOTE =
  "the slack and slack-app integrations grant the bot's API requests and its Socket Mode " +
  "connection instead. The slack integration names slack.com with the source's GET and POST " +
  "limit.";

const SLACK_OTHER_HOSTS_NOTE =
  "api.slack.com and hooks.slack.com without the bot token, which the bot sends only to slack.com";

const SLACK_SOCKET_MODE_NOTE =
  "v1 allows every method on slack.com/api/apps.connections.open, where the source allowed POST.";

const HERMES_SLACK_POLICY_NOTE =
  `${SLACK_INTEGRATIONS_NOTE} The export adds two endpoints to the entry, each with that limit: ` +
  `${SLACK_OTHER_HOSTS_NOTE}. Hermes posts a slash command's reply to hooks.slack.com. v1 ` +
  "denies that request unless the entry's binaries name the executable that Hermes runs from " +
  "in the v1 image. " +
  `${SLACK_SOCKET_MODE_NOTE} The integrations replace a token in the Authorization header and ` +
  "in WebSocket text messages. The source also replaced it in request bodies, which the export " +
  "does not carry over.";

const OPENCLAW_SLACK_POLICY_NOTE =
  `${SLACK_INTEGRATIONS_NOTE} The export adds three endpoints to the entry, each with that ` +
  "limit. One is slack.com/api/**, which keeps the source's replacement of the bot token in " +
  `request bodies. The others are ${SLACK_OTHER_HOSTS_NOTE}. The source also replaced a token in ` +
  "the body of the request that opens Socket Mode, which the export does not carry over. " +
  SLACK_SOCKET_MODE_NOTE;

const SLACK_OPERATOR_NOTE =
  "Stop the channel in the source sandbox with the channels stop command before apply, because Slack delivers each event to only one of the connections that share an app token.";

/** The source's `slack-channel-guard` preload, which v1's image does not have. */
const SLACK_IMAGE_PATCH =
  "With the patch, a Slack sign-in or connection failure does not stop the OpenClaw gateway. " +
  "A sender who mentions the bot without being on the channel's allowlist also gets one reply " +
  "that says so. v1 runs the plugin as published, so neither holds there unless the plugin " +
  "does it itself.";

/** The fragments the source writes for Slack on OpenClaw. */
const OPENCLAW_SLACK_PATHS = ["channels.slack", "plugins.entries.slack"];

/**
 * OpenClaw's Slack settings. v1's OpenClaw image has no Slack plugin, so the export loads it
 * from a volume that the operator prepares.
 */
function openClawSlack(channel: Channel): ChannelExport | string {
  const root = fragment(channel, "channels.slack") ?? {};
  const account =
    carried(root, [], ["enabled", "accounts"]) &&
    openClawAccount("slack", root, ["dmPolicy", "allowFrom", "groupPolicy", "channels"]);
  const known = rendersOnly(channel, OPENCLAW_SLACK_PATHS) && channel.envLines.length === 0;
  // The export enables the plugin it loads from the volume, as the source enables its own.
  if (!account || !known || !enablesAt(channel, "plugins.entries.slack")) return UNKNOWN_SETTING;
  return {
    settings: {
      channel_config: {
        channels: {
          slack: {
            enabled: true,
            botToken: secretRef(SLACK_BOT_TOKEN),
            appToken: secretRef(SLACK_APP_TOKEN),
            ...account.access,
          },
        },
        bindings: [{ agentId: OPENCLAW_AGENT_ID, match: { channel: "slack" } }],
      },
    },
    integration: SLACK_API,
    appIntegration: SLACK_APP_API,
    policyEndpoints: [SLACK_WEB_API_BODY_REWRITE, ...SLACK_OTHER_HOSTS],
    policyNote: OPENCLAW_SLACK_POLICY_NOTE,
    operatorNote: SLACK_OPERATOR_NOTE,
    sourceOnly: account.sourceOnly,
    plugin: { id: "slack", package: "@openclaw/slack" },
    imagePatch: SLACK_IMAGE_PATCH,
  };
}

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

/**
 * Hermes's Slack settings. Hermes sends each token in `Authorization`, so it needs no endpoint
 * that rewrites request bodies.
 */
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
    policyEndpoints: SLACK_OTHER_HOSTS,
    policyNote: HERMES_SLACK_POLICY_NOTE,
    operatorNote: SLACK_OPERATOR_NOTE,
    sourceOnly: Object.fromEntries(
      Object.entries(extra).map(([key, value]) => [`platforms.slack.extra.${key}`, value]),
    ),
  };
}

/** Slack has two tokens, and the export writes one integration for each. */
export const mapSlack: ChannelMapper = (channel, agent) => {
  const credentials = [...channel.credentialEnvs].sort().join();
  if (credentials !== `${SLACK_APP_TOKEN},${SLACK_BOT_TOKEN}`) return MISSING_CREDENTIAL;
  return agent === "openclaw" ? openClawSlack(channel) : hermesSlack(channel);
};
