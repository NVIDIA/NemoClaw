// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  clearHostGatewayRuntimeFiles,
  HOST_GATEWAY_PGREP_PATTERN,
  type HostGatewayProcessDeps,
  isHostPortFree,
  type RunResult,
  resolveOwnedHostGatewayRuntimeProviderId,
  scopedHostGatewayProcessAbsenceFailure,
  stopHostGatewayProcesses,
} from "./host-gateway-process";
import { writeDockerDriverGatewayRuntimeMarkerForStateDir } from "./docker-driver-gateway-runtime-marker";
import * as managedServiceRuntimeOwnership from "./gateway/managed-service-runtime-ownership";

const PGREP_KEY = `pgrep -f ${HOST_GATEWAY_PGREP_PATTERN}`;

function psStatusKey(pid: number): string {
  return `ps -p ${pid} -o stat=${process.platform === "linux" ? " -L" : ""}`;
}

interface RunArgs {
  args: string[];
  command: string;
}

function ok(stdout = ""): RunResult {
  return { status: 0, stdout, stderr: "" };
}

function notFound(): RunResult {
  return { status: 1, stdout: "", stderr: "" };
}

function makeRun(responses: Map<string, RunResult | ((args: string[]) => RunResult)>): {
  calls: RunArgs[];
  run: HostGatewayProcessDeps["run"];
} {
  const calls: RunArgs[] = [];
  const run: HostGatewayProcessDeps["run"] = (command, args) => {
    calls.push({ command, args });
    const key = `${command} ${args.join(" ")}`;
    const exact = responses.get(key);
    if (exact !== undefined) {
      return typeof exact === "function" ? exact(args) : exact;
    }
    if (command === "pgrep") return notFound();
    if (command === "ps") return notFound();
    return ok();
  };
  return { calls, run };
}

function psResponses(
  pid: number,
  opts: {
    cmdline?: string;
    exited: Set<number>;
    owner?: string;
    uid?: number;
  },
): [string, RunResult | ((args: string[]) => RunResult)][] {
  return [
    [psStatusKey(pid), () => (opts.exited.has(pid) ? notFound() : ok("S\n"))],
    [`ps -p ${pid} -o user=`, ok(`${opts.owner ?? "tester"}\n`)],
    [
      `ps -p ${pid} -o args=`,
      ok(opts.cmdline ?? `/home/test/.local/bin/openshell-gateway --port 8080\n`),
    ],
    ...(opts.uid === undefined
      ? []
      : [[`ps -p ${pid} -o uid=`, ok(`${opts.uid}\n`)] as [string, RunResult]]),
  ];
}

function otherUserUid(): number {
  return (process.getuid?.() ?? 0) + 1;
}

describe("host gateway cleanup boundaries", () => {
  it("recovers the provider from an owned gateway runtime marker", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-provider-marker-"));
    try {
      writeDockerDriverGatewayRuntimeMarkerForStateDir(stateDir, {
        pid: 4242,
        desiredEnv: {},
        endpoint: "https://127.0.0.1:9123",
        runtimeProviderId: "podman",
      });

      expect(
        resolveOwnedHostGatewayRuntimeProviderId({
          gatewayName: "nemoclaw-9123",
          gatewayPort: 9123,
          stateDir,
        }),
      ).toBe("podman");
    } finally {
      fs.rmSync(stateDir, { force: true, recursive: true });
    }
  });

  it("uses managed-service runtime ownership only when runtime.json is absent (#14323)", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-provider-marker-"));
    const managedSpy = vi
      .spyOn(managedServiceRuntimeOwnership, "resolveOwnedManagedServiceGatewayRuntimeProviderId")
      .mockReturnValue("docker");
    try {
      expect(
        resolveOwnedHostGatewayRuntimeProviderId({
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
          platform: "linux",
          stateDir,
          requireDefaultDockerDaemon: true,
        }),
      ).toBe("docker");
      expect(managedSpy).toHaveBeenCalledOnce();

      // Corrupt or symlinked runtime.json must fail closed instead of falling back.
      managedSpy.mockClear();
      fs.writeFileSync(path.join(stateDir, "runtime.json"), "{invalid", { mode: 0o600 });
      expect(
        resolveOwnedHostGatewayRuntimeProviderId({
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
          platform: "linux",
          stateDir,
          requireDefaultDockerDaemon: true,
        }),
      ).toBeNull();
      expect(managedSpy).not.toHaveBeenCalled();

      fs.rmSync(path.join(stateDir, "runtime.json"));
      const target = path.join(stateDir, "elsewhere.json");
      fs.writeFileSync(target, "{}\n", { mode: 0o600 });
      fs.symlinkSync(target, path.join(stateDir, "runtime.json"));
      expect(
        resolveOwnedHostGatewayRuntimeProviderId({
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
          platform: "linux",
          stateDir,
          requireDefaultDockerDaemon: true,
        }),
      ).toBeNull();
      expect(managedSpy).not.toHaveBeenCalled();
    } finally {
      managedSpy.mockRestore();
      fs.rmSync(stateDir, { force: true, recursive: true });
    }
  });

  it("rejects a provider marker outside the selected gateway identity", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-provider-marker-"));
    try {
      writeDockerDriverGatewayRuntimeMarkerForStateDir(stateDir, {
        pid: 4242,
        desiredEnv: {},
        endpoint: "https://127.0.0.1:8080",
        runtimeProviderId: "podman",
      });

      expect(
        resolveOwnedHostGatewayRuntimeProviderId({
          gatewayName: "nemoclaw-9123",
          gatewayPort: 9123,
          stateDir,
        }),
      ).toBeNull();
    } finally {
      fs.rmSync(stateDir, { force: true, recursive: true });
    }
  });

  it.each([
    ["free", 0, true],
    ["occupied", 1, false],
    ["inconclusive", null, false],
  ] as const)("reports a host port as %s from the bind probe", (_case, status, expected) => {
    const spawnSyncImpl = vi.fn(() => ({
      status,
    })) as unknown as typeof import("node:child_process").spawnSync;

    expect(isHostPortFree(8080, spawnSyncImpl)).toBe(expected);
    expect(spawnSyncImpl).toHaveBeenCalledWith(
      process.execPath,
      ["-e", expect.stringContaining("server.listen(8080, '127.0.0.1'")],
      { stdio: "ignore", timeout: 2_000 },
    );
  });

  it("proves a recorded gateway is stopped only after a complete orphan scan", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-stopped-gateway-proof-"));
    try {
      fs.writeFileSync(path.join(stateDir, "openshell-gateway.pid"), "4242\n", { mode: 0o600 });
      const { run } = makeRun(
        new Map([
          [psStatusKey(4242), notFound()],
          [PGREP_KEY, notFound()],
        ]),
      );

      expect(
        scopedHostGatewayProcessAbsenceFailure(
          { commandExists: () => true, env: {}, isPortFree: () => true, kill: vi.fn(), run },
          {
            openShellGatewayName: "nemoclaw-9123",
            openShellGatewayPort: 9123,
            stateDir,
          },
        ),
      ).toBeNull();
    } finally {
      fs.rmSync(stateDir, { force: true, recursive: true });
    }
  });

  it("rejects a discovered live process that claims the selected gateway", () => {
    // Match the other process fixtures: avoid a real Linux PID overriding mocked ps output.
    const pid = 9999434;
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-live-gateway-proof-"));
    try {
      const { run } = makeRun(
        new Map([
          [PGREP_KEY, ok(`${pid}\n`)],
          [psStatusKey(pid), ok("S\n")],
          [`ps -p ${pid} -o uid=`, notFound()],
          [`ps -p ${pid} -o args=`, ok("openshell-gateway[nemoclaw=nemoclaw-9123;port=9123]\n")],
        ]),
      );

      expect(
        scopedHostGatewayProcessAbsenceFailure(
          { commandExists: () => true, env: {}, isPortFree: () => true, kill: vi.fn(), run },
          {
            openShellGatewayName: "nemoclaw-9123",
            openShellGatewayPort: 9123,
            stateDir,
          },
        ),
      ).toContain(`live gateway process ${pid}`);
    } finally {
      fs.rmSync(stateDir, { force: true, recursive: true });
    }
  });

  it("clears the exact gateway PID file and runtime marker", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-clear-"));
    try {
      const pidFile = path.join(stateDir, "openshell-gateway.pid");
      const markerFile = path.join(stateDir, "runtime.json");
      const unrelatedFile = path.join(stateDir, "unrelated.txt");
      fs.writeFileSync(pidFile, "4242\n");
      fs.writeFileSync(markerFile, "{}\n");
      fs.writeFileSync(unrelatedFile, "keep\n");

      clearHostGatewayRuntimeFiles(stateDir, pidFile);

      expect(fs.existsSync(pidFile)).toBe(false);
      expect(fs.existsSync(markerFile)).toBe(false);
      expect(fs.existsSync(unrelatedFile)).toBe(true);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("preserves the gateway PID file when runtime marker removal fails", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-clear-"));
    const pidFile = path.join(stateDir, "openshell-gateway.pid");
    const markerFile = path.join(stateDir, "runtime.json");
    fs.writeFileSync(pidFile, "4242\n");
    fs.writeFileSync(markerFile, "{}\n");
    const rmSync = vi.spyOn(fs, "rmSync").mockImplementation((candidate) => {
      expect(candidate).toBe(markerFile);
      throw new Error("marker cleanup failed");
    });

    try {
      expect(() => clearHostGatewayRuntimeFiles(stateDir, pidFile)).toThrow(
        "marker cleanup failed",
      );
      expect(fs.existsSync(pidFile)).toBe(true);
    } finally {
      rmSync.mockRestore();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("stopHostGatewayProcesses", () => {
  it.runIf(process.platform === "linux")(
    "waits for a live thread after its gateway leader exits",
    () => {
      const pid = 9999885;
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-thread-exit-"));
      const snapshots = ["S\n", "Z\nS\n", "Z\n"];
      const status = vi.fn(() => ok(snapshots.shift() ?? "Z\n"));
      const responses = new Map(psResponses(pid, { exited: new Set() }));
      responses.set(`ps -p ${pid} -o stat=`, () => ok(status().stdout.split("\n")[0]));
      responses.set(`ps -p ${pid} -o stat= -L`, status);
      const { run } = makeRun(responses);
      const kill = vi.fn<HostGatewayProcessDeps["kill"]>(() => true);
      try {
        fs.writeFileSync(path.join(stateDir, "openshell-gateway.pid"), String(pid));
        const result = stopHostGatewayProcesses(
          { run, kill, env: { USER: "tester" }, log: vi.fn() },
          { stateDir, usePgrepFallback: false, pollIntervalMs: 0 },
        );
        expect(result.stopped).toEqual([pid]);
        expect(snapshots).toEqual([]);
        expect(kill.mock.calls).toEqual([[pid, "SIGTERM"]]);
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "linux").each([
    ["live thread", ok("Z\nS\n")],
    ["unknown thread", ok("Z\n?\n")],
    ["empty status", ok("")],
    ["failed scan", { status: 1, stdout: "", stderr: "permission denied" }],
    ["interrupted scan", { status: null, stdout: "", stderr: "" }],
  ] as const)("retains gateway PID evidence for %s", (_label, status) => {
    const pid = 9999884;
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-thread-status-"));
    const pidFile = path.join(stateDir, "openshell-gateway.pid");
    const { run } = makeRun(new Map([[`ps -p ${pid} -o stat= -L`, status]]));
    const kill = vi.fn<HostGatewayProcessDeps["kill"]>(() => true);
    try {
      fs.writeFileSync(pidFile, String(pid));
      const result = stopHostGatewayProcesses(
        { run, kill, env: {} },
        { stateDir, usePgrepFallback: false, preserveRuntimeFilesOnNonMatching: true },
      );
      expect(result.skippedDeadPids).toEqual([]);
      expect(kill).not.toHaveBeenCalled();
      expect(fs.readFileSync(pidFile, "utf8")).toBe(String(pid));
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "linux")(
    "keeps the shutdown deadline for a lingering gateway thread",
    () => {
      const pid = 9999883;
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-thread-deadline-"));
      const pidFile = path.join(stateDir, "openshell-gateway.pid");
      const responses = new Map(psResponses(pid, { exited: new Set() }));
      responses.set(
        `ps -p ${pid} -o stat= -L`,
        vi.fn(() => ok("Z\nS\n")).mockReturnValueOnce(ok("S\n")),
      );
      const { run } = makeRun(responses);
      const kill = vi.fn<HostGatewayProcessDeps["kill"]>(() => true);
      try {
        fs.writeFileSync(pidFile, String(pid));
        const result = stopHostGatewayProcesses(
          { run, kill, env: { USER: "tester" }, warn: vi.fn() },
          { stateDir, usePgrepFallback: false, termWaitMs: 0, killWaitMs: 0, pollIntervalMs: 0 },
        );
        expect(result.failed).toEqual([pid]);
        expect(kill.mock.calls).toEqual([
          [pid, "SIGTERM"],
          [pid, "SIGKILL"],
        ]);
        expect(fs.readFileSync(pidFile, "utf8")).toBe(String(pid));
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    },
  );

  it("treats a zombie gateway as stopped without signaling its PID (#7744)", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-zombie-"));
    const pidFile = path.join(stateDir, "openshell-gateway.pid");
    fs.writeFileSync(pidFile, "9999886\n");
    const { run } = makeRun(new Map([[psStatusKey(9999886), ok("Z\n")]]));
    const kill = vi.fn<HostGatewayProcessDeps["kill"]>(() => true);

    const result = stopHostGatewayProcesses(
      { run, kill, env: {} },
      { stateDir, usePgrepFallback: false },
    );

    expect(result.skippedDeadPids).toEqual([9999886]);
    expect(kill).not.toHaveBeenCalled();
    expect(fs.existsSync(pidFile)).toBe(false);
  });

  it("preserves scoped runtime evidence when a successful thread scan is empty", () => {
    const pid = 9999885;
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-empty-scan-"));
    const pidFile = path.join(stateDir, "openshell-gateway.pid");
    const markerFile = path.join(stateDir, "runtime.json");
    fs.writeFileSync(pidFile, `${pid}\n`);
    fs.writeFileSync(markerFile, "{}\n");
    const { run } = makeRun(new Map([[psStatusKey(pid), ok("")]]));
    const kill = vi.fn<HostGatewayProcessDeps["kill"]>(() => true);

    try {
      const result = stopHostGatewayProcesses(
        { run, kill, env: {}, isPortFree: () => true },
        {
          openShellGatewayName: "nemoclaw-9123",
          openShellGatewayPort: 9123,
          scopedGatewayStop: true,
          stateDir,
        },
      );

      expect(result.ownershipFailures).toContain(
        `PID ${pid}: recorded process status cannot be proven`,
      );
      expect(result.skippedDeadPids).toEqual([]);
      expect(kill).not.toHaveBeenCalled();
      expect(fs.existsSync(pidFile)).toBe(true);
      expect(fs.existsSync(markerFile)).toBe(true);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("uses pgrep fallback when the Docker-driver gateway PID file is missing", () => {
    const exited = new Set<number>();
    const responses = new Map<string, RunResult | ((args: string[]) => RunResult)>([
      [PGREP_KEY, ok("9999887\n")],
      ...psResponses(9999887, { exited }),
    ]);
    const { run } = makeRun(responses);
    const kill = vi.fn<HostGatewayProcessDeps["kill"]>((pid) => {
      exited.add(pid);
      return true;
    });
    const log = vi.fn();

    const result = stopHostGatewayProcesses(
      { run, kill, env: { USER: "tester" }, commandExists: () => true, log },
      { stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-")) },
    );

    expect(result.stopped).toEqual([9999887]);
    expect(kill).toHaveBeenCalledWith(9999887, "SIGTERM");
    expect(log).toHaveBeenCalledWith("Stopped host openshell-gateway process 9999887");
  });

  it("polls for host gateway exit before escalating to SIGKILL", () => {
    const pid = 9999333;
    const signals: Array<NodeJS.Signals | number | undefined> = [];
    let pidChecks = 0;
    const responses = new Map<string, RunResult | ((args: string[]) => RunResult)>([
      [PGREP_KEY, ok(`${pid}\n`)],
      [`ps -p ${pid} -o user=`, ok("tester\n")],
      [`ps -p ${pid} -o args=`, ok("/home/test/.local/bin/openshell-gateway --port 8080\n")],
      [
        psStatusKey(pid),
        () => {
          pidChecks += 1;
          return pidChecks >= 3 ? notFound() : ok("S\n");
        },
      ],
    ]);
    const { run } = makeRun(responses);
    const kill = vi.fn<HostGatewayProcessDeps["kill"]>((_pid, signal) => {
      signals.push(signal);
      return true;
    });

    const result = stopHostGatewayProcesses(
      { run, kill, env: { USER: "tester" }, commandExists: () => true, log: vi.fn() },
      {
        pollIntervalMs: 0,
        stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-")),
        termWaitMs: 20,
      },
    );

    expect(result.stopped).toEqual([pid]);
    expect(signals).toEqual(["SIGTERM"]);
    expect(pidChecks).toBe(3);
  });

  it("accepts the docker-compat parent PID whose argv0 is docker", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-"));
    const pidFile = path.join(stateDir, "openshell-gateway.pid");
    fs.writeFileSync(pidFile, "9999551\n");
    const exited = new Set<number>();
    const responses = new Map<string, RunResult | ((args: string[]) => RunResult)>([
      [PGREP_KEY, notFound()],
      ...psResponses(9999551, {
        cmdline:
          "/usr/bin/docker run --rm --name nemoclaw-openshell-gateway --network host /opt/nemoclaw/openshell-gateway\n",
        exited,
      }),
    ]);
    const { run } = makeRun(responses);
    const kill = vi.fn<HostGatewayProcessDeps["kill"]>((pid, signal) => {
      switch (signal) {
        case "SIGTERM":
          exited.add(pid);
          break;
      }
      return true;
    });

    const result = stopHostGatewayProcesses(
      { run, kill, env: { USER: "tester" }, commandExists: () => true, log: vi.fn() },
      { stateDir },
    );

    expect(result.stopped).toEqual([9999551]);
    expect(kill).toHaveBeenCalledWith(9999551, "SIGTERM");
    expect(fs.existsSync(pidFile)).toBe(false);
  });

  it("accepts the OpenShell CLI gateway-start process recorded in the PID file", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-"));
    const pidFile = path.join(stateDir, "openshell-gateway.pid");
    fs.writeFileSync(pidFile, "9999552\n");
    const exited = new Set<number>();
    const responses = new Map<string, RunResult | ((args: string[]) => RunResult)>([
      [PGREP_KEY, notFound()],
      ...psResponses(9999552, {
        cmdline: "/Users/test/.local/bin/openshell gateway start --name nemoclaw --port 8080\n",
        exited,
      }),
    ]);
    const { run } = makeRun(responses);
    const kill = vi.fn<HostGatewayProcessDeps["kill"]>((pid, signal) => {
      switch (signal) {
        case "SIGTERM":
          exited.add(pid);
          break;
      }
      return true;
    });

    const result = stopHostGatewayProcesses(
      { run, kill, env: { USER: "tester" }, commandExists: () => true, log: vi.fn() },
      { stateDir },
    );

    expect(result.stopped).toEqual([9999552]);
    expect(kill).toHaveBeenCalledWith(9999552, "SIGTERM");
    expect(fs.existsSync(pidFile)).toBe(false);
  });

  it("rejects a PID whose argv0 is not docker even if it touches the mount path", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-"));
    const pidFile = path.join(stateDir, "openshell-gateway.pid");
    fs.writeFileSync(pidFile, "9999662\n");
    const responses = new Map<string, RunResult | ((args: string[]) => RunResult)>([
      [PGREP_KEY, notFound()],
      ...psResponses(9999662, {
        cmdline: "/usr/bin/vim /opt/nemoclaw/openshell-gateway\n",
        exited: new Set(),
      }),
    ]);
    const { run } = makeRun(responses);
    const kill = vi.fn<HostGatewayProcessDeps["kill"]>(() => true);

    const result = stopHostGatewayProcesses(
      { run, kill, env: { USER: "tester" }, commandExists: () => true, log: vi.fn() },
      { stateDir },
    );

    expect(result.skippedNonMatchingPids).toEqual([9999662]);
    expect(kill).not.toHaveBeenCalled();
  });

  it("warns instead of claiming success when pgrep is unavailable", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-"));
    const { run } = makeRun(new Map());
    const warn = vi.fn();
    const log = vi.fn();

    const result = stopHostGatewayProcesses(
      {
        run,
        kill: () => true,
        env: { USER: "tester" },
        commandExists: (cmd) => cmd !== "pgrep",
        warn,
        log,
      },
      { logNoProcesses: true, stateDir },
    );

    expect(result.stopped).toEqual([]);
    expect(result.orphanScanComplete).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      "pgrep not found; could not scan for orphan host openshell-gateway processes. " +
        "Inspect any remaining listener and stop only the matching gateway process.",
    );
    expect(log).not.toHaveBeenCalledWith("No host openshell-gateway processes found");
  });

  it("ignores unrelated command lines that merely mention openshell-gateway", () => {
    const exited = new Set<number>();
    const responses = new Map<string, RunResult | ((args: string[]) => RunResult)>([
      [PGREP_KEY, ok("9999111\n9999222\n")],
      ...psResponses(9999111, { exited }),
      ...psResponses(9999222, {
        cmdline: "node /home/test/.npm-global/bin/codex issue text mentions openshell-gateway\n",
        exited,
      }),
    ]);
    const { run } = makeRun(responses);
    const kill = vi.fn<HostGatewayProcessDeps["kill"]>((pid, signal) => {
      if (pid === 9999111 && signal === "SIGTERM") exited.add(pid);
      return true;
    });

    const result = stopHostGatewayProcesses(
      { run, kill, env: { USER: "tester" }, commandExists: () => true, log: vi.fn() },
      { stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-")) },
    );

    expect(result.stopped).toEqual([9999111]);
    expect(result.skippedNonMatchingPids).toEqual([9999222]);
    expect(kill).not.toHaveBeenCalledWith(9999222, expect.anything());
  });

  it("requires fresh identity proof when a privileged host gateway cannot be killed", () => {
    const responses = new Map<string, RunResult | ((args: string[]) => RunResult)>([
      [PGREP_KEY, ok("9999042\n")],
      ...psResponses(9999042, { exited: new Set(), owner: "root", uid: 0 }),
    ]);
    const { run } = makeRun(responses);
    const warn = vi.fn();

    const result = stopHostGatewayProcesses(
      {
        run,
        kill: () => false,
        env: { USER: "tester" },
        commandExists: () => true,
        warn,
      },
      {
        killWaitMs: 0,
        stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-")),
        termWaitMs: 0,
      },
    );

    expect(result.failed).toEqual([9999042]);
    expect(result.sudoRemediationPids).toEqual([9999042]);
    expect(warn).toHaveBeenCalledWith(
      "Cannot stop root-owned host openshell-gateway process 9999042. " +
        "Do not signal this saved PID without a fresh identity check. Before any privileged stop, " +
        "verify that the live process owner and command line identify the intended gateway name and port, " +
        "and that the PID file, runtime marker, and loaded sandbox namespace still match the selected state directory.",
    );
  });

  it("leaves a swept host gateway owned by another user running without failing cleanup", () => {
    const responses = new Map<string, RunResult | ((args: string[]) => RunResult)>([
      [PGREP_KEY, ok("9999043\n")],
      ...psResponses(9999043, { exited: new Set(), owner: "otheruser", uid: otherUserUid() }),
    ]);
    const { run } = makeRun(responses);
    const kill = vi.fn(() => false);
    const warn = vi.fn();

    const result = stopHostGatewayProcesses(
      {
        run,
        kill,
        env: { USER: "tester" },
        commandExists: () => true,
        warn,
      },
      {
        killWaitMs: 0,
        stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-")),
        termWaitMs: 0,
      },
    );

    expect(result.foreignUserPids).toEqual([9999043]);
    expect(result.failed).toEqual([]);
    expect(result.sudoRemediationPids).toEqual([]);
    expect(result.stopped).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "Kept otheruser-owned host openshell-gateway process 9999043 running. " +
        "Cleanup does not stop a gateway process that another user owns.",
    );
  });

  it("stops a foreign-user gateway recorded by this installation", () => {
    const pid = 9999045;
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-"));
    fs.writeFileSync(path.join(stateDir, "openshell-gateway.pid"), `${pid}\n`);
    const exited = new Set<number>();
    const responses = new Map<string, RunResult | ((args: string[]) => RunResult)>([
      [PGREP_KEY, notFound()],
      ...psResponses(pid, { exited, owner: "otheruser", uid: otherUserUid() }),
    ]);
    const { run } = makeRun(responses);
    const kill = vi.fn<HostGatewayProcessDeps["kill"]>((targetPid, signal) => {
      signal === "SIGTERM" && exited.add(targetPid);
      return true;
    });

    const result = stopHostGatewayProcesses(
      { run, kill, env: { USER: "tester" }, commandExists: () => true, log: vi.fn() },
      { stateDir },
    );

    expect(result.stopped).toEqual([pid]);
    expect(result.foreignUserPids).toEqual([]);
    expect(kill).toHaveBeenCalledWith(pid, "SIGTERM");
  });

  it("still stops a swept host gateway owned by the current user", () => {
    const exited = new Set<number>();
    const responses = new Map<string, RunResult | ((args: string[]) => RunResult)>([
      [PGREP_KEY, ok("9999044\n")],
      ...psResponses(9999044, { exited, uid: process.getuid?.() ?? 0 }),
    ]);
    const { run } = makeRun(responses);
    const kill = vi.fn<HostGatewayProcessDeps["kill"]>((pid, signal) => {
      signal === "SIGTERM" && exited.add(pid);
      return true;
    });

    const result = stopHostGatewayProcesses(
      {
        run,
        kill,
        env: { USER: "tester" },
        commandExists: () => true,
        log: vi.fn(),
      },
      { stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-")) },
    );

    expect(result.stopped).toEqual([9999044]);
    expect(result.foreignUserPids).toEqual([]);
  });

  it("skips pgrep sweep when explicit PIDs are passed (drift restart)", () => {
    // Use a PID above the Linux kernel pid_max default (4194304) so that the
    // production code's `/proc/<pid>/cmdline` probe always misses and the
    // mocked `ps -o args=` response wins. Without this guard a real process
    // happening to hold the chosen PID on a busy CI runner makes the
    // cmdline-matcher reject the candidate and the test flakes.
    const driftPid = 9999777;
    const exited = new Set<number>();
    const pgrepCalls: string[][] = [];
    const responses = new Map<string, RunResult | ((args: string[]) => RunResult)>([
      ...psResponses(driftPid, { exited }),
    ]);
    const { run } = makeRun(responses);
    // Wrap run so we can detect any pgrep invocation: pgrep MUST NOT run when
    // an explicit drift PID is supplied.
    const tracedRun: HostGatewayProcessDeps["run"] = (command, args) => {
      if (command === "pgrep") pgrepCalls.push(args);
      return run(command, args);
    };
    const kill = vi.fn<HostGatewayProcessDeps["kill"]>((pid, signal) => {
      if (signal === "SIGTERM") exited.add(pid);
      return true;
    });

    const result = stopHostGatewayProcesses(
      { run: tracedRun, kill, env: { USER: "tester" }, commandExists: () => true, log: vi.fn() },
      {
        pids: [driftPid],
        stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-")),
      },
    );

    expect(result.stopped).toEqual([driftPid]);
    expect(pgrepCalls).toEqual([]);
  });

  it("clears stale PID files and still scans for orphaned host gateways", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-host-gateway-"));
    const pidFile = path.join(stateDir, "openshell-gateway.pid");
    fs.writeFileSync(pidFile, "9999123\n");
    const exited = new Set<number>();
    const responses = new Map<string, RunResult | ((args: string[]) => RunResult)>([
      [PGREP_KEY, ok("9999456\n")],
      ...(psResponses(9999123, { exited: new Set() }).map(([key, value]) =>
        key === psStatusKey(9999123) ? [key, notFound()] : [key, value],
      ) as [string, RunResult | ((args: string[]) => RunResult)][]),
      ...psResponses(9999456, { exited }),
    ]);
    const { run } = makeRun(responses);
    const kill: HostGatewayProcessDeps["kill"] = (pid, signal) => {
      if (pid === 9999456 && signal === "SIGTERM") exited.add(pid);
      return true;
    };

    const result = stopHostGatewayProcesses(
      { run, kill, env: { USER: "tester" }, commandExists: () => true, log: vi.fn() },
      { stateDir },
    );

    expect(result.skippedDeadPids).toEqual([9999123]);
    expect(result.stopped).toEqual([9999456]);
    expect(fs.existsSync(pidFile)).toBe(false);
  });
});
