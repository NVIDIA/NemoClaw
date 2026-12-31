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
Release notes list breaking changes after releases are published.
Within a release, configuration from `export` re-applies to the same deployment.

## Deployment State

NemoClaw Agent Configs doesn't migrate state between alpha releases.
A release refuses state written by a release with another intent record format, without changing it: "deployment state was written by a different NemoClaw release (intent record version N; this release reads M); keep using the CLI bundle that created the deployment, or destroy it with that bundle and create a new deployment; state retained".
When a later release refuses a deployment's state, keep the release that created the deployment until you have destroyed it, then create a new deployment with the new release, using a fresh `metadata.uid` and state directory.

### Supported Upgrade Paths

| From | To | Supported | What stays |
|---|---|---|---|
| A deployment | The same CLI release with a newer agent image | In place | Files and conversation state on volumes mounted at `/sandbox/workspace` and `/sandbox/artifacts`; the new image replaces the sandbox, as [upgrading agent images](../build-deploy/state.md#upgrading-agent-images) describes |
| A deployment | A later CLI release that reads its intent record version, whose providers read its resource schema versions, and, for a Docker or Podman gateway, that pins the same gateway image | In place, with the later release's agent images | The same as above |
| A deployment | A later CLI release with another intent record version, resource schema version, or gateway image pin | No; the release refuses the state before changing anything | Everything, until you destroy the deployment with the release that created it; copy files out first, because destroy deletes the sandboxes |

Plan and apply refuse a new image that would replace a sandbox without both paths on volume or bind mounts, or Kubernetes volume mounts, under the `driverConfig` key for the gateway's driver, or whose new configuration doesn't mount the same volumes there, before changing anything, unless run with `--discard-sandbox-files`.
No release so far has kept a previous release's intent record version, so the second row applies from the first release that does.
Which conversations a harness resumes from its kept state is listed in [Choosing What to Retain for Each Harness](../build-deploy/state.md#choosing-what-to-retain-for-each-harness).

The providers refuse state recorded under an older version of a resource's schema.
They do not upgrade it.

## Rust SDK API

`nemoclaw-sdk` follows Semantic Versioning for 0.x versions: a minor release, such as 0.1 to 0.2, can break the API.
The crate is not published.
Generate its API reference locally as [the SDK guide](sdk.md#package-distribution-and-api-reference) describes.
No hosted reference is published.
`Deployment::plan` and `Deployment::apply` refuse a new image that would delete a sandbox's unmounted files, or start the new sandbox without them, unless `Deployment::with_discarded_sandbox_files(true)` is set.

## Derived Agent Images

An image derived from a NemoClaw agent image belongs to the release of its base image.
Rebuild it from the new release's base when you upgrade.
Refer to [derived agent images](../build-deploy/derived-images.md).

## Hand-Written HCL

Provider type names, inputs, and outputs can change between releases.
Each release's [provider guide](provider.md) and schema snapshots describe that release's types.

The examples under [`examples/features`](../../examples/features) are supported with the release they ship in: [`travel`](../../examples/features/travel/hcl/main.tf), which an integration scenario applies unchanged, and [`travel-team`](../../examples/features/travel-team/hcl/README.md).
Their resources follow the provider's [lifecycle rules](provider.md#openshell-resource-lifecycles), and `tofu destroy` deletes everything the HCL manages, but refuses to run while the HCL or the provider protects one of its resources, as [Tearing the Configuration Down](../build-deploy/opentofu-project.md#tearing-the-configuration-down) describes.

Hand-written HCL runs under OpenTofu or Terraform, each at 1.12 or a later 1.x release, which the examples require.
CI runs the providers' contract tests and the integration scenarios for the two examples under the bundled OpenTofu and, on Linux AMD64, under Terraform 1.12.2.
The bundle does not include Terraform, and the CLI and SDK always run the bundled OpenTofu.
[Using Terraform](../build-deploy/opentofu-project.md#using-terraform) lists the steps that differ under Terraform.
Terraform's test runner reports the refused deletion of retained storage as a failed run, which OpenTofu reports as a success, so the runner accepts that refusal and no other teardown error.
Both engines resolve the providers' `nvidia.github.io/nemoclaw` addresses, so once the registry is published, the same addresses serve either one.

## Written OpenTofu Projects

`nemoclaw export FILE --format hcl` writes a configuration out once as an OpenTofu project in HCL, rendered from the graph that the release's SDK compiles for `apply`.
The project pins the providers of the bundle that wrote it, and later releases do not change it.
To take up a later release, update the project by hand, or write the configuration out into a new directory and compare.
`nemoclaw export --format hcl` writes the same project for an existing deployment, with the deployment's ownership generations, and copies the deployment's OpenTofu state into it, leaving the state directory as it was.

A written project is hand-written HCL from then on.
It gives up what the CLI and SDK do around OpenTofu, as [Choosing a Path](../build-deploy/opentofu-project.md#choosing-a-path) lists, such as the pending-creation guard, the plan checks, recovery, and `export`.
It keeps `prevent_destroy` on the workspace and retained storage.
Its README tears the deployment down as `nemoclaw destroy` does: remove the workspace's `prevent_destroy`, then run the `tofu destroy` command that excludes the retained storage.

Both forms refuse a managed Kubernetes or OpenShift gateway, whose configuration depends on the state directory, ownership receipt, and kubeconfig that the CLI supplies.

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
