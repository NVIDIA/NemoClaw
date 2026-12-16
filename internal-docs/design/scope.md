<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Scope and Invariants

This page defines implementation requirements; the [architecture guide](architecture.md) explains them.

## Responsibilities

NemoClaw provides a public desired-state SDK, CLI, and OpenTofu provider.

| Owner | Responsibility |
|---|---|
| SDK | Deployment behavior |
| CLI | Arguments, terminal output, and exit codes |
| OpenTofu | Graph execution and resource state |
| Docker provider | Docker gateway, inference, and proxy containers; images, model-cache volumes, and service-owned networks |
| Helm provider | Installation, upgrade, and removal of the pinned OpenShell chart release |
| OpenShell provider | OpenShell workspaces, provider registrations and profiles, sandboxes, and gateway capability reads; Podman gateway processes, gateway initialization and retained bridges, and Kubernetes gateway storage and development authentication |
| Fabric provider | Fabric runtime configuration and readiness in agent sandboxes |
| vLLM and Ollama providers | Inference service storage, readiness observations, and application-specific persistence |
| Host provider | Engine and image observations, and application container health |
| Hosted runtime | Startup capacity checks, model preparation, and application health |
| Fabric | Agent runtime health semantics and adapter checks |

Every OpenTofu resource and data source must take the inputs its backend uses, written in HCL, not documents compiled by the SDK.
Fabric configurations and Fabric runtime bindings remain JSON strings, because their open schemas have no fixed OpenTofu type.

Add a crate only for an existing consumer and a justified dependency or deployment boundary.
Backward compatibility with earlier schemas, SDK APIs, or state formats is not required; reject unsupported state without adopting, replacing, or deleting its resources.

## Upstream Boundaries

NemoClaw composes OpenShell, OpenTofu, Fabric, agent harnesses, inference servers, container engines, and Kubernetes; it must not reimplement what they provide.
NemoClaw's own promises are mapping desired state to resources, deployment state and durable identities, ownership checks before mutation, data retained on destroy, hardware fit and memory protection for managed model services, and documentation of how the components fit together.

| Upstream | NemoClaw relies on it for |
|---|---|
| OpenTofu | Graph execution and resource state |
| OpenShell | Gateway configuration, sandbox isolation, network policy enforcement and destination checks, and credential storage and delivery |
| Fabric | Adapter discovery, native configuration validation and mapping, the agent process, and the harness versions its adapters support |
| Agent harnesses | Their own settings, limits, and dependency locks |
| Ollama | Model pulls, model storage, and reported digests |
| vLLM and Hugging Face | Serving, health, and authentication; snapshot downloads and their checksums |
| Docker, Podman, and Kubernetes | Container lifecycle, restarts, resource limits, image pulls, and registry authentication |
| Platform operators | Secret stores, host and cluster recovery, and cluster prerequisites |

Hand-written HCL may run under OpenTofu or Terraform ([#14725](https://github.com/NVIDIA/NemoClaw/issues/14725)).
NemoClaw ships and drives only the bundled OpenTofu.
CI also runs the providers' contract tests and the `travel` and `travel-team` integration scenarios under the Terraform version that [compatibility](../../docs/reference/compatibility.md#hand-written-hcl) states, as an advisory check.
NemoClaw doesn't ship or require Terraform, and leaves a case unsupported, with its limit recorded, instead of working around a difference in Terraform.
Legal review of Terraform's license for this use: pending.

Before adding behavior, answer these questions in its issue or pull request:

1. Does an upstream component already provide it? Rely on that component, and check only what NemoClaw needs to proceed.
2. Is NemoClaw the right place to observe or do it? A check from the OpenTofu host does not establish what a sandbox can reach.
3. Would an experienced OpenTofu user expect NemoClaw to do it?
4. Does it need a patch, a workaround, or a reimplementation of another component's format beyond its documented inputs? If so, stop and discuss it first.
5. Which NemoClaw promise does it serve?

When an upstream gap blocks a feature, leave the feature unavailable instead of working around it.
File a `v1` issue, add the limit to [current limits](../../docs/resources/limits.md), and ask upstream only when the gap is theirs to fix.
Setting configuration that an upstream component documents is not a workaround.
An exception needs its reason recorded here and an issue that tracks its removal.

NemoClaw keeps these by decision, as its own promises:

- Managed Docker and Podman gateways, so that one file can create a working local deployment ([#13474](https://github.com/NVIDIA/NemoClaw/issues/13474)). An OpenShell-installed gateway with `gateway.management: external` remains the alternative.
  NemoClaw writes only the keys it owns into the gateway's configuration and passes the rest through from [`spec.gateway.config`](../../docs/build-deploy/usage.md#configuring-a-managed-gateway), in OpenShell's format ([#13473](https://github.com/NVIDIA/NemoClaw/issues/13473)).
- Managed vLLM and Ollama services on a local Docker engine, because nothing else on a single host decides whether a model fits the GPU and memory, when the server is ready, or where its key and model cache live ([#12732](https://github.com/NVIDIA/NemoClaw/issues/12732)).
  On Kubernetes and OpenShift the platform does all of that, so NemoClaw places no model servers there: sandboxes use a server the platform runs, through an inference provider at its Service address ([Using a Model Server in the Cluster](../../docs/build-deploy/kubernetes.md#using-a-model-server-in-the-cluster)).
  Both paths start from the same runtime images and the same `vllm_runtime` and `ollama_runtime` descriptions; only who applies them differs.
- The vLLM supervisor's route allowlist, which is the reverse proxy that vLLM's [security guide](https://github.com/vllm-project/vllm/blob/v0.34.0/docs/usage/security.md) asks deployers to provide ([#13471](https://github.com/NVIDIA/NemoClaw/issues/13471)).
- The OpenClaw image pin: OpenClaw's npm package has no lockfile, so the agent image copies OpenClaw's published image by digest, and Fabric's adapter refuses versions it doesn't support ([#13476](https://github.com/NVIDIA/NemoClaw/issues/13476)). See [updating the pin](../contributing/agent-image-maintenance.md#updating-the-openclaw-pin).
- No model-specific recipe images: preparation tools and runtime patches belong to the recipe's authors and to vLLM, and NemoClaw keeps only the generic [recipe contract](../../docs/agents-inference/recipes.md) ([#13472](https://github.com/NVIDIA/NemoClaw/issues/13472)).
- Writing a configuration out once as an OpenTofu project in HCL, rendered from the graph the SDK compiles for `apply`, so that a team can take the configuration over ([#14720](https://github.com/NVIDIA/NemoClaw/issues/14720)).
  OpenTofu reads both of its syntaxes but converts neither, so `nemoclaw export --format hcl` renders the HCL with the providers' schemas from `tofu providers schema -json` and formats it with `tofu fmt`.
  The CLI never reads a written project back.
  A managed Kubernetes or OpenShift gateway is refused, because its graph depends on the state directory, ownership receipt, and kubeconfig that the SDK supplies.
- Agent image assembly, for now: NemoClaw builds and publishes the images that hold Fabric and each harness's native agent, so it installs and pins those agents in the [agent Dockerfile](../../image/fabric/Dockerfile). Image building moves to the Fabric repository later; Fabric owns each adapter's behavior and its tests.

NemoClaw works around these upstream gaps until the components it pins close them:

- Hermes Agent v0.22.7 declares Python project version `0.0.0`, so the agent image stamps `0.22.7` before its editable installation. This changes package identification without changing Hermes's dependency lock or runtime source. Remove the stamp when the pinned Hermes source supplies its release version ([#14967](https://github.com/NVIDIA/NemoClaw/issues/14967)).
- The Helm provider 3.3.0 returns a failed install's error without the release's state, so OpenTofu binds nothing while Helm keeps the release's record and refuses its name. The SDK installs the gateway release atomically, so Helm removes a release whose install fails or times out. A hard stop during the install can still leave the release; plan, apply, and destroy name a release that the cluster records and the state does not bind, and leave it ([#14155](https://github.com/NVIDIA/NemoClaw/issues/14155); upstream [hashicorp/terraform-provider-helm#1886](https://github.com/hashicorp/terraform-provider-helm/issues/1886), removal tracked in [#14227](https://github.com/NVIDIA/NemoClaw/issues/14227)).
- OpenClaw 2026.11.13 rejects temporary and state paths beneath a group- or world-writable ancestor without the sticky bit, which blocks startup on Kubernetes when OpenShell's default workspace volume makes `/sandbox` mode `0777`. The agent image sets `TMPDIR=/tmp`, and Kubernetes deployments use explicit PVC subpath mounts for retained state ([#15033](https://github.com/NVIDIA/NemoClaw/pull/15033); tracked in [#15049](https://github.com/NVIDIA/NemoClaw/issues/15049)).
- Some DGX Spark hosts report a placeholder GPU name (`NVIDIA JMJWOA-Generic-*`) instead of `NVIDIA GB10`. Hardware discovery reads Linux DMI and device-tree firmware identity so a single compute-capability 12.1 GPU on recognized Spark firmware still qualifies for managed inference; remove the fallback once supported drivers and firmware report GB10 directly ([#14948](https://github.com/NVIDIA/NemoClaw/pull/14948); removal tracked in [#15206](https://github.com/NVIDIA/NemoClaw/issues/15206)).
- OpenShell's proxy compares request hosts against policy rules as unbracketed strings, so `crates/nemoclaw-openshell/src/profile.rs` strips brackets from IPv6 literal hosts when compiling policy rules. Revisit and simplify this normalization once the pinned OpenShell release includes the upstream fix ([#14908](https://github.com/NVIDIA/NemoClaw/pull/14908); upstream [ai-openshell/openshell#6294](https://github.com/ai-openshell/openshell/issues/6294), tracked in [#15208](https://github.com/NVIDIA/NemoClaw/issues/15208)).

## Ownership and Recovery

- Validate configuration strictly; retain intent, digests, secret references, and durable data bindings.
- Lock deployment state during operations; retain provider state and progress for partial-creation and deletion recovery.
- Verify ownership, generation, and durable identity before modifying gateway storage, credentials, Podman gateway processes, or OpenShell resources.
- Let the Docker provider reconcile disposable containers, service networks, and reproducible caches during explicit apply without requiring stable physical IDs.
- Let OpenTofu reconcile reconstructible OpenShell profiles, registrations, and Fabric configuration through provider lifecycle contracts.
- Replace a sandbox with its agent, so each sandbox runs one agent runtime; the plan shows the replacement, and durable data belongs on mounted volumes.
- Manage only the sandboxes the document declares, which may be none: plan, apply, and export leave out sandboxes that applications create through OpenShell's API, and destroy leaves them, stopping where OpenShell refuses to delete a workspace that still holds them.
- Only confirmed absence may remove a resource from state; authentication, transport, extension, query, and incomplete-observation failures must stop planning and preserve bindings.
- Retain storage on destroy by default, and persistent data and provider state after readiness failure; recovery need not reuse the same container.
- Missing or substituted bound credential storage must stop planning before compute changes; keep credentials in separate durable volumes.

## Operations and Runtime

Plan must not mutate runtime resources.
Apply checks resources, configuration, and readiness; model or agent responses require an explicit request.
Report hosted-runtime observations while preserving unknown and unsupported results.
Refresh and export must share typed observations verified against their source APIs or host interfaces.
Mutations, conditional-write checks, active probes, and local credential or state reads remain direct.

Memory protection must stay beside inference after the CLI exits, without automatic restart loops.
The engine and its provider own container limits and image acquisition; orchestration consumes application readiness.
The runtime rebuilds artifacts when explicit apply recreates a missing model cache.
Model-specific tools belong to versioned recipe artifacts with their upstream licenses and source notices.
See [runtime](runtime.md), [execution targets](execution-targets.md), and [recipes](recipes.md) for rationale.

SDK errors and progress must not expose secrets.
OpenShell transport must use the pinned Rust SDK, with its supported raw clients where the high-level API omits required operations or fields, telemetry disabled, mTLS, bearer credential references, bounded calls, and no automatic mutation retry.
Call supported SDK operations directly; keep NemoClaw code for deployment ownership and reconciliation, without pass-through client wrappers.
Verify certificate trust in both directions independently of plaintext protocol tests.

## Validation

Use behavioral tests for ownership, observation failures, drift, replacement, partial creation, recovery, unchanged apply, export/reapply, and destroy.
Exercise SDK apply, CLI export, SDK unchanged apply, and CLI destroy against the same state.
Qualify the provider against pinned OpenTofu; Terraform stays advisory until the compatibility page lists a supported version. Use an explicitly verified bundle for deployment tests.
Keep tests that need live resources opt-in; record a live run's revision, platform, and environment in its CI results or the commit that relies on it.
Compilation alone does not qualify migration or platforms.
Tests cover NemoClaw's promises, not whether upstream components enforce their own behavior.
