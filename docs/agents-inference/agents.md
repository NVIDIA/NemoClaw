<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Configuring and Accessing Native Agents

NemoClaw owns deployment resources, credential routing, isolation policy, and the lifecycle of the agent runtime.
NVIDIA NeMo Fabric owns adapter identifiers, descriptors, native configuration schemas, and native process behavior.
Use the descriptor installed in the selected image to establish what that adapter accepts.
An SDK parser accepting a field doesn't establish native support.

The sandbox commands below run through [`nemoclaw osh`](interfaces.md#selecting-the-gateway-and-workspace), which says when to use a standalone `openshell` instead.

## Configuring the Agent and the Harness

Set `harness.kind` to the exact Fabric adapter identifier and select an image containing that adapter.
For example, the [OpenClaw configuration](../../examples/agents/openclaw.yaml) uses `nvidia.fabric.openclaw`.
Identifiers are opaque strings.
NemoClaw doesn't translate short aliases or maintain a native harness allowlist.

Put adapter settings in `harness.settings` and model settings in each route's `overrides.settings`.
These objects retain their exact authored values, including nested nulls.

The other sections of Fabric's agent configuration go where they belong, under Fabric's own names, and NemoClaw passes each to Fabric unchanged:

| Section | Set on | Holds |
|---|---|---|
| `instructions` | `agent` | The agent's system prompt and instruction files |
| `tools` | `agent` | Fabric's `enabled`, `blocked`, and `definitions` tool lists |
| `skills` | `agent` | Skill folders; see [skills on a mounted volume](#skills-on-a-mounted-volume) |
| `mcp` | `agent` | [MCP servers](#configuring-mcp-servers) |
| `workflow` | `agent` | The registered workflow target the agent runs |
| `runtime` | `harness` | Limits such as `timeout_seconds` and `max_turns` |
| `environment` | `harness` | Environment variables for the harness and its tools |
| `discovery` | `harness` | Additional descriptor discovery paths |
| `telemetry` and `relay` | `harness` | Telemetry providers and Relay plugins; see [Hermes Relay tracing](#hermes-relay-tracing) |

Sandboxes that share a harness definition through `harnessRef` share its `runtime` and `telemetry`, and each agent keeps its own instructions, tools, and skills.
The [travel team example](../../examples/features/travel-team/travel-team.yaml) gives four researchers one harness definition and each its own instructions.
The deployment sets the configuration's `metadata`, `harness`, and `models`, `runtime.artifacts`, `runtime.keep_state` where both the CLI's Fabric catalog and the image's adapter accept it, and `environment.provider` and `environment.workspace`.
An authored section that sets one of those fields to another value fails planning.
See [the SDK configuration projection](../../crates/nemoclaw-sdk/src/fabric_config.rs) for the deployment boundary.

Plan checks that the selected image provides the harness at NemoClaw's Fabric revision.
A mismatched revision leaves compatibility unknown.
Fabric validates the configuration through its installed API when the agent is configured, so a configuration the harness rejects fails during apply.
Issue [#14148](https://github.com/NVIDIA/NemoClaw/issues/14148) tracks checking it at plan time.
Neither check establishes successful model inference.

## Choosing Native Access

Select the deployment's [NVIDIA OpenShell gateway and workspace](interfaces.md#selecting-the-gateway-and-workspace) before forwarding ports or running sandbox commands.
Fabric's adapter contract defines supported input, output, native interfaces, and authentication.
The [Fabric documentation](https://github.com/NVIDIA/NeMo-Fabric/tree/main/docs) owns native integration guidance.
Use the source revision pinned in the selected image when following it.
A successful generic invocation doesn't imply that every result has an `output.response` field.

### Deploying Several Agents

Each sandbox owns one agent runtime and its selected model and provider attachments.
Use several sandbox definitions to isolate agents, credentials, and lifecycles.
The [multiple-agent example](../../examples/features/multiple-models.yaml) demonstrates shared inference definitions with independent sandbox selections.
An agent's model choices don't restrict other processes within its sandbox beyond the sandbox's provider and network policy.

### Running One Agent Request

Every harness takes a request through the same Fabric command.
For complete examples, follow the [headless OpenClaw request](#running-one-headless-openclaw-request) or [verifying a Hermes reply](../get-started/from-source.md#verifying-a-reply).
Use the exact adapter's public Fabric input contract and inspect its public result contract.
Inside the sandbox, `fabric-agent-ctl invoke --agent NAME --runtime-id ID --input FILE` sends one JSON value from a file to the running agent and returns Fabric's run result in `result`.
`NAME` is the agent's YAML `agent.name`, and `ID` is its current runtime ID.
Plan and apply print this command for each agent with both filled in, and JSON results report them under `agents`.
See [invoke an agent](interfaces.md#invoking-an-agent).
Use `--input -` to read the value from stdin instead.
See the [bridge commands](../../internal-docs/design/fabric-management.md#bridge-commands).
Fabric receives the value unchanged.
The bundled adapters use a string as the prompt and send any other value as its JSON text.
A request can incur inference charges and affect retained agent history.
Don't assume a universal result shape.
Check `result.status` as well as the outer `status`: the outer one only reports that `fabric-agent-ctl` completed the call, while a failed run reports `result.status: failed` with Fabric's error in `result.error`.
`result.artifacts` names the files Fabric kept for that request, such as the adapter's output.

To send a prompt from your machine, pipe it in on stdin and save the result in a file only you can read, with the same `--state-dir` and `--bundle` options as apply.
`set -C` refuses to overwrite an earlier result:

```sh
(umask 077; set -C; printf '%s\n' '"Reply with exactly READY."' |
  nemoclaw osh -- sandbox exec -n SANDBOX --no-tty -- fabric-agent-ctl invoke --agent NAME --runtime-id ID --input - > reply.json)
```

After exit 0, inspect the command and agent statuses:

```sh
jq '{status, result_status: .result.status, error: .result.error}' reply.json
jq -e '.status == "succeeded" and .result.status == "succeeded"' reply.json
```

The prompt keeps its double quotes because it is a JSON string; empty stdin is not a prompt.
Continue only if the command exits 0 and both statuses are `succeeded`, then read the reply from the fields that the adapter's result contract names.
Keep `reply.json` private, and review it for credentials and personal data before sharing.

### Diagnosing an Authentication Failure

An HTTP 401 or 403 reported by the inference request is evidence of rejection for that request; a successful model listing does not establish permission to invoke the selected model.
Check the YAML's inference base URL, exact model, and `credential.env` reference.
The NVIDIA Endpoints preset uses `https://integrate.api.nvidia.com/v1` and a key from [NVIDIA API Catalog](https://build.nvidia.com/settings/api-keys).
An SSO session at `inference.nvidia.com` does not supply that API key.
Do not infer a key's issuer or validity from its prefix.

If a request to the same model and base URL through the provider's supported client also returns 401 or 403 with the same key, resolve that rejection with the provider.
If that request succeeds while the sandbox request fails, check the deployment's selected endpoint, credential registration, and running process revision.
Without that comparison, retain both possibilities; a 401 alone does not identify which deployment setting is wrong.
Do not put the key in command arguments or shared debug logs.
Use [managed credential rotation](../security/credential-rotation.md#inference-web-search-and-api-keys-you-supply) to register a replacement value and restart affected agents through apply.
That apply replaces affected sandboxes and deletes their files and conversations except on mounted volumes; preserve required data first.
Do not recreate the whole deployment or run `hermes setup` as the credential-update procedure.

### Running One Headless OpenClaw Request

Headless operation follows the same public Fabric invocation boundary.
The [pinned OpenClaw adapter](https://github.com/NVIDIA/NeMo-Fabric/blob/d7416dba6d6e2c85b25a8b5da8144ab4e22396bc/adapters/python/openclaw/README.md) takes a text prompt and sends it to the native OpenClaw agent selected by `harness.settings.agent_id`, which defaults to `default`.
A request can incur inference charges and affect retained conversation history.

With the [external gateway OpenClaw example](../get-started/first-deployment.md#using-an-existing-gateway-and-inference-endpoint) applied, use its sandbox key `assistant`, agent name `main`, and state directory.
Run these steps from the directory that holds `deployment.yaml`.

1. [Select the deployment's gateway and workspace](interfaces.md#selecting-the-gateway-and-workspace) in this terminal.

2. Read the runtime ID from a plan using the deployment's original YAML, state directory, and credential environment.

   ```sh
   nemoclaw plan -o json --progress off --non-interactive --state-dir .nemoclaw-first deployment.yaml > applied-plan.json &&
     RUNTIME_ID=$(jq -er '.agents.assistant.runtimeId | strings | select(length > 0)' applied-plan.json)
   ```

   If the lookup fails, stop and inspect the apply result instead of invoking with an empty ID.

3. Send one JSON prompt string to the agent.

   ```sh
   nemoclaw osh -- sandbox exec -n assistant --no-tty -- fabric-agent-ctl invoke --agent main --runtime-id "$RUNTIME_ID" --input - <<'JSON'
   "Reply with exactly READY."
   JSON
   ```

   `--agent` selects the deployment's YAML `agent.name`.

4. Verify that the command exited successfully.
5. Verify that the outer `status` is `succeeded`.
6. Verify that `result.status` is `succeeded`.
   If the command failed or either status is missing or not `succeeded`, stop and consult [native diagnostics](../observability/troubleshooting.md#reading-native-service-logs).
7. Verify that `result.output.response` contains `READY`.
   If the reply is missing or unexpected, stop and consult [inference and agent readiness](../observability/troubleshooting.md#inference-and-agent-readiness).
   Other adapters can use different output fields, and one reply does not establish general model compatibility.

If later invocations fail with `runtime_unavailable`, plan and apply again: apply starts a new runtime in the same sandbox.
If the plan shows no change, replace the sandbox using the [CLI replacement procedure](../build-deploy/usage.md#replacing-workloads-after-an-unusable-runtime).
To reach an agent from the client host, see [agent interfaces](interfaces.md).

## Native Interfaces

OpenClaw's Control UI and Hermes's API server and dashboard are native interfaces that the agent's Fabric runtime serves inside its sandbox.
Enable them under `harness.settings.interfaces` with an exact `port`, then reach them as [Reaching an Agent Interface](interfaces.md#reaching-an-agent-interface) describes.
Fabric's adapter starts each interface, generates its token, and stops it with the runtime.
NemoClaw checks each interface against its schema in the image's adapter descriptor while planning, and after apply prints the commands that forward each interface and read its token.
The agent's own tools can read those tokens and reach the interfaces, so the agent can sign in to its own interfaces.
Hermes's dashboard has no sign-in, and its browser chat runs the agent without approvals.

## Native Controls at Initialization

Author native controls through the selected adapter's settings and model schemas.
NemoClaw doesn't supply per-harness defaults, compatibility matrices, or alternate native adapters based on those controls.
Settings accepted by a different adapter or revision aren't evidence that the selected image accepts them.

## Agent Tool Restrictions

`agent.tools` is Fabric's tools section: `enabled` lists the tools the agent may use, `blocked` lists tools to withhold, and `definitions` names tool groups the adapter resolves.
NemoClaw passes the section to Fabric unchanged.
Fabric owns the identifiers' meanings and validates the adapter's tool contract.
The SDK doesn't rename tool identifiers or infer which native tools are read-only.
Use a policy supported by the selected adapter and verify the actual tool behavior separately.
Native disclosure or tool-search controls belong in adapter settings.

Tool selection is separate from OpenShell filesystem and network isolation.
A native tool policy doesn't revoke a credential or network grant already available to another process in that sandbox.
See [security](../security/security.md) for the deployment boundary.

## OpenClaw Execution Settings

Set the invocation timeout in the harness's `runtime.timeout_seconds`, which NemoClaw passes to Fabric.
Omission uses Fabric's default.
NemoClaw doesn't choose a native timeout from the adapter name.
The adapter's own startup, connection, and shutdown timeouts belong in `harness.settings` under the schema supplied by Fabric.
See the [full OpenClaw example](../../examples/platforms/docker/vllm/remote/amd64/full-featured-openclaw.yaml) and [timeout budgets](inference.md#understanding-timeout-budgets).

## OpenClaw Tracing

The OpenClaw image bundles `nemo-relay-openclaw` 0.11.3 at `/opt/nemo-relay/plugins/openclaw`.
Enable `harness.telemetry.providers.relay` and set `harness.settings.relay_plugin_path` to `/opt/nemo-relay/plugins/openclaw` (or a mounted 0.11.x plugin directory).
The plugin observes the managed OpenClaw Gateway, strips tool arguments and results by default, and omits Fabric request and invocation IDs from trajectories; messaging channel-turn trajectory coverage is not yet verified.
See the [Relay example](../../examples/features/relay.yaml) and the [Fabric OpenClaw tracing guide](https://github.com/NVIDIA/NeMo-Fabric/blob/v0.8.0/docs/integrations/harness/openclaw/openclaw.mdx#nemo-relay-telemetry).
Review [trace data exposure](../security/security.md#retained-data-and-telemetry) before enabling collection.

## Pi and Deep Agents Relay Tracing

The Pi image installs `nemo-relay-cli-bin` 0.11.0 (on `PATH` and in the adapter's OpenShell executable list) and the matching Pi extension at `/opt/nemo-relay/plugins/pi-extension`.
Enable `harness.telemetry.providers.relay` and set `harness.settings.relay_extension_path` to `/opt/nemo-relay/plugins/pi-extension`.
The Deep Agents image installs `nemo-relay` 0.11.0 through Fabric's `relay` extra; enable `harness.telemetry.providers.relay` and `harness.relay.observability` with no extra plugin path.

For local artifacts and OTLP export across OpenClaw, Pi, and Deep Agents:

- Set `output_directory: /sandbox/artifacts/relay` on `atif` and `atof.sinks[]` so Relay writes inside writable sandbox storage.
- Declare an explicit OpenShell network `grant` (for example `POST /v1/traces`) or a `kind: api` integration attached via `agent.integrationRefs` whose `sandboxEnv` is referenced by `opentelemetry.endpoints[].header_env`; NemoClaw grants no implicit egress for exporters.
- Relay requires HTTPS for non-loopback OTLP endpoints unless `relay.observability.insecure_http_hosts` lists the collector host.

See the [Relay example](../../examples/features/relay.yaml) and [Inspecting Agent Activity with Relay](../observability/troubleshooting.md#inspecting-agent-activity-with-relay).

## Hermes Relay Tracing

Relay configuration belongs to Fabric's public configuration and the exact Hermes adapter contract.
It doesn't trigger adapter selection in NemoClaw.
The Hermes image installs Hermes Agent v0.22.7 on Python 3.14 with its Relay 0.11 dependency and the Switchyard Relay plugin 0.3.2.
On the harness, enable `telemetry.providers.relay` and add Switchyard under `relay.plugins.dynamic`.
NemoClaw passes both sections to Fabric without interpreting them, and Relay owns validation and activation.
Set `manifest` to `/opt/nemo-relay/plugins/switchyard/relay-plugin.toml` and provide either `config.switchyard_config` or `config.switchyard_config_path`.
Don't infer native API availability from a tracing setting.

## Native Messaging Channels

Fabric 0.8.0 adds native messaging for managed Hermes and OpenClaw agents.
Configure Hermes platforms under `harness.settings.platforms` and OpenClaw channels under `harness.settings.channel_config`.
The adapter owns channel startup and sender allowlists, and reads each token from a variable.
Grant the selected service's hosts and register its tokens separately.
[Connecting Messaging Channels](messaging.md) shows the whole configuration for Slack, Discord, Telegram, and Microsoft Teams, with an example for each harness.
Follow the pinned [Hermes messaging guide](https://github.com/NVIDIA/NeMo-Fabric/blob/v0.8.0/docs/integrations/harness/hermes/hermes-messaging.mdx) or [OpenClaw messaging guide](https://github.com/NVIDIA/NeMo-Fabric/blob/v0.8.0/docs/integrations/harness/openclaw/openclaw-messaging.mdx) for the settings each adapter requires.

## Defining and Attaching Integrations

Define an integration in `spec.integrations` or a sandbox's `integrations` map and attach it through the agent's `integrationRefs`.
An agent can also declare its own inline `integrations` map.
The [shared authoring rules](../build-deploy/configuration-references.md#the-authoring-rule) define scope, references, and collisions.

An integration is a [key-authenticated API](#key-authenticated-apis), `kind: api`, such as Brave's or Tavily's [search API](#web-search).
Unused enclosing definitions create no resources, credential requirements, or grants.
An integration doesn't enable a native tool.
Declare the tool's native plugin or public Fabric MCP configuration separately and validate it against the selected adapter.
A deployment credential grant isn't a native capability claim.

## Key-Authenticated APIs

Use `kind: api` when an agent calls an HTTP API, such as an MCP service, with a key the gateway holds:

```yaml
agent:
  name: buyer
  integrations:
    bookings:
      kind: api
      endpoints: [https://bookings.example.com/mcp]
      credential:
        env: BOOKINGS_API_KEY
```

NemoClaw registers the API with OpenShell for each image and harness that attaches it, as `openshell_api` does in HCL.
The profile grants access to the harness's executables.
By default, OpenShell replaces the placeholder on requests to each endpoint's host, port, and path subtree.
The sandbox never sees the key.
When one key serves several hosts or path subtrees, list each URL in `endpoints`.
One registration then covers them all.

The sandbox sees the placeholder in `NEMOCLAW_API_<NAME>_<IMAGE>_KEY`, a name derived from the integration's name and the sandbox's image.
Set `sandboxEnv` when the agent's tools read the key from a fixed variable, as clients of NVIDIA's hosted APIs read `NVIDIA_API_KEY`:

```yaml
    nvidia:
      kind: api
      endpoints:
        - https://integrate.api.nvidia.com/v1
        - https://ai.api.nvidia.com/v1
      credential:
        env: NVIDIA_API_KEY
      sandboxEnv: NVIDIA_API_KEY
```

OpenShell rejects, during apply, a sandbox whose attached registrations put keys in the same variable.
Give each integration its own `sandboxEnv`, or list the URLs that share a key in one integration's `endpoints`.
The key goes in `Authorization` as a bearer token by default.
Set `authStyle: header` and `headerName` to send the raw value in another header.
For an API that takes the key in the request path, set `pathTemplate` to an absolute path holding `{credential}` once.
`authStyle: path` sends the key only in a path that matches the template exactly; `authStyle: pathSubtree` also sends it in paths beneath the template.
Telegram's Bot API takes its token as `/bot<token>/<method>`, so one placeholder serves every method:

```yaml
    telegram:
      kind: api
      endpoints: [https://api.telegram.org]
      credential:
        env: TELEGRAM_BOT_TOKEN
      sandboxEnv: TELEGRAM_BOT_TOKEN
      authStyle: pathSubtree
      pathTemplate: /bot{credential}
```

A client that reads its token from `TELEGRAM_BOT_TOKEN` builds request paths with the placeholder, and OpenShell replaces the placeholder only in the template's slot at the endpoint's host.
[Connecting Telegram](messaging.md#connecting-telegram) shows the whole configuration for a Telegram agent.


When a client also sends the key in WebSocket messages, such as a chat bot that authenticates to its gateway over a WebSocket, list the gateway's `wss://` URL with the API's HTTPS URLs:

```yaml
    chat:
      kind: api
      endpoints:
        - https://chat.example.com/api
        - wss://gateway.chat.example.com
      credential:
        env: CHAT_BOT_TOKEN
      sandboxEnv: CHAT_BOT_TOKEN
```

A `wss://` URL grants WebSocket connections to its host, port, and path subtree, and OpenShell also replaces the placeholder in the client's text messages.
OpenShell closes such a connection when the client sends a binary message, which it can't inspect for the key.
A `wss://` URL takes no query, so list the gateway's host and path without query parameters.

To send the key only with some requests, list them in `rules`, each an OpenShell allow rule with a method and a path glob:

```yaml
    search:
      kind: api
      endpoints: [https://api.search.brave.com]
      credential:
        env: BRAVE_API_KEY
      sandboxEnv: BRAVE_API_KEY
      authStyle: header
      headerName: X-Subscription-Token
      rules:
        - allow: {method: GET, path: /res/v1/web/search}
```

Rules take exactly one HTTPS endpoint that names only a host, and OpenShell validates them when you plan.
OpenShell sends the key with the requests the rules admit and denies the harness's other requests to that host.

Set the referenced variable on the applying host.
Exported YAML and OpenTofu state retain only the reference.
Registering a key doesn't configure the harness to send it.

For OAuth-refresh credentials, use an [operator-managed OpenShell provider](oauth-refresh.md).
NemoClaw doesn't wrap its refresh contract, and manual sandbox attachments affect drift checks.

### Restricting an Authenticated MCP Server

Use `mcp.rules` on the API integration to allow specific MCP methods and tools at one exact endpoint.
The following Hermes agent can initialize a session, list tools, and call only `get_quote` on the booking server.
Add this fragment to a Hermes sandbox and replace `chat` with your inference configuration's name.

```yaml
agent:
  name: buyer
  inferenceRef: chat
  integrations:
    bookings:
      kind: api
      endpoints: [https://bookings.example.com/mcp]
      credential: {env: BOOKINGS_API_KEY}
      sandboxEnv: BOOKINGS_KEY
      mcp:
        rules:
          - allow: {method: initialize}
          - allow: {method: notifications/initialized}
          - allow: {method: tools/list}
          - allow: {method: tools/call, tool: get_quote}
  mcp:
    servers:
      bookings:
        transport: streamable-http
        url: https://bookings.example.com/mcp
        exposure: harness_native
        custom_headers:
          Authorization: "Bearer ${BOOKINGS_KEY}"
```

The [MCP client](#configuring-mcp-servers) sends the placeholder in `BOOKINGS_KEY`.
OpenShell enforces the credential profile's rules and substitutes the key on allowed requests.
Use the same path in both URLs, including any trailing slash.
Omit REST `rules` on this integration and avoid other grants for this endpoint.
A broader grant can allow additional requests.
If APF serves the credential profile, configure the rules in APF and omit the integration's `mcp` field.

The HCL travel team configures Hermes to send the placeholder in its MCP `Authorization` header and gives the credential profile an enforced MCP tool allowlist.
A smaller Docker deployment verified that the MCP service received the key on both the quote and booking requests.
See the [HCL travel-team test result](../../examples/features/travel-team/hcl/README.md#booking-authentication).

## GPU Access for Agent Tools

`gpus` asks OpenShell for that many GPUs for the programs the agent runs in its sandbox:

```yaml
spec:
  sandboxes:
    assistant:
      gpus: 1
```

Merge this fragment into a complete deployment configuration.
OpenShell picks the devices and refuses the sandbox when its compute driver can't provide them: Docker needs CDI enabled, and Kubernetes needs nodes with allocatable `nvidia.com/gpu`.
To pick specific GPUs on Docker or Podman, also list their CDI names in `driverConfig`, one for each requested GPU.
`nvidia-ctk cdi list` prints the names:

```yaml
spec:
  sandboxes:
    assistant:
      gpus: 1
      driverConfig:
        docker:
          cdi_devices: ["nvidia.com/gpu=1"]
```

Kubernetes takes only the count.
The request gives the sandbox's programs device access, not CUDA libraries.
Provide those in the agent image or on a read-only [mounted volume](../build-deploy/state.md#keeping-agent-files-on-mounted-volumes).
Changing `gpus` replaces the sandbox and its agent, so keep files that must survive on mounted volumes.

## CPU and Memory Limits

`cpu` and `memory` set the limits OpenShell gives a sandbox, as quantities in OpenShell's `sandbox create --cpu` and `--memory` format:

```yaml
spec:
  sandboxes:
    assistant:
      cpu: "2"
      memory: 4Gi
```

Merge this fragment into a complete deployment configuration.
CPU takes cores or millicores, such as `2`, `0.5`, or `500m`; memory takes a byte count or a quantity such as `512Mi`, `4Gi`, or `8G`.
Quote a plain number, such as `"2"`, because both fields are strings.
NemoClaw passes both to OpenShell unchanged, and OpenShell validates them.
Docker and Podman apply each value as a runtime limit; Kubernetes applies it as both the container's request and its limit, so a node must have that much allocatable.
Omitting a field sets no limit of that kind.
Changing either one replaces the sandbox and its agent, because OpenShell can't resize a running sandbox, so keep files that must survive on [mounted volumes](../build-deploy/state.md#keeping-agent-files-on-mounted-volumes).

## Skills on a Mounted Volume

Fabric passes the skills in `fabric_agent`'s `skills` block to the harness.
For OpenClaw and Hermes, list them in `directories`, where each entry sets one key:

- `folder`: A folder of skills.
  The harness finds the skills inside it and ignores its other files.
  A folder that holds no skills, such as a new, empty volume, adds none.
- `skill`: One skill's folder, which must hold a readable `SKILL.md`.

Set `duplicates: reject` so that the agent doesn't start when two skills from your entries share a name.
Fabric's error names both.
Without `duplicates`, each harness decides which copy to load, as the table below describes.
The agent also doesn't start when an entry's path doesn't exist or isn't a folder, when a `skill` entry has no readable `SKILL.md`, or when a `folder` entry can't be listed.
Fabric's error names the entry and its path.

Use `directories` or `paths`, not both.
Each adapter defines what a `paths` entry means: OpenClaw requires each one to hold `SKILL.md`, and Hermes passes it to its `skills.external_dirs` unchecked.
For other harnesses, the [pinned Fabric adapters](https://github.com/NVIDIA/NeMo-Fabric/tree/d7416dba6d6e2c85b25a8b5da8144ab4e22396bc/adapters) say which fields they support and what a path must hold.
The `bundled` field selects which of the harness's own skills load.
Leave it out to keep the harness's default.

To give an agent skills that outlive its sandbox, mount a volume into the sandbox through OpenShell's driver configuration and point `skills` at the mount.
The gateway must allow driver configuration.
For a managed gateway, set `allow_driver_config: true` in the driver's table of `spec.gateway.config` when you create the deployment, as [mounted volumes](../build-deploy/state.md#keeping-agent-files-on-mounted-volumes) describes.
For an external gateway, its administrator enables OpenShell's `allow_driver_config`.

Mix the two entry kinds to share a folder of skills between agents and give one agent a skill of its own, with its own mount settings.
In this example, the `team-skills` volume holds a folder per skill, and the `review-skill` volume holds one skill at its root:

```text
team-skills            review-skill
├── summarize/         └── SKILL.md
│   └── SKILL.md
└── translate/
    └── SKILL.md
```

Both agents mount `team-skills` read-only.
Only the OpenClaw agent mounts `review-skill`, and it can write there.
In YAML, set each sandbox's `driverConfig` and list its mounts in the agent's `skills`:

```yaml
sandboxes:
  assistant:
    driverConfig:
      docker:
        mounts:
          - type: volume
            source: team-skills
            target: /sandbox/skills
            read_only: true
          - type: volume
            source: review-skill
            target: /sandbox/review-skill
            read_only: false
    harness:
      kind: nvidia.fabric.openclaw
    agent:
      skills:
        directories:
          - folder: /sandbox/skills
          - skill: /sandbox/review-skill
        duplicates: reject
  researcher:
    driverConfig:
      docker:
        mounts:
          - type: volume
            source: team-skills
            target: /sandbox/skills
            read_only: true
    harness:
      kind: nvidia.fabric.hermes
    agent:
      skills:
        directories:
          - folder: /sandbox/skills
        duplicates: reject
```

The `assistant` agent loads `summarize`, `translate`, and the skill in `review-skill`.
The `researcher` agent loads `summarize` and `translate`.

In HCL, use `openshell_sandbox`'s [`driver_config`](../reference/provider.md#openshell-resources-and-data-sources) and `fabric_agent`'s `skills` block, with one `directories` block per entry:

```hcl
resource "openshell_sandbox" "assistant" {
  # ...
  driver_config = jsonencode({
    docker = {
      mounts = [
        { type = "volume", source = "team-skills", target = "/sandbox/skills", read_only = true },
        { type = "volume", source = "review-skill", target = "/sandbox/review-skill", read_only = false },
      ]
    }
  })
}

resource "fabric_agent" "assistant" {
  # ...
  skills {
    directories {
      folder = "/sandbox/skills"
    }
    directories {
      skill = "/sandbox/review-skill"
    }
    duplicates = "reject"
  }
}
```

OpenShell's mount settings decide whether the agent can write to the volume, and the sandbox's filesystem policy decides which paths its process may read or write.
The volume's contents persist when the sandbox is replaced, including anything the agent writes there.
How the volume gets its contents is up to the platform.
OpenShell's documentation describes the volume labels it requires.

Each harness finds the skills in a `folder` entry by its own rules:

| Volume layout | Hermes | OpenClaw |
| --- | --- | --- |
| A `folder` entry holds `SKILL.md` itself | Loads the folder as a skill, along with the skills below it. | Doesn't start; use a `skill` entry. |
| A skill folder contains other skill folders | Also loads the nested skills, except in a skill's `references`, `templates`, `assets`, and `scripts` folders. | Loads only the outer skill. |
| Skills sit deep below a `folder` entry | Searches every level. | Searches 2 levels, or 6 in a folder named `skills`. |
| A folder's name starts with `.`, such as `.archive` | Skips the folders Hermes skips, such as `.git` and `.archive`. | Skips it. |
| A skill's `SKILL.md` has no `description` | Loads it. | Skips it. |
| Two skills share a name and `duplicates` is left out | Loads neither. | Loads the one from the later entry. |
| A skill shares a name with the harness's own skill | The skill in Hermes's home, such as a bundled skill or one the agent wrote, loads. | A workspace skill, a skill in OpenClaw's state folder, or a shipped skill loads. |

`duplicates` doesn't change which copy loads when a skill shares a name with the harness's own skill.
Fabric doesn't expand `~` or `${VAR}` in a path.
Use absolute sandbox paths.
The [pinned Fabric skills guide](https://github.com/NVIDIA/NeMo-Fabric/blob/d7416dba6d6e2c85b25a8b5da8144ab4e22396bc/docs/integrations/harness/skills.mdx) lists every difference Fabric knows of.

## Configuring MCP Servers

Set `agent.mcp.servers` to connect OpenClaw or Hermes to an existing MCP server.
The [MCP example](../../examples/features/mcp.yaml) configures both harnesses with Streamable HTTP and an explicit network grant.
Replace its endpoint and tool name with those of your server; NemoClaw doesn't provision the service.
For `stdio`, the executable and its dependencies must already exist in the sandbox; `url` names the executable, and `args` and `env` configure it.

Both adapters accept HTTP `custom_headers`; Hermes also supports OAuth through `authentication`, which OpenClaw rejects.
For API keys, use a [credential reference](#key-authenticated-apis) and configure the client to send its sandbox placeholder in the required header.
Keep secret values out of YAML.
See the pinned Fabric [OpenClaw](https://github.com/NVIDIA/NeMo-Fabric/blob/d7416dba6d6e2c85b25a8b5da8144ab4e22396bc/docs/integrations/harness/openclaw/openclaw.mdx) and [Hermes](https://github.com/NVIDIA/NeMo-Fabric/blob/d7416dba6d6e2c85b25a8b5da8144ab4e22396bc/docs/integrations/harness/hermes/hermes.mdx) guides for native configuration limits.

### Checking an Agent's MCP Tools

After apply, use the agent's own CLI to connect to a configured MCP server and list its tools.
The commands contact the server but don't call a tool.
The sandbox's network grant must allow the `initialize`, `notifications/initialized`, and `tools/list` methods, as in the [MCP example](../../examples/features/mcp.yaml).

Run the command for your harness on the client host.
Replace `SANDBOX` with the sandbox's name in the YAML, `AGENT` with its `agent.name`, and `docs` with the server's key under `mcp.servers`.
If apply used `--state-dir`, pass the same directory to `nemoclaw osh`.

For OpenClaw:

```sh
nemoclaw osh -- sandbox exec -n SANDBOX --no-tty -- \
  env OPENCLAW_CONFIG_PATH=/sandbox/artifacts/.fabric/state/nvidia.fabric.openclaw/AGENT/fabric/openclaw.json \
  openclaw mcp probe docs --json
```

Expect the tool names under `tools`, each prefixed with the server's key, such as `docs__search_docs`.
Without `--json`, the command prints only the number of tools.

For Hermes:

```sh
nemoclaw osh -- sandbox exec -n SANDBOX --no-tty -- \
  env HERMES_HOME=/sandbox/artifacts/.fabric/state/nvidia.fabric.hermes/AGENT \
  /opt/fabric/bin/hermes mcp test docs
```

Expect `Tools discovered`, followed by each tool's name and description.

The variables select the configuration that Fabric wrote for the agent.
Without `OPENCLAW_CONFIG_PATH`, OpenClaw reads its default configuration and can report that no MCP servers are configured.
A listed tool isn't necessarily callable: the network grant must also allow `tools/call` for it.

## Configuring Plugins

Set `harness.settings.plugins.bundled.entries` for shipped plugins and `external.paths` plus `external.entries` for prepared plugin folders.
The [plugins example](../../examples/features/plugins.yaml) shows both forms for OpenClaw and Hermes.
An external entry's key must match its manifest identity; a path alone doesn't enable it.
Each ID must appear in only one section.

| Harness | External folder prerequisites |
| --- | --- |
| OpenClaw | `openclaw.plugin.json`, built code, and `node_modules`, owned by the Gateway's Unix user (UID 10001 in NemoClaw images). |
| Hermes | `plugin.yaml` and plugin code, with Python dependencies already importable in the image. |

Prepare and label the volumes using [mounted-volume prerequisites](../build-deploy/state.md#keeping-agent-files-on-mounted-volumes).
Use absolute sandbox paths and grant the plugin's required filesystem and network access.
NemoClaw doesn't install plugin dependencies.
OpenClaw also supports native agent installation; Hermes requires prepared external folders instead.
For entry options and native installer behavior, see the pinned Fabric [OpenClaw plugins](https://github.com/NVIDIA/NeMo-Fabric/blob/d7416dba6d6e2c85b25a8b5da8144ab4e22396bc/docs/integrations/harness/openclaw/openclaw.mdx#plugins) and [Hermes plugins](https://github.com/NVIDIA/NeMo-Fabric/blob/d7416dba6d6e2c85b25a8b5da8144ab4e22396bc/docs/integrations/harness/hermes/hermes.mdx#plugins) guides.

## Web Search

A search API is a [key-authenticated API](#key-authenticated-apis) whose rules admit only the provider's search requests.
Declare it and attach it to each agent that searches:

```yaml
agent:
  name: researcher
  integrations:
    search:
      kind: api
      endpoints: [https://api.search.brave.com]
      credential:
        env: BRAVE_API_KEY
      sandboxEnv: BRAVE_API_KEY
      authStyle: header
      headerName: X-Subscription-Token
      rules:
        - allow: {method: GET, path: /res/v1/web/search}
```

The [web search example](../../examples/features/web-search.yaml) shows two agents sharing one definition.
Set the referenced variable on the applying host through your secret-management mechanism.
NemoClaw registers the search API as an [`openshell_api`](../reference/provider.md#api-credentials) credential: a workspace-scoped provider profile and credential-bearing provider in OpenShell.
The sandbox receives a placeholder in the `sandboxEnv` variable, and OpenShell substitutes the real key in the requests the rules admit.
Set `sandboxEnv` to the variable the harness's search plugin reads.
OpenClaw's Brave plugin reads `BRAVE_API_KEY`, and Hermes's Brave plugin reads only `BRAVE_SEARCH_API_KEY`, so a Hermes agent searches with Brave only when the definition sets it:

```yaml
    search:
      kind: api
      endpoints: [https://api.search.brave.com]
      credential:
        env: BRAVE_API_KEY
      sandboxEnv: BRAVE_SEARCH_API_KEY
      authStyle: header
      headerName: X-Subscription-Token
      rules:
        - allow: {method: GET, path: /res/v1/web/search}
```

Both harnesses' Tavily plugins read `TAVILY_API_KEY`, and Tavily takes the key as a bearer token, the default.
To run the web search example with Tavily, set `TAVILY_API_KEY` on the applying host and replace the example's search definition with:

```yaml
    search:
      kind: api
      endpoints: [https://api.tavily.com]
      credential:
        env: TAVILY_API_KEY
      sandboxEnv: TAVILY_API_KEY
      rules:
        - allow: {method: POST, path: /search}
        - allow: {method: POST, path: /extract}
```

Hermes selects the search backend from the variable it finds, so neither provider needs a Hermes backend setting.

NemoClaw Agent Configs v0.1.1 and earlier declared search with `kind: webSearch`, which no longer parses.
Rewrite each such definition as one of the search APIs above.
The CLI bundle that created a deployment keeps managing it; to move the deployment to this release, destroy it with that bundle and apply the rewritten YAML.

Exported YAML and OpenTofu state retain the host reference, not its value.
Destroy removes the owned provider and profile without revoking the upstream key.
Apply registers a new value behind an unchanged reference and replaces the sandboxes that use the search; see [rotating credentials](../security/credential-rotation.md).
Follow [credential retirement](../security/security.md#credentials-and-authentication) when replacing or revoking the key.

These rules admit only the search requests the harness's executables make: Brave's `GET /res/v1/web/search`, or Tavily's `POST /search` and `POST /extract`.
The grant follows the executable, not the tool: any process that runs one of the harness's executables, such as a script run with the Hermes image's Python, can send an admitted request with the key.
To use Hermes's `web_extract` tool with Tavily, add OpenShell's proxy DNS range to the Hermes adapter settings:

```yaml
harness:
  kind: nvidia.fabric.hermes
  settings:
    security:
      fake_ip_ranges: ["198.18.0.0/15"]
```

Hermes recognizes those placeholder addresses as belonging to OpenShell. OpenShell still enforces destination policy, and Hermes still blocks protected addresses such as loopback and cloud metadata.
Unused definitions create no resources or credentials.

OpenShell supplies the credential and the network grant.
The agent's own tools make the search requests.
NemoClaw doesn't configure harness-native search: Hermes selects a search backend on its own, and an OpenClaw agent loads a search plugin from a prepared volume, as [searching with OpenClaw](#searching-with-openclaw) describes.
The [search API tests](../../crates/nemoclaw-sdk/tests/web_search.rs) cover grants, credentials, and authored scope.
Native tool behavior, account quota, and live search results require separate qualification ([#12641](https://github.com/NVIDIA/NemoClaw/issues/12641)).

### Choosing Among Several Search Keys

An agent can attach both search APIs, and each one puts its key in the sandbox.
The harness, not NemoClaw, chooses which provider a search uses:

- Hermes takes the first backend whose key it finds, in its [own order](https://github.com/NousResearch/hermes-agent/blob/b200f5bc60e31588ba2cb60e288029c4a54ba5fa/tools/web_tools.py#L118-L138): Tavily comes first, and Brave comes after Perplexity, Exa, Parallel, Keenable, Firecrawl, and SearXNG.
  Hermes's `web.backend` setting would choose one, but the Fabric Hermes adapter does not accept it, so attach only the search API that the agent should use.
- OpenClaw takes the first provider whose key it finds, Brave before Tavily, as [searching with OpenClaw](#searching-with-openclaw) describes.

### Searching With OpenClaw

OpenClaw publishes its Brave and Tavily search plugins apart from OpenClaw, and the OpenClaw image doesn't carry them.
Prepare them on a volume, mount it in the sandbox, and load the provider's plugin through the harness's external plugin settings, as [Configuring Plugins](#configuring-plugins) describes for any plugin.
The [OpenClaw web search example](../../examples/features/web-search-openclaw.yaml) shows the whole deployment with a managed Docker gateway.
On Docker:

1. Run `nemoclaw plan` with the deployment YAML and note the OpenShell workspace it reports.
2. Create the volume with the approval labels for that workspace:

   ```sh
   docker volume create \
     --label openshell.ai/sandbox-attachable=true \
     --label openshell.ai/sandbox-attachable-workspace=WORKSPACE \
     openclaw-search-plugins
   ```

3. Fill it from the OpenClaw image the sandbox runs.
   A plugin release requires the OpenClaw release it was built for or a later one, so the command reads the image's OpenClaw version and packs both plugins at that version; npm checks each package against the registry's checksum:

   ```sh
   docker run --rm --user 0 --entrypoint /bin/sh -v openclaw-search-plugins:/plugins IMAGE -c '
     set -e
     version=$(openclaw --version | cut -d" " -f2)
     cd /tmp
     npm pack --silent "@openclaw/brave-plugin@$version" "@openclaw/tavily-plugin@$version"
     for plugin in brave tavily; do
       mkdir -p "/plugins/$plugin"
       tar -xzf "openclaw-$plugin-plugin-$version.tgz" -C "/plugins/$plugin" --strip-components=1 --no-same-owner
     done
     chmod -R u=rwX,go=rX /plugins'
   ```

   OpenClaw refuses a plugin folder that another user owns or that anyone can write, and these root-owned folders are neither.
   Fill the volume again when you move the sandbox to an image with another OpenClaw release.
4. Allow driver configuration on the gateway, mount the volume read-only, and load the provider's plugin beside the agent's search definition:

   ```yaml
   sandboxes:
     researcher:
       driverConfig:
         docker:
           mounts:
             - type: volume
               source: openclaw-search-plugins
               target: /sandbox/plugins
               read_only: true
       harness:
         kind: nvidia.fabric.openclaw
         settings:
           plugins:
             external:
               paths: [/sandbox/plugins/brave]
               entries:
                 brave: {enabled: true}
   ```

   A managed gateway takes `allow_driver_config: true`, as the example sets it; an external gateway's administrator enables it, as [mounted volumes](../build-deploy/state.md#keeping-agent-files-on-mounted-volumes) describes, along with Podman and Kubernetes storage.
5. Set the search key's variable on the applying host and apply.

To search with Tavily, load `/sandbox/plugins/tavily` under the `tavily` entry, and attach the Tavily search API from [Web Search](#web-search).
The plugins read the provider's own variable, `BRAVE_API_KEY` or `TAVILY_API_KEY`, so each definition sets `sandboxEnv` to it.
The OpenClaw image's harness executables are Node.js and the Python that runs Fabric's adapter, so a script run with either can send an admitted search request with the key.
The agent doesn't start when an enabled plugin doesn't load, such as after a mistyped path or entry, or with a plugin built for a later OpenClaw.
OpenClaw logs that it can't verify where each plugin came from, because no OpenClaw installation record names its folder; the plugin still loads.
An [explicit policy](../security/sandbox-network.md#choosing-a-policy) replaces the image's defaults, so its `filesystem_policy` must allow reading the mount.

The harness settings don't choose the provider.
Fabric's OpenClaw adapter doesn't accept OpenClaw's `tools.web.search.provider` ([#15315](https://github.com/NVIDIA/NemoClaw/issues/15315)), so OpenClaw searches with the first provider whose key it finds, in its [own order](https://github.com/openclaw/openclaw/blob/4325eea797d92cc7782964e0c4a6f1c48a9b0ab0/docs/tools/web.md#auto-detection).
Brave comes first, and Gemini, xAI, and MiniMax, whose plugins ship with OpenClaw, come before Tavily.
A Tavily agent that also holds `GEMINI_API_KEY`, `XAI_API_KEY`, or a MiniMax key, such as through an `api` integration's `sandboxEnv`, tries that provider first and falls back to Tavily only when that provider fails, such as when no grant admits it.
The Brave plugin's `llm-context` mode calls `/res/v1/llm/context`, which the Brave rules in [Web Search](#web-search) don't admit; keep its default `web` mode.

### Verifying a Search

Apply sends no search request, so a successful apply does not show that the agent can search.
After apply, send a prompt that asks for a search, as [Running One Agent Request](#running-one-agent-request) describes.
Hermes and OpenClaw both name their search tool `web_search`:

```sh
(umask 077; set -C; printf '%s\n' '"Use the web_search tool to find the Brave Search API documentation. Reply with the URL from the search result."' |
  nemoclaw osh -- sandbox exec -n SANDBOX --no-tty -- fabric-agent-ctl invoke --agent NAME --runtime-id ID --input - > search.json)
```

Each search can incur charges with the search provider, and an agent can search several times for one prompt.
Then read the sandbox's network decisions for the search hosts:

```sh
nemoclaw osh -- logs SANDBOX --source sandbox -n 200 | grep -E 'api.search.brave.com|api.tavily.com'
```

A search that the harness sent with the gateway-held key appears as an allowed request under the policy of the search API's registration, named `_provider_` followed by the definition's name and the image's scope, such as `_provider_search_` for a definition named `search`:

```output
[1797350749.397] [sandbox] [OCSF ] [ocsf] HTTP:GET [INFO] ALLOWED GET https://api.search.brave.com/res/v1/web/search [policy:_provider_search_cfadf9f4c16d engine:l7] [http_event_kind:decision request_sequence:1]
[1797350754.182] [sandbox] [OCSF ] [ocsf] HTTP:POST [INFO] ALLOWED POST https://api.tavily.com/search [policy:_provider_tavily_cfadf9f4c16d engine:l7] [http_event_kind:decision request_sequence:1]
```

OpenShell denies and logs other uses of the key.
A request with another path or method appears as `DENIED` with `not permitted by policy`, and a connection from an executable outside the harness appears as `NET:OPEN [MED] DENIED` with `transparent_tcp_policy_denied`.
A sandbox whose agent does not attach the definition receives no placeholder and no grant, and its connections to the search host are denied as `not allowed by any policy`.
Sandbox logs can contain prompts and responses; review them before sharing.

If no line names the provider's host, the harness did not call it.
Check which variable the sandbox received:

```sh
nemoclaw osh -- sandbox exec -n SANDBOX --no-tty -- env | cut -d= -f1 | grep -E 'BRAVE|TAVILY'
```

A Hermes sandbox needs `BRAVE_SEARCH_API_KEY` for Brave or `TAVILY_API_KEY` for Tavily.
With only `BRAVE_API_KEY`, Hermes tries its other web search backends, and the sandbox's network policy can deny them.
An OpenClaw sandbox needs `BRAVE_API_KEY` for Brave or `TAVILY_API_KEY` for Tavily, and the provider's plugin loaded.

## Pi Model Selection

The [Pi example](../../examples/agents/fabric-pi.yaml) selects a model by name.
For a model Pi doesn't ship, which includes every model served through OpenShell's inference gateway, Pi needs the model's API, context window, and output limit.
With the pinned Fabric, Pi also fails a request with `pi_model_error` unless `input` and `cost` are set, although Fabric's schema lists them as optional:

```yaml
overrides:
  model: qwen3:4b
  maxTokens: 4096
  extensions:
    context_window: 32768
    input: ["text"]
    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}
```

NemoClaw sends the provider's API to any adapter whose Fabric descriptor declares a model `api`.
Set it in `extensions` only to override that.
`extensions` holds the model fields the selected adapter declares, and Fabric validates them.
`extensions` can't set a field the deployment already sets.
The SDK preserves each named route plus the `default` role.

Any model or settings update replaces the agent and its sandbox, deleting its writable layer and in-memory conversation.
Use [mounted agent-data volumes](../build-deploy/state.md#keeping-agent-files-on-mounted-volumes) for files that must survive.
Retained files don't by themselves resume a native conversation.

## Runtime Lifecycle

Build the selected agent image with its installed Fabric metadata using the [image procedure](../build-deploy/build.md#building-agent-images).
Use an immutable image reference available to the sandbox compute daemon.
Deployment identity and ownership checks protect provider registrations and retained storage.

Fabric validates public Fabric configuration when the runtime starts.
Apply starts the agent after OpenTofu establishes the required dependencies.
A configuration change replaces the agent's sandbox rather than starting another runtime inside it.
Removing `fabric_agent` stops the runtime.
Unchanged configuration doesn't request inference or restart the runtime.
The host reports its active runtime identity and remembered public configuration.
This observation isn't a native filesystem audit or proof of successful inference.

Export checks owned resource bindings and the observed public configuration against retained intent.
Unknown, missing, or conflicting observations preserve state for inspection.
Destroy removes owned deployment resources according to their retention policy.
It doesn't revoke external provider credentials.
Keep the matching bundle and state for teardown of older deployments instead of adopting them implicitly.

## Additional Agent Integrations

Fabric's MCP, workflow, telemetry, and adapter settings remain available through the agent's and the harness's sections and `harness.settings`, subject to Fabric's schemas.
NemoClaw doesn't provision every external service named by those objects.
Declare required deployment egress and credentials explicitly and follow the owner's lifecycle instructions.
Configuration acceptance is distinct from native behavior, external service availability, and live qualification.
