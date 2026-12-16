# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# Credentials a sandbox's tools use: a search API that admits only the requests
# its REST rules list, and an MCP API, each owning an OpenShell profile and
# registration.
terraform {
  required_providers {
    openshell = { source = "nvidia.github.io/nemoclaw/openshell" }
    fixture   = { source = "nvidia.github.io/nemoclaw/fixture" }
  }
}
variable "endpoint" { type = string }
variable "enabled" { default = true }
variable "sandbox" { default = true }
variable "search" { default = true }
variable "destroying" { default = false }
variable "sandbox_env" { default = "BRAVE_SEARCH_API_KEY" }
variable "api_endpoints" { default = ["https://booking.example.com/mcp"] }
variable "api_sandbox_env" { default = null }
variable "api_credential_env" { default = "NEMOCLAW_TEST_BOOKING_KEY" }
variable "auth_style" { default = null }
variable "header_name" { default = null }
variable "path_template" { default = null }
provider "openshell" {
  destroy = var.destroying
}
locals {
  gateway = {
    type                = "openshell_gateway"
    endpoint            = var.endpoint
    credential_env      = ""
    tls_ca_env          = ""
    tls_certificate_env = ""
    tls_key_env         = ""
    kubernetes          = ""
  }
}
resource "openshell_workspace" "example" {
  gateway    = local.gateway
  name       = "credentials"
  owner      = "credentials-owner"
  generation = "workspace-generation"
}
resource "openshell_api" "search" {
  count          = var.enabled && var.search ? 1 : 0
  gateway        = local.gateway
  workspace      = openshell_workspace.example.ref
  name           = "search"
  endpoints      = ["https://api.search.brave.com"]
  credential_env = "NEMOCLAW_TEST_BRAVE_KEY"
  auth_style     = "header"
  header_name    = "X-Subscription-Token"
  # Hermes's Brave plugin reads this variable.
  sandbox_env = var.sandbox_env
  rest {
    rules {
      allow {
        method = "GET"
        path   = "/res/v1/web/search"
      }
    }
  }
  binaries = ["/usr/bin/curl"]
}
resource "openshell_api" "booking" {
  count          = var.enabled ? 1 : 0
  gateway        = local.gateway
  workspace      = openshell_workspace.example.ref
  name           = "booking"
  endpoints      = var.api_endpoints
  sandbox_env    = var.api_sandbox_env
  credential_env = var.api_credential_env
  auth_style     = var.auth_style
  header_name    = var.header_name
  path_template  = var.path_template
  binaries       = ["/usr/bin/curl"]
}
resource "openshell_sandbox" "buyer" {
  count      = var.enabled && var.sandbox ? 1 : 0
  gateway    = local.gateway
  workspace  = openshell_workspace.example.ref
  name       = "buyer"
  owner      = openshell_workspace.example.owner
  generation = "sandbox-generation"
  image      = "fixture@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  # What the sandbox runs does not matter here.
  launch_json = jsonencode({
    command     = ["/usr/bin/curl"]
    environment = {}
    policy      = { version = 1, network_policies = {} }
    binaries    = ["/usr/bin/curl"]
    metadata    = {}
  })
  providers = concat(openshell_api.search[*].ref, openshell_api.booking[*].ref)
  policy {}
}
