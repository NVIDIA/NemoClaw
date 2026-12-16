# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# One agent on an external gateway in kind: the pinned OpenShell chart, which
# the kind module installs as the gateway's operator would, with the chart's
# own PKI, an existing OIDC issuer's tokens, and the chart's NodePort Service
# at the node's address. Apply; a reply from the agent's recorded runtime;
# an unchanged plan; and destroy that keeps nothing, since the operator owns
# the gateway and its storage. cargo ci live-kind runs it.
# NemoClaw has no cluster access here: the CLI and the probe dial the
# endpoint, verify the gateway's certificate with the chart's CA, and send
# the issuer's token, so apply and the reply show that NemoClaw deploys to a
# gateway it did not install through the endpoint, CA, and token alone. The
# stub's reply shows the request reached it; no model runs.

run "cluster" {
  module {
    source = "./kind"
  }

  variables {
    kubeconfig = var.kubeconfig
    reply      = "nemoclaw-stub-reply"
    # The module reads TF_VAR_pull_credentials itself, as an object; the
    # test file's var.pull_credentials would be the raw string.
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
      main = {
        agent            = "main"
        request          = "Reply to this NemoClaw live test."
        response_pointer = "/output/response"
        answer           = "nemoclaw-stub-reply"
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

  # The result lists `retained` only when it is not empty: NemoClaw owns no
  # storage on an external gateway.
  assert {
    condition = (
      output.exit_code == 0 && output.result.outcome == "destroyed"
      && length(try(output.result.retained, [])) == 0
    )
    error_message = "Destroy failed or retained resources: ${output.error}"
  }
}
