<!--
  SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

# Deep Agents + NIM results

GPU-utilization and LLM-latency 6c runs on an NVIDIA DGX B200 with eight allocatable GPUs.

Helm release `nemoclaw-gpu-nim` only. Ten Deep Agents sandboxes in `nemoclaw-v1-gpu-autoscaling-dagent`.

## GPU utilization

| | Deep Agents + NIM |
| --- | --- |
| Model | `nvidia/nemotron-3-nano` |
| GPUs per pod | 1 |
| HPA `spec.maxReplicas` | 8 |
| HPA metric | `gpu_utilization_percent`, target 40% |
| Client | `MAX_TOKENS=2048 MAX_REPLICAS_HOLD_SEC=180`, 10 users |
| Peak `currentReplicas` | 8 |
| Peak Ready replicas | 8 |
| Successful chats / errors | 1176 / 0 |
| Estimated reply tokens | 1025828 |

HPA `currentReplicas` reached 8. Peak Ready replicas were 8.
HPA `REPLICAS` is replica count, not GPU count. Reply tokens are estimated from reply length (about 4 characters per token).

### `get-hpa.sh`

```text
HPA — scaling on GPU utilization (current / target). LATENCY and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
deepagents-nim           99.5%/40%    99.5%      2895.62  399.25/s 1        8        8          15m

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
deepagents-nim-2t8kh     2/2     Running     100%       2679     433/s    4m
deepagents-nim-4xwbs     2/2     Running     99%        2810     302/s    3m
deepagents-nim-5z98t     2/2     Running     99%        2831     522/s    3m
deepagents-nim-868ps     2/2     Running     100%       2650     326/s    15m
deepagents-nim-ndxm9     2/2     Running     100%       2829     369/s    4m
deepagents-nim-pvj94     2/2     Running     100%       2804     398/s    4m
deepagents-nim-x8h6t     2/2     Running     99%        3209     445/s    3m
deepagents-nim-xqnjj     2/2     Running     99%        3353     399/s    3m

GPUs
GPU    NODE         UTIL     NAME
GPU 0  node       100%     deepagents-nim-2t8kh
GPU 1  node       100%     deepagents-nim-868ps
GPU 2  node       100%     deepagents-nim-pvj94
GPU 3  node       100%     deepagents-nim-ndxm9
GPU 4  node       99%      deepagents-nim-xqnjj
GPU 5  node       99%      deepagents-nim-5z98t
GPU 6  node       99%      deepagents-nim-x8h6t
GPU 7  node       99%      deepagents-nim-4xwbs
```

### Client table

```text
User     Sandbox      Successful chats    err  est. tokens
-------- ------------ ---------------- ------ ------------
user 0   user-0000                 117      0       102072
user 1   user-0001                 117      0       104899
user 2   user-0002                 117      0       101629
user 3   user-0003                 118      0       102503
user 4   user-0004                 118      0       107717
user 5   user-0005                 117      0       103017
user 6   user-0006                 120      0       103239
user 7   user-0007                 117      0        99768
user 8   user-0008                 117      0       100535
user 9   user-0009                 118      0       100449
-------- ------------ ---------------- ------ ------------
total                             1176      0      1025828
```

## LLM latency

| | Deep Agents + NIM |
| --- | --- |
| Model | `nvidia/nemotron-3-nano` |
| GPUs per pod | 1 |
| HPA `spec.maxReplicas` | 8 |
| HPA metric | `nemoclaw_llm_latency_avg_milliseconds`, target 3000 ms |
| Client | omits `MAX_TOKENS`, 10 users |
| Peak `currentReplicas` | 8 |
| Peak Ready replicas | 8 |
| Successful chats / errors | 1922 / 0 |
| Estimated reply tokens | 1675672 |

HPA `currentReplicas` reached 8. Peak Ready replicas were 8.
HPA `REPLICAS` is replica count, not GPU count. Reply tokens are estimated from reply length (about 4 characters per token).

### `get-hpa.sh`

```text
HPA — scaling on LLM latency (current / target ms). GPU UTIL and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
deepagents-nim           3533/3000    78.12%     3089.62  639/s    1        8        8          2h

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
deepagents-nim-868ps     2/2     Running     100%       4254     1754/s   2h
deepagents-nim-9s6mf     2/2     Running     13%        3128     882/s    3m
deepagents-nim-lbl92     2/2     Running     99%        2710     390/s    3m
deepagents-nim-nmw8h     2/2     Running     99%        2788     367/s    3m
deepagents-nim-qw55l     2/2     Running     99%        2706     382/s    3m
deepagents-nim-v9hlg     2/2     Running     17%        3395     422/s    3m
deepagents-nim-v9ktg     2/2     Running     99%        2703     368/s    3m
deepagents-nim-wsv5m     2/2     Running     99%        3033     547/s    3m

GPUs
GPU    NODE         UTIL     NAME
GPU 0  node       99%      deepagents-nim-qw55l
GPU 1  node       100%     deepagents-nim-868ps
GPU 2  node       99%      deepagents-nim-lbl92
GPU 3  node       17%      deepagents-nim-v9hlg
GPU 4  node       13%      deepagents-nim-9s6mf
GPU 5  node       99%      deepagents-nim-wsv5m
GPU 6  node       99%      deepagents-nim-nmw8h
GPU 7  node       99%      deepagents-nim-v9ktg
```

### Client table

```text
User     Sandbox      Successful chats    err  est. tokens
-------- ------------ ---------------- ------ ------------
user 0   user-0000                 190      0       162611
user 1   user-0001                 192      0       160731
user 2   user-0002                 194      0       158818
user 3   user-0003                 193      0       170131
user 4   user-0004                 192      0       166802
user 5   user-0005                 191      0       165192
user 6   user-0006                 192      0       171798
user 7   user-0007                 191      0       174756
user 8   user-0008                 194      0       167816
user 9   user-0009                 193      0       177017
-------- ------------ ---------------- ------ ------------
total                             1922      0      1675672
```

