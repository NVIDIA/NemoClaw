<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Example Variant Audit

The December 10, 2026 audit started from `v1` revision `0b6b3a65` with 65 canonical YAML files.
No parsed `spec` values were identical. Two configurations demonstrated the same behavior as other examples; removing them leaves 63 YAML examples.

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
| [SDK fixtures](../crates/nemoclaw-sdk/tests/fixtures/config), [E2E cases](../crates/nemoclaw-e2e/tests/e2e/hcl), and generated OpenShell contract fixtures | Keep test inputs under their existing test directories. None of the retained public YAMLs was identified as serving only tests. Generated provider fixtures exercise compiled resources and remain separate from user-authored YAML. |

Existing deployments keep their own identities, configurations, and state. Removing a redundant source example does not migrate or modify a deployment.
Revision-pinned tutorials retain their historical paths.
