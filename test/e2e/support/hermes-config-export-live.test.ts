// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

import { redactString } from "../fixtures/redaction.ts";

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReleasePinSource } from "../fixtures/config-export-image-evidence.ts";
import { MINIMUM_V1_RELEASE } from "../../../src/lib/domain/config/v1-release.ts";
import { MessagingSetupApplier } from "../../../src/lib/messaging/applier/setup-applier.ts";
import { compactSandboxMessagingPlanForPersistence } from "../../../src/lib/messaging/persistence.ts";
import { exportSnapshots } from "../../../src/lib/actions/config/export-test-fixture.ts";
import { messagingSnapshot } from "../../../src/lib/domain/config/export-messaging-test-fixture.ts";
import { parseConfigExport } from "../live/config-export/config-export-validation.ts";
import { normalizeNativeHostedProviderAuthorities } from "../../../src/lib/state/registry/native-provider-authority-state.ts";
import { V1_RELEASE_PINS } from "../../fixtures/v1-config-consumer/v0.1.0-agent-image-pins.ts";
import {
  HERMES_RELEASE_IMAGE,
  exportedHermesDocument,
} from "./hermes-config-export-document-fixture.ts";

const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  load: vi.fn(),
  readSandboxPolicy: vi.fn(),
  setSandboxPolicy: vi.fn(),
  save: vi.fn(),
  exec: vi.fn(),
  execShell: vi.fn(),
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

import {
  type HermesConfigExportLiveEvidence,
  passesHermesConfigExportLiveEvidence,
  verifyHermesConfigExportLive,
} from "../live/config-export/config-export-hermes.ts";
import {
  HERMES_TOOLING_REMOTE_MCP_POLICY_KEY,
  renderHermesToolingExportPolicy,
} from "../fixtures/hermes-tooling-config-export-live.ts";
import {
  buildHermesMcpExpectationFixture,
  runMockedHermesToolingLiveFixture,
} from "./config-export-tooling-fixture.ts";

const IMAGE_REF = "nvcr.io/nvidia/nemoclaw@sha256:" + "a".repeat(64);
const EMPTY_MESSAGING_PLAN = MessagingSetupApplier.emptyPlan("hermes", "hermes");

const RELEASE_HEADER = `# release tag="${V1_RELEASE_PINS.release}"\n`;

function exportedHermesYaml(): string {
  return RELEASE_HEADER + JSON.stringify(exportedHermesDocument());
}

/** Replace text that the document must hold, so a case cannot pass on an unchanged document. */
function edited(yaml: string, from: string | RegExp, to: string): string {
  const result = yaml.replace(from, to);
  expect(result).not.toBe(yaml);
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockReturnValue({
    sandboxes: {
      hermes: {
        credentialEnv: "NVIDIA_API_KEY",
        endpointUrl: "https://integrate.api.nvidia.com/v1",
        gatewayName: "nemoclaw",
        gatewayPort: 8080,
        workload: { kind: "managed-image", reference: IMAGE_REF },
      },
    },
  });
  mocks.readSandboxPolicy.mockReturnValue({ ok: false });
});

function passingEvidence(): Extract<HermesConfigExportLiveEvidence, { outcome: "published" }> {
  // A source without channels publishes no integration.
  const integrations = { integrationRefs: { hermes: [] }, credentialEnv: {} };
  return {
    outcome: "published",
    agent: "nvidia.fabric.hermes",
    aliasesEquivalent: true,
    checked: true,
    integrations: {
      expected: integrations,
      actual: { nemoclaw: integrations, nemohermes: integrations },
      passed: true,
    },
    credentialReferenceMatches: true,
    credentialValuesOmitted: true,
    gatewayPortMatches: true,
    identityDriftPreventedPublication: true,
    identityDriftReported: true,
    agentImageMatches: true,
    interfacesOmitted: true,
    toolDisclosureMatches: true,
    toolingMatches: true,
    messagingChannelsReported: true,
    dashboardRuntimeMatches: true,
    inferenceEndpointMatches: true,
    launchersSucceeded: true,
    policyMatches: true,
    sandboxNameMatches: true,
  };
}

async function runEnabledFixture(
  redactionValues: readonly string[] = [],
  dashboardEnabled = false,
  environment: NodeJS.ProcessEnv = {},
  overrides: {
    sandboxName?: string;
    publishedChannels?: readonly string[];
    releasePins?: ReleasePinSource;
  } = {},
) {
  let dispose: (() => void) | undefined;
  const env = {
    ...(dashboardEnabled
      ? {
          NEMOCLAW_DASHBOARD_PORT: "19000",
          NEMOCLAW_HERMES_DASHBOARD_INTERNAL_PORT: "19120",
          NEMOCLAW_HERMES_DASHBOARD_TUI: "TRUE",
          NEMOCLAW_HERMES_API_PORT: "8643",
        }
      : {}),
    ...environment,
  };
  try {
    return await verifyHermesConfigExportLive({
      artifacts: { writeJson: mocks.writeJson, writeText: mocks.writeText },
      cleanup: {
        trackDisposable: (_description: string, cleanup: () => void) => {
          dispose = cleanup;
        },
      },
      enabled: true,
      dashboardEnabled,
      sandbox: { exec: mocks.exec, execShell: mocks.execShell },
      env,
      host: { command: mocks.command },
      redactionValues,
      sandboxName: "hermes",
      releasePins: {
        latestStableRelease: async () => V1_RELEASE_PINS.release,
        releasePins: async () => V1_RELEASE_PINS,
      },
      ...overrides,
    } as unknown as Parameters<typeof verifyHermesConfigExportLive>[0]);
  } finally {
    dispose?.();
  }
}

describe("Hermes config export live evidence", () => {
  it.each([
    { label: "full", plan: EMPTY_MESSAGING_PLAN },
    { label: "compact", plan: compactSandboxMessagingPlanForPersistence(EMPTY_MESSAGING_PLAN) },
  ])("validates published exports with a $label empty messaging plan", async ({ plan }) => {
    Object.assign(mocks.load().sandboxes.hermes, {
      name: "hermes",
      agent: "hermes",
      messaging: { schemaVersion: 1, plan },
    });
    const raw = exportedHermesYaml();
    const writeExport = async (_command: string, args: string[]) => {
      fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, raw);
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    mocks.command
      .mockImplementationOnce(writeExport)
      .mockImplementationOnce(writeExport)
      .mockResolvedValue({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" });

    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: true });
    expect(mocks.writeJson).toHaveBeenCalledWith(
      "hermes-config-export-live-evidence.json",
      passingEvidence(),
    );
    expect(mocks.writeText).toHaveBeenCalledWith("hermes-config-export.yaml", raw);
    // The fixture removes its private copies of the export.
    const args = mocks.command.mock.calls[0]![1] as string[];
    expect(fs.existsSync(path.dirname(args[args.indexOf("--output") + 1]!))).toBe(false);
  });

  it.each(["openclaw", "hermes"] as const)(
    "reads the document the exporter writes for %s with every mapped channel and search (#15389)",
    async (agent) => {
      const channels = [
        { id: "telegram" },
        { id: "discord" },
        { id: "slack" },
        { id: "teams" },
      ] as const;
      const source = messagingSnapshot(agent, channels, { tavily: true });
      const { writeStdout } = await exportSnapshots([source]);
      const document = parseConfigExport(writeStdout.mock.calls[0]![0]);

      // Slack's two tokens are two integrations.
      expect(Object.keys(document.spec.integrations ?? {})).toEqual([
        "discord",
        "slack",
        "slack-app",
        "tavily-search",
        "teams",
        "telegram",
      ]);
    },
  );

  it.each([
    {
      label: "the caller names Discord as published",
      publishedChannels: ["discord"],
      rewrite: (yaml: string) => yaml,
      passed: true,
    },
    {
      label: "the caller expects no published channel",
      publishedChannels: [],
      rewrite: (yaml: string) => yaml,
      passed: false,
    },
    {
      label: "the YAML reads the Discord token from another variable",
      publishedChannels: ["discord"],
      rewrite: (yaml: string) => edited(yaml, "env: DISCORD_BOT_TOKEN", "env: OTHER_BOT_TOKEN"),
      passed: false,
    },
    {
      label: "the YAML's agent lists no integration",
      publishedChannels: ["discord"],
      rewrite: (yaml: string) => edited(yaml, /\n +integrationRefs:\n +- discord/u, ""),
      passed: false,
    },
  ])(
    "runs every check on the exporter's Hermes Discord output when $label (#15389)",
    async ({ publishedChannels, rewrite, passed }) => {
      // The live target onboards Hermes with a server ID and a user ID, as this fixture does.
      const source = messagingSnapshot("hermes", [{ id: "discord" }]);
      const release = MINIMUM_V1_RELEASE;
      const exported = await exportSnapshots([source], undefined, undefined, {
        lookupV1ImagePin: async () => ({ kind: "pinned", reference: HERMES_RELEASE_IMAGE }),
        latestV1Release: async () => release,
      });
      const raw = rewrite(exported.writeStdout.mock.calls[0]![0]);
      mocks.load.mockReturnValue({ sandboxes: { alpha: source.registry } });
      mocks.readSandboxPolicy.mockReturnValue({
        ok: true,
        value: { document: source.policy.document },
      });
      const writeExport = async (_command: string, args: string[]) => {
        fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, raw);
        return { exitCode: 0, stderr: "", stdout: "" };
      };
      mocks.command
        .mockImplementationOnce(writeExport)
        .mockImplementationOnce(writeExport)
        .mockResolvedValue({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" });

      await expect(
        runEnabledFixture(
          [],
          false,
          {},
          {
            sandboxName: "alpha",
            publishedChannels,
            releasePins: {
              latestStableRelease: async () => release,
              releasePins: async () => ({ ...V1_RELEASE_PINS, release }),
            },
          },
        ),
      ).resolves.toEqual({ checked: true, passed });
      expect(mocks.writeJson).toHaveBeenCalledWith(
        "hermes-config-export-live-evidence.json",
        expect.objectContaining({
          credentialValuesOmitted: true,
          interfacesOmitted: true,
          messagingChannelsReported: true,
          policyMatches: true,
          sandboxNameMatches: true,
          integrations: expect.objectContaining({
            expected: {
              integrationRefs: { alpha: ["discord"] },
              credentialEnv: { discord: "DISCORD_BOT_TOKEN" },
            },
            passed,
          }),
        }),
      );
    },
  );

  it("checks that both launchers export the Hermes image for the reported release", async () => {
    const pin = V1_RELEASE_PINS.agentImages.find(({ adapters }) =>
      adapters.includes("nvidia.fabric.hermes"),
    )!;
    const raw = `# release tag="${V1_RELEASE_PINS.release}"\n${JSON.stringify(exportedHermesDocument(pin.reference))}`;
    const writeExport = async (_command: string, args: string[]) => {
      fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, raw);
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    mocks.command
      .mockImplementationOnce(writeExport)
      .mockImplementationOnce(writeExport)
      .mockResolvedValue({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" });

    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: true });
    expect(mocks.writeJson).toHaveBeenCalledWith(
      "hermes-config-export-live-evidence.json",
      passingEvidence(),
    );
  });

  it.each(
    [
      { label: "missing", header: "" },
      { label: "different", header: '# release tag="v0.1.1"\n' },
      { label: "duplicate", header: RELEASE_HEADER + RELEASE_HEADER },
    ].flatMap((entry) => [
      { ...entry, alias: "nemoclaw" },
      { ...entry, alias: "nemohermes" },
    ]),
  )("rejects a $label release header from $alias", async ({ header, alias }) => {
    mocks.command.mockImplementation(async (_command: string, args: string[]) => {
      const selectedAlias = args[0]!.endsWith("nemohermes.js") ? "nemohermes" : "nemoclaw";
      const raw =
        (selectedAlias === alias ? header : RELEASE_HEADER) +
        JSON.stringify(exportedHermesDocument());
      fs.writeFileSync(args[args.indexOf("--output") + 1]!, raw);
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    await expect(runEnabledFixture()).rejects.toThrow(
      /exactly one Agent Configs release|latest stable release is/u,
    );
    expect(mocks.writeText).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  describe.each([
    {
      refusal: "messaging observation",
      source: { messaging: { schemaVersion: 1, plan: { channels: [] } } },
      diagnostic:
        "Config export failed (unsupported).\nsource.messaging (unsupported): Unsupported source.",
    },
  ])("$refusal registry preservation", ({ source, diagnostic }) => {
    it.each([
      ["unchanged", "https://integrate.api.nvidia.com/v1", "original-provider-id", true],
      ["sandbox changed", "https://unexpected.example/v1", "original-provider-id", false],
      [
        "authority changed",
        "https://integrate.api.nvidia.com/v1",
        "replacement-provider-id",
        false,
      ],
    ] as const)(
      "checks normalized registry state when %s",
      async (_change, endpointUrl, providerId, passed) => {
        const diskState = {
          sandboxes: {
            hermes: {
              credentialEnv: "NVIDIA_API_KEY",
              endpointUrl: "https://integrate.api.nvidia.com/v1",
              gatewayName: "nemoclaw",
              workload: { kind: "managed-image", reference: IMAGE_REF },
              ...source,
            },
          },
          nativeHostedProviderAuthorities: {
            nemoclaw: {
              "openrouter-api": {
                schemaVersion: 1,
                profileId: "nemoclaw-openrouter-inference-v1",
                providerName: "nemoclaw-openrouter-api-v1",
                providerId: "original-provider-id",
              },
            },
          },
        };
        mocks.load.mockImplementation(() => {
          const loaded = JSON.parse(JSON.stringify(diskState)) as typeof diskState;
          return {
            ...loaded,
            nativeHostedProviderAuthorities: normalizeNativeHostedProviderAuthorities(
              loaded.nativeHostedProviderAuthorities,
            ),
          };
        });
        const initial = mocks.load();
        expect(Object.getPrototypeOf(initial.nativeHostedProviderAuthorities)).toBeNull();
        expect(Object.getPrototypeOf(initial.nativeHostedProviderAuthorities.nemoclaw)).toBeNull();
        expect(initial.nativeHostedProviderAuthorities.nemoclaw["openrouter-api"].providerId).toBe(
          "original-provider-id",
        );
        expect(mocks.load()).not.toBe(initial);
        mocks.command.mockImplementation(async () => {
          diskState.sandboxes.hermes.endpointUrl = endpointUrl;
          diskState.nativeHostedProviderAuthorities.nemoclaw["openrouter-api"].providerId =
            providerId;
          return { exitCode: 2, stdout: "", stderr: diagnostic };
        });
        await expect(runEnabledFixture()).resolves.toEqual({
          checked: true,
          passed,
        });
        expect(mocks.writeJson).toHaveBeenCalledWith(
          "hermes-config-export-live-evidence.json",
          expect.objectContaining({ sourceRegistryUnchanged: passed }),
        );
        expect(mocks.save).not.toHaveBeenCalled();
        expect(mocks.writeText).not.toHaveBeenCalled();
      },
    );
  });

  it.each([
    { label: "malformed", plan: { channels: [] } },
    { label: "foreign", plan: { ...EMPTY_MESSAGING_PLAN, sandboxName: "foreign" } },
  ])("rejects published exports with a $label messaging plan", async ({ plan }) => {
    Object.assign(mocks.load().sandboxes.hermes, {
      name: "hermes",
      agent: "hermes",
      messaging: { schemaVersion: 1, plan },
    });
    mocks.command.mockImplementation(async (_command: string, args: string[]) => {
      fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, exportedHermesYaml());
      return { exitCode: 0, stderr: "", stdout: "" };
    });

    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: false });
    expect(mocks.writeJson).toHaveBeenCalledWith("hermes-config-export-live-evidence.json", {
      outcome: "expected-refusal",
      aliasesEquivalent: false,
      checked: true,
      credentialValuesOmitted: true,
      outputFilesAbsent: false,
      refusalCausesMatch: false,
      refusalCategoriesMatch: false,
      sourceRegistryUnchanged: true,
    });
    expect(mocks.writeText).not.toHaveBeenCalled();
    expect(mocks.readSandboxPolicy).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("accepts the complete redacted export contract", () => {
    expect(passesHermesConfigExportLiveEvidence(passingEvidence())).toBe(true);
  });

  it.each([
    "aliasesEquivalent",
    "credentialReferenceMatches",
    "credentialValuesOmitted",
    "gatewayPortMatches",
    "identityDriftPreventedPublication",
    "identityDriftReported",
    "agentImageMatches",
    "interfacesOmitted",
    "toolDisclosureMatches",
    "toolingMatches",
    "messagingChannelsReported",
    "dashboardRuntimeMatches",
    "inferenceEndpointMatches",
    "launchersSucceeded",
    "policyMatches",
    "sandboxNameMatches",
  ] as const)("rejects evidence when %s is false", (field) => {
    expect(passesHermesConfigExportLiveEvidence({ ...passingEvidence(), [field]: false })).toBe(
      false,
    );
  });

  it("rejects evidence for a different agent", () => {
    expect(passesHermesConfigExportLiveEvidence({ ...passingEvidence(), agent: "openclaw" })).toBe(
      false,
    );
  });

  it("accepts the unsupported credential-bearing HTTP refusal from both aliases", () => {
    expect(
      passesHermesConfigExportLiveEvidence({
        outcome: "expected-refusal",
        aliasesEquivalent: true,
        checked: true,
        credentialValuesOmitted: true,
        outputFilesAbsent: true,
        refusalCausesMatch: true,
        refusalCategoriesMatch: true,
        sourceRegistryUnchanged: true,
      }),
    ).toBe(true);
  });

  it.each([
    "aliasesEquivalent",
    "credentialValuesOmitted",
    "outputFilesAbsent",
    "refusalCategoriesMatch",
    "refusalCausesMatch",
    "sourceRegistryUnchanged",
  ] as const)("rejects expected-refusal evidence when %s is false", (field) => {
    expect(
      passesHermesConfigExportLiveEvidence({
        outcome: "expected-refusal",
        aliasesEquivalent: true,
        checked: true,
        credentialValuesOmitted: true,
        outputFilesAbsent: true,
        refusalCausesMatch: true,
        refusalCategoriesMatch: true,
        sourceRegistryUnchanged: true,
        [field]: false,
      }),
    ).toBe(false);
  });

  it("accepts the live mock route only when both aliases refuse the unsupported export", async () => {
    mocks.load.mockReturnValue({
      sandboxes: {
        hermes: {
          credentialEnv: "NVIDIA_API_KEY",
          endpointUrl: "http://host.openshell.internal:35271/v1",
          gatewayName: "nemoclaw",
          workload: { kind: "managed-image", reference: IMAGE_REF },
        },
      },
    });
    const refusal = {
      exitCode: 2,
      stdout: "",
      stderr:
        "Config export failed (unsupported).\nspec.inferenceProviders[].credential (unsupported): V1alpha1 requires HTTPS when an inference provider declares a credential.\n",
    };
    mocks.command.mockResolvedValue(refusal);

    await expect(runEnabledFixture(["secret-value"])).resolves.toEqual({
      checked: true,
      passed: true,
    });
    expect(mocks.writeJson).toHaveBeenCalledWith("hermes-config-export-live-evidence.json", {
      outcome: "expected-refusal",
      aliasesEquivalent: true,
      checked: true,
      credentialValuesOmitted: true,
      outputFilesAbsent: true,
      refusalCausesMatch: true,
      refusalCategoriesMatch: true,
      sourceRegistryUnchanged: true,
    });
    expect(mocks.writeText).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("accepts unsupported HTTP refusal after the real fixture redactor", async () => {
    mocks.load().sandboxes.hermes.endpointUrl = "http://host.openshell.internal:35271/v1";
    const diagnostic = redactString(
      "Config export failed (unsupported).\nspec.inferenceProviders[].credential (unsupported): V1alpha1 requires HTTPS when an inference provider declares a credential.",
    );
    expect(diagnostic).toContain("credential <REDACTED>");
    // The live boundary cannot distinguish these original category tokens after redaction.
    expect(diagnostic).toBe(
      redactString(
        "Config export failed (unsupported).\nspec.inferenceProviders[].credential (policy-not-representable): V1alpha1 requires HTTPS when an inference provider declares a credential.",
      ),
    );
    mocks.command.mockResolvedValue({ exitCode: 2, stdout: "", stderr: diagnostic });
    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: true });
    expect(mocks.writeText).not.toHaveBeenCalled();
  });

  it("accepts different redacted details when both aliases report the same refusal category", async () => {
    mocks.load().sandboxes.hermes.endpointUrl = "http://host.openshell.internal:35271/v1";
    mocks.command
      .mockResolvedValueOnce({
        exitCode: 2,
        stdout: "",
        stderr:
          "Config export failed (unsupported).\nspec.inferenceProviders[].credential (unsupported): First detail.",
      })
      .mockResolvedValueOnce({
        exitCode: 2,
        stdout: "",
        stderr:
          "Config export failed (unsupported).\nspec.inferenceProviders[].credential <REDACTED> Different detail.",
      });
    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: true });
  });

  it.each([
    {
      name: "HTTP credential",
      driver: "docker",
      endpoint: "http:",
      messaging: undefined,
      fields: [],
    },
    { name: "Podman", driver: "podman", endpoint: "https:", messaging: undefined, fields: [] },
    {
      name: "messaging",
      driver: "docker",
      endpoint: "https:",
      messaging: { schemaVersion: 1, plan: { channels: [] } },
      fields: [],
    },
    ...[
      "spec.inferenceProviders[].credential",
      "spec.sandboxes[].runtime.provider",
      "source.messaging",
    ].map((missing) => ({
      name: `combined source missing ${missing}`,
      driver: "podman",
      endpoint: "http:",
      messaging: { schemaVersion: 1, plan: { channels: [] } },
      fields: [
        "spec.inferenceProviders[].credential",
        "spec.sandboxes[].runtime.provider",
        "source.messaging",
      ].filter((field) => field !== missing),
    })),
  ])(
    "rejects unrelated or incomplete refusal causes for $name",
    async ({ driver, endpoint, messaging, fields }) => {
      Object.assign(mocks.load().sandboxes.hermes, {
        openshellDriver: driver,
        endpointUrl: `${endpoint}//host.openshell.internal:35271/v1`,
        messaging,
      });
      mocks.command.mockResolvedValue({
        exitCode: 2,
        stdout: "",
        stderr: redactString(
          [
            "Config export failed (unsupported).",
            "source.workload.startupProfile (unsupported): Unrelated refusal.",
            ...fields.map((field) => `${field} (unsupported): Expected cause.`),
          ].join("\n"),
        ),
      });
      await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: false });
      expect(mocks.writeText).not.toHaveBeenCalled();
    },
  );

  it("requires every active refusal cause from each alias after redaction", async () => {
    Object.assign(mocks.load().sandboxes.hermes, {
      openshellDriver: "podman",
      endpointUrl: "http://host.openshell.internal:35271/v1",
      messaging: { schemaVersion: 1, plan: { channels: [] } },
    });
    const diagnostic = redactString(
      [
        "Config export failed (unsupported).",
        "spec.inferenceProviders[].credential (unsupported): HTTP credential refusal.",
        "spec.sandboxes[].runtime.provider (unsupported): Podman refusal.",
        "source.messaging (unsupported): Messaging refusal.",
      ].join("\n"),
    );
    mocks.command.mockResolvedValue({ exitCode: 2, stdout: "", stderr: diagnostic });
    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: true });
    mocks.command
      .mockResolvedValueOnce({ exitCode: 2, stdout: "", stderr: diagnostic })
      .mockResolvedValueOnce({
        exitCode: 2,
        stdout: "",
        stderr: diagnostic.split("\n").slice(0, -1).join("\n"),
      });
    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: false });
  });

  it.each([
    {
      name: "HTTP",
      driver: "docker",
      endpoint: "http:",
      messaging: undefined,
      field: "spec.inferenceProviders[].credential",
    },
    {
      name: "Podman",
      driver: "podman",
      endpoint: "https:",
      messaging: undefined,
      field: "spec.sandboxes[].runtime.provider",
    },
    {
      name: "messaging",
      driver: "docker",
      endpoint: "https:",
      messaging: { schemaVersion: 1, plan: { channels: [] } },
      field: "source.messaging",
    },
  ])(
    "rejects unrelated findings alongside the expected $name refusal",
    async ({ driver, endpoint, messaging, field }) => {
      Object.assign(mocks.load().sandboxes.hermes, {
        openshellDriver: driver,
        endpointUrl: `${endpoint}//host.openshell.internal:35271/v1`,
        messaging,
      });
      mocks.command.mockResolvedValue({
        exitCode: 2,
        stdout: "",
        stderr: redactString(
          [
            "Config export failed (unsupported).",
            `${field} (unsupported): Expected cause.`,
            "source.unrelated (unsupported): Unrelated cause.",
          ].join("\n"),
        ),
      });
      await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: false });
    },
  );

  it.each([
    {
      name: "HTTP",
      driver: "docker",
      endpoint: "http:",
      field: "spec.inferenceProviders[].credential",
    },
    {
      name: "Podman",
      driver: "podman",
      endpoint: "https:",
      field: "spec.sandboxes[].runtime.provider",
    },
  ])("accepts the existing policy refusal alongside $name", async ({ driver, endpoint, field }) => {
    Object.assign(mocks.load().sandboxes.hermes, {
      openshellDriver: driver,
      endpointUrl: `${endpoint}//host.openshell.internal:35271/v1`,
    });
    mocks.command.mockResolvedValue({
      exitCode: 2,
      stdout: "",
      stderr: redactString(
        [
          "Config export failed (unsupported, policy-not-representable).",
          `${field} (unsupported): Expected cause.`,
          "spec.sandboxes[].network.policy (policy-not-representable): Policy is not representable.",
        ].join("\n"),
      ),
    });
    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: true });
  });

  it("rejects different allowed refusal fields from the two aliases", async () => {
    mocks.load().sandboxes.hermes.messaging = { schemaVersion: 1, plan: { channels: [] } };
    const diagnostic =
      "Config export failed (unsupported).\nsource.messaging (unsupported): Messaging refusal.";
    mocks.command
      .mockResolvedValueOnce({ exitCode: 2, stdout: "", stderr: diagnostic })
      .mockResolvedValueOnce({
        exitCode: 2,
        stdout: "",
        stderr: `${diagnostic}\nsource.sandbox.providers (unsupported): Provider refusal.`,
      });
    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: false });
    expect(mocks.writeJson).toHaveBeenCalledWith(
      "hermes-config-export-live-evidence.json",
      expect.objectContaining({
        aliasesEquivalent: false,
        refusalCategoriesMatch: true,
        sourceRegistryUnchanged: true,
        refusalCausesMatch: true,
      }),
    );
  });

  it("rejects different category sets from the two aliases", async () => {
    mocks.load().sandboxes.hermes.messaging = { schemaVersion: 1, plan: { channels: [] } };
    mocks.command
      .mockResolvedValueOnce({
        exitCode: 2,
        stdout: "",
        stderr: "Config export failed (unsupported).\nsource.messaging (unsupported): Detail.",
      })
      .mockResolvedValueOnce({
        exitCode: 2,
        stdout: "",
        stderr:
          "Config export failed (unsupported, policy-not-representable).\nsource.messaging (unsupported): Detail.\nspec.sandboxes[].network.policy (policy-not-representable): Detail.",
      });
    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: false });
    expect(mocks.writeJson).toHaveBeenCalledWith(
      "hermes-config-export-live-evidence.json",
      expect.objectContaining({ aliasesEquivalent: false, refusalCategoriesMatch: true }),
    );
  });

  it.each([
    { plan: EMPTY_MESSAGING_PLAN, format: "full" },
    { plan: compactSandboxMessagingPlanForPersistence(EMPTY_MESSAGING_PLAN), format: "compact" },
  ])("accepts unsupported HTTP refusal with $format empty messaging", async ({ plan }) => {
    Object.assign(mocks.load().sandboxes.hermes, {
      name: "hermes",
      agent: "hermes",
      endpointUrl: "http://host.openshell.internal:35271/v1",
      messaging: { schemaVersion: 1, plan },
    });
    mocks.command.mockResolvedValue({
      exitCode: 2,
      stdout: "",
      stderr:
        "Config export failed (unsupported).\nspec.inferenceProviders[].credential <REDACTED> Detail.",
    });
    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: true });
    expect(mocks.writeText).not.toHaveBeenCalled();
  });

  it.each(["https", "http"])(
    "accepts messaging refusal from both aliases with %s endpoint",
    async (scheme) => {
      mocks.load.mockReturnValue({
        sandboxes: {
          hermes: {
            credentialEnv: "NVIDIA_API_KEY",
            endpointUrl: `${scheme}://host.openshell.internal:35271/v1`,
            gatewayName: "nemoclaw",
            messaging: { schemaVersion: 1, plan: { channels: [] } },
            workload: { kind: "managed-image", reference: IMAGE_REF },
          },
        },
      });
      const diagnostics = [
        "Config export failed (unsupported).",
        "source.messaging (unsupported): The persisted messaging plan cannot be verified for this sandbox.",
        ...(scheme === "http"
          ? [
              "spec.inferenceProviders[].credential (unsupported): V1alpha1 requires HTTPS when an inference provider declares a credential.",
            ]
          : []),
      ].join("\n");
      mocks.command.mockResolvedValue({ exitCode: 2, stdout: "", stderr: diagnostics });
      mocks.readSandboxPolicy.mockRejectedValue(new Error("policy unavailable"));

      await expect(runEnabledFixture(["secret-value"])).resolves.toEqual({
        checked: true,
        passed: true,
      });
      expect(mocks.readSandboxPolicy).not.toHaveBeenCalled();
      expect(mocks.writeJson).toHaveBeenCalledWith("hermes-config-export-live-evidence.json", {
        outcome: "expected-refusal",
        aliasesEquivalent: true,
        checked: true,
        credentialValuesOmitted: true,
        outputFilesAbsent: true,
        refusalCausesMatch: true,
        refusalCategoriesMatch: true,
        sourceRegistryUnchanged: true,
      });
      expect(mocks.writeText).not.toHaveBeenCalled();
      expect(mocks.save).not.toHaveBeenCalled();
    },
  );

  it.each([
    "unsupported",
    "unsupported, policy-not-representable",
    "policy-not-representable, unsupported",
  ])("accepts messaging refusal alongside categories %s", async (categories) => {
    mocks.load.mockReturnValue({
      sandboxes: {
        hermes: {
          credentialEnv: "NVIDIA_API_KEY",
          endpointUrl: "https://integrate.api.nvidia.com/v1",
          gatewayName: "nemoclaw",
          messaging: { schemaVersion: 1, plan: { channels: [] } },
          workload: { kind: "managed-image", reference: IMAGE_REF },
        },
      },
    });
    mocks.command.mockResolvedValue({
      exitCode: 2,
      stdout: "",
      stderr: [
        `Config export failed (${categories}).`,
        "source.messaging (unsupported): The persisted messaging plan cannot be verified for this sandbox.",
        "source.sandbox.providers (unsupported): The sandbox provider attachments do not match its supported configuration.",
        "source.workload.startupProfile (unsupported): The managed startup profile is not the canonical profile supported by v1 export.",
        ...(categories.includes("policy-not-representable")
          ? [
              "spec.sandboxes[].network.policy (policy-not-representable): Verified effective policy is malformed, unknown, or cannot be represented losslessly.",
            ]
          : []),
      ].join("\n"),
    });

    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: true });
    expect(mocks.writeJson).toHaveBeenCalledWith(
      "hermes-config-export-live-evidence.json",
      expect.objectContaining({
        refusalCausesMatch: true,
        refusalCategoriesMatch: true,
        sourceRegistryUnchanged: true,
      }),
    );
  });

  it.each([
    ...["unsupported, unsupported", "", "unsupported,unknown"].map((categories) => ({
      name: `invalid category header: ${categories}`,
      scheme: "https",
      driver: "docker",
      diagnostics: `Config export failed (${categories}).`,
    })),
    {
      name: "unrelated messaging failure",
      scheme: "https",
      driver: "docker",
      diagnostics: "messaging export crashed",
    },
    {
      name: "missing refusal category",
      scheme: "https",
      driver: "docker",
      diagnostics:
        "Config export failed (drifted).\nsource.messaging (unsupported): The persisted messaging plan cannot be verified for this sandbox.",
    },
    {
      name: "policy category without unsupported messaging category",
      scheme: "https",
      driver: "docker",
      diagnostics:
        "Config export failed (policy-not-representable).\nsource.messaging (unsupported): The persisted messaging plan cannot be verified for this sandbox.",
    },

    {
      name: "policy category without a policy finding",
      scheme: "https",
      driver: "docker",
      diagnostics: [
        "Config export failed (unsupported, policy-not-representable).",
        "source.messaging (unsupported): Messaging is excluded.",
      ].join("\n"),
    },
    {
      name: "policy finding without its header category",
      scheme: "https",
      driver: "docker",
      diagnostics: [
        "Config export failed (unsupported).",
        "source.messaging (unsupported): Messaging is excluded.",
        "spec.sandboxes[].network.policy (policy-not-representable): Policy is not representable.",
      ].join("\n"),
    },

    {
      name: "unexpected identity drift alongside messaging refusal",
      scheme: "https",
      driver: "docker",
      diagnostics: [
        "Config export failed (unsupported, drifted).",
        "source.messaging (unsupported): The persisted messaging plan cannot be verified for this sandbox.",
        "Registry and live gateway bindings differ.",
      ].join("\n"),
    },

    {
      name: "unrelated category with only expected findings",
      scheme: "https",
      driver: "docker",
      diagnostics:
        "Config export failed (unsupported, drifted).\nsource.messaging (unsupported): The persisted messaging plan cannot be verified for this sandbox.",
    },
  ])(
    "rejects $name as expected messaging refusal evidence",
    async ({ scheme, driver, diagnostics }) => {
      mocks.load.mockReturnValue({
        sandboxes: {
          hermes: {
            credentialEnv: "NVIDIA_API_KEY",
            endpointUrl: `${scheme}://host.openshell.internal:35271/v1`,
            gatewayName: "nemoclaw",
            openshellDriver: driver,
            messaging: { schemaVersion: 1, plan: { channels: [] } },
            workload: { kind: "managed-image", reference: IMAGE_REF },
          },
        },
      });
      mocks.command.mockResolvedValue({ exitCode: 2, stdout: "", stderr: diagnostics });
      await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: false });
      expect(mocks.writeJson).toHaveBeenCalledWith(
        "hermes-config-export-live-evidence.json",
        expect.objectContaining({ refusalCategoriesMatch: false }),
      );
      expect(mocks.save).not.toHaveBeenCalled();
    },
  );

  it.each(["http", "https"])("accepts unsupported Podman %s export refusal", async (scheme) => {
    mocks.load.mockReturnValue({
      sandboxes: {
        hermes: {
          openshellDriver: "podman",
          credentialEnv: "NVIDIA_API_KEY",
          endpointUrl: `${scheme}://host.openshell.internal:35271/v1`,
          gatewayName: "nemoclaw",
          workload: { kind: "managed-image", reference: IMAGE_REF },
        },
      },
    });
    const diagnostics = [
      "Config export failed (unsupported).",
      "spec.sandboxes[].runtime.provider (unsupported): V1alpha1 export currently supports the Docker runtime; Podman compatibility is deferred.",
      ...(scheme === "http"
        ? [
            "spec.inferenceProviders[].credential (unsupported): V1alpha1 requires HTTPS when an inference provider declares a credential.",
          ]
        : []),
    ].join("\n");
    mocks.command.mockResolvedValue({ exitCode: 2, stdout: "", stderr: diagnostics });
    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: true });
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.writeJson).toHaveBeenCalledWith("hermes-config-export-live-evidence.json", {
      outcome: "expected-refusal",
      aliasesEquivalent: true,
      checked: true,
      credentialValuesOmitted: true,
      outputFilesAbsent: true,
      refusalCausesMatch: true,
      refusalCategoriesMatch: true,
      sourceRegistryUnchanged: true,
    });
  });

  it.each([
    { label: "wrong exit", exitCode: 1, extra: "", writeOutput: (_args: string[]) => undefined },
    {
      label: "published file",
      exitCode: 2,
      extra: "",
      writeOutput: (args: string[]) =>
        fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, "{}"),
    },
  ])("rejects Podman refusal with $label", async ({ exitCode, extra, writeOutput }) => {
    mocks.load.mockReturnValue({
      sandboxes: {
        hermes: {
          openshellDriver: "podman",
          credentialEnv: "NVIDIA_API_KEY",
          endpointUrl: "https://integrate.api.nvidia.com/v1",
          gatewayName: "nemoclaw",
          workload: { kind: "managed-image", reference: IMAGE_REF },
        },
      },
    });
    mocks.command.mockImplementation(async (_command: string, args: string[]) => {
      writeOutput(args);
      return {
        exitCode,
        stdout: "",
        stderr:
          "Config export failed (unsupported).\nspec.sandboxes[].runtime.provider (unsupported): V1alpha1 export currently supports the Docker runtime; Podman compatibility is deferred." +
          extra,
      };
    });
    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: false });
  });

  it("rejects successful exports from both aliases for a Podman source", async () => {
    mocks.load().sandboxes.hermes.openshellDriver = "podman";
    const writeExport = async (_command: string, args: string[]) => {
      fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, exportedHermesYaml());
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    mocks.command
      .mockImplementationOnce(writeExport)
      .mockImplementationOnce(writeExport)
      .mockResolvedValue({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" });
    await expect(
      runEnabledFixture([], false, { NEMOCLAW_HERMES_API_PORT: "8642" }),
    ).resolves.toEqual({ checked: true, passed: false });
    expect(mocks.writeText).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("rejects a credential-bearing HTTP refusal when one alias publishes output", async () => {
    mocks.load.mockReturnValue({
      sandboxes: {
        hermes: {
          credentialEnv: "NVIDIA_API_KEY",
          endpointUrl: "http://host.openshell.internal:35271/v1",
          gatewayName: "nemoclaw",
          workload: { kind: "managed-image", reference: IMAGE_REF },
        },
      },
    });
    mocks.command
      .mockResolvedValueOnce({
        exitCode: 2,
        stdout: "",
        stderr:
          "Config export failed (unsupported).\nspec.inferenceProviders[].credential (unsupported): V1alpha1 requires HTTPS when an inference provider declares a credential.\n",
      })
      .mockImplementationOnce(async (_command: string, args: string[]) => {
        fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, "{}");
        return { exitCode: 0, stderr: "", stdout: "" };
      });

    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: false });
    expect(mocks.writeJson).toHaveBeenCalledWith(
      "hermes-config-export-live-evidence.json",
      expect.objectContaining({
        outcome: "expected-refusal",
        aliasesEquivalent: false,
        outputFilesAbsent: false,
      }),
    );
  });

  it.each(["raw", "base64", "percent", "unicode"] as const)(
    "rejects %s credential disclosure in a matching HTTP refusal diagnostic",
    async (encoding) => {
      const secret = "secret-value+/=";
      const diagnosticValue = {
        raw: secret,
        base64: Buffer.from(secret).toString("base64"),
        percent: encodeURIComponent(secret),
        unicode: [...secret]
          .map((character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)
          .join(""),
      }[encoding];
      mocks.load.mockReturnValue({
        sandboxes: {
          hermes: {
            credentialEnv: "NVIDIA_API_KEY",
            endpointUrl: "http://host.openshell.internal:35271/v1",
            gatewayName: "nemoclaw",
            workload: { kind: "managed-image", reference: IMAGE_REF },
          },
        },
      });
      const refusal =
        "Config export failed (unsupported).\nspec.inferenceProviders[].credential (unsupported): V1alpha1 requires HTTPS when an inference provider declares a credential.";
      mocks.command
        .mockResolvedValueOnce({ exitCode: 2, stdout: "", stderr: `${refusal}\n` })
        .mockResolvedValueOnce({
          exitCode: 2,
          stdout: "",
          stderr: `${refusal} ${diagnosticValue}\n`,
        });

      await expect(runEnabledFixture([secret])).resolves.toEqual({
        checked: true,
        passed: false,
      });
      expect(mocks.writeJson).toHaveBeenCalledWith("hermes-config-export-live-evidence.json", {
        outcome: "expected-refusal",
        aliasesEquivalent: true,
        checked: true,
        credentialValuesOmitted: false,
        outputFilesAbsent: true,
        refusalCausesMatch: true,
        refusalCategoriesMatch: true,
        sourceRegistryUnchanged: true,
      });
    },
  );

  it("withholds encoded credential material from retained YAML", async () => {
    const encoded = Buffer.from("secret-value", "utf8").toString("base64");
    const writeExport = async (_command: string, args: string[]) => {
      fs.writeFileSync(
        args.at(args.indexOf("--output") + 1)!,
        `${exportedHermesYaml()}\n# ${encoded}\n`,
      );
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    mocks.command
      .mockImplementationOnce(writeExport)
      .mockImplementationOnce(writeExport)
      .mockResolvedValue({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" });
    const result = await runEnabledFixture(["secret-value"]);

    expect(result).toEqual({ checked: true, passed: false });
    expect(mocks.writeJson).toHaveBeenCalledWith(
      "hermes-config-export-live-evidence.json",
      expect.objectContaining({
        checked: true,
        credentialValuesOmitted: false,
        launchersSucceeded: true,
      }),
    );
    expect(mocks.writeText).not.toHaveBeenCalled();
  });

  it("rejects drift evidence when only one launcher reports identity drift (#11286)", async () => {
    const writeExport = async (_command: string, args: string[]) => {
      const outputPath = args.at(args.indexOf("--output") + 1)!;
      fs.writeFileSync(outputPath, exportedHermesYaml());
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    mocks.command
      .mockImplementationOnce(writeExport)
      .mockImplementationOnce(writeExport)
      .mockResolvedValueOnce({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" })
      .mockResolvedValueOnce({ exitCode: 1, stderr: "launcher failed", stdout: "" });

    const result = await runEnabledFixture();

    expect(result).toEqual({ checked: true, passed: false });
    expect(mocks.writeJson).toHaveBeenCalledWith(
      "hermes-config-export-live-evidence.json",
      expect.objectContaining({
        identityDriftPreventedPublication: true,
        identityDriftReported: false,
      }),
    );
  });

  it("withholds YAML when the exported Docker port differs from the registry gateway port (#14696)", async () => {
    const exported = exportedHermesDocument();
    exported.spec.gateway.target.docker.port = 18_081;
    const writeExport = async (_command: string, args: string[]) => {
      fs.writeFileSync(
        args.at(args.indexOf("--output") + 1)!,
        RELEASE_HEADER + JSON.stringify(exported),
      );
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    mocks.command
      .mockImplementationOnce(writeExport)
      .mockImplementationOnce(writeExport)
      .mockResolvedValue({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" });

    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: false });
    expect(mocks.writeJson).toHaveBeenCalledWith(
      "hermes-config-export-live-evidence.json",
      expect.objectContaining({
        gatewayPortMatches: false,
        integrations: expect.objectContaining({ passed: true }),
      }),
    );
    expect(mocks.writeText).not.toHaveBeenCalled();
  });
});

describe("Hermes interface runtime evidence", () => {
  it.each([{ apiPort: "8642" }, { apiPort: "8643" }])(
    "leaves interfaces out of the export for API allocation $apiPort with the dashboard disabled (#11433)",
    async ({ apiPort }) => {
      const raw = exportedHermesYaml();
      const writeExport = async (_command: string, args: string[]) => {
        fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, raw);
        return { exitCode: 0, stderr: "", stdout: "" };
      };
      mocks.command
        .mockImplementationOnce(writeExport)
        .mockImplementationOnce(writeExport)
        .mockResolvedValue({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" });
      expect(await runEnabledFixture([], false, { NEMOCLAW_HERMES_API_PORT: apiPort })).toEqual({
        checked: true,
        passed: true,
      });
      expect(mocks.writeText).toHaveBeenCalledWith("hermes-config-export.yaml", raw);
      expect(mocks.execShell).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["19120 true\n", "200", true],
    ["19120 false\n", "200", false],
    ["19119 true\n", "200", false],
    ["19120 true\n19120 true\n", "200", false],
    ["19120 true\n", "500", false],
  ])(
    "requires the expected dashboard process and internal listener %s %s (#11433)",
    async (processOutput, status, expected) => {
      const raw = exportedHermesYaml();
      const writeExport = async (_command: string, args: string[]) => {
        fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, raw);
        return { exitCode: 0, stderr: "", stdout: "" };
      };
      mocks.command
        .mockImplementationOnce(writeExport)
        .mockImplementationOnce(writeExport)
        .mockResolvedValue({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" });
      mocks.execShell.mockResolvedValue({ exitCode: 0, stdout: processOutput, stderr: "" });
      mocks.exec.mockResolvedValue({ exitCode: 0, stdout: status, stderr: "" });
      const result = await runEnabledFixture([], true);
      expect(result).toEqual({ checked: true, passed: expected });
      expect(mocks.writeJson).toHaveBeenCalledWith(
        "hermes-config-export-live-evidence.json",
        expect.objectContaining({ interfacesOmitted: true, dashboardRuntimeMatches: expected }),
      );
    },
  );

  it.each([
    { label: "missing harness settings", settings: undefined },
    { label: "wrong terminal port", settings: { interfaces: { terminal: { port: 9200 } } } },
    {
      label: "unexpected plugin settings alongside terminal",
      settings: {
        interfaces: { terminal: { port: 9119 } },
        plugins: {
          external: {
            paths: ["/sandbox/plugins/tavily"],
            entries: { tavily: { enabled: true } },
          },
        },
      },
    },
  ] as const)("rejects Hermes live evidence on $label (#15438)", async ({ settings }) => {
    const candidate = exportedHermesDocument();
    (candidate.spec.sandboxes.hermes as { harness: unknown }).harness =
      settings === undefined
        ? { kind: "nvidia.fabric.hermes" }
        : { kind: "nvidia.fabric.hermes", settings };
    const raw = RELEASE_HEADER + JSON.stringify(candidate);
    const writeExport = async (_command: string, args: string[]) => {
      fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, raw);
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    mocks.command
      .mockImplementationOnce(writeExport)
      .mockImplementationOnce(writeExport)
      .mockResolvedValue({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" });

    await expect(runEnabledFixture()).resolves.toEqual({ checked: true, passed: false });
  });

  it("rejects Hermes live evidence when an expected published MCP server is absent (#15306)", async () => {
    const raw = RELEASE_HEADER + JSON.stringify(exportedHermesDocument());
    const writeExport = async (_command: string, args: string[]) => {
      fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, raw);
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    mocks.command
      .mockImplementationOnce(writeExport)
      .mockImplementationOnce(writeExport)
      .mockResolvedValue({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" });

    await expect(
      verifyHermesConfigExportLive({
        artifacts: { writeJson: mocks.writeJson, writeText: mocks.writeText } as never,
        cleanup: { trackDisposable: vi.fn() } as never,
        enabled: true,
        env: {},
        host: { command: mocks.command } as never,
        publishedTooling: { mcpServers: ["e2e-docs"] },
        redactionValues: [],
        releasePins: {
          latestStableRelease: async () => V1_RELEASE_PINS.release,
          releasePins: async () => V1_RELEASE_PINS,
        },
        sandboxName: "hermes",
      }),
    ).resolves.toEqual({ checked: true, passed: false });
  });

  it("writes and restores staged Hermes MCP policies and rejects leaked restricted-bridge publication (#15306)", async () => {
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
    const ok = await runMockedHermesToolingLiveFixture();
    expect(ok.errorMessage).toBeNull();
    expect(ok.policyWrites).toEqual([
      renderHermesToolingExportPolicy(ok.bridgePolicyDoc, "alpha"),
      ok.bridgePolicyDoc,
      ok.basePolicyDoc,
    ]);
    expect(ok.policyWrites[0]).toContain(HERMES_TOOLING_REMOTE_MCP_POLICY_KEY);
    expect(ok.policyWrites[2]).not.toContain(HERMES_TOOLING_REMOTE_MCP_POLICY_KEY);

    const leaked = await runMockedHermesToolingLiveFixture({ refusalSucceeds: true });
    expect(leaked.errorMessage).toContain("expected Hermes restricted MCP bridge export refusal");
    expect(leaked.policyWrites).toHaveLength(0);
    expect(leaked.hostCalls.map((args) => args.slice(1, 4))).toEqual([
      ["alpha", "mcp", "add"],
      ["config", "export", "alpha"],
      ["alpha", "mcp", "remove"],
    ]);
  });

  it.each([
    {
      label: "mismatched MCP integration endpoint",
      overrides: { integrationEndpoint: "https://wrong.example.com/mcp" },
      expected: { integrations: expect.objectContaining({ passed: false }) },
    },
    {
      label: "mismatched MCP server Authorization header placeholder",
      overrides: { authHeader: "Bearer ${WRONG_ENV}" },
      expected: { toolingMatches: false },
    },
  ])("rejects Hermes live evidence on $label (#15306)", async ({ overrides, expected }) => {
    const { document: candidate, publishedTooling } = buildHermesMcpExpectationFixture(
      exportedHermesDocument(),
      overrides,
    );
    const raw = RELEASE_HEADER + JSON.stringify(candidate);
    const writeExport = async (_command: string, args: string[]) => {
      fs.writeFileSync(args.at(args.indexOf("--output") + 1)!, raw);
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    mocks.command
      .mockImplementationOnce(writeExport)
      .mockImplementationOnce(writeExport)
      .mockResolvedValue({ exitCode: 1, stderr: "sandbox identity drifted", stdout: "" });

    await expect(
      verifyHermesConfigExportLive({
        artifacts: { writeJson: mocks.writeJson, writeText: mocks.writeText } as never,
        cleanup: { trackDisposable: vi.fn() } as never,
        enabled: true,
        env: {},
        host: { command: mocks.command } as never,
        publishedTooling,
        redactionValues: [],
        releasePins: {
          latestStableRelease: async () => V1_RELEASE_PINS.release,
          releasePins: async () => V1_RELEASE_PINS,
        },
        sandboxName: "hermes",
      }),
    ).resolves.toEqual({ checked: true, passed: false });
    expect(mocks.writeJson).toHaveBeenCalledWith(
      "hermes-config-export-live-evidence.json",
      expect.objectContaining(expected),
    );
  });
});
