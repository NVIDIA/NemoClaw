<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Deployment State in OpenTofu

This note proposes how a CLI deployment's state moves into OpenTofu's state, so that an OpenTofu backend can hold all of it (#14997, part of #14952).
It is under review; the [architecture guide](architecture.md) describes current behavior.
Hand-written HCL already keeps everything in OpenTofu's state and does not change.

## Current Stores

A CLI deployment keeps state in four local places, and an OpenTofu backend can hold only the second:

| Store | Holds | Read by |
|---|---|---|
| `intent.json` | The identity: per-kind resource generations and the `dockerDesktop` engine fact. The journal: pending creations, destroy progress, and success. The last applied document | Every operation. `destroy`, `export`, `plan --destroy`, and `osh` take no YAML and read the document here |
| `terraform.tfstate` | Resource bindings | OpenTofu, and four SDK paths that read the file: [bindings](../../crates/nemoclaw-sdk/src/state/mod.rs), [state bindings](../../crates/nemoclaw-sdk/src/deployment/mod.rs), [export](../../crates/nemoclaw-sdk/src/deployment/export.rs), and [Helm recovery](../../crates/nemoclaw-sdk/src/deployment/runtime/helm_recovery.rs) |
| `kubernetes/` | The ownership receipt, which records the namespace's and every created object's UID, the development issuer's keys, and the gateway's client credentials | The providers, through `NEMOCLAW_KUBERNETES_STATE` |
| `deployment.lock` | A file lock | Every operation |

## Decisions

### Identity

A `terraform_data.identity` resource in the deployment's graph holds the generations and the engine facts.
The first apply writes it, and the SDK reads it back from the state before it compiles.
`intent.json` keeps a copy, because a plan before the first apply allocates the generations and cannot write state.
When the two disagree, the SDK refuses to continue.
When only the state has it, as after `intent.json` is lost, the SDK uses the state's.

The SDK keeps allocating the generations.
The providers' [generated `generation`](../../crates/openshell-provider/src/lib.rs), which hand-written HCL uses, is known only after a resource exists, but the SDK needs every generation before it plans: it compiles them into desired values, ownership checks compare them, and the pending-creation journal records them.

The resource is bookkeeping.
Plan does not report it, destroy keeps it with the retained storage that the generations name, and `nemoclaw compile` leaves it out.
A deployment that an earlier release applied gets it from `intent.json` at its next apply, and its plans report no changes before then.
Reading a record that an earlier release wrote stays with #14768.

### Journal

The journal stays in `intent.json`, on the machine that ran the operation.
OpenTofu writes state only while it applies, and the SDK records pending creations before OpenTofu starts.
Without the journal, another machine cannot tell a creation whose reply was lost from a missing object, so an interrupted apply is finished on the machine that ran it.
Revisit this once #14726's request IDs make resending a lost creation safe.

### Last Applied Document

The document stays in `intent.json` for now.
On another machine, a plan or apply with the YAML writes `intent.json`, and `destroy`, `export`, `plan --destroy`, and `osh` work there afterwards.
Keeping the document in the state would let those commands run without YAML on any machine: a `terraform_data.document` resource that every other resource depends on, so OpenTofu records a changed document before it changes anything else, and after a failed apply destroy still covers what the apply created.
That is a later step, when a machine needs to destroy a deployment whose YAML it doesn't have.

### Lock

`deployment.lock` stays, for operations on one machine.
With a backend, OpenTofu locks the state for each command, and an apply whose saved plan another machine made stale fails with `Saved plan is stale`.
Operations that interleave between commands therefore fail instead of applying an outdated plan, and NemoClaw adds no lock of its own to the backend.

### Backends

The document names the backend, in an optional `spec.state` field, rather than a CLI option.
A machine that applies the YAML without such an option would find no state and create a second deployment with new generations.
`spec.state` has the backend type, `settings` that the SDK writes into the configuration's backend block, and `settingsFromEnv`, environment references whose values the SDK passes to `tofu init -reconfigure` with `-backend-config`, never into the configuration.
The backend is fixed at the first plan, like the gateway target, so a deployment never migrates its state.
The local state directory stays the default.
The integration tests use the `local` backend with a shared path, and the `kubernetes` backend was checked live; others pass through untested.

A backend other than `local` requires state encryption, because the state then holds the identity and the Kubernetes material.
OpenTofu reads its encryption settings from `TF_ENCRYPTION`, which the SDK passes only to OpenTofu, never to providers.
Reading bindings and export read the state through OpenTofu, so a state directory without `terraform.tfstate` reads the backend's.
Destroy keeps no Helm recovery checkpoint on a backend, because recovery restores a binding into the local state file.

### Kubernetes Material

The providers keep the receipt and the development issuer's keys in `kubernetes/` while they work, because the receipt records objects as they are created and an interrupted operation keeps that progress.
The SDK keeps a copy in the state, in a `terraform_data.kubernetes` resource marked sensitive: every graph declares the files as they stand, and after an apply or destroy that changed them, a plan that may change only that resource copies them in.
Before the providers run, the SDK restores the files from the copy when `kubernetes/` has no receipt.
The files do not go into the cluster: anyone who can create Secrets in a shared namespace could plant a matching receipt, and the receipt is what proves ownership.
With a backend, the development issuer's private key then lives in the encrypted state instead of only on the operator's machine, and the documentation must say so.
The gateway's client credentials stay where the chart keeps them, in the `GATEWAY-client-tls` Secret; the providers already fetch them at each connection, so the copy leaves them out.

### Recovery

With a backend, losing the local directory loses only the journal.
With the local backend, the operator restores a backup of the state directory (#14995), or the SDK restores the deployment's recovery snapshot (#15001).
NemoClaw adds no adoption command and keeps refusing `tofu import` (#14699, question 2): labels alone can be planted, so a proof of ownership that survives losing the state needs a secret kept somewhere else.

An optional `spec.recovery` names that secret: a recovery key of at least 32 characters, in an environment variable that only OpenTofu's caller reads.
After each apply and destroy that ran OpenTofu, whether or not it succeeded, the SDK seals `intent.json`, `terraform.tfstate`, and `helm-recovery.json` with AES-256-GCM, under a key derived with HKDF from the recovery key and the deployment UID, and keeps the snapshot with the gateway:

- Managed Kubernetes or OpenShift: the Secret `GATEWAY-recovery` in the gateway's namespace.
- Managed Docker: a file in the gateway's data volume, written through its storage initializer, which stays stopped with only that volume mounted. The SDK has no engine client, so the caller's `EngineProbe` reads and writes it; the CLI's does.

A plan or apply in a directory with neither `intent.json` nor `terraform.tfstate` looks for the snapshot before it reads the directory, and restores it.
A snapshot that does not authenticate is refused, so a planted one cannot hand the deployment objects to adopt.
The intent record is written last, so an interrupted restore is restored again.
Podman, whose initializer works the same way, can follow; an external gateway has no storage of NemoClaw's.
`spec.recovery` and `spec.state` are exclusive, because a backend already keeps the state off the machine.

## Order

1. #14998 moves the identity. It does not need #14726.
2. #14999 copies the Kubernetes material into the state.
3. #15000 adds `spec.state`, encryption, and the read paths, after #14998 and #14999.
4. #15001 recovers a lost state directory on the local backend.

## Checked Live

On 2026-12-02, on k3s, with the bundle's OpenTofu 1.13.10 and NemoClaw's provider settings, which install providers only from the bundle:

- `terraform_data` needs no provider installation.
- The `kubernetes` backend keeps the state in a Secret, `tfstate-default-SUFFIX`, and locks it with a Lease, `lock-tfstate-default-SUFFIX`.
- With `TF_ENCRYPTION` set, the stored state is encrypted, and `tofu state pull` and `tofu show -json` read it decrypted.
- While one working directory's apply held the lock, another's plan failed with `Error acquiring the state lock`.
- After one working directory applied a change, another's saved plan failed with `Saved plan is stale`.

On 2026-12-03, with recovery snapshots on k3s v1.37.1 and Docker Engine 29.9.2:

- Docker's archive API read and wrote the snapshot file in the gateway's data volume through the stopped storage initializer.
- A state directory restored from the snapshot planned no changes, and an altered, planted, or wrongly keyed snapshot was refused with nothing restored.
- After destroy, a directory restored from the snapshot applied again on the retained storage. Without the snapshot, a new directory's plan was refused on Docker, because the volume belonged to another state directory, and on k3s planned a second storage.
