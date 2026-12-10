// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { shellQuote } from "../../../src/lib/core/shell-quote";
import { extractShellFunctionFromSource } from "../../helpers/shell-source";

const START_SCRIPT = path.join(import.meta.dirname, "../../../agents/hermes/start.sh");
const fixtures: string[] = [];

afterEach(() => {
  for (const dir of fixtures.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function extractEntrypointDispatchBlock(src: string, mode: "non-root" | "root"): string {
  const nonRootStart = src.indexOf("# ── Non-root fallback");
  const rootStart = src.indexOf("# ── Root path");
  expect(nonRootStart).toBeGreaterThanOrEqual(0);
  expect(rootStart).toBeGreaterThan(nonRootStart);
  return mode === "non-root" ? src.slice(nonRootStart, rootStart) : src.slice(rootStart);
}

function seedUnsafeTmp(tmpDir: string, hermesTmp: string, kind: "none" | "symlink" | "file") {
  const handlers: Record<typeof kind, () => void> = {
    none: () => undefined,
    symlink: () => {
      const target = path.join(tmpDir, "symlink-target");
      fs.mkdirSync(target, { recursive: true });
      fs.symlinkSync(target, hermesTmp);
    },
    file: () => fs.writeFileSync(hermesTmp, "not-a-dir\n"),
  };
  handlers[kind]();
}

function runOneShotCommandDispatch(
  mode: "non-root" | "root",
  unsafeTmp: "none" | "symlink" | "file" = "none",
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-sqlite-tmp-dispatch-"));
  fixtures.push(tmpDir);
  const hermesHome = path.join(tmpDir, ".hermes");
  const hermesTmp = path.join(hermesHome, "tmp");
  const cmdSentinel = path.join(tmpDir, "cmd-ran");
  const scriptPath = path.join(tmpDir, "run.sh");

  fs.mkdirSync(hermesHome, { recursive: true });
  seedUnsafeTmp(tmpDir, hermesTmp, unsafeTmp);

  const src = fs.readFileSync(START_SCRIPT, "utf-8");
  fs.writeFileSync(
    scriptPath,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      extractShellFunctionFromSource(src, "ensure_hermes_cross_uid_state_dir"),
      mode === "root"
        ? 'id() { if [ "${1:-}" = "-u" ]; then printf "0\\n"; else command id "$@"; fi; }'
        : 'id() { if [ "${1:-}" = "-u" ]; then printf "1000\\n"; else command id "$@"; fi; }',
      "prepare_hermes_nonroot_runtime() { :; }",
      "prepare_hermes_root_runtime() { :; }",
      "publish_hermes_root_runtime_marker() { :; }",
      'cleanup_stale_hermes_gateway_runtime() { echo "unexpected gateway cleanup" >&2; return 99; }',
      `HERMES_DIR=${shellQuote(hermesHome)}`,
      'export SQLITE_TMPDIR="${HERMES_DIR}/tmp"',
      "STEP_DOWN_PREFIX_SANDBOX=(env NEMOCLAW_ROOT_DISPATCH=1)",
      `NEMOCLAW_CMD=(bash -c 'test -d "$SQLITE_TMPDIR" && printf "ran\\n" > "$1" && printf "SQLITE_TMPDIR=%s\\n" "$SQLITE_TMPDIR"' bash ${shellQuote(cmdSentinel)})`,
      extractEntrypointDispatchBlock(src, mode),
    ].join("\n"),
    { mode: 0o700 },
  );

  const result = spawnSync("bash", [scriptPath], {
    encoding: "utf-8",
    timeout: 5000,
    env: process.env,
  });
  const tmpStat = fs.lstatSync(hermesTmp, { throwIfNoEntry: false });
  return {
    result,
    hermesTmp,
    cmdRan: fs.existsSync(cmdSentinel),
    tmpMode: tmpStat && tmpStat.isDirectory() ? (tmpStat.mode & 0o7777).toString(8) : "missing",
  };
}

function runLiveGatewayUnsafeTmpCleanup(kind: "symlink" | "file") {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-live-tmp-"));
  fixtures.push(tmpDir);
  const hermesHome = path.join(tmpDir, ".hermes");
  const runtimeDir = path.join(hermesHome, "runtime");
  const runtimePid = path.join(runtimeDir, "gateway.pid");
  const runtimeLock = path.join(runtimeDir, "gateway.lock");
  const hermesTmp = path.join(hermesHome, "tmp");
  const scriptPath = path.join(tmpDir, "run.sh");

  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(runtimePid, "12345\n");
  fs.writeFileSync(runtimeLock, "lock\n");
  seedUnsafeTmp(tmpDir, hermesTmp, kind);

  const src = fs.readFileSync(START_SCRIPT, "utf-8");
  fs.writeFileSync(
    scriptPath,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "readonly HERMES_LAYOUT_REPAIR_REFUSED_STATUS=78",
      "has_live_hermes_gateway() { return 0; }",
      'fail_hermes_startup_layout_repair() { echo "Hermes pre-launch layout repair failed at $1" >&2; }',
      extractShellFunctionFromSource(src, "ensure_hermes_cross_uid_state_dir"),
      extractShellFunctionFromSource(src, "cleanup_stale_hermes_gateway_runtime"),
      `HERMES_DIR=${shellQuote(hermesHome)}`,
      "cleanup_stale_hermes_gateway_runtime",
    ].join("\n"),
    { mode: 0o700 },
  );

  const result = spawnSync("bash", [scriptPath], {
    encoding: "utf-8",
    timeout: 5000,
    env: process.env,
  });
  return {
    result,
    runtimePidExists: fs.existsSync(runtimePid),
    runtimeLockExists: fs.existsSync(runtimeLock),
  };
}

describe("agents/hermes/start.sh SQLite tmp repair", () => {
  it.each(["non-root", "root"] as const)(
    "repairs missing tmp directory before one-shot command dispatch (%s)",
    (mode) => {
      const run = runOneShotCommandDispatch(mode);

      expect(run.result.status, run.result.stderr).toBe(0);
      expect(run.cmdRan).toBe(true);
      expect(run.tmpMode).toBe("2770");
      expect(run.result.stdout).toContain(`SQLITE_TMPDIR=${run.hermesTmp}`);
    },
  );

  it.each([
    ["symlink", "non-root", "is a symlink"],
    ["file", "non-root", "is not a directory"],
    ["symlink", "root", "is a symlink"],
    ["file", "root", "is not a directory"],
  ] as const)(
    "refuses unsafe tmp %s before %s one-shot command dispatch",
    (kind, mode, message) => {
      const run = runOneShotCommandDispatch(mode, kind);

      expect(run.result.status).not.toBe(0);
      expect(run.cmdRan).toBe(false);
      expect(run.result.stderr).toContain("Refusing Hermes cross-UID state repair");
      expect(run.result.stderr).toContain(`/tmp ${message}`);
    },
  );

  it.each([
    ["symlink", "is a symlink"],
    ["file", "is not a directory"],
  ] as const)(
    "refuses unsafe tmp %s during live-gateway cleanup without removing runtime state",
    (kind, message) => {
      const run = runLiveGatewayUnsafeTmpCleanup(kind);

      expect(run.result.status).toBe(78);
      expect(run.runtimePidExists).toBe(true);
      expect(run.runtimeLockExists).toBe(true);
      expect(run.result.stderr).toContain("Refusing Hermes cross-UID state repair");
      expect(run.result.stderr).toContain(`/tmp ${message}`);
    },
  );
});
