<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Post-Merge Documentation Automation

This directory owns the trusted authoring and publishing boundary for `Docs / Author Post-Merge Catch-Up`.

Each refresh merges the selected draft commit with the triggering `v0` commit before authoring.
The author extends those staged documentation changes. The reviewer checks the combined patch and
compares revisions or removals with the previous draft. A merge conflict stops the run before authoring
and reports the conflicting files. Follow
[Resolve a Draft Merge Conflict](../../docs/AUTOMATION.md#resolve-a-draft-merge-conflict). Publication stops if the managed draft changed after selection.

Successful draft creation, refresh, recovery, and no-change runs exit successfully.
When a managed draft remains open, the publisher emits a notice linking to it for maintainer review and merge.
Review rejection, invalid publication inputs, and unconfirmed GitHub writes still fail the workflow.

Repository administrators retain the `POST_MERGE_DOCS_API_KEY` Actions secret until rotation or
removal. GitHub exposes it only to the author job's `Configure isolated inference` step. Hosted-runner
cleanup removes the gateway runtime copy. Sandboxes, artifacts, and the publisher do not receive the
secret.

The [v1 workflow](https://github.com/NVIDIA/NemoClaw/blob/v1/.github/workflows/post-merge-docs.yml),
which lives on `v1`, runs these tools from a pinned `v0` commit with
`POST_MERGE_DOCS_TARGET=v1`. It exposes the secret only to the `Configure isolated inference`
steps of its author and review jobs. Its validate job builds v1 code and receives no secret. [`target.mts`](target.mts) defines
each target's branch, managed PR prefix, allowed paths, writing rules, and release target.
The v1 workflow keeps these tools in `TRUSTED_CHECKOUT` and the v1 commit in
`POST_MERGE_DOCS_SOURCE_CHECKOUT`. It passes that commit as `POST_MERGE_DOCS_HEAD_SHA` because
`GITHUB_SHA` names the default branch in a `workflow_run` event.
[v1 Post-Merge Documentation Catch-Up](../../docs/AUTOMATION.md#v1-post-merge-documentation-catch-up)
describes its contributor-facing behavior.

The [workflow](../../.github/workflows/post-merge-docs.yaml) enforces where the secret is exposed,
and [`run.mts`](run.mts) constructs the credential-free sandbox inputs. [`contract.mts`](contract.mts)
validates approved documentation paths, release metadata, and bounded artifact reads. The
[documentation contributor guide](../../docs/CONTRIBUTING.md) describes the workflow's contributor-facing behavior.
