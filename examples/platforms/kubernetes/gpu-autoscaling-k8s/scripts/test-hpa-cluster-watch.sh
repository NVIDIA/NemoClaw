#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# One HPA watch labels rows hermes-vllm / openclaw-ollama. It does not print
# metrics-proxy or Deployment/ Kubernetes object names.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

python3 - "${SCRIPT_DIR}/hpa-watch-format.py" <<'PY'
import importlib.util
import sys
from pathlib import Path

path = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("hpa_watch_format", path)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(mod)

cases = (
    ("nemoclaw-gpu-vllm-metrics-proxy", "hermes-vllm"),
    ("nemoclaw-gpu-vllm-metrics-proxy-c9c4bcf65-r94hm", "hermes-vllm-r94hm"),
    ("nemoclaw-gpu-ollama-metrics-proxy", "openclaw-ollama"),
    ("nemoclaw-gpu-ollama-metrics-proxy-5c5cd5bc5-45jjq", "openclaw-ollama-45jjq"),
    ("nemoclaw-gpu-nim-metrics-proxy", "deepagents-nim"),
    ("hermes-vllm", "hermes-vllm"),
    ("hermes-vllm-c9c4bcf65-r94hm", "hermes-vllm-r94hm"),
    ("openclaw-ollama-5c5cd5bc5-45jjq", "openclaw-ollama-45jjq"),
)
for name, want in cases:
    got = mod.display_name(name)
    if got != want:
        raise SystemExit(f"{name}: display {got!r}, want {want!r}")

snapshot = {
    "hpas": [
        {
            "namespace": "nemoclaw-gpu",
            "name": "nemoclaw-gpu-vllm-metrics-proxy",
            "targets": "0%/40%",
            "minReplicas": 1,
            "maxReplicas": 8,
            "replicas": 1,
            "age": "16h",
            "metric_kind": "gpu_utilization",
            "gpu_util": "0%",
            "latency": "1455",
            "tokens_per_sec": "80/s",
        },
        {
            "namespace": "nemoclaw-gpu",
            "name": "nemoclaw-gpu-ollama-metrics-proxy",
            "targets": "0%/40%",
            "minReplicas": 1,
            "maxReplicas": 8,
            "replicas": 1,
            "age": "16h",
            "metric_kind": "gpu_utilization",
            "gpu_util": "0%",
            "latency": "900",
            "tokens_per_sec": "12/s",
        },
    ],
    "pods": [
        {
            "namespace": "nemoclaw-gpu",
            "name": "nemoclaw-gpu-vllm-metrics-proxy-c9c4bcf65-r94hm",
            "ready": "2/2",
            "status": "Running",
            "restarts": 0,
            "gpu_util": "0%",
            "latency": "1455",
            "tokens_per_sec": "80/s",
            "age": "16h",
        },
        {
            "namespace": "nemoclaw-gpu",
            "name": "nemoclaw-gpu-ollama-metrics-proxy-5c5cd5bc5-45jjq",
            "ready": "2/2",
            "status": "Running",
            "restarts": 0,
            "gpu_util": "0%",
            "latency": "900",
            "tokens_per_sec": "12/s",
            "age": "16h",
        },
    ],
    "gpus": [
        {
            "index": "0",
            "node": "dgx-19",
            "namespace": "nemoclaw-gpu",
            "pod": "nemoclaw-gpu-vllm-metrics-proxy-c9c4bcf65-r94hm",
            "util": "0",
        },
        {
            "index": "1",
            "node": "dgx-19",
            "namespace": "nemoclaw-gpu",
            "pod": "nemoclaw-gpu-ollama-metrics-proxy-5c5cd5bc5-45jjq",
            "util": "0",
        },
    ],
}

text = mod.format_cluster(snapshot)
for banned in ("metrics-proxy", "Deployment/", "nemoclaw-gpu-vllm-metrics-proxy"):
    if banned in text:
        raise SystemExit(f"watch still prints {banned!r}:\n{text}")
for needle in (
    "hermes-vllm",
    "openclaw-ollama",
    "hermes-vllm-r94hm",
    "openclaw-ollama-45jjq",
    "GPU 0",
    "GPU 1",
    "TOK/S",
    "LATENCY",
    "GPU UTIL",
    "80/s",
    "12/s",
    "1455",
    "900",
):
    if needle not in text:
        raise SystemExit(f"missing {needle!r} in:\n{text}")
hpa_header = next((ln for ln in text.splitlines() if ln.startswith("HPA")), "")
if "scaling on GPU utilization" not in hpa_header and "GPU utilization (avg per pod)" not in hpa_header:
    raise SystemExit(f"util HPA subtitle must name GPU utilization:\n{text}")
hpa_lines = [ln for ln in text.splitlines() if "hermes-vllm" in ln and "r94hm" not in ln]
if not hpa_lines:
    raise SystemExit(f"HPA row is not hermes-vllm:\n{text}")
if "1455" not in hpa_lines[0] or "80/s" not in hpa_lines[0]:
    raise SystemExit(f"util HPA row must still print latency and TOK/S:\n{hpa_lines[0]}")
if mod.parse_tokens_per_second("# HELP x\nnemoclaw_llm_tokens_per_second 80\n") != "80/s":
    raise SystemExit("parse_tokens_per_second must read the display gauge")
if mod.parse_latency_ms("# HELP x\nnemoclaw_llm_latency_avg_milliseconds 1455\n") != "1455":
    raise SystemExit("parse_latency_ms must read the latency gauge")
proxy_port = mod._metrics_port(
    {
        "spec": {
            "containers": [
                {
                    "name": "metrics-proxy",
                    "ports": [{"name": "http", "containerPort": 8081}],
                }
            ]
        }
    }
)
if proxy_port != "8081":
    raise SystemExit(f"pod proxy must use containerPort, not name http (got {proxy_port!r})")

# Instant DCGM is often 0% between kernels. The GPUs table must print the
# same custom-metric GPU UTIL as the Pods row so a peak dump is not all zeros.
dcgm_zero = [
    {
        "index": "2",
        "node": "node",
        "namespace": "nemoclaw-gpu",
        "pod": "openclaw-ollama-r62vw",
        "util": "0%",
    }
]
overlaid = mod.overlay_gpu_table_util(
    dcgm_zero, {"openclaw-ollama-r62vw": "81%"}
)
if overlaid[0]["util"] != "81%":
    raise SystemExit(
        f"GPUs table must use pod GPU UTIL 81%, not instant DCGM 0% (got {overlaid[0]['util']!r})"
    )
# DCGM exported_pod is often the metrics-proxy name while custom metrics
# use the workload pod. Both display as hermes-vllm-wsqtj; UTIL must match.
renamed = mod.overlay_gpu_table_util(
    [
        {
            "index": "0",
            "node": "node",
            "namespace": "nemoclaw-gpu",
            "pod": "nemoclaw-gpu-vllm-metrics-proxy-c9c4bcf65-wsqtj",
            "util": "0%",
        }
    ],
    {"hermes-vllm-c9c4bcf65-wsqtj": "98%"},
)
if renamed[0]["util"] != "98%":
    raise SystemExit(
        "GPUs table UTIL must match the Pods GPU UTIL when DCGM exported_pod "
        f"and the custom-metric pod name differ (got {renamed[0]['util']!r})"
    )
keep_dcgm = mod.overlay_gpu_table_util(
    [{"pod": "openclaw-ollama-new", "util": "12%"}], {}
)
if keep_dcgm[0]["util"] != "12%":
    raise SystemExit("GPUs table keeps DCGM UTIL when the pod has no custom metric")

# Same display name with 98% (Pods) and 0% (instant DCGM) must print 98% on both tables.
conflicted = mod.overlay_gpu_table_util(
    [
        {
            "index": "5",
            "node": "node",
            "namespace": "nemoclaw-gpu",
            "pod": "hermes-vllm-959dw",
            "util": "0%",
        },
        {
            "index": "6",
            "node": "node",
            "namespace": "nemoclaw-gpu",
            "pod": "hermes-vllm-rnjbh",
            "util": "0%",
        },
    ],
    {
        "hermes-vllm-c9c4bcf65-959dw": "98%",
        "nemoclaw-gpu-vllm-metrics-proxy-c9c4bcf65-959dw": "0%",
        "hermes-vllm-c9c4bcf65-rnjbh": "72%",
        "nemoclaw-gpu-vllm-metrics-proxy-c9c4bcf65-rnjbh": "0%",
    },
)
if conflicted[0]["util"] != "98%" or conflicted[1]["util"] != "72%":
    raise SystemExit(
        "GPUs table UTIL must match Pods GPU UTIL when DCGM and windowed "
        f"series disagree (got {conflicted[0]['util']!r} and {conflicted[1]['util']!r})"
    )

deleting = {
    "metadata": {
        "name": "hermes-vllm-c9c4bcf65-t5wzn",
        "namespace": "nemoclaw-gpu",
        "deletionTimestamp": "2026-12-25T06:00:00Z",
        "creationTimestamp": "2026-12-25T05:59:00Z",
    },
    "status": {"phase": "Running", "containerStatuses": [{"ready": True}, {"ready": True}]},
}
live = {
    "metadata": {
        "name": "hermes-vllm-c9c4bcf65-cqqld",
        "namespace": "nemoclaw-gpu",
        "creationTimestamp": "2026-12-24T12:00:00Z",
    },
    "status": {"phase": "Running", "containerStatuses": [{"ready": True}, {"ready": True}]},
}
idle_rows = mod.snapshot_from_pod_objects(
    [deleting, live],
    {"hermes-vllm-c9c4bcf65-cqqld": "0%"},
)
if any("t5wzn" in str(row.get("name") or "") for row in idle_rows):
    raise SystemExit("idle get-hpa must omit a Terminating GPU pod")
if len(idle_rows) != 1 or "cqqld" not in str(idle_rows[0].get("name") or ""):
    raise SystemExit(f"idle get-hpa must keep the one live GPU pod, got {idle_rows!r}")
if not mod.is_live_pod(live) or mod.is_live_pod(deleting):
    raise SystemExit("is_live_pod must drop pods with deletionTimestamp")
if mod.count_live_pods([deleting, live], "hermes-vllm") != 1:
    raise SystemExit("count_live_pods must ignore Terminating replicas")

lat_snapshot = {
    "hpas": [
        {
            "namespace": "nemoclaw-gpu",
            "name": "hermes-vllm",
            "targets": "880/3000",
            "minReplicas": 1,
            "maxReplicas": 8,
            "replicas": 1,
            "age": "16h",
            "metric_kind": "latency",
            "gpu_util": "98%",
            "latency": "880",
            "tokens_per_sec": "40/s",
        }
    ],
    "pods": [
        {
            "namespace": "nemoclaw-gpu",
            "name": "hermes-vllm-r94hm",
            "ready": "2/2",
            "status": "Running",
            "gpu_util": "98%",
            "latency": "880",
            "tokens_per_sec": "40/s",
            "age": "16h",
        }
    ],
    "gpus": [],
}
lat_text = mod.format_cluster(lat_snapshot)
lat_header = next((ln for ln in lat_text.splitlines() if ln.startswith("HPA")), "")
if "latency" not in lat_header.lower():
    raise SystemExit(f"latency HPA subtitle must name latency:\n{lat_text}")
lat_row = next((ln for ln in lat_text.splitlines() if ln.startswith("hermes-vllm ")), "")
for needle in ("880/3000", "98%", "40/s"):
    if needle not in lat_row:
        raise SystemExit(f"latency HPA row must still print util and TOK/S ({needle!r}):\n{lat_text}")

# Same NAME on Pods and GPUs must print the same UTIL, even when instant DCGM is 0%.
aligned = mod.format_cluster(
    {
        "hpas": [],
        "pods": [
            {
                "namespace": "nemoclaw-gpu",
                "name": "hermes-vllm-c9c4bcf65-959dw",
                "ready": "2/2",
                "status": "Running",
                "gpu_util": "98%",
                "latency": "12000",
                "tokens_per_sec": "40/s",
                "age": "3m",
            },
            {
                "namespace": "nemoclaw-gpu",
                "name": "hermes-vllm-c9c4bcf65-rnjbh",
                "ready": "2/2",
                "status": "Running",
                "gpu_util": "72%",
                "latency": "9000",
                "tokens_per_sec": "30/s",
                "age": "2m",
            },
        ],
        "gpus": [
            {
                "index": "5",
                "node": "node",
                "namespace": "nemoclaw-gpu",
                "pod": "nemoclaw-gpu-vllm-metrics-proxy-c9c4bcf65-959dw",
                "util": "0%",
            },
            {
                "index": "6",
                "node": "node",
                "namespace": "nemoclaw-gpu",
                "pod": "hermes-vllm-rnjbh",
                "util": "0%",
            },
        ],
    }
)
pod_959 = next(ln for ln in aligned.splitlines() if "hermes-vllm-959dw" in ln and "Running" in ln)
gpu_959 = next(ln for ln in aligned.splitlines() if ln.startswith("GPU 5"))
pod_rnj = next(ln for ln in aligned.splitlines() if "hermes-vllm-rnjbh" in ln and "Running" in ln)
gpu_rnj = next(ln for ln in aligned.splitlines() if ln.startswith("GPU 6"))
if "98%" not in pod_959 or "98%" not in gpu_959:
    raise SystemExit(
        "Pods GPU UTIL and GPUs UTIL must both be 98% for hermes-vllm-959dw:\n"
        f"{pod_959}\n{gpu_959}"
    )
if "72%" not in pod_rnj or "72%" not in gpu_rnj:
    raise SystemExit(
        "Pods GPU UTIL and GPUs UTIL must both be 72% for hermes-vllm-rnjbh:\n"
        f"{pod_rnj}\n{gpu_rnj}"
    )
if "0%" in gpu_959 or "0%" in gpu_rnj:
    raise SystemExit(f"GPUs table must not keep instant DCGM 0% when Pods UTIL is busy:\n{aligned}")
PY

adapter="${SCRIPT_DIR}/../monitoring/prometheus-adapter-gpu-values.yaml"
if grep -E 'seriesQuery:.*tokens_per_second|[[:space:]]as:[[:space:]]+".*tokens_per_second' "${adapter}"; then
  echo "FAIL: prometheus-adapter must not expose tokens/sec as an HPA custom metric" >&2
  exit 1
fi

echo "OK: one watch labels rows hermes-vllm / openclaw-ollama and prints GPU UTIL, LATENCY, TOK/S"
