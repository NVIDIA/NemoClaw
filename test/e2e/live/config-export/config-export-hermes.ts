// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { expect } from "vitest";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import YAML from "yaml";

import { formatConfigExportFailure } from "../../../../src/lib/cli/config-export-diagnostics.ts";
import { HERMES_INTERFACE_DEFAULTS } from "../../../../src/lib/config/model.ts";
import { messagingChannelIds } from "../../../../src/lib/domain/config/export-messaging.ts";
import {
  exportMessagingForEntry,
  type MessagingExport,
  messagingChannelField,
} from "../../../../src/lib/domain/config/export-messaging-document.ts";
import { hasUnverifiableMessaging } from "../../../../src/lib/domain/config/verify-export-source.ts";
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

interface HermesConfigExportLiveInput {
  readonly artifacts: ArtifactSink;
  readonly cleanup: CleanupRegistry;
  readonly enabled: boolean;
  readonly dashboardEnabled?: boolean;
  readonly sandbox?: SandboxClient;
  readonly env: NodeJS.ProcessEnv;
  readonly host: HostCliClient;
  readonly redactionValues: readonly string[];
  readonly sandboxName: string;
  /**
   * The channels the caller expects the export to publish, by integration name: Slack is `slack`
   * and `slack-app`. The expected integrations come from the exporter's own projection, so
   * without this a channel left out by mistake still passes.
   */
  readonly publishedChannels?: readonly string[];
  /**
   * True while the release that the CLI targets can't read channel settings. The export of a
   * running channel then stops with the release refusal and writes no file.
   */
  readonly releaseRefusesChannels?: boolean;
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
  readonly messagingChannelsReported: boolean;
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

/**
 * What both launchers print when the release can't read channel settings: one line, without the
 * finding categories of the other refusals. The CLI indents the line, and Node can print a
 * warning before it. The line names the release that the CLI targets, which is the latest
 * published one, so any release matches.
 */
function refusesChannelsForRelease(diagnostics: readonly string[]): boolean {
  // The message quotes the release, so an empty one leaves `""` where the name goes.
  const [start, end] = formatConfigExportFailure({
    kind: "release-integration",
    release: "",
    field: "source.messaging",
  }).split('""');
  return diagnostics.every((diagnostic) =>
    diagnostic
      .split("\n")
      .map((line) => line.trim())
      .some((line) => line.startsWith(`${start}"`) && line.endsWith(`"${end}`)),
  );
}

/** True when no launcher's diagnostics hold a known secret, in any form the scan reads. */
function diagnosticsOmitSecrets(
  diagnostics: readonly string[],
  redactionValues: readonly string[],
): boolean {
  return diagnostics.every(
    (diagnostic) =>
      inspectConfigExportArtifactSafety(diagnostic, redactionValues, diagnostic).knownSecretsAbsent,
  );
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
    evidence.messagingChannelsReported &&
    evidence.dashboardRuntimeMatches &&
    evidence.inferenceEndpointMatches &&
    evidence.launchersSucceeded &&
    evidence.policyMatches &&
    evidence.sandboxNameMatches
  );
}

/** The parse summary of a Hermes export, with the integrations of its exported channels. */
function expectedHermesConsumerEvidence(
  input: HermesConfigExportLiveInput,
  imageRef: string,
  integrations: MessagingExport["integrations"],
): V1ParseSummary {
  return {
    revision: V1ALPHA1_CHECKED_REVISION,
    sandboxes: {
      [input.sandboxName]: {
        harnessKind: "nvidia.fabric.hermes",
        imageRef,
        integrationRefs: Object.keys(integrations),
      },
    },
    integrations: Object.fromEntries(
      Object.entries(integrations).map(([name, integration]) => [
        name,
        { endpoints: [...integration.endpoints], credentialReference: integration.credential.env },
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
  integrations: MessagingExport["integrations"],
): Promise<HermesV1ParseSummary> {
  const expected = expectedHermesConsumerEvidence(
    input,
    await expectedExportImageRef(nemoclawRaw, "nvidia.fabric.hermes", input.releasePins),
    integrations,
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
  const published = input.publishedChannels ?? Object.keys(integrations);
  return {
    expected,
    actual,
    passed:
      isDeepStrictEqual(Object.keys(integrations), [...published]) &&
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
  if (input.releaseRefusesChannels) {
    const diagnostics = [nemoclawDiagnostics, nemohermesDiagnostics];
    const evidence: HermesConfigExportExpectedRefusalEvidence = {
      outcome: "expected-refusal",
      aliasesEquivalent: nemoclaw.exitCode === 2 && nemohermes.exitCode === 2,
      checked: true,
      credentialValuesOmitted:
        !containsCredential && diagnosticsOmitSecrets(diagnostics, input.redactionValues),
      outputFilesAbsent: !fs.existsSync(nemoclawPath) && !fs.existsSync(nemohermesPath),
      refusalCausesMatch: refusesChannelsForRelease(diagnostics),
      // No line is the header of a refusal that lists finding categories.
      refusalCategoriesMatch: diagnostics.every((diagnostic) =>
        diagnostic.split("\n").every((line) => refusalCategories(line.trim()).length === 0),
      ),
    };
    await input.artifacts.writeJson("hermes-config-export-live-evidence.json", evidence);
    return { checked: true, passed: passesHermesConfigExportLiveEvidence(evidence) };
  }
  const expectsCredentialHttpRefusal =
    typeof entry.credentialEnv === "string" &&
    entry.credentialEnv.length > 0 &&
    entry.endpointUrl?.toLowerCase().startsWith("http:") === true;
  const expectsMessagingRefusal = hasUnverifiableMessaging(entry);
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
        ...(expectsMessagingRefusal ? ["source.messaging"] : []),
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
          !containsCredential && diagnosticsOmitSecrets(diagnostics, input.redactionValues),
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
        expected: expectedHermesConsumerEvidence(input, V1_IMAGE_REF_PLACEHOLDER, {}),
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
      messagingChannelsReported: false,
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
  // Compare in the export's own projection (TLS spellings, omitted sections, and the entries of
  // messaging channels), not a second copy.
  const sourcePolicy = policy.ok ? YAML.parse(policy.value.document) : null;
  const messaging = exportMessagingForEntry(entry, sourcePolicy ?? {});
  const expectedPolicy = sourcePolicy
    ? exportedExplicitPolicy(sourcePolicy, messaging.droppedPolicies, messaging.unboundPolicies)
    : null;
  const consumer = await validateHermesConsumers(
    input,
    nemoclawRaw,
    nemohermesRaw,
    messaging.integrations,
  );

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
    interfacesOmitted: !("interfaces" in (sandbox.harness.settings ?? {})),
    // The report names every source channel, whether the export writes it or leaves it out.
    messagingChannelsReported: messagingChannelIds(entry).every(
      (channelId) =>
        nemoclawRaw.includes(messagingChannelField(channelId)) &&
        nemohermesRaw.includes(messagingChannelField(channelId)),
    ),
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
