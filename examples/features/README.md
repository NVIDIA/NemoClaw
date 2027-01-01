<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Configuration Features

These examples demonstrate individual capabilities and combinations of capabilities: web search, messaging channels, permissions, multiple sandboxes, multiple providers, and travel-agent configurations.
Use these configurations after a [single-agent deployment](../platforms/docker/README.md).
Most require an existing Docker-backed gateway and inference endpoint; the exceptions and extra prerequisites are listed for each file.
Build the selected harness images, copy the YAML, replace deployment identity and illustrative values, and follow the [shared run procedure](../README.md#prepare-and-run-a-yaml-example).

| Configuration | Purpose | Extra prerequisites and expected result |
|---|---|---|
| [multiple-sandboxes.yaml](multiple-sandboxes.yaml) | Different harnesses share inference | OpenClaw, Deep Agents, and Pi images; five independent sandboxes. This does not arrange agent-to-agent communication. |
| [multiple-models.yaml](multiple-models.yaml) | Several model choices at one provider | An endpoint serving both models; the researcher has smart and fast routes, and the writer has only fast. |
| [multiple-providers.yaml](multiple-providers.yaml) | Local and hosted inference | Two compatible endpoints and `HOSTED_API_KEY`; the researcher can select hosted or local inference. |
| [inline-inference.yaml](inline-inference.yaml) | Define a provider at its consuming route | One endpoint; one agent uses the inline provider without a shared definition. |
| [openclaw.yaml](../agents/openclaw.yaml) | Select the Responses API and output-token limit | A compatible Responses endpoint and model; the agent receives the declared limit. |
| [hermes-auth.yaml](hermes-auth.yaml) | Explicit Hermes API-key authentication | A compatible Nous endpoint and `NOUS_API_KEY`; Hermes uses the declared API-key method. |
| [mcp.yaml](mcp.yaml) | Connect OpenClaw and Hermes to MCP | Local Docker and an existing unauthenticated Streamable HTTP server; creates a managed gateway. Replace the endpoint and allowed tool name. |
| [noca.yaml](noca.yaml) | Ask Pi which window has focus on a separate desktop | Local Docker, a tool-calling model, and a [NOCA computer controller](#observe-a-desktop-with-noca) with an observation-only token. NemoClaw manages the gateway. |
| [plugins.yaml](plugins.yaml) | Configure bundled and external plugins | Local Docker, OpenClaw and Hermes images, and two prepared, approved volumes; creates a managed gateway. Replace the external plugin IDs and folders. |
| [relay.yaml](relay.yaml) | Record local Relay traces and export OTLP | Local Docker, OpenClaw, Pi, and Deep Agents images, and an OTLP/HTTP collector; creates a managed gateway. Writes ATIF and ATOF files under `/sandbox/artifacts/relay` and exports traces only through the declared `otlp` grant. |
| [explicit-policy.yaml](explicit-policy.yaml) | Declare a sandbox network policy | The named endpoint and executable must match your workload; the sandbox receives the explicit policy. |
| [web-search-openclaw.yaml](web-search-openclaw.yaml) | Search the web with Brave from OpenClaw | Local Docker, an OpenClaw image, `BRAVE_API_KEY`, and a prepared, approved volume holding OpenClaw's Brave plugin; creates a managed gateway. The [OpenClaw search guide](../../docs/agents-inference/agents.md#searching-with-openclaw) prepares the volume and shows the Tavily variant. |
| [web-search.yaml](web-search.yaml) | Share Brave web search across agents | Hermes images and `BRAVE_API_KEY`; two agents share the search integration, and Hermes's Brave plugin reads the key's placeholder from `BRAVE_SEARCH_API_KEY`. [Verify a search](../../docs/agents-inference/agents.md#verifying-a-search) in the sandbox log; the [web search guide](../../docs/agents-inference/agents.md#web-search) shows the Tavily variant. |
| [slack-hermes.yaml](slack-hermes.yaml) | Answer in Slack from Hermes | Local Docker, a Hermes image, a Slack app with Socket Mode, and `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`; creates a managed gateway. The [messaging guide](../../docs/agents-inference/messaging.md#connecting-slack) covers the app, the IDs to replace, and how to verify a reply. |
| [slack-openclaw.yaml](slack-openclaw.yaml) | Answer in Slack from OpenClaw | Local Docker, an OpenClaw image, a Slack app with Socket Mode, `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`, and a prepared, approved volume holding OpenClaw's Slack plugin; creates a managed gateway. The [plugin guide](../../docs/agents-inference/messaging.md#preparing-openclaw-channel-plugins) prepares the volume. |
| [discord-hermes.yaml](discord-hermes.yaml) | Answer in Discord from Hermes | Local Docker, a Hermes image, a Discord bot with Message Content Intent, and `DISCORD_BOT_TOKEN`; creates a managed gateway. The [messaging guide](../../docs/agents-inference/messaging.md#connecting-discord) covers the bot, the IDs to replace, and how to verify a reply. |
| [discord-openclaw.yaml](discord-openclaw.yaml) | Answer in Discord from OpenClaw | Local Docker, an OpenClaw image, a Discord bot with Message Content Intent, `DISCORD_BOT_TOKEN`, and a prepared, approved volume holding OpenClaw's Discord plugin; creates a managed gateway. The [plugin guide](../../docs/agents-inference/messaging.md#preparing-openclaw-channel-plugins) prepares the volume. |
| [telegram-hermes.yaml](telegram-hermes.yaml) | Answer in Telegram from Hermes | Local Docker, a Hermes image, a Telegram bot, and `TELEGRAM_BOT_TOKEN`; creates a managed gateway. The [messaging guide](../../docs/agents-inference/messaging.md#connecting-telegram) covers the bot, the ID to replace, and how to verify a reply. |
| [telegram-openclaw.yaml](telegram-openclaw.yaml) | Answer in Telegram from OpenClaw | Local Docker, an OpenClaw image, a Telegram bot, and `TELEGRAM_BOT_TOKEN`; creates a managed gateway. OpenClaw's image carries its Telegram channel, so the example needs no plugin volume. The [messaging guide](../../docs/agents-inference/messaging.md#connecting-telegram) covers the bot and the IDs to replace. |
| [teams-hermes.yaml](teams-hermes.yaml) | Answer direct messages in Microsoft Teams from Hermes | Local Docker, a Hermes image, a bot registered for Teams, `TEAMS_CLIENT_SECRET`, and a public HTTPS route of your own to the exposed listener; creates a managed gateway. The [messaging guide](../../docs/agents-inference/messaging.md#connecting-microsoft-teams) covers the bot, the IDs to replace, and the [route](../../docs/agents-inference/messaging.md#routing-teams-messages-to-the-sandbox). |
| [teams-openclaw.yaml](teams-openclaw.yaml) | Answer direct messages in Microsoft Teams from OpenClaw | Local Docker, an OpenClaw image, a bot registered for Teams, `TEAMS_CLIENT_SECRET`, a public HTTPS route of your own to the exposed listener, and a prepared, approved volume holding OpenClaw's Teams plugin and its dependencies; creates a managed gateway. The [plugin guide](../../docs/agents-inference/messaging.md#preparing-openclaw-channel-plugins) prepares the volume, and the [route guide](../../docs/agents-inference/messaging.md#routing-teams-messages-to-the-sandbox) covers the route. |
| [application-container.yaml](application-container.yaml) | Run an application beside an agent | Managed Docker gateway, hosted inference, and your own application image exposing `/health`; first deploy the agent, copy its sandbox ID into the application settings, then reapply. |
| [full-featured-openclaw.yaml](../platforms/docker/vllm/remote/amd64/full-featured-openclaw.yaml) | Combine remote inference, shared policy, and several agents | Local Docker, an SSH-accessible AMD64 GPU engine, and the documented proxy; three agent sandboxes share the managed vLLM service and policy. |
| [travel-team.yaml](travel-team/travel-team.yaml) | Declare researchers, a scheduler, and a buyer | DGX Spark, managed Ollama, hosted inference, and `NVIDIA_API_KEY`, `BRAVE_API_KEY`, and `BOOKINGS_API_KEY`; six Hermes sandboxes use their declared models and integrations. |

The YAML travel team registers a booking key but does not configure Hermes to send its placeholder.
Use the [HCL travel team](travel-team/README.md) for authenticated booking, an enforced tool allowlist, templated instructions, and hand-off schemas.
Its overview compares the single-root and layered layouts.
Declaring a team does not itself orchestrate its tasks.

The [single-agent travel example](travel/README.md) combines Pi, managed Ollama, travel instructions, and a restricted network policy.
The [travel-team overview](travel-team/README.md) explains its YAML and HCL variants, requirements, and manual handoffs.

## Observe a Desktop With NOCA

[noca.yaml](noca.yaml) creates a managed Docker gateway and runs Pi in a sandbox.
You can also [use an existing Docker gateway](#use-an-existing-docker-gateway).
Pi queries the [NOCA computer controller](https://github.com/NVIDIA/NOCA/blob/main/controllers/docs/computer.md#standalone-startup) directly over HTTPS.
Until NOCA provides [native MCP tools for observation](https://github.com/NVIDIA/NOCA/issues/97), Pi uses Bash inside the sandbox.
The prompt asks Pi to run one command, but Bash can run other commands in the sandbox.
Pi needs no shell access to the desktop. You can leave the NOCA planner off.

1. Start the controller on an isolated test desktop with two nonsensitive windows.
   Use a hostname the OpenShell supervisor can reach and a certificate that matches it.
   On the machine running NemoClaw, set `DESKTOP_CA_FILE` to the path of a PEM file containing the public CA certificates for the controller. Exclude private keys.
   Every sandbox on the gateway [trusts these CAs](../../docs/build-deploy/usage.md#trusting-private-https-destinations-on-docker) for permitted destinations.
   If OpenShell already trusts the issuer, remove `additionalCaBundle` from your copy and skip setting `DESKTOP_CA_FILE`.
2. In the controller's `NOCA_SERVICE_AUTH_TOKEN_FILE`, give a dedicated token only the [`computer.observe.visual` scope](https://github.com/NVIDIA/NOCA/blob/main/controllers/docs/computer.md#authentication-and-limits).
   Separate the token and scope with a tab. Omitting the scope grants all computer permissions.
   Supply only the token to the applying host as `NOCA_OBSERVER_TOKEN`.
   OpenShell stores the token and supplies `NOCA_OBSERVER_PLACEHOLDER` to Pi.
   OpenShell permits only `GET /accessibility/windows` on the controller endpoint.
3. Follow the [shared run procedure](../README.md#prepare-and-run-a-yaml-example) with the Pi image.
   Replace both occurrences of `desktop.example.com:8000` in your copy.
   Set the Docker engine and inference endpoint. Choose a model that can call tools.
4. Focus one window and [send an agent request](../../docs/agents-inference/agents.md#running-one-agent-request) to `observer` asking “Which window has focus?”
   Switch to the other window and ask “Use Bash to check NOCA again. Which window has focus right now?”
   Check for a successful `GET /accessibility/windows` request for each question in the controller log and compare each reply with the focused window.
   The controller returns the window list to the sandbox. The example command sends only the focused application name and title to the model.
   If there is no new request, the model may have reused a previous answer or printed the command without running it.
   Ask for a fresh check or try a different tool-calling model.
   If the controller returns no focused window, check whether the window supports visual observation.
5. Remove the token from the controller's file and ask for a fresh check. Verify that the controller logs HTTP 401.
   Destroy the deployment and unset `NOCA_OBSERVER_TOKEN` and `DESKTOP_CA_FILE` on the applying host.
   Destroy removes the managed gateway and leaves the desktop running.

### Use an Existing Docker Gateway

To reuse an external gateway, replace the entire `spec.gateway` block in your copy before you apply it.
Set the endpoint and engine to match your gateway and add its `tls` and `credential` settings if required.

```yaml
spec:
  gateway:
    management: external
    target:
      docker:
        engine: unix:///var/run/docker.sock
    endpoint: http://127.0.0.1:17681
```

The gateway operator configures [additional destination CAs](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/how-it-works/gateways/configuration.mdx#additional-destination-cas) for a private issuer.
Skip `DESKTOP_CA_FILE` and follow the same token and observation steps.
Destroy leaves the external gateway running.

## HCL Projects

HCL projects keep their instructions and schemas beside the configuration. Use the bundle's OpenTofu executable and provider mirror as described in the [OpenTofu guide](../../docs/build-deploy/opentofu-project.md).

| Project | Purpose |
|---|---|
| [Travel assistant](travel/hcl/main.tf) | One Pi agent with managed Ollama and a travel-site policy |
| [Travel team](travel-team/README.md) | Six Hermes roles with authenticated booking; compare the single-root and module-based HCL layouts |
| [Kubernetes hosted inference](../platforms/kubernetes/hosted-inference/hosted-nvidia.tf) | OpenClaw and Hermes with hosted inference and persistent storage; refer to the [setup guide](../guides/nemotron-super.md#amd64-kubernetes-with-nvidia-cloud-inference) |

After apply, send explicit requests to each relevant agent and model route.
Check tool behavior with a task requiring the tool; runtime readiness alone does not establish the feature's result.
For YAML, follow the shared procedure for unchanged apply, export/reapply, and retained teardown.
For HCL, use the project's apply and destroy instructions.

## Verification Status

Every YAML file receives the [shared configuration checks](../README.md#verification-status).
SDK tests also exercise feature mappings and validation; fixture integration tests exercise selected deployment paths.
These files are configuration examples, and no new live deployment, inference, or tool-use evidence is claimed.
The application example requires an application supplied by the operator, and the travel team's YAML booking limitation remains.
