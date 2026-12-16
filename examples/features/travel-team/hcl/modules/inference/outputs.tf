# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

output "models" {
  description = "Each model's registration, which sandboxes attach, and what an agent needs to call it: the model's name, its endpoint as sandboxes reach it, and the variable sandboxes see its key in, empty for a model that takes none."
  value = {
    local = {
      registration = openshell_inference.local.ref
      name         = var.local_model.name
      endpoint     = local.local_server.endpoint
      key_env      = openshell_inference.local.sandbox_env
    }
    frontier = {
      registration = openshell_inference.frontier.ref
      name         = var.frontier.model
      endpoint     = var.frontier.endpoint
      key_env      = openshell_inference.frontier.sandbox_env
    }
  }
}
