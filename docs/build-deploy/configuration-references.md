<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Defining Once or Configuring Inline

Use an inline definition for one consumer, or a named definition with references to share it.
Both forms use the same configuration type, defaults, and validation.
A shared inference, provider, harness, integration, policy, or grant definition becomes active only when a consumer selects it.
Managed services have a separate rule: every entry in `spec.services` is installed and checked, even without a consumer.

[Onboarding](../get-started/onboard.md) can write a starter document without saving credential values, planning, or applying.
The questionnaire edits a single-sandbox deployment and derives native settings questions from NVIDIA NeMo Fabric schemas.
Other deployment shapes remain available through hand-authored YAML according to the [field reference](../reference/configuration.md).
Generated and hand-authored files use the same lifecycle CLI `plan` and `apply` implementations.

## The Authoring Rule

For a single object, use `thing` or `thingRef`, never both.
A required selection must supply exactly one form.
An optional selection may omit both.
For multiple objects, combine inline `things` and `thingRefs` only when they select distinct objects.
An inline object belongs to its consumer and isn't available to siblings.

References resolve only in the enclosing collections explicitly supported for that family.
Names must be unique within each collection and must not shadow a visible enclosing definition.
Missing references and duplicate attachments are errors.
Equal settings don't make two definitions the same object: reuse requires referencing the same definition.
There is no implicit attachment, override precedence, or merging.
YAML anchors, aliases, and merge keys are disabled.

Unused enclosing inference, provider, harness, integration, policy, and grant definitions are retained and validated, but create no runtime resources, access grants, or credential-resolution requirements.
Selecting an object doesn't bypass that object's harness, service, credential, or runtime constraints.
Export preserves the declaration scope and inline or reference form, alongside defaults and supported observed updates.
Moving a definition doesn't authorize replacing an existing resource.
Normal identity and lifecycle checks still apply.

## Supported Families

Paths below are relative to `spec`.
`agent` is inside `sandboxes.<sandbox>`, and `routes[]` is inside an inline or shared inference configuration.

| Family | Enclosing definitions | Consumer selection | Current runtime limit |
|---|---|---|---|
| Inference provider | `inferenceProviders.<name>` or `sandboxes.<sandbox>.inferenceProviders.<name>` | Route `provider` or `providerRef` | Up to 32 providers attached to each sandbox, counting its web search and `api` integrations; each uses an external endpoint or references a named service |
| Inference | `inferences.<name>` or `sandboxes.<sandbox>.inferences.<name>` | Agent `inference` or `inferenceRef` | An explicit default selects a Fabric model role; Fabric validates the adapter's supported roles |
| Harness | `harnesses.<name>` or `sandboxes.<sandbox>.harnesses.<name>` | Sandbox `harness` or `harnessRef` | Exactly one configuration and one agent per sandbox |
| Integration | `integrations.<name>` or `sandboxes.<sandbox>.integrations.<name>` | Agent `integrations.<name>`, `integrationRefs`, or both | An `api` credential for an HTTP API, such as Brave's or Tavily's search API, and the requests its rules admit |
| Policy | `policies.<name>` | Network `policy.explicit` or `policyRef` | At most one of `tier`, `policy`, and `policyRef` per network; see [reuse policies and grants](../security/sandbox-network.md#reusing-policies-and-grants) |
| Grant | `grants.<name>` | Network `grants.<name>`, `grantRefs`, or both | Added to the isolated preset only; names are unique across `grants` and `grantRefs` |

Sandboxes, inference providers, inferences, harnesses, integrations, policies, and grants are maps keyed by name.
Policies and grants are defined only at the deployment level: only the sandbox's own network selects them, so a sandbox-level definition would add nothing over writing it in place.
An inline provider has no key, so it requires `name`.
Deployment-level provider names identify their NVIDIA OpenShell registrations.
Sandbox-local providers receive stable identities derived from the sandbox and provider names.
Different sandboxes can reuse a local definition name without sharing its registration.
A document supports up to 256 named sandboxes with a Kubernetes or OpenShift gateway, and up to 32 with Docker or Podman.
An empty `sandboxes` map [deploys only the gateway and services](usage.md#deploying-only-the-gateway-and-services).
OpenClaw agents can select models from different providers.
See [multiple model choices](../agents-inference/inference.md#giving-an-agent-multiple-model-choices) for defaults and current service limits.
Multiple OpenClaw agents can reference the same provider and integration.
Distinct inline instances aren't shared implicitly.

Agent `auth.method` requires credentials from every selected routed provider.
See [Hermes authentication](../agents-inference/inference.md#authenticating-hermes-through-the-provider) for credential handling.

## Referencing a Harness Configuration

Define runtime settings once and select them from the sandbox:

```yaml
spec:
  harnesses:
    assistant:
      kind: nvidia.fabric.openclaw
      runtime:
        timeout_seconds: 900
      settings:
        startup_timeout_seconds: 60
  sandboxes:
    researcher:
      harnessRef: assistant
      agent:
        name: researcher
        inferenceRef: chat
    writer:
      harnessRef: assistant
      agent:
        name: writer
        inferenceRef: chat
```

This fragment assumes a `chat` inference definition and omits other required deployment fields.
Put `harnesses` under the sandbox to keep the definitions local to that sandbox.
Use `harness: {kind: nvidia.fabric.openclaw}` for an inline configuration without additional settings.
Native observability and interfaces belong in the harness's `settings`.
[Configure the agent and the harness](../agents-inference/agents.md#configuring-the-agent-and-the-harness) says which Fabric sections the harness holds and which each agent keeps for itself.
Each sandbox requires exactly one of `harness` or `harnessRef`.
Agents can't select a harness.
Each sandbox's agent uses the selected implementation in its own Fabric runtime.
Sharing a definition reuses configuration.
Each sandbox owns its runtime process.

## Referencing an Inference Configuration

Use `inferenceRef` to reuse the complete inference configuration, including its provider selection and model settings:

```yaml
spec:
  inferenceProviders:
    local:
      provider: openai
      endpoint: http://172.20.0.1:11446/v1
  inferences:
    chat:
      routes:
        - name: primary
          providerRef: local
          overrides:
            model: qwen3:4b
  sandboxes:
    researcher:
      harness: {kind: nvidia.fabric.openclaw}
      agent:
        name: researcher
        inferenceRef: chat
    writer:
      harness: {kind: nvidia.fabric.openclaw}
      agent:
        name: writer
        inferenceRef: chat
```

This fragment omits other required deployment fields.
Move `inferences` under the sandbox to limit visibility to its agent.
Provider references resolve where the inference is defined: a deployment-level inference can't select a sandbox-level provider.
An inline provider inside a shared inference is reused by every agent selecting that inference.
Using `inference` and `inferenceRef` together is an error, including an empty inline object.

## Referencing an Inference Provider

This fragment omits the deployment's other required fields:

```yaml
spec:
  inferenceProviders:
    local:
      provider: openai
      endpoint: http://172.20.0.1:11446/v1
  sandboxes:
    assistant:
      harness: {kind: nvidia.fabric.openclaw}
      agent:
        name: researcher
        inference:
          routes:
            - name: primary
              providerRef: local
              overrides:
                model: qwen3:4b
```

Move `inferenceProviders` under the sandbox to limit definition visibility to its routes.
The route still uses `providerRef: local`.
To configure that provider inline, remove the enclosing definition and use this `inference` block on the agent:

```yaml
inference:
  routes:
    - name: primary
      provider:
        name: local
        provider: openai
        endpoint: http://172.20.0.1:11446/v1
      overrides:
        model: qwen3:4b
```

Use the [complete inline example](../../examples/features/inline-inference.yaml) as a starting point and follow [deployment prerequisites and image selection](usage.md) before applying it.
For integration examples, see [define and attach integrations](../agents-inference/agents.md#defining-and-attaching-integrations).

## Combining Supported Features

The [full-featured OpenClaw example](../../examples/platforms/docker/vllm/remote/amd64/full-featured-openclaw.yaml) combines a managed gateway, remote authenticated vLLM, explicit ownership and GPU requirements, three agents in separate sandboxes that share one harness definition and one explicit network policy, a runtime timeout, and tool restrictions.
All three agents select the same provider and inference settings.
It passes the SDK parser and JSON Schema checks, but this combined deployment hasn't been qualified against live services.
Replace the image placeholders, deployment UID, SSH alias, addresses, and model settings for your hosts before use.
Follow the [SSH service prerequisites](../agents-inference/remote-service.md), [agent image procedure](build.md#building-agent-images), and [sandbox policy prerequisites](../security/sandbox-network.md).
Apply provisions the managed resources and checks readiness.
Verify inference separately.

No single active configuration exercises every schema branch:

| Alternative | Example or guide | Why separate |
|---|---|---|
| Inline provider or integration | [Inline provider](../../examples/features/inline-inference.yaml), [inline integration](../agents-inference/agents.md#web-search) | A consumer can't both inline and reference the same definition |
| Managed Ollama or an existing endpoint | [Managed Ollama](../../examples/platforms/docker/ollama/dgx-spark/managed-ollama.yaml), [external endpoint](../../examples/agents/openclaw.yaml) | Each provider selects one service connection; see the [Ollama deployment limits](../agents-inference/inference.md#combining-local-and-hosted-providers) |
| Existing Ollama through an authenticated proxy | [Proxy guide](../agents-inference/inference.md#using-external-ollama-through-a-managed-proxy) | Alternative provider mode to managed vLLM |
| Hermes provider authentication or Relay tracing | [Authentication](../../examples/features/hermes-auth.yaml), [Relay](../agents-inference/agents.md#hermes-relay-tracing) | The full-featured example selects OpenClaw |
| Pi model extensions | [Pi example](../../examples/agents/fabric-pi.yaml) | Pi needs a context window for a model it doesn't ship |
| Model preparation recipe | [Recipe declaration](../agents-inference/recipes.md#declaration) | Separate model, image, and hardware contract |
| External gateway credentials and mTLS | [Gateway fields](../reference/configuration.md#gateway) | Managed gateways use local HTTP and reject these fields |

The [multiple-provider example](../../examples/features/multiple-providers.yaml) combines selected local and hosted endpoints.
Unselected definitions don't exercise another provider's runtime.

## Other Configuration Objects

An image `ref` selects an external immutable artifact, and `credential.env` selects a caller-supplied environment variable.
These aren't references to application definitions in this document, and inline credential values remain forbidden.
Model, recipe, and gateway settings remain nested configuration.
Managed services are named definitions under `spec.services`.
Providers select them with `serviceRef` instead of `endpoint` and `credential`.
Services have no inline provider form or sandbox-local scope, and every declared service participates in apply and destroy.
Use [service configuration](../agents-inference/inference.md#choosing-a-service-mode) for the available installers and lifecycle limits.

The [field reference](../reference/configuration.md) lists exact shapes and constraints.
Editor schema checks cover structure and conditional forms.
The SDK parser also resolves names and checks selected-provider compatibility when multiple named definitions exist.
Validate connectivity and inference separately using the [deployment verification steps](../agents-inference/inference.md#verifying-the-result).
