# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

terraform {
  required_version = "= 1.13.11"
}

variable "context" {
  type = object({
    config           = string
    probe_executable = string
    work_dir         = string
    versions         = string
  })
}

variable "operation" {
  type = string
}

resource "terraform_data" "job" {
  # Identical apply runs must create distinct Jobs.
  triggers_replace = uuid()
  provisioner "local-exec" {
    command = "exec \"$PROBE\" in_cluster::job --exact --ignored --quiet"
    environment = {
      PROBE                  = var.context.probe_executable
      NEMOCLAW_JOB_MANIFESTS = "${dirname(var.context.versions)}/examples/platforms/kubernetes/in-cluster/manifests"
      NEMOCLAW_JOB_CONFIG    = var.context.config
      NEMOCLAW_JOB_OPERATION = var.operation
      NEMOCLAW_JOB_TOKEN     = "${var.context.work_dir}/credentials/NEMOCLAW_GATEWAY_TOKEN"
      NEMOCLAW_JOB_RESULT    = "${var.context.work_dir}/${self.id}.json"
    }
  }
}

output "result" {
  value = jsondecode(file("${var.context.work_dir}/${terraform_data.job.id}.json"))
}
