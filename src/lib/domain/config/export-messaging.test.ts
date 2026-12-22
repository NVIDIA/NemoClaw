// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { V1_RELEASE_PINS } from "../../../../test/fixtures/v1-config-consumer/v0.1.0-agent-image-pins";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import { readMessagingPlan, verifiedMessagingChannels } from "./export-messaging";
import { exportMessaging as exportChannels } from "./export-messaging-document";
import type { ExportOmission } from "./export-omissions";
import {
  CHANNEL_INPUTS,
  CREDENTIAL_HASH,
  type MessagingAgent,
  type MessagingChannelFixture,
  type MessagingSnapshotOptions,
  messagingSnapshot,
} from "./export-messaging-test-fixture";
import { sandboxId } from "./export-source-test-fixture";

interface ExportedSandbox {
  harness: { kind: string; settings?: Record<string, unknown> };
  agent: { integrationRefs?: string[] };
  driverConfig?: { docker: { mounts: unknown[] } };
  serviceExposures?: unknown;
  network: {
    policy: {
      explicit: { network_policies: Record<string, { endpoints: { host: string }[] }> };
    };
  };
}

/** Export one sandbox with these channels and return the YAML, its text, and the report. */
async function exportMessaging(
  agent: MessagingAgent,
  channels: readonly MessagingChannelFixture[],
  options: MessagingSnapshotOptions = {},
) {
  const { outcome, writeStdout } = await exportSnapshots([
    messagingSnapshot(agent, channels, options),
  ]);
  expect(outcome).toMatchObject({ ok: true, completion: { kind: "stdout" } });
  const text = writeStdout.mock.calls[0]![0];
  const document = YAML.parse(text) as {
    spec: {
      gateway: { config?: unknown };
      integrations?: Record<string, unknown>;
      sandboxes: { alpha: ExportedSandbox };
    };
  };
  const omissions = (outcome as { omissions: readonly ExportOmission[] }).omissions;
  return { text, document, sandbox: document.spec.sandboxes.alpha, omissions };
}

const TELEGRAM_AND_DISCORD = [{ id: "telegram" }, { id: "discord" }] as const;
const GET_AND_POST = [
  { allow: { method: "GET", path: "/**" } },
  { allow: { method: "POST", path: "/**" } },
];
// v1 takes request rules for one endpoint, so the integration names the host that takes the bot
// token and keeps the source's GET and POST limit.
const SLACK_API = {
  kind: "api",
  endpoints: ["https://slack.com"],
  credential: { env: "SLACK_BOT_TOKEN" },
  sandboxEnv: "SLACK_BOT_TOKEN",
  rules: GET_AND_POST,
};
// The source's other two hosts get no token, so the Slack entry takes them with the same limit.
const UNBOUND = { port: 443, protocol: "rest", enforcement: "enforce", rules: GET_AND_POST };
const SLACK_OTHER_HOSTS = [
  { host: "api.slack.com", ...UNBOUND },
  { host: "hooks.slack.com", ...UNBOUND },
];
const SLACK_APP_API = {
  kind: "api",
  endpoints: [
    "https://slack.com/api/apps.connections.open",
    "wss://wss-primary.slack.com",
    "wss://wss-backup.slack.com",
  ],
  credential: { env: "SLACK_APP_TOKEN" },
  sandboxEnv: "SLACK_APP_TOKEN",
};
const TELEGRAM_API = {
  kind: "api",
  endpoints: ["https://api.telegram.org"],
  credential: { env: "TELEGRAM_BOT_TOKEN" },
  sandboxEnv: "TELEGRAM_BOT_TOKEN",
  authStyle: "pathSubtree",
  pathTemplate: "/bot{credential}",
  rules: [
    { allow: { method: "GET", path: "/bot*/**" } },
    { allow: { method: "POST", path: "/bot*/**" } },
  ],
};
const DISCORD_API = {
  kind: "api",
  endpoints: ["https://discord.com/api", "wss://gateway.discord.gg"],
  credential: { env: "DISCORD_BOT_TOKEN" },
  sandboxEnv: "DISCORD_BOT_TOKEN",
  authStyle: "header",
  headerName: "Authorization",
};
const secretRef = (id: string) => ({ source: "env", provider: "default", id });
const TEAMS = CHANNEL_INPUTS.teams;

describe("messaging export (#15389)", () => {
  it("writes Hermes platform settings and an API integration for each channel token", async () => {
    const { text, document, sandbox, omissions } = await exportMessaging("hermes", [
      ...TELEGRAM_AND_DISCORD,
      { id: "slack" },
    ]);
    const networks = sandbox.network.policy.explicit.network_policies;

    expect(sandbox.harness.settings).toEqual({
      platforms: {
        telegram: { enabled: true },
        discord: { enabled: true },
        slack: { enabled: true },
      },
      telegram: { require_mention: true, allow_from: ["123456789", "987654321"] },
      discord: { require_mention: true, auto_thread: true, allow_from: ["1005536447329222676"] },
      // Hermes applies Slack's `allow_from` to direct messages only, so channels get their own list.
      slack: {
        allow_from: ["U0123456789"],
        group_allow_from: ["U0123456789"],
        allowed_channels: ["C0123456789"],
      },
    });
    expect(document.spec.integrations).toEqual({
      telegram: TELEGRAM_API,
      discord: DISCORD_API,
      slack: SLACK_API,
      "slack-app": SLACK_APP_API,
    });
    expect(sandbox.agent.integrationRefs).toEqual(["telegram", "discord", "slack", "slack-app"]);
    expect(sandbox.driverConfig).toBeUndefined();
    // Only the endpoints that bind no source provider stay: Discord's CDN. Every endpoint of the
    // Slack entry binds one, so the entry holds only the two hosts the export writes.
    expect(Object.keys(networks)).toEqual(["api", "discord", "slack"]);
    expect(networks.discord!.endpoints.map(({ host }) => host)).toEqual(["cdn.discordapp.com"]);
    expect(networks.slack!.endpoints).toEqual(SLACK_OTHER_HOSTS);
    expect(text).not.toMatch(new RegExp(`credential_binding|${CREDENTIAL_HASH}`));
    // Slack's report names both tokens, the setting v1 does not take, and the entry it changes.
    expect(omissions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "messaging.channels.slack",
          message: expect.stringContaining("SLACK_APP_TOKEN and SLACK_BOT_TOKEN"),
        }),
        expect.objectContaining({
          field: "messaging.channels.slack.sourceSettings",
          value: { "platforms.slack.extra.rich_blocks": true },
        }),
        expect.objectContaining({ field: "network_policies.slack", kind: "review" }),
      ]),
    );
  });

  it("writes OpenClaw channels bound to the default agent and loads plugins from one prepared volume", async () => {
    const { text, document, sandbox, omissions } = await exportMessaging(
      "openclaw",
      [...TELEGRAM_AND_DISCORD, { id: "slack" }],
      { tavily: true },
    );

    expect(sandbox.harness.settings).toEqual({
      plugins: {
        external: {
          paths: ["/sandbox/plugins/tavily", "/sandbox/plugins/discord", "/sandbox/plugins/slack"],
          entries: {
            tavily: { enabled: true },
            discord: { enabled: true },
            slack: { enabled: true },
          },
        },
      },
      channel_config: {
        channels: {
          telegram: {
            enabled: true,
            botToken: secretRef("TELEGRAM_BOT_TOKEN"),
            dmPolicy: "allowlist",
            allowFrom: ["123456789", "987654321"],
            groupPolicy: "open",
            groups: { "*": { requireMention: true } },
          },
          discord: {
            enabled: true,
            token: secretRef("DISCORD_BOT_TOKEN"),
            dmPolicy: "allowlist",
            allowFrom: ["1005536447329222676"],
            groupPolicy: "allowlist",
            guilds: {
              "1491590992753590594": { requireMention: true, users: ["1005536447329222676"] },
            },
          },
          slack: {
            enabled: true,
            botToken: secretRef("SLACK_BOT_TOKEN"),
            appToken: secretRef("SLACK_APP_TOKEN"),
            dmPolicy: "allowlist",
            allowFrom: ["U0123456789"],
            groupPolicy: "allowlist",
            channels: {
              C0123456789: { enabled: true, requireMention: true, users: ["U0123456789"] },
            },
          },
        },
        bindings: [
          { agentId: "default", match: { channel: "telegram" } },
          { agentId: "default", match: { channel: "discord" } },
          { agentId: "default", match: { channel: "slack" } },
        ],
      },
    });
    // The Slack entry keeps its Socket Mode endpoints, which bind no provider. OpenClaw's Slack
    // plugin sends the bot token in request bodies, so the entry also takes one endpoint that
    // rewrites them, on a path below the integration's, and then the two hosts without a token.
    const slackEndpoints = sandbox.network.policy.explicit.network_policies.slack!.endpoints;
    expect(slackEndpoints.slice(0, 2).map(({ host }) => host)).toEqual([
      "wss-primary.slack.com",
      "wss-backup.slack.com",
    ]);
    expect(slackEndpoints.slice(2)).toEqual([
      { host: "slack.com", path: "/api/**", ...UNBOUND, request_body_credential_rewrite: true },
      ...SLACK_OTHER_HOSTS,
    ]);
    // Search and channel plugins share one volume, with a folder for each plugin.
    expect(sandbox.driverConfig?.docker.mounts).toEqual([
      {
        type: "volume",
        source: `openclaw-plugins-${sandboxId}`,
        target: "/sandbox/plugins",
        read_only: true,
      },
    ]);
    expect(document.spec.gateway.config).toEqual({
      "openshell.drivers.docker": { allow_driver_config: true },
    });
    expect(document.spec.integrations).toMatchObject({
      telegram: TELEGRAM_API,
      discord: DISCORD_API,
      slack: SLACK_API,
      "slack-app": SLACK_APP_API,
    });
    expect(sandbox.agent.integrationRefs).toEqual([
      "tavily-search",
      "telegram",
      "discord",
      "slack",
      "slack-app",
    ]);
    expect(text).not.toMatch(new RegExp(`credential_binding|${CREDENTIAL_HASH}`));
    // The report carries what the YAML cannot: operator steps and source-only settings.
    expect(omissions.map(({ kind, field }) => `${kind} ${field}`)).toEqual(
      expect.arrayContaining([
        "review messaging.channels.telegram",
        "omitted messaging.channels.telegram.sourceSettings",
        "omitted network_policies.telegram_bot",
        "review messaging.channels.discord",
        "review messaging.channels.discord.plugin",
        "review network_policies.discord",
        "review messaging.channels.slack",
        "review messaging.channels.slack.plugin",
        // The source image patches the Slack plugin, and v1's image does not.
        "omitted messaging.channels.slack.imagePatch",
        "review network_policies.slack",
      ]),
    );
  });

  // Both harnesses send the client secret in the body of a token request and take messages at a
  // webhook. Hermes reads the secret from another variable than the one the operator sets.
  it.each([
    {
      agent: "hermes",
      sandboxEnv: "TEAMS_CLIENT_SECRET",
      reported: "URL that apply reports for the sandbox's teams service",
      // Hermes loads no OpenClaw plugin, so the report names no patch of one.
      patched: false,
      // The YAML's report header says what apply checks for a webhook channel.
      written: "v1 waits for the channel's listener to start",
      settings: {
        platforms: {
          teams: {
            enabled: true,
            extra: {
              client_id: TEAMS.appId,
              tenant_id: TEAMS.tenantId,
              port: 3978,
              allow_from: [TEAMS.allowedUsers],
              group_allow_from: [TEAMS.allowedUsers],
            },
          },
        },
      },
    },
    {
      agent: "openclaw",
      sandboxEnv: "MSTEAMS_APP_PASSWORD",
      // The report names the plugin's folder in the shared volume, then how to prepare it.
      reported:
        "in the volume's msteams folder, and check that the sandbox's filesystem policy allows reading /sandbox/plugins. The package does not hold its dependencies",
      // The source image patches the Teams plugin with a mention hint, and v1's image does not.
      patched: true,
      // v1's parser reads a plain `off` as a boolean, so the export quotes it.
      written: 'mode: "off"',
      settings: {
        // OpenClaw starts slowly with the Teams plugin, so the export raises the start deadline.
        startup_timeout_seconds: 75,
        plugins: {
          external: {
            paths: ["/sandbox/plugins/msteams"],
            entries: { msteams: { enabled: true } },
          },
        },
        channel_config: {
          channels: {
            msteams: {
              enabled: true,
              appPassword: secretRef("MSTEAMS_APP_PASSWORD"),
              appId: TEAMS.appId,
              tenantId: TEAMS.tenantId,
              webhook: { path: "/api/messages" },
              legacyWebhook: { port: 3978 },
              streaming: { mode: "off" },
              dmPolicy: "allowlist",
              allowFrom: [TEAMS.allowedUsers],
              groupPolicy: "open",
              requireMention: false,
            },
          },
          bindings: [{ agentId: "default", match: { channel: "msteams" } }],
        },
      },
    },
  ] as const)(
    "writes $agent Teams settings, a token endpoint that rewrites bodies, and a service for the webhook",
    async ({ agent, sandboxEnv, reported, patched, written, settings }) => {
      const { text, document, sandbox, omissions } = await exportMessaging(agent, [
        { id: "teams" },
      ]);
      const endpoints = sandbox.network.policy.explicit.network_policies.teams!.endpoints;

      expect(sandbox.harness.settings).toEqual(settings);
      expect(document.spec.integrations).toEqual({
        teams: {
          kind: "api",
          // v1 takes request rules for one endpoint, so the integration names the host that
          // takes the secret and keeps the source's GET and POST limit.
          endpoints: ["https://login.microsoftonline.com"],
          credential: { env: "MSTEAMS_APP_PASSWORD" },
          sandboxEnv,
          rules: GET_AND_POST,
        },
      });
      expect(sandbox.serviceExposures).toEqual({
        teams: { targetPort: 3978, authorizationMode: "BEARER_PASSTHROUGH" },
      });
      // The entry loses the two endpoints that bind the source provider. It takes one for the
      // tenant's token requests, and one for login.botframework.com without the secret.
      expect(endpoints.filter(({ host }) => host.startsWith("login."))).toEqual([
        {
          host: "login.microsoftonline.com",
          port: 443,
          path: `/${TEAMS.tenantId}/**`,
          protocol: "rest",
          enforcement: "enforce",
          request_body_credential_rewrite: true,
          rules: GET_AND_POST,
        },
        {
          host: "login.botframework.com",
          port: 443,
          protocol: "rest",
          enforcement: "enforce",
          rules: GET_AND_POST,
        },
      ]);
      expect(JSON.stringify(omissions)).toContain(reported);
      expect(omissions.some(({ field }) => field.endsWith("teams.imagePatch"))).toBe(patched);
      expect(text).toContain(written);
    },
  );

  // The operator stops a channel in the source sandbox before apply, or routes its webhook away
  // after it, so each channel's report entry says how to return to the source. A stop or a start
  // changes the running channel only at the rebuild, so the entry names the rebuild and the check
  // for both. Removing the v1 sandbox stops every channel it ran, so the entry asks for the start of
  // each stopped channel. A webhook's entry has none of this.
  it("tells the operator to rebuild the source sandbox after a channel stop and after the start that returns every stopped channel", async () => {
    const { omissions } = await exportMessaging("hermes", [
      ...TELEGRAM_AND_DISCORD,
      { id: "slack" },
      { id: "teams" },
    ]);
    const startAgain = expect.stringMatching(
      /run this CLI's rebuild command\..* Apply only after the rebuild has finished and the bot no longer answers.* Remove the v1 sandbox first.* run the channels start command in the source sandbox for each channel that you stopped, and then rebuild that sandbox once.* Before the next apply, stop each of those channels again, rebuild the source sandbox, and check that no bot answers/,
    );

    expect(
      omissions
        .filter(({ field }) => /^messaging\.channels\.\w+$/.test(field))
        .map(({ message }) => message),
    ).toEqual([
      startAgain,
      startAgain,
      startAgain,
      expect.stringMatching(/^(?!.*rebuil).*route the messaging endpoint back to the source host/),
    ]);
  });

  it.each([
    ["openclaw", { id: "whatsapp" }, "v1 does not support"],
    [
      "hermes",
      { id: "teams", inputs: { ...CHANNEL_INPUTS.teams, tenantId: "contoso.onmicrosoft.com" } },
      "not given as a tenant ID",
    ],
    ["hermes", { id: "telegram", stopped: true }, "not running in the source sandbox"],
    [
      "hermes",
      { id: "discord", inputs: { botToken: true, serverId: "1491590992753590594" } },
      "every Discord user",
    ],
  ] as const)("exports the %s sandbox without %j and reports why", async (agent, channel, why) => {
    const { text, document, sandbox, omissions } = await exportMessaging(agent, [channel]);

    expect(sandbox.harness.settings).toBeUndefined();
    expect(document.spec.integrations).toBeUndefined();
    expect(Object.keys(sandbox.network.policy.explicit.network_policies)).toEqual(["api"]);
    expect(omissions).toContainEqual(
      expect.objectContaining({
        field: `messaging.channels.${channel.id}`,
        kind: "omitted",
        message: expect.stringContaining(why),
      }),
    );
    // The report repeats non-secret settings and variable names, never credential material.
    expect(text + JSON.stringify(omissions)).not.toContain(CREDENTIAL_HASH);
  });

  // No published release ships the Fabric adapters that accept channel settings. A stopped
  // channel is left out of the export, so nothing in it needs them.
  it.each([
    {
      result: "refuses",
      channels: "a running channel",
      channel: { id: "discord" },
      latest: V1_RELEASE_PINS.release,
      writes: 0,
      outcome: {
        ok: false,
        failure: {
          kind: "release-integration",
          release: V1_RELEASE_PINS.release,
          field: "source.messaging",
        },
      },
    },
    {
      result: "refuses",
      channels: "a running channel and the latest release is unknown",
      channel: { id: "discord" },
      latest: undefined,
      writes: 0,
      outcome: {
        ok: false,
        failure: { kind: "release-integration", release: "latest", field: "source.messaging" },
      },
    },
    {
      result: "still writes",
      channels: "only a stopped channel",
      channel: { id: "telegram", stopped: true },
      latest: V1_RELEASE_PINS.release,
      writes: 1,
      outcome: { ok: true },
    },
  ] as const)(
    "$result the export with a release lookup when the sandbox has $channels",
    async ({ channel, latest, writes, outcome }) => {
      const exported = await exportSnapshots(
        [messagingSnapshot("hermes", [channel])],
        undefined,
        undefined,
        {
          lookupV1ImagePin: async () => ({
            kind: "pinned",
            reference: V1_RELEASE_PINS.agentImages[0]!.reference,
          }),
          latestV1Release: async () => latest,
        },
      );

      expect(exported.outcome).toMatchObject(outcome);
      expect(exported.writeStdout).toHaveBeenCalledTimes(writes);
    },
  );

  it("leaves OpenClaw Slack out when the source policy has no entry for its body-rewrite endpoint", () => {
    const { registry } = messagingSnapshot("openclaw", [{ id: "slack" }]);
    const channels = verifiedMessagingChannels(readMessagingPlan(registry)!);
    const exported = exportChannels({
      agent: "openclaw",
      messaging: { channels },
      policy: { network_policies: {} },
    });

    expect(exported.integrations).toEqual({});
    expect(exported.notes).toEqual([
      expect.objectContaining({
        field: "messaging.channels.slack",
        kind: "omitted",
        message: expect.stringContaining("has no entry for it"),
      }),
    ]);
  });
});
