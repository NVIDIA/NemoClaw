# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Express onboarding on the DGX Station runner: hcl_live::case authors the
# deployment with `nemoclaw onboard --express`, attaches the host Nemotron
# model cache for its UID, and runs this scenario to plan without side
# effects, apply, get READY and 391 from OpenClaw, and destroy.

run "inventory" {
  module {
    source = "./inventory"
  }
}

run "plan" {
  module {
    source = "./cli"
  }

  variables {
    operation = "plan"
  }

  assert {
    condition     = output.exit_code == 0 && length(output.changes) > 0
    error_message = "A plan of the Express deployment failed or has no changes: ${output.error}"
  }
}

run "plan_added_nothing" {
  module {
    source = "./inventory"
  }

  variables {
    baseline = run.inventory.objects
  }

  assert {
    condition     = output.objects == output.baseline
    error_message = "The plan added or removed Docker objects: before ${jsonencode(output.baseline)}, after ${jsonencode(output.objects)}"
  }
}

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

run "reply" {
  module {
    source = "./verifier"
  }

  variables {
    targets = {
      assistant-ready = {
        agent            = "assistant"
        request          = "Reply with exactly READY."
        response_pointer = "/output/response"
        answer           = "READY"
      }
      assistant-391 = {
        agent            = "assistant"
        request          = "What is 17 multiplied by 23? Reply with only the number."
        response_pointer = "/output/response"
        answer           = "391"
      }
    }
  }

  assert {
    condition     = length(output.failed) == 0
    error_message = "OpenClaw did not reply READY, then 391: ${join(", ", output.failed)}"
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
    condition     = output.exit_code == 0 && output.result.outcome == "destroyed"
    error_message = "Destroy failed: ${output.error}"
  }
}
