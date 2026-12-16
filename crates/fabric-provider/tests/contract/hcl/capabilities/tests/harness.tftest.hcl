# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# The image installs the Deep Agents runtime, so its harness launches with the
# binaries the runtime declares, and its ref names the adapter, the image, and
# the adapter's catalog records.

run "harness" {
  command = plan
  variables { harness = true }
  assert {
    condition     = data.fabric_harness.agent[0].available && jsondecode(data.fabric_harness.agent[0].launch_json).binaries == ["/srv/python3.99"]
    error_message = "The harness launches with the runtime's binaries: ${data.fabric_harness.agent[0].launch_json}"
  }
  assert {
    condition = (
      data.fabric_harness.agent[0].ref.type == "fabric_harness"
      && data.fabric_harness.agent[0].ref.adapter_id == "nvidia.fabric.langchain.deepagents"
      && data.fabric_harness.agent[0].ref.image == var.image
      && [for adapter in jsondecode(data.fabric_harness.agent[0].ref.catalog_json).adapters : adapter.descriptor.adapter_id] == ["nvidia.fabric.langchain.deepagents"]
    )
    error_message = "The ref names the harness: ${jsonencode(data.fabric_harness.agent[0].ref)}"
  }
}
