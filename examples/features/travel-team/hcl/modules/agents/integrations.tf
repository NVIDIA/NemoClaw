# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# The researchers' web search and the buyer's booking service: each an API
# registration that holds its credential and admits only its rules.

locals {
  # Each search API's host, how it takes the key, and the only requests the
  # researchers' search tools make.
  search_apis = {
    brave = {
      endpoint    = "https://api.search.brave.com"
      auth_style  = "header"
      header_name = "X-Subscription-Token"
      rules       = [{ method = "GET", path = "/res/v1/web/search" }]
    }
    tavily = {
      endpoint    = "https://api.tavily.com"
      auth_style  = "bearer"
      header_name = null
      rules       = [{ method = "POST", path = "/search" }, { method = "POST", path = "/extract" }]
    }
  }
  search_api = local.search_apis[var.search.provider]
}

# Web search, attached to researchers only.
resource "openshell_api" "research" {
  gateway        = var.gateway
  workspace      = var.workspace
  name           = "research"
  endpoints      = [local.search_api.endpoint]
  credential_env = var.search.credential_env
  auth_style     = local.search_api.auth_style
  header_name    = local.search_api.header_name
  # The researchers run Hermes, whose Brave plugin reads its key from
  # BRAVE_SEARCH_API_KEY.
  sandbox_env = var.search.provider == "brave" ? "BRAVE_SEARCH_API_KEY" : "TAVILY_API_KEY"
  binaries    = local.search_binaries

  rest {
    dynamic "rules" {
      for_each = local.search_api.rules
      content {
        allow {
          method = rules.value.method
          path   = rules.value.path
        }
      }
    }
  }
}

locals {
  booking_rules = concat(
    [for method in ["initialize", "notifications/initialized", "tools/list"] : { method = method, tool = null }],
    [for tool in var.bookings.tools : { method = "tools/call", tool = tool }],
  )
}

# The booking service's credential and MCP policy, attached to the buyer only.
resource "openshell_api" "bookings" {
  gateway        = var.gateway
  workspace      = var.workspace
  name           = "bookings"
  endpoints      = [var.bookings.url]
  credential_env = var.bookings.credential_env
  binaries       = local.binaries.buyer

  mcp {
    dynamic "rules" {
      for_each = local.booking_rules
      content {
        allow {
          method = rules.value.method
          dynamic "tool" {
            for_each = rules.value.tool == null ? [] : [rules.value.tool]
            content {
              value = tool.value
            }
          }
        }
      }
    }
  }
}
