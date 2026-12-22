<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Connecting Messaging Channels

A managed Hermes or OpenClaw agent can receive messages in a chat service and reply there.
NVIDIA NeMo Fabric's adapter starts the channel in the sandbox, NVIDIA OpenShell holds the channel's tokens, and the sandbox receives only their placeholders.
This page covers Slack and Discord with a managed Docker gateway.
Telegram and Microsoft Teams have no guide or example yet ([#14986](https://github.com/NVIDIA/NemoClaw/issues/14986)).

Each channel has an example for each harness:

| Channel | Hermes | OpenClaw |
|---|---|---|
| Slack | [slack-hermes.yaml](../../examples/features/slack-hermes.yaml) | [slack-openclaw.yaml](../../examples/features/slack-openclaw.yaml) |
| Discord | [discord-hermes.yaml](../../examples/features/discord-hermes.yaml) | [discord-openclaw.yaml](../../examples/features/discord-openclaw.yaml) |

Run an example with the [shared run procedure](../../examples/README.md#prepare-and-run-a-yaml-example).
Replace the Slack placeholders `U0123456789` and `C0123456789`, or the Discord placeholders `111111111111111111` and `222222222222222222`, with your own IDs.
Give each deployment its own bot: the examples assume that one agent receives the bot's messages.

## Parts of a Channel Configuration

A channel needs three things, and an OpenClaw agent needs a fourth:

- **Harness settings** turn the channel on and name who can message the agent.
  NemoClaw passes `harness.settings` to Fabric unchanged, and the adapter validates them when the agent starts.
  Hermes takes `platforms.<channel>` and a rule block named after the channel; OpenClaw takes `channel_config`.
  The pinned [Hermes messaging guide](https://github.com/NVIDIA/NeMo-Fabric/blob/v0.8.0/docs/integrations/harness/hermes/hermes-messaging.mdx) and [OpenClaw messaging guide](https://github.com/NVIDIA/NeMo-Fabric/blob/v0.8.0/docs/integrations/harness/openclaw/openclaw-messaging.mdx) show how each adapter takes channel settings.
  The native guides define the access rules and list the steps for registering a bot: Hermes's [Slack](https://github.com/NousResearch/hermes-agent/blob/v0.22.7/website/docs/user-guide/messaging/slack.md) and [Discord](https://github.com/NousResearch/hermes-agent/blob/v0.22.7/website/docs/user-guide/messaging/discord.md) guides, and OpenClaw's [Slack](https://docs.openclaw.ai/channels/slack) and [Discord](https://docs.openclaw.ai/channels/discord) guides.
- **An `api` integration for each token** registers the token with OpenShell and grants the channel's hosts, as [Key-Authenticated APIs](agents.md#key-authenticated-apis) describes.
  Its `sandboxEnv` names the variable the harness reads the token from.
- **Each token's variable on the applying host.**
- **For OpenClaw, the channel's plugin on a mounted volume.**
  The OpenClaw image doesn't carry the Slack or Discord plugin; [prepare the volume](#preparing-openclaw-channel-plugins) before you apply.

Apply waits for each enabled channel to connect, and fails when one can't, such as with a rejected token.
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

## Preparing OpenClaw Channel Plugins

OpenClaw publishes its Slack and Discord plugins apart from OpenClaw.
Prepare them on a volume as [Searching With OpenClaw](agents.md#searching-with-openclaw) prepares the search plugins: plan, create the labeled volume, fill it, mount it, and apply.
These points differ:

- The workspace that plan reports derives from `metadata.uid`, so assign your copy's UID before you plan.
- Create the volume with that section's `docker volume create` command, with `openclaw-channel-plugins` in place of `openclaw-search-plugins`, as the examples' mounts name it.
  A volume carries one workspace's label, so a second deployment needs a volume of its own and that name as its mount's `source`.
- Fill the volume with the channel plugins.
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

- The examples mount the volume at `/sandbox/plugins` and load `/sandbox/plugins/slack` or `/sandbox/plugins/discord`.

## Verifying a Reply

1. From an allowed account, mention the bot in an allowed channel or server.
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
  Check that the bot is in the channel or server and receives message events.
  Then check that the sender, and the channel or server, are in the allowlists, and that the message mentions the bot where a mention is required.
- When an OpenClaw agent connects to Slack and doesn't answer, check that the deployment has the [`auth.test` grant](#openclaw-settings-for-slack).
- When a line shows `DENIED`, no definition admits what the harness called.
  A denied request names its method and URL, and a denied connection appears as `NET:OPEN` with the host.
  Add a grant for it, or turn off the feature that calls it.

## Rotating and Retiring Tokens

To replace a token, set the new value behind the unchanged reference and apply; apply registers it and replaces the sandboxes that use it.
Refer to [rotating credentials](../security/credential-rotation.md).
Destroy removes the owned registrations without revoking the tokens at Slack or Discord.
When you retire a bot, revoke its tokens in the chat service and follow [credential retirement](../security/security.md#credentials-and-authentication).
