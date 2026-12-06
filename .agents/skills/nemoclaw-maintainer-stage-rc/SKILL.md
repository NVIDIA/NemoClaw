---
name: nemoclaw-maintainer-stage-rc
description: Prepare, tag, stage, and assess NemoClaw v0.1 release candidates privately. Use for RC readiness, staging follow-through, and saved RC image assessment. Final-release tagging and publication are outside this workflow.
---

<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Staging a NemoClaw v1 Release Candidate

Prepare one requested RC version and candidate, assess its saved image inventories, and follow authorized staging to a verified private draft.
Accept only `v0.1.N-rc.N` tags for tagging and staging.
If asked to create or push a final-release tag, explain that this skill supports RC staging only and stop before creating or pushing any tag.
Final publication, public attestations, package visibility changes, and supported-release monitoring remain outside this skill's active workflow.
For assessment-only requests, go directly to [Assessing Saved Images](#assessing-saved-images) and stop after reporting its result.
Use the supplied inventory and asset source; do not require a release version, candidate commit, or tag authorization for a local raw assessment.
Preparation does not authorize a tag push.

For RC preparation, read the staging sections of the [release procedure](../../../internal-docs/contributing/releases.md).
For assessment, read the relevant sections of [image assessment](../../../internal-docs/contributing/image-assessment.md).
Those guides own the commands, tool pins, asset formats, and policy details.
For staging, inspect the [release workflow](../../../.github/workflows/release.yml) at the candidate and the trusted controller revision before relying on its behavior.
Main's npm release scripts, `latest` and `lkg` tags, and release-train policies do not apply to v1.

## Preparing the RC

Confirm the repository, target `v1` branch, requested RC version, full candidate commit, and requested outcome: assessment, preparation only, or private RC staging.
Ask for a missing version rather than choosing a version bump.
Use the requested numeric components in `v0.1.N-rc.N`; do not substitute a final-release tag or infer the next RC number.
Verify that the candidate is reachable from current `origin/v1`, and check whether the exact tag already exists locally or remotely.
Never move, replace, or delete a version tag.

Create a local RC brief in a location approved for private candidate evidence.
Record the requested tag, candidate SHA, previous release and comparison range, controller revision, policy SHA-256, evidence paths, workflow run links and attempts, and unresolved decisions.
Keep the candidate fixed while collecting evidence; a candidate change requires reviewing the affected evidence again.
Do not include credentials or private package and advisory details in public messages.

Collect required candidate checks and image build results, bound to their tested commits.
Follow the release guide's [package provisioning](../../../internal-docs/contributing/releases.md#provisioning-the-packages), [staging](../../../internal-docs/contributing/releases.md#staging-from-a-tag), and [CLI bundle](../../../internal-docs/contributing/releases.md#cli-bundles) procedures.
For signing enabled on this RC, follow the applicable [signing](../../../internal-docs/contributing/releases.md#signing) and installer procedures; do not require final-release signing or publication sign-off to stage an RC.
Record the evidence and responsible owner for each prerequisite in the brief.
Report missing configuration to its owner; do not create an exception or change repository variables to make a release pass.

Use a compact ready, pending, blocked, or unverified status for each item, with its evidence and next action.
Record the RC's signing state and assessment result separately from staging readiness: RC security findings can be report-only and RC artifacts can be unsigned.

## Assessing Saved Images

Record the supplied assets' source and expected image set, or acquire the staged candidate's saved assets from its private draft.
Follow [input preparation](../../../internal-docs/contributing/image-assessment.md#preparing-the-inputs) and [running an assessment](../../../internal-docs/contributing/image-assessment.md#running-an-assessment) for the current tool pins, saved inputs, database requirements, and invocation.
Capture the report and exit status in private storage, then follow [result interpretation](../../../internal-docs/contributing/image-assessment.md#interpreting-the-result) for classification and recovery.
Record assessed subjects, scanner and database identities, the applied policy, and [evidence limits](../../../internal-docs/contributing/image-assessment.md#evidence-limits) in the brief or assessment-only report.
Keep partial findings when evidence is incomplete; do not report an incomplete assessment as clean.

For a release-bound receipt, follow [binding a release assessment](../../../internal-docs/contributing/image-assessment.md#binding-a-release-assessment).
A saved passing report does not authorize publication.
For exception requests, follow [upstream exception review](../../../internal-docs/contributing/image-assessment.md#reviewing-upstream-exceptions); do not broaden or renew an exception without review.
Keep findings and inventory details in approved private storage and the private draft, outside public logs and messages.

## Cutting the Authorized Tag

Present the completed brief before asking for any required tag-push authorization.
Name the exact RC tag and full candidate SHA and explain the effects: staging pushes internal release images and creates a private draft.
Recheck that the requested tag is an RC before creating or pushing it.
Honor authorization already given for that exact action and candidate; preparation or assessment alone is insufficient.

Use the tag commands in [staging from a tag](../../../internal-docs/contributing/releases.md#staging-from-a-tag) with the reviewed version and candidate.
Push only the requested tag, then read it back from the remote and verify that it peels to the planned candidate.
If the remote tag already exists at that candidate, inspect the existing run instead of attempting another push.
If only a matching local tag exists after a failed push, verify remote absence and reuse the local tag for the already authorized push.
If either tag identifies another candidate, stop for a version decision.
Report verified tag creation as a progress checkpoint and continue following its workflows.

## Following Through and Recovering

Bind runs by workflow path, tag-push event, tag, candidate SHA, run ID, and attempt.
Follow [CI / Bundle](../../../.github/workflows/rust.yml) and [Release / Stage](../../../.github/workflows/release.yml).

Verify each applicable workflow's effects against [staging](../../../internal-docs/contributing/releases.md#staging-from-a-tag) and the RC behavior in [hosted assessment](../../../internal-docs/contributing/image-assessment.md#hosted-enforcement).
Verify that the RC remains a private draft marked as a prerelease and its expected assets and image digests agree with the staging evidence.
Record observed release state, artifact verification, and assessment outcome separately from job success.
Report a blocking policy result even if its report-only job succeeded.
Do not publish the draft, create public attestations, or change package visibility.

Classify a failure before recovery: missing or expired producer artifacts, configuration or access, assessment evidence, blocking vulnerabilities, or configured signing.
For missing bundles, follow [CLI bundle recovery](../../../internal-docs/contributing/releases.md#cli-bundles).
Check authorization before rerunning a workflow that pushes images, and verify that the run is for the intended RC tag and candidate.
Do not repair a failed RC by moving its tag or changing a published release.
Preserve partial evidence and report the failing job, owner, and smallest permitted next action.

For a staging request, finish with one of these outcomes:

- Staged: the staging workflows completed, the private draft and expected artifacts are verified, and the assessment passed.
- Staged with blocking findings: staging completed and the private evidence is complete, but the report-only assessment identified blocking findings.
- Staging failed: a workflow failed, required artifacts or evidence are missing, the assessment is incomplete, or the expected private draft state could not be verified.

Include the RC tag and commit, workflow results, assessment status and private evidence location, artifact and signing verification, and any remaining owner decision.
For preparation-only requests, report the prepared brief and unresolved prerequisites without tagging.
For assessment-only requests, report the assessment result without claiming that an RC was staged.
Tag creation alone does not complete RC staging.

## Source

Adapted the prepare, cut, and follow-through structure from main's [release skill at 1455b5cfbc3088508a27aea02c544fdd845d1c0c](https://github.com/NVIDIA/NemoClaw/blob/1455b5cfbc3088508a27aea02c544fdd845d1c0c/.agents/skills/nemoclaw-maintainer-cut-release-tag/SKILL.md).
Replaced main's release scripts and policies with the v1 RC staging, assessment, and applicable signing procedures at `3ea377a6e4c1490f9722ebaf4045f9683b7ff708`; final-release operations remain outside this skill.
