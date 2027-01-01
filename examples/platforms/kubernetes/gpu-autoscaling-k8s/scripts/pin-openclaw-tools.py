#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Confirm Fabric already pinned OpenClaw tools. Do not rewrite a live config.

Rewriting openclaw.json while the gateway runs changes requester authority.
The next invoke fails with openclaw_invalid_response, then runtime_unavailable.
Pairing YAML must set agent.tools.enabled: [] so Fabric writes deny at start.
"""

from __future__ import annotations

import glob
import json
import os
import sys
from pathlib import Path


def config_paths() -> list[str]:
    override = (os.environ.get("PIN_OPENCLAW_CONFIG") or "").strip()
    if override:
        return [override]
    paths = glob.glob("/sandbox/tmp/nemo-fabric-openclaw-*/openclaw.json")
    paths += glob.glob(
        "/sandbox/artifacts/.fabric/state/nvidia.fabric.openclaw/*/fabric/openclaw.json"
    )
    return paths


def is_pinned(cfg: object) -> bool:
    if not isinstance(cfg, dict):
        return False
    tools = cfg.get("tools") if isinstance(cfg.get("tools"), dict) else {}
    return tools.get("deny") == ["*"] or tools.get("profile") == "minimal"


def main() -> int:
    paths = config_paths()
    existing = [path for path in paths if Path(path).is_file()]
    if not existing:
        print("missing Fabric OpenClaw config", file=sys.stderr)
        return 1
    path = Path(max(existing, key=lambda item: Path(item).stat().st_mtime))
    cfg = json.loads(path.read_text(encoding="utf-8"))
    if is_pinned(cfg):
        print(f"already pinned {path}")
        return 0
    print(
        f"refusing to rewrite {path} while the OpenClaw gateway runs; "
        "set agent.tools.enabled: [] in the pairing YAML so Fabric writes deny at start",
        file=sys.stderr,
    )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
