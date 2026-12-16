// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";

const runCapture = vi.fn<typeof import("../runner").runCapture>(() => "");

vi.mock("../runner", () => ({
  runCapture: (
    cmd: readonly string[],
    options?: Parameters<typeof import("../runner").runCapture>[1],
  ) => runCapture(cmd, options),
}));

vi.mock("../platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform")>()),
  isWsl: vi.fn(() => true),
}));

import {
  isWsl,
  parseWindowsNetstatListenerAddresses,
  parseWindowsTasklistPids,
  windowsProcessListensOnlyOnLoopback,
} from "../platform";
import { detectWindowsHostOllama } from "./windows-host-ollama";

describe("windowsProcessListensOnlyOnLoopback", () => {
  const probe = { processName: "ollama", port: 11434, timeoutMs: 5_000 };

  it("accepts only Ollama-owned IPv4 and IPv6 loopback listeners without relying on -State Listen", () => {
    const capture = vi.fn((_command: readonly string[]) => "PIDS:7312\r\n127.0.0.1\r\n::1\r\n");

    expect(windowsProcessListensOnlyOnLoopback(capture, probe)).toBe(true);
    const script = String(capture.mock.calls[0]?.[0]?.[4] ?? "");
    expect(script).not.toContain("-State Listen");
    expect(script).toContain("$_.RemotePort -eq 0");
    expect(capture).toHaveBeenCalledWith(
      [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        expect.stringMatching(
          /Get-Process 'ollama'.*Get-NetTCPConnection -LocalPort 11434.*\$processPids -contains \$_\.OwningProcess/,
        ),
      ],
      { ignoreError: true, timeout: 4_000 },
    );
  });

  it("falls back to tasklist and netstat when Get-NetTCPConnection returns empty", () => {
    const responses: Record<string, string> = {
      "powershell.exe": "",
      "tasklist.exe": '"ollama.exe","12580","Services","0","36,060 K"\r\n',
      "netstat.exe": [
        "  TCP    127.0.0.1:11434        0.0.0.0:0              侦听            12580",
        "  TCP    [::1]:11434            [::]:0                 侦听            12580",
        "  TCP    127.0.0.1:11434        127.0.0.1:58246        ESTABLISHED     12580",
        "  TCP    0.0.0.0:11434          0.0.0.0:0              LISTENING       99999",
      ].join("\r\n"),
    };
    const capture = vi.fn((command: readonly string[]) => responses[command[0]] ?? "");

    let clockMs = 1_000;
    expect(windowsProcessListensOnlyOnLoopback(capture, { ...probe, nowMs: () => clockMs })).toBe(
      true,
    );
    expect(capture).toHaveBeenNthCalledWith(
      2,
      ["tasklist.exe", "/FI", "IMAGENAME eq ollama.exe", "/FO", "CSV", "/NH"],
      { ignoreError: true, timeout: 5_000 },
    );
    expect(capture).toHaveBeenNthCalledWith(3, ["netstat.exe", "-ano"], {
      ignoreError: true,
      timeout: 5_000,
    });
  });

  it("shares the probe deadline across slow PowerShell, tasklist, and netstat commands", () => {
    let clockMs = 10_000;
    const stepDurationsMs: Record<string, number> = {
      "powershell.exe": 3_800,
      "tasklist.exe": 250,
      "netstat.exe": 100,
    };
    const responses: Record<string, string> = {
      "powershell.exe": "",
      "tasklist.exe": '"ollama.exe","12580","Services","0","36,060 K"\r\n',
      "netstat.exe":
        "  TCP    127.0.0.1:11434        0.0.0.0:0              LISTENING       12580\r\n",
    };
    const capture = vi.fn(
      (command: readonly string[], _options?: { ignoreError?: boolean; timeout?: number }) => {
        clockMs += stepDurationsMs[command[0]] ?? 0;
        return responses[command[0]] ?? "";
      },
    );

    expect(windowsProcessListensOnlyOnLoopback(capture, { ...probe, nowMs: () => clockMs })).toBe(
      true,
    );
    expect(capture.mock.calls.map(([command, options]) => [command[0], options?.timeout])).toEqual([
      ["powershell.exe", 4_000],
      ["tasklist.exe", 1_200],
      ["netstat.exe", 950],
    ]);
  });

  it("skips the fallback when a slow primary PowerShell probe exhausts the shared deadline", () => {
    let clockMs = 10_000;
    const capture = vi.fn(() => {
      clockMs += 5_000;
      return "";
    });

    expect(windowsProcessListensOnlyOnLoopback(capture, { ...probe, nowMs: () => clockMs })).toBe(
      false,
    );
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("skips netstat when tasklist exhausts the remaining shared probe deadline", () => {
    let clockMs = 10_000;
    const stepDurationsMs: Record<string, number> = {
      "powershell.exe": 3_500,
      "tasklist.exe": 1_500,
    };
    const responses: Record<string, string> = {
      "tasklist.exe": '"ollama.exe","12580","Services","0","36,060 K"\r\n',
    };
    const capture = vi.fn(
      (command: readonly string[], _options?: { ignoreError?: boolean; timeout?: number }) => {
        clockMs += stepDurationsMs[command[0]] ?? 0;
        return responses[command[0]] ?? "";
      },
    );

    expect(windowsProcessListensOnlyOnLoopback(capture, { ...probe, nowMs: () => clockMs })).toBe(
      false,
    );
    expect(capture.mock.calls.map(([command, options]) => [command[0], options?.timeout])).toEqual([
      ["powershell.exe", 4_000],
      ["tasklist.exe", 1_500],
    ]);
  });

  it.each([
    "  TCP    0.0.0.0:11434          0.0.0.0:0              LISTENING       12580",
    "  TCP    [::]:11434             [::]:0                 LISTENING       12580",
    "  TCP    127.0.0.1:11434        0.0.0.0:0              LISTENING       12580\r\n  TCP    0.0.0.0:11434          0.0.0.0:0              LISTENING       12580",
    "  TCP    192.168.1.10:11434     0.0.0.0:0              LISTENING       12580",
  ])("rejects non-loopback listeners reported by the netstat fallback: %j", (netstatOutput) => {
    const responses: Record<string, string> = {
      "tasklist.exe": '"ollama.exe","12580","Services","0","36,060 K"\r\n',
      "netstat.exe": netstatOutput,
    };
    const capture = vi.fn((command: readonly string[]) => responses[command[0]] ?? "");

    expect(windowsProcessListensOnlyOnLoopback(capture, probe)).toBe(false);
  });

  it("does not run netstat fallback when PowerShell already reported a wildcard listener", () => {
    const capture = vi.fn(() => "0.0.0.0\r\n");

    expect(windowsProcessListensOnlyOnLoopback(capture, probe)).toBe(false);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("skips netstat when tasklist reports no matching Ollama process", () => {
    const responses: Record<string, string> = {
      "tasklist.exe": "INFO: No tasks are running which match the specified criteria.",
    };
    const capture = vi.fn((command: readonly string[]) => responses[command[0]] ?? "");

    expect(windowsProcessListensOnlyOnLoopback(capture, probe)).toBe(false);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it("parses tasklist PIDs and netstat listeners strictly by image name, port, and PID", () => {
    const pids = parseWindowsTasklistPids(
      '"ollama app.exe","100","Console","1","10,000 K"\r\n"ollama.exe","200","Services","0","20,000 K"\r\n',
      "ollama.exe",
    );
    expect([...pids]).toEqual([200]);
    expect(
      parseWindowsNetstatListenerAddresses(
        [
          "  TCP    127.0.0.1:11434        0.0.0.0:0              LISTENING       200",
          "  TCP    127.0.0.1:11435        0.0.0.0:0              LISTENING       200",
          "  TCP    127.0.0.1:11434        127.0.0.1:50000        FIN_WAIT_1      200",
          "  TCP    127.0.0.1:11434        0.0.0.0:0              LISTENING       100",
        ].join("\n"),
        11434,
        pids,
      ),
    ).toEqual(["127.0.0.1"]);
  });

  it("retries netstat fallback within the deadline when TIME_WAIT omits the listener row transiently", () => {
    let clockMs = 10_000;
    let netstatCalls = 0;
    const sleeps: number[] = [];
    const netstatResponses = [
      "  TCP    127.0.0.1:11434        127.0.0.1:58246        TIME_WAIT       0\r\n",
      "  TCP    127.0.0.1:11434        0.0.0.0:0              CLOSED          7312\r\n",
    ];
    const capture = vi.fn((command: readonly string[]) => {
      clockMs += 100;
      return command[0] === "tasklist.exe"
        ? '"ollama.exe","7312","Services","0","36,060 K"\r\n'
        : command[0] === "netstat.exe"
          ? (netstatResponses[netstatCalls++] ?? "")
          : "";
    });

    expect(
      windowsProcessListensOnlyOnLoopback(capture, {
        ...probe,
        nowMs: () => clockMs,
        sleepMs: (ms) => {
          sleeps.push(ms);
          clockMs += ms;
        },
      }),
    ).toBe(true);
    expect(netstatCalls).toBe(2);
    expect(sleeps).toEqual([100]);
  });

  it("does not retry netstat after observing a non-loopback listener", () => {
    let netstatCalls = 0;
    const sleepMs = vi.fn();
    const capture = vi.fn((command: readonly string[]) => {
      const responses: Record<string, () => string> = {
        "tasklist.exe": () => '"ollama.exe","7312","Services","0","36,060 K"\r\n',
        "netstat.exe": () => {
          netstatCalls += 1;
          return "  TCP    0.0.0.0:11434          0.0.0.0:0              LISTENING       7312\r\n";
        },
      };
      return responses[command[0]]?.() ?? "";
    });

    expect(windowsProcessListensOnlyOnLoopback(capture, { ...probe, sleepMs })).toBe(false);
    expect(netstatCalls).toBe(1);
    expect(sleepMs).not.toHaveBeenCalled();
  });

  it.each(["0.0.0.0", "192.168.1.10", "127.0.0.1\n0.0.0.0", ""])(
    "rejects unsafe or absent Windows listener output: %j",
    (addresses) => {
      expect(windowsProcessListensOnlyOnLoopback(() => addresses, probe)).toBe(false);
    },
  );

  it.each([
    { processName: "", port: 11434, timeoutMs: 5_000 },
    { processName: "ollama", port: 0, timeoutMs: 5_000 },
    { processName: "ollama", port: 65_536, timeoutMs: 5_000 },
    { processName: "ollama", port: 1.5, timeoutMs: 5_000 },
    { processName: "ollama", port: 11434, timeoutMs: 0 },
    { processName: "ollama", port: 11434, timeoutMs: -1 },
    { processName: "ollama", port: 11434, timeoutMs: Number.NaN },
  ])("rejects a malformed Windows listener probe: %j", (invalidProbe) => {
    const capture = vi.fn(() => "127.0.0.1");

    expect(windowsProcessListensOnlyOnLoopback(capture, invalidProbe)).toBe(false);
    expect(capture).not.toHaveBeenCalled();
  });
});

describe("detectWindowsHostOllama", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.mocked(isWsl).mockReturnValue(true);
  });

  it("detects installed-but-not-running Ollama via known install path (#4066)", () => {
    const knownPath = "C:\\Users\\tester\\AppData\\Local\\Programs\\Ollama\\ollama.exe";
    runCapture.mockImplementation((command: readonly string[]) => {
      const cmd = command.join(" ");
      if (cmd.includes("Get-Command ollama.exe")) return "";
      if (cmd.includes("Get-Process ollama") && cmd.includes("Path")) return "";
      if (cmd.includes("Get-Process ollama") && cmd.includes("Id")) return "";
      if (cmd.includes("Test-Path -LiteralPath")) return knownPath;
      if (cmd.includes("Get-NetTCPConnection")) return "";
      return "";
    });

    expect(detectWindowsHostOllama()).toEqual({
      installed: true,
      installedPath: knownPath,
      loopbackOnly: false,
      loopbackObservation: { status: "failed", pids: [] },
    });
  });

  it("returns uninstalled when not on WSL", () => {
    vi.mocked(isWsl).mockReturnValue(false);

    expect(detectWindowsHostOllama()).toEqual({
      installed: false,
      installedPath: "",
      loopbackOnly: false,
    });
    expect(runCapture).not.toHaveBeenCalled();
  });

  it("returns absent state when Windows-host probes do not respond (#9604)", () => {
    runCapture.mockImplementation(() => "");

    expect(detectWindowsHostOllama({ isWsl: () => true, runCapture })).toEqual({
      installed: false,
      installedPath: "",
      loopbackOnly: false,
    });
    expect(runCapture).toHaveBeenCalledTimes(3);
    expect(runCapture.mock.calls.map(([, options]) => options)).toEqual([
      { ignoreError: true, timeout: 5_000 },
      { ignoreError: true, timeout: 5_000 },
      { ignoreError: true, timeout: 5_000 },
    ]);
  });

  it("continues when the Windows-host port probe does not respond (#9604)", () => {
    const installedPath = "C:\\Users\\tester\\AppData\\Local\\Programs\\Ollama\\ollama.exe";
    const outputs = [installedPath, "", ""];
    runCapture.mockImplementation(() => outputs.shift() ?? "");

    expect(detectWindowsHostOllama()).toEqual({
      installed: true,
      installedPath,
      loopbackOnly: false,
      loopbackObservation: { status: "failed", pids: [] },
    });
    expect(runCapture).toHaveBeenCalledTimes(3);
    expect(runCapture.mock.calls[0]?.[1]).toEqual({ ignoreError: true, timeout: 5_000 });
    expect(runCapture.mock.calls[1]?.[1]).toEqual({ ignoreError: true, timeout: 4_000 });
    const fallbackOptions = runCapture.mock.calls[2]?.[1];
    expect(fallbackOptions?.ignoreError).toBe(true);
    expect(fallbackOptions?.timeout).toBeGreaterThan(0);
    expect(fallbackOptions?.timeout).toBeLessThanOrEqual(5_000);
  });

  it("accepts only loopback listeners owned by an Ollama process", () => {
    const installedPath = "C:\\Users\\tester\\AppData\\Local\\Programs\\Ollama\\ollama.exe";
    runCapture.mockImplementation((command) => {
      const script = command.join(" ");
      return script.includes("Get-Command ollama.exe")
        ? installedPath
        : script.includes("Get-NetTCPConnection")
          ? "127.0.0.1\n::1"
          : "";
    });

    expect(detectWindowsHostOllama()).toEqual({
      installed: true,
      installedPath,
      loopbackOnly: true,
      loopbackObservation: { status: "loopback", pids: [] },
    });
    const listenerCommand = runCapture.mock.calls.find(([command]) =>
      command.join(" ").includes("Get-NetTCPConnection"),
    )?.[0];
    expect(listenerCommand).toEqual(
      expect.arrayContaining([expect.stringContaining("$processPids -contains $_.OwningProcess")]),
    );
  });

  it.each(["127.0.0.1\n192.168.1.10", "127.0.0.1\n203.0.113.10"])(
    "rejects an Ollama listener set that includes a non-loopback address: %j",
    (listenerAddresses) => {
      const installedPath = "C:\\Ollama\\ollama.exe";
      runCapture.mockImplementation((command) => {
        const script = command.join(" ");
        return script.includes("Get-Command ollama.exe")
          ? installedPath
          : script.includes("Get-NetTCPConnection")
            ? listenerAddresses
            : "";
      });

      expect(detectWindowsHostOllama().loopbackOnly).toBe(false);
    },
  );

  it("rejects a loopback listener that is not owned by an Ollama process", () => {
    const installedPath = "C:\\Ollama\\ollama.exe";
    runCapture.mockImplementation((command) => {
      const script = command.join(" ");
      return script.includes("Get-Command ollama.exe") ? installedPath : "";
    });

    expect(detectWindowsHostOllama().loopbackOnly).toBe(false);
  });
});
