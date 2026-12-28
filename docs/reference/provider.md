<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# OpenTofu Provider Reference

The native bundle includes the NemoClaw, NVIDIA OpenShell, NVIDIA NeMo Fabric, Docker, and Helm OpenTofu providers.
The SDK compiles desired-state YAML into resource graphs and runs bundled OpenTofu.
OpenShell manages workspaces, provider registrations and profiles, and sandboxes through a gateway's API.
Fabric starts and stops the one agent runtime in each sandbox through Fabric's `fabric-agent-ctl`, through the same gateway.
Docker manages disposable service compute and Docker gateway processes.
Helm installs the managed Kubernetes gateway chart.
OpenShell installs Podman gateway processes, Kubernetes gateway prerequisites, initialization, and retained gateway bridges.
NemoClaw manages durable data bindings for inference services.
Use [the SDK](sdk.md) or [CLI](cli.md) for the documented deployment workflow.
To run the providers from your own OpenTofu configuration instead, refer to [Using the Providers From Your Own OpenTofu Project](../build-deploy/opentofu-project.md).

## Resource and State Ownership

These ownership facts explain what each provider records and why an operation can refuse a change. For recovery and retention steps, refer to [Using Desired State](../build-deploy/usage.md#updates-and-recovery) and [Locating and Preserving Deployment State](../build-deploy/state.md).

OpenTofu owns graph execution and resource state.
The SDK retains desired intent, validates plans, and reports provider observations.
The OpenShell, Fabric, vLLM, and Ollama providers verify durable data and credential identity.
The Docker and Helm providers reconcile their native resource state.
The SDK refuses state that an earlier release wrote with the NemoClaw provider's OpenShell or Fabric types, before reading or changing it.
Keep that state directory and use the release that wrote it.

Before planning, the SDK checks configuration, locks state, and validates retained intent and local bindings.
OpenTofu refresh and provider planning perform environmental checks.
The SDK does not run a separate environmental preflight.
The SDK then checks the saved plan against its deployment scope, retained bindings, and recovery rules before authorizing changes.
Docker gateway, inference, and proxy containers can be recreated or replaced while their independent storage bindings remain unchanged.
Podman gateways retain their stronger process identity checks.
OpenTofu selects their replacement without an SDK requirement that the desired process specification changed.
The compiled graph orders the gateway after protected storage.
The SDK requires its independent storage binding, and the provider rechecks storage and process identity before replacement.
Docker gateway storage independently binds signing and encryption keys.
Its verified volume mounts at `/data` inside the gateway container through OpenTofu.
Planning a new OpenShell object reaches no gateway, so the gateway and the objects it serves are planned together.
Refreshing an existing object needs its gateway running.

The generated graphs manage these objects and observations:

| Owner | Managed Objects and Observations |
|---|---|
| OpenShell provider | Workspace, provider registration, provider profile, and sandbox |
| OpenShell provider data source | Gateway version, compute drivers, and managed Docker gateway readiness |
| Fabric provider | Fabric runtime configuration |
| Fabric provider data source | Fabric image capabilities and sandbox completion |
| OpenShell provider | Podman gateway process (`openshell_podman_gateway`), plus gateway storage, initialization, and retained bridge (`openshell_gateway_storage`) |
| vLLM provider | Retained vLLM credentials (`vllm_credential_storage`) |
| Ollama provider | Retained Ollama proxy credentials (`ollama_proxy_credential_storage`) |
| vLLM and Ollama provider data sources | Runtime contracts, service or proxy readiness, and the upstream model digest behind an Ollama proxy (`ollama_model`) |
| OpenShell provider | Kubernetes namespace and encryption key (`openshell_kubernetes_storage`), development issuer (`openshell_kubernetes_auth`), and gateway readiness (`openshell_kubernetes_gateway`) |
| Host provider data source | Engine facts and advertised hardware (`host_engine`) |
| Host provider data source | Managed vLLM and Ollama image platform and labels (`host_image`) |
| Host provider data source | Application container health (`host_container_health`) |
| Docker provider | Docker gateway, inference, proxy, and application containers, plus model-cache and application volumes, service-owned networks, and acquired images |
| Docker provider data source | Local images selected with `imagePullPolicy: Never` |
| Helm provider | The managed Kubernetes gateway's OpenShell chart release (`helm_release.gateway`) |

Every provider type has a [lifecycle test](../../internal-docs/contributing/integration-tests.md) that plans hand-written HCL through pinned OpenTofu without SDK orchestration.
These tests do not qualify a complete standalone deployment workflow.
Do not edit SDK-generated graphs or share a deployment state directory between independently managed workflows.

### Gateway Profile Format Upgrade

The OpenShell 0.1.3 integration stores provider-profile metadata in separate annotations.
Gateway profiles created by earlier bundles used one `nemoclaw.nvidia.com/profile-v1` annotation.
The current provider cannot read that format and reports an identity mismatch during plan, apply, or destroy.
There is no automatic migration.
This gateway-side format break is separate from the provider-type change described previously.

## Provider Catalog

Look up the bundled provider addresses and types in the following table. For deployment tasks, use the [desired-state guide](../build-deploy/usage.md) rather than editing a generated graph.

The bundle pins these providers:

| Provider | Source Address | Version |
|---|---|---|
| OpenShell | `nvidia.github.io/nemoclaw/openshell` | Source-derived, matching the bundle |
| Fabric | `nvidia.github.io/nemoclaw/fabric` | Source-derived, matching the bundle |
| vLLM | `nvidia.github.io/nemoclaw/vllm` | Source-derived, matching the bundle |
| Ollama | `nvidia.github.io/nemoclaw/ollama` | Source-derived, matching the bundle |
| Host | `nvidia.github.io/nemoclaw/host` | Source-derived, matching the bundle |
| Docker | `registry.opentofu.org/kreuzwerker/docker` | 4.7.0 |
| Helm | `registry.opentofu.org/hashicorp/helm` | 3.3.0 |

None of them exposes ephemeral resources or provider functions.

The NemoClaw providers' addresses are under `nvidia.github.io/nemoclaw`.
The registry behind that address isn't published: the CLI installs every provider only from the bundle's filesystem mirror, and [your own OpenTofu project](../build-deploy/opentofu-project.md#installing-the-providers-from-a-bundle) must install the NemoClaw providers the same way.

### OpenShell Resources and Data Sources

The OpenShell types manage gateway-scoped resources and observe gateway capabilities:

| Type | Manages or Observes |
|---|---|
| `openshell_workspace` | Workspace |
| `openshell_inference` | [An inference server's provider and its profile](#inference-providers) |
| `openshell_api` | [Credentials for another API and its profile](#api-credentials) |
| `openshell_sandbox` | Sandbox |
| `openshell_gateway` data source | [Gateway version and compute drivers](#gateway-capabilities) |

The `openshell` provider takes only `destroy`, which permits deleting sandboxes and workspaces during explicit teardown.
Each object names the gateway that holds it with `gateway`, the `ref` of `data.openshell_gateway`.
That data source takes the gateway `endpoint`, the `credential_env` variable holding its bearer credential, and the `tls_ca_env` variable naming the CA file that verifies the gateway.
For mutual TLS, it also takes the `tls_certificate_env` and `tls_key_env` variables, set together, naming a client certificate and key.
Its `ref` carries those names, never their values.
For a managed Kubernetes or OpenShift gateway, it takes `kubernetes`, the gateway's specification as JSON, instead of `endpoint` and the credential and TLS variables.
The specification's `settings` hold the gateway's `target`, as in [the Kubernetes HCL example](../../examples/platforms/kubernetes/hosted-inference/hosted-nvidia.tf).
With `kubeconfig`, each provider opens a port forward on a free loopback port and keeps it open while OpenTofu runs.
Without `kubeconfig`, the provider uses the pod's service account for Kubernetes API calls and connects to `https://<release>.<namespace>.svc:8080` without `pods/portforward`.
The [pod](../build-deploy/kubernetes.md#running-nemoclaw-in-a-pod) needs DNS and network access to the gateway Service on port 8080.
A literal object of the same shape, with `type = "openshell_gateway"`, also works where no data source is read, such as an SDK teardown graph.
Objects keep their gateway connection in state, so refresh and removal reach the same gateway without provider configuration.
Credential and TLS references update in place.
A different endpoint is a different gateway, so it replaces reconstructible objects, sandboxes included, and the retained workspace refuses it.
These schemas are version 2.
State from an earlier provider is rejected rather than upgraded.
When a registration names a managed vLLM or Ollama proxy credential, the provider reads the key from the owning container during apply, so the key never enters OpenTofu state.

Each OpenShell resource exports a computed `ref` object identifying it: its `type`, `name`, `owner`, `generation`, and `id`, plus `workspace` for objects inside a workspace.
Objects name each other by `ref`, never by separate name strings:

- Inference and API credential resources and sandboxes take `workspace = openshell_workspace.<label>.ref`.
- A sandbox takes `providers`, a list of registration refs.

A consumer checks the ref's `type` and rejects a ref of another type.
It keeps only the ref attributes it uses, so a ref can be fully known during planning before the referenced object's ID exists.
Changing a referenced object's name or replacing it replaces its consumers, subject to the following replacement protections.

Other inputs are typed too:

- `openshell_sandbox` takes a `policy` block.
  The block's attributes and blocks follow the sandbox policy model with snake_case names: an optional `explicit` policy, whose named network rules are labeled blocks, and `managed` deployment grants, a list of blocks with unique `name`s.
  Because grants are unlabeled, a `dynamic "managed"` block can generate them in a sandbox that uses `for_each`. OpenTofu requires the labels of dynamic blocks to be known when it validates, before `each.key` is.
  A matcher that is either a glob or alternatives sets `value` for the glob, or `any` for the alternatives.
  Changing network rules, middleware bindings, or grants updates the sandbox in place, as `openshell policy set` does: the sandbox keeps its files and agent, and connections it opened under the previous rules close.
  OpenShell applies filesystem, Landlock, and process settings only when a sandbox starts, so changing them replaces the sandbox, as does any change to a policy APF governs.
  Plan checks the policy, merged with the launch's policy and managed grants as creation merges them, with OpenShell's pinned policy validator, and names the block that holds it and the reason it fails.
- `openshell_sandbox`'s `providers` takes the `ref` of a registration, of type `openshell_provider`, from `openshell_inference` or `openshell_api`. Each ref names the OpenShell registration it attaches in `registration`.
  OpenShell attaches at most 32 to one sandbox, so plan rejects a sandbox with more.
- `launch_json` is a JSON-encoded launch: the command, environment, and metadata to start the sandbox, the policy used when no explicit policy is authored, and the executables that managed endpoint grants naming none allow.
  OpenShell merges that policy with the authored `policy` block and managed grants, and records the launch with the sandbox. It does not depend on the agent runtime that produced the launch.
  `fabric_harnesses` returns `launch_json` for its configured agent, and Fabric reads its agent name and runtime binding back from the launch metadata.
- `openshell_sandbox`'s optional `driver_config` is OpenShell's per-driver sandbox configuration (`SandboxTemplate.driver_config`) as JSON text, usually from `jsonencode()`, keyed by driver, such as volume mounts.
  It is passed through unchanged, so OpenShell's defaults apply. Refer to OpenShell's [driver configuration and mounts](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/how-it-works/sandboxes/runtimes.mdx).
  The gateway accepts it only when its driver allows driver configuration, which OpenShell disables by default, NemoClaw-installed gateways included.
  It is part of the sandbox's immutable specification: changing it, or a different configuration observed on the gateway, replaces the sandbox, as for the image. Refer to [change paths](../build-deploy/usage.md#choosing-the-change-path).
- `openshell_sandbox`'s optional `service` blocks are OpenShell's sandbox service exposures: `name`, `target_port`, and optional `authorization_mode` (`STRIP` or `BEARER_PASSTHROUGH`).
  A new sandbox's creation request carries them unchanged, so OpenShell's defaults apply: an omitted mode is `STRIP`, and an empty name is the unnamed endpoint.
  Adding, changing, or removing a block updates the sandbox in place, as `openshell service expose` and `openshell service delete` do. So does a declared endpoint observed differently on the gateway. Endpoints under other names stay as they are.
- The computed `policy_hash` is the hash OpenShell reports for the sandbox's loaded policy, including paths OpenShell adds itself. It is recorded when the policy first loads with every declared rule intact. A different hash later is drift.
  Creating a sandbox waits, within the 120-second startup deadline, for it to load its policy, so a policy changed after the first apply is drift. A sandbox that has not loaded one by then, one that exited, and one whose configuration OpenShell rejected are recorded without a hash, and the next apply that finds the policy loaded records it.
  A plan that changes the network rules leaves the hash unknown. The update sends the declared rules with the loaded policy's filesystem paths, OpenShell's own included, and waits the same way for the sandbox to load them. If the sandbox fails to load the new policy, the update restores the previous one and fails.
  A hash that changed together with the policy input the sandbox records, as after an update whose reply was lost, is recorded rather than reported as drift.
- The computed `exited` and `stopped` attributes record why OpenShell reports that the sandbox is not running: its phase, reason code, and main-process exit code, or `unknown`.
  A sandbox that recorded a `policy_hash` and was stopped without a main-process exit code, as after its Kubernetes Pod was deleted or evicted or after `openshell sandbox stop`, records it in `stopped`, and the plan updates the sandbox: the update stops and starts it, which keeps its ID. Any other records it in `exited`, and the plan replaces the sandbox.
  A sandbox that does not load its policy again after the restart is recorded without a hash, so the next plan replaces it.
- The computed `service_urls` maps each service name to the URL the gateway reports for it, such as `openshell_sandbox.researcher.service_urls["research"]`. A service the gateway reports without a URL has no entry. A plan that changes the `service` blocks leaves it unknown until apply.
- `openshell_sandbox` requires `owner`, the owner of its workspace, such as `openshell_workspace.example.owner`; plan rejects a sandbox without it.
  The other resources' `owner` and `generation`, and the sandbox's `generation`, are optional. When omitted, the provider generates them during apply and keeps them in state. A create that OpenShell never confirms then has the lost-reply limit described for [credential storage](#vllm-and-ollama-types).
  Inference and API credential resources take their workspace's owner from its `ref`.

```hcl
resource "openshell_sandbox" "assistant" {
  gateway      = data.openshell_gateway.current.ref
  workspace    = openshell_workspace.example.ref
  name         = "assistant"
  owner        = openshell_workspace.example.owner
  image        = var.image
  launch_json  = data.fabric_harnesses.assistant.launch_json
  providers    = [openshell_inference.local.ref]
  service {
    name        = "research"
    target_port = 8080
  }
  policy {
    explicit {
      version = 1
      network_policies "docs" {
        name = "docs"
        endpoints {
          host = "docs.example.com"
          port = 443
        }
        binaries {
          path = "/usr/bin/curl"
        }
      }
    }
  }
}
```

#### Inference Providers

`openshell_inference` registers an inference server with OpenShell, together with the provider profile sandboxes use to reach it.
It takes:

- `workspace`, a workspace `ref`. The objects belong to the workspace's owner, so the resource takes no `owner`.
- `name`, the registration's name. The profile is named `nemoclaw-inference-<name>`.
- `server`, an `inference_server` object: the `ref` of a readiness read (`vllm_readiness`, `ollama_readiness`, or `ollama_proxy_readiness`), or, for a server NemoClaw does not run, a literal object with the same fields. It supplies the endpoint and the variable or source of the credential. The provider reads a key during apply, so the key never enters OpenTofu state.
- `api`: `openai-completions`, `openai-responses`, or `anthropic-messages`.
- `binaries`, the executables allowed to call the server.
- Optional `cluster_source`, which the profile uses to resolve the server's cluster addresses.

Plans reject a missing `server` or `binaries`.
The schema lists them as optional so that when one of the two OpenShell objects disappears, the next plan shows drift.
A rotated credential reference, or a new value behind the same `credential_env`, updates the registration in place, as [credential digests](#credential-digests) describes. Adding or removing authentication, or any other change, replaces the resource, and removal deletes both objects.
A sandbox that attaches it also needs a policy that allows traffic to the server's endpoint.
Its `ref` has type `openshell_provider`, so sandboxes take it in `providers`.
Generated graphs register each selected inference provider this way, passing a literal `inference_server` object built from the provider definition rather than a readiness read's `ref`.
By design, they do not check external servers ([#13256](https://github.com/NVIDIA/NemoClaw/issues/13256)).

```hcl
resource "openshell_inference" "nemotron" {
  gateway   = data.openshell_gateway.current.ref
  workspace = openshell_workspace.example.ref
  name      = "nemotron"
  server    = data.ollama_readiness.nemotron.ref
  api       = "openai-completions"
  binaries  = ["/usr/local/bin/pi"]
}
```

#### API Credentials

Use `openshell_api` when a sandbox needs to authenticate to an API other than inference, such as a search API or a booking service over HTTP MCP.
It owns an OpenShell profile and registration.
Attach its `ref` to the sandbox's `providers`.
The profile grants each of its `endpoints` to the named executables, and OpenShell replaces the placeholder only at those hosts, ports and paths.
List several URLs when one key serves several hosts or path subtrees, such as an API whose services sit on different hosts.

Set the credential in the environment of the process running OpenTofu, then name that variable in `credential_env`:

```hcl
resource "openshell_api" "booking" {
  gateway        = data.openshell_gateway.example.ref
  workspace      = openshell_workspace.example.ref
  name           = "booking"
  endpoints      = ["https://booking.example.com/mcp"]
  credential_env = "BOOKING_API_KEY"
  binaries       = ["/usr/bin/curl"]
}

# In openshell_sandbox.buyer:
# providers = [openshell_api.booking.ref]
```

`auth_style` defaults to `bearer`, using `Authorization` unless `header_name` overrides it.
For an API key sent without the Bearer prefix, set `auth_style = "header"` and `header_name = "X-API-Key"`.
For an API that takes the key in the request path, set `path_template` to an absolute path that holds `{credential}` once, without a query or fragment.
With `auth_style = "path"`, OpenShell replaces the placeholder only in a request path that matches the template exactly.
With `auth_style = "path_subtree"`, it also replaces the placeholder in paths beneath the template, so one placeholder serves every method of an API such as Telegram's Bot API:

```hcl
resource "openshell_api" "telegram" {
  gateway        = data.openshell_gateway.example.ref
  workspace      = openshell_workspace.example.ref
  name           = "telegram"
  endpoints      = ["https://api.telegram.org"]
  credential_env = "TELEGRAM_BOT_TOKEN"
  sandbox_env    = "TELEGRAM_BOT_TOKEN"
  auth_style     = "path_subtree"
  path_template  = "/bot{credential}"
  binaries       = ["/usr/bin/curl"]
}
```

Query parameters, OAuth and refresh flows are not supported by this resource.
Endpoints must use HTTP(S) or WSS without embedded credentials, queries, fragments or globs.
By default, the profile grants full REST access to each endpoint's path subtree.
A `wss://` endpoint instead grants WebSocket connections to its path subtree, and OpenShell also replaces the placeholder in the client's text messages.
OpenShell closes such a connection when the client sends a binary message, which it can't inspect for the key.
To restrict a REST API to specific requests, declare a `rest` block with one or more `rules` blocks on `openshell_api`, each an `allow` block that matches a `method`, a `path` glob, or both. The resource then takes exactly one URL in `endpoints`, naming only a scheme, host and port, and OpenShell admits only the matching requests to it. OpenShell validates the rules, and a plan fails on rules it would reject:

```hcl
resource "openshell_api" "search" {
  gateway        = data.openshell_gateway.example.ref
  workspace      = openshell_workspace.example.ref
  name           = "search"
  endpoints      = ["https://api.search.brave.com"]
  credential_env = "BRAVE_API_KEY"
  auth_style     = "header"
  header_name    = "X-Subscription-Token"
  sandbox_env    = "BRAVE_API_KEY"
  binaries       = ["/usr/bin/curl"]
  rest {
    rules {
      allow {
        method = "GET"
        path   = "/res/v1/web/search"
      }
    }
  }
}
```

To restrict an MCP endpoint to specific methods and tools, declare an `mcp` block with one or more `rules` blocks on `openshell_api`, which then takes exactly one URL in `endpoints`. OpenShell enforces those rules on the exact URL path with its default MCP protocol revision.
Use a canonical path such as `/mcp` or `/mcp/`. Paths with repeated slashes, path parameters, `^`, or `|` are rejected.
Include the server's initialization and tool discovery methods and the allowed `tools/call` selectors. Use the profile as the only grant for that endpoint, because a broader matching grant can allow additional requests.
Each tool rule can use one selector, either `allow.tool` or `allow.params.name`.
A resource sets at most one of `rest` and `mcp`, and neither when APF serves its profile, because APF's profile sets the endpoint's rules.
If the gateway defines a global policy, that policy controls authorization.
Refer to the [HCL travel team](https://github.com/NVIDIA/NemoClaw/tree/v1/examples/features/travel-team/hcl) for the rules and Hermes header configuration.
A literal IP grants only that address.
A DNS name receives no private-network grant.
`binaries` must list the absolute paths of the callers allowed to use the credential.

During apply, the provider resolves the [credential reference](#credential-digests) and sends the value to OpenShell's credential store.
OpenTofu state and the exported `ref` contain the variable name and a [digest](#credential-digests) of the value, never the value itself.
OpenShell projects a credential placeholder into `NEMOCLAW_API_BOOKING_KEY` for `name = "booking"`.
The agent does not receive the stored credential value.
Set `sandbox_env` to project it under another name, such as a variable the sandbox's tools already read.
OpenShell rejects a sandbox whose attached registrations put keys in the same variable.
Give each a different `sandbox_env`, or list every URL that shares a key in one resource's `endpoints`.
The registration is named `booking` and its profile `nemoclaw-api-booking`.

Changing `credential_env` updates the stored credential in place on the next apply, retaining the registration and attached sandbox.
A new value behind the same host variable updates the registration in place, as [credential digests](#credential-digests) describes.
Credential propagation to an already-running client has not been qualified.
Plan reads the credential only to check it against the digest.
A missing profile is recreated in place.
A missing registration replaces the reconstructible pair without replacing its sandbox.
Foreign ownership or an incomplete observation stops planning.

To remove the credential, first detach or explicitly remove sandboxes using its registration, then remove the API resource and apply.
Removal deletes the registration and its owned profile.
It does not unset the host variable or revoke the key at the API service.
Endpoint, REST or MCP policy, authentication and executable changes replace the pair. Arrange for attached sandboxes to detach or be replaced first.

#### Credential Digests

`openshell_inference` and `openshell_api` record `credential_digest`, an Argon2id digest of the credential value the registration holds, when they take that value from `credential_env`.
OpenShell can't report a registered value, so the provider records the digest when it registers the value, with a random salt and OWASP's minimum Argon2id parameters, and observations keep it.
The schema marks it sensitive, so plans hide it.
It is empty for a registration without a credential or with a `credential_source`.

For `credential_env = "NAME"`, the provider uses a nonempty `NAME` first, then the file that `NAME_FILE` names, following the [CLI's resolution rules](cli.md#credential-resolution).
If the resolved value doesn't match the digest, plan proposes an in-place update and leaves `credential_digest` unknown.
Apply records the digest of the value it sent, so if the file changes during registration, the next plan detects the new value.
If plan can't read the credential, it keeps the recorded digest and proposes no change for that value.
A changed `credential_env` also leaves the digest unknown.

The provider never replaces a sandbox for a new credential.
NemoClaw's deployment graph lists the digest of each registration a sandbox attaches in the sandbox's `lifecycle.replace_triggered_by`, so a new value, or a recreated registration, replaces that sandbox and its agent.

### OpenShell Gateway Installation

The `openshell` provider also installs gateways.
These types name the engine or cluster they use instead of taking a gateway `ref`, and the provider's `destroy` setting permits deleting gateways during explicit teardown.
It provides these gateway installation types:

| Type | Manages or Observes |
|---|---|
| `openshell_podman_gateway` | Podman gateway process |
| `openshell_gateway_storage` | Gateway storage, initialization, and retained bridge |
| `openshell_kubernetes_storage` | Kubernetes namespace and encryption key |
| `openshell_kubernetes_auth` | Kubernetes development token issuer |
| `openshell_kubernetes_gateway` | Kubernetes gateway StatefulSet identity and readiness |
| `openshell_docker_gateway_readiness` data source | [Managed Docker gateway process and health](#gateway-capabilities) |
| `openshell_docker_gateway_runtime` data source | Nothing: it [computes a Docker gateway's launch](#docker-gateway-launch) |
| `openshell_gateway_prerequisites` data source | [Whether an engine can host a managed gateway](#engine-and-fabric-discovery) |

`openshell_gateway_storage` and `openshell_podman_gateway` take the gateway's `name`, `compute_driver` (`docker` or `podman`), `engine`, `image`, and `network_cidr`, optional `owner` and `generation`, generated during apply when omitted and kept in state, and optional `image_pull_policy`:

- `name` is `nc-`, 16 lowercase hexadecimal characters, a hyphen, and a lowercase name.
- `engine` is a local engine's Unix socket or, on Windows, its named pipe, such as `npipe:////./pipe/docker_engine`. Podman requires its API service socket, or its machine's pipe or macOS socket.
- `image` must be the bundle's gateway image pin, which generated graphs supply. Documents do not name it.
- `network_cidr` is a private IPv4 `/24`.

`openshell_podman_gateway` also requires the gateway `endpoint`, an HTTP origin with an unprivileged loopback port.
`openshell_gateway_storage` requires `endpoint` for Podman and rejects it for Docker, whose gateway data does not depend on the listen port.
It returns the default container path `data_path` and the volume's absolute `mountpoint` on the engine host.
The Podman gateway's computed `storage_migration` is empty when sandbox storage is exposed at the engine host path.
For a gateway with the older container-only storage path, planning reports a reason and replaces the gateway container.
Apply the original configuration with its retained state directory to recover; replacement keeps the storage volume, bridge, signing identity, and credential encryption key.
The storage volume, bridge network, and initialization labels derive from `name`, `owner`, and the other settings, so changing any of them requires new storage.
Planning new storage, or a new Podman gateway, fails when another network on the engine overlaps `network_cidr`.
The deployment's own network, found by name and owner, does not count.

### Fabric Resource and Data Source

Fabric resource operations manage the agent runtime.
The data source inspects the image contract.
The Fabric provider has these types:

| Type | Manages or Observes |
|---|---|
| `fabric_agent` | The [agent a sandbox launches](#fabric-agents) and its Fabric configuration. |
| `fabric_harnesses` data source | [Fabric image catalog and compatibility](#engine-and-fabric-discovery). |
| `fabric_harness` data source | One harness in an image, selected by `adapter_id`: the `launch_json` that starts it for `agent_name`, and a `ref` naming the harness (`type`, `adapter_id`, `image`, and `catalog_json`, the image catalog's records for the adapter). Fails when the image installs no runtime for the adapter. |

The `fabric` provider also takes only `destroy`.
`fabric_agent` takes the same `gateway` ref as the sandbox it starts.
It also accepts `destroy`, but no Fabric type requires it: removing an agent stops it and leaves its sandbox.
It runs Fabric's `fabric-agent-ctl` in each sandbox through the gateway.
`fabric_harnesses` instead reads the container engine named on it.

#### Fabric Agents

`fabric_agent` starts the agent in a sandbox, through the `fabric-agent-ctl serve` process the sandbox runs.
It takes the sandbox as `sandbox = openshell_sandbox.<name>.ref`, the harness that sandbox launches as `harness = data.fabric_harness.<name>.ref`, and `gateway`.
`name` is the agent's name, Fabric's `metadata.name`, and optional `description` is `metadata.description`.
`settings` is the harness's `harness.settings`.
Every section of Fabric's agent configuration is an input with Fabric's name: `instructions`, `models`, `runtime`, `tools`, `skills`, `mcp`, `workflow`, `environment`, `discovery`, `relay`, and `telemetry`.
Their types come from Fabric's published configuration schema, with snake_case names.
Named objects, such as model roles, are labeled blocks: `models "default" { ... }`.
A value Fabric leaves open, such as `settings`, is JSON text.
Write it with `jsonencode`.
Fields an object accepts beyond those Fabric's schema declares, such as one an adapter documents for its models, go in that object's `extensions` attribute, also as JSON text.
Fabric requires a `runtime` section, so omitting `runtime` sends an empty one.

```hcl
resource "fabric_agent" "travel" {
  gateway = data.openshell_gateway.current.ref
  sandbox = openshell_sandbox.travel.ref
  harness = data.fabric_harness.pi.ref
  name    = "travel"

  instructions {
    system {
      content = file("instructions/travel.md")
      mode    = "replace"
    }
  }

  models "default" {
    provider    = "openai"
    model       = "nemotron"
    base_url    = "https://inference.local/v1"
    api_key_env = "NEMOCLAW_ANONYMOUS_API_KEY"
  }
}
```

Planning rejects a configuration Fabric cannot parse, naming the field but not its value.
Whether the harness accepts a configuration is Fabric's to decide, inside the sandbox when the agent starts: Pi, for example, replaces system instructions and cannot append to them, so asking it to append fails during apply ([#13319](https://github.com/NVIDIA/NemoClaw/issues/13319)).
After the sandbox is known, planning refuses a `name` or harness other than the agent and harness the sandbox launches.
Any change replaces the agent, and a changed agent needs a new sandbox, so planning refuses to replace an agent while its sandbox stays the same.
Replace the sandbox with the agent through a `terraform_data` holding the agent's configuration, as generated graphs do:

```hcl
resource "terraform_data" "assistant" {
  input = { model = var.model, instructions = var.instructions }
}

resource "openshell_sandbox" "assistant" {
  # ...
  lifecycle {
    replace_triggered_by = [terraform_data.assistant]
  }
}
```

Triggering on the `fabric_agent` itself would be a cycle, because the agent refers to its sandbox.
Keep the input to values known while planning: a value known only during apply, such as a read postponed to apply, replaces the sandbox on every apply.
Replacing a sandbox deletes its files and conversation history.
Keep data that must survive on a [mounted volume](../agents-inference/agents.md#skills-on-a-mounted-volume).

After a start fails with uncertain effects, creating the agent in that sandbox again fails with guidance to replace the sandbox: `tofu apply -replace=openshell_sandbox.<name>`.
After a start loses its reply, replace the sandbox the same way before creating the agent again: Fabric would start a second runtime beside one the lost start might have left ([NVIDIA/NeMo-Fabric#487](https://github.com/NVIDIA/NeMo-Fabric/issues/487)).
Creating an agent again after removing it starts a new runtime in the same sandbox.
Generated graphs need no such step: when a plan would create an agent in a sandbox that already exists, the SDK plans again with that sandbox replaced, and the plan shows it.

Starting an agent waits for its sandbox to be ready and for `fabric-agent-ctl serve` to answer.
An explicit `Rejected` OpenShell configuration admission stops the wait even while the sandbox is `Starting`.
The diagnostic names the sandbox and includes only recognized gateway reasons.
Unknown backend text becomes a fixed repair message.
Refer to [runtime policy rejection recovery](../security/sandbox-network.md#recovering-from-runtime-policy-rejection).

Refresh runs `fabric-agent-ctl check` for the recorded runtime and records the result in the computed `running`.
A runtime Fabric no longer has, one that fails its check, and one whose sandbox is not ready or does not serve its bridge count as stopped.
An adapter without health checks, or a probe that cannot finish, counts as running.
A check whose reply is cut off fails refresh as an incomplete observation.
A stopped runtime plans an update: apply stops it in Fabric and starts another in the same sandbox, with a new `runtime_id`.
Stopping it matters when Fabric marked it failed, as after provider errors, because its processes can still run and hold the agent's kept state or ports.
Stopping one Fabric no longer has succeeds.
If the stop fails, the agent keeps the old `runtime_id`, and the next apply stops it again.
An update that keeps a running runtime, such as for a newer image catalog, leaves it alone.
Fabric does not report the configuration a runtime applied, so a configuration changed inside the sandbox outside OpenTofu is not reported as drift.
Removing the resource stops the agent through `fabric-agent-ctl stop`, as removing an attachment does, and the sandbox stays.
A runtime that already stopped, or a sandbox already gone, counts as removed.
If stopping fails, the binding is kept so the next apply or destroy retries.

`fabric_agent` exports `runtime_id`, the ID Fabric gave the runtime, for invoking it with `fabric-agent-ctl invoke --runtime-id`, and `running`, whether refresh found it running.
It also exports a `ref` with its sandbox's `workspace`, `sandbox` name, `sandbox_id`, `owner`, and `generation`, its own `name`, and `config_sha256`.
`config_sha256` is `sha256:<hex>` over the composed document's JSON with object keys sorted.
It is known while planning after the agent's inputs are known.

### vLLM and Ollama Types

The `vllm` and `ollama` providers serve one runtime each: its credential storage, the runtime contract its container runs with, and its readiness and capacity reads.
The `ollama` provider also checks the model behind an Ollama proxy.
Each provider's only setting is `destroy`, which permits deleting its credential storage during explicit teardown.
Each type except `ollama_model` names the engine it uses.
The providers have these types:

| Type | Manages or Observes |
|---|---|
| `vllm_credential_storage` | vLLM credential storage |
| `vllm_runtime` data source | Nothing: it [computes the vLLM runtime contract](#vllm-runtime-contract) |
| `vllm_readiness` data source | [vLLM service readiness](#runtime-capacity-and-readiness) |
| `vllm_capacity` data source | [vLLM service capacity](#service-capacity) |
| `ollama_proxy_credential_storage` | Ollama proxy credential storage |
| `ollama_runtime` data source | Nothing: it [computes the Ollama runtime contract](#ollama-runtime-contracts) |
| `ollama_proxy_runtime` data source | Nothing: it [computes the Ollama proxy contract](#ollama-runtime-contracts) |
| `ollama_readiness` data source | [Managed Ollama readiness](#runtime-capacity-and-readiness) |
| `ollama_proxy_readiness` data source | [Ollama proxy readiness](#runtime-capacity-and-readiness) |
| `ollama_model` data source | An upstream Ollama model's digest |
| `ollama_capacity` data source | [Managed Ollama capacity](#service-capacity) |

Generated graphs place vLLM and Ollama model caches in `docker_volume` resources.

`vllm_credential_storage` takes `name` and `engine`, and optionally `owner` and `generation`.
The provider creates a local volume with that name on that engine and labels it with the owner and generation.
It rejects a same-named volume with other labels, and never recreates a bound volume that disappears.
Validation reports an invalid value at its attribute:

- `name` is 2 to 255 letters, digits, underscores, periods, or hyphens, starting with a letter or digit.
- `owner` is a lowercase UUID.
- `generation` is 32 lowercase hexadecimal characters.
- `engine` is a supported engine endpoint.

When `owner` or `generation` is omitted, the provider generates it during apply and keeps it in state.
Generated graphs supply both values, which the SDK records before apply.
If a create succeeds but its reply is lost, OpenTofu state has no record of a generated identity.
The next apply generates another, finds the volume labelled with the lost one, and stops.
To keep the volume, set `owner` and `generation` to its `nemoclaw.nvidia.com/uid` and `nemoclaw.nvidia.com/generation` labels and apply again.

`ollama_proxy_credential_storage` takes `name` and `engine`, and keeps the proxy credential in a volume named `<name>-auth`.
It takes optional `owner` and `generation`, generated the same way.

`ollama_model` takes `upstream`, `name`, and `digest`, and exports `ref` with those values.
`upstream` is an `http` URL with a loopback IP address, an explicit port, and path `/v1`.
`name` is an Ollama model name.
`digest` is 64 lowercase hexadecimal characters.
Each read lists the upstream's models with `GET /api/tags` and fails when the model is absent or its digest differs.
It never pulls or changes a model.
OpenTofu reads it while planning after its inputs are known, so a changed digest stops the plan.
Generated graphs read it for each Ollama proxy and start the proxy container after it.

### Host Data Sources

The `host` provider observes container engines and changes nothing.
It has no settings.
It provides these data sources:

| Data Source | Observes |
|---|---|
| `host_engine` | [Engine version, platform, CPUs, memory](#engine-and-fabric-discovery), and [advertised hardware](#target-hardware) |
| `host_image` | [An image's platform and labels](#runtime-image-compatibility) |
| `host_container_health` | [Owned container readiness](#application-container-health): Docker HEALTHCHECK, HTTP, or managed-runtime status |

### Docker and Helm Types

The bundled upstream binaries expose every type in the following table.
Generated graphs declare only the types marked as used.
NemoClaw does not qualify the others.
The bundled types are:

| Provider | Kind | Type | Generated Graphs Use It For |
|---|---|---|---|
| Docker | Resource | `docker_container` | Docker gateway, inference, and proxy containers |
| Docker | Resource | `docker_image` | Acquired gateway and service images |
| Docker | Resource | `docker_network` | Service-owned networks |
| Docker | Resource | `docker_volume` | Model caches |
| Docker | Data source | `docker_image` | Local images selected with `imagePullPolicy: Never` |
| Helm | Resource | `helm_release` | The managed Kubernetes gateway chart |
| Docker | Resource | `docker_buildx_builder`, `docker_compose`, `docker_config`, `docker_plugin`, `docker_registry_image`, `docker_secret`, `docker_service`, `docker_tag` | Unused |
| Docker | Data source | `docker_containers`, `docker_logs`, `docker_network`, `docker_plugin`, `docker_registry_image`, `docker_registry_image_manifests`, `docker_registry_image_tags` | Unused |
| Helm | Data source | `helm_template` | Unused |


## OpenShell Resource Lifecycles

The shared [resource lifecycle contract](../../crates/nemoclaw-openshell/src/lifecycle.rs) distinguishes reconstructible objects, sandboxes included, from retained workspace identity.
The provider owns observation and update and replacement behavior.
OpenTofu owns action ordering and resource state.
The SDK checks deployment scope and recovery constraints without imposing a second blanket ban on OpenShell changes.
For reconstructible resources, OpenTofu and the provider own confirmed absence, physical identity, and replacement cleanup.
The SDK does not require a second drift history to report those actions during apply or teardown.
Each resource is reconciled and protected as follows:

| Resource | Reconciliation | Protection |
|---|---|---|
| Inference and API credentials | Create the profile and then the registration. Recreate a missing profile, and update in place for a rotated credential reference or a new credential value. Replace on any other input change or a missing registration. | The same checks for both objects. A failure between them records the identity, so the next apply replaces the resource. |
| Fabric agent | Apply the public Fabric document. Replace the agent on any input change. | Verify the parent sandbox identity. Refuse a replacement unless the sandbox is replaced too. |
| Sandbox | Create and observe the declared sandbox. Update its service exposures and network rules in place. Stop and start it in place when OpenShell reports that it was stopped after it ran. Replace it when it exited, and on any other change to its specification. | Replacement and deletion delete its files and conversation history. Data that must survive belongs on a mounted volume. |
| Workspace | Create and observe. Delete only during explicit teardown. | Refuse replacement and automatic recreation of a missing binding. `lifecycle { prevent_destroy = true }` retains it, as generated graphs do during apply. |

OpenShell refuses deletion of profiles referenced by registrations and registrations attached to sandboxes.
Inference and API credential resources therefore recreate a missing profile in place, and remove the registration before its profile.
Generated graphs create an `openshell_inference` only for definitions selected by sandboxes.
Unused YAML definitions have no resource lifecycle.
Standalone HCL can remove or replace an inference resource, while removing a last selection in SDK YAML also changes the sandbox's specification, which replaces the sandbox.
Endpoint and policy changes that also change a sandbox's launch specification, or its filesystem, Landlock, or process settings, replace the sandbox.
Refer to [change paths](../build-deploy/usage.md#choosing-the-change-path).

The provider's `destroy` setting authorizes explicit teardown of workspaces.
Reconstructible objects, sandboxes included, do not require it.
It never authorizes deleting the workspace or bypassing identity checks.
Removing Fabric configuration stops the agent and leaves the sandbox-owned runtime host and its sandbox in place.
The SDK's destroy operation retains durable storage and deletes the workspace with the rest of the deployment's objects.
Refer to [deletion and retention](../build-deploy/state.md#deletion-and-retention) before removing workloads.

An observation error is not absence.
Authentication, transport, and incomplete observations preserve prior state and stop planning.
Planning a new object reaches no gateway, so the same apply can install the gateway it uses.
The backend checks who owns an existing name immediately before each mutation, which also covers objects that changed after planning.
Each create carries a request ID, with which OpenShell runs the create at most once.
When a create's reply is lost, the provider sends it again with that ID for up to 60 seconds, and OpenShell answers with the object the first attempt created, so OpenTofu records it.
A create that OpenShell neither confirms nor refuses in that time fails without a binding.
Applying the same configuration again binds the object it may have created, after checking its name, owner, and generation.
OpenShell refuses a request ID before doing anything when the gateway has no JWT or TLS key material, for sandbox, registration, and profile creates, or when the caller already holds as many request IDs as the gateway allows, 1,000 in 24 hours by default.
The provider then sends the create without one, and a lost reply fails it.
Creation readback must match the physical ID, owner, and generation established by the creation response.
If readback fails or identifies a substituted object, the provider returns the original established binding together with the error.
OpenTofu retains that failed creation as tainted state.
Automatic untainting is not a recovery guarantee.
OpenShell deletion is name-addressed without a conditional ID or version check.
An immediate identity check does not make the API operation atomic.

## Discovery Ownership

Onboarding and planning consume observations from the following owners.
Each observation keeps its source and distinguishes a successful read, confirmed unavailability, and unknown results.
An observation describes the selected target at the time of its read.
It is not a reservation or a promise of successful inference.
Each question has the following owner, source, and timing:

| Question | Owner and Source | When It Runs |
|---|---|---|
| Engine version, platform, CPUs, and memory | `host_engine` (`engine_json`), from the selected Docker or Podman API | Onboarding target changes and managed deployment planning. |
| Managed gateway prerequisites for its compute driver | `openshell_gateway_prerequisites`, from the selected Docker or Podman API | Onboarding target changes and managed deployment planning. |
| Engine features, CPU, memory, and advertised GPU inventory | `host_engine` (`hardware_json`), from the selected engine API | Onboarding and planning for selected gateway and service engines. |
| GPU memory, driver, compute capability, and disk measurements | Provider `observe_host_hardware` with a selected `HostObserver` | Explicit direct calls or existing configured service-capacity checks. The new passive hardware source does not run collectors. |
| Packaged adapters, APIs, settings, and runtime requirements | `fabric_harnesses`, from the selected image metadata containing Fabric discovery results | Onboarding image changes and deployment planning. |
| Required labels and platform of managed images | `host_image`, from the selected engine's image inspection | Plan for present images, and after image acquisition before runtime mutations. |
| Advertised models and catalog authentication | Direct SDK `observe_endpoint`, from the HTTP model-list endpoint on the control host | Onboarding endpoint changes. |
| Credential-reference availability | Direct SDK `observe_credentials`, from the application's secret resolver | Onboarding, SDK calls, and plan-result discovery. Values and local availability do not enter provider state. |
| Gateway version and compute drivers | Existing `openshell_gateway`, from the authenticated OpenShell API | Onboarding review and required deployment lifecycle checks. |
| Existing resources, ownership, drift, and retained storage | Existing OpenTofu resource refresh and SDK retained bindings | Deployment planning. No separate scan adopts unowned resources. |

## Engine and Fabric Discovery

`host_engine` (host provider), `openshell_gateway_prerequisites` (OpenShell provider), and `fabric_harnesses` (Fabric provider) require `engine`, the selected container-engine endpoint, without requiring an OpenShell connection.
The prerequisite source also requires `compute_driver` (`docker` or `podman`).
The Fabric source requires `image`.
For a cluster image that no local engine can inspect, the Fabric source instead reads the metadata bundle whose path is in the environment variable named by `metadata_env`.
`engine` must then be empty.
Each returns `status`, `available`, and structured JSON: `host_engine` in `engine_json` and `hardware_json`, the others in `observation_json`.
One read of the engine's `/info` answers both of `host_engine`'s observations.
Its `status` and `available` describe the engine facts, and `hardware_json` carries its own status.

The engine observation reports available server version, architecture, operating system, CPU count, and memory fields.
The prerequisite observation is `unavailable`, with its reason, when the engine cannot host a managed gateway with that driver: the Podman driver needs a Podman engine socket, and rootless Podman needs pasta networking.
The gateway installation types check the same prerequisites when they plan and apply.
The prerequisite source also takes the gateway's optional `endpoint`, `name`, and `owner`. With them, it is also `unavailable` when anything other than that gateway holds the endpoint's port: another running container that publishes it, or, for Podman, whose gateway listens on the host's loopback, any listener on the CLI host. A host process that holds a Docker engine's port is reported when the gateway starts.
Plans for a managed gateway read both and report them as one engine observation, whose status is the less available of the two.
These describe the selected engine, which can differ from the CLI host.
The image observation retains its configuration ID, repository manifest digests, platform, and size even when it lacks Fabric metadata.
Neither source pulls images or starts containers.
Each backend observation is bounded to five seconds.
OpenTofu initialization and execution add overhead.

`available` means the requested metadata was observed successfully.
`unavailable` records a confirmed engine prerequisite mismatch or an image absent from the selected engine.
`unknown` records an unreachable target, missing image labels, invalid metadata, or a timed-out observation.
A missing image does not establish that the harness is unsupported.

Fabric observations retain the original `catalog`: Fabric adapter and workflow target descriptors and their discovery provenance.
Native schemas and declared requirements are consumed directly, without a second capability projection.
Missing declarations remain unknown.
An advertised setting does not prove that the selected inference model supports it.

Optional `config_json` supplies the canonical public Fabric configuration, the same document a `fabric_agent`'s inputs compose.
Optional `config_provenance_json` maps Fabric configuration paths to the paths where the user wrote them, so a rejection names the authored field.
Optional `filesystem_read` lists the paths the sandbox policy grants for reading.
Omitting it skips the filesystem check.
A configuration without `harness.adapter_id` is rejected.
Optional `architecture` and `operating_system` supply the execution engine's platform.
The computed `compatibility_status` is `supported`, `unsupported`, or `unknown`, with details in `observation_json.compatibility`.
The SDK checks image identity, source revision and platform, and that the image provides the selected adapter (the `fabric_adapter` check).
An image without the adapter is unsupported. NemoClaw does not compare Fabric revisions: the image's own Fabric runtime reports an incompatibility when the agent starts.
With `config_json`, the data source also runs Fabric's own compatibility check of the configuration against the image's adapter descriptor.
It reports each issue as an unsupported check (`fabric_configuration`).
A workflow is checked against the target descriptor that the image's catalog registers under `workflow.target_id`; Fabric decides whether the target suits the adapter.
A target the catalog doesn't register is unsupported on `workflow.target_id`.
When the catalog registers no workflow targets, as in a catalog that predates them, the check is `unknown` and Fabric checks the configuration inside the sandbox when the agent starts.
A check at plan time catches what the adapter declares it can't accept.
It doesn't establish that the agent starts.
Deployment postconditions name the sandbox and adapter and preserve unsupported check reasons in text and JSON errors.
Onboarding uses the same assessment.
Unknown error variants retain a generic rejection.
Omitting `config_json` preserves metadata-only discovery.

The [agent image builder](../build-deploy/build.md#building-agent-images) reads `Fabric.discover()` inside each assembled image and stores the result in `io.nemoclaw.fabric.catalog`.
It selects installed-package records using Fabric's provenance, without editing their descriptors.
Harness image stages declare the directories where their layout installs each adapter.
The builder records them as `runtime_files`, keyed by adapter ID, beside the descriptors.
With deployment filesystem grants, every path in the adapter descriptor's `requirements.files`, its `runtime_files` entry, and the image runtime's `required_paths` must fall under a grant.
The bundled snapshot supports offline authoring and carries the same pinned Fabric revision and source checksum.
For image metadata internals, refer to the [image metadata contract](../../internal-docs/design/fabric-management.md#image-metadata).
Direct Bake builds without labels remain unverified.
Catalog identifiers are not restricted to a compiled SDK list.
The runtime consumes the same canonical public configuration through Fabric.
Refer to [discovered harness configuration](sdk.md#configuring-a-discovered-fabric-harness).

Generated graphs observe each sandbox image independently of resource creation or image acquisition.
Managed Docker and Podman gateways use their configured engine.
External gateways require the `engine` of their `docker` or `podman` target for image inspection and do not run managed-gateway prerequisite checks.
Kubernetes and OpenShift sandboxes use `image.metadata` instead.
With `config_json`, image discovery also returns `runtime_json`, the selected adapter and advertised runtime layout, and `binaries_json`, its resolved executable list.
The sandbox consumes `runtime_json`.
Its `policy` block retains authored policy and managed endpoint inputs, resolved against that layout before creation.
Provider profiles require a nonempty `binaries` list, which graphs decode from `binaries_json`.
Refresh verifies the actual launch and policy against retained metadata, and export and teardown do not need another image inspection.

Inference registrations are scoped by authored provider identity, image digest, and adapter ID.
A YAML web search's API registration also includes the credential reference.
Sandboxes using the same image and adapter can share registrations, while different image or adapter executable lists remain separate.
Adding a sandbox preserves existing bindings.
Export preserves authored definitions and refuses conflicting credential references among registrations for one inference definition.

Lifecycle postconditions reject known engine incompatibility, conflicting image and adapter metadata, and missing image runtime metadata.
Other unknown evidence does not relax required resource-refresh or gateway checks.
An image observation is scoped to the selected engine, not every possible execution host.

## Target Hardware

`host_engine`'s `hardware_json` is the passive hardware read.
It reports the daemon identity, architecture, CPU and memory fields, and available engine features such as rootless mode, runtimes, networking, cgroups, and memory-limit support.
GPU IDs advertised as engine generic resources are retained without inventing names, VRAM, driver versions, or compute capability.
No GPU advertisement means unknown inventory, not zero GPUs.

For complete host measurements, the provider library exposes `hardware_observation::observe_host_hardware` with the selected engine and a `HostObserver`.
The operation checks the collector's daemon identity before accepting measurements and has a 30-second bound.
It reports every GPU the collector reads, each with its UUID as `id`, and reports unsupported GPU memory counters separately from unobserved counters.
Collector failure never falls back to the client's hardware.
`host_engine` uses passive engine information and does not execute a collector or launch a probe container.
Existing configured service-capacity checks retain their daemon-bound `HostObserver` collectors.
This passive source neither replaces nor disables those checks.

## Inference Endpoint Metadata

Onboarding reads an external endpoint's model catalog to suggest models, with `inference_discovery::observe_endpoint`.
Plans and providers do not read catalogs, because OpenShell carries inference traffic from its own network.
Each read takes the endpoint, its `api`, and an optional `credential_env` credential reference, which the SDK resolves in memory and never reports.
It issues bounded GET requests to the OpenAI-compatible or Anthropic model-list API, with no generation request and no redirects.
Reads have a five-second total bound and limits on response size, models, and pagination.

The observation identifies control-host reachability, catalog authentication, and advertised model identifiers.
It does not establish sandbox reachability or generation, streaming, tool-calling, or model-loading behavior.
`api_verified` remains false.
Authentication denial is distinguished from a missing or unsupported model-list endpoint.
Onboarding offers the observed identifiers as model suggestions for an endpoint with no curated list, and uses them to narrow a vendor's curated list, preserving manual model entry and accepted choices.

Credentials remain a direct SDK concern: `observe_credentials` reports whether each selected reference resolves, separately from remote authentication.
Gateway and resource discovery reuse the existing strict lifecycle reads that the following sections describe, and preserve bindings when refresh fails.
Refer to [SDK discovery](sdk.md#discovering-before-authoring-or-planning) and [onboarding target checks](../get-started/onboard.md#target-checks).

## Gateway Capabilities

The deployment graph reads `data.openshell_gateway.current` during planning through the connection it takes, and every OpenShell object and Fabric configuration takes its `ref`.
The data source reports the observed `gateway_version`, driver names and aliases in `compute_drivers`, the driver-entry count in `compute_driver_count`, `compatible` for the `required_compute_drivers`, and an `incompatibility` description that is empty when compatible.
Compatibility requires the pinned OpenShell version and exactly one initialized driver matching every required name.
OpenTofu lifecycle conditions name each failed requirement with its required and observed values.
SDK discovery observations use the same description as their `reason`.
Missing metadata, authentication failures, and transport failures stop planning without changing runtime resources.
Each API read is bounded to 30 seconds.

The optional `wait_timeout_seconds` accepts zero to 300 seconds.
Omission or zero means one bounded API read.
A positive timeout retries only transport failures, not authentication failures, incomplete metadata, or incompatibility.
For a managed gateway, the generated graph sets this timeout to 90 seconds and reads capabilities after gateway reconciliation.
The capability postcondition must succeed before OpenShell resource refresh proceeds.

For managed Docker gateways, the generated graph first reads `data.openshell_docker_gateway_readiness.current` and orders the capability read after it.
`openshell_docker_gateway_readiness` takes the container's `engine`, `container_id`, `name`, and `owner`, the gateway `endpoint`, and optional `wait_timeout_seconds` and `read_trigger`.
The generated graph waits 90 seconds and takes `container_id` from the Docker provider's process resource, so the read waits until apply.
The data source checks the exact container ID, name, and owner through read-only engine inspection while waiting for the gateway to answer its OpenShell health call without credentials, then returns `ready`.
Two matching stopped or absent observations, separated by 200 milliseconds, stop a positive readiness wait.
A restarting process can recover within the existing timeout.
A zero timeout reports a stopped process on its first observation and continues inspecting a running process while the single API request is pending.
A running but unreachable gateway remains a transport failure.
Failed or incomplete engine observations are not treated as process absence.
The error names the container, includes its observed exit code when available, and points to its logs without copying raw engine errors or log text.
The observation neither restarts nor deletes the process.
Follow [gateway startup recovery](../observability/troubleshooting.md#recovering-a-managed-gateway-startup-failure).
Podman and external gateways have no process readiness read.
Their capability read retains its API wait.

A known data-source result can be retained in a saved plan.
The deployment graph also declares `data.openshell_gateway.apply`, with a `read_trigger` that is unknown during planning.
OpenTofu defers that read until apply and checks its compatibility postcondition before dependent resources can change, including on an otherwise unchanged apply.
The compiler uses `timestamp() != ""`: it is unknown during planning but resolves to a stable `true`, so the trigger does not create perpetual state differences.
The optional trigger is a scheduling input, not another compatibility check.
A literal `true` alone would not defer the read.
The SDK does not make a separate pre-apply gateway request.
This observation is not a lock against concurrent gateway administrators.

Observed data never becomes a durable resource binding.
A failed apply can record new observations and condition results while retaining managed-resource state.
After correcting compatibility or access, reapply the same configuration with its retained state.
Teardown omits the capability gates so a version or driver mismatch alone does not prevent cleanup.

[OpenShell contract tests](../../crates/openshell-provider/tests/contract) exercise the production provider and pinned OpenTofu without SDK orchestration: early planning errors, saved-plan drift, unchanged apply, failed observation, recovery, and teardown.
[Deployment fixtures](../../crates/nemoclaw-e2e/tests/integration/rust/deployment.rs) and [Fabric lifecycle fixtures](../../crates/nemoclaw-e2e/tests/integration/rust/fabric_deployment.rs) verify that the SDK uses the same apply-time protection.
Starting and stopping agent runtimes is owned by `fabric_agent`.
An unchanged apply leaves the running runtime alone.
Its inputs compose the canonical public Fabric configuration, separate from immutable sandbox identity.

## vLLM Runtime Contract

`vllm_runtime` computes the settings that a vLLM container's runtime supervisor reads, without contacting any host.
Its blocks and attributes follow the runtime contract with snake_case names: `model`, `serving`, `memory`, `hardware`, `authentication`, and `recipe`.
`model` is required, and the contract requires either `hardware` or `recipe`.
Omitted or zero settings select the same defaults as service YAML.
Validation reports a rejected setting at its attribute, and the `spec` output is the validated specification.

```hcl
data "vllm_runtime" "qwen" {
  hardware {
    profile = "dgx-spark"
  }
  model {
    repository = "Qwen/Qwen3-4B"
    revision   = "1cfa9a7208912126459214e8b04321603b3df60c"
  }
  # The weights, about 7.5 GiB, the KV cache and 2 GiB must fit in the budget.
  memory {
    gpu_memory_gib = 20
    kv_cache_gib   = 6
  }
  serving {
    port = 18898
  }
}
```

`launch` and `requirements` describe the server for any platform, so a Docker container, a Kubernetes pod, or any other placement can run it without the SDK:

- `launch` has `entrypoint`, `command`, `environment` (only `NEMOCLAW_RUNTIME_SPEC`, holding `spec`), the `port` the server listens on, the `data_path` for its model cache, and `key_env`: with `authentication`, the variable a platform sets to [supply the server's API key](../agents-inference/inference.md#supplying-the-key-on-other-platforms), otherwise empty.
- `requirements` has `gpu`, `gpu_count` (the number of GPUs to give the container), a recommended minimum `shared_memory_bytes` (8 GiB), and `ulimits` by name, where `-1` is unlimited: `memlock` and `stack`. Platforms that cannot set process limits leave them to the node.
- Memory and CPU limits, IPC, publication, and credentials are the placement's choice.

The optional `gpu_count` input is the number of GPUs the service uses, and `requirements.gpu_count` reports it, so a Kubernetes or other placement can request that many devices its own way and choose which.
It does not change `spec`, and it must be 1, because serving one model across several GPUs is not implemented yet.
Without it, `gpu_count` is 1, because the runtime requires exactly one visible GPU.

```hcl
resource "docker_container" "qwen" {
  name       = "qwen"
  image      = var.vllm_image # pinned by digest
  entrypoint = data.vllm_runtime.qwen.launch.entrypoint
  command    = data.vllm_runtime.qwen.launch.command
  env        = [for name, value in data.vllm_runtime.qwen.launch.environment : "${name}=${value}"]
  shm_size   = data.vllm_runtime.qwen.requirements.shared_memory_bytes / 1048576
  gpus       = "all"
  ports {
    internal = data.vllm_runtime.qwen.launch.port
    external = data.vllm_runtime.qwen.launch.port
    ip       = "127.0.0.1"
  }
}
```

Generated graphs place managed vLLM with Docker and declare:

- `entrypoint = ["/usr/local/bin/nemoclaw-runtime"]` and `env = ["NEMOCLAW_RUNTIME_SPEC=${data.vllm_runtime.NAME.spec}"]`.
- The model cache volume at `/data` and, with bearer authentication, the `vllm_credential_storage` credential volume at `/credentials`.
- The serving port, published on the service's bind address.
- `gpus = "all"`, which gives the container every GPU, or `gpus = "device=GPU[,GPU...]"` with the GPUs listed in `container.gpuDevices`, whose length the runtime contract data source also receives as `gpu_count`.
  `container.gpuDevices` accepts one entry until serving one model across several GPUs is implemented.
- `memory` and `memory_swap` follow `container.memoryLimitGiB`, defaulting to 106,496 MiB (104 GiB). `shm_size` defaults to 8,192 MiB unless the service sets another size.
- No CPU cap unless `container.cpuLimitMillis` is supplied. `cpus` then holds the limit as a CPU count, such as `"1.25"` for 1,250, and the Docker provider replaces the container when it changes.
- A `nemoclaw.nvidia.com/memory-limit-gib` label with the memory limit. Because label changes replace the container, changing the memory limit is a replacement rather than an in-place `docker update`.
- Private IPC unless the service selects host IPC, an unlimited `memlock` ulimit, and a `stack` ulimit of 67,108,864.
- All capabilities dropped, `no-new-privileges`, restart policy `no`, and JSON-file logs rotated at 32 MB across three files.

OpenTofu shows a changed setting as a replacement of the whole `NEMOCLAW_RUNTIME_SPEC` environment entry.
Container limits and service-level `updatePolicy` belong to the SDK deployment contract and do not enter that runtime specification.
For managed vLLM and Ollama, the SDK's default `Preserve` policy refuses replacement of a running Docker container.
`Recreate` permits the replacement and its possible downtime.
Refer to [container limits and update policy](../agents-inference/inference.md#setting-container-limits-and-update-policy) for common fields and platform constraints.

## Ollama Runtime Contracts

`ollama_runtime` computes the managed Ollama runtime's `NEMOCLAW_RUNTIME_SPEC` the same way, with the same `gpu_count` input and `launch` and `requirements` outputs.
Its blocks follow the Ollama runtime contract with snake_case names: `hardware`, `model` with `name` and `digest`, `serving`, and `memory`.

`ollama_proxy_runtime` computes the external Ollama proxy's `NEMOCLAW_OLLAMA_PROXY` value from `bind_address`, `upstream`, `model`, and `digest`.
`bind_address` is a loopback or private address with a port, and `upstream` a loopback HTTP endpoint ending in `/v1`.
The output `spec` names the endpoint the proxy serves on `bind_address`.
Generated graphs pass each `spec` to its container's environment variable.

## Docker Gateway Launch

`openshell_docker_gateway_runtime` computes a Docker gateway container's `entrypoint`, `command`, and `env` without contacting any host.
It takes the gateway's `name` and `endpoint`, validated as for `openshell_podman_gateway`, and the `data_path` returned by its `openshell_gateway_storage`, an absolute path:

```hcl
data "openshell_docker_gateway_runtime" "gateway" {
  name      = openshell_gateway_storage.gateway.name
  endpoint  = "http://127.0.0.1:17670"
  data_path = openshell_gateway_storage.gateway.data_path
}

resource "docker_container" "gateway" {
  # name, image, network, ports, and mounts as described below
  entrypoint = data.openshell_docker_gateway_runtime.gateway.entrypoint
  command    = data.openshell_docker_gateway_runtime.gateway.command
  env        = data.openshell_docker_gateway_runtime.gateway.env
}
```

For [additional destination CAs](../build-deploy/usage.md#trusting-private-https-destinations-on-docker), set `additional_ca_bundle_env` to the name of a client environment variable holding the path of the PEM file.
Keep the default data mount and pass `openshell_gateway_storage.gateway.mountpoint` as the data source's `mountpoint`.
Mount the same volume's `state` subdirectory at that path.
This gives OpenShell a short socket path and keeps its credential store and sandbox state in place when you add or remove the bundle.
Bind `<mountpoint>/openshell/network-supervisor` from the host to the same absolute path inside the gateway.
OpenShell stages the certificates there and asks Docker to mount them into each network supervisor.
Upload the resulting `additional_ca_bundle` to `/nemoclaw-destination-ca.pem` with permissions `0444` alongside the gateway's `config_file` at `data_path/gateway.toml`.
OpenTofu stores these public certificates in state.

The gateway reads its configuration and database under `data_path` and listens on all container addresses at the endpoint's port.
Generated graphs also run the container as `0:0` and give it:

- The storage's volume mounted at `data_path`
- The engine's socket mounted at `/var/run/docker.sock`: a Unix socket's own path, or `/var/run/docker.sock` in the Linux VM behind a named pipe or, on macOS, behind Docker Desktop's, Colima's, Rancher Desktop's, or a Podman machine's default socket
- The endpoint's port published on the endpoint's address
- The storage's bridge network, at the second host address of `network_cidr`
- The restart policy `unless-stopped`, so the engine starts the gateway again after the gateway or the host restarts, while a gateway stopped with `docker stop` stays stopped

## Runtime Image Compatibility

`host_image` requires an `engine`, an `image` pinned by SHA-256 digest, and an `architecture` (`amd64` or `arm64`), and returns `observation_json` with `status` and `source`.
Optional `labels` maps each label the image must carry to its value.
Generated graphs require each vLLM or Ollama service's backend, recipe, and authentication labels.
The source checks the Linux platform, the architecture, and `labels`, and knows nothing about NemoClaw runtimes.
It performs one engine image inspection with a 20-second bound and never pulls an image or starts a process.
A platform mismatch or a missing or mismatched label fails the read and names the label, not the image's value.
Authentication, transport, and incomplete inspection failures also stop the operation.
Refer to [retained sources and compatibility](../build-deploy/build.md#retained-sources-and-compatibility) for rebuilding a mismatched image.

Optional `allow_missing: true` permits a confirmed absent image to return `status: unknown` before acquisition.
Omission or false rejects absence.
Optional `image_id` requires the inspected image to match the Docker provider's acquired image ID.
The SDK emits a read for the currently selected image and another dependent on acquisition, then orders all other runtime resource mutations after compatibility succeeds.
An absent image can therefore be pulled before a compatibility failure, but storage, network, and container creation remain blocked.
SDK plan reports preserve unresolved runtime-image checks in `deferred`, separate from supplemental catalog and service-readiness advisories.
Teardown removes both image observations and their dependency gates.

## Application Container Health

`host_container_health` requires an `engine`, a container `name`, and a `container_id`.
Optional `labels` maps each label the container must carry to its value.
Generated graphs require the deployment owner, generation, and compiled launch digest.
The source verifies that the selected container is running and matches its identity and labels.
It never runs a command in it.
By default it requires Docker HEALTHCHECK to report `healthy`.
Optional `http_url` selects an HTTP GET that must return 200, without credentials in the URL or redirects.
Optional `runtime_status` instead selects a managed-runtime status file: `phase`, `updated`, `detail`, and `pid`, with a ready report no older than the container's start time.
These modes are mutually exclusive.
Neither interprets application configuration or invokes a model.
A successful read sets `healthy`.
It waits for startup within `wait_timeout_seconds` (capped at 3,600, default 0).
Zero performs one bounded observation.
Missing or stopped containers, mismatched labels, malformed or stopped runtime reports, rejected HTTP reads, and unhealthy Docker reports fail the read.
A stale runtime report or loading phase is not readiness.
It can be polled within the deadline.
Failed engine observations are not absence.
Generated graphs set `read_trigger` so every apply, including an unchanged apply, observes current health before dependent services start.

## Runtime Capacity and Readiness

Configuration validation checks hardware profiles, architecture selections, and memory settings without contacting an execution host.
The default service graph does not invoke the SSH host-capacity collector, resolve model registries, or inspect model-file inventories during planning.
A successful plan therefore does not establish that a model will fit or load.

The hosted runtime checks its hardware, startup headroom, model artifacts, and available memory before serving.
Its resident supervisor continues protecting host memory after the CLI exits and does not automatically restart a stopped workload.
Generated graphs use `vllm_readiness` and `ollama_readiness` to wait for current application status from the Docker provider's container ID.
Each validates the runtime contract and container identity, reads the service's status contract, and checks generated vLLM credential permissions when the contract enables authentication.
It does not repeat model-file verification, collect hardware inventory, or request model responses.
Startup phases can be polled.
Stopped services, failed observations, and malformed status fail the read.

Each readiness data source requires its `contract`, the `spec` of the runtime contract data source the server runs with: `vllm_runtime` for `vllm_readiness`, `ollama_runtime` for `ollama_readiness`, and `ollama_proxy_runtime` for `ollama_proxy_readiness`.
It reads readiness in one of two modes:

- **Container mode:** `engine`, `name`, and `container_id` name a Docker container. The read follows the container's status as described previously. Given `sandbox_endpoint`, the base URL gateways and sandboxes use, a successful read also exports the server's `ref`. For a server that requires its generated key (vLLM with `authentication`, and every Ollama proxy), the ref's `credential_source` names where that key lives: the container, the credential volume it mounts, and that volume's NemoClaw identity, read from the engine and checked as registrations check it. Without `sandbox_endpoint`, container mode exports no `ref`.
- **Endpoint mode:** `endpoint` is the server's OpenAI-compatible base URL, ending in `/v1`, that the provider can reach. The read polls `<endpoint>/models`, without following redirects, until the response lists the contract's served model. It needs no engine and works for a server on any platform. It serves unauthenticated contracts only and reports neither startup phase nor failure reason. Optional `sandbox_endpoint` is the base URL gateways and sandboxes use, defaulting to `endpoint`, and a successful read exports the server's `ref`. `ollama_proxy_readiness` supports container mode only.

The `ref` is `{ type = "inference_server", endpoint, model, credential_env, credential_source }`: `endpoint` is the sandbox endpoint, `model` the contract's served model, `credential_env` empty, and `credential_source` set only for a server that requires its generated key. It names the key's location and never holds the key.

Setting both modes' inputs fails validation, as does endpoint mode with an authenticated contract.
Pass the `ref` as `openshell_inference`'s `server`, as in [Inference Providers](#inference-providers).

```hcl
data "vllm_readiness" "qwen" {
  contract         = data.vllm_runtime.qwen.spec
  endpoint         = "http://127.0.0.1:18898/v1"
  sandbox_endpoint = "http://10.0.0.8:18898/v1"
  read_trigger     = docker_container.qwen.id != ""
}
```
A contract for another runtime fails validation, naming the provider that reads it.
Its optional `wait_timeout_seconds` accepts zero to 32,400 seconds.
Omission means 32,400 seconds, and zero requests one bounded observation.
Successful reads return `ready: true`.
Unsuccessful reads report an error.
The optional `read_trigger` has the same scheduling semantics as the preceding gateway trigger.
The compiler references the container's `id` and uses `timestamp() != ""` to defer readiness until apply, including unchanged apply.
This apply-time read appears as `unverified` in SDK plan results.
It does not make an otherwise resolved resource plan incomplete or relax the apply gate.
Within one apply, OpenShell objects wait for every runtime resource and readiness read.
`ollama_proxy_readiness` reads each Ollama proxy with a 30-second wait.
For a proxy contract, the observation verifies the recorded container ID and name, running state, credential file permissions, and the upstream model digest through read-only metadata.
It waits for an initially missing key only while the container runs and the volume has no initialization marker.
Initialized missing keys and invalid permissions fail immediately.
The SDK runs no readiness loop of its own.

The [standalone readiness fixture](../../internal-docs/contributing/integration-tests.md#standalone-service-readiness) exercises this contract without SDK deployment orchestration.
A failed read retains managed bindings, and SDK teardown omits readiness gates.
Refer to [runtime ownership](../../internal-docs/design/runtime.md) and [recovery](../agents-inference/models.md#diagnosing-and-recovering-a-stopped-runtime).

## Service Capacity

The optional `vllm_capacity` and `ollama_capacity` data sources observe capacity for one runtime's services on an engine.
Each takes an `engine` and `contracts`, the `spec` of each of that runtime's contract data sources on the engine, and rejects a contract listed twice or one for another runtime.
No data source combines services of different runtimes on one host.
It reports required and observed bytes and compatibility using the selected execution host's measurements:

- On dedicated memory, a service's budget applies to each GPU it selects, so each selected GPU must hold the sum of the listed services' budgets on it. A `gpuMemoryUtilization` is taken of each GPU's own total for vLLM, and of the smallest selected GPU's total for Ollama.
- On unified memory, the budgets and the largest host reserve must fit the host's total memory.
- On dedicated memory, `required_bytes` and `observed_bytes` are those of the selected GPU with the least room, so `compatible` is true only when every selected GPU fits.
The SDK's default service graph does not use it as an admission gate.
Without `gpu_devices`, its host observation reads every GPU on the engine and refuses a host with two or more.
`gpu_devices` lists GPUs as `container.gpuDevices` does, as in `gpu_devices = ["1"]`: each entry a lowercase GPU UUID or an index from `"0"` to `"999"`, and exactly one entry, because serving one model across several GPUs is not implemented yet.
With it, the observation reads only the listed GPU, through `nvidia-smi --id`, and resolves the entry to the UUID the host reports for it.
Two entries that resolve to one GPU are refused.
The data source then describes that one GPU, so list only the contracts of services whose `container.gpuDevices` lists it, and use one data source for each GPU.
It cannot check which GPU a contract's service uses, because a contract does not carry the service's `container` settings.
Per-service runtime protection does not reserve capacity across deployments or schedule shared GPUs.
Operators must choose budgets appropriate for the shared host.

## Network and Image Reconciliation

The Docker provider creates, refreshes, replaces, and removes Docker gateway and service containers, and service-owned private networks.
These resources use native provider IDs.
Labels are diagnostic metadata rather than a second compute-ownership mechanism.
A missing service container can be recreated during explicit apply.
Missing or substituted bound credentials and gateway storage remain errors.
A missing model-cache volume can be recreated.
Its original creation time and daemon ID are not application identity.
The generated graph retains caches with `prevent_destroy`.
SDK teardown keeps those volume resources declared.
OpenTofu cannot enforce `prevent_destroy` after its resource declaration is removed, so apply still rejects removing a retained cache declaration.
The gateway bridge serves OpenShell sandboxes and remains part of the retained storage namespace.
The Docker gateway process uses host networking.
Gateway initialization consumes the provider-acquired image before the process is created.
Podman initialization retains its existing image acquisition path.

The Docker provider acquires pinned Docker gateway and service images and keeps downloaded images on destroy.
The `Never` policy uses its local image data source.
A missing local image fails that observation.
This does not lock the image against concurrent removal before container creation.
Refer to the [policy limits](../build-deploy/usage.md#control-container-image-downloads).
Refer to [image acquisition policies](../build-deploy/usage.md#control-container-image-downloads) for supported modes.
Plan does not pull images, and container creation does not establish application health or model compatibility.

Provider reconciliation checks the attributes refreshed by that provider.
It does not guarantee detection of every out-of-band Docker configuration change.
The deployment lock excludes other NemoClaw operations using the same state directory, not concurrent Docker administrators.

## Managed Kubernetes Gateway

The generated graph for a managed Kubernetes or OpenShift gateway declares four resources in this order:

1. `openshell_kubernetes_storage.runtime` binds the namespace by UID, creating it if it does not exist, and creates the encryption key. It retains both, with `prevent_destroy`.
2. `openshell_kubernetes_auth.runtime` prepares the development token issuer.
3. `helm_release.gateway` installs the pinned OpenShell chart into the prepared namespace without creating the namespace or taking ownership of existing objects.
4. `openshell_kubernetes_gateway.runtime` records the chart's StatefulSet identity and reports readiness in `running`.

The three NemoClaw resources take the same cluster target and identity:

- `name`: `nc-`, 16 lowercase hexadecimal characters, and `-gateway`.
- `compute_driver`: `kubernetes` or `openshift`.
- Optional `kubeconfig_env`: the environment variable whose value is the kubeconfig file path. Omit it to use the service account of the pod that runs OpenTofu. The provider then finds the API server through `KUBERNETES_SERVICE_HOST` and `KUBERNETES_SERVICE_PORT`.
- Optional `context`: the exact kubeconfig context, set exactly when `kubeconfig_env` is.
- `namespace`: the namespace for the gateway.
- `authentication_profile`: `development`.
- Optional `environment`: the names of the environment variables the kubeconfig's exec credential plugin needs. It requires `kubeconfig_env`.
- Optional `owner` and `generation`, generated on create when omitted.

The three resources share one private receipt, keyed by `owner` and `name`, so give `openshell_kubernetes_auth` and `openshell_kubernetes_gateway` the storage's `owner`, for example `owner = openshell_kubernetes_storage.platform.owner`.
Generated graphs also give the authentication resource the gateway's `generation`.
Changing any of these settings after creation fails planning and leaves the resources unchanged.

Each NemoClaw resource has a postcondition requiring `running`, so an incomplete step stops apply until a later apply with the same state completes it.
The SDK requires each earlier binding before it accepts a later one.
The Helm provider receives only the authored kubeconfig path and context.
Without them, it receives neither, and its client uses the pod's service account.
Ambient Helm and Kubernetes settings are excluded.

Teardown removes the release before the issuer.
The authentication resource must confirm through `release_present` that the Helm release records are absent before it deletes the issuer.
The namespace, encryption key, and persistent volumes remain.
[Managed Kubernetes ownership](../../internal-docs/design/architecture.md#managed-kubernetes-ownership) explains recovery when Helm loses its release binding, and [Destroying a Managed Deployment](../build-deploy/kubernetes.md#destroying-a-managed-deployment) gives the procedure.

## Packaging and Qualification

Follow [bundle building](../build-deploy/build.md) for matched CLI, SDK contract, provider, schema, and OpenTofu versions.
The NemoClaw, OpenShell, and Fabric providers use the same source-derived version to prevent stale reuse.
The Docker and Helm providers have fixed release versions and checksum-pinned native archives, with their upstream licenses retained in the bundle.

[Schema snapshots](../../internal-docs/contributing/testing.md#provider-schema-snapshots) of the NemoClaw, OpenShell, and Fabric providers, [planning tests](../../crates/nemoclaw-provider/tests/planning.rs), and [refresh tests](../../crates/nemoclaw-provider/tests/refresh.rs) cover provider contracts.
[Fixture qualification](../../internal-docs/contributing/integration-tests.md) covers real OpenTofu protocol and lifecycle execution with explicit bundle inputs.

## Direct OpenTofu Usage

The providers are not published.
Refer to [compatibility](compatibility.md) for the supported examples, import, adoption, state backends, and what each release guarantees.
[Using the Providers From Your Own OpenTofu Project](../build-deploy/opentofu-project.md) covers installation, state, pipelines, credentials, and what the CLI and SDK add.

Every resource and data source takes inputs that can be written in HCL.
[`examples/features/travel/hcl`](../../examples/features/travel/hcl/main.tf) is a complete hand-written configuration: a Pi agent in an OpenShell sandbox, answering with a local Ollama server placed with Docker, and allowed only HTTPS `GET` requests to one site.
An integration test applies it unchanged against the bundle's providers.
[`examples/features/travel-team/hcl`](../../examples/features/travel-team/hcl/README.md) scales the same pattern to a team of six agents with their own sandboxes, models, and grants.
Writing one by hand:

- Install the providers from a bundle, as [Installing the Providers From a Bundle](../build-deploy/opentofu-project.md#installing-the-providers-from-a-bundle) describes.
- Place model servers with any platform from `vllm_runtime` or `ollama_runtime`'s [`launch` and `requirements`](#vllm-runtime-contract), confirm them with [endpoint readiness](#runtime-capacity-and-readiness), and register them with [`openshell_inference`](#inference-providers), passing the readiness read's `ref` as `server`.
- Inference registrations take any well-formed HTTP or HTTPS endpoint. OpenShell decides which destinations sandboxes can reach, including its gateway-host alias `host.openshell.internal`.
- Register a web search API with [`openshell_api`](#api-credentials), with the search service's host, its key header, and `rest` rules for the requests the agent makes.
- Tear the configuration down with `tofu destroy` and the provider's `destroy = true`. To keep a workspace instead, add `lifecycle { prevent_destroy = true }` to it. OpenTofu then refuses to destroy it.
