---
name: nemoclaw-maintainer-release
description: Prepare and follow NemoClaw v0.1 release candidates and final releases, or assess their saved image inventories. Use for release readiness, private staging, security assessment, and publication follow-through.
---

<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Releasing NemoClaw v1

Prepare one requested version and candidate, assess its saved image inventories, and follow authorized tag-triggered work to a verified outcome.
For assessment-only requests, go directly to [Assessing Saved Images](#assessing-saved-images) and stop after reporting its result.
Use the supplied inventory and asset source; do not require a release version, candidate commit, or tag authorization for a local raw assessment.
Preparation does not authorize a tag push or publication.

For release preparation, read the [release procedure](../../../internal-docs/contributing/releases.md).
For assessment, read the relevant sections of [image assessment](../../../internal-docs/contributing/image-assessment.md).
Those guides own the commands, tool pins, asset formats, and policy details.
For staging or publication, inspect the [release workflow](../../../.github/workflows/release.yml) at the candidate and the trusted controller revision before relying on its behavior.
Main's npm release scripts, `latest` and `lkg` tags, and release-train policies do not apply to v1.

## Preparing the Release

Confirm the repository, target `v1` branch, requested version, full candidate commit, and requested outcome: assessment, private RC staging, or final release.
Ask for a missing version rather than choosing a version bump.
Use `v0.1.N-rc.N` for release candidates and `v0.1.N` for final releases, with the requested numeric components.
Verify that the candidate is reachable from current `origin/v1`, and check whether the exact tag already exists locally or remotely.
Never move, replace, or delete a version tag.

Create a local release brief in a location approved for private candidate evidence.
Record the requested tag, candidate SHA, previous release and comparison range, controller revision, policy SHA-256, evidence paths, workflow run links and attempts, and unresolved decisions.
Keep the candidate fixed while collecting evidence; a candidate change requires reviewing the affected evidence again.
Do not include credentials or private package and advisory details in public messages.

Collect required candidate checks and image build results, bound to their tested commits.
Follow the release guide's [package provisioning](../../../internal-docs/contributing/releases.md#provisioning-the-packages), [signing](../../../internal-docs/contributing/releases.md#signing), and [publication prerequisites](../../../internal-docs/contributing/releases.md#publishing), including its linked license review.
Record the evidence and responsible owner for each prerequisite in the brief.
Report missing configuration to its owner; do not create an exception or change repository variables to make a release pass.

Use a compact ready, pending, blocked, or unverified status for each item, with its evidence and next action.
Do not treat a green RC staging run as final-release readiness: RC security findings can be report-only and RC artifacts can be unsigned.

## Assessing Saved Images

Record the supplied assets' source and expected image set, or acquire the staged candidate's saved assets from its private draft.
Follow [input preparation](../../../internal-docs/contributing/image-assessment.md#preparing-the-inputs) and [running an assessment](../../../internal-docs/contributing/image-assessment.md#running-an-assessment) for the current tool pins, saved inputs, database requirements, and invocation.
Capture the report and exit status in private storage, then follow [result interpretation](../../../internal-docs/contributing/image-assessment.md#interpreting-the-result) for classification and recovery.
Record assessed subjects, scanner and database identities, the applied policy, and [evidence limits](../../../internal-docs/contributing/image-assessment.md#evidence-limits) in the brief or assessment-only report.
Keep partial findings when evidence is incomplete; do not report an incomplete assessment as clean.

For a release-bound receipt, follow [binding a release assessment](../../../internal-docs/contributing/image-assessment.md#binding-a-release-assessment).
A saved passing report does not authorize publication.
For exception requests, follow [upstream exception review](../../../internal-docs/contributing/image-assessment.md#reviewing-upstream-exceptions); do not broaden or renew an exception without review.
Keep findings and inventory details out of public logs and messages until the owning publication workflow discloses them.

## Cutting the Authorized Tag

Present the completed brief before asking for any required tag-push authorization.
Name the exact tag and full candidate SHA and explain the effects: an RC pushes internal release images and creates a private draft; a final tag can automatically publish the draft and public attestations without another approval step.
Resolve final-release prerequisites before proceeding.
Honor authorization already given for that exact action and candidate; preparation or assessment alone is insufficient.

Use the tag commands in [staging from a tag](../../../internal-docs/contributing/releases.md#staging-from-a-tag) with the reviewed version and candidate.
Push only the requested tag, then read it back from the remote and verify that it peels to the planned candidate.
If the remote tag already exists at that candidate, inspect the existing run instead of attempting another push.
If only a matching local tag exists after a failed push, verify remote absence and reuse the local tag for the already authorized push.
If either tag identifies another candidate, stop for a version decision.
Report verified tag creation as a progress checkpoint and continue following its workflows.

## Following Through and Recovering

Bind runs by workflow path, tag-push event, tag, candidate SHA, run ID, and attempt.
Follow [CI / Bundle](../../../.github/workflows/rust.yml) and [Release / Stage](../../../.github/workflows/release.yml); for a final release, also classify the applicable [documentation publication](../../../.github/workflows/docs.yml).

Verify each applicable workflow's effects against [staging](../../../internal-docs/contributing/releases.md#staging-from-a-tag), [hosted assessment](../../../internal-docs/contributing/image-assessment.md#hosted-enforcement), [publication](../../../internal-docs/contributing/releases.md#publishing), and [provenance verification](../../../internal-docs/contributing/releases.md#verifying-provenance).
Record observed release state, artifact verification, and assessment outcome separately from job success.
For an RC, report a blocking policy result even if its report-only job succeeded.
Do not change package visibility or publish a draft by hand to bypass the workflow.

Classify a failure before recovery: missing or expired producer artifacts, configuration or access, assessment evidence, blocking vulnerabilities, signing, or publication.
For missing bundles, follow [CLI bundle recovery](../../../internal-docs/contributing/releases.md#cli-bundles).
Check authorization before rerunning a workflow that pushes images or can publish.
Do not repair a failed release by moving its tag or changing a published release.
Preserve partial evidence and report the failing job, owner, and smallest permitted next action.

After a final publication, inspect [supported-release monitoring](../../../internal-docs/contributing/image-assessment.md#monitoring-supported-releases).
Report its configuration and latest applicable run; do not claim scheduling is active merely because the workflow exists on `v1`.
Changing the dispatcher or policy pin, dispatching a scan, or changing visibility requires the applicable authorization.

Finish with the tag and commit, staged or published state, workflow results, assessment status and private evidence location, artifact and signing verification, and any remaining owner decision.
Tag creation alone is not release completion.

## Source

Adapted the prepare, cut, and follow-through structure from main's [release skill at 1455b5cfbc3088508a27aea02c544fdd845d1c0c](https://github.com/NVIDIA/NemoClaw/blob/1455b5cfbc3088508a27aea02c544fdd845d1c0c/.agents/skills/nemoclaw-maintainer-cut-release-tag/SKILL.md).
Replaced main's release scripts and policies with the v1 staging, assessment, signing, provenance, and monitoring procedures at `3ea377a6e4c1490f9722ebaf4045f9683b7ff708`.
