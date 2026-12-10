<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Selecting Examples Programmatically

[catalog.json](catalog.json) lists each canonical YAML under `agents/`, `features/`, `platforms/`, and `onboarding/` once.
Paths are relative to the repository root. Use them with the [shared run procedure](README.md#prepare-and-run-a-yaml-example).
Symlinks under `gtc-dc/` point to these files and have no separate entries.
The [schema](../schemas/example-catalog.schema.json) defines format version `1`.

## Fields

| Field | Meaning |
|---|---|
| `path` | Canonical repository-relative YAML path. |
| `harnesses` | Fabric adapter IDs used by the sandboxes, including shared `harnessRef` definitions. |
| `models` | Model IDs used by inference routes, including shared `inferenceRef` definitions and inline providers. IDs can be serving aliases or placeholders. |
| `gateway` | Management (`managed` or `external`) and sandbox backend (`docker`, `podman`, `kubernetes`, or `openshift`). The inference host can use a different backend. |
| `inferenceRuntimes` | Model-serving software and management. `external` means the operator supplies the endpoint; `unspecified` means its software is unknown. Known external runtimes come from the walkthrough. Empty when no inference is declared. |
| `hardware` | Managed model services' `hardware` objects: profiles or explicit requirements. Empty when none are declared. External endpoint hardware is unknown. Refer to the YAML and SDK for profile defaults and memory budgets. |
| `capabilities` | Tags for what the example demonstrates. The schema lists accepted tags. |
| `purpose` | What the example demonstrates and how it differs from similar examples. |

Arrays describe the whole configuration. Matching a harness and model does not imply every sandbox uses that model.
Check the YAML and its family README for hardware fit, image availability, credentials, and setup.

## Filter the Catalog

Install [`jq`](https://jqlang.org/) and run from the repository root.
This query filters by harness, model, gateway backend and management, runtime, hardware profile, and capability:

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
Remove filters to broaden the selection; a query with no matches prints no paths.
To retrieve metadata by canonical path:

```sh
jq --arg path examples/platforms/kubernetes/hosted-inference/hosted-nvidia.yaml \
  '.examples[] | select(.path == $path)' examples/catalog.json
```

To find examples that declare an AMD64 model host:

```sh
jq -r '.examples[] | select(any(.hardware[]; .architecture == "amd64")) | .path' \
  examples/catalog.json
```

Benchmark tools can use the catalog to select configurations; running benchmarks and collecting results are separate work.
[HCL projects](features/README.md#hcl-projects) are excluded because their variables select hardware and inference at apply time.

## Maintain the Catalog and Guides

When adding, moving, removing, or changing a YAML example:

1. Update its catalog entry. Copy declared fields from the configuration and resolve shared definitions.
2. Review its purpose, capability tags, and any documented external runtime. Do not infer serving software or hardware from a URL or filename.
3. Update the applicable [guides](guides/README.md), family READMEs, and code references. Keep each configuration in one location.
4. Run the SDK catalog validation and guide coverage check:

   ```sh
   cargo test --locked -p nemoclaw-sdk --test integration example_catalog::
   cargo test --locked -p nemoclaw-build --no-default-features --test integration example_guides::
   ```

The catalog test checks the schema, covers every YAML exactly once, and compares metadata with the SDK-parsed configuration.
Purpose, capabilities, and external serving software need manual review.
The guide check requires each YAML under `agents/`, `features/`, and `platforms/` to appear in at least one guide and checks local file links. Review anchors and inclusion in other applicable guides manually.
When removing an external-gateway example, also regenerate the [OpenShell contract fixtures](../crates/nemoclaw-e2e/tests/integration/openshell_contract_fixtures.rs) and retain tests for any distinct behavior.

## Variant and Test Input Audit

The December 10, 2026 audit started from `v1` revision `0b6b3a65` with 65 canonical YAML files.
No parsed `spec` values were identical. Two configurations demonstrated the same behavior as other examples; removing them leaves 63 entries.

| Configurations | Decision and reason |
|---|---|
| Former `features/inference-tuning.yaml` and [agents/openclaw.yaml](agents/openclaw.yaml) | Keep `agents/openclaw.yaml`. Both use the same Responses endpoint, model, and token limit; the retained file also demonstrates explicit Docker image inspection. Redirect documentation and tuning tests to it and remove the redundant generated fixture. |
| Former `agents/local.yaml` and [fabric-openclaw.yaml](agents/fabric-openclaw.yaml) | Keep `fabric-openclaw.yaml` as the external-endpoint baseline. Different example ports and model IDs do not demonstrate different behavior. Tests needing the former model and endpoint use the existing [local SDK fixture](../crates/nemoclaw-sdk/tests/fixtures/config/local.yaml); caller tests and the gateway capability contract use the retained public example. |
| [Other agent configurations](agents/README.md) | Keep one per Fabric adapter, including Nooa Bench and Remote Agent. They demonstrate different settings or protocols. Replace placeholder model names when adapting them. |
| [Onboarding starter](onboarding/openclaw.yaml), [external OpenClaw baseline](agents/fabric-openclaw.yaml), and [tuned OpenClaw](agents/openclaw.yaml) | Keep: managed hosted-inference onboarding, minimal external gateway, and explicit image inspection/Responses tuning are different operations. Authoring tools also consume the starter. |
| [Ollama variants](platforms/docker/ollama/dgx-spark/README.md) | Keep: OpenClaw and Hermes differ in model and required context. The two OpenClaw files distinguish default settings from explicit sequence and output limits. Both require the same GPU target; neither is a CPU alternative. |
| [Spark vLLM variants](platforms/docker/vllm/dgx-spark/README.md) and [Station variants](platforms/docker/vllm/dgx-station/README.md) | Keep: single, shared, and multiple model services; independent sandboxes; harness-specific metadata; and local/hosted routing demonstrate different behavior. Qwen baselines and Nemotron examples have different serving and memory requirements. |
| Spark, Station, and [WSL2](platforms/docker/vllm/rtx-spark-wsl2/README.md) hardware variants | Keep: hardware requirements, runtime settings, and host setup differ. Validation on one target does not cover the others. |
| [Kubernetes](platforms/kubernetes/README.md) and [OpenShift](platforms/openshift/README.md) variants | Keep: external versus managed gateway, OIDC versus development authentication, NodePort versus Route publication, placement, storage, tenant ownership, and autoscaling are distinct. OpenShift also changes namespace identity handling. |
| [Podman variants](platforms/podman/README.md) and Docker examples | Keep: gateway ownership/backend and remote model-host placement differ. Similar inference settings do not make their deployment behavior equivalent. |
| [Travel team YAML, flat HCL, and layered HCL](features/travel-team/README.md); [single-agent travel HCL](features/travel/README.md) | Keep: YAML and HCL offer different booking tools. The HCL layouts show one root module or reusable modules. The single-agent assistant demonstrates a different role and deployment. |
| [SDK fixtures](../crates/nemoclaw-sdk/tests/fixtures/config), [E2E cases](../crates/nemoclaw-e2e/cases), and generated OpenShell contract fixtures | Keep test inputs under their existing test directories. None of the retained public YAMLs was identified as serving only tests. Generated provider fixtures exercise compiled resources and remain separate from user-authored YAML. |

Existing deployments keep their own identities, configurations, and state. Removing a redundant source example does not migrate or modify a deployment.
Revision-pinned tutorials retain their historical paths.
