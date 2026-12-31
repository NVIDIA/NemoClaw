// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from "vitest";

import { catalogueTargetsForChangedFiles } from "../../../tools/e2e/target-catalogue.mts";
import { EXPORTED_SKILLS_MOUNT_TARGET } from "../../../src/lib/domain/config/export-document.ts";
import {
  passingOpenClawToolingEvidence,
  renderToolingExport,
  runInterruptedStagingReconciliationCheck,
  runLiveShellStagingRoundtrip,
  runMockedOpenClawToolingLiveFixture,
  runPreexistingFixtureSkillOwnershipCheck,
} from "./config-export-tooling-fixture.ts";

const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  load: vi.fn(),
  readSandboxPolicy: vi.fn(),
  save: vi.fn(),
  writeJson: vi.fn(),
  writeText: vi.fn(),
}));

vi.mock("../../../src/lib/state/registry/persistence.ts", () => ({
  REGISTRY_FILE: "/unused-export-registry.json",
  load: mocks.load,
  save: mocks.save,
}));

vi.mock("../../../src/lib/adapters/openshell/sandbox-policy-cli.ts", () => ({
  namedOpenShellGateway: (name: string) => ({ kind: "named", name }),
  cliOpenShellSandboxPolicyReader: { readSandboxPolicy: mocks.readSandboxPolicy },
}));

import {
  HERMES_LIVE_PUBLISHED_TOOLING,
  HERMES_TOOLING_MCP_ENV,
  HERMES_TOOLING_MCP_SECRET,
  HERMES_TOOLING_SKILL_SECRET_CANARY,
  assertHermesToolingAndConfigExport,
} from "../fixtures/hermes-tooling-config-export-live.ts";
import {
  OPENCLAW_TOOLING_MCP_ENV,
  passesOpenClawToolingConfigExportLiveEvidence,
} from "../fixtures/openclaw-tooling-config-export-live.ts";
import { validateMcpCredentialEnvName } from "../../../src/lib/actions/sandbox/mcp-bridge-validation.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "../live/config-export/config-export-validation.ts";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("E2E config export skills schema and live fixture contracts (#15306)", () => {
  it.each(["openclaw", "hermes"] as const)(
    "validates the real %s skills export against the E2E v1alpha1 schema",
    async (agent) => {
      const raw = await renderToolingExport(agent);
      const parsed = parseConfigExport(raw);
      const safety = inspectConfigExportArtifactSafety(raw, [], parsed);

      expect(safety).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });
      expect(parsed.spec.sandboxes.alpha?.agent.skills?.directories).toEqual([
        { folder: EXPORTED_SKILLS_MOUNT_TARGET },
      ]);
      expect(parsed.spec.sandboxes.alpha?.agent.skills?.duplicates).toBe("reject");
    },
  );

  it("selects OpenClaw and Hermes live skill export targets when shared config export changes", () => {
    expect(
      catalogueTargetsForChangedFiles(["src/lib/actions/config/export-skills.ts"]).map(
        (target) => target.id,
      ),
    ).toEqual(expect.arrayContaining(["openclaw-skill-cli", "security-posture-hermes"]));
  });

  it("verifies OpenClaw live skills export, missing copied skill rejection, and expected HTTP credential refusal", async () => {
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
    const okRun = await runMockedOpenClawToolingLiveFixture({});
    expect(okRun.result).toEqual({ passed: true });
    expect(okRun.writtenJson[0]?.payload).toEqual(passingOpenClawToolingEvidence());
    expect(okRun.writtenText).toHaveLength(1);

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
    const httpRefusal = await runMockedOpenClawToolingLiveFixture({
      endpointUrl: "http://host.openshell.internal:18080/v1",
    });
    expect(httpRefusal.result).toEqual({ passed: true });
    expect(httpRefusal.writtenJson[0]?.payload).toEqual({
      outcome: "expected-http-credential-refusal",
      credentialValuesOmitted: true,
      outputFileAbsent: true,
      refusalReported: true,
    });

    const httpLeak = await runMockedOpenClawToolingLiveFixture({
      endpointUrl: "http://host.openshell.internal:18080/v1",
      refusedDiagnosticLeaksTransport: true,
    });
    expect(httpLeak.result).toEqual({ passed: false });
    expect(httpLeak.writtenJson[0]?.payload).toMatchObject({
      outcome: "expected-http-credential-refusal",
      credentialValuesOmitted: false,
    });
  });

  it.each([
    "agentMatches",
    "cleanupSucceeded",
    "imageMatches",
    "credentialValuesOmitted",
    "harnessToolSettingsMatch",
    "managedMcpIntegrationMatches",
    "mcpBridgePolicyOmitted",
    "mcpServersMatch",
    "reportLinesMatch",
    "skillsMatch",
  ] as const)("rejects OpenClaw live skills evidence when %s is false", (field) => {
    expect(
      passesOpenClawToolingConfigExportLiveEvidence({
        ...passingOpenClawToolingEvidence(),
        [field]: false,
      }),
    ).toBe(false);
  });

  it("stages Hermes skill and managed MCP expectations for assertHermesConfigExport and restores sandbox state", async () => {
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
    const execShell = vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    mocks.command.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    const verifyExport = vi.fn().mockResolvedValue(true);

    const checked = await assertHermesToolingAndConfigExport({
      artifacts: { writeJson: mocks.writeJson, writeText: mocks.writeText } as never,
      cleanup: { trackDisposable: vi.fn() } as never,
      enabled: true,
      sandbox: { execShell } as never,
      env: {},
      host: { command: mocks.command } as never,
      redactionValues: ["existing-secret"],
      sandboxName: "alpha",
      verifyExport,
    });

    expect(checked).toBe(true);
    expect(execShell).toHaveBeenCalledTimes(2);
    expect(mocks.command.mock.calls.map((call) => (call[1] as string[]).slice(1, 4))).toEqual([
      ["alpha", "mcp", "add"],
      ["alpha", "mcp", "remove"],
    ]);
    expect(verifyExport).toHaveBeenCalledWith(
      expect.objectContaining({
        publishedTooling: HERMES_LIVE_PUBLISHED_TOOLING,
        redactionValues: [
          "existing-secret",
          HERMES_TOOLING_SKILL_SECRET_CANARY,
          HERMES_TOOLING_MCP_SECRET,
        ],
      }),
    );
    expect(() => validateMcpCredentialEnvName(OPENCLAW_TOOLING_MCP_ENV)).not.toThrow();
    expect(() => validateMcpCredentialEnvName(HERMES_TOOLING_MCP_ENV)).not.toThrow();
  });

  it("executes generated Hermes live skill staging and restoration scripts end to end", async () => {
    const outcome = await runLiveShellStagingRoundtrip();
    expect(outcome).toEqual({
      hermesReportMatches: true,
      hermesSecretRedacted: true,
      hermesSkillRemoved: true,
    });
  });

  it("refuses to overwrite or delete a pre-existing Hermes skill directory", () => {
    expect(runPreexistingFixtureSkillOwnershipCheck()).toEqual({
      hermesStageExit: 2,
      hermesStageMentionsPath: true,
      hermesRestoreExit: 1,
      hermesSkillUnchanged: true,
    });
  });

  it("reconciles an owned Hermes fixture skill when staging throws after creating it", async () => {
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
      hermesCalls: 2,
      hermesError: "hermes stage transport interrupted",
      hermesDirAbsent: true,
    });
  });
});
