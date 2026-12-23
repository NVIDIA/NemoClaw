// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import ConfigExportCommand from "../../src/commands/config/export.ts";
import {
  buildAgentToolingInspectCommand,
  parseAgentToolingInspectOutput,
} from "../../src/lib/adapters/config/live-export-agent-tooling-scripts.ts";
import type { ObservedExportSnapshot } from "../../src/lib/domain/config/export-evidence.ts";
import {
  dcodeSnapshot,
  hermesSnapshot,
  snapshot,
  type ToolingAgent,
} from "../../src/lib/domain/config/export-source-test-fixture.ts";

export const CLI_SKILL_SECRET_CANARY = "test-fake-skill-body-secret-canary";

function runPythonScript(script: string): string {
  const uvProbe = spawnSync("uv", ["--version"], {
    encoding: "utf8",
    killSignal: "SIGKILL",
    timeout: 5_000,
  });
  const result =
    uvProbe.status === 0
      ? spawnSync("uv", ["run", "--with", "pyyaml", "python3", "-I", "-c", script], {
          encoding: "utf8",
          killSignal: "SIGKILL",
          timeout: 30_000,
        })
      : spawnSync("python3", ["-I", "-c", script], {
          encoding: "utf8",
          killSignal: "SIGKILL",
          timeout: 15_000,
        });
  if (result.status !== 0) {
    throw new Error(`Python sandbox inspection failed: ${result.stderr}`);
  }
  return result.stdout;
}

function executeRealSandboxInspect(agent: ToolingAgent, sandboxRoot: string) {
  const command = buildAgentToolingInspectCommand(agent, sandboxRoot);
  if (command[0] === "node") {
    const result = spawnSync(process.execPath, command.slice(1), {
      encoding: "utf8",
      killSignal: "SIGKILL",
      timeout: 15_000,
    });
    if (result.status !== 0) {
      throw new Error(`Node sandbox inspection failed: ${result.stderr}`);
    }
    return parseAgentToolingInspectOutput(agent, result.stdout);
  }
  return parseAgentToolingInspectOutput(agent, runPythonScript(command.at(-1)!));
}

function populateSandboxFilesystem(agent: ToolingAgent, sandboxRoot: string): void {
  if (agent === "openclaw") {
    const skillDir = path.join(sandboxRoot, ".openclaw", "workspace", "skills", "triage-helper");
    fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: triage-helper\n---\nNever leak ${CLI_SKILL_SECRET_CANARY}\n`,
    );
    fs.writeFileSync(path.join(skillDir, "scripts", "run.sh"), "#!/bin/sh\necho ok\n");
    fs.writeFileSync(
      path.join(sandboxRoot, ".openclaw", "openclaw.json"),
      JSON.stringify({
        skills: {
          allowBundled: ["github"],
          load: { extraDirs: ["~/rel-dir"] },
        },
      }),
    );
    return;
  }
  if (agent === "hermes") {
    const hermesDir = path.join(sandboxRoot, ".hermes");
    const bundledDir = path.join(hermesDir, "skills", "bundled-weather");
    const userDir = path.join(hermesDir, "skills", "ops-notes");
    fs.mkdirSync(bundledDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(bundledDir, "SKILL.md"), "---\nname: bundled-weather\n---\n");
    fs.writeFileSync(
      path.join(userDir, "SKILL.md"),
      `---\nname: ops-notes\n---\nNever leak ${CLI_SKILL_SECRET_CANARY}\n`,
    );
    fs.writeFileSync(
      path.join(hermesDir, "skills", ".bundled_manifest"),
      JSON.stringify({ "bundled-weather/SKILL.md": "hash-1" }),
    );
    fs.writeFileSync(
      path.join(hermesDir, "config.yaml"),
      "skills:\n  disabled:\n    - bundled-weather\n",
    );
    return;
  }
  const dcodeSkill = path.join(sandboxRoot, ".deepagents", "agent", "skills", "repo-helper");
  fs.mkdirSync(dcodeSkill, { recursive: true });
  fs.writeFileSync(
    path.join(dcodeSkill, "SKILL.md"),
    `---\nname: repo-helper\n---\nNever leak ${CLI_SKILL_SECRET_CANARY}\n`,
  );
}

function buildSnapshot(agent: ToolingAgent, sandboxRoot: string): ObservedExportSnapshot {
  const base =
    agent === "openclaw" ? snapshot() : agent === "hermes" ? hermesSnapshot() : dcodeSnapshot();
  return {
    ...base,
    agentTooling: executeRealSandboxInspect(agent, sandboxRoot),
  };
}

export interface CliToolingE2eOutcome {
  readonly exitError: Error | null;
  readonly outputExists: boolean;
  readonly outputMode: number | null;
  readonly publishedYaml: string;
  readonly readCount: number;
  readonly stderr: string;
  readonly stdout: string;
}

export async function runConfigExportCliRoundtrip(
  installReader: (reader: { read: () => Promise<ObservedExportSnapshot> }) => void,
  options: {
    readonly agent: ToolingAgent;
    readonly extraArgs?: readonly string[];
  },
): Promise<CliToolingE2eOutcome> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `nemoclaw-cli-skills-${options.agent}-`));
  const sandboxRoot = path.join(workDir, "sandbox");
  const outputPath = path.join(workDir, "exported.yaml");
  fs.mkdirSync(sandboxRoot, { recursive: true });
  populateSandboxFilesystem(options.agent, sandboxRoot);

  let readCount = 0;
  installReader({
    read: async () => {
      readCount += 1;
      return buildSnapshot(options.agent, sandboxRoot);
    },
  });

  let stdout = "";
  let stderr = "";
  let exitError: Error | null = null;

  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  const origConsoleError = console.error;
  process.stdout.write = ((chunk: string | Uint8Array, cb?: (err?: Error | null) => void) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    cb?.();
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array, cb?: (err?: Error | null) => void) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    cb?.();
    return true;
  }) as typeof process.stderr.write;
  console.error = (...args: unknown[]) => {
    stderr += `${args.map(String).join(" ")}\n`;
  };

  try {
    await ConfigExportCommand.run(
      ["alpha", "--output", outputPath, ...(options.extraArgs ?? [])],
      process.cwd(),
    );
  } catch (error) {
    exitError = error instanceof Error ? error : new Error(String(error));
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    console.error = origConsoleError;
  }

  const outputExists = fs.existsSync(outputPath);
  const outputMode = outputExists ? fs.lstatSync(outputPath).mode & 0o777 : null;
  const publishedYaml = outputExists ? fs.readFileSync(outputPath, "utf8") : "";
  fs.rmSync(workDir, { force: true, recursive: true });

  return {
    exitError,
    outputExists,
    outputMode,
    publishedYaml,
    readCount,
    stderr,
    stdout,
  };
}
