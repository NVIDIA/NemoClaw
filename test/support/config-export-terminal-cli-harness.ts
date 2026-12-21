// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import ConfigExportCommand from "../../src/commands/config/export";
import type {
  ExportSnapshotReader,
  ObservedExportSnapshot,
} from "../../src/lib/domain/config/export-evidence";
import {
  braveSnapshot,
  dcodeSnapshot,
  entry,
  hermesImageRef,
  hermesProfileInput,
  hermesSnapshot,
  managedWorkload,
  profileInput,
  snapshot,
} from "../../src/lib/domain/config/export-source-test-fixture";
import {
  getHermesDashboardRegistryFields,
  resolveHermesDashboardOnboardState,
} from "../../src/lib/onboard/hermes-dashboard";

export const CLI_TERMINAL_SECRET_CANARY = "sk-cli-terminal-export-secret-canary-9876543210";

export type CliTerminalScenario =
  | "openclaw-default"
  | "openclaw-remote-bind"
  | "openclaw-brave"
  | "openclaw-high-port"
  | "hermes-default"
  | "hermes-dual-port"
  | "deepagents-default"
  | "pi-unsupported";

const piImageRef = "ghcr.io/nvidia/nemoclaw/pi-sandbox@sha256:" + "e".repeat(64);

function buildScenarioSnapshot(scenario: CliTerminalScenario): ObservedExportSnapshot {
  switch (scenario) {
    case "openclaw-default":
      return snapshot();
    case "openclaw-remote-bind":
      return snapshot({
        registry: entry({
          dashboardPort: 19_000,
          dashboardRemoteBindPrepared: true,
          workload: managedWorkload(
            profileInput({
              dashboard: {
                agent: "openclaw",
                mode: "remote",
                url: "http://127.0.0.1:19000",
                port: 19_000,
                bindAddress: "0.0.0.0",
                wslExposure: false,
              },
            }),
          ),
        }),
      });
    case "openclaw-brave":
      return braveSnapshot();
    case "openclaw-high-port":
      return snapshot({
        registry: entry({
          dashboardPort: 65_500,
          workload: managedWorkload(
            profileInput({
              dashboard: {
                agent: "openclaw",
                mode: "loopback",
                url: "http://127.0.0.1:65500",
                port: 65_500,
                bindAddress: "127.0.0.1",
                wslExposure: false,
              },
            }),
          ),
        }),
      });
    case "hermes-default":
      return hermesSnapshot();
    case "hermes-dual-port": {
      const state = resolveHermesDashboardOnboardState({
        agentName: "hermes",
        effectivePort: 19_000,
        env: {
          NEMOCLAW_HERMES_DASHBOARD: "1",
          NEMOCLAW_DASHBOARD_PORT: "19000",
          NEMOCLAW_HERMES_DASHBOARD_PORT: "19000",
          NEMOCLAW_HERMES_DASHBOARD_INTERNAL_PORT: "19120",
          NEMOCLAW_HERMES_DASHBOARD_TUI: "1",
        },
      });
      return hermesSnapshot({
        ...getHermesDashboardRegistryFields(state),
        dashboardPort: 19_000,
        hermesApiPort: 8643,
        workload: managedWorkload(
          {
            ...hermesProfileInput(),
            dashboard: {
              agent: "hermes",
              mode: "loopback-forwarded",
              url: "http://127.0.0.1:19000",
              browserUrl: "http://127.0.0.1:19000",
              publicPort: 19_000,
              internalPort: 19_120,
              tuiEnabled: true,
            },
          },
          hermesImageRef,
        ),
      });
    }
    case "deepagents-default":
      return dcodeSnapshot();
    case "pi-unsupported":
      return snapshot({
        registry: entry({ agent: "pi", imageTag: piImageRef }),
        sandbox: { ...snapshot().sandbox, imageRef: piImageRef },
      });
    default:
      scenario satisfies never;
      throw new Error("Unexpected CLI terminal scenario.");
  }
}

export interface CliTerminalRoundtripResult {
  readonly exitError: Error | null;
  readonly outputExists: boolean;
  readonly outputMode: number | null;
  readonly publishedYaml: string;
  readonly readCount: number;
  readonly stderr: string;
  readonly stdout: string;
}

export async function runConfigExportTerminalCliRoundtrip(
  bindReader: (reader: ExportSnapshotReader) => void,
  options: {
    readonly scenario: CliTerminalScenario;
    readonly extraArgs?: readonly string[];
    readonly stdoutMode?: boolean;
  },
): Promise<CliTerminalRoundtripResult> {
  const observed = buildScenarioSnapshot(options.scenario);
  let readCount = 0;
  bindReader({
    read: async () => {
      readCount += 1;
      return structuredClone(observed);
    },
  });

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-cli-terminal-export-"));
  const outputPath = path.join(tempRoot, "exported.yaml");
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalConsoleLog = console.log;
  const originalConsoleError = console.error;
  const previousEnvSecret = process.env.OPENAI_API_KEY;

  process.env.OPENAI_API_KEY = CLI_TERMINAL_SECRET_CANARY;
  process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ) => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    done?.();
    return true;
  }) as typeof process.stdout.write;
  console.log = (...values: unknown[]) => {
    stdoutChunks.push(`${values.map(String).join(" ")}\n`);
  };
  console.error = (...values: unknown[]) => {
    stderrChunks.push(`${values.map(String).join(" ")}\n`);
  };

  let exitError: Error | null = null;
  try {
    const outputArg = options.stdoutMode ? "-" : outputPath;
    try {
      await ConfigExportCommand.run(
        ["alpha", "--output", outputArg, ...(options.extraArgs ?? [])],
        process.cwd(),
      );
    } catch (error) {
      exitError = error instanceof Error ? error : new Error(String(error));
    }
    const outputExists = fs.existsSync(outputPath);
    const outputMode = outputExists ? fs.statSync(outputPath).mode & 0o777 : null;
    const publishedYaml = options.stdoutMode
      ? stdoutChunks.join("")
      : outputExists
        ? fs.readFileSync(outputPath, "utf8")
        : "";
    return {
      exitError,
      outputExists,
      outputMode,
      publishedYaml,
      readCount,
      stderr: stderrChunks.join(""),
      stdout: stdoutChunks.join(""),
    };
  } finally {
    process.stdout.write = originalStdoutWrite;
    console.log = originalConsoleLog;
    console.error = originalConsoleError;
    if (previousEnvSecret === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousEnvSecret;
    fs.rmSync(tempRoot, { force: true, recursive: true });
  }
}
