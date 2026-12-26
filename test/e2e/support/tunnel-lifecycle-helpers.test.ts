// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CleanupRegistry } from "../fixtures/cleanup.ts";
import { SecretStore } from "../fixtures/secrets.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";
import {
  cloudflaredTargetsRegisteredPort,
  classifyCloudflaredLog,
  getCloudflaredLogPath,
  getCloudflaredPidPath,
  publicTunnelProbeCurlArgs,
  registerTunnelLifecycleCleanup,
  resolveTunnelLifecycleDashboardPort,
  resolveTunnelLifecycleStateDir,
  runTunnelLifecycleContract,
  tunnelLifecycleCommandEnv,
  tunnelLifecycleInstallArgs,
  tunnelSandboxObservation,
  waitForTunnelLifecycleReady,
} from "../live/tunnel-lifecycle-helpers.ts";

function shellResult(overrides: Partial<ShellProbeResult> = {}): ShellProbeResult {
  return {
    command: ["nemoclaw"],
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    artifacts: {
      stdout: "stdout.txt",
      stderr: "stderr.txt",
      result: "result.json",
    },
    ...overrides,
  };
}

describe.each(["start", "restart"] as const)("tunnel %s readiness", (stage) => {
  let stateRoot: string;
  const rateLimitLog =
    "ERR Error unmarshaling QuickTunnel response: error code: 1015\n" +
    'status_code="429 Too Many Requests"\nfailed to unmarshal quick Tunnel: invalid character';
  const tunnelUrl = "https://current.trycloudflare.com/";

  beforeEach(() => {
    stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tunnel-readiness-"));
    fs.mkdirSync(path.join(stateRoot, "tunnel"));
    fs.writeFileSync(getCloudflaredPidPath(stateRoot), "4321");
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(stateRoot, { recursive: true, force: true });
  });

  function fixture({ alive = false, port = "18790", statusUrl = "", statusPid = 4321 } = {}) {
    const events: string[] = [];
    const artifacts = {
      writeText: vi.fn(async (name: string, _text: string) => {
        events.push(name);
        return name;
      }),
      writeJson: vi.fn(async (name: string, _value: unknown) => {
        events.push(name);
        return name;
      }),
    };
    const host = {
      command: vi.fn(async () =>
        shellResult(
          alive ? { stdout: `cloudflared tunnel --url http://localhost:${port}` } : { exitCode: 1 },
        ),
      ),
      nemoclaw: vi.fn(async (args: string[]) => {
        const responses: Record<string, () => ShellProbeResult> = {
          stop: () => {
            events.push("stop");
            return shellResult();
          },
          status: () =>
            shellResult({
              stdout: alive
                ? `cloudflared (PID ${statusPid})\n${statusUrl}`
                : "cloudflared (stale PID 4321)",
            }),
        };
        return responses[args[1]]();
      }),
    };
    const skip = vi.fn((note?: string): never => {
      throw new Error(note);
    });
    return { artifacts, host, skip, events };
  }

  async function outcome(promise: Promise<unknown>) {
    const settled = promise.then(
      (value) => ({ value, error: undefined }),
      (error) => ({ value: undefined, error }),
    );
    await vi.runAllTimersAsync();
    return await settled;
  }

  it("rejects a zero-exit start with an exited rate-limited child as a NemoClaw fault", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    const deps = fixture();
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult(), stage, stateRoot),
    );

    expect(result.error).toMatchObject({ message: expect.stringContaining("[NemoClaw fault]") });
    expect(deps.skip).not.toHaveBeenCalled();
    expect(deps.artifacts.writeText).toHaveBeenCalledWith(
      `cloudflared-log-after-${stage}-failure.txt`,
      rateLimitLog,
    );
    expect(deps.artifacts.writeJson).toHaveBeenCalledWith(
      `tunnel-${stage}-failure.json`,
      expect.objectContaining({
        pid: 4321,
        command: expect.objectContaining({ exitCode: 1 }),
        status: expect.objectContaining({ stdout: "cloudflared (stale PID 4321)" }),
        classification: "cloudflare",
      }),
    );
    expect(deps.events).toEqual([
      `cloudflared-log-after-${stage}-failure.txt`,
      `tunnel-${stage}-failure.json`,
      "stop",
    ]);
  });

  it("classifies a nonzero external registration rejection before cleanup", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    const deps = fixture();
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult({ exitCode: 1 }), stage, stateRoot),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("[Cloudflare fault]") });
    expect(deps.skip).toHaveBeenCalledOnce();
    expect(deps.events.at(-1)).toBe("stop");
  });

  it("classifies a nonzero external rate limit after clean PID rollback with launch evidence", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    fs.unlinkSync(getCloudflaredPidPath(stateRoot));
    const deps = fixture();
    const responses: Record<string, () => ShellProbeResult> = {
      stop: () => {
        deps.events.push("stop");
        return shellResult();
      },
      status: () => shellResult({ stdout: "cloudflared (stopped)" }),
    };
    deps.host.nemoclaw.mockImplementation(async (args: string[]) => responses[args[1]]());
    const result = await outcome(
      waitForTunnelLifecycleReady(
        deps,
        shellResult({
          exitCode: 1,
          stdout: "[services] cloudflared started (PID 4321)\n",
          stderr:
            "Error: Quick cloudflared tunnel (PID 4321) exited before publishing a public URL: failed to unmarshal quick Tunnel: invalid character",
        }),
        stage,
        stateRoot,
      ),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("[Cloudflare fault]") });
    expect(deps.skip).toHaveBeenCalledOnce();
    expect(deps.events.at(-1)).toBe("stop");
  });

  it("rejects a missing PID file on nonzero failure when start never confirmed tunnel launch", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    fs.unlinkSync(getCloudflaredPidPath(stateRoot));
    const deps = fixture();
    deps.host.nemoclaw.mockImplementation(async (args: string[]) =>
      args[1] === "stop" ? shellResult() : shellResult({ stdout: "cloudflared (stopped)" }),
    );
    const result = await outcome(
      waitForTunnelLifecycleReady(
        deps,
        shellResult({ exitCode: 1, stderr: "registry unreadable" }),
        stage,
        stateRoot,
      ),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("[NemoClaw fault]") });
    expect(deps.skip).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "still running",
      probe: { exitCode: 0, stdout: "cloudflared tunnel --url http://localhost:18790" },
    },
    { label: "probe denied", probe: { exitCode: 1, stderr: "ps permission denied" } },
  ])("rejects a PID-less rollback when the reported PID is $label", async ({ probe }) => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    fs.unlinkSync(getCloudflaredPidPath(stateRoot));
    const deps = fixture();
    deps.host.command.mockResolvedValue(shellResult(probe));
    deps.host.nemoclaw.mockImplementation(async (args: string[]) =>
      args[1] === "stop" ? shellResult() : shellResult({ stdout: "cloudflared (stopped)" }),
    );
    const result = await outcome(
      waitForTunnelLifecycleReady(
        deps,
        shellResult({
          exitCode: 1,
          stdout: "[services] cloudflared started (PID 4321)\n",
          stderr:
            "Error: Quick cloudflared tunnel (PID 4321) exited before publishing a public URL: failed to unmarshal quick Tunnel: invalid character",
        }),
        stage,
        stateRoot,
      ),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("[NemoClaw fault]") });
    expect(deps.skip).not.toHaveBeenCalled();
    expect(deps.host.command).toHaveBeenCalledWith(
      "ps",
      ["-ww", "-p", "4321", "-o", "args="],
      expect.any(Object),
    );
  });

  it.each(["stale-pid", "clean-rollback"] as const)(
    "fails with registration attribution (not NemoClaw fault or skip) for the observed UUID parse error (%s)",
    async (pidState) => {
      const registrationLog =
        "2026-12-11T16:07:02Z INF Requesting new quick Tunnel on trycloudflare.com...\n" +
        "failed to parse quick Tunnel ID: invalid UUID length: 0\n";
      fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), registrationLog);
      const deps = fixture();
      const prepare = {
        "stale-pid": () => {},
        "clean-rollback": () => {
          fs.unlinkSync(getCloudflaredPidPath(stateRoot));
          const responses: Record<string, () => ShellProbeResult> = {
            stop: () => {
              deps.events.push("stop");
              return shellResult();
            },
            status: () => shellResult({ stdout: "cloudflared (stopped)" }),
          };
          deps.host.nemoclaw.mockImplementation(async (args: string[]) => responses[args[1]]());
        },
      };
      prepare[pidState]();
      const result = await outcome(
        waitForTunnelLifecycleReady(
          deps,
          shellResult({
            exitCode: 1,
            stdout: "[services] cloudflared started (PID 4321)\n",
            stderr:
              "Error: Quick cloudflared tunnel (PID 4321) exited before publishing a public URL: failed to parse quick Tunnel ID: invalid UUID length: 0",
          }),
          stage,
          stateRoot,
        ),
      );
      expect(result.error).toMatchObject({
        message: expect.stringContaining("[Cloudflared registration failure]"),
      });
      expect(result.error.message).not.toContain("[NemoClaw fault]");
      expect(result.error.message).toContain("invalid UUID length: 0");
      expect(deps.skip).not.toHaveBeenCalled();
      expect(deps.artifacts.writeJson).toHaveBeenCalledWith(
        `tunnel-${stage}-failure.json`,
        expect.objectContaining({ classification: "cloudflared_registration" }),
      );
      expect(deps.events.at(-1)).toBe("stop");
    },
  );

  it.each(["unrecognized child failure", "invalid UUID length: 0"])(
    "keeps a cleanly failed nonzero child with an unclassified log unresolved (%s)",
    async (logText) => {
      fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), logText);
      const deps = fixture();
      const result = await outcome(
        waitForTunnelLifecycleReady(
          deps,
          shellResult({
            exitCode: 1,
            stdout: "[services] cloudflared started (PID 4321)\n",
            stderr: `Error: Quick cloudflared tunnel (PID 4321) exited before publishing a public URL: ${logText}`,
          }),
          stage,
          stateRoot,
        ),
      );
      expect(result.error).toMatchObject({
        message: expect.stringContaining("[Unresolved tunnel failure]"),
      });
      expect(result.error.message).not.toContain("[NemoClaw fault]");
      expect(deps.skip).not.toHaveBeenCalled();
    },
  );

  it("does not classify a numeric PID like 503 as an HTTP 503 Cloudflare fault", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), "unrecognized child failure");
    fs.writeFileSync(getCloudflaredPidPath(stateRoot), "503");
    const deps = fixture({ statusPid: 503 });
    deps.host.nemoclaw.mockImplementation(async (args: string[]) =>
      args[1] === "stop" ? shellResult() : shellResult({ stdout: "cloudflared (stale PID 503)" }),
    );
    const result = await outcome(
      waitForTunnelLifecycleReady(
        deps,
        shellResult({
          exitCode: 1,
          stdout: "[services] cloudflared started (PID 503)\n",
          stderr:
            "Error: Quick cloudflared tunnel (PID 503) exited before publishing a public URL: unrecognized child failure",
        }),
        stage,
        stateRoot,
      ),
    );
    expect(result.error).toMatchObject({
      message: expect.stringContaining("[Unresolved tunnel failure]"),
    });
    expect(result.error.message).not.toContain("[Cloudflare fault]");
    expect(deps.skip).not.toHaveBeenCalled();
  });

  it.each([
    { exitCode: null },
    { exitCode: 1, timedOut: true },
    { exitCode: 1, signal: "SIGTERM" as const },
  ])("keeps an interrupted or unknown launch as a failure: %j", async (launch) => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    const deps = fixture();
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult(launch), stage, stateRoot),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("[NemoClaw fault]") });
    expect(deps.skip).not.toHaveBeenCalled();
    expect(deps.events.at(-1)).toBe("stop");
  });

  it("rejects a live wrong target even when the log reports a Cloudflare error", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    const deps = fixture({ alive: true, port: "18789", statusUrl: tunnelUrl });
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult(), stage, stateRoot),
    );
    expect(result.error).toMatchObject({
      message: expect.stringContaining("registered dashboard port 18790"),
    });
    expect(deps.skip).not.toHaveBeenCalled();
  });

  it.each(["missing", "unknown"] as const)(
    "keeps an exited child with a %s log as a failure",
    async (log) => {
      const prepare = {
        missing: () => {},
        unknown: () =>
          fs.writeFileSync(
            path.join(stateRoot, "tunnel/cloudflared.log"),
            "unrecognized child failure",
          ),
      };
      prepare[log]();
      const deps = fixture();
      const result = await outcome(
        waitForTunnelLifecycleReady(deps, shellResult(), stage, stateRoot),
      );
      expect(result.error).toMatchObject({ message: expect.stringContaining("[NemoClaw fault]") });
      expect(result.error.message).not.toContain("does not target");
      expect(deps.skip).not.toHaveBeenCalled();
      expect(deps.artifacts.writeText).toHaveBeenCalledOnce();
    },
  );

  it.each(["missing", "invalid"] as const)("retains %s PID evidence", async (pid) => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    const prepare = {
      missing: () => fs.unlinkSync(getCloudflaredPidPath(stateRoot)),
      invalid: () => fs.writeFileSync(getCloudflaredPidPath(stateRoot), "invalid"),
    };
    prepare[pid]();
    const deps = fixture();
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult(), stage, stateRoot),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("[NemoClaw fault]") });
    expect(deps.host.command).not.toHaveBeenCalled();
    expect(deps.skip).not.toHaveBeenCalled();
    expect(deps.artifacts.writeJson).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ pid: null }),
    );
  });

  it("rejects a URL in the log when status does not publish it", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), tunnelUrl);
    const deps = fixture({ alive: true });
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult(), stage, stateRoot),
    );
    expect(result.error).toMatchObject({
      message: expect.stringContaining("status did not confirm its PID and URL"),
    });
    expect(deps.skip).not.toHaveBeenCalled();
    expect(deps.host.nemoclaw.mock.calls.filter(([args]) => args[1] === "status")).toHaveLength(15);
  });

  it("rejects a public URL attributed to another PID", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), tunnelUrl);
    const deps = fixture({ alive: true, statusUrl: tunnelUrl, statusPid: 9999 });
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult(), stage, stateRoot),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("[NemoClaw fault]") });
    expect(deps.skip).not.toHaveBeenCalled();
  });

  it("rejects a live PID mismatch even when the log reports a Cloudflare error", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    const deps = fixture({ alive: true, statusUrl: tunnelUrl, statusPid: 9999 });
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult(), stage, stateRoot),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("[NemoClaw fault]") });
    expect(deps.skip).not.toHaveBeenCalled();
  });

  it("classifies a child that exits during status polling as external", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    const deps = fixture();
    deps.host.command.mockResolvedValueOnce(
      shellResult({ stdout: "cloudflared tunnel --url http://localhost:18790" }),
    );
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult({ exitCode: 1 }), stage, stateRoot),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("[Cloudflare fault]") });
    expect(deps.skip).toHaveBeenCalledOnce();
    expect(deps.host.command).toHaveBeenCalledTimes(2);
  });

  it("retains a wrong target observed before the child exits", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    const deps = fixture();
    deps.host.command.mockResolvedValueOnce(
      shellResult({ stdout: "cloudflared tunnel --url http://localhost:18789" }),
    );
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult(), stage, stateRoot),
    );
    expect(result.error).toMatchObject({
      message: expect.stringContaining("registered dashboard port 18790"),
    });
    expect(deps.skip).not.toHaveBeenCalled();
  });

  it.each([
    { exitCode: 1, stderr: "process inspection denied" },
    { exitCode: 127 },
    { exitCode: null, timedOut: true },
    { exitCode: 0 },
  ])("rejects inconclusive process exit evidence: %j", async (probe) => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    const deps = fixture();
    deps.host.command.mockResolvedValue(shellResult(probe));
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult(), stage, stateRoot),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("[NemoClaw fault]") });
    expect(deps.skip).not.toHaveBeenCalled();
  });

  it("rejects absent process evidence contradicted by running status", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), rateLimitLog);
    const deps = fixture({ alive: true });
    deps.host.command.mockResolvedValue(shellResult({ exitCode: 1 }));
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult(), stage, stateRoot),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("[NemoClaw fault]") });
    expect(deps.skip).not.toHaveBeenCalled();
  });

  it.each([
    tunnelUrl,
    "https://weed-preliminary-feeling-permission.z1.trycloudflare.com/",
    "https://fixture.z1.trycloudflare.com/dashboard?view=main",
  ])("returns the verified live PID and URL %s without cleanup", async (statusUrl) => {
    const deps = fixture({ alive: true, statusUrl });
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult(), stage, stateRoot),
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({ pid: 4321, tunnelUrl: statusUrl });
    expect(deps.events).toEqual([]);
    expect(deps.skip).not.toHaveBeenCalled();
  });

  it.each([
    "https://fixture.trycloudflare.com.attacker.invalid/",
    "https://fixture.z1.trycloudflare.com.attacker.invalid/",
    "https://fixture.z1.trycloudflare.com@attacker.invalid/",
    "https://user@fixture.z1.trycloudflare.com/",
    "https://fixture.z1.trycloudflare.com:8443/",
    "https://fixture..z1.trycloudflare.com/",
    "http://fixture.z1.trycloudflare.com/",
  ])("rejects a live PID with invalid public URL %s", async (statusUrl) => {
    const deps = fixture({ alive: true, statusUrl });
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult(), stage, stateRoot),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("[NemoClaw fault]") });
    expect(deps.skip).not.toHaveBeenCalled();
  });

  it("rejects a failed start even when status publishes a live tunnel", async () => {
    fs.writeFileSync(path.join(stateRoot, "tunnel/cloudflared.log"), tunnelUrl);
    const deps = fixture({ alive: true, statusUrl: tunnelUrl });
    const result = await outcome(
      waitForTunnelLifecycleReady(deps, shellResult({ exitCode: 1 }), stage, stateRoot),
    );
    expect(result.error).toMatchObject({ message: expect.stringContaining("failed with exit 1") });
    expect(deps.skip).not.toHaveBeenCalled();
  });
});

describe("tunnel lifecycle readiness wiring", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    { condition: "a zoned restart succeeds", rateLimited: false, retainStoppedUrl: false },
    { condition: "restart is rate limited", rateLimited: true, retainStoppedUrl: false },
    { condition: "stop retains a zoned URL", rateLimited: false, retainStoppedUrl: true },
  ])(
    "preserves the complete tunnel lifecycle contract when $condition",
    async ({ rateLimited, retainStoppedUrl }) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "tunnel-contract-"));
      vi.stubEnv("HOME", home);
      vi.stubEnv("NEMOCLAW_E2E_KEEP_SANDBOX", "0");
      vi.useFakeTimers();
      const tunnelUrl = "https://current.trycloudflare.com/";
      const restartedUrl = "https://replacement.z1.trycloudflare.com/";
      let starts = 0;
      let running = false;
      const artifacts = {
        writeText: vi.fn(async (name: string, _text: string) => name),
        writeJson: vi.fn(async (name: string, _value: unknown) => name),
      };
      const host = {
        openshellCommandPath: "openshell",
        bestEffortCleanupSandbox: vi.fn(),
        expectListed: vi.fn(),
        cleanupSandbox: vi.fn(),
        command: vi.fn(async (command: string, args: string[]) => {
          const responses: Record<string, () => ShellProbeResult> = {
            ps: () =>
              shellResult(
                running
                  ? { stdout: "cloudflared tunnel --url http://localhost:18790" }
                  : { exitCode: 1 },
              ),
            openshell: () => shellResult({ stdout: "e2e-tunnel-life Ready\n" }),
            curl: () =>
              shellResult({
                stdout:
                  args.at(-1) === tunnelUrl
                    ? "<title>OpenClaw Control</title>\n__HTTP_CODE:200\n"
                    : "200",
              }),
          };
          return (responses[command] ?? shellResult)();
        }),
        nemoclaw: vi.fn(async (args: string[]) => {
          const responses: Record<string, () => ShellProbeResult> = {
            "tunnel start": () => {
              starts += 1;
              running = !(rateLimited && starts === 2);
              const pidFile = getCloudflaredPidPath();
              const pid = 4320 + starts;
              fs.mkdirSync(path.dirname(pidFile), { recursive: true });
              fs.writeFileSync(
                path.join(path.dirname(pidFile), "cloudflared.log"),
                running
                  ? starts === 1
                    ? tunnelUrl
                    : restartedUrl
                  : "failed to unmarshal quick Tunnel: 429 Too Many Requests",
              );
              const finishStart = running
                ? () => {
                    fs.writeFileSync(pidFile, String(pid));
                    return shellResult();
                  }
                : () => {
                    fs.rmSync(pidFile, { force: true });
                    return shellResult({
                      exitCode: 1,
                      stdout: `[services] cloudflared started (PID ${pid})\n`,
                      stderr: `Error: Quick cloudflared tunnel (PID ${pid}) exited before publishing a public URL: failed to unmarshal quick Tunnel: 429 Too Many Requests`,
                    });
                  };
              return finishStart();
            },
            "tunnel stop": () => {
              running = false;
              return shellResult();
            },
            "tunnel status": () =>
              shellResult({
                stdout: running
                  ? `cloudflared (PID ${4320 + starts})\n${starts === 1 ? tunnelUrl : restartedUrl}`
                  : `cloudflared (stopped)${retainStoppedUrl ? `\n${restartedUrl}` : ""}`,
              }),
          };
          return (responses[args.slice(0, 2).join(" ")] ?? shellResult)();
        }),
      };
      const skip = vi.fn((note?: string): never => {
        throw new Error(note);
      });
      const cleanup = new CleanupRegistry();
      const fixtures = {
        artifacts,
        host,
        skip,
        cleanup,
        secrets: new SecretStore({ NVIDIA_INFERENCE_API_KEY: "nvapi-tunnel-test-fixture" }, skip),
        runtimeProvider: { requireAvailable: vi.fn() },
        progress: { phase: vi.fn() },
      } as unknown as Parameters<typeof runTunnelLifecycleContract>[0];
      try {
        const settled = runTunnelLifecycleContract(fixtures).then(
          () => undefined,
          (error) => error,
        );
        await vi.runAllTimersAsync();
        const error = await settled;
        expect(starts).toBe(retainStoppedUrl ? 1 : 2);
        expect(error).toEqual(
          rateLimited
            ? expect.objectContaining({ message: expect.stringContaining("[Cloudflare fault]") })
            : retainStoppedUrl
              ? expect.objectContaining({
                  message: expect.stringContaining("tunnel URL must be absent"),
                })
              : undefined,
        );
        expect(artifacts.writeText.mock.calls).toEqual(
          rateLimited
            ? [
                [
                  "cloudflared-log-after-restart-failure.txt",
                  "failed to unmarshal quick Tunnel: 429 Too Many Requests",
                ],
              ]
            : [],
        );
        const destroyCalls = host.nemoclaw.mock.calls.filter(([args]) => args[1] === "destroy");
        expect(destroyCalls.map(([args]) => args)).toEqual(
          rateLimited || retainStoppedUrl
            ? []
            : [["e2e-tunnel-life", "destroy", "--no-cleanup-gateway"]],
        );
        expect(fixtures.progress.phase).toHaveBeenLastCalledWith(
          retainStoppedUrl
            ? "stop the tunnel and confirm status removal"
            : rateLimited
              ? "restart the tunnel before sandbox destruction"
              : "destroy the sandbox without stopping the host tunnel",
        );
        expect((await cleanup.runAll()).failures).toEqual([]);
        expect(host.cleanupSandbox).toHaveBeenCalledOnce();
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    },
  );
});

describe("tunnel lifecycle cleanup registration", () => {
  it("stops the tunnel before destroying the sandbox during registered cleanup", async () => {
    const calls: string[] = [];
    const cleanup = new CleanupRegistry();
    registerTunnelLifecycleCleanup(cleanup, {
      cleanupSandbox: async () => {
        calls.push("destroy");
      },
      nemoclaw: async () => {
        calls.push("stop");
        return shellResult();
      },
    });

    const result = await cleanup.runAll();

    expect(result.failures).toEqual([]);
    expect(calls).toEqual(["stop", "destroy"]);
  });

  it("surfaces unexpected tunnel-stop cleanup failures", async () => {
    const cleanup = new CleanupRegistry();
    registerTunnelLifecycleCleanup(cleanup, {
      cleanupSandbox: async () => {},
      nemoclaw: async () =>
        shellResult({
          exitCode: 1,
          stderr: "permission denied while stopping cloudflared",
        }),
    });

    const result = await cleanup.runAll();

    expect(result.failures).toEqual([
      {
        name: "stop cloudflared quick tunnel",
        message:
          "[NemoClaw fault] cleanup tunnel stop failed with exit 1: permission denied while stopping cloudflared",
      },
    ]);
  });

  it("surfaces unexpected sandbox-destroy cleanup failures", async () => {
    const cleanup = new CleanupRegistry();
    registerTunnelLifecycleCleanup(cleanup, {
      cleanupSandbox: async () => {
        throw new Error("docker daemon denied sandbox destroy");
      },
      nemoclaw: async () => shellResult(),
    });

    const result = await cleanup.runAll();

    expect(result.failures).toEqual([
      {
        name: "destroy sandbox e2e-tunnel-life",
        message: "docker daemon denied sandbox destroy",
      },
    ]);
  });

  it("suppresses already-stopped tunnel cleanup states", async () => {
    const cleanup = new CleanupRegistry();
    registerTunnelLifecycleCleanup(cleanup, {
      cleanupSandbox: async () => {},
      nemoclaw: async () => shellResult({ exitCode: 1, stderr: "no active tunnel" }),
    });

    const result = await cleanup.runAll();

    expect(result.failures).toEqual([]);
  });
});

describe("tunnel lifecycle cloudflared log attribution", () => {
  it("exercises a non-default dashboard port without a trusted catalogue override", () => {
    expect(resolveTunnelLifecycleDashboardPort({})).toBe("18790");
  });

  it("preserves the explicitly selected dashboard port", () => {
    expect(resolveTunnelLifecycleDashboardPort({ NEMOCLAW_DASHBOARD_PORT: "18791" })).toBe("18791");
  });

  it("rejects a live cloudflared command targeting another dashboard port", () => {
    expect(
      cloudflaredTargetsRegisteredPort(
        4321,
        shellResult({ stdout: "cloudflared tunnel --url http://localhost:18789" }),
        "18790",
      ),
    ).toBe(false);
  });

  it("rejects a cloudflared target whose port only has the expected port as a prefix", () => {
    expect(
      cloudflaredTargetsRegisteredPort(
        4321,
        shellResult({ stdout: "cloudflared tunnel --url http://localhost:18790" }),
        "1879",
      ),
    ).toBe(false);
  });

  it("accepts the exact registered dashboard URL", () => {
    expect(
      cloudflaredTargetsRegisteredPort(
        4321,
        shellResult({ stdout: "cloudflared tunnel --url http://localhost:18790" }),
        "18790",
      ),
    ).toBe(true);
  });

  it("does not override the registered dashboard port in tunnel commands", () => {
    expect(tunnelLifecycleCommandEnv({}, { NEMOCLAW_DASHBOARD_PORT: "18790" })).not.toHaveProperty(
      "NEMOCLAW_DASHBOARD_PORT",
    );
    expect(tunnelLifecycleCommandEnv({ NEMOCLAW_DASHBOARD_PORT: "18790" })).toHaveProperty(
      "NEMOCLAW_DASHBOARD_PORT",
      "18790",
    );
  });

  it("starts onboarding fresh so stale runner sessions cannot block the tunnel contract", () => {
    expect(tunnelLifecycleInstallArgs()).toEqual([
      "install.sh",
      "--non-interactive",
      "--fresh",
      "--yes-i-accept-third-party-software",
    ]);
  });

  it("does not follow redirects from the public trycloudflare probe", () => {
    expect(publicTunnelProbeCurlArgs("https://current.trycloudflare.com/")).toEqual([
      "-sS",
      "--max-time",
      "30",
      "-w",
      "\n__HTTP_CODE:%{http_code}\n",
      "https://current.trycloudflare.com/",
    ]);
  });

  it("does not attribute a legacy per-sandbox log to the host tunnel", () => {
    const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tunnel-lifecycle-logs-"));
    const unrelatedDir = path.join(logRoot, "nemoclaw-services-other-sandbox");
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(
      path.join(unrelatedDir, "cloudflared.log"),
      "https://unrelated.trycloudflare.com captured by another run\n",
    );

    try {
      expect([
        getCloudflaredLogPath(logRoot, "e2e-tunnel-life"),
        classifyCloudflaredLog(logRoot, "e2e-tunnel-life"),
      ]).toEqual([undefined, "nemoclaw_no_spawn"]);
    } finally {
      fs.rmSync(logRoot, { recursive: true, force: true });
    }
  });

  it.each([
    { url: "https://current.trycloudflare.com", classification: "nemoclaw_capture_bug" },
    { url: "https://current.z1.trycloudflare.com", classification: "nemoclaw_capture_bug" },
    { url: "https://current.trycloudflare.com.attacker.invalid", classification: "unknown" },
  ])("classifies the gateway-scoped log containing $url", ({ url, classification }) => {
    const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tunnel-lifecycle-logs-"));
    const tunnelDir = path.join(logRoot, "tunnel");
    fs.mkdirSync(tunnelDir, { recursive: true });
    const tunnelLog = path.join(tunnelDir, "cloudflared.log");
    fs.writeFileSync(tunnelLog, `${url}\n`);

    try {
      expect(getCloudflaredLogPath(logRoot, "e2e-tunnel-life")).toBe(tunnelLog);
      expect(classifyCloudflaredLog(logRoot, "e2e-tunnel-life")).toBe(classification);
    } finally {
      fs.rmSync(logRoot, { recursive: true, force: true });
    }
  });

  it("resolves PID and log evidence from the selected non-default gateway state root", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tunnel-lifecycle-home-"));
    const stateRoot = resolveTunnelLifecycleStateDir(home, 18_080);
    const tunnelDir = path.join(stateRoot, "tunnel");
    fs.mkdirSync(tunnelDir, { recursive: true });
    const tunnelLog = path.join(tunnelDir, "cloudflared.log");
    fs.writeFileSync(tunnelLog, "gateway-scoped log\n");

    try {
      expect(stateRoot).toContain(path.join("gateways", "18080", "state"));
      expect(getCloudflaredPidPath(stateRoot)).toBe(path.join(tunnelDir, "cloudflared.pid"));
      expect(getCloudflaredLogPath(stateRoot)).toBe(tunnelLog);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("classifies localhost/origin-refused logs as a NemoClaw local-origin fault", () => {
    const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tunnel-lifecycle-logs-"));
    const tunnelDir = path.join(logRoot, "tunnel");
    fs.mkdirSync(tunnelDir, { recursive: true });
    fs.writeFileSync(
      path.join(tunnelDir, "cloudflared.log"),
      'ERR Request failed error="Unable to reach the origin service. dial tcp 127.0.0.1:18789: connect: connection refused"\n',
    );

    try {
      expect(classifyCloudflaredLog(logRoot, "e2e-tunnel-life")).toBe("nemoclaw_local");
    } finally {
      fs.rmSync(logRoot, { recursive: true, force: true });
    }
  });

  it("classifies representative quick-tunnel registration failures as Cloudflare faults", () => {
    const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tunnel-lifecycle-logs-"));
    const tunnelDir = path.join(logRoot, "tunnel");
    fs.mkdirSync(tunnelDir, { recursive: true });
    fs.writeFileSync(
      path.join(tunnelDir, "cloudflared.log"),
      "ERR failed to unmarshal quick Tunnel response: tunnel server returned 503 bad gateway\n",
    );

    try {
      expect(classifyCloudflaredLog(logRoot, "e2e-tunnel-life")).toBe("cloudflare");
    } finally {
      fs.rmSync(logRoot, { recursive: true, force: true });
    }
  });

  it("classifies the observed quick-tunnel ID UUID parse error separately from generic UUID errors", () => {
    const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tunnel-lifecycle-logs-"));
    const tunnelDir = path.join(logRoot, "tunnel");
    fs.mkdirSync(tunnelDir, { recursive: true });
    const logPath = path.join(tunnelDir, "cloudflared.log");

    try {
      fs.writeFileSync(
        logPath,
        "2026-12-11T16:07:02Z INF Requesting new quick Tunnel on trycloudflare.com...\n" +
          "failed to parse quick Tunnel ID: invalid UUID length: 0\n",
      );
      expect(classifyCloudflaredLog(logRoot, "e2e-tunnel-life")).toBe("cloudflared_registration");

      fs.writeFileSync(logPath, "invalid UUID length: 0\n");
      expect(classifyCloudflaredLog(logRoot, "e2e-tunnel-life")).toBe("unknown");
    } finally {
      fs.rmSync(logRoot, { recursive: true, force: true });
    }
  });
});

describe("tunnel-stop passive sandbox observation", () => {
  it("accepts only the owned sandbox's Ready row from the default table", () => {
    expect(
      tunnelSandboxObservation(
        shellResult({
          stdout: "NAME CREATED PHASE\nother 2026-11-20 Error\ne2e-tunnel-life 2026-11-20 Ready\n",
        }),
        "e2e-tunnel-life",
      ),
    ).toEqual({ exitCode: 0, phases: ["Ready"] });
  });

  it.each([
    ["other Ready\n", []],
    ["e2e-tunnel-life Error\n", ["Error"]],
    ["e2e-tunnel-life\n", [null]],
    ["e2e-tunnel-life Ready\ne2e-tunnel-life Error\n", ["Ready", "Error"]],
  ])("preserves missing, failed, unknown, and duplicate observations: %s", (stdout, phases) => {
    expect(tunnelSandboxObservation(shellResult({ stdout }), "e2e-tunnel-life")).toEqual({
      exitCode: 0,
      phases,
    });
  });

  it("preserves a failed inventory command even when stdout contains a Ready row", () => {
    expect(
      tunnelSandboxObservation(
        shellResult({ exitCode: 1, stdout: "e2e-tunnel-life Ready\n" }),
        "e2e-tunnel-life",
      ),
    ).toEqual({ exitCode: 1, phases: ["Ready"] });
  });
});
