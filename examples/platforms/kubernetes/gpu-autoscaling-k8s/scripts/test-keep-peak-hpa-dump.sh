#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Peak dumps keep the best 8-Ready get-hpa snapshot so RESULTS is not empty.
# Prefer more Ready pods, then more GPU UTIL > 0% or published LATENCY. An
# all-busy dump still replaces a partial 8-Ready dump. Idle and smaller
# replica counts do not replace eight Ready.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KEEP="${SCRIPT_DIR}/keep-peak-hpa-dump.py"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "${WORKDIR}"' EXIT

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

first8='HPA — scaling on GPU utilization (current / target). LATENCY and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
openclaw-ollama          42.62%/40%   42.62%     11278.17 20.4/s   1        8        8          12m

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
openclaw-ollama-9qv9f    2/2     Running     81%        0        0/s      2m
openclaw-ollama-b4p7c    2/2     Running     0%         ?        ?        35s
openclaw-ollama-bbkhg    2/2     Running     0%         ?        ?        50s
openclaw-ollama-d5glg    2/2     Running     0%         16704    0/s      40m
openclaw-ollama-ngqzw    2/2     Running     0%         33201    ?        2m
openclaw-ollama-nm8b4    2/2     Running     79%        0        0/s      6m
openclaw-ollama-r62vw    2/2     Running     81%        0        0/s      8m
openclaw-ollama-zjxsr    2/2     Running     100%       17764    102/s    6m
'

held='HPA — scaling on GPU utilization (current / target). LATENCY and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
openclaw-ollama          71%/40%      71%        9000     40/s     1        8        8          13m

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
openclaw-ollama-9qv9f    2/2     Running     80%        12000    40/s     3m
openclaw-ollama-b4p7c    2/2     Running     77%        11000    38/s     2m
openclaw-ollama-bbkhg    2/2     Running     65%        9000     30/s     2m
openclaw-ollama-d5glg    2/2     Running     70%        8000     20/s     41m
openclaw-ollama-ngqzw    2/2     Running     60%        15000    25/s     3m
openclaw-ollama-nm8b4    2/2     Running     79%        7000     22/s     7m
openclaw-ollama-r62vw    2/2     Running     81%        6000     18/s     9m
openclaw-ollama-zjxsr    2/2     Running     100%       17764    102/s    7m
'

drain='HPA — scaling on GPU utilization (current / target). LATENCY and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
openclaw-ollama          10%/40%      10%        0        0/s      1        8        8          14m

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
openclaw-ollama-9qv9f    2/2     Running     0%         0        0/s      4m
openclaw-ollama-b4p7c    2/2     Running     0%         0        0/s      3m
openclaw-ollama-bbkhg    2/2     Running     0%         0        0/s      3m
openclaw-ollama-d5glg    2/2     Running     0%         0        0/s      42m
openclaw-ollama-ngqzw    2/2     Running     0%         0        0/s      4m
openclaw-ollama-nm8b4    2/2     Running     0%         0        0/s      8m
openclaw-ollama-r62vw    2/2     Running     80%        0        0/s      10m
openclaw-ollama-zjxsr    2/2     Running     0%         0        0/s      8m
'

printf '%s' "${first8}" >"${WORKDIR}/dest.txt"
printf '%s' "${held}" >"${WORKDIR}/held.txt"
printf '%s' "${drain}" >"${WORKDIR}/drain.txt"

python3 "${KEEP}" "${WORKDIR}/dest.txt" "${WORKDIR}/held.txt" \
  || fail "keep-peak-hpa-dump.py must replace the first 8-Ready dump with the held dump"
grep -q 'openclaw-ollama-b4p7c    2/2     Running     77%' "${WORKDIR}/dest.txt" \
  || fail "kept dump must be the held snapshot with busy new pods"

python3 "${KEEP}" "${WORKDIR}/dest.txt" "${WORKDIR}/drain.txt" \
  || fail "keep-peak-hpa-dump.py must not fail on a worse dump"
grep -q 'openclaw-ollama-b4p7c    2/2     Running     77%' "${WORKDIR}/dest.txt" \
  || fail "drain snapshot must not replace a busier peak dump"

idle='HPA — scaling on GPU utilization (current / target). LATENCY and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
openclaw-ollama          0%/40%       0%         0        0/s      1        8        1          2m

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
openclaw-ollama-d5glg    2/2     Running     0%         0        0/s      30m
'
printf '%s' "${idle}" >"${WORKDIR}/new-dest.txt"
printf '%s' "${first8}" >"${WORKDIR}/first8.txt"
python3 "${KEEP}" "${WORKDIR}/new-dest.txt" "${WORKDIR}/first8.txt" \
  || fail "keep-peak-hpa-dump.py must not fail on an 8-replica dump with 0% UTIL"
grep -q 'openclaw-ollama-9qv9f    2/2     Running     81%' "${WORKDIR}/new-dest.txt" \
  || fail "idle dump must yield to an 8-Ready snapshot even when some GPUs still show 0% UTIL"
printf '%s' "${held}" >"${WORKDIR}/held.txt"
python3 "${KEEP}" "${WORKDIR}/new-dest.txt" "${WORKDIR}/held.txt" \
  || fail "an all-busy 8-GPU dump must replace a partial 8-Ready dump"
grep -q '8          13m' "${WORKDIR}/new-dest.txt" \
  || fail "partial 8-Ready dump must yield once all 8 GPUs have non-zero UTIL"

four_busy='HPA — scaling on GPU utilization (current / target). LATENCY and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
openclaw-ollama          85%/40%      85%        8000     40/s     1        8        4          10m

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
openclaw-ollama-a        2/2     Running     80%        7000     30/s     8m
openclaw-ollama-b        2/2     Running     90%        8000     40/s     6m
openclaw-ollama-c        2/2     Running     85%        9000     35/s     4m
openclaw-ollama-d        2/2     Running     84%        8500     38/s     2m
'
printf '%s' "${first8}" >"${WORKDIR}/half.txt"
printf '%s' "${four_busy}" >"${WORKDIR}/four.txt"
python3 "${KEEP}" "${WORKDIR}/half.txt" "${WORKDIR}/four.txt" \
  || fail "keep-peak-hpa-dump.py must not fail when comparing 8 Ready to 4 busy"
grep -q 'openclaw-ollama-9qv9f    2/2     Running     81%' "${WORKDIR}/half.txt" \
  || fail "an 8-GPU dump must not yield to 4 busy pods"
grep -q 'openclaw-ollama-a        2/2     Running     80%' "${WORKDIR}/half.txt" \
  && fail "peak dump must keep 8 replicas, not a smaller all-busy snapshot"

lat_unknown='HPA — scaling on LLM latency (current / target ms). GPU UTIL and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
openclaw-ollama          67213/3000   10.88%     22251.67 41/s     1        8        8          19m

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
openclaw-ollama-d5glg    2/2     Running     85%        38090    41/s     47m
openclaw-ollama-dp6jq    2/2     Running     0%         ?        ?        45s
openclaw-ollama-fthkz    2/2     Running     2%         ?        ?        30s
openclaw-ollama-ldtcn    2/2     Running     0%         ?        ?        2m
openclaw-ollama-tw4tt    2/2     Running     0%         9478     ?        1m
openclaw-ollama-vb7c2    2/2     Running     0%         19187    ?        1m
openclaw-ollama-vdxd8    2/2     Running     0%         ?        ?        1m
openclaw-ollama-wnkf8    2/2     Running     0%         ?        ?        1m
'

lat_idle='HPA — scaling on LLM latency (current / target ms). GPU UTIL and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
openclaw-ollama          0/3000       ?          0        0/s      1        8        1          1h

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
openclaw-ollama-d5glg    2/2     Running     0%         0        0/s      1d

GPUs
GPU    NODE         UTIL     NAME
GPU 3  node       0%       openclaw-ollama-d5glg
'
printf '%s' "${lat_idle}" >"${WORKDIR}/lat-idle.txt"
printf '%s' "${lat_unknown}" >"${WORKDIR}/lat-eight.txt"
python3 "${KEEP}" "${WORKDIR}/lat-idle.txt" "${WORKDIR}/lat-eight.txt" \
  || fail "keep-peak-hpa-dump.py must not fail when an 8-replica latency dump still has 0% UTIL"
grep -q '8          19m' "${WORKDIR}/lat-idle.txt" \
  || fail "idle latency dump must yield to an 8-Ready snapshot even when some LATENCY values are ?"

lat_ready='HPA — scaling on LLM latency (current / target ms). GPU UTIL and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
openclaw-ollama          12000/3000   40%        8000     50/s     1        8        8          20m

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
openclaw-ollama-d5glg    2/2     Running     85%        38090    41/s     48m
openclaw-ollama-dp6jq    2/2     Running     10%        9000     20/s     2m
openclaw-ollama-fthkz    2/2     Running     12%        8000     22/s     1m
openclaw-ollama-ldtcn    2/2     Running     8%         11000    18/s     3m
openclaw-ollama-tw4tt    2/2     Running     15%        9478     19/s     2m
openclaw-ollama-vb7c2    2/2     Running     9%         19187    21/s     2m
openclaw-ollama-vdxd8    2/2     Running     11%        7000     17/s     2m
openclaw-ollama-wnkf8    2/2     Running     14%        8500     16/s     2m
'
printf '%s' "${lat_unknown}" >"${WORKDIR}/lat-dest.txt"
printf '%s' "${lat_unknown}" >"${WORKDIR}/lat-unknown.txt"
printf '%s' "${lat_ready}" >"${WORKDIR}/lat-ready.txt"
python3 "${KEEP}" "${WORKDIR}/lat-dest.txt" "${WORKDIR}/lat-ready.txt" \
  || fail "keep-peak-hpa-dump.py must replace a latency dump that still has LATENCY ?"
grep -q 'openclaw-ollama-dp6jq    2/2     Running     10%        9000' "${WORKDIR}/lat-dest.txt" \
  || fail "latency peak dump must prefer Ready pods that publish LATENCY over ?"

python3 "${KEEP}" "${WORKDIR}/lat-dest.txt" "${WORKDIR}/lat-unknown.txt" \
  || fail "a later dump with LATENCY ? must not replace a published latency snapshot"
grep -q 'openclaw-ollama-dp6jq    2/2     Running     10%        9000' "${WORKDIR}/lat-dest.txt" \
  || fail "published latency snapshot must survive a later ? dump"

lat_util_unknown='HPA — scaling on LLM latency (current / target ms). GPU UTIL and TOK/S are display-only.
NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE
openclaw-ollama          12000/3000   40%        8000     50/s     1        8        8          20m

Pods
NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE
openclaw-ollama-d5glg    2/2     Running     85%        38090    41/s     48m
openclaw-ollama-dp6jq    2/2     Running     10%        ?        ?        2m
openclaw-ollama-fthkz    2/2     Running     12%        ?        ?        1m
openclaw-ollama-ldtcn    2/2     Running     8%         11000    18/s     3m
openclaw-ollama-tw4tt    2/2     Running     15%        9478     19/s     2m
openclaw-ollama-vb7c2    2/2     Running     9%         19187    21/s     2m
openclaw-ollama-vdxd8    2/2     Running     11%        7000     17/s     2m
openclaw-ollama-wnkf8    2/2     Running     14%        8500     16/s     2m
'
rm -f "${WORKDIR}/lat-early.txt"
printf '%s' "${lat_util_unknown}" >"${WORKDIR}/lat-util-unknown.txt"
python3 "${KEEP}" "${WORKDIR}/lat-early.txt" "${WORKDIR}/lat-util-unknown.txt" \
  || fail "keep-peak-hpa-dump.py must not fail when LATENCY is still ?"
grep -q 'openclaw-ollama-dp6jq    2/2     Running     10%        ?' "${WORKDIR}/lat-early.txt" \
  || fail "must keep an 8-Ready latency snapshot even while some LATENCY values are ?"

rm -f "${WORKDIR}/early.txt"
python3 "${KEEP}" "${WORKDIR}/early.txt" "${WORKDIR}/first8.txt" \
  --min-busy 8 \
  || fail "keep-peak-hpa-dump.py must not fail on an early 8-Ready dump"
grep -q 'openclaw-ollama-9qv9f    2/2     Running     81%' "${WORKDIR}/early.txt" \
  || fail "must keep an 8-Ready snapshot even while some GPUs still have UTIL 0%"

python3 "${KEEP}" "${WORKDIR}/early.txt" "${WORKDIR}/held.txt" \
  --min-busy 8 \
  || fail "keep-peak-hpa-dump.py must keep a dump once all 8 GPUs have UTIL > 0%"
grep -q 'openclaw-ollama-b4p7c    2/2     Running     77%' "${WORKDIR}/early.txt" \
  || fail "an all-busy 8-GPU dump must replace a partial 8-Ready dump"

rm -f "${WORKDIR}/fallback.txt"
python3 "${KEEP}" "${WORKDIR}/fallback.txt" "${WORKDIR}/first8.txt" \
  --min-busy 8 \
  || fail "keep-peak-hpa-dump.py must not fail when the only 8-Ready dump still has 0% UTIL"
grep -q 'openclaw-ollama-9qv9f    2/2     Running     81%' "${WORKDIR}/fallback.txt" \
  || fail "must keep the best 8-Ready snapshot even when some GPUs still have 0% UTIL"

python3 "${KEEP}" --all-busy-ok "${WORKDIR}/first8.txt" \
  && fail "--all-busy-ok must fail when any Ready GPU still shows 0% UTIL"
python3 "${KEEP}" --all-busy-ok "${WORKDIR}/held.txt" \
  || fail "--all-busy-ok must succeed when every Ready GPU has UTIL > 0%"
python3 "${KEEP}" --all-busy-ok "${WORKDIR}/lat-util-unknown.txt" \
  || fail "--all-busy-ok must succeed when every Ready GPU has UTIL above zero even if some LATENCY values are still ?"
printf '%s' "${lat_unknown}" >"${WORKDIR}/lat-unknown-busy-ok.txt"
python3 "${KEEP}" --all-busy-ok "${WORKDIR}/lat-unknown-busy-ok.txt" \
  && fail "--all-busy-ok must fail a latency dump whose Ready GPUs still show 0% UTIL"

echo "OK: peak dump keeps the best 8-Ready snapshot and prefers all GPUs UTIL > 0%"
