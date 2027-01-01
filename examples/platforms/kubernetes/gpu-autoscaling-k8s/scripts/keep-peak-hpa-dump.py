#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Keep the get-hpa dump at peak replica count.

Keep the best 8-Ready snapshot so RESULTS is not empty. Prefer more Ready
pods, then more GPU UTIL > 0% or published LATENCY. An all-busy dump
replaces a partial 8-Ready dump. Idle and smaller replica counts do not.
"""

from __future__ import annotations

import argparse
import re
import shutil
from pathlib import Path

POD_ROW = re.compile(
    r"^\S+\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+\S+\s+\S+\s*$"
)


def _pod_rows(text: str) -> list[tuple[str, str, str, str]]:
    rows: list[tuple[str, str, str, str]] = []
    in_pods = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped == "Pods":
            in_pods = True
            continue
        if not in_pods:
            continue
        if not stripped or stripped == "GPUs" or stripped.startswith("NAME"):
            if stripped == "GPUs":
                break
            continue
        match = POD_ROW.match(stripped)
        if not match:
            if stripped.startswith("NAME") or stripped.startswith("deployment"):
                break
            continue
        rows.append((match.group(1), match.group(2), match.group(3), match.group(4)))
    return rows


def _ready_running(rows: list[tuple[str, str, str, str]]) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    for ready, status, util, latency in rows:
        if ready == "2/2" and status == "Running":
            out.append((util, latency))
    return out


def _util_busy(util: str) -> bool:
    try:
        return float(util.rstrip("%")) > 0
    except ValueError:
        return False


def dump_kind(text: str) -> str:
    if "scaling on LLM latency" in text:
        return "latency"
    return "gpu_utilization"


def peak_dump_score(text: str) -> tuple[int, int, int]:
    """Higher is more Ready pods, then more utilized or published LATENCY."""
    ready = _ready_running(_pod_rows(text))
    gpu_busy = sum(1 for util, _latency in ready if _util_busy(util))
    latency_set = sum(1 for _util, latency in ready if latency not in ("?",))
    kind = dump_kind(text)
    if kind == "latency":
        return (len(ready), latency_set, gpu_busy)
    return (len(ready), gpu_busy, latency_set)


def dump_unknown_count(text: str) -> int:
    """Ready pods whose GPU UTIL is 0% or `?`."""
    return sum(
        1 for util, _latency in _ready_running(_pod_rows(text)) if not _util_busy(util)
    )


def dump_utilized_enough(text: str, min_busy: int = 8) -> bool:
    """True when every Ready GPU has UTIL above zero."""
    ready = _ready_running(_pod_rows(text))
    if len(ready) < min_busy:
        return False
    return dump_unknown_count(text) == 0


def keep_peak_dump(dest: Path, candidate: Path, min_busy: int = 8) -> None:
    if not candidate.is_file():
        return
    new = candidate.read_text(encoding="utf-8")
    if len(_ready_running(_pod_rows(new))) < min_busy:
        return
    if not dest.is_file() or dest.stat().st_size == 0:
        shutil.copyfile(candidate, dest)
        return
    old = dest.read_text(encoding="utf-8")
    if peak_dump_score(new) > peak_dump_score(old):
        dest.write_text(new, encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Replace DEST with CANDIDATE when the candidate is a better peak dump."
    )
    parser.add_argument("dest", nargs="?")
    parser.add_argument("candidate", nargs="?")
    parser.add_argument("--min-busy", type=int, default=8)
    parser.add_argument(
        "--all-busy-ok",
        action="store_true",
        help="Exit 0 when DEST has min-busy Ready GPUs with UTIL above zero.",
    )
    args = parser.parse_args(argv)
    if args.all_busy_ok:
        if not args.dest:
            parser.error("--all-busy-ok requires DEST")
        path = Path(args.dest)
        if not path.is_file():
            return 1
        text = path.read_text(encoding="utf-8")
        return 0 if dump_utilized_enough(text, args.min_busy) else 1
    if not args.dest or not args.candidate:
        parser.error("dest and candidate required")
    keep_peak_dump(Path(args.dest), Path(args.candidate), min_busy=args.min_busy)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
