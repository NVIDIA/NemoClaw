<!--
  SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

# Large models across GPUs results

| | Super 120B BF16 | Ultra 550B NVFP4 |
| --- | --- | --- |
| Model | `nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-BF16` | `nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-NVFP4` |
| Overlay | [`values-vllm-nemotron-3-super-bf16.yaml`](values-vllm-nemotron-3-super-bf16.yaml) | [`values-vllm-nemotron-3-ultra-nvfp4.yaml`](values-vllm-nemotron-3-ultra-nvfp4.yaml) |
| Calculator | `--model super --gpu-type b200 --node-gpus 8` → TP=2, `MAX_REPLICAS=4` | `--model ultra --gpu-type b200 --node-gpus 8` → TP=4, `MAX_REPLICAS=2` |
| Live pod | 2 GPUs, `--tensor-parallel-size 2`, no `--enable-expert-parallel` | 4 GPUs, `--tensor-parallel-size 4`, `--enable-expert-parallel` |
| HPA metric | `gpu_utilization_percent`, target 40% | `gpu_utilization_percent`, target 40% |
| Client | `INFLIGHT=4 MAX_TOKENS=2048 E2E_USERS=10` | `INFLIGHT=8 MAX_TOKENS=2048 E2E_USERS=10` |
| Peak Ready replicas | 4 (eight GPUs) | 2 (eight GPUs) |
| Successful chats / errors | 195 / 0 | 560 / 0 |
| Estimated reply tokens | 66,611 | 178,441 |

Both runs reported `reached_target` and `scale_down_ok` as true.
HPA `REPLICAS` is replica count, not GPU count. Super at four Ready replicas requested 2 × 4 = 8 GPUs. Ultra at two Ready replicas requested 4 × 2 = 8 GPUs.
The CSV does not record Ready count. HPA `currentReplicas` can count a pod that is not Ready yet. The Super fourth replica became Ready after `currentReplicas` reached four. The Ultra second replica became Ready several minutes after `currentReplicas` reached two (compile and autotune on the new pod).
Reply tokens are estimated from reply length (about 4 characters per token), not reported by vLLM.
`local.env` had `MAX_REPLICAS=8`. The calculator exports won, so HPA `spec.maxReplicas` was four for Super and two for Ultra.

## Super HPA timeline (Nemotron 3 Super 120B BF16)

UTC timestamps from `e2e-results/hermes-super/hpa_10users.csv`. Rows are the first sample at each `(currentReplicas, desiredReplicas)` pair.

| Time (UTC) | `currentReplicas` | `desiredReplicas` |
| --- | --- | --- |
| 03:12:29 | 1 | 1 |
| 03:12:31 | 1 | 2 |
| 03:12:46 | 2 | 3 |
| 03:12:59 | 3 | 3 |
| 03:14:31 | 3 | 4 |
| 03:14:45 | 4 | 4 |
| 03:20:28 | 4 | 3 |
| 03:20:43 | 3 | 2 |
| 03:20:58 | 2 | 1 |
| 03:21:14 | 1 | 1 |

After install, `./scripts/get-hpa.sh` printed HPA max 4 at one replica:

```text
GPU utilization rate (avg per pod): current / target
NAME                     GPU UTIL %         MINPODS  MAXPODS  REPLICAS   AGE
hermes-vllm              5.5%/40%           1        4        1          1m
```

At four Ready replicas, `kubectl get deploy,hpa hermes-vllm -n nemoclaw-gpu` printed:

```text
NAME                          READY   UP-TO-DATE   AVAILABLE   AGE
deployment.apps/hermes-vllm   4/4     4            4           32d

NAME                                              REFERENCE                TARGETS     MINPODS   MAXPODS   REPLICAS   AGE
horizontalpodautoscaler.autoscaling/hermes-vllm   Deployment/hermes-vllm   77500m/40   1         4         4          7m11s
```

`77500m` is 77.5% GPU utilization against the 40% target. Four pods were `2/2 Running`. The DGX B200 allocated eight GPUs.

The client printed that HPA wanted four replicas while three were Ready, then that four replicas were Ready, held 60 s, and returned to one replica.

## Ultra HPA timeline (Nemotron 3 Ultra 550B NVFP4)

UTC timestamps from `e2e-results/hermes-ultra/hpa_10users.csv`. Rows are the first sample at each `(currentReplicas, desiredReplicas)` pair.

| Time (UTC) | `currentReplicas` | `desiredReplicas` |
| --- | --- | --- |
| 03:31:42 | 1 | 1 |
| 03:32:38 | 1 | 2 |
| 03:32:54 | 2 | 2 |
| 03:43:47 | 2 | 1 |
| 03:44:02 | 1 | 1 |

At two Ready replicas, `kubectl get deploy,hpa hermes-vllm -n nemoclaw-gpu` printed:

```text
NAME                          READY   UP-TO-DATE   AVAILABLE   AGE
deployment.apps/hermes-vllm   2/2     2            2           32d

NAME                                              REFERENCE                TARGETS   MINPODS   MAXPODS   REPLICAS   AGE
horizontalpodautoscaler.autoscaling/hermes-vllm   Deployment/hermes-vllm   100/40    1         2         2          17m
```

Two pods were `2/2 Running`. The DGX B200 allocated eight GPUs. GPU utilization was 100% against the 40% target.

The client printed that HPA wanted two replicas while one was Ready, then that two replicas were Ready, held 60 s, and returned to one replica.

## What these runs used

- Inference used the in-cluster GPU chart Service `http://nemoclaw-gpu-vllm-metrics-proxy.nemoclaw-gpu.svc.cluster.local:8081/v1`.
- `development` blocked the OpenShell CLI, so each prompt was `fabric-agent-ctl invoke` in the sandbox. The client read each Fabric runtime id from the nemoclaw state directory.
- Super and Ultra weights were already in the vLLM Hugging Face cache on the node, so the first replica became Ready without a multi-hour download. A cold Hugging Face pull can still use the full `ROLLOUT_TIMEOUT=14400`.
- Raw logs (`hpa_10users.csv`, `summary_10users.json`, `client-timeline.jsonl`, sandbox logs) are under `e2e-results/hermes-super/` and `e2e-results/hermes-ultra/` and stay out of git.
