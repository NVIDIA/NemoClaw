# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

run "cluster" {
  module {
    source = "./kind"
  }
  variables {
    kubeconfig = var.kubeconfig
    reply      = "nemoclaw-stub-reply"
  }
}

run "operator_tls" {
  module {
    source = "./service-ingress"
  }
  variables {
    action = "prepare"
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
    condition     = output.exit_code == 0 && try(output.result.serviceUrls.assistant.dashboard, "") != ""
    error_message = "Apply did not return the dashboard URL: ${output.error}"
  }
}

run "dashboard" {
  module {
    source = "./service-ingress"
  }
  variables {
    action = "request"
    url    = run.apply.result.serviceUrls.assistant.dashboard
  }
}

run "reapply" {
  module {
    source = "./cli"
  }
  variables {
    operation = "apply"
    baseline = {
      urls    = run.apply.result.serviceUrls
      sandbox = run.apply.bindings.assistant.sandbox
    }
  }
  assert {
    condition     = output.exit_code == 0 && output.changes == {} && output.result.serviceUrls == var.baseline.urls
    error_message = "Reapply changed the deployment or its URLs: ${output.error}"
  }
}

run "replace" {
  module {
    source = "./cli"
  }
  variables {
    operation = "apply"
    baseline  = run.reapply.baseline
    agent_changes = {
      assistant = {
        instructions = { system = { mode = "replace", content = "Answer as the replacement agent." } }
      }
    }
  }
  assert {
    condition     = output.exit_code == 0 && output.bindings.assistant.sandbox != var.baseline.sandbox && output.result.serviceUrls == var.baseline.urls
    error_message = "Expected a replacement sandbox at the original URL: ${output.error}"
  }
}

run "replacement_dashboard" {
  module {
    source = "./service-ingress"
  }
  variables {
    action = "request"
    url    = run.replace.result.serviceUrls.assistant.dashboard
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

run "removed" {
  module {
    source = "./service-ingress"
  }
  variables {
    action = "removed"
  }
}
