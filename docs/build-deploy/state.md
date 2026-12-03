<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Locating and Preserving Deployment State

Keep the desired-state YAML, its matching bundle, and the entire deployment state directory for recovery.
The CLI defaults to `.nemoclaw` in the working directory.
Use `--state-dir` to select another directory.
Separate deployments need separate state directories and deployment UUIDs.

To run the `openshell` commands below against a deployment, use `nemoclaw osh --state-dir DIR --` in their place where [the bundled CLI applies](../agents-inference/interfaces.md#selecting-the-gateway-and-workspace).

## Local Deployment Files

The SDK and OpenTofu manage these files.
They are implementation details for identifying retained state, not a manual editing interface.

| Location under the state directory | Purpose |
|---|---|
| `intent.json` | Desired document, ownership generations, digest, and operation progress |
| `deployment.lock` | Excludes concurrent NemoClaw operations on this state directory |
| `terraform.tfstate` | OpenTofu resource state, durable bindings, and the deployment's identity: its resource generations and engine facts; with [`spec.state`](#keeping-state-in-an-opentofu-backend), the backend holds it instead |
| `main.tf.json`, `providers.tfrc` | SDK-generated graph and provider configuration |
| `helm-recovery.json` | Private checkpoint for a bound Helm release during destroy; keep it with the OpenTofu state until recovery or removal completes |
| `kubernetes/` | Managed Kubernetes ownership receipt, development issuer key material, and gateway client credentials; `terraform.tfstate` keeps a copy of the receipt and keys, which plan, apply, and destroy restore when the receipt is missing |

The [state store](../../crates/nemoclaw-sdk/src/state/mod.rs), [deployment lifecycle](../../crates/nemoclaw-sdk/src/deployment/mod.rs), and [OpenTofu configuration](../../crates/nemoclaw-sdk/src/deployment/opentofu.rs) define these files.
Keep the whole directory after failure.
Deleting state doesn't establish that its runtime resources are absent.
The local lock doesn't exclude other clients of the same gateway.
If `intent.json` is lost but `terraform.tfstate` remains, plan and apply take the identity from the OpenTofu state, so the same YAML names the same resources; `destroy`, `export`, and `osh` still need `intent.json`.
If the whole directory is lost, plan and apply restore it from the deployment's [recovery snapshot](#recovering-a-lost-state-directory), if it keeps one.
State records carry a format version.
The SDK rejects a different version without rewriting the directory or adopting its resources.

## Keeping State in an OpenTofu Backend

By default, a deployment's OpenTofu state is `terraform.tfstate` in its state directory, so only that machine can run the deployment.
Name an [OpenTofu backend](https://opentofu.org/docs/language/settings/backends/configuration/) in `spec.state` to keep the state there instead, so other machines can plan, apply, and destroy the deployment from the same YAML:

```yaml
spec:
  state:
    backend: kubernetes
    settings:
      secret_suffix: my-deployment
      namespace: nemoclaw-state
      config_context: default
    settingsFromEnv:
      config_path:
        env: NEMOCLAW_STATE_KUBECONFIG
```

`settings` are the backend block's settings under OpenTofu's names.
`settingsFromEnv` takes settings such as a kubeconfig path or an access key from environment variables; NemoClaw passes them to `tofu init` and never writes them into the configuration.
The backend is fixed at the first plan: plan refuses a changed `spec.state`, so a deployment doesn't move between backends.

A backend other than `local` requires [state encryption](https://opentofu.org/docs/language/state/encryption/), because the state holds the deployment's identity and, for a managed Kubernetes gateway, the development issuer's signing key.
Set `TF_ENCRYPTION` to OpenTofu's encryption settings on every machine that runs the deployment, such as:

```sh
export TF_ENCRYPTION='key_provider "pbkdf2" "key" { passphrase = "REPLACE_WITH_A_LONG_PASSPHRASE" }
method "aes_gcm" "key" { keys = key_provider.pbkdf2.key }
state { method = method.aes_gcm.key }
plan { method = method.aes_gcm.key }'
```

Keep the passphrase like a credential: without it, no machine can read the state.

OpenTofu locks the state in the backend while a command runs, and another machine's command that starts meanwhile fails with `Error acquiring the state lock`.
An apply whose saved plan another machine made stale fails with `Saved plan is stale`; plan and apply again.
With the `kubernetes` backend, the state is the Secret `tfstate-default-SUFFIX` in the namespace you name, which must exist, and the lock is a Lease beside it.

On another machine, run `nemoclaw plan` or `nemoclaw apply` with the same YAML first.
Its state directory starts empty: plan reads the deployment's identity and, for a managed Kubernetes gateway, the receipt and keys from the backend, and writes `intent.json`, after which `destroy`, `export`, and `osh` work there too.

These stay local to the machine that runs an operation:

- An interrupted apply keeps its unfinished creations in that machine's `intent.json`, so finish it there.
- Destroy keeps no [Helm recovery checkpoint](usage.md#recovering-an-interrupted-helm-removal) for a deployment whose state is in a backend.
- `nemoclaw compile` refuses a document with `spec.state`.

## Recovering a Lost State Directory

Without `spec.state`, a deployment's state exists only in its state directory.
Name a recovery key in `spec.recovery` to keep an encrypted snapshot of the directory with the deployment's gateway, so that the same YAML restores a lost directory:

```yaml
spec:
  recovery:
    key:
      env: NEMOCLAW_RECOVERY_KEY
```

After each apply and destroy, NemoClaw seals `intent.json`, `terraform.tfstate`, and `helm-recovery.json` with a key derived from the recovery key and the deployment UUID, and keeps the snapshot with the gateway:

| Gateway | Snapshot |
|---|---|
| Managed Kubernetes or OpenShift | The Secret `RELEASE-recovery` in the gateway's namespace, where `RELEASE` is the gateway's Helm release |
| Managed Docker | The file `nemoclaw-recovery.snapshot` in the gateway's data volume, `GATEWAY-data`, where `GATEWAY` is the gateway container |

A plan or apply in a state directory that holds neither `intent.json` nor `terraform.tfstate` looks for the snapshot before it does anything else.
With a snapshot, it restores the files and says so, and the operation continues as it would have in the lost directory.
Without one, the deployment is new.

The recovery key must be at least 32 characters, such as the output of `openssl rand -base64 32`.
Keep it like a credential and outside the state directory: without it, no snapshot restores.
The snapshot holds the OpenTofu state, which for a managed Kubernetes gateway includes the development issuer's signing key, so anyone with the key and read access to the Secret or the volume can read it.
To change the key, set the new value; the next apply or destroy seals the snapshot with it.
A snapshot that doesn't open with the key for this deployment UUID, such as one placed by someone who can create Secrets in the namespace, is refused, and nothing is restored.
Remove such a snapshot to deploy anew, or restore with the right key.

The snapshot is as recent as the last apply or destroy that saved it.
A failed save is a warning, and the next apply or destroy saves again; a cancelled operation keeps the earlier snapshot.
Removing `spec.recovery` stops the saves and leaves the last snapshot, which then falls behind the deployment: remove it too.
A Kubernetes Secret holds at most 1 MiB, which bounds the compressed snapshot.
After a destroy, the snapshot describes the retained storage: on Kubernetes, remove the Secret when you remove the retained resources; on Docker, it goes with the data volume.
Recovery requires a managed Docker, Kubernetes, or OpenShift gateway, and a document with `spec.state` can't set it, because the backend keeps the state off the machine already.

## Agent Files

These paths are inside the sandbox, not the client's deployment state directory.
Use authenticated [native access](../agents-inference/interfaces.md) for the selected deployment.
The [SDK's NVIDIA NeMo Fabric configuration](../../crates/nemoclaw-sdk/src/fabric_config.rs) sets the working directory to `/sandbox/workspace` and the artifact root to `/sandbox/artifacts`.
The [image runtime environment](../../image/fabric/runtime.json) sets `HOME=/sandbox`.
Native settings can select other locations.
Inspect the selected harness configuration before collecting files.

| Agent data | Location and lifetime |
|---|---|
| Agent working files | `/sandbox/workspace`, the Fabric environment workspace NemoClaw configures |
| Agent artifacts | `/sandbox/artifacts`; Hermes Relay traces go under `relay/`; deleted with the sandbox unless stored on a mounted volume |
| Harness configuration, history, and caches | Owned by the selected Fabric adapter, under its own home or temporary directories; see the adapter's documentation |
| Claude adapter files | `/sandbox/artifacts/.fabric/claude`; generated MCP configuration and skill plugins, not a conversation backup |
| Codex adapter files | `/sandbox/artifacts/.fabric/codex`; for a non-OpenAI model provider, the adapter sets `CODEX_HOME` to its `custom-provider-home` subdirectory |
| Deep Agents conversation checkpoints | `/sandbox/artifacts/.fabric/deepagents/runtimes/<key>.sqlite`, where `<key>` is the SHA-256 hexadecimal digest of the Fabric runtime ID |
| Kept agent state | `/sandbox/artifacts/.fabric/state/<adapter id>/<agent name>`, for an adapter that keeps its state across runtimes; every runtime of the agent uses it, and Fabric never deletes it |
| Hermes native home | The kept agent state folder, `/sandbox/artifacts/.fabric/state/nvidia.fabric.hermes/<agent name>`; contains the generated configuration, the native session database, memory, skills, and the interface tokens |
| OpenClaw native home | The kept agent state folder, `/sandbox/artifacts/.fabric/state/nvidia.fabric.openclaw/<agent name>`; contains OpenClaw's conversations, indexes, installed skills, caches, and the dashboard token. The adapter writes the configuration and the Gateway's authentication again at every start |
| Pi conversation | Held in the running Pi process; switching declared choices preserves it, while applying configuration changes or restarting the runtime loses it |
| mini-SWE-agent conversation | Held by the live runtime; discarded when that runtime stops |
| OO Agents (`nooa`) and BenchAgent (`nooa-bench`) | Working files use the configured workspace; persistence beyond those files belongs to the selected native target, with no common backup path defined by these adapters |
| Remote agent | Conversation history is held by the live Fabric adapter and discarded when it stops; server-side data remains under the remote service's control and isn't backed up by collecting sandbox files |

NemoClaw sets the workspace and artifact locations in the agent's Fabric configuration.
The [pinned Fabric adapters](https://github.com/NVIDIA/NeMo-Fabric/tree/76bde16c40747062001bd6ea5f5d13cadab3d706/adapters/python) define the rest.
When the image's adapter accepts Fabric's `runtime.keep_state`, NemoClaw sets it, so Fabric gives every runtime of the agent the same state folder instead of one per runtime.
Among the bundled images, Hermes's and OpenClaw's adapters do.
An image whose adapter doesn't, such as one built from another Fabric revision, runs without it: each runtime gets its own state folder, so a new runtime starts without the previous one's native state.
With `/sandbox/artifacts` on a [mounted volume](#keeping-agent-files-on-mounted-volumes), that state survives sandbox replacement.
Only one runtime can use the folder at a time.
To discard the state, delete the folder or the volume.
The table covers the harness targets in the [image build matrix](../../docker-bake.hcl).
A descriptor in the image catalog alone doesn't establish that a harness is installed or qualified on a platform.
Replacing or deleting the sandbox deletes files in its writable layer.
Changing either [sandbox CPU or memory limits](../agents-inference/agents.md#cpu-and-memory-limits) replaces the sandbox.
Before applying a size change, back up writable-layer files you need to keep.
Use mounted volumes for files that must survive replacement.
Retaining files doesn't by itself resume a native conversation.
Each declared agent runs in its own NVIDIA OpenShell sandbox.
Workspace directories don't further isolate processes within that sandbox.

### Conversation and Credential Boundaries

Claude and Codex reuse one native client or thread within a started Fabric runtime.
The pinned adapters start a new client or thread on runtime start.
NemoClaw has no procedure to reattach a restarted runtime to a saved native conversation.
Claude's adapter directory contains generated integration files.
It doesn't inventory the native SDK's conversation or login storage.
For Codex's OpenAI provider with an API-key environment reference, the adapter creates a temporary `CODEX_HOME` outside the artifact root and removes it on stop.
Without that reference, the native client's storage rules apply.
Don't assume the adapter directories contain every native credential or conversation file.

Deep Agents opens its SQLite checkpointer at runtime start and closes it at stop, but the live runtime owns the LangGraph thread identity.
Preserving the SQLite file alone doesn't establish that a new runtime resumes the same conversation.
Relay traces are telemetry artifacts, not an import format for restoring native conversations.

Treat collected native homes, checkpoints, workspaces, and traces as sensitive: they can contain credentials, prompts, tool output, and conversation data.
Keep them separate from public diagnostics.
See [credential ownership](../security/security.md#credentials-and-authentication).
The mounted-volume guidance below describes file retention and the pinned adapters' conversation limits.
It doesn't qualify conversation restore or compatibility across harness versions.

## Keeping Agent Files on Mounted Volumes

Ask the platform operator to provision storage before applying the deployment.
Backing up, restoring, and moving that storage is the platform's job.
NemoClaw has no native-data backup or transfer command.
Use a separate volume for each agent's workspace and artifacts so unrelated agents don't share credentials or conversation data.

For a managed Docker gateway, merge this fragment into the deployment YAML: the gateway setting allows sandboxes to use driver configuration, and the sandbox mounts the volumes.

```yaml
gateway:
  management: managed
  config:
    openshell.drivers.docker:
      allow_driver_config: true
sandboxes:
  assistant:
    driverConfig:
      docker:
        mounts:
          - type: volume
            source: assistant-workspace
            target: /sandbox/workspace
            read_only: false
          - type: volume
            source: assistant-artifacts
            target: /sandbox/artifacts
            read_only: false
```

The platform must create both named volumes on the gateway's Docker engine, grant the deployment's OpenShell workspace access through the required approval labels, and make their contents writable by the sandbox's identity.
Default admission requires `openshell.ai/sandbox-attachable=true` and `openshell.ai/sandbox-attachable-workspace=<OpenShell-workspace-name>` on each volume.
An operator-configured label map replaces these defaults.
Use the authorized OpenShell workspace name, not the sandbox name or Kubernetes namespace.
See [external resource admission](https://github.com/ai-openshell/openshell/blob/152c59d3178039e3fbb4a5595f9fff7216a6be92/docs/how-it-works/gateways/configuration.mdx#external-resource-admission).
The bundled images use UID and GID `10001:10001`.
Check the identity for a custom image or OpenShift namespace.
The gateway must allow driver configuration, and the sandbox's filesystem policy must allow writes to both target paths.
For a managed gateway, set `allow_driver_config: true` in the compute driver's table of [`spec.gateway.config`](usage.md#configuring-a-managed-gateway), as above.
Podman and Kubernetes gateways use `openshell.drivers.podman` and `openshell.drivers.kubernetes`.
Changing it later replaces a Docker or Podman gateway's container, keeping its data, and upgrades a Kubernetes gateway's chart release.
OpenShell's admission settings use the same format, such as a replacement label map in an `openshell.drivers.docker.resource_admission.required_labels` table.
For an external gateway, its administrator enables OpenShell's `allow_driver_config` for the compute driver.
Mounts default to read-only, so `read_only: false` is required for agent writes.
Don't mount over `/sandbox` or the image's working directory.
OpenShell protects its workspace root and control paths.
For driver-specific settings and admission labels, follow the pinned OpenShell [Docker](https://github.com/ai-openshell/openshell/blob/152c59d3178039e3fbb4a5595f9fff7216a6be92/crates/openshell-driver-docker/README.md), [Podman](https://github.com/ai-openshell/openshell/blob/152c59d3178039e3fbb4a5595f9fff7216a6be92/crates/openshell-driver-podman/README.md), or [Kubernetes](https://github.com/ai-openshell/openshell/blob/152c59d3178039e3fbb4a5595f9fff7216a6be92/crates/openshell-driver-kubernetes/README.md) instructions.
Kubernetes uses PVCs rather than Docker named volumes.

### Choosing What to Retain for Each Harness

All image-build targets use `/sandbox/workspace` for working files.
Mount that directory for each target below.
Add the listed mounts for native files when needed.
Paths describe the pinned Fabric adapters linked above, not a common history import format.

| Harness | Additional mount and retained files | Conversation after runtime replacement |
|---|---|---|
| [OpenClaw](https://github.com/NVIDIA/NeMo-Fabric/blob/76bde16c40747062001bd6ea5f5d13cadab3d706/adapters/python/openclaw/src/nemo_fabric_adapters/openclaw/adapter.py) | `/sandbox/artifacts` retains the native home under `.fabric/state/nvidia.fabric.openclaw/<agent name>`, with OpenClaw's conversations, installed skills, and caches; workspace memory files such as `MEMORY.md` stay in the workspace | A new runtime starts a new conversation; earlier conversations stay in the native home, but NemoClaw doesn't resume them |
| [Hermes](https://github.com/NVIDIA/NeMo-Fabric/blob/76bde16c40747062001bd6ea5f5d13cadab3d706/adapters/python/hermes/src/nemo_fabric_adapters/hermes/adapter.py) | `/sandbox/artifacts` retains the native home under `.fabric/state/nvidia.fabric.hermes/<agent name>`, with the session database, memory, and skills, plus Relay traces when enabled | A new runtime starts a new session in the same database; the API server still finds earlier sessions, but the agent doesn't resume them |
| [Claude Code](https://github.com/NVIDIA/NeMo-Fabric/blob/76bde16c40747062001bd6ea5f5d13cadab3d706/adapters/python/claude/src/nemo_fabric_adapters/claude/adapter.py) | `/sandbox/artifacts` retains generated MCP configuration and skill plugins under `.fabric/claude`; this isn't an inventory of the native client's home | The adapter starts a new native client; no saved-conversation reattachment procedure is provided |
| [Codex](https://github.com/NVIDIA/NeMo-Fabric/blob/76bde16c40747062001bd6ea5f5d13cadab3d706/adapters/python/codex/README.md#authentication) | `/sandbox/artifacts` retains `.fabric/codex`, including `custom-provider-home` for non-OpenAI providers; cached native login uses `CODEX_HOME` (default `/sandbox/.codex`), which needs its own mount if retained | The adapter starts a new thread; OpenAI API-key login instead uses a temporary home outside artifacts and removes it on stop, even if `CODEX_HOME` was supplied |
| [LangChain Deep Agents](https://github.com/NVIDIA/NeMo-Fabric/blob/76bde16c40747062001bd6ea5f5d13cadab3d706/adapters/python/deepagents/src/nemo_fabric_adapters/deepagents/adapter.py) | `/sandbox/artifacts` retains the SQLite checkpoints under `.fabric/deepagents/runtimes` | Each runtime creates a new LangGraph thread ID; the saved SQLite file alone doesn't resume the old thread |
| [Pi](https://github.com/NVIDIA/NeMo-Fabric/blob/76bde16c40747062001bd6ea5f5d13cadab3d706/adapters/typescript/pi/src/pi-sdk.ts) | Workspace files; the adapter uses an in-memory session manager | No conversation file to retain; stopping the runtime loses its conversation |
| [OpenCode](https://github.com/NVIDIA/NeMo-Fabric/blob/76bde16c40747062001bd6ea5f5d13cadab3d706/adapters/typescript/opencode/README.md) | Workspace files, and each invocation's reported diff under `opencode/` in the artifact directory | No conversation file to retain; stopping the runtime removes its session |
| [mini-SWE-agent](https://github.com/NVIDIA/NeMo-Fabric/blob/76bde16c40747062001bd6ea5f5d13cadab3d706/adapters/python/mini-swe-agent/src/nemo_fabric_adapters/mini_swe_agent/adapter.py) | Workspace files; the adapter keeps the conversation in the live runtime | No conversation file to retain; stopping the runtime loses its conversation |
| [OO Agents (`nooa`)](https://github.com/NVIDIA/NeMo-Fabric/blob/76bde16c40747062001bd6ea5f5d13cadab3d706/adapters/python/nooa/src/nemo_fabric_adapters/nooa/adapter.py) | Workspace files; additional storage depends on the selected native target | The adapter defines no common persistent conversation path or restore procedure |
| [BenchAgent (`nooa-bench`)](https://github.com/NVIDIA/NeMo-Fabric/blob/76bde16c40747062001bd6ea5f5d13cadab3d706/adapters/python/nooa/src/nemo_fabric_adapters/nooa/bench_adapter.py) | Workspace files; additional storage depends on the selected native target | The adapter defines no common persistent conversation path or restore procedure |
| [Remote agent](https://github.com/NVIDIA/NeMo-Fabric/blob/76bde16c40747062001bd6ea5f5d13cadab3d706/adapters/python/remote-agent/src/nemo_fabric_adapters/remote_agent/adapter.py) | Workspace files and any requested local artifacts; remote service data stays with that service | Local adapter history is in memory; a local volume doesn't back up the remote service |

Mounting the whole home or a temporary directory doesn't establish conversation resume.
Homes can contain login tokens and generated authentication configuration, while adapter cleanup can still delete files on a mounted temporary directory.
Native conversation reattachment needs support from Fabric and the selected harness.

### Verifying Retention Before Relying on It

From the deployment's working directory, plan and apply the edited YAML with its original state directory using [the update procedure](usage.md#updates-and-recovery).
Adding or changing `driverConfig` replaces the sandbox, so first preserve any files needed from its existing writable layer through authenticated native access.
A new mount doesn't move those files into the volume.

Select the authenticated gateway and workspace using [native access](../agents-inference/interfaces.md#selecting-the-gateway-and-workspace).
From the same client terminal, replace `assistant` with the sandbox name and create two non-sensitive markers:

```sh
openshell sandbox exec -n assistant --no-tty --no-login-shell -- sh -c '
  set -eu
  umask 077
  for directory in /sandbox/workspace /sandbox/artifacts; do
    marker=$(mktemp "$directory/nemoclaw-retention.XXXXXX")
    printf "%s\n" "nemoclaw-retention-check" > "$marker"
    cat "$marker"
    printf "marker: %s\n" "$marker"
  done
'
```

Expect `nemoclaw-retention-check` and a newly created file path for each directory.
Record both paths.
For a deployment whose replacement you have authorized, read those exact paths after replacement, substituting the suffixes printed above:

```sh
openshell sandbox exec -n assistant --no-tty --no-login-shell -- cat /sandbox/workspace/nemoclaw-retention.REPLACE /sandbox/artifacts/nemoclaw-retention.REPLACE
```

Expect the two marker lines again and inspect the named volume or PVC from the platform side to confirm the intended storage is attached.
Remove only the two marker files you created after checking them.
These commands are checked against the pinned CLI parser.
Retention of both directories through a sandbox replacement was verified on a managed Docker gateway.
The check verifies file retention only.
Separately verify any native history workflow before depending on conversation continuity.
If the mount is rejected or unwritable, retain the original state and volumes, correct admission labels, driver settings, policy, or filesystem ownership, then retry with the same deployment state.
Don't delete the volume as a recovery step.

Before the platform takes a backup or transfers a volume, stop writers and follow the native harness's database consistency requirements.
Keep the source volumes and the original harness version until the destination can read the required files and its native history workflow has been verified.
Protect native homes and artifacts as credential-bearing data.
Volume retention is separate from credential revocation.

## Configuration Export and Agent Data

Export produces checked desired-state YAML with credential references.
It doesn't copy agent files, histories, native settings, or model weights.
Use [the export workflow](usage.md) for configuration and [native agent access](../agents-inference/agents.md) to identify agent-owned state.

Use [mounted volumes](#keeping-agent-files-on-mounted-volumes) to retain agent files.
The platform owns backups, restore, and transfer of those volumes.
The current CLI has no snapshot or lost-state adoption command.

## Deletion and Retention

**Destroy deletes the sandbox's writable layer and its in-memory conversation history.**
Files on caller-supplied mounted volumes remain under the platform's control.
Preserve or retire them separately.
The [destroy guide](usage.md#destroying) owns the workload removal, retained-storage, and recovery procedure.
Destroy also deletes the OpenShell workspace.
Reapplying the same configuration recreates it.

Credentials can also remain in retained runtime storage.
See [managed vLLM authentication](../agents-inference/inference.md#authenticating-a-managed-vllm-service), [Ollama proxy credentials](../agents-inference/inference.md#using-external-ollama-through-a-managed-proxy), and [security](../security/security.md) before retiring storage.

To retire a deployment, follow [Removing Retained Resources](usage.md#removing-retained-resources).

### Understanding the Retained Resources

Destroy removes workloads but leaves some bound data and infrastructure for explicit operator cleanup.

| Resource or data | Result of a completed destroy |
|---|---|
| Sandbox writable layer and in-memory conversation history | Deleted; caller-supplied mounted volumes remain under platform control |
| Kubernetes sandbox workspace claim | Deleted; under the `Retain` reclaim policy, its volume remains `Released` with the workspace files |
| Deployment provider profiles and registrations, including declared Brave integration resources | Removed; upstream keys aren't revoked |
| External gateway, inference service, external Ollama daemon and model, and externally owned engine and network | Remain under their operators' control |
| OpenShell workspace | Deleted; reapplying the configuration recreates it |
| Managed vLLM and Ollama process containers and service-owned networks | Removed; model storage remains tracked |
| Managed model downloads and prepared data | Native Docker volumes retained by default; missing caches can be reconstructed separately from credentials |
| Managed vLLM credentials | Separate tracked credential volume retained |
| Managed Ollama proxy | Container removed; tracked credential volume retained |
| Managed Docker or Podman gateway | Process removed; database, signing and encryption keys, the gateway's Docker or Podman network, and stopped initializer retained |
| Managed Kubernetes gateway | Release and development issuer removed; namespace, credential key Secret, and the gateway's persistent volumes retained |
| Local deployment state, bundle, and container images | Remain; removing the CLI bundle is separate from destroying its deployment |

The retained network keeps the `networkCIDR` subnet of the gateway's `docker` or `podman` target on that engine.
A new deployment on the same host needs a different `networkCIDR`, or [remove the retained resources](usage.md#removing-retained-resources) first.
Redeploying the same deployment, with the same `metadata.uid` and state directory, reuses the network.

The [teardown implementation](../../crates/nemoclaw-sdk/src/deployment/runtime/teardown.rs) selects retained bindings.
Destroy's JSON `retained` list identifies tracked resource addresses.
It isn't an inventory of every host file or externally owned resource.
Record those addresses and keep the state directory if you need to account for retained storage later.

### Finding Retained Docker Objects

On Docker engines, each retained resource consists of Docker objects labeled `nemoclaw.nvidia.com/uid` with the deployment's UID.
Their names start with the deployment's workspace, `WS` below: `nc-` followed by the first 16 hexadecimal digits of the SHA-256 digest of `metadata.uid`.

| `plan --destroy` entry | Docker objects |
|---|---|
| `gateway storage` | Volume `WS-gateway-data`, network `WS-network`, and exited container `WS-gateway-initialize` |
| `model cache/NAME` | Volume `WS-inference-NAME-data` for vLLM, or `WS-ollama-NAME-data` for Ollama |
| `inference credentials/NAME` | Volume `WS-inference-NAME-auth` |
| `proxy credentials/NAME` | Volume `WS-ollama-proxy-NAME-auth` |

On Podman, the same objects exist with the same names and label, in the Podman engine the deployment selects.

### Finding Retained Kubernetes Objects

On a managed Kubernetes or OpenShift gateway, destroy keeps these objects, all in the namespace that the gateway's `kubernetes` or `openshift` target names:

| Object | Holds |
|---|---|
| The namespace itself | Everything below. NemoClaw creates it, or binds an existing one by UID without changing it |
| Secret `GATEWAY-kek`, where `GATEWAY` is the gateway's release name | The gateway's key-encryption key |
| The gateway's PersistentVolumeClaims, and the volumes bound to them | The gateway's database |
| Secrets `GATEWAY-server-tls`, `GATEWAY-client-tls`, and `GATEWAY-jwt-keys`, and the ServiceAccount, Role, and RoleBinding `GATEWAY-certgen` | The chart's certificates and signing key, and the hook account that writes them; Helm doesn't remove hook objects |

Volumes are cluster-wide, outside the namespace.
Under the `Retain` reclaim policy, each destroyed sandbox's workspace volume also remains, `Released`, with a claim reference that names the namespace.

The state directory keeps the ownership receipt, which records the namespace's UID, and, for the `development` authentication profile, the development issuer's keys.

## Recovery and Transfer

Use [operation recovery](usage.md#updates-and-recovery) with the original configuration and retained state.
For a failed or interrupted native Helm release removal, use [Helm removal recovery](usage.md#recovering-an-interrupted-helm-removal).
Preserve the checkpoint and current state together.
To [evaluate NemoClaw Agent Configs alongside NemoClaw v0](../get-started/migration.md), create a separate deployment.
The platform owns transfer of mounted native data.
A copied volume doesn't move deployment ownership or establish compatibility with another harness version.
Moving deployment state to another host is unqualified, and native conversation continuity depends on Fabric and the selected harness.
