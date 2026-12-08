<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Travel Team

A travel planning team of six agents, each in its own OpenShell sandbox, written as plain OpenTofu HCL against NemoClaw's providers.
A root module calls a local module for each layer: the gateway, inference, and the agents.
For the same workflow in one root module, use the [single-root HCL example](../hcl-flat/README.md).
The [travel-team overview](../README.md#choosing-an-hcl-layout) explains when to choose each layout.
For a single agent, see [the travel example](../../travel/hcl).
[`travel-team.yaml`](../travel-team.yaml) describes the same roles with shorter instructions. Use this HCL example for authenticated booking with an enforced MCP tool allowlist.

| Role | Harness | Model | Reaches |
|---|---|---|---|
| `flights`, `stays`, `transport`, `attractions` researchers | Hermes | Local Ollama model | Web search and its own HTTPS sources, `GET` only |
| `scheduler` | Hermes, delegating one feasibility review | Hosted frontier model | Its model only |
| `buyer` | Hermes, at temperature 0 | Hosted frontier model | The booking service's listed MCP tools only |

Each sandbox's policy grants exactly what its role needs, from the executables of its harness; OpenShell denies everything else.
The researchers use a fast local model, and the scheduler and buyer use a hosted model for the parts that need the most reasoning.

## Layers

[`main.tf`](main.tf) calls a module for each layer, and passes each one the root's variables it needs and the other layers' outputs:

| Module | Holds | Returns |
|---|---|---|
| [`gateway`](modules/gateway) | A read of the existing gateway, and the team's workspace on it | `gateway` and `workspace`, their refs |
| [`inference`](modules/inference) | The local Ollama server, checked by its readiness read, and the inference registrations of it and the hosted model | `models`: each model's registration, name, endpoint, and key variable |
| [`agents`](modules/agents) | The web search and booking registrations, and each role's sandbox and agent | `callers`: the agents that call each model, and their executables; `agents`: what invoking each agent needs |

The inference and agents layers feed each other: each inference registration allows only the executables of its model's callers, which the agents module reads from their harnesses, and each sandbox attaches its model's registration.
OpenTofu resolves each module input and output on its own, so this works while no value depends on itself: `callers` comes from the roles and their harnesses, never from `models`.

The modules belong to this example and aren't published; copy them with it.

## Files

[WALKTHROUGH.md](WALKTHROUGH.md) walks through the HCL module by module.
Each module declares its inputs in `variables.tf` and its outputs in `outputs.tf`.

| File | Contents |
|---|---|
| `versions.tf` | OpenTofu and provider requirements, and the providers' configuration, which the modules inherit |
| `variables.tf` | Gateway, images, models, web search, sources, and the booking service |
| `main.tf` | The three modules and their inputs |
| `outputs.tf` | What invoking each agent needs |
| `modules/gateway/main.tf` | The gateway read and the workspace |
| `modules/inference/main.tf` | The local Ollama server, checked by its readiness read, the hosted model, and both inference registrations |
| `modules/agents/main.tf` | Each role's sandbox and agent, from one table of roles |
| `modules/agents/integrations.tf` | The web search registration, and the booking credential and tool rules |
| `modules/agents/policies.tf` | Network grants for research sources |
| `modules/agents/instructions/` | Each role's instructions, which embed the JSON Schemas of its input and reply |
| `modules/agents/schemas/` | JSON Schemas of the trip request, research results, itinerary, and booking |

## Run It

1. Install the NemoClaw bundle's providers as a filesystem mirror, and pin their version in `versions.tf`.
2. Set `docker_host`, `gateway_endpoint`, `images`, `image_engine`, `ollama_image`, and `local_model` in `terraform.tfvars`.
   Set `bookings.url` to a Streamable HTTP MCP endpoint that the buyer's sandbox can reach. The service must expose the tools named in `bookings.tools`, which defaults to `get_quote` and `book_option`.
3. Export the keys on the host running OpenTofu. NemoClaw's OpenTofu provider reads them during apply. The defaults are `NVIDIA_API_KEY` for the hosted model, `BRAVE_API_KEY` for web search, and `BOOKINGS_API_KEY` for the booking service's bearer key.
   The buyer sends the booking credential's placeholder in its MCP `Authorization` header. OpenShell replaces the placeholder with the key and enforces the booking profile's tool rules.
4. Run `tofu init` and `tofu apply`.

Hosted providers retire model names over time. If the scheduler or buyer fails with HTTP 404 or 410 from the hosted model, list the models your endpoint and key can use (`GET /v1/models`, then try one) and set `frontier.model`.

An agent's configuration is fixed when its sandbox starts: Fabric runs one agent per sandbox.
Changing any of an agent's settings, such as its instructions or model, therefore replaces its sandbox, and the plan shows `module.agents.openshell_sandbox.agent["<role>"] must be replaced`.
Replacing a sandbox deletes its files; to keep files across replacements, mount a volume with `driver_config`, as `skills_volume` does for researchers.

To tear everything down, run `tofu destroy -var destroy=true`.

## Use It

The `agents` output lists, for each role, what invoking its agent needs.
OpenShell runs Fabric's `fabric-agent-ctl` in the agent's sandbox, which prints Fabric's result envelope:

```sh
invoke() {
  agent=$(tofu output -json agents | jq -c --arg role "$1" '.[$role]')
  openshell --workspace "$(jq -r .workspace <<<"$agent")" sandbox exec \
    -n "$(jq -r .sandbox <<<"$agent")" --no-tty -- \
    /opt/fabric/bin/fabric-agent-ctl invoke \
    --agent "$(jq -r .agent <<<"$agent")" \
    --runtime-id "$(jq -r .runtime_id <<<"$agent")" --input -
}
```

The envelope's `status` says whether Fabric completed the call, not whether the agent succeeded.
Check `result.status` for that, and read the agent's reply from `result.output`: a run can fail inside a completed call, for example when the hosted model rejects a request.

A trip then takes four steps:

1. Give each researcher the trip request, which matches `modules/agents/schemas/trip-request.json`, and keep each reply's `result.output`.
2. Give the scheduler one message with the request and all four results.
   It replies with an itinerary, and lists in `problems` any constraint it can't meet and any option it left out.
3. Review the itinerary yourself; nothing is booked without your approval.
4. Give the buyer the approved itinerary.
   It quotes every distinct option first, and books them only if every quote matches the itinerary; otherwise it books nothing and reports what changed.

## Not Yet Covered

The team needs a few things NemoClaw and its components don't provide yet:

- Agents don't call one another directly: a person or script passes results between them ([#13311](https://github.com/NVIDIA/NemoClaw/issues/13311), [#13312](https://github.com/NVIDIA/NemoClaw/issues/13312)).
- The approval step happens outside the agents ([#13314](https://github.com/NVIDIA/NemoClaw/issues/13314)).
- Each invocation must finish within `fabric-agent-ctl`'s 320-second deadline, which bounds how much one agent can do per call.

## Tried Live

Both trials ran this configuration before it was split into modules.

### Booking Authentication

In a smaller Docker Desktop deployment with one Hermes agent, a model fixture, and a test MCP booking service, the service received the expected bearer key on both `get_quote` and `book_option`.
Hermes returned the confirmation issued by the service.

### Earlier DGX Spark Trial

This trial predates booking-key authentication. [Original travel-team PR](https://github.com/NVIDIA/NemoClaw/pull/13393)

On an NVIDIA DGX Spark, with Nemotron 3 Nano on Ollama for the researchers, Nemotron 3 Super on NVIDIA's API for the scheduler and buyer, Brave web search, and a test booking service, one trip took about four minutes: researchers about 1¾ minutes two at a time, the scheduler 46 seconds, and the buyer 63 seconds to quote and book all 18 options.
Researchers cited real search results, but the small local model still filled in many prices, and search snippets give "from" fares rather than offers for the trip's dates; review prices before approving.

## Tested

`crates/nemoclaw-e2e/tests/integration/hcl/tests/travel-team.tftest.hcl` applies this directory unchanged under `tofu test` against the bundle's providers, with the Docker provider mocked and fakes for the image engine, gateway, and model server.
It checks each sandbox's providers, grants, and agent configuration, including the buyer's MCP header and the booking endpoint's profile.
It also checks that changing the hosted model replaces only the scheduler's and buyer's sandboxes, and that destroying removes everything.
It reports how long each OpenTofu command takes, as a benchmark of a realistic team.
