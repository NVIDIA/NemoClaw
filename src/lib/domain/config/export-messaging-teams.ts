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
  type PolicyEndpoint,
  rendersOnly,
  secretRef,
  UNKNOWN_SETTING,
} from "./export-messaging-mapping";

/** The host variable that holds the client secret. The source registers it under this name. */
const MSTEAMS_APP_PASSWORD = "MSTEAMS_APP_PASSWORD";
/** The variable Hermes reads the secret from. The source gives it the same placeholder. */
const TEAMS_CLIENT_SECRET = "TEAMS_CLIENT_SECRET";

/**
 * The sign-in host that takes the client secret, with the source's GET and POST limit. v1 takes
 * request rules only for an integration with one endpoint, so the export writes
 * login.botframework.com, the source's other host that binds the secret, as a policy endpoint.
 * The harness reads the secret's placeholder from `sandboxEnv`.
 */
function teamsApi(sandboxEnv: string): ChannelExport["integration"] {
  return {
    kind: "api",
    endpoints: ["https://login.microsoftonline.com"],
    sandboxEnv,
    rules: GET_AND_POST,
  };
}

/**
 * The source preset's login.botframework.com endpoint, without its provider binding or its body
 * rewriting. Both harnesses read only the OpenID metadata and the signing keys there, to check
 * the token of an incoming message. They send the client secret to login.microsoftonline.com.
 */
const OPENID_METADATA_ENDPOINT: PolicyEndpoint = {
  host: "login.botframework.com",
  port: 443,
  protocol: "rest",
  enforcement: "enforce",
  rules: GET_AND_POST,
};

/**
 * The source preset's login.microsoftonline.com endpoint, without its provider binding and with
 * the tenant's path. Teams sends the client secret in the body of a token request, where an
 * integration does not replace it. This endpoint keeps the source's body rewriting for the
 * tenant's requests. OpenShell applies the most specific path, so the path sits below the
 * integration's host-wide grant.
 */
function tokenEndpoint(tenantId: string): PolicyEndpoint {
  return {
    host: "login.microsoftonline.com",
    port: 443,
    // Microsoft writes the ID in lower case.
    path: `/${tenantId.toLowerCase()}/**`,
    protocol: "rest",
    enforcement: "enforce",
    request_body_credential_rewrite: true,
    rules: GET_AND_POST,
  };
}

const TEAMS_POLICY_NOTE =
  "the teams integration grants login.microsoftonline.com instead, with the source's GET and " +
  "POST limit. The export adds two endpoints to the entry, each with that limit. One is for the " +
  "tenant's paths of login.microsoftonline.com and keeps the source's replacement of the client " +
  "secret in request bodies. The other is for login.botframework.com and has no client secret, " +
  "because the bot reads only OpenID metadata and signing keys there. The source also replaced " +
  "the secret in bodies sent to the other paths of login.microsoftonline.com, which the export " +
  "does not carry over.";

const TENANT_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

const TENANT_NOT_AN_ID =
  "its tenant is not given as a tenant ID. Microsoft's token endpoint names the tenant by ID, " +
  "and the export writes that ID into the path of the endpoint that replaces the client " +
  "secret. Configure the channel with the tenant ID in the source sandbox and export again.";

/**
 * The source also takes the tenant's domain. The client then posts to the token endpoint that
 * Microsoft's metadata names, which holds the ID, so a path with the domain would not match.
 */
function isTenantId(value: unknown): value is string {
  return typeof value === "string" && TENANT_ID_PATTERN.test(value);
}

function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * What both harnesses need beside their settings. Teams calls the bot at a webhook, which the
 * source forwards from a host port; v1 exposes the same sandbox port as a gateway service.
 */
function teamsWebhook(tenantId: string, port: number) {
  return {
    policyEndpoints: [tokenEndpoint(tenantId), OPENID_METADATA_ENDPOINT],
    serviceExposure: { name: "teams", targetPort: port },
    policyNote: TEAMS_POLICY_NOTE,
    operatorNote: `Teams delivers messages to the bot's messaging endpoint, a public HTTPS URL that you route to port ${port} of the source host. After apply, route it to the URL that apply reports for the sandbox's teams service instead, and keep the path /api/messages.`,
  } satisfies Partial<ChannelExport>;
}

/** The fragments the source writes for Teams on OpenClaw. */
const OPENCLAW_TEAMS_PATHS = ["channels.msteams", "plugins.entries.msteams"];

/** The settings of `channels.msteams` that the export carries. The source has no account level. */
const OPENCLAW_TEAMS_CARRIED = [
  "appId",
  "tenantId",
  "webhook",
  "legacyWebhook",
  "streaming",
  "dmPolicy",
  "allowFrom",
  "groupPolicy",
  "requireMention",
];

/**
 * The largest value of the OpenClaw adapter's `startup_timeout_seconds`. In live runs OpenClaw
 * took 46 to 54 seconds to start with the Teams plugin, and the default of 60 seconds ran out
 * during the adapter's own steps.
 */
const OPENCLAW_TEAMS_STARTUP_SECONDS = 75;

const MSTEAMS_PLUGIN_PREPARATION =
  "The package does not hold its dependencies: install the packages that its package.json " +
  "lists under dependencies into the plugin folder's node_modules. Then delete the source " +
  "maps, TypeScript files, and Markdown files in the folder, which OpenClaw does not load. " +
  "OpenClaw takes longer to start the larger the folder is, and with those files it can take " +
  "longer than NeMo Fabric allows. The export sets harness.settings.startup_timeout_seconds " +
  `to ${OPENCLAW_TEAMS_STARTUP_SECONDS}, the setting's maximum, because OpenClaw with this ` +
  "plugin can take longer than the default 60 seconds.";

/** The source's `msteams-message-hints` preload, which v1's image does not have. */
const MSTEAMS_IMAGE_PATCH =
  "With the patch, the hints of the agent's message tool give the syntax of a native mention, " +
  "@[Display Name](user ID). v1 runs the plugin as published. Unless its own hints give that " +
  "syntax, the agent can write a plain @name, which Teams shows as text and which notifies " +
  "no one.";

/** The port OpenClaw's Teams listener binds, which the source writes as `legacyWebhook.port`. */
function listenerPort(root: Record<string, unknown>): number | undefined {
  const port = isRecord(root.legacyWebhook) ? root.legacyWebhook.port : undefined;
  return isPort(port) ? port : undefined;
}

/**
 * What the source wrote for Teams on OpenClaw: the settings the export carries and the listener
 * port. Returns undefined when it wrote something the export cannot read.
 */
function openClawTeamsSource(channel: Channel) {
  const root = fragment(channel, "channels.msteams") ?? {};
  const settings = carried(root, OPENCLAW_TEAMS_CARRIED, ["enabled", "healthMonitor"]);
  const port = listenerPort(root);
  const known = rendersOnly(channel, OPENCLAW_TEAMS_PATHS) && channel.envLines.length === 0;
  // The export enables the plugin it loads from the volume, as the source enables its own.
  const enabled = root.enabled === true && enablesAt(channel, "plugins.entries.msteams");
  if (!settings?.appId || !known || !enabled || port === undefined) return undefined;
  return { root, settings, port };
}

/**
 * OpenClaw's Teams settings. v1's OpenClaw image has no Teams plugin, so the export loads it
 * from a volume that the operator prepares.
 */
function openClawTeams(channel: Channel): ChannelExport | string {
  const source = openClawTeamsSource(channel);
  if (!source) return UNKNOWN_SETTING;
  const { root, settings, port } = source;
  if (!isTenantId(settings.tenantId)) return TENANT_NOT_AN_ID;
  return {
    settings: {
      startup_timeout_seconds: OPENCLAW_TEAMS_STARTUP_SECONDS,
      channel_config: {
        channels: {
          msteams: { enabled: true, appPassword: secretRef(MSTEAMS_APP_PASSWORD), ...settings },
        },
        bindings: [{ agentId: OPENCLAW_AGENT_ID, match: { channel: "msteams" } }],
      },
    },
    integration: teamsApi(MSTEAMS_APP_PASSWORD),
    ...teamsWebhook(settings.tenantId, port),
    ...("healthMonitor" in root
      ? { sourceOnly: { "channels.msteams.healthMonitor": root.healthMonitor } }
      : {}),
    plugin: {
      id: "msteams",
      package: "@openclaw/msteams",
      preparation: MSTEAMS_PLUGIN_PREPARATION,
    },
    imagePatch: MSTEAMS_IMAGE_PATCH,
  };
}

/** The variables the source writes for Teams on Hermes. */
const HERMES_TEAMS_ENV = [
  "TEAMS_CLIENT_ID",
  "TEAMS_TENANT_ID",
  "TEAMS_ALLOWED_USERS",
  "TEAMS_PORT",
];

/**
 * The sender allowlist. The source's `TEAMS_ALLOWED_USERS` admits a sender in direct messages
 * and in channels. Hermes applies `allow_from` under `extra` to direct messages only, so the
 * export writes the list as `group_allow_from` too, as it does for Slack.
 */
function hermesTeamsSenders(csv: string | undefined): Record<string, unknown> {
  const users = listedIds(csv);
  return users.length > 0 ? { allow_from: users, group_allow_from: users } : {};
}

/**
 * Hermes's Teams settings, which v1's adapter takes under `platforms.teams.extra`. The source
 * sets them as variables, and Hermes reads the secret from another variable than the host's.
 */
function hermesTeams(channel: Channel): ChannelExport | string {
  const env = envSettings(channel, HERMES_TEAMS_ENV);
  const known = rendersOnly(channel, ["platforms.teams"]) && enablesAt(channel, "platforms.teams");
  const port = Number(env?.TEAMS_PORT);
  const tenantId = env?.TEAMS_TENANT_ID;
  if (!env?.TEAMS_CLIENT_ID || !known || !isPort(port)) return UNKNOWN_SETTING;
  if (!isTenantId(tenantId)) return TENANT_NOT_AN_ID;
  return {
    settings: {
      platforms: {
        teams: {
          enabled: true,
          extra: {
            client_id: env.TEAMS_CLIENT_ID,
            tenant_id: tenantId,
            port,
            ...hermesTeamsSenders(env.TEAMS_ALLOWED_USERS),
          },
        },
      },
    },
    integration: teamsApi(TEAMS_CLIENT_SECRET),
    credentialEnv: MSTEAMS_APP_PASSWORD,
    ...teamsWebhook(tenantId, port),
  };
}

/** Teams has one secret, which both harnesses send in the body of a token request. */
export const mapTeams: ChannelMapper = (channel, agent) => {
  if (channel.credentialEnvs.join() !== MSTEAMS_APP_PASSWORD) return MISSING_CREDENTIAL;
  return agent === "openclaw" ? openClawTeams(channel) : hermesTeams(channel);
};
