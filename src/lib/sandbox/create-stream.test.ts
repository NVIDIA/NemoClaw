// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";

import { streamSandboxCreate } from "./create-stream";
import {
  dockerEnv,
  FakeChild,
  makeDefaultStreamOptions,
  vmEnv,
} from "./create-stream-test-fixtures";

describe("sandbox-create-stream", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("prints the initial build banner immediately", async () => {
    const child = new FakeChild();
    const logLine = vi.fn();
    const promise = streamSandboxCreate("echo create", dockerEnv, {
      logLine,
      spawnImpl: () => child,
    });

    expect(logLine).toHaveBeenCalledWith("  Building sandbox image...");
    child.emit("close", 0);
    await promise;
  });

  it("streams visible progress lines and returns the collected output", async () => {
    const child = new FakeChild();
    const logLine = vi.fn();
    const promise = streamSandboxCreate("echo create", dockerEnv, {
      logLine,
      spawnImpl: () => child,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
    });

    child.stdout.emit(
      "data",
      Buffer.from(
        "  Building image sandbox\n  Pushing image layers\nCreated sandbox: demo\n✓ Ready\n",
      ),
    );
    child.emit("close", 0);

    await expect(promise).resolves.toMatchObject({
      status: 0,
      sawProgress: true,
      output: expect.stringContaining("Created sandbox: demo"),
    });
    expect(logLine).toHaveBeenCalledWith("  Building image sandbox");
    expect(logLine).toHaveBeenCalledWith("  Pushing image layers");
    expect(logLine).toHaveBeenCalledWith("Created sandbox: demo");
  });

  it("streams BuildKit progress lines as build output", async () => {
    const child = new FakeChild();
    const logLine = vi.fn();
    const traceEvent = vi.fn();
    const promise = streamSandboxCreate("echo create", process.env, {
      logLine,
      traceEvent,
      spawnImpl: () => child as never,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
    });

    child.stdout.emit(
      "data",
      Buffer.from("#1 [internal] load build definition from Dockerfile\n#2 CACHED\n#3 DONE 0.1s\n"),
    );
    child.emit("close", 0);

    await expect(promise).resolves.toMatchObject({
      status: 0,
      sawProgress: true,
      output: expect.stringContaining("#1 [internal] load build definition from Dockerfile"),
    });
    expect(logLine).toHaveBeenCalledWith("#1 [internal] load build definition from Dockerfile");
    expect(logLine).toHaveBeenCalledWith("#2 CACHED");
    expect(logLine).toHaveBeenCalledWith("#3 DONE 0.1s");
    expect(traceEvent).toHaveBeenCalledWith(
      "docker_buildkit_progress",
      expect.objectContaining({
        step: 1,
        detail: "[internal] load build definition from Dockerfile",
      }),
    );
    expect(traceEvent).toHaveBeenCalledWith(
      "docker_buildkit_progress",
      expect.objectContaining({ step: 2, detail: "CACHED" }),
    );
    expect(traceEvent).toHaveBeenCalledWith(
      "docker_buildkit_progress",
      expect.objectContaining({ step: 3, detail: "DONE 0.1s" }),
    );
  });

  it("records classic Docker build steps as trace events", async () => {
    const child = new FakeChild();
    const traceEvent = vi.fn();
    const promise = streamSandboxCreate("echo create", process.env, {
      traceEvent,
      logLine: vi.fn(),
      spawnImpl: () => child as never,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
    });

    child.stdout.emit(
      "data",
      Buffer.from(
        "  Step 1/3 : FROM base\n" +
          "  Step 2/3 : RUN npm ci\n" +
          "  Step 3/3 : COPY . /workspace\n" +
          "Successfully built abc123\n",
      ),
    );
    child.emit("close", 0);

    await expect(promise).resolves.toMatchObject({ status: 0, sawProgress: true });
    expect(traceEvent).toHaveBeenCalledWith(
      "sandbox_create_phase",
      expect.objectContaining({ phase: "build" }),
    );
    expect(traceEvent).toHaveBeenCalledWith(
      "docker_build_step_start",
      expect.objectContaining({ step: "Step 1/3", index: 1, total: 3, instruction: "FROM base" }),
    );
    expect(traceEvent).toHaveBeenCalledWith(
      "docker_build_step_end",
      expect.objectContaining({ status: "completed", step: "Step 1/3", instruction: "FROM base" }),
    );
    expect(traceEvent).toHaveBeenCalledWith(
      "docker_build_end",
      expect.objectContaining({ status: "completed" }),
    );
  });

  it("forces success when the sandbox becomes ready before the stream exits", async () => {
    vi.useFakeTimers();

    const child = new FakeChild();
    let checks = 0;
    const promise = streamSandboxCreate("echo create", dockerEnv, {
      spawnImpl: () => child,
      readyCheck: () => {
        checks += 1;
        return checks >= 2;
      },
      pollIntervalMs: 5,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
      logLine: vi.fn(),
    });

    child.stdout.emit("data", Buffer.from("  Building image sandbox\n"));
    await vi.advanceTimersByTimeAsync(12);

    await expect(promise).resolves.toMatchObject({
      status: 0,
      sawProgress: true,
      forcedReady: true,
      output: expect.stringContaining("Sandbox reported Ready before create stream exited"),
    });
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(child.unref).toHaveBeenCalled();
  });

  it("aborts when the Ready ownership handoff does not terminate (#8720)", async () => {
    vi.useFakeTimers();

    const child = new FakeChild();
    const promise = streamSandboxCreate("echo create", dockerEnv, {
      spawnImpl: () => child,
      readyCheck: () => true,
      waitForReadyTermination: true,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
      logLine: vi.fn(),
    });

    child.stdout.emit("data", Buffer.from("Created sandbox: demo\n"));
    await vi.advanceTimersByTimeAsync(6);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");

    await vi.advanceTimersByTimeAsync(5_001);
    await expect(promise).resolves.toMatchObject({
      status: 1,
      readyTerminationTimedOut: true,
      output: expect.stringContaining("did not exit after Ready; aborting cutover"),
    });
    expect((await promise).forcedReady).toBeUndefined();
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(child.unref).not.toHaveBeenCalled();
  });

  it("keeps the create client active while the ready check returns false (#10769)", async () => {
    vi.useFakeTimers();

    const child = new FakeChild();
    const readyCheck = vi.fn(() => false);
    const settled = vi.fn();
    const promise = streamSandboxCreate("echo create", dockerEnv, {
      spawnImpl: () => child,
      readyCheck,
      waitForReadyTermination: true,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
      logLine: vi.fn(),
    });
    void promise.then(settled);

    child.stdout.emit("data", Buffer.from("Created sandbox: demo\n"));
    await vi.advanceTimersByTimeAsync(6);

    expect(readyCheck).toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();

    child.emit("close", 0);
    await expect(promise).resolves.toMatchObject({ status: 0 });
  });

  it("traces ready-check errors and keeps polling without forcing ready", async () => {
    vi.useFakeTimers();

    const child = new FakeChild();
    const traceEvent = vi.fn();
    const readyCheck = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("Authorization: Bearer secret-token");
      })
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const promise = streamSandboxCreate("echo create", dockerEnv, {
      spawnImpl: () => child,
      readyCheck,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
      traceEvent,
      logLine: vi.fn(),
    });

    child.stdout.emit("data", Buffer.from("  Building image sandbox\n"));
    await vi.advanceTimersByTimeAsync(6);
    expect(child.kill).not.toHaveBeenCalled();
    expect(traceEvent).toHaveBeenCalledWith("sandbox_create_ready_check_error", {
      message: "Authorization: Bearer secr********",
    });

    await vi.advanceTimersByTimeAsync(12);

    await expect(promise).resolves.toMatchObject({ status: 0, forcedReady: true });
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("does not recover a non-zero close before required startup output appears", async () => {
    const child = new FakeChild();
    const promise = streamSandboxCreate("echo create", vmEnv, {
      spawnImpl: () => child,
      readyCheck: () => true,
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
      logLine: vi.fn(),
    });

    child.stdout.emit("data", Buffer.from("Created sandbox: demo\n"));
    child.emit("close", 255);

    await expect(promise).resolves.toMatchObject({
      status: 255,
      sawProgress: true,
    });
    expect((await promise).forcedReady).toBeUndefined();
  });

  it("can abort a stuck create stream from a failure check", async () => {
    vi.useFakeTimers();

    const child = new FakeChild();
    const logLine = vi.fn();
    const promise = streamSandboxCreate("echo create", process.env, {
      spawnImpl: () => child,
      readyCheck: () => false,
      failureCheck: () =>
        "Docker GPU patch failed while OpenShell sandbox create was still waiting.",
      pollIntervalMs: 5,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
      logLine,
    });

    await vi.advanceTimersByTimeAsync(6);

    await expect(promise).resolves.toMatchObject({
      status: 1,
      sawProgress: true,
      output: expect.stringContaining("Docker GPU patch failed while OpenShell sandbox create"),
    });
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(child.unref).toHaveBeenCalled();
  });

  it("flushes the final partial line before resolving", async () => {
    const child = new FakeChild();
    const promise = streamSandboxCreate(
      "echo create",
      process.env,
      makeDefaultStreamOptions(child),
    );

    child.stdout.emit("data", Buffer.from("Created sandbox: demo"));
    child.emit("close", 0);

    await expect(promise).resolves.toMatchObject({
      status: 0,
      output: "Created sandbox: demo",
      sawProgress: true,
    });
  });

  it("keeps interleaved stdout and stderr fragments on separate lines", async () => {
    const child = new FakeChild();
    const promise = streamSandboxCreate(
      "echo create",
      process.env,
      makeDefaultStreamOptions(child),
    );

    child.stdout.emit("data", Buffer.from("stdout-partial"));
    child.stderr.emit("data", Buffer.from("stderr-line\n"));
    child.stdout.emit("data", Buffer.from("-complete\n"));
    child.emit("close", 0);

    await expect(promise).resolves.toMatchObject({
      status: 0,
      output: "stderr-line\nstdout-partial-complete",
    });
  });

  it("recovers when sandbox is ready at the moment the stream exits non-zero", async () => {
    const child = new FakeChild();
    const logLine = vi.fn();
    const promise = streamSandboxCreate("echo create", dockerEnv, {
      spawnImpl: () => child,
      readyCheck: () => true, // sandbox is already Ready
      pollIntervalMs: 60_000, // large interval so the poll doesn't fire first
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
      logLine,
    });

    child.stdout.emit("data", Buffer.from("Created sandbox: demo\n"));
    // SSH 255 — stream exits non-zero after sandbox was created
    child.emit("close", 255);

    await expect(promise).resolves.toMatchObject({
      status: 0,
      forcedReady: true,
      sawProgress: true,
    });
  });

  it("recovers when required startup output is the final partial line", async () => {
    const child = new FakeChild();
    const promise = streamSandboxCreate("echo create", vmEnv, {
      spawnImpl: () => child,
      readyCheck: () => true,
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
      logLine: vi.fn(),
    });

    child.stderr.emit("data", Buffer.from("Created sandbox: demo\nSetting up NemoClaw"));
    child.emit("close", 255);

    await expect(promise).resolves.toMatchObject({
      status: 0,
      forcedReady: true,
      output: expect.stringContaining("Setting up NemoClaw"),
    });
  });

  it("returns non-zero when readyCheck is false at close time", async () => {
    const child = new FakeChild();
    const promise = streamSandboxCreate("echo create", process.env, {
      spawnImpl: () => child,
      readyCheck: () => false, // sandbox is NOT ready
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
      logLine: vi.fn(),
    });

    child.stdout.emit("data", Buffer.from("Created sandbox: demo\n"));
    child.emit("close", 255);

    await expect(promise).resolves.toMatchObject({
      status: 255,
      sawProgress: true,
    });
    expect((await promise).forcedReady).toBeUndefined();
  });

  it("announces the pull phase when base image download progress appears (classic docker)", async () => {
    const child = new FakeChild();
    const logLine = vi.fn();
    const promise = streamSandboxCreate("echo create", process.env, {
      logLine,
      spawnImpl: () => child as never,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
    });

    child.stdout.emit(
      "data",
      Buffer.from(
        "latest: Pulling from nvidia/nemoclaw/sandbox-base\n" +
          "abc123def: Pulling fs layer\n" +
          "abc123def: Downloading  12MB/50MB\n" +
          "abc123def: Pull complete\n" +
          "Digest: sha256:deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n" +
          "Status: Downloaded newer image for ghcr.io/nvidia/nemoclaw/sandbox-base:latest\n" +
          "  Step 1/45 : FROM ghcr.io/nvidia/nemoclaw/sandbox-base:latest\n",
      ),
    );
    child.emit("close", 0);

    await expect(promise).resolves.toMatchObject({ status: 0, sawProgress: true });
    expect(logLine).toHaveBeenCalledWith("  Pulling base image from registry...");
    expect(logLine).toHaveBeenCalledWith("latest: Pulling from nvidia/nemoclaw/sandbox-base");
    expect(logLine).toHaveBeenCalledWith(
      "Status: Downloaded newer image for ghcr.io/nvidia/nemoclaw/sandbox-base:latest",
    );
  });

  it("announces the pull phase for BuildKit pull progress", async () => {
    const child = new FakeChild();
    const logLine = vi.fn();
    const promise = streamSandboxCreate("echo create", process.env, {
      logLine,
      spawnImpl: () => child as never,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
    });

    child.stdout.emit(
      "data",
      Buffer.from(
        "#3 resolve ghcr.io/nvidia/nemoclaw/sandbox-base:latest\n" +
          "#3 sha256:aa11bb22 12.34MB / 45.67MB 3.2s\n",
      ),
    );
    child.emit("close", 0);

    await expect(promise).resolves.toMatchObject({ status: 0, sawProgress: true });
    expect(logLine).toHaveBeenCalledWith("  Pulling base image from registry...");
    // Lock in that BuildKit progress lines actually reach the user — guards against
    // silent regressions where shouldShowLine drops the BuildKit pull patterns.
    expect(logLine).toHaveBeenCalledWith(
      expect.stringContaining("#3 resolve ghcr.io/nvidia/nemoclaw/sandbox-base:latest"),
    );
    expect(logLine).toHaveBeenCalledWith(
      expect.stringContaining("#3 sha256:aa11bb22 12.34MB / 45.67MB 3.2s"),
    );
  });

  it("recognizes non-lowercase image tag prefixes in 'Pulling from' lines", async () => {
    const child = new FakeChild();
    const logLine = vi.fn();
    const promise = streamSandboxCreate("echo create", process.env, {
      logLine,
      spawnImpl: () => child as never,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
    });

    child.stdout.emit(
      "data",
      Buffer.from(
        "v1.2.3: Pulling from nvidia/nemoclaw/sandbox-base\n" +
          "cuda-12.5: Pulling from nvidia/cuda\n" +
          "12.4: Pulling from library/python\n",
      ),
    );
    child.emit("close", 0);

    await expect(promise).resolves.toMatchObject({ status: 0 });
    expect(logLine).toHaveBeenCalledWith("  Pulling base image from registry...");
    expect(logLine).toHaveBeenCalledWith("v1.2.3: Pulling from nvidia/nemoclaw/sandbox-base");
    expect(logLine).toHaveBeenCalledWith("cuda-12.5: Pulling from nvidia/cuda");
    expect(logLine).toHaveBeenCalledWith("12.4: Pulling from library/python");
  });

  it("emits a pull-phase heartbeat instead of a build-phase one during base image download", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const logLine = vi.fn();
    const promise = streamSandboxCreate("echo create", process.env, {
      logLine,
      spawnImpl: () => child as never,
      heartbeatIntervalMs: 100,
      silentPhaseMs: 50,
    });

    child.stdout.emit("data", Buffer.from("abc123def: Pulling fs layer\n"));
    await vi.advanceTimersByTimeAsync(200);
    child.emit("close", 0);
    await promise;

    const calls = logLine.mock.calls.map((c) => c[0] as string);
    expect(calls.some((l) => /Still pulling base image from registry\.\.\./.test(l))).toBe(true);
    expect(calls.some((l) => /Still building sandbox image\.\.\./.test(l))).toBe(false);
  });

  it("moves to the create phase after the sandbox image is built", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const logLine = vi.fn();
    const promise = streamSandboxCreate("echo create", process.env, {
      logLine,
      spawnImpl: () => child as never,
      heartbeatIntervalMs: 100,
      silentPhaseMs: 50,
    });

    child.stdout.emit("data", Buffer.from("  Built image openshell/sandbox-from:123\n"));
    await vi.advanceTimersByTimeAsync(200);
    child.emit("close", 0);
    await promise;

    const calls = logLine.mock.calls.map((c) => c[0] as string);
    expect(calls).toContain("  Creating sandbox in gateway...");
    expect(calls.some((l) => /Still creating sandbox in gateway\.\.\./.test(l))).toBe(true);
    expect(calls.some((l) => /Still building sandbox image\.\.\./.test(l))).toBe(false);
  });

  it("reports spawn errors cleanly", async () => {
    const child = new FakeChild();
    const promise = streamSandboxCreate(
      "echo create",
      process.env,
      makeDefaultStreamOptions(child),
    );

    child.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

    await expect(promise).resolves.toEqual({
      status: 1,
      output: "spawn failed: ENOENT (ENOENT)",
      sawProgress: false,
    });
  });

  it("exits non-zero without reporting Ready when readyCheck returns false and failureCheck triggers", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const logLine = vi.fn();
    const promise = streamSandboxCreate("echo create", dockerEnv, {
      spawnImpl: () => child,
      readyCheck: () => false,
      failureCheck: () => "OpenShell did not confirm one exact durable identity.",
      pollIntervalMs: 50,
      heartbeatIntervalMs: 1_000,
      silentPhaseMs: 10_000,
      logLine,
    });

    await vi.advanceTimersByTimeAsync(60);

    const result = await promise;
    expect(result).toMatchObject({
      status: 1,
      output: expect.stringContaining("OpenShell did not confirm one exact durable identity."),
    });
    expect(result.forcedReady).toBeUndefined();
    expect(logLine.mock.calls.flat().join("\n")).not.toContain("Sandbox reported Ready");
  });
});
