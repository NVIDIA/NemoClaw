# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

terraform {
  required_version = "~> 1.12"
  # Pin the NVIDIA providers to your bundle's version, for example
  # version = "0.1.0", and install them from the bundle's providers directory.
  # The modules name the providers they use and inherit their configuration
  # from here.
  required_providers {
    docker    = { source = "registry.opentofu.org/kreuzwerker/docker", version = "4.7.0" }
    ollama    = { source = "nvidia.github.io/nemoclaw/ollama" }
    openshell = { source = "nvidia.github.io/nemoclaw/openshell" }
    fabric    = { source = "nvidia.github.io/nemoclaw/fabric" }
  }
}

provider "docker" {
  host = var.docker_host
}
provider "ollama" {
  destroy = var.destroy
}
provider "openshell" {
  destroy = var.destroy
}
provider "fabric" {
  destroy = var.destroy
}
