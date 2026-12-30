// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

function run(scenario: string) {
  const result = spawnSync(
    "python3",
    [
      "-I",
      path.join(import.meta.dirname, "hermes-snapshot-maintenance.fixture.py"),
      path.resolve(import.meta.dirname, "../../../agents/hermes/snapshot-maintenance.py"),
      scenario,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

describe("Hermes snapshot startup hold", () => {
  it("retries a published hold from the same archive only after a fresh startup takes ownership", () => {
    expect(run("published-retry")).toEqual({
      wrongArchiveDenied: true,
      unchanged: true,
      staleDenied: [true, true, true],
      beforeRestartDenied: [true, true, true],
      executions: ["copy", "publish"],
      phase: "released",
      token: "c".repeat(64),
    });
  });
  it("retains the published hold when startup restarts before release", () => {
    expect(run("published-generation")).toEqual({
      releaseRejected: true,
      unchanged: true,
      phase: "published",
    });
  });
  it("rejects delayed completion after another restart or maintenance attempt", () => {
    expect(run("released-generation")).toEqual({ restartRejected: true, newAttemptRejected: true });
  });
  it("keeps gateway and dashboard writers unstarted through archive copy and integrity publication", () => {
    expect(run("held-writers")).toEqual({
      blocked: true,
      heldThroughPublication: true,
      exit: 0,
      writers: true,
      phase: "released",
    });
  });
  it("leaves ordinary startup compatible without OpenShell lifecycle access when no restore is armed", () => {
    expect(run("no-hold")).toEqual({ unchanged: true });
  });
  it("binds the waiting startup process to the exact archive and operation", () => {
    expect(run("startup-token")).toEqual({
      phase: "held",
      arguments: [
        "/usr/bin/python3",
        "-I",
        "/usr/local/lib/nemoclaw/hermes-snapshot-maintenance.py",
        "hold",
        "a".repeat(64),
        "b".repeat(64),
      ],
    });
  });
  it("rejects delayed copy, publication and release after takeover until a fresh startup holds the new token", () => {
    expect(run("stale-token")).toEqual({
      rejected: [true, true, true, true],
      executions: ["copy"],
      token: "c".repeat(64),
    });
  });
  it.each(["wrong-archive", "unsafe-state"])(
    "rejects %s without changing the retained authority",
    (scenario) => {
      expect(run(scenario)).toEqual({ denied: true, unchanged: true });
    },
  );
  it.each(["before-restart", "changed-parent", "dead-gate"])(
    "retains the startup hold on %s",
    (scenario) => {
      expect(run(scenario)).toEqual({ denied: true, phase: "held" });
    },
  );
  it("retains the startup hold and refuses release when integrity publication fails", () => {
    expect(run("publication-failure")).toEqual({
      failed: true,
      releaseDenied: true,
      phase: "held",
    });
  });
});
