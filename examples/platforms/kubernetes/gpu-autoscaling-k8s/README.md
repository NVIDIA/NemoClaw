<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Complete NemoClaw v1 GPU Autoscaling

| Catalog field | Value |
| --- | --- |
| Description | A complete NemoClaw v1 walkthrough: exclusive 6a-6c and mixed 6d GPU HPA on Agent Configs, with Envoy LeastRequest so Ready GPUs receive work. |
| Industry | Cloud Services |
| Requirements | Kubernetes 1.25+ · Helm 3 or Helm 4 · NVIDIA GPU Operator/DCGM · Metrics Server · Docker Buildx · OpenShell 0.1.12 · Agent Sandbox CRDs · this checkout · experimental |
| NemoClaw | 0.1.0 (`nemoclaw.nvidia.com/v1alpha1`) |
| Harness | OpenClaw, Hermes, or Deep Agents |
| OpenShell | 0.1.12 |

This experimental example runs AI agents inside CPU-only OpenShell sandboxes, one sandbox per end user, while Kubernetes HPA scales GPU inference from **1** to **N** replicas as demand changes. It can run on-prem or in the cloud. The agents are **OpenClaw**, **Hermes**, or **Deep Agents**. GPU inference is the primary compute bottleneck, so HPA adds replicas during traffic spikes and releases idle GPUs when demand falls.

Supported GPU inference runtimes are `ollama`, `vllm`, and `nim`. E2E pairings:

- **6a** OpenClaw + Ollama
- **6b** Hermes + vLLM
- **6c** Deep Agents + NIM
- **6d** OpenClaw + Ollama and Hermes + vLLM

The default chart uses one GPU per replica. Nemotron Super and Ultra use more than one GPU per replica; refer to [7. Large models across GPUs](#7-large-models-across-gpus).

`nemoclaw apply` creates the gateway and sandboxes. The Helm chart in this directory serves inference. Pairing files in this directory ([openclaw-ollama.yaml](openclaw-ollama.yaml), [hermes-vllm.yaml](hermes-vllm.yaml), [deepagents-nim.yaml](deepagents-nim.yaml), [two-runtimes.yaml](two-runtimes.yaml)) are the NemoClaw Agent Configs. Stay in `examples/platforms/kubernetes/gpu-autoscaling-k8s` for every `./scripts/...` command.

Kubernetes HPA scales those inference pods using a Pods **AverageValue** metric (average across Ready pods). Example metrics: **GPU utilization** (target **40%**) and **LLM latency** (target **3000 ms**). `./scripts/set-hpa-metric.sh` switches the metric without changing the runtime or the sandboxes. Set `ENABLE_ENVOY_LB=1` so the Envoy load balancer distributes work across every Ready GPU.

This checkout has no published Fabric agent images ([#12638](https://github.com/NVIDIA/NemoClaw/issues/12638)). Build the CLI bundle and the agent images here. NemoClaw does not place NIM ([#12649](https://github.com/NVIDIA/NemoClaw/issues/12649)); this chart does, with `INFERENCE_RUNTIME=nim`.

## Deployment Architecture

Queries from end users go to the agents running in the sandboxes. One end user, one sandbox, one agent. **One OpenShell gateway** for all sandboxes, created by `nemoclaw apply` (`spec.gateway.target.kubernetes`). These files set `authentication.profile: development`. Only NemoClaw can mint those tokens.

### Envoy LeastRequest for Busy GPUs

Set `ENABLE_ENVOY_LB=1` so the Envoy load balancer distributes Chat Completions across every Ready GPU. That is the installer default. `ENABLE_ENVOY_LB=0` skips Envoy.

```text
CPU sandbox (OpenClaw, Hermes, or Deep Agents)
  → Chat Completions to models.default.base_url
  → Envoy dataplane LeastRequest, maxRequestsPerConnection: 1
  → any Ready GPU pod (metrics-proxy plus ollama, vllm, or nim)
```

| `ENABLE_ENVOY_LB` | Inference path | Result |
| --- | --- | --- |
| `1` | Envoy LeastRequest | Distributes work across every Ready GPU |
| `0` | metrics-proxy ClusterIP | Extra Ready GPUs can stay idle |

The OpenShell HTTPRoute is hostname-unrestricted on ClusterIP port 80 so the sandbox can inject `Authorization: Bearer`. `maxRequestsPerConnection: 1` is required on the Envoy path. Without it, OpenClaw HTTP keep-alive stays on the first GPU and later HPA pods sit at 0% UTIL even when Envoy is installed.

`ENABLE_ENVOY_LB=1` writes the Envoy dataplane **Service DNS**/v1 into the sandbox provider so OpenShell isolated grants match a hostname. A raw dataplane pod IP is reachable from GPU pods, but isolated OpenClaw then fails with `openclaw_invalid_response` and every Ready GPU stays at 0% UTIL. The HPA Job on the GPU node still uses dataplane pod IP:targetPort, because kube-proxy ClusterIP hairpin on this DGX can drop that Job's same-node SYNs. If the Envoy Service name changes, render and apply again.

`ENABLE_ENVOY_LB=0` skips Envoy. Sandboxes then call the metrics-proxy ClusterIP:

```text
http://<release>-metrics-proxy.<gpu-namespace>.svc.cluster.local:8081/v1
```

For 6a, 6b, and 6c, `<gpu-namespace>` is `nemoclaw-gpu`. For 6d, it is the Helm release name.

HPA scales from **1** to **N** inference pods. Each GPU pod is **2/2 Ready** when healthy: the inference runtime (`ollama`, `vllm`, or `nim`) and `metrics-proxy` (auth, `/v1`, health, `/metrics`). The chart generates a local inference API key (Bearer on `/v1`). OpenShell injects it for the sandbox. Do not print that key, do not commit it, and do not bake it into the sandbox image.

Each pairing's client in step 6 sends prompts with `kubectl exec` into `fabric-agent-ctl invoke`. That skips gateway auth. The operator command is `./scripts/invoke.sh`, which runs `openshell sandbox exec`. `development` gives the OpenShell CLI no token, so `invoke.sh` waits until you switch the file to `oidc` and register the gateway. The [HPA-only load test](#hpa-only-load-test) is GPU inference only: it does not create those sandboxes.

The metric **LLM latency** `latency_avg` is chat-completions duration on that GPU pod (in-pod fetch until the full response, including streams). It is the larger of the completed-sample average over the last 30 seconds and the longest in-flight chat on that pod. After 15 seconds with no completed sample and no in-flight chat the gauge publishes 0 so HPA can scale down. That 0 is not 0 ms of latency. `get-hpa.sh` prints milliseconds (`46514/3000` = 46514 ms / 3000 ms). `?` means that pod has not published the gauge yet.

## Prerequisites

Install Kubernetes and make sure `kubectl get nodes` succeeds. This example does not install Kubernetes, the GPU Operator, or a local k3s. Set `KUBECONFIG` and `NEMOCLAW_CLUSTER_KUBECONFIG` to a kubeconfig you control when `~/.kube/config` is missing or does not reach the API.

Nodes can be `linux/amd64` or `linux/arm64`. Build the matching NemoClaw bundle (`linux_amd64` or `linux_arm64`) and Fabric agent images (`linux/amd64` or `linux/arm64`) from this checkout. Kubernetes pulls the GPU-chart image variant that matches each node. NIM selects a model profile for the GPU at startup; confirm that the NIM supports your GPU before you select `INFERENCE_RUNTIME=nim`.

Confirm the following before you build or apply. Cluster setup belongs to the platform operator; NemoClaw does not check it.

| Requirement | What to confirm |
| --- | --- |
| Client access | A kubeconfig and an exact context. NemoClaw never selects a context for you. |
| Agent Sandbox | CRD `sandboxes.agents.x-k8s.io` and a controller in `agent-sandbox-system`. Without the API, the OpenShell chart's preflight stops the gateway install. Refer to [Deploy to Kubernetes](../../../../docs/build-deploy/kubernetes.md#prerequisites). |
| GPU nodes | Allocatable `nvidia.com/gpu`, NVIDIA GPU Operator, and a DCGM exporter. |
| Metrics Server | Present so HPA can read resource metrics. |
| Helm | Helm 3 or 4 on the client that runs `./scripts/install-runtimes.sh`. `nemoclaw apply` uses the bundled Helm provider and does not need a host Helm CLI. |
| Default StorageClass | Present. The managed gateway's SQLite volume uses it. |
| Gateway volume | A **local block-backed** class or volume, not NFS. OpenShell SQLite uses WAL and stalls on NFS (including some `local-path` provisioners that write under shared NFS). Apply then fails with `observation transport failed`. |
| Image build host | Native Linux matching the sandbox nodes, Docker Engine with Buildx, and a containerd image store. Check with `docker buildx version` and `docker info --format '{{json .DriverStatus}}'` for `io.containerd.snapshotter.v1`. |

List node architectures and pick the matching bundle and image platforms:

```bash
kubectl get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.nodeInfo.architecture}{"\t"}GPUs={.status.allocatable.nvidia\\.com/gpu}{"\n"}{end}'
```

Copy [`local.env.example`](local.env.example) to `local.env` (gitignored) and set at least:

- `DCGM_NAMESPACE` to the DCGM exporter namespace (`gpu-operator` for the Helm GPU Operator, `gpu-operator-resources` for the microk8s GPU addon).
- `NEMOCLAW_TARGET_NODE` to one node's Kubernetes hostname when you must keep GPU pods on a single node of a shared cluster. Leave it unset to let the scheduler place them.
- `USE_EXISTING_PROMETHEUS=1` plus `MONITORING_NS` and `PROM_RELEASE` when the cluster already has Prometheus. Do not install a second stack.
- `ENABLE_ENVOY_LB=1` is the documented path (installer default) so sandboxes use Envoy LeastRequest and new GPU replicas can receive chats. Set `ENABLE_ENVOY_LB=0` only to skip Envoy.

## Quick start guide

Set `NEMOCLAW_ROOT` to this checkout. Stay in `examples/platforms/kubernetes/gpu-autoscaling-k8s` for every `./scripts/...` command after the build steps.

```bash
export NEMOCLAW_ROOT="$(git rev-parse --show-toplevel)"
export NEMOCLAW_CLUSTER_KUBECONFIG="${KUBECONFIG:-$HOME/.kube/config}"
# Match the sandbox nodes: linux_amd64 / linux/amd64, or linux_arm64 / linux/arm64
export BUNDLE_PLATFORM=linux_amd64
export IMAGE_PLATFORM=linux/amd64
```

### 1. Checkout

```bash
cd "$NEMOCLAW_ROOT"
```

Work from this revision. There is no published image or installer to pull.

### 2. Confirm GPUs, DCGM, and Agent Sandbox

```bash
kubectl get pods -n "${DCGM_NAMESPACE:-gpu-operator}" -l app=nvidia-dcgm-exporter
kubectl get crd sandboxes.agents.x-k8s.io
kubectl get --raw /apis/agents.x-k8s.io/v1alpha1 >/dev/null
```

### 3. Build the NemoClaw bundle

`rust-toolchain.toml` selects Rust 1.100.0. `cargo ci tools` installs protobuf 36.2 under `.tools/protoc-36.2`. Refer to [Build local artifacts](../../../../docs/build-deploy/build.md).

```bash
cd "$NEMOCLAW_ROOT"
. "${HOME}/.cargo/env"
rustc --version
cargo ci tools
.tools/protoc-36.2/bin/protoc --version
cargo run -p nemoclaw-build -- bundle --platform "$BUNDLE_PLATFORM"
export PATH="$NEMOCLAW_ROOT/dist/${BUNDLE_PLATFORM}/bin:$PATH"
nemoclaw --help
```

`rustc --version` must print `rustc 1.100.0`. `protoc --version` must print `libprotoc 36.2`. Help must list `plan`, `apply`, `export`, and `destroy`. Keep this bundle unchanged while a deployment uses it.

`nemoclaw apply` does not need a host `openshell` binary. Install the OpenShell CLI at the version in [`versions.json`](../../../../versions.json) only if you will run `./scripts/invoke.sh` or `openshell` yourself. Do not install the OpenShell `.deb` package; that installer starts a local user gateway.

### 4. Build Fabric agent images

This checkout does not publish `nc-fabric` images. `cargo images build` needs Docker Buildx on a host whose architecture matches the sandbox nodes. Refer to [Preparing Agent Images](../../../../docs/build-deploy/kubernetes.md#preparing-agent-images) and [Building Agent Images](../../../../docs/build-deploy/build.md#building-agent-images).

Steps 6a, 6b, and 6d need OpenClaw (`openclaw-ollama.yaml`) and Hermes (`hermes-vllm.yaml`). Step 6c also needs Deep Agents (`deepagents-nim.yaml`).

```bash
cd "$NEMOCLAW_ROOT"
docker buildx version
mkdir -p examples/platforms/kubernetes/gpu-autoscaling-k8s/.local
for agent in openclaw hermes deepagents; do
  cargo images build --platform "$IMAGE_PLATFORM" "$agent"
  docker image inspect "nc-fabric:${agent}" --format '{{index .RepoDigests 0}}'
  cargo images export-metadata "nc-fabric:${agent}" \
    --output "examples/platforms/kubernetes/gpu-autoscaling-k8s/.local/${agent}.metadata.json"
done
```

The inspect command prints an index digest. Export it as `OPENCLAW_IMAGE_REF`, `HERMES_IMAGE_REF`, or `DEEPAGENTS_IMAGE_REF` before rendering, or put it in the pairing YAML `image.ref`. Export metadata to a new file; the bundle is checked against that digest. Do not commit `*.metadata.json` or `.local/`.

A local Docker image is not visible to kubelet. Either push the index to a registry the nodes can pull, or import it into **each** node's kubelet containerd store (`ctr -n k8s.io images import`). After a local import, tag the digest reference kubelet uses, not only the `:hermes` / `:openclaw` / `:deepagents` name:

```bash
# On each node that will run sandboxes. Use the node's containerd address.
ctr --address /run/containerd/containerd.sock -n k8s.io images import image.tar
ctr --address /run/containerd/containerd.sock -n k8s.io images tag \
  docker.io/library/nc-fabric:hermes \
  docker.io/library/nc-fabric@sha256:DIGEST
```

Without that digest tag, `imagePullPolicy: IfNotPresent` still tries Docker Hub and the sandbox init container stays in `ErrImagePull`. When images live on only some nodes, pin the sandboxes in [E2E test with multiple end users and sandboxes](#6-e2e-test-with-multiple-end-users-and-sandboxes) or [Apply the mixed sandboxes](#6d-apply-the-mixed-sandboxes).

### 5. Install GPU inference

The installers do not create sandboxes. Run the matching installer before `nemoclaw apply`. Keep `ENABLE_ENVOY_LB=1` (the documented path) so later `render-sandboxes.sh` sends chats through Envoy LeastRequest. `ENABLE_ENVOY_LB=0` skips Envoy.

For 6a, 6b, or 6c, `./scripts/install-runtimes.sh` installs Ollama, vLLM, and NIM in namespace `nemoclaw-gpu`. NIM needs NGC Secrets in that namespace first. Copy `secrets.env.example` to `secrets.env` and paste `NGC_API_KEY`. Do not commit `secrets.env`. To skip NIM, install only that pairing with `INFERENCE_RUNTIME` and `RELEASE` on `./scripts/install-hpa.sh`.

```bash
cd "$NEMOCLAW_ROOT/examples/platforms/kubernetes/gpu-autoscaling-k8s"
DCGM_NAMESPACE=gpu-operator ENABLE_ENVOY_LB=1 ./scripts/install-runtimes.sh
kubectl get deploy,hpa,pods -n nemoclaw-gpu
```

That command prints Deployments and HPAs `hermes-vllm`, `openclaw-ollama`, and `deepagents-nim`. The Services stay `nemoclaw-gpu-vllm-metrics-proxy`, `nemoclaw-gpu-ollama-metrics-proxy`, and `nemoclaw-gpu-nim-metrics-proxy`. Do not keep Helm release `nemoclaw-gpu` in that namespace; those Deployment names collide.

For 6d, install Ollama and vLLM in separate namespaces:

```bash
cd "$NEMOCLAW_ROOT/examples/platforms/kubernetes/gpu-autoscaling-k8s"
DCGM_NAMESPACE=gpu-operator ENABLE_ENVOY_LB=1 ./scripts/install-two-runtimes.sh
kubectl get deploy,hpa,pods -n nemoclaw-gpu-vllm
kubectl get deploy,hpa,pods -n nemoclaw-gpu-ollama
```

That command prints Deployment and HPA `hermes-vllm` in `nemoclaw-gpu-vllm` and `openclaw-ollama` in `nemoclaw-gpu-ollama`. Each HPA ceiling is 8. Two idle replicas occupy two GPUs. A pod that does not fit stays Pending. A quiet runtime holds only the replicas it is still running. Scale-down removes one of those replicas every 10 seconds after a 60 second wait.

If the charts already share namespace `nemoclaw-gpu`, set `GPU_NAMESPACE=nemoclaw-gpu` when you render and load 6d.

Each GPU pod is 2/2 Ready when the runtime has the model and the metrics proxy answers.

Idle replicas still hold GPUs. Steps 6a, 6b, and 6c apply only that pairing's sandboxes. Step 6d applies OpenClaw and Hermes together.

### 6. E2E test with multiple end users and sandboxes

`nemoclaw apply` starts the agents. It creates the OpenShell gateway and one Fabric sandbox per user. Each sandbox runs `fabric-agent-ctl serve` and that pairing's harness. Apply leaves the GPU chart unchanged. Keep the `--state-dir`; destroy needs it.

A sandbox is ready when its `user-NNNN` pod is `1/1 Running`. When those pods are already Running, skip apply.

[`render-sandboxes.sh`](scripts/render-sandboxes.sh) prints a wider file from the pairing YAML. It does not apply. With `ENABLE_ENVOY_LB=1` (the documented path) it points the provider at the Envoy dataplane so LeastRequest can occupy every Ready GPU. With `ENABLE_ENVOY_LB=0` it points at that pairing's metrics-proxy ClusterIP Service in `nemoclaw-gpu`, which can leave new replicas at 0% UTIL. Put the real image digest in `OPENCLAW_IMAGE_REF`, `HERMES_IMAGE_REF`, or `DEEPAGENTS_IMAGE_REF` (or edit `image.ref` in the rendered file) and a new `metadata.uid` before apply. When `NEMOCLAW_TARGET_NODE` is set, the renderer pins every sandbox to that node and sets `allow_driver_config` with `image_pull_policy: if_not_present`. OpenClaw sandboxes also receive PVC `sub_path` mounts under `/sandbox`; run [`prepare-openclaw-volumes.sh`](scripts/prepare-openclaw-volumes.sh) on the rendered file before apply, because OpenClaw 2026.11.13 refuses OpenShell's default workspace volume when `/sandbox` is `0777` without the sticky bit. `.local/` is gitignored. Do not commit it.

| Step | File | Harness | Chart runtime | State directory | Namespace | Users | Client |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [6a OpenClaw + Ollama](#6a-openclaw-with-ollama) | [`openclaw-ollama.yaml`](openclaw-ollama.yaml) | `nvidia.fabric.openclaw` | `ollama` | `.local/gpu-autoscaling-openclaw` | `nemoclaw-v1-gpu-autoscaling-openclaw` | `E2E_USERS=8` | [`client-openclaw.sh`](scripts/client-openclaw.sh) |
| [6b Hermes + vLLM](#6b-hermes-with-vllm) | [`hermes-vllm.yaml`](hermes-vllm.yaml) | `nvidia.fabric.hermes` | `vllm` | `.local/gpu-autoscaling` | `nemoclaw-v1-gpu-autoscaling` | `E2E_USERS=10` | [`client-hermes.sh`](scripts/client-hermes.sh) |
| [6c Deep Agents + NIM](#6c-deep-agents-with-nim) | [`deepagents-nim.yaml`](deepagents-nim.yaml) | `nvidia.fabric.langchain.deepagents` | `nim` | `.local/gpu-autoscaling-deepagents` | `nemoclaw-v1-gpu-autoscaling-dagent` | `E2E_USERS=10` | [`client-deepagents.sh`](scripts/client-deepagents.sh) |
| [6d mixed](#6d-apply-the-mixed-sandboxes) | rendered `.local/openclaw-hermes.yaml` | OpenClaw and Hermes | `ollama` and `vllm`, one release each | `.local/gpu-autoscaling-mixed` | `nemoclaw-v1-gpu-autoscaling-mixed` | 4 OpenClaw, 4 Hermes | [`client.sh`](scripts/client.sh) |

Shared apply settings for 6a, 6b, and 6c:

```bash
cd "$NEMOCLAW_ROOT/examples/platforms/kubernetes/gpu-autoscaling-k8s"
export PATH="$NEMOCLAW_ROOT/dist/${BUNDLE_PLATFORM}/bin:$PATH"
export NEMOCLAW_CLUSTER_KUBECONFIG="${KUBECONFIG:-$HOME/.kube/config}"
```

Leave this watch running. Rows use the pairing names (`hermes-vllm`, `openclaw-ollama`, and `deepagents-nim` when NIM is installed). GPU UTIL, LATENCY, and TOK/S are always shown. Only `gpu_utilization` or `latency_avg` is the HPA scale signal; TOK/S is display-only.

```bash
./scripts/get-hpa.sh -w
```

Each sandbox runs one live Fabric invoke at a time. Overlapping invokes on the same agent return `session_recovery_required`. `E2E_USERS` is GPU concurrency: eight sandboxes can occupy eight Ready GPUs. `MAX_TOKENS` is the maximum reply length. GPU utilization sets it on the client. Latency omits it (`MAX_TOKENS=2048` in the code). The client holds after Ready replicas reach the HPA `maxReplicas` ceiling (`MAX_REPLICAS_HOLD_SEC`, default 180 seconds), then stops new chats. Sandbox pods must be Ready before the client starts. Set `NEMOCLAW_V1_STATE_DIR` to that pairing's apply `--state-dir`. The client finds `terraform.tfstate` there or in `state/`. Switch one release with `NAMESPACE=<gpu-namespace> RELEASE=<release> ./scripts/set-hpa-metric.sh gpu_utilization|latency_avg`. For 6a, 6b, and 6c, that namespace is `nemoclaw-gpu`. For 6d, it is the Helm release name.

The Fabric clients run next to the apply state and use `kubectl exec`. They do not publish a Hermes HTTP port on the cluster node. Set `E2E_OUTPUT_DIR` to keep each run's logs apart. Recorded single-pairing runs are in [`RESULTS-6a.md`](RESULTS-6a.md), [`RESULTS-6b.md`](RESULTS-6b.md), and [`RESULTS-6c.md`](RESULTS-6c.md). Mixed OpenClaw and Hermes on shared 1-GPU charts is in [`RESULTS-6d.md`](RESULTS-6d.md). Each of those files has GPU utilization and LLM latency. Super and Ultra overlays are in [`RESULTS-7.md`](RESULTS-7.md).

Apply writes `terraform.tfstate` in that `--state-dir`, or in a `state/` subdirectory of it. Load clients and `invoke.sh` accept either path. Apply refuses to take over a namespace that already exists, including `nemoclaw-gpu`. OpenClaw, Hermes, and Deep Agents use separate namespaces, so 6a, 6b, and 6c can stay up beside each other. They cannot share a namespace with step 6d.

If apply fails with `observation transport failed` while the gateway pod is not Ready, keep the state directory, wait until the gateway StatefulSet pod is `1/1 Ready`, then run the same `nemoclaw apply` again. Do not change `metadata.uid` or `--state-dir`.

After apply, a gateway prompt is:

```bash
NEMOCLAW_V1_STATE_DIR=.local/gpu-autoscaling ./scripts/invoke.sh
```

Use that pairing's state directory from the table. `development` gives that command no operator token. To use it, set `gateway.target.kubernetes.authentication.profile` to `oidc`, fill `openshell.gateway.oidc`, and set `token.env`. Export a bearer token, apply again with the same state directory, port-forward the gateway, and run `openshell gateway add`. Those `oidc` steps have not been run on a cluster. Until an issuer exists, keep `development` for apply. The load clients below do not need that token.

#### 6a. OpenClaw with Ollama

Eight end users, one OpenClaw sandbox each, Ollama `llama3.2:3b` on the GPUs. HPA scales `openclaw-ollama` from 1 to 8. `ENABLE_ENVOY_LB=1` is the documented path: `render-sandboxes.sh` points `gpu-ollama` at Envoy LeastRequest so successful Chat Completions can occupy idle GPUs. Sandboxes still call `/v1/models` and `/v1/chat/completions` with `GPU_OLLAMA_API_KEY` from the chart Secret. Envoy does not fill GPUs when every invoke fails before `/v1`.

```bash
export NEMOCLAW_AGENT_IMAGE_METADATA="${PWD}/.local/openclaw.metadata.json"
export OPENCLAW_IMAGE_REF="$(docker image inspect nc-fabric:openclaw --format '{{index .RepoDigests 0}}')"
export GPU_OLLAMA_API_KEY="$(kubectl -n nemoclaw-gpu get secret nemoclaw-gpu-ollama-metrics-proxy-inference-api -o jsonpath='{.data.api-key}' | base64 -d)"
ENABLE_ENVOY_LB=1 E2E_USERS=8 ./scripts/render-sandboxes.sh openclaw-ollama > .local/openclaw-ollama-8.yaml
# Put OPENCLAW_IMAGE_REF into image.ref, or edit the rendered file, then:
./scripts/prepare-openclaw-volumes.sh .local/openclaw-ollama-8.yaml
nemoclaw apply --non-interactive --bundle "$NEMOCLAW_ROOT/dist/${BUNDLE_PLATFORM}" \
  --state-dir .local/gpu-autoscaling-openclaw .local/openclaw-ollama-8.yaml
kubectl get pods -n nemoclaw-v1-gpu-autoscaling-openclaw
```

**GPU utilization.** HPA metric `gpu_utilization`, target 40%. `client-openclaw.sh` sends `MAX_TOKENS=2048` with one live invoke per sandbox. Eight sandboxes can occupy eight Ready GPUs. `ENABLE_ENVOY_LB=1` (Envoy LeastRequest) is the documented path that spreads those chats onto new GPUs. Skipping Envoy leaves extra GPUs at 0% UTIL even when HPA has 8 Ready replicas. The client hold (`MAX_REPLICAS_HOLD_SEC`, default 180 seconds) is only so DCGM can show UTIL on pods that already have work. It does not assign chats to idle GPUs. That 3 minute hold is only for this short demo.

```bash
NAMESPACE=nemoclaw-gpu RELEASE=nemoclaw-gpu-ollama ./scripts/set-hpa-metric.sh gpu_utilization
MAX_TOKENS=2048 E2E_USERS=8 ./scripts/client-openclaw.sh
```

**LLM latency.** HPA metric `latency_avg`, target 3000 ms. Omit `MAX_TOKENS`. The client still holds at `maxReplicas` so new pods publish LATENCY instead of `?`.

```bash
NAMESPACE=nemoclaw-gpu RELEASE=nemoclaw-gpu-ollama ./scripts/set-hpa-metric.sh latency_avg
E2E_USERS=8 ./scripts/client-openclaw.sh
```

#### 6b. Hermes with vLLM

Ten end users, one Hermes sandbox each, vLLM on the GPUs. The default chart uses one GPU per replica. For Super 120B BF16 (two GPUs per replica, HPA max 4) or Ultra 550B NVFP4 (four GPUs per replica, HPA max 2), install the overlay in [7. Large models across GPUs](#7-large-models-across-gpus) after this apply. With `ENABLE_ENVOY_LB=1`, `render-sandboxes.sh` points `gpu-vllm` at Envoy LeastRequest. Sandboxes still call `/v1/models` and `/v1/chat/completions` with `GPU_VLLM_API_KEY` from the chart Secret. Public vLLM does not need NGC Secrets.

```bash
export NEMOCLAW_AGENT_IMAGE_METADATA="${PWD}/.local/hermes.metadata.json"
export HERMES_IMAGE_REF="$(docker image inspect nc-fabric:hermes --format '{{index .RepoDigests 0}}')"
export GPU_VLLM_API_KEY="$(kubectl -n nemoclaw-gpu get secret nemoclaw-gpu-vllm-metrics-proxy-inference-api -o jsonpath='{.data.api-key}' | base64 -d)"
ENABLE_ENVOY_LB=1 E2E_USERS=10 ./scripts/render-sandboxes.sh hermes-vllm > .local/hermes-vllm-10.yaml
nemoclaw apply --non-interactive --bundle "$NEMOCLAW_ROOT/dist/${BUNDLE_PLATFORM}" \
  --state-dir .local/gpu-autoscaling .local/hermes-vllm-10.yaml
kubectl get pods -n nemoclaw-v1-gpu-autoscaling
```

**GPU utilization.** `MAX_TOKENS=2048`, one live invoke per sandbox. Hold at 8 Ready is the client flag `MAX_REPLICAS_HOLD_SEC` (default 180 seconds). That 3 minute hold is only for this short demo. You do not need it in practice. Override it on the client. For Super or Ultra, use the client in [7. Large models across GPUs](#7-large-models-across-gpus).

```bash
NAMESPACE=nemoclaw-gpu RELEASE=nemoclaw-gpu-vllm ./scripts/set-hpa-metric.sh gpu_utilization
MAX_TOKENS=2048 E2E_USERS=10 MAX_REPLICAS_HOLD_SEC=180 ./scripts/client-hermes.sh
```

**LLM latency.** Omit `MAX_TOKENS`. The client still holds at `maxReplicas` so new pods publish LATENCY instead of `?`.

```bash
NAMESPACE=nemoclaw-gpu RELEASE=nemoclaw-gpu-vllm ./scripts/set-hpa-metric.sh latency_avg
E2E_USERS=10 ./scripts/client-hermes.sh
```

#### 6c. Deep Agents with NIM

Ten end users, one Deep Agents sandbox each, NIM `nvidia/nemotron-3-nano` on the GPUs. HPA scales `deepagents-nim` from 1 to 8. With `ENABLE_ENVOY_LB=1`, `render-sandboxes.sh` points `gpu-nim` at Envoy LeastRequest. Sandboxes still call `/v1/models` and `/v1/chat/completions` with `GPU_NIM_API_KEY` from the chart Secret. NIM needs the NGC Secrets from step 5. Deep Agents has no remote HTTP client; run this next to the apply state.

```bash
export NEMOCLAW_AGENT_IMAGE_METADATA="${PWD}/.local/deepagents.metadata.json"
export DEEPAGENTS_IMAGE_REF="$(docker image inspect nc-fabric:deepagents --format '{{index .RepoDigests 0}}')"
export GPU_NIM_API_KEY="$(kubectl -n nemoclaw-gpu get secret nemoclaw-gpu-nim-metrics-proxy-inference-api -o jsonpath='{.data.api-key}' | base64 -d)"
ENABLE_ENVOY_LB=1 E2E_USERS=10 ./scripts/render-sandboxes.sh deepagents-nim > .local/deepagents-nim-10.yaml
nemoclaw apply --non-interactive --bundle "$NEMOCLAW_ROOT/dist/${BUNDLE_PLATFORM}" \
  --state-dir .local/gpu-autoscaling-deepagents .local/deepagents-nim-10.yaml
kubectl get pods -n nemoclaw-v1-gpu-autoscaling-dagent
```

**GPU utilization.** `MAX_TOKENS=2048`, one live invoke per sandbox. Ten sandboxes can occupy eight Ready GPUs. Hold at 8 Ready is the client flag `MAX_REPLICAS_HOLD_SEC` (default 180 seconds). That 3 minute hold is only for this short demo.

```bash
NAMESPACE=nemoclaw-gpu RELEASE=nemoclaw-gpu-nim ./scripts/set-hpa-metric.sh gpu_utilization
MAX_TOKENS=2048 E2E_USERS=10 MAX_REPLICAS_HOLD_SEC=180 ./scripts/client-deepagents.sh
```

**LLM latency.** Omit `MAX_TOKENS`. The client still holds at `maxReplicas` so new pods publish LATENCY instead of `?`.

```bash
NAMESPACE=nemoclaw-gpu RELEASE=nemoclaw-gpu-nim ./scripts/set-hpa-metric.sh latency_avg
E2E_USERS=10 ./scripts/client-deepagents.sh
```

#### 6d. Apply the mixed sandboxes

One NemoClaw deployment: four OpenClaw sandboxes and four Hermes sandboxes in namespace `nemoclaw-v1-gpu-autoscaling-mixed`. [`render-mixed-sandboxes.sh`](scripts/render-mixed-sandboxes.sh) reads [`openclaw-ollama.yaml`](openclaw-ollama.yaml) and [`hermes-vllm.yaml`](hermes-vllm.yaml). `ENABLE_ENVOY_LB=1` is the documented path: it points `gpu-ollama` and `gpu-vllm` at Envoy LeastRequest so successful Chat Completions can occupy idle GPUs. `ENABLE_ENVOY_LB=0` attaches each pairing's metrics-proxy ClusterIP `/v1`. The renderer copies harness settings from the pairing files and sets `gateway.target.kubernetes.namespace` to `nemoclaw-v1-gpu-autoscaling-mixed`. The default `metadata.name` is `gpu-autoscaling-openclaw-hermes` (at most 40 characters). It sets `gateway.target.kubernetes.context` from `GATEWAY_CONTEXT` or `kubectl config current-context`. Put each image digest in `OPENCLAW_IMAGE_REF` and `HERMES_IMAGE_REF`, or in the pairing files. NemoClaw rejects YAML anchors, aliases, and merge keys.

When the charts already share namespace `nemoclaw-gpu`, set `GPU_NAMESPACE=nemoclaw-gpu` before you render, and read `GPU_OLLAMA_API_KEY` and `GPU_VLLM_API_KEY` from that namespace. When the images are only on some nodes, set `NEMOCLAW_TARGET_NODE` to that node's Kubernetes hostname. The renderer then pins every sandbox and sets `allow_driver_config` with `image_pull_policy: if_not_present` on the gateway.

```bash
cd "$NEMOCLAW_ROOT/examples/platforms/kubernetes/gpu-autoscaling-k8s"
export PATH="$NEMOCLAW_ROOT/dist/${BUNDLE_PLATFORM}/bin:$PATH"
export NEMOCLAW_CLUSTER_KUBECONFIG="${KUBECONFIG:-$HOME/.kube/config}"
export NEMOCLAW_OPENCLAW_IMAGE_METADATA="${PWD}/.local/openclaw.metadata.json"
export NEMOCLAW_HERMES_IMAGE_METADATA="${PWD}/.local/hermes.metadata.json"
export OPENCLAW_IMAGE_REF="$(docker image inspect nc-fabric:openclaw --format '{{index .RepoDigests 0}}')"
export HERMES_IMAGE_REF="$(docker image inspect nc-fabric:hermes --format '{{index .RepoDigests 0}}')"
export GPU_OLLAMA_API_KEY="$(kubectl -n nemoclaw-gpu get secret nemoclaw-gpu-ollama-metrics-proxy-inference-api -o jsonpath='{.data.api-key}' | base64 -d)"
export GPU_VLLM_API_KEY="$(kubectl -n nemoclaw-gpu get secret nemoclaw-gpu-vllm-metrics-proxy-inference-api -o jsonpath='{.data.api-key}' | base64 -d)"
ENABLE_ENVOY_LB=1 GPU_NAMESPACE=nemoclaw-gpu ./scripts/render-mixed-sandboxes.sh > .local/openclaw-hermes.yaml
./scripts/prepare-openclaw-volumes.sh .local/openclaw-hermes.yaml
nemoclaw apply --non-interactive --bundle "$NEMOCLAW_ROOT/dist/${BUNDLE_PLATFORM}" \
  --state-dir .local/gpu-autoscaling-mixed .local/openclaw-hermes.yaml
kubectl get pods -n nemoclaw-v1-gpu-autoscaling-mixed
```

`user-0000` through `user-0003` are OpenClaw. `user-0004` through `user-0007` are Hermes. Skip apply when those pods are already Running. To update an existing mixed deployment, set `MIXED_UID` (and `MIXED_NAME` if the applied name differs) to the live `metadata` values and keep the same `--state-dir`. Apply cannot move a deployment to another namespace; destroy it, then apply again with the same `--state-dir` and `MIXED_UID`.

[`client.sh`](scripts/client.sh) switches both pairings to the named metric, caps each HPA at four replicas, starts OpenClaw then Hermes so both send while replicas climb, and waits until each pairing has four Ready replicas and all eight GPUs show UTIL above zero. Extra Ready pods above the sandbox count stay idle because isolated sandboxes run one live invoke each. Do not leave one release on GPU utilization and another on latency. GPU utilization starts Hermes with `MAX_TOKENS=2048`, `HERMES_USERS` (default 4), and offset `OPENCLAW_USERS` (default 4), and OpenClaw with `MAX_TOKENS=2048` and `OPENCLAW_USERS` (default 4). Each sandbox has one live invoke. Four OpenClaw users send about half of the 6a chat volume. Four Hermes users send about half of the 6b volume. The Ready hold is `MAX_REPLICAS_HOLD_SEC` 180 seconds, the same short demo hold as 6a and 6b. `DURATION_SEC` defaults to 900 seconds so the mixed run stays in the 10-20 minute range. Lines are prefixed `[openclaw]` or `[hermes]`. Latency omits `MAX_TOKENS`. With no argument, both pairings start when every HPA already uses the same metric.

```bash
export NEMOCLAW_V1_STATE_DIR=.local/gpu-autoscaling-mixed
export V1_NAMESPACE=nemoclaw-v1-gpu-autoscaling-mixed
./scripts/client.sh gpu_utilization
```

```bash
export NEMOCLAW_V1_STATE_DIR=.local/gpu-autoscaling-mixed
export V1_NAMESPACE=nemoclaw-v1-gpu-autoscaling-mixed
./scripts/client.sh latency_avg
```

When the charts share namespace `nemoclaw-gpu`, set `GPU_NAMESPACE=nemoclaw-gpu`. Idle is one Ollama GPU pod and one vLLM GPU pod. Four OpenClaw sandboxes and four Hermes sandboxes send together so each HPA scales from that 1-pod baseline. Each 1-GPU runtime HPA may use `maxReplicas` 8. Extra pods stay Pending when the node is full. Recorded GPU-utilization and LLM-latency runs for that layout are in [`RESULTS-6d.md`](RESULTS-6d.md).

## 7. Large models across GPUs

Use this section when one vLLM replica needs more than one GPU. Complete [5. Install GPU inference](#5-install-gpu-inference) and [6b. Hermes with vLLM](#6b-hermes-with-vllm) first so the Hermes sandboxes exist. Then replace the live `nemoclaw-gpu-vllm` release with one overlay. Command-line `MAX_REPLICAS` and `HPA_VALUES` win over `local.env`. Keep `NEMOCLAW_TARGET_NODE` in `local.env` when GPU pods must stay on one node. One 8-GPU node holds Super or Ultra, not both. Recorded 6b HPA timelines are in [`RESULTS-7.md`](RESULTS-7.md).

A replica is one vLLM pod. Tensor parallel size (TP) is how many GPUs that pod uses for one copy of the model. `VLLM_TENSOR_PARALLEL_SIZE` is vLLM `--tensor-parallel-size`. `GPU_PER_POD` is that pod's `nvidia.com/gpu` request. Set them to the same value; if they differ, `install-hpa.sh` treats `maxGpus` as a replica count and the HPA ceiling is wrong. HPA `maxReplicas` is pod count. Total GPUs at the ceiling is `GPU_PER_POD × MAX_REPLICAS`.

[`scale-across-gpus.sh`](scripts/scale-across-gpus.sh) prints TP and maxReplicas from checkpoint size, GPU memory, and node GPU count:

```text
Minimum GPUs per model = ceiling(checkpoint size ÷ GPU memory)
Maximum replicas = floor(available GPUs ÷ GPUs per pod)
```

| Layout | Super 120B BF16 | Ultra 550B NVFP4 |
| --- | --- | --- |
| Model | `nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-BF16` | `nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-NVFP4` |
| Overlay | [`values-vllm-nemotron-3-super-bf16.yaml`](values-vllm-nemotron-3-super-bf16.yaml) | [`values-vllm-nemotron-3-ultra-nvfp4.yaml`](values-vllm-nemotron-3-ultra-nvfp4.yaml) |
| `VLLM_TENSOR_PARALLEL_SIZE` (TP) | `2` | `4` |
| `GPU_PER_POD` | `2` | `4` |
| `MAX_REPLICAS` (HPA pods) | `4` | `2` |
| GPUs when HPA is at max | 2 × 4 = 8 | 4 × 2 = 8 |
| `--enable-expert-parallel` | No | Yes |
| Client sandboxes | `E2E_USERS=10` (10 concurrent chats) | `E2E_USERS=10` (10 concurrent chats) |

Each layout uses the same order: install the overlay, confirm the idle HPA, leave the watch in another terminal, then send chats.

### Super 120B BF16 (2 GPUs per replica, 4 replicas)

To install Super and load it until 4 replicas are Ready, perform the following steps:

1. Install the overlay. `install-hpa.sh` returns when replica 1 is Ready:

   ```bash
   cd "$NEMOCLAW_ROOT/examples/platforms/kubernetes/gpu-autoscaling-k8s"
   NAMESPACE=nemoclaw-gpu INFERENCE_RUNTIME=vllm RELEASE=nemoclaw-gpu-vllm \
     INFERENCE_MODEL=nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-BF16 \
     HPA_VALUES=values-vllm-nemotron-3-super-bf16.yaml \
     GPU_PER_POD=2 VLLM_TENSOR_PARALLEL_SIZE=2 \
     MAX_REPLICAS=4 ROLLOUT_TIMEOUT=14400 ENABLE_ENVOY_LB=1 \
     ./scripts/install-hpa.sh
   ```

2. Confirm the idle HPA. Expect 1 Ready replica and `MAXPODS` 4. HPA `REPLICAS` is replica count, not GPU count:

   ```bash
   kubectl get deploy,hpa hermes-vllm -n nemoclaw-gpu
   ./scripts/get-hpa.sh
   ```

3. Leave this watch in another terminal:

   ```bash
   cd "$NEMOCLAW_ROOT/examples/platforms/kubernetes/gpu-autoscaling-k8s"
   ./scripts/get-hpa.sh -w
   ```

4. Send chats until 4 replicas are Ready. The client holds that load for 60 seconds, then waits for scale-down to 1:

   ```bash
   cd "$NEMOCLAW_ROOT/examples/platforms/kubernetes/gpu-autoscaling-k8s"
   NAMESPACE=nemoclaw-gpu RELEASE=nemoclaw-gpu-vllm \
     V1_NAMESPACE=nemoclaw-v1-gpu-autoscaling \
     NEMOCLAW_V1_STATE_DIR=.local/gpu-autoscaling \
     INFERENCE_MODEL=nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-BF16 \
     MAX_TOKENS=2048 E2E_USERS=10 \
     MAX_REPLICAS_HOLD_SEC=60 DURATION_SEC=3600 \
     ./scripts/client-hermes.sh
   ```

   While the client holds, the watch shows replica count. `kubectl get deploy,hpa hermes-vllm -n nemoclaw-gpu` prints `4/4` at peak.

A recorded 6b run on an 8-GPU NVIDIA DGX B200 reached 4 Ready replicas, then returned to 1, with 195 successful chats and 0 errors.

### Ultra 550B NVFP4 (4 GPUs per replica, 2 replicas)

Ultra BF16 needs eight B200 GPUs for one replica; this overlay is NVFP4.

To install Ultra and load it until 2 replicas are Ready, perform the following steps:

1. Install the overlay. `install-hpa.sh` returns when replica 1 is Ready:

   ```bash
   cd "$NEMOCLAW_ROOT/examples/platforms/kubernetes/gpu-autoscaling-k8s"
   NAMESPACE=nemoclaw-gpu INFERENCE_RUNTIME=vllm RELEASE=nemoclaw-gpu-vllm \
     INFERENCE_MODEL=nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-NVFP4 \
     HPA_VALUES=values-vllm-nemotron-3-ultra-nvfp4.yaml \
     GPU_PER_POD=4 VLLM_TENSOR_PARALLEL_SIZE=4 \
     MAX_REPLICAS=2 ROLLOUT_TIMEOUT=14400 ENABLE_ENVOY_LB=1 \
     ./scripts/install-hpa.sh
   ```

2. Confirm the idle HPA. Expect 1 Ready replica and `MAXPODS` 2. HPA `REPLICAS` is replica count, not GPU count:

   ```bash
   kubectl get deploy,hpa hermes-vllm -n nemoclaw-gpu
   ./scripts/get-hpa.sh
   ```

3. Leave this watch in another terminal:

   ```bash
   cd "$NEMOCLAW_ROOT/examples/platforms/kubernetes/gpu-autoscaling-k8s"
   ./scripts/get-hpa.sh -w
   ```

4. Send chats until 2 replicas are Ready. `DURATION_SEC=3600` is a ceiling; until replica 2 is Ready, every chat stays on replica 1, and compile and autotune can show a few tens of percent on one GPU of the new pod. The client holds that load for 60 seconds, then waits for scale-down to 1:

   ```bash
   cd "$NEMOCLAW_ROOT/examples/platforms/kubernetes/gpu-autoscaling-k8s"
   NAMESPACE=nemoclaw-gpu RELEASE=nemoclaw-gpu-vllm \
     V1_NAMESPACE=nemoclaw-v1-gpu-autoscaling \
     NEMOCLAW_V1_STATE_DIR=.local/gpu-autoscaling \
     INFERENCE_MODEL=nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-NVFP4 \
     MAX_TOKENS=2048 E2E_USERS=10 \
     MAX_REPLICAS_HOLD_SEC=60 DURATION_SEC=3600 \
     ./scripts/client-hermes.sh
   ```

   While the client holds, the watch shows replica count. `kubectl get deploy,hpa hermes-vllm -n nemoclaw-gpu` prints `2/2` at peak.

A recorded 6b run on an 8-GPU NVIDIA DGX B200 reached 2 Ready replicas, then returned to 1, with 560 successful chats and 0 errors. HPA `currentReplicas` reached 2 in about 72 seconds. The second pod became Ready several minutes later.

## HPA-only load test

This check is GPU inference and HPA only. It does not run steps 6a–6d and it does not create sandboxes.

`./scripts/hpa-load-test-dgx-8xh100.sh` drives synthetic chat completions from `files/load-generator.ts` so HPA can change GPU pod count. GPU utilization is the default. When `ENABLE_ENVOY_LB=1`, that Job sends completions through Envoy LeastRequest (dataplane pod IP, because the Job shares the GPU node). Steps 6a, 6b, and 6c must point the sandbox provider at Envoy Service DNS `/v1`, not the metrics-proxy ClusterIP and not a raw dataplane pod IP. For latency:

```bash
HPA_METRIC=latency_avg HPA_TARGET_LATENCY_MS=3000 ./scripts/hpa-load-test-dgx-8xh100.sh
```

`./scripts/get-hpa.sh` and `./scripts/hpa-watch.sh` print the live metric. `./scripts/hpa-load-test-brev-4xl40s.sh` is the same check for 4× L40S.

## Uninstall

Destroy the sandboxes with the same state directory you applied (6a `.local/gpu-autoscaling-openclaw`, 6b `.local/gpu-autoscaling`, 6c `.local/gpu-autoscaling-deepagents`, 6d `.local/gpu-autoscaling-mixed`):

```bash
nemoclaw destroy --non-interactive --bundle "$NEMOCLAW_ROOT/dist/${BUNDLE_PLATFORM}" \
  --state-dir .local/gpu-autoscaling-mixed
```

When you switch from one of 6a, 6b, 6c, or 6d to another, destroy the previous pairing's state directory, then helm uninstall only the GPU releases that pairing used and that the next pairing does not need. Leave Prometheus, DCGM, and Envoy in place. An idle replica of another runtime still holds one GPU, so 6a, 6b, or 6c cannot reach 8 Ready pods until that release is gone.

`./scripts/hpa-reset.sh` restores an idle HPA without deleting the release. Remove the GPU releases when you are finished with inference. For 6a, 6b, or 6c:

```bash
helm uninstall nemoclaw-gpu-vllm nemoclaw-gpu-ollama nemoclaw-gpu-nim -n nemoclaw-gpu
```

To keep the next pairing's runtime, omit that release from `helm uninstall`.

For 6d:

```bash
helm uninstall nemoclaw-gpu-vllm -n nemoclaw-gpu-vllm
helm uninstall nemoclaw-gpu-ollama -n nemoclaw-gpu-ollama
```

If an earlier install left the same release names in `nemoclaw-gpu-vllm`, `nemoclaw-gpu-ollama`, and `nemoclaw-gpu-nim`, uninstall those leftovers after the sandboxes are Ready. `UNINSTALL_LEGACY_NAMESPACES=1 ./scripts/install-runtimes.sh` does that after the charts in `nemoclaw-gpu` come up.
