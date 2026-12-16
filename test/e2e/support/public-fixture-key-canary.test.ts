// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it.each([
  "leading-guard",
  "interior-guard",
  "forbidden-after-guard",
  "unknown-eio",
  "ordinary-swapped-eio",
  "unavailable-pagemap",
  "short-pagemap",
  "backed-guard",
  "swap-encoded-guard",
  "missing-positive-control",
  "separated-fragments",
  "guard-time-budget",
])("verifies the runner snapshot for %s", (scenario) => {
  const result = spawnSync(
    "python3",
    [
      "-c",
      String.raw`
from contextlib import contextmanager, redirect_stdout
import errno, hashlib, io, json, os, runpy, struct, sys, tempfile
from pathlib import Path
from unittest.mock import patch

scenario = sys.argv[1]
module = runpy.run_path("tools/e2e/public-fixture-key-canary.py")
g = module["main"].__globals__
page = os.sysconf("SC_PAGE_SIZE")
selected, forbidden = "1" * 64, "2" * 64
digest = lambda value: hashlib.sha256(value.encode()).hexdigest()
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory); proc = root / "proc"; worker = proc / "123"
    worker.mkdir(parents=True); (proc / "self").mkdir()
    (proc / "self/maps").write_text("synthetic admission")
    (worker / "comm").write_text("Runner.Worker\n")
    guards = {page if scenario in {"interior-guard", "separated-fragments"} else 0}
    pages = 1000 if scenario == "guard-time-budget" else 3
    if scenario == "guard-time-budget": guards = set(range(0, pages * page, page))
    (worker / "maps").write_text(f"0000-{pages * page:x} rw-p 0 00:00 0\n")
    flags = [1 << 58 if index * page in guards else 0 for index in range(pages)]
    if scenario == "unknown-eio": flags = [0] * pages
    if scenario == "ordinary-swapped-eio": flags = [1 << 62] * pages
    if scenario == "backed-guard": flags[0] |= 1 << 63
    if scenario == "swap-encoded-guard": flags[0] |= 1 << 62
    (worker / "pagemap").write_bytes(b"".join(struct.pack("=Q", flag) for flag in flags))
    if scenario == "short-pagemap": (worker / "pagemap").write_bytes(b"short")
    if scenario == "unavailable-pagemap": (worker / "pagemap").unlink()
    identity = root / "nemoclaw-public-fixtures/mcp-openclaw/identity"
    identity.parent.mkdir(parents=True); identity.write_text("CANARY_FORWARDING_IDENTITY_mcp-openclaw"); identity.chmod(0o600)
    data = bytearray(b"x" * (pages * page))
    positive = page if 0 in guards else 0
    if scenario != "missing-positive-control": data[positive:positive+64] = selected.encode()
    if scenario == "forbidden-after-guard": data[2*page:2*page+64] = forbidden.encode()
    if scenario == "separated-fragments":
        data[page-32:page] = forbidden[:32].encode(); data[2*page:2*page+32] = forbidden[32:].encode()
    env = {"GITHUB_ACTIONS":"true", "RUNNER_ENVIRONMENT":"github-hosted", "RUNNER_TEMP":str(root),
           "CANARY_CALLER_SHA":"synthetic", "CANARY_WORKFLOW_SHA":"synthetic", "CANARY_CALLER_REF":"synthetic", "CANARY_WORKFLOW_REF":"synthetic",
           "CANARY_SESSION_DIGEST":digest(selected), "CANARY_FORBIDDEN_DIGESTS":json.dumps([digest(forbidden),digest("3"*64)])}
    actual_path = Path; actual_open = Path.open; opens = []
    def paths(value):
        return actual_path(str(value).replace("/proc",str(proc),1)) if str(value).startswith("/proc") else actual_path(value)
    class Memory(io.BytesIO):
        def read(self, size=-1):
            start = self.tell()
            if start in guards: raise OSError(errno.EIO,"synthetic inaccessible guard")
            next_guard = min((address for address in guards if start < address < start+size), default=start+size)
            return super().read(next_guard-start)
    def open_file(path, *args, **kwargs):
        if path == worker / "mem": opens.append(True); return Memory(data)
        return actual_open(path, *args, **kwargs)
    @contextmanager
    def frozen(processes, resume_after=95):
        assert processes == [worker] and 0 < resume_after <= 95
        yield
    g["Path"] = paths; g["frozen_runners"] = frozen
    clock = iter(range(10000))
    def now(): return next(clock) if scenario == "guard-time-budget" else 0
    output = io.StringIO(); error = None
    with patch.dict(os.environ,env,clear=True), patch.object(Path,"open",open_file), patch("time.monotonic",side_effect=now), redirect_stdout(output):
        try: module["main"]()
        except RuntimeError as failure: error = str(failure)
    if scenario in {"leading-guard", "interior-guard", "separated-fragments", "swap-encoded-guard"}:
        assert error is None, error
        result = json.loads(output.getvalue())
        assert result["selectedKeyObserved"] and not result["forbiddenKeysObserved"]
        assert result["kernelGuardPagesExcluded"] == 1 and result["scannedBytes"] == 2 * page
        assert len(opens) == 1
    else:
        assert not output.getvalue() and error
        expected = {"forbidden-after-guard":"reusable or sibling", "missing-positive-control":"positive control", "guard-time-budget":"budget"}.get(scenario,"kernel guard-page" if scenario not in {"unknown-eio", "ordinary-swapped-eio"} else "inconclusive")
        assert expected in error, error
        if scenario in {"unknown-eio", "unavailable-pagemap", "short-pagemap", "backed-guard", "ordinary-swapped-eio"}: assert len(opens) == 2
    assert selected not in output.getvalue() and forbidden not in output.getvalue()
`,
      scenario,
    ],
    { encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH } },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});
