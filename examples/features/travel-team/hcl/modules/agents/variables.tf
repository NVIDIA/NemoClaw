# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

variable "gateway" {
  description = "The gateway's ref, from the gateway layer."
  type = object({
    type                = string
    endpoint            = string
    kubernetes          = string
    credential_env      = string
    tls_ca_env          = string
    tls_certificate_env = string
    tls_key_env         = string
  })
}
variable "workspace" {
  description = "The workspace's ref, from the gateway layer."
  type        = object({ type = string, name = string, owner = string })
}
variable "models" {
  description = "Each model by the name roles use, from the inference layer: its registration's ref, the model's name, its endpoint as sandboxes reach it, and the variable sandboxes see its key in, empty for a model that takes none."
  type = map(object({
    registration = object({ type = string, registration = string })
    name         = string
    endpoint     = string
    key_env      = string
  }))
}
variable "images" {
  description = "Agent images by harness, pinned by digest."
  type        = object({ hermes = string })
}
variable "image_engine" {
  description = "Engine that holds the agent images, read for their Fabric catalogs."
  type        = string
}
variable "search" {
  description = "Web search for the researchers: brave or tavily, and the variable holding its API key."
  type        = object({ provider = string, credential_env = string })
}
variable "research_sources" {
  description = "HTTPS hosts each researcher may read with GET, besides web search."
  type        = map(list(string))
}
variable "bookings" {
  description = "The booking service the buyer reaches over MCP Streamable HTTP, the only tools it may call, and the variable holding its API key."
  type        = object({ url = string, tools = list(string), credential_env = string })
}
variable "skills_volume" {
  description = "Optional Docker volume of research skills, mounted into each researcher's sandbox; null mounts nothing."
  type        = string
}
