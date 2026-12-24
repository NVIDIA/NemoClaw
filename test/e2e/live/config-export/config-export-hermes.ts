// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { expect } from "vitest";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import YAML from "yaml";

import { HERMES_INTERFACE_DEFAULTS } from "../../../../src/lib/config/model.ts";
import { deriveMcpBridgePolicyKey } from "../../../../src/lib/domain/mcp-credential-target.ts";
import { hasExportExcludedMessaging } from "../../../../src/lib/domain/config/verify-export-source.ts";
import {
  exportedExplicitPolicy,
  V1_IMAGE_REF_PLACEHOLDER,
} from "../../../../src/lib/domain/config/export-document.ts";
import { V1ALPHA1_CHECKED_REVISION } from "../../../../src/lib/domain/config/v1alpha1-checked-revision.ts";
import { fingerprintOpenShellSandboxId } from "../../../../src/lib/adapters/openshell/sandbox-identity.ts";
import {
  namedOpenShellGateway,
  cliOpenShellSandboxPolicyReader,
} from "../../../../src/lib/adapters/openshell/sandbox-policy-cli.ts";
import { load, save } from "../../../../src/lib/state/registry/persistence.ts";
import type { ArtifactSink } from "../../fixtures/artifacts.ts";
import type { HostCliClient } from "../../fixtures/clients/host.ts";
import { trustedSandboxShellScript, type SandboxClient } from "../../fixtures/clients/sandbox.ts";
import type { CleanupRegistry } from "../../fixtures/cleanup.ts";
import {
  expectedExportImageRef,
  type ReleasePinSource,
} from "../../fixtures/config-export-image-evidence.ts";
import { redactString } from "../../fixtures/redaction.ts";
import { CLI_ENTRYPOINT, REPO_ROOT } from "../../fixtures/paths.ts";
import {
  createV1ParseConsumer,
  summarizeV1Parse,
  type V1ParseSummary,
} from "../../../support/v1-parse-consumer.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
} from "./config-export-validation.ts";

export interface HermesExpectedMcpIntegration {
  readonly endpoints: readonly string[];
  readonly credentialReference: string;
  readonly sandboxEnv?: string;
}

export interface HermesPublishedToolingExpectations {
  readonly skillDirectories?: ReadonlyArray<{ folder?: string; skill?: string }>;
  readonly mcpServers?: readonly string[];
  readonly mcpIntegrations?: Readonly<Record<string, HermesExpectedMcpIntegration>>;
  readonly reportSubstrings?: readonly string[];
}

export interface HermesConfigExportLiveInput {
  readonly artifacts: ArtifactSink;
  readonly cleanup: CleanupRegistry;
  readonly enabled: boolean;
  readonly dashboardEnabled?: boolean;
  readonly sandbox?: SandboxClient;
  readonly env: NodeJS.ProcessEnv;
  readonly host: HostCliClient;
  readonly redactionValues: readonly string[];
  readonly sandboxName: string;
  readonly publishedTooling?: HermesPublishedToolingExpectations;
  readonly validateWithPinnedV1?: (raw: string) => V1ParseSummary;
  /** Replaces the GitHub release lookup, for unit tests. */
  readonly releasePins?: ReleasePinSource;
}

export interface HermesConfigExportLiveResult {
  readonly checked: boolean;
  readonly passed: boolean;
}

interface HermesConfigExportPublishedEvidence {
  readonly outcome: "published";
  readonly agent: string | undefined;
  readonly aliasesEquivalent: boolean;
  readonly checked: true;
  readonly consumer: HermesV1ParseSummary;
  readonly credentialReferenceMatches: boolean;
  readonly credentialValuesOmitted: boolean;
  readonly gatewayPortMatches: boolean;
  readonly identityDriftPreventedPublication: boolean;
  readonly identityDriftReported: boolean;
  readonly agentImageMatches: boolean;
  readonly interfacesOmitted: boolean;
  readonly toolDisclosureMatches: boolean;
  readonly toolingMatches: boolean;
  readonly dashboardRuntimeMatches: boolean;
  readonly inferenceEndpointMatches: boolean;
  readonly launchersSucceeded: boolean;
  readonly policyMatches: boolean;
  readonly sandboxNameMatches: boolean;
}

interface HermesV1ParseSummary {
  readonly expected: V1ParseSummary;
  readonly actual: Partial<Record<"nemoclaw" | "nemohermes", V1ParseSummary>>;
  readonly passed: boolean;
  readonly failure?: {
    readonly alias: "nemoclaw" | "nemohermes";
    readonly operation: "parse-export-with-pinned-v1";
    readonly revision: typeof V1ALPHA1_CHECKED_REVISION;
    readonly diagnostic: string;
  };
}

interface HermesConfigExportExpectedRefusalEvidence {
  readonly outcome: "expected-refusal";
  readonly aliasesEquivalent: boolean;
  readonly checked: true;
  readonly credentialValuesOmitted: boolean;
  readonly outputFilesAbsent: boolean;
  readonly refusalCausesMatch: boolean;
  readonly refusalCategoriesMatch: boolean;
}

export type HermesConfigExportLiveEvidence =
  | HermesConfigExportPublishedEvidence
  | HermesConfigExportExpectedRefusalEvidence;

function refusalCategories(diagnostic: string): string[] {
  const header = diagnostic.split("\n")[0] ?? "";
  return /^Config export failed \(([^)]+)\)\.$/u.exec(header)?.[1]?.split(", ").sort() ?? [];
}

function refusalFindings(diagnostic: string): Array<{ field: string; category: string } | null> {
  return diagnostic
    .split("\n")
    .slice(1)
    .map((line) => {
      const finding = /^(\S+) \(([^)]+)\):(?: .*)?$/u.exec(line);
      if (finding) return { field: finding[1]!, category: finding[2]! };
      // Redaction erases this category. Normalize to the source contract's unsupported category;
      // only domain tests can verify the original token. Live evidence retains the field and header.
      return line.startsWith("spec.inferenceProviders[].credential <REDACTED> ")
        ? { field: "spec.inferenceProviders[].credential", category: "unsupported" }
        : null;
    });
}

function normalizeCommandDiagnostics(stdout: string, stderr: string): string {
  return [stdout, stderr]
    .map((output) => output.replace(/\r\n?/g, "\n").trim())
    .filter((output) => output.length > 0)
    .join("\n");
}

/** Decide the live contract from redacted, serializable observations. */
export function passesHermesConfigExportLiveEvidence(
  evidence: HermesConfigExportLiveEvidence,
): boolean {
  if (evidence.outcome === "expected-refusal") {
    return (
      evidence.aliasesEquivalent &&
      evidence.credentialValuesOmitted &&
      evidence.outputFilesAbsent &&
      evidence.refusalCausesMatch &&
      evidence.refusalCategoriesMatch
    );
  }
  return (
    evidence.agent === "nvidia.fabric.hermes" &&
    evidence.aliasesEquivalent &&
    evidence.consumer.passed &&
    evidence.consumer.failure === undefined &&
    evidence.credentialReferenceMatches &&
    evidence.credentialValuesOmitted &&
    evidence.gatewayPortMatches &&
    evidence.identityDriftPreventedPublication &&
    evidence.identityDriftReported &&
    evidence.agentImageMatches &&
    evidence.interfacesOmitted &&
    evidence.toolDisclosureMatches &&
    evidence.toolingMatches &&
    evidence.dashboardRuntimeMatches &&
    evidence.inferenceEndpointMatches &&
    evidence.launchersSucceeded &&
    evidence.policyMatches &&
    evidence.sandboxNameMatches
  );
}

function expectedHermesConsumerEvidence(
  input: HermesConfigExportLiveInput,
  imageRef = V1_IMAGE_REF_PLACEHOLDER,
): V1ParseSummary {
  const tooling = input.publishedTooling;
  const mcpIntegrations = tooling?.mcpIntegrations ?? {};
  const skillDirectories = tooling?.skillDirectories?.map((entry) => ({ ...entry }));
  const mcpServers = tooling?.mcpServers ? [...tooling.mcpServers].sort() : undefined;
  return {
    revision: V1ALPHA1_CHECKED_REVISION,
    sandboxes: {
      [input.sandboxName]: {
        harnessKind: "nvidia.fabric.hermes",
        imageRef,
        integrationRefs: Object.keys(mcpIntegrations),
        ...(skillDirectories && skillDirectories.length > 0 ? { skillDirectories } : {}),
        ...(mcpServers && mcpServers.length > 0 ? { mcpServers } : {}),
      },
    },
    integrations: Object.fromEntries(
      Object.entries(mcpIntegrations).map(([name, integration]) => [
        name,
        {
          endpoints: [...integration.endpoints],
          credentialReference: integration.credentialReference,
        },
      ]),
    ),
  };
}

function parseWithPinnedV1(raw: string): V1ParseSummary {
  const consumer = createV1ParseConsumer();
  try {
    return summarizeV1Parse(consumer.parse(raw));
  } finally {
    consumer.dispose();
  }
}

async function validateHermesConsumers(
  input: HermesConfigExportLiveInput,
  nemoclawRaw: string,
  nemohermesRaw: string,
): Promise<HermesV1ParseSummary> {
  const expected = expectedHermesConsumerEvidence(
    input,
    await expectedExportImageRef(nemoclawRaw, "nvidia.fabric.hermes", input.releasePins),
  );
  const actual: HermesV1ParseSummary["actual"] = {};
  const validate = input.validateWithPinnedV1 ?? parseWithPinnedV1;
  for (const [alias, raw] of [
    ["nemoclaw", nemoclawRaw],
    ["nemohermes", nemohermesRaw],
  ] as const) {
    try {
      actual[alias] = validate(raw);
    } catch (error) {
      const diagnostic = redactString(
        error instanceof Error ? error.message : String(error),
        input.redactionValues,
      );
      const diagnosticSafe = inspectConfigExportArtifactSafety(
        diagnostic,
        input.redactionValues,
        diagnostic,
      ).knownSecretsAbsent;
      return {
        expected,
        actual,
        passed: false,
        failure: {
          alias,
          operation: "parse-export-with-pinned-v1",
          revision: V1ALPHA1_CHECKED_REVISION,
          diagnostic: (diagnosticSafe
            ? diagnostic
            : "[REDACTED] Consumer diagnostic contained credential material."
          ).slice(0, 2000),
        },
      };
    }
  }
  return {
    expected,
    actual,
    passed:
      isDeepStrictEqual(actual.nemoclaw, expected) &&
      isDeepStrictEqual(actual.nemohermes, expected),
  };
}

function hermesTuiEnabled(env: NodeJS.ProcessEnv): boolean {
  return ["1", "true", "yes", "on"].includes(
    (env.NEMOCLAW_HERMES_DASHBOARD_TUI ?? "0").toLowerCase(),
  );
}

async function dashboardRuntimeMatches(input: HermesConfigExportLiveInput): Promise<boolean> {
  if (!input.dashboardEnabled) return true;
  if (!input.sandbox) return false;
  const process = await input.sandbox.execShell(
    input.sandboxName,
    trustedSandboxShellScript(
      `ps -eo comm=,args= | awk '
      $1 ~ /^(python[0-9.]*|hermes|hermes.real)$/ && $0 ~ / dashboard / {
        port = ""; tui = "false";
        for (i = 2; i <= NF; i++) {
          if ($i == "--port" && $(i+1) ~ /^[0-9]+$/) port = $(i+1);
          if ($i == "--tui") tui = "true";
        }
        if (port != "") print port " " tui;
      }'`,
    ),
    {
      artifactName: "phase-6-hermes-dashboard-interface-process",
      env: input.env,
      timeoutMs: 30_000,
      redactionValues: [...input.redactionValues],
    },
  );
  const port =
    input.env.NEMOCLAW_HERMES_DASHBOARD_INTERNAL_PORT ??
    HERMES_INTERFACE_DEFAULTS.dashboardInternalPort;
  const expectedTui = hermesTuiEnabled(input.env);
  if (process.exitCode !== 0 || process.stdout.trim() !== `${port} ${String(expectedTui)}`)
    return false;
  const listener = await input.sandbox.exec(
    input.sandboxName,
    [
      "curl",
      "-sS",
      "--max-time",
      "10",
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
      `http://127.0.0.1:${port}/`,
    ],
    {
      artifactName: "phase-6-hermes-dashboard-internal-listener",
      env: input.env,
      timeoutMs: 30_000,
    },
  );
  return listener.exitCode === 0 && /^(200|301|302|307|308)$/.test(listener.stdout.trim());
}

/** Exercise both public CLI names against the configured managed Hermes source. */
export async function verifyHermesConfigExportLive(
  input: HermesConfigExportLiveInput,
): Promise<HermesConfigExportLiveResult> {
  if (!input.enabled) return { checked: false, passed: true };

  const exportDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-export-"));
  input.cleanup.trackDisposable("remove private Hermes config export files", () =>
    fs.rmSync(exportDirectory, { recursive: true, force: true }),
  );

  const registry = load();
  const entry = registry.sandboxes[input.sandboxName]!;
  const nemoclawPath = path.join(exportDirectory, "nemoclaw.yaml");
  const nemohermesPath = path.join(exportDirectory, "nemohermes.yaml");
  const commonOptions = {
    env: input.env,
    timeoutMs: 120_000,
    redactionValues: [...input.redactionValues],
  };
  const nemoclaw = await input.host.command(
    "node",
    [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", nemoclawPath],
    { ...commonOptions, artifactName: "phase-6-hermes-config-export-nemoclaw" },
  );
  const nemohermes = await input.host.command(
    "node",
    [
      path.join(REPO_ROOT, "bin", "nemohermes.js"),
      "config",
      "export",
      input.sandboxName,
      "--output",
      nemohermesPath,
    ],
    { ...commonOptions, artifactName: "phase-6-hermes-config-export-nemohermes" },
  );

  const launchersSucceeded = nemoclaw.exitCode === 0 && nemohermes.exitCode === 0;
  const nemoclawRaw = nemoclaw.exitCode === 0 ? fs.readFileSync(nemoclawPath, "utf8") : "";
  const nemohermesRaw = nemohermes.exitCode === 0 ? fs.readFileSync(nemohermesPath, "utf8") : "";
  const nemoclawDiagnostics = normalizeCommandDiagnostics(nemoclaw.stdout, nemoclaw.stderr);
  const nemohermesDiagnostics = normalizeCommandDiagnostics(nemohermes.stdout, nemohermes.stderr);
  const containsCredential = input.redactionValues.some(
    (value) =>
      value.length > 0 &&
      [nemoclawRaw, nemohermesRaw, nemoclawDiagnostics, nemohermesDiagnostics].some((output) =>
        output.includes(value),
      ),
  );
  const expectsCredentialHttpRefusal =
    typeof entry.credentialEnv === "string" &&
    entry.credentialEnv.length > 0 &&
    entry.endpointUrl?.toLowerCase().startsWith("http:") === true;
  const expectsMessagingRefusal = hasExportExcludedMessaging(entry);
  const expectsRefusal =
    expectsMessagingRefusal || entry.openshellDriver === "podman" || expectsCredentialHttpRefusal;
  if (expectsRefusal || !launchersSucceeded) {
    if (expectsRefusal) {
      const diagnostics = [nemoclawDiagnostics, nemohermesDiagnostics];
      const categories = diagnostics.map(refusalCategories);
      const findings = diagnostics.map(refusalFindings);
      const findingSets = findings.map((values) =>
        [
          ...new Set(values.map((finding) => finding && `${finding.field} (${finding.category})`)),
        ].sort(),
      );
      const allowedCategories = ["unsupported", "policy-not-representable"];
      const refusalCategoriesMatch = categories.every(
        (values, index) =>
          values.includes("unsupported") &&
          new Set(values).size === values.length &&
          values.every((category) => allowedCategories.includes(category)) &&
          isDeepStrictEqual(
            values,
            [...new Set(findings[index]!.map((finding) => finding?.category))].sort(),
          ),
      );
      const expectedFields = [
        ...(expectsCredentialHttpRefusal ? ["spec.inferenceProviders[].credential"] : []),
        ...(entry.openshellDriver === "podman" ? ["spec.sandboxes[].runtime.provider"] : []),
        ...(expectsMessagingRefusal ? ["spec.sandboxes[].integrations.messaging"] : []),
      ];
      const allowedFields = [
        ...expectedFields,
        ...(expectsMessagingRefusal
          ? ["source.sandbox.providers", "source.workload.startupProfile"]
          : []),
      ];
      const refusalCausesMatch = findings.every(
        (values) =>
          expectedFields.every((field) =>
            values.some(
              (finding) => finding?.field === field && finding.category === "unsupported",
            ),
          ) &&
          values.every(
            (finding) =>
              finding !== null &&
              ((finding.category === "unsupported" && allowedFields.includes(finding.field)) ||
                (finding.category === "policy-not-representable" &&
                  finding.field === "spec.sandboxes[].network.policy")),
          ),
      );
      const evidence: HermesConfigExportExpectedRefusalEvidence = {
        outcome: "expected-refusal",
        aliasesEquivalent:
          nemoclaw.exitCode === 2 &&
          nemohermes.exitCode === 2 &&
          isDeepStrictEqual(categories[0], categories[1]) &&
          isDeepStrictEqual(findingSets[0], findingSets[1]),
        checked: true,
        credentialValuesOmitted:
          !containsCredential &&
          diagnostics.every(
            (diagnostic) =>
              inspectConfigExportArtifactSafety(diagnostic, input.redactionValues, diagnostic)
                .knownSecretsAbsent,
          ),
        outputFilesAbsent: !fs.existsSync(nemoclawPath) && !fs.existsSync(nemohermesPath),
        refusalCausesMatch,
        refusalCategoriesMatch,
      };
      await input.artifacts.writeJson("hermes-config-export-live-evidence.json", evidence);
      return { checked: true, passed: passesHermesConfigExportLiveEvidence(evidence) };
    }
    const evidence: HermesConfigExportLiveEvidence = {
      outcome: "published",
      agent: undefined,
      aliasesEquivalent: false,
      checked: true,
      consumer: {
        expected: expectedHermesConsumerEvidence(input),
        actual: {},
        passed: false,
      },
      credentialReferenceMatches: false,
      credentialValuesOmitted: !containsCredential,
      gatewayPortMatches: false,
      identityDriftPreventedPublication: false,
      identityDriftReported: false,
      agentImageMatches: false,
      interfacesOmitted: false,
      toolDisclosureMatches: false,
      toolingMatches: false,
      dashboardRuntimeMatches: false,
      inferenceEndpointMatches: false,
      launchersSucceeded,
      policyMatches: false,
      sandboxNameMatches: false,
    };
    await input.artifacts.writeJson("hermes-config-export-live-evidence.json", evidence);
    return { checked: true, passed: false };
  }

  const nemoclawDocument = parseConfigExport(nemoclawRaw);
  const nemohermesDocument = parseConfigExport(nemohermesRaw);
  const exportsSafe = [
    inspectConfigExportArtifactSafety(nemoclawRaw, input.redactionValues, nemoclawDocument),
    inspectConfigExportArtifactSafety(nemohermesRaw, input.redactionValues, nemohermesDocument),
  ].every(({ internalTransportsAbsent, knownSecretsAbsent }) => {
    return internalTransportsAbsent && knownSecretsAbsent;
  });
  const [exportedSandboxName, sandbox] = Object.entries(nemoclawDocument.spec.sandboxes)[0]!;
  const hostedProvider = Object.values(nemoclawDocument.spec.inferenceProviders)[0] as
    | { credential?: { env?: string }; endpoint?: string }
    | undefined;
  const policy = await cliOpenShellSandboxPolicyReader.readSandboxPolicy({
    target: namedOpenShellGateway(entry.gatewayName ?? ""),
    sandboxName: input.sandboxName,
    scope: "base",
  });
  // Compare in the export's own projection (TLS spellings, omitted sections, migrated MCP bridges), not a second copy.
  const migratedMcpPolicies = new Set(
    (input.publishedTooling?.mcpServers ?? []).map((server) => deriveMcpBridgePolicyKey(server)),
  );
  const expectedPolicy = policy.ok
    ? exportedExplicitPolicy(YAML.parse(policy.value.document), migratedMcpPolicies)
    : null;
  const consumer = await validateHermesConsumers(input, nemoclawRaw, nemohermesRaw);

  const nemoclawMismatchPath = path.join(exportDirectory, "nemoclaw-mismatch.yaml");
  const nemohermesMismatchPath = path.join(exportDirectory, "nemohermes-mismatch.yaml");
  let nemoclawDriftExitCode: number | null = 0;
  let nemohermesDriftExitCode: number | null = 0;
  let nemoclawDriftDiagnostics = "";
  let nemohermesDriftDiagnostics = "";
  try {
    save({
      ...registry,
      sandboxes: {
        ...registry.sandboxes,
        [input.sandboxName]: {
          ...entry,
          lifecycleLiveIdentityFingerprint: fingerprintOpenShellSandboxId(randomUUID())!,
        },
      },
    });
    const nemoclawDrift = await input.host.command(
      "node",
      [CLI_ENTRYPOINT, "config", "export", input.sandboxName, "--output", nemoclawMismatchPath],
      { ...commonOptions, artifactName: "phase-6-hermes-config-export-nemoclaw-drift" },
    );
    const nemohermesDrift = await input.host.command(
      "node",
      [
        path.join(REPO_ROOT, "bin", "nemohermes.js"),
        "config",
        "export",
        input.sandboxName,
        "--output",
        nemohermesMismatchPath,
      ],
      { ...commonOptions, artifactName: "phase-6-hermes-config-export-nemohermes-drift" },
    );
    nemoclawDriftExitCode = nemoclawDrift.exitCode;
    nemohermesDriftExitCode = nemohermesDrift.exitCode;
    nemoclawDriftDiagnostics = [nemoclawDrift.stdout, nemoclawDrift.stderr].join("\n");
    nemohermesDriftDiagnostics = [nemohermesDrift.stdout, nemohermesDrift.stderr].join("\n");
  } finally {
    save(registry);
  }

  const toolSearchSetting = (
    sandbox.harness.settings?.tools as { tool_search?: { enabled?: unknown } } | undefined
  )?.tool_search?.enabled;
  const expectedToolSearch = (entry.toolDisclosure ?? "progressive") === "progressive";
  const toolDisclosureMatches =
    toolSearchSetting === undefined
      ? entry.toolDisclosure === undefined
      : toolSearchSetting === expectedToolSearch;
  const expectedReportSubstrings = input.publishedTooling?.reportSubstrings ?? [];
  const observedSkills = sandbox.agent.skills?.directories ?? [];
  const expectedSkills = input.publishedTooling?.skillDirectories ?? [];
  const observedMcpServers = Object.keys(sandbox.agent.mcp?.servers ?? {}).sort();
  const expectedMcpServers = [...(input.publishedTooling?.mcpServers ?? [])].sort();
  const observedIntegrationRefs = sandbox.agent.integrationRefs ?? [];
  const expectedIntegrationRefs = Object.keys(input.publishedTooling?.mcpIntegrations ?? {});
  const toolingMatches =
    isDeepStrictEqual(observedSkills, expectedSkills) &&
    isDeepStrictEqual(observedMcpServers, expectedMcpServers) &&
    isDeepStrictEqual(observedIntegrationRefs, expectedIntegrationRefs) &&
    expectedReportSubstrings.every(
      (line) => nemoclawRaw.includes(line) && nemohermesRaw.includes(line),
    );

  const evidence: HermesConfigExportLiveEvidence = {
    outcome: "published",
    aliasesEquivalent: isDeepStrictEqual(nemohermesDocument.spec, nemoclawDocument.spec),
    agent: sandbox.harness.kind,
    checked: true,
    consumer,
    credentialValuesOmitted: !containsCredential && exportsSafe,
    credentialReferenceMatches: hostedProvider?.credential?.env === entry.credentialEnv,
    gatewayPortMatches: nemoclawDocument.spec.gateway.target.docker.port === entry.gatewayPort,
    identityDriftPreventedPublication:
      typeof nemoclawDriftExitCode === "number" &&
      nemoclawDriftExitCode !== 0 &&
      typeof nemohermesDriftExitCode === "number" &&
      nemohermesDriftExitCode !== 0 &&
      !fs.existsSync(nemoclawMismatchPath) &&
      !fs.existsSync(nemohermesMismatchPath),
    identityDriftReported:
      nemoclawDriftDiagnostics.includes("drifted") &&
      nemohermesDriftDiagnostics.includes("drifted"),
    agentImageMatches:
      sandbox.image.ref === consumer.expected.sandboxes[input.sandboxName]?.imageRef,
    interfacesOmitted:
      isDeepStrictEqual(sandbox.harness.settings?.interfaces, {
        terminal: { port: 9119 },
      }) &&
      (input.publishedTooling !== undefined
        ? !(
            "external" in
            ((sandbox.harness.settings?.plugins as Record<string, unknown> | undefined) ?? {})
          )
        : sandbox.harness.settings?.plugins === undefined),
    toolDisclosureMatches,
    toolingMatches,
    dashboardRuntimeMatches: await dashboardRuntimeMatches(input),
    inferenceEndpointMatches: hostedProvider?.endpoint === entry.endpointUrl,
    launchersSucceeded,
    policyMatches:
      expectedPolicy === null ||
      isDeepStrictEqual(
        (sandbox.network.policy.explicit as { network_policies?: unknown }).network_policies,
        (expectedPolicy as { network_policies?: unknown }).network_policies,
      ),
    sandboxNameMatches: exportedSandboxName === input.sandboxName,
  };
  const passed = passesHermesConfigExportLiveEvidence(evidence);
  await input.artifacts.writeJson("hermes-config-export-live-evidence.json", evidence);
  if (passed) await input.artifacts.writeText("hermes-config-export.yaml", nemoclawRaw);
  return { checked: true, passed };
}

export async function assertHermesConfigExport(
  input: HermesConfigExportLiveInput,
): Promise<boolean> {
  const result = await verifyHermesConfigExportLive(input);
  expect(result.passed, "see hermes-config-export-live-evidence.json").toBe(true);
  return result.checked;
}
