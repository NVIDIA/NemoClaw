// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import {
  createOnboardProcessWorkspace,
  minimalSpawnEnv,
  runOnboardProcessAsync,
  testRepoRoot,
  trailingJsonPayload,
} from "../helpers/onboard-child-process-harness";

it("records a thrown snapshot failure before JSONL closes and does not duplicate it at exit", async (context) => {
  const secret = `nvapi-${"s".repeat(60)}`;
  const workspace = createOnboardProcessWorkspace("onboard-snapshot-events-");
  context.onTestFinished(workspace.remove);
  const scriptPath = workspace.path("scenario.cjs");
  const modulePath = (name: string) => JSON.stringify(path.join(testRepoRoot, "src/lib", name));
  fs.writeFileSync(
    scriptPath,
    `
const session = require(${modulePath("state/onboard-session.ts")});
const events = require(${modulePath("onboard/machine/events.ts")});
const { withOnboardJsonlEventStream } = require(${modulePath("onboard/machine/jsonl-events.ts")});
const { handleOnboardCommandError } = require(${modulePath("onboard/command/error-reporting.ts")});
const { OnboardSnapshotRestoreIncompleteError } = require(${modulePath("onboard/sandbox-create/identity-boundary.ts")});
const lockedRuntimePath = ${modulePath("onboard/resume/locked-runtime.ts")};
const lockedRuntime = require(lockedRuntimePath);
const failure = new OnboardSnapshotRestoreIncompleteError("saved", new Error("copy interrupted; Authorization: Bearer " + ${JSON.stringify(secret)}));
require.cache[require.resolve(lockedRuntimePath)].exports = {
  ...lockedRuntime,
  prepare: async () => {
    const current = session.createSession({ sandboxName: "saved", lastStepStarted: "sandbox" });
    current.machine.state = "sandbox";
    current.steps.sandbox.status = "in_progress";
    session.saveSession(current);
    throw failure;
  },
};
const exitListeners = [];
const once = process.once;
process.once = function(event, listener) {
  if (event === "exit") { exitListeners.push(listener); return process; }
  return once.call(process, event, listener);
};
const { onboard } = require(${modulePath("onboard.ts")});
const emitted = [];
events.addOnboardMachineEventListener(event => emitted.push(event.type));
const lines = [];
(async () => {
  let commandStatus;
  await withOnboardJsonlEventStream(async () => {
    try {
      await onboard({ nonInteractive: true, autoYes: true, noGpu: true, sandboxName: "saved" });
    } catch (error) {
      try { commandStatus = handleOnboardCommandError(error, { error: () => {} }, null); }
      catch { commandStatus = 1; }
    }
  }, line => { lines.push(JSON.parse(line)); });
  const beforeExit = session.loadSession();
  for (const listener of exitListeners) listener(1);
  const afterExit = session.loadSession();
  process.once = once;
  console.log(JSON.stringify({ commandStatus, beforeExit, afterExit, emitted, lines }));
})().catch(error => { process.once = once; console.error(error); process.exitCode = 1; });
`,
  );
  const result = await runOnboardProcessAsync(["--require", "tsx/cjs", scriptPath], {
    context,
    timeoutMs: 30_000,
    env: minimalSpawnEnv(workspace.homeDir, {
      PATH: "/usr/bin:/bin",
      TMPDIR: workspace.root,
      NEMOCLAW_TEST_NO_SLEEP: "1",
    }),
  });
  expect(result.status, result.output).toBe(0);
  expect(result.output).not.toContain(secret);
  const payload = trailingJsonPayload(result.stdout) as {
    commandStatus: number;
    beforeExit: {
      status: string;
      machine: { revision: number };
      failure: { interrupted: boolean };
    };
    afterExit: { machine: { revision: number } };
    emitted: string[];
    lines: Array<{ type: string; payload: { step: string; error: string } }>;
  };
  expect(payload.commandStatus).toBe(1);
  expect(payload.lines.map((event) => event.type)).toEqual(["state.failed", "onboard.failed"]);
  expect(payload.lines.every((event) => event.payload.step === "sandbox")).toBe(true);
  expect(payload.lines[1]!.payload.error).toContain("State restoration for 'saved' is incomplete");
  expect(payload.beforeExit.status).toBe("failed");
  expect(payload.beforeExit.failure.interrupted).toBe(false);
  expect(payload.afterExit.machine.revision).toBe(payload.beforeExit.machine.revision);
  expect(payload.emitted).toEqual(["state.failed", "onboard.failed"]);
});
