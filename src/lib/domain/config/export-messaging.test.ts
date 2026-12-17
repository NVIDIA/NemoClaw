// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import type { VerifiedExportMessagingChannel } from "./export-evidence";
import { exportMessaging as mapChannels } from "./export-messaging-document";
import type { ExportOmission } from "./export-omissions";
import {
  CREDENTIAL_HASH,
  type MessagingAgent,
  type MessagingChannelFixture,
  type MessagingSnapshotOptions,
  messagingSnapshot,
} from "./export-messaging-test-fixture";

interface ExportedSandbox {
  harness: { kind: string; settings?: Record<string, unknown> };
  agent: { integrationRefs?: string[] };
  driverConfig?: { docker: { mounts: { source: string; target: string }[] } };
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

const TELEGRAM_INTEGRATION = {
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

describe("Telegram export (#15389)", () => {
  it("writes Hermes platform settings and the bot token as a path-template API integration", async () => {
    const { document, sandbox } = await exportMessaging("hermes", [{ id: "telegram" }]);

    expect(sandbox.harness.kind).toBe("nvidia.fabric.hermes");
    expect(sandbox.harness.settings).toEqual({
      platforms: { telegram: { enabled: true } },
      telegram: { require_mention: true, allow_from: ["123456789", "987654321"] },
    });
    expect(document.spec.integrations).toEqual({ telegram: TELEGRAM_INTEGRATION });
    expect(sandbox.agent.integrationRefs).toEqual(["telegram"]);
  });

  it("writes OpenClaw channel settings with a binding to the default agent", async () => {
    const { document, sandbox } = await exportMessaging("openclaw", [{ id: "telegram" }]);

    expect(sandbox.harness.kind).toBe("nvidia.fabric.openclaw");
    expect(sandbox.harness.settings).toEqual({
      channel_config: {
        channels: {
          telegram: {
            enabled: true,
            botToken: { source: "env", provider: "default", id: "TELEGRAM_BOT_TOKEN" },
            dmPolicy: "allowlist",
            allowFrom: ["123456789", "987654321"],
            groupPolicy: "open",
            groups: { "*": { requireMention: true } },
          },
        },
        bindings: [{ agentId: "default", match: { channel: "telegram" } }],
      },
    });
    expect(document.spec.integrations).toEqual({ telegram: TELEGRAM_INTEGRATION });
    expect(sandbox.agent.integrationRefs).toEqual(["telegram"]);
  });

  it.each([
    [
      "openclaw",
      { botToken: true, groupPolicy: "disabled", requireMention: "0" },
      {
        channel_config: {
          channels: {
            telegram: {
              enabled: true,
              botToken: { source: "env", provider: "default", id: "TELEGRAM_BOT_TOKEN" },
              groupPolicy: "disabled",
            },
          },
          bindings: [{ agentId: "default", match: { channel: "telegram" } }],
        },
      },
    ],
    [
      "hermes",
      { botToken: true, requireMention: "0" },
      { platforms: { telegram: { enabled: true } }, telegram: { require_mention: false } },
    ],
  ] as const)(
    "keeps %s pairing when the source has no sender allowlist",
    async (agent, inputs, settings) => {
      const { sandbox } = await exportMessaging(agent, [{ id: "telegram", inputs }]);

      expect(sandbox.harness.settings).toEqual(settings);
    },
  );

  it.each([
    ["openclaw", "telegram_bot"],
    ["hermes", "telegram"],
  ] as const)(
    "replaces the %s channel preset with the integration and reports it",
    async (agent, policyKey) => {
      const { sandbox, omissions } = await exportMessaging(agent, [{ id: "telegram" }]);

      expect(Object.keys(sandbox.network.policy.explicit.network_policies)).toEqual(["api"]);
      expect(omissions).toContainEqual(
        expect.objectContaining({
          field: `network_policies.${policyKey}`,
          kind: "omitted",
          message: expect.stringContaining("/file/bot"),
        }),
      );
      expect(omissions).toContainEqual(
        expect.objectContaining({
          field: "messaging.channels.telegram",
          kind: "review",
          message: expect.stringMatching(
            /TELEGRAM_BOT_TOKEN.*Stop the channel in the source.*pairs again/,
          ),
        }),
      );
    },
  );

  it("reports the OpenClaw settings that serve the source sandbox instead of carrying them", async () => {
    const { text, omissions } = await exportMessaging("openclaw", [{ id: "telegram" }]);

    expect(omissions).toContainEqual({
      field: "messaging.channels.telegram.sourceSettings",
      kind: "omitted",
      message: expect.stringContaining("no v1 equivalent is confirmed"),
      value: {
        "channels.telegram.accounts.default.healthMonitor": { enabled: false },
        "channels.telegram.accounts.default.proxy": expect.stringMatching(/^http:\/\//),
        "plugins.entries.telegram": { enabled: true },
      },
    });
    expect(YAML.parse(text).spec.sandboxes.alpha.harness.settings).not.toHaveProperty("plugins");
  });

  it("carries every Hermes setting, so it reports no source-only setting", async () => {
    const { omissions } = await exportMessaging("hermes", [{ id: "telegram" }]);

    expect(omissions.map(({ field }) => field)).not.toContain(
      "messaging.channels.telegram.sourceSettings",
    );
  });
});

describe("Telegram export beside web search (#15389)", () => {
  it("keeps OpenClaw's search plugin and both integrations", async () => {
    const { document, sandbox } = await exportMessaging("openclaw", [{ id: "telegram" }], {
      tavily: true,
    });

    expect(Object.keys(sandbox.harness.settings ?? {}).sort()).toEqual([
      "channel_config",
      "plugins",
    ]);
    expect(Object.keys(document.spec.integrations ?? {})).toEqual(["tavily-search", "telegram"]);
    expect(sandbox.agent.integrationRefs).toEqual(["tavily-search", "telegram"]);
  });

  it("grants Hermes both integrations", async () => {
    const { document, sandbox } = await exportMessaging("hermes", [{ id: "telegram" }], {
      tavily: true,
    });

    expect(Object.keys(sandbox.harness.settings ?? {}).sort()).toEqual(["platforms", "telegram"]);
    expect(Object.keys(document.spec.integrations ?? {})).toEqual(["tavily-search", "telegram"]);
    expect(sandbox.agent.integrationRefs).toEqual(["tavily-search", "telegram"]);
  });
});

const DISCORD_INTEGRATION = {
  kind: "api",
  endpoints: ["https://discord.com/api", "wss://gateway.discord.gg"],
  credential: { env: "DISCORD_BOT_TOKEN" },
  sandboxEnv: "DISCORD_BOT_TOKEN",
  authStyle: "header",
  headerName: "Authorization",
};

/** A Discord channel that answers direct messages only: no server ID and no user ID. */
const DISCORD_DIRECT_ONLY = { id: "discord", inputs: { botToken: true } } as const;

describe("Discord export (#15389)", () => {
  it("writes Hermes platform settings, the sender allowlist, and one key for the API and gateway", async () => {
    const { document, sandbox } = await exportMessaging("hermes", [{ id: "discord" }]);

    expect(sandbox.harness.settings).toEqual({
      platforms: { discord: { enabled: true } },
      discord: { require_mention: true, auto_thread: true, allow_from: ["1005536447329222676"] },
    });
    expect(document.spec.integrations).toEqual({ discord: DISCORD_INTEGRATION });
    expect(sandbox.agent.integrationRefs).toEqual(["discord"]);
    expect(sandbox.driverConfig).toBeUndefined();
  });

  it("writes OpenClaw channel settings with the server allowlist and loads the plugin from a volume", async () => {
    const { document, sandbox } = await exportMessaging("openclaw", [{ id: "discord" }]);

    expect(sandbox.harness.settings).toEqual({
      plugins: {
        external: {
          paths: ["/sandbox/channel-plugins/discord"],
          entries: { discord: { enabled: true } },
        },
      },
      channel_config: {
        channels: {
          discord: {
            enabled: true,
            token: { source: "env", provider: "default", id: "DISCORD_BOT_TOKEN" },
            dmPolicy: "allowlist",
            allowFrom: ["1005536447329222676"],
            groupPolicy: "allowlist",
            guilds: {
              "1491590992753590594": { requireMention: true, users: ["1005536447329222676"] },
            },
          },
        },
        bindings: [{ agentId: "default", match: { channel: "discord" } }],
      },
    });
    expect(sandbox.driverConfig?.docker.mounts).toEqual([
      {
        type: "volume",
        source: "openclaw-channel-plugins",
        target: "/sandbox/channel-plugins",
        read_only: true,
      },
    ]);
    expect(document.spec.gateway.config).toEqual({
      "openshell.drivers.docker": { allow_driver_config: true },
    });
    expect(document.spec.integrations).toEqual({ discord: DISCORD_INTEGRATION });
  });

  it.each([
    [
      "openclaw",
      {
        enabled: true,
        token: { source: "env", provider: "default", id: "DISCORD_BOT_TOKEN" },
      },
    ],
    ["hermes", { require_mention: true, auto_thread: true }],
  ] as const)("keeps %s pairing for a channel with no server or user ID", async (agent, rules) => {
    const { sandbox } = await exportMessaging(agent, [DISCORD_DIRECT_ONLY]);
    const settings = sandbox.harness.settings as {
      channel_config?: { channels: { discord: unknown } };
      discord?: unknown;
    };

    expect(settings.channel_config?.channels.discord ?? settings.discord).toEqual(rules);
  });

  it.each([
    ["openclaw", ["cdn.discordapp.com", "media.discordapp.net"]],
    ["hermes", ["cdn.discordapp.com"]],
  ] as const)(
    "keeps only the %s preset endpoints that bind no provider and reports the change",
    async (agent, hosts) => {
      const { sandbox, omissions } = await exportMessaging(agent, [{ id: "discord" }]);
      const kept = sandbox.network.policy.explicit.network_policies.discord!.endpoints;

      expect(kept.map(({ host }) => host)).toEqual(hosts);
      expect(JSON.stringify(kept)).not.toContain("credential_binding");
      expect(omissions).toContainEqual({
        field: "network_policies.discord",
        kind: "review",
        message: expect.stringMatching(/keeps only its endpoints.*no other path.*\*\.discord\.gg/),
      });
    },
  );

  it("tells the operator to prepare the OpenClaw plugin and to stop the source channel", async () => {
    const { omissions } = await exportMessaging("openclaw", [{ id: "discord" }]);

    expect(omissions).toContainEqual({
      field: "messaging.channels.discord.plugin",
      kind: "review",
      message: expect.stringMatching(/openclaw-channel-plugins.*@openclaw\/discord/),
    });
    expect(omissions).toContainEqual({
      field: "messaging.channels.discord",
      kind: "review",
      message: expect.stringMatching(/DISCORD_BOT_TOKEN.*Stop the channel in the source/),
    });
  });

  it("reports the Hermes settings v1 does not accept instead of carrying them", async () => {
    const { omissions } = await exportMessaging("hermes", [{ id: "discord" }]);

    expect(omissions).toContainEqual({
      field: "messaging.channels.discord.sourceSettings",
      kind: "omitted",
      message: expect.stringContaining("no v1 equivalent is confirmed"),
      value: { "discord.reactions": true, serverId: "1491590992753590594" },
    });
  });

  it("leaves out Hermes Discord when the source lets every user message the bot", async () => {
    const inputs = {
      botToken: true,
      requireMention: "0",
      serverId: "1491590992753590594",
    } as const;
    const { document, sandbox, omissions } = await exportMessaging("hermes", [
      { id: "discord", inputs },
    ]);

    expect(sandbox.harness.settings).toBeUndefined();
    expect(document.spec.integrations).toBeUndefined();
    expect(Object.keys(sandbox.network.policy.explicit.network_policies)).toEqual(["api"]);
    expect(omissions).toContainEqual(
      expect.objectContaining({
        field: "messaging.channels.discord",
        kind: "omitted",
        message: expect.stringContaining("every Discord user"),
      }),
    );
  });
});

describe("Telegram and Discord in one sandbox (#15389)", () => {
  it("joins both OpenClaw channels, their bindings, and their integrations", async () => {
    const { document, sandbox } = await exportMessaging("openclaw", [
      { id: "telegram" },
      { id: "discord" },
    ]);
    const config = (
      sandbox.harness.settings as {
        channel_config: { channels: Record<string, unknown>; bindings: unknown[] };
      }
    ).channel_config;

    // The YAML writer sorts map keys; lists keep the order of the source channels.
    expect(Object.keys(config.channels)).toEqual(["discord", "telegram"]);
    expect(config.bindings).toEqual([
      { agentId: "default", match: { channel: "telegram" } },
      { agentId: "default", match: { channel: "discord" } },
    ]);
    expect(Object.keys(document.spec.integrations ?? {})).toEqual(["discord", "telegram"]);
    expect(sandbox.agent.integrationRefs).toEqual(["telegram", "discord"]);
  });

  it("joins both Hermes platforms and keeps each platform's rules", async () => {
    const { sandbox } = await exportMessaging("hermes", [{ id: "telegram" }, { id: "discord" }]);

    expect(sandbox.harness.settings).toEqual({
      platforms: { telegram: { enabled: true }, discord: { enabled: true } },
      telegram: { require_mention: true, allow_from: ["123456789", "987654321"] },
      discord: { require_mention: true, auto_thread: true, allow_from: ["1005536447329222676"] },
    });
  });

  it("loads the OpenClaw search and channel plugins from their own volumes", async () => {
    const { sandbox } = await exportMessaging("openclaw", [{ id: "discord" }], { tavily: true });
    const plugins = (
      sandbox.harness.settings as { plugins: { external: { paths: string[]; entries: unknown } } }
    ).plugins.external;

    expect(plugins.paths).toEqual(["/sandbox/plugins/tavily", "/sandbox/channel-plugins/discord"]);
    expect(plugins.entries).toEqual({ tavily: { enabled: true }, discord: { enabled: true } });
    expect(sandbox.driverConfig?.docker.mounts.map(({ source }) => source)).toEqual([
      "openclaw-search-plugins",
      "openclaw-channel-plugins",
    ]);
  });
});

describe("omitted messaging channels (#15389)", () => {
  it.each([
    ["openclaw", "slack", "request bodies"],
    ["hermes", "slack", "request bodies"],
    ["openclaw", "teams", "request bodies"],
    ["hermes", "teams", "request bodies"],
    ["openclaw", "whatsapp", "v1 does not support"],
    ["hermes", "whatsapp", "v1 does not support"],
  ] as const)("exports the %s sandbox without %s and reports why", async (agent, id, reason) => {
    const { document, sandbox, omissions } = await exportMessaging(agent, [{ id }]);

    expect(sandbox.harness.kind).toBe(`nvidia.fabric.${agent}`);
    expect(sandbox.harness.settings).toBeUndefined();
    expect(document.spec.integrations).toBeUndefined();
    expect(sandbox.agent.integrationRefs).toBeUndefined();
    expect(Object.keys(sandbox.network.policy.explicit.network_policies)).toEqual(["api"]);
    expect(omissions).toContainEqual(
      expect.objectContaining({
        field: `messaging.channels.${id}`,
        kind: "omitted",
        message: expect.stringContaining(reason),
      }),
    );
  });

  it("exports Telegram and reports the channels it leaves out of the same sandbox", async () => {
    const { document, sandbox, omissions } = await exportMessaging("openclaw", [
      { id: "telegram" },
      { id: "teams" },
      { id: "whatsapp" },
    ]);
    const settings = sandbox.harness.settings as {
      channel_config: { channels: Record<string, unknown>; bindings: unknown[] };
    };

    expect(Object.keys(settings.channel_config.channels)).toEqual(["telegram"]);
    expect(settings.channel_config.bindings).toHaveLength(1);
    expect(Object.keys(document.spec.integrations ?? {})).toEqual(["telegram"]);
    expect(Object.keys(sandbox.network.policy.explicit.network_policies)).toEqual(["api"]);
    expect(omissions.filter(({ kind }) => kind === "omitted").map(({ field }) => field)).toEqual(
      expect.arrayContaining([
        "messaging.channels.teams",
        "messaging.channels.whatsapp",
        "network_policies.teams",
        "network_policies.whatsapp",
      ]),
    );
  });

  it("reports a stopped channel with its settings instead of exporting it", async () => {
    const { sandbox, omissions } = await exportMessaging("hermes", [
      { id: "telegram", stopped: true },
    ]);

    expect(sandbox.harness.settings).toBeUndefined();
    // The source applies no policy preset for a stopped channel, so the report names none.
    expect(omissions.map(({ field }) => field)).not.toContain("network_policies.telegram");
    expect(omissions).toContainEqual({
      field: "messaging.channels.telegram",
      kind: "omitted",
      message: expect.stringContaining("not running in the source sandbox"),
      value: {
        allowedIds: "123456789,987654321",
        groupPolicy: "open",
        requireMention: "1",
        credentials: ["TELEGRAM_BOT_TOKEN"],
      },
    });
  });

  it("repeats non-secret settings and credential variable names, never credential material", async () => {
    const { text, omissions } = await exportMessaging("openclaw", [
      { id: "telegram" },
      { id: "slack" },
    ]);

    expect(omissions).toContainEqual(
      expect.objectContaining({
        field: "messaging.channels.slack",
        value: {
          allowedChannels: "C0123456789",
          allowedUsers: "U0123456789",
          credentials: ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"],
        },
      }),
    );
    expect(text).not.toContain(CREDENTIAL_HASH);
    expect(JSON.stringify(omissions)).not.toContain(CREDENTIAL_HASH);
  });
});

/** Evidence as the source renders it today for each mapped channel, without an allowlist. */
const EVIDENCE = {
  telegram: {
    openclaw: {
      id: "telegram",
      active: true,
      inputs: {},
      credentialEnvs: ["TELEGRAM_BOT_TOKEN"],
      policyKeys: ["telegram_bot"],
      render: [
        {
          path: "channels.telegram",
          value: { enabled: true, accounts: { default: { enabled: true, groupPolicy: "open" } } },
        },
        { path: "plugins.entries.telegram", value: { enabled: true } },
      ],
      envLines: [],
    },
    hermes: {
      id: "telegram",
      active: true,
      inputs: {},
      credentialEnvs: ["TELEGRAM_BOT_TOKEN"],
      policyKeys: ["telegram"],
      render: [
        { path: "telegram", value: { require_mention: true } },
        { path: "platforms.telegram", value: { enabled: true } },
      ],
      envLines: ["TELEGRAM_ALLOWED_USERS="],
    },
  },
  discord: {
    openclaw: {
      id: "discord",
      active: true,
      inputs: {},
      credentialEnvs: ["DISCORD_BOT_TOKEN"],
      policyKeys: ["discord"],
      render: [
        { path: "channels.discord", value: { enabled: true, accounts: { default: {} } } },
        { path: "channels.discord", value: { groupPolicy: "allowlist", guilds: { "1": {} } } },
        { path: "plugins.entries.discord", value: { enabled: true } },
      ],
      envLines: [],
    },
    hermes: {
      id: "discord",
      active: true,
      inputs: {},
      credentialEnvs: ["DISCORD_BOT_TOKEN"],
      policyKeys: ["discord"],
      render: [
        { path: "discord", value: { require_mention: true, channel_prompts: {} } },
        { path: "platforms.discord", value: { enabled: true } },
      ],
      envLines: ["NEMOCLAW_DISCORD_GUILD_IDS=1", "DISCORD_ALLOWED_USERS=2"],
    },
  },
} satisfies Record<string, Record<MessagingAgent, VerifiedExportMessagingChannel>>;

type MappedChannel = keyof typeof EVIDENCE;
type Evidence = Partial<VerifiedExportMessagingChannel>;

/** Map one channel whose evidence differs from what the source renders today. */
function mapChanged(id: MappedChannel | string, agent: MessagingAgent, changed: Evidence) {
  const base = EVIDENCE[id as MappedChannel]?.[agent] ?? EVIDENCE.telegram[agent];
  const source = {
    agent,
    messaging: { channels: [{ ...base, ...changed }] },
    policy: { network_policies: {} },
  };
  return mapChannels(source);
}

/** The channel's fragments with those at `path` replaced, so one test row changes one thing. */
function fragmentsAt(id: MappedChannel, agent: MessagingAgent, path: string, ...values: object[]) {
  const kept = EVIDENCE[id][agent].render.filter((entry) => entry.path !== path);
  return { render: [...kept, ...values.map((value) => ({ path, value }))] };
}

describe("channels without a fixture sandbox (#15389)", () => {
  it.each([
    ["wechat", "does not map WeChat yet"],
    ["googlechat", "v1 does not support"],
  ] as const)("leaves out %s and reports why", (id, reason) => {
    const mapped = mapChanged(id, "hermes", { id, credentialEnvs: [], policyKeys: [], render: [] });

    expect(mapped.integrations).toEqual({});
    expect(mapped.notes).toEqual([
      expect.objectContaining({
        field: `messaging.channels.${id}`,
        kind: "omitted",
        message: expect.stringContaining(reason),
      }),
    ]);
  });
});

const UNKNOWN = "no confirmed v1 equivalent";
const NO_CREDENTIAL = "credential is not available";

describe("evidence the export has no mapping for (#15389)", () => {
  it.each([
    ["telegram", "openclaw"],
    ["telegram", "hermes"],
    ["discord", "openclaw"],
    ["discord", "hermes"],
  ] as const)("maps what the source renders today for %s on %s", (id, agent) => {
    const mapped = mapChanged(id, agent, {});

    expect(Object.keys(mapped.integrations)).toEqual([id]);
    expect(mapped.settings).toBeDefined();
  });

  it.each([
    [
      "telegram",
      "openclaw",
      "an account setting",
      fragmentsAt("telegram", "openclaw", "channels.telegram", {
        accounts: { default: { streaming: "partial" } },
      }),
      UNKNOWN,
    ],
    [
      "telegram",
      "openclaw",
      "a second account",
      fragmentsAt("telegram", "openclaw", "channels.telegram", {
        accounts: { default: {}, work: {} },
      }),
      UNKNOWN,
    ],
    [
      "telegram",
      "openclaw",
      "a channel-level setting",
      fragmentsAt("telegram", "openclaw", "channels.telegram", {
        accounts: { default: {} },
        webhookPath: "/hook",
      }),
      UNKNOWN,
    ],
    [
      "telegram",
      "openclaw",
      "an account that is switched off",
      fragmentsAt("telegram", "openclaw", "channels.telegram", {
        accounts: { default: { enabled: false } },
      }),
      UNKNOWN,
    ],
    [
      "telegram",
      "openclaw",
      "another fragment",
      fragmentsAt("telegram", "openclaw", "channels.telegram.customCommands", {}),
      UNKNOWN,
    ],
    [
      "telegram",
      "openclaw",
      "a fragment that is not an object",
      fragmentsAt("telegram", "openclaw", "channels.telegram.groups", ["*"]),
      UNKNOWN,
    ],
    ["telegram", "openclaw", "an environment line", { envLines: ["TELEGRAM_HOME=1"] }, UNKNOWN],
    [
      "telegram",
      "hermes",
      "a platform setting",
      fragmentsAt("telegram", "hermes", "telegram", { require_mention: true, reactions: true }),
      UNKNOWN,
    ],
    [
      "telegram",
      "hermes",
      "a platform entry with more than enabled",
      fragmentsAt("telegram", "hermes", "platforms.telegram", { enabled: true, extra: {} }),
      UNKNOWN,
    ],
    [
      "telegram",
      "hermes",
      "another fragment",
      fragmentsAt("telegram", "hermes", "telegram.extra", {}),
      UNKNOWN,
    ],
    [
      "telegram",
      "hermes",
      "another environment line",
      { envLines: ["TELEGRAM_ALLOWED_USERS=", "TELEGRAM_HOME_CHANNEL=1"] },
      UNKNOWN,
    ],
    ["telegram", "openclaw", "no available credential", { credentialEnvs: [] }, NO_CREDENTIAL],
    ["telegram", "hermes", "no available credential", { credentialEnvs: [] }, NO_CREDENTIAL],
    [
      "discord",
      "openclaw",
      "a key that two fragments at one path both set",
      fragmentsAt(
        "discord",
        "openclaw",
        "channels.discord",
        { accounts: { default: {} }, groupPolicy: "open" },
        { groupPolicy: "allowlist" },
      ),
      UNKNOWN,
    ],
    [
      "discord",
      "openclaw",
      "a channel-level setting",
      fragmentsAt("discord", "openclaw", "channels.discord", {
        accounts: { default: {} },
        intents: ["x"],
      }),
      UNKNOWN,
    ],
    [
      "discord",
      "openclaw",
      "a plugin entry that is switched off",
      fragmentsAt("discord", "openclaw", "plugins.entries.discord", { enabled: false }),
      UNKNOWN,
    ],
    [
      "discord",
      "hermes",
      "a prompt for one channel",
      fragmentsAt("discord", "hermes", "discord", { channel_prompts: { "9": "Be brief." } }),
      UNKNOWN,
    ],
    [
      "discord",
      "hermes",
      "a native setting v1 does not list",
      fragmentsAt("discord", "hermes", "discord", { require_mention: true, voice: true }),
      UNKNOWN,
    ],
    [
      "discord",
      "hermes",
      "a setting that two fragments at one path both set",
      fragmentsAt(
        "discord",
        "hermes",
        "discord",
        { require_mention: true },
        { require_mention: false },
      ),
      UNKNOWN,
    ],
    [
      "discord",
      "hermes",
      "a platform entry that is switched off",
      fragmentsAt("discord", "hermes", "platforms.discord", { enabled: false }),
      UNKNOWN,
    ],
    ["discord", "hermes", "another environment line", { envLines: ["DISCORD_HOME=9"] }, UNKNOWN],
    [
      "discord",
      "hermes",
      "every user allowed",
      { envLines: ["DISCORD_ALLOW_ALL_USERS=true"] },
      "every Discord user",
    ],
    ["discord", "openclaw", "no available credential", { credentialEnvs: [] }, NO_CREDENTIAL],
  ] as const)(
    "leaves out %s on %s with %s instead of dropping it",
    (id, agent, _label, changed, reason) => {
      const mapped = mapChanged(id, agent, changed);

      expect(mapped.settings).toBeUndefined();
      expect(mapped.integrations).toEqual({});
      expect(mapped.plugins).toEqual([]);
      expect(mapped.notes).toContainEqual(
        expect.objectContaining({
          field: `messaging.channels.${id}`,
          kind: "omitted",
          message: expect.stringContaining(reason),
        }),
      );
    },
  );

  it("exports Hermes Discord when the allow-all flag is off", () => {
    const mapped = mapChanged("discord", "hermes", {
      envLines: ["DISCORD_ALLOW_ALL_USERS=false"],
    });

    expect(mapped.settings).toEqual({
      platforms: { discord: { enabled: true } },
      discord: { require_mention: true },
    });
  });
});
