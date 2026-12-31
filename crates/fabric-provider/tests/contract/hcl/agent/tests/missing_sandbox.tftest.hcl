# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# A sandbox that is already gone took its agent with it. A refresh plans both
# again; removing the agent succeeds without a refresh, so the removal itself
# meets the absence.

run "deploy" {}

run "lose_sandbox" {
  variables { fixture = { change = { forget_sandboxes = true } } }
  plan_options { target = [data.fixture_state.gateway] }
}

run "recreate_sandbox_and_agent" {
  assert {
    condition     = values(local.openshell.sandboxes) == [openshell_sandbox.agent[0].id]
    error_message = "The missing sandbox must be created again."
  }
  assert {
    condition     = length(local.openshell.fabric_starts) == 2 && local.openshell.fabric_starts[openshell_sandbox.agent[0].id] == 1 && local.stops == 0
    error_message = "The agent must start once in the new sandbox."
  }
}

run "reapply_unchanged" {
  assert {
    condition     = sum(values(local.openshell.fabric_starts)) == 2
    error_message = "An unchanged apply must not restart the recreated agent."
  }
}

run "lose_sandbox_again" {
  variables { fixture = { change = { forget_sandboxes = true } } }
  plan_options { target = [data.fixture_state.gateway] }
}

run "remove_agent" {
  variables { agent = false }
  plan_options { refresh = false }
}

run "teardown" {
  variables {
    enabled    = false
    destroying = true
  }
}
