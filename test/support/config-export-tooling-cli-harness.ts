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
import type { SandboxDownloadOptions } from "../../src/lib/actions/sandbox/download.ts";
import type { ObservedExportSnapshot } from "../../src/lib/domain/config/export-evidence.ts";
import {
  hermesSnapshot,
  snapshot,
  type ToolingAgent,
} from "../../src/lib/domain/config/export-source-test-fixture.ts";

export const CLI_SKILL_SECRET_CANARY = "test-fake-skill-body-secret-canary";

export type CliSkillScenario = "valid" | "duplicate-skill-name";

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

function populateSandboxFilesystem(
  agent: ToolingAgent,
  sandboxRoot: string,
  scenario: CliSkillScenario,
): void {
  if (agent === "openclaw") {
    const skillDir = path.join(sandboxRoot, ".openclaw", "workspace", "skills", "triage-helper");
    fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: triage-helper\n---\nNever leak ${CLI_SKILL_SECRET_CANARY}\n`,
    );
    fs.writeFileSync(path.join(skillDir, "scripts", "run.sh"), "#!/bin/sh\necho ok\n");
    if (scenario === "duplicate-skill-name") {
      const dupDir = path.join(sandboxRoot, ".openclaw", "skills", "triage-helper-copy");
      fs.mkdirSync(dupDir, { recursive: true });
      fs.writeFileSync(path.join(dupDir, "SKILL.md"), "---\nname: triage-helper\n---\nDuplicate\n");
    }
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
    "bundled-weather:0123456789abcdef\n",
  );
  if (scenario === "duplicate-skill-name") {
    const extDir = path.join(sandboxRoot, "extra-hermes-skills", "ops-notes-dup");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, "SKILL.md"), "---\nname: ops-notes\n---\nDuplicate\n");
    fs.writeFileSync(
      path.join(hermesDir, "config.yaml"),
      `skills:\n  external_dirs:\n    - ${path.join(sandboxRoot, "extra-hermes-skills")}\n`,
    );
    return;
  }
  fs.writeFileSync(path.join(hermesDir, "config.yaml"), "skills:\n  disabled: []\n");
}

function buildSnapshot(agent: ToolingAgent, sandboxRoot: string): ObservedExportSnapshot {
  const base = agent === "openclaw" ? snapshot() : hermesSnapshot();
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
  readonly skillsDirExists: boolean;
  readonly exportedSkillFiles: readonly string[];
  readonly readCount: number;
  readonly stderr: string;
  readonly stdout: string;
}

function listExportedFiles(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const results: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) results.push(nextRel);
    }
  };
  walk(rootDir, "");
  return results.sort();
}

export async function runConfigExportCliRoundtrip(
  installReader: (reader: { read: () => Promise<ObservedExportSnapshot> }) => void,
  installDownload: (download: (opts: SandboxDownloadOptions) => Promise<unknown>) => void,
  options: {
    readonly agent: ToolingAgent;
    readonly scenario?: CliSkillScenario;
    readonly extraArgs?: readonly string[];
    readonly customSkillsDirName?: string;
  },
): Promise<CliToolingE2eOutcome> {
  const scenario = options.scenario ?? "valid";
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `nemoclaw-cli-skills-${options.agent}-`));
  const sandboxRoot = path.join(workDir, "sandbox");
  const outputPath = path.join(workDir, "exported.yaml");
  const skillsDir = options.customSkillsDirName
    ? path.join(workDir, options.customSkillsDirName)
    : path.join(workDir, "exported-skills");
  fs.mkdirSync(sandboxRoot, { recursive: true });
  populateSandboxFilesystem(options.agent, sandboxRoot, scenario);

  let readCount = 0;
  installReader({
    read: async () => {
      readCount += 1;
      return buildSnapshot(options.agent, sandboxRoot);
    },
  });
  installDownload(async (opts) => {
    fs.cpSync(opts.sandboxPath, opts.hostDest!, { recursive: true });
    return { sandboxPath: opts.sandboxPath, hostDest: opts.hostDest! };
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

  const args = [
    "alpha",
    "--output",
    outputPath,
    ...(options.customSkillsDirName ? ["--skills-dir", skillsDir] : []),
    ...(options.extraArgs ?? []),
  ];
  try {
    await ConfigExportCommand.run(args, process.cwd());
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
  const skillsDirExists = fs.existsSync(skillsDir);
  const exportedSkillFiles = listExportedFiles(skillsDir);
  fs.rmSync(workDir, { force: true, recursive: true });

  return {
    exitError,
    outputExists,
    outputMode,
    publishedYaml,
    skillsDirExists,
    exportedSkillFiles,
    readCount,
    stderr,
    stdout,
  };
}
