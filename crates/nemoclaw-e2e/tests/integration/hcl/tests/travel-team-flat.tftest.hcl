# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Apply the single-root travel-team HCL example unchanged with the bundle's
# providers, then check its role-to-model and tool wiring against fixtures.

mock_provider "docker" {}

run "fixtures" {
  module {
    source = "./modules/observed"
  }

  variables {
    declare = jsonencode({
      compute_driver = "docker"
      models         = ["nemotron-mini:4b"]
      images = [{
        reference      = "hermes@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        id             = "sha256:hermes"
        fabric_catalog = true
      }]
    })
  }
}

run "deploy" {
  module {
    source = "./examples/features/travel-team/hcl-flat"
  }

  variables {
    docker_host            = "unix:///mocked/docker.sock"
    gateway_endpoint       = run.fixtures.openshell.endpoint
    images                 = { hermes = "hermes@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
    image_engine           = run.fixtures.engine.endpoint
    ollama_image           = "ollama-runtime@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    local_model            = { name = "nemotron-mini:4b", digest = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" }
    model_endpoint         = "${run.fixtures.http.endpoint}/v1"
    sandbox_model_endpoint = "http://10.0.0.8:11434/v1"
    frontier = {
      endpoint       = "${run.fixtures.http.endpoint}/v1"
      model          = "nvidia/nemotron-3.5-super-vl-120b-a12b"
      credential_env = "NVIDIA_API_KEY"
    }
    search = {
      provider       = "brave"
      credential_env = "BRAVE_API_KEY"
    }
    bookings = {
      url            = "https://bookings.example.com/mcp"
      tools          = ["get_quote", "book_option"]
      credential_env = "BOOKINGS_API_KEY"
    }
    skills_volume = "travel-skills"
  }

  assert {
    condition     = alltrue([for agent in values(output.agents) : agent.runtime_id != ""])
    error_message = "An agent reports no runtime."
  }
}

run "observe" {
  module {
    source = "./modules/observed"
  }

  assert {
    condition     = length(output.registrations) == 4
    error_message = "The team does not register two models, web search, and the booking service."
  }

  assert {
    condition = { for role, agent in output.agents : role => join(" ", sort(agent.providers)) } == {
      flights     = "local research"
      stays       = "local research"
      transport   = "local research"
      attractions = "local research"
      scheduler   = "frontier"
      buyer       = "bookings frontier"
    }
    error_message = "A role does not attach the same model and tools as the layered example."
  }

  assert {
    condition = { for role, agent in output.agents : role => agent.start.configuration.tools.enabled } == {
      flights   = ["web"], stays = ["web"], transport = ["web"], attractions = ["web"]
      scheduler = ["delegation"], buyer = ["bookings"]
    }
    error_message = "A role did not start with the expected toolsets."
  }

  assert {
    condition = (
      output.agents.flights.start.configuration.models.default.model == "nemotron-mini:4b"
      && output.agents.buyer.start.configuration.mcp.servers.bookings.url == "https://bookings.example.com/mcp"
      && try(output.agents.buyer.start.configuration.mcp.servers.bookings.custom_headers.Authorization, "") == "Bearer $${NEMOCLAW_API_BOOKINGS_KEY}"
    )
    error_message = "The researcher model or buyer's credentialed booking service is missing."
  }

  assert {
    condition = (
      output.agents.scheduler.policy_endpoints == []
      && contains(output.agents.flights.policy_endpoints, "api.flights.example.com:443")
      && output.agents.buyer.policy_endpoints == []
      && try(tolist(output.openshell.profiles["nemoclaw-api-bookings"].endpoints), []) == tolist(["bookings.example.com:443/mcp"])
    )
    error_message = "A role has an incorrect grant or booking profile."
  }
}

run "teardown" {
  module {
    source = "./examples/features/travel-team/hcl-flat"
  }

  variables {
    docker_host            = "unix:///mocked/docker.sock"
    gateway_endpoint       = run.observe.openshell.endpoint
    images                 = { hermes = "hermes@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
    image_engine           = run.observe.engine.endpoint
    ollama_image           = "ollama-runtime@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    local_model            = { name = "nemotron-mini:4b", digest = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" }
    model_endpoint         = "${run.observe.http.endpoint}/v1"
    sandbox_model_endpoint = "http://10.0.0.8:11434/v1"
    frontier = {
      endpoint       = "${run.observe.http.endpoint}/v1"
      model          = "nvidia/nemotron-3.5-super-vl-120b-a12b"
      credential_env = "NVIDIA_API_KEY"
    }
    search = {
      provider       = "brave"
      credential_env = "BRAVE_API_KEY"
    }
    bookings = {
      url            = "https://bookings.example.com/mcp"
      tools          = ["get_quote", "book_option"]
      credential_env = "BOOKINGS_API_KEY"
    }
    skills_volume = "travel-skills"
    destroy       = true
  }
}
