#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Relocate pinned Hermes gateway metadata below its writable runtime directory.

Hermes v0.21.3 stores ``gateway.pid``, ``gateway.lock``, and
``gateway_state.json`` directly below ``HERMES_HOME``. NemoClaw
correctly makes that config root root-owned and non-writable, so NemoClaw's
managed stop/start recovery cannot remove the old PID file or atomically
refresh runtime status. The next managed start exits with "PID file race lost".

NemoClaw already provisions ``HERMES_HOME/runtime`` as the writable lifecycle
boundary. Patch only the central helpers exercised by NemoClaw's managed
default-gateway lifecycle and channel-directory refresh. The channel-directory
writer creates its temporary file beside the requested path before following
the destination symlink. Relocate that path too, so refreshes cannot mutate the
configuration directory during permission verification.
Direct upstream ``--replace`` cleanup,
planned-stop/takeover markers, and named-profile or service readers still use
top-level paths; that inherited bounded residual is documented in the
dependency review and is not claimed by this patch. The exact source-shape
checks fail closed when the pinned Hermes implementation changes.

Remove this patch when the minimum supported Hermes release natively separates
writable gateway metadata from its configuration root.
"""

from __future__ import annotations

import argparse
from pathlib import Path

OLD_PID_HELPER = '''def _get_pid_path() -> Path:
    return _get_process_hermes_home() / "gateway.pid"
'''
NEW_PID_HELPER = '''def _get_pid_path() -> Path:
    return _get_process_hermes_home() / "runtime" / "gateway.pid"
'''

OLD_STATUS_HELPER = '''def _get_runtime_status_path() -> Path:
    return _get_process_hermes_home() / _RUNTIME_STATUS_FILE
'''
NEW_STATUS_HELPER = '''def _get_runtime_status_path() -> Path:
    return _get_process_hermes_home() / "runtime" / _RUNTIME_STATUS_FILE
'''

OLD_DIRECTORY_HELPER = '''def _directory_path() -> Path:
    return DIRECTORY_PATH or get_hermes_home() / "channel_directory.json"
'''
NEW_DIRECTORY_HELPER = '''def _directory_path() -> Path:
    return DIRECTORY_PATH or get_hermes_home() / "runtime" / "channel_directory.json"
'''


def patched_source(path: Path, replacements: tuple[tuple[str, str, str], ...]) -> str:
    source = path.read_text(encoding="utf-8")

    if all(source.count(old) == 0 and source.count(new) == 1 for _, old, new in replacements):
        return source

    for label, old, new in replacements:
        old_count = source.count(old)
        new_count = source.count(new)
        if old_count != 1 or new_count != 0:
            raise SystemExit(
                "ERROR: Hermes gateway runtime metadata source shape changed; "
                f"expected one unpatched {label} helper, found {old_count} "
                f"(already patched helpers: {new_count})"
            )

    for _, old, new in replacements:
        source = source.replace(old, new)
    return source


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "path",
        nargs="?",
        default="/opt/hermes/gateway/status.py",
        help="Hermes gateway status module to patch",
    )
    parser.add_argument(
        "channel_directory",
        nargs="?",
        default="/opt/hermes/gateway/channel_directory.py",
        help="Hermes channel directory module to patch",
    )
    args = parser.parse_args()
    status = Path(args.path)
    directory = Path(args.channel_directory)
    # Validate both modules before changing either one.
    status_source = patched_source(status, (
        ("PID", OLD_PID_HELPER, NEW_PID_HELPER),
        ("status", OLD_STATUS_HELPER, NEW_STATUS_HELPER),
    ))
    directory_source = patched_source(directory, (
        ("channel directory", OLD_DIRECTORY_HELPER, NEW_DIRECTORY_HELPER),
    ))
    status.write_text(status_source, encoding="utf-8")
    directory.write_text(directory_source, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
