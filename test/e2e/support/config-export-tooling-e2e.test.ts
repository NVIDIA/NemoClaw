// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { catalogueTargetsForChangedFiles } from "../../../tools/e2e/target-catalogue.mts";
import { EXPORTED_SKILLS_MOUNT_TARGET } from "../../../src/lib/domain/config/export-document.ts";
import { document } from "./config-export-consumer-evidence-fixture.ts";
import {
  MOCK_RELEASE_PINS,
  passingDeepAgentsToolingEvidence,
  passingOpenClawToolingEvidence,
  pinnedReleaseLookupFor,
  renderToolingExport,
  runConcurrentOpenClawStagingOwnershipCheck,
  runInterruptedStagingReconciliationCheck,
  runLiveShellStagingRoundtrip,
  runMockedDeepAgentsToolingLiveFixture,
  runMockedHermesToolingLiveFixture,
  runMockedOpenClawToolingLiveFixture,
  runMockedRegistryTargetDeepAgentsConfigExport,
  runOpenClawDefaultHostPolicyEnvForwardingCheck,
  runOpenClawInterruptedBackupRecoveryCheck,
  runPreexistingFixtureSkillOwnershipCheck,
  toolingSnapshot,
} from "./config-export-tooling-fixture.ts";
import { validateMcpCredentialEnvName } from "../../../src/lib/actions/sandbox/mcp-bridge-validation.ts";

const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  load: vi.fn(),
  readSandboxPolicy: vi.fn(),
  setSandboxPolicy: vi.fn(),
  save: vi.fn(),
  writeJson: vi.fn(),
  writeText: vi.fn(),
}));

vi.mock("../../../src/lib/state/registry/persistence.ts", () => ({
  REGISTRY_FILE: "/unused-export-registry.json",
  load: mocks.load,
  save: mocks.save,
}));

vi.mock("../../../src/lib/adapters/openshell/sandbox-policy-cli.ts", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../src/lib/adapters/openshell/sandbox-policy-cli.ts")
    >();
  return {
    ...actual,
    cliOpenShellSandboxPolicyReader: { readSandboxPolicy: mocks.readSandboxPolicy },
    cliOpenShellSandboxPolicyWriter: { setSandboxPolicy: mocks.setSandboxPolicy },
  };
});

import { verifyHermesConfigExportLive } from "../live/config-export/config-export-hermes.ts";
import {
  HERMES_LIVE_PUBLISHED_TOOLING,
  HERMES_TOOLING_MCP_ENV,
  HERMES_TOOLING_MCP_SECRET,
  HERMES_TOOLING_REMOTE_MCP_POLICY_KEY,
  HERMES_TOOLING_SKILL_SECRET_CANARY,
} from "../fixtures/hermes-tooling-config-export-live.ts";
import {
  OPENCLAW_TOOLING_MCP_ENV,
  OPENCLAW_TOOLING_MCP_SECRET,
  OPENCLAW_TOOLING_MCP_SERVER,
  OPENCLAW_TOOLING_MCP_URL,
  passesOpenClawToolingConfigExportLiveEvidence,
} from "../fixtures/openclaw-tooling-config-export-live.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "../live/config-export/config-export-validation.ts";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("E2E config export tooling schema and live fixture contracts (#15306)", () => {
  it.each(["openclaw", "hermes", "langchain-deepagents-code"] as const)(
    "validates the real %s skills, MCP, and tool settings export against the E2E v1alpha1 schema",
    async (agent) => {
      const raw = await renderToolingExport(agent);
      const parsed = parseConfigExport(raw);
      const safety = inspectConfigExportArtifactSafety(raw, [OPENCLAW_TOOLING_MCP_SECRET], parsed);

      expect(safety).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });
      expect(parsed.spec.integrations?.[`mcp-${OPENCLAW_TOOLING_MCP_SERVER}`]).toEqual({
        kind: "api",
        endpoints: [OPENCLAW_TOOLING_MCP_URL],
        credential: { env: OPENCLAW_TOOLING_MCP_ENV },
        sandboxEnv: OPENCLAW_TOOLING_MCP_ENV,
      });
      expect(parsed.spec.sandboxes.alpha?.agent.mcp?.servers).toHaveProperty(
        OPENCLAW_TOOLING_MCP_SERVER,
      );
      expect(parsed.spec.sandboxes.alpha?.agent.skills?.directories).toEqual(
        agent === "langchain-deepagents-code"
          ? undefined
          : [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
      );
    },
  );

  it("selects OpenClaw and Hermes live skill export targets when shared config export changes", () => {
    expect(
      catalogueTargetsForChangedFiles(["src/lib/actions/config/export-skills.ts"]).map(
        (target) => target.id,
      ),
    ).toEqual(expect.arrayContaining(["openclaw-skill-cli", "security-posture-hermes"]));
  });

  it("preserves secondary SSE MCP collision-free sandboxEnv and static custom headers in E2E parse", async () => {
    const raw = await renderToolingExport("openclaw");
    const parsed = parseConfigExport(raw);

    expect(parsed.spec.integrations?.["mcp-alerts"]).toEqual({
      kind: "api",
      endpoints: ["https://alerts.example.com/sse"],
      credential: { env: OPENCLAW_TOOLING_MCP_ENV },
      sandboxEnv: "MCP_ALERTS_KEY",
      authStyle: "header",
      headerName: "X-Api-Key",
    });
    expect(parsed.spec.sandboxes.alpha?.agent.mcp?.servers.alerts).toEqual({
      transport: "sse",
      url: "https://alerts.example.com/sse",
      exposure: "harness_native",
      custom_headers: {
        "X-Api-Key": "${MCP_ALERTS_KEY}",
        "X-Client": "nemoclaw",
      },
    });
    expect(raw).toContain("# review mcp.servers.alerts");
  });

  it.each([
    {
      label: "Deep Agents harness.settings",
      mutate: () => {
        const candidate = document();
        Object.assign(candidate.spec.sandboxes.sandbox!, {
          harness: {
            kind: "nvidia.fabric.langchain.deepagents",
            settings: { tools: { toolSearch: true } },
          },
        });
        return candidate;
      },
    },
    {
      label: "OpenClaw harness.settings with Hermes tool_search key",
      mutate: () => {
        const candidate = document({ agent: "openclaw" });
        Object.assign(candidate.spec.sandboxes.sandbox!.harness, {
          settings: { tools: { tool_search: { enabled: true } } },
        });
        return candidate;
      },
    },
    {
      label: "Hermes harness.settings with OpenClaw toolSearch key",
      mutate: () => {
        const candidate = document({ agent: "hermes" });
        Object.assign(candidate.spec.sandboxes.sandbox!.harness, {
          settings: { tools: { toolSearch: true } },
        });
        return candidate;
      },
    },
    {
      label: "header API integration missing headerName",
      mutate: () => {
        const candidate = document({ agent: "openclaw" });
        Object.assign(candidate.spec, {
          integrations: {
            "mcp-bookings": {
              kind: "api",
              endpoints: [OPENCLAW_TOOLING_MCP_URL],
              credential: { env: OPENCLAW_TOOLING_MCP_ENV },
              authStyle: "header",
            },
          },
        });
        return candidate;
      },
    },
    {
      label: "MCP server with non-harness_native exposure",
      mutate: () => {
        const candidate = document({ agent: "openclaw" });
        Object.assign(candidate.spec.sandboxes.sandbox!.agent, {
          mcp: {
            servers: {
              bookings: {
                transport: "streamable-http",
                url: OPENCLAW_TOOLING_MCP_URL,
                exposure: "gateway",
              },
            },
          },
        });
        return candidate;
      },
    },
  ])("rejects invalid E2E export contract for $label", ({ mutate }) => {
    expect(() => parseConfigExport(JSON.stringify(mutate()))).toThrow(
      "complete v1alpha1 export contract",
    );
  });

  it.each([
    {
      label: "matches expected Hermes tooling and report lines",
      mcpServers: [OPENCLAW_TOOLING_MCP_SERVER],
      passed: true,
    },
    {
      label: "expects no MCP servers when bookings is exported",
      mcpServers: [],
      passed: false,
    },
  ])("verifies Hermes live export evidence when caller $label", async ({ mcpServers, passed }) => {
    const source = toolingSnapshot("hermes");
    const raw = await renderToolingExport(
      "hermes",
      undefined,
      pinnedReleaseLookupFor("nvidia.fabric.hermes"),
    );
    mocks.load.mockReturnValue({ sandboxes: { alpha: source.registry } });
    mocks.readSandboxPolicy.mockReturnValue({
      ok: true,
      value: { document: source.policy.document },
    });
    const writeExport = async (_cmd: string, args: string[]) => {
      fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, raw);
      return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
    };
    mocks.command
      .mockImplementationOnce(writeExport)
      .mockImplementationOnce(writeExport)
      .mockResolvedValue({
        exitCode: 2,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "Config export failed (drifted).",
      });
    const disposables: Array<() => void> = [];

    const outcome = await verifyHermesConfigExportLive({
      artifacts: { writeJson: mocks.writeJson, writeText: mocks.writeText } as never,
      cleanup: {
        trackDisposable: (_name: string, fn: () => void) => disposables.push(fn),
      } as never,
      enabled: true,
      env: {},
      host: { command: mocks.command } as never,
      publishedTooling: {
        skillDirectories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
        mcpServers,
        mcpIntegrations: {
          [`mcp-${OPENCLAW_TOOLING_MCP_SERVER}`]: {
            endpoints: [OPENCLAW_TOOLING_MCP_URL],
            credentialReference: OPENCLAW_TOOLING_MCP_ENV,
            sandboxEnv: OPENCLAW_TOOLING_MCP_ENV,
          },
        },
        reportSubstrings: [
          "# review skills.directories",
          `# review mcp_servers.${OPENCLAW_TOOLING_MCP_SERVER}`,
          "# omitted tools.enabledGateways",
        ],
      },
      redactionValues: [OPENCLAW_TOOLING_MCP_SECRET],
      sandboxName: "alpha",
      releasePins: MOCK_RELEASE_PINS,
    });
    disposables.map((fn) => fn());

    expect(outcome).toEqual({ checked: true, passed });
    expect(mocks.writeJson).toHaveBeenCalledWith(
      "hermes-config-export-live-evidence.json",
      expect.objectContaining({
        toolDisclosureMatches: true,
        toolingMatches: passed,
        policyMatches: passed,
        credentialValuesOmitted: true,
      }),
    );
  });

  it("verifies OpenClaw live tooling export, drifted refusal, missing copied skill rejection, and cleanup restoration", async () => {
    mocks.load.mockImplementation(() => ({
      sandboxes: {
        alpha: {
          name: "alpha",
          agent: "openclaw",
          credentialEnv: "COMPATIBLE_API_KEY",
          endpointUrl: "https://inference.example/v1",
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
        },
      },
    }));
    const run = await runMockedOpenClawToolingLiveFixture({});

    expect(run.error).toBeNull();
    expect(run.result).toEqual({ passed: true });
    expect(run.writtenJson[0]?.payload).toEqual(passingOpenClawToolingEvidence());
    expect(run.writtenText).toHaveLength(1);
    expect(run.hostCalls.map((args) => args.slice(1, 4))).toEqual([
      ["alpha", "mcp", "add"],
      ["config", "export", "alpha"],
      ["config", "export", "alpha"],
      ["alpha", "mcp", "remove"],
    ]);
    expect(run.sandboxShellCalls).toHaveLength(4);

    const missingCopiedSkill = await runMockedOpenClawToolingLiveFixture({
      omitCopiedSkillFile: true,
    });
    expect(missingCopiedSkill.result).toEqual({ passed: false });
    expect(missingCopiedSkill.writtenJson[0]?.payload).toMatchObject({ skillsMatch: false });

    const reversedProgressive = await runMockedOpenClawToolingLiveFixture({
      sandboxToolSearchProbe: "true",
      mutatePublishedRaw: (raw) => raw.replace("toolSearch: true", "toolSearch: false"),
    });
    expect(reversedProgressive.result).toEqual({ passed: false });
    expect(reversedProgressive.writtenJson[0]?.payload).toMatchObject({
      harnessToolSettingsMatch: false,
    });

    const reversedDisabled = await runMockedOpenClawToolingLiveFixture({
      sandboxToolSearchProbe: "false",
    });
    expect(reversedDisabled.result).toEqual({ passed: false });
    expect(reversedDisabled.writtenJson[0]?.payload).toMatchObject({
      harnessToolSettingsMatch: false,
    });

    const matchingDisabled = await runMockedOpenClawToolingLiveFixture({
      sandboxToolSearchProbe: "false",
      mutatePublishedRaw: (raw) => raw.replace("toolSearch: true", "toolSearch: false"),
    });
    expect(matchingDisabled.result).toEqual({ passed: true });
    expect(matchingDisabled.writtenJson[0]?.payload).toMatchObject({
      harnessToolSettingsMatch: true,
    });
  });

  it("restores openclaw.json when staging fails after backup creation", async () => {
    mocks.load.mockImplementation(() => ({
      sandboxes: {
        alpha: {
          name: "alpha",
          agent: "openclaw",
          credentialEnv: "COMPATIBLE_API_KEY",
          endpointUrl: "https://inference.example/v1",
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
        },
      },
    }));
    const run = await runMockedOpenClawToolingLiveFixture({ stageToolingFails: true });

    expect(run.error?.message).toContain("staging OpenClaw remote/stdio MCP + codeMode failed");
    expect(run.sandboxShellCalls).toHaveLength(3);
    expect(run.sandboxShellCalls.at(-1)).toContain("mv -f");
    expect(run.hostCalls).toHaveLength(0);
  });

  it("restores the original MCP bridge policy after an uncertain policy-write timeout and reports restore failures", async () => {
    mocks.load.mockImplementation(() => ({
      sandboxes: {
        alpha: {
          name: "alpha",
          agent: "openclaw",
          credentialEnv: "COMPATIBLE_API_KEY",
          endpointUrl: "https://inference.example/v1",
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
        },
      },
    }));
    const restored = await runMockedOpenClawToolingLiveFixture({ policyWriteRejects: true });
    expect(restored.error?.message).toContain("gateway policy write timed out after remote apply");
    expect(restored.policyWriteDocuments).toHaveLength(2);
    expect(restored.policyWriteDocuments[0]).toContain("protocol: rest");
    expect(restored.policyWriteDocuments[1]).toContain("protocol: mcp");

    const restoreFailed = await runMockedOpenClawToolingLiveFixture({
      policyWriteRejects: true,
      policyRestoreFails: true,
    });
    expect(restoreFailed.error?.message).toContain(
      "gateway policy write timed out after remote apply",
    );
    expect(restoreFailed.error?.message).toContain("restore MCP bridge policy failed");
    expect(restoreFailed.policyWriteDocuments).toHaveLength(2);
  });

  it.each([
    { label: "restore openclaw.json fails", options: { restoreFails: true } },
    { label: "mcp remove fails", options: { mcpRemoveFails: true } },
  ])("fails OpenClaw live tooling evidence when $label during cleanup", async ({ options }) => {
    mocks.load.mockImplementation(() => ({
      sandboxes: {
        alpha: {
          name: "alpha",
          agent: "openclaw",
          credentialEnv: "COMPATIBLE_API_KEY",
          endpointUrl: "https://inference.example/v1",
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
        },
      },
    }));
    const run = await runMockedOpenClawToolingLiveFixture(options);

    expect(run.error).toBeNull();
    expect(run.result).toEqual({ passed: false });
    expect(run.writtenText).toHaveLength(0);
    expect(run.writtenJson[0]?.payload).toMatchObject({
      cleanupSucceeded: false,
    });
    expect(run.hostCalls.at(-1)?.slice(1, 4)).toEqual(["alpha", "mcp", "remove"]);
  });

  it("fails OpenClaw live tooling evidence when restricted MCP bridge unexpectedly publishes", async () => {
    mocks.load.mockImplementation(() => ({
      sandboxes: {
        alpha: {
          name: "alpha",
          agent: "openclaw",
          credentialEnv: "COMPATIBLE_API_KEY",
          endpointUrl: "https://inference.example/v1",
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
        },
      },
    }));
    const run = await runMockedOpenClawToolingLiveFixture({ driftedSucceeds: true });

    expect(run.result).toEqual({ passed: false });
    expect(run.writtenText).toHaveLength(0);
    expect(run.writtenJson[0]?.payload).toMatchObject({
      restrictedBridgePreventedPublication: false,
      restrictedBridgeReported: false,
    });

    const leaked = await runMockedOpenClawToolingLiveFixture({
      refusedDiagnosticLeaksTransport: true,
    });
    expect(leaked.result).toEqual({ passed: false });
    expect(leaked.writtenText).toHaveLength(0);
    expect(leaked.writtenJson[0]?.payload).toMatchObject({
      credentialValuesOmitted: false,
    });
  });

  it("records expected HTTP credential refusal for OpenClaw live tooling export in mock HTTP mode", async () => {
    mocks.load.mockImplementation(() => ({
      sandboxes: {
        alpha: {
          name: "alpha",
          agent: "openclaw",
          credentialEnv: "COMPATIBLE_API_KEY",
          endpointUrl: "http://host.openshell.internal:18080/v1",
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
        },
      },
    }));
    const run = await runMockedOpenClawToolingLiveFixture({
      endpointUrl: "http://host.openshell.internal:18080/v1",
    });

    expect(run.result).toEqual({ passed: true });
    expect(run.writtenJson[0]?.payload).toEqual({
      outcome: "expected-http-credential-refusal",
      credentialValuesOmitted: true,
      outputFileAbsent: true,
      refusalReported: true,
    });

    const leaked = await runMockedOpenClawToolingLiveFixture({
      endpointUrl: "http://host.openshell.internal:18080/v1",
      refusedDiagnosticLeaksTransport: true,
    });
    expect(leaked.result).toEqual({ passed: false });
    expect(leaked.writtenText).toHaveLength(0);
    expect(leaked.writtenJson[0]?.payload).toEqual({
      outcome: "expected-http-credential-refusal",
      credentialValuesOmitted: false,
      outputFileAbsent: true,
      refusalReported: true,
    });
  });

  it.each([
    "agentMatches",
    "cleanupSucceeded",
    "imageMatches",
    "credentialValuesOmitted",
    "harnessToolSettingsMatch",
    "managedMcpIntegrationMatches",
    "mcpProviderRulesOmitted",
    "mcpServersMatch",
    "reportLinesMatch",
    "restrictedBridgePreventedPublication",
    "restrictedBridgeReported",
    "skillsMatch",
  ] as const)("rejects OpenClaw live tooling evidence when %s is false", (field) => {
    expect(
      passesOpenClawToolingConfigExportLiveEvidence({
        ...passingOpenClawToolingEvidence(),
        [field]: false,
      }),
    ).toBe(false);
  });

  it("stages Hermes managed MCP bridge, policy cutover, and tooling expectations and restores sandbox state", async () => {
    mocks.load.mockReturnValue({
      sandboxes: {
        alpha: {
          name: "alpha",
          agent: "hermes",
          openshellDriver: "docker",
          credentialEnv: "NVIDIA_API_KEY",
          endpointUrl: "https://integrate.api.nvidia.com/v1",
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
        },
      },
    });
    const run = await runMockedHermesToolingLiveFixture();

    expect(run.errorMessage).toBeNull();
    expect(run.checked).toBe(true);
    expect(run.hostCalls.map((args) => args.slice(1, 4))).toEqual([
      ["alpha", "mcp", "add"],
      ["config", "export", "alpha"],
      ["alpha", "mcp", "remove"],
    ]);
    expect(run.sandboxShellCalls).toEqual([
      "phase-6-hermes-tooling-verify-placeholder",
      "phase-6-stage-hermes-tooling-export",
      "phase-6-restore-hermes-tooling-export",
    ]);
    expect(run.policyWrites).toHaveLength(3);
    expect(run.policyWrites[0]).toContain(HERMES_TOOLING_REMOTE_MCP_POLICY_KEY);
    expect(run.policyWrites[0]).toContain("mcp_bridge_bookings");
    expect(run.policyWrites[1]).toBe(run.bridgePolicyDoc);
    expect(run.policyWrites[2]).toBe(run.basePolicyDoc);
    expect(run.verifyInput).toMatchObject({
      publishedTooling: HERMES_LIVE_PUBLISHED_TOOLING,
      redactionValues: [
        "existing-secret",
        HERMES_TOOLING_MCP_SECRET,
        HERMES_TOOLING_SKILL_SECRET_CANARY,
      ],
    });
  });

  it("reports both verification and restoration diagnostics when both fail on the Hermes fixture", async () => {
    mocks.load.mockReturnValue({
      sandboxes: {
        alpha: {
          name: "alpha",
          agent: "hermes",
          openshellDriver: "docker",
          credentialEnv: "NVIDIA_API_KEY",
          endpointUrl: "https://integrate.api.nvidia.com/v1",
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
        },
      },
    });
    const run = await runMockedHermesToolingLiveFixture({
      restoreConfigFails: true,
      verifyRejects: "hermes export check failed: existing-secret",
    });

    expect(run.errorMessage).toMatch(
      /hermes export check failed: \[REDACTED\].*\/sandbox\/\.hermes\/config\.yaml may remain modified and must be restored before retrying.*cp: disk full/u,
    );
    expect(run.policyWrites).toHaveLength(3);
    expect(run.policyWrites[2]).toBe(run.basePolicyDoc);
  });

  it("verifies Deep Agents Code live skill and MCP export, conflict refusal, and restoration", async () => {
    const okRun = await runMockedDeepAgentsToolingLiveFixture({});
    expect(okRun.result).toEqual({ passed: true });
    expect(okRun.writtenJson[0]?.payload).toEqual(passingDeepAgentsToolingEvidence());
    expect(okRun.writtenText).toHaveLength(1);
    expect(okRun.hostCalls.map((args) => args.slice(1, 4))).toEqual([
      ["config", "export", "alpha"],
      ["config", "export", "alpha"],
    ]);
    expect(okRun.sandboxShellCalls).toHaveLength(3);

    const conflictFail = await runMockedDeepAgentsToolingLiveFixture({ conflictPublishes: true });
    expect(conflictFail.result).toEqual({ passed: false });
    expect(conflictFail.writtenText).toHaveLength(0);
    expect(conflictFail.writtenJson[0]?.payload).toMatchObject({
      conflictRefusalPreventedPublication: false,
    });

    const restoreFail = await runMockedDeepAgentsToolingLiveFixture({ restoreFails: true });
    expect(restoreFail.result).toEqual({ passed: false });
    expect(restoreFail.writtenText).toHaveLength(0);
    expect(restoreFail.writtenJson[0]?.payload).toMatchObject({
      cleanupSucceeded: false,
    });

    const dcodeTransportLeak = await runMockedDeepAgentsToolingLiveFixture({
      refusedDiagnosticLeaksTransport: true,
    });
    expect(dcodeTransportLeak.result).toEqual({ passed: false });
    expect(dcodeTransportLeak.writtenText).toHaveLength(0);
    expect(dcodeTransportLeak.writtenJson[0]?.payload).toMatchObject({
      credentialValuesOmitted: false,
    });
  });

  it("executes generated Hermes and Deep Agents live staging and restoration shell scripts end to end", async () => {
    const outcome = await runLiveShellStagingRoundtrip();
    expect(outcome).toEqual({
      dcodeConflictOk: false,
      dcodeConflictDiagHasDrifted: true,
      dcodeCleanOk: true,
      dcodeReportMatches: true,
      dcodeSecretRedacted: true,
      dcodeRestored: true,
      hermesChecked: outcome.hermesChecked,
      hermesPlaceholderVerified: outcome.hermesChecked,
      hermesRestrictedRefused: outcome.hermesChecked,
      hermesReportMatches: outcome.hermesChecked,
      hermesIntegrationMatches: outcome.hermesChecked,
      hermesOmittedWithoutPolicy: outcome.hermesChecked,
      hermesSecretRedacted: outcome.hermesChecked,
      hermesConfigRestored: outcome.hermesChecked,
      hermesSkillRemoved: outcome.hermesChecked,
    });
  });

  it("refuses to overwrite or delete a pre-existing fixture skill directory", () => {
    expect(runPreexistingFixtureSkillOwnershipCheck()).toEqual({
      dcodeStageExit: 2,
      dcodeStageMentionsPath: true,
      dcodeRestoreExit: 1,
      dcodeSkillUnchanged: true,
      hermesStageExit: 2,
      hermesStageMentionsPath: true,
      hermesRestoreExit: 1,
      hermesSkillUnchanged: true,
    });
  });

  it("reconciles owned fixture skills when staging throws after creating them", async () => {
    mocks.load.mockReturnValue({
      sandboxes: {
        alpha: {
          name: "alpha",
          agent: "hermes",
          openshellDriver: "docker",
          credentialEnv: "NVIDIA_API_KEY",
          endpointUrl: "https://integrate.api.nvidia.com/v1",
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
        },
      },
    });
    expect(await runInterruptedStagingReconciliationCheck()).toEqual({
      dcodeCalls: 2,
      dcodeError: "dcode stage transport interrupted",
      dcodeDirAbsent: true,
      hermesCalls: 3,
      hermesError: "hermes stage transport interrupted",
      hermesDirAbsent: true,
    });
  });

  it("restores original OpenClaw config after interruption immediately following remote backup", async () => {
    mocks.load.mockReturnValue({
      sandboxes: {
        alpha: {
          name: "alpha",
          agent: "openclaw",
          credentialEnv: "COMPATIBLE_API_KEY",
          endpointUrl: "https://inference.example/v1",
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
        },
      },
    });
    const interrupted = await runMockedOpenClawToolingLiveFixture({
      backupInterruptsAfterCopy: true,
    });
    expect(interrupted.error?.message).toContain("backup transport dropped after remote copy");
    expect(interrupted.sandboxShellArtifacts).toEqual([
      "openclaw-tooling-backup-openclaw-json",
      "openclaw-tooling-restore-openclaw-json",
    ]);

    expect(runOpenClawInterruptedBackupRecoveryCheck()).toEqual({
      uniquePaths: true,
      run1MarkerRecorded: true,
      overlapPreservedRun1: true,
      run1BackupConsumed: true,
      run2BackedUpOriginal: true,
      run2MarkerUpdated: true,
      restoredOriginal: true,
      markerRemovedAfterRestore: true,
      lockRemovedAfterRestore: true,
      run2BackupRemovedAfterRestore: true,
    });

    expect(await runConcurrentOpenClawStagingOwnershipCheck()).toEqual({
      secondErrorMentionsSandbox: true,
      secondMadeNoSandboxCalls: true,
      lockHeldDuringOverlap: true,
      lockReleasedAfterFirstRestore: true,
    });
  });

  it("invokes Deep Agents live tooling verification from the registry target path and propagates failures", async () => {
    const passed = await runMockedRegistryTargetDeepAgentsConfigExport({
      targetId: "ubuntu-repo-cloud-langchain-deepagents-code",
      classification: "success",
    });
    expect(passed.errorMessage).toBeNull();
    expect(passed.returnedClassification).toBe("success");
    expect(passed.hostCalls).toHaveLength(2);
    expect(passed.sandboxShellCalls).toEqual([
      "deepagents-tooling-backup-and-stage",
      "deepagents-tooling-clear-legacy-conflict",
      "deepagents-tooling-restore",
    ]);
    expect(passed.writtenJson[0]?.name).toBe("deepagents-tooling-config-export-live-evidence.json");

    const failed = await runMockedRegistryTargetDeepAgentsConfigExport({
      targetId: "ubuntu-repo-cloud-langchain-deepagents-code",
      classification: "success",
      conflictPublishes: true,
    });
    expect(failed.errorMessage).toContain(
      "Deep Agents Code live tooling config export verification failed for 'ubuntu-repo-cloud-langchain-deepagents-code'",
    );
    expect(failed.returnedClassification).toBeNull();

    const skippedRefusal = await runMockedRegistryTargetDeepAgentsConfigExport({
      targetId: "ubuntu-repo-cloud-langchain-deepagents-code",
      classification: "expected-refusal",
    });
    expect(skippedRefusal.errorMessage).toBeNull();
    expect(skippedRefusal.hostCalls).toHaveLength(0);
    expect(skippedRefusal.sandboxShellCalls).toHaveLength(0);

    const skippedOtherTarget = await runMockedRegistryTargetDeepAgentsConfigExport({
      targetId: "ubuntu-repo-cloud-openclaw",
      classification: "success",
    });
    expect(skippedOtherTarget.errorMessage).toBeNull();
    expect(skippedOtherTarget.hostCalls).toHaveLength(0);
    expect(skippedOtherTarget.sandboxShellCalls).toHaveLength(0);
  });

  it("uses non-reserved MCP credential env names and forwards isolated HOME/PATH to openshell policy IO", async () => {
    mocks.load.mockReturnValue({
      sandboxes: {
        alpha: {
          name: "alpha",
          agent: "openclaw",
          credentialEnv: "COMPATIBLE_API_KEY",
          endpointUrl: "https://inference.example/v1",
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
        },
      },
    });
    expect(() => validateMcpCredentialEnvName(OPENCLAW_TOOLING_MCP_ENV)).not.toThrow();
    expect(() => validateMcpCredentialEnvName(HERMES_TOOLING_MCP_ENV)).not.toThrow();

    expect(await runOpenClawDefaultHostPolicyEnvForwardingCheck()).toEqual({
      passed: true,
      openshellCallCount: 3,
      allForwardedCustomEnv: true,
    });
  });
});
