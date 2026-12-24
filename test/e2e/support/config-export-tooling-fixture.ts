// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildAgentToolingInspectCommand,
  parseAgentToolingInspectOutput,
} from "../../../src/lib/adapters/config/live-export-agent-tooling-scripts.ts";
import { exportSnapshots } from "../../../src/lib/actions/config/export-test-fixture.ts";
import { V1_IMAGE_REF_PLACEHOLDER } from "../../../src/lib/domain/config/export-document.ts";
import {
  dcodeSnapshot,
  emptyObservedTooling,
  hermesSnapshot,
  toolingSnapshot,
  type ToolingAgent,
} from "../../../src/lib/domain/config/export-source-test-fixture.ts";
import { V1ALPHA1_CHECKED_REVISION } from "../../../src/lib/domain/config/v1alpha1-checked-revision.ts";
import { summarizeV1Parse, type V1ParseSummary } from "../../support/v1-parse-consumer.ts";
import {
  DEEPAGENTS_LIVE_EXPORT_TARGET_ID,
  DEEPAGENTS_TOOLING_SECRET_CANARY,
  DEEPAGENTS_TOOLING_SKILL_DIR,
  DEEPAGENTS_TOOLING_SKILL_NAME,
  type DeepAgentsToolingConfigExportPublishedEvidence,
  buildRestoreDeepAgentsToolingScript,
  buildStageDeepAgentsSkillScript,
  verifyDeepAgentsToolingConfigExportIfSelected,
  verifyDeepAgentsToolingConfigExportLive,
} from "../fixtures/deepagents-tooling-config-export-live.ts";
import {
  HERMES_LIVE_PUBLISHED_TOOLING,
  HERMES_TOOLING_SKILL_NAME,
  HERMES_TOOLING_SKILL_SECRET_CANARY,
  assertHermesToolingAndConfigExport,
  buildRestoreHermesToolingScript,
  buildStageHermesToolingScript,
} from "../fixtures/hermes-tooling-config-export-live.ts";
import {
  type OpenClawToolingConfigExportPublishedEvidence,
  verifyOpenClawToolingConfigExportLive,
} from "../fixtures/openclaw-tooling-config-export-live.ts";
import { parseConfigExport } from "../live/config-export/config-export-validation.ts";

export { toolingSnapshot, type ToolingAgent };

export async function renderToolingExport(agent: ToolingAgent): Promise<string> {
  const source = toolingSnapshot(agent);
  const exported = await exportSnapshots([source]);
  if (!exported.outcome.ok) {
    throw new Error(`expected tooling export for ${agent} to succeed`);
  }
  return exported.writeStdout.mock.calls[0]![0];
}

export function passingOpenClawToolingEvidence(): OpenClawToolingConfigExportPublishedEvidence {
  return {
    outcome: "published",
    agentMatches: true,
    consumerChecked: true,
    consumerPassed: true,
    credentialValuesOmitted: true,
    harnessToolSettingsMatch: true,
    reportLinesMatch: true,
    skillsMatch: true,
  };
}

export async function runMockedOpenClawToolingLiveFixture(options: {
  readonly endpointUrl?: string;
  readonly refusedDiagnosticLeaksTransport?: boolean;
}) {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "nemoclaw-oc-e2e-home-"));
  const disposables: Array<() => void> = [];
  const writtenJson: Array<{ name: string; payload: unknown }> = [];
  const writtenText: Array<{ name: string; content: string }> = [];
  const hostCalls: string[][] = [];

  try {
    fs.mkdirSync(path.join(home, ".nemoclaw"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".nemoclaw", "sandboxes.json"),
      JSON.stringify({
        sandboxes: {
          alpha: {
            name: "alpha",
            agent: "openclaw",
            credentialEnv: "COMPATIBLE_API_KEY",
            endpointUrl: options.endpointUrl ?? "https://inference.example/v1",
            gatewayName: "nemoclaw",
            gatewayPort: 8080,
            workload: { kind: "managed-image", reference: V1_IMAGE_REF_PLACEHOLDER },
          },
        },
      }),
    );

    const publishedRaw = await renderToolingExport("openclaw");
    const result = await verifyOpenClawToolingConfigExportLive({
      artifacts: {
        writeJson: async (name: string, payload: unknown) => {
          writtenJson.push({ name, payload });
        },
        writeText: async (name: string, content: string) => {
          writtenText.push({ name, content });
        },
      } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["artifacts"],
      cleanup: {
        trackDisposable: (_label: string, fn: () => void) => {
          disposables.push(fn);
        },
      } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["cleanup"],
      env: { HOME: home },
      expectedSkillPath: "/sandbox/.openclaw/workspace/skills/openclaw-skill-cli-fixture/SKILL.md",
      host: {
        command: async (_bin: string, args: string[]) => {
          hostCalls.push(args);
          const outIdx = args.indexOf("--output");
          const outPath = args[outIdx + 1]!;
          if ((options.endpointUrl ?? "https://").startsWith("http:")) {
            const leak = options.refusedDiagnosticLeaksTransport
              ? "\nopenshell:resolve:env:COMPATIBLE_API_KEY"
              : "";
            return {
              exitCode: 2,
              signal: null,
              timedOut: false,
              stdout: "",
              stderr: `Config export failed (unsupported).\nspec.inferenceProviders[].credential (unsupported): HTTPS required.${leak}`,
            };
          }
          fs.writeFileSync(outPath, publishedRaw);
          return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
        },
      } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["host"],
      redactionValues: ["nvapi-testHostedInferenceKey999"],
      sandbox: {
        execShell: async () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: "",
        }),
      } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["sandbox"],
      sandboxName: "alpha",
      validateWithPinnedV1: (raw: string): V1ParseSummary =>
        summarizeV1Parse({
          revision: V1ALPHA1_CHECKED_REVISION,
          document: JSON.parse(JSON.stringify(parseConfigExport(raw))),
        }),
      releasePins: {
        latestStableRelease: async () => "v0.1.0",
        releasePins: async () => ({ release: "v0.1.0", agentImages: [] }),
      },
    });
    return { result, writtenJson, writtenText, hostCalls };
  } finally {
    for (const dispose of disposables) dispose();
    fs.rmSync(home, { force: true, recursive: true });
  }
}

export function passingDeepAgentsToolingEvidence(): DeepAgentsToolingConfigExportPublishedEvidence {
  return {
    outcome: "published",
    agentMatches: true,
    cleanupSucceeded: true,
    consumerChecked: true,
    consumerPassed: true,
    credentialValuesOmitted: true,
    reportLinesMatch: true,
    skillsMatch: true,
  };
}

export async function renderDeepAgentsLiveFixtureExport(): Promise<string> {
  const base = dcodeSnapshot();
  const source = {
    ...base,
    agentTooling: emptyObservedTooling({
      skills: {
        enabledSkills: [
          {
            name: DEEPAGENTS_TOOLING_SKILL_NAME,
            path: DEEPAGENTS_TOOLING_SKILL_DIR,
            files: ["SKILL.md"],
          },
        ],
        configuredFolders: [],
        unresolvedDirectories: [],
        disabledSkills: [],
      },
    }),
  };
  const exported = await exportSnapshots([source]);
  if (!exported.outcome.ok) {
    throw new Error("expected Deep Agents live fixture export to succeed");
  }
  return exported.writeStdout.mock.calls[0]![0];
}

export async function runMockedDeepAgentsToolingLiveFixture(options: {
  readonly restoreFails?: boolean;
}) {
  const disposables: Array<() => void> = [];
  const writtenJson: Array<{ name: string; payload: unknown }> = [];
  const writtenText: Array<{ name: string; content: string }> = [];
  const hostCalls: string[][] = [];
  const sandboxShellCalls: string[] = [];

  try {
    const publishedRaw = await renderDeepAgentsLiveFixtureExport();
    let shellCount = 0;
    const result = await verifyDeepAgentsToolingConfigExportLive({
      artifacts: {
        writeJson: async (name: string, payload: unknown) => {
          writtenJson.push({ name, payload });
        },
        writeText: async (name: string, content: string) => {
          writtenText.push({ name, content });
        },
      } as unknown as Parameters<typeof verifyDeepAgentsToolingConfigExportLive>[0]["artifacts"],
      cleanup: {
        trackDisposable: (_label: string, fn: () => void) => {
          disposables.push(fn);
        },
      } as unknown as Parameters<typeof verifyDeepAgentsToolingConfigExportLive>[0]["cleanup"],
      env: {},
      host: {
        command: async (_bin: string, args: string[]) => {
          hostCalls.push(args);
          const outIdx = args.indexOf("--output");
          const outPath = args[outIdx + 1]!;
          fs.writeFileSync(outPath, publishedRaw);
          return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
        },
      } as unknown as Parameters<typeof verifyDeepAgentsToolingConfigExportLive>[0]["host"],
      redactionValues: ["nvapi-testHostedInferenceKey999"],
      releasePins: {
        latestStableRelease: async () => "v0.1.0",
        releasePins: async () => ({ release: "v0.1.0", agentImages: [] }),
      },
      sandbox: {
        execShell: async (_sandboxName: string, script: unknown) => {
          shellCount += 1;
          sandboxShellCalls.push(String(script));
          if (shellCount === 2 && options.restoreFails) {
            return {
              exitCode: 1,
              signal: null,
              timedOut: false,
              stdout: "",
              stderr: "restore failed",
            };
          }
          return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
        },
      } as unknown as Parameters<typeof verifyDeepAgentsToolingConfigExportLive>[0]["sandbox"],
      sandboxName: "alpha",
      validateWithPinnedV1: (raw: string): V1ParseSummary =>
        summarizeV1Parse({
          revision: V1ALPHA1_CHECKED_REVISION,
          document: JSON.parse(JSON.stringify(parseConfigExport(raw))),
        }),
    });
    return {
      result,
      writtenJson,
      writtenText,
      hostCalls,
      sandboxShellCalls,
      targetId: DEEPAGENTS_LIVE_EXPORT_TARGET_ID,
      verifyIfSelected: verifyDeepAgentsToolingConfigExportIfSelected,
    };
  } finally {
    for (const dispose of disposables) dispose();
  }
}

export async function runLiveShellStagingRoundtrip() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-live-skills-stage-"));
  const sandboxRoot = path.join(root, "sandbox");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(sandboxRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const hasUv = spawnSync("uv", ["--version"], { stdio: "ignore" }).status === 0;
  const hasSystemPyYaml =
    spawnSync("python3", ["-I", "-c", "import yaml"], { stdio: "ignore" }).status === 0;
  if (hasUv && !hasSystemPyYaml) {
    const shim = path.join(binDir, "python3");
    fs.writeFileSync(shim, `#!/bin/sh\nexec uv run --with pyyaml python3 "$@"\n`, { mode: 0o755 });
  }
  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
  };

  try {
    execFileSync("bash", ["-c", buildStageDeepAgentsSkillScript(sandboxRoot)], {
      env,
      encoding: "utf8",
    });
    const dcodeInspectCmd = buildAgentToolingInspectCommand(
      "langchain-deepagents-code",
      sandboxRoot,
    );
    const dcodeStdout = execFileSync(
      "bash",
      ["-c", dcodeInspectCmd[2]!, "sh", dcodeInspectCmd[4]!],
      { env, encoding: "utf8" },
    );
    const dcodeTooling = parseAgentToolingInspectOutput("langchain-deepagents-code", dcodeStdout);
    const dcodeExport = await exportSnapshots([{ ...dcodeSnapshot(), agentTooling: dcodeTooling }]);
    const dcodeYaml = dcodeExport.outcome.ok ? dcodeExport.writeStdout.mock.calls[0]![0] : "";
    execFileSync("bash", ["-c", buildRestoreDeepAgentsToolingScript(sandboxRoot)], {
      env,
      encoding: "utf8",
    });

    execFileSync("bash", ["-c", buildStageHermesToolingScript(sandboxRoot)], {
      env,
      encoding: "utf8",
    });
    const hermesInspectCmd = buildAgentToolingInspectCommand("hermes", sandboxRoot);
    const hermesStdout = execFileSync(
      "bash",
      ["-c", hermesInspectCmd[2]!, "sh", hermesInspectCmd[4]!],
      { env, encoding: "utf8" },
    );
    const hermesTooling = parseAgentToolingInspectOutput("hermes", hermesStdout);
    const hermesExport = await exportSnapshots([
      { ...hermesSnapshot(), agentTooling: hermesTooling },
    ]);
    const hermesYaml = hermesExport.outcome.ok ? hermesExport.writeStdout.mock.calls[0]![0] : "";
    execFileSync("bash", ["-c", buildRestoreHermesToolingScript(sandboxRoot)], {
      env,
      encoding: "utf8",
    });

    return {
      dcodeCleanOk: dcodeExport.outcome.ok,
      dcodeReportMatches: ["# nemoclaw-export-report: 1", "# review skills.directories"].every(
        (sub) => dcodeYaml.includes(sub),
      ),
      dcodeSecretRedacted: !dcodeYaml.includes(DEEPAGENTS_TOOLING_SECRET_CANARY),
      dcodeRestored: !fs.existsSync(
        path.join(sandboxRoot, ".deepagents", "agent", "skills", DEEPAGENTS_TOOLING_SKILL_NAME),
      ),
      hermesReportMatches: (HERMES_LIVE_PUBLISHED_TOOLING.reportSubstrings ?? []).every((sub) =>
        hermesYaml.includes(sub),
      ),
      hermesSecretRedacted:
        hermesExport.outcome.ok &&
        !hermesYaml.includes(HERMES_TOOLING_SKILL_SECRET_CANARY) &&
        hermesYaml.includes(HERMES_TOOLING_SKILL_NAME),
      hermesSkillRemoved: !fs.existsSync(
        path.join(sandboxRoot, ".hermes", "skills", HERMES_TOOLING_SKILL_NAME),
      ),
    };
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}

export function runPreexistingFixtureSkillOwnershipCheck() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-preexisting-skill-"));
  const sandboxRoot = path.join(root, "sandbox");
  const dcodeDir = path.join(
    sandboxRoot,
    ".deepagents",
    "agent",
    "skills",
    DEEPAGENTS_TOOLING_SKILL_NAME,
  );
  const hermesDir = path.join(sandboxRoot, ".hermes", "skills", HERMES_TOOLING_SKILL_NAME);
  const sentinel = "---\nname: preexisting-user-skill\n---\nKeep intact\n";
  fs.mkdirSync(dcodeDir, { recursive: true });
  fs.mkdirSync(hermesDir, { recursive: true });
  fs.writeFileSync(path.join(dcodeDir, "SKILL.md"), sentinel);
  fs.writeFileSync(path.join(hermesDir, "SKILL.md"), sentinel);

  try {
    const dcodeStage = spawnSync("bash", ["-c", buildStageDeepAgentsSkillScript(sandboxRoot)], {
      encoding: "utf8",
    });
    const dcodeRestore = spawnSync(
      "bash",
      ["-c", buildRestoreDeepAgentsToolingScript(sandboxRoot)],
      { encoding: "utf8" },
    );
    const hermesStage = spawnSync("bash", ["-c", buildStageHermesToolingScript(sandboxRoot)], {
      encoding: "utf8",
    });
    const hermesRestore = spawnSync("bash", ["-c", buildRestoreHermesToolingScript(sandboxRoot)], {
      encoding: "utf8",
    });
    return {
      dcodeStageExit: dcodeStage.status,
      dcodeStageMentionsPath: dcodeStage.stderr.includes(dcodeDir),
      dcodeRestoreExit: dcodeRestore.status,
      dcodeSkillUnchanged: fs.readFileSync(path.join(dcodeDir, "SKILL.md"), "utf8") === sentinel,
      hermesStageExit: hermesStage.status,
      hermesStageMentionsPath: hermesStage.stderr.includes(hermesDir),
      hermesRestoreExit: hermesRestore.status,
      hermesSkillUnchanged: fs.readFileSync(path.join(hermesDir, "SKILL.md"), "utf8") === sentinel,
    };
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}

export async function runInterruptedStagingReconciliationCheck() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-interrupted-stage-"));
  const sandboxRoot = path.join(root, "sandbox");
  const dcodeDir = path.join(
    sandboxRoot,
    ".deepagents",
    "agent",
    "skills",
    DEEPAGENTS_TOOLING_SKILL_NAME,
  );
  const hermesDir = path.join(sandboxRoot, ".hermes", "skills", HERMES_TOOLING_SKILL_NAME);
  fs.mkdirSync(sandboxRoot, { recursive: true });
  const disposables: Array<() => void> = [];

  try {
    let dcodeCalls = 0;
    let dcodeError = "";
    try {
      await verifyDeepAgentsToolingConfigExportLive({
        artifacts: { writeJson: async () => {}, writeText: async () => {} } as never,
        cleanup: {
          trackDisposable: (_label: string, fn: () => void) => {
            disposables.push(fn);
          },
        } as never,
        env: {},
        host: { command: async () => ({ exitCode: 0, stdout: "", stderr: "" }) } as never,
        redactionValues: [],
        sandbox: {
          execShell: async () => {
            dcodeCalls += 1;
            if (dcodeCalls === 1) {
              execFileSync("bash", ["-c", buildStageDeepAgentsSkillScript(sandboxRoot)], {
                encoding: "utf8",
              });
              throw new Error("dcode stage transport interrupted");
            }
            const res = spawnSync(
              "bash",
              ["-c", buildRestoreDeepAgentsToolingScript(sandboxRoot)],
              { encoding: "utf8" },
            );
            return {
              exitCode: res.status ?? 1,
              signal: null,
              timedOut: false,
              stdout: res.stdout,
              stderr: res.stderr,
            };
          },
        } as never,
        sandboxName: "alpha",
      });
    } catch (error) {
      dcodeError = error instanceof Error ? error.message : String(error);
    }

    let hermesCalls = 0;
    let hermesError = "";
    try {
      await assertHermesToolingAndConfigExport({
        artifacts: { writeJson: async () => {}, writeText: async () => {} } as never,
        cleanup: { trackDisposable: () => {} } as never,
        enabled: true,
        env: {},
        host: { command: async () => ({ exitCode: 0, stdout: "", stderr: "" }) } as never,
        redactionValues: [],
        sandbox: {
          execShell: async () => {
            hermesCalls += 1;
            if (hermesCalls === 1) {
              execFileSync("bash", ["-c", buildStageHermesToolingScript(sandboxRoot)], {
                encoding: "utf8",
              });
              throw new Error("hermes stage transport interrupted");
            }
            const res = spawnSync("bash", ["-c", buildRestoreHermesToolingScript(sandboxRoot)], {
              encoding: "utf8",
            });
            return {
              exitCode: res.status ?? 1,
              signal: null,
              timedOut: false,
              stdout: res.stdout,
              stderr: res.stderr,
            };
          },
        } as never,
        sandboxName: "alpha",
        verifyExport: async () => true,
      });
    } catch (error) {
      hermesError = error instanceof Error ? error.message : String(error);
    }

    return {
      dcodeCalls,
      dcodeError,
      dcodeDirAbsent: !fs.existsSync(dcodeDir),
      hermesCalls,
      hermesError,
      hermesDirAbsent: !fs.existsSync(hermesDir),
    };
  } finally {
    for (const dispose of disposables) dispose();
    fs.rmSync(root, { force: true, recursive: true });
  }
}
