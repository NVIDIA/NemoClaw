// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";
import {
  assertExitCode,
  assertExitZero,
  StateClient,
  shellQuote,
  trustedProviderEndpoint,
} from "../fixtures/clients/index.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";

describe("E2E fixture client value contracts", () => {
  it("provider endpoint rejects unsafe schemes, hosts, and userinfo", () => {
    expect(() => trustedProviderEndpoint("file:///etc/passwd")).toThrow(/protocol/);
    expect(() => trustedProviderEndpoint("http://example.com/health")).toThrow(/loopback/);
    expect(() => trustedProviderEndpoint("https://api.example.test/models")).toThrow(
      /allowedHosts/,
    );
    expect(() => trustedProviderEndpoint("http://169.254.169.254/latest/meta-data")).toThrow(
      /blocked/,
    );
    expect(() => trustedProviderEndpoint("https://token@example.com/models")).toThrow(
      /credentials/,
    );
    expect(() =>
      trustedProviderEndpoint("https://api.example.test/models", {
        allowedHosts: ["api.other.test"],
      }),
    ).toThrow(/not allowed/);
    expect(() =>
      trustedProviderEndpoint("https://10.0.0.1/models", {
        allowedHosts: ["10.0.0.1"],
      }),
    ).toThrow(/private or link-local/);
    expect(() =>
      trustedProviderEndpoint("https://[fd00::1]/models", {
        allowedHosts: ["fd00::1"],
      }),
    ).toThrow(/private or link-local/);
  });

  it("provider endpoint allows loopback HTTP, including IPv6 loopback", () => {
    expect(trustedProviderEndpoint("http://127.0.0.1:8080/health").url).toBe(
      "http://127.0.0.1:8080/health",
    );
    expect(trustedProviderEndpoint("http://[::1]:8080/health").url).toBe(
      "http://[::1]:8080/health",
    );
  });

  it("provider endpoint validation rejects metadata SSRF targets before reachability probes", () => {
    expect(() => trustedProviderEndpoint("http://169.254.169.254/latest/meta-data")).toThrow(
      /private or link-local|blocked/,
    );
    expect(() =>
      trustedProviderEndpoint("https://metadata.google.internal/computeMetadata/v1"),
    ).toThrow(/blocked/);
  });

  it("exit assertions report unexpected and signaled command results", () => {
    const result: ShellProbeResult = {
      command: ["cmd"],
      exitCode: 7,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      artifacts: { stdout: "", stderr: "", result: "" },
    };

    expect(() => assertExitZero(result, "cmd")).toThrow("cmd failed: exit=7");
    expect(() => assertExitZero({ ...result, exitCode: null, signal: "SIGTERM" }, "cmd")).toThrow(
      "cmd failed: signal=SIGTERM",
    );
    expect(() => assertExitCode(result, 7, "cmd")).not.toThrow();
    expect(() => assertExitCode(result, 1, "cmd")).toThrow("cmd expected exit=1, got exit=7");
  });

  it("assertExitZero accepts lightweight command results and retains both output streams", () => {
    const result = {
      exitCode: 2,
      stdout: "standard output",
      stderr: "standard error",
    };

    expect(() => assertExitZero(result, "lightweight command")).toThrow(
      "lightweight command failed: standard output\nstandard error",
    );
  });

  it("exports the shared shell quoting helper", () => {
    expect(shellQuote("can't run; rm -rf /")).toBe("'can'\\''t run; rm -rf /'");
  });

  it("state client reads text and JSON files", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-e2e-state-"));
    try {
      const file = path.join(tmp, "state.json");
      fs.writeFileSync(file, JSON.stringify({ sandbox: "assistant" }), "utf8");
      const state = new StateClient();

      await expect(state.exists(file)).resolves.toBe(true);
      await expect(state.exists(path.join(tmp, "missing.json"))).resolves.toBe(false);
      await expect(state.readJson(file)).resolves.toEqual({
        sandbox: "assistant",
      });
      await expect(state.exists(`bad${"\0"}path`)).rejects.toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
