// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { StdioOptions } from "node:child_process";
import childProcess, { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { redact, run, runCapture, runCaptureEx, shellQuote } from "../../src/lib/runner";
import { V0113_INSTALLER_CHECKSUM_MANIFESTS } from "../helpers/openshell-release-fixtures";
import { prepareInstallerBin } from "../support/openshell-installed-version";

const require = createRequire(import.meta.url);
const runnerPath = path.join(import.meta.dirname, "..", "..", "src", "lib", "runner.ts");
const platformPath = path.join(import.meta.dirname, "..", "..", "src", "lib", "platform.ts");

type SpawnCallOptions = {
  stdio?: StdioOptions;
  shell?: boolean;
  env?: Record<string, string | undefined>;
};

type SpawnCall = [command: string, args?: readonly string[], options?: SpawnCallOptions];
type RedactedRunnerError = Error & {
  cmd?: string;
  output?: string[];
};

function captureSpawnCall(
  calls: SpawnCall[],
  result: { status: number; stdout: string; stderr: string },
) {
  return (command: string, args?: readonly string[], options?: SpawnCallOptions) => {
    calls.push([command, args, options]);
    return result;
  };
}

function requireCall(calls: SpawnCall[], index: number): SpawnCall {
  const call = calls[index];
  expect(call).toBeDefined();
  if (!call) {
    throw new Error(`Expected spawnSync call ${index}`);
  }
  return call;
}

/**
 * Authority detection probes Docker before the runner serves any caller: it
 * reads the daemon banner, and resolves an ambient `DOCKER_CONTEXT` to the
 * endpoint that context names (#11719). Neither is a runner command.
 */
function withoutDockerAuthorityProbe(calls: SpawnCall[]): SpawnCall[] {
  return calls.filter(([command, args]) => {
    const isVersionProbe =
      args?.[0] === "version" && args?.[1] === "--format" && args?.[2] === "{{json .}}";
    const isContextProbe = args?.[0] === "context" && args?.[1] === "inspect";
    return command !== "docker" || !(isVersionProbe || isContextProbe);
  });
}

describe("runner helpers", () => {
  it("does not probe Docker or change Docker selectors when Podman is selected", () => {
    const platform = require(platformPath);
    const detect = vi.spyOn(platform, "detectDockerHost").mockReturnValue({
      dockerHost: "unix:///unselected-docker.sock",
      source: "context",
      socketPath: null,
    });
    try {
      vi.stubEnv("NEMOCLAW_GATEWAY_RUNTIME", "podman");
      vi.stubEnv("DOCKER_CONTEXT", "unselected-context");
      vi.stubEnv("DOCKER_HOST", undefined);
      delete require.cache[require.resolve(runnerPath)];
      require(runnerPath);
      expect(detect).not.toHaveBeenCalled();
      expect(process.env.DOCKER_CONTEXT).toBe("unselected-context");
      expect(process.env.DOCKER_HOST).toBeUndefined();
    } finally {
      detect.mockRestore();
      vi.unstubAllEnvs();
      delete require.cache[require.resolve(runnerPath)];
    }
  });

  it("does not let child commands consume installer stdin", () => {
    const script = `
      const { runShell } = require(${JSON.stringify(runnerPath)});
      process.stdin.setEncoding("utf8");
      runShell("cat >/dev/null || true");
      process.stdin.once("data", (chunk) => {
        process.stdout.write(chunk);
      });
    `;

    const result = spawnSync("node", ["-e", script], {
      cwd: path.join(import.meta.dirname, "..", ".."),
      encoding: "utf-8",
      input: "preserved-answer\n",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("preserved-answer\n");
  });

  it("uses inherited stdio for interactive commands only", () => {
    const calls: SpawnCall[] = [];
    const originalSpawnSync = childProcess.spawnSync;
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = captureSpawnCall(calls, {
      status: 0,
      stdout: "",
      stderr: "",
    });

    try {
      delete require.cache[require.resolve(runnerPath)];
      const { run, runInteractive } = require(runnerPath);
      // Start command recording after the runner's authority initialization.
      calls.length = 0;
      run(["echo", "noninteractive"]);
      runInteractive(["echo", "interactive"]);
    } finally {
      childProcess.spawnSync = originalSpawnSync;
      delete require.cache[require.resolve(runnerPath)];
    }

    const runnerCalls = withoutDockerAuthorityProbe(calls);
    expect(runnerCalls).toHaveLength(2);
    const firstCall = requireCall(runnerCalls, 0);
    const secondCall = requireCall(runnerCalls, 1);
    expect(firstCall[2]?.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(secondCall[2]?.stdio).toEqual(["inherit", "pipe", "pipe"]);
  });
  it("runs argv-style commands without going through bash -c", () => {
    const calls: SpawnCall[] = [];
    const originalSpawnSync = childProcess.spawnSync;
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = captureSpawnCall(calls, {
      status: 0,
      stdout: "",
      stderr: "",
    });

    try {
      delete require.cache[require.resolve(runnerPath)];
      const { runFile } = require(runnerPath);
      calls.length = 0;
      runFile("bash", ["/tmp/setup.sh", "safe;name", "$(id)"]);
    } finally {
      childProcess.spawnSync = originalSpawnSync;
      delete require.cache[require.resolve(runnerPath)];
    }

    const runnerCalls = withoutDockerAuthorityProbe(calls);
    expect(runnerCalls).toHaveLength(1);
    const firstCall = requireCall(runnerCalls, 0);
    expect(firstCall[0]).toBe("bash");
    expect(firstCall[1]).toEqual(["/tmp/setup.sh", "safe;name", "$(id)"]);
    expect(firstCall[2]?.shell).toBe(false);
    expect(firstCall[2]?.stdio).toEqual(["ignore", "pipe", "pipe"]);
  });

  it("rejects opts.shell for argv-style commands", () => {
    const { runFile } = require(runnerPath);
    expect(() => runFile("bash", ["/tmp/setup.sh"], { shell: true })).toThrow(
      /runFile does not allow opts\.shell=true/,
    );
  });

  it("honors suppressOutput for argv-style commands", () => {
    const originalSpawnSync = childProcess.spawnSync;
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = () => ({
      status: 0,
      stdout: "safe stdout\n",
      stderr: "safe stderr\n",
    });

    try {
      delete require.cache[require.resolve(runnerPath)];
      const { runFile } = require(runnerPath);
      runFile("bash", ["/tmp/setup.sh"], { suppressOutput: true });
    } finally {
      childProcess.spawnSync = originalSpawnSync;
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      delete require.cache[require.resolve(runnerPath)];
    }

    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(stderrSpy).not.toHaveBeenCalled();
  });
});

describe("runner env merging", () => {
  it("uses only the explicit environment when replaceEnv is true", () => {
    const inheritedName = "OPENSHELL_RUNNER_REPLACE_ENV_LEAK";
    const selectedName = "OPENSHELL_RUNNER_REPLACE_ENV_SELECTED";
    const command = [
      process.execPath,
      "-e",
      `process.stdout.write(JSON.stringify({ inherited: process.env.${inheritedName} ?? null, selected: process.env.${selectedName} ?? null }))`,
    ];
    const selectedEnv = { [selectedName]: "selected-value" };

    try {
      vi.stubEnv(inheritedName, "ambient-value");
      const runResult = run(command, {
        env: selectedEnv,
        replaceEnv: true,
        suppressOutput: true,
      });
      const captureOutput = runCapture(command, {
        env: selectedEnv,
        replaceEnv: true,
      });
      const captureExOutput = runCaptureEx(command, {
        env: selectedEnv,
        replaceEnv: true,
      });

      const expected = { inherited: null, selected: "selected-value" };
      expect(JSON.parse(String(runResult.stdout))).toEqual(expected);
      expect(JSON.parse(captureOutput)).toEqual(expected);
      expect(JSON.parse(captureExOutput.stdout)).toEqual(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("clears a named context when initialization selects a socket fallback (#8816)", () => {
    const platform = require(platformPath);
    const detectDockerHostSpy = vi.spyOn(platform, "detectDockerHost").mockReturnValue({
      dockerHost: "unix:///selected-fallback.sock",
      source: "socket",
      socketPath: "/selected-fallback.sock",
    });
    let initializedContext: string | undefined;
    let initializedHost: string | undefined;

    try {
      vi.stubEnv("DOCKER_CONTEXT", "unreachable-context");
      vi.stubEnv("DOCKER_HOST", undefined);
      delete require.cache[require.resolve(runnerPath)];
      require(runnerPath);
      initializedContext = process.env.DOCKER_CONTEXT;
      initializedHost = process.env.DOCKER_HOST;
    } finally {
      detectDockerHostSpy.mockRestore();
      vi.unstubAllEnvs();
      delete require.cache[require.resolve(runnerPath)];
    }

    expect(initializedHost).toBe("unix:///selected-fallback.sock");
    expect(initializedContext).toBeUndefined();
  });

  it("clears a named context when initialization selects an explicit Docker host (#8816)", () => {
    const platform = require(platformPath);
    const detectDockerHostSpy = vi.spyOn(platform, "detectDockerHost").mockReturnValue({
      dockerHost: "unix:///explicit.sock",
      source: "env",
      socketPath: null,
    });
    let initializedContext: string | undefined;
    let initializedHost: string | undefined;

    try {
      vi.stubEnv("DOCKER_CONTEXT", "ambient-context");
      vi.stubEnv("DOCKER_HOST", "unix:///explicit.sock");
      delete require.cache[require.resolve(runnerPath)];
      require(runnerPath);
      initializedContext = process.env.DOCKER_CONTEXT;
      initializedHost = process.env.DOCKER_HOST;
    } finally {
      detectDockerHostSpy.mockRestore();
      vi.unstubAllEnvs();
      delete require.cache[require.resolve(runnerPath)];
    }

    expect(initializedHost).toBe("unix:///explicit.sock");
    expect(initializedContext).toBeUndefined();
  });

  it("carries a resolved context host and its Docker config into Docker children (#11719)", () => {
    const calls: SpawnCall[] = [];
    const originalSpawnSync = childProcess.spawnSync;
    const platform = require(platformPath);
    const detectDockerHostSpy = vi.spyOn(platform, "detectDockerHost").mockReturnValue({
      dockerHost: "unix:///context.sock",
      source: "context",
      socketPath: null,
    });
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = captureSpawnCall(calls, {
      status: 0,
      stdout: "",
      stderr: "",
    });

    try {
      vi.stubEnv("DOCKER_CONTEXT", "selected-context");
      vi.stubEnv("DOCKER_CONFIG", "/tmp/context-docker-config");
      vi.stubEnv("DOCKER_HOST", undefined);
      delete require.cache[require.resolve(runnerPath)];
      const { run } = require(runnerPath);
      run(["docker", "ps"]);
    } finally {
      detectDockerHostSpy.mockRestore();
      vi.unstubAllEnvs();
      childProcess.spawnSync = originalSpawnSync;
      delete require.cache[require.resolve(runnerPath)];
    }

    const dockerEnv = requireCall(withoutDockerAuthorityProbe(calls), 0)[2]?.env;
    expect(dockerEnv).toMatchObject({
      DOCKER_HOST: "unix:///context.sock",
      DOCKER_CONFIG: "/tmp/context-docker-config",
    });
    expect(dockerEnv?.DOCKER_CONTEXT).toBeUndefined();
  });

  it("keeps the production DOCKER_HOST authoritative when both selectors are set (#12223)", () => {
    const calls: SpawnCall[] = [];
    const originalSpawnSync = childProcess.spawnSync;
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = (
      command: string,
      args?: readonly string[],
      options?: SpawnCallOptions,
    ) => {
      calls.push([command, args, options]);
      const isContextInspect =
        command === "docker" && args?.[0] === "context" && args?.[1] === "inspect";
      return {
        status: 0,
        stdout: isContextInspect ? "unix:///context.sock\n" : "",
        stderr: "",
      };
    };

    try {
      vi.stubEnv("DOCKER_CONTEXT", "selected-context");
      vi.stubEnv("DOCKER_CONFIG", "/tmp/context-docker-config");
      vi.stubEnv("DOCKER_HOST", "unix:///explicit-host.sock");
      delete require.cache[require.resolve(runnerPath)];
      const { run } = require(runnerPath);
      run(["docker", "ps"]);
    } finally {
      vi.unstubAllEnvs();
      childProcess.spawnSync = originalSpawnSync;
      delete require.cache[require.resolve(runnerPath)];
    }

    const inspectCall = calls.find(
      ([command, args]) =>
        command === "docker" && args?.[0] === "context" && args?.[1] === "inspect",
    );
    expect(inspectCall).toBeUndefined();

    const dockerEnv = calls.find(
      ([command, args]) => command === "docker" && args?.[0] === "ps",
    )?.[2]?.env;
    expect(dockerEnv).toMatchObject({
      DOCKER_HOST: "unix:///explicit-host.sock",
      DOCKER_CONFIG: "/tmp/context-docker-config",
    });
    expect(dockerEnv?.DOCKER_CONTEXT).toBeUndefined();
  });

  it("keeps an ambient Docker host authoritative when both selectors appear after initialization (#12223)", () => {
    const calls: SpawnCall[] = [];
    const originalSpawnSync = childProcess.spawnSync;
    const platform = require(platformPath);
    const detectDockerHostSpy = vi.spyOn(platform, "detectDockerHost").mockReturnValue(null);
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = captureSpawnCall(calls, {
      status: 0,
      stdout: "",
      stderr: "",
    });

    try {
      vi.stubEnv("DOCKER_CONTEXT", undefined);
      vi.stubEnv("DOCKER_CONFIG", "/tmp/context-docker-config");
      vi.stubEnv("DOCKER_HOST", undefined);
      delete require.cache[require.resolve(runnerPath)];
      const { run } = require(runnerPath);
      vi.stubEnv("DOCKER_CONTEXT", "unresolved-context");
      vi.stubEnv("DOCKER_HOST", "unix:///selected-host.sock");
      run(["docker", "ps"]);
    } finally {
      detectDockerHostSpy.mockRestore();
      vi.unstubAllEnvs();
      childProcess.spawnSync = originalSpawnSync;
      delete require.cache[require.resolve(runnerPath)];
    }

    const dockerEnv = requireCall(withoutDockerAuthorityProbe(calls), 0)[2]?.env;
    expect(dockerEnv).toMatchObject({
      DOCKER_HOST: "unix:///selected-host.sock",
      DOCKER_CONFIG: "/tmp/context-docker-config",
    });
    expect(dockerEnv?.DOCKER_CONTEXT).toBeUndefined();
  });

  it("preserves Docker context and config only for Docker subprocesses (#8816)", () => {
    const calls: SpawnCall[] = [];
    const originalSpawnSync = childProcess.spawnSync;
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = captureSpawnCall(calls, {
      status: 0,
      stdout: "",
      stderr: "",
    });

    try {
      vi.stubEnv("DOCKER_CONTEXT", "healthy-context");
      vi.stubEnv("DOCKER_CONFIG", "/tmp/docker-config");
      vi.stubEnv("DOCKER_HOST", undefined);
      vi.stubEnv("HTTP_PROXY", "http://proxy.example");
      vi.stubEnv("NO_PROXY", "internal.example");
      vi.stubEnv("NVIDIA_INFERENCE_API_KEY", "test-secret-must-not-cross-runner-boundary");
      delete require.cache[require.resolve(runnerPath)];
      const { run } = require(runnerPath);
      run(["docker", "ps"]);
      run(["echo", "test"]);
      vi.stubEnv("DOCKER_CONTEXT", undefined);
      run(["docker", "info"]);
    } finally {
      vi.unstubAllEnvs();
      childProcess.spawnSync = originalSpawnSync;
      delete require.cache[require.resolve(runnerPath)];
    }

    const runnerCalls = withoutDockerAuthorityProbe(calls);
    expect(runnerCalls).toHaveLength(3);
    const dockerEnv = requireCall(runnerCalls, 0)[2]?.env;
    const nonDockerEnv = requireCall(runnerCalls, 1)[2]?.env;
    const configSelectedDockerEnv = requireCall(runnerCalls, 2)[2]?.env;
    expect(dockerEnv?.DOCKER_CONTEXT).toBe("healthy-context");
    expect(dockerEnv?.DOCKER_CONFIG).toBe("/tmp/docker-config");
    expect(dockerEnv?.NO_PROXY).toContain("internal.example");
    expect(dockerEnv?.NO_PROXY).toContain("localhost");
    expect(dockerEnv?.NVIDIA_INFERENCE_API_KEY).toBeUndefined();
    expect(nonDockerEnv?.DOCKER_CONTEXT).toBeUndefined();
    expect(nonDockerEnv?.DOCKER_CONFIG).toBeUndefined();
    expect(nonDockerEnv?.NVIDIA_INFERENCE_API_KEY).toBeUndefined();
    expect(configSelectedDockerEnv?.DOCKER_CONTEXT).toBeUndefined();
    expect(configSelectedDockerEnv?.DOCKER_CONFIG).toBe("/tmp/docker-config");
  });

  it("keeps explicit and ambient host overrides authoritative over ambient context (#12223)", () => {
    const calls: SpawnCall[] = [];
    const originalSpawnSync = childProcess.spawnSync;
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = captureSpawnCall(calls, {
      status: 0,
      stdout: "",
      stderr: "",
    });

    try {
      vi.stubEnv("DOCKER_CONTEXT", "ambient-context");
      vi.stubEnv("DOCKER_CONFIG", "/tmp/ambient-docker-config");
      vi.stubEnv("DOCKER_HOST", undefined);
      delete require.cache[require.resolve(runnerPath)];
      const { run } = require(runnerPath);
      run(["docker", "ps"], {
        env: {
          DOCKER_HOST: "unix:///explicit.sock",
          DOCKER_CONFIG: "/tmp/explicit-docker-config",
        },
      });
      vi.stubEnv("DOCKER_CONTEXT", "ambient-context");
      vi.stubEnv("DOCKER_HOST", "unix:///selected-fallback.sock");
      run(["docker", "ps"]);
    } finally {
      vi.unstubAllEnvs();
      childProcess.spawnSync = originalSpawnSync;
      delete require.cache[require.resolve(runnerPath)];
    }

    const runnerCalls = withoutDockerAuthorityProbe(calls);
    expect(runnerCalls).toHaveLength(2);
    expect(requireCall(runnerCalls, 0)[2]?.env).toMatchObject({
      DOCKER_HOST: "unix:///explicit.sock",
      DOCKER_CONFIG: "/tmp/explicit-docker-config",
    });
    expect(requireCall(runnerCalls, 0)[2]?.env?.DOCKER_CONTEXT).toBeUndefined();
    expect(requireCall(runnerCalls, 1)[2]?.env).toMatchObject({
      DOCKER_HOST: "unix:///selected-fallback.sock",
      DOCKER_CONFIG: "/tmp/ambient-docker-config",
    });
    expect(requireCall(runnerCalls, 1)[2]?.env?.DOCKER_CONTEXT).toBeUndefined();
  });

  it("preserves process env when opts.env is provided to runCapture", () => {
    const originalGateway = process.env.OPENSHELL_GATEWAY;
    process.env.OPENSHELL_GATEWAY = "nemoclaw";
    try {
      const output = runCapture(
        ["sh", "-c", 'printf "%s %s" "$OPENSHELL_GATEWAY" "$OPENAI_API_KEY"'],
        {
          env: { OPENAI_API_KEY: "sk-TEST-NOT-A-REAL-SECRET" },
        },
      );
      expect(output).toBe("nemoclaw sk-TEST-NOT-A-REAL-SECRET");
    } finally {
      if (originalGateway === undefined) {
        delete process.env.OPENSHELL_GATEWAY;
      } else {
        process.env.OPENSHELL_GATEWAY = originalGateway;
      }
    }
  });

  it("preserves process env when opts.env is provided to run", () => {
    const calls: SpawnCall[] = [];
    const originalSpawnSync = childProcess.spawnSync;
    const originalPath = process.env.PATH;
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = captureSpawnCall(calls, {
      status: 0,
      stdout: "",
      stderr: "",
    });

    try {
      delete require.cache[require.resolve(runnerPath)];
      const { run } = require(runnerPath);
      calls.length = 0;
      process.env.PATH = "/usr/local/bin:/usr/bin";
      run(["echo", "test"], {
        env: {
          OPENSHELL_CLUSTER_IMAGE: "ghcr.io/nvidia/openshell/cluster:0.0.12",
        },
      });
    } finally {
      if (originalPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = originalPath;
      }
      childProcess.spawnSync = originalSpawnSync;
      delete require.cache[require.resolve(runnerPath)];
    }

    const runnerCalls = withoutDockerAuthorityProbe(calls);
    expect(runnerCalls).toHaveLength(1);
    const firstCall = requireCall(runnerCalls, 0);
    expect(firstCall[2]?.env?.OPENSHELL_CLUSTER_IMAGE).toBe(
      "ghcr.io/nvidia/openshell/cluster:0.0.12",
    );
    expect(firstCall[2]?.env?.PATH).toBe("/usr/local/bin:/usr/bin");
  });

  it("preserves process env when opts.env is provided to runFile", () => {
    const calls: SpawnCall[] = [];
    const originalSpawnSync = childProcess.spawnSync;
    const originalPath = process.env.PATH;
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = captureSpawnCall(calls, {
      status: 0,
      stdout: "",
      stderr: "",
    });

    try {
      delete require.cache[require.resolve(runnerPath)];
      const { runFile } = require(runnerPath);
      calls.length = 0;
      process.env.PATH = "/usr/local/bin:/usr/bin";
      runFile("bash", ["/tmp/setup.sh"], {
        env: {
          OPENSHELL_CLUSTER_IMAGE: "ghcr.io/nvidia/openshell/cluster:0.0.12",
        },
      });
    } finally {
      if (originalPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = originalPath;
      }
      childProcess.spawnSync = originalSpawnSync;
      delete require.cache[require.resolve(runnerPath)];
    }

    const runnerCalls = withoutDockerAuthorityProbe(calls);
    expect(runnerCalls).toHaveLength(1);
    const firstCall = requireCall(runnerCalls, 0);
    expect(firstCall[2]?.env?.OPENSHELL_CLUSTER_IMAGE).toBe(
      "ghcr.io/nvidia/openshell/cluster:0.0.12",
    );
    expect(firstCall[2]?.env?.PATH).toBe("/usr/local/bin:/usr/bin");
  });

  it("injects NO_PROXY=localhost,127.0.0.1 in runCaptureEx when http_proxy is set (#2616)", () => {
    // Regression for the macOS Privoxy scenario: validateOllamaModel calls
    // runCaptureEx with a curl probe against http://localhost:11434. Before
    // the fix, runCaptureEx merged raw process.env (including the user's
    // http_proxy) and never injected NO_PROXY, so the spawned curl tunneled
    // its localhost probe through Privoxy and returned HTTP 500.
    const calls: SpawnCall[] = [];
    const originalSpawnSync = childProcess.spawnSync;
    const originalHttpProxy = process.env.http_proxy;
    const originalNoProxy = process.env.NO_PROXY;
    const originalNoProxyLower = process.env.no_proxy;
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = captureSpawnCall(calls, {
      status: 0,
      stdout: "",
      stderr: "",
    });

    try {
      delete require.cache[require.resolve(runnerPath)];
      const { runCaptureEx } = require(runnerPath);
      calls.length = 0;
      process.env.http_proxy = "http://127.0.0.1:8118";
      delete process.env.NO_PROXY;
      delete process.env.no_proxy;
      runCaptureEx(["curl", "-sS", "--max-time", "3", "http://localhost:11434/api/ps"]);
    } finally {
      if (originalHttpProxy === undefined) delete process.env.http_proxy;
      else process.env.http_proxy = originalHttpProxy;
      if (originalNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = originalNoProxy;
      if (originalNoProxyLower === undefined) delete process.env.no_proxy;
      else process.env.no_proxy = originalNoProxyLower;
      childProcess.spawnSync = originalSpawnSync;
      delete require.cache[require.resolve(runnerPath)];
    }

    const runnerCalls = withoutDockerAuthorityProbe(calls);
    expect(runnerCalls).toHaveLength(1);
    const firstCall = requireCall(runnerCalls, 0);
    const env = firstCall[2]?.env ?? {};
    expect(env.http_proxy).toBe("http://127.0.0.1:8118");
    // Both casings get the loopback hosts so curl, Node, Python all respect
    // the bypass regardless of which one they read.
    expect(env.NO_PROXY).toContain("localhost");
    expect(env.NO_PROXY).toContain("127.0.0.1");
    expect(env.no_proxy).toContain("localhost");
    expect(env.no_proxy).toContain("127.0.0.1");
  });
});

describe("shellQuote", () => {
  it("wraps in single quotes", () => {
    const { shellQuote } = require(runnerPath);
    expect(shellQuote("hello")).toBe("'hello'");
  });

  it("escapes embedded single quotes", () => {
    const { shellQuote } = require(runnerPath);
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });

  it("neutralizes shell metacharacters", () => {
    const { shellQuote } = require(runnerPath);
    const dangerous = "test; rm -rf /";
    const quoted = shellQuote(dangerous);
    expect(quoted).toBe("'test; rm -rf /'");
    const result = spawnSync("bash", ["-c", `echo ${quoted}`], {
      encoding: "utf-8",
    });
    expect(result.stdout.trim()).toBe(dangerous);
  });

  it("handles backticks and dollar signs", () => {
    const { shellQuote } = require(runnerPath);
    const payload = "test`whoami`$HOME";
    const quoted = shellQuote(payload);
    const result = spawnSync("bash", ["-c", `echo ${quoted}`], {
      encoding: "utf-8",
    });
    expect(result.stdout.trim()).toBe(payload);
  });
});

describe("validateName", () => {
  it("accepts valid sandbox names", () => {
    const { validateName } = require(runnerPath);
    expect(validateName("my-sandbox")).toBe("my-sandbox");
    expect(validateName("test123")).toBe("test123");
    expect(validateName("a")).toBe("a");
  });

  it("rejects names with shell metacharacters", () => {
    const { validateName } = require(runnerPath);
    expect(() => validateName("test; whoami")).toThrow(/Invalid/);
    expect(() => validateName("test`id`")).toThrow(/Invalid/);
    expect(() => validateName("a$(id)")).toThrow(/Invalid/);
    expect(() => validateName("../etc/passwd")).toThrow(/Invalid/);
  });

  it("rejects empty and overlength names", () => {
    const { validateName } = require(runnerPath);
    expect(() => validateName("")).toThrow(/required/);
    expect(() => validateName(null)).toThrow(/required/);
    expect(() => validateName("a".repeat(64))).toThrow(/too long/);
  });

  it("rejects excessively long valid-looking names before spawning OpenShell", () => {
    const { validateName } = require(runnerPath);
    expect(validateName("a".repeat(19))).toBe("a".repeat(19));
    expect(() => validateName("a".repeat(20), "sandbox name")).toThrow(
      /sandbox name too long \(max 19 chars\)/,
    );
    expect(() => validateName("a".repeat(64 * 1024), "sandbox name")).toThrow(
      /sandbox name too long \(max 19 chars\)/,
    );
  });

  it("escapes control characters in a rejected name instead of echoing raw bytes (#7796)", () => {
    const { validateName } = require(runnerPath);
    const escapeByte = String.fromCharCode(27);

    let message = "";
    try {
      validateName(`bad${escapeByte}[31mX`, "sandbox name");
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain(String.raw`Invalid sandbox name: "bad\u001b[31mX".`);
    expect(message).not.toContain(escapeByte);
  });

  it("escapes control characters in an over-length rejected name (#7796)", () => {
    const { validateName } = require(runnerPath);
    const escapeByte = String.fromCharCode(27);

    let message = "";
    try {
      validateName(`bad${escapeByte}[31m${"x".repeat(200)}`, "sandbox name");
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain("sandbox name too long (max 19 chars)");
    expect(message).not.toContain(escapeByte);
    expect(message).toContain('..."');
  });

  it("rejects uppercase and special characters", () => {
    const { validateName } = require(runnerPath);
    expect(() => validateName("1sandbox")).toThrow(/Invalid/);
    expect(() => validateName("MyBox")).toThrow(/Invalid/);
    expect(() => validateName("my_box")).toThrow(/Invalid/);
    expect(() => validateName("-leading")).toThrow(/Invalid/);
    expect(() => validateName("trailing-")).toThrow(/Invalid/);
  });
});

describe("redact", () => {
  it("masks NVIDIA API keys", () => {
    const { redact } = require(runnerPath);
    expect(redact("key is nvapi-abc123XYZ_def456")).toBe("key is nvap******************");
  });

  it("masks NVCF keys", () => {
    const { redact } = require(runnerPath);
    expect(redact("nvcf-abcdef1234567890")).toBe("nvcf*****************");
  });

  it("masks bearer tokens", () => {
    const { redact } = require(runnerPath);
    expect(redact("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload")).toBe(
      "Authorization: Bearer eyJh********************",
    );
  });

  it("masks key assignments in commands", () => {
    const { redact } = require(runnerPath);
    expect(redact("export NVIDIA_INFERENCE_API_KEY=nvapi-realkey12345")).toContain("nvap");
    expect(redact("export NVIDIA_INFERENCE_API_KEY=nvapi-realkey12345")).not.toContain(
      "realkey12345",
    );
  });

  it("masks variables ending in _KEY", () => {
    const { redact } = require(runnerPath);
    const output = redact('export SERVICE_KEY="supersecretvalue12345"');
    expect(output).not.toContain("supersecretvalue12345");
    expect(output).toContain('export SERVICE_KEY="supe');
  });

  it("masks bare GitHub personal access tokens", () => {
    const { redact } = require(runnerPath);
    const output = redact("token ghp_abcdefghijklmnopqrstuvwxyz1234567890");
    expect(output).toContain("ghp_");
    expect(output).not.toContain("abcdefghijklmnopqrstuvwxyz1234567890");
  });

  it("masks bearer tokens case-insensitively", () => {
    const { redact } = require(runnerPath);
    expect(redact("authorization: bearer someBearerToken")).toContain("some****");
    expect(redact("authorization: bearer someBearerToken")).not.toContain("someBearerToken");
    expect(redact("AUTHORIZATION: BEARER someBearerToken")).toContain("some****");
    expect(redact("AUTHORIZATION: BEARER someBearerToken")).not.toContain("someBearerToken");
  });

  it("masks bearer tokens with repeated spacing", () => {
    const { redact } = require(runnerPath);
    const output = redact("Authorization: Bearer   someBearerToken");
    expect(output).toContain("some****");
    expect(output).not.toContain("someBearerToken");
  });

  it("masks quoted assignment values", () => {
    const { redact } = require(runnerPath);
    const output = redact('API_KEY="secret123abc"');
    expect(output).not.toContain("secret123abc");
    expect(output).toContain('API_KEY="sec');
  });

  it("masks multiple secrets in one string", () => {
    const { redact } = require(runnerPath);
    const output = redact("nvapi-firstkey12345 nvapi-secondkey67890");
    expect(output).not.toContain("firstkey12345");
    expect(output).not.toContain("secondkey67890");
    expect(output).toContain("nvap");
    expect(output).toContain(" ");
  });

  it("masks URL credentials and auth query parameters", () => {
    const { redact } = require(runnerPath);
    const output = redact(
      "https://alice:secret@example.com/v1/models?auth=abc123456789&sig=def987654321&keep=yes",
    );
    expect(output).toBe("https://****:****@example.com/v1/models?auth=****&sig=****&keep=yes");
  });

  it("masks auth-style query parameters case-insensitively", () => {
    const { redact } = require(runnerPath);
    const output = redact("https://example.com?Signature=secret123456&AUTH=anothersecret123");
    expect(output).toBe("https://example.com/?Signature=****&AUTH=****");
  });

  it("masks dashboard URL hash tokens", () => {
    const token = "a".repeat(64);
    const output = redact(`http://127.0.0.1:18789/#token=${token}`);
    expect(output).toBe("http://127.0.0.1:18789/#token=****");
    expect(output).not.toContain(token);
  });

  it("leaves non-secret strings untouched", () => {
    const { redact } = require(runnerPath);
    expect(redact("docker run --name my-sandbox")).toBe("docker run --name my-sandbox");
    expect(redact("openshell sandbox list")).toBe("openshell sandbox list");
  });

  it("handles non-string input gracefully", () => {
    const { redact } = require(runnerPath);
    expect(redact(null)).toBe(null);
    expect(redact(undefined)).toBe(undefined);
    expect(redact(42)).toBe(42);
  });
});

describe("regression guards", () => {
  it("runCapture redacts secrets before rethrowing spawn errors", () => {
    const originalSpawnSync = childProcess.spawnSync;
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = () => ({
      error: new Error(
        'command failed: export SERVICE_KEY="supersecretvalue12345" ghp_abcdefghijklmnopqrstuvwxyz1234567890',
      ),
      status: null,
      stdout: "",
      stderr: "",
    });

    try {
      delete require.cache[require.resolve(runnerPath)];
      const { runCapture } = require(runnerPath);

      let error: Error | undefined;
      try {
        runCapture(["echo", "nope"]);
      } catch (err) {
        if (err instanceof Error) {
          error = err;
        } else {
          throw err;
        }
      }

      expect(error).toBeInstanceOf(Error);
      if (!error) {
        throw new Error("Expected runCapture() to throw");
      }
      expect(error.message).toContain("ghp_");
      expect(error.message).not.toContain("supersecretvalue12345");
      expect(error.message).not.toContain("abcdefghijklmnopqrstuvwxyz1234567890");
    } finally {
      childProcess.spawnSync = originalSpawnSync;
      delete require.cache[require.resolve(runnerPath)];
    }
  });

  it("runCapture redacts spawn error cmd/output fields", () => {
    const originalSpawnSync = childProcess.spawnSync;
    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = () => {
      const err: RedactedRunnerError = new Error("command failed");
      err.cmd = "echo nvapi-aaaabbbbcccc1111 && echo ghp_abcdefghijklmnopqrstuvwxyz123456";
      err.output = ["stdout: nvapi-aaaabbbbcccc1111", "stderr: PASSWORD=secret123456"];
      return {
        error: err,
        status: null,
        stdout: "",
        stderr: "",
      };
    };

    try {
      delete require.cache[require.resolve(runnerPath)];
      const { runCapture } = require(runnerPath);

      let error: RedactedRunnerError | undefined;
      try {
        runCapture(["echo", "nope"]);
      } catch (err) {
        if (err instanceof Error) {
          error = err;
        } else {
          throw err;
        }
      }

      expect(error).toBeDefined();
      expect(error).toBeInstanceOf(Error);
      if (!error) {
        throw new Error("Expected runCapture() to throw");
      }
      expect(error.cmd).toBeDefined();
      expect(error.output).toBeDefined();
      if (!error.cmd || !error.output) {
        throw new Error("Expected redacted cmd/output fields on the thrown error");
      }
      expect(error.cmd).not.toContain("nvapi-aaaabbbbcccc1111");
      expect(error.cmd).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
      expect(Array.isArray(error.output)).toBe(true);
      expect(error.output[0]).not.toContain("nvapi-aaaabbbbcccc1111");
      expect(error.output[1]).not.toContain("secret123456");
      expect(error.output[0]).toContain("****");
      expect(error.output[1]).toContain("****");
    } finally {
      childProcess.spawnSync = originalSpawnSync;
      delete require.cache[require.resolve(runnerPath)];
    }
  });

  it("run redacts captured child output before printing on failure", () => {
    const originalSpawnSync = childProcess.spawnSync;
    const originalExit = process.exit;
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = () => ({
      status: 1,
      stdout: "token ghp_abcdefghijklmnopqrstuvwxyz1234567890\n",
      stderr: 'export SERVICE_KEY="supersecretvalue12345"\n',
    });
    process.exit = (code) => {
      throw new Error(`exit:${code}`);
    };

    try {
      delete require.cache[require.resolve(runnerPath)];
      const { run } = require(runnerPath);
      expect(() => run(["echo", "fail"])).toThrow("exit:1");
      expect(stdoutSpy).toHaveBeenCalledWith("token ghp_********************\n");
      expect(stderrSpy).toHaveBeenCalledWith('export SERVICE_KEY="supe*****************"\n');
      expect(errorSpy).toHaveBeenCalledWith("  Command failed (exit 1): echo fail");
    } finally {
      childProcess.spawnSync = originalSpawnSync;
      process.exit = originalExit;
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      errorSpy.mockRestore();
      delete require.cache[require.resolve(runnerPath)];
    }
  });

  it("run shows the OpenShell runtime hint for a failing bash -c openshell command (#10247)", () => {
    const originalSpawnSync = childProcess.spawnSync;
    const originalExit = process.exit;
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = () => ({ status: 1, stdout: "", stderr: "" });
    process.exit = (code) => {
      throw new Error(`exit:${code}`);
    };

    try {
      delete require.cache[require.resolve(runnerPath)];
      const { run } = require(runnerPath);
      expect(() => run(["bash", "-c", "openshell sandbox create foo"])).toThrow("exit:1");
      // The equivalent runShell("openshell sandbox create foo") path already shows
      // this hint (spawnAndHandle passes the real renderedCommand); run() through
      // runArrayCmd must show it too, not silently drop it.
      expect(errorSpy).toHaveBeenCalledWith(
        "  This error originated from the OpenShell runtime layer.",
      );
      expect(errorSpy).toHaveBeenCalledWith("  Docs: https://github.com/ai-openshell/openshell");
    } finally {
      childProcess.spawnSync = originalSpawnSync;
      process.exit = originalExit;
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      errorSpy.mockRestore();
      delete require.cache[require.resolve(runnerPath)];
    }
  });

  it("runInteractive keeps stdin inherited while redacting captured output", () => {
    const originalSpawnSync = childProcess.spawnSync;
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const calls: SpawnCall[] = [];

    // @ts-expect-error — intentional partial mock for testing
    childProcess.spawnSync = captureSpawnCall(calls, {
      status: 0,
      stdout: "visit https://alice:secret@example.com/?token=abc123456789\n", // gitleaks:allow
      stderr: "",
    });

    try {
      delete require.cache[require.resolve(runnerPath)];
      const { runInteractive } = require(runnerPath);
      calls.length = 0;
      runInteractive(["echo", "interactive"]);
      const firstCall = requireCall(withoutDockerAuthorityProbe(calls), 0);
      expect(firstCall[2]?.stdio).toEqual(["inherit", "pipe", "pipe"]);
      expect(stdoutSpy).toHaveBeenCalledWith("visit https://****:****@example.com/?token=****\n");
      expect(stderrSpy).not.toHaveBeenCalled();
    } finally {
      childProcess.spawnSync = originalSpawnSync;
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      delete require.cache[require.resolve(runnerPath)];
    }
  });

  it("CLI rejects malicious sandbox names before shell commands (e2e)", () => {
    const canaryDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-canary-"));
    const canary = path.join(canaryDir, "executed");
    try {
      const result = spawnSync(
        "node",
        [
          path.join(import.meta.dirname, "..", "..", "bin", "nemoclaw.js"),
          `test; touch ${canary}`,
          "connect",
        ],
        {
          encoding: "utf-8",
          timeout: 10000,
          cwd: path.join(import.meta.dirname, "..", ".."),
        },
      );
      expect(result.status).not.toBe(0);
      expect(fs.existsSync(canary)).toBe(false);
    } finally {
      fs.rmSync(canaryDir, { recursive: true, force: true });
    }
  });

  describe("credential exposure guards (#429)", () => {
    it("install-openshell.sh gh-absent path uses curl directly", () => {
      const scriptPath = path.join(
        import.meta.dirname,
        "..",
        "..",
        "scripts",
        "install-openshell.sh",
      );
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-absent-"));
      const tmpBin = path.join(root, "bin");
      prepareInstallerBin(tmpBin);
      const stub = `
        #!/usr/bin/env bash
        printf '%s\n' '#!/bin/sh' 'echo "openshell 0.0.1"' > "${tmpBin}/openshell"
        chmod +x "${tmpBin}/openshell"
        export PATH="${tmpBin}:/usr/bin:/bin"
        command() { if [ "\${1:-}" = "-v" ] && [ "\${2:-}" = "gh" ]; then return 1; fi; builtin command "$@"; }
        curl() {
          echo "CURL_DIRECT $*"
          local out=""
          while [ "$#" -gt 0 ]; do
            if [ "$1" = "-o" ]; then
              shift
              out="$1"
            fi
            shift || true
          done
          if [ -n "$out" ]; then
            case "$(basename "$out")" in
            openshell-checksums-sha256.txt)
              printf '%s' ${shellQuote(V0113_INSTALLER_CHECKSUM_MANIFESTS.get("openshell-checksums-sha256.txt")!)} > "$out"
              ;;
            openshell-driver-checksums-sha256.txt)
              printf '%s' ${shellQuote(V0113_INSTALLER_CHECKSUM_MANIFESTS.get("openshell-driver-checksums-sha256.txt")!)} > "$out"
              ;;
            openshell-gateway-checksums-sha256.txt)
              printf '%s' ${shellQuote(V0113_INSTALLER_CHECKSUM_MANIFESTS.get("openshell-gateway-checksums-sha256.txt")!)} > "$out"
              ;;
            openshell-sandbox-checksums-sha256.txt)
              printf '%s' ${shellQuote(V0113_INSTALLER_CHECKSUM_MANIFESTS.get("openshell-sandbox-checksums-sha256.txt")!)} > "$out"
              ;;
            *)
              : > "$out"
              ;;
            esac
          fi
          return 0
        }
        export -f curl
        sha256sum() { cat >/dev/null; echo "checksum OK"; return 0; }
        export -f sha256sum
        strings() { echo "request-body-credential-rewrite websocket-credential-rewrite allow_all_known_mcp_methods"; }
        export -f strings
        codesign() { if [ "\${1:-}" = "-d" ]; then printf '%s\\n' '<plist version="1.0"><dict><key>com.apple.security.hypervisor</key><true/></dict></plist>'; fi; return 0; }; export -f codesign
        tar() {
          local mode="\${1:-}" archive="\${2:-}" expected="" destination=""
          case "$(basename "$archive")" in
          openshell-driver-docker-*) expected="openshell-driver-docker" ;;
          openshell-driver-podman-*) expected="openshell-driver-podman" ;;
          openshell-driver-vm-*) expected="openshell-driver-vm" ;;
          openshell-gateway-*) expected="openshell-gateway" ;;
          openshell-sandbox-*) expected="openshell-sandbox" ;;
          openshell-*) expected="openshell" ;;
          *) return 2 ;;
          esac
          case "$mode" in
          -tzf)
            printf '%s\n' "$expected"
            ;;
          -tvzf)
            printf '%s\n' "-rwxr-xr-x 0/0 0 2026-01-01 00:00 $expected"
            ;;
          xzf|-xzf)
            shift 2
            while [ "$#" -gt 0 ]; do
              if [ "$1" = "-C" ]; then
                shift
                destination="$1"
              fi
              shift || true
            done
            [ -n "$destination" ] || return 2
            local version="0.1.13"
            case "$expected" in openshell-driver-*) version="0.1.12" ;; esac
            printf '%s\n' '#!/bin/sh' "echo $version" > "$destination/$expected"
            chmod +x "$destination/$expected"
            ;;
          *) return 2 ;;
          esac
        }; export -f tar
        install() { /usr/bin/install "$@"; }; export -f install
        source "${scriptPath}"
      `;
      try {
        const result = spawnSync("bash", ["-c", stub], {
          encoding: "utf-8",
          env: {
            ...process.env,
            HOME: path.join(tmpBin, "home"),
            XDG_CONFIG_HOME: path.join(tmpBin, "config"),
            XDG_BIN_HOME: path.join(tmpBin, "install-bin"),
            OPENSHELL_SYSTEM_GATEWAY_DIR: path.join(tmpBin, "system-gateways"),
          },
          timeout: 5000,
        });
        const out = (result.stdout || "") + (result.stderr || "");
        expect(result.status, out).toBe(0);
        expect(out).toContain("CURL_DIRECT");
        expect(out).not.toContain("gh CLI download failed");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it("install-openshell.sh gh-present-but-fails path falls back to curl", () => {
      const scriptPath = path.join(
        import.meta.dirname,
        "..",
        "..",
        "scripts",
        "install-openshell.sh",
      );
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-stub-"));
      const tmpBin = path.join(root, "bin");
      prepareInstallerBin(tmpBin);
      const checksumLog = path.join(tmpBin, "sha256sum.log");
      const ghStub = path.join(tmpBin, "gh");
      fs.writeFileSync(ghStub, "#!/bin/sh\nexit 4\n");
      fs.chmodSync(ghStub, 0o755);

      const stub = `
        #!/usr/bin/env bash
        printf '%s\n' '#!/bin/sh' 'echo "openshell 0.0.1"' > "${tmpBin}/openshell"
        chmod +x "${tmpBin}/openshell"
        export PATH="${tmpBin}:/usr/bin:/bin"
        curl() {
          echo "CURL_FALLBACK $*"
          local out=""
          while [ "$#" -gt 0 ]; do
            if [ "$1" = "-o" ]; then
              shift
              out="$1"
            fi
            shift || true
          done
          if [ -n "$out" ]; then
            case "$(basename "$out")" in
            openshell-checksums-sha256.txt)
              printf '%s' ${shellQuote(V0113_INSTALLER_CHECKSUM_MANIFESTS.get("openshell-checksums-sha256.txt")!)} > "$out"
              ;;
            openshell-driver-checksums-sha256.txt)
              printf '%s' ${shellQuote(V0113_INSTALLER_CHECKSUM_MANIFESTS.get("openshell-driver-checksums-sha256.txt")!)} > "$out"
              ;;
            openshell-gateway-checksums-sha256.txt)
              printf '%s' ${shellQuote(V0113_INSTALLER_CHECKSUM_MANIFESTS.get("openshell-gateway-checksums-sha256.txt")!)} > "$out"
              ;;
            openshell-sandbox-checksums-sha256.txt)
              printf '%s' ${shellQuote(V0113_INSTALLER_CHECKSUM_MANIFESTS.get("openshell-sandbox-checksums-sha256.txt")!)} > "$out"
              ;;
            *)
              : > "$out"
              ;;
            esac
          fi
          return 0
        }
        export -f curl
        sha256sum() { echo "SHA256SUM $*" >> ${JSON.stringify(checksumLog)}; echo "checksum OK"; return 0; }
        export -f sha256sum
        strings() { echo "request-body-credential-rewrite websocket-credential-rewrite allow_all_known_mcp_methods"; }
        export -f strings
        codesign() { if [ "\${1:-}" = "-d" ]; then printf '%s\\n' '<plist version="1.0"><dict><key>com.apple.security.hypervisor</key><true/></dict></plist>'; fi; return 0; }; export -f codesign
        tar() {
          local mode="\${1:-}" archive="\${2:-}" expected="" destination=""
          case "$(basename "$archive")" in
          openshell-driver-docker-*) expected="openshell-driver-docker" ;;
          openshell-driver-podman-*) expected="openshell-driver-podman" ;;
          openshell-driver-vm-*) expected="openshell-driver-vm" ;;
          openshell-gateway-*) expected="openshell-gateway" ;;
          openshell-sandbox-*) expected="openshell-sandbox" ;;
          openshell-*) expected="openshell" ;;
          *) return 2 ;;
          esac
          case "$mode" in
          -tzf)
            printf '%s\n' "$expected"
            ;;
          -tvzf)
            printf '%s\n' "-rwxr-xr-x 0/0 0 2026-01-01 00:00 $expected"
            ;;
          xzf|-xzf)
            shift 2
            while [ "$#" -gt 0 ]; do
              if [ "$1" = "-C" ]; then
                shift
                destination="$1"
              fi
              shift || true
            done
            [ -n "$destination" ] || return 2
            local version="0.1.13"
            case "$expected" in openshell-driver-*) version="0.1.12" ;; esac
            printf '%s\n' '#!/bin/sh' "echo $version" > "$destination/$expected"
            chmod +x "$destination/$expected"
            ;;
          *) return 2 ;;
          esac
        }; export -f tar
        install() { /usr/bin/install "$@"; }; export -f install
        source "${scriptPath}"
      `;
      try {
        const result = spawnSync("bash", ["-c", stub], {
          encoding: "utf-8",
          env: {
            ...process.env,
            HOME: path.join(tmpBin, "home"),
            XDG_CONFIG_HOME: path.join(tmpBin, "config"),
            XDG_BIN_HOME: path.join(tmpBin, "install-bin"),
            OPENSHELL_SYSTEM_GATEWAY_DIR: path.join(tmpBin, "system-gateways"),
          },
          timeout: 5000,
        });
        const out = (result.stdout || "") + (result.stderr || "");
        expect(result.status, out).toBe(0);
        expect(out).toContain("falling back to curl");
        expect(out).toContain("CURL_FALLBACK");
        expect(fs.readFileSync(checksumLog, "utf-8")).toContain("SHA256SUM -c -");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe("curl-pipe-to-shell guards (#574, #583)", () => {
    it.each([{ scenario: "root installer" }, { scenario: "scripts installer" }])(
      "installer entrypoints run local version checks without curl-to-shell bootstrap [$scenario]",
      ({ scenario }) => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "installer-entrypoints-"));
        const fakeBin = path.join(tmp, "bin");
        const callLog = path.join(tmp, "calls.log");
        fs.mkdirSync(fakeBin);
        fs.writeFileSync(
          path.join(fakeBin, "curl"),
          `#!/usr/bin/env bash\nprintf 'curl %s\\n' "$*" >> ${JSON.stringify(callLog)}\nexit 70\n`,
          { mode: 0o755 },
        );
        fs.writeFileSync(
          path.join(fakeBin, "sh"),
          `#!/usr/bin/env bash\nprintf 'sh %s\\n' "$*" >> ${JSON.stringify(callLog)}\nexit 71\n`,
          { mode: 0o755 },
        );

        try {
          const script = (
            {
              "root installer": "install.sh",
              "scripts installer": path.join("scripts", "install.sh"),
            } as const
          )[scenario]!;
          const result = spawnSync(
            "bash",
            [path.join(import.meta.dirname, "..", "..", script), "--version"],
            {
              encoding: "utf-8",
              env: {
                ...process.env,
                HOME: tmp,
                PATH: `${fakeBin}:/usr/bin:/bin`,
              },
              timeout: 15000,
            },
          );
          expect(result.status, `${script}: ${result.stdout}${result.stderr}`).toBe(0);

          expect(fs.existsSync(callLog) ? fs.readFileSync(callLog, "utf-8") : "").toBe("");
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      },
    );

    it("scripts/brev-setup.sh has been removed", () => {
      expect(fs.existsSync(path.join(import.meta.dirname, "..", "scripts", "brev-setup.sh"))).toBe(
        false,
      );
    });

    it("scripts/setup-jetson.sh exists and is executable", () => {
      const scriptPath = path.join(import.meta.dirname, "..", "..", "scripts", "setup-jetson.sh");
      expect(fs.existsSync(scriptPath)).toBe(true);
      const mode = fs.statSync(scriptPath).mode;
      expect((mode & 0o111) !== 0).toBe(true);
    });
  });

  describe("OpenClaw runtime hardening", () => {
    const repoRoot = path.join(import.meta.dirname, "..", "..");

    it("disables jiti filesystem cache in base, runtime, and connect shells", () => {
      const baseSrc = fs.readFileSync(path.join(repoRoot, "Dockerfile.base"), "utf-8");
      const runtimeSrc = fs.readFileSync(path.join(repoRoot, "Dockerfile"), "utf-8");
      const startSrc = fs.readFileSync(
        path.join(repoRoot, "scripts", "nemoclaw-start.sh"),
        "utf-8",
      );

      expect(baseSrc).toContain("ENV JITI_FS_CACHE=false");
      expect(runtimeSrc).toContain("ENV JITI_FS_CACHE=false");
      expect(startSrc).toContain('export JITI_FS_CACHE="false"');
    });

    it.each([{ scenario: "base image" }, { scenario: "runtime image" }])(
      "disables EC2 metadata credential discovery across image, startup, and shell boundaries [$scenario]",
      ({ scenario }) => {
        const baseSrc = fs.readFileSync(path.join(repoRoot, "Dockerfile.base"), "utf-8");
        const runtimeSrc = fs.readFileSync(path.join(repoRoot, "Dockerfile"), "utf-8");
        const startSrc = fs.readFileSync(
          path.join(repoRoot, "scripts", "nemoclaw-start.sh"),
          "utf-8",
        );
        const hermesBaseSrc = fs.readFileSync(
          path.join(repoRoot, "agents", "hermes", "Dockerfile.base"),
          "utf-8",
        );
        const hermesRuntimeSrc = fs.readFileSync(
          path.join(repoRoot, "agents", "hermes", "Dockerfile"),
          "utf-8",
        );
        const hermesStartSrc = fs.readFileSync(
          path.join(repoRoot, "agents", "hermes", "start.sh"),
          "utf-8",
        );

        expect(baseSrc).toContain("ENV AWS_EC2_METADATA_DISABLED=true");
        expect(runtimeSrc).toContain("ENV AWS_EC2_METADATA_DISABLED=true");
        const baseRuntimeStageStart = baseSrc.lastIndexOf("\nFROM ");
        expect(baseRuntimeStageStart).toBeGreaterThan(-1);
        const runtimeStageStart = runtimeSrc.indexOf("# Stage 3: Runtime image");
        expect(runtimeStageStart).toBeGreaterThan(-1);
        const [source, stageStart] = (
          {
            "base image": [baseSrc, baseRuntimeStageStart],
            "runtime image": [runtimeSrc, runtimeStageStart],
          } as const
        )[scenario]!;
        const fromIndex = source.indexOf("\nFROM ", stageStart);
        expect(fromIndex).toBeGreaterThan(-1);
        const firstRunIndex = source.indexOf("\nRUN ", fromIndex);
        expect(firstRunIndex).toBeGreaterThan(-1);
        const metadataEnvIndex = source.indexOf("ENV AWS_EC2_METADATA_DISABLED=true", fromIndex);
        expect(metadataEnvIndex).toBeGreaterThan(fromIndex);
        expect(metadataEnvIndex).toBeLessThan(firstRunIndex);

        expect(startSrc).toContain("export AWS_EC2_METADATA_DISABLED=true");
        expect(startSrc).toContain('export AWS_EC2_METADATA_DISABLED="true"');
        expect(hermesBaseSrc).not.toContain("AWS_EC2_METADATA_DISABLED");
        expect(hermesRuntimeSrc).not.toContain("AWS_EC2_METADATA_DISABLED");
        expect(hermesStartSrc).not.toContain("AWS_EC2_METADATA_DISABLED");
      },
    );
  });

  describe("sandbox ships tmux for the bundled tmux-session flow (#4513)", () => {
    const repoRoot = path.join(import.meta.dirname, "..", "..");

    it("base image installs a pinned tmux in the apt package list", () => {
      const src = fs.readFileSync(path.join(repoRoot, "Dockerfile.base"), "utf-8");
      // Pinned (DL3008) tmux must be part of the single base apt-get install
      // layer so fresh builds ship it without a runtime apt round-trip.
      expect(src).toMatch(/tmux=[0-9]/);
    });

    it("runtime image repairs tmux on stale bases and asserts it at build time", () => {
      const src = fs.readFileSync(path.join(repoRoot, "Dockerfile"), "utf-8");
      // Stale GHCR bases predating the tmux addition must still converge: the
      // hardening layer detects a missing tmux, installs a pinned version, and
      // fails the build if tmux is still absent afterwards.
      expect(src).toContain("needs_tmux=1");
      expect(src).toMatch(/apt-get install -y --no-install-recommends tmux=[0-9]/);
      expect(src).toContain("command -v tmux >/dev/null");
    });

    it("base and runtime images pin tmux to the same version", () => {
      const baseSrc = fs.readFileSync(path.join(repoRoot, "Dockerfile.base"), "utf-8");
      const runtimeSrc = fs.readFileSync(path.join(repoRoot, "Dockerfile"), "utf-8");
      const baseVersion = baseSrc.match(/tmux=([0-9][^\s\\]*)/)?.[1];
      const runtimeVersion = runtimeSrc.match(
        /apt-get install -y --no-install-recommends tmux=([0-9][^\s\\;]*)/,
      )?.[1];
      expect(baseVersion).toBeDefined();
      expect(runtimeVersion).toBeDefined();
      expect(runtimeVersion).toBe(baseVersion);
    });
  });

  describe("OpenClaw external restart verification", () => {
    const repoRoot = path.join(import.meta.dirname, "..", "..");

    it("ships pinned lsof in both fresh and stale-base managed images", () => {
      const baseSrc = fs.readFileSync(path.join(repoRoot, "Dockerfile.base"), "utf-8");
      const runtimeSrc = fs.readFileSync(path.join(repoRoot, "Dockerfile"), "utf-8");
      expect(baseSrc).toContain("lsof=4.99.4+dfsg-2");
      expect(runtimeSrc).toContain("needs_lsof=1");
      expect(runtimeSrc).toContain("apt-get install -y --no-install-recommends lsof=4.99.4+dfsg-2");
      expect(runtimeSrc).toContain("command -v lsof >/dev/null");
    });
  });
});
