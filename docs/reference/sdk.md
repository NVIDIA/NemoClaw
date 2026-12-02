<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Using the Rust SDK

`nemoclaw-sdk` owns the same operations used by the CLI.
Callers supply a verified runtime bundle, a persistent state directory, and a cancellation token.
The SDK runs bundled OpenTofu and its provider as child processes.
It is not an embedded OpenTofu engine.

## Building a Local Application

Use a path dependency on this checkout.
The crate is marked `publish = false` and these instructions do not assume a registry release.
Use the Rust toolchain from [the build guide](../build-deploy/build.md), and build a matching native bundle before making deployment calls.
In your application's `Cargo.toml`, replace the path in the following example with the absolute path to this checkout:

```toml
[dependencies]
nemoclaw-sdk = { path = "/path/to/NemoClaw/crates/nemoclaw-sdk" }
tokio = { version = "1", features = ["macros", "rt-multi-thread", "signal"] }
serde_json = "1"
```

The SDK build also needs the pinned Protocol Buffers compiler and native C toolchain described in the build guide.
An application outside this workspace resolves its own dependencies and lockfile.
Keep its SDK checkout, built bundle, and input schema matched.
The `v1alpha1` API string alone does not establish compatibility.

## Previewing a Deployment

The following program reads `deployment.yaml`, uses the state directory `.local/deployment`, and selects a Linux ARM64 bundle.
Replace the bundle path with the matching target or a preserved complete bundle.
Run from a directory where those paths resolve and supply the configuration's environment credential references to the application process.
Plan can write local state and contact services, but does not create runtime resources or invoke inference.

```rust
use nemoclaw_sdk::{CancellationToken, Deployment, config::Document};
use std::{path::Path, sync::Arc};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let document = Document::parse(std::fs::File::open("deployment.yaml")?)?;
    let deployment = Deployment::new(Path::new(".local/deployment"), Path::new("dist/linux_arm64"))
        .with_progress(Arc::new(|event| eprintln!("Deployment progress: {event:?}")));
    let cancel = CancellationToken::new();
    let signal = cancel.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            signal.cancel();
        }
    });
    let preview = deployment.plan(&document, &cancel).await?;
    println!("{}", serde_json::to_string_pretty(&preview)?);
    Ok(())
}
```

Inspect both `changes` and `deferred` in the result.
An empty change list with deferred checks is not a complete no-change plan.
The separate `unverified` list reports apply-time service-readiness checks.
It does not make resource planning incomplete.
The progress callback reports phase changes, `Progress::MutationStarted`, `Progress::Resource`, `Progress::Waiting`, `Progress::Download`, and `Progress::Completed` events.
`MutationStarted` is emitted synchronously after each mutating OpenTofu subprocess launches, before child output is read.
It does not prove that a resource changed or that a change completed.
Track it across all stages of one operation if the application needs to distinguish preflight failure from possible partial mutation.
Resource events adapt OpenTofu's machine-readable UI into fixed resource-kind, action, and status labels with an `elapsed` duration.
They include a bounded, redacted native address when available.
Raw messages, runtime IDs, and output values are omitted.
Resources of the same kind share a kind label.
The optional address distinguishes them.
Waiting events report a fixed operation label when a timed step starts and every 10 seconds while it remains pending.
Completed events contain a fixed `operation` label, an `elapsed` duration, and a `StepOutcome` of `Succeeded`, `Failed`, or `Cancelled`.
They cover bundle verification and OpenTofu commands, including provider readiness checks within apply, and contain no diagnostic payloads.
Download events contain the backend resource kind and name, requested image or model, optional layer ID, phase, and optional completed and total byte counts.
Each event replaces the previous counts for that resource, artifact, and layer.
Counts are not increments.
Provider downloads reach the callback through a local channel.
Updates can be dropped and never determine the operation result.
Callbacks run synchronously.
Keep them short.
A timed step reports when it returns, including cooperative cancellation.
Dropping its future does not emit a completed event.

## Choosing the Lifecycle Operation

Select the SDK call for the effect you need.
Keep the same state directory and bundle across operations.
The SDK provides these lifecycle calls:

| Method | Input and Result | Effect |
|---|---|---|
| `plan(&document, &cancel)` | `OperationResult` with changes, deferred prerequisites, unverified checks, and each agent's runtime ID from the last apply in `agents`. | Observes and previews the desired deployment. |
| `apply(&document, &cancel)` | `OperationResult` after checked planning and readiness, with the URLs the gateway reports for sandbox service exposures in `service_urls` and each agent's runtime ID in `agents`. A failed read of the state leaves both empty and emits `Progress::Warning`. | Can create or change resources, download models, and check readiness without generation. |
| `export(&cancel)` | Observed `Document`. Call `yaml()` to serialize it. | Checks retained intent and observations. Does not back up agent data. |
| `hand_over(&output, &cancel)` | The `Project` written to `output`, a new or empty directory; without files when the call only finishes an earlier handover's state move. | Writes the deployment's OpenTofu project in HCL and moves its OpenTofu state there, as [`nemoclaw handover`](cli.md#handing-a-deployment-over-to-hcl) describes. Every operation then refuses the state directory. |
| `plan_destroy(&cancel)` | `OperationResult` from retained state. | Previews owned workload removal and retained resources. |
| `destroy(&cancel)` | `OperationResult` from retained state. | Deletes sandbox writable layers and in-memory conversations under the [retention rules](../build-deploy/state.md). |

Use the same state directory across CLI and SDK operations for this deployment, with compatible bundles and credentials.
Each operation holds the deployment lock.
Schedule callers so they do not operate concurrently on that state.
Apply computes its own checked plan.
Passing a previous preview is not part of the API.

## Discovering Before Authoring or Planning

`discovery::plan_queries(&document)` returns the target reads a plan makes for a document, each a `DiscoveryQuery` that names everything that determines its answer.
The [`nemoclaw-discovery`](../../crates/nemoclaw-discovery/src/lib.rs) crate answers queries directly with `observe`, without OpenTofu, a bundle, or deployment state.
The provider's data sources call the same read functions during a plan.
`observe` reads independent facts concurrently, answers each distinct query once, and records a read that fails as an unknown observation.
Only cancellation is an error.
An image read for a managed gateway takes its platform from the engine read, as a plan does.
Reads never pull an image or launch a probe container.
Engine, image, and hardware reads each have a five-second bound.
A gateway capability call has thirty seconds.

Use `fabric_catalog::FabricCatalog::bundled()` when target inspection is unavailable.
This snapshot comes from NVIDIA NeMo Fabric's adapter catalog package at the pinned revision.
It is not evidence that any adapter is installed on the target.
`FabricRequirements::for_sandbox` projects deployment references into the public Fabric configuration.
`assess_image` checks platform, source revision and manifest identity, and that the image provides the configuration's adapter.
Fabric validates the configuration itself when the agent is configured.
`nemoclaw_discovery::judge_image` runs this assessment for an image read, in `observe` and in the provider's image data source, preserving missing capability contracts as unknown.

Credential availability stays direct through `inference_discovery::observe_credentials(&document, secrets)`.
Only reference names, availability, and safe reasons are returned.
Plan results include these direct observations in `OperationResult.discovery`, outside OpenTofu provider state.
`observe` and `observe_endpoint` take the caller's secret resolver.
The provider's data sources resolve references from their process environment.
These operations do not infer runtime feasibility from an available model name or advertised GPU.

Deployment planning already refreshes selected resources and gateway metadata through their owners.
Reuse those observations and retained bindings for ownership, drift, and storage decisions.
A separate unowned-resource scan cannot authorize adoption.
The [provider reference](provider.md#discovery-ownership) defines data-source inputs, sources, limitations, and unknown results for each category.

## Configuring a Discovered Fabric Harness

`HarnessKind` is an opaque canonical Fabric adapter identifier, with no named Rust variants or aliases.
Set `harness.kind` to the descriptor's exact `adapter_id`, such as `nvidia.fabric.openclaw`.
A new identifier needs no SDK release or frontend allowlist.
Parser acceptance does not establish installation, compatibility or readiness.

Supply an explicit immutable sandbox image containing the generic launcher and selected Fabric adapter.
Every sandbox requires `image.ref`.
The SDK has no default image and no per-adapter image lookup.
Optional `harness.settings` carries a JSON object, including nested values, to Fabric's `harness.settings` unchanged.
The agent's and the harness's [Fabric sections](../agents-inference/agents.md#configuring-the-agent-and-the-harness) reach Fabric unchanged, but cannot replace deployment-owned identities, models, workspace paths or artifact paths.
Model `overrides.settings` likewise passes native settings through without interpretation.
These fields contain configuration and credential references, not inline secrets.
Fabric owns their schemas, validation and native mapping.

The runtime passes the canonical public configuration directly to Fabric's public planner and startup API.
Fabric discovers and dispatches installed adapters.
NemoClaw does not resolve descriptor filenames or translate identifiers.
Image labels support passive planning, and installed Fabric discovery governs execution.
The bundled snapshot supplies offline candidates only.

## Reading Plan Discovery and Resource Inventory

`plan(&document, &cancel)` returns `OperationResult.discovery` when observations or inventory are available.
The report reuses the checked OpenTofu plan and retained bindings.
It does not scan for unowned resources or authorize adoption.
Apply and destroy results omit this field when empty.
The report has these fields:

| Report Field | Meaning |
|---|---|
| `targets` | Safe query inputs, such as engine, image, endpoint, API, compute driver, and credential reference. |
| `observations` | Typed engine, hardware, Fabric, inference, gateway, and existing service-readiness results, or an explicit unresolved category. |
| `credentials` | Direct reference-availability checks through the application's `Secrets` resolver. Values and local credential file paths are excluded. |
| `resources` | Resource addresses and validated plan facts, labeled with their `runtime` or `deployment` state scope. |

Join `targets` and `observations` by their keys within the same result.
Completed observations retain their source.
A later observation replaces an earlier observation of the same query, including its unresolved status.
Known data reads remain visible when another provider read is deferred.

For each resource, `existed` means it appeared in retained state or the refreshed plan's prior value.
It is not a health assertion.
`plannedActions` describes the checked action list.
`drifted` records OpenTofu refresh differences, including computed metadata.
It can be true with `plannedActions: ["no-op"]` and does not mean the caller requested a configuration change.
`retained` identifies an established resource retained by the owning teardown compiler, and `reusePlanned` means its plan is unchanged with no reported drift.
These entries contain no resource IDs, specifications, or credential values.
Destroy deletes the NVIDIA OpenShell workspace and sandbox writable layers.
Caller-supplied mounted volumes follow the [retention rules](../build-deploy/state.md#deletion-and-retention).
Always inspect the operation's `deferred` list before treating the resource preview as complete.
`OperationResult.resource_sources` maps opaque scoped provider registrations to their authored `name` and definition `path`, including route-inline providers.
These source entries describe intent and can precede resource creation.
They contain no credential references or values.
`DiscoveryReport::deferred()` reports unresolved engine, hardware, image, and gateway prerequisites.
Plan adds each missing inference, web search, or API integration credential reference to `OperationResult.deferred`; see [Resolving Credentials in an Application](#resolving-credentials-in-an-application).
`DiscoveryReport::unverified()` reports service readiness not confirmed by plan.
The SDK copies those advisories into `OperationResult.unverified`, retaining full statuses and reasons in `discovery.observations`.
A complete resource plan does not establish healthy services or working inference.
Apply still enforces its service readiness gates, including on unchanged deployments.

## Resolving Credentials in an Application

`with_secrets` supplies an application-owned `Secrets` implementation.
The default resolves nonempty environment variables.
The resolver receives reference names, including gateway TLS references whose values must be file paths.
Resolved values are supplied to the SDK and, as required, its provider subprocess.
OpenTofu initialization and JSON inspection do not resolve deployment credentials.
Plan resolves only the gateway, cluster, and image metadata references that `Document::plan_credential_names` lists, and fails when one is missing.
Apply resolves every reference that `Document::credential_names` lists before it changes anything.
Export resolves gateway authentication references for provider refresh, without requiring inference or search credentials.
Keep them out of application logs and return typed authentication errors without attaching the secret.

This resolver adapts values already loaded by the application:

```rust
use nemoclaw_sdk::{ObservationError, Secrets};
use std::collections::BTreeMap;

struct ApplicationSecrets(BTreeMap<String, String>);

impl Secrets for ApplicationSecrets {
    fn resolve(&self, reference: &str) -> Result<String, ObservationError> {
        self.0.get(reference)
            .filter(|value| !value.is_empty())
            .cloned()
            .ok_or(ObservationError::Authentication)
    }
}
```

Attach it with `deployment.with_secrets(Arc::new(ApplicationSecrets(values)))`, where `values` is the application's map of reference names to values.
The application owns how that map is obtained, who can read it, and its lifetime in memory.
The resolver does not revoke credentials installed in OpenShell or erase generated keys in retained runtime storage.
Refer to [credential ownership](../security/security.md#credentials-and-authentication).

## Handling Failure and Cancellation

Errors retain observation uncertainty and redact resolved values.
`Document::parse` and `Document::validate` report every configuration error they find, which `ConfigError::diagnostics` lists in document order, at most 20.
Each `Diagnostic` gives its `message` and, when the error has a place, its `path`; a parsed document's errors also give their `line` and `column`.
Cancellation leaves state available for explicit reconciliation.
It does not delete resources or stop the independent NVIDIA DGX Spark memory supervisor.

Keep each selected bundle immutable while operations use it.
Use a separate bundle copy for a deployment operation when rebuilding development artifacts.
There is no SDK auto-retry of ambiguous mutations and no background reconciliation loop.

Refer to [lifecycle behavior](../build-deploy/usage.md) and [tests](../../internal-docs/contributing/testing.md).
If an unfinished apply reports different intent, retry the original document with retained state before requesting another change.
If destroy is unfinished, resume destroy.
Cancellation is not a rollback or a lost-state recovery mechanism.

## Docker Over SSH

Set a managed service's `placement.engine` to an explicit SSH URL, such as `ssh://operator@gpu-box:2222`.
On Unix clients, the provider uses the system OpenSSH client and the remote `docker system dial-stdio` command.
The remote user must be able to run Docker against the intended daemon.

Host keys must already be trusted.
Authentication is noninteractive and uses OpenSSH configuration, keys or its agent.
Passwords in URLs, remote socket paths, URL options and IPv6 literals are not supported.
An SSH config alias can select the host.

Each API request has its own SSH connection, with a 10-second connection timeout and a 120-second transport bound.
There is no connection pool or automatic mutation retry.
Errors do not include SSH stderr.

Service placement selects this transport independently of the OpenShell gateway.
Explicit capacity observation uses the provider's host collector to read the SSH host's Linux memory, NVIDIA inventory and Docker storage filesystem.
The collector rejects a Docker context pointing to another host and checks the daemon identity before accepting measurements.
Collector failure never substitutes the client's hardware.
For that observation, a POSIX shell, Docker and `nvidia-smi` must already be available on that host.
No packages are installed.

This transport does not tunnel inference traffic.

## Package Distribution and API Reference

The public Rust API is exported from [the SDK crate](../../crates/nemoclaw-sdk/src/lib.rs).
The [deployment implementation](../../crates/nemoclaw-sdk/src/deployment/mod.rs) defines the lifecycle methods used in the preceding examples.
Refer to [the provider guide](provider.md) for the bundled OpenTofu boundary and [CLI reference](cli.md) for terminal access.

The SDK crate is not published yet ([#12638](https://github.com/NVIDIA/NemoClaw/issues/12638)).
Generate the API reference from the repository root with `cargo doc --locked -p nemoclaw-sdk --no-deps`.
Open `target/doc/nemoclaw_sdk/index.html` locally.
The preceding examples can be compiled as a local application without contacting live resources.
Running the preview requires the declared services and credentials.
Refer to [compatibility](compatibility.md) for what each release guarantees.
A hosted API reference follows the documentation site ([#12644](https://github.com/NVIDIA/NemoClaw/issues/12644)).
A live rehearsal of an application with a secret store is part of [qualification](https://github.com/NVIDIA/NemoClaw/issues/12641).
