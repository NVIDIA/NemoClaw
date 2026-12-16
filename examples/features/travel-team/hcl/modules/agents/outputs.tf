# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Computed from the roles and their harnesses only, never from the models, so
# the inference layer can take it while this layer takes the inference layer's
# models.
output "callers" {
  description = "For each model, the agents that call it and their harnesses' executables, which its registration allows."
  value = {
    for model in ["local", "frontier"] : model => {
      agents = sort([for role, settings in local.roles : role if settings.model == model])
      binaries = sort(distinct(flatten([
        for role, settings in local.roles : local.binaries[role] if settings.model == model
      ])))
    }
  }
}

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
