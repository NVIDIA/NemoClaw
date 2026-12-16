# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# The cluster objects a kind or OpenShift case needs before its first apply,
# released with the bundled Helm provider, as a platform or operator
# provides them: the deployment's namespace, prepared as OpenShift prepares a
# project with its UID range when the case supplies one, holding the
# registry pull Secret; a stub model in its own namespace that answers every
# chat completion with `reply`; when the case selects the oidc profile or
# has an external gateway, an existing OIDC issuer in its own namespace and
# its CA; and for an external gateway, the gateway itself, which its
# operator installs from the pinned chart. The test runner removes the
# releases, and with them these namespaces, after the case.

terraform {
  required_version = "= 1.13.11"
  required_providers {
    helm = {
      source = "hashicorp/helm"
    }
  }
}

variable "context" {
  type = object({
    config           = string
    probe_executable = string
    work_dir         = string
    versions         = string
  })
}

variable "kubeconfig" {
  description = "The cluster's kubeconfig file."
  type        = string
}

variable "reply" {
  description = "The text of every stub reply."
  type        = string
}

variable "uid_range" {
  description = "OpenShift's UID and supplemental-group range, START/SIZE, to annotate the deployment's namespace with, or null for none."
  type        = string
  default     = null
}

variable "pull_credentials" {
  description = "The login of the run's registry, which the case's sandbox images name."
  type = object({
    username = string
    password = string
  })
  sensitive = true
}

locals {
  document = yamldecode(file(var.context.config))
  versions = jsondecode(file(var.context.versions))
  # A case with an external gateway, which this module installs as its
  # operator would; NemoClaw installs a managed one itself.
  external = local.document.spec.gateway.management == "external"
  # The case's kubernetes or openshift target. An external gateway's names
  # nothing.
  kubernetes = values(local.document.spec.gateway.target)[0]
  # The stub's namespace, from the endpoint its Service gives the case.
  model = regex("^http://model\\.([a-z0-9-]+)\\.svc", local.document.spec.inferenceProviders.stub.endpoint)[0]
  # The deployment's namespace: a managed gateway's, or the one an external
  # gateway and its sandboxes run in, which the stub's namespace names.
  namespace = local.external ? trimsuffix(local.model, "-model") : local.kubernetes.namespace
  # The development issuer's pinned image serves nginx unprivileged.
  image = local.versions.images.developmentIssuer
  # One OpenAI chat completion stream of the reply. nginx expands the
  # escaped line breaks in its single-quoted return text.
  chunks = [
    { delta = { role = "assistant" }, finish = null },
    { delta = { content = var.reply }, finish = null },
    { delta = {}, finish = "stop" },
  ]
  stream = join("", concat([
    for chunk in local.chunks : "data: ${jsonencode({
      id      = "chatcmpl-nemoclaw-stub"
      object  = "chat.completion.chunk"
      created = 0
      model   = "fixture-model"
      choices = [{ index = 0, delta = chunk.delta, finish_reason = chunk.finish }]
    })}\\n\\n"
  ], ["data: [DONE]\\n\\n"]))
  # The registry that the sandbox images name, and the Secret the case pulls
  # them with, which a managed gateway's settings name.
  registry = split("/", values(local.document.spec.sandboxes)[0].image.ref)[0]
  pull_secret = jsonencode({ auths = { (local.registry) = {
    auth = base64encode("${var.pull_credentials.username}:${var.pull_credentials.password}")
  } } })
  pull_secret_name = local.external ? "agent-registry" : local.document.spec.gateway.config["openshell.drivers.kubernetes"].image_pull_secrets[0]
  # The existing issuer the gateway trusts, which the SDK's development
  # issuer image stands in for: its service is <name>-oidc in its namespace.
  # A managed gateway's settings name it. An external gateway's operator
  # configures the issuer in the namespace beside the deployment's, for
  # tokens with the deployment's UID as their audience and the development
  # token's roles and scopes.
  oidc = local.external ? {
    issuer       = "https://issuer-oidc.${local.namespace}-issuer.svc.cluster.local:8443"
    audience     = local.document.metadata.uid
    roles_claim  = "roles"
    admin_role   = "nemoclaw-development-admin"
    user_role    = "nemoclaw-development-user"
    scopes_claim = "scope"
  } : try(local.document.spec.gateway.config["openshell.gateway.oidc"], null)
  issuer = local.oidc == null ? null : regex("^https://(?P<name>[a-z0-9-]+)-oidc\\.(?P<namespace>[a-z0-9-]+)\\.svc\\.cluster\\.local:8443$", local.oidc.issuer)
  # The variable that holds the issuer's token, and the ConfigMap in the
  # deployment's namespace that holds its CA.
  token     = local.external ? local.document.spec.gateway.credential.env : try(local.kubernetes.authentication.token.env, null)
  issuer_ca = local.external ? "issuer-oidc-ca" : try(local.kubernetes.authentication.caConfigMap, null)
}

# OpenTofu cannot sign the token, which must come from the issuer's key, so
# hcl_live::issuer creates the SDK's issuer material and objects and writes
# one token for the case's audience to the private credentials directory. The
# cli and verifier modules export each file there as the variable it names,
# which is the case's token.env; the token never enters OpenTofu values.
resource "terraform_data" "issuer" {
  count = local.oidc == null ? 0 : 1
  provisioner "local-exec" {
    command = "\"$NEMOCLAW_HCL_PROBE\" hcl_live::issuer --exact --ignored --quiet"
    environment = {
      NEMOCLAW_HCL_PROBE            = var.context.probe_executable
      NEMOCLAW_HCL_ISSUER           = local.oidc.issuer
      NEMOCLAW_HCL_ISSUER_NAME      = local.issuer.name
      NEMOCLAW_HCL_ISSUER_NAMESPACE = local.issuer.namespace
      NEMOCLAW_HCL_AUDIENCE         = local.oidc.audience
      NEMOCLAW_HCL_KEYS             = "${var.context.work_dir}/issuer"
      NEMOCLAW_HCL_OBJECTS          = "${var.context.work_dir}/${self.id}.issuer.json"
      NEMOCLAW_HCL_TOKEN            = "${var.context.work_dir}/credentials/${local.token}"
    }
  }
}

locals {
  # The issuer's NetworkPolicy admits only a gateway in the issuer's own
  # namespace, so an existing issuer that serves other namespaces omits it.
  issuer_objects = flatten([
    for issuer in terraform_data.issuer : [
      for object in jsondecode(file("${var.context.work_dir}/${issuer.id}.issuer.json")) :
      object if object.kind != "NetworkPolicy"
    ]
  ])
  issuer_ca_certificate = local.oidc == null ? null : one([
    for object in local.issuer_objects : object.data["ca.crt"]
    if object.kind == "ConfigMap" && object.metadata.name == "${local.issuer.name}-oidc-ca"
  ])
}

# A case with an external gateway names no context: its kubeconfig's
# current one is the cluster's.
provider "helm" {
  kubernetes = {
    config_path    = var.kubeconfig
    config_context = try(local.kubernetes.context, null)
  }
}

locals {
  # Both releases render the one chart; `part` selects their objects.
  values = {
    deploymentNamespace = local.namespace
    workspace           = "nc-${substr(sha256(local.document.metadata.uid), 0, 16)}"
    # On OpenShift, admission assigns the preparation Job's UID and fsGroup.
    volumeOwner = contains(keys(local.document.spec.gateway.target), "openshift") ? null : tonumber(split("/", coalesce(var.uid_range, "10001/1"))[0])
    agentStorage = {
      for name, sandbox in local.document.spec.sandboxes : name => {
        claim       = one(sandbox.driverConfig.kubernetes.volumes).persistent_volume_claim.claim_name
        directories = [for mount in sandbox.driverConfig.kubernetes.containers.agent.volume_mounts : mount.sub_path]
      } if can(sandbox.driverConfig.kubernetes.volumes)
    }
    modelNamespace = local.model
    # kind does not enforce OpenShift's constraints; OpenShell reads this
    # range and runs each sandbox as its first UID, as it does on OpenShift.
    # On OpenShift, which writes its own range, a case supplies none.
    uidRange = var.uid_range
    image    = local.image
    stream   = local.stream
    pullSecret = {
      name             = local.pull_secret_name
      dockerconfigjson = local.pull_secret
    }
    issuer = local.oidc == null ? null : {
      namespace   = local.issuer.namespace
      objects     = local.issuer_objects
      caConfigMap = local.issuer_ca
      ca          = local.issuer_ca_certificate
    }
  }
}

# The three namespaces, the pull Secret, the issuer's CA, and the caller-owned
# PVCs, which are ready once created. Removing the release deletes them
# without waiting for Kubernetes to finalize the namespaces or clear PVC
# protection on a redeployed workload, because nothing after the case needs
# them gone and the runner deletes the cluster. Its record is in `default`,
# which outlives the namespaces it deletes.
resource "helm_release" "namespaces" {
  name      = "${local.namespace}-namespaces"
  chart     = "${path.module}/model"
  namespace = "default"
  wait      = false
  timeout   = 180
  values    = [yamlencode(merge(local.values, { part = "namespaces" }))]
}

# Storage-preparation Jobs, the stub model, and the issuer. Wait for the Jobs
# as well as the workloads before the case's first apply.
resource "helm_release" "model" {
  depends_on    = [helm_release.namespaces]
  name          = "model"
  chart         = "${path.module}/model"
  namespace     = local.model
  wait          = true
  wait_for_jobs = true
  timeout       = 180
  values        = [yamlencode(merge(local.values, { part = "workloads" }))]
}

locals {
  # An external gateway's endpoint: the node's address, and the node port
  # that the chart's NodePort Service publishes.
  endpoint = local.external ? regex("^https://(?P<host>[0-9.]+):(?P<port>[0-9]+)$", local.document.spec.gateway.endpoint) : null
  # Each pinned image as the chart takes it, by digest, as for a managed
  # gateway, so that the node runs the images it pulled before the case.
  pinned = {
    for value, image in {
      gateway        = "gateway"
      supervisor     = "supervisor"
      sandboxRuntime = "sandboxRuntime"
      sandbox        = "sandboxRuntime"
      } : value => {
      registry   = ""
      repository = split("@", local.versions.images[image])[0]
      digest     = split("@", local.versions.images[image])[1]
      pullPolicy = "IfNotPresent"
    }
  }
}

# An external gateway, which its operator installs from the pinned chart in
# the deployment's namespace after the issuer is ready. The chart's PKI job
# signs its certificate for the node's address. It authenticates clients by
# the existing issuer's tokens alone, as behind an ingress that ends TLS, so
# no client certificate is required. The chart's NodePort Service publishes
# it, with the plaintext metrics port unpublished, and its sandboxes may
# mount prepared storage and pull with the operator's Secret.
resource "helm_release" "gateway" {
  count         = local.external ? 1 : 0
  depends_on    = [helm_release.model]
  name          = "openshell"
  chart         = local.versions.images.gatewayChart
  namespace     = local.namespace
  wait          = true
  wait_for_jobs = true
  timeout       = 300
  values = [yamlencode({
    global         = { image = { registry = "" } }
    gateway        = { image = local.pinned.gateway }
    supervisor     = { image = local.pinned.supervisor }
    sandboxRuntime = { image = local.pinned.sandboxRuntime }
    sandbox        = { image = local.pinned.sandbox }
    server = {
      telemetryEnabled = false
      tls              = { enableMtls = false }
      oidc             = { caConfigMapName = local.issuer_ca }
    }
    gatewayConfig = {
      "openshell.gateway.oidc" = local.oidc
      "openshell.drivers.kubernetes" = {
        allow_driver_config = true
        image_pull_secrets  = [local.pull_secret_name]
      }
    }
    pkiInitJob = { serverIpAddresses = [local.endpoint.host] }
    service    = { type = "NodePort", nodePort = tonumber(local.endpoint.port) }
    metrics    = { enabled = false }
  })]
}

# The operator hands clients the gateway's CA, which the chart's PKI job put
# in its client Secret. hcl_live::gateway_ca writes it to a private file, and
# that file's path to the credentials file that the cli and verifier modules
# export as the case's tls.ca variable.
resource "terraform_data" "gateway_ca" {
  count      = local.external ? 1 : 0
  depends_on = [helm_release.gateway]
  provisioner "local-exec" {
    command = "\"$NEMOCLAW_HCL_PROBE\" hcl_live::gateway_ca --exact --ignored --quiet"
    environment = {
      NEMOCLAW_HCL_PROBE      = var.context.probe_executable
      NEMOCLAW_HCL_KUBECONFIG = var.kubeconfig
      NEMOCLAW_HCL_NAMESPACE  = local.namespace
      NEMOCLAW_HCL_SECRET     = "openshell-client-tls"
      NEMOCLAW_HCL_CA         = "${var.context.work_dir}/gateway/ca.crt"
      NEMOCLAW_HCL_CREDENTIAL = "${var.context.work_dir}/credentials/${local.document.spec.gateway.tls.ca.env}"
    }
  }
}

output "document" {
  description = "The case's document, for later run blocks that address what it names."
  value       = local.document
}
