// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testTimeoutOptions } from "../../../test/helpers/timeouts";
import { type ProcessControl, readCloudflaredState, startAll } from "./services";

vi.mock("./allowed-origins", () => ({ registerTunnelOrigin: vi.fn() }));

describe("startAll quick-tunnel readiness", () => {
  let tmpDir: string;
  let pidDir: string;
  const spawnedPids = new Set<number>();

  function writeFakeCloudflared(lines: string[]): void {
    const binDir = join(tmpDir, "bin");
    mkdirSync(binDir, { recursive: true });
    const fakeCloudflared = join(binDir, "cloudflared");
    writeFileSync(fakeCloudflared, ["#!/usr/bin/env sh", ...lines].join("\n"));
    chmodSync(fakeCloudflared, 0o700);
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
  }

  function trackSpawnedPid(pid: number, syntheticPids: readonly number[] = []): number {
    const isRealChild = pid > 0 && pid !== process.pid && !syntheticPids.includes(pid);
    isRealChild && spawnedPids.add(pid);
    return pid;
  }

  function liveProcessControl(
    overrides: Partial<ProcessControl> = {},
    syntheticPids: readonly number[] = [],
  ): {
    processControl: ProcessControl;
    signals: Array<{ pid: number; sig: "SIGTERM" | "SIGKILL" }>;
  } {
    const signals: Array<{ pid: number; sig: "SIGTERM" | "SIGKILL" }> = [];
    const signaledPids = new Set<number>();
    const processControl: ProcessControl = {
      isAlive: (pid) => {
        trackSpawnedPid(pid, syntheticPids);
        try {
          process.kill(pid, 0);
          return !signaledPids.has(pid);
        } catch {
          return false;
        }
      },
      commandLine: (pid) => {
        trackSpawnedPid(pid, syntheticPids);
        return pid === process.pid
          ? process.argv.join(" ")
          : "/usr/local/bin/cloudflared tunnel --url http://localhost:18790";
      },
      signalCloudflared: (pid, sig) => {
        trackSpawnedPid(pid, syntheticPids);
        signals.push({ pid, sig });
        signaledPids.add(pid);
        try {
          syntheticPids.includes(pid) || process.kill(pid, sig);
        } catch {
          return "not-running";
        }
        return "signaled";
      },
      ...overrides,
    };
    return { processControl, signals };
  }

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "nemoclaw-quick-tunnel-test-"));
    pidDir = join(tmpDir, "pids");
    vi.stubEnv("CLOUDFLARE_TUNNEL_TOKEN", undefined);
    spawnedPids.clear();
  });

  afterEach(() => {
    // Only signal child PIDs explicitly spawned and tracked by this test.
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already exited.
      }
    }
    vi.unstubAllEnvs();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("rejects when cloudflared exits before publishing a URL with the observed registration error", async () => {
    writeFakeCloudflared([
      "echo '2026-12-11T16:07:02Z INF Thank you for trying Cloudflare Tunnel. Account-less Tunnels have no uptime guarantee.'",
      "echo '2026-12-11T16:07:02Z INF Requesting new quick Tunnel on trycloudflare.com...'",
      "echo 'failed to parse quick Tunnel ID: invalid UUID length: 0'",
      "exit 1",
    ]);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { processControl, signals } = liveProcessControl();

    const startedAt = Date.now();
    await expect(
      startAll({
        pidDir,
        dashboardPort: 18_790,
        processControl,
        unmanagedCloudflaredPids: () => [],
      }),
    ).rejects.toThrow(
      /Quick cloudflared tunnel \(PID \d+\) exited before publishing a public URL: failed to parse quick Tunnel ID: invalid UUID length: 0/,
    );
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(8_000);
    expect(signals).toEqual([]);
    expect(existsSync(join(pidDir, "cloudflared.pid"))).toBe(false);
    expect(existsSync(join(pidDir, "cloudflared.dashboard-port"))).toBe(false);
    expect(readFileSync(join(pidDir, "cloudflared.log"), "utf-8")).toContain(
      "failed to parse quick Tunnel ID: invalid UUID length: 0",
    );
    const output = logSpy.mock.calls.map((call) => String(call[0])).join("\n");
    expect(output).not.toContain("NemoClaw Services");
    expect(output).not.toContain("Public URL");
  });

  it("sanitizes and redacts credentials including Cookie headers within the diagnostic window", async () => {
    const esc = String.fromCharCode(0x1b);
    writeFakeCloudflared([
      "echo '2026-12-11T16:07:02Z INF Thank you for trying Cloudflare Tunnel.'",
      `printf '${esc}[31mERR${esc}[0m failed https://user:topsecret@example.com Authorization: Bearer nvapi-secret-token-value password="quoted-secret-value" Cookie: session=secret-cookie-value\\n'`,
      "exit 1",
    ]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { processControl } = liveProcessControl();

    const message = await startAll({
      pidDir,
      dashboardPort: 18_790,
      processControl,
      unmanagedCloudflaredPids: () => [],
    }).then(
      () => "",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    expect(message).toContain("exited before publishing a public URL");
    expect(message).not.toContain("Thank you for trying Cloudflare Tunnel");
    expect(message).not.toContain("topsecret");
    expect(message).not.toContain("nvapi-secret-token-value");
    expect(message).not.toContain("quoted-secret-value");
    expect(message).not.toContain("secret-cookie-value");
    expect(message).toContain("Cookie: <REDACTED>");
    expect(message).not.toContain(esc);
    expect(message).not.toContain("[31m");
    expect(message.endsWith("...")).toBe(false);
  });

  it("bounds overly long failure diagnostics from cloudflared.log", async () => {
    const padding = "x".repeat(400);
    writeFakeCloudflared([`echo 'ERR failed to register quick tunnel ${padding}'`, "exit 1"]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { processControl } = liveProcessControl();

    const message = await startAll({
      pidDir,
      dashboardPort: 18_790,
      processControl,
      unmanagedCloudflaredPids: () => [],
    }).then(
      () => "",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    expect(message).toContain("exited before publishing a public URL");
    expect(message.endsWith("...")).toBe(true);
    expect(message.length).toBeLessThan(400);
  });

  it(
    "stops the owned quick-tunnel child and rejects when no usable URL appears within the startup budget",
    testTimeoutOptions(25_000),
    async () => {
      writeFakeCloudflared([
        "echo 'https://trycloudflare.com'",
        "echo '2026-12-11T16:07:02Z INF Requesting new quick Tunnel on trycloudflare.com...'",
        "exec sleep 30",
      ]);
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const { processControl, signals } = liveProcessControl();

      await expect(
        startAll({
          pidDir,
          dashboardPort: 18_790,
          processControl,
          unmanagedCloudflaredPids: () => [],
        }),
      ).rejects.toThrow(
        /Quick cloudflared tunnel \(PID \d+\) did not publish a public URL within 15s:.*Requesting new quick Tunnel on trycloudflare\.com/,
      );

      expect(signals).toEqual([{ pid: expect.any(Number), sig: "SIGTERM" }]);
      expect(readCloudflaredState(pidDir, processControl).kind).toBe("stopped");
      expect(existsSync(join(pidDir, "cloudflared.pid"))).toBe(false);
      expect(existsSync(join(pidDir, "cloudflared.dashboard-port"))).toBe(false);
      expect(logSpy.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain(
        "NemoClaw Services",
      );
    },
  );

  it(
    "retains PID and target records when signaling is unavailable on startup timeout",
    testTimeoutOptions(25_000),
    async () => {
      writeFakeCloudflared(["exec sleep 30"]);
      vi.spyOn(console, "log").mockImplementation(() => {});
      let trackedPid: number | null = null;
      const { processControl, signals } = liveProcessControl({
        signalCloudflared: (pid, sig) => {
          trackedPid = trackSpawnedPid(pid);
          signals.push({ pid, sig });
          return "unavailable";
        },
      });

      await expect(
        startAll({
          pidDir,
          dashboardPort: 18_790,
          processControl,
          unmanagedCloudflaredPids: () => [],
        }),
      ).rejects.toThrow(/could not be confirmed stopped; its state was retained/);

      expect(trackedPid).not.toBeNull();
      expect(signals).toEqual([{ pid: trackedPid, sig: "SIGTERM" }]);
      expect(readFileSync(join(pidDir, "cloudflared.pid"), "utf-8")).toBe(String(trackedPid));
      expect(readFileSync(join(pidDir, "cloudflared.dashboard-port"), "utf-8")).toBe("18790");
    },
  );

  it(
    "retains PID and target records when signal delivery succeeds but the process remains alive",
    testTimeoutOptions(30_000),
    async () => {
      writeFakeCloudflared(["exec sleep 30"]);
      vi.spyOn(console, "log").mockImplementation(() => {});
      let trackedPid: number | null = null;
      const { processControl, signals } = liveProcessControl({
        isAlive: (pid) => {
          trackSpawnedPid(pid);
          return true;
        },
        signalCloudflared: (pid, sig) => {
          trackedPid = trackSpawnedPid(pid);
          signals.push({ pid, sig });
          return "signaled";
        },
      });

      await expect(
        startAll({
          pidDir,
          dashboardPort: 18_790,
          processControl,
          unmanagedCloudflaredPids: () => [],
        }),
      ).rejects.toThrow(/could not be confirmed stopped; its state was retained/);

      expect(trackedPid).not.toBeNull();
      expect(signals).toEqual([
        { pid: trackedPid, sig: "SIGTERM" },
        { pid: trackedPid, sig: "SIGKILL" },
      ]);
      expect(readFileSync(join(pidDir, "cloudflared.pid"), "utf-8")).toBe(String(trackedPid));
      expect(readFileSync(join(pidDir, "cloudflared.dashboard-port"), "utf-8")).toBe("18790");
    },
  );

  it(
    "does not signal a replacement cloudflared process when startup times out",
    testTimeoutOptions(25_000),
    async () => {
      writeFakeCloudflared(["exec sleep 30"]);
      vi.spyOn(console, "log").mockImplementation(() => {});
      const replacementPid = process.pid + 50_000;
      let originalPid: number | null = null;
      let swapped = false;
      const swapPidFile = (): void => {
        swapped = true;
        writeFileSync(join(pidDir, "cloudflared.pid"), String(replacementPid), { mode: 0o600 });
      };
      const { processControl, signals } = liveProcessControl(
        {
          isAlive: (pid) => {
            trackSpawnedPid(pid, [replacementPid]);
            try {
              return pid === replacementPid || (process.kill(pid, 0), true);
            } catch {
              return false;
            }
          },
          commandLine: (pid) => {
            trackSpawnedPid(pid, [replacementPid]);
            const isChild = pid !== process.pid && pid !== replacementPid;
            originalPid = isChild && originalPid === null ? pid : originalPid;
            const shouldSwap =
              originalPid !== null && !swapped && existsSync(join(pidDir, "cloudflared.pid"));
            shouldSwap && swapPidFile();
            return "/usr/local/bin/cloudflared tunnel --url http://localhost:18790";
          },
        },
        [replacementPid],
      );

      await expect(
        startAll({
          pidDir,
          dashboardPort: 18_790,
          processControl,
          unmanagedCloudflaredPids: () => [],
        }),
      ).rejects.toThrow(
        new RegExp(
          `replaced during startup validation \\(active PID ${String(replacementPid)}\\); the replacement was left running`,
        ),
      );

      expect(signals).toEqual([]);
      expect(spawnedPids.has(replacementPid)).toBe(false);
      expect(readFileSync(join(pidDir, "cloudflared.pid"), "utf-8")).toBe(String(replacementPid));
    },
  );

  it.each([
    { phase: "initial poll", failOnInspection: 2 },
    { phase: "polling loop", failOnInspection: 3 },
  ])(
    "keeps polling through a transient inspection failure ($phase) and succeeds once URL recovers",
    async ({ failOnInspection }) => {
      const gateFile = join(tmpDir, `inspection-injected-${String(failOnInspection)}`);
      writeFakeCloudflared([
        "i=0",
        `while [ ! -f "${gateFile}" ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done`,
        "echo 'https://recovered-quick.trycloudflare.com'",
        "exec sleep 20",
      ]);
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      let childInspections = 0;
      let injectedNull = false;
      const injectNull = (): null => {
        injectedNull = true;
        writeFileSync(gateFile, "ok");
        return null;
      };
      const { processControl, signals } = liveProcessControl({
        commandLine: (pid) => {
          trackSpawnedPid(pid);
          return pid === process.pid
            ? process.argv.join(" ")
            : (childInspections += 1) === failOnInspection
              ? injectNull()
              : "/usr/local/bin/cloudflared tunnel --url http://localhost:18790";
        },
      });

      await startAll({
        pidDir,
        dashboardPort: 18_790,
        processControl,
        unmanagedCloudflaredPids: () => [],
      });

      expect(injectedNull).toBe(true);
      expect(signals).toEqual([]);
      const output = logSpy.mock.calls.map((call) => String(call[0])).join("\n");
      expect(output).toContain("Public URL:  https://recovered-quick.trycloudflare.com/");
    },
  );

  it(
    "stops and cleans up a pre-existing managed quick tunnel that has no usable URL within the startup budget",
    testTimeoutOptions(25_000),
    async () => {
      writeFakeCloudflared(["exec sleep 30"]);
      mkdirSync(pidDir, { recursive: true });
      const { spawn } = await import("node:child_process");
      const preexisting = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
      preexisting.unref();
      const preexistingPid = preexisting.pid!;
      spawnedPids.add(preexistingPid);
      writeFileSync(join(pidDir, "cloudflared.pid"), String(preexistingPid), { mode: 0o600 });
      writeFileSync(join(pidDir, "cloudflared.dashboard-port"), "18790", { mode: 0o600 });
      writeFileSync(
        join(pidDir, "cloudflared.log"),
        "2026-12-11T16:07:02Z INF Requesting new quick Tunnel on trycloudflare.com...\n",
        { mode: 0o600 },
      );
      vi.spyOn(console, "log").mockImplementation(() => {});
      const { processControl, signals } = liveProcessControl();

      await expect(
        startAll({
          pidDir,
          dashboardPort: 18_790,
          processControl,
          unmanagedCloudflaredPids: () => [],
        }),
      ).rejects.toThrow(
        new RegExp(
          `Quick cloudflared tunnel \\(PID ${String(preexistingPid)}\\) did not publish a public URL within 15s:.*Requesting new quick Tunnel on trycloudflare\\.com`,
        ),
      );

      expect(signals).toEqual([{ pid: preexistingPid, sig: "SIGTERM" }]);
      expect(readCloudflaredState(pidDir, processControl).kind).toBe("stopped");
      expect(existsSync(join(pidDir, "cloudflared.pid"))).toBe(false);
      expect(existsSync(join(pidDir, "cloudflared.dashboard-port"))).toBe(false);
      expect(readFileSync(join(pidDir, "cloudflared.log"), "utf-8")).toContain(
        "Requesting new quick Tunnel on trycloudflare.com",
      );
    },
  );

  it(
    "rejects without signaling or removing state for a reused URL-less quick tunnel when cloudflared is unavailable",
    testTimeoutOptions(25_000),
    async () => {
      vi.stubEnv("PATH", "");
      mkdirSync(pidDir, { recursive: true });
      const { spawn } = await import("node:child_process");
      const preexisting = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000)"], {
        detached: true,
        stdio: "ignore",
      });
      preexisting.unref();
      const preexistingPid = preexisting.pid!;
      spawnedPids.add(preexistingPid);
      writeFileSync(join(pidDir, "cloudflared.pid"), String(preexistingPid), { mode: 0o600 });
      writeFileSync(join(pidDir, "cloudflared.dashboard-port"), "18790", { mode: 0o600 });
      writeFileSync(
        join(pidDir, "cloudflared.log"),
        "2026-12-11T16:07:02Z INF Requesting new quick Tunnel on trycloudflare.com...\n",
        { mode: 0o600 },
      );
      vi.spyOn(console, "log").mockImplementation(() => {});
      const { processControl, signals } = liveProcessControl();

      await expect(
        startAll({
          pidDir,
          dashboardPort: 18_790,
          processControl,
          unmanagedCloudflaredPids: () => [],
        }),
      ).rejects.toThrow(
        new RegExp(
          `Existing quick cloudflared tunnel \\(PID ${String(preexistingPid)}\\) did not publish a public URL within 15s and cloudflared is unavailable to replace it; its state was retained`,
        ),
      );

      expect(signals).toEqual([]);
      expect(readFileSync(join(pidDir, "cloudflared.pid"), "utf-8")).toBe(String(preexistingPid));
      expect(readFileSync(join(pidDir, "cloudflared.dashboard-port"), "utf-8")).toBe("18790");
    },
  );

  it(
    "does not signal or unlink when PID identity remains unavailable through the startup budget",
    testTimeoutOptions(25_000),
    async () => {
      writeFakeCloudflared([
        "echo 'failed to parse quick Tunnel ID: invalid UUID length: 0'",
        "exit 1",
      ]);
      vi.spyOn(console, "log").mockImplementation(() => {});
      let inspectCalls = 0;
      const { processControl, signals } = liveProcessControl({
        isAlive: () => true,
        commandLine: (pid) =>
          pid === process.pid
            ? process.argv.join(" ")
            : (inspectCalls += 1) === 1
              ? "/usr/local/bin/cloudflared tunnel --url http://localhost:18790"
              : null,
      });

      await expect(
        startAll({
          pidDir,
          dashboardPort: 18_790,
          processControl,
          unmanagedCloudflaredPids: () => [],
        }),
      ).rejects.toThrow(/process identity is unavailable for PID \d+; its state was retained/);

      expect(signals).toEqual([]);
      expect(existsSync(join(pidDir, "cloudflared.pid"))).toBe(true);
    },
  );

  it("succeeds and publishes the banner when a valid trycloudflare subdomain URL is logged", async () => {
    writeFakeCloudflared([
      "echo '2026-12-11T16:07:02Z INF Requesting new quick Tunnel on trycloudflare.com...'",
      "echo 'https://healthy-quick.trycloudflare.com'",
      "exec sleep 20",
    ]);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { processControl, signals } = liveProcessControl();

    await startAll({
      pidDir,
      dashboardPort: 18_790,
      processControl,
      unmanagedCloudflaredPids: () => [],
    });

    const pidFile = join(pidDir, "cloudflared.pid");
    expect(readFileSync(pidFile, "utf-8")).toMatch(/^\d+$/);
    expect(statSync(pidFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(pidDir, "cloudflared.dashboard-port"), "utf-8")).toBe("18790");
    expect(signals).toEqual([]);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join("\n");
    expect(output).toContain("Public URL:  https://healthy-quick.trycloudflare.com/");
  });

  it("does not stop an adopted quick tunnel when a delayed expired caller finds shared readiness under the lock", async () => {
    writeFakeCloudflared(["exec sleep 30"]);
    mkdirSync(pidDir, { recursive: true });
    const sharedPid = process.pid + 60_000;
    writeFileSync(join(pidDir, "cloudflared.pid"), String(sharedPid), { mode: 0o600 });
    writeFileSync(join(pidDir, "cloudflared.dashboard-port"), "18790", { mode: 0o600 });
    writeFileSync(
      join(pidDir, "cloudflared.log"),
      "2026-12-11T16:07:02Z INF Requesting new quick Tunnel on trycloudflare.com...\n",
      { mode: 0o600 },
    );
    const waitForTimers = async (count: number): Promise<void> =>
      vi.getTimerCount() >= count
        ? undefined
        : new Promise<void>((resolve) => setImmediate(resolve)).then(() => waitForTimers(count));
    const advancePairedPolls = async (remaining: number): Promise<void> =>
      remaining <= 0
        ? undefined
        : vi
            .advanceTimersByTimeAsync(200)
            .then(() => waitForTimers(2))
            .then(() => vi.advanceTimersByTimeAsync(800))
            .then(() => waitForTimers(2))
            .then(() => advancePairedPolls(remaining - 1));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    vi.useFakeTimers({
      now: 1_000_000,
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    let stallOffsetMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => Date.now() + stallOffsetMs);
    const { processControl, signals } = liveProcessControl(
      {
        isAlive: (pid) => pid === sharedPid,
        commandLine: (pid) => {
          Date.now() === 1_015_000 && (stallOffsetMs = 100);
          return pid === sharedPid
            ? "/usr/local/bin/cloudflared tunnel --url http://localhost:18790"
            : process.argv.join(" ");
        },
      },
      [sharedPid],
    );

    try {
      const callA = startAll({
        pidDir,
        dashboardPort: 18_790,
        processControl,
        unmanagedCloudflaredPids: () => [],
      }).then(
        () => ({ ok: true as const }),
        (error: unknown) => ({
          ok: false as const,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      await waitForTimers(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await waitForTimers(1);
      await vi.advanceTimersByTimeAsync(800);
      const callB = startAll({
        pidDir,
        dashboardPort: 18_790,
        processControl,
        unmanagedCloudflaredPids: () => [],
      });
      await waitForTimers(2);

      await advancePairedPolls(12);
      await vi.advanceTimersByTimeAsync(200);
      await waitForTimers(2);
      await vi.advanceTimersByTimeAsync(500);
      writeFileSync(
        join(pidDir, "cloudflared.log"),
        "2026-12-11T16:07:16Z INF https://shared-ready.trycloudflare.com\n",
        { mode: 0o600 },
      );

      await vi.advanceTimersByTimeAsync(300);
      await expect(callB).resolves.toBeUndefined();

      // Advance to Caller A's 15s final poll, where commandLine injects the 100ms stall past deadline.
      await vi.advanceTimersByTimeAsync(200);

      const outcomeA = await callA;
      expect(outcomeA).toEqual({
        ok: false,
        message: expect.stringMatching(
          new RegExp(
            `Quick cloudflared tunnel \\(PID ${String(sharedPid)}\\) did not confirm a public URL within 15s; it became ready after the deadline and was left running`,
          ),
        ),
      });
      expect(signals).toEqual([]);
      expect(readCloudflaredState(pidDir, processControl)).toEqual({
        kind: "running",
        pid: sharedPid,
      });
      expect(readFileSync(join(pidDir, "cloudflared.pid"), "utf-8")).toBe(String(sharedPid));
      expect(readFileSync(join(pidDir, "cloudflared.dashboard-port"), "utf-8")).toBe("18790");
      const output = logSpy.mock.calls.map((call) => String(call[0])).join("\n");
      expect(output).toContain("Public URL:  https://shared-ready.trycloudflare.com/");
    } finally {
      vi.useRealTimers();
    }
  });
});
