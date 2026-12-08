# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# The OpenShift HA overlay layered after the base values renders cleanly in the
# pinned OpenShell chart: one TLS-passthrough Route, no GRPCRoute or
# BackendTLSPolicy, an external SNI Certificate covering only the Route host,
# and UID and fsGroup left unset for OpenShift's restricted-v2 SCC.

run "external_gateway_openshift" {
  command = plan

  variables {
    release   = "openshell"
    namespace = "openshell"
    values = [
      "inputs/external-gateway-values.yaml",
      "inputs/external-gateway-values-openshift.yaml",
      "inputs/offline.json",
    ]
  }

  assert {
    condition = (
      length([
        for object in output.objects : object
        if object.kind == "Route" && object.metadata.name == "openshell"
        && object.spec.host == "openshell.apps.example.com"
        && object.spec.tls.termination == "passthrough"
      ]) == 1
      && !anytrue([for object in output.objects : contains(["GRPCRoute", "BackendTLSPolicy"], object.kind)])
    )
    error_message = "The OpenShift overlay must render one passthrough Route and disable both GRPCRoute and BackendTLSPolicy."
  }

  assert {
    condition = length([
      for object in output.objects : object
      if object.kind == "Certificate" && object.metadata.name == "openshell-server-external"
      && object.spec.issuerRef.name == "cluster-ca-issuer"
      && jsonencode(object.spec.dnsNames) == jsonencode(["openshell.apps.example.com"])
    ]) == 1
    error_message = "The OpenShift overlay must request an external SNI Certificate naming only the Route host."
  }

  assert {
    condition = (
      !strcontains(output.manifest, "runAsUser:")
      && !strcontains(output.manifest, "fsGroup:")
      && strcontains(output.manifest, "runAsNonRoot: true")
    )
    error_message = "The OpenShift overlay must leave UID and fsGroup to restricted-v2 while keeping runAsNonRoot."
  }
}
