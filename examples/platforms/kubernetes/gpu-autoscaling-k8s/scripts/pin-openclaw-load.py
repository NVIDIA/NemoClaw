#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Set OpenClaw load-test provider timeout and disable utility recaps.

Do not rewrite tools. Pairing YAML must already pin tools.deny at start.
Adding timeoutSeconds and an empty utilityModel does not change requester
authority. Rewriting tools.deny does, and the next invoke fails.

OpenClaw treats the metrics-proxy Service as a local provider. Activity recaps
and a 20s model-fetch then overlap the user turn. Fabric maps the truncated
stream to openclaw_invalid_response and stops the runtime.
"""

from __future__ import annotations

import glob
import json
import os
import sys
from pathlib import Path

PROVIDER_TIMEOUT_SECONDS = 300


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


def load_settings_needed(cfg: dict) -> bool:
    defaults = cfg.get("agents") if isinstance(cfg.get("agents"), dict) else {}
    defaults = defaults.get("defaults") if isinstance(defaults.get("defaults"), dict) else {}
    if defaults.get("utilityModel") != "":
        return True
    models = cfg.get("models") if isinstance(cfg.get("models"), dict) else {}
    providers = models.get("providers") if isinstance(models.get("providers"), dict) else {}
    if not providers:
        return False
    for provider in providers.values():
        if not isinstance(provider, dict):
            return True
        timeout = provider.get("timeoutSeconds")
        if not isinstance(timeout, (int, float)) or timeout < PROVIDER_TIMEOUT_SECONDS:
            return True
    return False


def apply_load_settings(cfg: dict) -> None:
    agents = cfg.setdefault("agents", {})
    if not isinstance(agents, dict):
        agents = {}
        cfg["agents"] = agents
    defaults = agents.setdefault("defaults", {})
    if not isinstance(defaults, dict):
        defaults = {}
        agents["defaults"] = defaults
    defaults["utilityModel"] = ""
    models = cfg.setdefault("models", {})
    if not isinstance(models, dict):
        models = {}
        cfg["models"] = models
    providers = models.get("providers")
    if not isinstance(providers, dict):
        return
    for provider in providers.values():
        if isinstance(provider, dict):
            provider["timeoutSeconds"] = PROVIDER_TIMEOUT_SECONDS


def main() -> int:
    paths = config_paths()
    existing = [path for path in paths if Path(path).is_file()]
    if not existing:
        print("missing Fabric OpenClaw config", file=sys.stderr)
        return 1
    path = Path(max(existing, key=lambda item: Path(item).stat().st_mtime))
    raw = path.read_text(encoding="utf-8")
    cfg = json.loads(raw)
    if not is_pinned(cfg):
        print(
            f"refusing to rewrite {path} while the OpenClaw gateway runs; "
            "set agent.tools.enabled: [] in the pairing YAML so Fabric writes deny at start",
            file=sys.stderr,
        )
        return 1
    if not isinstance(cfg, dict) or not load_settings_needed(cfg):
        print(f"already set {path}")
        return 0
    apply_load_settings(cfg)
    path.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    print(f"load settings applied {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
