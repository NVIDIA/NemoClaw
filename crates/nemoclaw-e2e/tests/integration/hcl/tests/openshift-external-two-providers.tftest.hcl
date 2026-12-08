# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# An OpenShift gateway with a hosted OpenAI-compatible provider and an NVIDIA provider.
# The gateway uses no engine, so nothing is mocked.

# Declare the fixtures before the deployment's first plan reads them.
run "fixtures" {
  command = plan

  module {
    source = "./cases/openshift-external-two-providers"
  }

  plan_options {
    target = [data.fixture_state.setup]
  }
}

run "deploy" {
  module {
    source = "./cases/openshift-external-two-providers"
  }
}

# A second apply changes nothing: it reads what deploy produced, including
# data sources that only apply reads.
run "verify" {

  module {
    source = "./cases/openshift-external-two-providers"
  }

  assert {
    condition = (
      data.openshell_gateway.apply.compatible
      && module.observed.engine.requests == []
      && data.fabric_harness.researcher.adapter_id == "nvidia.fabric.hermes"
    )
    error_message = "The OpenShift gateway or the harnesses from the metadata bundle were not found."
  }

  # Each registration holds its own API's base URL and the credential from its
  # provider's environment variable: the hosted provider's in one, and NVIDIA's
  # in one for each harness. OpenShell takes an OpenAI-compatible API's base
  # URL in OPENAI_BASE_URL.
  assert {
    condition = (
      alltrue([
        for registration in values(module.observed.registrations) :
        registration.config == { OPENAI_BASE_URL = "${module.observed.http.endpoint}/v1" }
      ])
      && sort([for registration in values(module.observed.registrations) : one(values(registration.credentials))]) == tolist([
        "env:HOSTED_API_KEY", "env:NVIDIA_INFERENCE_API_KEY", "env:NVIDIA_INFERENCE_API_KEY"
      ])
    )
    error_message = "A registration's API, base URL, or credential differs from its provider."
  }

  # The OpenClaw sandbox names the hosted binding and one NVIDIA binding;
  # the Hermes sandbox names only its own NVIDIA binding.
  assert {
    condition = (
      contains([for provider in module.observed.agents.assistant.providers : values(module.observed.registrations[provider].credentials)], ["env:HOSTED_API_KEY"])
      && length(module.observed.agents.assistant.providers) == 2
      && length(module.observed.agents.researcher.providers) == 1
      && length(setintersection(module.observed.agents.assistant.providers, module.observed.agents.researcher.providers)) == 0
    )
    error_message = "A sandbox names another agent's binding or misses its own."
  }

  # OpenClaw starts with both routes, the hosted one by default; Hermes with one.
  # Each route reads its key from the variable in which a registration that its
  # sandbox names holds the route's provider's credential.
  assert {
    condition = (
      module.observed.agents.assistant.start.configuration == jsondecode(terraform_data.agent_assistant.input)
      && module.observed.agents.researcher.start.configuration == jsondecode(terraform_data.agent_researcher.input)
      && alltrue([
        for route in [
          { sandbox = "assistant", name = "smart", credential = "env:HOSTED_API_KEY" },
          { sandbox = "assistant", name = "fast", credential = "env:NVIDIA_INFERENCE_API_KEY" },
          { sandbox = "researcher", name = "primary", credential = "env:NVIDIA_INFERENCE_API_KEY" },
        ] :
        contains(
          [for provider in module.observed.agents[route.sandbox].providers : module.observed.registrations[provider].credentials],
          { (module.observed.agents[route.sandbox].start.configuration.models[route.name].api_key_env) = route.credential }
        )
      ])
      && module.observed.agents.assistant.start.configuration.models.default == module.observed.agents.assistant.start.configuration.models.smart
      && module.observed.http.requests == []
    )
    error_message = "An agent did not start with its routes and key names, or inference was called."
  }
}

# Verify's apply kept every identity on the OpenShift gateway: no gateway
# change, the same sandboxes and registrations, and no agent started again.
# var.baseline is what verify observed after deploy.
run "unchanged" {
  command = plan

  module {
    source = "./cases/openshift-external-two-providers"
  }

  variables {
    baseline = run.verify.baseline
  }

  assert {
    condition     = module.observed.openshell.effects == var.baseline.effects
    error_message = "An unchanged apply changed the gateway."
  }

  assert {
    condition = (
      module.observed.openshell.sandboxes == var.baseline.sandboxes
      && toset(module.observed.openshell.registrations) == toset(var.baseline.registrations)
    )
    error_message = "An unchanged apply replaced a sandbox or a registration."
  }

  assert {
    condition     = module.observed.openshell.fabric_starts == var.baseline.fabric_starts
    error_message = "An unchanged apply started an agent again."
  }
}

# OpenTofu removes what the last applying run applied, with its variables:
# this run permits deletion, as the SDK's teardown graph does.
run "teardown" {
  module {
    source = "./cases/openshift-external-two-providers"
  }

  variables {
    permit_destroy = true
  }
}
