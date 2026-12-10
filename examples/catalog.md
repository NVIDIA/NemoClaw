<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Selecting Examples Programmatically

[catalog.json](catalog.json) lists each canonical YAML under `agents/`, `features/`, `platforms/`, and `onboarding/` once.
Paths are relative to the repository root and point to the configuration to copy using the [shared run procedure](README.md#prepare-and-run-a-yaml-example).
Event symlinks under `gtc-dc/` are aliases, so they do not receive separate entries.
The [schema](../schemas/example-catalog.schema.json) defines format version `1`.

## Fields

| Field | Meaning |
|---|---|
| `path` | Canonical repository-relative YAML path. |
| `harnesses` | Fabric adapter IDs selected by the sandboxes, including resolved `harnessRef` definitions. |
| `models` | Model IDs selected by inference routes, including resolved `inferenceRef` definitions and inline providers. IDs can be serving aliases or illustrative values. |
| `gateway` | Gateway management (`managed` or `external`) and the gateway/sandbox backend (`docker`, `podman`, `kubernetes`, or `openshift`). A remote inference service's engine does not determine this backend. |
| `inferenceRuntimes` | Model-serving software and its management. `external` means the operator provides the endpoint; `unspecified` means the example does not identify the serving software. Known external runtimes come from the example's walkthrough. An empty array means no inference is declared. |
| `hardware` | Distinct managed model service `hardware` objects, retaining profiles or explicit architecture, compute capability, memory, and driver requirements. An empty array means no managed model hardware requirement is declared; external endpoint hardware remains unknown. Profile defaults and memory budgets remain defined by the SDK and YAML. |
| `capabilities` | Curated tags for behavior the example demonstrates. The schema lists accepted tags. |
| `purpose` | The example's role and the distinction from similar configurations. |

Arrays describe the whole configuration. Matching a harness and model does not imply every sandbox uses that model.
Selection does not establish hardware fit, image availability, live qualification, or benchmark results.
Use the YAML and its family README for credentials, image builds, memory budgets, endpoints, and setup.

## Filter the Catalog

Install [`jq`](https://jqlang.org/) and run from the repository root.
This query combines harness, model, gateway backend and management, runtime, hardware profile, and capability without interpreting filenames or copying configurations:

```sh
jq -r \
  --arg harness nvidia.fabric.hermes \
  --arg model nemotron-3-super \
  --arg backend docker \
  --arg runtime vllm \
  --arg profile dgx-spark \
  --arg capability managed-inference '
  .examples[]
  | select(.harnesses | index($harness))
  | select(.models | index($model))
  | select(.gateway.backend == $backend and .gateway.management == "managed")
  | select(any(.inferenceRuntimes[]; .runtime == $runtime and .management == "managed"))
  | select(any(.hardware[]; .profile == $profile))
  | select(.capabilities | index($capability))
  | .path
' examples/catalog.json
```

The result is `examples/platforms/docker/vllm/dgx-spark/hermes-dgx-spark.yaml`.
Remove predicates to broaden the selection; a query with no matches prints no paths.
To retrieve metadata by canonical path:

```sh
jq --arg path examples/platforms/kubernetes/hosted-inference/hosted-nvidia.yaml \
  '.examples[] | select(.path == $path)' examples/catalog.json
```

For an explicit AMD64 model-host requirement rather than a named profile:

```sh
jq -r '.examples[] | select(any(.hardware[]; .architecture == "amd64")) | .path' \
  examples/catalog.json
```

The catalog provides selection metadata for future benchmark consumers. Execution, scheduling, and results are separate work.
Authored [HCL projects](features/README.md#hcl-projects) remain outside this YAML catalog: their variables can select hardware and inference at apply time, so they do not have one resolved configuration here.

## Maintain the Catalog and Guides

When adding, moving, removing, or changing a YAML example:

1. Update its one catalog entry. Copy declared fields from the configuration; use the SDK's reference resolution when definitions are shared.
2. Review its purpose, capability tags, and any documented external runtime. Do not infer serving software or hardware from a URL or filename.
3. Update applicable [hardware, harness, runtime, model, and capability guides](guides/README.md), plus family READMEs and code references. Keep each configuration in one canonical location.
4. Run the SDK catalog validation and guide coverage check:

   ```sh
   cargo test --locked -p nemoclaw-sdk --test integration example_catalog::
   cargo test --locked -p nemoclaw-build --no-default-features --test integration example_guides::
   ```

The catalog test applies its schema, requires exact canonical path coverage, and compares harnesses, route models, gateway settings, managed runtimes, external inference presence, and declared hardware with the SDK-parsed YAML.
Purpose, capabilities, and the software behind external endpoints need review.
The guide check requires each canonical YAML to appear somewhere across the five guides and rejects missing local file destinations; it does not validate anchors or inclusion in every applicable guide.
When removing an external-gateway example, also regenerate the [OpenShell contract fixtures](../crates/nemoclaw-e2e/tests/integration/openshell_contract_fixtures.rs) and retain tests for any distinct behavior.

## Variant and Test Input Audit

The December 10, 2026 audit started from `v1` revision `0b6b3a65` with 65 canonical YAML files.
Comparing parsed `spec` values found no exact duplicates. Reviewing the purposes and near-duplicates identified two redundant public configurations; consolidation leaves 63 catalog entries.

| Configurations | Disposition and reason |
|---|---|
| Former `features/inference-tuning.yaml` and [agents/openclaw.yaml](agents/openclaw.yaml) | Keep `agents/openclaw.yaml`. Both use the same Responses endpoint, model, and token limit; the retained file also demonstrates explicit Docker image inspection. Redirect documentation and tuning tests to it and remove the redundant generated fixture. |
| Former `agents/local.yaml` and [fabric-openclaw.yaml](agents/fabric-openclaw.yaml) | Keep `fabric-openclaw.yaml` as the external-endpoint baseline. Different example ports and model IDs do not demonstrate different behavior. Tests needing the former model and endpoint use the existing [local SDK fixture](../crates/nemoclaw-sdk/tests/fixtures/config/local.yaml); caller tests and the gateway capability contract use the retained public example. |
| [Other agent configurations](agents/README.md) | Keep one per Fabric adapter, including Nooa Bench and Remote Agent. They demonstrate distinct adapter settings or protocols. A fixture model name is an operator-replaceable value, not evidence that an adapter example is test-only. |
| [Onboarding starter](onboarding/openclaw.yaml), [external OpenClaw baseline](agents/fabric-openclaw.yaml), and [tuned OpenClaw](agents/openclaw.yaml) | Keep: managed hosted-inference onboarding, minimal external gateway, and explicit image inspection/Responses tuning are different operations. Authoring tools also consume the starter. |
| [Ollama variants](platforms/docker/ollama/dgx-spark/README.md) | Keep: OpenClaw and Hermes differ in model and required context. The two OpenClaw files distinguish default settings from explicit sequence and output limits. Both require the same GPU target; neither is a CPU alternative. |
| [Spark vLLM variants](platforms/docker/vllm/dgx-spark/README.md) and [Station variants](platforms/docker/vllm/dgx-station/README.md) | Keep: single, shared, and multiple model services; independent sandboxes; harness-specific metadata; and local/hosted routing demonstrate different behavior. Qwen baselines and Nemotron examples have different serving and memory requirements. |
| Spark, Station, and [WSL2](platforms/docker/vllm/rtx-spark-wsl2/README.md) hardware variants | Keep separate hardware admission, runtime settings, host requirements, and validation limits. They are not interchangeable qualifications. |
| [Kubernetes](platforms/kubernetes/README.md) and [OpenShift](platforms/openshift/README.md) variants | Keep: external versus managed gateway, OIDC versus development authentication, NodePort versus Route publication, placement, storage, tenant ownership, and autoscaling are distinct. OpenShift also changes namespace identity handling. |
| [Podman variants](platforms/podman/README.md) and Docker examples | Keep: gateway ownership/backend and remote model-host placement differ. Similar inference settings do not make their deployment behavior equivalent. |
| [Travel team YAML, flat HCL, and layered HCL](features/travel-team/README.md); [single-agent travel HCL](features/travel/README.md) | Keep: YAML and HCL have documented booking/tool differences; the HCL layouts teach single-root versus module composition. The single-agent travel assistant demonstrates another role and topology. |
| [SDK fixtures](../crates/nemoclaw-sdk/tests/fixtures/config), [E2E cases](../crates/nemoclaw-e2e/cases), and generated OpenShell contract fixtures | Keep test inputs under their existing test directories. None of the retained public YAMLs was identified as serving only tests. Generated provider fixtures exercise compiled resources and remain separate from user-authored YAML. |

Existing deployments keep their own identities, configurations, and state. Removing a redundant source example does not migrate or modify a deployment.
Revision-pinned tutorials retain their historical paths.
