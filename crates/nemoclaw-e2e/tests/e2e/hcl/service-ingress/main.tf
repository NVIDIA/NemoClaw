# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

variable "context" {
  type = object({
    config           = string
    probe_executable = string
    work_dir         = string
  })
}

variable "action" {
  type = string
}

variable "url" {
  type    = string
  default = ""
}

# The test operator installs the TLS Secret directly. Only its public
# certificate reaches the client, and the private key never enters state.
resource "terraform_data" "service_ingress" {
  triggers_replace = uuid()
  provisioner "local-exec" {
    command = "\"$NEMOCLAW_HCL_PROBE\" service_ingress::${var.action} --exact --ignored --quiet"
    environment = {
      NEMOCLAW_HCL_PROBE  = var.context.probe_executable
      NEMOCLAW_HCL_CONFIG = var.context.config
      NEMOCLAW_HCL_CA     = "${var.context.work_dir}/apps.crt"
      NEMOCLAW_HCL_URL    = var.url
    }
  }
}
