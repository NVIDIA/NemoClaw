// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { V1ALPHA1_CHECKED_REVISION } from "../../../src/lib/domain/config/v1alpha1-checked-revision.ts";
import { load } from "../../../src/lib/state/registry/persistence.ts";
import {
  createV1ParseConsumer,
  summarizeV1Parse,
  type V1ParseSummary,
} from "../../support/v1-parse-consumer.ts";
import type { ArtifactSink } from "./artifacts.ts";
import type { CleanupRegistry } from "./cleanup.ts";
import { resultText } from "./clients/command.ts";
import type { HostCliClient } from "./clients/host.ts";
import { type SandboxClient, trustedSandboxShellScript } from "./clients/sandbox.ts";
import { expectedExportImageRef } from "./config-export-image-evidence.ts";
import { CLI_ENTRYPOINT, REPO_ROOT } from "./paths.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "./phases/config-export-validation.ts";

export const OPENCLAW_TOOLING_MCP_SERVER = "bookings";
export const OPENCLAW_TOOLING_STDIO_SERVER = "local-notes";
export const OPENCLAW_TOOLING_MCP_URL = "https://api.githubcopilot.com/mcp";
export const OPENCLAW_TOOLING_MCP_ENV = "BOOKINGS_API_KEY";
export const OPENCLAW_TOOLING_MCP_SECRET = "test-fake-bookings-mcp-bridge-secret-canary";
export const OPENCLAW_TOOLING_DENIED_TOOL = "cancel_booking";
export const OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT = "/sandbox/missing-notes.mjs";

const COMMAND_TIMEOUT_MS = 120_000;
const OPENCLAW_CONFIG_PATH = "/sandbox/.openclaw/openclaw.json";
const OPENCLAW_CONFIG_BACKUP_PATH = "/tmp/nemoclaw-e2e-openclaw-before-tooling-export.json";

export interface OpenClawToolingConfigExportLiveInput {
  readonly artifacts: ArtifactSink;
  readonly cleanup: CleanupRegistry;
  readonly env: NodeJS.ProcessEnv;
  readonly expectedSkillPath: string;
  readonly host: HostCliClient;
  readonly mcpServerUrl?: string;
  readonly redactionValues: readonly string[];
  readonly sandbox: SandboxClient;
  readonly sandboxName: string;
  readonly validateWithPinnedV1?: (raw: string) => V1ParseSummary;
}

export interface OpenClawToolingConfigExportPublishedEvidence {
  readonly outcome: "published";
  readonly agentMatches: boolean;
  readonly consumerChecked: boolean;
  readonly consumerPassed: boolean;
  readonly credentialValuesOmitted: boolean;
  readonly driftedMcpPreventedPublication: boolean;
  readonly driftedMcpReported: boolean;
  readonly harnessToolSettingsMatch: boolean;
  readonly mcpIntegrationMatches: boolean;
  readonly mcpPolicyStrippedCredentialBinding: boolean;
  readonly mcpProviderRulesOmitted: boolean;
  readonly mcpServersMatch: boolean;
  readonly reportLinesMatch: boolean;
  readonly skillsMatch: boolean;
}

export interface OpenClawToolingConfigExportHttpRefusalEvidence {
  readonly outcome: "expected-http-credential-refusal";
  readonly credentialValuesOmitted: boolean;
  readonly outputFileAbsent: boolean;
  readonly refusalReported: boolean;
}

export type OpenClawToolingConfigExportLiveEvidence =
  | OpenClawToolingConfigExportPublishedEvidence
  | OpenClawToolingConfigExportHttpRefusalEvidence;

export interface OpenClawToolingConfigExportLiveResult {
  readonly passed: boolean;
}

export function passesOpenClawToolingConfigExportLiveEvidence(
  evidence: OpenClawToolingConfigExportLiveEvidence,
): boolean {
  if (evidence.outcome === "expected-http-credential-refusal") {
    return (
      evidence.credentialValuesOmitted && evidence.outputFileAbsent && evidence.refusalReported
    );
  }
  return (
    evidence.agentMatches &&
    evidence.consumerPassed &&
    evidence.credentialValuesOmitted &&
    evidence.driftedMcpPreventedPublication &&
    evidence.driftedMcpReported &&
    evidence.harnessToolSettingsMatch &&
    evidence.mcpIntegrationMatches &&
    evidence.mcpPolicyStrippedCredentialBinding &&
    evidence.mcpProviderRulesOmitted &&
    evidence.mcpServersMatch &&
    evidence.reportLinesMatch &&
    evidence.skillsMatch
  );
}

function executableOnPath(binary: string): boolean {
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    try {
      fs.accessSync(path.join(directory, binary), fs.constants.X_OK);
      return true;
    } catch {
      // Keep scanning PATH entries.
    }
  }
  return false;
}

function canRunPinnedV1Consumer(): boolean {
  if (process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1") return true;
  return executableOnPath("protoc") && executableOnPath("cargo");
}

function parseWithPinnedV1(raw: string): V1ParseSummary {
  const consumer = createV1ParseConsumer();
  try {
    return summarizeV1Parse(consumer.parse(raw));
  } finally {
    consumer.dispose();
  }
}

function expectedConsumerSummary(
  sandboxName: string,
  imageRef: string,
  expectedSkillDir: string,
  mcpUrl: string,
): V1ParseSummary {
  return {
    revision: V1ALPHA1_CHECKED_REVISION,
    sandboxes: {
      [sandboxName]: {
        harnessKind: "nvidia.fabric.openclaw",
        imageRef,
        integrationRefs: [`mcp-${OPENCLAW_TOOLING_MCP_SERVER}`],
        skillDirectories: [{ skill: expectedSkillDir }],
        mcpServers: [OPENCLAW_TOOLING_MCP_SERVER, OPENCLAW_TOOLING_STDIO_SERVER],
      },
    },
    integrations: {
      [`mcp-${OPENCLAW_TOOLING_MCP_SERVER}`]: {
        kind: "api",
        endpoints: [mcpUrl],
        credentialReference: OPENCLAW_TOOLING_MCP_ENV,
        sandboxEnv: OPENCLAW_TOOLING_MCP_ENV,
      },
    },
  };
}

function stageStdioMcpAndCodeModeScript(): string {
  return [
    "node -e '",
    `const fs = require("node:fs");`,
    `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(OPENCLAW_CONFIG_PATH)}, "utf8"));`,
    `cfg.mcp = cfg.mcp && typeof cfg.mcp === "object" ? cfg.mcp : {};`,
    `cfg.mcp.servers = cfg.mcp.servers && typeof cfg.mcp.servers === "object" ? cfg.mcp.servers : {};`,
    `cfg.mcp.servers[${JSON.stringify(OPENCLAW_TOOLING_STDIO_SERVER)}] = { command: "node", args: [${JSON.stringify(OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT)}] };`,
    `cfg.tools = cfg.tools && typeof cfg.tools === "object" ? cfg.tools : {};`,
    `cfg.tools.codeMode = true;`,
    `fs.writeFileSync(${JSON.stringify(OPENCLAW_CONFIG_PATH)}, JSON.stringify(cfg, null, 2));`,
    "'",
  ].join("");
}

function stageDriftedMcpUrlScript(): string {
  return [
    "node -e '",
    `const fs = require("node:fs");`,
    `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(OPENCLAW_CONFIG_PATH)}, "utf8"));`,
    `cfg.mcp.servers[${JSON.stringify(OPENCLAW_TOOLING_MCP_SERVER)}].url = "https://drifted.example.com/mcp";`,
    `fs.writeFileSync(${JSON.stringify(OPENCLAW_CONFIG_PATH)}, JSON.stringify(cfg, null, 2));`,
    "'",
  ].join("");
}

export async function verifyOpenClawToolingConfigExportLive(
  input: OpenClawToolingConfigExportLiveInput,
): Promise<OpenClawToolingConfigExportLiveResult> {
  const mcpUrl = (input.mcpServerUrl ?? OPENCLAW_TOOLING_MCP_URL).replace(/\/+$/u, "");
  const allSecrets = [...input.redactionValues, OPENCLAW_TOOLING_MCP_SECRET];
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-tooling-export-"));
  input.cleanup.trackDisposable("remove private OpenClaw tooling export directory", () => {
    fs.rmSync(exportDir, { force: true, recursive: true });
  });

  const previousHome = process.env.HOME;
  let entry: ReturnType<typeof load>["sandboxes"][string] | undefined;
  try {
    if (input.env.HOME) process.env.HOME = input.env.HOME;
    entry = load().sandboxes[input.sandboxName];
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }

  const outputPath = path.join(exportDir, "openclaw-tooling.yaml");
  if (
    entry &&
    typeof entry.credentialEnv === "string" &&
    entry.credentialEnv.length > 0 &&
    entry.endpointUrl?.toLowerCase().startsWith("http:") === true
  ) {
    const refused = await input.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", outputPath],
      {
        artifactName: "openclaw-tooling-config-export-http-refusal",
        cwd: REPO_ROOT,
        env: input.env,
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    const diag = resultText(refused);
    const evidence: OpenClawToolingConfigExportHttpRefusalEvidence = {
      outcome: "expected-http-credential-refusal",
      credentialValuesOmitted: inspectConfigExportArtifactSafety(diag, allSecrets, diag)
        .knownSecretsAbsent,
      outputFileAbsent: !fs.existsSync(outputPath),
      refusalReported:
        refused.exitCode !== 0 && diag.includes("spec.inferenceProviders[].credential"),
    };
    await input.artifacts.writeJson("openclaw-tooling-config-export-live-evidence.json", evidence);
    return { passed: passesOpenClawToolingConfigExportLiveEvidence(evidence) };
  }

  let mcpAdded = false;
  let configBackedUp = false;
  try {
    const addMcp = await input.host.command(
      "node",
      [
        CLI_ENTRYPOINT,
        input.sandboxName,
        "mcp",
        "add",
        OPENCLAW_TOOLING_MCP_SERVER,
        "--url",
        mcpUrl,
        "--env",
        OPENCLAW_TOOLING_MCP_ENV,
        "--deny-tool",
        OPENCLAW_TOOLING_DENIED_TOOL,
      ],
      {
        artifactName: "openclaw-tooling-mcp-add",
        cwd: REPO_ROOT,
        env: { ...input.env, [OPENCLAW_TOOLING_MCP_ENV]: OPENCLAW_TOOLING_MCP_SECRET },
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (addMcp.exitCode !== 0) {
      throw new Error(`mcp add failed: ${resultText(addMcp)}`);
    }
    mcpAdded = true;

    const backupAndStage = await input.sandbox.execShell(
      input.sandboxName,
      trustedSandboxShellScript(
        `set -eu; cp ${OPENCLAW_CONFIG_PATH} ${OPENCLAW_CONFIG_BACKUP_PATH}; ${stageStdioMcpAndCodeModeScript()}`,
      ),
      {
        artifactName: "openclaw-tooling-stage-stdio-and-codemode",
        env: input.env,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (backupAndStage.exitCode !== 0) {
      throw new Error(
        `staging OpenClaw stdio MCP + codeMode failed: ${resultText(backupAndStage)}`,
      );
    }
    configBackedUp = true;

    const exported = await input.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", outputPath],
      {
        artifactName: "openclaw-tooling-config-export",
        cwd: REPO_ROOT,
        env: input.env,
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (exported.exitCode !== 0 || !fs.existsSync(outputPath)) {
      throw new Error(`config export failed: ${resultText(exported)}`);
    }
    const raw = fs.readFileSync(outputPath, "utf8");
    const document = parseConfigExport(raw);
    const safety = inspectConfigExportArtifactSafety(raw, allSecrets, document);
    const sandbox = document.spec.sandboxes[input.sandboxName];
    const expectedSkillDir = path.posix.dirname(input.expectedSkillPath);

    let consumerChecked = false;
    let consumerPassed = true;
    const validateConsumer =
      input.validateWithPinnedV1 ?? (canRunPinnedV1Consumer() ? parseWithPinnedV1 : undefined);
    if (validateConsumer) {
      consumerChecked = true;
      const actualSummary = validateConsumer(raw);
      const expectedSummary = expectedConsumerSummary(
        input.sandboxName,
        expectedExportImageRef(raw, "nvidia.fabric.openclaw"),
        expectedSkillDir,
        mcpUrl,
      );
      consumerPassed = isDeepStrictEqual(actualSummary, expectedSummary);
    }

    const driftStage = await input.sandbox.execShell(
      input.sandboxName,
      trustedSandboxShellScript(`set -eu; ${stageDriftedMcpUrlScript()}`),
      {
        artifactName: "openclaw-tooling-stage-mcp-drift",
        env: input.env,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    if (driftStage.exitCode !== 0) {
      throw new Error(`staging drifted MCP URL failed: ${resultText(driftStage)}`);
    }

    const driftedPath = path.join(exportDir, "openclaw-tooling-drifted.yaml");
    const drifted = await input.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", driftedPath],
      {
        artifactName: "openclaw-tooling-config-export-drifted-refusal",
        cwd: REPO_ROOT,
        env: input.env,
        redactionValues: allSecrets,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    const driftedDiag = resultText(drifted);
    const driftedSafety = inspectConfigExportArtifactSafety(driftedDiag, allSecrets, driftedDiag);

    const explicitPolicies = (
      sandbox?.network.policy.explicit as {
        network_policies?: Record<string, { endpoints?: Array<Record<string, unknown>> }>;
      }
    )?.network_policies;
    const bridgeEndpoints =
      explicitPolicies?.[`mcp_bridge_${OPENCLAW_TOOLING_MCP_SERVER}`]?.endpoints ?? [];
    const requiredReportSubstrings = [
      "# nemoclaw-export-report: 1",
      "# review skills.directories",
      `# review mcp.servers.${OPENCLAW_TOOLING_MCP_SERVER}`,
      `# review mcp.servers.${OPENCLAW_TOOLING_MCP_SERVER}.denyTools`,
      `# review mcp.servers.${OPENCLAW_TOOLING_STDIO_SERVER}`,
      "# omitted network_policies._provider_",
      "# changed network_policies[].endpoints[].credential_binding",
    ];

    const evidence: OpenClawToolingConfigExportPublishedEvidence = {
      outcome: "published",
      agentMatches: sandbox?.harness.kind === "nvidia.fabric.openclaw",
      consumerChecked,
      consumerPassed,
      credentialValuesOmitted:
        safety.knownSecretsAbsent &&
        safety.internalTransportsAbsent &&
        driftedSafety.knownSecretsAbsent,
      driftedMcpPreventedPublication: drifted.exitCode !== 0 && !fs.existsSync(driftedPath),
      driftedMcpReported:
        driftedDiag.includes("drifted") &&
        driftedDiag.includes("spec.sandboxes[].agent.mcp.servers"),
      harnessToolSettingsMatch: isDeepStrictEqual(sandbox?.harness.settings, {
        tools: { toolSearch: true, codeMode: true },
      }),
      mcpIntegrationMatches:
        isDeepStrictEqual(sandbox?.agent.integrationRefs, [`mcp-${OPENCLAW_TOOLING_MCP_SERVER}`]) &&
        isDeepStrictEqual(document.spec.integrations?.[`mcp-${OPENCLAW_TOOLING_MCP_SERVER}`], {
          kind: "api",
          endpoints: [mcpUrl],
          credential: { env: OPENCLAW_TOOLING_MCP_ENV },
          sandboxEnv: OPENCLAW_TOOLING_MCP_ENV,
        }),
      mcpPolicyStrippedCredentialBinding:
        bridgeEndpoints.length > 0 && bridgeEndpoints.every((ep) => !("credential_binding" in ep)),
      mcpProviderRulesOmitted: Object.keys(explicitPolicies ?? {}).every(
        (key) => !key.startsWith("_provider_"),
      ),
      mcpServersMatch: isDeepStrictEqual(sandbox?.agent.mcp?.servers, {
        [OPENCLAW_TOOLING_MCP_SERVER]: {
          transport: "streamable-http",
          url: mcpUrl,
          exposure: "harness_native",
          custom_headers: {
            Authorization: `Bearer \${${OPENCLAW_TOOLING_MCP_ENV}}`,
          },
        },
        [OPENCLAW_TOOLING_STDIO_SERVER]: {
          transport: "stdio",
          url: "node",
          args: [OPENCLAW_TOOLING_MISSING_STDIO_SCRIPT],
          exposure: "harness_native",
        },
      }),
      reportLinesMatch: requiredReportSubstrings.every((substring) => raw.includes(substring)),
      skillsMatch: isDeepStrictEqual(sandbox?.agent.skills, {
        directories: [{ skill: expectedSkillDir }],
        duplicates: "reject",
      }),
    };
    const passed = passesOpenClawToolingConfigExportLiveEvidence(evidence);
    await input.artifacts.writeJson("openclaw-tooling-config-export-live-evidence.json", evidence);
    if (passed) await input.artifacts.writeText("openclaw-tooling-config-export.yaml", raw);
    return { passed };
  } finally {
    if (configBackedUp) {
      await input.sandbox.execShell(
        input.sandboxName,
        trustedSandboxShellScript(
          `set -eu; mv -f ${OPENCLAW_CONFIG_BACKUP_PATH} ${OPENCLAW_CONFIG_PATH}`,
        ),
        {
          artifactName: "openclaw-tooling-restore-openclaw-json",
          env: input.env,
          timeoutMs: COMMAND_TIMEOUT_MS,
        },
      );
    }
    if (mcpAdded) {
      await input.host.command(
        "node",
        [CLI_ENTRYPOINT, input.sandboxName, "mcp", "remove", OPENCLAW_TOOLING_MCP_SERVER],
        {
          artifactName: "openclaw-tooling-mcp-remove",
          cwd: REPO_ROOT,
          env: input.env,
          redactionValues: allSecrets,
          timeoutMs: COMMAND_TIMEOUT_MS,
        },
      );
    }
  }
}
