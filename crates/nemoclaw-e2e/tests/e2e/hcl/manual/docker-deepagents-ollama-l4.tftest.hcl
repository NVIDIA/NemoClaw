# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Deep Agents on a managed Docker gateway with a managed local Ollama service
# serving qwen3:1.7b on an NVIDIA L4 GPU (Live / Brev deepagents-l4 case):
# apply, bounded agent reply without requiring exact wording, verification that
# the request reached the local pinned model on the L4 with zero CPU offload,
# an unchanged plan, and destroy retaining only gateway and model storage.

run "apply" {
  module {
    source = "./cli"
  }

  variables {
    operation = "apply"
  }

  assert {
    condition     = output.exit_code == 0 && output.result.outcome == "succeeded"
    error_message = "Apply failed: ${output.error}"
  }
}

# The agent runs after the apply process exited; do not require exact wording.
run "reply" {
  module {
    source = "./verifier"
  }

  variables {
    targets = {
      assistant = {
        agent            = "assistant"
        request          = "What is 2 plus 2? Answer in one short sentence."
        response_pointer = "/output/response"
      }
    }
  }

  assert {
    condition     = length(output.failed) == 0
    error_message = "Deep Agents failed to return a nonempty reply from its recorded runtime: ${join(", ", output.failed)}"
  }
}

run "verify_local_gpu" {
  module {
    source = "./ollama_gpu"
  }

  variables {
    service      = "ollama-server"
    expected_gpu = "NVIDIA L4"
  }

  assert {
    condition = (
      output.report.model.matched
      && output.report.digest.matched
      && output.report.gpuResident
      && output.report.chatCompletionsObserved
      && output.report.gpu.matched
      && output.report.gpu.memoryUsedMiB > 0
    )
    error_message = "Local Ollama L4 verification failed: ${jsonencode(output.report)}"
  }
}

run "unchanged_plan" {
  module {
    source = "./cli"
  }

  variables {
    operation = "plan"
  }

  assert {
    condition     = output.exit_code == 0 && output.changes == {}
    error_message = "A plan of the applied deployment has changes or failed: ${output.error}"
  }
}

run "destroy" {
  module {
    source = "./cli"
  }

  variables {
    operation = "destroy"
  }

  assert {
    condition = (
      output.exit_code == 0 && output.result.outcome == "destroyed"
      && toset(output.result.retained) == toset([
        "openshell_gateway_storage.runtime",
        "docker_volume.ollama_service_storage_ollama-server",
      ])
    )
    error_message = "Destroy failed or retained other resources: ${output.error}"
  }
}
