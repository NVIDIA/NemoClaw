<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Cutting a v1 Release Candidate or Final Release

Use [Staging From a Tag](#staging-from-a-tag) to cut a private release candidate (RC) and [Publishing](#publishing) to release an approved RC.
The final tag must point to the **same commit** as the approved RC.
The CLI archives and runner report the final version. The agent, proxy, and runtime images keep the tested RC digests.
For an agent-assisted release, use the [maintainer skill](../../.agents/skills/nemoclaw-maintainer-cut-release-tag/SKILL.md).

Run the commands from the repository root with `origin` pointing to `NVIDIA/NemoClaw`, a Git signing key, and GitHub CLI access to Actions and draft releases.
Stop on any failed command. If a signed tag exists only locally after a failed push, verify its signature and commit before retrying that push.
Version tags are permanent. Check the remote before each push. If a tag exists, verify its commit and follow the existing run. Never move, replace, or delete it.

## Per-Commit Images

On each `v1` push that builds images, the [image workflow](testing.md#image-source-checks) pushes the agent and proxy images it checked, and the reference image the live suites use, to one package, as `ghcr.io/nvidia/nemoclaw/v1-ci:<image>-<commit>-<arch>`.
The package is internal: only members of NVIDIA's enterprise can pull it.

## Provisioning the Packages

A package that a workflow's token creates inherits this public repository's visibility, so the workflows never create one: staging pushes only to the internal `v1-ci` package, and final promotion pushes only to `v1/<image>` packages that already exist.
Before the first push, a maintainer creates each package as internal, which makes them its administrator, and grants this repository's Actions write access:

- `v1/cli` for the Linux CLI runner. Provision it before the first final release that includes the runner.
- `v1-ci`, which holds per-commit images, recorded SBOMs, and staged release indexes before promotion. It must stay internal. Grant it the **Admin** role instead, so the image workflow can delete per-commit images older than the latest ten commits while keeping staged release indexes and their platforms.
- `v1/<image>` for each public release image (`deepagents`, `hermes`, `openclaw`, `ollama-proxy`, `vllm`, `ollama`, and `llama-cpp`). Once a `v1/<image>` package is made public for a stable release, it stays public and receives only verified final-release promotions.
- Create a package by pushing any image to it with a personal token that has `write:packages`; it starts internal.
- Then, in the package's settings under **Manage Actions access**, add `NVIDIA/NemoClaw` with the **Write** role.

A public package can't be made private again; delete it and create it again.
Until `v1-ci` exists as internal, `v1` pushes skip pushing images with a warning and staging fails before pushing anything; final promotion fails before pushing anything if any `v1/<image>` package is missing.

## Staging From a Tag

Merge the [support matrix](#support-matrix-and-known-issues), [dated changelog entry](#documentation-release-notes), and pin changes before cutting the RC you intend to ship.
Set `rc` to the next candidate tag for the patch (for example, `v0.1.2-rc.2`) and `commit` to the full SHA you intend to test.
Run the read-only check with the [build prerequisites](../../docs/build-deploy/build.md) installed.

```sh
git fetch origin v1 --tags
cargo release-check "$rc" "$commit"
```

The command checks the candidate number against NVIDIA/NemoClaw's remote tags, rejects a patch with an existing final tag, and checks that the commit belongs to `v1` and includes the rescan workflow.
It also refuses a commit whose `docs/get-started/install.md` names another release in its `TAG=` lines, its PowerShell `$Tag =` line, or its introduction, because the public docs are built from the tag.
Set those lines to the new release in the release-prep commit, not earlier, so the `v1` docs name an unpublished release only while its candidates are in QA.
It renders the final notes from that commit, independent of your working tree. Review the output for accuracy.
For an early QA candidate only, add `--early` to preview RC notes without the final changelog or install-page release requirement.
Any later commit, even a documentation fix, needs a new RC and sign-off.

With authorization to cut this RC, push only its signed tag. This starts CI and creates a private draft.

```sh
git tag -s "$rc" "$commit" -m "NemoClaw $rc" &&
  git push --no-follow-tags origin "refs/tags/$rc"
```

For a release candidate, the [staging workflow](../../.github/workflows/release.yml) follows these steps.

1. Finds the latest commit in the tag's `v1` history with per-commit images, and checks with `nemoclaw-build changes images` that nothing since could change them; otherwise it builds and checks the images at the tag.
2. Builds the vLLM, Ollama, and llama.cpp runtime images on each native platform; their builds are reproducible.
3. Checks the [version pins](#version-pins) the final release needs, before it signs or packages anything.
4. Joins each image's ARM64 and AMD64 images into one internal index at `ghcr.io/nvidia/nemoclaw/v1-ci:<image>-<tag>`, without rebuilding or pushing to `ghcr.io/nvidia/nemoclaw/v1/<image>`.
5. Creates a private prerelease draft with the [support matrix and known issues](#support-matrix-and-known-issues), image digests, [CLI bundles](#cli-bundles), applicable [macOS](#macos-installer) and [Windows](#windows-installer) installers, [curl installer](#curl-installer), [version pins](#version-pins), agent metadata, and [SBOMs](#sbom-assets).
6. Attaches the [security assessment](image-assessment.md#release-gate-and-code-scanning) to the draft. Blocking findings only warn on this first scan. Review the result even if staging passed.

Follow the tag's **CI / Bundle**, **Release / Stage**, and **CD / Documentation** push runs. Match both the tag and commit because a final tag can share the same commit.
For example, find the staging run and confirm the draft is private.

```sh
gh run list -R NVIDIA/NemoClaw --workflow release.yml --event push --branch "$rc" --commit "$commit"
gh release view "$rc" -R NVIDIA/NemoClaw --json tagName,isDraft,isPrerelease,url
```

Check the rendered notes, `SHA256SUMS`, and the private `gate.json` before [testing the staged release](#testing-a-staged-release).
Candidate notes and pins reference `ghcr.io/nvidia/nemoclaw/v1-ci@<digest>`. Final notes and pins reference `ghcr.io/nvidia/nemoclaw/v1/<image>@<digest>`.

Only users with push access see a draft release, staged candidate indexes stay internal in `v1-ci`, and public `v1/<image>` packages are preserved.

Staging takes the agent images from the Bake file's `release-agents` group (`deepagents`, `hermes`, and `openclaw`) and the runtime images from `runtimes` (`vllm`, `ollama`, and `llama-cpp`), alongside `ollama-proxy` and `cli`.
A release doesn't push, list, assess, attest, or publish the other harnesses, and staging doesn't need `v1/<image>` packages for them.
CI / Images still builds, checks, and pushes the other agent images (including `claude`, which cannot be redistributed; see [image licenses](image-licenses.md#images-releases-dont-publish)) to `v1-ci`.

## CLI Bundles

Pushing the tag also starts [CI / Bundle](../../.github/workflows/rust.yml) at the tag, and staging waits for it.
Staging takes each platform's bundle from the tag's push run of CI / Bundle. The archive `nemoclaw-<tag>-<platform>.tar.gz` extracts to `dist/<platform>` for `linux_arm64`, `linux_amd64`, `darwin_arm64`, and `windows_amd64`.
`SHA256SUMS` lists their SHA-256 checksums.
Each bundle reports its version in `nemoclaw --version` and its `manifest.json`:

- Every attempt of CI / Bundle's run for the push of a tag `vX.Y.Z` or `vX.Y.Z-rc.N`, at a clean checkout of the tag, reports the tag without its `v`.
- Any other CI / Bundle run in NVIDIA/NemoClaw reports `X.Y.Z-<run>`, or `X.Y.Z-rc.N.<run>` after `vX.Y.Z-rc.N`, with `.<attempt>` from its second attempt, so no two of its builds share a version.
- A local build, or a fork's, reports `X.Y.Z-dev.<hash>`, where the hash names its source files.

`X.Y.Z` is the higher of the `Cargo.toml` workspace version and the patch after the highest release tag that the commit reaches; raise `Cargo.toml` to plan a minor or major release.
Only `rc.N` release candidate tags count, not tags such as `v0.1.0-rc1`.
Under semver comparison, a version's run-numbered builds sort before its source builds, which sort before its release candidates, and each candidate's builds sort after it.
A manual CI / Bundle run at the tag numbers its own bundles. Only the push run and its retries produce bundles eligible for [signing](#signing) and staging.
If the push run fails, rerun its failed jobs and then the failed staging jobs.

Staging unpacks both checked Linux archives and builds the [CLI runner](../../image/cli/Dockerfile) from those trees.
The `cli` Bake target copies each platform's entire bundle into `/opt/nemoclaw` without executing its binaries.
Staging checks the versions and records the verified index digest as `components.cli.image` in `version-pins.json`.
The candidate and final runner must both cover Linux AMD64 and ARM64. Their digests differ because the CLI binary and provider paths embed the tag.
The runner has no agent metadata bundle.

When a final tag `vX.Y.Z` is pushed at the same commit as a `vX.Y.Z-rc.N` tag whose `CI / Bundle` push run already passed, the [validation plan](../../.github/workflows/validation-plan.yml) reuses that candidate's live Docker, Kubernetes, and GPU/HCL E2E results and skips repeating them.
The final tag's run still builds all four final-version bundles and runs unit, contract, integration, and macOS and Windows installer checks.
If the query fails or finds no passing candidate run, CI / Bundle runs full validation. Release / Stage still requires a matching candidate and a passing rescan before signing.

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

The [macOS installer](../../docs/get-started/install.md#choosing-your-operating-system), `nemoclaw-<tag>-darwin_arm64.pkg`, installs the `darwin_arm64` archive's bundle.
The `macos-installer` job assembles that bundle on `macos-15` as staging does, from the bundle CI checked and the executables `sign-macos` signed, and builds the installer with [`macos-installer.rs`](../../tools/release/macos-installer.rs).
`SHA256SUMS` lists the installer, and a final release attests it with the archives.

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

When `windows_amd64` is signed, staging also attaches `nemoclaw-<tag>-windows_amd64.msi`, a [per-user Windows Installer package](../../docs/get-started/install.md#choosing-your-operating-system) of the `windows_amd64` archive's bundle.
The `windows-installer-bundle` job assembles that bundle on `ubuntu-24.04` as staging does, from the bundle CI checked and the executables `sign-windows` signed.
The `windows-installer` job builds the installer from it on `windows-2025` with WiX Toolset v5 and [`windows-installer.rs`](../../tools/release/windows-installer.rs) from [its sources](../../tools/release/windows-installer/README.md).
It runs in the `release-signing` environment from the v1 controller's checkout, so a change to the installer's sources reaches a release once it merges to `v1`; the bundle is data, which the helper reads but never runs.
It refuses a bundle whose version isn't the tag's, signs the installer through Azure Artifact Signing with the profile that signs the executables, and checks it with `signtool verify /pa /all /tw`.
`SHA256SUMS` lists the installer, and a final release attests it with the archives.

Without Windows signing, both jobs are skipped and the release attaches no Windows installer, including a final release staged under `RELEASE_UNSIGNED_EXCEPTION`: an unsigned installer would meet SmartScreen's warning, and the archive serves the same bundle.

The package's UpgradeCode never changes, so each installer replaces the installed version.
Windows Installer compares only `MAJOR.MINOR.BUILD`, each at most 255, 255, and 65535, and has no prerelease part, so the package version is `MAJOR.MINOR.(PATCH × 1000 + RANK)`: `RANK` is 999 for a final release, `N` for `rc.N` and the CI builds after it, and 0 otherwise.
For example, `v0.1.0-rc.12` is `0.1.12` and `v0.1.0` is `0.1.999`.
The helper refuses a version it can't order: a patch above 64, or a candidate above 998.
The product name carries the bundle's own version, which **Settings** > **Apps** shows beside the package version.

When CI / Bundle selects the installer checks, `E2E installer` builds the package from the Windows bundle, then installs it on the runner, checks that a failed upgrade restores it, upgrades it, refuses a downgrade, and uninstalls it; see [its sources](../../tools/release/windows-installer/README.md#testing-the-package).


### Curl Installer

Staging also attaches `nemoclaw-install.sh`, the [curl installer](../../tools/release/curl-installer/README.md), after `stamp.sh` writes in the tag and each Linux and macOS archive's SHA-256.
The copy attached to a release installs that release by default and accepts only those archives for it; a release chosen with `--version` is checked against that release's `SHA256SUMS`, and `releases/latest/download/nemoclaw-install.sh` installs the latest release.
`SHA256SUMS` lists it, and a final release attests it with the archives.
CI / Bundle tests the script against that run's bundle on Linux AMD64 (in `Curl installer`) and macOS (in `Installer`).

### Final Releases Require Signing

A final tag has the form `v0.1.N`, with no `-rc.M` suffix.
Its `darwin_arm64` and `windows_amd64` executables must be signed: `RELEASE_SIGNING` must list both platforms, and both signing jobs must pass.
Otherwise staging fails after packing the archives, before it pushes release images or drafts the release, and names the unsigned platforms.
Release candidates may stay unsigned.
A final release's macOS installer must be signed and notarized, and its Windows installer signed; a final release attaches neither unsigned.

The only exception is the `RELEASE_UNSIGNED_EXCEPTION` repository variable, set to `<tag>:<reason>`, such as `v0.1.0:<reason>`.
It applies only to the tag it names and needs a reason.
Under it, staging publishes the unsigned platforms' archives, and the draft's notes name them and give the reason.

[`record-cli-signing.sh`](../../.github/scripts/record-cli-signing.sh) enforces the signing rule, verifies `SHA256SUMS`, and writes the release notes' signing summary.
Downstream compliance checks (including nSpect) read the signed release artifacts, `SHA256SUMS`, GitHub build provenance attestations, and workflow logs directly; staging does not attach a separate `release-evidence.json` summary file.

### Program Inventory

Each bundle holds these programs; everything else in it is data: `manifest.json`, the configuration schema, and licenses.

| Program | Bundle path | Built by | Upstream provenance | macOS signature | Windows signature |
|---|---|---|---|---|---|
| `nemoclaw` | `bin/` | NVIDIA, from this repository | Not applicable | NVIDIA | NVIDIA |
| NemoClaw providers `openshell`, `fabric`, `vllm`, `ollama`, `host` | `providers/nvidia.github.io/nemoclaw/` | NVIDIA, from this repository | Not applicable | NVIDIA | NVIDIA |
| OpenTofu 1.13.12, `tofu` | `libexec/` | OpenTofu | `SHA256SUMS` and each archive have GPG and Sigstore cosign signatures. Upstream ships only an ad hoc macOS signature and no Authenticode signature. | NVIDIA | None, as upstream ships it |
| Docker provider 4.7.0, `kreuzwerker/docker` | `providers/registry.opentofu.org/kreuzwerker/docker/` | kreuzwerker | `SHA256SUMS` is GPG-signed with key `F31236BA85096E3AE22A8C660DCE698927DAF8EC`. Upstream ships only an ad hoc macOS signature and no Authenticode signature. | NVIDIA | None, as upstream ships it |
| Helm provider 3.3.0, `hashicorp/helm` | `providers/registry.opentofu.org/hashicorp/helm/` | HashiCorp | `SHA256SUMS` is GPG-signed with key `C874011F0AB405110D02105534365D9472D7468F`. | HashiCorp's Developer ID, team `D38WU7D763`, notarized | HashiCorp's timestamped Authenticode signature |

The build checks each upstream archive against its SHA-256 pin in [`versions.json`](../../versions.json); the Docker and Helm provider pins were checked against their GPG-signed `SHA256SUMS` when they were set.
The upstream signature details were read from the release files for these versions.

The last two columns are the [signing decision](https://github.com/NVIDIA/NemoClaw/issues/14621): NVIDIA signs the programs it builds on both platforms, and the Helm provider keeps HashiCorp's signatures.
On macOS, extracting a browser download quarantines every program, and Gatekeeper checks each quarantined program NemoClaw starts, so ad hoc signed programs stall; NVIDIA therefore signs OpenTofu and the Docker provider there too.
Signing them needs Product Security's approval, after their upstream provenance is checked and they are scanned.
On Windows, SmartScreen doesn't check programs that another program starts, so OpenTofu and the Docker provider stay unsigned; whether Smart App Control accepts them still needs a Windows host ([#14639](https://github.com/NVIDIA/NemoClaw/issues/14639)).

[`signing-inventory.sh`](../../.github/scripts/signing-inventory.sh) holds this decision: the signing jobs select programs through it, and it fails on a program it doesn't classify, so a new program needs a decision before it can ship.

## Support Matrix and Known Issues

Each release's notes open with a support matrix and a link to its known issues in [Current Limits](../../docs/resources/limits.md), from [`.github/RELEASE_SUPPORT.md`](../../.github/RELEASE_SUPPORT.md) at the tag.
`nemoclaw-build release-notes --tag <tag>` renders the file: it drops the comments and points each repository link at the tag.
It fails when a link's file or anchor is missing at the tag, or when the file has no table or no link to Current Limits; staging then fails before it drafts the release.
Preview the section from a checkout of the commit you plan to tag:

```sh
cargo run --locked -q -p nemoclaw-build -- release-notes --tag "$final"
```

Before tagging a release, update the file to describe that release: what it ships, the runs recorded with its artifacts, such as a first reply from its archive and images, and what the [live tests in CI](release-candidates.md#support-matrix) cover.
Keep each claim within that evidence, and name the version it covers, so the matrix stays true when a later release is staged before the file is updated.
Include results from earlier candidates with their version. Check the rendered table and its links in the draft.
If you change the matrix after testing, cut and qualify a new candidate at the updated commit.

Before it publishes a final release, the workflow renders the section again with the trusted controller, from the tag's files, and fails when the draft's notes don't contain it, such as after a hand edit changed it.
Rerunning the staging workflow restores the notes.

## Documentation Release Notes

A final release also needs its entry in the documentation's [release notes](../../docs/changelog/overview.md): exactly one `## vX.Y.Z` heading across the dated `docs/changelog/YYYY-MM-DD.md` files, as [the documentation build](documentation-build.md#release-notes) describes.
For a final tag, `nemoclaw-build release-notes` fails without that entry, so the pre-signing check fails before anything is signed, staging fails before it drafts the release, and the [documentation workflow](../../.github/workflows/docs.yml) doesn't publish the tag's guides.
Merge the entry before cutting the candidate intended for publication. The RC workflow permits a missing entry, so preview the final version explicitly.

Version tags are permanent, so run the [preview](#support-matrix-and-known-issues) from the commit you plan to tag before you push a final tag.
A final tag pushed without its entry can't be published; release the fix under the next patch version.

## Version Pins

Staging attaches `version-pins.json`, which `nemoclaw-build release-pins` writes from the tag's `versions.json` and the images staging pushed, in the format that [compatibility](../../docs/reference/compatibility.md#using-one-release-together) describes.
The command selects the components a deployment uses and leaves out what only builds and tests NemoClaw: Rust, Protocol Buffers, cargo-nextest, kind and its node image, and the OpenShell CLI.
A component added to `versions.json` is listed only after `release-pins` selects it, and the command fails when a selected component is missing or isn't pinned by digest or checksum.

Before it publishes a final release, the workflow writes the pins again with the trusted controller, from the tag's `versions.json` and the `inventory.json` that staging recorded, and fails when the draft's `version-pins.json` differs.

Before anything is signed or packaged, the preflight job runs that command, [`release-pins.sh`](../../.github/scripts/release-pins.sh), with the trusted controller in a fresh checkout.
For a candidate, it joins the agent and proxy platforms without pushing them. The runtimes build in parallel, and staging builds the runner from the tag's archives.
For a final tag, it reads all the candidate's indexes from the registry and checks the inventory against the one the security scan used.
In both cases it exports agent metadata and writes the pins under the final version.
When the preflight fails, nothing is signed, packaged, or staged; its run summary records the controller, the candidate, the image source, the final tag, and the checksums of what it checked.
Staging checks the reusable indexes and metadata against the preflight and the runner digest against the tag's Bake output before drafting.

## Testing a Staged Release

Use [image assessment](image-assessment.md) to evaluate the saved SPDX inventories.
Local assessment does not authorize publication.

Deploy with the CLI archive for your platform and the digests the draft lists.
Docker deployments pull private images through `spec.registries`; Kubernetes deployments use pull Secrets named in `image_pull_secrets` in the `openshell.drivers.kubernetes` table of `spec.gateway.config`.

## Publishing

Confirm installer, onboarding, QA, product, and [license review](image-licenses.md#reviewing-a-release) sign-off for the exact RC.
Set `rc` to the approved `v0.1.N-rc.M` tag. Derive the final version and commit from the RC, even if `v1` has advanced.

```sh
git fetch origin v1 --tags
final=${rc%-rc.*}
commit=$(git rev-parse --verify "refs/tags/$rc^{commit}")
```

Check the [final notes](#support-matrix-and-known-issues) from this commit and the [staging site](documentation-build.md#github-actions) before tagging.
A tag push runs the workflow at the tagged commit. For a candidate that predates these checks, cut and qualify a new RC with the updated workflow.

### Rescanning Before Tagging

Run **Release / Stage** on `v1` with the approved RC. This updates the private draft's assessment and cannot sign or publish.

```sh
gh workflow run release.yml -R NVIDIA/NemoClaw --ref v1 -f candidate="$rc"
```

Set `run_id` to the ID from this dispatch's URL. If the CLI omits it, identify this dispatch in [Actions](https://github.com/NVIDIA/NemoClaw/actions/workflows/release.yml) before continuing. Never substitute an earlier passing run.

```sh
gh run watch "$run_id" -R NVIDIA/NemoClaw --exit-status
git fetch origin v1 --tags
cargo release-check "$rc" "$commit" --final "$run_id"
```

The command verifies that the run is a manual dispatch of `release.yml` on `v1` and that both the run and the named candidate's security job passed.
It checks the final notes and requires the approved RC to be the highest numbered candidate for that version at that SHA. A daily scan or a green RC staging run cannot substitute for this check.
For a blocked or incomplete scan, review the [private findings](image-assessment.md#release-gate-and-code-scanning), resolve the cause, and rescan. Changed images need a new RC.
Keep advisory details private and apply only reviewed, unexpired exceptions within their approved scope.

### Pushing the Final Tag

Push immediately after the final check passes. If you defer publication, repeat the rescan and check with the new run ID.
The command checks the run you supply. It cannot establish human sign-off or prevent someone with push access from tagging directly.
With authorization to publish this version, push only the signed final tag at the verified RC commit.
This starts automatic publication, including a separate [public documentation build](documentation-build.md#github-actions).

```sh
git tag -s "$final" "$commit" -m "NemoClaw $final" &&
  git push --no-follow-tags origin "refs/tags/$final"
```

1. While CI builds and tests the final-version CLI bundles, Release / Stage repeats the candidate scan with a fresh database and checks the registry indexes, pins, and notes. A failed check stops signing and packaging.
2. After signing, packaging, and notarization, staging copies the agent, proxy, and runtime indexes by digest and builds the runner from the final Linux archives.
3. The final assessment compares the draft inventory with the rescanned candidate. Only the runner's index and platform manifests may change. It scans all staged images, including the final runner, with current `v1` policy and advisories. The workflow then promotes the verified images, attests the artifacts, verifies the [provenance](#verifying-provenance), and publishes the draft.

Follow all three push runs for `$final`. Verify both remote tags resolve to `$commit`, the final release is public (`isDraft` and `isPrerelease` are false), and the expected downloads and documentation are available.

```sh
git ls-remote --tags origin "refs/tags/$rc^{}" "refs/tags/$final^{}"
gh release view "$final" -R NVIDIA/NemoClaw --json tagName,isDraft,isPrerelease,url,assets
```

### Recovering a Failed Run

If a push or dispatch has an uncertain result, inspect the remote tag and Actions runs before retrying.
For a transient failure, rerun the failed jobs of the original run. A full staging rerun repeats signing and packaging.
If a final tag needs a source change, prepare the next patch through a new RC. Never publish the draft by hand or bypass the checks.

An administrator handles package visibility changes for newly added `v1/<image>` packages; making a package public cannot be undone, and already-public stable packages stay public across subsequent release candidates and final promotions.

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
Before publication, the workflow downloads the draft's archives, installers, curl installer, and `SHA256SUMS`, checks the hashes, and verifies each file's attestation.
Verify a downloaded file the same way:

```sh
gh attestation verify nemoclaw-<tag>-<platform>.tar.gz --owner NVIDIA
gh attestation verify SHA256SUMS --owner NVIDIA
```

## SBOM Assets

Each image is scanned by the job that pushes it, with Syft 1.57.1: the image workflow scans each agent and proxy image it pushes on `v1`, and staging's runtime jobs scan the vLLM, Ollama, and llama.cpp images they build.
The stage job records the runner's SBOMs from the two platform manifests it pushes for each tag.
Syft reads the pushed platform manifest from the registry. The SPDX document's subject is that manifest's digest, and `v1-ci` keeps the document as `sbom-DIGEST`.
Reusing this document still lets Grype [rescan it for new advisories](image-assessment.md#release-gate-and-code-scanning).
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
