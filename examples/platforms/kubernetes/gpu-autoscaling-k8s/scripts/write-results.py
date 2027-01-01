#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Fill RESULTS-6a/6b/6c/6d.md from captured GPU-utilization and LLM-latency runs."""

from __future__ import annotations

import csv
import json
import sys
from datetime import datetime
from pathlib import Path

METRIC_HEADINGS = {
    "gpu_utilization": "GPU utilization",
    "latency_avg": "LLM latency",
}
METRIC_HPA = {
    "gpu_utilization": "`gpu_utilization_percent`, target 40%",
    "latency_avg": "`nemoclaw_llm_latency_avg_milliseconds`, target 3000 ms",
}


def load_json(path: Path) -> dict:
    if not path.is_file():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def sanitize_hpa(text: str) -> str:
    return text.replace("dgx-19", "node")


def clip_get_hpa_dump(text: str) -> str:
    """Keep one get-hpa.sh frame: HPA table, Pods, GPUs.

    Watch leftovers before the HPA header and kubectl get deploy,hpa,pods
    after the GPUs table stay out of RESULTS.
    """
    lines = text.splitlines()
    start = next(
        (
            i
            for i, line in enumerate(lines)
            if line.startswith("HPA —") or line.startswith("HPA --")
        ),
        0,
    )
    last_gpu: int | None = None
    in_gpus = False
    for i in range(start, len(lines)):
        stripped = lines[i].strip()
        if stripped == "GPUs":
            in_gpus = True
            last_gpu = i
            continue
        if in_gpus:
            if stripped.startswith("GPU") or stripped.startswith("NAME"):
                last_gpu = i
                continue
            break
    end = last_gpu + 1 if last_gpu is not None else len(lines)
    return "\n".join(lines[start:end]).rstrip() + "\n"


def read_dump(path: Path | None) -> str:
    if path is None or not path.is_file():
        return "(missing)\n"
    text = path.read_text(encoding="utf-8", errors="replace")
    return sanitize_hpa(clip_get_hpa_dump(text))


def dump_path(entry: dict, key: str, csv_key: str) -> Path | None:
    raw = entry.get(key)
    if raw:
        return Path(raw)
    csv = entry.get(csv_key) or entry.get("hpa_csv")
    if not csv:
        return None
    parent = Path(csv).parent
    name = "hpa-idle.txt" if key == "idle" else "hpa-peak.txt"
    if (parent / name).is_file():
        return parent / name
    if parent.name in {"openclaw", "hermes"} and (parent.parent / name).is_file():
        return parent.parent / name
    return parent / name


MIXED_REPLICA_NOTE = (
    "Peak `currentReplicas` is HPA `status.currentReplicas` (the `REPLICAS` "
    "column in `get-hpa.sh`): every pod that Deployment created, including "
    "Pending. Peak Ready replicas is Deployment `status.readyReplicas`: pods "
    "that scheduled onto a GPU and can take traffic."
)

MIXED_PENDING_NOTE = (
    "Each runtime HPA ceiling is 8 on a shared pool of eight GPUs. Ready "
    "counts cannot sum above 8. Extra `currentReplicas` stay Pending. Ready "
    "pods that stay above the metric target cause that HPA to create extras "
    "that cannot schedule after the node is full."
)

MIXED_QUESTION_NOTE = (
    "Those `?` values are almost all Pending pods. They never started, so they "
    "have nothing to publish. `<unknown>` in GPU UTIL is the same case. Running "
    "pods publish numbers. `0` UTIL or `0/s` is a published idle gauge, not a "
    "missing one."
)


def mixed_peak_sentence(label: str, ollama: dict, vllm: dict) -> str:
    return (
        f"On {label}, OpenClaw + Ollama reached {ollama['peak_current']} "
        f"`currentReplicas` and {ollama['peak_ready']} Ready. Hermes + vLLM "
        f"reached {vllm['peak_current']} `currentReplicas` and "
        f"{vllm['peak_ready']} Ready."
    )


def notes_section(meta: dict, mixed: bool, extra: str = "") -> str:
    parts: list[str] = []
    if extra.strip():
        parts.append(extra.strip())
    if not parts:
        return ""
    return "## Notes\n\n" + "\n\n".join(parts) + "\n"


def mixed_notes_section(by_id: dict[str, tuple[dict, dict]]) -> str:
    peaks: list[str] = []
    gpu = by_id.get("gpu_utilization")
    if gpu is not None:
        peaks.append(mixed_peak_sentence("GPU utilization", gpu[0], gpu[1]))
    lat = by_id.get("latency_avg")
    if lat is not None:
        peaks.append(mixed_peak_sentence("LLM latency", lat[0], lat[1]))
    extra = "\n\n".join(
        [MIXED_REPLICA_NOTE, MIXED_PENDING_NOTE, *peaks, MIXED_QUESTION_NOTE]
    )
    return notes_section({}, mixed=True, extra=extra)


def hpa_dump_sections(entry: dict, csv_key: str = "hpa_csv") -> str:
    dump = read_dump(dump_path(entry, "peak", csv_key)).rstrip()
    return f"""### `get-hpa.sh`

```text
{dump}
```
"""


def first_pair_rows(path: Path) -> list[tuple[str, int, int]]:
    if not path.is_file():
        return []
    rows: list[tuple[str, int, int]] = []
    last: tuple[int, int] | None = None
    with path.open(encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            current = int(row.get("current_replicas") or 0)
            desired = int(row.get("desired_replicas") or 0)
            pair = (current, desired)
            if pair != last:
                rows.append((row.get("timestamp") or "", current, desired))
                last = pair
    return rows


def client_table(summary: dict) -> str:
    results = summary.get("results") or []
    lines = [
        "```text",
        "User     Sandbox      Successful chats    err  est. tokens",
        "-------- ------------ ---------------- ------ ------------",
    ]
    total_ok = 0
    total_err = 0
    total_tokens = 0
    for item in results:
        user = item.get("user_id", "?")
        sandbox = str(item.get("sandbox", "")).split("--")[-1] or str(item.get("sandbox", ""))
        ok = int(item.get("ok") or 0)
        err = int(item.get("err") or 0)
        tokens = int(item.get("tokens") or 0)
        total_ok += ok
        total_err += err
        total_tokens += tokens
        lines.append(f"user {user:<3} {sandbox:<12} {ok:>16} {err:>6} {tokens:>12}")
    lines.append("-------- ------------ ---------------- ------ ------------")
    lines.append(f"total    {'':<12} {total_ok:>16} {total_err:>6} {total_tokens:>12}")
    lines.append("```")
    return "\n".join(lines)


def age_label(seconds: int) -> str:
    secs = max(0, int(seconds))
    if secs < 60:
        return f"{secs}s"
    if secs < 3600:
        return f"{secs // 60}m"
    if secs < 86400:
        return f"{secs // 3600}h"
    return f"{secs // 86400}d"


def elapsed_age(start: str, ts: str) -> str:
    if not start or not ts:
        return "?"
    try:
        left = datetime.fromisoformat(start.replace("Z", "+00:00"))
        right = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return "?"
    return age_label(int((right - left).total_seconds()))


def hpa_table(rows: list[tuple[str, int, int]]) -> str:
    if not rows:
        return "(no HPA timeline CSV)\n"
    start = rows[0][0]
    lines = [
        "| AGE | `currentReplicas` | `desiredReplicas` |",
        "| --- | --- | --- |",
    ]
    for ts, current, desired in rows:
        lines.append(f"| {elapsed_age(start, ts)} | {current} | {desired} |")
    return "\n".join(lines) + "\n"


def one_pairing_body(meta: dict, summary: dict, csv_path: Path) -> dict:
    rows = first_pair_rows(csv_path)
    peak_current = max((row[1] for row in rows), default=int(meta.get("peak_current") or 0))
    ready = int(meta.get("peak_ready") or 0)
    return {
        "model": meta["model"],
        "client": meta.get("client_flags") or "",
        "users": summary.get("users", meta.get("users")),
        "peak_current": peak_current,
        "peak_ready": ready,
        "ok": summary.get("successful_queries", "?"),
        "err": summary.get("failed_queries", "?"),
        "tokens": summary.get("estimated_tokens", "?"),
        "hpa_rows": rows,
        "summary": summary,
    }


def client_cell(flags: str, users) -> str:
    if flags:
        return f"`{flags}`, {users} users"
    return f"omits `MAX_TOKENS`, {users} users"


def fill_sentence(facts: dict, exclusive: bool = False) -> str:
    _ = exclusive
    if facts["peak_current"] >= 8:
        return (
            f"HPA `currentReplicas` reached {facts['peak_current']}. "
            f"Peak Ready replicas were {facts['peak_ready']}."
        )
    return (
        f"Peak HPA `currentReplicas` were {facts['peak_current']}. "
        f"Peak Ready replicas were {facts['peak_ready']}."
    )


def metric_id(entry: dict) -> str:
    return str(entry.get("id") or "gpu_utilization")


def metric_heading(entry: dict) -> str:
    return METRIC_HEADINGS.get(metric_id(entry), entry.get("heading") or metric_id(entry))


def metric_hpa(entry: dict) -> str:
    return METRIC_HPA.get(metric_id(entry), entry.get("hpa_metric") or "")


def normalize_single_metrics(meta: dict) -> list[dict]:
    if meta.get("metrics"):
        return list(meta["metrics"])
    return [
        {
            "id": "gpu_utilization",
            "client_flags": meta.get("client_flags", ""),
            "summary": meta.get("summary"),
            "hpa_csv": meta.get("hpa_csv"),
            "peak_ready": meta.get("peak_ready"),
            "peak_current": meta.get("peak_current"),
        }
    ]


def normalize_mixed_metrics(meta: dict) -> list[dict]:
    if meta.get("metrics"):
        return list(meta["metrics"])
    return [
        {
            "id": "gpu_utilization",
            "openclaw_client": meta.get("openclaw_client"),
            "hermes_client": meta.get("hermes_client"),
            "openclaw_summary": meta.get("openclaw_summary"),
            "hermes_summary": meta.get("hermes_summary"),
            "openclaw_csv": meta.get("openclaw_csv"),
            "hermes_csv": meta.get("hermes_csv"),
            "openclaw_peak_ready": meta.get("openclaw_peak_ready"),
            "hermes_peak_ready": meta.get("hermes_peak_ready"),
            "openclaw_peak_current": meta.get("openclaw_peak_current"),
            "hermes_peak_current": meta.get("hermes_peak_current"),
        }
    ]


def single_table(column: str, facts: dict, hpa_metric: str) -> str:
    return f"""| | {column} |
| --- | --- |
| Model | `{facts["model"]}` |
| GPUs per pod | 1 |
| HPA `spec.maxReplicas` | 8 |
| HPA metric | {hpa_metric} |
| Client | {client_cell(facts["client"], facts["users"])} |
| Peak `currentReplicas` | {facts["peak_current"]} |
| Peak Ready replicas | {facts["peak_ready"]} |
| Successful chats / errors | {facts["ok"]} / {facts["err"]} |
| Estimated reply tokens | {facts["tokens"]} |"""


def mixed_table(ollama: dict, vllm: dict, hpa_metric: str) -> str:
    return f"""| | OpenClaw + Ollama | Hermes + vLLM |
| --- | --- | --- |
| Model | `{ollama["model"]}` | `{vllm["model"]}` |
| GPUs per pod | 1 | 1 |
| HPA `spec.maxReplicas` | 8 | 8 |
| HPA metric | {hpa_metric} | {hpa_metric} |
| Client | {client_cell(ollama["client"], ollama["users"])} | {client_cell(vllm["client"], vllm["users"])} |
| Peak `currentReplicas` | {ollama["peak_current"]} | {vllm["peak_current"]} |
| Peak Ready replicas | {ollama["peak_ready"]} | {vllm["peak_ready"]} |
| Successful chats / errors | {ollama["ok"]} / {ollama["err"]} | {vllm["ok"]} / {vllm["err"]} |
| Estimated reply tokens | {ollama["tokens"]} | {vllm["tokens"]} |"""


def intro_runs(meta: dict, metrics: list[dict], mixed: bool) -> str:
    ids = [metric_id(entry) for entry in metrics]
    if "gpu_utilization" in ids and "latency_avg" in ids:
        both = "GPU-utilization and LLM-latency"
    elif "latency_avg" in ids:
        both = "LLM-latency"
    else:
        both = "GPU-utilization"
    step = "6d" if mixed else meta["step"]
    if mixed:
        return (
            f"{both} 6d runs on an NVIDIA DGX B200 with eight allocatable GPUs.\n"
            "Helm releases `nemoclaw-gpu-ollama` and `nemoclaw-gpu-vllm` shared namespace `nemoclaw-gpu`."
        )
    return f"{both} {step} runs on an NVIDIA DGX B200 with eight allocatable GPUs."


def markdown_single(meta: dict) -> str:
    metrics = normalize_single_metrics(meta)
    sections: list[str] = []
    for entry in metrics:
        facts = one_pairing_body(
            {
                "model": meta["model"],
                "client_flags": entry.get("client_flags") or "",
                "users": meta.get("users"),
                "peak_current": entry.get("peak_current"),
                "peak_ready": entry.get("peak_ready"),
            },
            load_json(Path(entry["summary"])),
            Path(entry["hpa_csv"]),
        )
        hpa = metric_hpa(entry)
        sections.append(
            f"""## {metric_heading(entry)}

{single_table(meta["column"], facts, hpa)}

{fill_sentence(facts, exclusive=True)}
HPA `REPLICAS` is replica count, not GPU count. Reply tokens are estimated from reply length (about 4 characters per token).

{hpa_dump_sections(entry)}
### Client table

{client_table(facts["summary"])}
"""
        )
    body = "\n".join(sections).rstrip()
    return f"""<!--
  SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

# {meta["title"]}

{intro_runs(meta, metrics, mixed=False)}

{meta["setup"]}

{body}
{notes_section(meta, mixed=False)}
"""


def mixed_facts(meta: dict, entry: dict, side: str) -> dict:
    return one_pairing_body(
        {
            "model": meta[f"{side}_model"],
            "client_flags": entry.get(f"{side}_client") or "",
            "users": meta.get(f"{side}_users"),
            "peak_current": entry.get(f"{side}_peak_current"),
            "peak_ready": entry.get(f"{side}_peak_ready"),
        },
        load_json(Path(entry[f"{side}_summary"])),
        Path(entry[f"{side}_csv"]),
    )


def markdown_mixed(meta: dict) -> str:
    metrics = normalize_mixed_metrics(meta)
    sections: list[str] = []
    by_id: dict[str, tuple[dict, dict]] = {}
    for entry in metrics:
        ollama = mixed_facts(meta, entry, "openclaw")
        vllm = mixed_facts(meta, entry, "hermes")
        by_id[metric_id(entry)] = (ollama, vllm)
        hpa = metric_hpa(entry)
        sections.append(
            f"""## {metric_heading(entry)}

{mixed_table(ollama, vllm, hpa)}

The node has one pool of eight GPUs. Each runtime HPA ceiling is 8. Extra pods stay Pending when the node is full.
HPA `REPLICAS` is replica count, not GPU count. Reply tokens are estimated from reply length (about 4 characters per token).

{hpa_dump_sections(entry, "openclaw_csv")}
### OpenClaw client table

{client_table(ollama["summary"])}

### Hermes client table

{client_table(vllm["summary"])}
"""
        )
    body = "\n".join(sections).rstrip()
    return f"""<!--
  SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

# Mixed OpenClaw and Hermes results

{intro_runs(meta, metrics, mixed=True)}

{meta["setup"]}

{body}
{mixed_notes_section(by_id)}
"""


def resolve_meta_paths(run: Path, value):
    if isinstance(value, dict):
        return {key: resolve_meta_paths(run, item) for key, item in value.items()}
    if isinstance(value, list):
        return [resolve_meta_paths(run, item) for item in value]
    if isinstance(value, str) and value.endswith((".json", ".csv", ".txt", ".md")):
        path = Path(value)
        if path.is_absolute():
            return str(path)
        bases = [run, *list(run.parents)[:4]]
        for base in bases:
            candidate = base / path
            if candidate.exists():
                return str(candidate.resolve())
        parts = path.parts
        for index in range(len(parts)):
            candidate = run.joinpath(*parts[index:])
            if candidate.exists():
                return str(candidate.resolve())
        return str((run.parent.parent / path).resolve())
    return value


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: write-results.py DIR", file=sys.stderr)
        return 2
    run = Path(sys.argv[1])
    meta = resolve_meta_paths(run, load_json(run / "meta.json"))
    dest = Path(meta["dest"])
    if meta.get("kind") == "mixed":
        dest.write_text(markdown_mixed(meta), encoding="utf-8")
    else:
        dest.write_text(markdown_single(meta), encoding="utf-8")
    print(f"wrote {dest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
