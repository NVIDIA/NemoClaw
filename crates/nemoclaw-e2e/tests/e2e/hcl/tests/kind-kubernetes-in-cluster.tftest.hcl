# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Only the fixture uses the host kubeconfig. Each command starts a new pod
# with the example's service account and the same state claim.
run "cluster" {
  module {
    source = "./kind"
  }

  variables {
    kubeconfig = var.kubeconfig
    reply      = "nemoclaw-stub-reply"
  }
}

run "plan" {
  module {
    source = "./job"
  }

  variables {
    operation = "plan"
  }

  assert {
    condition     = length(output.result.changes) > 0
    error_message = "The first Job did not plan any resources."
  }
}

run "apply" {
  module {
    source = "./job"
  }

  variables {
    operation = "apply"
  }

  assert {
    condition     = output.result.outcome == "succeeded" && length(output.result.changes) > 0
    error_message = "The first apply Job did not create the deployment."
  }
}

run "unchanged_apply" {
  module {
    source = "./job"
  }

  variables {
    operation = "apply"
  }

  assert {
    condition     = output.result.outcome == "succeeded" && length(output.result.changes) == 0
    error_message = "Applying the same document from another Job changed the deployment."
  }
}

run "destroy" {
  module {
    source = "./job"
  }

  variables {
    operation = "destroy"
  }

  assert {
    condition     = output.result.outcome == "destroyed" && toset(output.result.retained) == toset(["openshell_kubernetes_storage.runtime"])
    error_message = "The destroy Job did not retain exactly the gateway storage."
  }
}
