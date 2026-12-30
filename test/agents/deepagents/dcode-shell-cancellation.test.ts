// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const patcher = path.resolve("agents/langchain-deepagents-code/patch-shell-cancellation.py");
const harness = String.raw`
import asyncio, importlib.util, json, os, pathlib, signal, subprocess, sys, tempfile, time
spec = importlib.util.spec_from_file_location("patcher", sys.argv[1])
patcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(patcher)
# Exercise the pinned subprocess call contract; native output formatting remains
# in the unmodified execute method and is qualified against the pinned wheel.
source = '''import os, subprocess
class LocalShellBackend:
    def execute(self, command, *, timeout=None):
        try:
            result = subprocess.run(  # noqa: S602
                command, check=False, shell=True, capture_output=True,
                stdin=subprocess.DEVNULL, text=True, timeout=timeout or 20,
                env={"PATH": "/usr/bin:/bin"}, start_new_session=True,
            )
            return result
        except subprocess.TimeoutExpired:
            return subprocess.CompletedProcess(command, 124, "timeout", "")
        except Exception as error:
            return subprocess.CompletedProcess(command, 1, str(error), "")
'''
patched = patcher.patch_source(source)
assert patcher.patch_source(patched) == patched
for invalid in [source.replace("subprocess.run(", "subprocess.call("),
                source + "\n" + patcher.MARKER,
                source.replace("    def execute", "    async def aexecute(self): pass\n    def execute")]:
    try: patcher.patch_source(invalid)
    except RuntimeError: pass
    else: raise AssertionError("drift was accepted")
ns = {}
exec(patched, ns)
backend = ns["LocalShellBackend"]()

def alive(pid):
    result = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)
    return result.returncode == 0 and bool(result.stdout.strip()) and not result.stdout.strip().startswith("Z")

async def ready(marker):
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        if marker.exists() and marker.read_text().strip():
            return int(marker.read_text())
        await asyncio.sleep(.01)
    raise AssertionError("child never started")

async def run(case):
    if case == "normal":
        result = await backend.aexecute("printf 'hello'; printf 'problem' >&2; exit 7")
        assert (result.stdout, result.stderr, result.returncode) == ("hello", "problem", 7)
        return
    if case == "patch-contract": return
    with tempfile.TemporaryDirectory() as temp:
        marker = pathlib.Path(temp) / "child"
        # The shell waits for its own child; cancellation must terminate both.
        command = f"sleep 20 & echo $! > {marker}; wait"
        task = asyncio.create_task(backend.aexecute(command, timeout=.4 if case == "timeout" else 20))
        child = await ready(marker)
        group = os.getpgid(child)
        other = subprocess.Popen(["sleep", "20"], start_new_session=True)
        try:
            if case == "timeout":
                result = await task
                assert result.returncode == 124, "timeout did not propagate"
            else:
                task.cancel()
                if case == "repeat-cancel":
                    await asyncio.sleep(0)
                    task.cancel()
                try: await task
                except asyncio.CancelledError: pass
                else: raise AssertionError("cancellation did not propagate")
            assert not alive(child), "cancelled shell child survived acknowledgement"
            assert not alive(group), "cancelled shell leader survived acknowledgement"
            assert other.poll() is None, "unrelated process was killed"
            recovery = await backend.aexecute("printf recovered")
            assert (recovery.stdout, recovery.returncode) == ("recovered", 0)
        finally:
            try: os.killpg(group, signal.SIGKILL)
            except ProcessLookupError: pass
            other.kill(); other.wait()
            if not task.done():
                task.cancel()
                try: await task
                except asyncio.CancelledError: pass

asyncio.run(run(sys.argv[2]))
print(json.dumps({"case": sys.argv[2], "passed": True}))
`;

describe.skipIf(process.platform === "win32")("managed Deep Code shell cancellation", () => {
  it.each(["patch-contract", "normal", "cancel", "repeat-cancel", "timeout"])(
    "%s preserves process ownership and recovery",
    (scenario) => {
      const result = spawnSync("python3", ["-", patcher, scenario], {
        input: harness,
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ case: scenario, passed: true });
    },
  );
});
