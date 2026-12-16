# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# The team's place on an existing OpenShell gateway: the gateway, which this
# module reads rather than installs, and the team's workspace on it.

terraform {
  required_providers {
    openshell = { source = "nvidia.github.io/nemoclaw/openshell" }
  }
}

# Checks that the gateway is reachable and runs the Docker driver, which the
# researchers' skills volume needs.
data "openshell_gateway" "current" {
  endpoint                 = var.endpoint
  required_compute_drivers = ["docker"]
}

# Tear the configuration down with tofu destroy -var destroy=true. To keep the
# workspace instead, add lifecycle { prevent_destroy = true } to it.
resource "openshell_workspace" "team" {
  gateway = data.openshell_gateway.current.ref
  name    = var.workspace
}
