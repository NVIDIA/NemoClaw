<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Onboarding Journey Prototype

This is a design for an authoring prototype, not a deployment support claim.
The [accepted scope](scope.md) remains authoritative for SDK, Fabric, and target responsibilities.

## Goal

One Rust journey definition combines a partial desired-state document with guidance about which decisions to ask for or omit.
The authoring library resolves questions using SDK and Fabric schemas, then produces an SDK document only when required decisions are complete.
The example TUI and tree printer consume the same resolver.
No separate journey YAML format is needed for this prototype.

## Domain Model

The [authoring domain model](authoring-domain.md) defines the concepts, ownership, answer transitions, and validation gates implemented by this prototype.
Use it to distinguish reusable journey configuration from a mutable run and its computed resolution.
This page owns the design choices, supported surface, and inspection criteria.

## Partial Document

Parse authored YAML with the SDK's safe YAML limits into a sparse value tree before constructing `Document`.
Keep absence distinct from an explicit `null`, an accepted answer, an SDK suggestion, and an intentional omission.
For the first slice, use a fixed v1 single-sandbox envelope with only the minimum viable structural values.
Do not maintain a second hand-written deployment schema.

Inspect `jsonschema`'s `iter_errors` and structured `evaluate` results from the SDK-generated input schema.
The existing validator reports validity for a complete instance, not whether an incomplete instance can still become valid.
Use its constraints for supplied values and first classify missing, invalid, and deferred full-schema errors conservatively.
Add a bounded partial evaluator for required fields, references, alternatives, and conditionals only after the probe shows which distinctions error classification cannot prove.
Report a constraint as pending when a missing discriminator prevents evaluation; never silently accept an unknown condition.
Reject a supplied value as soon as its applicable constraint is known to fail.
When all required values are resolved, materialize through `Document::parse` so SDK semantic checks and normalization remain authoritative.

## Question Guidance

`ask(field)` prompts even when the partial document supplies a valid value; that value is a suggestion.
An applicable missing field prompts by default, including optional fields in the supported question surface.
`omit(field)` does not prompt for the field: a valid supplied value is kept, and an absent optional field stays unset.
An absent required field and an invalid supplied value are still asked.
An optional question whose schema default is one of its choices cannot be left unanswered, because omitting it selects that choice; an invalid supplied value can still be omitted, which removes it.
`omit(JourneyScope::ActiveAdapterSettings)` does the same for every setting of whichever harness is active, and exact `ask` guidance still asks its setting.
`offer_harnesses` names the harnesses the harness question offers, in order; without it the question offers every harness the catalog advertises.
It is guidance for the question, not a filter on `Capabilities`, which also supplies settings and model schemas.
A base harness that is advertised but not offered stays the suggested answer and joins the menu for that run, so a template that names it still reaches review.
Keep an offered harness the catalog does not advertise, as with other unreachable guidance: the resolver warns, and the menu omits it.
Reject an empty offering, which would leave no choice.
`harness_values` gives a harness starting values by document path: choosing the harness writes each one the document lacks, and choosing another removes each one still unchanged. A base that names the harness keeps its own values. Onboarding starts Pi with its terminal UI, which needs its embedded SDK session off, and with the input kinds and zero cost rates Pi needs for a model it doesn't ship.
`ask_for_harness` adds `ask` guidance that applies only while that harness is chosen. Onboarding asks Pi's route for its maximum response tokens and context window, which Pi needs for a model it doesn't ship.
An asked model extension under a route's `overrides/extensions` takes its schema from the chosen adapter's `extension_schemas.model`, since the SDK leaves extensions open, and is optional, since only the adapter knows which models need it.
Reject other omit scopes, and reject `ask` plus `omit` for the same field or scope.
`JourneyResolution::kept` lists the supplied values that omission kept without asking, so a frontend can show where a template replaced a default.
Fabric determines which native settings exist, apply, and are required; guidance only controls deliberate prompts and omissions.
The resolver checks active native settings even when the definition gives no native prompt guidance.
Keep guidance for a currently unreachable SDK or adapter field and warn in the tree preview instead of rejecting the journey when the field exists in another valid schema branch; it may become reachable after another answer or catalog change.
Reject guidance for a field absent from every SDK branch.
Re-evaluate the current state after every answer and after a descriptor or target change.
Keep independent answers and explain any dependent answer that reopens.
When both the selected route's inference API and model are open, present the API first; either active question may still be answered directly.
`JourneyScope::InferenceApi` does not ask the API when the current preset names a vendor's fixed endpoint and the provider still uses it: the preset's API, or the provider's protocol default, applies.
It asks for a compatible-endpoint preset, an edited endpoint, or no matching preset, and exact `ask` guidance for the API field always asks.
A missing deployment name is suggested from the harness, as `hermes` from `nvidia.fabric.hermes`, so a journey that asks the harness first can name the deployment after it.

## Tree Inspection

Build a deterministic, bounded symbolic question tree from the same resolver used by interactive authoring.
Branch on finite choices and on the omit choice for an optional question.
Represent free input as one valid-value branch and continue when later questions do not depend on its exact value.
When later branches depend on a free value, partition by known schema predicates or mark the branch as dependent on an answer; never present an incomplete branch as complete.
Show the SDK schema and Fabric catalog revisions, unsupported schema constructs, unresolved target evidence, repeated states, and truncation limits in the output.
The printed tree must not include arbitrary supplied native setting values; it may indicate that a suggestion exists.
Tree printing reads fixtures only and does not probe or apply resources.

## Delivery Status

| Slice | Implemented | Remaining work |
| --- | --- | --- |
| Schema probe and partial values | Safe sparse parsing and conservative missing, invalid, and deferred assessment using the SDK schema. | A broader partial evaluator for unresolved SDK constructs. |
| Journey definition | Sparse base, exact and scope guidance, explicit omissions, and target prerequisites. | Additional prerequisite types and a decision on broader optional surfaces. |
| Shared resolver and tree printer | One resolver and answer API for TUI and bounded symbolic inspection. | Broader structural traversal and free-value branch analysis. |
| Fabric and deployment coverage | Adapter, workflow, model, and deployment questions under their owner schemas. | Native model questions before complete SDK projection; complete partial-document coverage. |
| TUI integration | The example uses the new state and resolver for question selection, answers, review, and delegation. | Live requalification against an explicitly configured bundle. |

Each slice works within the bounded single-sandbox surface.
The limits below define what broader coverage still requires.

## Inspection Scenarios

| Scenario | Inspect in printed tree and state |
| --- | --- |
| Minimum viable values | Reach every applicable supported question; show optional omit branches and conditional Fabric questions. |
| Fully supplied | Zero configuration questions; SDK validation passes, while target compatibility is reported separately. |
| Existing example | Keep deliberate prompts and suggestions; include additional applicable settings selected by the definition's scopes. |
| Harness change | Drop inapplicable adapter questions; reopen incompatible dependent values; retain independent answers. |
| Unknown descriptor or target | Mark the branch unverified and explain the missing evidence rather than claiming compatibility. |

First inspect these outputs manually to find omissions or misleading branches.
Add assertions for agreed behavior before relying on the printer as a regression check.

Run `cargo run -p nemoclaw-authoring --example print_journey_tree` from the repository root to print four offline previews:

| Preview | Input | Result |
| --- | --- | --- |
| Minimum viable values | One empty sandbox, with explicit `ask` guidance for the name. | Stops at an unresolved SDK frontier; it does not enumerate every question. |
| Minimum inline scaffold | `crates/nemoclaw-authoring/tests/fixtures/minimum-inline.yaml`: inline harness and inference forms, one route, and an external endpoint. | Asks the deployment, agent, and route names, gateway management, harness, provider kind, and model. `minimally_supplied_inline_envelope_materializes_through_one_resolver` materializes it after those answers and explicit optional omissions. |
| Express | `examples/onboarding/openclaw.yaml`. | Zero questions, with absent optional adapter settings omitted through the `ActiveAdapterSettings` scope. Target compatibility remains a separate assessment. |
| Guided preview | The express template without a route model, with explicit `ask` guidance for the name, harness, runtime, provider, API, and model fields. | Asks each of those fields. |

Starting a journey generates a missing deployment uid, so the uid is never a question.
These previews do not establish complete coverage of arbitrary partial documents.

## Prototype Decisions and Limits

- The SDK exposes a bounded YAML value parser so sparse authoring input uses the same syntax limits as complete documents.
- The sandbox's name is its key under `spec.sandboxes`. A journey keeps that name and addresses the sandbox's fields with it, as in `/spec/sandboxes/assistant/harness/kind`; guidance that names another sandbox is rejected.
- The first partial assessment preserves supplied values and classifies full-schema errors. A compound rule remains deferred unless branch errors prove that adding values cannot satisfy it. The resolver can expand a `oneOf` with a shared required `const` discriminator directly from the SDK schema; this bounded case does not make the assessment a general partial evaluator.
- The tree preview names its inspected surface and prints an unresolved SDK frontier. It follows schema-derived finite choices, including gateway management, the external endpoint branch, and exclusive Sandbox, Agent, and Route forms, without a separate question implementation for those SDK branches. An empty sandbox asks whether to use an inline harness or `harnessRef` before exposing the inline harness kind. It does not enumerate every SDK conditional branch or every combination of independent choices; the TUI calls the mutable resolver after each answer.
- Explicit omission guidance covers SDK fields and adapter settings, either by exact field or through the `ActiveAdapterSettings` scope; it keeps supplied valid values and leaves absent optional values unset. SDK field omission is checked against the generated schema, including when a question scope would otherwise ask that field. The TUI also offers an omit action for optional questions, including native model settings.
- The tree preview redacts suggestion values and authored route names because supplied values may contain sensitive data.
- The tree header identifies the generated SDK input schema by SHA-256 and a catalog-backed Fabric snapshot by its source revision and exact serialized SHA-256. Harness-only capabilities report catalog provenance as unverified.
- Invalid supplied SDK scalar fields become editable questions even without explicit guidance and stay visible in the preview without printing their values. Optional invalid fields can be omitted. A harness without a schema in the current Fabric catalog is marked unverified, so the preview does not claim that no questions remain.
- The first mutable journey state keeps accepted answers and explicit omissions separate from supplied values. It preserves each adapter's settings while changing harnesses and recomputes active questions after every answer. An accepted answer reopened by a changed API, endpoint, or inference preset names that earlier answer in the question and TUI. Missing catalog schemas leave guidance in place with a warning.
- Guidance can ask SDK fields found through object properties, array items, references, and alternative schema branches. A field declared in a later branch stays in the definition and becomes applicable after the selecting answer; guidance for a field absent from every branch is rejected. The resolver preserves authored question order, validates each answer against that field schema, and can complete a partially supplied onboarding document. Missing unconditional scalar fields under known SDK object shapes become questions without guidance, including required leaves beneath an absent parent object. A `oneOf` whose branches share a required, distinct `const` discriminator yields a finite question and exposes required leaves of the selected branch. The resolver also recognizes two exclusive required-field forms directly or within `allOf`, including the sandbox's inline harness versus `harnessRef`. Other conditional alternatives and array structure remain unresolved frontiers.
- `inference:preset` is a guided question over the existing `ProviderPreset` profiles and, on a local managed Docker gateway with qualifying Linux host observations, local `managed-vllm`, `managed-ollama`, and `reuse-local-ollama` choices, not a desired-state field. Each selected route resolves its provider by reference. A changed external preset updates that external provider's connection settings and the selected route's model suggestion, removing any journey-authored `spec.services.<name>` entry. Choosing a local option writes `spec.services.<name>` (without `image`), switches the provider to `serviceRef`, and asks `inference:managed_model`. Pre-authored managed-service templates do not offer presets. API answers belong to the provider; model answers belong to the selected route.
- Adapter settings: the resolver uses Fabric schema traversal for nested adapter settings and conditionals. When root adapter settings have alternatives without a discoverable discriminator, it asks for one schema-validated JSON object instead of declaring the settings unverified. An absent object remains a missing value, and an invalid supplied object is not offered as a suggestion.
- Guidance selectors: `JourneyDefinition::ask` accepts either an exact field or a schema-discovered `JourneyScope`; both use the same state and tree preview. Exact guidance can name nested adapter, workflow, and model settings; the active Fabric schema determines whether each applies or is required. Unreachable guidance is a warning; omission guidance still asks an active required setting that is absent.
- Native settings: the resolver validates them even without native prompt guidance. Supplied adapter and native values remain editable suggestions. `JourneyState::answer` can revisit accepted or omitted native settings using the active Fabric schema. Native workflow questions follow the selected harness before SDK completion; native model questions wait for the SDK's complete Fabric projection.
- References: the resolver follows `harnessRef` and `inferenceRef` to edit their named definitions without creating inline replacements.
- Deployment fields: guidance can review supplied values before unrelated required answers are complete. Once the SDK document is valid, the same field collector also offers SDK-filled defaults for review. Both cases use SDK field lookup for branch selection, answer schema, and requiredness. An optional supplied deployment value can be omitted interactively. A supplied deployment key that the SDK schema does not define becomes an optional question whose only answer is to remove the key.
- Answer safety: changing an SDK discriminator removes supplied fields that only the previous branch defined. An answer that would leave the journey unable to resolve is rejected and the state is unchanged.
- Route order: route selection runs after the selected route's model questions.
- SDK field choices are derived from finite schema alternatives. A runtime change fills a managed gateway engine only when the template did not supply one. An explicitly supplied engine remains authored intent.
- `JourneyState::resolve_with_observations` combines inference model suggestions and target compatibility from one `DiscoveryObservations` in one resolution used by the TUI for questions and review. Inference observations apply to the model suggestions of the current route without restricting custom text: a route with a vendor's recommended models offers those the endpoint lists, and any other route offers the endpoint's models. The request for that read comes from the SDK, as it does for planning, so an omitted API takes the provider's protocol default. A route backed by a managed service has no external catalog to read: it gets no inference suggestions and cannot use bulk acceptance, because its owner checks readiness. Bulk acceptance of remaining suggestions requires an accepted harness, compatible engine and image observations, an advertised selected model. Credential observations don't change the resolution; the review reads them for its summary. A catalog requiring an absent key provides no endpoint-derived suggestions and an informational note; offline vendor recommendations remain available. Bulk acceptance still needs endpoint catalog compatibility, while individual model entry remains available. Target observations reach the desired state only through answers: choosing a runtime writes the engine that answered for it, and the one-local-image answer described below writes the image.
- `discovery_queries` reads the engine, image, inference endpoint, and gateway from an SDK-valid `Document`, so those observations arrive after the choices that make the document valid. Before the first question the TUI reads the engines `nemoclaw_discovery::local_engine_candidates` names from this machine's environment: Docker where the Docker client would connect (`DOCKER_HOST`, then `DOCKER_CONTEXT`, then the configured current context) when that is a Unix socket, otherwise its default socket, and Podman at the user's socket under `XDG_RUNTIME_DIR`, then the rootful socket. On Windows they are named pipes: Docker where the Docker client would connect, with its configuration under `USERPROFILE`, otherwise `npipe:////./pipe/docker_engine`, and Podman at the default machine's `npipe:////./pipe/podman-machine-default`. When exactly one runtime answered, it becomes the suggested runtime, even over a supplied value, and the user still decides. With both or neither, the template's runtime stays the suggestion. Choosing a runtime targets the managed gateway at the engine that answered for it. When that engine is the only one that answered for the chosen runtime and the gateway uses it, the `DeploymentFields` scope does not ask for the engine; with none or several answering, or another authored engine, it asks. When no engine answered for the chosen runtime and no engine is authored, the engine question states that reason beside its missing suggestion, and the target assessment reports it first, ahead of the result of reading the SDK's default engine. On a release or release candidate CLI, `JourneyState::answer_single_agent_images` answers the sandbox image question with the one image the release's `version-pins.json` lists for the harness as soon as the harness is chosen, unless a read rejected it or the template names its own image for the harness it names. The wizard adds no history step for it, so going back from the next question asks for the harness, and the engine's images are not read. Otherwise, at a sandbox image question, once the gateway's engine and the harness are authored, the TUI reads the engine's images whose `io.nemoclaw.fabric.catalog` label installs that harness's runtime and that the engine records by digest. The question offers them newest first and suggests the newest unless its suggestion is one of them. A template's own non-placeholder image for the harness it names is offered first and stays the suggestion even when the engine doesn't hold it; with none, its note links the agent image build instructions. When exactly one image installs the harness and the document names no other, `JourneyState::answer_single_agent_images` records it as the answer, so the question is not asked. The wizard keeps the state before that answer in its history, even when the release also lists the image, so going back from the next question asks the image question, with that image suggested, and going back does not answer it again, nor does a read that lands before the user answers a question. It waits until the harness, runtime, and engine questions are answered, since a different choice there may not hold the image, and the TUI drops keys typed during the read that answered the question. At a managed service's image question, for a vLLM, Ollama, llama.cpp, or NIM service without SSH placement on a managed Docker gateway whose engine is authored, the TUI reads that engine's images whose `org.nemoclaw.backend` label names the service's backend, that carry the other labels `nemoclaw_sdk::services::installers::runtime_image_labels` requires of the service, such as its bearer authentication labels, and, for a NIM service, whose `org.nemoclaw.nim.model` label names the service's model, and that the engine records by digest, newest first. A recipe's own image labels are not read; the plan checks them. With none, a release CLI offers the release's runtime image from `version-pins.json`, and when the read found images it couldn't offer, for a missing digest or label, the question's note keeps that reason and the release image is not chosen without asking; with neither, the note links the runtime image build instructions. When the template already names a schema-valid, non-placeholder image digest, it stays the default choice ahead of discovered or release images, and the image menu allows typing another reference. `JourneyState::answer_single_runtime_images` records a sole offered image unless the document names another image that isn't the template's all-zero placeholder, and the wizard names it on the next question as it does an agent image. Other target observations never change questions; inference observations supplement the offline vendor model choices. Gateway observations are collected but do not affect questions or readiness yet; the welcome screen's GPU read decides whether the provider question offers local NVIDIA NIM.
- On the welcome screen, once this machine's engines have answered, the TUI reads the machine's firmware identity and, on Linux, its memory and GPUs with `nvidia-smi` plus any local loopback Ollama daemon's `/api/tags` inventory (feeding both into the managed vLLM and Ollama choices when the run may offer Express). On a DGX Spark or DGX Station in a run without a template, when exactly one GPU of the platform's hardware profile family is visible and `ServiceHardware::check_compatibility` accepts it, the welcome screen offers Express: a second journey whose base is the platform's OpenClaw example, the document the `SPARK-OPENCLAW` or `STATION-OPENCLAW` live case applies, with its UID, images, ports, and gateway network removed, the answering local Docker engine as the gateway engine, and, on a host with more than one GPU, the selected GPU's UUID in the service's `container.gpuDevices`. That journey omits adapter settings and asks only for what its base leaves out, the two images, which the agent and runtime image reads usually answer. Going back from its first question returns to the welcome screen, where the guided journey stays available. On a DGX host that fails a check, the welcome screen says which. `--express` starts that journey without the offer or fails with the reason; `--no-express` skips the offer and the managed vLLM and Ollama choices. Runs with a template or `--no-express` still read the GPUs, since the same read decides which local NIM models the provider question offers; Esc during the read skips it, and the provider question then says the GPU check was skipped.
- The TUI takes settings schemas from the bundled Fabric catalog for the whole run. It offers the harnesses its journey names, currently OpenClaw, Hermes, then Pi, plus the template's own harness when that is another advertised one. The selected image's catalog only feeds the target assessment, where a harness the image does not advertise is a conflict that blocks `ready_document`.
- SDK assessment and journey completion are separate: a fully supplied document can be SDK-valid while explicit `ask` questions remain. `JourneyResolution::materialized_document` returns the SDK document only when current questions are answered and Fabric schema gaps are cleared. A definition may additionally require compatible engine and image observations. `ready_document` rejects any observed target conflict and waits for compatible evidence when the definition requires it; unknown evidence otherwise remains unverified. The TUI does not reject a runtime choice based on the author's workstation OS.
- The executable example TUI loads a sparse `PartialDocument`, runs `JourneyState`, and saves the `ready_document` as `Document::yaml` writes it, limited to the fields the journey authored, then checks that the file parses back to the same document. The review leads with a summary read from the same document through SDK accessors, including credential and target status, and keeps the same YAML, collapsed until opened, beneath it. Fields nobody supplied or answered stay out of the file, so `plan` fills them with the SDK defaults of the installed version. Resolver errors surface as errors rather than appearing to finish the questionnaire. The default-path and per-example TUI tests exercise this path.

## Vendor Model Recommendations

The named provider presets offer reviewed model catalogs without network or credential reads.
The resolver checks the selected model against the active vendor catalog and reports an unlisted model as custom, without echoing its identifier in the notice.
Recommendations are scoped to the current route and the preset's endpoint and provider kind; they do not follow an edited endpoint to a different server.
Generic compatible endpoints keep manual model entry and have no curated vendor catalog.

A supplied identifier stays the suggested menu choice, including when it is not curated.
Model choices remain suggestions rather than a schema enum, and the symbolic tree keeps this free-input frontier instead of printing supplied model identifiers as finite branches.
An endpoint's catalog carries no tool-calling metadata, so a vendor with curated entries offers only the curated models its endpoint lists, and none of the rest of its catalog.
When the endpoint lists none of the curated entries, the menu offers the models it lists, so the user is not left with only free text.
A list with no usable entry leaves the curated entries as they are.
A settled model that the endpoint does not list adds an informational note on the review, without echoing its identifier.
Keys typed while a model list is being read are dropped when the list arrives, so a keystroke meant for the earlier menu cannot choose from the narrowed one.
Neither source establishes inference support or replaces Fabric validation, target compatibility, or the endpoint evidence required for bulk acceptance.
See [onboarding model catalogs](../../docs/agents-inference/inference.md#onboarding-model-catalogs).

## Alignment to the Intended Model

| Design decision | Prototype behavior | Remaining gap |
| --- | --- | --- |
| One journey definition combines sparse values and guidance | `JourneyDefinition` owns the partial document, exact field guidance, schema-discovered scopes, omissions, and an optional target compatibility prerequisite; it starts `JourneyState` and prints its bounded preview. | Conditional guidance and prerequisites beyond engine and image compatibility are not represented yet. |
| One run separates question selection from answer transitions | A read-only `QuestionResolver` discovers candidates and applies one prompting policy; typed question targets identify answer operations. `JourneyState::answer` validates and applies a decision, while `AuthoredValues`, `DecisionRecord`, and `JourneyPosition` own their respective state. The TUI uses this API for routes, native settings, deployment fields, and evidence-gated bulk acceptance. | Automatic discovery of every missing SDK requirement remains outside the bounded single-sandbox surface; guidance still addresses fields with string selectors. |
| Constraints come from SDK and Fabric | SDK field schemas validate asked values; Fabric schemas determine active settings and detect invalid native model combinations; `Document::parse` is the final SDK gate | The preset is curated authoring policy. SDK conditional branches without a shared required constant discriminator still need a partial evaluator. |
| Asked supplied values are suggestions | The resolver retains supplied values and asks for acceptance; explicit dependency changes name the answer that reopened a question | A changed external schema can invalidate a value without a specific earlier answer to name. |
| Visual inspection uses the same resolver | The tree prints current questions and branches over finite choices returned by the resolver | It still has an explicit unresolved frontier and cannot claim to enumerate the full journey. |

The TUI tests cover the default path, every single-sandbox example, mixed local and hosted routes, discovered model choices, and safe delegation; the authoring tests cover the minimum-inline journey.
This implementation has not been qualified live against an explicitly configured bundle.

## Open Design Questions

The prototype has not settled these; the rules above stand until one is decided.

- **Partial evaluation:** can a partial evaluator cover the generated SDK schema constructs used by the single-sandbox journey without duplicating constraints?
- **Question surface:** which optional schema regions belong to the bounded onboarding question surface?
- **Harness changes:** when a journey switches harness, does it keep adapter-specific guidance for every harness, or change to another journey definition?
- **Unverified targets:** which terminal state should block authoring when SDK-valid YAML exists but Fabric or target compatibility is unverified?
- **Early target observation:** this machine's engines are read before the first question and shape the runtime and engine choices. How can the image catalog be read before the document is SDK-valid, so it can shape the harness choice too?

When implementation settles a question, change the affected rule above and remove the question.
