# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# The team's six agents, each in its own sandbox, from one table of roles.

terraform {
  required_providers {
    openshell = { source = "nvidia.github.io/nemoclaw/openshell" }
    fabric    = { source = "nvidia.github.io/nemoclaw/fabric" }
  }
}

locals {
  # What each researcher looks into. A key names the researcher's sandbox and
  # agent.
  researchers = {
    flights     = "flights for each leg of the trip: nonstop and one-stop options, fares, fare rules, and baggage allowances"
    stays       = "places to stay near each stop's points of interest: hotels and apartments, nightly rates, cancellation terms, and reviews"
    transport   = "getting around: airport transfers, transit passes, trains between cities, and car rental where transit is poor"
    attractions = "things to do at each stop: attractions, opening hours, ticket prices, advance booking requirements, and seasonal closures"
  }

  harnesses = {
    hermes = { adapter_id = "nvidia.fabric.hermes", image = var.images.hermes }
  }

  # Every agent's sandbox, from one table: its harness, its model, and whether
  # it searches the web. Agent configurations follow below, one per role.
  roles = merge(
    { for topic in keys(local.researchers) : topic => { harness = "hermes", model = "local", search = true } },
    {
      scheduler = { harness = "hermes", model = "frontier", search = false }
      buyer     = { harness = "hermes", model = "frontier", search = false }
    },
  )

  # Each role's harness executables, which its grants and registrations allow.
  binaries        = { for role, harness in data.fabric_harness.agent : role => jsondecode(harness.launch_json).binaries }
  search_binaries = sort(distinct(flatten([for role, settings in local.roles : local.binaries[role] if settings.search])))

  # Where the optional skills volume appears in researchers' sandboxes.
  skills_path = "/sandbox/skills"

  # The JSON Schemas that structure each hand-off, embedded in instructions
  # without their license comment.
  schemas = {
    for name in ["trip-request", "research-result", "itinerary", "booking"] : name => jsonencode({
      for key, value in jsondecode(file("${path.module}/schemas/${name}.json")) : key => value if key != "$comment"
    })
  }

  # Instructions are Markdown templates; their license comments are not
  # instructions.
  instructions = {
    for role, text in merge(
      {
        for topic, focus in local.researchers : topic => templatefile("${path.module}/instructions/researcher.md.tftpl", {
          topic  = topic
          focus  = focus
          trip   = local.schemas["trip-request"]
          result = local.schemas["research-result"]
        })
      },
      {
        scheduler = templatefile("${path.module}/instructions/scheduler.md.tftpl", {
          topics    = keys(local.researchers)
          trip      = local.schemas["trip-request"]
          result    = local.schemas["research-result"]
          itinerary = local.schemas["itinerary"]
        })
        buyer = templatefile("${path.module}/instructions/buyer.md.tftpl", {
          tools     = var.bookings.tools
          itinerary = local.schemas["itinerary"]
          booking   = local.schemas["booking"]
        })
      },
    ) : role => trimspace(replace(text, "/(?s)<!--.*?-->/", ""))
  }
}

# Each agent's configuration, built once. It configures the agent, and a change
# to it replaces the agent's sandbox: Fabric starts one agent per sandbox.
# Every value is known when planning, so an unchanged team plans no changes;
# the model's readiness read gates agents through their inference
# registrations instead.
locals {
  models = {
    for name, model in var.models : name => {
      # Hermes's custom profile is for OpenAI-compatible servers such as
      # Ollama and NVIDIA's API; it sends the reasoning_effort that turns
      # reasoning off, as Fabric's Hermes adapter asks by default.
      provider = "custom"
      model    = model.name
      base_url = model.endpoint
      # Sandboxes see a model's key in its registration's variable, not in the
      # variable that holds it on this machine. A model that takes no key gets
      # NEMOCLAW_ANONYMOUS_API_KEY, which the harness's launch sets.
      api_key_env = coalesce(model.key_env, "NEMOCLAW_ANONYMOUS_API_KEY")
    }
  }

  behavior = merge(
    {
      for topic, focus in local.researchers : topic => {
        description = "Researches ${focus}."
        temperature = 0.2
        max_tokens  = 2048
        max_turns   = 16
      }
    },
    {
      scheduler = {
        description = "Composes a day-by-day itinerary from the researchers' findings."
        temperature = 0.3
        max_tokens  = 8192
        max_turns   = 12
      }
      buyer = {
        description = "Books exactly what a person approved."
        temperature = 0
        max_tokens  = 4096
        max_turns   = 24
      }
    },
  )

  agent_configs = {
    for role, settings in local.roles : role => merge(
      local.behavior[role], local.models[settings.model],
      {
        instructions = local.instructions[role]
        # The buyer reaches the booking service over MCP.
        bookings = role == "buyer"
        # Researchers read the folder of skills on the optional volume.
        skills = settings.search && var.skills_volume != null ? [local.skills_path] : []
        # Hermes enables exactly the toolsets listed, and all of its defaults
        # without a list. Researchers only search, the scheduler only delegates
        # its feasibility review, and the buyer only uses the booking service's
        # MCP toolset.
        tools = settings.search ? ["web"] : role == "scheduler" ? ["delegation"] : ["bookings"]
      },
      role == "buyer" ? {
        booking_mcp = {
          url     = var.bookings.url
          headers = { Authorization = "Bearer $${NEMOCLAW_API_BOOKINGS_KEY}" }
          rules   = local.booking_rules
        }
      } : {},
    )
  }
}

data "fabric_harness" "agent" {
  for_each   = local.roles
  image      = local.harnesses[each.value.harness].image
  adapter_id = local.harnesses[each.value.harness].adapter_id
  agent_name = each.key
  engine     = var.image_engine
}

# Holds each agent's configuration so that a change replaces its sandbox.
resource "terraform_data" "agent_config" {
  for_each = local.agent_configs
  input    = jsonencode(each.value)
}

resource "openshell_sandbox" "agent" {
  for_each    = local.roles
  gateway     = var.gateway
  workspace   = var.workspace
  owner       = var.workspace.owner
  name        = each.key
  image       = local.harnesses[each.value.harness].image
  launch_json = data.fabric_harness.agent[each.key].launch_json
  # Each sandbox attaches one inference registration, so each agent has exactly
  # one model: researchers the local one, the scheduler and buyer the hosted one.
  providers = concat(
    [var.models[each.value.model].registration],
    each.value.search ? [openshell_api.research.ref] : [],
    each.key == "buyer" ? [openshell_api.bookings.ref] : [],
  )
  # The skills volume, for researchers, mounted with OpenShell's defaults.
  driver_config = each.value.search && var.skills_volume != null ? jsonencode({
    docker = { mounts = [{ type = "volume", source = var.skills_volume, target = local.skills_path }] }
  }) : null
  policy {
    dynamic "managed" {
      for_each = local.grants[each.key]
      content {
        name = managed.key
        dynamic "binaries" {
          for_each = local.binaries[each.key]
          content {
            path = binaries.value
          }
        }
        endpoints {
          host        = managed.value
          port        = 443
          protocol    = "rest"
          enforcement = "enforce"
          rules {
            allow {
              method = "GET"
              path   = "/**"
            }
          }
        }
      }
    }
  }
  lifecycle {
    replace_triggered_by = [terraform_data.agent_config[each.key]]
  }
}

resource "fabric_agent" "agent" {
  for_each    = local.agent_configs
  gateway     = var.gateway
  sandbox     = openshell_sandbox.agent[each.key].ref
  harness     = data.fabric_harness.agent[each.key].ref
  name        = each.key
  description = each.value.description
  instructions {
    system {
      content = each.value.instructions
      mode    = "replace"
    }
  }
  models "default" {
    provider    = each.value.provider
    model       = each.value.model
    base_url    = each.value.base_url
    api_key_env = each.value.api_key_env
    temperature = each.value.temperature
    max_tokens  = each.value.max_tokens
  }
  runtime {
    max_turns = each.value.max_turns
  }
  dynamic "tools" {
    for_each = each.value.tools == null ? [] : [each.value.tools]
    content {
      enabled = tools.value
    }
  }
  dynamic "skills" {
    for_each = length(each.value.skills) > 0 ? [each.value.skills] : []
    content {
      # Hermes finds each skill in a folder of skills, and the agent doesn't
      # start when two of them share a name.
      dynamic "directories" {
        for_each = skills.value
        content {
          folder = directories.value
        }
      }
      duplicates = "reject"
    }
  }
  # The booking registration enforces the MCP rules and replaces the header's
  # placeholder with the stored key.
  dynamic "mcp" {
    for_each = each.value.bookings ? [each.value.booking_mcp] : []
    content {
      servers "bookings" {
        transport      = "streamable-http"
        url            = mcp.value.url
        exposure       = "harness_native"
        custom_headers = mcp.value.headers
      }
    }
  }
}
