// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import YAML from "yaml";
import {
  MCP_BRIDGE_ALLOWED_METHODS,
  buildMcpBridgePolicyKey,
} from "../../../src/lib/actions/sandbox/mcp-bridge-policy-render.ts";
import { buildMcpBridgeProviderName } from "../../../src/lib/actions/sandbox/mcp-bridge-validation.ts";
import {
  buildAgentToolingInspectCommand,
  parseAgentToolingInspectOutput,
} from "../../../src/lib/adapters/config/live-export-agent-tooling-scripts.ts";
import { exportSnapshots } from "../../../src/lib/actions/config/export-test-fixture.ts";
import { V1_IMAGE_REF_PLACEHOLDER } from "../../../src/lib/domain/config/export-document.ts";
import {
  hermesSnapshot,
  toolingSnapshot,
  type ToolingAgent,
} from "../../../src/lib/domain/config/export-source-test-fixture.ts";
import { mcpBridgeProviderType } from "../../../src/lib/domain/mcp-credential-target.ts";
import { MINIMUM_V1_RELEASE } from "../../../src/lib/domain/config/v1-release.ts";
import { V1_RELEASE_PINS } from "../../fixtures/v1-config-consumer/v0.1.0-agent-image-pins.ts";
import {
  HERMES_LIVE_PUBLISHED_TOOLING,
  HERMES_TOOLING_MCP_ENV,
  HERMES_TOOLING_MCP_SERVER,
  HERMES_TOOLING_MCP_URL,
  HERMES_TOOLING_SKILL_NAME,
  HERMES_TOOLING_SKILL_SECRET_CANARY,
  assertHermesToolingAndConfigExport,
  buildRestoreHermesToolingScript,
  buildStageHermesToolingScript,
} from "../fixtures/hermes-tooling-config-export-live.ts";
import {
  OPENCLAW_TOOLING_MCP_ENV,
  OPENCLAW_TOOLING_MCP_SERVER,
  OPENCLAW_TOOLING_MCP_URL,
  type OpenClawToolingConfigExportPublishedEvidence,
  verifyOpenClawToolingConfigExportLive,
} from "../fixtures/openclaw-tooling-config-export-live.ts";

export { toolingSnapshot, type ToolingAgent };

const RELEASE_PINS = { ...V1_RELEASE_PINS, release: MINIMUM_V1_RELEASE };
const OPENCLAW_RELEASE_IMAGE = RELEASE_PINS.agentImages.find(({ adapters }) =>
  adapters.includes("nvidia.fabric.openclaw"),
)!.reference;

function withManagedBookingsMcp(
  source: ReturnType<typeof toolingSnapshot> | ReturnType<typeof hermesSnapshot>,
  server: string,
  url: string,
  credentialEnv: string,
) {
  const providerName = buildMcpBridgeProviderName("alpha", server);
  const policyKey = buildMcpBridgePolicyKey(server);
  const parsed = YAML.parse(source.policy.document) as {
    network_policies: Record<string, unknown>;
  };
  const parsedUrl = new URL(url);
  parsed.network_policies[policyKey] = {
    name: policyKey,
    endpoints: [
      {
        host: parsedUrl.hostname,
        port: Number(parsedUrl.port || 443),
        path: parsedUrl.pathname || "/",
        protocol: "mcp",
        enforcement: "enforce",
        allowed_ips: ["140.82.114.6"],
        credential_binding: { provider: providerName },
        mcp: {
          max_body_bytes: 131_072,
          strict_tool_names: true,
          allow_all_known_mcp_methods: false,
        },
        rules: MCP_BRIDGE_ALLOWED_METHODS.map((method) => ({ allow: { method } })),
      },
    ],
    binaries: [{ path: "/usr/local/bin/openclaw" }],
  };
  return {
    ...source,
    sandbox: {
      ...source.sandbox,
      providerNames: [...source.sandbox.providerNames, providerName],
    },
    mcpProviders: [
      ...(source.mcpProviders ?? []),
      {
        gatewayName: "nemoclaw",
        workspace: "default",
        name: providerName,
        id: "mcp-provider-e2e-1",
        resourceVersion: "1",
        type: mcpBridgeProviderType(credentialEnv),
        credentialKeys: [credentialEnv],
        configKeys: [],
      },
    ],
    policy: { ...source.policy, document: YAML.stringify(parsed) },
    agentTooling: {
      ...source.agentTooling!,
      mcp: {
        bridges: [
          {
            server,
            integrationName: server,
            url,
            credentialEnv,
            providerName,
            providerId: "mcp-provider-e2e-1",
            policyKey,
            allowedMethods: [...MCP_BRIDGE_ALLOWED_METHODS],
            hasAllowedIps: true,
            hasMaxBodyBytes: true,
            denyTools: [],
          },
        ],
        omitted: [],
      },
    },
  };
}

export async function renderToolingExport(
  agent: ToolingAgent,
  skillsDir = "/tmp/e2e-exported-skills",
  releaseLookup?: Parameters<typeof exportSnapshots>[3],
): Promise<string> {
  const base = toolingSnapshot(agent);
  const source = withManagedBookingsMcp(
    base,
    OPENCLAW_TOOLING_MCP_SERVER,
    OPENCLAW_TOOLING_MCP_URL,
    agent === "hermes" ? HERMES_TOOLING_MCP_ENV : OPENCLAW_TOOLING_MCP_ENV,
  );
  const exported = await exportSnapshots([source], { kind: "stdout" }, undefined, releaseLookup, {
    skillsDir,
  });
  if (!exported.outcome.ok) {
    throw new Error(`expected tooling export for ${agent} to succeed`);
  }
  return exported.writeStdout.mock.calls[0]![0];
}

export function passingOpenClawToolingEvidence(): OpenClawToolingConfigExportPublishedEvidence {
  return {
    outcome: "published",
    agentMatches: true,
    cleanupSucceeded: true,
    imageMatches: true,
    credentialValuesOmitted: true,
    harnessToolSettingsMatch: true,
    managedMcpIntegrationMatches: true,
    mcpBridgePolicyOmitted: true,
    mcpServersMatch: true,
    reportLinesMatch: true,
    skillsMatch: true,
  };
}

export async function runMockedOpenClawToolingLiveFixture(options: {
  readonly endpointUrl?: string;
  readonly refusedDiagnosticLeaksTransport?: boolean;
  readonly omitCopiedSkillFile?: boolean;
  readonly sandboxToolSearchProbe?: "true" | "false" | "absent";
  readonly mutatePublishedRaw?: (raw: string) => string;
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

    const baseRaw = await renderToolingExport("openclaw", undefined, {
      lookupV1ImagePin: async () => ({ kind: "pinned", reference: OPENCLAW_RELEASE_IMAGE }),
      latestV1Release: async () => MINIMUM_V1_RELEASE,
    });
    const publishedRaw = options.mutatePublishedRaw ? options.mutatePublishedRaw(baseRaw) : baseRaw;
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
          if (args[2] === "mcp") {
            return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
          }
          const outIdx = args.indexOf("--output");
          if (outIdx < 0 || !args[outIdx + 1]) {
            throw new Error(`unexpected mocked host command without --output: ${args.join(" ")}`);
          }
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
          if (!options.omitCopiedSkillFile) {
            const copiedDir = path.join(
              path.dirname(outPath),
              "openclaw-skills-skills",
              "openclaw-skill-cli-fixture",
            );
            fs.mkdirSync(copiedDir, { recursive: true });
            fs.writeFileSync(
              path.join(copiedDir, "SKILL.md"),
              "---\nname: openclaw-skill-cli-fixture\n---\n",
            );
          }
          return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
        },
      } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["host"],
      redactionValues: ["nvapi-testHostedInferenceKey999"],
      sandbox: {
        execShell: async () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: `${options.sandboxToolSearchProbe ?? "absent"}\n`,
          stderr: "",
        }),
      } as unknown as Parameters<typeof verifyOpenClawToolingConfigExportLive>[0]["sandbox"],
      sandboxName: "alpha",
      releasePins: {
        latestStableRelease: async () => MINIMUM_V1_RELEASE,
        releasePins: async () => RELEASE_PINS,
      },
    });
    return { result, writtenJson, writtenText, hostCalls };
  } finally {
    for (const dispose of disposables) dispose();
    fs.rmSync(home, { force: true, recursive: true });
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
    const hermesWithMcp = withManagedBookingsMcp(
      { ...hermesSnapshot(), agentTooling: hermesTooling },
      HERMES_TOOLING_MCP_SERVER,
      HERMES_TOOLING_MCP_URL,
      HERMES_TOOLING_MCP_ENV,
    );
    const hermesExport = await exportSnapshots(
      [hermesWithMcp],
      { kind: "stdout" },
      undefined,
      undefined,
      { skillsDir: path.join(root, "exported-skills") },
    );
    const hermesYaml = hermesExport.outcome.ok ? hermesExport.writeStdout.mock.calls[0]![0] : "";
    execFileSync("bash", ["-c", buildRestoreHermesToolingScript(sandboxRoot)], {
      env,
      encoding: "utf8",
    });

    return {
      hermesReportMatches: (HERMES_LIVE_PUBLISHED_TOOLING.reportSubstrings ?? []).every((sub) =>
        hermesYaml.includes(sub),
      ),
      hermesSecretRedacted:
        hermesExport.outcome.ok &&
        !hermesYaml.includes(HERMES_TOOLING_SKILL_SECRET_CANARY) &&
        hermesYaml.includes("/sandbox/skills"),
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
  const hermesDir = path.join(sandboxRoot, ".hermes", "skills", HERMES_TOOLING_SKILL_NAME);
  const sentinel = "---\nname: preexisting-user-skill\n---\nKeep intact\n";
  fs.mkdirSync(hermesDir, { recursive: true });
  fs.writeFileSync(path.join(hermesDir, "SKILL.md"), sentinel);

  try {
    const hermesStage = spawnSync("bash", ["-c", buildStageHermesToolingScript(sandboxRoot)], {
      encoding: "utf8",
    });
    const hermesRestore = spawnSync("bash", ["-c", buildRestoreHermesToolingScript(sandboxRoot)], {
      encoding: "utf8",
    });
    return {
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
  const hermesDir = path.join(sandboxRoot, ".hermes", "skills", HERMES_TOOLING_SKILL_NAME);
  fs.mkdirSync(sandboxRoot, { recursive: true });

  try {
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
      hermesCalls,
      hermesError,
      hermesDirAbsent: !fs.existsSync(hermesDir),
    };
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}
