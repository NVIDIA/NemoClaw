---
name: nemoclaw-maintainer-cut-release-tag
description: Prepare, cut, or monitor a NemoClaw v1 release candidate (v0.1.N-rc.M) or final release (v0.1.N). Use for release readiness, pre-tag rescans, and following a tag through staging or publication.
---

<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Cutting a NemoClaw v1 Release

Use the [release guide](../../../internal-docs/contributing/releases.md) for commands and the [workflow](../../../.github/workflows/release.yml) at the intended commit for what a push will run.
Work from the repository root. Confirm the remote is `NVIDIA/NemoClaw` and the commit is reachable from `origin/v1`.
For a readiness check, report the proposed tag, full commit SHA, and missing evidence without changing release state.

Check remote tags and existing Actions runs first. Compare peeled commits because signed tags have their own object IDs.
If the requested tag exists at the expected commit, follow its push runs. Stop on any mismatch. Never replace a tag or republish a draft by hand.
Before a dispatch or tag push, check the release owner's authorization for that action. An RC request ends at the private candidate. A final push triggers automatic publication.
If a version, target, or approval is ambiguous, resolve it before writing.

## Cutting a Candidate

1. Follow [Staging From a Tag](../../../internal-docs/contributing/releases.md#staging-from-a-tag). Fetch the current refs and run `cargo release-check "$rc" "$commit"`. Use `--early` only for an early QA candidate that can omit the final notes.
2. Stop if the command fails. Review the rendered support matrix, release notes, and pins for accuracy before tagging.
3. Push only the signed candidate tag. Follow the push runs for **CI / Bundle**, **Release / Stage**, and **CD / Documentation**, matching both tag and SHA.
4. Confirm the private prerelease draft, expected downloads, checksums, inventory, and SBOMs. Read the private assessment. A green staging run can still contain a blocking finding.
5. Report the tag, SHA, draft and run links, scan outcome, and outstanding sign-offs. Keep findings and private image digests out of public messages.

## Releasing an Approved Candidate

1. Follow [Publishing](../../../internal-docs/contributing/releases.md#publishing). Resolve the approved RC to its commit. Check the private draft, qualification results, and sign-offs. A source change requires a new candidate.
2. Dispatch the private rescan from `v1` and wait for that exact run. Run `cargo release-check "$rc" "$commit" --final "$run_id"` with its returned ID. Stop on any failure. Follow [image assessment](../../../internal-docs/contributing/image-assessment.md#release-gate-and-code-scanning) for blockers. Never substitute an earlier run or carry forward another release's exception.
3. Push only the signed final tag at the checked SHA. Follow the three push runs through signing, fresh assessment, promotion, attestation, and publication.
4. Verify both remote tags resolve to the same commit. Confirm the final release is public, the expected downloads and [attestations](../../../internal-docs/contributing/releases.md#verifying-provenance) are present, and the documentation published. Report the release URL, tags, SHA, and run links.

## Handling a Failure

If a write times out, check GitHub for the tag or run before retrying.
For a transient failure, use [the original run](../../../internal-docs/contributing/releases.md#recovering-a-failed-run) to preserve successful work.
If the same failure recurs, stop and report the failed job, blocker, and next safe action.
A source fix after a final tag needs a new patch. Do not publish packages or images directly.
