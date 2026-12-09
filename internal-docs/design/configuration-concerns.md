<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Configuration Concerns

A deployment document holds three concerns: the infrastructure the deployment runs on, the agent in each sandbox, and how each sandbox runs its agent.
This record says how the v1alpha1 reference groups them and what v1alpha2 adds so that an agent's definition can change without an edit to the deployment document ([#14729](https://github.com/NVIDIA/NemoClaw/issues/14729)).
For v0.1.0, v1alpha1 keeps all three in one document, the single source of truth that the SDK compiles ([#14699](https://github.com/NVIDIA/NemoClaw/issues/14699#issuecomment-7076736462)).
Nothing this record describes for v1alpha2 is implemented yet.

## Three Concerns in One Document

The [field reference](../../docs/reference/configuration.md) groups each type as an infrastructure input, part of the agent definition, or a runtime setting, by the `spec` or sandbox field that reaches it.
The [reference generator](../../crates/nemoclaw-build/src/schema/reference.rs) owns this mapping in `Concern::fields`, and generation fails for a `spec` or sandbox field that leads to a type but belongs to no group.
A group says what a setting describes, not who may change it.
The v1alpha2 definition file draws its line by access instead.
Selecting an inference provider or an integration attaches its endpoint grants and credential to the sandbox under any network policy, so the deployment keeps those selections, even though the reference groups them with the agent.

## Agent Definition Files in v1alpha2

An agent can take its Fabric sections from a definition file that `agent.definitionFile` names.
The file holds the sections that an agent sets in v1alpha1 and NemoClaw passes to Fabric unchanged: `instructions`, `tools`, `skills`, `mcp`, and `workflow`.
The deployment's `agent` keeps its `name`, its `inference` or `inferenceRef`, its `integrations` and `integrationRefs`, and its `auth`.
This deployment fragment takes the researcher's definition from a file and pins its content:

```yaml
spec:
  inferenceProviders:
    hosted-nvidia:
      provider: openai
      endpoint: https://integrate.api.nvidia.com/v1
      credential: {env: NVIDIA_INFERENCE_API_KEY}
  sandboxes:
    researcher:
      harness: {kind: nvidia.fabric.openclaw}
      agent:
        name: researcher
        inference:
          routes:
            - name: primary
              providerRef: hosted-nvidia
              overrides:
                model: nvidia/nemotron-3.5-super-vl-120b-a12b
        definitionFile:
          path: agents/researcher.yaml
          digest: sha256:<64 hexadecimal digits>
```

The definition file, `agents/researcher.yaml`, holds the sections under `spec`:

```yaml
apiVersion: nemoclaw.nvidia.com/v1alpha2
kind: NemoClawAgent
spec:
  tools:
    enabled: [read]
  instructions:
    system:
      mode: replace
      content: Research each question and cite every source.
```

Both fragments omit other required fields, such as the sandbox's `image`.

- Editing a definition file cannot change what its sandbox reaches or which of the deployment's credentials it receives.
  NemoClaw grants no network access or credentials for the MCP servers it names, tool lists do not change filesystem permissions, and skill paths name sandbox files that the image or the deployment's mounts supply.
- Each section comes from the deployment's `agent` or from the file, never both; NemoClaw merges nothing.
- `path` is relative to the deployment document's directory, and it can leave that directory through `..` or a symbolic link.
  An absolute path is refused, so the document and its definition files can move together, for example as one repository.
- The SDK resolves the file when its caller supplies the document's path.
  A document read from standard input, or parsed from bytes alone, cannot name a definition file.
  Diagnostics name the file and the line.
- The file is a `NemoClawAgent` document at the deployment's API version, without `metadata`.
  The parser applies the deployment document's YAML restrictions to it, and the 1 MiB limit applies to each file.
- `digest` is optional: `sha256:` followed by the 64 lowercase hexadecimal digits that `sha256sum` prints for the file.
  With a digest, plan refuses a file with other bytes, so changing the definition needs a deployment edit, as changing an image does.
  Without one, the deployment follows the file.
- Several agents can name one file, and each sandbox runs its own copy.

## Lifecycle of a Definition File

- Plan and apply read the file.
  The intent record keeps the resolved sections with the file's path and digest, apart from the authored `agent`, so destroy, export, and `osh` do not read the file.
- Apply replaces a sandbox when its resolved sections change, as for any agent change.
  An edit that leaves them the same, such as a comment, replaces nothing and updates only the recorded digest, after a pinned digest is updated to match.
- Recovering an interrupted apply reapplies the original configuration, which reads the file again.
  Keep the file unchanged, for example under version control with the document, until that apply succeeds; a refusal names the file and its recorded digest.
- Export writes the applied sections inline under `agent`, because export reads only state, and the file can change or disappear after apply.
  Reapplying the export plans no resource change, and the deployment's own document keeps its `definitionFile`.
  This is an exception to the [definitions and references contract](../../docs/build-deploy/configuration-references.md), under which export preserves each definition's inline or reference form.
- `nemoclaw compile` checks the file as plan does and renders the resolved sections as it renders inline ones.
  In an HCL project, OpenTofu's `file()`, `templatefile()`, and modules already keep agent settings in files of their own, as the [travel-team agents module](../../examples/features/travel-team/hcl/modules/agents/main.tf) does.
- Onboarding keeps writing one document and does not read definition files.
- Inline sections stay in v1alpha2; `definitionFile` is an alternative to them, not a replacement.
- The new field is reached through `agent`, so the reference lists its type under the agent definition.
  The `NemoClawAgent` document needs a schema and a reference section of its own.

## Why Not OADL Yet

The Open Agentic Declarative Language (OADL) describes an agent as a package of plain files with a lock that pins every part by digest, which would cover an agent published outside the deployment and referenced by digest.
v1alpha2 does not read OADL packages:

- OADL 0.0.1 is an NVIDIA-internal preview with no release, and NemoClaw cannot depend on a component that is internal and unreleased ([#14699](https://github.com/NVIDIA/NemoClaw/issues/14699#issuecomment-7076736462)).
- Fabric does not load OADL packages ([NVIDIA/NeMo-Fabric#695](https://github.com/NVIDIA/NeMo-Fabric/issues/695)).
  On [NVIDIA/NeMo-Fabric#703](https://github.com/NVIDIA/NeMo-Fabric/issues/703#issuecomment-7268883974), a Fabric developer suggested keeping OADL package loading, lock verification, and mapping to `FabricConfig` in a separate repository, and the reply proposes a generic interface in Fabric for loading a locked package instead.
- Mapping a package onto Fabric's configuration in NemoClaw would reimplement OADL's loader and lock verification, and the [upstream boundaries](scope.md#upstream-boundaries) ask NemoClaw to stop before reimplementing another component's format.

Revisit this decision when OADL has a public release and a loader that Fabric accepts verifies and loads a package.
Where that loader runs and how a package reaches the sandbox would then need a new contract, because NemoClaw sends Fabric one configuration on standard input and writes no files into a sandbox ([bridge commands](fabric-management.md#bridge-commands)).

## Upstream Boundaries

The design answers the [upstream boundaries](scope.md#upstream-boundaries) questions as follows:

| Question | Answer |
|---|---|
| Does an upstream component already provide it? | Not for the YAML. Fabric takes one complete configuration, which the deployment generates, and no public loader reads OADL. OpenTofu provides it for HCL projects. |
| Is NemoClaw the right place to do it? | Yes. The SDK parses the deployment document and assembles each agent's Fabric configuration. |
| Would an experienced OpenTofu user expect it? | Yes. It is the YAML counterpart of keeping part of a configuration in a file of its own. |
| Does it need a patch, a workaround, or a reimplementation? | No. The file holds Fabric's own sections, which NemoClaw passes through unchanged. |
| Which NemoClaw promise does it serve? | Mapping desired state to resources. |

## Alternatives Not Taken

These alternatives were considered and not taken:

| Alternative | Reason |
|---|---|
| Let the definition file select inference providers and integrations | Selecting one attaches its endpoint grants and credential under any network policy, so the file's owner could widen access without a deployment edit. Limiting the file to definitions under its own sandbox would prevent that, at the cost of a registration per sandbox. |
| Move policies and grants into the definition file | The file's owner could declare endpoints and grants that the deployment never names. |
| Reference an agent in a registry by digest | NemoClaw would define, fetch, and authenticate its own agent artifact, which OADL's sources and lock already describe. |
| Accept a complete `FabricConfig` file | The deployment sets its `metadata`, `harness`, and `models`, and parts of its `runtime` and `environment`. The definition file keeps only the sections the agent owns. |
| Name the file through a `FileRef` | A `FileRef` puts the path in an environment variable of the applying host, so the document alone would not say which definition it runs. |
| Add a named `spec.agents` collection selected by `agentRef` | It keeps the agent in the deployment document, so changing the agent still edits that document. |

## Validation

The implementing change needs behavioral tests for each refusal (an absolute path, standard input, a section set in both places, a wrong `kind` or `apiVersion`, a missing file, and a digest mismatch).
It also needs tests that a comment-only edit replaces no sandbox, that reapplying an export plans no resource change, that recovery after an interrupted apply uses the original file, and that destroy runs without the file.
