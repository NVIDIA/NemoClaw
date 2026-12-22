// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.stubEnv("DOCKER_CONTEXT", "default");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

import { PROXY_STATUS_ENV } from "./proxy-status";

const require = createRequire(import.meta.url);
const PROXY_DIST = require.resolve("./proxy");
const LOCAL_DIST = require.resolve("../local");
const CREDS_DIST = require.resolve("../../credentials/store");
const CHILD_PROCESS_DIST = require.resolve("node:child_process");
const RUNNER_DIST = require.resolve("../../runner");
const SUBPROCESS_ENV_DIST = require.resolve("../../subprocess-env");
const LIFECYCLE_DIST = require.resolve("../local-adapter-lifecycle");

interface MockSetup {
  installed: string[] | (() => string[]);
  promptValues: string[];
  pullStatus?: number;
}

function loadProxyWithMocks(setup: MockSetup): {
  proxy: typeof import("./proxy");
  promptArgs: string[];
  runCalls: Array<{ command: readonly string[]; options: unknown }>;
  validateCalls: unknown[][];
  warmupModels: string[];
  restore: () => void;
} {
  const local = require(LOCAL_DIST);
  const creds = require(CREDS_DIST);
  const childProcess = require(CHILD_PROCESS_DIST) as typeof import("node:child_process");
  const runner = require(RUNNER_DIST);
  const originalGetOllamaModelOptions = local.getOllamaModelOptions;
  const originalRunOllamaWarmup = local.runOllamaWarmup;
  const originalPrompt = creds.prompt;
  const originalProbeOllamaModelCapabilities = local.probeOllamaModelCapabilities;
  const originalRun = runner.run;
  const originalRunCapture = runner.runCapture;
  const originalValidateOllamaModel = local.validateOllamaModel;
  const spawnSync =
    setup.pullStatus === undefined
      ? null
      : vi.spyOn(childProcess, "spawnSync").mockReturnValue({
          status: setup.pullStatus,
          signal: null,
          output: [],
          pid: 1,
          stdout: "",
          stderr: "",
        });
  const promptArgs: string[] = [];
  const runCalls: Array<{ command: readonly string[]; options: unknown }> = [];
  const validateCalls: unknown[][] = [];
  const warmupModels: string[] = [];
  let promptCallIndex = 0;

  local.getOllamaModelOptions = () =>
    typeof setup.installed === "function" ? setup.installed() : setup.installed;
  creds.prompt = async (message: string) => {
    promptArgs.push(message);
    const value = setup.promptValues[promptCallIndex];
    promptCallIndex += 1;
    return value ?? "";
  };
  local.probeOllamaModelCapabilities = () => ({
    source: "api",
    capabilities: ["tools"],
    supportsTools: true,
  });
  local.runOllamaWarmup = (model: string, runImpl: typeof runner.run) => {
    warmupModels.push(model);
    runImpl(["warmup", model], { ignoreError: true });
  };
  local.validateOllamaModel = (...args: unknown[]) => {
    validateCalls.push(args);
    return { ok: true };
  };
  runner.run = (command: readonly string[], options: unknown) => {
    runCalls.push({ command, options });
    return { status: 0 };
  };
  // pullOllamaModel asks whether a local `ollama` binary exists before choosing
  // the CLI or the HTTP pull path (#7472). These cases exercise the CLI path.
  runner.runCapture = () => "/usr/bin/ollama";

  delete require.cache[PROXY_DIST];
  const proxy = require(PROXY_DIST);
  return {
    proxy,
    promptArgs,
    runCalls,
    validateCalls,
    warmupModels,
    restore() {
      delete require.cache[PROXY_DIST];
      local.getOllamaModelOptions = originalGetOllamaModelOptions;
      local.runOllamaWarmup = originalRunOllamaWarmup;
      creds.prompt = originalPrompt;
      local.probeOllamaModelCapabilities = originalProbeOllamaModelCapabilities;
      runner.run = originalRun;
      runner.runCapture = originalRunCapture;
      local.validateOllamaModel = originalValidateOllamaModel;
      spawnSync?.mockRestore();
    },
  };
}

describe("promptOllamaModel installed-model fit filter", () => {
  let active: { restore: () => void } | null = null;
  afterEach(() => {
    active?.restore();
    active = null;
  });

  it("downgrades to a starter model when the only installed entry exceeds available memory", async () => {
    const setup = loadProxyWithMocks({
      installed: ["qwen3.6:35b"],
      // Enter on the rendered default.
      promptValues: [""],
    });
    active = setup;
    const result = await setup.proxy.promptOllamaModel({
      type: "nvidia",
      totalMemoryMB: 131_072,
      availableMemoryMB: 12_000,
    });
    expect(result).toBe("qwen3.5:9b");
  });

  it("keeps a fitting installed model as the default", async () => {
    const installed = vi.fn(() => ["qwen3.5:9b", "qwen3.6:35b"]);
    const setup = loadProxyWithMocks({
      installed,
      promptValues: [""],
    });
    active = setup;
    const result = await setup.proxy.promptOllamaModel({
      type: "nvidia",
      totalMemoryMB: 131_072,
      availableMemoryMB: 12_000,
    });
    // Only qwen3.5:9b fits; the menu offers only it, Enter selects it.
    expect(result).toBe("qwen3.5:9b");
    expect(installed).toHaveBeenCalledTimes(1);
  });

  it("defaults to a requested model when it is shown in the installed model menu", async () => {
    const setup = loadProxyWithMocks({
      installed: ["qwen2.5:0.5b", "qwen3.6:35b"],
      promptValues: [""],
    });
    active = setup;
    const result = await setup.proxy.promptOllamaModel(
      {
        type: "nvidia",
        totalMemoryMB: 131_072,
        availableMemoryMB: 131_072,
      },
      { defaultModel: "qwen3.6:35b" },
    );
    expect(result).toBe("qwen3.6:35b");
    expect(setup.promptArgs).toEqual(["  Choose model [2]: "]);
  });

  it("prefers the largest registered fitting model over an unregistered tag when the requested default is not shown (#10103)", async () => {
    const setup = loadProxyWithMocks({
      installed: ["qwen2.5:0.5b", "qwen3.5:9b"],
      promptValues: [""],
    });
    active = setup;
    const result = await setup.proxy.promptOllamaModel(
      {
        type: "nvidia",
        totalMemoryMB: 131_072,
        availableMemoryMB: 131_072,
      },
      { defaultModel: "qwen3.6:35b" },
    );
    // qwen2.5:0.5b is not in the registry, so it cannot outrank the known,
    // larger qwen3.5:9b — the menu still lists both in installed order, but
    // the default selection is the registered model, not whichever listed
    // first.
    expect(result).toBe("qwen3.5:9b");
    expect(setup.promptArgs).toEqual(["  Choose model [2]: "]);
  });

  it("respects unknown installed tags (not in the registry) even when nothing else fits", async () => {
    const setup = loadProxyWithMocks({
      installed: ["my-custom:model"],
      promptValues: [""],
    });
    active = setup;
    const result = await setup.proxy.promptOllamaModel({
      type: "nvidia",
      totalMemoryMB: 131_072,
      availableMemoryMB: 12_000,
    });
    expect(result).toBe("my-custom:model");
  });

  it("drops excludeModels entries from the installed-fitting menu so a repeat probe-fail does not loop", async () => {
    // Caller (selectAndValidateOllamaModel) records `nemotron-3-nano:30b` as a
    // probe-fail and excludes it. Without this filter, pressing Enter on the
    // installed-fitting list would re-select the broken model and dead-loop.
    const setup = loadProxyWithMocks({
      installed: ["nemotron-3-nano:30b", "qwen3.5:9b"],
      promptValues: [""],
    });
    active = setup;
    const result = await setup.proxy.promptOllamaModel(
      {
        type: "nvidia",
        totalMemoryMB: 131_072,
        availableMemoryMB: 131_072,
      },
      { excludeModels: new Set(["nemotron-3-nano:30b"]) },
    );
    expect(result).toBe("qwen3.5:9b");
  });

  it("falls back to bootstrap options and never re-offers excluded entries", async () => {
    const setup = loadProxyWithMocks({
      installed: ["nemotron-3-nano:30b"],
      // Pick the first menu entry explicitly. With nemotron-3-nano:30b
      // excluded, the bootstrap fall-back menu lists [qwen3.5:9b, qwen3.6:35b]
      // smallest-first; option 1 must resolve to qwen3.5:9b, never the
      // excluded tag.
      promptValues: ["1"],
    });
    active = setup;
    const result = await setup.proxy.promptOllamaModel(
      {
        type: "nvidia",
        totalMemoryMB: 131_072,
        availableMemoryMB: 131_072,
      },
      { excludeModels: new Set(["nemotron-3-nano:30b"]) },
    );
    expect(result).toBe("qwen3.5:9b");
    expect(result).not.toBe("nemotron-3-nano:30b");
  });
});

describe("promptOllamaModel size and memory annotations", () => {
  let active: { restore: () => void } | null = null;
  let logSpy: ReturnType<typeof vi.spyOn> | null = null;
  afterEach(() => {
    logSpy?.mockRestore();
    logSpy = null;
    active?.restore();
    active = null;
  });

  it("annotates each model with download size and required VRAM and shows available memory", async () => {
    const setup = loadProxyWithMocks({ installed: ["qwen3.5:9b"], promptValues: [""] });
    active = setup;
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await setup.proxy.promptOllamaModel({
      type: "nvidia",
      totalMemoryMB: 131_072,
      availableMemoryMB: 131_072,
    });
    const menu = logSpy.mock.calls.map((call: unknown[]) => String(call[0] ?? "")).join("\n");
    expect(result).toBe("qwen3.5:9b");
    expect(menu).toContain("Available GPU memory: 128.00 GB");
    expect(menu).toContain("6.15 GB download");
    expect(menu).toContain("~11.72 GB VRAM");
  });

  it("labels total memory separately when available memory is unknown", async () => {
    const setup = loadProxyWithMocks({ installed: ["qwen3.5:9b"], promptValues: [""] });
    active = setup;
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await setup.proxy.promptOllamaModel({
      type: "nvidia",
      totalMemoryMB: 8_000,
    });
    const menu = logSpy.mock.calls.map((call: unknown[]) => String(call[0] ?? "")).join("\n");
    expect(result).toBe("qwen3.5:9b");
    expect(menu).toContain("Total GPU memory: 7.81 GB");
    expect(menu).toContain("exceeds total memory");
    expect(menu).toContain("fits the host's total GPU memory");
    expect(menu).toContain("may not fit total GPU memory; choose a smaller model");
    expect(menu).not.toContain("Available GPU memory");
    expect(menu).not.toContain("exceeds available memory");
    expect(menu).not.toContain("currently available");
  });

  it("labels a fully occupied GPU as zero available memory, not total memory", async () => {
    const setup = loadProxyWithMocks({ installed: ["qwen3.5:9b"], promptValues: [""] });
    active = setup;
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await setup.proxy.promptOllamaModel({
      type: "nvidia",
      totalMemoryMB: 81_920,
      availableMemoryMB: 0,
    });
    const menu = logSpy.mock.calls.map((call: unknown[]) => String(call[0] ?? "")).join("\n");
    expect(menu).toContain("Available GPU memory: 0 B");
    expect(menu).toContain("exceeds available memory");
    expect(menu).not.toContain("Total GPU memory");
    expect(menu).not.toContain("exceeds total memory");
  });

  it("renders name-only for an installed tag the registry does not know", async () => {
    const setup = loadProxyWithMocks({ installed: ["my-custom:model"], promptValues: [""] });
    active = setup;
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await setup.proxy.promptOllamaModel({
      type: "nvidia",
      totalMemoryMB: 131_072,
      availableMemoryMB: 131_072,
    });
    const menu = logSpy.mock.calls.map((call: unknown[]) => String(call[0] ?? "")).join("\n");
    expect(result).toBe("my-custom:model");
    expect(menu).toContain("1) my-custom:model");
    expect(menu).not.toContain("my-custom:model  (");
  });
});

describe("prepareOllamaModel post-pull discovery", () => {
  let active: { restore: () => void } | null = null;
  afterEach(() => {
    vi.unstubAllEnvs();
    active?.restore();
    active = null;
  });

  it("warms and validates after a pulled model appears in discovery (#6038)", async () => {
    vi.stubEnv("NEMOCLAW_TEST_NO_SLEEP", "1");
    const setup = loadProxyWithMocks({
      installed: [],
      promptValues: [],
      pullStatus: 0,
    });
    active = setup;
    let attempts = 0;
    let nowMs = 0;
    const sleeps: number[] = [];

    const result = await setup.proxy.prepareOllamaModel("qwen3.5:9b", [], undefined, {
      getModelOptions: () => {
        attempts += 1;
        return attempts >= 2 ? ["qwen3.5:9b"] : [];
      },
      now: () => nowMs,
      sleep: (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
    });

    expect(result).toEqual({ ok: true, allowToolsIncompatible: false });
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([250]);
    expect(setup.warmupModels).toEqual(["qwen3.5:9b"]);
    expect(setup.runCalls).toEqual([
      { command: ["warmup", "qwen3.5:9b"], options: { ignoreError: true } },
    ]);
    expect(setup.validateCalls).toEqual([
      ["qwen3.5:9b", undefined, undefined, undefined, { allowToolsIncompatible: false }],
    ]);
  });

  it("rejects a zero-exit pull that never appears in discovery (#6038)", async () => {
    const setup = loadProxyWithMocks({ installed: [], promptValues: [], pullStatus: 0 });
    active = setup;

    let attempts = 0;
    let nowMs = 0;
    const sleeps: number[] = [];
    const result = await setup.proxy.prepareOllamaModel("qwen3.5:9b", [], undefined, {
      getModelOptions: () => {
        attempts += 1;
        return [];
      },
      now: () => nowMs,
      sleep: (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
    });

    expect(result).toEqual({
      ok: false,
      message:
        "Ollama pull for 'qwen3.5:9b' completed, but Ollama did not list the model afterward. " +
        "Wait for Ollama to finish registering the model, then choose it again.",
    });
    expect(attempts).toBe(8);
    expect(sleeps).toEqual([250, 500, 1_000, 2_000, 2_000, 2_000, 2_000]);
  });
});

describe("pullOllamaModel CLI-vs-HTTP dispatch", () => {
  function loadProxyForDispatch(setup: {
    host: string;
    hasLocalCli: boolean;
    httpCloseCode?: number;
    httpOutput?: string;
    isolatedDockerConfig?: string;
  }) {
    const local = require(LOCAL_DIST);
    const runner = require(RUNNER_DIST);
    const childProcess = require(CHILD_PROCESS_DIST) as typeof import("node:child_process");
    const originalRunCapture = runner.runCapture;
    const originalPrepareOllamaApiExecution = local.prepareOllamaApiExecution;
    const cliCommands: string[][] = [];
    const httpCommands: string[][] = [];
    const httpEnvs: NodeJS.ProcessEnv[] = [];
    let cleanupCalls = 0;

    runner.runCapture = () => (setup.hasLocalCli ? "/usr/bin/ollama" : "");

    const spawnSync = vi
      .spyOn(childProcess, "spawnSync")
      .mockImplementation((file: unknown, args: unknown) => {
        cliCommands.push([String(file), ...(((args as string[]) ?? []) as string[]).map(String)]);
        return { status: 0, signal: null, output: [], pid: 1, stdout: "", stderr: "" } as never;
      });
    local.prepareOllamaApiExecution = (
      command: readonly string[],
      host: string,
      _options: NonNullable<Parameters<typeof originalPrepareOllamaApiExecution>[2]>,
    ) => {
      const prepared = {
        env: { DOCKER_CONFIG: setup.isolatedDockerConfig ?? "/tmp/test-docker-config" },
        isolatedCredentialConfig: true,
        cleanup: () => {
          cleanupCalls += 1;
          return { ok: true as const };
        },
      };
      return {
        command:
          command[0] === "curl" ? local.getOllamaApiCommand(command.slice(1), host) : [...command],
        env: { ...prepared.env, DOCKER_CONTEXT: "default" },
        cleanup: () => {
          prepared.cleanup();
        },
      };
    };
    const spawn = vi
      .spyOn(childProcess, "spawn")
      .mockImplementation((file: unknown, args, options) => {
        httpCommands.push([String(file), ...(((args as string[]) ?? []) as string[]).map(String)]);
        httpEnvs.push((options?.env ?? {}) as NodeJS.ProcessEnv);
        const child = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
        };
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        process.nextTick(() => {
          const closeCode = setup.httpCloseCode ?? 0;
          const output = closeCode === 0 ? (setup.httpOutput ?? "") + '{"status":"success"}\n' : "";
          child.stdout.end(output, () => {
            setImmediate(() => child.emit("close", closeCode));
          });
        });
        return child as never;
      });

    local.setResolvedOllamaHost(setup.host);
    delete require.cache[PROXY_DIST];
    const proxy = require(PROXY_DIST) as typeof import("./proxy");
    return {
      proxy,
      cliCommands,
      httpCommands,
      httpEnvs,
      get cleanupCalls() {
        return cleanupCalls;
      },
      restore() {
        delete require.cache[PROXY_DIST];
        runner.runCapture = originalRunCapture;
        local.prepareOllamaApiExecution = originalPrepareOllamaApiExecution;
        spawnSync.mockRestore();
        spawn.mockRestore();
        local.setResolvedOllamaHost(null);
      },
    };
  }

  let active: ReturnType<typeof loadProxyForDispatch> | null = null;

  afterEach(() => {
    active?.restore();
    active = null;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("pulls through Docker when the daemon resolves on the Windows host (#10553)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    active = loadProxyForDispatch({
      host: "host.docker.internal",
      hasLocalCli: true,
      isolatedDockerConfig: "/tmp/credential-free-docker",
    });

    const result = await active.proxy.pullOllamaModel("qwen3.5:9b");

    expect(result).toBe(true);
    expect(active.httpCommands.map((command) => command[0])).toContain("docker");
    const request = active.httpCommands[0];
    expect(request).toEqual(
      expect.arrayContaining([
        "run",
        "--rm",
        "docker.io/curlimages/curl@sha256:d9b4541e214bcd85196d6e92e2753ac6d0ea699f0af5741f8c6cccbfcf00ef4b",
        "-X",
        "POST",
        "Content-Type: application/json",
        "http://host.docker.internal:11434/api/pull",
      ]),
    );
    expect(JSON.parse(request[request.indexOf("-d") + 1])).toEqual({
      model: "qwen3.5:9b",
      stream: true,
    });
    expect(active.cliCommands.map((command) => command[0])).not.toContain("bash");
    expect(active.httpEnvs[0]?.DOCKER_CONFIG).toBe("/tmp/credential-free-docker");
    expect(active.cleanupCalls).toBe(1);
  });

  it("pulls over HTTP when a loopback daemon has no local ollama binary (#7472)", async () => {
    // WSL mirrored networking: the Windows daemon answers on 127.0.0.1, so the
    // resolved host reads local while WSL still has no `ollama` to shell out to.
    vi.spyOn(console, "log").mockImplementation(() => {});
    active = loadProxyForDispatch({ host: "127.0.0.1", hasLocalCli: false });

    await active.proxy.pullOllamaModel("qwen3.5:9b");

    expect(active.httpCommands.map((command) => command[0])).toContain("curl");
    expect(active.cliCommands.map((command) => command[0])).not.toContain("bash");
  });

  it.each([
    ["above the total", 110, 100, "pulling layer: 100%", "110%"],
    ["below zero", -5, 100, "pulling layer: 0%", "-5%"],
  ])(
    "keeps HTTP pull progress within 0 to 100 percent when completed is %s",
    async (_label, completed, total, shown, hidden) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      active = loadProxyForDispatch({
        host: "127.0.0.1",
        hasLocalCli: false,
        httpOutput: `${JSON.stringify({ status: "pulling layer", completed, total })}\n`,
      });

      await active.proxy.pullOllamaModel("qwen3.5:9b");

      const lines = log.mock.calls.map(([message]) => String(message)).join("\n");
      expect(lines).toContain(shown);
      expect(lines).not.toContain(hidden);
    },
  );

  it("keeps the CLI pull when a local ollama binary is installed", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    active = loadProxyForDispatch({ host: "127.0.0.1", hasLocalCli: true });

    await active.proxy.pullOllamaModel("qwen3.5:9b");

    expect(active.cliCommands.map((command) => command[0])).toContain("bash");
    expect(active.httpCommands.map((command) => command[0])).not.toContain("curl");
  });

  it("reports a Windows-host connection timeout instead of the configured pull limit (#10259)", async () => {
    vi.stubEnv("NEMOCLAW_OLLAMA_PULL_TIMEOUT", "1800");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    active = loadProxyForDispatch({
      host: "host.docker.internal",
      hasLocalCli: false,
      httpCloseCode: 28,
    });
    vi.spyOn(performance, "now").mockReturnValueOnce(1_000).mockReturnValueOnce(11_200);

    const result = await active.proxy.pullOllamaModel("qwen3.5:9b");

    const errors = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
    expect(result).toBe(false);
    expect(errors).toContain("Model pull connection timed out after 10 seconds.");
    expect(errors).toContain("The wall-clock limit of 30 minutes was not reached.");
    expect(errors).not.toContain("Model pull timed out after 30 minutes.");
  });

  it("reports the configured wall-clock limit when the HTTP pull reaches it (#10259)", async () => {
    vi.stubEnv("NEMOCLAW_OLLAMA_PULL_TIMEOUT", "1800");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    active = loadProxyForDispatch({
      host: "host.docker.internal",
      hasLocalCli: false,
      httpCloseCode: 28,
    });
    vi.spyOn(performance, "now").mockReturnValueOnce(1_000).mockReturnValueOnce(1_801_000);

    const result = await active.proxy.pullOllamaModel("qwen3.5:9b");

    const errors = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
    expect(result).toBe(false);
    expect(errors).toContain("Model pull timed out after 30 minutes.");
    expect(errors).not.toContain("Model pull connection timed out");
  });
});

type SpawnAdapterOptions = Parameters<
  typeof import("../local-adapter-lifecycle").spawnDetachedNodeAdapter
>[0];

describe("ollama auth proxy spawn env bind-probe override (#10240)", () => {
  const OVERRIDE = "NEMOCLAW_OLLAMA_PROXY_SKIP_BIND_PROBE";
  const tempHomes: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    delete require.cache[LIFECYCLE_DIST];
    delete require.cache[PROXY_DIST];
    while (tempHomes.length > 0) {
      fs.rmSync(tempHomes.pop() as string, { force: true, recursive: true });
    }
  });

  // The spawn env map alone never dropped the override: spawnOllamaAuthProxy
  // hands the map to buildSubprocessEnv, whose allowlist carries no NEMOCLAW_
  // name, and that is where the operator's value was lost. Assert the same
  // composition the spawn performs so a narrowed merge is caught here.
  function proxyChildEnv(backendUrl: string | null): Record<string, string> {
    const proxy = require(PROXY_DIST) as typeof import("./proxy");
    const { buildSubprocessEnv } = require(
      SUBPROCESS_ENV_DIST,
    ) as typeof import("../../subprocess-env");
    return buildSubprocessEnv(proxy.buildOllamaAuthProxySpawnEnv("token", backendUrl)) as Record<
      string,
      string
    >;
  }

  it("reaches the spawned proxy when the operator sets it to 1", () => {
    vi.stubEnv(OVERRIDE, "1");

    expect(proxyChildEnv(null)[OVERRIDE]).toBe("1");
  });

  it("stays absent when the operator does not set it, so the proxy enforces the probe", () => {
    vi.stubEnv(OVERRIDE, undefined);

    expect(proxyChildEnv(null)).not.toHaveProperty(OVERRIDE);
  });

  it.each(["true", "0", ""])(
    "stays absent for %j, matching the proxy's own strict check",
    (value) => {
      vi.stubEnv(OVERRIDE, value);

      expect(proxyChildEnv(null)).not.toHaveProperty(OVERRIDE);
    },
  );

  it("still carries the proxy's own spawn variables, which the allowlist also omits", () => {
    vi.stubEnv(OVERRIDE, undefined);

    const env = proxyChildEnv("http://127.0.0.1:11434");

    expect(env.OLLAMA_PROXY_TOKEN).toBe("token");
    expect(env.OLLAMA_BACKEND_URL).toBe("http://127.0.0.1:11434");
    expect(env[PROXY_STATUS_ENV]).toBeTruthy();
  });

  // The helper above only proves the map and the filter agree. Drive the real
  // spawn too: re-inlining the env object at the call site is the exact shape
  // #10240 reported, and it would leave every assertion above green.
  function startProxyCapturingSpawn(): { spawned: SpawnAdapterOptions | null; stderr: string } {
    const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nemoclaw-proxy-spawn-"));
    tempHomes.push(home);
    vi.stubEnv("HOME", home);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    delete require.cache[LIFECYCLE_DIST];
    delete require.cache[PROXY_DIST];
    const lifecycle = require(LIFECYCLE_DIST) as typeof import("../local-adapter-lifecycle");
    const runner = require(RUNNER_DIST);
    const originalSpawn = lifecycle.spawnDetachedNodeAdapter;
    const originalRunCapture = runner.runCapture;
    let spawned: SpawnAdapterOptions | null = null;

    try {
      // An unowned PID makes the readiness poll fail on its first attempt, so
      // startup returns without sleeping. The spawn options are what matter.
      lifecycle.spawnDetachedNodeAdapter = (options) => {
        spawned = options;
        return { pid: 0x7fff_ffff, unref() {} } as never;
      };
      runner.runCapture = () => "";
      const proxy = require(PROXY_DIST) as typeof import("./proxy");

      proxy.startOllamaAuthProxy("http://127.0.0.1:11434");
    } finally {
      lifecycle.spawnDetachedNodeAdapter = originalSpawn;
      runner.runCapture = originalRunCapture;
    }

    return { spawned, stderr: errorSpy.mock.calls.map(([message]) => String(message)).join("\n") };
  }

  it("reaches the real spawn call, not just the helper", () => {
    vi.stubEnv(OVERRIDE, "1");

    const { spawned } = startProxyCapturingSpawn();

    expect(spawned).not.toBeNull();
    const childEnv = spawned!.buildEnv(spawned!.env);
    expect(childEnv[OVERRIDE]).toBe("1");
  });

  // The proxy writes its own SECURITY PROBE SKIPPED warning, but the managed
  // launch discards its stdio, so the host has to say it (#9846 owns the
  // durable record). Without this the operator sees an ordinary success.
  it("warns on the host that the loopback bind check was disabled", () => {
    vi.stubEnv(OVERRIDE, "1");

    const { stderr } = startProxyCapturingSpawn();

    expect(stderr).toContain("SECURITY PROBE SKIPPED");
    expect(stderr).toContain(OVERRIDE);
    expect(stderr).toContain("selected backend");
    expect(stderr).toContain("bypasses");
  });

  it("prints no skip warning when the override is absent", () => {
    vi.stubEnv(OVERRIDE, undefined);

    const { spawned, stderr } = startProxyCapturingSpawn();

    expect(spawned!.env).not.toHaveProperty(OVERRIDE);
    expect(stderr).not.toContain("SECURITY PROBE SKIPPED");
  });
});

describe("isProxyHealthy with a live proxy PID", () => {
  const tempHomes: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    delete require.cache[LIFECYCLE_DIST];
    delete require.cache[PROXY_DIST];
    while (tempHomes.length > 0) {
      fs.rmSync(tempHomes.pop() as string, { force: true, recursive: true });
    }
  });

  // The persisted PID matches a running proxy in every case below. Only the
  // curl result differs, so a PID-based fallback would report all of them healthy.
  function probeHealth(
    curl: { status: number; curlStatus?: number; body?: string },
    prepareToken: (tokenPath: string) => void = () => {},
  ) {
    const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nemoclaw-proxy-health-"));
    tempHomes.push(home);
    vi.stubEnv("HOME", home);
    delete require.cache[LIFECYCLE_DIST];
    delete require.cache[PROXY_DIST];
    const lifecycle = require(LIFECYCLE_DIST) as typeof import("../local-adapter-lifecycle");
    const stateDir = lifecycle.SHARED_LOCAL_ADAPTER_STATE_DIR;
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(stateDir, "ollama-auth-proxy.pid"), "4242", { mode: 0o600 });
    const tokenPath = path.join(stateDir, "ollama-proxy-token");
    fs.writeFileSync(tokenPath, "token", { mode: 0o600 });
    prepareToken(tokenPath);
    const runner = require(RUNNER_DIST);
    const childProcess = require(CHILD_PROCESS_DIST) as typeof import("node:child_process");
    const originalRunCapture = runner.runCapture;
    runner.runCapture = () => "node /opt/nemoclaw/scripts/ollama-auth-proxy.mts";
    const request: { args: string[]; authConfig: string } = { args: [], authConfig: "" };
    // Play curl: write the response body where the probe asked for it and read
    // the auth config now, because the probe deletes it when it returns.
    const spawnSync = vi.spyOn(childProcess, "spawnSync").mockImplementation(((
      _command: string,
      args: string[],
    ) => {
      request.args = args;
      request.authConfig = fs.readFileSync(args[args.indexOf("--config") + 1], "utf8");
      fs.writeFileSync(args[args.indexOf("-o") + 1], curl.body ?? "");
      return {
        status: curl.curlStatus ?? 0,
        stdout: String(curl.status),
        stderr: "",
        signal: null,
        output: [],
        pid: 1,
      };
    }) as unknown as typeof childProcess.spawnSync);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const proxy = require(PROXY_DIST) as typeof import("./proxy");
      const healthy = proxy.isProxyHealthy();
      return {
        healthy,
        request,
        calls: spawnSync.mock.calls.length,
        stderr: errorSpy.mock.calls.map(([message]) => String(message)).join("\n"),
      };
    } finally {
      runner.runCapture = originalRunCapture;
    }
  }

  const MODEL_LIST = JSON.stringify({ models: [{ name: "llama3.2:latest" }] });

  it.each([
    ["answers 502 because Ollama is down", { status: 502 }, false],
    ["refuses the connection", { status: 0, curlStatus: 7 }, false],
    ["rejects the token", { status: 401 }, false],
    ["answers 200 with something other than a model list", { status: 200, body: "ok" }, false],
    ["serves its model list", { status: 200, body: MODEL_LIST }, true],
  ] as const)("when the live proxy %s", (_state, curl, healthy) => {
    expect(probeHealth(curl).healthy).toBe(healthy);
  });

  // The status cases above pass for any request. This keeps the decision tied
  // to the authenticated model-list route, not another endpoint or an
  // unauthenticated call.
  it("asks the proxy for its model list with the persisted bearer token", () => {
    const { request, calls } = probeHealth({ status: 200, body: MODEL_LIST });

    expect(calls).toBe(1);
    expect(request.args.at(-1)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/tags$/);
    expect(request.authConfig).toContain("Authorization: Bearer token");
  });

  it("rejects a symbolic-link token before sending an authenticated request", () => {
    expect(() =>
      probeHealth({ status: 200, body: MODEL_LIST }, (tokenPath) => {
        const target = `${tokenPath}.target`;
        fs.renameSync(tokenPath, target);
        fs.symlinkSync(target, tokenPath);
      }),
    ).toThrow("Cannot safely read Ollama auth proxy state");
    const childProcess = require(CHILD_PROCESS_DIST) as typeof import("node:child_process");
    expect(childProcess.spawnSync).not.toHaveBeenCalled();
  });

  // Callers only get a Boolean, so the wrapper has to print what the probe
  // learned or the operator never sees which side to fix.
  it.each([
    ["answers 502 because Ollama is down", { status: 502 }, "Verify host Ollama"],
    ["refuses the connection", { status: 0, curlStatus: 7 }, "is unreachable on"],
    ["rejects the token", { status: 401 }, "rotate the proxy token"],
    [
      "answers 200 with something other than a model list",
      { status: 200, body: "ok" },
      "not a valid",
    ],
  ] as const)("names the endpoint and next step when the live proxy %s", (_state, curl, hint) => {
    const { healthy, stderr } = probeHealth(curl);

    expect(healthy).toBe(false);
    expect(stderr).toContain("/api/tags");
    expect(stderr).toContain(hint);
    expect(stderr).not.toContain("Bearer");
  });

  it("prints nothing when the live proxy serves its model list", () => {
    expect(probeHealth({ status: 200, body: MODEL_LIST }).stderr).toBe("");
  });
});
