# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Upgrading a Hermes agent's image, whose sandbox keeps /sandbox/artifacts and
# /sandbox/workspace on volumes, the supported path that nemoclaw apply
# doesn't refuse: the new image replaces the sandbox, the new sandbox mounts
# the same volumes, and the agent starts again with kept state under the same
# name, so Fabric hands it the folder the old runtime used and its sessions
# stay there.
# That Hermes lists those sessions needs real Hermes; the live suite owns it.
# docker-hermes-kept-state.tftest.hcl covers the same replacement forced
# without an image change.

# Docker is mocked. Its alias follows from the runner's engine socket, and
# its IDs match what the fixtures module declares to the engine.
mock_provider "docker" {
  alias = "engine_23ddaef7520a85fde258e31aae3cf758"

  mock_resource "docker_image" {
    defaults = { image_id = "sha256:0000000000000000000000000000000000000000000000000000000000000001" }
  }
}

override_resource {
  target = docker_container.managed_gateway_runtime
  values = { id = "fixture-gateway-container" }
}

run "fixtures" {
  command = plan

  module {
    source = "./cases/docker-hermes-kept-state"
  }

  plan_options {
    target = [data.fixture_state.setup]
  }
}

run "deploy" {
  module {
    source = "./cases/docker-hermes-kept-state"
  }
}

run "upgrade_image" {
  module {
    source = "./cases/docker-hermes-kept-state"
  }

  variables {
    sandbox_images = { hermes = "nc-fabric@sha256:1111111111111111111111111111111111111111111111111111111111111111" }
  }
}

# An unchanged apply after the upgrade. It plans after the upgrade finished,
# so its assertions read what the upgrade did.
run "reapply" {
  module {
    source = "./cases/docker-hermes-kept-state"
  }

  variables {
    sandbox_images = { hermes = "nc-fabric@sha256:1111111111111111111111111111111111111111111111111111111111111111" }
  }

  assert {
    condition = [
      for exec in module.observed.openshell.execs :
      contains(exec.command, "start") ? "start" : "stop"
      if contains(exec.command, "start") || contains(exec.command, "stop")
    ] == ["start", "stop", "start"]
    error_message = "The old runtime was not stopped before the agent started in the upgraded sandbox."
  }

  assert {
    condition = (
      length(module.observed.openshell.created_sandboxes) == 2
      && module.observed.openshell.created_sandboxes[0].image != "nc-fabric@sha256:1111111111111111111111111111111111111111111111111111111111111111"
      && module.observed.openshell.created_sandboxes[1].image == "nc-fabric@sha256:1111111111111111111111111111111111111111111111111111111111111111"
    )
    error_message = "The upgrade did not replace the sandbox with one running the new image."
  }
}

# Teardown's plan observes what the upgrade and reapply left.
run "teardown" {
  module {
    source = "./cases/docker-hermes-kept-state"
  }

  variables {
    sandbox_images = { hermes = "nc-fabric@sha256:1111111111111111111111111111111111111111111111111111111111111111" }
    permit_destroy = true
  }

  assert {
    condition = (
      length(module.observed.openshell.created_sandboxes) == 2
      && module.observed.openshell.sandboxes.hermes == module.observed.openshell.created_sandboxes[1].id
    )
    error_message = "The upgrade did not replace the Hermes sandbox with exactly one new sandbox."
  }

  assert {
    condition = alltrue([
      for sandbox in module.observed.openshell.created_sandboxes :
      contains(sandbox.driver_config.docker.mounts, {
        type      = "volume"
        source    = "hermes-artifacts"
        target    = "/sandbox/artifacts"
        read_only = false
      })
    ])
    error_message = "A Hermes sandbox does not mount the artifacts volume on /sandbox/artifacts."
  }

  assert {
    condition = alltrue([
      for sandbox in module.observed.openshell.created_sandboxes :
      contains(sandbox.driver_config.docker.mounts, {
        type      = "volume"
        source    = "hermes-workspace"
        target    = "/sandbox/workspace"
        read_only = false
      })
    ])
    error_message = "A Hermes sandbox does not mount the workspace volume on /sandbox/workspace."
  }

  assert {
    condition = [
      for exec in module.observed.openshell.execs : [
        jsondecode(exec.stdin).metadata.name,
        jsondecode(exec.stdin).runtime.keep_state,
        jsondecode(exec.stdin).runtime.artifacts,
      ] if contains(exec.command, "start")
      ] == [
      ["hermes", true, "/sandbox/artifacts"],
      ["hermes", true, "/sandbox/artifacts"],
    ]
    error_message = "The agent did not start in each sandbox with kept state, its artifacts path, and the same name."
  }
}
