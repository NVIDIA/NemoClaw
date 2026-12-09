<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Configuration Concerns

A deployment document holds three concerns: the infrastructure, the agent in each sandbox, and how each sandbox runs its agent.
This record says how the v1alpha1 reference groups them and how v1alpha2 lets an agent's definition change without an edit to the deployment document ([#14729](https://github.com/NVIDIA/NemoClaw/issues/14729)).
For v0.1.0, v1alpha1 keeps all three in one document, the single source of truth that the SDK compiles ([#14699](https://github.com/NVIDIA/NemoClaw/issues/14699#issuecomment-7076736462)).
Nothing this record describes for v1alpha2 is implemented yet; [#15205](https://github.com/NVIDIA/NemoClaw/issues/15205) tracks the implementation.

## Three Concerns in One Document

The [field reference](../../docs/reference/configuration.md) groups each type as an infrastructure input, part of the agent definition, or a runtime setting, following `Concern::fields` in the [reference generator](../../crates/nemoclaw-build/src/schema/reference.rs).
A group says what a setting describes, not who may change it.
The v1alpha2 definition file draws its line by access instead, so the deployment keeps every setting that decides what a sandbox reaches or which credentials it receives.

## Agent Definition Files in v1alpha2

An agent can take its Fabric sections from a definition file that `agent.definitionFile` names.
The file holds the sections that NemoClaw passes to Fabric unchanged: `instructions`, `tools`, `skills`, `mcp`, and `workflow`.
The deployment keeps policies, grants, and the sandbox `network` that selects them, and its `agent` keeps `name`, `inference` or `inferenceRef`, `integrations` and `integrationRefs`, and `auth`.
Inference and integrations stay although the reference groups them with the agent, because selecting a provider or an integration attaches its endpoint grants and credential to the sandbox under any network policy.
This deployment fragment takes the researcher's definition from a pinned file:

```yaml
spec:
  sandboxes:
    researcher:
      harness: {kind: nvidia.fabric.openclaw}
      agent:
        name: researcher
        inference:
          routes:
            - name: primary
              providerRef: hosted-nvidia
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

Both fragments omit other required fields, such as the sandbox's `image` and the `hosted-nvidia` provider.

- Editing a definition file cannot change what its sandbox reaches or which of the deployment's credentials it receives.
  NemoClaw grants no network access or credentials for the MCP servers it names, tool lists do not change filesystem permissions, and skill paths name sandbox files that the image or the deployment's mounts supply.
- Inline sections stay in v1alpha2, and `definitionFile` is an alternative to them: an agent with `definitionFile` sets none of the five sections inline, so NemoClaw never merges sections from two places.
- `path` is relative to the deployment document's directory and can leave it through `..` or a symbolic link.
  An absolute path is refused, so the document and its definition files can move together.
  The document holds the path itself, not a [`FileRef`](../../docs/reference/configuration.md#fileref) that names an environment variable, so the document alone names each definition file.
- Only a document read from a path can name a definition file, not one read from standard input or parsed from bytes; diagnostics name the file and line.
- The file is a `NemoClawAgent` document at the deployment's API version, without `metadata`, parsed under the deployment document's YAML restrictions with its own 1 MiB limit.
  Its `spec` takes only the five sections, and any other field, such as `name`, `inference`, or `auth`, is refused.
  It needs a schema and a reference section of its own, and the reference lists `definitionFile` under the agent definition.
- `digest` is optional: `sha256:` followed by the 64 lowercase hexadecimal digits that `sha256sum` prints for the file.
  With a digest, plan refuses a file with other bytes, so changing the definition needs a deployment edit, as changing an image does.
  Without one, the deployment follows the file.
  A digest only pins the file that `path` names; v1alpha2 does not reference an agent definition published elsewhere by digest.
- Several agents can name one file, and each sandbox runs its own copy.

## Lifecycle of a Definition File

- Plan, apply, and `nemoclaw compile` read and check the file, and compile renders its sections as it renders inline ones.
  The intent record keeps the resolved sections with the file's path and digest, apart from the authored `agent`, so destroy, export, and `osh` do not read the file.
- Apply replaces a sandbox when its resolved sections change, as for any agent change.
  An edit that leaves them the same, such as a comment, replaces nothing and only updates the recorded digest, once a pinned digest matches.
- Recovering an interrupted apply reapplies the original configuration, which reads the file again.
  As for any recovery, only the resources that apply left pending must keep their recorded configuration ([state and recovery](architecture.md#state-and-recovery)), so recovery refuses only a pending sandbox whose file now resolves to different sections.
  The refusal names the file and the digest that apply recorded, and a comment-only edit passes.
- Export reads only state, so it writes the applied sections inline under `agent`, and reapplying the export plans no resource change.
  This is an exception to the [definitions and references contract](../../docs/build-deploy/configuration-references.md), under which export preserves each definition's inline or reference form.
- Onboarding keeps writing one document and does not read definition files.

## Upstream Boundaries

The design answers the [upstream boundaries](scope.md#upstream-boundaries) questions as follows:

| Question | Answer |
|---|---|
| Does an upstream component already provide it? | Not for the YAML. Fabric takes one complete configuration, which the deployment generates. OpenTofu provides it for HCL projects. |
| Is NemoClaw the right place to do it? | Yes. The SDK parses the deployment document and assembles each agent's Fabric configuration. |
| Would an experienced OpenTofu user expect it? | Yes. It is the YAML counterpart of keeping part of a configuration in a file of its own. |
| Does it need a patch, a workaround, or a reimplementation? | No. The file holds Fabric's own sections, which NemoClaw passes through unchanged. |
| Which NemoClaw promise does it serve? | Mapping desired state to resources. |

## Validation

The implementing change needs behavioral tests for each refusal: an absolute path, standard input, an inline section beside `definitionFile`, `metadata` or a `spec` field other than the five sections, a wrong `kind` or `apiVersion`, a YAML construct that the deployment document refuses, a file over 1 MiB, a missing file, a malformed digest, and a digest mismatch.
It also needs tests that a comment-only edit replaces no sandbox, that reapplying an export plans no resource change, that recovery after an interrupted apply refuses a pending sandbox whose sections changed and accepts a comment-only edit, and that destroy runs without the file.
