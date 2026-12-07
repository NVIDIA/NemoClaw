# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# Ollama's readiness and capacity reads for one service, through the isolated
# SSH simulator: the engine runs the service's container, whose status file
# reports it ready, and reports the GPU memory that capacity compares.
terraform {
  required_providers {
    ollama = { source = "nvidia.github.io/nemoclaw/ollama" }
  }
}

variable "engine" { default = "ssh://operator@gpu-box" }
variable "name" { default = "nc-0123456789abcdef-ollama-qwen" }
variable "sandbox_endpoint" { default = "http://10.0.0.8:11434/v1" }
variable "total_gib" {
  description = "The GPU memory the simulated engine reports, in GiB."
  type        = number
}

data "ollama_runtime" "qwen" {
  gpu_count = 1
  hardware {
    profile = "dgx-spark"
  }
  model {
    name   = "qwen3:0.6b"
    digest = "7df6b6e09427a769808717c0a93cadc4ae99ed4eb8bf5ca557c90846becea435"
  }
  serving {
    context_tokens = 8192
  }
  memory {
    gpu_memory_gib = 16
  }
}

data "ollama_readiness" "qwen" {
  engine               = var.engine
  name                 = var.name
  contract             = data.ollama_runtime.qwen.spec
  container_id         = "owned"
  sandbox_endpoint     = var.sandbox_endpoint
  wait_timeout_seconds = 3
}

data "ollama_capacity" "qwen" {
  engine    = var.engine
  contracts = [data.ollama_runtime.qwen.spec]
}
