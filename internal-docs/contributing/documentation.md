<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Contributing Documentation

Follow [WRITING.md](../../WRITING.md) for prose and [the design decision](../design/scope.md) for accepted scope.
User-facing guidance lives in `docs/`; design rationale, release procedures, and maintainer validation live in `internal-docs/`.
The [documentation build](documentation-build.md) renders selected pages for Fern; edit the Markdown sources and [page manifest](../../fern/pages.json), not generated MDX.

## Choosing the Page

Use the [documentation index](../../docs/README.md) to find the reader's task.
Read the complete owning page and check its inbound links before editing.
Keep each procedure or reference fact in one place and link to it elsewhere.

The [YAML field reference](../../docs/reference/configuration.md) is generated from Rust types and constraints.
Follow [schema maintenance](configuration-schema.md) to update its sources and regenerate it.

- Build, deployment, model, recipe, agent, SDK, and SSH instructions belong in their task guides.
- Maintainer test commands belong in [testing.md](testing.md) and its fixture or live guides.
- Architecture rationale belongs in [design/](../design/architecture.md), not the published user guide.
- Test results belong in CI results and the commit bodies that rely on them, not in documentation pages.
- Source notices and fixture provenance stay beside their artifacts.

The user-guide structure is scaffolded in the [documentation index](../../docs/README.md).
When v1 lacks a feature or a procedure is untested, say so plainly and link the GitHub issue that tracks it.
File an issue if none exists, and add the limit to [current limits](../../docs/resources/limits.md).
Do not write **TBD**, fill the gap from main's documentation, or infer support from parser acceptance.
Remove a limit only when the text can link to the implementation, tests, or scoped qualification that supports the new claim.

State a qualification limit as a property of the current code, not as a past test result; do not imply that a configuration is tested without a test that covers it.

## Writing the Procedure

Give each page one primary task, with descriptive headings and one prose sentence per source line.
Start the title and each task heading with a gerund, such as *Configuring a Managed Gateway*; name concepts and references with noun phrases, such as *Support Matrix*.
Add the SPDX Apache-2.0 header to new documentation and preserve upstream notices.
For operational instructions:

1. State prerequisites and effects on resources, credentials, and external services before the commands.
2. Give commands from a named working directory.
3. Explain the expected result, how to verify it, and how to recover from a partial failure.

Example image pins and deployment IDs do not authorize access to the original deployment's resources.
Use relative file links and existing heading anchors.
Keep Fern components such as tabs, anchors, and admonitions unless a documentation maintainer agrees to remove them; the published site is the primary reading surface for `docs/`.
To link to content in a tab, name the file and select the tab with a query, such as `install.md?language=linux#installing-on-linux-or-macos`, and put an `<a name>` with the same name beside the tab's `<Anchor>`.
Fern selects the tab from the query; GitHub ignores the query and scrolls to the `<a name>`.
When moving content, update inbound links and the index; retain old paths or anchors only when they have consumers.

## Validating and Reviewing

Verify changed commands against their parser, script, or executable help, and check local links and anchors.
Run `cargo run --locked -p nemoclaw-build -- fern check` from the repository root to check the generated reference, local links, and Fern routes; [tool prerequisites](documentation-build.md#validating-locally) apply.
The documentation build parses every `yaml` and `yml` fenced example on rendered pages and checks complete deployments with the SDK parser.
Keep fragments syntactically valid; put settings for different YAML locations in separate fences.
Fragment parsing checks syntax only; maintained complete examples have separate parser, schema, and adapter-contract tests.
For structural changes, account for moved or removed content.
Run the repository checks required by [AGENTS.md](../../AGENTS.md) and `git diff --check`; report checks that could not run and why.
Documentation-only changes need no new runtime tests or live resources.

Obtain an independent documentation review with the reader's task, changed content, validation results, and writing guide.
Resolve factual errors, missing prerequisites, broken links, and writing findings before handoff.
Give the pull request a `docs:` title and describe the problem and the change as the [pull request template](../../.github/PULL_REQUEST_TEMPLATE.md) asks; its description becomes the squash commit's message.
