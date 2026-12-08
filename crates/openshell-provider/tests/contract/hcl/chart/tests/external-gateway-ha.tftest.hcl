# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# The operator-managed Kubernetes HA values render cleanly in the pinned
# OpenShell chart: a two-replica Deployment backed by PostgreSQL, ClusterIP
# Service, cert-manager internal PKI, GRPCRoute with BackendTLSPolicy, OIDC
# authentication, metrics on port 9090, and PodDisruptionBudget and PodMonitor
# selectors matching the rendered Deployment.

run "external_gateway_ha" {
  command = plan

  variables {
    release   = "openshell"
    namespace = "openshell"
    values    = ["inputs/external-gateway-values.yaml", "inputs/offline.json"]
  }

  assert {
    condition = length([
      for object in output.objects : object
      if object.kind == "Deployment" && object.metadata.name == "openshell"
      && object.spec.replicas == 2
      && anytrue([
        for container in object.spec.template.spec.containers : anytrue([
          for env in container.env : env.name == "OPENSHELL_DB_URL"
          && try(env.valueFrom.secretKeyRef.name, "") == "openshell-postgres"
          && try(env.valueFrom.secretKeyRef.key, "") == "uri"
        ]) if container.name == "openshell-gateway"
      ])
    ]) == 1
    error_message = "The base HA values must render a two-replica gateway Deployment wired to the openshell-postgres Secret."
  }

  assert {
    condition = length([
      for object in output.objects : object
      if object.kind == "Service" && object.metadata.name == "openshell"
      && object.spec.type == "ClusterIP"
    ]) == 1
    error_message = "The gateway Service must stay ClusterIP behind the Gateway API ingress."
  }

  assert {
    condition = (
      length([for object in output.objects : object if object.kind == "GRPCRoute" && object.metadata.name == "openshell" && contains(object.spec.hostnames, "openshell.example.com")]) == 1
      && length([for object in output.objects : object if object.kind == "BackendTLSPolicy" && object.metadata.name == "openshell" && object.spec.validation.hostname == "openshell.openshell.svc.cluster.local"]) == 1
      && length([for object in output.objects : object if object.kind == "Certificate" && object.metadata.name == "openshell-server"]) == 1
      && !anytrue([for object in output.objects : object.kind == "Certificate" && object.metadata.name == "openshell-server-external"])
    )
    error_message = "The base HA values must render GRPCRoute, BackendTLSPolicy, and cert-manager's internal server Certificate."
  }

  assert {
    condition = (
      can(regex("allow_unauthenticated_users\\s*=\\s*false", output.configuration))
      && strcontains(output.configuration, "https://idp.example.com/realms/openshell")
      && can(regex("metrics_bind_address\\s*=\\s*\"0\\.0\\.0\\.0:9090\"", output.configuration))
    )
    error_message = "gateway.toml must require OIDC authentication and bind metrics on port 9090."
  }

  assert {
    condition = alltrue([
      for object in output.objects : (
        alltrue([
          for key, value in yamldecode(file("inputs/external-gateway-pdb.yaml")).spec.selector.matchLabels :
          try(object.spec.template.metadata.labels[key], null) == value
        ])
        && alltrue([
          for key, value in yamldecode(file("inputs/external-gateway-podmonitor.yaml")).spec.selector.matchLabels :
          try(object.spec.template.metadata.labels[key], null) == value
        ])
        && anytrue([
          for container in object.spec.template.spec.containers : anytrue([
            for port in container.ports : port.name == yamldecode(file("inputs/external-gateway-podmonitor.yaml")).spec.podMetricsEndpoints[0].port
          ]) if container.name == "openshell-gateway"
        ])
      ) if object.kind == "Deployment" && object.metadata.name == "openshell"
    ])
    error_message = "The PodDisruptionBudget and PodMonitor selectors and metrics port name must match the rendered gateway Deployment."
  }
}
