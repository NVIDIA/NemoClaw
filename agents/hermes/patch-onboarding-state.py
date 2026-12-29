#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Keep native first-touch hint bookkeeping out of managed config integrity inputs.

Hermes v2026.9.14 persists four first-touch flags in config.yaml. Completing a
long tool, entering a busy conversation, showing a migration banner, or offering
a first profile can therefore invalidate NemoClaw's authenticated config hash.
NemoClaw owns onboarding in this image. Treat only these four native hints as
handled, including when a retained config predates the image. Other flags keep
their native behavior. This patch never changes config files or integrity hashes.

Remove this patch when the pinned native release keeps these automatic hint
writes outside config.yaml and passes the onboarding-state image build probe.
"""

from __future__ import annotations

import argparse
import hashlib
from pathlib import Path

EXPECTED_SOURCE_SHA256 = "8b1da79e0afc991c3b3ecc4063be416e5a3a6ff74fadb16352bb79271ac1cbb3"
OLD = '''def is_seen(config: Mapping[str, Any], flag: str) -> bool:
    """True if the user has already been shown this first-touch hint."""
    seen = _onboarding_section(config).get("seen")
    return bool(seen.get(flag)) if isinstance(seen, Mapping) else False
'''
NEW = '''def is_seen(config: Mapping[str, Any], flag: str) -> bool:
    """True if the user has already been shown this first-touch hint."""
    # NemoClaw owns onboarding; native hints must not rewrite managed config.
    if flag in (BUSY_INPUT_FLAG, TOOL_PROGRESS_FLAG, OPENCLAW_RESIDUE_FLAG, PROFILE_BUILD_FLAG):
        return True
    seen = _onboarding_section(config).get("seen")
    return bool(seen.get(flag)) if isinstance(seen, Mapping) else False
'''


def patch_source(source: str) -> str:
    if hashlib.sha256(source.encode("utf-8")).hexdigest() != EXPECTED_SOURCE_SHA256:
        raise ValueError("Hermes onboarding source identity changed")
    if source.count(OLD) != 1 or NEW in source:
        raise ValueError("Hermes onboarding is_seen source shape changed")
    patched = source.replace(OLD, NEW, 1)
    compile(patched, "agent/onboarding.py", "exec")
    return patched


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("path", nargs="?", default="/opt/hermes/agent/onboarding.py")
    args = parser.parse_args()
    path = Path(args.path)
    try:
        patched = patch_source(path.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise SystemExit(f"ERROR: {exc}") from exc
    path.write_text(patched, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
