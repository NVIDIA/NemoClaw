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
variable "callers" {
  description = "For each model, the agents that call it and their harnesses' executables, from the agents layer."
  type = object({
    local    = object({ agents = list(string), binaries = list(string) })
    frontier = object({ agents = list(string), binaries = list(string) })
  })
}
variable "ollama_image" {
  description = "Managed Ollama runtime image, pinned by digest."
  type        = string
}
variable "local_model" {
  description = "The Ollama model, pinned by digest."
  type        = object({ name = string, digest = string })
}
variable "hardware_profile" {
  description = "The GPU host's hardware profile, which sizes Ollama's memory budget."
  type        = string
}
variable "model_memory_gib" {
  description = "GPU memory, in GiB, the model server may use for weights and runtime headroom."
  type        = number
}
variable "model_bind_address" {
  description = "Host address the model server publishes its port on."
  type        = string
}
variable "model_endpoint" {
  description = "Ollama's OpenAI-compatible URL from this machine, ending in /v1."
  type        = string
}
variable "sandbox_model_endpoint" {
  description = "Ollama's OpenAI-compatible URL from the gateway and sandboxes, ending in /v1; null uses model_endpoint."
  type        = string
}
variable "frontier" {
  description = "Hosted model: an OpenAI-compatible endpoint ending in /v1, the model, and the variable holding its API key."
  type        = object({ endpoint = string, model = string, credential_env = string })
}
