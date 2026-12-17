<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# SDK and OpenTofu Architecture

NemoClaw compiles desired-state YAML into OpenTofu graphs and retains enough state to recover interrupted operations.
The [accepted scope](scope.md) defines the invariants; this page explains the responsibility boundaries and their reasons.

## Responsibilities

| Component | Responsibility |
|---|---|
| CLI | Arguments, prompts, credential acquisition, and output |
| Authoring library | Sparse desired-state values, question guidance, answer resolution, and validation results |
| SDK | Configuration validation, graph compilation, deployment locking, plan policy, and recovery |
| OpenTofu | Dependency ordering, concurrent resource reconciliation, and resource state |
| Docker provider | Docker containers, images, model-cache volumes, and service networks |
| Helm provider | The pinned OpenShell chart release on the authored Kubernetes cluster |
| OpenShell provider | OpenShell workspaces, provider registrations and profiles, sandboxes, and gateway capability reads; Podman gateway processes, gateway storage, and Kubernetes gateway installation |
| Fabric provider | Fabric runtime configuration and readiness in agent sandboxes |
| vLLM and Ollama providers | Inference service storage contracts and readiness observations |
| Host provider | Engine and image observations, and application container health |
| Hosted runtime | Model preparation, startup, application health, and protective shutdown |
| Fabric | Adapter and target discovery, native schemas, native configuration validation and mapping, and agent execution |

Operation coordination belongs in the SDK so applications and the CLI share the same recovery behavior.
The SDK checks deployment scope and recovery constraints; providers decide resource transitions and verify remote identity before mutation.
For reconstructible OpenShell resources and non-retained disposable Docker resources, apply and teardown report OpenTofu's actions without reconstructing absence or replacement cleanup from plan history.
Durable identity, retained storage, and undeclared-resource checks remain deployment constraints.
OpenTofu executes the graph with its default parallelism.
The provider implements resource operations against SDK desired-state and observation contracts.
Pure policy compilation stays in SDK configuration; OpenShell transport and mutation code belong to the provider.

Provider crates (`nemoclaw-provider`, `openshell-provider`, and `fabric-provider`), `nemoclaw-discovery`, and the crates below them (`nemoclaw-backend`, `nemoclaw-tofu`, `nemoclaw-docker`, `nemoclaw-openshell`, `nemoclaw-fabric`, and `nemoclaw-runtime`) must not depend on `nemoclaw-sdk`; their `dev-dependencies` may.
The SDK and providers meet at the lower crates and resource schemas instead of linking the SDK into provider binaries, and [`provider_dependencies.rs`](../../crates/nemoclaw-build/tests/provider_dependencies.rs) rejects new normal dependency paths to `nemoclaw-sdk` while existing paths are removed.

The [provider reference](../../docs/reference/provider.md) owns resource-specific contracts and protocol details.
Implementation starts at [Deployment](../../crates/nemoclaw-sdk/src/deployment/mod.rs), [graph compilation](../../crates/nemoclaw-sdk/src/compile.rs), and [backend contracts](../../crates/nemoclaw-backend/src/contract.rs).

Ollama, vLLM, and explicit containers use one internal [container base](../../crates/nemoclaw-sdk/src/services/installers/container/base.rs) to assemble owned specifications, storage, process targets, and dependencies.
The [container service contract](../../docs/build-deploy/container-services.md) defines the public image and input boundary; typed Ollama/vLLM are convenience frontends, not exclusive ways to run those images.
Service callers supply resource identities, process settings, image acquisition policy, preparation resources, and storage retention requirements.
Ollama and vLLM supply model and supervisor settings; vLLM also supplies credential storage and source declarations.
Applications retain image-owned startup and health, literal settings, and publication, on the managed Docker gateway's engine and network.
The existing Docker compiler maps these plans to OpenTofu resources; providers own mutations and readiness observations.
The host provider checks identity and reads Docker health, a configured HTTP endpoint, or fresh managed-runtime status without changing containers.
Each service owns its storage retention requirements.

## Managed Kubernetes Ownership

For a managed Kubernetes gateway, the runtime graph orders retained storage, development authentication, `helm_release.gateway`, and gateway readiness.
The native bundle includes the pinned Helm provider; no Helm CLI is required.

| Owner | Managed Kubernetes responsibility |
|---|---|
| SDK | Compile the graph, validate saved plans against deployment intent and retained bindings, and order runtime and OpenShell work within one graph |
| OpenTofu | Execute dependencies and retain each provider's resource state |
| OpenShell provider | Bind or create and retain the namespace, and create and retain the encryption key; prepare and remove the development issuer and optional application ingress; verify object identities and gateway readiness |
| Helm provider | Install, upgrade, and remove the pinned OpenShell chart release, using the prepared namespace and credentials |
| Platform operator | Install and maintain Agent Sandbox, the gateway volume's StorageClass, and OpenShift security prerequisites |

The OpenShell provider does not install or remove the chart, and the Helm release cannot create or adopt the namespace or take ownership of existing resources.
Before Helm can change the release, NemoClaw verifies retained Kubernetes identities; after installation, it records the StatefulSet identity and observes readiness.
With [service ingress](../../docs/build-deploy/kubernetes.md#publishing-sandbox-services), the gateway resource records the UIDs of its NetworkPolicy and NodePort Services separately from the release and removes them in reverse order.
OpenShell owns URL publication and routing within the shared supervisor. The Service selects that supervisor by release, not by sandbox identity, so replacing a sandbox does not invalidate its selector.
The supervisor's TCP readiness probe can succeed before it attaches. The provider waits for `openshell_server_supervisor_hosts` to reach one through a command-scoped port forward, or directly through the gateway Service when running in the cluster without a kubeconfig.
The chart exposes all its Service ports together, so with both `serviceIngress` and `expose.service` the provider publishes only the API on a second NodePort and leaves the chart's metrics on `ClusterIP`.
The operator supplies the TLS Secret and DNS. The provider checks the Secret's metadata but never reads its private key.
For OpenShift, the chart values leave the gateway's UID and `fsGroup`, and a shared supervisor's UID, group, and `fsGroup`, unset, so OpenShift's security context constraint assigns them from the namespace's range.
Teardown reverses that order, removes the release before the issuer, and retains the namespace, encryption key, and persistent volumes.
Before teardown accepts a missing release, the authentication resource must independently confirm that its Helm release records are absent.
The SDK also checkpoints an established release binding before removal because the pinned Helm provider can forget it after a failed lookup.
Recovery validates the original bundle, intent, generations, state lineage and serial, and resource identities, then uses OpenTofu's state operations to restore only a missing Helm binding.
It preserves the latest state of other resources; a fresh checked plan must authorize subsequent deletion.
Confirmed authentication cleanup prevents restoration after successful release removal.
The [Helm removal recovery procedure](../../docs/build-deploy/usage.md#recovering-an-interrupted-helm-removal) describes the required retained evidence and retry command.
Issuer private material stays outside Helm values and OpenTofu state.
The provider receives the explicit kubeconfig and context, or, when the deployment names neither, uses the service account of the pod that runs NemoClaw; ambient Helm and Kubernetes provider settings are excluded.
OpenTofu and its providers inherit only platform variables, so a kubeconfig exec plugin gets the caller variables listed in the gateway target's `environment` and nothing else; without a kubeconfig, they get `KUBERNETES_SERVICE_HOST` and `KUBERNETES_SERVICE_PORT` instead.

## OpenShell SDK Boundary

NemoClaw's [OpenShell adapter](../../crates/openshell-provider/src/lib.rs) reconciles deployment ownership and desired state against the gateway.
Reconciliation calls a private, domain-shaped gateway boundary for observations, mutations, sandbox state, and exec.
The connected implementation owns the pinned `OpenShellClient`, protobuf conversion, transport errors, and the choice between a high-level SDK operation and its supported raw client.
The boundary does not mirror gRPC methods or create a second public client API.
NemoClaw uses the SDK's public operations directly where they cover the deployment contract.
Sandbox teardown uses workspace-scoped `get_sandbox`, `delete_sandbox`, and `wait_deleted`; it checks ownership before deletion and requires confirmed absence afterward.
Teardown does not require the sandbox's old image, command, or policy to remain intact.
The connected implementation retains the SDK's raw API only for operations or fields missing from the high-level interface.
The Rust SDK uses gRPC; adopting it does not remove the gateway RPC boundary.
NemoClaw supplies the channel to preserve mutual TLS, lazy connection, and timeout settings that the pinned SDK configuration cannot express.

At the pinned OpenShell revision `2b9b535669d7348d109ca3193a8114eb30d53435`, the SDK has these integration limits:

| Requirement | SDK limit | Consequence |
|---|---|---|
| Telemetry disabled at build time | Its manifest enables `openshell-core` default features, including telemetry | Use a [vendored manifest patch](../../crates/vendor/openshell-sdk/NOTICE.md) with unchanged Rust source to disable core default features |
| Mutual TLS and bounded lazy connections | `ClientConfig` lacks client certificate/key fields, lazy connection configuration, and request timeouts | Retain custom channel construction through `OpenShellClient::from_parts` |
| Complete workspace identity | `WorkspaceRef` omits the physical ID, resource version, and deletion timestamp | Use the SDK's supported `raw_grpc()` escape hatch for workspace observations and creation readback |
| Sandbox creation with explicit policy | `SandboxSpec` has no policy field; the policy-bearing template API requires a separate workload template | Retain raw creation so the declared policy applies in the initial request |
| Sandbox drift and startup checks | `SandboxRef` omits the specification, deletion timestamp, and startup conditions | Keep full protobuf observations through the raw SDK client |
| Conditional provider updates | The curated client has no provider update method | Preserve raw requests carrying the verified physical ID and resource version |
| Providers, provider profiles, policy status, and gateway capabilities | The curated client has no equivalent methods for these operations | Use the raw SDK client; provider readiness helpers do not replace provider/profile reconciliation |
| Bounded exec against a verified identity | High-level exec addresses the sandbox by name, buffers output without a size cap, and does not reject every malformed event sequence | Verify identity before workspace-scoped exec; retain the local deadline, output limits, and event validation |
| Secret-safe diagnostics | SDK bearer construction does not mark metadata sensitive; SDK errors can retain upstream diagnostic text | Preserve sensitive metadata and NemoClaw's redacted error mapping |

These limits are verified against the pinned [SDK manifest](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/crates/openshell-sdk/Cargo.toml), [configuration](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/crates/openshell-sdk/src/config.rs), [client](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/crates/openshell-sdk/src/client.rs), [types](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/crates/openshell-sdk/src/types.rs), and [authentication interceptor](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/crates/openshell-sdk/src/auth.rs).
The supported raw escape hatch provides an SDK integration point but still exposes protobuf compatibility risk.
NemoClaw constructs the client without a token refresher; neither the selected high-level operations nor raw calls automatically retry mutations.
A [telemetry test](../../crates/nemoclaw-sdk/tests/telemetry.rs) proves telemetry remains disabled even when the process environment requests it.
Deletion and exec are name-addressed in the pinned protocol without an atomic ID/version precondition.
NemoClaw verifies identity immediately before either call and never retries an ambiguous mutation automatically; this cannot prevent replacement between verification and the call.
Ownership checks, retained bindings, and desired-state comparison remain NemoClaw responsibilities even when the SDK gains broader coverage.

## Terminal Presentation

The CLI renders SDK progress through an inline Ratatui display or plain lines for redirected output.
Both consume the same typed observations; neither queries resources or interprets runtime logs.
OpenTofu supplies resource operations and identities, while readiness and health remain with their existing owners.
The renderer tracks active work and elapsed time without treating animation as evidence of progress.
It finishes before the CLI writes the final text or JSON result.
Unsupported health, incomplete plans, and unconfirmed state after failure remain explicit in both formats.
See [CLI output](../../docs/reference/cli.md#output-and-failure) for the user contract.

## Configuration

Desired-state YAML passes through the SDK's [configuration validation](../contributing/configuration-schema.md).
Configuration retains credential references, not values.

The [authoring library](../../crates/nemoclaw-authoring/src/lib.rs) retains sparse authored values while a frontend answers questions.
It materializes an SDK `Document` only after the current question and validation gates pass.
It has no terminal or deployment operations.
Its journey resolver consumes Fabric descriptor schemas and preserves explicit choices independently of target availability.
Provider presets supply presentation defaults; they do not form a compatibility matrix.
The SDK owns deployment references, credentials, security grants, and resource lifecycle.
Fabric owns adapter identity, native capability claims, accepted settings, configuration validation, and native mapping.
Image builds call Fabric discovery in the installed environment and attach canonical records to the image.
The bundled snapshot is provisional offline metadata.
Harness identifiers are opaque strings.
Authoring derives questions, choices, defaults, and conditional requirements from the selected settings schema.
The SDK projects deployment references into one public Fabric configuration; both planning and execution consume that configuration.
Before provisioning, NemoClaw checks only that the selected image provides the adapter at the expected Fabric revision; an unavailable or incompatible metadata version leaves compatibility unknown.
Fabric validates the configuration inside the sandbox when the agent is configured.
Generic field validation helps the interview; Fabric's planner owns validation of the complete native configuration.

The pinned descriptors carry no `config.schema`, and NemoClaw does not use one to infer required workflows.
Settings, model, and target schemas remain owner contracts.
A pin update must preserve the currently qualified native configuration, model roles, web integrations, and retained adapter state before regenerating discovery metadata.

The [authoring domain model](authoring-domain.md) defines the journey's configuration, run state, question resolution, and validation gates.
It separates authored intent from decision status, interview position, and target observations.
The [onboarding prototype](onboarding-journeys.md) records supported question coverage, inspection scenarios, and open design questions.

Onboarding reads the target directly through the [`nemoclaw-discovery`](../../crates/nemoclaw-discovery/src/lib.rs) crate, whose read functions the provider's data sources also call during a plan.
It needs no bundle and creates no deployment state.
Discovery observations are keyed by the query that produced them: an engine and compute driver, a hardware engine, an image with its sandbox's Fabric requirements and platform engine, an inference endpoint request, a gateway, or a credential reference.
Onboarding looks up the current document's queries, so an observation made for a different engine, compute driver, image, requirement, or inference endpoint request is never found.
A read that could not be made is an unknown observation with its reason, never absence, so it is not asked again until the caller refreshes it.
Changing the harness or a route changes the image read's requirements, so the image is unobserved until it is read again.
Independent reads run concurrently.

A read whose inputs need no deployment resource is a `DiscoveryObservation`, which onboarding's `observe` and a plan's data sources both produce from the same `DiscoveryQuery` and the same read function.
An image read for a managed gateway takes its platform from the engine read, and `judge_image` computes its compatibility verdict for plan and onboarding alike.
A read that references a resource in the same plan, or whose result a resource consumes, is a `PlanObservation` and appears only in a plan's report: runtime-image acquisition, service readiness after install, and values OpenTofu cannot compute until apply.
Known engine incompatibility or conflicting image/adapter requirements block review and saving.
Engine or image uncertainty remains explicit and permits offline authoring; the bundled catalog supplies harness choices whether or not target inspection is available, and target inspection only assesses compatibility.
Onboarding and planning read engine, hardware-advertisement, image, adapter, and model-catalog observations through the same functions.
Onboarding does not use hardware advertisements yet.
Gateway checks and existing-resource refresh retain their existing owners and failure rules.
Credential availability and explicit host collectors remain direct operations; neither introduces a second provider-state owner.
Observed model identifiers supplement suggestions without replacing accepted intent or proving inference behavior.
See [provider discovery](../../docs/reference/provider.md#engine-and-fabric-discovery) for observation status and planning policy.

Native interface, tool-disclosure, and reasoning settings are authored through Fabric's configuration and adapter settings.
Managed search credentials, endpoint protocols, and network grants remain SDK deployment behavior.
The reconstructible `fabric_agent` resource starts the agent's Fabric runtime after provider routes are established.
NemoClaw runs one runtime per sandbox, so a configuration change replaces the sandbox rather than starting another runtime inside it.
Fabric's `fabric-agent-ctl` calls Fabric's public start, invoke, stop, and check APIs.
Native model or agent probes with no Fabric contract remain unavailable.

Authoring question resolution and the OpenTofu execution graph have different jobs.
The former chooses questions and reopens dependent answers; the latter schedules provider reads and resource operations for concrete desired state.

The native [bundle](../../docs/build-deploy/build.md#building-a-native-bundle) ships the matching CLI, schema, OpenTofu, and providers; source-derived provider versions prevent stale installations from being reused.

## Why Each Deployment Is One OpenTofu Root

A deployment's runtime and the OpenShell and Fabric objects it serves form one OpenTofu configuration with one state.
Dependencies order the work inside it:

```mermaid
flowchart LR
    Validate[Validate and lock deployment] --> Plan[Plan and check the deployment graph]
    Plan --> Runtime[Apply gateway, inference services, and storage]
    Runtime -->|Gateway and service readiness| Shell[Apply registrations, sandboxes, and agents]
    Shell -->|Agents started| Done[Record success]
```

The SDK checks one saved plan before applying it.
Every OpenShell and Fabric object waits on an apply-time gateway read, which waits on the gateway, the inference services, and their readiness reads.
The runtime therefore settles before any object changes.

Planning a new OpenShell object reaches no gateway, so a fresh deployment plans the gateway and the objects it will serve together.
The plan-time gateway read waits for the gateway the deployment manages; on a fresh install or a pending gateway change, it runs during apply instead.
Providers open their own connections to managed Kubernetes gateways.

Refreshing an existing object needs its gateway.
A stopped gateway is an ordinary failure: Docker restarts managed gateways after the gateway or host restarts, and Kubernetes restarts failed gateway pods.
Otherwise, start the gateway and run the operation again.

Public plan observes resources without mutating them.
It can write local intent and plan files.
Apply obtains and checks a new plan; a previous preview is not an approval artifact.

Destroy follows the same dependencies in reverse, so workloads are removed while their gateway is still available.
The SDK checks the teardown plan before deleting anything.
The compiler builds teardown configuration from retained intent and the established resource inventory, keeping storage and workspace declarations while removing workload and readiness declarations.
It returns the retained addresses with that graph; plan validation and destroy reporting use the same result.
Storage that was never established is omitted, so partial teardown does not finish creating it.
For commands and deletion effects, see [deployment lifecycle](../../docs/build-deploy/usage.md).

## State and Recovery

Desired configuration describes what should exist; a binding identifies the object already established.
The SDK retains deployment ownership, configuration, pending creation targets, and operation progress alongside OpenTofu's resource state.
Matching a name alone cannot authorize adoption.
See [deployment state](../../docs/build-deploy/state.md) for the retained files.

Providers distinguish three observation outcomes:

| Observation | Consequence |
|---|---|
| Present with verified identity | Plan permitted configuration changes |
| Confirmed absent | Recreate only if the resource's lifecycle permits it |
| Failed or incomplete | Stop and preserve the prior binding |

Ownership checks run during observation and again before mutation because an object can change after planning.
A mutation can return an established binding together with an error; the caller must preserve both.
Automatic rollback could destroy useful data or repeat an operation whose response was lost.

Before an apply, the SDK records the OpenShell and Fabric targets it may create or replace; OpenTofu saves every other resource's ID.
Each OpenShell create carries a request ID, with which OpenShell runs the create at most once, so the provider sends a create whose response is lost again and records the object the first attempt created.
A create that OpenShell never confirms, because the gateway does not answer within the provider's retry window or OpenTofu stops during the create, and a Fabric start whose response is lost can still leave an object outside OpenTofu state, so retries must retain those targets' original configuration until reconciliation succeeds.
Unrelated settings can change, and retries preserve earlier pending targets.
When an apply fails, the SDK forgets the targets it added that OpenTofu never started, because a failure stops OpenTofu before the resources that depend on it.

Failures involving only observations, established updates or deletions, or disposable compute permit revised intent or teardown using recorded bindings.
They cannot clear earlier unresolved OpenShell creations; those must be reconciled before teardown.
An apply without non-disposable OpenShell creations does not start a pending-creation guard; export can verify its established bindings through OpenTofu even after that apply fails.
Teardown recovery validates current bindings and fresh plans; the failed apply's saved plan file and hash do not authorize the next operation.
The [recovery guide](../../docs/build-deploy/usage.md#recovering-an-interrupted-operation) describes the caller's next steps.

## Storage and Resource Lifetimes

Processes and their data have different lifetimes.
Separate storage bindings let compute change while gateway signing keys, credentials, and model files survive.
OpenTofu selects Podman gateway replacement through the provider contract, without an SDK whitelist inferred from specification changes.
The SDK requires the gateway's independent storage binding, the compiler orders the dependency and protects retained storage, and the provider rechecks identity before replacing the process.
Missing or substituted bound credentials and gateway storage stop planning; reproducible model caches can be rebuilt.

The shared [OpenShell lifecycle contract](../../crates/nemoclaw-openshell/src/lifecycle.rs) distinguishes retained workspace identity from reconstructible sandboxes, registrations and configuration.
NemoClaw runs one agent runtime per sandbox, so a changed agent replaces its sandbox, deleting its files and conversation history; data that must survive belongs on a mounted volume.
Explicit destroy deletes those files even though the OpenShell workspace remains.
The [retention reference](../../docs/build-deploy/state.md#deletion-and-retention) lists what survives.

## Readiness and Export

Required service readiness runs through provider data sources in the graph, including on unchanged applies.
Agent runtimes are checked through Fabric, not probed with prompts; see [observation limits](fabric-management.md#observation-limits).
The SDK reports the fresh OpenTofu observations; it does not repeat those probes.
Only failures proven to be exclusively completion observations can clear the pending-mutation guard.
Readiness failure retains resource state and persistent data.

The hosted runtime owns model preparation and health semantics, including protection that remains active after the CLI exits.
Explicit inference probes are separate SDK operations.
See [runtime design](runtime.md) for process supervision, [execution targets](execution-targets.md) for placement, and [recipe design](recipes.md) for model-specific preparation.

Export uses a refresh-only OpenTofu plan against a temporary state copy and provider configuration without resource or data-source declarations.
It checks observed identity and configuration against retained intent before producing YAML.
It neither applies the plan nor changes the deployment's state and graph, and apply-only readiness checks do not run.
Export preserves desired settings and credential references, not agent files, histories, or model weights.

## Validation

[Integration fixtures](../contributing/integration-tests.md) exercise the production provider and SDK through the pinned OpenTofu binary, including interrupted operations and failed observations.
Successful resource creation or readiness does not establish working inference; that requires a separate model or agent response test.
