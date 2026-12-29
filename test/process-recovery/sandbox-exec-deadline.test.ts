// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { wrapSandboxCommandWithDeadline } from "../../src/lib/adapters/openshell/sandbox-command-deadline";

const timeout =
  process.platform === "linux"
    ? "/usr/bin/timeout"
    : ["/opt/homebrew/bin/gtimeout", "/usr/local/bin/gtimeout"].find(fs.existsSync);

function localGuard(command: readonly string[], seconds: number): string[] {
  const wrapped = wrapSandboxCommandWithDeadline(command, seconds);
  // Sandbox images use Debian coreutils at the fixed production path. macOS
  // exercises the same GNU utility using its installed Homebrew location.
  wrapped[5] = wrapped[5]!.replaceAll("/usr/bin/timeout", timeout!);
  return wrapped;
}

describe.skipIf(process.platform === "win32" || !timeout)("sandbox-local exec deadline", () => {
  it("preserves stdin, command arguments, separate output streams and an early nonzero exit", () => {
    const argv = ["literal $(not a command)", "line\nbreak", "", "--signal=KILL"];
    const command = localGuard(
      [
        process.execPath,
        "-e",
        'const fs = require("node:fs"); process.stdout.write(JSON.stringify({args:process.argv.slice(1), input:fs.readFileSync(0,"utf8")})); process.stderr.write("native stderr"); process.exitCode=7;',
        "--",
        ...argv,
      ],
      2,
    );
    const result = spawnSync(command[0]!, command.slice(1), {
      input: "input\n",
      encoding: "utf8",
      timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(7);
    expect(JSON.parse(result.stdout)).toEqual({ args: argv, input: "input\n" });
    expect(result.stderr).toBe("native stderr");
  });

  it.each(["pipe", "tty", "disconnected"])(
    "cancels delegated work and preserves an unrelated service through %s execution",
    (mode) => {
      const result = spawnSync(
        "python3",
        [
          path.join(import.meta.dirname, "sandbox-exec-deadline.fixture.py"),
          JSON.stringify(localGuard([], 1)),
          mode,
        ],
        { encoding: "utf8", timeout: 15_000 },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        mode,
        status: 124,
        delegatedWorkStopped: true,
        sentinelPreserved: true,
      });
    },
    20_000,
  );

  it("bounds a launcher that ignores graceful termination", () => {
    const command = localGuard(
      [process.execPath, "-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      1,
    );
    const result = spawnSync(command[0]!, command.slice(1), { encoding: "utf8", timeout: 25_000 });
    expect(result.error).toBeUndefined();
    // GNU timeout's group escalation also kills the guard, so the caller sees the
    // signal. The Rust timeout in newer Ubuntu releases survives and reports the
    // same forced kill as 128 + SIGKILL. Neither may look like a normal exit.
    expect(["SIGKILL", 137]).toContain(result.signal ?? result.status);
  }, 30_000);
});
