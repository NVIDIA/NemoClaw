// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startCredentialWindowGatewayObservation } from "../fixtures/credential-window-gateway-observation.ts";
import { projectLifecycleGatewayLine } from "../fixtures/credential-window-lifecycle-observation.ts";

const NAME = "e2e-cred-window";
const ID = "55424d39-2b4c-4c02-8d1f-60e795adb067";
const INSTANCE = "a3b423d4-13b5-49aa-8877-875fed388f74";
const SESSION = "88e542ac-b756-4803-a1b7-e5687fe38ee0";
const SECRET = "synthetic-private-error-never-retain";
const TIMESTAMP = "2026-12-19T00:00:00.123456Z";
let cleanup = () => {};
afterEach(() => {
  cleanup();
  cleanup = () => {};
});

function fixture(initial = "prior history\n") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cw-gateway-"));
  cleanup = () => fs.rmSync(directory, { force: true, recursive: true });
  const logPath = path.join(directory, "gateway.log");
  fs.writeFileSync(logPath, initial, { mode: 0o600 });
  return logPath;
}
const project = (line: string) => projectLifecycleGatewayLine(line, NAME, ID);
const accepted = `${TIMESTAMP} INFO openshell_server::supervisor_session: supervisor session: accepted sandbox_id=${ID} session_id=${SESSION} instance_id=${INSTANCE}`;

describe("credential-window gateway log observation", () => {
  it.each([false, true])(
    "projects actual event IDs with quoted=%s and ignores span/error fields",
    (quoted) => {
      const token = (value: string) => (quoted ? JSON.stringify(value) : value);
      const line = `\u001b[2m${TIMESTAMP}\u001b[0m  INFO request{sandbox_id=${INSTANCE} session_id=${ID}}: openshell_server::supervisor_session: supervisor session: accepted sandbox_id=${token(ID)} session_id=${token(SESSION)} instance_id=${token(INSTANCE)} error="${SECRET} instance_id=${SESSION}"`;
      const result = project(line);
      expect(result).toMatchObject({
        kind: "gateway-log",
        event: "supervisor session: accepted",
        timestamp: TIMESTAMP,
        sessionId: SESSION,
        instanceId: INSTANCE,
      });
      expect(JSON.stringify(result)).not.toContain(SECRET);
      expect(
        project(line.replace(`sandbox_id=${token(ID)}`, `sandbox_id=${token(SESSION)}`)),
      ).toBeNull();
    },
  );

  it("keeps pinned phases and terminal reasons while rejecting another module or message", () => {
    expect(
      project(
        `${TIMESTAMP} INFO openshell_server::compute: Sandbox phase changed sandbox_id=${ID} sandbox_name=${NAME} old_phase=Starting new_phase=Error`,
      ),
    ).toMatchObject({ oldPhase: "Starting", newPhase: "Error" });
    expect(
      project(
        `${TIMESTAMP} WARN openshell_server::compute: Sandbox failed to become ready sandbox_id=${ID} sandbox_name=${NAME} reason=ContainerDead message="${SECRET}"`,
      ),
    ).toMatchObject({ reason: "ContainerDead" });
    expect(
      project(
        accepted.replace("openshell_server::supervisor_session", "foreign::supervisor_session"),
      ),
    ).toBeNull();
    expect(project(accepted.replace("supervisor session: accepted", SECRET))).toBeNull();
  });

  it("excludes IDs hidden in arbitrary errors and preserves first fields and signed exit codes", () => {
    const ended = project(
      `${TIMESTAMP} WARN openshell_server::supervisor_session: supervisor session: ended sandbox_id=${ID} session_id=${SESSION} session_id=${INSTANCE} error="${SECRET} instance_id=${INSTANCE}"`,
    );
    expect(ended).toMatchObject({ sessionId: SESSION, instanceId: null });
    const duplicate = project(
      `${TIMESTAMP} WARN openshell_server::compute: ignoring conflicting duplicate main-process exit report sandbox_id="${ID}" instance_id="${INSTANCE}" current_exit_code=-1 reported_exit_code=137`,
    );
    expect(duplicate).toMatchObject({
      instanceId: INSTANCE,
      currentExitCode: -1,
      reportedExitCode: 137,
    });
    expect(JSON.stringify(ended)).not.toContain(SECRET);
  });

  it("captures only appended scoped events and closes its descriptor after collection", () => {
    const log = fixture(`${accepted}\n`);
    const capture = startCredentialWindowGatewayObservation(log);
    fs.appendFileSync(log, `${SECRET}\n${accepted}\n`);
    const retain = vi.fn().mockReturnValue(true);
    expect(capture.finish(project, retain)).toMatchObject({
      outcome: "complete",
      startOffset: Buffer.byteLength(`${accepted}\n`),
      preexistingSessionEventsIncluded: false,
    });
    expect(retain.mock.calls.map(([record]) => record).filter(Boolean)).toHaveLength(1);
    expect(JSON.stringify(retain.mock.calls)).not.toContain(SECRET);
    expect(capture.finish(project, retain)).toMatchObject({ outcome: "unavailable" });
  });

  it.each(["symlink", "shared", "shared-parent", "directory"])(
    "rejects a %s log without retaining its content",
    (kind) => {
      const log = fixture();
      const actions = {
        symlink: () => {
          fs.renameSync(log, `${log}.target`);
          fs.symlinkSync(`${log}.target`, log);
        },
        shared: () => fs.chmodSync(log, 0o644),
        "shared-parent": () => fs.chmodSync(path.dirname(log), 0o755),
        directory: () => {
          fs.unlinkSync(log);
          fs.mkdirSync(log);
        },
      };
      actions[kind as keyof typeof actions]();
      const retain = vi.fn().mockReturnValue(true);
      expect(startCredentialWindowGatewayObservation(log).finish(project, retain)).toMatchObject({
        outcome: "unavailable",
      });
      expect(retain).not.toHaveBeenCalled();
    },
  );

  it.each(["replacement", "truncation"])("marks a log %s as incomplete", (kind) => {
    const log = fixture();
    const capture = startCredentialWindowGatewayObservation(log);
    const actions = {
      replacement: () => {
        fs.renameSync(log, `${log}.old`);
        fs.writeFileSync(log, `${accepted}\n`, { mode: 0o600 });
      },
      truncation: () => fs.truncateSync(log),
    };
    actions[kind as keyof typeof actions]();
    const result = capture.finish(project, vi.fn().mockReturnValue(true));
    expect(["replaced-or-truncated", "read-or-identity-failure"]).toContain(result.outcome);
  });

  it("reports partial and oversized lines without retaining them", () => {
    const log = fixture("partial");
    const capture = startCredentialWindowGatewayObservation(log);
    fs.appendFileSync(log, `${SECRET}\n${"x".repeat(20_000)}\n${accepted}\nuncompleted`);
    const retain = vi.fn().mockReturnValue(true);
    expect(capture.finish(project, retain)).toMatchObject({
      outcome: "complete",
      oversizedLines: 1,
      discardedBoundaryLines: 2,
    });
    expect(retain.mock.calls.map(([record]) => record).filter(Boolean)).toHaveLength(1);
    expect(JSON.stringify(retain.mock.calls)).not.toContain(SECRET);
  });

  it("stops at the bounded input or record cap and reports the lost evidence", () => {
    const log = fixture();
    const inputCapture = startCredentialWindowGatewayObservation(log);
    fs.appendFileSync(log, "x".repeat(8 * 1024 * 1024 + 1));
    expect(inputCapture.finish(project, vi.fn().mockReturnValue(true))).toMatchObject({
      outcome: "input-cap",
      readBytes: 8 * 1024 * 1024,
    });
    const recordCapture = startCredentialWindowGatewayObservation(log);
    fs.appendFileSync(log, `\n${accepted}\n`);
    expect(recordCapture.finish(project, vi.fn().mockReturnValue(false))).toMatchObject({
      outcome: "record-cap",
    });
  });
});
