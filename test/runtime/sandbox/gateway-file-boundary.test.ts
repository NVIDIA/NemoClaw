// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { extractShellFunctionFromSource } from "../../helpers/shell-source";

const root = path.resolve(import.meta.dirname, "../../..");
let fixture: string;
beforeEach(() => {
  fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gateway-files-")));
});
afterEach(() => {
  fs.rmSync(fixture, { recursive: true, force: true });
});
function mirror() {
  const source = fs.readFileSync(path.join(root, "scripts/nemoclaw-start.sh"), "utf8");
  const body = extractShellFunctionFromSource(source, "start_persistent_gateway_log_mirror")
    .replace(
      "('sandbox', '.openclaw', 'logs')",
      JSON.stringify([...fixture.split("/").filter(Boolean), "logs"]),
    )
    .replace("'/tmp/gateway.log'", JSON.stringify(path.join(fixture, "source.log")))
    .replace("/tmp/nemoclaw-log-mirror", path.join(fixture, "mirror-ready"));
  return spawnSync(
    "bash",
    [
      "-c",
      [
        "set -e",
        body,
        "capture_openclaw_pid_start_identity() { return 0; }",
        "start_persistent_gateway_log_mirror",
        'trap \'kill "$GATEWAY_LOG_PERSIST_PID" 2>/dev/null || true; wait "$GATEWAY_LOG_PERSIST_PID" 2>/dev/null || true\' EXIT',
        "sleep 0.2",
      ].join("\n"),
    ],
    { encoding: "utf8", timeout: 5000 },
  );
}
it("appends ordinary gateway output to a regular persistent log", () => {
  fs.writeFileSync(path.join(fixture, "source.log"), "gateway ready\n");
  const result = mirror();
  expect(result.status, result.stderr).toBe(0);
  expect(fs.readFileSync(path.join(fixture, "logs/gateway-persistent.log"), "utf8")).toBe(
    "gateway ready\n",
  );
});
it("refuses a linked persistent log without changing its target", () => {
  fs.mkdirSync(path.join(fixture, "logs"));
  const target = path.join(fixture, "existing");
  fs.writeFileSync(target, "preserved", { mode: 0o600 });
  fs.symlinkSync(target, path.join(fixture, "logs/gateway-persistent.log"));
  const result = mirror();
  expect(result.status).not.toBe(0);
  expect(fs.readFileSync(target, "utf8")).toBe("preserved");
  expect(fs.statSync(target).mode & 0o777).toBe(0o600);
});
it.each(["Dockerfile", "Dockerfile.base"])(
  "%s sources runtime proxy settings only for sandbox shells",
  (file) => {
    const hook = fs
      .readFileSync(path.join(root, file), "utf8")
      .split("\n")
      .find((line) => line.trim().startsWith('\'if [ "$(/usr/bin/id -un)" = sandbox ]'))!
      .trim()
      .replace(/^'|\s*\\$/g, "")
      .replace(/'$/, "");
    const environment = path.join(fixture, "proxy.sh");
    fs.writeFileSync(environment, "export FIXTURE_PROXY=loaded\n");
    const command = hook
      .replaceAll("/tmp/nemoclaw-proxy-env.sh", environment)
      .replaceAll("/usr/bin/id -un", "fixture_identity");
    const run = (user: string) =>
      spawnSync(
        "bash",
        [
          "-c",
          `set -e
fixture_identity() { printf '%s' '${user}'; }\n${command}\nprintf '%s' "\${FIXTURE_PROXY:-absent}"`,
        ],
        { encoding: "utf8" },
      );
    expect(run("root").stdout).toBe("absent");
    expect(run("gateway").stdout).toBe("absent");
    expect(run("sandbox").stdout).toBe("loaded");
  },
);
