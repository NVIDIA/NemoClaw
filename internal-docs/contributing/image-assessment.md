<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Assessing Saved Image Inventories

Use the source-built assessment command to check saved release SBOMs for known vulnerabilities.
It reads local inputs and a prepared Grype database, invokes the pinned scanner, and prints a report.
It does not pull or run images, update the database, change registry resources, or authorize publication.

This command supplies the raw assessment for [#13523](https://github.com/NVIDIA/NemoClaw/issues/13523).
The separate release controller evaluates reviewed exceptions and controls disclosure and publication.

## Preparing the Inputs

Use the pinned Rust toolchain from [build prerequisites](../../docs/build-deploy/build.md) and a verified Grype 0.121.3 binary.
Prepare a Grype database cache before assessment using the scanner's [database commands](https://oss.anchore.com/docs/reference/grype/cli/).
Choose the maximum database age explicitly for the assessment; that local choice does not establish a release policy.

Keep these inputs together:

- The expected image inventory, including each image's name, repository, and platform manifest descriptors.
- The `sboms.json` mapping, with each executable platform's immutable image reference, platform, SPDX asset name, and SHA-256.
- The saved SPDX 2.3 assets named by that mapping.

Use the mapping and SPDX assets produced by [release staging](releases.md#sbom-assets).
The image and release workflows own SBOM generation and reuse; assessment consumes their saved assets.
The assessment command does not generate an inventory or an SBOM.
Keep candidate acquisition locations separate from eventual public publication locations when producing the inputs.
The inventory supplied by the caller defines expected coverage; passing its consistency checks does not authenticate its source.

The input checks require both Linux AMD64 and ARM64 executable platform subjects for every expected image.
Clearly identified attestation descriptors do not require a package scan.
Missing, duplicate, ambiguous, or substituted subjects prevent a complete assessment.

Each SPDX document must identify its creators and creation time and give packages unique IDs and usable names.
Assessable packages need a version and a versioned package URL or CPE reference for matching.
Structural source entries do not count as software inventory; at least one identifiable software package is required.
Grype can't match a package without one, such as an npm subpath export or an unversioned binary that Syft records; the report counts those per platform as `unidentified_packages`.
These checks establish minimum matching information, not complete SPDX conformance or source-image package coverage.

## Running an Assessment

From the repository root, use absolute paths to the prepared inputs, scanner, and database cache:

```sh
cargo run --locked -p nemoclaw-build --no-default-features -- release-assess \
  --inventory /path/to/inventory.json \
  --sboms /path/to/sboms.json \
  --sbom-directory /path/to/sboms \
  --grype /path/to/grype \
  --database /path/to/grype-database \
  --max-db-age-hours 72
```

The release workflow uses a 72-hour limit: Anchore publishes the database about once a day, often more than 24 hours apart.
Use `--timeout-seconds` to change the per-process timeout from its 120-second default.
Use `--format json` for structured output; text is the default.
Use `--format sarif` to generate a local SARIF 2.1.0 report without uploading it.
JSON output includes scanner and database identities, original source ratings, and problems categorized as `input`, `database`, or `scanner`.
Scanner problems identify the operation and exit status when available.

Keep reports from private candidates in a location approved for that inventory.
Package names and advisory details can disclose unreleased contents even when no credentials appear.
Do not send that output to public workflow logs or artifacts; the release workflow reports a final release's findings itself.

## Interpreting the Result

| Result | Exit code | Action |
|---|---|---|
| Assessment passed | `0` | No blocking finding was identified in complete, valid inputs; for a final release, the release workflow publishes the draft. |
| Assessment blocked | `2` | Update the affected dependency or base-image pin and assess the new image digest. |
| Assessment incomplete | `3` | Repair invalid or missing evidence, refresh the database, or review an unsupported finding severity, then rerun. |

Argument-usage errors also use exit code `2`, with the parser's usage diagnostic rather than an assessment report.
Every assessment reports that publication is not authorized.
An incomplete assessment retains any findings already obtained; it does not establish an absence of vulnerabilities.

High and Critical findings with a published fix block the assessment, including findings inherited from a base image.
Without a fixed version there is nothing to update, so the finding stays in the report without blocking; a later assessment blocks once a fix is published.
Findings of `Unknown` severity are reported without blocking.
The report preserves the scanner's selected severity and source, package version, advisory aliases, and available fixed versions.
The assessment configures no ignore rules, but Grype's built-in rules still apply, such as the one for kernel CVEs matched indirectly to kernel headers; the report counts those matches per platform as `suppressed_matches`.
By default, the read-only assessment reports raw findings. Pass `--exception-policy` with a reviewed policy file to evaluate its exceptions against the assessed digests and platforms.
A pull request uses the policy from its base commit. Exception evaluation retains the findings.

After changing a dependency, regenerate the affected inventory and SBOM assets and reassess them.
An old result does not apply to a new image digest.
If a scanner or database check fails, preserve the report, correct the reported problem, and rerun with the intended saved inputs.

## Evidence Limits

A checksum verifies saved bytes against the caller's mapping; it does not establish image ownership, package completeness, runtime linkage, or exploitability.
In particular, Rust lockfile entries can include build dependencies.
A targeted vulnerable/fixed fixture establishes detection of that advisory through the inventory handoff, not that a production image or a later database has no vulnerabilities.

To run the optional real-tool acceptance test, set `NEMOCLAW_TEST_SYFT`, `NEMOCLAW_TEST_GRYPE`, and `NEMOCLAW_TEST_GRYPE_DB` to absolute paths for verified Syft 1.57.1, Grype 0.121.3, and a prepared database cache no older than 24 hours:

```sh
cargo test --locked -p nemoclaw-build --no-default-features --test integration \
  release_assessment::real_image_catalogs_retain_four_ecosystems_and_targeted_fixes \
  -- --ignored --exact
```

The test generates metadata-only OCI images locally and runs both tools without starting a workload.
It checks AMD64 and ARM64 inventories, vulnerable/fixed advisory pairs for Debian, npm, Python, and Rust, and a passing fixture.
It reads the prepared database without updating it.

The [release procedure](releases.md) owns publication: its workflow assesses a final release with the `v1` controller, verifies the staged digests, and publishes the draft only when the assessment passes.

## Binding a Release Assessment

`release-gate` reads the saved inputs and runs a fresh scan; it never accepts a saved passing report as authority.
The inventory must also contain each image's `index_digest`, observed from the registry index.
Use the same scanner and input flags as `release-assess`, then add these controller inputs:

```sh
cargo run --locked -p nemoclaw-build --no-default-features -- release-gate \
  --inventory /private/inventory.json --sboms /private/sboms.json \
  --sbom-directory /private/sboms --grype /tools/grype --database /private/grype-db \
  --max-db-age-hours 72 --release-tag v0.1.0-rc.1 \
  --controller-revision <full-reviewed-controller-commit> \
  --exceptions .github/security/v1-vulnerability-exceptions.json \
  --reviewed-policy-sha256 <approved-policy-sha256> \
  --output-directory /private/new-assessment
```

The output directory must be fresh and absolute.
It receives `assessment.json` and `assessment.sarif`; complete evidence also produces `gate.json`.
The receipt binds the exact inventory, mapping, compact assessment bytes, policy checksum, controller revision, image indexes, and platform subjects.
Status uses the same `0`, `2`, and `3` exit codes, but accounts for matched exception candidates.
Every local result still reports `publication_authorized: false`.
A locally supplied policy checksum proves consistency, not independent review.

`release-verify-promotion --expected PATH --actual PATH` compares the expected inventory with fresh registry observations of every index and platform manifest.
It rejects missing, added, substituted, or invalid subjects.
These local checks cannot prevent a repository writer or package administrator from bypassing a publication workflow.

## Reviewing Upstream Exceptions

The policy at `.github/security/v1-vulnerability-exceptions.json` records reviewed exceptions for exact release image subjects.
The RC10 entries expire at `2026-12-10T00:00:00Z`; [#15045](https://github.com/NVIDIA/NemoClaw/issues/15045) tracks upstream pin reassessment before that deadline.
It has `schema_version: 1` and an `exceptions` array.
An exception must identify one exact image reference, platform, advisory, package, version, and PURL, together with its upstream, rationale, current validity window, and a project issue tracking the pin update.
Its origin evidence names an immutable GitHub blob and its SHA-256.
An entry defaults to one matching High or Critical finding.
For repeated copies with the same image, platform, advisory, package, version, and PURL, set `expected_matches` to the exact positive count reviewed.
An additional or missing match rejects the entry; the report retains every copy.

`upstream` uses one of these origin forms:

- `base_image`: the digest of an upstream image the assessed image is built from, such as `{"base_image": "docker.io/vllm/vllm-openai@sha256:..."}`.
- `base_images`: distinct immutable upstream images when identical package copies come from multiple inputs, such as the Node npm bundle and OpenClaw's application image.
  The origin evidence must establish each input's contribution.
- `lock_file`: a lock file at an exact commit of an upstream project that pins the package, with its SHA-256, such as `{"lock_file": {"reference": "https://github.com/NVIDIA/NeMo-Fabric/blob/COMMIT/uv.lock", "sha256": "..."}}`.
  A lock file in the NemoClaw repository can't support an exception, because NemoClaw controls what it pins.

Reviewers must check that evidence establishes an inherited upstream finding; the evaluator does not fetch it or infer ownership from a package manager or file path.
NemoClaw-controlled findings remain blocking.

This candidate limits an exception to 30 days from `valid_from` and rejects future, expired, duplicate, unmatched, or ambiguous entries.
Entries apply only to the exact assessed image digest and platform, so another release's exceptions do not invalidate this assessment.
That lifetime is a proposed policy choice for maintainer review, not a previously established release policy.
The release workflow binds the policy bytes from the `v1` controller before assessing, so only an entry in that file can authorize an exception.
Incomplete scan evidence remains incomplete even when an exception matches.
The JSON report retains every finding.

## Hosted Enforcement

Anyone who may push a final tag may release; no approval step gates publication.
The workflow freezes the `v1` controller that contains the tagged commit, and the jobs that assess and publish run that controller, not the candidate's source.
A final release must ship what a release candidate staged: the assessment job requires a release candidate of the same version whose draft lists the same platform manifests for every image.
It then prepares a fresh advisory database, assesses the saved inputs, reports High and Critical findings to code scanning, keeps the reports as a workflow artifact, and verifies the staged digests in `v1-ci`.
Only when the assessment passes on a final stable tag does the promotion job copy those exact verified digests into the existing `v1/<image>` packages and verify them with `release-verify-promotion`; only then does the workflow [attest the images' provenance](releases.md#verifying-provenance) and publish the draft.
It does not attach the final assessment reports or receipt to the draft, and publication fails if one of those assets is present.
The workflow does not change package visibility, and release candidates never write to `v1/<image>` packages.
Repository writers and package administrators can still publish a draft or change a package by hand, outside the workflow.
Release candidates run the same assessment report-only: the job attaches `assessment.json`, `assessment.sarif`, and `gate.json` to the private draft and warns, instead of failing, when the policy would block publication.
The tag's Bake `release-agents` group supplies the production agent image names, leaving out `claude` ([image licenses](image-licenses.md#images-releases-dont-publish)); staging validates them and appends the proxy and runtime images.
New harnesses join vulnerability coverage through that catalog, without a separate scanner allowlist or changes to Fabric's adapter contract.
Pull-request image assessment (`CI / Images`) scans the candidate SBOMs and, when a published stable release exists, compares blocking findings against that release's saved SBOMs using the same advisory database: pre-existing upstream findings at the same or lower count do not deadlock unrelated pull requests, while any newly introduced blocking finding, extra copy, new image with blocking findings, or incomplete scan still fails the check.
Final release staging and daily monitoring remain strictly full-fleet against reviewed digest-bound exceptions.

SARIF lists only High and Critical findings: code scanning keeps 5,000 results per run, and a release has thousands of lower-severity findings.
It identifies the saved SPDX artifact and logical package, without inventing source-code lines.
Its per-release analysis category and finding fingerprints remain stable across rescans.
Uploads exceeding the supported result limit fail rather than silently dropping findings; the complete local report is retained.
Successful local schema validation does not establish successful hosted ingestion or alert rendering.

## Monitoring Supported Releases

Each daily run lists all GitHub releases in NVIDIA/NemoClaw and selects the highest numeric patch in the `v0.1.N` line.
Drafts, prereleases, and tags with suffixes are ineligible.
Before the first stable release, the plan reports that it scanned no images.
A listing error or a verification failure on the selected release fails the run.

The monitor checks `inventory.json` and `sboms.json` against their GitHub release asset digests before scanning.
It does not require or publish the final release's assessment reports, receipt, or exception details.
The gate verifies the saved SPDX files against the mapping and the platform digests against the inventory.
The monitor requires public GHCR packages and anonymous access to their image indexes before scanning.

### Manual Dispatch Before Cutover

GitHub runs schedules from the default branch. Before `v1` becomes default, dispatch its reviewed workflow manually:

```sh
gh workflow run v1-vulnerability-monitor.yml --repo NVIDIA/NemoClaw --ref v1
```

Each run checks out its immutable triggering commit and uses that revision for the controller, exception policy, and evidence metadata. It does not depend on a repository variable or a separately pinned dispatcher.
Until `v1` becomes the default branch, the cron entry on `v1` is inactive; after cutover, GitHub runs that same workflow daily at 07:13 UTC.

The selected stable release advances without a workflow or policy update. Review exception-policy changes normally, then dispatch the merged `v1` revision to verify code scanning processes the report.
