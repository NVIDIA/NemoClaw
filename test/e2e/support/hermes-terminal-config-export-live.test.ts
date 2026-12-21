// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";

import { beforeEach, describe, expect, it, vi } from "vitest";
import { V1_IMAGE_REF_PLACEHOLDER } from "../../../src/lib/domain/config/export-document.ts";
import { V1ALPHA1_CHECKED_REVISION } from "../../../src/lib/domain/config/v1alpha1-checked-revision.ts";
import type { V1ParseSummary } from "../../support/v1-parse-consumer.ts";

const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  load: vi.fn(),
  readSandboxPolicy: vi.fn(),
  save: vi.fn(),
  exec: vi.fn(),
  execShell: vi.fn(),
  writeJson: vi.fn(),
  writeText: vi.fn(),
  validateWithPinnedV1: vi.fn(),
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
  passesHermesConfigExportLiveEvidence,
  verifyHermesConfigExportLive,
} from "../fixtures/hermes-config-export-live.ts";

const IMAGE_REF = "nvcr.io/nvidia/nemoclaw@sha256:" + "a".repeat(64);
const SECRET_CANARY = "nvapi-hermes-terminal-live-secret-canary";

function hermesYaml(terminalPort?: number, extraText = ""): string {
  const doc = {
    apiVersion: "nemoclaw.nvidia.com/v1alpha1",
    kind: "NemoClawConfig",
    metadata: {
      name: "hermes",
      uid: "123e4567-e89b-42d3-a456-426614174000",
    },
    spec: {
      gateway: {
        management: "managed",
        target: { docker: { port: 8080 } },
      },
      inferenceProviders: {
        "hosted-compatible-endpoint": {
          provider: "openai",
          api: "openai-completions",
          endpoint: "https://integrate.api.nvidia.com/v1",
          credential: { env: "NVIDIA_API_KEY" },
        },
      },
      sandboxes: {
        hermes: {
          image: { ref: V1_IMAGE_REF_PLACEHOLDER },
          network: { policy: { explicit: {} } },
          harness: {
            kind: "nvidia.fabric.hermes",
            ...(terminalPort === undefined
              ? {}
              : { settings: { interfaces: { terminal: { port: terminalPort } } } }),
          },
          agent: {
            name: "primary",
            inference: {
              routes: [
                {
                  name: "primary",
                  providerRef: "hosted-compatible-endpoint",
                  overrides: { model: "nvidia/model" },
                },
              ],
            },
          },
        },
      },
    },
  };
  return `${extraText}${JSON.stringify(doc)}`;
}

function pinnedSummary(): V1ParseSummary {
  return {
    revision: V1ALPHA1_CHECKED_REVISION,
    sandboxes: {
      hermes: {
        harnessKind: "nvidia.fabric.hermes",
        imageRef: V1_IMAGE_REF_PLACEHOLDER,
        integrationRefs: [],
      },
    },
    integrations: {},
  };
}

function runHermesTerminalLive(dashboardEnabled = false) {
  let dispose: (() => void) | undefined;
  return verifyHermesConfigExportLive({
    artifacts: { writeJson: mocks.writeJson, writeText: mocks.writeText },
    cleanup: {
      trackDisposable: (_description: string, cleanup: () => void) => {
        dispose = cleanup;
      },
    },
    enabled: true,
    dashboardEnabled,
    verifyTerminalChoice: true,
    sandbox: { exec: mocks.exec, execShell: mocks.execShell },
    env: dashboardEnabled
      ? {
          NEMOCLAW_DASHBOARD_PORT: "19000",
          NEMOCLAW_HERMES_DASHBOARD_INTERNAL_PORT: "19120",
          NEMOCLAW_HERMES_DASHBOARD_TUI: "1",
          NEMOCLAW_HERMES_API_PORT: "8643",
        }
      : {},
    host: { command: mocks.command },
    redactionValues: [SECRET_CANARY],
    sandboxName: "hermes",
    validateWithPinnedV1: mocks.validateWithPinnedV1,
  } as unknown as Parameters<typeof verifyHermesConfigExportLive>[0]).finally(() => {
    dispose?.();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockReturnValue({
    sandboxes: {
      hermes: {
        name: "hermes",
        agent: "hermes",
        credentialEnv: "NVIDIA_API_KEY",
        endpointUrl: "https://integrate.api.nvidia.com/v1",
        gatewayName: "nemoclaw",
        gatewayPort: 8080,
        workload: { kind: "managed-image", reference: IMAGE_REF },
      },
    },
  });
  mocks.readSandboxPolicy.mockReturnValue({ ok: false });
  mocks.validateWithPinnedV1.mockReturnValue(pinnedSummary());
  mocks.execShell.mockResolvedValue({ exitCode: 0, stdout: "19120 true\n", stderr: "" });
  mocks.exec.mockResolvedValue({ exitCode: 0, stdout: "200", stderr: "" });
});

describe("Hermes live terminal config export verification (#15438)", () => {
  it.each([
    {
      label: "disabled dashboard using --terminal",
      dashboardEnabled: false,
      expectedFlag: "--terminal",
    },
    {
      label: "enabled dual-port dashboard using --terminal-port 9119",
      dashboardEnabled: true,
      expectedFlag: "--terminal-port",
    },
  ])("verifies default omission and $label export", async ({ dashboardEnabled, expectedFlag }) => {
    const writeDefault = async (_cmd: string, args: string[]) => {
      fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, hermesYaml());
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    const writeTerminal = async (_cmd: string, args: string[]) => {
      fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, hermesYaml(9119));
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    mocks.command
      .mockImplementationOnce(writeDefault)
      .mockImplementationOnce(writeDefault)
      .mockResolvedValueOnce({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" })
      .mockResolvedValueOnce({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" })
      .mockImplementationOnce(writeTerminal);

    await expect(runHermesTerminalLive(dashboardEnabled)).resolves.toEqual({
      checked: true,
      passed: true,
    });
    expect(mocks.command.mock.calls[4]?.[1]).toContain(expectedFlag);
    expect(mocks.writeJson).toHaveBeenCalledWith(
      "hermes-config-export-live-evidence.json",
      expect.objectContaining({
        interfacesOmitted: true,
        terminalChoicePassed: true,
      }),
    );
  });

  it.each([
    {
      label: "missing terminal interface in YAML",
      terminalYaml: hermesYaml(),
    },
    {
      label: "secret leaked in terminal export comment",
      terminalYaml: hermesYaml(9119, `# leaked ${SECRET_CANARY}\n`),
    },
  ])("fails live evidence on $label", async ({ terminalYaml }) => {
    const writeDefault = async (_cmd: string, args: string[]) => {
      fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, hermesYaml());
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    const writeBadTerminal = async (_cmd: string, args: string[]) => {
      fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, terminalYaml);
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    mocks.command
      .mockImplementationOnce(writeDefault)
      .mockImplementationOnce(writeDefault)
      .mockResolvedValueOnce({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" })
      .mockResolvedValueOnce({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" })
      .mockImplementationOnce(writeBadTerminal);

    await expect(runHermesTerminalLive(false)).resolves.toEqual({
      checked: true,
      passed: false,
    });
    expect(passesHermesConfigExportLiveEvidence(mocks.writeJson.mock.calls[0]?.[1])).toBe(false);
  });
});
