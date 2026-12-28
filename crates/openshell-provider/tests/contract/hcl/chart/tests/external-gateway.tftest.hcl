# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# The reference external gateway in examples/platforms/kubernetes/external-gateway,
# installed as its README says: release openshell in namespace openshell. On
# Kubernetes, two replicas on different nodes share PostgreSQL, cert-manager
# issues every certificate, the gateway authenticates OIDC tokens and no
# client certificates, and a Gateway API listener publishes only the gateway's
# API port, re-encrypting to it. OpenShell's PodDisruptionBudget and
# PodMonitor select the gateway's pods and no others. On OpenShift, a
# pass-through Route publishes the gateway instead, and restricted-v2 assigns
# its IDs.

variables {
  release   = "openshell"
  namespace = "openshell"
}

run "kubernetes" {
  command = plan

  variables {
    values = ["inputs/external-gateway/values.yaml", "inputs/offline.json"]
  }

  assert {
    condition = length([
      for object in output.objects : object
      if object.kind == "Deployment" && object.metadata.name == output.release && object.spec.replicas == 2
      ]) == 1 && length([
      for object in output.objects : object if object.kind == "StatefulSet"
    ]) == 0
    error_message = "The release must run two gateway replicas in one Deployment."
  }

  assert {
    condition = alltrue([
      for object in output.objects : anytrue([
        for variable in object.spec.template.spec.containers[0].env :
        variable.name == "OPENSHELL_DB_URL" && try(variable.valueFrom.secretKeyRef, null) == { name = "openshell-postgres", key = "uri" }
      ]) if object.kind == "Deployment"
    ])
    error_message = "Every replica must read its database from the PostgreSQL Secret."
  }

  assert {
    condition = alltrue([
      for object in output.objects : anytrue([
        for term in object.spec.template.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution :
        term.topologyKey == "kubernetes.io/hostname" && alltrue([
          for key, value in term.labelSelector.matchLabels : lookup(object.spec.template.metadata.labels, key, null) == value
        ])
      ]) if object.kind == "Deployment"
    ])
    error_message = "The replicas must run on different nodes."
  }

  assert {
    condition     = strcontains(output.configuration, "issuer = \"https://idp.example.com/realms/openshell\"") && !strcontains(output.configuration, "client_ca_path")
    error_message = "The gateway must authenticate OIDC tokens and verify no client certificates."
  }

  assert {
    condition = length([
      for object in output.objects : object
      if object.kind == "Certificate" && object.spec.dnsNames == ["gateway.example.com"]
      && object.spec.issuerRef.kind == "ClusterIssuer"
      && contains([
        for gateway in output.objects : gateway.spec.listeners[0].tls.certificateRefs[0].name if gateway.kind == "Gateway"
      ], object.spec.secretName)
    ]) == 1
    error_message = "cert-manager must issue the listener's certificate for the gateway's host name from the operator's issuer."
  }

  assert {
    condition = length([
      for object in output.objects : object
      if object.kind == "Gateway" && object.spec.gatewayClassName == "eg"
      && jsonencode([for listener in object.spec.listeners : [listener.protocol, listener.port, listener.tls.mode]]) == jsonencode([["HTTPS", 443, "Terminate"]])
    ]) == 1
    error_message = "One Gateway listener must end client TLS on 443."
  }

  assert {
    condition = length([
      for object in output.objects : object
      if object.kind == "GRPCRoute" && object.spec.hostnames == ["gateway.example.com"]
      && jsonencode(flatten([for rule in object.spec.rules : rule.backendRefs])) == jsonencode([{ name = output.release, port = 8080 }])
    ]) == 1
    error_message = "The route must send the host name's requests to the gateway's API port only."
  }

  assert {
    condition = length([
      for object in output.objects : object
      if object.kind == "BackendTLSPolicy" && object.spec.targetRefs[0].name == output.release
      && contains(one([
        for certificate in output.objects : certificate.spec.dnsNames
        if certificate.kind == "Certificate" && certificate.spec.secretName == "openshell-server-tls"
      ]), object.spec.validation.hostname)
    ]) == 1
    error_message = "The listener must re-encrypt to the gateway and verify a name on its certificate."
  }

  assert {
    condition = alltrue([
      for object in output.objects : try(object.spec.type, "ClusterIP") == "ClusterIP"
      if object.kind == "Service"
    ])
    error_message = "The chart's Services, which carry the plaintext metrics port, must stay in the cluster."
  }

  assert {
    condition = length([
      for object in output.objects : object
      if contains(["Deployment", "StatefulSet", "DaemonSet", "Job"], object.kind) && alltrue([
        for key, value in yamldecode(file("inputs/external-gateway/pod-disruption-budget.yaml")).spec.selector.matchLabels :
        lookup(try(object.spec.template.metadata.labels, {}), key, null) == value
      ])
    ]) == 1 && yamldecode(file("inputs/external-gateway/pod-disruption-budget.yaml")).metadata.namespace == var.namespace
    error_message = "The PodDisruptionBudget must select the gateway's pods and no others."
  }

  assert {
    condition = alltrue([
      for object in output.objects : alltrue([
        for key, value in yamldecode(file("inputs/external-gateway/pod-monitor.yaml")).spec.selector.matchLabels :
        lookup(object.spec.template.metadata.labels, key, null) == value
        ]) && alltrue([
        for endpoint in yamldecode(file("inputs/external-gateway/pod-monitor.yaml")).spec.podMetricsEndpoints :
        contains([for port in object.spec.template.spec.containers[0].ports : port.name], endpoint.port)
      ]) if object.kind == "Deployment"
    ]) && yamldecode(file("inputs/external-gateway/pod-monitor.yaml")).metadata.namespace == var.namespace
    error_message = "The PodMonitor must scrape a port that each gateway replica serves."
  }

  assert {
    condition     = strcontains(output.configuration, "metrics_bind_address = \"0.0.0.0:9090\"")
    error_message = "Each replica must serve its metrics."
  }
}

run "openshift" {
  command = plan

  variables {
    values = ["inputs/external-gateway/values.yaml", "inputs/external-gateway/values-openshift.yaml", "inputs/offline.json"]
  }

  assert {
    condition = length([
      for object in output.objects : object
      if object.kind == "Route" && object.metadata.name == output.release
      && object.spec.host == "gateway.apps.example.com"
      && object.spec.tls.termination == "passthrough"
      && object.spec.to.name == output.release && object.spec.port.targetPort == "grpc"
      ]) == 1 && length([
      for object in output.objects : object
      if object.kind == "Certificate" && object.spec.dnsNames == ["gateway.apps.example.com"] && object.spec.issuerRef.kind == "ClusterIssuer"
    ]) == 1
    error_message = "A Route must pass the host through to the gateway, which presents the operator's certificate for it."
  }

  assert {
    condition = length([
      for object in output.objects : object if contains(["Gateway", "GRPCRoute", "BackendTLSPolicy"], object.kind)
    ]) == 0
    error_message = "The Route must replace the Gateway API objects."
  }

  assert {
    condition = alltrue([
      for object in output.objects :
      !can(object.spec.template.spec.securityContext.fsGroup) && !can(object.spec.template.spec.containers[0].securityContext.runAsUser)
      if object.kind == "Deployment"
    ])
    error_message = "restricted-v2 must assign the gateway's user and group IDs."
  }

  assert {
    condition = alltrue([
      for object in output.objects : try(object.spec.type, "ClusterIP") == "ClusterIP"
      if object.kind == "Service"
    ])
    error_message = "The chart's Services must stay in the cluster."
  }
}
