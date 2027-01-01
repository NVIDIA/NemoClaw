<!--
  SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

# OpenClaw + Ollama results

GPU-utilization and LLM-latency 6a runs on an NVIDIA DGX B200 with eight allocatable GPUs.

Helm release `nemoclaw-gpu-ollama` only. Eight OpenClaw sandboxes in `nemoclaw-v1-gpu-autoscaling-openclaw`.

## GPU utilization

| | OpenClaw + Ollama |
| --- | --- |
| Model | `llama3.2:3b` |
| GPUs per pod | 1 |
| HPA `spec.maxReplicas` | 8 |
| HPA metric | `gpu_utilization_percent`, target 40% |
| Client | `MAX_TOKENS=2048 MAX_REPLICAS_HOLD_SEC=180`, 8 users |
| Peak `currentReplicas` | 8 |
| Peak Ready replicas | 8 |
| Successful chats / errors | 262 / 0 |
| Estimated reply tokens | 163802 |

HPA `currentReplicas` reached 8. Peak Ready replicas were 8.
HPA `REPLICAS` is replica count, not GPU count. Reply tokens are estimated from reply length (about 4 characters per token).

### `get-hpa.sh`

```text
HPA — scaling on GPU utilization (current / target). LATENCY and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
openclaw-ollama          79.88%/40%   87.25%     3551.12  74.25/s  1        8        8          13m

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
openclaw-ollama-dg4zh    2/2     Running     77%        4792     133/s    1d
openclaw-ollama-hrcmb    2/2     Running     86%        2214     70/s     4m
openclaw-ollama-jvfn4    2/2     Running     95%        3199     82/s     4m
openclaw-ollama-k6wtg    2/2     Running     79%        3361     43/s     3m
openclaw-ollama-nflth    2/2     Running     100%       2861     28/s     4m
openclaw-ollama-scf2n    2/2     Running     82%        3998     47/s     3m
openclaw-ollama-t8sxs    2/2     Running     100%       3019     104/s    3m
openclaw-ollama-wh9pv    2/2     Running     79%        4965     87/s     3m

GPUs
GPU    NODE         UTIL     NAME
GPU 0  node       95%      openclaw-ollama-jvfn4
GPU 1  node       100%     openclaw-ollama-nflth
GPU 2  node       77%      openclaw-ollama-dg4zh
GPU 3  node       86%      openclaw-ollama-hrcmb
GPU 4  node       79%      openclaw-ollama-k6wtg
GPU 5  node       100%     openclaw-ollama-t8sxs
GPU 6  node       79%      openclaw-ollama-wh9pv
GPU 7  node       82%      openclaw-ollama-scf2n
```

### Client table

```text
User     Sandbox      Successful chats    err  est. tokens
-------- ------------ ---------------- ------ ------------
user 0   user-0000                  28      0        28507
user 1   user-0001                  36      0         3984
user 2   user-0002                  41      0        22440
user 3   user-0003                  25      0        23532
user 4   user-0004                  30      0        18652
user 5   user-0005                  37      0        16306
user 6   user-0006                  34      0        20659
user 7   user-0007                  31      0        29722
-------- ------------ ---------------- ------ ------------
total                              262      0       163802
```

## LLM latency

| | OpenClaw + Ollama |
| --- | --- |
| Model | `llama3.2:3b` |
| GPUs per pod | 1 |
| HPA `spec.maxReplicas` | 8 |
| HPA metric | `nemoclaw_llm_latency_avg_milliseconds`, target 3000 ms |
| Client | omits `MAX_TOKENS`, 8 users |
| Peak `currentReplicas` | 8 |
| Peak Ready replicas | 8 |
| Successful chats / errors | 119 / 0 |
| Estimated reply tokens | 70754 |

HPA `currentReplicas` reached 8. Peak Ready replicas were 8.
HPA `REPLICAS` is replica count, not GPU count. Reply tokens are estimated from reply length (about 4 characters per token).

### `get-hpa.sh`

```text
HPA — scaling on LLM latency (current / target ms). GPU UTIL and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
openclaw-ollama          7938.88/3000 69%        10321.12 27.38/s  1        8        8          1h

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
openclaw-ollama-4sxsn    2/2     Running     0%         7619     53/s     3m
openclaw-ollama-8c258    2/2     Running     78%        15480    79/s     4m
openclaw-ollama-d5krn    2/2     Running     81%        16664    6/s      4m
openclaw-ollama-dg4zh    2/2     Running     13%        4645     3/s      1d
openclaw-ollama-dnf92    2/2     Running     80%        5539     3/s      4m
openclaw-ollama-fqqdh    2/2     Running     100%       12231    0/s      4m
openclaw-ollama-jmwfk    2/2     Running     100%       9889     21/s     3m
openclaw-ollama-tftpx    2/2     Running     100%       10502    54/s     3m

GPUs
GPU    NODE         UTIL     NAME
GPU 0  node       81%      openclaw-ollama-d5krn
GPU 1  node       100%     openclaw-ollama-fqqdh
GPU 2  node       13%      openclaw-ollama-dg4zh
GPU 3  node       78%      openclaw-ollama-8c258
GPU 4  node       100%     openclaw-ollama-tftpx
GPU 5  node       0%       openclaw-ollama-4sxsn
GPU 6  node       80%      openclaw-ollama-dnf92
GPU 7  node       100%     openclaw-ollama-jmwfk
```

### Client table

```text
User     Sandbox      Successful chats    err  est. tokens
-------- ------------ ---------------- ------ ------------
user 0   user-0000                  12      0        11019
user 1   user-0001                  19      0          939
user 2   user-0002                  19      0         8792
user 3   user-0003                  11      0        10713
user 4   user-0004                  14      0         8266
user 5   user-0005                  16      0         7913
user 6   user-0006                  15      0        10418
user 7   user-0007                  13      0        12694
-------- ------------ ---------------- ------ ------------
total                              119      0        70754
```

