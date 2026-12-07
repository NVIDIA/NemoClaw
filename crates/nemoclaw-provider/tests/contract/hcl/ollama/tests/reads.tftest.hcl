# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# A ready Ollama server exports the inference_server reference that
# registrations take: the address sandboxes use and the model it serves, with
# no key, because Ollama takes none. Capacity observes the memory the engine
# reports and finds room for the service's 16 GiB.

run "ready_with_room" {
  command = plan

  assert {
    condition = data.ollama_readiness.qwen.ready && data.ollama_readiness.qwen.ref == {
      type              = "inference_server"
      endpoint          = var.sandbox_endpoint
      model             = "qwen3:0.6b"
      credential_env    = ""
      credential_source = ""
    }
    error_message = "A ready server exports its reference: ${jsonencode(data.ollama_readiness.qwen.ref)}"
  }

  assert {
    condition = (
      data.ollama_capacity.qwen.compatible
      && data.ollama_capacity.qwen.observed_bytes == var.total_gib * 1073741824
      && data.ollama_capacity.qwen.required_bytes >= 16 * 1073741824
    )
    error_message = "The engine's ${var.total_gib} GiB hold the service's 16 GiB: ${data.ollama_capacity.qwen.required_bytes} bytes required, ${data.ollama_capacity.qwen.observed_bytes} observed"
  }
}
