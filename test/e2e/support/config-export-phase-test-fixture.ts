// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, vi } from "vitest";
import {
  PINNED_CONSUMER_EVIDENCE as sourceConsumerEvidence,
  IMAGE_REF,
  POLICY,
  document as sourceDocument,
  manifest,
  searchConsumerEvidence as sourceSearchConsumerEvidence,
  sourceProfile,
} from "./config-export-consumer-evidence-fixture.ts";
import { V1_RELEASE_PINS } from "../../fixtures/v1-config-consumer/v0.1.0-agent-image-pins.ts";
import { ArtifactSink } from "../fixtures/artifacts.ts";
import { CleanupRegistry } from "../fixtures/cleanup.ts";
import { HostCliClient } from "../fixtures/clients/host.ts";
import { SecretStore } from "../fixtures/secrets.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";
import {
  type ConfigExportDocument,
  type ConfigExportEvidenceEnvelope,
  type ConfigExportValidationDependencies,
  ConfigExportValidationPhaseFixture,
} from "../live/config-export/config-export-validation.ts";
import { listTargets } from "../registry/registry.ts";
import type { TargetDefinition } from "../registry/types.ts";

export const SOURCE_REVISION = "b".repeat(40);
export const SEARCH_RELEASE_REFUSAL =
  'Config export failed for Agent Configs release "v0.1.0". source.webSearch: this release can\'t read the kind: api rules that the exported web search integration uses.';
export const searchReleaseFailure = (message = SEARCH_RELEASE_REFUSAL) =>
  JSON.stringify({ error: { message } });
function imagePin(harness: string): string {
  return V1_RELEASE_PINS.agentImages.find(({ adapters }) => adapters.includes(harness))!.reference;
}
export function document(
  overrides: Parameters<typeof sourceDocument>[0] = {},
): ConfigExportDocument {
  const value = sourceDocument(overrides);
  const sandbox = value.spec.sandboxes.sandbox!;
  return {
    ...value,
    spec: {
      ...value.spec,
      sandboxes: {
        ...value.spec.sandboxes,
        sandbox: {
          ...sandbox,
          image: { ...sandbox.image, ref: imagePin(sandbox.harness.kind) },
        },
      },
    },
  };
}
export function serialized(value: unknown): string {
  return `# release tag="v0.1.0"\n${JSON.stringify(value)}`;
}
export const PINNED_CONSUMER_EVIDENCE = structuredClone(sourceConsumerEvidence);
PINNED_CONSUMER_EVIDENCE.sandboxes.sandbox!.imageRef = imagePin("nvidia.fabric.openclaw");
export function searchConsumerEvidence(...args: Parameters<typeof sourceSearchConsumerEvidence>) {
  const value = sourceSearchConsumerEvidence(...args);
  value.sandboxes.sandbox!.imageRef = imagePin(value.sandboxes.sandbox!.harnessKind);
  return value;
}

export const createdDirectories: string[] = [];
export const artifactDirectories: string[] = [];

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function target(
  expectation: TargetDefinition["configExport"]["expectation"],
): TargetDefinition {
  return {
    ...listTargets().find((entry) => entry.id === "ubuntu-repo-cloud-openclaw")!,
    configExport:
      expectation === "expected-refusal"
        ? { expectation, failureCategory: "unsupported" }
        : { expectation },
  };
}

export function dependencies(
  options: {
    agent?: "openclaw" | "hermes";
    searchProvider?: "brave" | "tavily";
    credentialRefs?: string[];
    features?: Record<string, unknown>;
    parsedDocument?: ConfigExportDocument;
    removeDirectory?: (directory: string) => void;
  } = {},
): ConfigExportValidationDependencies {
  return {
    closeFile: fs.closeSync,
    inspectFile: (filePath) => {
      const stat = fs.lstatSync(filePath);
      return {
        device: stat.dev,
        inode: stat.ino,
        isFile: stat.isFile(),
        linkCount: stat.nlink,
        size: stat.size,
      };
    },
    inspectOpenFile: (file) => {
      const stat = fs.fstatSync(file);
      return {
        device: stat.dev,
        inode: stat.ino,
        isFile: stat.isFile(),
        linkCount: stat.nlink,
        size: stat.size,
      };
    },
    loadManifest: (filePath) => ({
      filePath,
      document: manifest(options.features, options.credentialRefs, options.agent),
    }),
    loadRegistry: () => ({
      defaultSandbox: "sandbox",
      sandboxes: {
        sandbox: {
          name: "sandbox",
          agent: options.agent ?? "openclaw",
          webSearchEnabled: Boolean(options.searchProvider),
          webSearchProvider: options.searchProvider ?? null,
          openshellDriver: "docker",
          gatewayName: "nemoclaw",
          gatewayPort: 8080,
          provider: "compatible-endpoint",
          preferredInferenceApi: "openai-completions",
          endpointUrl: "https://inference.example/v1",
          model: "nvidia/model",
          credentialEnv: "NVIDIA_INFERENCE_API_KEY",
          workload: {
            schemaVersion: 1,
            kind: "managed-image",
            reference: IMAGE_REF,
            platform: "linux/amd64",
            release: "test",
            sourceRevision: SOURCE_REVISION,
            sourceCohort: "test",
            capabilityContractVersion: 1,
            startupProfileContractVersion: 1,
            encodedProfile: sourceProfile(options.agent ?? "openclaw", options.searchProvider),
            startupProfileSha256: `sha256:${"c".repeat(64)}`,
            credentialProxyReplayRequired: true,
            shared: true,
          },
        },
      },
    }),
    makeTempDirectory: (prefix) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      createdDirectories.push(directory);
      return directory;
    },
    now: vi.fn().mockReturnValueOnce(100).mockReturnValue(125),
    openFileNoFollow: (filePath) =>
      fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW),
    parseConfig: () => options.parsedDocument ?? document(),
    producer: () => ({
      sourceRevision: SOURCE_REVISION,
      cliVersion: "0.1.0",
      cliArtifactSha256: "d".repeat(64),
    }),
    releasePins: {
      latestStableRelease: async () => V1_RELEASE_PINS.release,
      releasePins: async () => V1_RELEASE_PINS,
    },
    readOpenFile: (file, limitBytes) => {
      const buffer = Buffer.alloc(limitBytes + 1);
      const bytesRead = fs.readSync(file, buffer, 0, buffer.length, null);
      return buffer.subarray(0, bytesRead).toString("utf8");
    },
    removeDirectory:
      options.removeDirectory ??
      ((directory) => fs.rmSync(directory, { force: true, recursive: true })),
    validateWithPinnedV1: () => PINNED_CONSUMER_EVIDENCE,
  };
}

export function successfulHost(raw: string, effectivePolicy: unknown = POLICY) {
  return {
    command: vi.fn(
      async (): Promise<
        Pick<ShellProbeResult, "exitCode" | "signal" | "timedOut" | "stdout" | "stderr">
      > => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: `Version: 1\n---\n${JSON.stringify(effectivePolicy)}`,
        stderr: "",
      }),
    ),
    nemoclaw: vi.fn(async (args: string[]) => {
      const outputPath = args.at(args.indexOf("--output") + 1)!;
      fs.writeFileSync(outputPath, raw, "utf8");
      return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
    }),
    openshellCommandPath: "openshell",
  };
}

export function refusalHost(
  message = "Config export failed (unsupported).\nThe source cannot be exported.",
) {
  return {
    command: vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: `Version: 1\n---\n${JSON.stringify(POLICY)}`,
      stderr: "",
    })),
    nemoclaw: vi.fn(async () => ({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: message,
    })),
    openshellCommandPath: "openshell",
  };
}

export function fixture(
  options: {
    artifacts?: ArtifactSink;
    dependencies?: ConfigExportValidationDependencies;
    host?: ReturnType<typeof successfulHost> | HostCliClient;
    secret?: string;
  } = {},
) {
  const writes: ConfigExportEvidenceEnvelope[] = [];
  const artifacts =
    options.artifacts ??
    ({
      writeJson: vi.fn(async (_name: string, value: ConfigExportEvidenceEnvelope) => {
        writes.push(value);
        return "evidence.json";
      }),
      writeText: vi.fn(async () => "config-export.yaml"),
      redact: (text: string) => text,
    } as unknown as ArtifactSink);
  const cleanup = new CleanupRegistry();
  const host = options.host ?? successfulHost(serialized(document()));
  const secrets = new SecretStore(
    options.secret ? { FIXTURE_API_KEY: options.secret } : {},
    (message) => {
      throw new Error(message);
    },
  );
  return {
    cleanup,
    host,
    phase: new ConfigExportValidationPhaseFixture(
      host as never,
      secrets,
      cleanup,
      artifacts,
      options.dependencies ?? dependencies(),
    ),
    writes,
  };
}

export async function captureFailure(operation: Promise<unknown>): Promise<Error> {
  try {
    await operation;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error("expected the config export validation operation to fail");
}

export function cleanupFixtureDirectories(): void {
  for (const directory of createdDirectories.splice(0)) {
    fs.rmSync(directory, { force: true, recursive: true });
  }
  for (const directory of artifactDirectories.splice(0)) {
    fs.rmSync(directory, { force: true, recursive: true });
  }
}
