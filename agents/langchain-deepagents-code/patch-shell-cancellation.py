# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Contain shell work when the pinned Deep Agents task is cancelled.

Deep Agents 0.7.29 inherits aexecute's asyncio.to_thread wrapper, which cannot
cancel the executing shell. The managed image owns this temporary compatibility
patch. Remove it when the pinned native backend terminates and joins the command
process group on both async cancellation and its execution deadline.
"""

from __future__ import annotations

import ast
import importlib.metadata
import importlib.util
from pathlib import Path

EXPECTED_VERSION = "0.7.29"
MARKER = "# NemoClaw-managed shell cancellation."
RUN_ANCHOR = "result = subprocess.run(  # noqa: S602"
RUN_REPLACEMENT = "result = _nemoclaw_run(  # noqa: S602"
PATCH = r'''

# NemoClaw-managed shell cancellation.
import asyncio as _nemoclaw_asyncio
import contextvars as _nemoclaw_contextvars
import signal as _nemoclaw_signal
import threading as _nemoclaw_threading
import time as _nemoclaw_time

_nemoclaw_shell_cancel = _nemoclaw_contextvars.ContextVar(
    "nemoclaw_shell_cancel", default=None
)


def _nemoclaw_run(command, *, check, capture_output, timeout, **kwargs):
    """Keep native result formatting while owning this invocation's process group."""
    if check or not capture_output or not kwargs.get("start_new_session"):
        raise RuntimeError("Unsupported managed shell process contract")
    cancellation = _nemoclaw_shell_cancel.get()
    if cancellation is not None and cancellation.is_set():
        raise RuntimeError("Shell command cancelled before launch")
    deadline = _nemoclaw_time.monotonic() + timeout
    with subprocess.Popen(
        command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kwargs
    ) as process:
        try:
            while True:
                if cancellation is not None and cancellation.is_set():
                    raise RuntimeError("Shell command cancelled")
                remaining = deadline - _nemoclaw_time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(command, timeout)
                try:
                    stdout, stderr = process.communicate(timeout=min(remaining, 0.05))
                    break
                except subprocess.TimeoutExpired:
                    continue
        except BaseException:
            # The shell and its ordinary children share this fresh process group.
            # Kill the group even when its leader exited but a child holds a pipe.
            try:
                os.killpg(process.pid, _nemoclaw_signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
            raise
        return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)


async def _nemoclaw_aexecute(self, command, *, timeout=None):
    """Join owned shell cleanup before acknowledging task cancellation."""
    cancellation = _nemoclaw_threading.Event()
    token = _nemoclaw_shell_cancel.set(cancellation)
    try:
        worker = _nemoclaw_asyncio.create_task(
            _nemoclaw_asyncio.to_thread(self.execute, command, timeout=timeout)
        )
    finally:
        _nemoclaw_shell_cancel.reset(token)
    try:
        return await _nemoclaw_asyncio.shield(worker)
    except _nemoclaw_asyncio.CancelledError:
        cancellation.set()
        # Repeated Escape/Ctrl-C must not abandon the cleanup worker.
        while not worker.done():
            try:
                await _nemoclaw_asyncio.shield(worker)
            except _nemoclaw_asyncio.CancelledError:
                continue
        worker.result()
        raise


LocalShellBackend.aexecute = _nemoclaw_aexecute
'''


def patch_source(source: str) -> str:
    if MARKER in source:
        if source.count(PATCH.lstrip()) != 1 or source.count(RUN_REPLACEMENT) != 1:
            raise RuntimeError("Managed shell cancellation patch is partial or stale")
        return source
    tree = ast.parse(source)
    backend = next(
        (node for node in tree.body if isinstance(node, ast.ClassDef)
         and node.name == "LocalShellBackend"), None
    )
    if backend is None or any(
        isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and node.name == "aexecute" for node in backend.body
    ):
        raise RuntimeError("Native shell cancellation boundary changed")
    if source.count(RUN_ANCHOR) != 1:
        raise RuntimeError("Native shell subprocess boundary changed")
    result = source.replace(RUN_ANCHOR, RUN_REPLACEMENT, 1).rstrip() + "\n" + PATCH
    compile(result, "local_shell.py", "exec")
    return result


def main() -> None:
    if importlib.metadata.version("deepagents") != EXPECTED_VERSION:
        raise RuntimeError(f"Expected deepagents=={EXPECTED_VERSION}")
    spec = importlib.util.find_spec("deepagents.backends.local_shell")
    if spec is None or spec.origin is None:
        raise RuntimeError("Deep Agents local shell backend not found")
    path = Path(spec.origin)
    if path.is_symlink() or not path.is_file():
        raise RuntimeError("Unexpected Deep Agents local shell source")
    path.write_text(patch_source(path.read_text(encoding="utf-8")), encoding="utf-8")


if __name__ == "__main__":
    main()
