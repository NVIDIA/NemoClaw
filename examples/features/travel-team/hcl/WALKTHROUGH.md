<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Travel Team Walkthrough

This walks through the travel team's HCL module by module, in the order OpenTofu wires it together.
Each excerpt is followed by what it does and why.
[README.md](README.md) covers running and using the team.

## `versions.tf`: Providers

```hcl
required_providers {
  docker    = { source = "registry.opentofu.org/kreuzwerker/docker", version = "4.7.0" }
  ollama    = { source = "nvidia.github.io/nemoclaw/ollama" }
  openshell = { source = "nvidia.github.io/nemoclaw/openshell" }
  fabric    = { source = "nvidia.github.io/nemoclaw/fabric" }
}
```

Each provider owns one part of the team:

- **Docker** runs the local model server.
- **Ollama** describes how to run that server, and checks that it's ready.
- **OpenShell** holds the workspace, sandboxes, and registered credentials.
- **Fabric** runs an agent in each sandbox.

Pin the NVIDIA providers to your bundle's version before running `tofu init`.
Each module names the providers it uses without a version, so the root's pins apply, and uses the root's provider configuration.

```hcl
provider "openshell" {
  destroy = var.destroy
}
```

The NVIDIA providers delete the objects they own only when `destroy` is `true`, so a plain `tofu destroy` fails.
To tear the team down, run `tofu destroy -var destroy=true`.

## `main.tf`: Layers

```hcl
module "inference" {
  source    = "./modules/inference"
  gateway   = module.gateway.gateway
  workspace = module.gateway.workspace
  callers   = module.agents.callers
```

The root calls a module for each layer, and passes each one the root's variables it needs and the other layers' outputs.
Each module declares the type of every input, so the root can't pass a value of the wrong shape.
The gateway module returns the gateway's and the workspace's refs, which the other modules' OpenShell and Fabric objects take.

The inference and agents modules feed each other.
The agents module returns `callers`, the agents that call each model and their harnesses' executables, and the inference module registers each model for those executables.
The inference module returns `models`, and each sandbox attaches its model's registration.
OpenTofu resolves each module input and output on its own, so the exchange works as long as no value depends on itself: `callers` comes from the roles and their harnesses, never from `models`.

## `modules/gateway`: Gateway and Workspace

```hcl
data "openshell_gateway" "current" {
  endpoint                 = var.endpoint
  required_compute_drivers = ["docker"]
}
```

This checks that the gateway is reachable and runs the Docker driver, which the skills volume's `driver_config` targets.
The module reads an existing gateway rather than installing one, and creates the team's workspace on it.
It returns the read's `ref` as `gateway` and the workspace's `ref` as `workspace`.

## `modules/inference`: Models

```hcl
data "ollama_runtime" "local" {
  hardware {
    profile = var.hardware_profile
  }
  memory {
    gpu_memory_gib = var.model_memory_gib
  }
```

This read contacts no machine.
For the hardware profile, a memory budget, and a model pinned by digest, it returns how to run Ollama, as `launch` (entrypoint, command, environment, data path, and port) and `requirements` (shared memory, GPUs, and ulimits).

```hcl
max_sequences = min(length(var.callers.local.agents), 2)
```

The researchers share the model and work at the same time, so the server serves two of them at once, the most NemoClaw's Ollama runtime allows.

```hcl
resource "docker_container" "ollama" {
  name       = "travel-team-ollama"
  image      = var.ollama_image
  entrypoint = local.ollama_launch.entrypoint
  command    = local.ollama_launch.command
  env        = [for name, value in local.ollama_launch.environment : "${name}=${value}"]
```

OpenTofu's Docker provider runs the container from that launch.
To run the server on Kubernetes, Podman, or another platform, replace this resource with that platform's own and use the same `launch` and `requirements`.
The container publishes its port on `model_bind_address` only, and keeps models on `docker_volume.models`, so replacing it doesn't download them again.

```hcl
data "ollama_readiness" "local" {
  contract         = data.ollama_runtime.local.spec
  endpoint         = var.model_endpoint
  sandbox_endpoint = coalesce(var.sandbox_model_endpoint, var.model_endpoint)
  read_trigger     = docker_container.ollama.id != ""
}
```

The read asks the server at `endpoint`, the address this machine uses, for its models, and is ready once the pinned model is listed.
Because `read_trigger` depends on the container, a fresh install reads it during apply, after the container starts.

```hcl
local_server = {
  type              = "inference_server"
  endpoint          = coalesce(var.sandbox_model_endpoint, var.model_endpoint)
  credential_env    = ""
  credential_source = ""
}
```

The local model's registration takes this literal server rather than the readiness read's `ref`.
The read reports its values only during apply when the server changes, and a registration whose server is unknown when planning would be replaced, which OpenShell refuses while sandboxes attach it.
The registration waits for the read through `depends_on` instead.
`local.frontier_server` describes the hosted model the same way: NemoClaw doesn't run it, so nothing checks it, and `credential_env` names the variable that holds its key.

```hcl
resource "openshell_inference" "local" {
  gateway   = var.gateway
  workspace = var.workspace
  name      = "local"
  server    = local.local_server
  api       = "openai-completions"
  binaries  = var.callers.local.binaries
  # Registered once the model is ready.
  depends_on = [data.ollama_readiness.local]
}
```

This registers the local model once it's ready, so the sandboxes that attach it, and their agents, wait for it too.
`binaries` limits the registration to the executables of the agents that call the local model, from `callers`.
`openshell_inference.frontier` registers the hosted model the same way. During apply, NemoClaw's OpenTofu provider reads the key from the environment variable named in `credential_env` and sends it to OpenShell. The key stays out of OpenTofu state.

For each model, the `models` output returns the registration's `ref`, the model's name, its endpoint as sandboxes reach it, and `key_env`, the registration's `sandbox_env`: the variable sandboxes see the model's key in, empty for the local model, which takes no key.

## `modules/agents`: Agents

The agents module holds what each role needs besides its model: its tools' credentials, its network grants, its sandbox, and its agent.

### `integrations.tf`: Web Search and Booking Credentials

```hcl
sandbox_env = var.search.provider == "brave" ? "BRAVE_SEARCH_API_KEY" : "TAVILY_API_KEY"
```

One web search registration, which only researchers attach: an `openshell_api` with the search service's host and key header, whose `rest` rules admit only the search requests.
Inside a sandbox, an agent finds a provider's key in a variable OpenShell sets; Hermes's Brave plugin reads `BRAVE_SEARCH_API_KEY`, so the registration names that variable.

The buyer alone attaches `openshell_api.bookings`.
The registration holds the credential. Its profile carries the `mcp` block's rules for setup, tool listing, and calls to `var.bookings.tools`.
This rule permits the `get_quote` tool.

```hcl
mcp {
  rules {
    allow {
      method = "tools/call"
      tool {
        value = "get_quote"
      }
    }
  }
}
```

OpenShell enforces these rules on the credentialed endpoint. The buyer's sandbox policy adds no separate grant for that destination.

### `policies.tf`: Network Grants

```hcl
for host in lookup(var.research_sources, role, []) : "${role}-${replace(host, ".", "-")}" => host
```

`local.grants` names the research sources for each role. Each researcher gets `GET` access to its own sources over HTTPS. The scheduler and buyer use their attached providers.

### `main.tf`: Sandboxes and Agents

```hcl
roles = merge(
  { for topic in keys(local.researchers) : topic => { harness = "hermes", model = "local", search = true } },
  {
    scheduler = { harness = "hermes", model = "frontier", search = false }
    buyer     = { harness = "hermes", model = "frontier", search = false }
  },
)
```

This table describes the team.
Grants, registrations, sandboxes, and agents are all derived from it, so adding a researcher means adding one entry to `local.researchers`.
Every role runs Hermes, and `model` names one of the inference module's `models`.

```hcl
binaries = { for role, harness in data.fabric_harness.agent : role => jsondecode(harness.launch_json).binaries }
```

Each role's executables come from its harness, so grants and registrations follow when an image changes.
The `callers` output collects them by model for the inference module's registrations.

```hcl
instructions = {
  for role, text in merge(
```

Instructions are Markdown templates with the JSON Schemas of each hand-off embedded, so a researcher's reply schema is also the scheduler's input schema.

```hcl
provider = "custom"
model    = model.name
base_url = model.endpoint
```

Hermes's `custom` profile is for OpenAI-compatible servers.
It sends the `reasoning_effort` that turns a model's reasoning off, which Fabric's Hermes adapter asks for by default; Ollama and NVIDIA's API both honor it.
With reasoning on, Nemotron spends its output budget reasoning and misses Fabric's invocation deadline.
Both models use this profile.
The hosted model's `api_key_env` is its `key_env`, the variable sandboxes see its key in; the local model takes no key, so its agents get `NEMOCLAW_ANONYMOUS_API_KEY`, which the harness's launch sets.

```hcl
tools = settings.search ? ["web"] : role == "scheduler" ? ["delegation"] : ["bookings"]
```

Hermes enables exactly the toolsets listed, and all of its defaults, terminal and code execution included, without a list.
Researchers only search, the scheduler only delegates its feasibility review, and the buyer only uses the booking service's MCP toolset.

- **Behavior:** researchers run at temperature 0.2 with 16 turns and 2048 output tokens, the scheduler at 0.3 with 12 turns, and the buyer at 0 with 24 turns.
- **Instructions:** researchers search once or twice per stop and keep only options whose price they found; the scheduler delegates one review; the buyer quotes every option before booking any.

```hcl
resource "terraform_data" "agent_config" {
  for_each = local.agent_configs
  input    = jsonencode(each.value)
}
```

This holds each agent's configuration, so the sandbox can be replaced when it changes.

```hcl
providers = concat(
  [var.models[each.value.model].registration],
  each.value.search ? [openshell_api.research.ref] : [],
  each.key == "buyer" ? [openshell_api.bookings.ref] : [],
)
```

Each sandbox runs its harness's launch, Fabric's `fabric-agent-ctl serve`, and attaches exactly one model registration, plus web search for researchers and the booking service's key for the buyer.
Researchers also mount the optional skills volume through `driver_config`, which OpenShell receives unchanged, with its own defaults.

```hcl
policy {
  dynamic "managed" {
    for_each = local.grants[each.key]
    content {
      name = managed.key
```

Grants are unlabeled `managed` blocks, each with a `name`.
A `dynamic` block can't take labels from `each.key`, because OpenTofu doesn't know `each.key` yet when it validates the configuration.

```hcl
lifecycle {
  replace_triggered_by = [terraform_data.agent_config[each.key]]
}
```

Fabric starts one agent per sandbox, so changing an agent's configuration replaces its sandbox.
Without this trigger, `fabric_agent` refuses to change in a sandbox that stays.
Replacing a sandbox deletes its files, except those on mounted volumes.
If the trigger's input weren't known when planning, every apply would replace every sandbox.

The `skills` block applies only to researchers with a skills volume. The buyer's `mcp` block passes the booking URL and `custom_headers` to Hermes. OpenTofu's `$${` escape leaves the `${NEMOCLAW_API_BOOKINGS_KEY}` reference for Hermes to expand from its environment. OpenShell substitutes the stored key when forwarding an admitted request. The URL, header, and policy rules are part of the buyer's replacement trigger.

In the [Docker booking authentication test](README.md#booking-authentication), the service received the expected bearer key on both the quote and booking requests.

### `outputs.tf`: Invoking Agents

```hcl
output "agents" {
  description = "What invoking each agent needs: its workspace, sandbox, agent name, and Fabric runtime ID."
  value = {
    for role, agent in fabric_agent.agent : role => {
      workspace  = var.workspace.name
      sandbox    = openshell_sandbox.agent[role].name
      agent      = agent.name
      runtime_id = agent.runtime_id
    }
  }
}
```

The agents module returns this, and the root's `agents` output passes it on.
It's everything `openshell sandbox exec … fabric-agent-ctl invoke` needs to call an agent; [README.md](README.md#use-it) shows the commands.
