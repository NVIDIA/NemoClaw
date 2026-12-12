<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Compatibility Across Releases

NemoClaw Agent Configs is in alpha and uses the `v1alpha1` configuration schema.
This page says what a release guarantees across releases, and what it does not.

## Using One Release Together

A release is its CLI, the SDK crate, its bundle (providers, OpenTofu, and pinned images and charts), and its configuration schema.
Use them together.
Mixing releases is not supported.
Refer to [bundle building](../build-deploy/build.md) for how a bundle pins its parts.

Each release attaches `version-pins.json`, which lists the version and digest or checksum of each component that a deployment of the release uses, so hand-written HCL and other installers do not need the repository's `versions.json`.
Its `release` field is the tag.
Each entry under `components` has one pin: `image` or `chart`, a reference by digest; `archives`, each platform's release archive by `url` and `sha256`; or `source`, a source archive by `url` and `sha256`.
Every entry except `developmentIssuer` also has a `version`.

| Component | Version | Pin |
|---|---|---|
| `opentofu` | OpenTofu | `archives` |
| `dockerProvider`, `helmProvider` | The Docker and Helm providers | `archives` |
| `gateway`, `supervisor`, `sandboxRuntime` | OpenShell | `image` |
| `gatewayChart` | OpenShell | `chart` |
| `developmentIssuer`, the issuer that a managed Kubernetes gateway runs for the `development` profile | None | `image` |
| `fabric` | The Fabric source revision | `source` |
| Each agent and runtime image of the release, by name, such as `hermes` or `vllm` | The release's tag | `image` |

The file leaves out tools that only build and test NemoClaw, such as Rust and kind.
The NemoClaw providers ship in the CLI archives, which `SHA256SUMS` lists.
HCL can read the file with `jsondecode`, as in `jsondecode(file("version-pins.json")).components.gateway.image`.
A final release is published only when its `version-pins.json` matches its tag's `versions.json` and the images it staged.

## Configuration

`v1alpha1` can change between releases without migration.
Release notes list breaking changes after releases are published ([#12638](https://github.com/NVIDIA/NemoClaw/issues/12638)).
Within a release, configuration from `export` re-applies to the same deployment.

## Deployment State

NemoClaw Agent Configs doesn't migrate state between alpha releases.
A release refuses state written by a release with another intent record format, without changing it: "deployment state was written by a different NemoClaw release (intent record version N; this release reads M); keep using the CLI bundle that created the deployment, or destroy it with that bundle and create a new deployment; state retained".
Keep the release that created a deployment until you have destroyed it, then create a new deployment with the new release, using a fresh `metadata.uid` and state directory.

The providers refuse state recorded under an older version of a resource's schema.
They do not upgrade it.

The OpenShell 0.1.12 update mounts a managed Docker gateway's retained volume at `/data` inside the gateway instead of the engine's volume mountpoint.
It cannot manage a Docker gateway created by an earlier release: plan reports `managed persistent storage binding drifted` before changing resources.
Use the original bundle and state directory to destroy that deployment, then create a new deployment with the current bundle, a fresh `metadata.uid`, and a fresh state directory.
Destroy retains the old gateway volume; remove it only after following [Removing Retained Resources](../build-deploy/usage.md#removing-retained-resources).

A current bundle repairs a managed Podman gateway with the older container-only storage path.
Plan reports the migration and replaces the gateway container, while retaining its volume, bridge, signing identity, and credential encryption key.
Apply the original configuration with its retained state directory; [the provider reference](provider.md#openshell-gateway-installation) describes this recovery.

## Rust SDK API

`nemoclaw-sdk` follows Semantic Versioning for 0.x versions: a minor release, such as 0.1 to 0.2, can break the API.
The crate is not published yet ([#12638](https://github.com/NVIDIA/NemoClaw/issues/12638)).
Generate its API reference locally as [the SDK guide](sdk.md#package-distribution-and-api-reference) describes.
A hosted reference follows the documentation site ([#12644](https://github.com/NVIDIA/NemoClaw/issues/12644)).

## Derived Agent Images

An image derived from a NemoClaw agent image belongs to the release of its base image.
Rebuild it from the new release's base when you upgrade.
Refer to [derived agent images](../build-deploy/derived-images.md).

## Hand-Written HCL

Provider type names, inputs, and outputs can change between releases.
Each release's [provider guide](provider.md) and schema snapshots describe that release's types.

The examples under [`examples/features`](../../examples/features) are supported with the release they ship in: [`travel`](../../examples/features/travel/hcl/main.tf), which an integration scenario applies unchanged, and [`travel-team`](../../examples/features/travel-team/hcl/README.md).
Their resources follow the provider's [lifecycle rules](provider.md#openshell-resource-lifecycles), and `tofu destroy` deletes everything the HCL manages, but refuses to run while the HCL or the provider protects one of its resources, as [Tearing the Configuration Down](../build-deploy/opentofu-project.md#tearing-the-configuration-down) describes.

Hand-written HCL runs under OpenTofu.
CI also runs the providers' contract tests and the integration scenarios for the two examples under Terraform 1.12.2 as an advisory check, so Terraform is not yet a supported engine ([#14725](https://github.com/NVIDIA/NemoClaw/issues/14725)).
The bundle doesn't include Terraform, and the CLI and SDK always run the bundled OpenTofu.
Terraform's test runner reports the refused deletion of retained storage as a failed run, which OpenTofu reports as a success, so the runner accepts that refusal and no other teardown error.
Both engines resolve the providers' `nvidia.github.io/nemoclaw` addresses, so once the registry is published ([#12638](https://github.com/NVIDIA/NemoClaw/issues/12638)) the same addresses serve either one.

## Written OpenTofu Projects

`nemoclaw compile` writes a configuration out once as an OpenTofu project in HCL, rendered from the graph that the release's SDK compiles for `apply`.
The project pins the providers of the bundle that wrote it, and later releases do not change it.
To take up a later release, update the project by hand, or compile the configuration into a new directory and compare.

A written project is hand-written HCL from then on.
It gives up what the CLI and SDK do around OpenTofu, as [Choosing a Path](../build-deploy/opentofu-project.md#choosing-a-path) lists, such as the pending-creation guard, the plan checks, recovery, and `export`.
It keeps `prevent_destroy` on the workspace and retained storage.
Its README tears the deployment down as `nemoclaw destroy` does: remove the workspace's `prevent_destroy`, then run the `tofu destroy` command that excludes the retained storage.

The command refuses a managed Kubernetes or OpenShift gateway, whose configuration depends on the state directory, ownership receipt, and kubeconfig that the CLI supplies.

## Import, Adoption, and State Backends

`tofu import` is not supported: every NemoClaw provider type reports "Import is not supported".
NemoClaw does not adopt resources it did not create.
It checks ownership labels and its saved bindings before changing anything.

The CLI and SDK keep each deployment's OpenTofu state in its local [state directory](../build-deploy/state.md).
Remote state backends are not supported for them.
Hand-written HCL can use any state backend OpenTofu supports, because the providers do not depend on the backend.
State holds resource identities and settings.
For credentials, NemoClaw's providers store the names of environment variables, never their values, as [Keeping State in Your Backend](../build-deploy/opentofu-project.md#keeping-state-in-your-backend) describes.
Protect it like any OpenTofu state.
