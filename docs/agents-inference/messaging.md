<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Connecting Messaging Channels

A managed Hermes or OpenClaw agent can receive messages in a chat service and reply there.
NVIDIA NeMo Fabric's adapter starts the channel in the sandbox, NVIDIA OpenShell holds the channel's token or client secret, and the sandbox's variable holds a placeholder for it.
This page covers Slack, Discord, Telegram, and Microsoft Teams with a managed Docker gateway.

Each channel has an example for each harness:

| Channel | Hermes | OpenClaw | IDs to replace |
|---|---|---|---|
| Slack | [slack-hermes.yaml](../../examples/features/slack-hermes.yaml) | [slack-openclaw.yaml](../../examples/features/slack-openclaw.yaml) | `U0123456789` and `C0123456789` |
| Discord | [discord-hermes.yaml](../../examples/features/discord-hermes.yaml) | [discord-openclaw.yaml](../../examples/features/discord-openclaw.yaml) | `111111111111111111` and `222222222222222222` |
| Telegram | [telegram-hermes.yaml](../../examples/features/telegram-hermes.yaml) | [telegram-openclaw.yaml](../../examples/features/telegram-openclaw.yaml) | `123456789`, and `-1001234567890` for OpenClaw |
| Microsoft Teams | [teams-hermes.yaml](../../examples/features/teams-hermes.yaml) | [teams-openclaw.yaml](../../examples/features/teams-openclaw.yaml) | The three IDs that start with `00000000-0000-0000-0000-` |

Run an example with the [shared run procedure](../../examples/README.md#prepare-and-run-a-yaml-example).
Replace the IDs in the example's row with your own.
Give each deployment its own bot: the examples assume that one agent receives the bot's messages.

A reply has been verified for the Slack, Discord, and Telegram examples and for the Hermes Teams example; [#14986](https://github.com/NVIDIA/NemoClaw/issues/14986) tracks the rest.
The Telegram and Teams sections say what is untested for each.

## Parts of a Channel Configuration

A channel needs three things, and some channels need more:

- **Harness settings** turn the channel on and name who can message the agent.
  NemoClaw passes `harness.settings` to Fabric unchanged, and the adapter validates them when the agent starts.
  Hermes takes `platforms.<channel>` and the channel's access rules; OpenClaw takes `channel_config`.
  The pinned [Hermes messaging guide](https://github.com/NVIDIA/NeMo-Fabric/blob/v0.8.0/docs/integrations/harness/hermes/hermes-messaging.mdx) and [OpenClaw messaging guide](https://github.com/NVIDIA/NeMo-Fabric/blob/v0.8.0/docs/integrations/harness/openclaw/openclaw-messaging.mdx) show how each adapter takes channel settings.
  The native guides define the access rules and list the steps for registering a bot: Hermes's [Slack](https://github.com/NousResearch/hermes-agent/blob/v0.22.7/website/docs/user-guide/messaging/slack.md), [Discord](https://github.com/NousResearch/hermes-agent/blob/v0.22.7/website/docs/user-guide/messaging/discord.md), [Telegram](https://github.com/NousResearch/hermes-agent/blob/v0.22.7/website/docs/user-guide/messaging/telegram.md), and [Teams](https://github.com/NousResearch/hermes-agent/blob/v0.22.7/website/docs/user-guide/messaging/teams.md) guides, and OpenClaw's [Slack](https://docs.openclaw.ai/channels/slack), [Discord](https://docs.openclaw.ai/channels/discord), [Telegram](https://docs.openclaw.ai/channels/telegram), and [Teams](https://docs.openclaw.ai/channels/msteams) guides.
- **An `api` integration for each token or client secret** registers it with OpenShell and grants the hosts that take it.
  [Key-Authenticated APIs](agents.md#key-authenticated-apis) describes the fields.
  Its `sandboxEnv` names the variable the harness reads the value from.
- **Each credential's variable on the applying host.**
- **For OpenClaw on Slack, Discord, or Teams, the channel's plugin on a mounted volume.**
  The OpenClaw image carries its Telegram channel and not the other three; [prepare the volume](#preparing-openclaw-channel-plugins) before you apply.
- **For Teams, and for OpenClaw on Slack, a network grant.**
  The grant lets OpenShell replace a placeholder in a request body, and for Teams it also admits the hosts that take no credential.
- **For Teams, a service exposure and a public route.**
  Teams sends messages to a webhook, so the sandbox exposes the harness's listener, and a [public HTTPS URL of your own](#routing-teams-messages-to-the-sandbox) forwards to it.

Apply waits for each enabled channel to connect, and fails when one can't, such as with a rejected token.
The failure reads `observation query failed` and doesn't name the channel.
A Teams channel counts as connected when its listener starts: neither harness asks Microsoft for a token when it starts, so apply succeeds with a wrong client secret.
Apply sends no message, so [verify a reply](#verifying-a-reply) afterward.

The sender allowlists limit who can message the agent, not what the agent's tools send.
As with a [search key](agents.md#web-search), the grant follows the harness's executables, so a process that runs one of them can call the granted API with the bot's token.

## Connecting Slack

Both harnesses connect over Socket Mode, which needs no inbound route to the sandbox.

1. Create a Slack app with Socket Mode enabled and install it in your workspace.
   The native guides list the bot scopes and event subscriptions.
   Copy the bot token, which starts with `xoxb-`.
   Create an app-level token with the `connections:write` scope; it starts with `xapp-`.
2. Note the member ID of each person who can message the agent and the ID of each channel where it answers.
   Invite the app to each of those channels with `/invite @APP_NAME`; Slack delivers a channel's messages only to an app that is a member.
3. Set `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN` on the applying host.
4. Declare one integration for each token on the agent:

   ```yaml
   agent:
     name: assistant
     integrations:
       slack:
         kind: api
         endpoints: [https://slack.com]
         credential:
           env: SLACK_BOT_TOKEN
         sandboxEnv: SLACK_BOT_TOKEN
         rules:
           - allow: {method: GET, path: /api/**}
           - allow: {method: POST, path: /api/**}
       slack-app:
         kind: api
         endpoints:
           - https://slack.com/api/apps.connections.open
           - wss://wss-primary.slack.com
           - wss://wss-backup.slack.com
         credential:
           env: SLACK_APP_TOKEN
         sandboxEnv: SLACK_APP_TOKEN
   ```

`slack` sends the bot token as a bearer token with `GET` and `POST` requests to Slack's Web API.
`slack-app` sends the app-level token with the request that opens a Socket Mode connection, and grants the WebSocket hosts that Slack returns for it.
It names a path and WebSocket hosts, so it takes no `rules`, and OpenShell admits every HTTP method on `apps.connections.open`.
The two definitions grant no other Slack host, so OpenShell denies downloads of the files that people share, which Slack serves from `files.slack.com`.

### Hermes Settings for Slack

```yaml
harness:
  kind: nvidia.fabric.hermes
  settings:
    platforms:
      slack: {enabled: true}
    slack:
      allow_from: [U0123456789]
      group_allow_from: [U0123456789]
      allowed_channels: [C0123456789]
      require_mention: true
      reply_in_thread: true
```

Hermes applies `allow_from` to direct messages and `group_allow_from` to channels, so list a sender in both to admit them in both.
With `allowed_channels`, the agent answers in those channels only; direct messages aren't affected.
`require_mention` makes the agent answer a top-level channel message only when the message mentions it; replies in a thread that the agent already answered need no mention.
`reply_in_thread` puts each answer in a thread under the message.
Both are Hermes's defaults, and the example states them so you can change them.

### OpenClaw Settings for Slack

Load the plugin from the [prepared volume](#preparing-openclaw-channel-plugins) and declare the channel:

```yaml
harness:
  kind: nvidia.fabric.openclaw
  settings:
    plugins:
      external:
        paths: [/sandbox/plugins/slack]
        entries:
          slack: {enabled: true}
    channel_config:
      bindings:
        - agentId: default
          match: {channel: slack}
      channels:
        slack:
          mode: socket
          botToken: {source: env, provider: default, id: SLACK_BOT_TOKEN}
          appToken: {source: env, provider: default, id: SLACK_APP_TOKEN}
          dmPolicy: allowlist
          allowFrom: [U0123456789]
          groupPolicy: allowlist
          channels:
            C0123456789:
              requireMention: true
              users: [U0123456789]
```

The binding's `agentId` must equal the adapter's `agent_id`, which is `default` unless the settings change it.
`dmPolicy` and `allowFrom` admit senders of direct messages.
With `groupPolicy: allowlist`, `channels` lists the channels where the agent answers, and `users` under a channel lists who can address it there.
OpenClaw puts every sender's direct messages in one conversation history unless a binding sets a session scope, as Fabric's guide describes under [accounts and conversation history](https://github.com/NVIDIA/NeMo-Fabric/blob/v0.8.0/docs/integrations/harness/openclaw/openclaw-messaging.mdx#configure-accounts-and-conversation-history).

OpenClaw's Slack plugin also sends the bot token in the body of `auth.test`, where an `api` integration doesn't replace the placeholder.
Add a grant for that request that turns on the replacement:

```yaml
network:
  tier: isolated
  grants:
    slack-auth-test:
      endpoints:
        - host: slack.com
          port: 443
          path: /api/auth.test
          protocol: rest
          enforcement: enforce
          request_body_credential_rewrite: true
          rules:
            - allow: {method: POST, path: /api/auth.test}
```

Without the grant, the placeholder reaches Slack in that request's body, and Slack answers `invalid_auth`.
The grant names one request, so OpenShell replaces the placeholder in no other request's body.

## Connecting Discord

1. Create a Discord application with a bot, enable Message Content Intent, and invite the bot to your server.
   The native guides list the permissions the bot needs.
2. Note the user ID of each person who can message the agent and, for OpenClaw, the server ID.
   With Developer Mode on, Discord shows them under **Copy User ID** and **Copy Server ID**.
   Quote each ID in the YAML, which reads a bare ID as a number.
3. Set `DISCORD_BOT_TOKEN` on the applying host.
4. Declare the integration on the agent:

   ```yaml
   agent:
     name: assistant
     integrations:
       discord:
         kind: api
         endpoints:
           - https://discord.com/api
           - wss://gateway.discord.gg
         credential:
           env: DISCORD_BOT_TOKEN
         sandboxEnv: DISCORD_BOT_TOKEN
         authStyle: header
         headerName: Authorization
   ```

Discord takes the token as `Authorization: Bot <token>`.
With `authStyle: header`, the client writes the `Bot` prefix and OpenShell replaces the placeholder after it; OpenShell also replaces the placeholder in the client's messages to the gateway.
The definition names two endpoints, so it takes no `rules`, and OpenShell admits every HTTP method beneath `/api`.
It grants no other Discord host.
OpenShell denies a connection to another `*.discord.gg` host, which Discord gives a client for resuming a session, and to the CDN hosts that serve attachments.
The agent can't read attachments, and whether it reconnects after Discord closes its gateway connection is untested.

### Hermes Settings for Discord

```yaml
harness:
  kind: nvidia.fabric.hermes
  settings:
    platforms:
      discord: {enabled: true}
    discord:
      allow_from: ["111111111111111111"]
      require_mention: true
      auto_thread: true
```

Hermes applies Discord's `allow_from` to direct messages and to server channels.
`require_mention` makes the agent answer in a server channel only when the message mentions it.
`auto_thread` makes it start a thread for a mention in a channel; messages in that thread need no mention.
Both are Hermes's defaults, and the example states them so you can change them.

### OpenClaw Settings for Discord

Load the plugin from the [prepared volume](#preparing-openclaw-channel-plugins) and declare the channel:

```yaml
harness:
  kind: nvidia.fabric.openclaw
  settings:
    plugins:
      external:
        paths: [/sandbox/plugins/discord]
        entries:
          discord: {enabled: true}
    channel_config:
      bindings:
        - agentId: default
          match: {channel: discord}
      channels:
        discord:
          token: {source: env, provider: default, id: DISCORD_BOT_TOKEN}
          dmPolicy: allowlist
          allowFrom: ["111111111111111111"]
          groupPolicy: allowlist
          guilds:
            "222222222222222222":
              requireMention: true
              users: ["111111111111111111"]
```

`dmPolicy` and `allowFrom` admit senders of direct messages.
With `groupPolicy: allowlist`, `guilds` lists the servers where the agent answers, and `users` under a server lists who can address it there.
The note on [conversation history](#openclaw-settings-for-slack) applies to Discord too.

## Connecting Telegram

Both harnesses poll Telegram's Bot API for messages, which needs no inbound route to the sandbox.
Each example has answered a direct message from a sender on its allowlist.
Groups, media, and webhook mode are untested.

1. Create a bot with Telegram's BotFather and copy its token.
   The native guides cover the bot's privacy mode, which decides the group messages that Telegram delivers to it.
2. Note the numeric user ID of each person who can message the agent and, for OpenClaw, the chat ID of each group where it answers.
   The native guides show how to find them.
   A group's chat ID is a negative number.
   Quote each ID in the YAML.
3. Set `TELEGRAM_BOT_TOKEN` on the applying host.
4. Declare the integration on the agent:

   ```yaml
   agent:
     name: assistant
     integrations:
       telegram:
         kind: api
         endpoints: [https://api.telegram.org]
         credential:
           env: TELEGRAM_BOT_TOKEN
         sandboxEnv: TELEGRAM_BOT_TOKEN
         authStyle: pathSubtree
         pathTemplate: /bot{credential}
         rules:
           - allow: {method: GET, path: /bot*/**}
           - allow: {method: POST, path: /bot*/**}
   ```

Telegram takes the token in the request path, as `/bot<token>/<method>`.
With `authStyle: pathSubtree`, the client builds the path with the placeholder, and OpenShell replaces the placeholder in paths beneath the template, as [Key-Authenticated APIs](agents.md#key-authenticated-apis) describes.
The rules admit `GET` and `POST` requests beneath `/bot<token>/`, where the Bot API's methods are.
They admit no path under `/file`, where Telegram serves the files and photos that people send, so the agent can't read them.

### Hermes Settings for Telegram

```yaml
harness:
  kind: nvidia.fabric.hermes
  settings:
    platforms:
      telegram: {enabled: true}
    telegram:
      allow_from: ["123456789"]
      require_mention: true
```

`allow_from` lists the senders the agent answers, and the agent ignores a direct message from anyone else.
Hermes's Telegram guide says that the same senders apply in groups, and that without `require_mention` Hermes answers every group message from an allowed sender.
With `require_mention`, the guide says that in a group the agent answers only a message that mentions it, replies to one of its messages, or is a command addressed to it.
Which list admits a group's senders is untested.
Before its first reply, Hermes sends a one-time notice about a home channel.

### OpenClaw Settings for Telegram

OpenClaw's image carries its Telegram channel, so the agent needs no plugin volume:

```yaml
harness:
  kind: nvidia.fabric.openclaw
  settings:
    channel_config:
      bindings:
        - agentId: default
          match: {channel: telegram}
      channels:
        telegram:
          botToken: {source: env, provider: default, id: TELEGRAM_BOT_TOKEN}
          dmPolicy: allowlist
          allowFrom: ["123456789"]
          groupPolicy: allowlist
          groups:
            "-1001234567890":
              requireMention: true
```

`dmPolicy` and `allowFrom` admit senders of direct messages, and the agent ignores a direct message from anyone else.
With `groupPolicy: allowlist`, `groups` lists the groups where the agent answers.
OpenClaw's Telegram guide says that it checks a group's senders against `groupAllowFrom`, or against `allowFrom` when that is unset, as here.
The note on [conversation history](#openclaw-settings-for-slack) applies to Telegram too.

## Connecting Microsoft Teams

Teams sends each message to the bot's messaging endpoint, which is a public HTTPS URL.
A Teams agent therefore needs an inbound route that the other channels don't: the harness listens on port 3978 in the sandbox, a service exposure makes that listener reachable at a URL the gateway serves, and a public route of your own forwards to that URL.

The examples configure direct messages only, as Fabric's guides do for Teams.
The Hermes example has answered a direct message from a sender on its allowlist, delivered through a public route.
A reply from the OpenClaw example hasn't been verified, and a sender outside the allowlist is untested for both.

1. Register a single-tenant bot for Teams in your Microsoft Entra tenant, with a client secret, and install its app in Teams.
   The native guides list the steps and the permissions.
   Give the registration no permission beyond those.
   Copy the application (client) ID, the tenant ID, and the client secret.
   Use the tenant's ID and not its domain name: the grant turns on the secret's replacement only beneath `/TENANT_ID/`.
2. Note the Microsoft Entra object ID of each person who can message the agent.
3. Set `TEAMS_CLIENT_SECRET` on the applying host.
4. Declare a grant and a service exposure on the sandbox, and the integration on its agent:

   ```yaml
   sandboxes:
     assistant:
       network:
         tier: isolated
         grants:
           teams:
             endpoints:
               - host: login.microsoftonline.com
                 port: 443
                 path: /00000000-0000-0000-0000-000000000001/**
                 protocol: rest
                 enforcement: enforce
                 request_body_credential_rewrite: true
                 rules:
                   - allow: {method: GET, path: /**}
                   - allow: {method: POST, path: /**}
               - host: login.botframework.com
                 port: 443
                 protocol: rest
                 enforcement: enforce
                 rules:
                   - allow: {method: GET, path: /**}
               - host: smba.trafficmanager.net
                 port: 443
                 protocol: rest
                 enforcement: enforce
                 rules:
                   - allow: {method: GET, path: /**}
                   - allow: {method: POST, path: /**}
                   - allow: {method: PUT, path: /**}
                   - allow: {method: DELETE, path: /**}
       serviceExposures:
         teams:
           targetPort: 3978
           authorizationMode: BEARER_PASSTHROUGH
       agent:
         name: assistant
         integrations:
           teams:
             kind: api
             endpoints: [https://login.microsoftonline.com]
             credential:
               env: TEAMS_CLIENT_SECRET
             sandboxEnv: TEAMS_CLIENT_SECRET
             rules:
               - allow: {method: GET, path: /**}
               - allow: {method: POST, path: /**}
   ```

5. Add the harness settings that follow and, for OpenClaw, [prepare the plugin volume](#preparing-openclaw-channel-plugins).
   Then apply, and [route a public URL](#routing-teams-messages-to-the-sandbox) to the exposure.

The `teams` integration registers the client secret and admits `GET` and `POST` requests to Microsoft's sign-in host.
The harness sends the secret in the body of its token request, where an `api` integration doesn't replace the placeholder.
The `teams` grant's first endpoint turns on the replacement for requests beneath the tenant's path; requests to the host's other paths keep the placeholder.
Its other endpoints admit reads of the keys that sign the bearer token on each request Teams sends, and calls to the Bot Connector host that the harnesses' Teams SDKs send replies to by default.
The definitions grant no other Microsoft host, such as Microsoft Graph.
Which attachments the agent can read is untested.

Treat the bot's credentials as available to the agent's tools.
Use a registration that serves only this agent, and replace its client secret in Microsoft Entra when you stop trusting what the agent has run.
The sandbox's `TEAMS_CLIENT_SECRET` holds a placeholder, and Microsoft answers a token request with an access token, valid for about an hour, which a process that runs the harness's executable can request.

### Hermes Settings for Teams

```yaml
harness:
  kind: nvidia.fabric.hermes
  settings:
    platforms:
      teams:
        enabled: true
        extra:
          client_id: 00000000-0000-0000-0000-000000000002
          tenant_id: 00000000-0000-0000-0000-000000000001
          host: "127.0.0.1"
          port: 3978
          allow_from: [00000000-0000-0000-0000-000000000003]
```

Hermes takes its Teams settings under `platforms.teams.extra` and reads the client secret from `TEAMS_CLIENT_SECRET`.
Without `host`, Hermes listens on every address in the sandbox.
The example binds it to loopback, as Fabric's guide does.
`allow_from` lists the senders of direct messages.
The example names no sender for group chats or channels; Hermes reads those from `group_allow_from`.
What Hermes does with a group chat or channel message when that list is unset is untested.

### OpenClaw Settings for Teams

Load the plugin from the [prepared volume](#preparing-openclaw-channel-plugins) and declare the channel:

```yaml
harness:
  kind: nvidia.fabric.openclaw
  settings:
    startup_timeout_seconds: 75
    plugins:
      external:
        paths: [/sandbox/plugins/msteams]
        entries:
          msteams: {enabled: true}
    channel_config:
      bindings:
        - agentId: default
          match: {channel: msteams}
      channels:
        msteams:
          enabled: true
          appId: 00000000-0000-0000-0000-000000000002
          tenantId: 00000000-0000-0000-0000-000000000001
          appPassword: {source: env, provider: default, id: TEAMS_CLIENT_SECRET}
          legacyWebhook: {host: "127.0.0.1", port: 3978}
          dmPolicy: allowlist
          allowFrom: [00000000-0000-0000-0000-000000000003]
          groupPolicy: disabled
```

OpenClaw's Teams plugin starts only when `enabled` is `true`; without it, the channel stays off and apply fails.
OpenClaw's Teams guide says that without `legacyWebhook`, the plugin serves the webhook on the port of OpenClaw's Gateway.
`legacyWebhook` gives the webhook a listener of its own, which the example keeps on loopback port 3978.
The plugin brings about 120 packages, so the example raises `startup_timeout_seconds` from its default of 60 to 75, the most the adapter accepts.
`dmPolicy` and `allowFrom` admit senders of direct messages.
OpenClaw's Teams guide says that `groupPolicy: disabled` blocks all channels; group chats are untested.
The note on [conversation history](#openclaw-settings-for-slack) applies to Teams too.

### Routing Teams Messages to the Sandbox

A successful apply lists the exposure's URL under **Service URLs**, as [Exposing a Service Through the Gateway](interfaces.md#exposing-a-service-through-the-gateway) describes.
With a managed Docker gateway, the URL has the form `http://WORKSPACE--assistant--teams.openshell.localhost:PORT/`.
The gateway serves it on the gateway's own port and picks the sandbox from the request's host name.

NemoClaw doesn't create the public route.
Put a reverse proxy of your own on the gateway's host, and point any tunnel at that proxy, never at the gateway's port:

- It serves HTTPS with a certificate that Teams trusts, unless a tunnel in front of it does.
- It forwards only `POST /api/messages`, to `http://127.0.0.1:PORT/api/messages`.
- It sets the `Host` header to the service URL's host name on every request, in place of the caller's.

A managed Docker gateway's listener is plain HTTP on the host's loopback address, and it also serves the gateway's own API without user authentication.
A route that passes the caller's host name through doesn't reach the exposure, and a route that forwards the whole port publishes that API.
Then set the bot's messaging endpoint to the public URL with the path `/api/messages`.
A tunnel that serves HTTPS and ends at such a proxy has carried a direct message to the Hermes example, with the proxy listening in plain HTTP on the host's loopback address.
A proxy that serves HTTPS itself is untested.

To check the exposure without Teams, send it a request that carries no bearer token.
On the gateway's host, with the service URL's host name as `SERVICE_HOST` and the gateway's port as `PORT`:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -H "Host: SERVICE_HOST" -H 'Content-Type: application/json' \
  -d '{"type":"message","text":"probe"}' http://127.0.0.1:PORT/api/messages
```

The request returns `401` when it reaches the harness's listener, and `404` when the host name matches no exposure.
To check the public route, send the same body to `https://PUBLIC_HOST/api/messages` without the `Host` header, and expect `401`.

Requests to the exposure skip OpenShell's gateway authentication, so the harness's check of the bearer token is the only one.
`BEARER_PASSTHROUGH` hands the caller's bearer token to the harness for that check.

## Preparing OpenClaw Channel Plugins

OpenClaw publishes its Slack, Discord, and Teams plugins apart from OpenClaw.
Prepare them on a volume as [Searching With OpenClaw](agents.md#searching-with-openclaw) prepares the search plugins: plan, create the labeled volume, fill it, mount it, and apply.
These points differ:

- The workspace that plan reports derives from `metadata.uid`, so assign your copy's UID before you plan.
- Create the volume with that section's `docker volume create` command, with `openclaw-channel-plugins` in place of `openclaw-search-plugins`, as the examples' mounts name it.
  A volume carries one workspace's label, so a second deployment needs a volume of its own and that name as its mount's `source`.
- Fill the volume with the Slack and Discord plugins.
  Replace `IMAGE` with the sandbox's `image.ref`:

  ```sh
  docker run --rm --user 0 --entrypoint /bin/sh -v openclaw-channel-plugins:/plugins IMAGE -c '
    set -e
    version=$(openclaw --version | cut -d" " -f2)
    cd /tmp
    npm pack --silent "@openclaw/slack@$version" "@openclaw/discord@$version"
    for plugin in slack discord; do
      mkdir -p "/plugins/$plugin"
      tar -xzf "openclaw-$plugin-$version.tgz" -C "/plugins/$plugin" --strip-components=1 --no-same-owner
    done
    chmod -R u=rwX,go=rX /plugins'
  ```

- The Teams plugin's package doesn't carry the packages it depends on.
  With the same `IMAGE`, install them beside the plugin in an empty `msteams` folder, then delete the source maps, the TypeScript sources and declarations, and the Markdown files:

  ```sh
  docker run --rm --user 0 --entrypoint /bin/sh -v openclaw-channel-plugins:/plugins IMAGE -c '
    set -e
    version=$(openclaw --version | cut -d" " -f2)
    cd /tmp
    npm pack --silent "@openclaw/msteams@$version"
    mkdir -p /plugins/msteams deps
    tar -xzf "openclaw-msteams-$version.tgz" -C /plugins/msteams --strip-components=1 --no-same-owner
    node -e "
      const fs = require(\"fs\");
      const plugin = JSON.parse(fs.readFileSync(\"/plugins/msteams/package.json\"));
      fs.writeFileSync(\"deps/package.json\", JSON.stringify({private: true, dependencies: plugin.dependencies}));"
    npm install --prefix deps --omit=dev --ignore-scripts --no-audit --no-fund --silent
    cp -a deps/node_modules /plugins/msteams/
    find /plugins/msteams -type f \( -name "*.map" -o -name "*.ts" -o -name "*.mts" -o -name "*.cts" -o -name "*.md" \) -delete
    chmod -R u=rwX,go=rX /plugins'
  ```

  The command needs the npm registry.
  It installs the versions that the plugin's `package.json` names, and npm resolves what those packages depend on without a lockfile, so two fills can differ.
  It runs no install script.
  With every file kept, OpenClaw took longer to start than the adapter's 75-second limit allows; the deletion leaves about 40 MB.
- The examples mount the volume at `/sandbox/plugins` and load `/sandbox/plugins/slack`, `/sandbox/plugins/discord`, or `/sandbox/plugins/msteams`.

## Verifying a Reply

1. From an allowed account, mention the bot in an allowed channel, server, or group, or send it a direct message.
   Expect the agent's reply in the same conversation.
   A hosted model can incur charges for each reply.
2. Read the sandbox's HTTP decisions, WebSocket upgrades, and denied connections.
   Run the command with the same `--state-dir` as apply, as [Selecting the Gateway and Workspace](interfaces.md#selecting-the-gateway-and-workspace) describes.
   `SANDBOX` is the sandbox's name in the YAML, `assistant` in the examples:

   ```sh
   nemoclaw osh -- logs SANDBOX --source sandbox -n 200 | grep -E 'HTTP:|NET:UPGRADE|DENIED'
   ```

   When the agent starts, the channel connects: Slack's `auth.test` and a WebSocket upgrade, or Discord's `users/@me` and a WebSocket upgrade.
   These lines show a connection, not a reply:

   ```output
   [1797948111.831] [sandbox] [OCSF ] [ocsf] HTTP:POST [INFO] ALLOWED POST https://slack.com/api/auth.test [policy:_provider_slack_ec20dff64893 engine:l7] [http_event_kind:decision request_sequence:1]
   [1797948112.737] [sandbox] [OCSF ] [ocsf] NET:UPGRADE [INFO] wss-primary.slack.com:443
   [1797948152.072] [sandbox] [OCSF ] [ocsf] HTTP:GET [INFO] ALLOWED GET https://discord.com/api/v10/users/@me [policy:_provider_discord_ec20dff64893 engine:l7] [http_event_kind:decision request_sequence:1]
   [1797948152.771] [sandbox] [OCSF ] [ocsf] NET:UPGRADE [INFO] gateway.discord.gg:443
   ```

   A Telegram agent calls `getMe` and then polls `getUpdates`; the log writes `[CREDENTIAL]` where the token sits in the path.
   A Teams agent's log shows no Microsoft host at this point.

   After a mention, the log adds the harness's calls to the chat service and the agent's request to the inference endpoint.
   A Hermes agent in Discord, with a hosted model, adds lines such as:

   ```output
   [1797951140.975] [sandbox] [OCSF ] [ocsf] HTTP:POST [INFO] ALLOWED POST https://discord.com/api/v10/channels/CHANNEL_ID/messages [policy:_provider_discord_ec20dff64893 engine:l7] [http_event_kind:decision request_sequence:1]
   [1797951144.834] [sandbox] [OCSF ] [ocsf] HTTP:POST [INFO] ALLOWED POST https://integrate.api.nvidia.com/v1/chat/completions [policy:- engine:l7] [http_event_kind:decision request_sequence:1]
   ```

   The request that posts the reply doesn't always appear in this output, so the reply in the conversation is the check.
   [Verifying a Search](agents.md#verifying-a-search) explains the policy names and the denied forms.

Sandbox logs can contain message text; review them before sharing.

If the agent doesn't reply:

- When the log shows no request to the chat service or the inference endpoint after your message, the message didn't reach the agent or the harness ignored it.
  Check that the bot is in the channel, server, or group and receives message events.
  Then check that the sender, and the channel, server, or group, are in the allowlists, and that the message mentions the bot where a mention is required.
- When an OpenClaw agent connects to Slack and doesn't answer, check that the deployment has the [`auth.test` grant](#openclaw-settings-for-slack).
- When a Teams agent doesn't answer, check the [public route](#routing-teams-messages-to-the-sandbox) first, and that the bot's messaging endpoint is that URL with `/api/messages`.
  Then check the client secret, the tenant ID, and the application ID, which apply doesn't check.
- When apply of an OpenClaw Teams agent fails with `observation query failed`, check that `channels.msteams.enabled` is `true` and that the volume holds the plugin with its dependencies, pruned as the fill command does.
- When a line shows `DENIED`, no definition admits what the harness called.
  A denied request names its method and URL, and a denied connection appears as `NET:OPEN` with the host.
  Add a grant for it, or turn off the feature that calls it.
- A Telegram agent's log can show `DENIED` lines that need no grant.
  For Hermes, they are its lookups at `dns.google` and `cloudflare-dns.com` and its connections to Telegram's numeric IP addresses.
  For OpenClaw, they are its connections to a numeric IP address when `api.telegram.org` is unreachable.

## Rotating and Retiring Tokens

To replace a token or client secret, set the new value behind the unchanged reference and apply; apply registers it and replaces the sandboxes that use it.
Refer to [rotating credentials](../security/credential-rotation.md).
Destroy removes the owned registrations without revoking the tokens at the chat service or the Teams client secret in Microsoft Entra.
When you retire a bot, revoke its tokens in the chat service, or delete its client secret in Microsoft Entra, and follow [credential retirement](../security/security.md#credentials-and-authentication).
An access token that Microsoft issued for a Teams bot stays valid until it expires.
