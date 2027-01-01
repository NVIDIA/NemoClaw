<!--
  SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

# Mixed OpenClaw and Hermes results

GPU-utilization and LLM-latency 6d runs on an NVIDIA DGX B200 with eight allocatable GPUs.
Helm releases `nemoclaw-gpu-ollama` and `nemoclaw-gpu-vllm` shared namespace `nemoclaw-gpu`.

4 OpenClaw sandboxes and 4 Hermes sandboxes in `nemoclaw-v1-gpu-autoscaling-mixed`. Each HPA `maxReplicas` is capped at that sandbox count during the client so neither pairing can steal GPUs. `HPA_SHARED_GPU_CEILING=1` so each HPA ceiling is 8 on a shared 8-GPU node.

## GPU utilization

| | OpenClaw + Ollama | Hermes + vLLM |
| --- | --- | --- |
| Model | `llama3.2:3b` | `nvidia/NVIDIA-Nemotron-3-Nano-4B-FP8` |
| GPUs per pod | 1 | 1 |
| HPA `spec.maxReplicas` | 8 | 8 |
| HPA metric | `gpu_utilization_percent`, target 40% | `gpu_utilization_percent`, target 40% |
| Client | `MAX_TOKENS=2048 MAX_REPLICAS_HOLD_SEC=1800`, 4 users | `MAX_TOKENS=2048 MAX_REPLICAS_HOLD_SEC=1800`, 4 users |
| Peak `currentReplicas` | 4 | 4 |
| Peak Ready replicas | 4 | 4 |
| Successful chats / errors | 144 / 0 | 773 / 0 |
| Estimated reply tokens | 89399 | 90126 |

The node has one pool of eight GPUs. Each runtime HPA ceiling is 8. Extra pods stay Pending when the node is full.
HPA `REPLICAS` is replica count, not GPU count. Reply tokens are estimated from reply length (about 4 characters per token).

### `get-hpa.sh`

```text
HPA — scaling on GPU utilization (current / target). LATENCY and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
hermes-vllm              85.5%/40%    93.5%      1359.5   117.75/s 1        4        4          1h
openclaw-ollama          88%/40%      88%        4123.75  51.25/s  1        4        4          1h

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
hermes-vllm-fm9tk        2/2     Running     99%        2129     80/s     19h
hermes-vllm-gm4dv        2/2     Running     82%        1245     223/s    10m
hermes-vllm-jpz9p        2/2     Running     97%        922      63/s     11m
hermes-vllm-rcddh        2/2     Running     96%        1142     105/s    10m
openclaw-ollama-5bcqf    2/2     Running     83%        3919     45/s     10m
openclaw-ollama-7mz6v    2/2     Running     84%        5075     78/s     10m
openclaw-ollama-lmmgr    2/2     Running     85%        5273     77/s     1h
openclaw-ollama-sq69n    2/2     Running     100%       2228     5/s      10m

GPUs
GPU    NODE         UTIL     NAME
GPU 0  node       97%      hermes-vllm-jpz9p
GPU 1  node       100%     openclaw-ollama-sq69n
GPU 2  node       99%      hermes-vllm-fm9tk
GPU 3  node       85%      openclaw-ollama-lmmgr
GPU 4  node       83%      openclaw-ollama-5bcqf
GPU 5  node       82%      hermes-vllm-gm4dv
GPU 6  node       84%      openclaw-ollama-7mz6v
GPU 7  node       96%      hermes-vllm-rcddh
```

### OpenClaw client table

```text
User     Sandbox      Successful chats    err  est. tokens
-------- ------------ ---------------- ------ ------------
user 0   user-0000                  44      0        23465
user 1   user-0001                  39      0        21605
user 2   user-0002                  30      0        21444
user 3   user-0003                  31      0        22885
-------- ------------ ---------------- ------ ------------
total                              144      0        89399
```

### Hermes client table

```text
User     Sandbox      Successful chats    err  est. tokens
-------- ------------ ---------------- ------ ------------
user 4   user-0004                 192      0        32556
user 5   user-0005                 179      0        27847
user 6   user-0006                 196      0        24206
user 7   user-0007                 206      0         5517
-------- ------------ ---------------- ------ ------------
total                              773      0        90126
```

## LLM latency

| | OpenClaw + Ollama | Hermes + vLLM |
| --- | --- | --- |
| Model | `llama3.2:3b` | `nvidia/NVIDIA-Nemotron-3-Nano-4B-FP8` |
| GPUs per pod | 1 | 1 |
| HPA `spec.maxReplicas` | 8 | 8 |
| HPA metric | `nemoclaw_llm_latency_avg_milliseconds`, target 3000 ms | `nemoclaw_llm_latency_avg_milliseconds`, target 3000 ms |
| Client | omits `MAX_TOKENS`, 4 users | omits `MAX_TOKENS`, 4 users |
| Peak `currentReplicas` | 4 | 4 |
| Peak Ready replicas | 4 | 4 |
| Successful chats / errors | 555 / 0 | 2191 / 0 |
| Estimated reply tokens | 269122 | 307767 |

The node has one pool of eight GPUs. Each runtime HPA ceiling is 8. Extra pods stay Pending when the node is full.
HPA `REPLICAS` is replica count, not GPU count. Reply tokens are estimated from reply length (about 4 characters per token).

### `get-hpa.sh`

```text
HPA — scaling on LLM latency (current / target ms). GPU UTIL and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
hermes-vllm              1319.75/3000 57.5%      1186.25  103.25/s 4        4        4          3h
openclaw-ollama          10456.5/3000 83.5%      7225     49.75/s  4        4        4          3h

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
hermes-vllm-6d9mf        2/2     Running     83%        1200     85/s     3m
hermes-vllm-8d4hv        2/2     Running     0%         993      127/s    5m
hermes-vllm-fm9tk        2/2     Running     98%        1093     66/s     20h
hermes-vllm-h7kg2        2/2     Running     49%        1459     135/s    3m
openclaw-ollama-42qnp    2/2     Running     51%        12802    16/s     15m
openclaw-ollama-8pmnd    2/2     Running     100%       2983     74/s     16m
openclaw-ollama-9wxmp    2/2     Running     83%        4982     24/s     16m
openclaw-ollama-lmmgr    2/2     Running     100%       8133     85/s     3h

GPUs
GPU    NODE         UTIL     NAME
GPU 0  node       83%      openclaw-ollama-9wxmp
GPU 1  node       100%     openclaw-ollama-8pmnd
GPU 2  node       98%      hermes-vllm-fm9tk
GPU 3  node       100%     openclaw-ollama-lmmgr
GPU 4  node       49%      hermes-vllm-h7kg2
GPU 5  node       51%      openclaw-ollama-42qnp
GPU 6  node       0%       hermes-vllm-8d4hv
GPU 7  node       83%      hermes-vllm-6d9mf
```

### OpenClaw client table

```text
User     Sandbox      Successful chats    err  est. tokens
-------- ------------ ---------------- ------ ------------
user 0   user-0000                 184      0         9180
user 1   user-0001                 130      0        71287
user 2   user-0002                 117      0       107401
user 3   user-0003                 124      0        81254
-------- ------------ ---------------- ------ ------------
total                              555      0       269122
```

### Hermes client table

```text
User     Sandbox      Successful chats    err  est. tokens
-------- ------------ ---------------- ------ ------------
user 4   user-0004                 567      0        89660
user 5   user-0005                 621      0        96589
user 6   user-0006                 414      0        53715
user 7   user-0007                 589      0        67803
-------- ------------ ---------------- ------ ------------
total                             2191      0       307767
```
## Notes

Peak `currentReplicas` is HPA `status.currentReplicas` (the `REPLICAS` column in `get-hpa.sh`): every pod that Deployment created, including Pending. Peak Ready replicas is Deployment `status.readyReplicas`: pods that scheduled onto a GPU and can take traffic.

Each runtime HPA ceiling is 8 on a shared pool of eight GPUs. Ready counts cannot sum above 8. Extra `currentReplicas` stay Pending. Ready pods that stay above the metric target cause that HPA to create extras that cannot schedule after the node is full.

On GPU utilization, OpenClaw + Ollama reached 4 `currentReplicas` and 4 Ready. Hermes + vLLM reached 4 `currentReplicas` and 4 Ready.

On LLM latency, OpenClaw + Ollama reached 4 `currentReplicas` and 4 Ready. Hermes + vLLM reached 4 `currentReplicas` and 4 Ready.

Those `?` values are almost all Pending pods. They never started, so they have nothing to publish. `<unknown>` in GPU UTIL is the same case. Running pods publish numbers. `0` UTIL or `0/s` is a published idle gauge, not a missing one.

