#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# RESULTS-6a/6b/6c/6d must record both HPA metrics: gpu_utilization and
# latency_avg. Each metric keeps its own peak replicas, chat counts, one
# get-hpa.sh terminal dump, and client table. Mixed 6d Notes define
# currentReplicas compared to Ready, Pending extras, and Pending `?`.
# Omit idle dumps, HPA timelines, and the unused `?` LATENCY/TOK/S note.
# The summary table omits time-to-peak and time-back-to-1 rows.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WRITER="${SCRIPT_DIR}/write-results.py"

python3 - "${WRITER}" <<'PY'
import csv
import json
import subprocess
import sys
import tempfile
from pathlib import Path

writer = Path(sys.argv[1])


def write_csv(path: Path, rows: list[tuple[str, int, int]]) -> None:
    with path.open("w", encoding="utf-8", newline="") as handle:
        out = csv.DictWriter(handle, fieldnames=["timestamp", "current_replicas", "desired_replicas"])
        out.writeheader()
        for ts, current, desired in rows:
            out.writerow(
                {
                    "timestamp": ts,
                    "current_replicas": current,
                    "desired_replicas": desired,
                }
            )


def summary(users: int, ok: int, err: int, tokens: int) -> dict:
    per = max(1, ok // users)
    leftover = ok - per * (users - 1)
    results = []
    for i in range(users):
        n = leftover if i == users - 1 else per
        results.append(
            {
                "user_id": i,
                "sandbox": f"nc-ws--user-{i:04d}",
                "ok": n,
                "err": err if i == 0 else 0,
                "tokens": tokens // users,
            }
        )
    return {
        "users": users,
        "successful_queries": ok,
        "failed_queries": err,
        "estimated_tokens": tokens,
        "reached_target": True,
        "results": results,
    }


gpu_rows = [
    ("2026-12-23T11:00:00+00:00", 1, 1),
    ("2026-12-23T11:10:00+00:00", 8, 8),
    ("2026-12-23T11:15:00+00:00", 1, 1),
]
lat_rows = [
    ("2026-12-23T12:00:00+00:00", 1, 1),
    ("2026-12-23T12:08:00+00:00", 8, 8),
    ("2026-12-23T12:20:00+00:00", 1, 1),
]

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    dest = root / "RESULTS-6b.md"
    gpu = root / "gpu_utilization"
    lat = root / "latency_avg"
    gpu.mkdir()
    lat.mkdir()
    gpu_summary = gpu / "summary_10users.json"
    lat_summary = lat / "summary_10users.json"
    gpu_csv = gpu / "hpa_10users.csv"
    lat_csv = lat / "hpa_10users.csv"
    gpu_summary.write_text(json.dumps(summary(10, 743, 0, 118000)) + "\n", encoding="utf-8")
    lat_summary.write_text(json.dumps(summary(10, 40, 0, 9000)) + "\n", encoding="utf-8")
    write_csv(gpu_csv, gpu_rows)
    write_csv(lat_csv, lat_rows)
    (gpu / "hpa-idle.txt").write_text(
        "HPA — scaling on GPU utilization.\nGPU 0  dgx-19       0%       hermes-vllm-idle\n",
        encoding="utf-8",
    )
    (gpu / "hpa-peak.txt").write_text(
        "GPU 7  dgx-19       0%       leftover-previous-frame\n"
        "HPA — scaling on GPU utilization (current / target). LATENCY and TOK/S are display-only.\n"
        "NAME                     HPA          GPU UTIL   LATENCY  TOK/S    MINPODS  MAXPODS  REPLICAS   AGE\n"
        "hermes-vllm              59.5%/40%    21.62%     0        0/s      1        8        8          15m\n"
        "\n"
        "Pods\n"
        "NAME                     READY   STATUS      GPU UTIL   LATENCY  TOK/S    AGE\n"
        "hermes-vllm-peak         2/2     Running     90%        0        0/s      5m\n"
        "\n"
        "GPUs\n"
        "GPU    NODE         UTIL     NAME\n"
        "GPU 0  dgx-19       90%      hermes-vllm-peak\n"
        "\n"
        "NAME                              READY   UP-TO-DATE   AVAILABLE   AGE\n"
        "deployment.apps/hermes-vllm       8/8     8            8           38h\n"
        "horizontalpodautoscaler.autoscaling/hermes-vllm   Deployment/hermes-vllm   59500m/40   1         8         8          15m\n"
        "pod/hermes-vllm-597c69bb9-peak    2/2     Running   0          5m\n",
        encoding="utf-8",
    )
    (lat / "hpa-idle.txt").write_text(
        "HPA — scaling on LLM latency.\nGPU 0  dgx-19       0%       hermes-vllm-lat-idle\n",
        encoding="utf-8",
    )
    (lat / "hpa-peak.txt").write_text(
        "HPA — scaling on LLM latency.\nGPU 0  dgx-19       12%      hermes-vllm-lat-peak\n",
        encoding="utf-8",
    )
    meta = {
        "kind": "single",
        "title": "Hermes + vLLM results",
        "step": "6b",
        "column": "Hermes + vLLM",
        "client_script": "client-hermes.sh",
        "model": "nvidia/NVIDIA-Nemotron-3-Nano-4B-FP8",
        "setup": "Helm release `nemoclaw-gpu-vllm` only.",
        "dest": str(dest),
        "raw_dir": "e2e-results/fresh-6b/",
        "extra": "- Exclusive vLLM.\n",
        "metrics": [
            {
                "id": "gpu_utilization",
                "client_flags": "MAX_TOKENS=2048 MAX_REPLICAS_HOLD_SEC=60",
                "summary": str(gpu_summary),
                "hpa_csv": str(gpu_csv),
                "peak_ready": 8,
            },
            {
                "id": "latency_avg",
                "client_flags": "",
                "summary": str(lat_summary),
                "hpa_csv": str(lat_csv),
                "peak_ready": 8,
            },
        ],
    }
    (root / "meta.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    proc = subprocess.run([sys.executable, str(writer), str(root)], capture_output=True, text=True)
    if proc.returncode != 0:
        raise SystemExit(f"writer failed: {proc.stderr}")
    text = dest.read_text(encoding="utf-8")
    if "## GPU utilization" not in text:
        raise SystemExit("RESULTS must include a GPU utilization section")
    if "## LLM latency" not in text:
        raise SystemExit("RESULTS must include an LLM latency section")
    if "`gpu_utilization_percent`, target 40%" not in text:
        raise SystemExit("GPU utilization section must name gpu_utilization_percent")
    if "`nemoclaw_llm_latency_avg_milliseconds`, target 3000 ms" not in text:
        raise SystemExit("LLM latency section must name nemoclaw_llm_latency_avg_milliseconds")
    if "743 / 0" not in text:
        raise SystemExit("GPU utilization section must keep that metric's chat counts")
    if "40 / 0" not in text:
        raise SystemExit("LLM latency section must keep that metric's chat counts")
    if "MAX_TOKENS=2048 MAX_REPLICAS_HOLD_SEC=60" not in text:
        raise SystemExit("GPU utilization section must keep the GPU-util client flags")
    gpu_idx = text.index("## GPU utilization")
    lat_idx = text.index("## LLM latency")
    if gpu_idx > lat_idx:
        raise SystemExit("GPU utilization must come before LLM latency")
    latency_block = text[lat_idx:]
    gpu_block = text[gpu_idx:lat_idx]
    if "INFLIGHT=" in gpu_block:
        raise SystemExit("GPU utilization must not keep an INFLIGHT client flag")
    if "INFLIGHT=" in latency_block:
        raise SystemExit("LLM latency must omit an INFLIGHT client flag")
    if "omits `MAX_TOKENS`" not in latency_block:
        raise SystemExit("LLM latency Client cell must say it omits MAX_TOKENS")
    if "polled the same window" in text or "](scripts/client-hermes.sh)" in text:
        raise SystemExit("RESULTS must not repeat the client script and get-hpa.sh intro")
    if "23 December" in text or "dgx-19" in text:
        raise SystemExit("RESULTS must not include the run date or node hostname")
    if "Idle `get-hpa.sh`" in text or "Peak `get-hpa.sh`" in text:
        raise SystemExit("RESULTS must not keep idle or peak get-hpa headings")
    if gpu_block.count("### `get-hpa.sh`") != 1 or latency_block.count("### `get-hpa.sh`") != 1:
        raise SystemExit("each metric must keep one get-hpa.sh terminal dump")
    if "After scale-down" in text:
        raise SystemExit("After scale-down get-hpa.sh stays out of RESULTS")
    if "## Notes" in text:
        raise SystemExit("Hermes RESULTS must not include a Notes section")
    if "hermes-vllm-idle" in gpu_block:
        raise SystemExit("GPU utilization must omit the idle get-hpa dump")
    if "hermes-vllm-peak" not in gpu_block:
        raise SystemExit("GPU utilization must embed the get-hpa.sh terminal dump")
    if "hermes-vllm-lat-idle" in latency_block:
        raise SystemExit("LLM latency must omit the idle get-hpa dump")
    if "hermes-vllm-lat-peak" not in latency_block:
        raise SystemExit("LLM latency must embed the get-hpa.sh terminal dump")
    if "First poll to that peak" in text:
        raise SystemExit("RESULTS tables must omit First poll to that peak currentReplicas")
    if "Peak `currentReplicas` back to 1" in text:
        raise SystemExit("RESULTS tables must omit Peak currentReplicas back to 1")
    if "GPU 0  node" not in gpu_block:
        raise SystemExit("get-hpa dumps must not print the node hostname")
    if "leftover-previous-frame" in gpu_block:
        raise SystemExit("get-hpa dump must start at the HPA header, not a leftover watch line")
    if "deployment.apps/" in gpu_block or "horizontalpodautoscaler.autoscaling/" in gpu_block:
        raise SystemExit("get-hpa dump must omit kubectl get deploy,hpa,pods")
    if "pod/hermes-vllm-597c69bb9-peak" in gpu_block:
        raise SystemExit("get-hpa dump must omit kubectl pod rows")
    if "GPUs" not in gpu_block or "Pods" not in gpu_block:
        raise SystemExit("get-hpa dump must keep the Pods and GPUs tables")
    if "HPA timeline" in text or "HPA poll" in text:
        raise SystemExit("RESULTS must omit HPA timeline tables")
    if "| Step |" in text:
        raise SystemExit("HPA timeline must not number rows as Step 1, 2, 3")
    if "| AGE |" in text:
        raise SystemExit("RESULTS must omit the HPA AGE timeline table")
    if "Previous pairing sandboxes" in text or "started with a free node" in text:
        raise SystemExit("RESULTS must not say previous pairings were uninstalled")
    if "Raw logs stay out of git" in text:
        raise SystemExit("RESULTS must not point at e2e-results paths")
    if "Default 1-GPU Nano chart" in text:
        raise SystemExit("RESULTS must not say Default 1-GPU Nano chart")
    if "The eight GPUs filled" in text or "No other GPU Helm release was installed" in text:
        raise SystemExit("RESULTS must not say the eight GPUs filled at eight Ready replicas")
    if "reached_target" in text:
        raise SystemExit("RESULTS must not include Client reached_target in the table")
    if "`?` in LATENCY or TOK/S" in text:
        raise SystemExit("RESULTS must omit the unused ? LATENCY/TOK/S note")

    dest6d = root / "RESULTS-6d.md"
    mixed = root / "mixed"
    mixed.mkdir()
    g_oc = mixed / "gpu_oc.json"
    g_he = mixed / "gpu_he.json"
    l_oc = mixed / "lat_oc.json"
    l_he = mixed / "lat_he.json"
    g_oc_csv = mixed / "gpu_oc.csv"
    g_he_csv = mixed / "gpu_he.csv"
    l_oc_csv = mixed / "lat_oc.csv"
    l_he_csv = mixed / "lat_he.csv"
    g_oc.write_text(json.dumps(summary(2, 491, 0, 180000)) + "\n", encoding="utf-8")
    g_he.write_text(json.dumps(summary(6, 1050, 0, 179000)) + "\n", encoding="utf-8")
    l_oc.write_text(json.dumps(summary(2, 20, 0, 8000)) + "\n", encoding="utf-8")
    l_he.write_text(json.dumps(summary(6, 30, 0, 9000)) + "\n", encoding="utf-8")
    write_csv(g_oc_csv, gpu_rows)
    write_csv(g_he_csv, gpu_rows)
    write_csv(l_oc_csv, lat_rows)
    write_csv(l_he_csv, lat_rows)
    (mixed / "gpu-idle.txt").write_text("openclaw-ollama idle dump\n", encoding="utf-8")
    (mixed / "gpu-peak.txt").write_text("openclaw-ollama peak dump\n", encoding="utf-8")
    (mixed / "lat-idle.txt").write_text("latency idle dump\n", encoding="utf-8")
    (mixed / "lat-peak.txt").write_text("latency peak dump\n", encoding="utf-8")
    mixed_root = root / "fresh-6d"
    mixed_root.mkdir()
    mixed_meta = {
        "kind": "mixed",
        "setup": "README default 2 OpenClaw sandboxes and 6 Hermes sandboxes.",
        "dest": str(dest6d),
        "openclaw_model": "llama3.2:3b",
        "hermes_model": "nvidia/NVIDIA-Nemotron-3-Nano-4B-FP8",
        "openclaw_users": 2,
        "hermes_users": 6,
        "raw_dir": "e2e-results/fresh-6d/",
        "extra": "- Shared 8 GPUs.\n",
        "metrics": [
            {
                "id": "gpu_utilization",
                "openclaw_client": "MAX_TOKENS=2048",
                "hermes_client": "MAX_TOKENS=2048",
                "openclaw_summary": str(g_oc),
                "hermes_summary": str(g_he),
                "openclaw_csv": str(g_oc_csv),
                "hermes_csv": str(g_he_csv),
                "openclaw_peak_ready": 5,
                "hermes_peak_ready": 5,
                "idle": str(mixed / "gpu-idle.txt"),
                "peak": str(mixed / "gpu-peak.txt"),
            },
            {
                "id": "latency_avg",
                "openclaw_client": "",
                "hermes_client": "",
                "openclaw_summary": str(l_oc),
                "hermes_summary": str(l_he),
                "openclaw_csv": str(l_oc_csv),
                "hermes_csv": str(l_he_csv),
                "openclaw_peak_ready": 4,
                "hermes_peak_ready": 4,
                "idle": str(mixed / "lat-idle.txt"),
                "peak": str(mixed / "lat-peak.txt"),
            },
        ],
    }
    (mixed_root / "meta.json").write_text(json.dumps(mixed_meta, indent=2) + "\n", encoding="utf-8")
    proc = subprocess.run(
        [sys.executable, str(writer), str(mixed_root)], capture_output=True, text=True
    )
    if proc.returncode != 0:
        raise SystemExit(f"mixed writer failed: {proc.stderr}")
    mixed_text = dest6d.read_text(encoding="utf-8")
    if mixed_text.count("## GPU utilization") != 1 or mixed_text.count("## LLM latency") != 1:
        raise SystemExit("mixed RESULTS must have one GPU utilization section and one LLM latency section")
    if "491 / 0" not in mixed_text or "1050 / 0" not in mixed_text:
        raise SystemExit("mixed GPU utilization must keep both pairing chat counts")
    if "20 / 0" not in mixed_text or "30 / 0" not in mixed_text:
        raise SystemExit("mixed LLM latency must keep both pairing chat counts")
    lat_block = mixed_text[mixed_text.index("## LLM latency") :]
    if "polled the same window" in mixed_text or "](scripts/client.sh)" in mixed_text:
        raise SystemExit("mixed RESULTS must not repeat the client.sh and get-hpa.sh intro")
    if "## Notes" not in mixed_text:
        raise SystemExit("mixed RESULTS must include Notes")
    notes = mixed_text[mixed_text.index("## Notes") :]
    if "0777" in notes or "sticky" in notes:
        raise SystemExit("mixed Notes must omit the OpenClaw /sandbox sticky-bit note")
    if "HPA `status.currentReplicas`" not in notes:
        raise SystemExit("mixed Notes must name the currentReplicas field")
    if "`status.readyReplicas`" not in notes:
        raise SystemExit("mixed Notes must name the readyReplicas field")
    if "OpenClaw + Ollama reached 8 `currentReplicas` and 5 Ready" not in notes:
        raise SystemExit("mixed Notes must record this run's GPU-utilization OpenClaw peaks")
    if "Hermes + vLLM reached 8 `currentReplicas` and 5 Ready" not in notes:
        raise SystemExit("mixed Notes must record this run's GPU-utilization Hermes peaks")
    if "OpenClaw + Ollama reached 8 `currentReplicas` and 4 Ready" not in notes:
        raise SystemExit("mixed Notes must record this run's LLM-latency OpenClaw peaks")
    if "Those `?` values are almost all Pending pods" not in notes:
        raise SystemExit("mixed Notes must say ? values are almost all Pending pods")
    if "nothing to publish" not in notes:
        raise SystemExit("mixed Notes must say Pending pods have nothing to publish")
    if "`<unknown>`" not in notes:
        raise SystemExit("mixed Notes must say Pending GPU UTIL is <unknown>")
    if "published idle gauge" not in notes:
        raise SystemExit("mixed Notes must distinguish 0 UTIL from ?")
    gpu_mixed = mixed_text[mixed_text.index("## GPU utilization") : mixed_text.index("## LLM latency")]
    if "Idle `get-hpa.sh`" in mixed_text or "Peak `get-hpa.sh`" in mixed_text:
        raise SystemExit("mixed RESULTS must not keep idle or peak get-hpa headings")
    if gpu_mixed.count("### `get-hpa.sh`") != 1 or lat_block.count("### `get-hpa.sh`") != 1:
        raise SystemExit("mixed RESULTS must keep one get-hpa.sh terminal dump per metric")
    if "openclaw-ollama idle dump" in gpu_mixed:
        raise SystemExit("mixed GPU utilization must omit the idle get-hpa dump")
    if "openclaw-ollama peak dump" not in gpu_mixed:
        raise SystemExit("mixed GPU utilization must embed the get-hpa.sh terminal dump")
    if "latency idle dump" in lat_block:
        raise SystemExit("mixed LLM latency must omit the idle get-hpa dump")
    if "latency peak dump" not in lat_block:
        raise SystemExit("mixed LLM latency must embed the get-hpa.sh terminal dump")
    if "First poll to that peak" in mixed_text:
        raise SystemExit("mixed RESULTS tables must omit First poll to that peak currentReplicas")
    if "Peak `currentReplicas` back to 1" in mixed_text:
        raise SystemExit("mixed RESULTS tables must omit Peak currentReplicas back to 1")
    if "HPA timeline" in mixed_text or "HPA poll" in mixed_text:
        raise SystemExit("mixed RESULTS must omit HPA timeline tables")
    if "| Step |" in mixed_text:
        raise SystemExit("mixed HPA timeline must not number rows as Step")
    if "| AGE |" in mixed_text:
        raise SystemExit("mixed RESULTS must omit the HPA AGE timeline table")
    if "Previous pairing sandboxes" in mixed_text or "Raw logs stay out of git" in mixed_text:
        raise SystemExit("mixed RESULTS must not mention uninstall or e2e-results paths")
    if "reached_target" in mixed_text:
        raise SystemExit("mixed RESULTS must not include Client reached_target in the table")
    if "`?` in LATENCY or TOK/S" in mixed_text:
        raise SystemExit("mixed RESULTS must omit the unused ? LATENCY/TOK/S note")
PY

echo "OK: RESULTS files record GPU utilization and LLM latency for exclusive and mixed pairings"
