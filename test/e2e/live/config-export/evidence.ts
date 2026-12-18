// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createV1ParseConsumer } from "../../../support/v1-parse-consumer.ts";
import { resultText } from "../../fixtures/clients/command.ts";
import { expect, type E2ETargetFixtures } from "../../fixtures/e2e-test.ts";
import {
  inspectConfigExportArtifactSafety,
  parseConfigExport,
  readConfigExportProducer,
  readPrivateConfigExport,
  type ConfigExportDocument,
} from "../../fixtures/phases/config-export-validation.ts";

type ExportFixtures = Pick<E2ETargetFixtures, "artifacts" | "cleanup" | "host" | "secrets">;
type Sandbox = ConfigExportDocument["spec"]["sandboxes"][string];

export interface HostedExportSource {
  sandboxName: string;
  topology: "sandbox-attached" | "shared-gateway";
  harness: Sandbox["harness"]["kind"];
  gatewayPort: number;
  provider: string;
  endpoint: string;
  api: "openai-completions";
  model: string;
  credentialEnv: string;
  maxTokens?: number;
}

export function verifyHostedExport(document: ConfigExportDocument, source: HostedExportSource) {
  const { gateway, inferenceProviders, sandboxes, services } = document.spec;
  expect(Object.keys(sandboxes)).toEqual([source.sandboxName]);
  const sandbox = sandboxes[source.sandboxName]!;
  expect(sandbox.harness.kind).toBe(source.harness);
  expect(gateway).toEqual({
    management: "managed",
    target: { docker: { port: source.gatewayPort } },
  });
  const providerRef = `hosted-${source.provider}`;
  expect(sandbox.agent.inference.routes).toHaveLength(1);
  expect(sandbox.agent.inference.routes[0]).toMatchObject({
    name: "primary",
    providerRef,
    overrides: {
      model: source.model,
      ...(source.maxTokens === undefined ? {} : { maxTokens: source.maxTokens }),
    },
  });
  expect(inferenceProviders).toEqual({
    [providerRef]: {
      provider: "openai",
      api: source.api,
      endpoint: source.endpoint,
      credential: { env: source.credentialEnv },
    },
  });
  expect(Object.keys(services ?? {})).toEqual([]);
}

export async function verifyExport(
  { artifacts, cleanup, host, secrets }: ExportFixtures,
  options: {
    source: HostedExportSource;
    env: NodeJS.ProcessEnv;
    credential: string;
    driftedModel?: string;
    consumer: ReturnType<typeof createV1ParseConsumer>;
  },
): Promise<void> {
  const { source, env, credential, driftedModel, consumer } = options;
  const prefix = driftedModel === undefined ? "" : "drift-";
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hosted-export-"));
  const output = path.join(directory, "export.yaml");
  const remove = () => fs.rmSync(directory, { recursive: true, force: true });
  cleanup.trackDisposable("remove private hosted export output", remove);
  const producer = readConfigExportProducer();
  const redactionValues = secrets.redactionValues([credential]);
  let retained: string | undefined;
  let result: Record<string, unknown> = { classification: "failure" };
  try {
    const command = await host.nemoclaw(
      ["config", "export", source.sandboxName, "--output", output, "--json"],
      {
        artifactName: `${prefix}config-export`,
        env,
        redactionValues,
        persistArtifacts: false,
        captureLimitBytes: 64 * 1024,
        timeoutMs: 120_000,
      },
    );
    expect(command.timedOut || command.signal !== null || command.exitCode === null).toBe(false);
    const diagnostics = resultText(command);
    expect(
      /\[REDACTED\]|<REDACTED>|shell-probe omitted/u.test(diagnostics),
      "export diagnostics contain redacted or truncated output",
    ).toBe(false);
    expect(inspectConfigExportArtifactSafety(diagnostics, redactionValues, diagnostics)).toEqual({
      knownSecretsAbsent: true,
      internalTransportsAbsent: true,
    });

    if (driftedModel !== undefined) {
      expect(command.exitCode).not.toBe(0);
      const response = JSON.parse(command.stdout) as { error?: { message?: string } };
      expect(
        /(?:^|\n)spec\.inferenceProviders \(drifted\):/u.test(response.error?.message ?? ""),
        "export must identify the inference drift field",
      ).toBe(true);
      expect(() => fs.lstatSync(output)).toThrow(/ENOENT/u);
      result = {
        classification: "expected-refusal",
        liveModel: driftedModel,
        finding: { field: "spec.inferenceProviders", category: "drifted" },
        outputPublished: false,
      };
    } else {
      expect(command.exitCode, "hosted config export failed").toBe(0);
      const raw = readPrivateConfigExport(output);
      expect(inspectConfigExportArtifactSafety(raw, redactionValues)).toEqual({
        knownSecretsAbsent: true,
        internalTransportsAbsent: true,
      });
      expect(artifacts.redact(raw) === raw, "export contains secret-shaped material").toBe(true);
      verifyHostedExport(parseConfigExport(raw), source);
      const parsed = consumer.parse(raw);
      expect(parsed.document.spec.sandboxes[source.sandboxName]?.harness.kind).toBe(source.harness);
      retained = raw;
      result = {
        classification: "success",
        parserRevision: parsed.revision,
        yamlSha256: createHash("sha256").update(raw).digest("hex"),
      };
    }
  } finally {
    remove();
    if (retained !== undefined) await artifacts.writeText("config-export.yaml", retained);
    await artifacts.writeJson(`${prefix}config-export-evidence.v1.json`, {
      producer,
      source,
      ...result,
    });
  }
}
