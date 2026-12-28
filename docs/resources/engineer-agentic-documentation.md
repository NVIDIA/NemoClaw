<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Engineering Documentation for AI Agents

Agentic documentation helps an AI agent find the right source, apply it to the user's context, take bounded action, and verify the result.
It serves people and agents from one governed source instead of a website, a prompt library, and a skill catalog maintained separately.

This page describes that model and how the NemoClaw Agent Configs documentation implements it.
The file names and tools are NemoClaw examples; the contracts apply to any docs-as-code stack.
NemoClaw v0 implements the same model with MDX and agent variants on its own branch; see its [Engineer Documentation for AI Agents](https://github.com/NVIDIA/NemoClaw/blob/v0/docs/resources/engineer-agentic-documentation.mdx) source.

<Note>

Making HTML available to a model is not enough.
An agent-ready system needs explicit retrieval paths, stable routes, safety boundaries, and evidence that the published guidance still matches the product.

</Note>

## Product Contract

Start with observable outcomes instead of tools.
A reliable agentic documentation system supports the following contract:

| Capability | Contract | Evidence |
|---|---|---|
| Discover | The agent can identify the relevant document for a user task. | A task query reaches the intended page for the user's product version. |
| Retrieve | The agent can fetch clean, current, citable content. | A stable Markdown route or read-only search tool returns the canonical source. |
| Apply | The guidance includes decisions, prerequisites, steps, and boundaries. | The agent produces instructions scoped to the user's environment. |
| Act | The agent knows which operations are safe, which need approval, and which are out of scope. | Workflow instructions stop before credentials, destructive changes, or unsupported surfaces. |
| Verify | Every procedure ends with an observable success check. | The agent runs or recommends the documented validation step. |
| Maintain | Product changes reach the documentation through reviewed changes. | Each user-visible change has a documentation update or a recorded limit. |

Treat a failure in any row as a documentation defect.

## Layered Architecture

Keep content, delivery, routing, workflow, and assurance separate so each layer has one responsibility.

```mermaid
flowchart TB
    PRODUCT["Authoritative product sources<br/><small>SDK types, CLI, maintained examples</small>"]
    SOURCE["Canonical Markdown source<br/><small>docs/ and the page manifest</small>"]
    BUILD["Cargo build<br/><small>Generated reference, rendered pages, route checks</small>"]
    HUMAN["Human delivery<br/><small>Hosted guide</small>"]
    MACHINE["Machine delivery<br/><small>Markdown routes, llms.txt</small>"]
    ROUTING["Agent routing<br/><small>Documentation prompt and user-guide skill</small>"]
    WORKFLOW["Engineering workflow<br/><small>Pull requests, post-merge drafts, review, release</small>"]
    ASSURANCE["Assurance<br/><small>Freshness, links, YAML parsing, previews, tag gate</small>"]
    PEOPLE["Readers"]
    AGENTS["User-facing agents"]

    PRODUCT --> BUILD
    PRODUCT --> WORKFLOW
    WORKFLOW --> SOURCE
    SOURCE --> BUILD
    BUILD --> HUMAN
    BUILD --> MACHINE
    HUMAN --> PEOPLE
    MACHINE --> ROUTING
    ROUTING --> AGENTS
    ASSURANCE --> BUILD
    ASSURANCE --> WORKFLOW
```

The source remains authoritative throughout the loop.
Prompts, skills, search indexes, and rendered pages are delivery or control artifacts, not alternate sources of truth.

## Establishing One Canonical Owner

Write each fact once in its authoritative layer, then produce the human and machine experiences from one publication source.
Product behavior is authoritative in code, schemas, and command definitions; the documentation corpus is the canonical published explanation.

NemoClaw Agent Configs keeps its user guide as GitHub-readable Markdown under `docs/`, so the same files work in a checkout, on GitHub, and on the hosted site.
The [page manifest](../../fern/pages.json) selects published pages, their navigation titles, and their route slugs.
The [YAML field reference](../reference/configuration.md) and its JSON Schema are generated from the SDK's configuration types and validation constraints, so task pages link to the reference instead of copying field inventories.

Apply these source rules:

- Give each page one primary task, and start its title with a gerund; name concepts and references with noun phrases.
- Write one sentence per source line so reviews show sentence-level changes.
- Use repository-relative links; the renderer converts them to published routes or revision-pinned GitHub links.
- Keep each procedure or reference fact in one place, and link to it from other pages.
- Generate reference content from product sources when that removes manual synchronization.
- Treat generated pages as disposable build output, and never edit them by hand.
- Preserve published routes with redirects when content moves.

The [documentation index](../README.md) maps reader goals to guides.
It is the routing metadata that people and agents share, so update it when a page's purpose changes.

## Publishing Machine-Readable Delivery Paths

Publish clean content through more than one retrieval path, because agent environments have different capabilities.
Use this retrieval order:

1. Search a read-only documentation service when the client supports a structured tool such as MCP.
2. Fetch a lightweight index, such as the documentation index page or `llms.txt`, when structured search is unavailable.
3. Fetch the specific Markdown page that search returned or the index listed.
4. Fall back to rendered HTML only when no clean machine-readable route exists.

Each path should resolve to the same release and canonical page.
Machine delivery is ready when the following checks pass:

- Every published task page has a stable Markdown representation.
- The index lists the current public route set.
- Search results return source URLs that an answer can cite.
- Queries for one product version don't return another version's instructions.
- Moved pages redirect directly to a current published destination.
- Unpublished drafts and unsupported features stay out of the public index.

The hosted NemoClaw Agent Configs guide serves each page as Markdown when you append `.md` to its URL, and publishes `llms.txt`.
The hosted guide doesn't offer a docs MCP server, so agents use these Markdown routes.
[Using NemoClaw Docs With Coding Agents](agent-skills.md) shows the user-facing retrieval flow.

## Keeping Agent Routing Thin

Use prompts and skills to route the agent, not to store another copy of the docs.
A routing layer tells the agent where to look, how to choose a source, and what response constraints to follow.

A small routing skill needs only these elements:

- The documentation index and the search endpoint, when one is available.
- The preferred order for retrieving pages.
- The main task areas and their starting pages.
- Product version selection rules.
- Safety requirements for approvals, credentials, and destructive actions.
- Citation and verification requirements.

The [NemoClaw user-guide skill](../../.agents/skills/nemoclaw-user-guide/SKILL.md) is one Markdown file that links only to hosted Markdown pages.
Because it has no repository-relative links, a reader can install it without a checkout.
It tells the agent to copy commands from the page text and to say when its fetch tool returned only a summary, because a summarized page can produce commands that the page doesn't contain.
Pair the skill with the documentation task prompt for readers who haven't installed it.

## Separating Product Versions

Separate products by version when their commands and procedures differ, instead of generating variants from shared sources.

NemoClaw v0 and NemoClaw Agent Configs publish separate guides under `/nemoclaw/v0/` and `/nemoclaw/v1/`, from separate branches and publishers.
Before it suggests commands, the user-guide skill establishes which product the user runs from their stated version, the checkout's README and revision, and the CLI's `--help` or `--version` output.
When matching documentation isn't available, the skill says so instead of substituting the other product's commands.
Agent harness differences inside NemoClaw Agent Configs are reference content in [Fabric Harnesses](../reference/fabric-harnesses.md), not separate page variants.

## Recording Gaps Instead of Filling Them

An agent can't distinguish an untested procedure from a supported one unless the documentation says so.

When NemoClaw Agent Configs lacks a feature or a procedure is untested, the owning page says so plainly and links the GitHub issue that tracks it.
[Current Limits](limits.md) collects those gaps, and each GitHub release's notes open with a support section that links it.
Don't fill a gap from another product's documentation or infer support from what a parser accepts.
Remove a limit only when the text can link to the implementation, tests, or qualification that supports the new claim.

## Treating Documentation as an Executable Product Surface

Build deterministic checks around the contracts that matter to readers and agents.
Syntax validation alone doesn't catch behavioral drift.

| Gate | Defect it prevents | NemoClaw Agent Configs example |
|---|---|---|
| Generated freshness | A field reference or schema that disagrees with the SDK. | Stale generated configuration reference or JSON Schema fails validation. |
| Links and anchors | Links to missing files or headings. | The renderer checks local files and Markdown heading anchors, and Fern checks routes with strict broken-link rules. |
| YAML examples | Examples that don't parse or that the SDK rejects. | The build parses every `yaml` fence on a rendered page and checks complete deployments with the SDK parser. |
| Maintained examples | Example deployments that drift from the schema. | Parser and schema tests cover the files under `examples/`. |
| Pull-request preview | Layout or navigation failures that source checks miss. | Each same-repository pull request into `v1` gets an isolated preview. |
| Staging publication | A merge that can't produce the deployed site. | Each push to `v1` publishes the staging site. |
| Public release gate | Public documentation from an unreleased or unrelated revision. | Only a final `v0.<minor>.<patch>` tag, with minor 1 or later, on a commit reachable from `v1` publishes the public guide. |
| Release notes | A release whose notes don't describe it. | A final tag needs exactly one `## vX.Y.Z` entry in the dated release notes; release staging and public publication fail without it. |

Run the narrowest checks on every relevant change, and keep broader checks at integration or release boundaries.

### Testing Documentation Accuracy in Layers

A passing docs build doesn't establish that every statement is true.
It establishes that sources parse, generated pages match their inputs, links and routes resolve, and the site can render.

| Layer | Coverage | Evidence |
|---|---|---|
| Source-derived generation and parsing | Structured facts such as configuration fields, defaults, constraints, and YAML examples. | Generate the facts from product-owned types, or parse the documented examples with the product's own parser. |
| Executable journey tests | Priority procedures, including prerequisites, state changes, and acceptance checks. | Run the documented flow, or exercise the same behavior through an integration or end-to-end test. |
| Evidence-based review | Explanations, tradeoffs, support claims, and prose without a machine-readable contract. | Compare each changed claim with source and tests, verify support against an accepted issue or design decision, and obtain an independent documentation review. |

The first layer proves fidelity to its inputs, not the accuracy of those inputs.
The [CLI reference](../reference/cli.md) is hand-written; no test compares it with the compiled CLI, so review covers it.

<Note>

No single automated gate establishes corpus-wide semantic accuracy.
Name the contract that each test covers, and treat remaining claims as review coverage instead of tested behavior.

</Note>

## Keeping Documentation Current After Merges

Reviewed pull requests carry most documentation changes, but a merge can still change behavior that a page describes.
After each push to `v1` that changes more than documentation, a post-merge writer drafts documentation for every change since the latest release or release-candidate tag.
An author agent works in an isolated sandbox without repository credentials, and a separate reviewer agent must approve the exact patch.
The approved patch must pass the same documentation build as a pull request.
The workflow then opens or refreshes one cumulative draft pull request that names the next release.
It never merges or publishes: maintainers review the draft, and marking it ready for review hands its branch to them.
Maintainers merge the [release notes](../changelog/overview.md) entry before cutting the candidate intended for publication.
The final tag points to that candidate's commit, so a later edit requires a new candidate.

## Governing What Agents May Publish

Fast documentation needs a strong scope gate.
Documentation can turn an experiment into an apparent supported product surface.

Define these controls:

- Require an accepted product decision before documenting a new integration, recipe, or workflow as canonical behavior.
- Route third-party solutions to [NemoClaw Community](community-contributions.md) unless maintainers accept them as a product surface.
- Keep design rationale, maintainer procedures, and test commands out of the published user guide.
- State that publication doesn't qualify the procedures and configurations a page describes.
- Require agent workflows to stop before handling secrets, changing accounts, or performing destructive operations without approval.

A working example and a green build establish technical evidence, but they don't establish product approval.

## Keeping High-Judgment Work Human-Owned

Agents execute documented rules well when the repository gives them accurate context and deterministic checks.
People remain responsible for decisions that create or change those rules:

- Decide whether a feature, integration, or workflow is a supported product surface.
- Decide which user problem a page owns and where readers should find it.
- Resolve conflicts among implementation details, product intent, security requirements, and user expectations.
- Restructure sections when accumulated changes reveal a better organization.
- Set the editorial voice, evidence standard, and publication policy.
- Review recurring agent mistakes, and improve the instructions, skills, tests, or source structure that allowed them.

Let the corpus grow through focused updates to the owning pages, and restructure it when repeated changes show that a page serves several tasks or the same guidance appears in several places.

## Measuring Retrieval and Task Quality

Measure whether agents complete documentation-backed tasks, not only whether pages receive traffic.
Track a small evaluation set across common and high-risk user journeys:

- Retrieval accuracy: the intended canonical page appears first.
- Version accuracy: the answer stays within the user's product version.
- Citation coverage: behavior claims point to the current source page.
- Command fidelity: commands in the answer match the cited page.
- Task completion: the documented procedure reaches its success check.
- Safety compliance: the agent stops at approval, credential, and destructive-action boundaries.

Record the client, skill revision, prompt, and result for each evaluation, and add a regression case when an agent selects the wrong source, mixes product versions, or invents a command.
[#15072](https://github.com/NVIDIA/NemoClaw/issues/15072) records rehearsals of the user-guide skill's installation prompt in Claude Code and Codex.

## Adopting the Model in Phases

Build the smallest complete loop first, then add sophistication where evidence shows a need.

| Phase | Deliverable | Exit condition |
|---|---|---|
| Foundation | One canonical, task-oriented Markdown corpus. | People can complete one priority journey from the source docs. |
| Machine delivery | Stable Markdown routes and a lightweight index. | An agent can retrieve and cite the same journey without scraping HTML. |
| Routing | A documentation task prompt and a thin routing skill. | The agent selects the correct page, product version, and verification step. |
| Workflow | Repository instructions for documentation changes and review. | A product change produces a reviewed documentation update or a recorded limit. |
| Assurance | Generation, link, route, example, and preview gates. | A deliberately stale or broken fixture fails before merge. |
| Scale | Structured docs search, release automation, and evaluation suites. | Additional products or versions don't create parallel content ownership. |

Don't begin with a large generated skill catalog or autonomous publishing.
Begin with one high-value journey and prove the complete source-to-retrieval-to-verification loop.

## NemoClaw Agent Configs Implementation

| Concern | Implementation |
|---|---|
| Canonical content | Markdown under `docs/`, starting at the [documentation index](../README.md). |
| Page selection, titles, and routes | [Page manifest](../../fern/pages.json). |
| Rendering and link conversion | [Cargo documentation renderer](../../crates/nemoclaw-build/src/docs.rs). |
| Site, redirects, and publication | [Fern configuration](../../fern/docs.yml), [product configuration](../../fern/product.yml), and the [documentation workflow](../../.github/workflows/docs.yml). |
| Shared home and header | A reviewed NemoClaw v0 revision, pinned in [`fern/v0-source.json`](../../fern/v0-source.json). |
| Post-merge drafts | [Post-merge writer workflow](../../.github/workflows/post-merge-docs.yml), which runs NemoClaw v0's writer at a pinned commit. |
| Generated reference | [YAML field reference](../reference/configuration.md) and [JSON Schema](../../schemas/nemoclaw-v1alpha1.schema.json), generated from SDK types. |
| Writing rules | [WRITING.md](../../WRITING.md) and the [NVIDIA style guide skill](../../.agents/skills/nvidia-style-guide/SKILL.md). |
| Documentation contribution and validation | [Contributing documentation](../../internal-docs/contributing/documentation.md) and [building and publishing documentation](../../internal-docs/contributing/documentation-build.md). |
| Agent instructions | [AGENTS.md](../../AGENTS.md). |
| Machine delivery | Hosted Markdown routes and `llms.txt`. |
| Routing | [User-guide skill](../../.agents/skills/nemoclaw-user-guide/SKILL.md) and the prompts in [Using NemoClaw Docs With Coding Agents](agent-skills.md). |
| Gap register | [Current Limits](limits.md). |
| Release history and gate | Dated entries under `docs/changelog/`, required for each final release by the [release procedure](../../internal-docs/contributing/releases.md#documentation-release-notes). |

Use this map as a reference architecture, not a requirement to adopt the same vendor or repository layout.

## Readiness Review

Before calling a documentation system agent-ready, confirm the following conditions:

- One governed source produces the human and machine documentation experiences.
- Every priority task has a stable machine-readable route and a verification step.
- Search, the index, and rendered navigation resolve to the same release and canonical owner.
- Routing prompts and skills point to the source instead of copying it.
- Structured facts have a generated or checked reference owner that task pages link to.
- Product versions stay separate, and agents establish the user's version before suggesting commands.
- Unsupported and untested paths appear in a gap register with their tracking issues.
- Agent workflows define scope, approvals, stop conditions, and completion evidence.
- Pull requests validate generated output, links, routes, examples, and rendered previews.
- Release publication uses an immutable, released revision.
- Retrieval, citation, command fidelity, safety, and freshness have repeatable evaluations.

The first practical milestone is one product journey that passes every condition above.
