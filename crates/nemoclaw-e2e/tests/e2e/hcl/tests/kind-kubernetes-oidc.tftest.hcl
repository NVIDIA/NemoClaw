# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Two agents on a managed gateway in kind, in a namespace annotated with
# OpenShift's UID range, so OpenShell runs each sandbox as its first UID:
# apply, with the chart's NodePort Service publishing the gateway; a reply
# from each agent's recorded runtime; an unchanged plan; and destroy that
# keeps only the gateway's storage. cargo ci live-kind runs it.
# The stub's reply shows each request reached it; no model runs. The agent
# image comes from the run's private registry with the operator's pull
# Secret, and the CLI and the probe reach the gateway with a token from an
# existing OIDC issuer, so apply and the replies show that the gateway
# accepts that issuer's tokens. The CLI reaches the gateway through the SDK's
# port-forward; the probe dials the node's address that the chart's NodePort
# Service publishes, as another client would, with the gateway's client
# certificate, and verifies the gateway's certificate there.

run "cluster" {
  module {
    source = "./kind"
  }

  variables {
    kubeconfig = var.kubeconfig
    reply      = "nemoclaw-stub-reply"
    uid_range  = "1000680000/10000"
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
      for agent in ["main", "researcher"] : agent => {
        agent            = agent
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

# Exercise the namespace-assigned identity, not the image's UID 10001.
run "private_storage" {
  module {
    source = "./command"
  }

  variables {
    targets = {
      for name in ["assistant", "researcher"] : name => {
        sandbox = name
        command = ["sh", "-ec", <<-EOT
          test "$(id -u)" = 1000680000
          umask 077
          for directory in /sandbox/artifacts /sandbox/workspace /sandbox/.cache; do
            file="$directory/nemoclaw-write-check"
            printf 'writable' > "$file"
            test "$(cat "$file")" = writable
            rm "$file"
          done
          printf 'private-storage-writable\n'
        EOT
        ]
        contains = "private-storage-writable\n"
      }
    }
  }

  assert {
    condition     = length(output.failed) == 0
    error_message = "The namespace UID cannot use each sandbox's private storage."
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
      && toset(output.result.retained) == toset(["openshell_kubernetes_storage.runtime"])
    )
    error_message = "Destroy failed or retained other resources: ${output.error}"
  }
}
