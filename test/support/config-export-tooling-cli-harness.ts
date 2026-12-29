// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";

import ConfigExportCommand from "../../src/commands/config/export.ts";
import {
  buildAgentToolingInspectCommand,
  parseAgentToolingInspectOutput,
} from "../../src/lib/adapters/config/live-export-agent-tooling-scripts.ts";
import type { SandboxDownloadOptions } from "../../src/lib/actions/sandbox/download.ts";
import type { ObservedExportSnapshot } from "../../src/lib/domain/config/export-evidence.ts";
import type { ObservedExportAgentTooling } from "../../src/lib/domain/config/export-tooling-evidence.ts";
import {
  dcodeSnapshot,
  entry,
  hermesImageRef,
  hermesProfileInput,
  hermesSnapshot,
  managedWorkload,
  mcpBridgePolicyDocument,
  policy,
  profileInput,
  snapshot,
  type ToolingAgent,
} from "../../src/lib/domain/config/export-source-test-fixture.ts";

export const CLI_SKILL_SECRET_CANARY = "test-fake-skill-body-secret-canary";
export const CLI_STDIO_SECRET_CANARY = "sk-test-stdio-secret-canary-000000000000";
export const CLI_EMBEDDED_URL_SECRET_CANARY = "test-fake-embedded-url-secret-canary";

export type CliToolingScenario =
  | "valid"
  | "duplicate-skill-name"
  | "mcp-restricted-bridge"
  | "deny-tools-bridge"
  | "drifted-mcp-url"
  | "embedded-url-secret"
  | "orphan-mcp-provider";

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
      : spawnSync("python3", ["-c", script], {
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
  const script = command.at(-1)!;
  return parseAgentToolingInspectOutput(agent, runPythonScript(script));
}

function populateSandboxFilesystem(
  agent: ToolingAgent,
  sandboxRoot: string,
  scenario: CliToolingScenario,
): void {
  const bookingsUrl =
    scenario === "drifted-mcp-url"
      ? "https://drifted.example.com/mcp"
      : scenario === "embedded-url-secret"
        ? `https://user:${CLI_EMBEDDED_URL_SECRET_CANARY}@api.githubcopilot.com/mcp`
        : "https://api.githubcopilot.com/mcp";

  if (agent === "openclaw") {
    const skillDir = path.join(sandboxRoot, ".openclaw", "workspace", "skills", "triage-helper");
    fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: triage-helper\ndescription: Triage helper skill\n---\n# Triage\n",
    );
    fs.writeFileSync(
      path.join(skillDir, "scripts", "run.sh"),
      `#!/bin/sh\necho ${CLI_SKILL_SECRET_CANARY}\n`,
    );
    if (scenario === "duplicate-skill-name") {
      const dupDir = path.join(sandboxRoot, ".openclaw", "skills", "triage-helper-copy");
      fs.mkdirSync(dupDir, { recursive: true });
      fs.writeFileSync(path.join(dupDir, "SKILL.md"), "---\nname: triage-helper\n---\nDuplicate\n");
    }
    const servers: Record<string, unknown> = {
      zephyr: {
        transport: "sse",
        url: "https://alerts.example.com/sse",
        headers: {
          "X-Api-Key": "${BOOKINGS_API_KEY}",
          "X-Client": "nemoclaw",
        },
      },
      "local-notes": {
        command: "node",
        args: ["/sandbox/missing-notes.mjs"],
        env: {
          LOG_LEVEL: "info",
          API_SECRET: CLI_STDIO_SECRET_CANARY,
        },
      },
    };
    if (scenario !== "orphan-mcp-provider") {
      servers.bookings = {
        transport: "streamable-http",
        url: bookingsUrl,
        headers: {
          Authorization:
            scenario === "valid" || scenario === "duplicate-skill-name"
              ? "Bearer ${BOOKINGS_API_KEY}"
              : "Bearer openshell:resolve:env:v1_BOOKINGS_API_KEY",
        },
      };
    }
    fs.writeFileSync(
      path.join(sandboxRoot, ".openclaw", "openclaw.json"),
      JSON.stringify(
        {
          skills: { allowBundled: ["github"] },
          mcp: { servers },
          tools: {
            codeMode: true,
            exec: { notifyOnExit: false },
            deny: ["web_fetch"],
          },
          plugins: {
            entries: {
              "memory-core": { config: { dreaming: { enabled: true } } },
              "custom-ext": { enabled: true },
            },
          },
        },
        null,
        2,
      ),
    );
    return;
  }

  if (agent === "hermes") {
    const bundledSkillDir = path.join(sandboxRoot, ".hermes", "skills", "bundled-core");
    const userSkillDir = path.join(sandboxRoot, ".hermes", "skills", "user-audit");
    fs.mkdirSync(bundledSkillDir, { recursive: true });
    fs.mkdirSync(userSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(bundledSkillDir, "SKILL.md"),
      "---\nname: bundled-core\n---\n# Bundled\n",
    );
    fs.writeFileSync(
      path.join(userSkillDir, "SKILL.md"),
      `---\nname: user-audit\n---\n# User Audit (${CLI_SKILL_SECRET_CANARY})\n`,
    );
    fs.writeFileSync(
      path.join(sandboxRoot, ".hermes", "skills", ".bundled_manifest"),
      JSON.stringify({ "bundled-core/SKILL.md": "0123456789abcdef" }),
    );
    const extraDirsBlock: string[] = [];
    if (scenario === "duplicate-skill-name") {
      const extDir = path.join(sandboxRoot, "extra-hermes-skills", "user-audit-dup");
      fs.mkdirSync(extDir, { recursive: true });
      fs.writeFileSync(path.join(extDir, "SKILL.md"), "---\nname: user-audit\n---\nDuplicate\n");
      extraDirsBlock.push(
        "  external_dirs:",
        `    - ${path.join(sandboxRoot, "extra-hermes-skills")}`,
      );
    }
    const mcpBlock =
      scenario === "orphan-mcp-provider"
        ? []
        : [
            "mcp_servers:",
            "  bookings:",
            `    url: ${JSON.stringify(bookingsUrl)}`,
            "    headers:",
            scenario === "valid" || scenario === "duplicate-skill-name"
              ? '      Authorization: "Bearer ${BOOKINGS_API_KEY}"'
              : '      Authorization: "Bearer openshell:resolve:env:v1_BOOKINGS_API_KEY"',
          ];
    fs.writeFileSync(
      path.join(sandboxRoot, ".hermes", "config.yaml"),
      [
        "agent:",
        "  disabled_toolsets:",
        "    - terminal",
        "skills:",
        "  disabled:",
        "    - bundled-core",
        ...extraDirsBlock,
        ...mcpBlock,
        "plugins:",
        "  auto_apply: false",
      ].join("\n") + "\n",
    );
    return;
  }

  const skillDir = path.join(sandboxRoot, ".deepagents", "agent", "skills", "repo-helper");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    `---\nname: repo-helper\n---\n# Repo Helper (${CLI_SKILL_SECRET_CANARY})\n`,
  );
  fs.writeFileSync(
    path.join(sandboxRoot, ".deepagents", ".mcp.json"),
    JSON.stringify(
      {
        mcpServers:
          scenario === "orphan-mcp-provider"
            ? {}
            : {
                bookings: {
                  type: "http",
                  url: bookingsUrl,
                  headers: {
                    Authorization:
                      scenario === "valid"
                        ? "Bearer ${BOOKINGS_API_KEY}"
                        : "Bearer openshell:resolve:env:v1_BOOKINGS_API_KEY",
                  },
                },
              },
      },
      null,
      2,
    ),
  );
}

function rewriteSandboxPaths(
  tooling: ObservedExportAgentTooling,
  sandboxRoot: string,
): ObservedExportAgentTooling {
  const replacePrefix = (p: string) =>
    p.startsWith(sandboxRoot) ? `/sandbox${p.slice(sandboxRoot.length)}` : p;
  return {
    ...tooling,
    skills: {
      ...tooling.skills,
      enabledSkills: tooling.skills.enabledSkills.map((s) => ({
        ...s,
        path: replacePrefix(s.path),
      })),
      configuredFolders: tooling.skills.configuredFolders.map(replacePrefix),
      unresolvedDirectories: tooling.skills.unresolvedDirectories.map((u) => ({
        ...u,
        path: replacePrefix(u.path),
      })),
    },
  };
}

function buildRawSnapshotForFilesystem(
  agent: ToolingAgent,
  sandboxRoot: string,
  scenario: CliToolingScenario,
): ObservedExportSnapshot {
  const agentTooling = rewriteSandboxPaths(
    executeRealSandboxInspect(agent, sandboxRoot),
    sandboxRoot,
  );
  const usesManagedBridge = scenario !== "valid" && scenario !== "duplicate-skill-name";
  const mcpProviders = usesManagedBridge
    ? [
        {
          gatewayName: "nemoclaw",
          workspace: "default",
          name: "alpha-mcp-bookings",
          id: "mcp-provider-cli-e2e",
          resourceVersion: "5",
          type: "nemoclaw-mcp-v1",
          credentialKeys: ["BOOKINGS_API_KEY"],
          configKeys: [],
        },
      ]
    : [];
  const validPolicyParsed = YAML.parse(policy) as Record<string, any>;
  validPolicyParsed.network_policies.api.endpoints.push(
    { host: "api.githubcopilot.com", port: 443 },
    { host: "alerts.example.com", port: 443 },
  );
  const policyDocument = usesManagedBridge
    ? mcpBridgePolicyDocument({
        sandboxName: "alpha",
        server: "bookings",
        url: "https://api.githubcopilot.com/mcp",
        extraApiHosts: ["alerts.example.com", "openclaw.ai"],
        includeProviderPolicy: true,
        denyTools: scenario === "deny-tools-bridge" ? ["cancel_booking"] : [],
        restRepresentable: scenario !== "mcp-restricted-bridge",
      })
    : YAML.stringify(validPolicyParsed);

  if (agent === "openclaw") {
    const base = snapshot({
      registry: entry({
        toolDisclosure: "progressive",
        workload: managedWorkload(profileInput({ toolDisclosure: "progressive" })),
      }),
    });
    return {
      ...base,
      sandbox: {
        ...base.sandbox,
        providerNames: usesManagedBridge
          ? [...base.sandbox.providerNames, "alpha-mcp-bookings"]
          : [...base.sandbox.providerNames],
      },
      mcpProviders,
      policy: { ...base.policy, document: policyDocument },
      agentTooling,
    };
  }

  if (agent === "hermes") {
    const base = hermesSnapshot({
      toolDisclosure: "direct",
      hermesToolGateways: ["nous-web"],
      workload: managedWorkload(
        {
          ...hermesProfileInput(),
          toolDisclosure: "direct",
          hermesToolGateways: ["nous-web"],
        },
        hermesImageRef,
      ),
    });
    return {
      ...base,
      sandbox: {
        ...base.sandbox,
        providerNames: [
          ...base.sandbox.providerNames,
          ...(usesManagedBridge ? ["alpha-mcp-bookings"] : []),
          "alpha-hermes-tool-gateway",
        ],
      },
      mcpProviders: [
        ...mcpProviders,
        {
          gatewayName: "nemoclaw",
          workspace: "default",
          name: "alpha-hermes-tool-gateway",
          id: "hermes-gw-cli-e2e",
          resourceVersion: "1",
          type: "nemoclaw-hermes-tool-gateway-v1",
          credentialKeys: ["NEMOCLAW_HERMES_TOOL_GATEWAY_REFRESH_TOKEN"],
          configKeys: [],
        },
      ],
      policy: { ...base.policy, document: policyDocument },
      agentTooling,
    };
  }

  const base = dcodeSnapshot();
  return {
    ...base,
    sandbox: {
      ...base.sandbox,
      providerNames: usesManagedBridge
        ? [...base.sandbox.providerNames, "alpha-mcp-bookings"]
        : [...base.sandbox.providerNames],
    },
    mcpProviders,
    policy: { ...base.policy, document: policyDocument },
    agentTooling,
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
    readonly scenario?: CliToolingScenario;
    readonly extraArgs?: readonly string[];
    readonly customSkillsDirName?: string;
  },
): Promise<CliToolingE2eOutcome> {
  const scenario = options.scenario ?? "valid";
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-cli-tooling-e2e-"));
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
      return buildRawSnapshotForFilesystem(options.agent, sandboxRoot, scenario);
    },
  });
  installDownload(async (opts) => {
    const localSource = opts.sandboxPath.startsWith("/sandbox/")
      ? path.join(sandboxRoot, opts.sandboxPath.slice("/sandbox/".length))
      : opts.sandboxPath;
    fs.cpSync(localSource, opts.hostDest!, { recursive: true });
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
