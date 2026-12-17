<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Building and Publishing Documentation

This guide gives the procedures for building, previewing, and publishing the documentation.
[Engineering Documentation for AI Agents](../../docs/resources/engineer-agentic-documentation.md) explains the system they belong to: its sources, gates, delivery paths, and post-merge drafts.

Edit repository Markdown; Cargo generates the Fern pages and navigation from those sources.
The official site has separate products for NemoClaw v0 and NemoClaw Agent Configs.
The Agent Configs product publishes under `/nemoclaw/v1/` on staging and production.
The local preview shows only **Latest** and uses the generated Agent Configs navigation.
Publication does not qualify the procedures or product configurations they describe.

The `v1` branch, the repository's default branch, holds the Agent Configs sources, this build tool, and its workflows.
The build reads the shared home, header, and layout from a pinned commit on the `v0` branch, which kept the history of the former `main` branch when `main` became an installer-only branch on December 7, 2026.
Nothing in the build fetches a branch by name.
The `v0` branch keeps its own workflows, which publish the NemoClaw v0 product under `/nemoclaw/v0/` and the parent `/nemoclaw` site, whose root opens the v1 home.

## Sources and Outputs

| Input | Output or responsibility |
|---|---|
| [Page manifest](../../fern/pages.json) | Selects published guides, navigation labels, and stable route slugs |
| Repository `docs/*.md` and selected subdirectories | Generated `fern/_generated/pages/*.mdx` and `navigation.yml` |
| [Pinned v0 revision](../../fern/v0-source.json) | Earlier guides, generated agent variants, changelog, components, and assets under ignored `fern/_v0/` |
| SDK types and constraints | [JSON Schema](../../schemas/nemoclaw-v1alpha1.schema.json) and [configuration reference](../../docs/reference/configuration.md); stale checked-in output fails validation |
| [Local Fern configuration](../../fern/docs.yml) | v1 preview, the NVIDIA theme, and legacy redirects |
| [Product configuration](../../fern/product.yml) | Standalone v1 preview, staging, and production |
| [Fern CLI pin](../../fern/fern.config.json) | The exact CLI used locally and in CI |

The [Cargo renderer](../../crates/nemoclaw-build/src/docs.rs) preserves code examples and license comments, removes the source H1 because Fern supplies the title, and converts file links to published routes.
It keeps a link's query, such as `?language=linux` for selecting a tab, and rejects a query-only link because GitHub resolves it to the directory.
It checks local files and Markdown heading anchors before replacing generated output.
Links to examples, code, notices, and unpublished design pages point to GitHub at the build's commit.
External URLs are retained without network validation.
Generated files are ignored by Git; do not edit them.

The [upstream notice](../../fern/NOTICE.md) records the revision, then on `main`, used for the publishing integration.
The publisher extracts v0's documentation and generators at an immutable Git revision without changing another worktree.
It installs only the [locked docs dependency](../../tools/docs/v0/package.json), `yaml`, in that extracted directory and runs the original generators with Node's TypeScript support.
v0's npm application dependencies are not installed.
The standalone builder reuses the pinned NemoClaw v0 home at `/nemoclaw/v1/home`.

To refresh the imported layout and reference assets, update `fern/v0-source.json` to a reviewed `v0` commit, reconcile that revision's theme, components, and redirects in `fern/docs.yml`, and rerun the complete build.
Before a public release, select the `v0` revision intended for publication; the `v0` branch tip is not automatically its latest published release.
The first build fetches the pinned commit if it is absent locally.
To recover a damaged import, stop the preview server, remove only the generated `fern/_v0/` directory, and rerun the build.
A checkout built before the rename may also hold an ignored `fern/_main/` directory, which you can delete.

## Release Notes

The v1 [changelog overview](../../docs/changelog/overview.md) introduces the release series.
Fern displays each `docs/changelog/YYYY-MM-DD.md` file as a searchable entry.
Use the version as its heading, for example `## v0.1.0`.
Merge each final release's entry before cutting the candidate intended for publication.
The [final tag uses the approved candidate's commit](releases.md#publishing). Both staging and the public documentation build require exactly one entry.
Keep changes between release candidates in the [maintainer notes](release-candidates.md).

Verify the changes and date against the planned release from the candidate commit.
If the filename changes, redirect the draft entry URL to the published entry. Add the redirect to both `fern/product.yml` for the standalone product and `fern/docs.yml` for the local preview. Keep legacy v1 aliases in sync across those files and keep `release-notes` canonical.
If the entry needs a correction after tagging the RC, cut and qualify a new candidate.

## Validating Locally

Complete the Rust and `protoc` prerequisites in [build.md](../../docs/build-deploy/build.md).
Install Node.js 26.14.0 for the documentation tooling.
Node runs v0's imported generators and the pinned Fern CLI through `npx`; the application remains a Cargo workspace with no root npm package.
The first Fern invocation downloads its npm dependencies.
CI uses the same Node version and v0's pinned reviewed-npm setup action.

From the repository root:

```sh
cargo run --locked -p nemoclaw-build -- fern check
```

The command checks schema and reference freshness, prepares the pinned v0 sources, generates the v1 output, and validates the local and standalone Fern configurations.
V1 gets strict source/anchor and Fern route checks in an isolated copy of its version configuration.
v0 retains its existing generated-content and published-route checks; Fern's strict link rule also flags legacy Markdown-download URLs and component links, so it is not applied to the imported version.
It needs no Fern token and publishes nothing.
If the schema is stale, follow [schema maintenance](configuration-schema.md); if a link fails, fix its source path or heading and rerun.

To inspect or compare only generated pages:

```sh
cargo run --locked -p nemoclaw-build -- docs
cargo run --locked -p nemoclaw-build -- docs --check
```

`--check` never writes files and rejects missing, changed, or obsolete output.
Repository links use `git rev-parse HEAD`; `--revision` accepts a full lowercase commit SHA for builds outside Git.
New source links become reachable on GitHub when that commit is pushed.

Run focused tooling tests after changing the generator or publisher:

```sh
cargo test --locked -p nemoclaw-build --test integration -- docs:: fern::
```

Also run the [repository checks](testing.md).

## Previewing Changes

For a local browser preview, install `pnpm` on `PATH`, as required by [Fern's development server](https://buildwithfern.com/learn/docs/preview-publish/preview-changes), then run:

```sh
cargo run --locked -p nemoclaw-build -- fern dev
```

Open the URL printed by Fern.
Use the version selector to switch between Latest and v1.
Without Fern authentication, local preview uses the checked-in styling without the shared NVIDIA global theme.
After editing repository Markdown, rerun `cargo run --locked -p nemoclaw-build -- docs` in another terminal; Fern watches the generated files.
Stop the local server with Ctrl-C.

To publish a shareable branch preview, provide `FERN_TOKEN` with access to the staging instance in the process environment:

```sh
cargo run --locked -p nemoclaw-build -- fern preview --id nemoclaw-v1-my-branch
```

This writes a remotely hosted preview; do not include secrets in documentation.
The preview builds the same [v1 product](../../fern/product.yml) as official staging. The preview link opens `/nemoclaw/v1/home`, and its v0 links open official staging.
The helper passes the token to Fern through the environment, does not store it in the repository, and prints the verified preview URL.
Unset a locally supplied token when finished.
Delete only the preview you own:

```sh
cargo run --locked -p nemoclaw-build -- fern delete --id nemoclaw-v1-my-branch
```

## GitHub Actions

The [v1 workflow](../../.github/workflows/docs.yml) validates every PR carrying the workflow, including stacked PRs targeting feature branches, and every push to `v1`.
This includes Rust changes that could stale the generated reference.
Manual runs perform validation only.

| Event | Publication |
|---|---|
| Same-repository PR targeting `v1` with `FERN_TOKEN` | Isolated v1 product at `nvidia-preview-nemoclaw-v1-pr-N.docs.buildwithfern.com/nemoclaw/v1/home`, linked in the PR comment |
| PR targeting another branch, fork PR, Dependabot PR, or PR without the token | Validation only |
| Push to `v1` | Publish the official v1 staging site, then delete associated merged v1 PR previews |
| Final `v0.<minor>.<patch>` tag, with minor 1 or later, on a commit reachable from `origin/v1` | Publish the tagged guides to the [public v1 home](https://docs.nvidia.com/nemoclaw/v1/home) |
| `v0.*` tag with `-`, `+`, or `rc`, such as a release candidate | Validate the docs. Publication waits for the final tag. |
| `v0.0.<patch>` tag on the v0 release branch | The v0 release workflow publishes v0. The v1 workflow does not run. |

The [official v1 staging home](https://nvidia-nemoclaw-staging.docs.buildwithfern.com/nemoclaw/v1/home) uses the shared home layout. Its product selector links to NemoClaw v0.
Staging and production use the same [product configuration](../../fern/product.yml). The v1 commit supplies the home and guide sources and pins the v0 revision used for the layout and header. Both builds publish under `/nemoclaw/v1`. The v0 workflow owns the parent site.
After publication, the **Verify official staging routes** step checks the v1 home redirect, release notes, Markdown endpoints, and v0 home.
Failed validation blocks publication.
Publication jobs run the build tool that validation compiled from the same commit, so they set up only Node and npm.
Rerun a failed publication job after correcting credentials or service availability.
Unmerged closed-PR previews require explicit deletion with the helper.

### Configuring Publication

1. Make `FERN_TOKEN` available to same-repository PR jobs for previews.
2. Create the `docs-v1-staging` environment and provide a token for the existing staging Fern instance.
3. Configure the `docs-v1-public` environment with a `FERN_TOKEN` that can publish to `nvidia-nemoclaw.docs.buildwithfern.com/nemoclaw/v1`, and limit its deployments to `v0.*` tags. Only a repository administrator can set the tag rule.
4. Before cutting a final v1 tag, verify the v1 staging pages and the [pinned layout revision](../../fern/v0-source.json). The public job builds from the tag and publishes only the v1 product. A v0 release uses its own source, tag, and publisher.

Each v1 release updates the same public path, `https://docs.nvidia.com/nemoclaw/v1/`.
To roll back or correct the published v1 documentation, use one of these paths:

- **Republish an earlier release.** Open the `CD / Documentation` run for the last good final tag and choose **Re-run all jobs**. The `Release` job publishes that tag's content again. Do not rerun only `Release`, because the build tool artifact from Validate expires after one day.
- **Publish a correction.** Merge the fix on `v1`, validate staging, and [cut a new candidate](releases.md#staging-from-a-tag). Follow the [publication procedure](releases.md#publishing) for the next patch. A final tag also starts product publication.
- **Publish urgently from a workstation.** A documentation writer or Fern admin who is logged in to the Fern CLI can publish from a checkout of the final tag:

  ```sh
  GITHUB_REF_TYPE=tag GITHUB_REF_NAME=v0.1.0 cargo run --locked -p nemoclaw-build -- fern public
  ```

  The command applies the same tag and `v1` ancestry checks as the workflow. Fern uses `FERN_TOKEN` when it is set and the CLI login otherwise.

### Post-Merge Documentation Catch-Up

The [post-merge writer workflow](../../.github/workflows/post-merge-docs.yml), `Docs / Author v1 Post-Merge Catch-Up`, produces the [post-merge drafts](../../docs/resources/engineer-agentic-documentation.md#keeping-documentation-current-after-merges).
It starts after `CD / Documentation` succeeds for a push to `v1`, and opens or updates one draft PR from an `automation/post-merge-docs-v1-<commit>` branch, titled `docs(v1): prepare <release> documentation`.

- A push whose commits change only `docs/**` or `fern/pages.json` starts no authoring; a renamed file counts at both its old and new paths.
  The workflow reads the push range from GitHub's push activity, and authors when that range is missing, creates the branch, rewrites history, or changes 300 or more files, because GitHub lists at most 300.
- The range starts at the newest `v0.<minor>.<patch>` or `v0.<minor>.<patch>-rc.<N>` tag on `v1`.
  A release candidate's target is its final release, such as `v0.1.0` for `v0.1.0-rc.8`; a final tag's target is its next patch.
- The author follows `AGENTS.md`, `WRITING.md`, and the [documentation contributor guide](documentation.md), and may change only `docs/**` and `fern/pages.json`, never the generated `docs/reference/configuration.md`.
- A separate job without secrets runs `fern check` on the candidate before review, because it builds v1 code.
- When `v1` moves after review and still contains the reviewed commit, the publisher still publishes; a later push extends the draft from there, and the gate skips a commit the draft already covers.
- A new tag replaces the draft's title and body only while they still match the workflow's metadata; edited metadata stops the publisher.
- A rerun doesn't reopen a draft that a maintainer closed; delete the closed draft's branch to let a later run create a new one.

Marking the draft ready for review transfers its branch to maintainers, and later runs leave it unchanged.
For a merge conflict with the draft or an orphaned draft branch, follow [Resolve a Draft Merge Conflict](https://github.com/NVIDIA/NemoClaw/blob/v0/docs/AUTOMATION.md#resolve-a-draft-merge-conflict) and [Recover an Orphaned Managed Branch](https://github.com/NVIDIA/NemoClaw/blob/v0/docs/AUTOMATION.md#recover-an-orphaned-managed-branch), substituting `v1` for `v0`.

GitHub starts `workflow_run` workflows only from the default branch, so this workflow lives on `v1`.
The writer, `tools/post-merge-docs`, is Node tooling that stays on `v0`; every job that runs it checks it out at the reviewed commit in `WRITER_REVISION`, and only those jobs receive `POST_MERGE_DOCS_API_KEY`.
To take writer changes from `v0`, update `WRITER_REVISION` to a reviewed `v0` commit.

## Hosted Outputs and Release Verification

Fern produces the browser site and [Markdown access](https://buildwithfern.com/learn/docs/ai-features/markdown), including page `.md` URLs and `llms.txt`.
For a publication candidate, verify the rendered overview, a code-heavy guide, a table in the configuration reference, a cross-page heading link, and a source link from that exact revision.
Fetch the v1 overview's `.md` URL and version-specific `llms.txt`; confirm they identify v1 and retain its qualification limits.
Repeat the Markdown checks on the hosted site to verify the published routes.

The generic header on a v1 Markdown page can link to the unversioned index and advertise MCP, which the [hosted guide doesn't offer](../../docs/resources/engineer-agentic-documentation.md#publishing-machine-readable-delivery-paths).
Use the version-specific index explicitly; header text alone doesn't verify MCP availability or version-scoped search.
