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
      "(*filter(None, os.environ['FIXTURE_ROOT'].split('/')), 'logs')",
    )
    .replace("'/tmp/gateway.log'", "os.path.join(os.environ['FIXTURE_ROOT'], 'source.log')")
    .replace("/tmp/nemoclaw-log-mirror.XXXXXX", '"${FIXTURE_READY_TEMPLATE}"');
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
    {
      encoding: "utf8",
      timeout: 5000,
      env: {
        ...process.env,
        FIXTURE_ROOT: fixture,
        FIXTURE_READY_TEMPLATE: path.join(fixture, "mirror-ready.XXXXXX"),
      },
    },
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
it.each([
  ["Dockerfile", 0, "login"],
  ["Dockerfile", 1, "interactive"],
  ["Dockerfile.base", 0, "login"],
  ["Dockerfile.base", 1, "interactive"],
] as const)(
  "%s hook %i (%s) sources runtime proxy settings only for sandbox shells",
  (file, hookIndex, _shellKind) => {
    const lines = fs.readFileSync(path.join(root, file), "utf8").split("\n");
    const hooks = lines.flatMap((line, index) =>
      line.includes("'# NemoClaw runtime proxy config (#2704)'") ? [lines[index + 1]] : [],
    );
    expect(hooks).toHaveLength(2);
    const hook = hooks[hookIndex]!.trim()
      .replace(/^'|\s*\\$/g, "")
      .replace(/'$/, "");
    const environment = path.join(fixture, "proxy.sh");
    fs.writeFileSync(environment, "export FIXTURE_PROXY=loaded\n");
    const command = hook
      .replaceAll("/tmp/nemoclaw-proxy-env.sh", '"${FIXTURE_PROXY_ENV}"')
      .replaceAll("/usr/bin/id -un", "fixture_identity");
    const run = (user: string) =>
      spawnSync(
        "bash",
        [
          "-c",
          `set -e
fixture_identity() { printf '%s' "$FIXTURE_USER"; }\n${command}\nprintf '%s' "\${FIXTURE_PROXY:-absent}"`,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, FIXTURE_PROXY_ENV: environment, FIXTURE_USER: user },
        },
      );
    expect(run("root").stdout).toBe("absent");
    expect(run("gateway").stdout).toBe("absent");
    expect(run("sandbox").stdout).toBe("loaded");
  },
);
