# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# OpenClaw on Nemotron 3 Nano, the default local NIM model, served on an
# NVIDIA GPU: apply, a correct arithmetic reply, a reply that writes a file
# with the write tool and reads it back with the read tool, an unchanged plan,
# and destroy that keeps the gateway's storage and the model's volume. Requires
# an entitled operator-owned NGC file at the configured Docker-host path, and
# the case document's nc-nim placeholder digest replaced with an image the
# nim-nemotron-3-nano target built. Run explicitly from the manual test
# directory until the GPU runner has the credential and image prerequisites.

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

# The agent runs after the apply process exited.
run "reply" {
  module {
    source = "./verifier"
  }

  variables {
    targets = {
      assistant = {
        agent            = "assistant"
        request          = "What is 2 plus 2? Reply with only the word FOUR."
        response_pointer = "/output/response"
        answer           = "FOUR"
      }
    }
  }

  assert {
    condition     = length(output.failed) == 0
    error_message = "failed: ${join(", ", output.failed)}"
  }
}

# The agent's write and read tools go through the model's tool parser: the
# reply is the file's contents, and the file is in the agent's workspace.
run "tool_reply" {
  module {
    source = "./verifier"
  }

  variables {
    targets = {
      assistant = {
        agent            = "assistant"
        request          = "Use your write tool to create the file nemoclaw-nim-tool.txt containing exactly the word NANO. Then use your read tool to read it back, and reply with only its contents."
        response_pointer = "/output/response"
        answer           = "NANO"
      }
    }
  }

  assert {
    condition     = length(output.failed) == 0
    error_message = "failed: ${join(", ", output.failed)}"
  }
}

run "tool_file" {
  module {
    source = "./command"
  }

  variables {
    connection = run.apply.result.connection
    targets = {
      written = {
        sandbox  = "assistant"
        command  = ["cat", "/sandbox/workspace/nemoclaw-nim-tool.txt"]
        contains = "NANO"
      }
    }
  }

  assert {
    condition     = length(output.failed) == 0
    error_message = "failed: ${join(", ", output.failed)}"
  }
}

run "unchanged_plan" {
  module {
    source = "./cli"
  }

  variables {
    operation = "plan"
    baseline  = run.apply.bindings
  }

  assert {
    condition     = output.exit_code == 0 && output.changes == {}
    error_message = "A plan of the applied deployment has changes or failed: ${output.error}"
  }
}

run "unchanged_apply" {
  module {
    source = "./cli"
  }
  variables {
    operation = "apply"
    baseline  = run.unchanged_plan.baseline
  }
  assert {
    condition     = output.exit_code == 0 && output.changes == {} && output.bindings == output.baseline
    error_message = "Unchanged apply must preserve the deployment and agent runtime bindings."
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
      && toset(output.result.retained) == toset(["openshell_gateway_storage.runtime", "docker_volume.inference_storage_inference_local-nim", "vllm_credential_storage.inference_local-nim_auth"])
    )
    error_message = "Destroy failed or retained other resources: ${output.error}"
  }
}
