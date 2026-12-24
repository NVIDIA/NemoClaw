// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  passingDeepAgentsToolingEvidence,
  passingOpenClawToolingEvidence,
  renderToolingExport,
  runLiveShellStagingRoundtrip,
  runMockedDeepAgentsToolingLiveFixture,
  runMockedOpenClawToolingLiveFixture,
  runInterruptedStagingReconciliationCheck,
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
  load: mocks.load,
  save: mocks.save,
}));

vi.mock("../../../src/lib/adapters/openshell/sandbox-policy-cli.ts", () => ({
  namedOpenShellGateway: (name: string) => ({ kind: "named", name }),
  cliOpenShellSandboxPolicyReader: { readSandboxPolicy: mocks.readSandboxPolicy },
}));

import {
  HERMES_LIVE_PUBLISHED_TOOLING,
  HERMES_TOOLING_SKILL_SECRET_CANARY,
  assertHermesToolingAndConfigExport,
} from "../fixtures/hermes-tooling-config-export-live.ts";
import { passesOpenClawToolingConfigExportLiveEvidence } from "../fixtures/openclaw-tooling-config-export-live.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "../live/config-export/config-export-validation.ts";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("E2E config export skills schema and live fixture contracts (#15306)", () => {
  it.each(["openclaw", "hermes", "langchain-deepagents-code"] as const)(
    "validates the real %s skills export against the E2E v1alpha1 schema",
    async (agent) => {
      const raw = await renderToolingExport(agent);
      const parsed = parseConfigExport(raw);
      const safety = inspectConfigExportArtifactSafety(raw, [], parsed);

      expect(safety).toEqual({ internalTransportsAbsent: true, knownSecretsAbsent: true });
      expect(parsed.spec.sandboxes.alpha?.agent.skills?.directories).toHaveLength(1);
      expect(parsed.spec.sandboxes.alpha?.agent.skills?.duplicates).toBe("reject");
    },
  );

  it("verifies OpenClaw live skills export and expected HTTP credential refusal", async () => {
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
    "consumerChecked",
    "consumerPassed",
    "credentialValuesOmitted",
    "harnessToolSettingsMatch",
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

  it("stages Hermes skill expectations for assertHermesConfigExport and restores sandbox state", async () => {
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
    expect(verifyExport).toHaveBeenCalledWith(
      expect.objectContaining({
        publishedTooling: HERMES_LIVE_PUBLISHED_TOOLING,
        redactionValues: ["existing-secret", HERMES_TOOLING_SKILL_SECRET_CANARY],
      }),
    );
  });

  it("verifies Deep Agents Code live skill export and restoration", async () => {
    const okRun = await runMockedDeepAgentsToolingLiveFixture({});
    expect(okRun.result).toEqual({ passed: true });
    expect(okRun.writtenJson[0]?.payload).toEqual(passingDeepAgentsToolingEvidence());
    expect(okRun.writtenText).toHaveLength(1);
    expect(okRun.sandboxShellCalls).toHaveLength(2);

    const restoreFail = await runMockedDeepAgentsToolingLiveFixture({ restoreFails: true });
    expect(restoreFail.result).toEqual({ passed: false });
    expect(restoreFail.writtenText).toHaveLength(0);
    expect(restoreFail.writtenJson[0]?.payload).toMatchObject({
      cleanupSucceeded: false,
    });
  });

  it("executes generated Hermes and Deep Agents live skill staging and restoration scripts end to end", async () => {
    const outcome = await runLiveShellStagingRoundtrip();
    expect(outcome).toEqual({
      dcodeCleanOk: true,
      dcodeReportMatches: true,
      dcodeSecretRedacted: true,
      dcodeRestored: true,
      hermesReportMatches: true,
      hermesSecretRedacted: true,
      hermesSkillRemoved: true,
    });
  });

  it("refuses to overwrite or delete pre-existing Deep Agents and Hermes skill directories", () => {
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

  it("reconciles owned Deep Agents and Hermes fixture skills when staging throws after creating them", async () => {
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
      hermesCalls: 2,
      hermesError: "hermes stage transport interrupted",
      hermesDirAbsent: true,
    });
  });
});
