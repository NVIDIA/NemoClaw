<!--
  SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

# Hermes + vLLM results

GPU-utilization and LLM-latency 6b runs on an NVIDIA DGX B200 with eight allocatable GPUs.

Helm release `nemoclaw-gpu-vllm` only. Ten Hermes sandboxes in `nemoclaw-v1-gpu-autoscaling`.

## GPU utilization

| | Hermes + vLLM |
| --- | --- |
| Model | `nvidia/NVIDIA-Nemotron-3-Nano-4B-FP8` |
| GPUs per pod | 1 |
| HPA `spec.maxReplicas` | 8 |
| HPA metric | `gpu_utilization_percent`, target 40% |
| Client | `MAX_TOKENS=2048 MAX_REPLICAS_HOLD_SEC=180`, 10 users |
| Peak `currentReplicas` | 8 |
| Peak Ready replicas | 8 |
| Successful chats / errors | 1157 / 0 |
| Estimated reply tokens | 183909 |

HPA `currentReplicas` reached 8. Peak Ready replicas were 8.
HPA `REPLICAS` is replica count, not GPU count. Reply tokens are estimated from reply length (about 4 characters per token).

### `get-hpa.sh`

```text
HPA — scaling on GPU utilization (current / target). LATENCY and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
hermes-vllm              87.88%/40%   93.38%     771.12   207.88/s 1        8        8          13m

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
hermes-vllm-2bwxc        2/2     Running     98%        742      203/s    1h
hermes-vllm-2zpdg        2/2     Running     97%        878      217/s    4m
hermes-vllm-4q88p        2/2     Running     98%        788      250/s    3m
hermes-vllm-8jcv2        2/2     Running     94%        641      165/s    4m
hermes-vllm-crc46        2/2     Running     67%        774      244/s    4m
hermes-vllm-kxtzc        2/2     Running     99%        747      233/s    3m
hermes-vllm-ll2zr        2/2     Running     96%        935      179/s    3m
hermes-vllm-m4rgv        2/2     Running     98%        664      172/s    4m

GPUs
GPU    NODE         UTIL     NAME
GPU 0  node       97%      hermes-vllm-2zpdg
GPU 1  node       98%      hermes-vllm-2bwxc
GPU 2  node       67%      hermes-vllm-crc46
GPU 3  node       98%      hermes-vllm-m4rgv
GPU 4  node       94%      hermes-vllm-8jcv2
GPU 5  node       98%      hermes-vllm-4q88p
GPU 6  node       99%      hermes-vllm-kxtzc
GPU 7  node       96%      hermes-vllm-ll2zr
```

### Client table

```text
User     Sandbox      Successful chats    err  est. tokens
-------- ------------ ---------------- ------ ------------
user 0   user-0000                 122      0        16726
user 1   user-0001                 113      0        22314
user 2   user-0002                 120      0        21632
user 3   user-0003                 139      0        18224
user 4   user-0004                 130      0        16959
user 5   user-0005                 121      0        19461
user 6   user-0006                 116      0        17664
user 7   user-0007                  90      0        16269
user 8   user-0008                 109      0        19494
user 9   user-0009                  97      0        15166
-------- ------------ ---------------- ------ ------------
total                             1157      0       183909
```

## LLM latency

| | Hermes + vLLM |
| --- | --- |
| Model | `nvidia/NVIDIA-Nemotron-3-Nano-4B-FP8` |
| GPUs per pod | 1 |
| HPA `spec.maxReplicas` | 8 |
| HPA metric | `nemoclaw_llm_latency_avg_milliseconds`, target 3000 ms |
| Client | omits `MAX_TOKENS`, 10 users |
| Peak `currentReplicas` | 8 |
| Peak Ready replicas | 8 |
| Successful chats / errors | 3613 / 0 |
| Estimated reply tokens | 560675 |

HPA `currentReplicas` reached 8. Peak Ready replicas were 8.
HPA `REPLICAS` is replica count, not GPU count. Reply tokens are estimated from reply length (about 4 characters per token).

### `get-hpa.sh`

```text
HPA — scaling on LLM latency (current / target ms). GPU UTIL and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
hermes-vllm              10465.25/3000 55.88%     3291.62  143.38/s 8        8        8          11m

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
hermes-vllm-5qx9n        2/2     Running     98%        2339     150/s    2m
hermes-vllm-674g7        2/2     Running     98%        3730     149/s    2m
hermes-vllm-dj5t5        2/2     Running     42%        2685     161/s    2m
hermes-vllm-fm9tk        2/2     Running     98%        641      130/s    2h
hermes-vllm-h6w6q        2/2     Running     85%        5706     132/s    2m
hermes-vllm-h8pvj        2/2     Running     14%        2986     95/s     2m
hermes-vllm-wftqf        2/2     Running     8%         4387     145/s    2m
hermes-vllm-wl62t        2/2     Running     4%         3859     185/s    2m

GPUs
GPU    NODE         UTIL     NAME
GPU 0  node       42%      hermes-vllm-dj5t5
GPU 1  node       98%      hermes-vllm-674g7
GPU 2  node       98%      hermes-vllm-fm9tk
GPU 3  node       85%      hermes-vllm-h6w6q
GPU 4  node       14%      hermes-vllm-h8pvj
GPU 5  node       8%       hermes-vllm-wftqf
GPU 6  node       98%      hermes-vllm-5qx9n
GPU 7  node       4%       hermes-vllm-wl62t
```

### Client table

```text
User     Sandbox      Successful chats    err  est. tokens
-------- ------------ ---------------- ------ ------------
user 0   user-0000                 476      0        71826
user 1   user-0001                 356      0        62337
user 2   user-0002                 470      0        71614
user 3   user-0003                 286      0        42975
user 4   user-0004                 435      0        70121
user 5   user-0005                 457      0        55173
user 6   user-0006                 385      0        68260
user 7   user-0007                 407      0        68974
user 8   user-0008                 143      0        19293
user 9   user-0009                 198      0        30102
-------- ------------ ---------------- ------ ------------
total                             3613      0       560675
```

