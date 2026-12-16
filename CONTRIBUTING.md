<!--
  SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

# Contributing to NVIDIA NemoClaw

Thank you for contributing to NVIDIA NemoClaw. A contribution is ready for review when it makes
the smallest complete change, includes appropriate validation, and follows the pull request
template. Substantive product, architecture, security, integration, or supported-surface work also
requires an accepted scope decision.

All participants must follow our [Code of Conduct](CODE_OF_CONDUCT.md). Report security
vulnerabilities through [SECURITY.md](SECURITY.md), not a public issue.

## Choose a Contribution Path

Start with an existing accepted issue when possible. New contributors can browse
[good first issues](https://github.com/NVIDIA/NemoClaw/issues?q=is%3Aopen+is%3Aissue+label%3A%22good+first+issue%22).
Search open issues and pull requests before proposing new work.

Use the path that matches your contribution:

- **Bug or focused improvement:** Open an issue with observable behavior, reproduction evidence, and
  the desired outcome.
- **Larger feature or design:** Start a [GitHub Discussion](https://github.com/NVIDIA/NemoClaw/discussions)
  so the problem and design can settle before implementation.
- **Documentation correction:** Open a focused pull request and follow the
  [documentation contributor guide](docs/CONTRIBUTING.md).
- **Integration, recipe, custom image, or supported solution:** Confirm an accepted product decision
  before implementation. The [product scope gate](AGENTS.md#product-scope-gate) defines this
  requirement and the route for independent community solutions.

Before substantive work begins, a maintainer must record the decision, reason, placement, accountable
maintainer, and validation plan in the issue or linked discussion. Small documentation corrections
and low-risk fixes can proceed directly to a pull request.

Questions also belong in [GitHub Discussions](https://github.com/NVIDIA/NemoClaw/discussions) or on
a related issue.

NemoClaw is under active development. Maintainers review issues, discussions, and pull requests on a
best-effort basis; the project does not guarantee response or review times. See
[Current Priorities](README.md#current-priorities) for planning context, not a delivery commitment.

## Prepare Your Checkout

Install the prerequisites reported by the contributor doctor, then run the supported setup from the
repository root:

```bash
npm run dev:setup
npm run dev:doctor
```

The setup command installs repository-local dependencies, builds and type-checks the CLI and plugin,
and installs Git hooks. It does not install host packages, change accounts or global Git
configuration, accept licenses, create credentials, or create a runtime sandbox. The doctor reports
host, Docker, GitHub authentication, contributor identity, and commit-signing problems without
changing them. Follow its remediation and rerun the doctor until it
passes.

`hadolint` is optional for contributor setup. The doctor warns when it is missing. Dockerfile lint
checks require `hadolint` on your `PATH`. Install it before running those checks.

Setup installs the required OpenShell SDK from the archive shipped with this checkout and verifies its lockfile checksum.
SDK installation does not require GitHub credentials. The doctor also checks that the installed SDK can load.
See the [SDK archive guidance](scripts/vendor/openshell-sdk/README.md) for direct dependency installation and SDK updates.

Use `./scripts/dev-setup.sh --with-runtime` only when the change needs runtime validation. Use
`./scripts/dev-setup.sh --expose-cli` only when you need a development `nemoclaw` command. Run
`npm run agent` to launch the repository-pinned coding agent.

The [setup script](scripts/dev-setup.sh) is the source of truth for setup modes. Contributors who use
a compatible coding agent can use the optional
[onboarding skill](.agents/skills/nemoclaw-contributor-onboard/SKILL.md). The
[agent instructions](AGENTS.md#quick-reference) provide a compact command index.

## Make the Change

Translate the accepted issue or proposed change into observable success criteria. Define the change
boundary and record assumptions that affect behavior, security, data safety, or a supported contract.
Get alignment when reasonable interpretations would produce different outcomes.

Keep every changed line within that boundary. Disclose a necessary scope deviation before making it,
and report unrelated debt separately. Then implement the smallest complete change. Follow the active `AGENTS.md` files and README files for every path you
change; the nearest file owns component-specific rules.

Use these guides to find the relevant contract:

| Work | Owning guidance |
|---|---|
| Repository architecture, code conventions, and product scope | [`AGENTS.md`](AGENTS.md) |
| Ordinary and package-contract tests | [`test/README.md`](test/README.md) |
| Live E2E selection, authoring, and evidence | [`test/e2e/README.md`](test/e2e/README.md) |
| E2E logs and artifacts | [`test/e2e/docs/README.md`](test/e2e/docs/README.md) |
| User documentation | [`docs/CONTRIBUTING.md`](docs/CONTRIBUTING.md) |
| Messaging architecture | [`src/lib/messaging/AGENTS.md`](src/lib/messaging/AGENTS.md) |
| Explanatory text and test titles | [`WRITING.md`](WRITING.md) |
| Available npm commands | [`package.json`](package.json) |
| Git-hook configuration | [`.pre-commit-config.yaml`](.pre-commit-config.yaml) |
| Blueprint image pins | [`AGENTS.md`](AGENTS.md#blueprint-image-pins) |

Do not copy detailed component rules into this guide. Update the owning guide when a change alters a
component contract.

## Validate the Change

Run the narrowest tests and checks that prove the outcome. The owning guides above define test
placement and specialized evidence. Common starting points are:

```bash
npm run test:changed
```

Normal Git hooks validate committed changes. If hooks are missing, stale, or were skipped, repair
[contributor setup](.agents/skills/nemoclaw-contributor-onboard/SKILL.md), then follow the
[publication procedure](.agents/skills/nemoclaw-contributor-create-pr/references/validation.md)
before pushing. The installed pre-push hook runs publication validation; a separate
`npm run validate:pr` is not a substitute. Changed validators must run inside the actual hook's
verified isolation boundary, with Git transport authentication outside it.
Publication validation compares committed changes with refreshed `origin/v0` by default and requires a
clean worktree. A nonempty `GITHUB_BASE_REF` selects `origin/<base>` instead; refresh that same branch
before validation. It checks formatting without applying fixes. Complete formatting and generated-file
updates before the final commit.
When adding or renaming a hook, classify its read-only behavior in
`scripts/checks/read-only-config.mts`; publication validation rejects unclassified hooks.

Repository checks report per-check durations and select checks from the hook file list, including
deletions. `npm run checks:repository` still runs every repository check. Compiler checks reuse a
successful local result only while the recorded inputs and required generated outputs remain unchanged.

Use the commands defined in [`package.json`](package.json) for component type-checking, builds,
documentation validation, or focused test projects. Use repository-wide validation only when the
change has repository-wide impact or targeted validation cannot prove the outcome:

- `npm test` runs every non-live test project.
- `npm run check` runs the repository-wide pre-commit and coverage baseline.

Most focused changes do not require both. Record only checks that actually ran and their results.

### Pi qualification during publication

Local hooks permit publication with pending Pi qualification when image inputs change.
They still reject missing or malformed receipts and inconsistent receipt authority.
Publish through normal hooks, then collect genuine AMD64 and ARM64 receipts from the same successful
managed-image qualification run. Verify the image inputs match the receipt source and commit the receipts
with their matching authority digests. Existing PR authorization covers this sequence across in-scope repairs.
CI enforces the strict check; pending qualification does not establish readiness or merge approval.

### Reviewed SDK archives in PR CI

`CI / Main Branch` packages the approved OpenShell SDK and any approved replacement without executing PR code.
The package token exists only in that job's download step. PR jobs receive no package credentials.
They select a retained archive by the base policy's package identities and verify its checksum against that policy and their lockfiles.
Archives are retained for 90 days and can serve multiple PR commits.

If the archive is missing, run `gh workflow run main.yaml --ref main` and wait for `package-openshell-sdk` to succeed.
Then rerun PR CI. If the base package policy changed, update the PR against `main` before rerunning.
A new SDK version must be approved in the base policy before a PR can install it.

## Submit the Pull Request

Every pull request requires maintainer review. The applicable open-PR limit is defined in
[`.github/pr-limits.json`](.github/pr-limits.json); automation closes a pull request that exceeds it.

Do not add links to unofficial repositories, community collections, wrappers, or templates. The
NVIDIA NemoClaw Community repository is the designated destination for independent solutions; it is
an NVIDIA repository, not an external project. Link to it directly for examples or contribution
instructions. Use [Community Solutions](docs/resources/community-contributions.mdx) when readers
need help choosing the appropriate repository.

Before publication:

1. Rebase or merge the current target branch as required by the repository workflow.
2. Run the applicable validation and keep the branch focused.
3. Use a Conventional Commit message and ensure each commit appears as `Verified` on GitHub.
4. Complete [the pull request template](.github/PULL_REQUEST_TEMPLATE.md), including the Developer
   Certificate of Origin declaration and completed validation evidence.
5. Confirm the diff contains no secrets, API keys, credentials, or unrelated changes.

Contributors must repair commit-signature failures. If a published unverified commit cannot be
replaced, create a compliant branch and pull request. GitHub documents
[commit verification](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification)
and [commit signing](https://docs.github.com/en/authentication/managing-commit-signature-verification/signing-commits).

The [pull request template](.github/PULL_REQUEST_TEMPLATE.md) is the source of truth for description
content and conditional evidence. The [contributor PR skill](.agents/skills/nemoclaw-contributor-create-pr/SKILL.md)
owns the automated publication and review-follow-up workflow. The root
[PR requirements](AGENTS.md#pr-requirements) own repository-specific exceptions.

Every PR includes a collapsed opening [authoring-session report](.agents/skills/nemoclaw-contributor-create-pr/SKILL.md#session-report) comment, including existing and automated PRs.
Post the report when opening a PR, or on the next update to an existing PR.
The PR author or a repository maintainer may post the report, including when taking over an existing or automated PR. CI verifies maintainer eligibility through repository `maintain` or `admin` permission. Use unavailable fields when historical evidence is missing; preserve existing evidence and cutoffs. After posting, rerun a failed metadata job for the current PR revision. Comment events alone do not refresh this check.

After each revision, follow CI and review to completion. Address valid findings with a change, or
explain why they do not apply. Keep the PR description and validation evidence current.
