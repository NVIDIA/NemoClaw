# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# Sandbox settings reach the gateway as written and report their service URLs.
# Changed, added, and removed service exposures, network rules, and middleware
# bindings update the sandbox in place; a changed filesystem path or mount, or a
# changed or removed CPU or memory limit, replaces it.

run "deploy" {
  assert {
    condition     = [for sandbox in local.openshell.created_sandboxes : sandbox.gpu_count if sandbox.name == "researcher"] == [1]
    error_message = "OpenShell must receive the requested GPU count."
  }
  assert {
    condition     = alltrue([for sandbox in local.openshell.created_sandboxes : sandbox.gpu_count == null if sandbox.name != "researcher"])
    error_message = "Omitting a GPU request must leave the sandbox without one."
  }
  assert {
    condition     = [for sandbox in local.openshell.created_sandboxes : sandbox.resources if sandbox.name == "researcher"] == [{ limits = { cpu = "1500m", memory = "4Gi" } }]
    error_message = "OpenShell must receive the CPU and memory limits as written: ${jsonencode(local.openshell.created_sandboxes)}"
  }
  assert {
    condition     = alltrue([for sandbox in local.openshell.created_sandboxes : sandbox.resources == null if sandbox.name != "researcher"])
    error_message = "Omitting CPU and memory must leave the sandbox without limits."
  }
  assert {
    condition = [for sandbox in local.openshell.created_sandboxes : sandbox.driver_config if sandbox.name == "researcher"] == [{
      docker = {
        mounts      = [{ type = "volume", source = "skills", target = "/sandbox/skills" }]
        tmpfs_bytes = 1048576
      }
    }]
    error_message = "The gateway must receive the driver configuration as written."
  }
  assert {
    condition = contains(local.openshell.exposures, [
      { service = "research", target_port = 8080, authorization_mode = "SERVICE_AUTHORIZATION_MODE_UNSPECIFIED" },
      { service = "writer", target_port = 7000, authorization_mode = "SERVICE_AUTHORIZATION_MODE_BEARER_PASSTHROUGH" },
    ])
    error_message = "The creation request must carry the exposures as written, leaving an omitted authorization mode to OpenShell: ${jsonencode(local.openshell.exposures)}"
  }
  assert {
    condition = terraform_data.caller.output == tomap({
      research = "http://team--researcher--research.services.fixture.test/"
      writer   = "http://team--researcher--writer.services.fixture.test/"
    })
    error_message = "Another resource must receive the reported service URLs in the same apply."
  }
  assert {
    condition     = [for sandbox in local.openshell.created_sandboxes : sandbox.providers if sandbox.name != "researcher"] == [[], []]
    error_message = "Sandboxes without providers must attach none."
  }
  assert {
    condition = [for sandbox in local.openshell.created_sandboxes : sandbox.policy_middlewares if sandbox.name == "researcher"] == [{
      guard = {
        name       = "guard"
        middleware = "decision-guard"
        order      = 10
        on_error   = "fail_closed"
        config     = { mode = "block", terms = ["forbidden"] }
        include    = ["docs.example.com"]
        exclude    = ["trusted.example.com"]
      }
    }]
    error_message = "The gateway must receive the middleware binding as written: ${jsonencode(local.openshell.created_sandboxes)}"
  }
}

# Reading the bound policy back, including its middleware binding, finds
# nothing to change.
run "unchanged" {
  assert {
    condition     = length(local.openshell.created_sandboxes) == 3
    error_message = "An unchanged apply must keep the sandbox and its middleware binding."
  }
}

# GetSandbox reports no URLs, so a refresh reads each service endpoint.
run "refresh" {
  plan_options { mode = refresh-only }
  assert {
    condition     = length(openshell_sandbox.agent.service_urls) == 2
    error_message = "A refresh must keep the service URLs."
  }
}

# One apply changes research's port, returns writer to the default
# authorization mode, and adds api.
run "change_services" {
  variables {
    services = {
      research = { target_port = 9090 }
      writer   = { target_port = 7000 }
      api      = { target_port = 8642, authorization_mode = "BEARER_PASSTHROUGH" }
    }
  }
  assert {
    condition     = length(local.openshell.created_sandboxes) == 3
    error_message = "Changing exposures must keep the sandbox."
  }
  assert {
    condition = { for key, endpoint in local.openshell.services : key => endpoint if startswith(key, "team/researcher/") } == {
      "team/researcher/api"      = { target_port = 8642, authorization_mode = "SERVICE_AUTHORIZATION_MODE_BEARER_PASSTHROUGH" }
      "team/researcher/research" = { target_port = 9090, authorization_mode = "SERVICE_AUTHORIZATION_MODE_STRIP" }
      "team/researcher/writer"   = { target_port = 7000, authorization_mode = "SERVICE_AUTHORIZATION_MODE_STRIP" }
    }
    error_message = "The gateway must hold research's new port, writer's default mode, and the added api: ${jsonencode(local.openshell.services)}"
  }
  assert {
    condition = terraform_data.caller.output == tomap({
      api      = "http://team--researcher--api.services.fixture.test/"
      research = "http://team--researcher--research.services.fixture.test/"
      writer   = "http://team--researcher--writer.services.fixture.test/"
    })
    error_message = "Another resource must receive the updated URLs in the same apply."
  }
}

run "remove_services" {
  variables { services = {} }
  assert {
    condition     = length(local.openshell.created_sandboxes) == 3
    error_message = "Removing every exposure must keep the sandbox."
  }
  assert {
    condition     = [for key in keys(local.openshell.services) : key if startswith(key, "team/researcher/")] == []
    error_message = "The gateway must hold none of the removed exposures: ${jsonencode(local.openshell.services)}"
  }
  assert {
    condition     = length(terraform_data.caller.output) == 0
    error_message = "Another resource must receive no URLs."
  }
}

# A changed network rule and middleware binding reach the running sandbox as
# its next policy revision, as `openshell policy set` sends them. The revision
# keeps the path OpenShell added when the sandbox started.
run "change_network_policy" {
  variables {
    services    = {}
    docs_host   = "reference.example.com"
    guard_terms = ["forbidden", "secret"]
  }
  assert {
    condition     = length(local.openshell.created_sandboxes) == 3
    error_message = "Changing network rules must keep the sandbox."
  }
  assert {
    condition = local.openshell.policies["team/researcher"] == {
      version    = 2
      read_only  = ["/usr", "/var/log"]
      read_write = ["/sandbox"]
      endpoints  = ["reference.example.com:443"]
      middlewares = {
        guard = {
          name       = "guard"
          middleware = "decision-guard"
          order      = 10
          on_error   = "fail_closed"
          config     = { mode = "block", terms = ["forbidden", "secret"] }
          include    = ["docs.example.com"]
          exclude    = ["trusted.example.com"]
        }
      }
    }
    error_message = "The gateway must hold the changed rule and binding as the sandbox's next revision: ${jsonencode(local.openshell.policies)}"
  }
}

# OpenShell applies filesystem paths only when a sandbox starts, so adding one
# replaces the sandbox.
run "add_filesystem_path" {
  variables {
    services    = {}
    docs_host   = "reference.example.com"
    guard_terms = ["forbidden", "secret"]
    read_only   = ["/usr", "/opt"]
  }
  assert {
    condition     = length(local.openshell.created_sandboxes) == 4 && length(local.openshell.sandboxes) == 3
    error_message = "Adding a filesystem path must replace the sandbox."
  }
}

run "change_mount" {
  variables {
    services = {}
    target   = "/sandbox/other"
  }
  assert {
    condition     = length(local.openshell.created_sandboxes) == 5 && length(local.openshell.sandboxes) == 3
    error_message = "A changed mount must replace the sandbox."
  }
}

# OpenShell can't resize a running sandbox, so a new memory limit replaces it.
run "change_memory" {
  variables {
    services = {}
    target   = "/sandbox/other"
    memory   = "8Gi"
  }
  assert {
    condition     = length(local.openshell.created_sandboxes) == 6 && length(local.openshell.sandboxes) == 3
    error_message = "A changed memory limit must replace the sandbox."
  }
  assert {
    condition     = [for sandbox in local.openshell.created_sandboxes : sandbox.resources.limits.memory if sandbox.name == "researcher"][3] == "8Gi"
    error_message = "The replacement must request the new memory limit: ${jsonencode(local.openshell.created_sandboxes)}"
  }
}

# Omitting a limit sets none, so removing one replaces the sandbox and keeps the other limit.
run "remove_cpu" {
  variables {
    services = {}
    target   = "/sandbox/other"
    cpu      = null
    memory   = "8Gi"
  }
  assert {
    condition     = length(local.openshell.created_sandboxes) == 7 && length(local.openshell.sandboxes) == 3
    error_message = "Removing the CPU limit must replace the sandbox."
  }
  assert {
    condition     = jsonencode([for sandbox in local.openshell.created_sandboxes : sandbox.resources if sandbox.name == "researcher"][4]) == jsonencode({ limits = { memory = "8Gi" } })
    error_message = "The replacement must request only the memory limit: ${jsonencode(local.openshell.created_sandboxes)}"
  }
}

run "remove_memory" {
  variables {
    services = {}
    target   = "/sandbox/other"
    cpu      = null
    memory   = null
  }
  assert {
    condition     = length(local.openshell.created_sandboxes) == 8 && length(local.openshell.sandboxes) == 3
    error_message = "Removing the memory limit must replace the sandbox."
  }
  assert {
    condition     = [for sandbox in local.openshell.created_sandboxes : sandbox.resources == null if sandbox.name == "researcher"][5]
    error_message = "The replacement must have no limits: ${jsonencode(local.openshell.created_sandboxes)}"
  }
}

# Teardown mode lets the test's cleanup delete the workspace.
run "teardown" {
  variables {
    services   = {}
    target     = "/sandbox/other"
    cpu        = null
    memory     = null
    destroying = true
  }
}
