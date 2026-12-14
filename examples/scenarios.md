<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Deployment Scenarios

Each row names an example, the deployments it creates, and the machine it needs.
On a machine that has everything a row needs, the scenario runner deploys the example unchanged except for the values that bind it to that machine: a fresh deployment UID, free ports and subnet, the Docker engine, and images built from the checkout.
It then runs the QA team's GTC DC test case 005-DEPLOY on the deployment, as the automated test `005-DEPLOY-E2E`: plan without adding a container, volume, network, or image, apply, get `READY` and then `391` from every agent, and destroy.
It reports each deployment's result by run ID, such as `SPARK-HERMES-005-E2E`, and writes it to `results.json` in the run's reports, with the test ID, the tested commit, the result (`pass`, `fail`, or `unrun`), and a link to the run.
A deployment that serves no model is also planned again after apply, which must show no changes; one that serves a model skips that plan, as the hardware cases do, because the integration tests cover unchanged reconciliation without holding a GPU.
Export, reapply, and recovery, which the QA plan's 009-LIFECYCLE covers by hand, belong to the integration tests, which run against fixtures.
A row whose needs the machine lacks is reported as skipped, with the need it lacks, and a paused row is reported as skipped without running.

| On | ID | Scenario | Example | Needs | Model |
|---|---|---|---|---|---|
| ✅ | DOCKER-OPENCLAW | OpenClaw on a managed Docker gateway | [onboarding/openclaw.yaml](onboarding/openclaw.yaml) | docker | stub |
| ✅ | SPARK-HERMES | Hermes with Nemotron Super on DGX Spark | [platforms/docker/vllm/dgx-spark/hermes-dgx-spark.yaml](platforms/docker/vllm/dgx-spark/hermes-dgx-spark.yaml) | linux, arm64, docker, gpu GB10 | Nemotron 3 Super on vLLM |
| ✅ | SPARK-OPENCLAW | OpenClaw with Nemotron Super on DGX Spark | [gtc-dc/openclaw-dgx-spark.yaml](gtc-dc/openclaw-dgx-spark.yaml) | linux, arm64, docker, gpu GB10 | Nemotron 3 Super on vLLM |
| ✅ | STATION-HERMES | Hermes with Nemotron 3.5 Super VL on DGX Station | [gtc-dc/hermes-dgx-station.yaml](gtc-dc/hermes-dgx-station.yaml) | linux, arm64, docker, gpu GB300 | Nemotron 3.5 Super VL on vLLM |
| ✅ | STATION-OPENCLAW | OpenClaw with Nemotron 3.5 Super VL on DGX Station | [gtc-dc/openclaw-dgx-station.yaml](gtc-dc/openclaw-dgx-station.yaml) | linux, arm64, docker, gpu GB300 | Nemotron 3.5 Super VL on vLLM |
| ✅ | RTXSPARKWSL2-HERMES | Hermes with Qwen3.6 35B-A3B NVFP4 on RTX Spark with WSL2 | [gtc-dc/hermes-windows-wsl2-rtx-spark.yaml](gtc-dc/hermes-windows-wsl2-rtx-spark.yaml) | wsl2, arm64, docker, gpu RTX Spark | Qwen3.6 35B-A3B NVFP4 on vLLM |
| ✅ | RTXSPARKWSL2-OPENCLAW | OpenClaw with Qwen3.6 35B-A3B NVFP4 on RTX Spark with WSL2 | [gtc-dc/openclaw-windows-wsl2-rtx-spark.yaml](gtc-dc/openclaw-windows-wsl2-rtx-spark.yaml) | wsl2, arm64, docker, gpu RTX Spark | Qwen3.6 35B-A3B NVFP4 on vLLM |
| ⏸️ | K8S-OPENCLAW, K8S-HERMES | OpenClaw and Hermes on Kubernetes with NVIDIA cloud inference | [gtc-dc/kubernetes-amd64.yaml](gtc-dc/kubernetes-amd64.yaml) | kubernetes, $NVIDIA_INFERENCE_API_KEY | Nemotron 3.5 Super VL, hosted |

The columns mean:

- **ID** names each deployment the example creates, one for each harness, as the QA team's run IDs begin: `PLATFORM-HARNESS`, such as `SPARK-HERMES`. PLATFORM is `SPARK`, `STATION`, `RTXSPARKWSL2`, or `K8S`, as in the QA plan, or `DOCKER` for any host with a Docker engine; HARNESS is the harness the example deploys, such as `HERMES` or `OPENCLAW`.
- **On** is ✅ for a row that belongs in the live suites and ⏸️ for one that doesn't yet, such as a deployment that no runner can host or that hasn't passed on its hardware yet. It is a standing setting for the whole catalog: it doesn't choose what a run tests, and a row that is on isn't evidence that its deployment passed. A row that is on and whose platform is `STATION`, `SPARK`, or `RTXSPARKWSL2` is also a live case in CI, named by its deployment ID in lowercase, such as `station-hermes`, which runs on that platform's runner, as [running live tests](../internal-docs/contributing/live-tests.md#dgx-station-and-spark-on-colossus) describes. RTX Spark cases remain manual during application qualification. To run cases for a pull request, rely on CI's selection from the changed files where enabled, or dispatch a case by ID; don't edit this page for that.
- **Needs** lists what the machine must have: `linux`, `wsl2`, `arm64`, or `amd64` for the host; `docker` for a reachable Docker engine; `gpu NAME` for an NVIDIA GPU whose name contains `NAME`; `kubernetes` for a cluster that `NEMOCLAW_CLUSTER_KUBECONFIG` names; and `$NAME` for a credential in the environment.
- **Model** is `stub` when the runner serves a stub model in place of every inference endpoint the example names, so the row needs no GPU or credential, and every reply is the stub's; otherwise the example's own model answers.

## Run the Scenarios

Build the bundle and the agent images the rows use, then run from the repository root:

```sh
NEMOCLAW_TEST_BUNDLE="$PWD/dist/<platform>" \
  cargo test -p nemoclaw-e2e --test e2e -- scenarios::page --exact --ignored --nocapture
```

Set `NEMOCLAW_SCENARIOS` to a comma-separated list of IDs, such as `SPARK-HERMES`, to run only the rows that name them.
To use a model that already serves on the machine instead of the services an example declares, set `NEMOCLAW_SCENARIO_MODEL_ENDPOINT` to its OpenAI-compatible `/v1` URL, `NEMOCLAW_SCENARIO_MODEL_NAME` to the model it serves, and `NEMOCLAW_SCENARIO_MODEL_KEY` to its bearer key; the row then checks the agent and its deployment but not the model service.
To use agent images built under another `IMAGE_PREFIX`, set `NEMOCLAW_SCENARIO_AGENT_REPOSITORY` to that prefix.
