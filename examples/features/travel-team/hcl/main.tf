# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# A travel planning team: four researchers, a scheduler, and a buyer, each an
# agent in its own OpenShell sandbox with its own model and network policy.
# README.md describes the team, and how to run its workflow.
#
# Each layer is a local module. The root passes each one its variables and the
# other layers' outputs.

# The gateway layer: an existing OpenShell gateway, and the team's workspace on
# it.
module "gateway" {
  source    = "./modules/gateway"
  endpoint  = var.gateway_endpoint
  workspace = var.workspace
}

# The inference layer: the local model server and the hosted model, each
# registered in the workspace for the executables that call it.
module "inference" {
  source                 = "./modules/inference"
  gateway                = module.gateway.gateway
  workspace              = module.gateway.workspace
  callers                = module.agents.callers
  ollama_image           = var.ollama_image
  local_model            = var.local_model
  hardware_profile       = var.hardware_profile
  model_memory_gib       = var.model_memory_gib
  model_bind_address     = var.model_bind_address
  model_endpoint         = var.model_endpoint
  sandbox_model_endpoint = var.sandbox_model_endpoint
  frontier               = var.frontier
}

# The agents layer: each role's sandbox and agent, and the web search and
# booking registrations they use. It names the agents that call each model and
# their executables, and each sandbox attaches its model's registration.
module "agents" {
  source           = "./modules/agents"
  gateway          = module.gateway.gateway
  workspace        = module.gateway.workspace
  models           = module.inference.models
  images           = var.images
  image_engine     = var.image_engine
  search           = var.search
  research_sources = var.research_sources
  bookings         = var.bookings
  skills_volume    = var.skills_volume
}
