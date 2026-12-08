<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Staging a v1 Release

v1 releases stay private until the installer, onboarding, and QA and product sign-off are ready ([#12638](https://github.com/NVIDIA/NemoClaw/issues/12638), [#13516](https://github.com/NVIDIA/NemoClaw/issues/13516)).
Staging assembles a release privately, so publishing it later is a final switch.

## Per-Commit Images

On each `v1` push that builds images, the [image workflow](testing.md#image-source-checks) pushes the agent and proxy images it checked, and the reference image the live suites use, to one package, as `ghcr.io/nvidia/nemoclaw/v1-ci:<image>-<commit>-<arch>`.
The package is internal: only members of NVIDIA's enterprise can pull it.

## Provisioning the Packages

A package that a workflow's token creates inherits this public repository's visibility, so the workflows never create one: they push only to packages that already exist and aren't public.
Before the first push, a maintainer creates each package as internal, which makes them its administrator, and grants this repository's Actions write access:

- `v1-ci`, which holds every per-commit image. Grant it the **Admin** role instead, so the image workflow can delete per-commit images older than the latest ten commits.
- `v1/<image>` for each agent image a release stages (`codex`, `deepagents`, `hermes`, `mini-swe-agent`, `nooa`, `nooa-bench`, `openclaw`, `opencode`, `pi`, `remote-agent`), and for `ollama-proxy`, `vllm`, `ollama`, and `llama-cpp`.
- Create a package by pushing any image to it with a personal token that has `write:packages`; it starts internal.
- Then, in the package's settings under **Manage Actions access**, add `NVIDIA/NemoClaw` with the **Write** role.

A public package can't be made private again; delete it and create it again.
Until every package exists, `v1` pushes skip pushing images with a warning, and the staging workflow fails before it pushes anything.

## Staging From a Tag

Push a semver tag on a `v1` commit, starting with `v0.1.0-rc.1`; the `v1` branch ships 0.1 releases.
Version tags are permanent: a repository rule forbids deleting them.

```sh
git tag v0.1.0-rc.1 <commit>
git push origin v0.1.0-rc.1
```

The [staging workflow](../../.github/workflows/release.yml):

1. Finds the latest commit in the tag's `v1` history with per-commit images, and checks with `nemoclaw-build changes images` that nothing since could change them; otherwise it builds and checks the images at the tag.
2. Builds the vLLM, Ollama, and llama.cpp runtime images on each native platform; their builds are reproducible.
3. Checks the [version pins](#version-pins) the final release needs, before it signs or packages anything.
4. Joins each image's ARM64 and AMD64 images into one index at `ghcr.io/nvidia/nemoclaw/v1/<image>:<tag>`, without rebuilding.
5. Creates a draft release whose notes open with the [support matrix and known issues](#support-matrix-and-known-issues) and list every image digest, marked as a prerelease when the tag has one, and attaches the [CLI bundles](#cli-bundles), the [macOS](#macos-installer) and [Windows](#windows-installer) installers, their [evidence record](#evidence-record), the [version pins](#version-pins), and each agent image's Kubernetes metadata bundle as `<image>.metadata.json`. Rerunning the workflow updates the draft; a published release is never changed.

Only users with push access see a draft release, and the `v1` packages stay internal.

Staging takes the agent images from the Bake file's `release-agents` group: every harness in `HARNESSES` except `claude`, which bundles Anthropic's proprietary Claude Code CLI ([image licenses](image-licenses.md#images-releases-dont-publish)).
A release doesn't push, list, assess, attest, or publish the `claude` image, and staging doesn't need a `v1/claude` package.
CI / Images still builds, checks, and pushes it to `v1-ci` with the other agent images.

## CLI Bundles

Pushing the tag also starts [CI / Bundle](../../.github/workflows/rust.yml) at the tag, and staging waits for it.
Staging attaches each platform's bundle as the latest push or manual run of CI / Bundle at the tag built and checked it, without rebuilding: `nemoclaw-<tag>-<platform>.tar.gz` for `linux_arm64`, `linux_amd64`, `darwin_arm64`, and `windows_amd64`, which extracts to `dist/<platform>`.
`SHA256SUMS` lists their SHA-256 checksums.
Each bundle reports its version in `nemoclaw --version` and its `manifest.json`:

- Every attempt of CI / Bundle's run for the push of a tag `vX.Y.Z` or `vX.Y.Z-rc.N`, at a clean checkout of the tag, reports the tag without its `v`.
- Any other CI / Bundle run in NVIDIA/NemoClaw reports `X.Y.Z-<run>`, or `X.Y.Z-rc.N.<run>` after `vX.Y.Z-rc.N`, with `.<attempt>` from its second attempt, so no two of its builds share a version.
- A local build, or a fork's, reports `X.Y.Z-dev.<hash>`, where the hash names its source files.

`X.Y.Z` is the higher of the `Cargo.toml` workspace version and the patch after the highest release tag that the commit reaches; raise `Cargo.toml` to plan a minor or major release.
Only `rc.N` release candidate tags count, not tags such as `v0.1.0-rc1`.
Under semver comparison, a version's run-numbered builds sort before its source builds, which sort before its release candidates, and each candidate's builds sort after it.
Until [signing](#signing) is configured, the executables are neither signed nor notarized ([#14621](https://github.com/NVIDIA/NemoClaw/issues/14621)).

Staging takes the bundles only from CI / Bundle's run for the tag's push, whose attempts all report the tag; a manual run at the tag numbers its bundles.
If that run fails, staging fails before it pushes release images or drafts the release; rerun the failed jobs, then the staging workflow.
CI keeps a run's bundles for 7 days; after that, staging names the missing platforms.
Rerun all of the push run's jobs, which GitHub allows for 30 days, and rerun the staging workflow once it passes:

```sh
gh run rerun <run-id>
```

### Signing

Staging signs a platform's executables only when a repository administrator lists the platform in the `RELEASE_SIGNING` repository variable, such as `windows_amd64`.
A job's `if:` can't read an environment's variables, so the repository variable turns signing on; the signing jobs run in the `release-signing` environment and read its variables.

| Platform | Signing job |
|---|---|
| `windows_amd64` | Signs the programs the [inventory](#program-inventory) assigns to NVIDIA on Windows through Azure Artifact Signing, and checks them and the Helm provider's HashiCorp signature with `signtool verify /pa /all /tw`. Needs the environment's `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_ARTIFACT_SIGNING_ENDPOINT`, `AZURE_ARTIFACT_SIGNING_ACCOUNT`, and `AZURE_ARTIFACT_SIGNING_PROFILE` variables. |
| `darwin_arm64` | Signs the programs the [inventory](#program-inventory) assigns to NVIDIA through 3S, each with its own identifier, `com.nvidia.nemoclaw.<program>`, without a provider's `_v<version>` suffix. When the `MACOS_NOTARIZATION` repository variable is `true`, notarizes them with the environment's `APPLE_NOTARY_ID` and `APPLE_NOTARY_PASSWORD` secrets: an Apple ID on the team in `APPLE_TEAM_ID` and its app-specific password. Checks that every program is signed as the inventory assigns, by the Apple team in `APPLE_TEAM_ID` with that identifier or by HashiCorp's team `D38WU7D763` for the Helm provider, and notarized when notarization is on. The 3S job runs outside the environment, so its Vault identity stays bound to the tag. |

Staging puts the signed executables in their bundles with the bundles' file modes, records their new hashes in `manifest.json` with `nemoclaw-build reseal`, and then writes `SHA256SUMS`.
When a listed platform's signing job fails, staging stops before it drafts the release.
Staging stops the same way when the [macOS installer](#macos-installer)'s build fails, or its signing when that's on, and when the [Windows installer](#windows-installer)'s build or signing fails while Windows signing is on.

Linux is out of scope for OS code signing: Linux has no publisher check like Gatekeeper or SmartScreen.
A final release's [attestations](#verifying-provenance) authenticate the Linux archives, as they do the others.

### macOS Installer

Staging also attaches `nemoclaw-<tag>-darwin_arm64.pkg`, which installs the `darwin_arm64` archive's bundle on macOS, as [installing with the macOS installer](../../docs/get-started/install.md#installing-with-the-macos-installer) describes.
The `macos-installer` job assembles that bundle on `macos-15` as staging does, from the bundle CI checked and the executables `sign-macos` signed, and builds the installer with [`macos-installer.rs`](../../tools/release/macos-installer.rs).
`SHA256SUMS` lists the installer, the [evidence record](#evidence-record) describes it, and a final release attests it with the archives.

The `sign-macos-installer-3s` job submits the installer to NVIDIA 3S through the same Vault-issued SSA identity and `SIGNING_MACOS` scope as executable signing.
The helper submits the `.pkg` directly so the service selects package signing with a Developer ID Installer certificate; wrapping it in a ZIP selects application signing.
No Installer certificate or private key is stored in GitHub.
The job runs outside the `release-signing` environment so its Vault identity remains bound to the protected release tag.
Only the trusted security controller's helper runs with SSA access; the installer is treated as data.
The helper uses private job scratch storage, revokes the Vault token after fetching the SSA credentials, and removes scratch data when the job ends.

Before setting the `MACOS_INSTALLER_SIGNING` repository variable to `true`, the runner administrator must update both admission checks on the dedicated signing host:

- Compile the merged `tools/release/macos-signing.rs` as the root-owned `/opt/nemoclaw-signing/bin/macos-signing` admission helper.
- Add `sign-macos-installer-3s` alongside `sign-macos-3s` in the root-owned `runner-admission.py` job allowlist. Preserve its Worker termination on denial and the Vault authorization check.

Keep the existing protected-tag Vault claims and read-only SSA policy.
A PR job must not be admitted to validate signing.
The release controller revision must include the package-signing helper before the first signed installer run.

The hosted-Mac `sign-macos-installer` job checks the returned Developer ID Installer identity against `APPLE_TEAM_ID`, notarizes with the existing `release-signing` environment's `APPLE_NOTARY_ID` and `APPLE_NOTARY_PASSWORD` secrets, and staples the ticket.
It checks the final package with `pkgutil --check-signature`, `spctl --assess --type install`, and `xcrun stapler validate` before staging accepts it.
Its temporary notary keychain is deleted when the job ends.

While `MACOS_INSTALLER_SIGNING` is not `true`, both jobs are skipped: a release candidate's private draft attaches the unsigned installer, and a final release attaches none.
To stop installer signing, set the variable to anything else.

### Windows Installer

When `windows_amd64` is signed, staging also attaches `nemoclaw-<tag>-windows_amd64.msi`, a per-user Windows Installer package of the `windows_amd64` archive's bundle, as [installing with the Windows installer](../../docs/get-started/install.md#installing-with-the-windows-installer) describes.
The `windows-installer-bundle` job assembles that bundle on `ubuntu-24.04` as staging does, from the bundle CI checked and the executables `sign-windows` signed.
The `windows-installer` job builds the installer from it on `windows-2025` with WiX Toolset v5 and [`windows-installer.rs`](../../tools/release/windows-installer.rs) from [its sources](../../tools/release/windows-installer/README.md).
It runs in the `release-signing` environment from the v1 controller's checkout, so a change to the installer's sources reaches a release once it merges to `v1`; the bundle is data, which the helper reads but never runs.
It refuses a bundle whose version isn't the tag's, signs the installer through Azure Artifact Signing with the profile that signs the executables, and checks it with `signtool verify /pa /all /tw`.
`SHA256SUMS` lists the installer, the [evidence record](#evidence-record) describes it, and a final release attests it with the archives.

Without Windows signing, both jobs are skipped and the release attaches no Windows installer, including a final release staged under `RELEASE_UNSIGNED_EXCEPTION`: an unsigned installer would meet SmartScreen's warning, and the archive serves the same bundle.

The package's UpgradeCode never changes, so each installer replaces the installed version.
Windows Installer compares only `MAJOR.MINOR.BUILD`, each at most 255, 255, and 65535, and has no prerelease part, so the package version is `MAJOR.MINOR.(PATCH × 1000 + RANK)`: `RANK` is 999 for a final release, `N` for `rc.N` and the CI builds after it, and 0 otherwise.
For example, `v0.1.0-rc.12` is `0.1.12` and `v0.1.0` is `0.1.999`.
The helper refuses a version it can't order: a patch above 64, or a candidate above 998.
The product name carries the bundle's own version, which **Settings** > **Apps** shows beside the package version.

When CI / Bundle selects the installer checks, `E2E installer` builds the package from the Windows bundle, then installs it on the runner, checks that a failed upgrade restores it, upgrades it, refuses a downgrade, and uninstalls it; see [its sources](../../tools/release/windows-installer/README.md#testing-the-package).


### Final Releases Require Signing

A final release's tag has no prerelease suffix such as `-rc1`.
Its `darwin_arm64` and `windows_amd64` executables must be signed: `RELEASE_SIGNING` must list both platforms, and both signing jobs must pass.
Otherwise staging fails after packing the archives, before it pushes release images or drafts the release, and names the unsigned platforms.
Release candidates may stay unsigned.
A final release's macOS installer must be signed and notarized, and its Windows installer signed; a final release attaches neither unsigned.
Until the macOS signing step lands, a final release needs the exception below.

The only exception is the `RELEASE_UNSIGNED_EXCEPTION` repository variable, set to `<tag>:<reason>`, such as `v0.1.0:<reason>`.
It applies only to the tag it names and needs a reason.
Under it, staging publishes the unsigned platforms' archives, and the draft's notes name them and give the reason.

### Evidence Record

Staging attaches `release-evidence.json` to every release, for nSpect `NSPECT-SQ44-PJFM`.
It records:

- `version`, `commit`, and `run`: the tag, its commit, and the staging run's URL.
- `signing`: whether the release required signing, which of `darwin_arm64` and `windows_amd64` are unsigned, and the exception's reason, if one applied.
- `archives`: each archive's SHA-256, the programs NVIDIA signed in it with their SHA-256, and the output of the signing job's signature checks.
- `installers`: each attached installer's platform, file name, and SHA-256, whether it's signed, and the output of its signature checks; empty when the release has no installer.
- `verification`: the output of `sha256sum --check --strict SHA256SUMS` over the final archives. Before it publishes a final release, the workflow adds the output of `gh attestation verify` for each archive and `SHA256SUMS`.

[`record-cli-signing.sh`](../../.github/scripts/record-cli-signing.sh) applies the signing rule and writes the record.

### Program Inventory

Each bundle holds these programs; everything else in it is data: `manifest.json`, the configuration schema, and licenses.

| Program | Bundle path | Built by | Upstream provenance | macOS signature | Windows signature |
|---|---|---|---|---|---|
| `nemoclaw` | `bin/` | NVIDIA, from this repository | Not applicable | NVIDIA | NVIDIA |
| NemoClaw providers `openshell`, `fabric`, `vllm`, `ollama`, `host` | `providers/nvidia.github.io/nemoclaw/` | NVIDIA, from this repository | Not applicable | NVIDIA | NVIDIA |
| OpenTofu 1.13.11, `tofu` | `libexec/` | OpenTofu | `SHA256SUMS` and each archive have GPG and Sigstore cosign signatures. Upstream ships only an ad hoc macOS signature and no Authenticode signature. | NVIDIA | None, as upstream ships it |
| Docker provider 4.7.0, `kreuzwerker/docker` | `providers/registry.opentofu.org/kreuzwerker/docker/` | kreuzwerker | `SHA256SUMS` is GPG-signed with key `F31236BA85096E3AE22A8C660DCE698927DAF8EC`. Upstream ships only an ad hoc macOS signature and no Authenticode signature. | NVIDIA | None, as upstream ships it |
| Helm provider 3.3.0, `hashicorp/helm` | `providers/registry.opentofu.org/hashicorp/helm/` | HashiCorp | `SHA256SUMS` is GPG-signed with key `C874011F0AB405110D02105534365D9472D7468F`. | HashiCorp's Developer ID, team `D38WU7D763`, notarized | HashiCorp's timestamped Authenticode signature |

The build checks each upstream archive against its SHA-256 pin in [`versions.json`](../../versions.json); the Docker and Helm provider pins were checked against their GPG-signed `SHA256SUMS` when they were set.
The upstream signature details were read from the release files for these versions.

The last two columns are the [signing decision](https://github.com/NVIDIA/NemoClaw/issues/14621): NVIDIA signs the programs it builds on both platforms, and the Helm provider keeps HashiCorp's signatures.
On macOS, extracting a browser download quarantines every program, and Gatekeeper checks each quarantined program NemoClaw starts, so ad hoc signed programs stall; NVIDIA therefore signs OpenTofu and the Docker provider there too.
Signing them needs Product Security's approval, after their upstream provenance is checked and they are scanned.
On Windows, SmartScreen doesn't check programs that another program starts, so OpenTofu and the Docker provider stay unsigned; whether Smart App Control accepts them still needs a Windows host ([#14639](https://github.com/NVIDIA/NemoClaw/issues/14639)).

[`signing-inventory.sh`](../../.github/scripts/signing-inventory.sh) holds this decision: both signing jobs and the evidence record select programs through it, and it fails on a program it doesn't classify, so a new program needs a decision before it can ship.

## Support Matrix and Known Issues

Each release's notes open with a support matrix and a link to its known issues in [Current Limits](../../docs/resources/limits.md), from [`.github/RELEASE_SUPPORT.md`](../../.github/RELEASE_SUPPORT.md) at the tag.
`nemoclaw-build release-notes --tag <tag>` renders the file: it drops the comments and points each repository link at the tag.
It fails when a link's file or anchor is missing at the tag, or when the file has no table or no link to Current Limits; staging then fails before it drafts the release.
Preview the section from a checkout of the commit you plan to tag:

```sh
cargo run --locked -q -p nemoclaw-build -- release-notes --tag v0.1.1
```

Before tagging a release, update the file to describe that release: what it ships, the runs recorded with its artifacts, such as a first reply from its archive and images, and what the [live tests in CI](release-candidates.md#support-matrix) cover.
Keep each claim within that evidence, and name the version it covers, so the matrix stays true when a later release is staged before the file is updated.
Record a release candidate's results in the file before pushing the final tag, and check the rendered table and its links in the draft.

Before it publishes a final release, the workflow renders the section again with the trusted controller, from the tag's files, and fails when the draft's notes don't contain it, such as after a hand edit changed it.
Rerunning the staging workflow restores the notes.

## Version Pins

Staging attaches `version-pins.json`, which `nemoclaw-build release-pins` writes from the tag's `versions.json` and the images staging pushed, in the format that [compatibility](../../docs/reference/compatibility.md#using-one-release-together) describes.
The command selects the components a deployment uses and leaves out what only builds and tests NemoClaw: Rust, Protocol Buffers, cargo-nextest, kind and its node image, and the OpenShell CLI.
A component added to `versions.json` is listed only after `release-pins` selects it, and the command fails when a selected component is missing or isn't pinned by digest or checksum.

Before it publishes a final release, the workflow writes the pins again with the trusted controller, from the tag's `versions.json` and the `inventory.json` that staging recorded, and fails when the draft's `version-pins.json` differs.

Before anything is signed or packaged, the preflight job runs that command, [`release-pins.sh`](../../.github/scripts/release-pins.sh), with the trusted controller in a fresh checkout.
It joins the agent and proxy images' platforms as staging will, without pushing them, exports each agent image's metadata, and writes the pins under the final tag, so a release candidate runs the final release's command too.
It leaves out the runtime images, which are built at the tag while the release is signed and only add pins by digest.
When the preflight fails, nothing is signed, packaged, or staged; its run summary records the controller, the candidate, the image source, the final tag, and the checksums of what it checked.
Staging stops before it drafts unless the images and metadata it joins, and its other inputs, are the ones the preflight checked; rerun all of the release's jobs after they change.

## Testing a Staged Release

Use [image assessment](image-assessment.md) to evaluate the saved SPDX inventories.
Local assessment does not authorize publication.

Deploy with the CLI archive for your platform and the digests the draft lists.
Docker deployments pull private images through `spec.registries`; Kubernetes deployments use pull Secrets named in `image_pull_secrets` in the `openshell.drivers.kubernetes` table of `spec.gateway.config`.

## Reusing Candidate Qualification on Final Promotion

When a final tag `v0.1.<patch>` is pushed at the exact commit of a qualified release candidate `v0.1.<patch>-rc.<N>`, [CI / Bundle](../../.github/workflows/rust.yml) always builds fresh final-version binaries reporting `0.1.<patch>` and verifies those final artifacts, without repeating unchanged qualification suites that already passed for that candidate ([#15090](https://github.com/NVIDIA/NemoClaw/issues/15090)).
Release candidates (`v0.1.<patch>-rc.<N>`) always run full qualification.

### Qualification Evidence Contract

[`plan-release-qualification.sh`](../../.github/scripts/plan-release-qualification.sh) and `nemoclaw-build release-qualification plan` evaluate candidate eligibility during `CI / Bundle`'s validation plan and record `qualification-evidence.json` (uploaded as `qualification-evidence-<sha>-<attempt>`, retained 7 days).
The evidence binds:

- `final_tag` and `candidate_tag` (`v0.1.<patch>-rc.<N>` for the same `v0.1.<patch>` version).
- `candidate_commit`, which must equal the final tag's commit and be an ancestor of the trusted `v1` controller revision.
- `controller_revision` and (during final assessment) `controller_policy_sha256`, kept distinct from `candidate_commit`.
- `image_source_commit`, `image_inventory_sha256`, and each image's canonical sorted Linux `amd64` and `arm64` manifest digests from the candidate release's staged `inventory.json`.
- `build_test_inputs_sha256`, hashed across the tracked build, dependency, toolchain, Bake, test-budget, determinator, and CI workflow files at `candidate_commit`.
- `candidate_ci_run`: the originating `CI / Bundle` `push` run ID, attempt, URL, completion timestamp, all four required `Test / <platform>` gates, and every executed full-qualification job.
- Freshness window (`max_age_hours`: 168 hours / 7 days).

### Check Reuse Matrix

| Check or suite | Final promotion | Reason | Invalidation rules |
|---|---|---|---|
| `Build bundle` (all 4 platforms, plus Linux `check-glibc --minimum 2.35`) | Runs fresh | Final tags set `NEMOCLAW_BUNDLE_VERSION=0.1.<patch>`, changing `nemoclaw --version`, telemetry `build_kind` (`dev` → `release`), provider binary paths (`_v0.1.<patch>`), and `manifest.json` hashes. Candidate binaries are never substituted. | Always runs on every final tag. |
| `Verify final bundle` (`nemoclaw-build verify-bundle`, all 4 platforms) | Runs fresh | Verifies the newly built final bundle's `manifest.json` hashes, release `build_kind`, `nemoclaw --version`, `nemoclaw compile`, and bundled OpenTofu `init`, `validate`, and `providers schema -json` handshakes against all five final-version NemoClaw providers. On Linux, executes the Ubuntu 22.04-built bundle on Ubuntu 24.04. | Always runs on every final tag. |
| `Installer` (`darwin_arm64`) and `E2E installer` (`windows_amd64`) | Runs fresh | Verifies `.pkg` and `.msi` packaging, install, upgrade, downgrade refusal, and uninstall using the newly built final bundle, including final MSI version mapping (`0.1.<patch>` → `0.1.999` vs RC `0.1.<N>`). | Always runs on every final tag. |
| `Unit build and test`, `Unit tests`, `Fabric diagnostic retention qualification`, `Installer refusal` | Reused from RC | Compiles and tests `candidate_commit` without `NEMOCLAW_BUNDLE_VERSION` (or uses a synthetic stand-in bundle for `Installer refusal`). Source and test inputs are identical at the same commit. | Requalified in full if any invalidation rule below triggers. |
| `Contract`, `Integration`, `Contract/Integration (Terraform)`, timing reports | Reused from RC | Provider and SDK behavior against mocked fixtures at `candidate_commit` does not vary between `0.1.<patch>-rc.<N>` and `0.1.<patch>`; final provider wiring and protocol handshakes are freshly checked by `Verify final bundle`. | Requalified in full if any invalidation rule below triggers. |
| `E2E build images`, `E2E Docker`, `E2E Kubernetes (kind)`, `E2E HCL` (hosted), `E2E GPU` | Reused from RC | Runtime behavior against the exact same source commit and immutable container image digests was qualified in the candidate's `CI / Bundle` run. | Requalified in full if `v1-ci` images changed, need rebuilding, or differ from the candidate `inventory.json`, or if any invalidation rule triggers. |
| `Release / Stage`: `preflight`, signing, notarization, installers, `SHA256SUMS`, `version-pins.json`, support matrix check, Grype release-policy gate, registry digest recheck, Sigstore provenance attestations | Runs fresh | Final publication gates, security assessment, checksums, signatures, notarization, and public attestations always execute freshly against the final artifacts and the trusted `v1` controller. | Always runs on every final tag. |

### Invalidation and Enforcement Rules

`CI / Bundle` falls back to **full qualification** whenever any requirement fails:

- No `v0.1.<patch>-rc.<N>` tag points at the exact final commit, or the candidate release is missing `inventory.json` or is not a prerelease.
- No completed, successful `CI / Bundle` `push` run exists for that candidate tag and commit (manual `workflow_dispatch` and `pull_request` runs are rejected).
- Any required platform gate (`Test / linux_arm64`, `Test / linux_amd64`, `Test / darwin_arm64`, `Test / windows_amd64`) or full-qualification job (unit, bundle, contract, integration, installer, live Docker, live kind, hosted HCL, GPU HCL) is missing, skipped, cancelled, or failed.
- The candidate CI run completed more than 168 hours before evaluation (or has a future timestamp).
- `v1-ci` agent or proxy images require rebuilding or any `linux/amd64` or `linux/arm64` digest differs from the candidate's `inventory.json`.
- The candidate commit is not an ancestor of `origin/v1`, or the controller revision modified controller-executed packaging inputs (`tools/release/windows-installer.rs` or `tools/release/windows-installer/**`).

Controller changes to security exception policy (`.github/security/v1-vulnerability-exceptions.json`), release-controller workflows or scripts, or unrelated `v1` commits merged after `candidate_commit` do **not** invalidate candidate qualification because those controller checks run fresh at `controller_revision` and unrelated `v1` product commits are not shipped in `candidate_commit`.

During `Release / Stage`, [`find-cli-bundles.sh`](../../.github/scripts/find-cli-bundles.sh) records `qualification_mode` (`reused` or `full`) and fails early if a `qualification-evidence` artifact expired.
In `assess`, the trusted `v1` controller runs [`verify-release-qualification.sh`](../../.github/scripts/verify-release-qualification.sh) (`nemoclaw-build release-qualification verify` or `verify-full`) to independently re-verify the candidate CI run, freshness, `build_test_inputs_sha256`, exact image platform-digest parity between the final and candidate `inventory.json` (covering agents, proxy, and runtimes), controller-change compatibility, and fresh final-artifact verification (`Build bundle`, `Verify final bundle`, `Installer`, `E2E installer`, and all four `Test / <platform>` gates) before authorizing attestations or publication.


## Publishing

Push a final tag only from a commit whose release candidate has completed installer, onboarding, QA, and product sign-off; until then, the draft and packages stay private.
The workflow publishes a final release's draft without an approval step, once a release candidate of the same version staged the same images, its [qualification evidence](#reusing-candidate-qualification-on-final-promotion) (or a full final-tag CI run) verifies under the trusted controller, the draft's [version pins](#version-pins) match the tag and those images, its notes carry the tag's [support matrix](#support-matrix-and-known-issues), the [security assessment](image-assessment.md#hosted-enforcement) passes, the registry digests are unchanged, and the [provenance](#verifying-provenance) of every image, CLI archive, and `SHA256SUMS` is attested.
Release candidates run the same assessment report-only and attach it to the private draft, so blocking findings surface before the final tag.
Publishing a draft by hand and package-administrator privileges bypass the workflow.
An administrator handles package visibility changes; making a package public cannot be undone.
Before pushing a final tag, complete the [license review](image-licenses.md) of every image the release publishes.

## Verifying Provenance

A final release attests each image index's build provenance with a GitHub artifact attestation before it publishes the draft.
The attestation is signed through Sigstore's public-good instance, whose log is public, so release candidates get none.
It is stored beside the image in `ghcr.io` as an OCI referrer, so the index digest stays the one staging pushed; `ghcr.io` has no referrers API, so the image's package shows it under the tag `sha256-<index digest hex>`.

Verify an image by the index digest the release lists:

```sh
gh attestation verify oci://ghcr.io/nvidia/nemoclaw/v1/<image>@<digest> --owner NVIDIA
```

Add `--bundle-from-oci` to read the attestation from the registry instead of GitHub's API; the workflow verifies each attestation this way after creating it.
While the packages are internal, sign in with `docker login ghcr.io` first.
Platform manifests have no attestation of their own: verify the index that lists them.

A final release also attests the build provenance of each CLI archive and of `SHA256SUMS`, for every platform.
Staging records their digests after it packs the signed executables, and the attestations cover those digests.
Before it publishes the draft, the workflow downloads the draft's archives and `SHA256SUMS`, verifies each attestation, and adds the output to the [evidence record](#evidence-record).
Verify a downloaded file the same way:

```sh
gh attestation verify nemoclaw-<tag>-<platform>.tar.gz --owner NVIDIA
gh attestation verify SHA256SUMS --owner NVIDIA
```

## SBOM Assets

Each image is scanned by the job that pushes it, with Syft 1.57.1: the image workflow scans each agent and proxy image it pushes on `v1`, and staging's runtime jobs scan the vLLM, Ollama, and llama.cpp images they build.
Each scan reads the pushed platform manifest from the registry, so the SPDX document's subject is that manifest's digest; `v1-ci` keeps the document as `sbom-DIGEST`, and an unchanged image is never scanned again.
Staging copies each release platform's document from there.
It scans an image only when no recorded document names its digest, and records the result.
Each platform gets a digest-named SPDX 2.3 JSON asset; `sboms.json` maps each asset to its image reference, platform, and SHA-256 checksum.
Staging also retains `inventory.json` with each image's index digest and platform descriptors so assessment and publication can verify the same subjects.
The existing Kubernetes metadata bundles remain separate assets.
The scanner catalogs OS packages and installed Python and Node packages.
Runtime images retain the supervisor's `Cargo.lock` beside its source archive, and the proxy retains its package-specific `Cargo.lock`, so their Rust dependency inventories are discoverable without relying on binary metadata.
Those Rust entries describe the retained build sources, including build dependencies; they do not prove that each dependency is linked into the executable.
Image scanning cannot recover components whose upstream images contain neither package metadata nor recognizable binaries; inspect representative OS, Python, Node, and Rust entries before publishing.

The assets stay private with the draft: release candidates and internal packages publish nothing about their images.
No release attests the inventories yet ([#13521](https://github.com/NVIDIA/NemoClaw/issues/13521)).
A Syft failure fails the job that runs it, before staging uploads any SBOM asset; rerun it.
Assets are named by digest, so a rerun can't overwrite another image's inventory.
